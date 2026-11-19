import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTeamDek,
  createTeamInviteSecret,
  deriveTeamInviteJoinToken,
  formatTeamInviteLink,
  hashTeamInviteJoinToken,
  sealTeamInviteBox,
  unwrapTeamDek,
  wrapTeamDek,
} from "@shared";
import {
  createSyncedTeam as createSyncedTeamIn,
  createTeamHarness,
  host,
  open,
  OTHER_TEAM_ID,
  seal,
  PERSONAL_KEY,
  SERVER,
  sshDraft,
  T0,
  TEAM_ID,
} from "./team-sync.test-support";
import type { HostRecord } from "@shared";

// 팀 동기화를 가짜 서버(fetch 대체, team-sync.test-support.ts)로 시험한다.

let tempDir = "";

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn((name: string) => (name === "userData" ? tempDir : os.tmpdir())),
    getVersion: vi.fn(() => "1.9.14-test"),
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, "utf8")),
    decryptString: vi.fn((value: Buffer) => value.toString("utf8")),
  },
}));

/** 처음 받은 팀(호스트 team-a·team-b)을 잊을 때 받는 알림 — 지우기 직전에, 그 팀 호스트의 id 와 함께. */
const FORGOTTEN = [{ teamId: TEAM_ID, hostIds: ["team-a", "team-b"], stillStored: true }];

const createHarness = () => createTeamHarness(tempDir);
const createSyncedTeam = (hosts?: HostRecord[]) => createSyncedTeamIn(tempDir, hosts);

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "dolgate-team-sync-"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.DOLSSH_USER_DATA_DIR;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("TeamSyncService", () => {
  it("pulls a team with its own key, leaving out per-member values and ids another vault already has", async () => {
    const harness = await createHarness();
    const teamDek = createTeamDek();
    const teamKey = Buffer.from(teamDek).toString("base64");
    harness.server.addTeam(TEAM_ID, "Acme", wrapTeamDek(teamDek, Buffer.from(PERSONAL_KEY, "base64"), TEAM_ID));
    harness.server.putRecord(
      TEAM_ID,
      "hosts",
      "team-host",
      host("team-host", { favorite: true, terminalThemeId: "night-owl", agentForwarding: true }),
      teamKey,
    );
    harness.server.putRecord(TEAM_ID, "hosts", "taken", host("taken", { label: "from team" }), teamKey);
    harness.server.putRecord(
      TEAM_ID,
      "secrets",
      "secret:team",
      { secretRef: "secret:team", label: "db", password: "pw", updatedAt: T0 },
      teamKey,
    );
    new harness.database.HostRepository().create("taken", sshDraft("mine"));

    await harness.service.refreshTeams();
    await harness.tickLoops();

    const state = harness.storage.getState();
    const team = state.teams[TEAM_ID];
    expect(team.info).toMatchObject({ name: "Acme", role: "owner" });
    expect(team.data.hosts).toEqual([
      expect.objectContaining({ id: "team-host", favorite: null, terminalThemeId: null, agentForwarding: null }),
    ]);
    expect(Object.keys(team.secure.managedSecretsByRef)).toEqual(["secret:team"]);
    expect(team.data.secretMetadata).toEqual([expect.objectContaining({ secretRef: "secret:team", hasPassword: true })]);
    // 개인 볼트는 그대로다.
    expect(state.data.hosts).toEqual([expect.objectContaining({ id: "taken", label: "mine" })]);
    expect(harness.onChanged).toHaveBeenCalled();
    expect(harness.server.requests.filter((request) => request.method !== "GET")).toEqual([]);
    expect(harness.service.listStatuses()).toEqual({ [TEAM_ID]: { state: "ready", errorMessage: null } });
  });

  it("pushes only what changed, with the team key and data floor, and sends the team's deletions", async () => {
    const harness = await createSyncedTeam();
    const root = harness.vaultRoot.teamVaultRoot(TEAM_ID);
    // 팀 레코드에 사람마다 다른 값이 잘못 남아 있어도 올리지 않는다.
    new harness.database.HostRepository(root).update("team-a", {
      ...sshDraft("renamed"),
      agentForwarding: true,
      terminalThemeId: "night-owl",
    });
    new harness.database.HostRepository(root).remove("team-b");
    new harness.database.SyncOutboxRepository(root).upsertDeletion("hosts", "team-b");

    await harness.service.pushDirty();

    const [push] = harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`);
    expect(push.headers.get("X-Dolgate-Sync-Data-Floor")).toBe("1");
    expect(Object.keys(push.body)).toEqual(["hosts"]);
    expect(push.body.hosts.map((record) => record.id).sort()).toEqual(["team-a", "team-b"]);
    const renamed = push.body.hosts.find((record) => record.id === "team-a")!;
    expect(open(renamed.encrypted_payload, harness.teamKey)).toMatchObject({
      label: "renamed",
      favorite: null,
      terminalThemeId: null,
      agentForwarding: null,
    });
    expect(push.body.hosts.find((record) => record.id === "team-b")).toMatchObject({
      encrypted_payload: "",
      deleted_at: expect.any(String),
    });
    const team = harness.storage.getState().teams[TEAM_ID];
    expect(team.data.syncOutbox).toEqual([]);
    expect(team.data.hosts.map((record) => record.label)).toEqual(["renamed"]);

    // 바뀐 것이 없으면 서버에 묻지도 않는다.
    harness.server.requests.length = 0;
    await harness.service.pushDirty();
    expect(harness.server.requests).toEqual([]);
  });

  // 옛 빌드가 지움 기록의 id 자리에 배열을 쓴 적이 있다(2026-10-23). 서버는 그런 기록 하나로 그 팀의 push 전체를
  // 거절한다 — 빼고 올리고, 올린 뒤 대기열에서도 치운다.
  it("leaves a malformed deletion out of the team push and clears it from the queue", async () => {
    const harness = await createSyncedTeam();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    harness.storage.updateState((state) => {
      state.teams[TEAM_ID]!.data.syncOutbox.push({
        kind: "secrets",
        recordId: ["secret:a", "secret:b"] as unknown as string,
        deletedAt: "2026-10-23T08:20:00.000Z",
      });
    });
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-a", sshDraft("renamed"));

    await harness.service.pushDirty();

    const [push] = harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`);
    expect(Object.keys(push.body)).toEqual(["hosts"]);
    expect(push.body.hosts.map((record) => record.id)).toEqual(["team-a"]);
    expect(harness.storage.getState().teams[TEAM_ID].data.syncOutbox).toEqual([]);
  });

  // 개인 볼트를 고쳐도 팀 동기화가 깨어난다(queueSync 가 둘 다 부른다). 묻던 때는 개인 호스트 169개를 지우는 동안
  // 지울 때마다 팀 받기와 내 칸 받기를 한 번씩 했다.
  it("asks the team nothing when only the personal vault changed", async () => {
    const harness = await createSyncedTeam();
    const personal = new harness.database.HostRepository();
    personal.create("mine", sshDraft("mine"));
    personal.remove("mine");
    new harness.database.SyncOutboxRepository().upsertDeletion("hosts", "mine");

    await harness.service.pushDirty();
    expect(harness.server.requests).toEqual([]);

    // 팀 것을 고치면 그때는 올린다.
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-a", sshDraft("renamed"));
    await harness.service.pushDirty();
    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toHaveLength(1);
  });

  // ④(11-13) 팀으로 가져오기·AWS 가져오기로 수백 대를 넣으면 요청 하나가 앞단 본문 한도(nginx 기본 1MB)를 넘어
  // 413 이었다 — 그 뒤로 그 팀의 올리기가 하나도 안 갔다. 묶음으로 나눠 올린다.
  it("uploads a big team import in batches under the proxy's body limit", async () => {
    const harness = await createSyncedTeam();
    harness.server.bodyLimit = 1024 * 1024;
    // 가져오기처럼 한 번에 넣는다(하나씩 만들면 매번 상태 파일을 다시 쓴다).
    const at = new Date().toISOString();
    harness.storage.updateState((state) => {
      for (let n = 0; n < 900; n += 1) {
        state.teams[TEAM_ID]!.data.hosts.push(
          host(`bulk-${n}`, { tags: [`ec2-${"x".repeat(1000)}-${n}`], createdAt: at, updatedAt: at }),
        );
      }
    });

    await harness.service.pushDirty();

    const posts = harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`);
    expect(harness.server.tooLarge).toEqual([]);
    expect(posts.length).toBeGreaterThan(1);
    for (const post of posts) {
      expect(Buffer.byteLength(JSON.stringify(post.body))).toBeLessThanOrEqual(256 * 1024);
    }
    expect(harness.server.teams.get(TEAM_ID)!.records.get("hosts")!.size).toBe(902);
    expect(harness.service.listStatuses()).toEqual({ [TEAM_ID]: { state: "ready", errorMessage: null } });
  }, 20_000);

  it("leaves out a team record too large for the proxy, keeps it, does not resend it, and recovers once it shrinks", async () => {
    const harness = await createSyncedTeam();
    harness.server.bodyLimit = 64 * 1024;
    const root = harness.vaultRoot.teamVaultRoot(TEAM_ID);
    const snippets = new harness.database.SnippetRepository(root);
    const huge = snippets.create({ label: "huge-script", command: "y".repeat(100_000) });
    new harness.database.HostRepository(root).update("team-a", sshDraft("renamed"));

    await harness.service.pushDirty();

    // 처음 묶음(스니펫+호스트)이 413 → 반으로 → 호스트는 가고 스니펫 혼자 413.
    expect(harness.server.tooLarge).toHaveLength(2);
    const rows = harness.server.teams.get(TEAM_ID)!.records;
    expect(open(rows.get("hosts")!.get("team-a")!.encrypted_payload, harness.teamKey)).toMatchObject({ label: "renamed" });
    expect(rows.get("snippets")?.has(huge.id) ?? false).toBe(false);
    expect(harness.service.listStatuses()[TEAM_ID]).toMatchObject({ state: "error", errorMessage: expect.stringMatching(/huge-script/) });
    // 받은 것을 적용하지 않았다 — 갈아 끼웠으면 서버에 없는 스니펫이 사라졌다.
    expect(snippets.list().map((record) => record.id)).toEqual([huge.id]);

    // 그대로면 다시 보내지 않는다.
    await harness.service.pushDirty();
    expect(harness.server.tooLarge).toHaveLength(2);
    expect(snippets.list().map((record) => record.id)).toEqual([huge.id]);

    // 줄이면 다시 골라 올리고 맞춰진다.
    snippets.update(huge.id, { label: "huge-script", command: "./deploy.sh" });
    await harness.service.pushDirty();
    expect(rows.get("snippets")?.has(huge.id)).toBe(true);
    expect(harness.service.listStatuses()).toEqual({ [TEAM_ID]: { state: "ready", errorMessage: null } });
  });

  it("tries a failed push again on the next call, though nothing else changed", async () => {
    const harness = await createSyncedTeam();
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-a", sshDraft("renamed"));
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("fetch failed"));
    await harness.service.pushDirty();
    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toEqual([]);

    await harness.service.pushDirty();

    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toHaveLength(1);
    const rows = harness.server.teams.get(TEAM_ID)!.records.get("hosts")!;
    expect(open(rows.get("team-a")!.encrypted_payload, harness.teamKey)).toMatchObject({ label: "renamed" });
  });

  // 앞단이 멈춘 동안 고친 팀 호스트가, 앞단이 돌아온 뒤 150초가 지나도 서버에 없었다. 실패한
  // 올리기를 다시 할 예약이 없었고, 다시 붙은 감시는 서버가 그대로라 '그대로'만 받았다.
  it("tries a failed push again on its own, backing off like the watch, and lands it once the server is back", async () => {
    const harness = await createSyncedTeam();
    harness.server.failWhen = () => true;
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-a", sshDraft("offline edit"));
    harness.catalog().setHostFavorite("team-b", true);

    await harness.service.pushDirty();
    expect(harness.service.listStatuses()[TEAM_ID]).toMatchObject({ state: "error" });

    // 끊긴 동안은 예약 하나에 요청 하나다. 물러서는 간격은 감시와 같다(2·5·15·30초, ±20%).
    const delays: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(harness.pendingTimers()).toHaveLength(1);
      delays.push(harness.pendingTimers()[0].delayMs);
      const before = harness.server.unreachable.length;
      await harness.fireTimers();
      expect(harness.server.unreachable.length).toBe(before + 1);
    }
    [2_000, 5_000, 15_000, 30_000, 30_000].forEach((base, index) => {
      expect(delays[index]).toBeGreaterThanOrEqual(base * 0.8);
      expect(delays[index]).toBeLessThanOrEqual(base * 1.2);
    });

    // 다시 닿는다 — 다른 부름 없이 다음 예약이 팀 레코드와 내 칸을 올리고, 예약은 끝난다.
    harness.server.failWhen = null;
    await harness.fireTimers();
    const rows = harness.server.teams.get(TEAM_ID)!.records.get("hosts")!;
    expect(open(rows.get("team-a")!.encrypted_payload, harness.teamKey)).toMatchObject({ label: "offline edit" });
    const favorite = harness.server.teams.get(TEAM_ID)!.members.get("user-1")!.private.get("hostPrefs")!.get("team-b")!;
    expect(open(favorite.encrypted_payload, PERSONAL_KEY)).toMatchObject({ id: "team-b", favorite: true });
    expect(harness.service.listStatuses()).toEqual({ [TEAM_ID]: { state: "ready", errorMessage: null } });
    expect(harness.pendingTimers()).toEqual([]);

    // 맞춘 뒤로는 감시가 닿아도 다시 올리지 않는다.
    harness.server.requests.length = 0;
    await harness.tickLoops();
    await harness.settle();
    expect(harness.server.requests.filter((request) => request.method !== "GET")).toEqual([]);
    expect(harness.pendingTimers()).toEqual([]);
  });

  it("lands an edit made while offline as soon as its watch reaches the server again, not waiting for the retry", async () => {
    const harness = await createSyncedTeam();
    harness.server.failWhen = () => true;
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-a", sshDraft("offline edit"));
    await harness.service.pushDirty();
    expect(harness.pendingTimers()).toHaveLength(1);

    // 서버는 그대로라 감시는 '그대로'(304)다.
    harness.server.failWhen = null;
    await harness.tickLoops();
    await harness.settle();

    expect(harness.server.requests.find((request) => request.path.endsWith("/sync/watch"))).toBeDefined();
    const rows = harness.server.teams.get(TEAM_ID)!.records.get("hosts")!;
    expect(open(rows.get("team-a")!.encrypted_payload, harness.teamKey)).toMatchObject({ label: "offline edit" });
    expect(harness.service.listStatuses()).toEqual({ [TEAM_ID]: { state: "ready", errorMessage: null } });
    expect(harness.pendingTimers()).toEqual([]);
  });

  // 토큰 갱신이 끊김과 겹쳐 잠깐 offline-authenticated 이면 물러서 있던 감시가 그 팀을 내려놓는다.
  // 인증이 돌아와도 개인 쪽에 바뀐 게 없으면 팀 목록을 다시 읽을 일이 없어 받기·올리기가 다시 서지 않았다. main 은 이제 인증이
  // 로그인 상태로 들어올 때(auth-service setOnAuthenticated) 팀 목록을 다시 읽는다 — 그것으로 되살아나는지.
  it("brings a team back after a brief offline-authenticated once the team list is read again, landing the edit made meanwhile", async () => {
    const harness = await createSyncedTeam();
    const signedIn = harness.auth.getState;
    harness.auth.getState = () => ({ status: "offline-authenticated" });
    await harness.tickLoops();
    expect(harness.activeLoops()).toBe(0);

    // 갱신이 성공해 돌아왔다. 감시가 없는 동안 이 기기에서 팀 호스트를 고쳤다 — 올릴 차례가 없다.
    harness.auth.getState = signedIn;
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-a", sshDraft("edited while dropped"));
    await harness.service.pushDirty();
    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toEqual([]);

    // 인증 알림에 main 이 부르는 것 — 내려간 팀을 새로 열어 받고, 그 사이 고친 것을 올린다.
    await harness.service.refreshTeams();
    expect(harness.activeLoops()).toBe(1);
    await harness.tickLoops();
    await harness.settle();
    const rows = harness.server.teams.get(TEAM_ID)!.records.get("hosts")!;
    expect(open(rows.get("team-a")!.encrypted_payload, harness.teamKey)).toMatchObject({ label: "edited while dropped" });
    expect(harness.service.listStatuses()).toEqual({ [TEAM_ID]: { state: "ready", errorMessage: null } });
  });

  it("lands an offline team edit after a watch that brought only my private slot", async () => {
    const harness = await createSyncedTeam();
    harness.server.failWhen = () => true;
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-a", sshDraft("offline edit"));
    await harness.service.pushDirty();

    // 그 사이 내 다른 기기가 내 칸을 고쳤다 — 감시는 내 칸만 받는다.
    const later = "2026-10-19T01:00:00.000Z";
    harness.server.putPrivate(TEAM_ID, "hostPrefs", "team-b", { id: "team-b", favorite: true, updatedAt: later }, later);
    harness.server.failWhen = null;
    await harness.tickLoops();
    await harness.settle();

    const rows = harness.server.teams.get(TEAM_ID)!.records.get("hosts")!;
    expect(open(rows.get("team-a")!.encrypted_payload, harness.teamKey)).toMatchObject({ label: "offline edit" });
    expect(harness.storage.readTeamMemberPrefs(TEAM_ID)?.hostPrefs).toEqual([
      expect.objectContaining({ id: "team-b", favorite: true }),
    ]);
    expect(harness.pendingTimers()).toEqual([]);
  });

  it("drops the retry without asking anything when only a pull failed and nothing waits to go up", async () => {
    const harness = await createSyncedTeam();
    harness.server.putRecord(TEAM_ID, "hosts", "team-c", host("team-c"), harness.teamKey);
    harness.server.failWhen = (method, pathname) => method === "GET" && pathname === `/teams/${TEAM_ID}/sync`;
    await harness.tickLoops();
    expect(harness.pendingTimers()).toHaveLength(1);

    harness.server.failWhen = null;
    harness.server.requests.length = 0;
    await harness.fireTimers();

    expect(harness.server.requests).toEqual([]);
    expect(harness.pendingTimers()).toEqual([]);
    // 실패 수도 처음으로 돌아갔다 — 다음 실패는 다시 2초부터 물러선다.
    harness.server.failWhen = () => true;
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-a", sshDraft("offline edit"));
    await harness.service.pushDirty();
    expect(harness.pendingTimers()).toHaveLength(1);
    expect(harness.pendingTimers()[0].delayMs).toBeLessThanOrEqual(2_400);
    harness.server.failWhen = null;
    // 받기는 감시가 다시 한다.
    await harness.tickLoops();
    expect(harness.storage.getState().teams[TEAM_ID].data.hosts.map((record) => record.id).sort()).toEqual([
      "team-a",
      "team-b",
      "team-c",
    ]);
  });

  // 읽기 전용(403)은 다시 해도 된다 — 역할이 바뀌면 서버가 팀 정보 리비전을 올려 감시가 새 역할을 읽고, 그 뒤의 다시
  // 하기는 올리지 않고 서버 것으로 맞춘다.
  it("settles a push refused for a role turned read-only on the server copy, once the watch reads the new role", async () => {
    const harness = await createSyncedTeam();
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-a", sshDraft("edited as member"));
    const team = harness.server.teams.get(TEAM_ID)!;
    team.members.get("user-1")!.role = "viewer";
    team.infoRevision += 1;

    await harness.service.pushDirty();
    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toHaveLength(1);
    expect(harness.service.listStatuses()[TEAM_ID]).toMatchObject({ state: "error" });
    expect(harness.pendingTimers()).toHaveLength(1);

    await harness.tickLoops();
    await harness.settle();

    expect(harness.storage.getState().teams[TEAM_ID].info.role).toBe("viewer");
    expect(harness.storage.getState().teams[TEAM_ID].data.hosts.find((record) => record.id === "team-a")).toMatchObject({
      label: "team-a",
    });
    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toHaveLength(1);
    expect(harness.service.listStatuses()).toEqual({ [TEAM_ID]: { state: "ready", errorMessage: null } });
    expect(harness.pendingTimers()).toEqual([]);
  });

  it("stops trying on its own when trying again cannot help: a record too large for the proxy", async () => {
    const harness = await createSyncedTeam();
    harness.server.failWhen = () => true;
    const root = harness.vaultRoot.teamVaultRoot(TEAM_ID);
    new harness.database.SnippetRepository(root).create({ label: "huge-script", command: "y".repeat(100_000) });
    await harness.service.pushDirty();
    expect(harness.pendingTimers()).toHaveLength(1);

    // 다시 닿았지만 스니펫이 앞단 한도를 넘는다 — 그 뒤로는 저절로 다시 하지 않는다(고치면 그 편집이 다시 부른다).
    harness.server.failWhen = null;
    harness.server.bodyLimit = 64 * 1024;
    await harness.fireTimers();
    expect(harness.server.tooLarge).toHaveLength(1);
    expect(harness.service.listStatuses()[TEAM_ID]).toMatchObject({ state: "error", errorMessage: expect.stringMatching(/huge-script/) });
    expect(harness.pendingTimers()).toEqual([]);

    // 감시가 닿아도 다시 보내지 않는다.
    harness.server.requests.length = 0;
    await harness.tickLoops();
    await harness.settle();
    expect(harness.server.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `GET /teams/${TEAM_ID}/sync/watch`,
    ]);
    expect(harness.server.tooLarge).toHaveLength(1);
    expect(harness.pendingTimers()).toEqual([]);
  });

  it("stops trying on its own when my private slot is refused for an old vault epoch", async () => {
    const harness = await createSyncedTeam();
    harness.server.rejectPrivateEpoch = true;
    harness.catalog().setHostFavorite("team-a", true);

    await harness.service.pushDirty();

    expect(harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/me`)).toHaveLength(1);
    expect(harness.service.listStatuses()[TEAM_ID]).toMatchObject({ state: "error" });
    expect(harness.pendingTimers()).toEqual([]);

    // 감시가 닿아도 다시 보내지 않는다 — 볼트를 다시 열면(새 세대) 팀을 새로 열며 올린다.
    harness.server.requests.length = 0;
    await harness.tickLoops();
    await harness.settle();
    expect(harness.server.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `GET /teams/${TEAM_ID}/sync/watch`,
    ]);
  });

  it("forgets a pending retry when the team stops: removed from the team, or signed out", async () => {
    const harness = await createSyncedTeam();
    const otherDek = createTeamDek();
    harness.server.addTeam(OTHER_TEAM_ID, "Other", wrapTeamDek(otherDek, Buffer.from(PERSONAL_KEY, "base64"), OTHER_TEAM_ID));
    await harness.service.refreshTeams();
    await harness.tickLoops();
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(OTHER_TEAM_ID)).create("other-a", sshDraft("other"));
    await harness.service.pushDirty();
    harness.server.failWhen = () => true;
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-a", sshDraft("offline edit"));
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(OTHER_TEAM_ID)).update("other-a", sshDraft("offline edit"));
    await harness.service.pushDirty();
    expect(harness.pendingTimers()).toHaveLength(2);

    // 빠진 팀의 예약은 지운다. 다른 팀은 아직 못 올려 다시 예약한다.
    harness.server.failWhen = (_method, pathname) => pathname === `/teams/${OTHER_TEAM_ID}/sync`;
    harness.server.teams.get(TEAM_ID)!.members.delete("user-1");
    await harness.tickLoops();
    await harness.settle();
    expect(harness.service.listStatuses()[TEAM_ID]).toBeUndefined();
    expect(harness.pendingTimers()).toHaveLength(1);

    // 로그아웃하면 남은 예약도 지운다.
    harness.service.stop();
    expect(harness.pendingTimers()).toEqual([]);
  });

  it("asks once after a change with nothing to send, then stops asking", async () => {
    const harness = await createSyncedTeam();
    // 이 기기에만 두는 값만 바뀌었다(팀에 올리지 않는 칸) — 확인해 보면 올릴 것이 없다.
    harness.storage.updateState((draft) => {
      draft.teams[TEAM_ID].secure.tailnetAuthKeysById["tailnet-here"] = { encrypted: true, value: "a2V5" };
    });

    await harness.service.pushDirty();
    expect(harness.server.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `GET /teams/${TEAM_ID}/sync`,
      `GET /teams/${TEAM_ID}/me`,
    ]);

    harness.server.requests.length = 0;
    await harness.service.pushDirty();
    expect(harness.server.requests).toEqual([]);
  });

  it("asks nothing after taking in another member's change", async () => {
    const harness = await createSyncedTeam();
    harness.server.putRecord(TEAM_ID, "hosts", "team-c", host("team-c"), harness.teamKey);
    await harness.tickLoops();
    harness.server.requests.length = 0;

    await harness.service.pushDirty();

    expect(harness.server.requests).toEqual([]);
  });

  it("keeps my credentials for a team host in my private slot, sealed with my personal key", async () => {
    const harness = await createSyncedTeam();
    const catalog = harness.catalog();

    catalog.setMyHostCredentials("team-a", { username: "alice", password: "alice-secret" });
    await harness.service.pushDirty();

    const [put] = harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/me`);
    const sealed = put.body.hostCredentials[0].encrypted_payload;
    expect(open(sealed, PERSONAL_KEY)).toMatchObject({
      id: "team-a",
      credentials: { username: "alice", password: "alice-secret" },
    });
    expect(() => open(sealed, harness.teamKey)).toThrow();
    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toEqual([]);

    // 내 다른 기기에서 둔 것은 감시로 받아 이 기기에서 잠근다.
    harness.server.putPrivate(
      TEAM_ID,
      "hostCredentials",
      "team-b",
      { id: "team-b", updatedAt: "2026-10-19T05:00:00.000Z", credentials: { authType: "privateKey", privateKeyPem: "PEM" } },
      "2026-10-19T05:00:00.000Z",
    );
    await harness.tickLoops();
    expect(catalog.getMyHostCredentials("team-b")).toEqual({ authType: "privateKey", privateKeyPem: "PEM" });
    expect(catalog.getMyHostCredentials("team-a")).toEqual({ username: "alice", password: "alice-secret" });

    // 지우면 서버의 내 칸에서도 지운다.
    harness.server.requests.length = 0;
    catalog.setMyHostCredentials("team-a", null);
    await harness.service.pushDirty();
    const [cleared] = harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/me`);
    expect(cleared.body.hostCredentials).toEqual([expect.objectContaining({ id: "team-a", deleted_at: expect.any(String) })]);
  });

  // 키(AWS 정적 키·tailnet auth key)는 개인 것처럼 그 팀 볼트에 두고 올리지 않는다. 팀에도, 내 개인 칸(내 다른
  // 기기)에도 가지 않는다 — 넣은 기기에만 있다.
  it("keeps keys for team records on this device only: neither the team nor my private slot gets them", async () => {
    const harness = await createSyncedTeam();
    const scope = harness.catalog().getScope(TEAM_ID)!;
    scope.awsProfiles.upsert({
      id: "aws-team",
      kind: "static",
      name: "team",
      region: null,
      accessKeyId: "AKIAHERE",
      secretAccessKey: "here-secret",
      updatedAt: T0,
    });
    scope.tailnets.save({ id: "tailnet-team", label: "Team", createdAt: T0, updatedAt: T0 }, "tskey-here");

    await harness.service.pushDirty();

    // 팀에는 설정만 — 키 없는 프로필과 키 없는 tailnet.
    const [push] = harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`);
    const teamRecords = [...push.body.awsProfiles, ...push.body.tailnets].map((record) =>
      open(record.encrypted_payload, harness.teamKey),
    );
    expect(teamRecords).toEqual([
      expect.objectContaining({ id: "aws-team", accessKeyId: "", secretAccessKey: "" }),
      expect.objectContaining({ id: "tailnet-team", hasAuthKey: false }),
    ]);
    expect(teamRecords[1]).not.toHaveProperty("authKey");
    // 내 개인 칸으로도 올라가지 않는다.
    for (const put of harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/me`)) {
      expect(put.body).not.toHaveProperty("awsProfileCredentials");
      expect(put.body).not.toHaveProperty("tailnetCredentials");
    }
    expect(JSON.stringify(harness.server.requests.map((request) => request.body))).not.toMatch(
      /AKIAHERE|here-secret|tskey-here/,
    );
    // 올리고 다시 받아도 이 기기의 키는 그대로다.
    await harness.tickLoops();
    expect(scope.awsProfiles.getPayloadById("aws-team")).toMatchObject({
      accessKeyId: "AKIAHERE",
      secretAccessKey: "here-secret",
    });
    expect(scope.tailnets.readAuthKey("tailnet-team")).toBe("tskey-here");
  });

  // 받은 팀 레코드로 갈아 끼울 때 이 기기에 넣어 둔 키를 지킨다. 다른 멤버가 이름·리전을 바꿔도 키는 남고, 섞여 온
  // 키(옛 앱)나 내 개인 칸에 남은 키는 쓰지 않는다. 팀에서 사라진 것의 키는 함께 지운다.
  it("keeps this device's keys when another member's edit comes in, and drops them with the record", async () => {
    const harness = await createSyncedTeam();
    const scope = harness.catalog().getScope(TEAM_ID)!;
    scope.awsProfiles.upsert({
      id: "aws-team",
      kind: "static",
      name: "team",
      region: null,
      accessKeyId: "AKIAHERE",
      secretAccessKey: "here-secret",
      updatedAt: T0,
    });
    scope.tailnets.save({ id: "tailnet-team", label: "Team", createdAt: T0, updatedAt: T0 }, "tskey-here");
    await harness.service.pushDirty();

    const later = "2099-01-01T00:00:00.000Z";
    harness.server.putRecord(
      TEAM_ID,
      "awsProfiles",
      "aws-team",
      { id: "aws-team", kind: "static", name: "team", region: "eu-west-1", accessKeyId: "AKIATHEIRS", secretAccessKey: "theirs", updatedAt: later },
      harness.teamKey,
      later,
    );
    harness.server.putRecord(
      TEAM_ID,
      "tailnets",
      "tailnet-team",
      { id: "tailnet-team", label: "Team renamed", authKey: "tskey-theirs", createdAt: T0, updatedAt: later },
      harness.teamKey,
      later,
    );
    harness.server.putPrivate(
      TEAM_ID,
      "tailnetCredentials",
      "tailnet-team",
      { id: "tailnet-team", updatedAt: later, credentials: { authKey: "tskey-old-slot" } },
      later,
    );
    await harness.tickLoops();

    expect(scope.awsProfiles.getPayloadById("aws-team")).toMatchObject({
      region: "eu-west-1",
      accessKeyId: "AKIAHERE",
      secretAccessKey: "here-secret",
    });
    expect(scope.tailnets.list()).toEqual([expect.objectContaining({ label: "Team renamed", hasAuthKey: true })]);
    expect(harness.catalog().listTailnetPayloads()).toEqual([
      expect.objectContaining({ id: "tailnet-team", authKey: "tskey-here" }),
    ]);
    expect(JSON.stringify(harness.storage.getState())).not.toMatch(/AKIATHEIRS|tskey-theirs|tskey-old-slot/);

    // 팀에서 사라지면 키도 남기지 않는다.
    harness.server.deleteRecord(TEAM_ID, "awsProfiles", "aws-team", "2099-01-02T00:00:00.000Z");
    harness.server.deleteRecord(TEAM_ID, "tailnets", "tailnet-team", "2099-01-02T00:00:00.000Z");
    await harness.tickLoops();
    const secure = harness.storage.getState().teams[TEAM_ID].secure;
    expect(secure.managedAwsProfilesById).toEqual({});
    expect(secure.tailnetAuthKeysById).toEqual({});
  });

  // 같은 판이 돌아올 때 다시 잠그면 내용이 같아도 상태 파일이 바뀐다 — Windows(DPAPI)는 잠글 때마다 결과가 다르다.
  it("leaves my credentials locked as they are when the same version comes back", async () => {
    const harness = await createSyncedTeam();
    const { safeStorage } = await import("electron");
    let sealed = 0;
    vi.spyOn(safeStorage, "encryptString").mockImplementation((value: string) =>
      Buffer.from(`${sealed++}|${value}`, "utf8"),
    );
    vi.spyOn(safeStorage, "decryptString").mockImplementation((value: Buffer) =>
      value.toString("utf8").replace(/^\d+\|/, ""),
    );
    const catalog = harness.catalog();
    catalog.setMyHostCredentials("team-a", { username: "alice", password: "alice-secret" });
    const lockedHere = harness.storage.getState().teams[TEAM_ID].private.hostCredentials[0].value;

    await harness.service.pushDirty();

    expect(harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/me`)).toHaveLength(1);
    expect(harness.storage.getState().teams[TEAM_ID].private.hostCredentials[0].value).toEqual(lockedHere);
    expect(catalog.getMyHostCredentials("team-a")).toEqual({ username: "alice", password: "alice-secret" });
  });

  it("does not overwrite my credentials edited while my private slot was in flight", async () => {
    const harness = await createSyncedTeam();
    const catalog = harness.catalog();
    // 두 편집이 같은 밀리초에 찍히면 나중 것이 더 새것이 아니게 된다 — 시계를 정해 둔다.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-19T06:00:00.000Z"));
    catalog.setMyHostCredentials("team-a", { username: "alice", password: "first" });
    // 첫 값을 올리고 내 칸을 다시 받는 사이에 또 고친다.
    harness.server.beforePrivateResponse = () => {
      vi.setSystemTime(new Date("2026-10-19T06:00:01.000Z"));
      catalog.setMyHostCredentials("team-a", { username: "alice", password: "second" });
    };

    await harness.service.pushDirty();
    await harness.service.pushDirty();

    expect(catalog.getMyHostCredentials("team-a")).toEqual({ username: "alice", password: "second" });
    const [latest] = harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/me`).slice(-1);
    expect(open(latest.body.hostCredentials[0].encrypted_payload, PERSONAL_KEY)).toMatchObject({
      credentials: { password: "second" },
    });
  });

  it("never uploads a member's tailnet account and ignores one that arrives", async () => {
    const harness = await createSyncedTeam();
    const tailnet = { id: "tailnet-team", label: "Team", createdAt: T0, updatedAt: T0 };
    harness.catalog().getScope(TEAM_ID)!.tailnets.save({ ...tailnet, loginName: "me@example.com" }, "tskey-team");

    await harness.service.pushDirty();
    const [push] = harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`);
    const pushed = open(push.body.tailnets[0].encrypted_payload, harness.teamKey);
    expect(pushed).toMatchObject({ id: "tailnet-team" });
    expect(pushed).not.toHaveProperty("loginName");
    // auth key 도 사람 것이라 팀에 싣지 않는다 — 내 개인 칸으로 올라간다.
    expect(pushed).not.toHaveProperty("authKey");

    // 다른 멤버(옛 앱)가 계정을 실어 올렸어도 담지 않는다 — 내 계정은 이 기기 칸에 그대로다.
    harness.server.putRecord(
      TEAM_ID,
      "tailnets",
      "tailnet-team",
      { ...tailnet, label: "Team renamed", loginName: "someone-else@example.com", updatedAt: "2099-01-01T00:00:00.000Z" },
      harness.teamKey,
      "2099-01-01T00:00:00.000Z",
    );
    await harness.tickLoops();
    const team = harness.storage.getState().teams[TEAM_ID];
    expect(team.data.tailnets).toEqual([expect.objectContaining({ id: "tailnet-team", label: "Team renamed" })]);
    expect(team.data.tailnets[0]).not.toHaveProperty("loginName");
    expect(team.local.tailnetLoginNameById).toEqual({ "tailnet-team": "me@example.com" });
  });

  it("sends nothing when a connection only confirms a team host key", async () => {
    const harness = await createSyncedTeam();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const trusted = new harness.database.KnownHostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).trust({
      hostId: "team-a",
      hostLabel: "team-a",
      host: "team-a.example.com",
      port: 22,
      algorithm: "ssh-ed25519",
      publicKeyBase64: "AAAAC3NzaC1lZDI1NTE5AAAAIA",
      fingerprintSha256: "SHA256:team-a",
    });
    await harness.service.pushDirty();
    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toHaveLength(1);

    // 한 시간 뒤 접속 경로가 신뢰된 키를 확인하고 시각을 남기려 한다.
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    harness.server.requests.length = 0;
    harness.catalog().scopeOfHost("team-a").knownHosts.touch(trusted.host, trusted.port);
    await harness.service.pushDirty();

    expect(harness.server.requests.filter((request) => request.method !== "GET")).toEqual([]);
    expect(harness.storage.getState().teams[TEAM_ID].data.knownHosts[0]?.lastSeenAt).toBe(trusted.lastSeenAt);
  });

  it("keeps my member values in my own place, sealed with my personal key", async () => {
    const harness = await createSyncedTeam();
    const catalog = harness.catalog();

    catalog.setHostFavorite("team-a", true);
    await harness.service.pushDirty();

    const [put] = harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/me`);
    expect(put.headers.get("X-Dolgate-Vault-Epoch")).toBe("3");
    const sealed = put.body.hostPrefs[0].encrypted_payload;
    expect(open(sealed, PERSONAL_KEY)).toMatchObject({ id: "team-a", favorite: true });
    expect(() => open(sealed, harness.teamKey)).toThrow();
    // 팀 레코드는 바뀌지 않았다 — 팀원에게 내 즐겨찾기가 가지 않는다.
    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toEqual([]);
    expect(harness.storage.getState().teams[TEAM_ID].sync.privatePendingPush).toBe(false);

    // 내 다른 기기가 고친 것은 감시로 받는다.
    harness.server.putPrivate(
      TEAM_ID,
      "hostPrefs",
      "team-b",
      { id: "team-b", favorite: true, agentForwarding: true, updatedAt: "2026-10-19T05:00:00.000Z" },
      "2026-10-19T05:00:00.000Z",
    );
    await harness.tickLoops();
    expect(catalog.getHost("team-b")).toMatchObject({ favorite: true, agentForwarding: true });
    expect(catalog.getHost("team-a")).toMatchObject({ favorite: true });
  });

  // 내 다른 기기의 시계가 한 시간 빠르면 그 기기가 쓴 내 칸의 시각이 이 기기의 '지금'보다 뒤다. 예전에는 그것을 받은 뒤
  // 이 기기에서 고친 것·지운 것·다시 둔 것이 서버에 옛것으로 보여 올라가지 않고, 다음 받기에서 덮였다.
  describe("my own values against my other device whose clock runs an hour ahead", () => {
    const NOW = "2026-10-19T06:00:00.000Z";
    const AHEAD = "2026-10-19T07:00:00.000Z";
    const after = (time: string, ms: number) => new Date(Date.parse(time) + ms).toISOString();
    const credentialsOf = (password: string) => ({ username: "alice", password });

    async function receivedFromFastDevice() {
      const harness = await createSyncedTeam();
      const catalog = harness.catalog();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(NOW));
      harness.server.putPrivate(
        TEAM_ID,
        "hostPrefs",
        "team-a",
        { id: "team-a", favorite: true, agentForwarding: true, updatedAt: AHEAD },
        AHEAD,
      );
      harness.server.putPrivate(
        TEAM_ID,
        "hostCredentials",
        "team-a",
        { id: "team-a", updatedAt: AHEAD, credentials: credentialsOf("from-fast-device") },
        AHEAD,
      );
      await harness.tickLoops();
      expect(catalog.getHost("team-a")).toMatchObject({ favorite: true, agentForwarding: true });
      expect(catalog.getMyHostCredentials("team-a")).toEqual(credentialsOf("from-fast-device"));
      harness.server.requests.length = 0;
      const sent = () => harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/me`).map((request) => request.body);
      const serverCredentials = () => {
        const row = harness.server.privateRow(TEAM_ID, "hostCredentials", "team-a");
        return !row ? "(none)" : row.deleted_at ? "(deleted)" : open<{ credentials: { password: string } }>(row.encrypted_payload, PERSONAL_KEY).credentials.password;
      };
      return { harness, catalog, sent, serverCredentials };
    }

    it("sends my edits of what came from it, and keeps them after the next pull", async () => {
      const { harness, catalog, sent, serverCredentials } = await receivedFromFastDevice();

      catalog.setHostFavorite("team-a", false);
      catalog.setMyHostCredentials("team-a", credentialsOf("from-this-device"));
      await harness.service.pushDirty();

      expect(sent()).toEqual([
        {
          hostPrefs: [expect.objectContaining({ id: "team-a", updated_at: after(AHEAD, 1) })],
          hostCredentials: [expect.objectContaining({ id: "team-a", updated_at: after(AHEAD, 1) })],
        },
      ]);
      expect(open(harness.server.privateRow(TEAM_ID, "hostPrefs", "team-a")!.encrypted_payload, PERSONAL_KEY)).toMatchObject({
        favorite: null,
        agentForwarding: true,
      });
      expect(serverCredentials()).toBe("from-this-device");
      // 내 다른 기기가 무엇이든 다시 바꿔 내 칸을 다시 받아도 이 기기에서 고친 것이 남는다.
      harness.server.putPrivate(TEAM_ID, "workspacePrefs", "ws-1", { id: "ws-1", favorite: true, updatedAt: AHEAD }, AHEAD);
      await harness.tickLoops();
      expect(catalog.getHost("team-a")).toMatchObject({ favorite: null, agentForwarding: true });
      expect(catalog.getMyHostCredentials("team-a")).toEqual(credentialsOf("from-this-device"));
    });

    it("clears what came from it, then sets it again here", async () => {
      const { harness, catalog, sent, serverCredentials } = await receivedFromFastDevice();

      catalog.setMyHostCredentials("team-a", null);
      await harness.service.pushDirty();
      expect(sent()).toEqual([
        { hostCredentials: [expect.objectContaining({ id: "team-a", deleted_at: after(AHEAD, 1) })] },
      ]);
      expect(serverCredentials()).toBe("(deleted)");

      // 올린 지움은 이 기기에 남지 않는다 — 그래도 다시 둔 것이 그 지움보다 뒤라 올라간다.
      catalog.setMyHostCredentials("team-a", credentialsOf("set-again"));
      await harness.service.pushDirty();
      expect(sent()[1]).toEqual({ hostCredentials: [expect.objectContaining({ id: "team-a", updated_at: after(AHEAD, 2) })] });
      expect(serverCredentials()).toBe("set-again");
      await harness.tickLoops();
      expect(catalog.getMyHostCredentials("team-a")).toEqual(credentialsOf("set-again"));
    });

    it("sets again here what it cleared", async () => {
      const { harness, catalog, sent, serverCredentials } = await receivedFromFastDevice();
      const DELETED_AHEAD = after(AHEAD, 30_000);
      harness.server.deletePrivate(TEAM_ID, "hostCredentials", "team-a", DELETED_AHEAD);
      await harness.tickLoops();
      expect(catalog.getMyHostCredentials("team-a")).toBeNull();

      catalog.setMyHostCredentials("team-a", credentialsOf("set-here"));
      await harness.service.pushDirty();

      expect(sent()).toEqual([
        { hostCredentials: [expect.objectContaining({ id: "team-a", updated_at: after(DELETED_AHEAD, 1) })] },
      ]);
      expect(serverCredentials()).toBe("set-here");
      await harness.tickLoops();
      expect(catalog.getMyHostCredentials("team-a")).toEqual(credentialsOf("set-here"));
    });
  });

  it("only pulls for a read-only member: nothing goes up, leftovers go back to the server's copy, my own slot still goes up", async () => {
    const harness = await createSyncedTeam();
    const root = harness.vaultRoot.teamVaultRoot(TEAM_ID);
    // 멤버였을 때 고쳐 둔 것이 올라가기 전에 읽기 전용이 됐다.
    new harness.database.HostRepository(root).update("team-a", sshDraft("edited while member"));
    new harness.database.SyncOutboxRepository(root).upsertDeletion("hosts", "team-b");
    harness.server.teams.get(TEAM_ID)!.members.get("user-1")!.role = "viewer";
    harness.storage.upsertTeamInfo(TEAM_ID, { ...harness.storage.getTeamState(TEAM_ID)!.info, role: "viewer" });
    harness.catalog().setHostFavorite("team-a", true);

    await harness.service.pushDirty();

    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toEqual([]);
    const team = harness.storage.getState().teams[TEAM_ID];
    expect(team.data.hosts.map((record) => record.label).sort()).toEqual(["team-a", "team-b"]);
    expect(team.data.syncOutbox).toEqual([]);
    // 내 칸은 읽기 전용도 올린다 — 서버도 받는다.
    expect(harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/me`)).toHaveLength(1);
    expect(harness.catalog().getHost("team-a")).toMatchObject({ favorite: true, label: "team-a" });

    // 맞춰진 뒤에는 묻지도 않는다.
    harness.server.requests.length = 0;
    await harness.service.pushDirty();
    expect(harness.server.requests).toEqual([]);
  });

  it("makes no group records for a read-only member, where a member would", async () => {
    const harness = await createSyncedTeam([host("team-a", { groupName: "ops" })]);
    const team = harness.server.teams.get(TEAM_ID)!;
    // 다음 받기에서, 멤버는 호스트만 있던 그룹 경로를 그룹 레코드로 만들어 올린다.
    harness.server.putRecord(TEAM_ID, "hosts", "team-c", host("team-c"), harness.teamKey);
    await harness.tickLoops();
    expect(harness.storage.getState().teams[TEAM_ID].data.groups.map((group) => group.path)).toEqual(["ops"]);
    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toHaveLength(1);

    // 읽기 전용이 되면 서버에 있는 그대로 받기만 한다 — 그룹 레코드를 만들지도, 올리지도 않는다.
    team.records.delete("groups");
    team.members.get("user-1")!.role = "viewer";
    team.infoRevision += 1;
    await harness.tickLoops();
    expect(harness.storage.getTeamState(TEAM_ID)?.info.role).toBe("viewer");
    harness.server.requests.length = 0;
    harness.server.putRecord(TEAM_ID, "hosts", "team-d", host("team-d"), harness.teamKey);
    await harness.tickLoops();
    expect(harness.storage.getState().teams[TEAM_ID].data.groups).toEqual([]);
    // 맞춰진 뒤의 받기는 한 번이다 — 그룹을 만들었다가 서버 것으로 되돌리느라 다시 받지 않는다.
    harness.server.requests.length = 0;
    harness.server.putRecord(TEAM_ID, "hosts", "team-e", host("team-e"), harness.teamKey);
    await harness.tickLoops();
    expect(harness.server.requestsTo("GET", `/teams/${TEAM_ID}/sync`)).toHaveLength(1);
    expect(harness.storage.getState().teams[TEAM_ID].data.hosts.map((record) => record.id).sort()).toEqual([
      "team-a",
      "team-c",
      "team-d",
      "team-e",
    ]);
    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toEqual([]);
  });

  // 두 멤버가 서로 받기 전에 같은 이름의 그룹을 만들면 서버에 같은 경로 레코드가 둘이다. 화면엔 하나로 보이지만 이름
  // 바꾸기·옮기기가 막혔다. 받으면 정해진 규칙(id 가 가장 작은 것)으로 하나만 남기고 나머지는 지움으로
  // 올린다 — 그 레코드를 시계 빠른 멤버가 만들었어도 지움이 그 뒤로 적혀 서버가 받는다.
  describe("two groups with the same path", () => {
    const AHEAD = "2026-10-19T09:00:00.000Z";
    const prod = (id: string, updatedAt: string) => ({
      id,
      name: "prod",
      path: "prod",
      parentPath: null,
      createdAt: updatedAt,
      updatedAt,
    });
    const groupIds = (harness: Awaited<ReturnType<typeof createSyncedTeam>>) =>
      harness.storage.getState().teams[TEAM_ID].data.groups.map((group) => group.id).sort();

    it("keeps the smallest id and deletes the other on the server, even one made on a clock running ahead", async () => {
      const harness = await createSyncedTeam();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-19T06:00:00.000Z"));
      harness.server.putRecord(TEAM_ID, "groups", "g-b", prod("g-b", AHEAD), harness.teamKey, AHEAD);
      harness.server.putRecord(TEAM_ID, "groups", "g-a", prod("g-a", T0), harness.teamKey, T0);

      await harness.tickLoops();
      expect(groupIds(harness)).toEqual(["g-a"]);
      // 받은 뒤 고친 것은 이어 거는 올리기가 보낸다(워크스페이스 경로를 옮길 때와 같은 길) — 그것이 끝나기를 기다린다.
      await harness.service.pushDirty();

      expect(groupIds(harness)).toEqual(["g-a"]);
      const posts = harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`);
      expect(posts).toHaveLength(1);
      expect(posts[0].body.groups).toEqual([
        expect.objectContaining({ id: "g-b", deleted_at: "2026-10-19T09:00:00.001Z" }),
      ]);
      expect(harness.server.teams.get(TEAM_ID)!.records.get("groups")!.get("g-b")!.deleted_at).toBeTruthy();
      expect(harness.storage.getState().teams[TEAM_ID].data.syncOutbox).toEqual([]);

      // 다음 받기가 되살리지 않고, 더 보낼 것도 없다.
      harness.server.requests.length = 0;
      harness.server.putRecord(TEAM_ID, "hosts", "team-c", host("team-c"), harness.teamKey);
      await harness.tickLoops();
      expect(groupIds(harness)).toEqual(["g-a"]);
      expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toEqual([]);
    });

    it("leaves them as they came for a read-only member — it cannot send the deletion", async () => {
      const harness = await createSyncedTeam();
      harness.server.teams.get(TEAM_ID)!.members.get("user-1")!.role = "viewer";
      harness.storage.upsertTeamInfo(TEAM_ID, { ...harness.storage.getTeamState(TEAM_ID)!.info, role: "viewer" });
      harness.server.putRecord(TEAM_ID, "groups", "g-b", prod("g-b", T0), harness.teamKey);
      harness.server.putRecord(TEAM_ID, "groups", "g-a", prod("g-a", T0), harness.teamKey);

      await harness.tickLoops();

      expect(groupIds(harness)).toEqual(["g-a", "g-b"]);
      expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toEqual([]);
      expect(harness.storage.getState().teams[TEAM_ID].data.syncOutbox).toEqual([]);
    });
  });

  it("takes in a host key my other device trusted while read-only, and uses it here", async () => {
    const harness = await createSyncedTeam();
    harness.server.teams.get(TEAM_ID)!.members.get("user-1")!.role = "viewer";
    harness.storage.upsertTeamInfo(TEAM_ID, { ...harness.storage.getTeamState(TEAM_ID)!.info, role: "viewer" });
    const trusted = {
      id: "kh-mine",
      host: "team-a.example.com",
      port: 22,
      algorithm: "ssh-ed25519",
      publicKeyBase64: "AAAA-mine",
      fingerprintSha256: "SHA256:mine",
      createdAt: "2026-10-26T00:00:00.000Z",
      lastSeenAt: "2026-10-26T00:00:00.000Z",
      updatedAt: "2026-10-26T00:00:00.000Z",
    };
    harness.server.putPrivate(
      TEAM_ID,
      "hostPrefs",
      "team-a",
      { id: "team-a", favorite: null, agentForwarding: null, knownHosts: [trusted], updatedAt: "2026-10-26T00:00:00.000Z" },
      "2026-10-26T00:00:00.000Z",
    );

    await harness.tickLoops();

    const knownHosts = harness.catalog().scopeOfHost("team-a").knownHosts;
    expect(knownHosts.getByHostPortAlgorithm("team-a.example.com", 22, "ssh-ed25519")).toEqual(trusted);
  });

  it("joins a read-only link as read-only at once, and takes the role the server gives when the join finishes later", async () => {
    const harness = await createHarness();
    const teamDek = createTeamDek();
    const secret = createTeamInviteSecret();
    const team = harness.server.addTeam(TEAM_ID, "Acme", null);
    team.members.set("owner-1", harness.server.newMember("owner", "owner-wrapped"));
    harness.server.invites.set("viewer-code", {
      code: "viewer-code",
      teamId: TEAM_ID,
      box: sealTeamInviteBox({ secret, teamId: TEAM_ID, teamDek, expiresAt: "2099-01-01T00:00:00.000Z" }),
      sealedSecret: null,
      role: "viewer",
      tokenHash: hashTeamInviteJoinToken(deriveTeamInviteJoinToken(secret)),
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdBy: "owner-1",
      revokedAt: null,
      useCount: 0,
    });
    const link = formatTeamInviteLink(SERVER, "viewer-code", secret);
    // 팀 키 사본을 올리다 끊긴다 — 참여는 다음에 마저 한다.
    harness.server.failNextKeyUpload = true;
    await expect(harness.service.joinWithLink(link)).rejects.toThrow();
    expect(harness.storage.getTeamState(TEAM_ID)?.info.role).toBe("viewer");

    // 그 사이 소유자가 멤버로 올렸다. 마저 들어갈 때 서버가 지금 역할을 준다.
    team.members.get("user-1")!.role = "member";
    await harness.service.refreshTeams();
    expect(harness.storage.getTeamState(TEAM_ID)?.info).toMatchObject({ role: "member", wrappedTeamDek: expect.any(String) });
  });

  it("keeps the role the server gave at the join, even if the link changed after the join card", async () => {
    const harness = await createHarness();
    const teamDek = createTeamDek();
    const secret = createTeamInviteSecret();
    const team = harness.server.addTeam(TEAM_ID, "Acme", null);
    team.members.set("owner-1", harness.server.newMember("owner", "owner-wrapped"));
    const invite = {
      code: "changing-code",
      teamId: TEAM_ID,
      box: sealTeamInviteBox({ secret, teamId: TEAM_ID, teamDek, expiresAt: "2099-01-01T00:00:00.000Z" }),
      sealedSecret: null,
      role: "viewer" as const,
      tokenHash: hashTeamInviteJoinToken(deriveTeamInviteJoinToken(secret)),
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdBy: "owner-1",
      revokedAt: null,
      useCount: 0,
    };
    harness.server.invites.set(invite.code, invite);
    // 참여 카드(읽기 전용)를 받은 뒤, 들어가기 직전에 서버 쪽 역할이 바뀐다.
    harness.server.beforeJoin = () => {
      harness.server.invites.get(invite.code)!.role = "member";
    };

    await harness.service.joinWithLink(formatTeamInviteLink(SERVER, invite.code, secret));

    expect(harness.storage.getTeamState(TEAM_ID)?.info.role).toBe("member");
  });

  it("forgets a team the server no longer lists, along with its pending join link", async () => {
    const harness = await createSyncedTeam();
    await harness.secretStore.save(harness.pendingTeamJoinAccount(TEAM_ID), "leftover");
    harness.server.teams.get(TEAM_ID)!.members.delete("user-1");

    await harness.service.refreshTeams();

    expect(harness.storage.getState().teams).toEqual({});
    await expect(harness.secretStore.load(harness.pendingTeamJoinAccount(TEAM_ID))).resolves.toBeNull();
    expect(harness.activeLoops()).toBe(0);
    expect(harness.onChanged).toHaveBeenCalled();
    // 지우기 직전에 그 팀 호스트를 실어 알린다 — 그 호스트의 열린 연결을 닫는다(main.ts).
    expect(harness.forgotten).toEqual(FORGOTTEN);
  });

  it("wipes every team's local copy and pending links on sign-out", async () => {
    const harness = await createSyncedTeam();
    await harness.secretStore.save(harness.pendingTeamJoinAccount(TEAM_ID), "pending");
    harness.catalog().setHostFavorite("team-a", true);

    await harness.service.purgeAll();

    expect(harness.forgotten).toEqual(FORGOTTEN);
    expect(harness.storage.getState().teams).toEqual({});
    await expect(harness.secretStore.load(harness.pendingTeamJoinAccount(TEAM_ID))).resolves.toBeNull();
    expect(harness.activeLoops()).toBe(0);
    expect(harness.onChanged).toHaveBeenCalled();
    // 서버의 원본은 그대로다 — 다시 로그인하면 받는다.
    expect(harness.server.teams.get(TEAM_ID)!.records.get("hosts")!.size).toBe(2);
  });

  it("forgets a team when its watch answers 404", async () => {
    const harness = await createSyncedTeam();
    harness.server.teams.delete(TEAM_ID);

    await harness.tickLoops();

    expect(harness.storage.getState().teams).toEqual({});
    expect(harness.activeLoops()).toBe(0);
    expect(harness.service.listStatuses()).toEqual({});
    expect(harness.forgotten).toEqual(FORGOTTEN);
  });

  it("tells which hosts it forgets when the team is left or deleted here", async () => {
    const harness = await createSyncedTeam();

    await harness.service.forgetTeamLocally(TEAM_ID);

    expect(harness.forgotten).toEqual(FORGOTTEN);
    expect(harness.storage.getState().teams).toEqual({});
  });

  it("finishes joining on the next start when the key upload did not happen", async () => {
    const harness = await createHarness();
    const teamDek = createTeamDek();
    const secret = createTeamInviteSecret();
    const team = harness.server.addTeam(TEAM_ID, "Acme", null);
    team.members.set("owner-1", harness.server.newMember("owner", "owner-wrapped"));
    harness.server.putRecord(TEAM_ID, "hosts", "team-a", host("team-a"), Buffer.from(teamDek).toString("base64"));
    harness.server.invites.set("invite-code-1", {
      code: "invite-code-1",
      teamId: TEAM_ID,
      box: sealTeamInviteBox({ secret, teamId: TEAM_ID, teamDek, expiresAt: "2099-01-01T00:00:00.000Z" }),
      sealedSecret: null,
      role: "member",
      tokenHash: hashTeamInviteJoinToken(deriveTeamInviteJoinToken(secret)),
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdBy: "owner-1",
      revokedAt: null,
      useCount: 0,
    });
    const link = formatTeamInviteLink(SERVER, "invite-code-1", secret);
    // 참여는 됐는데 사본을 올리다 실패했다(그 사이 앱이 꺼진 것과 같다).
    harness.server.failNextKeyUpload = true;
    await expect(harness.service.joinWithLink(link)).rejects.toThrow();
    await expect(harness.secretStore.load(harness.pendingTeamJoinAccount(TEAM_ID))).resolves.toBe(link);
    expect(harness.server.teams.get(TEAM_ID)!.members.get("user-1")!.wrapped).toBe("");

    // 다음 팀 목록 읽기(앱을 다시 켰을 때)가 기억해 둔 링크로 마저 들어간다.
    await harness.service.refreshTeams();

    const member = harness.server.teams.get(TEAM_ID)!.members.get("user-1")!;
    expect(unwrapTeamDek(member.wrapped, Buffer.from(PERSONAL_KEY, "base64"), TEAM_ID)).toEqual(teamDek);
    const keyUploads = harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/key`);
    expect(keyUploads.at(-1)?.headers.get("X-Dolgate-Vault-Epoch")).toBe("3");
    await expect(harness.secretStore.load(harness.pendingTeamJoinAccount(TEAM_ID))).resolves.toBeNull();
    expect(harness.storage.getTeamState(TEAM_ID)?.info.wrappedTeamDek).toBe(member.wrapped);
    await harness.tickLoops();
    expect(harness.storage.getState().teams[TEAM_ID].data.hosts.map((record) => record.id)).toEqual(["team-a"]);
  });

  it("keeps teams open after the sync password changes, because the personal key itself stays", async () => {
    const harness = await createSyncedTeam();
    // 비밀번호를 바꾸면 KEK 와 세대가 바뀌고 DEK 는 그대로다. 메모리의 팀 키·감시는 새 세대로 다시 연다.
    harness.context.vaultEpoch = 4;
    harness.context.accessToken = "access-2";

    await harness.service.refreshTeams();
    await harness.tickLoops();
    harness.catalog().setHostFavorite("team-a", true);
    await harness.service.pushDirty();

    expect(harness.service.listStatuses()[TEAM_ID]).toEqual({ state: "ready", errorMessage: null });
    expect(harness.activeLoops()).toBe(1);
    expect(harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/me`).at(-1)?.headers.get("X-Dolgate-Vault-Epoch")).toBe("4");
  });

  it("starts watching again after the vault is locked and unlocked", async () => {
    const harness = await createSyncedTeam();
    harness.vault.status = "locked";

    // 잠긴 동안 대기 루프는 스스로 내려놓는다.
    await harness.tickLoops();
    expect(harness.activeLoops()).toBe(0);
    await harness.service.refreshTeams();
    expect(harness.activeLoops()).toBe(0);

    // 다시 열면(첫 개인 pull 이 팀 목록을 다시 읽는다) 새 루프로 이어 받는다.
    harness.vault.status = "unlocked";
    harness.server.putRecord(TEAM_ID, "hosts", "team-c", host("team-c"), harness.teamKey);
    await harness.service.refreshTeams();
    expect(harness.activeLoops()).toBe(1);
    await harness.tickLoops();
    expect(harness.storage.getState().teams[TEAM_ID].data.hosts.map((record) => record.id).sort()).toEqual([
      "team-a",
      "team-b",
      "team-c",
    ]);
  });

  it("stops only the team whose key does not open with my personal key", async () => {
    const harness = await createHarness();
    const goodDek = createTeamDek();
    harness.server.addTeam(TEAM_ID, "Good", wrapTeamDek(goodDek, Buffer.from(PERSONAL_KEY, "base64"), TEAM_ID));
    // 초기화 전 개인 DEK 로 감싼 사본 같은 것.
    harness.server.addTeam(OTHER_TEAM_ID, "Stale", wrapTeamDek(createTeamDek(), Buffer.alloc(32, 9), OTHER_TEAM_ID));
    harness.server.putRecord(TEAM_ID, "hosts", "team-a", host("team-a"), Buffer.from(goodDek).toString("base64"));

    await harness.service.refreshTeams();
    await harness.tickLoops();

    expect(harness.service.listStatuses()).toEqual({
      [TEAM_ID]: { state: "ready", errorMessage: null },
      [OTHER_TEAM_ID]: { state: "needs-rejoin", errorMessage: expect.any(String) },
    });
    expect(harness.activeLoops()).toBe(1);
    expect(harness.storage.getState().teams[TEAM_ID].data.hosts.map((record) => record.id)).toEqual(["team-a"]);
    expect(harness.storage.getState().teams[OTHER_TEAM_ID].data.hosts).toEqual([]);
  });

  it("does not overwrite a local edit made while a pull was in flight", async () => {
    const harness = await createSyncedTeam([host("team-a")]);
    const hosts = new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID));
    hosts.update("team-a", sshDraft("first"));
    // 첫 편집을 올리고 서버 사본을 받는 사이에 또 고친다.
    harness.server.beforeRecordsResponse = () => {
      hosts.update("team-a", sshDraft("second"));
    };

    await harness.service.pushDirty();
    await harness.service.pushDirty();

    const rows = harness.server.teams.get(TEAM_ID)!.records.get("hosts")!;
    expect(open(rows.get("team-a")!.encrypted_payload, harness.teamKey)).toMatchObject({ label: "second" });
    expect(harness.storage.getState().teams[TEAM_ID].data.hosts.map((record) => record.label)).toEqual(["second"]);
  });

  it("asks only for what the watch says changed and sends nothing when nothing did", async () => {
    const harness = await createSyncedTeam();

    await harness.tickLoops();
    expect(harness.server.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `GET /teams/${TEAM_ID}/sync/watch`,
    ]);

    harness.server.putRecord(TEAM_ID, "hosts", "team-c", host("team-c"), harness.teamKey);
    harness.server.requests.length = 0;
    await harness.tickLoops();
    expect(harness.server.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `GET /teams/${TEAM_ID}/sync/watch`,
      `GET /teams/${TEAM_ID}/sync`,
    ]);
    expect(harness.storage.getState().teams[TEAM_ID].data.hosts.map((record) => record.id).sort()).toEqual([
      "team-a",
      "team-b",
      "team-c",
    ]);
  });
});

// 위에서 빠졌던 기능 경로들. 받기·올리기의 바깥쪽 규칙(개인 pull 과 같은 규칙, 실패를 팀 하나에 가두기,
// 사람마다 다른 값 정리, 나중에 쓴 것이 이기기)을 하나씩 본다.
describe("TeamSyncService feature paths", () => {
  const LATER = "2026-10-19T01:00:00.000Z";
  const workspace = (id: string, groupName: string, updatedAt = T0) => ({
    version: 1,
    id,
    name: id,
    root: {
      id: "workspace-root",
      kind: "split",
      axis: "horizontal",
      ratio: 0.5,
      first: { id: "pane-host", kind: "leaf", target: { kind: "host", hostId: "team-a", label: "A" } },
      second: { id: "pane-local", kind: "leaf", target: { kind: "local", label: "Local shell" } },
    },
    favorite: false,
    groupName,
    lastOpenedAt: null,
    createdAt: T0,
    updatedAt,
  });

  async function addSecondTeam(harness: Awaited<ReturnType<typeof createSyncedTeam>>) {
    const otherDek = createTeamDek();
    harness.server.addTeam(OTHER_TEAM_ID, "Other", wrapTeamDek(otherDek, Buffer.from(PERSONAL_KEY, "base64"), OTHER_TEAM_ID));
    await harness.service.refreshTeams();
    await harness.tickLoops();
    return Buffer.from(otherDek).toString("base64");
  }

  it("moves a team workspace along when another member renames its group, and pushes that back", async () => {
    // 그룹·호스트·워크스페이스가 함께 올라가 있는 팀(실제 앱은 그룹 레코드를 호스트와 같이 올린다).
    const harness = await createHarness();
    const teamDek = createTeamDek();
    const teamKey = Buffer.from(teamDek).toString("base64");
    harness.server.addTeam(TEAM_ID, "Acme", wrapTeamDek(teamDek, Buffer.from(PERSONAL_KEY, "base64"), TEAM_ID));
    const group = { id: "group-ops", name: "ops", path: "ops", parentPath: null, createdAt: T0, updatedAt: T0 };
    harness.server.putRecord(TEAM_ID, "groups", group.id, group, teamKey);
    harness.server.putRecord(TEAM_ID, "hosts", "team-a", host("team-a", { groupName: "ops" }), teamKey);
    harness.server.putRecord(TEAM_ID, "workspaces", "ws-1", workspace("ws-1", "ops"), teamKey);
    await harness.service.refreshTeams();
    await harness.tickLoops();
    expect(harness.storage.getState().teams[TEAM_ID].data.groups.map((record) => record.id)).toEqual(["group-ops"]);

    // 다른 멤버가 그룹 이름을 바꿨다(그 그룹의 호스트도 옮겨 올렸다). 워크스페이스는 안 옮겼다.
    harness.server.putRecord(TEAM_ID, "groups", group.id, { ...group, name: "infra", path: "infra", updatedAt: LATER }, teamKey, LATER);
    harness.server.putRecord(TEAM_ID, "hosts", "team-a", host("team-a", { groupName: "infra", updatedAt: LATER }), teamKey, LATER);
    await harness.tickLoops();
    await harness.service.pushDirty();

    expect(harness.storage.getState().teams[TEAM_ID].data.savedWorkspaces[0]).toMatchObject({ id: "ws-1", groupName: "infra" });
    const row = harness.server.teams.get(TEAM_ID)!.records.get("workspaces")!.get("ws-1")!;
    expect(open(row.encrypted_payload, teamKey)).toMatchObject({ groupName: "infra" });
  });

  it("leaves host kinds this build does not know on the server, untouched", async () => {
    const harness = await createSyncedTeam([host("team-a")]);
    harness.server.putRecord(TEAM_ID, "hosts", "future", { id: "future", kind: "quantum", label: "q", createdAt: T0, updatedAt: T0 }, harness.teamKey);
    const before = { ...harness.server.teams.get(TEAM_ID)!.records.get("hosts")!.get("future")! };
    await harness.tickLoops();

    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-a", sshDraft("renamed"));
    await harness.service.pushDirty();

    expect(harness.storage.getState().teams[TEAM_ID].data.hosts.map((record) => record.id)).toEqual(["team-a"]);
    expect(harness.server.teams.get(TEAM_ID)!.records.get("hosts")!.get("future")).toEqual(before);
  });

  // 팀에는 설정만 담는다. 키를 실어 보낸 멤버(옛 앱)가 있어도 tailnet auth key 와 AWS 정적 키는 사람 것이라 버린다.
  it("receives a team's tailnet and AWS profile settings, dropping the keys someone sent along", async () => {
    const harness = await createSyncedTeam([]);
    harness.server.putRecord(
      TEAM_ID,
      "tailnets",
      "tailnet-team",
      { id: "tailnet-team", label: "Team", authKey: "tskey-team", createdAt: T0, updatedAt: T0 },
      harness.teamKey,
    );
    harness.server.putRecord(
      TEAM_ID,
      "awsProfiles",
      "aws-team",
      { id: "aws-team", name: "team-prod", kind: "static", accessKeyId: "AKIA-TEAM", secretAccessKey: "team-secret", updatedAt: T0 },
      harness.teamKey,
    );

    await harness.tickLoops();

    const root = harness.vaultRoot.teamVaultRoot(TEAM_ID);
    expect(new harness.database.TailnetRepository(root).readAuthKey("tailnet-team")).toBeNull();
    expect(new harness.database.AwsProfileRepository(root).getPayloadById("aws-team")).toMatchObject({
      name: "team-prod",
      accessKeyId: "",
      secretAccessKey: "",
    });
    const state = harness.storage.getState();
    expect(state.teams[TEAM_ID].data.tailnets).toEqual([
      expect.objectContaining({ id: "tailnet-team", label: "Team", hasAuthKey: false }),
    ]);
    expect(state.teams[TEAM_ID].data.awsProfiles).toEqual([expect.objectContaining({ id: "aws-team", name: "team-prod" })]);
    expect(state.teams[TEAM_ID].secure.tailnetAuthKeysById).toEqual({});
    expect(JSON.stringify(state)).not.toMatch(/tskey-team|AKIA-TEAM|team-secret/);
    // 개인 쪽에도, 내 개인 칸에도 아무것도 들어오지 않는다(남이 보낸 키는 내 것이 아니다).
    expect(state.secure.tailnetAuthKeysById).toEqual({});
    expect(state.secure.managedAwsProfilesById).toEqual({});
    expect(state.teams[TEAM_ID].private).not.toHaveProperty("tailnetCredentials");
    expect(state.teams[TEAM_ID].private).not.toHaveProperty("awsProfileCredentials");
  });

  it("follows a rename and a role change made by someone else, reading only the team info", async () => {
    const harness = await createSyncedTeam();
    const team = harness.server.teams.get(TEAM_ID)!;
    team.name = "Acme Ops";
    team.members.get("user-1")!.role = "member";
    team.infoRevision += 1;

    await harness.tickLoops();

    expect(harness.storage.getTeamState(TEAM_ID)?.info).toMatchObject({ name: "Acme Ops", role: "member" });
    expect(harness.onChanged).toHaveBeenCalled();
    // 팀 정보만 바뀌었으니 레코드와 개인 칸은 다시 받지 않는다.
    expect(harness.server.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      `GET /teams/${TEAM_ID}/sync/watch`,
      "GET /teams",
    ]);
  });

  it("gives up a pending join whose link was revoked or whose box has expired", async () => {
    const harness = await createHarness();
    const join = (teamId: string, code: string, inviteExpiresAt: string, boxExpiresAt: string, revoked: boolean) => {
      const team = harness.server.addTeam(teamId, teamId, null);
      team.members.set("owner-1", harness.server.newMember("owner", "owner-wrapped"));
      team.members.set("user-1", harness.server.newMember("member"));
      const secret = createTeamInviteSecret();
      harness.server.invites.set(code, {
        code,
        teamId,
        box: sealTeamInviteBox({ secret, teamId, teamDek: createTeamDek(), expiresAt: boxExpiresAt }),
        sealedSecret: null,
        role: "member",
        tokenHash: hashTeamInviteJoinToken(deriveTeamInviteJoinToken(secret)),
        expiresAt: inviteExpiresAt,
        createdBy: "owner-1",
        revokedAt: revoked ? T0 : null,
        useCount: 0,
      });
      return harness.secretStore.save(harness.pendingTeamJoinAccount(teamId), formatTeamInviteLink(SERVER, code, secret));
    };
    // 소유자가 링크를 취소했다.
    await join(TEAM_ID, "revoked-code", "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z", true);
    // 서버는 아직 받아 주지만 상자 안의 기한이 지났다(앱이 거절해야 한다).
    await join(OTHER_TEAM_ID, "stale-box-code", "2099-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z", false);

    await harness.service.refreshTeams();

    expect(harness.service.listStatuses()).toEqual({
      [TEAM_ID]: { state: "needs-rejoin", errorMessage: expect.any(String) },
      [OTHER_TEAM_ID]: { state: "needs-rejoin", errorMessage: expect.any(String) },
    });
    await expect(harness.secretStore.load(harness.pendingTeamJoinAccount(TEAM_ID))).resolves.toBeNull();
    await expect(harness.secretStore.load(harness.pendingTeamJoinAccount(OTHER_TEAM_ID))).resolves.toBeNull();
    expect(harness.activeLoops()).toBe(0);
    expect(harness.server.requests.filter((request) => request.method === "PUT")).toEqual([]);
  });

  it("stops only the team whose data this build is too old for", async () => {
    const harness = await createSyncedTeam();
    await addSecondTeam(harness);
    harness.server.outdatedTeams.add(OTHER_TEAM_ID);
    harness.server.putRecord(OTHER_TEAM_ID, "hosts", "other-new", host("other-new"), Buffer.alloc(32).toString("base64"));

    await harness.tickLoops();

    expect(harness.service.listStatuses()).toEqual({
      [TEAM_ID]: { state: "ready", errorMessage: null },
      [OTHER_TEAM_ID]: { state: "outdated", errorMessage: expect.any(String) },
    });
    expect(harness.activeLoops()).toBe(1);
  });

  it("keeps the team records going when my private slot is refused for an old vault epoch", async () => {
    const harness = await createSyncedTeam();
    harness.server.rejectPrivateEpoch = true;
    harness.catalog().setHostFavorite("team-a", true);
    new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID)).update("team-b", sshDraft("renamed"));

    await expect(harness.service.pushDirty()).resolves.toBeUndefined();

    expect(harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`)).toHaveLength(1);
    expect(harness.service.listStatuses()[TEAM_ID]).toEqual({ state: "error", errorMessage: expect.any(String) });
    // 내 값은 그대로 남아 있다 — 볼트를 다시 열면 올린다.
    expect(harness.storage.readTeamMemberPrefs(TEAM_ID)?.hostPrefs).toEqual([expect.objectContaining({ id: "team-a", favorite: true })]);
  });

  it("drops my values for a team host someone removed, and tells my other devices", async () => {
    const harness = await createSyncedTeam();
    harness.catalog().setHostFavorite("team-b", true);
    await harness.service.pushDirty();

    harness.server.deleteRecord(TEAM_ID, "hosts", "team-b", LATER);
    await harness.tickLoops();

    expect(harness.storage.readTeamMemberPrefs(TEAM_ID)?.hostPrefs).toEqual([]);
    const row = harness.server.teams.get(TEAM_ID)!.members.get("user-1")!.private.get("hostPrefs")!.get("team-b")!;
    expect(row).toMatchObject({ encrypted_payload: "", deleted_at: expect.any(String) });
  });

  it("settles two members' edits of the same host on whichever came later", async () => {
    const harness = await createSyncedTeam([host("team-a")]);
    const hosts = new harness.database.HostRepository(harness.vaultRoot.teamVaultRoot(TEAM_ID));
    const label = () => harness.storage.getState().teams[TEAM_ID].data.hosts[0].label;
    const serverLabel = () =>
      open(harness.server.teams.get(TEAM_ID)!.records.get("hosts")!.get("team-a")!.encrypted_payload, harness.teamKey).label;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // 다른 멤버가 나보다 나중에 고쳤다 — 그쪽이 이긴다.
      vi.setSystemTime(new Date("2026-10-19T02:00:00.000Z"));
      hosts.update("team-a", sshDraft("mine"));
      harness.server.putRecord(TEAM_ID, "hosts", "team-a", host("team-a", { label: "theirs", updatedAt: "2026-10-19T03:00:00.000Z" }), harness.teamKey, "2026-10-19T03:00:00.000Z");
      await harness.service.pushDirty();
      expect([label(), serverLabel()]).toEqual(["theirs", "theirs"]);

      // 내가 나중에 고쳤다 — 내 것이 이긴다.
      vi.setSystemTime(new Date("2026-10-19T05:00:00.000Z"));
      hosts.update("team-a", sshDraft("mine-later"));
      harness.server.putRecord(TEAM_ID, "hosts", "team-a", host("team-a", { label: "theirs-earlier", updatedAt: "2026-10-19T04:00:00.000Z" }), harness.teamKey, "2026-10-19T04:00:00.000Z");
      await harness.service.pushDirty();
      expect([label(), serverLabel()]).toEqual(["mine-later", "mine-later"]);
    } finally {
      vi.useRealTimers();
    }
  });
});


describe("TeamSyncService availability", () => {
  // 서버 하나만 /api/info 와 /teams 의 답을 바꾼다. 나머지는 가짜 서버가 그대로 받는다.
  const answerFor = (
    harness: Awaited<ReturnType<typeof createHarness>>,
    pathname: string,
    status: number,
    body: unknown,
  ) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        if (new URL(String(input)).pathname === pathname) {
          harness.server.requests.push({
            method: (init?.method ?? "GET").toUpperCase(),
            path: pathname,
            headers: new Headers(),
            body: {},
          });
          return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        }
        return harness.server.handle(input, init);
      }),
    );
  };

  it("says teams are usable on an E2EE vault and a server that knows teams, asking the server once", async () => {
    const harness = await createSyncedTeam();
    const loopsBefore = harness.activeLoops();

    await expect(harness.service.getAvailability()).resolves.toEqual({ available: true });
    // 화면은 팀 관리(TeamService)를 거쳐 묻는다.
    await expect(harness.teams.getAvailability()).resolves.toEqual({ available: true });

    // 팀 목록 읽기 때 이미 물었다 — 같은 서버면 다시 묻지 않는다. 감시·팀 키도 건드리지 않는다.
    expect(harness.server.requestsTo("GET", "/api/info")).toHaveLength(0);
    expect(harness.activeLoops()).toBe(loopsBefore);
  });

  it("says why teams cannot be used, without asking the server when the account or vault rules it out", async () => {
    const harness = await createHarness();
    const signedIn = harness.auth.getState;

    harness.auth.getState = () => ({ status: "local-only" });
    await expect(harness.service.getAvailability()).resolves.toEqual({ available: false, reason: "signed-out" });
    await expect(harness.teams.getAvailability()).resolves.toEqual({ available: false, reason: "signed-out" });
    harness.auth.getState = signedIn;

    harness.vault.status = "locked";
    await expect(harness.service.getAvailability()).resolves.toEqual({ available: false, reason: "vault-locked" });
    harness.vault.status = "unlocked";

    // 옛 볼트는 서버가 DEK 를 안다 — 팀 키를 감쌀 수 없다.
    harness.context.vaultEpoch = null;
    await expect(harness.service.getAvailability()).resolves.toEqual({ available: false, reason: "unsupported-vault" });

    expect(harness.server.requestsTo("GET", "/api/info")).toHaveLength(0);
  });

  it("says the server does not know teams when its info says so", async () => {
    const harness = await createHarness();
    answerFor(harness, "/api/info", 200, { capabilities: { teams: { enabled: false } } });

    await expect(harness.service.getAvailability()).resolves.toEqual({
      available: false,
      reason: "server-unsupported",
    });
    await harness.service.getAvailability();
    expect(harness.server.requestsTo("GET", "/api/info")).toHaveLength(1);
  });

  it("remembers that an old server turned the team list away", async () => {
    const harness = await createHarness();
    answerFor(harness, "/teams", 404, { error: "not found" });

    await harness.service.refreshTeams();

    await expect(harness.service.getAvailability()).resolves.toEqual({
      available: false,
      reason: "server-unsupported",
    });
  });
});
