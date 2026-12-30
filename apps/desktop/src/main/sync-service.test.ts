import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_KEY, wrappedFor } from "../../../../packages/shared-core/src/vault-core/device.test-support";
import { FakeSyncServer, fetchViaFakeServer, type FakeServerOptions } from "../../../../packages/shared-core/src/vault-core/fake-server.test-support";
import { sealRecord } from "../../../../packages/shared-core/src/vault-core/record-cipher";
import { PERSONAL_VAULT_ID, type ActivityLogRecord, type HostDraft } from "@shared";
import { createDesktopServerInfoReader } from "./server-info";
import { getDesktopStateStorage, resetDesktopStateStorageForTests } from "./state-storage";
import { SyncService } from "./sync-service";
import { createTestLogs, createTestVaults } from "./vaults.test-support";

vi.mock("electron", () => ({ app: { getPath: () => "", isPackaged: false } }));

const ME = "나";
const SERVER = "https://sync.example.test";
const ssh = (label: string, more: object = {}): HostDraft =>
  ({ kind: "ssh", label, hostname: "h", port: 22, username: "u", authType: "password", ...more }) as HostDraft;

let directory: string;
let running: SyncService[] = [];
beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), "sync-service-"));
  process.env.DOLSSH_USER_DATA_DIR = directory;
  resetDesktopStateStorageForTests();
});
afterEach(() => {
  running.forEach((service) => service.pause());
  running = [];
  vi.unstubAllGlobals();
  delete process.env.DOLSSH_USER_DATA_DIR;
  rmSync(directory, { recursive: true, force: true });
});

/** 가짜 서버에 붙은 동기화. auth 의 값을 바꾸면 로그인 상태가 바뀐 것이다. files.held 면 볼트 파일이 막혀 저장하지 못한다. */
function open(options: FakeServerOptions = {}) {
  const files = { held: false };
  const write = () => {
    if (files.held) throw new Error("EPERM");
  };
  const server = new FakeSyncServer({ holdMs: 60_000, ...options });
  server.addUser(ME);
  const session = { status: "authenticated", vault: "unlocked", epoch: 1, token: "token-1", key: TEST_KEY };
  const auth = {
    getState: () => ({ status: session.status }),
    getVaultStatus: () => session.vault,
    isVaultReadyForSync: () => session.vault === "unlocked",
    captureSyncContext: () => ({
      userId: ME,
      serverUrl: SERVER,
      accessToken: session.token,
      vaultKeyBase64: session.key,
      vaultEpoch: session.epoch,
    }),
    isSyncContextCurrent: ({ vaultKeyBase64, vaultEpoch }: { vaultKeyBase64: string; vaultEpoch: number }) =>
      vaultKeyBase64 === session.key && vaultEpoch === session.epoch,
    getAccessToken: () => session.token,
    getServerUrl: () => SERVER,
    getClientIdentificationHeaders: () => ({ "X-Dolgate-Client": "desktop" }),
    refreshSession: vi.fn(async () => ({ status: session.status })),
    forceUnauthenticated: vi.fn(async (_message: string) => {
      session.status = "unauthenticated";
    }),
    handleVaultDekRejected: vi.fn(async () => undefined),
    noteServerVaultSupport: vi.fn(),
    noteServerWebauthnSupport: vi.fn(),
  };
  const requests: Array<{ path: string; method: string; headers: Headers }> = [];
  /** 요청을 가로챈다. 답을 주면 서버에 가지 않는다. */
  const control: { answer: ((path: string, method: string) => Response | null) | null } = { answer: null };
  const send = fetchViaFakeServer(server, ME, (request) => requests.push(request));
  vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) =>
    control.answer?.(new URL(String(input)).pathname, init?.method ?? "GET") ?? send(input, init),
  );
  const vaults = createTestVaults({ store: { save: write, remove: write } });
  const logs = createTestLogs(vaults);
  logs.open({ list: () => [], load: () => null, save: () => undefined, remove: () => undefined });
  const calls = { idle: vi.fn(), teams: vi.fn(), removed: vi.fn(), finishJoin: vi.fn(async (): Promise<string | null> => null) };
  const service = new SyncService({
    auth: auth as never,
    vaults,
    logs,
    serverInfo: createDesktopServerInfoReader(),
    finishJoin: calls.finishJoin,
    onTeamRemoved: calls.removed,
    onTeamsChanged: calls.teams,
    onIdle: calls.idle,
  });
  running.push(service);
  const countOf = (path: string) => requests.filter((request) => request.path === path).length;
  return { server, session, auth, requests, countOf, control, vaults, logs, service, calls, files, hosts: vaults.personal.hosts };
}

/** 다른 기기가 올린 호스트. */
const received = (server: FakeSyncServer, id: string, label: string, at = new Date().toISOString()) =>
  server.writePersonal(ME, "hosts", {
    id,
    encrypted_payload: sealRecord({ id, createdAt: at, updatedAt: at, ...ssh(label) }, TEST_KEY),
    updated_at: at,
  });

describe("SyncService — 맞추기", () => {
  it("받고 올린 뒤의 상태를 알린다", async () => {
    const { server, service, hosts, calls, vaults } = open();
    received(server, "h1", "다른 기기");
    hosts.create("h2", ssh("이 기기"));
    expect(service.getState()).toMatchObject({ status: "idle", pendingPush: true });
    const state = await service.bootstrap();
    expect(state).toMatchObject({ status: "ready", errorMessage: null, pendingPush: false });
    expect(Date.parse(state.lastSuccessfulSyncAt!)).toBeGreaterThan(0);
    expect(Date.parse(state.lastDataChangeAt!)).toBeGreaterThan(0);
    expect(vaults.listHosts().map(({ label }) => label).sort()).toEqual(["다른 기기", "이 기기"]);
    expect(server.personal(ME, "hosts", "h2")).toBeDefined();
    expect(calls.idle).toHaveBeenCalled();
    expect(getDesktopStateStorage().read(({ sync }) => sync.lastSuccessfulSyncAt)).toBe(state.lastSuccessfulSyncAt);
  });

  it("고치면 부르지 않아도 올라간다", async () => {
    const { server, service, hosts } = open();
    await service.bootstrap();
    hosts.create("h1", ssh("가"));
    await vi.waitFor(() => expect(server.personal(ME, "hosts", "h1")).toBeDefined());
  });

  it("요청마다 지금 토큰과 이 앱이 누구인지를 싣는다", async () => {
    const { service, requests, session, hosts, countOf } = open();
    await service.bootstrap();
    session.token = "token-2";
    hosts.create("h1", ssh("가"));
    await vi.waitFor(() => expect(requests.some(({ path, method }) => path === "/sync" && method === "POST")).toBe(true));
    const push = requests.find(({ method }) => method === "POST")!;
    expect(push.headers.get("Authorization")).toBe("Bearer token-2");
    expect(push.headers.get("X-Dolgate-Client")).toBe("desktop");
    expect(push.headers.get("Content-Type")).toBe("application/json");
    expect(countOf("/api/info")).toBe(1);
  });

  it("이 서버가 무엇을 아는지 켤 때마다 새로 읽어 로그인에 알린다", async () => {
    const { service, auth, countOf } = open();
    await service.bootstrap();
    await service.bootstrap();
    await vi.waitFor(() => expect(auth.noteServerVaultSupport).toHaveBeenCalledWith(true));
    expect(auth.noteServerWebauthnSupport).toHaveBeenCalledWith(false);
    expect(countOf("/api/info")).toBe(1);
    service.pause();
    await service.bootstrap();
    expect(countOf("/api/info")).toBe(2);
  });
});

describe("SyncService — 맞출 수 없을 때", () => {
  it.each([
    ["오프라인이면 멈추고 고친 것은 들고 있는다", { status: "offline-authenticated" }, { status: "paused", pendingPush: true }],
    ["볼트가 잠겨 있으면 멈춘다", { vault: "locked" }, { status: "paused", pendingPush: true }],
    ["계정 없이 쓰면 올릴 것이 없다", { status: "local-only" }, { pendingPush: false }],
    ["로그인 전이면 묻지 않는다", { status: "unauthenticated" }, { pendingPush: true }],
  ])("%s", async (_name, change, expected) => {
    const { service, session, hosts, requests } = open();
    Object.assign(session, change);
    hosts.create("h1", ssh("가"));
    expect(await service.bootstrap()).toMatchObject(expected);
    expect(requests).toEqual([]);
  });

  it("다시 이어지면 들고 있던 것을 올린다", async () => {
    const { service, session, hosts, server } = open();
    session.status = "offline-authenticated";
    hosts.create("h1", ssh("가"));
    const { errorMessage } = await service.bootstrap();
    expect(errorMessage).toBe("오프라인 모드에서는 동기화를 일시 중지합니다.");
    session.status = "authenticated";
    expect(await service.bootstrap()).toMatchObject({ status: "ready", errorMessage: null, pendingPush: false });
    expect(server.personal(ME, "hosts", "h1")).toBeDefined();
  });

  it("앞단이 HTML 이나 5xx 를 주면 오류로 알리고, 되면 스스로 지운다", async () => {
    const { service, control } = open();
    control.answer = (path) => (path === "/sync" ? new Response("<html>502</html>", { status: 502 }) : null);
    expect(await service.bootstrap()).toMatchObject({ status: "error", errorMessage: "동기화 데이터 조회에 실패했습니다." });
    control.answer = null;
    await vi.waitFor(() => expect(service.getState()).toMatchObject({ status: "ready", errorMessage: null }), 5_000);
  });
});

describe("SyncService — 로그인 만료", () => {
  const expired = () => new Response(JSON.stringify({ error: "expired" }), { status: 401 });

  it("토큰을 한 번 갱신해 다시 보낸다", async () => {
    const { service, control, auth, session } = open();
    control.answer = (path) => (path === "/sync" && session.token === "token-1" ? expired() : null);
    auth.refreshSession.mockImplementation(async () => {
      session.token = "token-2";
      return { status: "authenticated" };
    });
    expect(await service.bootstrap()).toMatchObject({ status: "ready" });
    expect(auth.refreshSession).toHaveBeenCalledTimes(1);
    expect(auth.forceUnauthenticated).not.toHaveBeenCalled();
  });

  it("갱신해도 거절되면 로그인 화면으로 보내고 멈춘다", async () => {
    const { service, control, auth, hosts } = open();
    control.answer = (path) => (path === "/sync" ? expired() : null);
    hosts.create("h1", ssh("가"));
    await service.bootstrap();
    await vi.waitFor(() => expect(auth.forceUnauthenticated).toHaveBeenCalledTimes(1));
    expect(service.getState()).toMatchObject({ status: "paused", pendingPush: true });
    expect(hosts.list()).toHaveLength(1);
  });

  it("갱신하다 끊겼으면 로그아웃시키지 않고 다시 한다", async () => {
    const { service, control, auth, session } = open();
    control.answer = (path) => (path === "/sync" && session.token === "token-1" ? expired() : null);
    auth.refreshSession.mockResolvedValueOnce({ status: "offline-authenticated" });
    expect(await service.bootstrap()).toMatchObject({ status: "error" });
    session.token = "token-2";
    await vi.waitFor(() => expect(service.getState().status).toBe("ready"), 5_000);
    expect(auth.forceUnauthenticated).not.toHaveBeenCalled();
  });
});

describe("SyncService — 동기화 암호가 바뀌었다", () => {
  it("다른 기기가 바꿨으면 로그인에 알려 잠그게 하고 멈춘다", async () => {
    const { service, server, auth, session, hosts } = open();
    await service.bootstrap();
    server.resetVault(ME);
    auth.handleVaultDekRejected.mockImplementation(async () => {
      session.vault = "locked";
    });
    hosts.create("h1", ssh("가"));
    await vi.waitFor(() => expect(auth.handleVaultDekRejected).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(service.getState()).toMatchObject({ status: "paused", errorMessage: "다른 기기에서 동기화 암호가 바뀌었습니다. 새 동기화 암호로 잠금을 해제해 주세요." }),
    );
    expect(service.getState().pendingPush).toBe(true);
  });

  it("열쇠가 맞는데 풀리지 않으면 데이터가 깨졌다고 알린다", async () => {
    const { service, server, auth } = open();
    server.writePersonal(ME, "hosts", { id: "h1", encrypted_payload: sealRecord({ id: "h1" }, wrongKey), updated_at: new Date().toISOString() });
    await service.bootstrap();
    await vi.waitFor(() => expect(auth.handleVaultDekRejected).toHaveBeenCalled());
    await vi.waitFor(() => expect(service.getState().errorMessage).toMatch(/복호화/));
  });

  it("새 열쇠로 열면 새로 켜고, 옛 열쇠로 하던 것은 멈춘다", async () => {
    const { service, server, session, hosts, vaults } = open();
    hosts.create("h1", ssh("가"));
    await service.bootstrap();
    const access = service.openVaultAccess(PERSONAL_VAULT_ID)!;
    expect(access).toMatchObject({ teamKeyBase64: TEST_KEY, lease: { vaultEpoch: 1 } });
    expect(service.openVaultAccess("없는 팀")).toBeNull();
    server.resetVault(ME);
    Object.assign(session, { key: wrongKey, epoch: 2 });
    await service.bootstrap();
    expect(service.getState()).toMatchObject({ status: "ready", pendingPush: false });
    expect(access.lease.isActive()).toBe(false);
    expect(service.openVaultAccess(PERSONAL_VAULT_ID)).toMatchObject({ teamKeyBase64: wrongKey, lease: { vaultEpoch: 2 } });
    // 이 기기에 있던 것을 새 열쇠로 다시 올린다.
    expect(server.personal(ME, "hosts", "h1")).toBeDefined();
    expect(vaults.listHosts()).toHaveLength(1);
  });
});

const wrongKey = "EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE=";

describe("SyncService — 서버가 받지 않는다", () => {
  it("너무 큰 기록은 이름과 크기를 알린다. 줄이면 올라가고 알림도 지운다", async () => {
    const { service, hosts, server } = open({ bodyLimit: 300_000 });
    hosts.create("작은 것", ssh("작은 것"));
    hosts.create("큰 것", ssh("큰 호스트", { username: "u".repeat(300_000) }));
    const state = await service.bootstrap();
    expect(state).toMatchObject({ status: "error", pendingPush: true });
    expect(state.errorMessage).toContain("큰 호스트");
    expect(state.errorMessage).toMatch(/\d+KB/);
    expect(server.personal(ME, "hosts", "작은 것")).toBeDefined();
    hosts.setLoginUsername("큰 것", "u");
    await vi.waitFor(() => expect(service.getState()).toMatchObject({ status: "ready", errorMessage: null, pendingPush: false }));
  });

  it("앱이 낡았다고 하면 멈추고 알린다", async () => {
    const { service, control, requests } = open();
    control.answer = (path) => (path === "/sync" ? new Response("{}", { status: 426 }) : null);
    await service.bootstrap();
    expect(service.getState()).toMatchObject({ status: "error", errorMessage: "이 데이터를 동기화하려면 앱을 업데이트해 주세요." });
    const sent = requests.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toHaveLength(sent);
  });
});

describe("SyncService — 팀", () => {
  async function withTeam() {
    const opened = open();
    const teamId = opened.server.createTeam(ME, "우리 팀");
    opened.server.setWrappedKey(teamId, ME, wrappedFor(teamId));
    await opened.service.bootstrap();
    return { ...opened, teamId };
  }

  it("녹화를 올리고 볼 때 열린 팀의 열쇠를 준다. 멈추면 끊는다", async () => {
    const { service, teamId } = await withTeam();
    const access = service.openVaultAccess(teamId)!;
    expect(access.lease).toMatchObject({ serverUrl: SERVER, vaultEpoch: 1 });
    expect(access.lease.isActive()).toBe(true);
    expect(service.teamStatuses()[teamId]).toEqual({ state: "ready", errorMessage: null });
    service.pause();
    expect(access.lease.isActive()).toBe(false);
    expect(access.lease.signal.aborted).toBe(true);
    expect(service.openVaultAccess(teamId)).toBeNull();
  });

  it("올리지 못한 팀 수정도 올릴 것으로 센다 — 로그아웃하면 함께 사라진다", async () => {
    const { service, session, teamId, vaults } = await withTeam();
    service.pause();
    session.status = "offline-authenticated";
    vaults.getScope(teamId)!.hosts.create("t1", ssh("팀"));
    expect(service.getState().pendingPush).toBe(true);
  });

  it("비우면 팀까지, 옛 앱이 두던 것까지 지우고 누구의 것인지도 잊는다", async () => {
    mkdirSync(path.join(directory, "storage"));
    writeFileSync(path.join(directory, "storage", "state.json"), JSON.stringify({ data: { hosts: [{ id: "h0", label: "옛 앱의 호스트" }] } }));
    expect(getDesktopStateStorage().readFormerVaults()).not.toBeNull();
    const { service, teamId, vaults, calls, hosts } = await withTeam();
    hosts.create("h1", ssh("가"));
    vaults.getScope(teamId)!.hosts.create("t1", ssh("팀"));
    getDesktopStateStorage().updateSyncDataOwner({ userId: ME, serverUrl: SERVER });
    service.purge();
    expect(vaults.listTeams()).toEqual([]);
    expect(vaults.listHosts()).toEqual([]);
    expect(calls.removed).toHaveBeenCalledWith(teamId, new Set(["t1"]));
    expect(service.getState()).toMatchObject({ status: "idle", lastSuccessfulSyncAt: null, pendingPush: false });
    expect(getDesktopStateStorage().getSyncDataOwner()).toEqual({ userId: null, serverUrl: null });
    expect(getDesktopStateStorage().readFormerVaults()).toBeNull();
    // 상태 파일의 직전 사본(state.json.bak)에도 남지 않는다.
    for (const name of readdirSync(path.join(directory, "storage")).filter((entry) => entry.startsWith("state.json"))) {
      expect(readFileSync(path.join(directory, "storage", name), "utf8"), name).not.toContain("옛 앱의 호스트");
    }
  });

  it("파일이 모두 막혀 저장하지 못해도 끝까지 비운다 — 남으면 다음에 로그인한 계정으로 올라간다", async () => {
    const { service, vaults, files, hosts } = await withTeam();
    hosts.create("h1", ssh("앞 계정의 호스트"));
    getDesktopStateStorage().updateSyncDataOwner({ userId: ME, serverUrl: SERVER });
    files.held = true;
    // 상태 파일도 막힌다 — 저장하기 전에 만드는 사본의 자리에 폴더가 있다.
    const backup = path.join(directory, "storage", "state.json.bak");
    rmSync(backup, { force: true });
    mkdirSync(backup);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    service.purge();
    expect(warned).toHaveBeenCalledOnce();
    expect(vaults.listTeams()).toEqual([]);
    expect([...vaults.personal.vault.stored()]).toEqual([]);
    expect(service.getState()).toMatchObject({ status: "idle", pendingPush: false });
    expect(getDesktopStateStorage().getSyncDataOwner()).toEqual({ userId: null, serverUrl: null });
  });
});

describe("SyncService — 로그", () => {
  const act = (id: string, vaultId: string): ActivityLogRecord => ({
    id,
    level: "info",
    category: "audit",
    message: id,
    metadata: { vaultId },
    createdAt: new Date().toISOString(),
  });
  async function withTeam(info?: Record<string, unknown>) {
    const opened = open();
    const teamId = opened.server.createTeam(ME, "우리 팀");
    opened.server.setWrappedKey(teamId, ME, wrappedFor(teamId));
    if (info) {
      opened.control.answer = (path) => (path === "/api/info" ? new Response(JSON.stringify(info), { headers: { "content-type": "application/json" } }) : null);
    }
    await opened.service.bootstrap();
    return { ...opened, teamId };
  }

  it("이 기기에서 한 일을 올리고, 화면에 볼트의 로그를 준다", async () => {
    const { service, logs, teamId } = await withTeam();
    logs.note(act("배포", teamId));
    await service.flushLogs(3_000);
    expect(await service.readLog(teamId)).toMatchObject([{ seq: 1, activity: { record: { id: "배포" } } }]);
    expect(await service.replayStatuses(teamId, ["00000000-0000-4000-8000-000000000001"])).toEqual([]);
  });

  it("닫힌 팀이면 그렇다고 하고, 서버에 닿지 못하면 받지 못했다고 한다", async () => {
    const { service, control, teamId } = await withTeam();
    await expect(service.readLog("없는 팀")).rejects.toThrow("이 기기에 없는 팀입니다.");
    control.answer = (path) => (path.endsWith("/events") ? new Response("", { status: 502 }) : null);
    await expect(service.readLog(teamId)).rejects.toThrow("동기화 데이터 조회에 실패했습니다.");
  });

  it("로그를 올리지 못해도 동기화가 실패했다고 하지 않는다", async () => {
    const { service, control, logs, teamId } = await withTeam();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    control.answer = (path) => (path.endsWith("/events") ? new Response("", { status: 502 }) : null);
    logs.note(act("배포", teamId));
    await service.flushLogs(500);
    expect(warn).toHaveBeenCalled();
    expect(service.getState()).toMatchObject({ status: "ready", errorMessage: null });
    expect(logs.hasQueued).toBe(true);
    warn.mockRestore();
  });

  it("서버가 녹화를 얼마나 두는지 볼트마다 읽는다", async () => {
    const history = { replayMaxCount: 1, replayMaxBytes: 2, replayMaxBytesPerRecording: 3, segmentMaxBytes: 4 };
    const { service, teamId } = await withTeam({ capabilities: { teams: { enabled: true, history }, history: { enabled: true, ...history, replayMaxCount: 9 } } });
    expect(await service.replayLimits(teamId)).toEqual(history);
    expect(await service.replayLimits(PERSONAL_VAULT_ID)).toMatchObject({ replayMaxCount: 9 });
    const old = await withTeam({ capabilities: { sync: {} } });
    expect([await old.service.replayLimits(old.teamId), await old.service.replayLimits(PERSONAL_VAULT_ID)]).toEqual([null, null]);
  });
});
