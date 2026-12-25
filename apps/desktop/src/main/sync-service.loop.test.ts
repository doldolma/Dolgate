import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changedFields, listChangeSets, stamped, type ChangeLog, type HostRecord, type SyncRecord } from "@shared";
import type { AuthSyncContext } from "./auth-service";
import { FakeSyncServer, fetchViaFakeServer, type FakeServerOptions } from "./sync-loop-server.test-support";

// 데스크톱 개인 볼트를 동기화 루프째(실제 저장소·상태 파일) 돌린다. 올릴 것은 '서버에 있는 시각' 표로 세고, 받은 것은
// 로컬과 레코드마다 견줘 한 번의 쓰기로 얹는다 — 그 둘이 실제 저장 위에서 맞는지 본다.

let tempDir = "";

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn((name: string) => (name === "userData" ? tempDir : os.tmpdir())),
    getVersion: vi.fn(() => "1.9.16-test"),
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, "utf8")),
    decryptString: vi.fn((value: Buffer) => value.toString("utf8")),
  },
}));

const CONTEXT: AuthSyncContext = {
  userId: "user-1",
  serverUrl: "https://sync.example.com/",
  accessToken: "access-1",
  vaultKeyBase64: Buffer.alloc(32, 7).toString("base64"),
  vaultEpoch: 1,
};

const T1 = "2026-11-20T01:00:00.000Z";
const T2 = "2026-11-20T02:00:00.000Z";
const T3 = "2026-11-20T03:00:00.000Z";

const PREFERENCES = { id: "global-terminal", globalTerminalThemeId: "dolssh-dark", updatedAt: "2026-11-01T00:00:00.000Z" };

function host(label: string, updatedAt: string): HostRecord {
  return {
    id: "h1",
    kind: "ssh",
    label,
    hostname: "10.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "agent",
    secretRef: null,
    groupName: null,
    tags: [],
    terminalThemeId: null,
    createdAt: T1,
    updatedAt,
  } as unknown as HostRecord;
}

async function createHarness(serverOptions: FakeServerOptions = {}, options: { realSettings?: boolean } = {}) {
  process.env.DOLSSH_USER_DATA_DIR = tempDir;
  vi.resetModules();
  const stateStorageModule = await import("./state-storage");
  stateStorageModule.resetDesktopStateStorageForTests();
  const storage = stateStorageModule.getDesktopStateStorage();
  const database = await import("./database");
  const { SyncService, encodeEncryptedPayload } = await import("./sync-service");

  // 볼트 세대 — 다른 기기가 볼트를 새로 만든 뒤 이 기기가 새 암호로 다시 열면 바뀐다.
  let epoch = CONTEXT.vaultEpoch;
  const authService = {
    captureSyncContext: vi.fn(() => ({ ...CONTEXT, vaultEpoch: epoch })),
    isSyncContextCurrent: vi.fn((candidate: AuthSyncContext) => candidate.vaultEpoch === epoch),
    getState: vi.fn(() => ({ status: "authenticated" })),
    isVaultReadyForSync: vi.fn(() => true),
    getClientIdentificationHeaders: vi.fn(() => ({})),
    getAccessToken: vi.fn(() => CONTEXT.accessToken),
    refreshSession: vi.fn(),
    handleVaultDekRejected: vi.fn(),
    forceUnauthenticated: vi.fn(),
    getVaultStatus: vi.fn(() => "unlocked"),
    noteServerVaultSupport: vi.fn(),
    noteServerWebauthnSupport: vi.fn(),
    noteServerDataFloorSupport: vi.fn(),
  };
  // 받기가 '쓰기 직전' 에 로컬을 고치게 하는 고리 — 로컬 목록을 다 모은 뒤(호스트 다음) 불린다.
  let duringCollect: (() => void) | null = null;
  const settings = {
    getSyncedTerminalPreferences: vi.fn(() => {
      const hook = duringCollect;
      duringCollect = null;
      hook?.();
      return { ...PREFERENCES };
    }),
    clearSyncedTerminalPreferences: vi.fn(),
  };
  const appSettings = new database.SettingsRepository({
    getConfig: () => ({ sync: { serverUrl: CONTEXT.serverUrl } }),
  } as never);
  const service = new SyncService(
    authService as never,
    new database.HostRepository(),
    new database.GroupRepository(),
    new database.PortForwardRepository(),
    new database.DnsOverrideRepository(),
    new database.SnippetRepository(),
    new database.KnownHostRepository(),
    new database.SecretMetadataRepository(),
    new database.AwsProfileRepository(),
    (options.realSettings ? appSettings : settings) as never,
    { load: vi.fn(async () => null), save: vi.fn(), remove: vi.fn() } as never,
    new database.SyncOutboxRepository(),
    new database.TailnetRepository(),
    new database.SavedWorkspaceRepository(),
  );

  const server = new FakeSyncServer(serverOptions);
  server.addUser(CONTEXT.userId);
  const posts: Array<Record<string, SyncRecord[]>> = [];
  /** 보낸 요청의 차례('POST /sync' 처럼). */
  const requests: string[] = [];
  let onPull: (() => void) | null = null;
  vi.stubGlobal(
    "fetch",
    fetchViaFakeServer(server, CONTEXT.userId, ({ path, method, body }) => {
      requests.push(`${method} ${path}`);
      if (method === "POST" && path === "/sync") {
        posts.push(body as Record<string, SyncRecord[]>);
      }
      if (method === "GET" && path === "/sync") {
        onPull?.();
      }
    }),
  );
  const record = (value: { id: string; updatedAt: string }, deletedAt: string | null = null): SyncRecord => ({
    id: value.id,
    encrypted_payload: deletedAt ? "" : encodeEncryptedPayload(JSON.stringify(value), CONTEXT.vaultKeyBase64),
    updated_at: deletedAt ?? value.updatedAt,
    deleted_at: deletedAt,
  });
  return {
    database,
    service,
    appSettings,
    authService,
    storage,
    server,
    setEpoch: (next: number) => {
      epoch = next;
    },
    posts,
    requests,
    record,
    localHost: () => storage.getState().data.hosts.find((entry) => entry.id === "h1") ?? null,
    position: () => storage.getSyncPosition({ kind: "personal" }),
    /** 다음 받기가 로컬 목록을 모은 뒤, 적용하기 전에 fn 을 부른다. */
    beforeNextApply: (fn: () => void) => {
      onPull = () => {
        onPull = null;
        duringCollect = fn;
      };
    },
  };
}

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "dolgate-sync-loop-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.DOLSSH_USER_DATA_DIR;
  rmSync(tempDir, { recursive: true, force: true });
  tempDir = "";
});

describe("데스크톱 개인 볼트 동기화", () => {
  it("처음 맞출 때는 받기부터 — 서버와 같은 로컬 레코드는 다시 올리지 않는다(이전 버전에서 넘어온 기기)", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });
    h.server.writePersonal(CONTEXT.userId, "hosts", h.record(host("box", T1)));
    h.server.writePersonal(CONTEXT.userId, "preferences", h.record(PREFERENCES));

    await h.service.bootstrap();
    h.service.pause();

    expect(h.posts).toEqual([]);
    expect(h.position().cursor).toEqual({ revision: h.server.users.get(CONTEXT.userId)!.revision, epoch: 1 });
    expect(h.position().serverAt["hosts\0h1"]).toBe(Date.parse(T1));
    expect(h.localHost()?.label).toBe("box");
  });

  it("개발자 모드가 꺼진 기기는 개인 볼트만 맞추고 팀 목록을 묻지 않으며, 켜면 묻는다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.settings.developerMode = false;
    });

    await h.service.bootstrap();
    h.service.pause();
    expect(h.requests.filter((entry) => entry.includes("/teams"))).toEqual([]);
    expect(h.requests).toContain("GET /sync");

    h.storage.updateState((state) => {
      state.settings.developerMode = true;
    });
    h.requests.length = 0;
    await h.service.bootstrap();
    h.service.pause();
    expect(h.requests).toContain("GET /teams");
  });

  it("올린 것은 '서버에 있는 시각' 표에 적혀 다음 판에 다시 올리지 않는다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });

    await h.service.bootstrap();
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]!.hosts!.map((entry) => entry.id)).toEqual(["h1"]);
    expect(h.server.personal(CONTEXT.userId, "hosts", "h1")?.updated_at).toBe(T1);

    await h.service.bootstrap();
    h.service.pause();
    expect(h.posts).toHaveLength(1);
  });

  it("시각을 초까지만 돌려주는 옛 서버(1.9.5 까지)에도 고친 것을 한 번만 올리고, 다른 기기가 고친 것은 받는다", async () => {
    const h = await createHarness({ old: true, secondsOnly: true });
    const edited = "2026-11-20T01:00:00.123Z";
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", edited)];
    });

    await h.service.bootstrap();
    await h.service.bootstrap();
    expect(h.posts).toHaveLength(1);
    expect(h.position().serverAt["hosts\0h1"]).toBe(Date.parse(edited));

    h.server.writePersonal(CONTEXT.userId, "hosts", h.record(host("other", T2)));
    await h.service.bootstrap();
    expect(h.localHost()?.label).toBe("other");
    // 이력을 모르는 앱 대신 적은 이력은 올라가지만, 호스트를 다시 올리지는 않는다.
    expect(h.posts.flatMap((post) => post.hosts ?? [])).toHaveLength(1);
    const sent = h.posts.length;
    await h.service.bootstrap();
    h.service.pause();
    expect(h.posts).toHaveLength(sent);
  });

  it("다시 켠 뒤 — 먼저 받고, 꺼져 있는 동안 고친 것을 올린다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });
    await h.service.bootstrap();
    h.service.pause();
    // 루프가 없는 동안(앱이 꺼짐) 고쳤다.
    h.storage.updateState((state) => {
      state.data.hosts = [host("edited", T2)];
    });
    h.requests.length = 0;

    await h.service.bootstrap();
    h.service.pause();

    const firstPost = h.requests.indexOf("POST /sync");
    const firstPull = h.requests.indexOf("GET /sync");
    expect(firstPull).toBeGreaterThanOrEqual(0);
    expect(firstPost).toBeGreaterThan(firstPull);
    expect(h.server.personal(CONTEXT.userId, "hosts", "h1")?.updated_at).toBe(T2);
    expect(h.localHost()?.label).toBe("edited");
  });

  it("받는 사이 이 기기에서 고친 레코드는 덮어쓰지 않고, 다음 판에 올린다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });
    await h.service.bootstrap();
    // 다른 기기가 T2 에 고쳤다. 이 기기는 받기가 로컬 목록을 모은 뒤 T3 에 고친다.
    h.server.writePersonal(CONTEXT.userId, "hosts", h.record(host("remote", T2)));
    h.beforeNextApply(() =>
      h.storage.updateState((state) => {
        state.data.hosts = state.data.hosts.map((entry) => (entry.id === "h1" ? host("local", T3) : entry));
      }),
    );

    await h.service.bootstrap();
    expect(h.localHost()?.label).toBe("local");

    await h.service.bootstrap();
    h.service.pause();
    expect(h.server.personal(CONTEXT.userId, "hosts", "h1")?.updated_at).toBe(T3);
    expect(h.localHost()?.label).toBe("local");
  });

  // 저장(IPC)은 모두 pullFirst 뒤에 쓴다(ipc/handle-save.ts). 별표 하나만 눌러도 호스트가 통째로 올라가므로, 못 받은 채로 쓰면
  // 다른 기기가 고친 메모까지 되돌아갔다(2026-12-24).
  it("못 받은 것이 있을 때 저장하면, 먼저 받아서 다른 기기가 고친 메모가 남는다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });
    await h.service.bootstrap();
    h.service.pause();
    h.server.writePersonal(
      CONTEXT.userId,
      "hosts",
      h.record({ ...host("box", T2), notes: { text: "다른 기기의 메모" } } as unknown as HostRecord),
    );

    void h.service.bootstrap();
    await h.service.pullFirst();
    new h.database.HostRepository().setFavorite("h1", true);
    await h.service.bootstrap();
    h.service.pause();

    expect(h.localHost()).toMatchObject({ favorite: true, notes: { text: "다른 기기의 메모" } });
    const { decodeEncryptedPayload } = await import("./sync-service");
    const uploaded = h.server.personal(CONTEXT.userId, "hosts", "h1")!;
    expect(decodeEncryptedPayload(uploaded.encrypted_payload, CONTEXT.vaultKeyBase64)).toMatchObject({
      favorite: true,
      notes: { text: "다른 기기의 메모" },
    });
  });

  it("바뀐 것이 없는 저장은 올리지 않는다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });
    await h.service.bootstrap();
    const postsBefore = h.posts.length;

    const hosts = new h.database.HostRepository();
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...draft } = h.localHost()! as unknown as Record<string, unknown>;
    hosts.update("h1", draft as never);
    hosts.setFavorite("h1", false);
    hosts.setTerminalTheme("h1", null);
    await h.service.bootstrap();
    expect(h.localHost()?.updatedAt).toBe(T1);
    expect(h.posts).toHaveLength(postsBefore);

    // 하나라도 바뀌면 올린다.
    hosts.update("h1", { ...draft, port: 2222 } as never);
    await h.service.bootstrap();
    h.service.pause();
    expect(h.posts).toHaveLength(postsBefore + 1);
  });

  describe("전역 터미널 테마", () => {
    const PICKED = { id: "global-terminal", globalTerminalThemeId: "dolssh-light", updatedAt: T1 };

    // 기본값이 만든 시각을 달고 올라가, 새 기기에 로그인만 해도 다른 기기에서 고른 테마가 기본으로 돌아갔다.
    it("새 기기는 기본 테마를 올리지 않고 계정에 있는 테마를 받는다", async () => {
      const h = await createHarness({}, { realSettings: true });
      h.server.writePersonal(CONTEXT.userId, "preferences", h.record(PICKED));

      await h.service.bootstrap();
      h.service.pause();

      expect(h.appSettings.get().globalTerminalThemeId).toBe("dolssh-light");
      expect(h.posts).toEqual([]);
      expect(h.server.personal(CONTEXT.userId, "preferences", "global-terminal")?.updated_at).toBe(T1);
    });

    it("로그아웃했다 다시 들어와도 기본 테마로 덮지 않는다", async () => {
      const h = await createHarness({}, { realSettings: true });
      h.server.writePersonal(CONTEXT.userId, "preferences", h.record(PICKED));
      await h.service.bootstrap();
      await h.service.purgeSyncedCache();
      expect(h.appSettings.get().globalTerminalThemeId).not.toBe("dolssh-light");

      await h.service.bootstrap();
      h.service.pause();

      expect(h.appSettings.get().globalTerminalThemeId).toBe("dolssh-light");
      expect(h.posts).toEqual([]);
    });

    it("이 기기에서 고른 테마는 올리고, 같은 것을 다시 고르면 올리지 않는다", async () => {
      const h = await createHarness({}, { realSettings: true });
      await h.service.bootstrap();
      h.appSettings.update({ globalTerminalThemeId: "dolssh-light" });
      await h.service.bootstrap();
      expect(h.posts.map((post) => post.preferences?.map((entry) => entry.id))).toEqual([["global-terminal"]]);

      h.appSettings.update({ globalTerminalThemeId: "dolssh-light" });
      await h.service.bootstrap();
      h.service.pause();
      expect(h.posts).toHaveLength(1);
    });
  });

  it("다른 기기가 지운 레코드는 로컬에서 지우고 다시 올리지 않는다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });
    await h.service.bootstrap();
    const postsBefore = h.posts.length;
    h.server.writePersonal(CONTEXT.userId, "hosts", h.record(host("box", T2), T2));

    await h.service.bootstrap();
    await h.service.bootstrap();
    h.service.pause();

    expect(h.localHost()).toBeNull();
    // 이력을 모르는 앱이 지운 것이라 이 기기가 대신 이력에 적는다 — 그것만 올라간다.
    expect(h.posts.slice(postsBefore).flatMap((post) => Object.keys(post).filter((kind) => post[kind]?.length))).toEqual(["changes"]);
    expect(h.server.personal(CONTEXT.userId, "hosts", "h1")?.deleted_at).toBe(T2);
  });

  // 지운 호스트를 남은 호스트의 점프 호스트 목록에서 빼는 정리는 바뀐 시각을 찍어야 올라간다 — 전에는 안 찍어 지운 기기에만
  // 남고, 다른 기기는 지운 베스천을 계속 가리켰다.
  it("호스트를 지우며 고친 남은 호스트(점프 호스트 목록)도 서버에 올린다", async () => {
    const h = await createHarness();
    const target = { ...host("app", T1), id: "app", jumpHostIds: ["bastion"], jumpHostId: "bastion" } as unknown as HostRecord;
    h.storage.updateState((state) => {
      state.data.hosts = [{ ...host("bastion", T1), id: "bastion" } as unknown as HostRecord, target];
    });
    await h.service.bootstrap();

    new h.database.HostRepository().removeMany(["bastion"]);
    await h.service.bootstrap();
    h.service.pause();

    const uploaded = h.server.personal(CONTEXT.userId, "hosts", "app")!;
    expect(uploaded.updated_at).not.toBe(T1);
    const { decodeEncryptedPayload } = await import("./sync-service");
    expect(decodeEncryptedPayload(uploaded.encrypted_payload, CONTEXT.vaultKeyBase64)).toMatchObject({
      id: "app",
      jumpHostIds: null,
      jumpHostId: null,
    });
  });

  // 폰은 Workspace 를 모르고 그룹을 지운다. 받은 쪽이 그 그룹에 남은 Workspace 를 위로 올리지 않으면, 지운 그룹이 Workspace
  // 만 든 채로 다시 보였다. 지우지는 않는다(폰 사용자는 그게 있는 줄 몰랐다).
  it("다른 기기가 지운 그룹에 남은 Workspace 는 남은 가장 가까운 위 그룹으로 옮겨 올린다", async () => {
    const h = await createHarness();
    const group = (id: string, path: string, parentPath: string | null) => ({
      id,
      name: path.split("/").pop()!,
      path,
      parentPath,
      createdAt: T1,
      updatedAt: T1,
    });
    const workspace = (id: string, groupName: string) => ({
      version: 1 as const,
      id,
      name: id,
      // Workspace 는 pane 이 둘 이상이다(하나면 읽을 때 버린다).
      root: {
        id: `${id}-split`,
        kind: "split" as const,
        axis: "horizontal" as const,
        ratio: 0.5,
        first: { id: `${id}-left`, kind: "leaf" as const, target: { kind: "local" as const, label: "local" } },
        second: { id: `${id}-right`, kind: "leaf" as const, target: { kind: "local" as const, label: "local" } },
      },
      favorite: false,
      groupName,
      lastOpenedAt: null,
      createdAt: T1,
      updatedAt: T1,
    });
    h.storage.updateState((state) => {
      state.data.groups = [group("g-prod", "prod", null), group("g-work", "prod/work", "prod"), group("g-lab", "lab", null)];
      // lab 은 호스트가 남아 경로가 살아 있다.
      state.data.hosts = [{ ...host("box", T1), groupName: "lab" } as unknown as HostRecord];
      state.data.savedWorkspaces = [workspace("w-work", "prod/work"), workspace("w-lab", "lab"), workspace("w-prod", "prod")];
    });
    await h.service.bootstrap();

    // 폰이 prod/work 를 지웠다(레코드 지움). lab 그룹 레코드도 지웠지만 이 기기에는 그 경로의 호스트가 남아 있다.
    h.server.writePersonal(CONTEXT.userId, "groups", h.record(group("g-work", "prod/work", "prod"), T2));
    h.server.writePersonal(CONTEXT.userId, "groups", h.record(group("g-lab", "lab", null), T2));
    await h.service.bootstrap();
    await h.service.bootstrap();
    h.service.pause();

    const workspaces = new Map(h.storage.getState().data.savedWorkspaces.map((entry) => [entry.id, entry]));
    expect(workspaces.get("w-work")?.groupName).toBe("prod");
    expect(workspaces.get("w-work")?.updatedAt).not.toBe(T1);
    // 살아 있는 경로와 지우지 않은 그룹의 것은 그대로다.
    expect(workspaces.get("w-lab")).toMatchObject({ groupName: "lab", updatedAt: T1 });
    expect(workspaces.get("w-prod")).toMatchObject({ groupName: "prod", updatedAt: T1 });
    expect(h.server.personal(CONTEXT.userId, "workspaces", "w-work")?.updated_at).not.toBe(T1);
  });

  // 폰의 '안의 것 남기기' 는 그룹을 지우고 하위 그룹을 한 단계 올린다(같은 id, 경로만 바뀜). 하위 그룹의 Workspace 는 이름
  // 바꾸기를 따라가고, 지운 그룹 바로 아래의 것은 위로 올라간다 — 데스크톱에서 직접 지운 것과 같은 결과다.
  it("폰이 안의 것을 남기고 지운 그룹은 하위 그룹 이름 바꾸기와 함께 받아도 데스크톱에서 지운 것과 같아진다", async () => {
    const h = await createHarness();
    const group = (id: string, path: string, parentPath: string | null, updatedAt = T1) => ({
      id,
      name: path.split("/").pop()!,
      path,
      parentPath,
      createdAt: T1,
      updatedAt,
    });
    const workspace = (id: string, groupName: string) => ({
      version: 1 as const,
      id,
      name: id,
      root: {
        id: `${id}-split`,
        kind: "split" as const,
        axis: "horizontal" as const,
        ratio: 0.5,
        first: { id: `${id}-left`, kind: "leaf" as const, target: { kind: "local" as const, label: "local" } },
        second: { id: `${id}-right`, kind: "leaf" as const, target: { kind: "local" as const, label: "local" } },
      },
      favorite: false,
      groupName,
      lastOpenedAt: null,
      createdAt: T1,
      updatedAt: T1,
    });
    h.storage.updateState((state) => {
      state.data.groups = [group("g-work", "work", null), group("g-aws", "work/aws", "work")];
      state.data.savedWorkspaces = [workspace("w-work", "work"), workspace("w-aws", "work/aws")];
    });
    await h.service.bootstrap();

    h.server.writePersonal(CONTEXT.userId, "groups", h.record(group("g-work", "work", null), T2));
    h.server.writePersonal(CONTEXT.userId, "groups", h.record(group("g-aws", "aws", null, T2)));
    await h.service.bootstrap();
    h.service.pause();

    const workspaces = new Map(h.storage.getState().data.savedWorkspaces.map((entry) => [entry.id, entry]));
    expect(workspaces.get("w-aws")?.groupName).toBe("aws");
    expect(workspaces.get("w-work")?.groupName).toBeNull();
  });

  // 그룹 레코드가 사라진 경우만 옮긴다. 그룹이 아니던 경로(Workspace 만 든 경로)는 다른 그룹이 지워져도 그대로다.
  it("사라진 그룹이 아닌 경로의 Workspace 는 옮기지 않는다", async () => {
    await createHarness();
    const { liftSavedWorkspacesFromRemovedGroups } = await import("./sync-service");
    const group = (id: string, path: string) => ({ id, name: path, path, parentPath: null, createdAt: T1, updatedAt: T1 });
    const workspace = (id: string, groupName: string) =>
      ({ version: 1, id, name: id, root: null, favorite: false, groupName, createdAt: T1, updatedAt: T1 }) as never;

    const lifted = liftSavedWorkspacesFromRemovedGroups(
      [workspace("w-gone", "gone/inner"), workspace("w-loose", "loose")],
      [group("g-gone", "gone"), group("g-keep", "keep")],
      [group("g-keep", "keep")],
      new Set(["keep"]),
      T3,
    );

    expect(lifted.map((entry) => [entry.id, entry.groupName, entry.updatedAt])).toEqual([
      ["w-gone", null, T3],
      ["w-loose", "loose", T1],
    ]);
  });

  it("다른 기기가 볼트를 새로 만들어 서버가 비면, 새로 연 뒤 로컬 레코드를 다시 올린다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });
    await h.service.bootstrap();
    h.service.pause();
    h.server.resetVault(CONTEXT.userId);
    h.setEpoch(2);

    await h.service.bootstrap();
    h.service.pause();

    expect(h.server.personal(CONTEXT.userId, "hosts", "h1")?.updated_at).toBe(T1);
    expect(h.position().cursor?.epoch).toBe(2);
  });

  it("이 키로 못 푸는 레코드를 받으면 아무것도 바꾸지 않고 멈춰 볼트 키를 다시 확인한다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });
    await h.service.bootstrap();
    const { encodeEncryptedPayload } = await import("./sync-service");
    h.server.writePersonal(CONTEXT.userId, "hosts", {
      id: "h1",
      encrypted_payload: encodeEncryptedPayload(JSON.stringify(host("other-key", T2)), Buffer.alloc(32, 9).toString("base64")),
      updated_at: T2,
      deleted_at: null,
    });

    const state = await h.service.bootstrap();

    expect(h.authService.handleVaultDekRejected).toHaveBeenCalledTimes(1);
    expect(state.status).toBe("paused");
    expect(h.localHost()?.label).toBe("box");
  });

  it("다른 기기가 동기화 암호를 바꾸고 같은 시각으로 다시 올려도(통째 답) 키가 바뀐 것을 알아채 멈춘다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });
    await h.service.bootstrap();
    const { encodeEncryptedPayload } = await import("./sync-service");
    // 다른 기기가 볼트를 초기화(세대가 오른다)하고 새 키로 같은 레코드를 같은 시각에 다시 올렸다 — 시각이 같아 받을 것은 없다.
    h.server.resetVault(CONTEXT.userId);
    h.server.writePersonal(CONTEXT.userId, "hosts", {
      id: "h1",
      encrypted_payload: encodeEncryptedPayload(JSON.stringify(host("box", T1)), Buffer.alloc(32, 9).toString("base64")),
      updated_at: T1,
      deleted_at: null,
    });

    const state = await h.service.bootstrap();

    expect(h.authService.handleVaultDekRejected).toHaveBeenCalledTimes(1);
    expect(state.status).toBe("paused");
    expect(h.localHost()?.label).toBe("box");
  });

  it("너무 커서 못 올린 레코드는 알린 채 판을 끝내고, 그 알림은 다음 판까지 둔다", async () => {
    const h = await createHarness({ bodyLimit: 20_000 });
    h.storage.updateState((state) => {
      state.data.hosts = [{ ...host("big-box", T1), notes: "x".repeat(30_000) } as unknown as HostRecord];
    });

    const state = await h.service.bootstrap();
    expect(state.status).toBe("error");
    expect(state.errorMessage).toContain("big-box");
    expect(h.server.personal(CONTEXT.userId, "hosts", "h1")).toBeUndefined();

    const next = await h.service.bootstrap();
    h.service.pause();
    expect(next).toMatchObject({ status: "ready", errorMessage: null });
  });

  // 서버 정보는 루프를 띄울 때 새로 읽고(서버를 올렸을 수 있다), 그 값을 팀 동기화·팀 기록이 함께 쓴다 — 판마다 묻지 않는다.
  it("루프를 띄울 때마다 서버 정보를 새로 한 번 읽고, 그 사이에는 다시 묻지 않는다", async () => {
    const h = await createHarness();
    const infoReads = () => h.requests.filter((line) => line === "GET /api/info").length;

    await h.service.bootstrap();
    await h.service.bootstrap();
    expect(infoReads()).toBe(1);

    // 볼트를 다시 열었다(잠금 해제 등) — 루프를 새로 띄우며 새로 읽는다.
    h.service.resetVaultRecoveryState();
    await h.service.bootstrap();
    h.service.pause();
    expect(infoReads()).toBe(2);
  });

  it("다른 기기의 변경을 받으면 로컬에 얹고 그 시각을 표에 적는다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });
    await h.service.bootstrap();
    h.server.writePersonal(CONTEXT.userId, "hosts", h.record(host("renamed", T2)));

    await h.service.bootstrap();
    h.service.pause();

    expect(h.localHost()?.label).toBe("renamed");
    expect(h.position().serverAt["hosts\0h1"]).toBe(Date.parse(T2));
    // 받은 호스트는 다시 올리지 않는다(이력을 모르는 앱이 고친 것이라 그 이력만 올라간다).
    expect(h.posts.slice(1).flatMap((post) => post.hosts ?? [])).toEqual([]);
  });

  describe("개인 기록·리플레이 동기화 설정(historySettings)", () => {
    const HISTORY_ON = {
      id: "personal-history" as const,
      enabled: true,
      excludedDeviceIds: ["device-b"],
      updatedAt: T1,
    };

    it("고른 적이 없는 기기는 설정을 올리지 않는다 — 새 기기의 꺼짐이 계정 설정을 덮어쓰지 않게", async () => {
      const h = await createHarness();
      h.storage.updateState((state) => {
        state.data.hosts = [host("box", T1)];
      });

      await h.service.bootstrap();
      h.service.pause();

      expect(h.posts).toHaveLength(1);
      expect(h.posts[0]!.historySettings ?? []).toEqual([]);
      expect(h.server.personal(CONTEXT.userId, "historySettings", "personal-history")).toBeUndefined();
    });

    it("다른 기기가 켠 설정을 받아 적용하고 알린다 — 다시 올리지는 않는다", async () => {
      const h = await createHarness();
      const changed = vi.fn();
      h.service.setHistorySettingsChangedHandler(changed);
      h.server.writePersonal(CONTEXT.userId, "historySettings", h.record(HISTORY_ON));

      await h.service.bootstrap();
      h.service.pause();

      expect(h.storage.getState().settings.personalHistory).toEqual(HISTORY_ON);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(h.posts.flatMap((post) => post.historySettings ?? [])).toEqual([]);
      // 터미널 테마(preferences)는 그대로다 — 옛 데스크톱이 preferences 를 테마로 읽어서 종류를 따로 뒀다.
      expect(h.storage.getState().terminal.globalThemeId).not.toBe("personal-history");
    });

    it("이 기기에서 바꾼 설정은 올리고, 더 새 시각이면 받은 것을 덮어쓴다", async () => {
      const h = await createHarness();
      h.server.writePersonal(CONTEXT.userId, "historySettings", h.record(HISTORY_ON));
      await h.service.bootstrap();
      h.storage.updateState((state) => {
        state.settings.personalHistory = { ...HISTORY_ON, enabled: false, excludedDeviceIds: [], updatedAt: T2 };
      });

      await h.service.bootstrap();
      h.service.pause();

      const uploaded = h.posts.flatMap((post) => post.historySettings ?? []);
      expect(uploaded.map((entry) => entry.id)).toEqual(["personal-history"]);
      expect(h.server.personal(CONTEXT.userId, "historySettings", "personal-history")?.updated_at).toBe(T2);
      expect(h.storage.getState().settings.personalHistory?.enabled).toBe(false);
    });

    it("모양이 맞지 않는 설정 레코드는 고른 적 없음(꺼짐)으로 읽는다", async () => {
      const h = await createHarness();
      h.server.writePersonal(
        CONTEXT.userId,
        "historySettings",
        h.record({ id: "personal-history", enabled: "yes", updatedAt: T1 } as unknown as typeof HISTORY_ON),
      );

      await h.service.bootstrap();
      h.service.pause();

      expect(h.storage.getState().settings.personalHistory).toBeNull();
    });

    it("로그아웃하면 지운다 — 다음에 들어온 계정에 켜짐이 그대로 올라가지 않게", async () => {
      const h = await createHarness();
      const changed = vi.fn();
      h.service.setHistorySettingsChangedHandler(changed);
      h.storage.updateState((state) => {
        state.settings.personalHistory = { ...HISTORY_ON };
      });

      await h.service.purgeSyncedCache();

      expect(h.storage.getState().settings.personalHistory).toBeNull();
      expect(changed).toHaveBeenCalledTimes(1);
    });
  });
});

// MCP 호스트 권한 — 사람마다 다른 설정이라 호스트 레코드가 아니라 개인 볼트의 따로 된 종류(mcpHostRules)로 오간다.
describe("MCP 호스트 권한 동기화", () => {
  const RULE = { id: "host:h1", target: "host", targetId: "h1", access: "ask", updatedAt: T1 } as const;

  it("정한 규칙을 올리고, 다른 기기가 고치거나 지운 규칙을 받는다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
      state.settings.mcpHostRules = [{ ...RULE }];
    });
    await h.service.bootstrap();
    const { decodeEncryptedPayload } = await import("./sync-service");
    const uploaded = h.server.personal(CONTEXT.userId, "mcpHostRules", "host:h1")!;
    expect(decodeEncryptedPayload(uploaded.encrypted_payload, CONTEXT.vaultKeyBase64)).toEqual(RULE);

    const blocked = { ...RULE, access: "block", updatedAt: T2 };
    h.server.writePersonal(CONTEXT.userId, "mcpHostRules", h.record(blocked));
    await h.service.bootstrap();
    expect(h.storage.getState().settings.mcpHostRules).toEqual([{ ...RULE, access: "block", updatedAt: T2 }]);

    // 모르는 단계(다른 버전이 만든 것)는 없는 것으로 둔다.
    h.server.writePersonal(CONTEXT.userId, "mcpHostRules", h.record({ ...RULE, access: "sometimes", updatedAt: T3 } as never));
    await h.service.bootstrap();
    h.service.pause();
    expect(h.storage.getState().settings.mcpHostRules).toEqual([]);
  });

  it("다른 기기가 지운 호스트의 규칙은 지우고, 그 지움을 올린다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
      state.settings.mcpHostRules = [{ ...RULE }];
    });
    await h.service.bootstrap();
    h.server.writePersonal(CONTEXT.userId, "hosts", h.record(host("box", T2), T2));

    await h.service.bootstrap();
    await h.service.bootstrap();
    h.service.pause();

    expect(h.localHost()).toBeNull();
    expect(h.storage.getState().settings.mcpHostRules).toEqual([]);
    expect(h.server.personal(CONTEXT.userId, "mcpHostRules", "host:h1")?.deleted_at).toBeTruthy();
  });

  it("로그아웃하면 규칙도 비운다 — 다음에 들어온 계정에 남지 않게", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.settings.mcpHostRules = [{ ...RULE }];
    });
    await h.service.purgeSyncedCache();
    expect(h.storage.getState().settings.mcpHostRules).toEqual([]);
  });
});

// 호스트는 이력(changes)과 합친다 — 두 기기가 저마다 다른 필드를 고쳐도 둘 다 남고, 이력을 모르는 앱(1.9.15)이 통째로 올려도 그
// 앱이 고친 필드만 바뀐다. 규칙은 vault-changes.test.ts, 여기서는 실제 저장과 동기화 위에서 맞는지 본다.
describe("볼트 이력과 합치기", () => {
  type Harness = Awaited<ReturnType<typeof createHarness>>;

  /** 호스트 하나를 함께 가진 상태에서 시작한다. */
  async function synced(): Promise<{ h: Harness; base: HostRecord }> {
    const h = await createHarness();
    const base = host("box", T1);
    h.storage.updateState((state) => {
      state.data.hosts = [base];
    });
    await h.service.bootstrap();
    h.service.pause();
    return { h, base };
  }

  /** 이력을 아는 다른 기기의 저장 — 레코드와 이력을 함께 올린다. */
  function saveOnOtherDevice(h: Harness, before: HostRecord, patch: object, updatedAt: string): HostRecord {
    const after = stamped({ ...before, ...patch, updatedAt } as HostRecord);
    const log: ChangeLog = {
      id: `log-${updatedAt}`,
      kind: "hosts",
      recordId: before.id,
      deviceId: "other-device",
      changes: [{ set: `other-${updatedAt}`, time: updatedAt, fields: changedFields("hosts", before, after)! }],
      updatedAt,
    };
    h.server.writePersonal(CONTEXT.userId, "changes", h.record(log));
    h.server.writePersonal(CONTEXT.userId, "hosts", h.record(after));
    return after;
  }

  async function onServer(h: Harness): Promise<HostRecord> {
    const { decodeEncryptedPayload } = await import("./sync-service");
    return decodeEncryptedPayload(
      h.server.personal(CONTEXT.userId, "hosts", "h1")!.encrypted_payload,
      CONTEXT.vaultKeyBase64,
    );
  }

  /** 할 일이 다 끝날 때까지 맞춘다. */
  async function settle(h: Harness): Promise<void> {
    await h.service.bootstrap();
    await h.service.bootstrap();
    h.service.pause();
  }

  it("끊긴 동안 이 기기는 포트를, 다른 기기는 이름을 고쳤으면 둘 다 남고 서버에도 합친 것이 있다", async () => {
    const { h, base } = await synced();
    h.storage.updateState((state) => {
      state.client.installationId = "this-device";
    });
    const hosts = new h.database.HostRepository();
    hosts.update("h1", { ...(base as object), port: 2222 } as never);
    // 다른 기기가 나중에 고쳤다 — 예전에는 이 기기의 포트가 통째로 밀렸다.
    saveOnOtherDevice(h, base, { label: "web" }, new Date(Date.now() + 60_000).toISOString());

    await settle(h);

    expect(h.localHost()).toMatchObject({ label: "web", port: 2222 });
    expect(await onServer(h)).toMatchObject({ label: "web", port: 2222 });
    // 합친 뒤에는 더 올리지 않는다.
    const posts = h.posts.length;
    await settle(h);
    expect(h.posts).toHaveLength(posts);
  });

  it("90일이 지난 이력은 쓰지 않게 된 기기의 것이라도 치우고, 다 치운 줄은 서버에서도 지운다", async () => {
    const h = await createHarness();
    h.storage.updateState((state) => {
      state.data.hosts = [host("box", T1)];
    });
    const day = (age: number) => new Date(Date.now() - age * 24 * 60 * 60 * 1000).toISOString();
    const log = (id: string, recordId: string, changes: ChangeLog["changes"]): ChangeLog => ({
      id,
      kind: "hosts",
      recordId,
      deviceId: "retired-device",
      changes,
      updatedAt: day(100),
    });
    const kept = { set: "new", time: day(100), fields: { port: [21, 22] as [number, number] } };
    h.server.writePersonal(CONTEXT.userId, "changes", h.record(log("ports", "h1", [
      kept,
      { set: "old", time: day(200), fields: { port: [20, 21] } },
    ])));
    h.server.writePersonal(CONTEXT.userId, "changes", h.record(log("gone", "h9", [
      { set: "gone", time: day(100), deleted: { id: "h9", label: "gone" } },
    ])));

    await settle(h);

    expect(h.storage.getState().data.changes).toMatchObject([{ id: "ports", changes: [kept] }]);
    expect(h.server.personal(CONTEXT.userId, "changes", "gone")).toMatchObject({ deleted_at: expect.any(String) });
    const { decodeEncryptedPayload } = await import("./sync-service");
    const left = h.server.personal(CONTEXT.userId, "changes", "ports")!;
    expect(decodeEncryptedPayload(left.encrypted_payload, CONTEXT.vaultKeyBase64)).toMatchObject({ changes: [kept] });
    // 줄의 주인이 그 사이 적었으면 그것이 이기도록 시각은 거의 그대로다.
    expect(Date.parse(left.updated_at) - Date.parse(day(100))).toBeLessThan(60_000);
    const posts = h.posts.length;
    await settle(h);
    expect(h.posts).toHaveLength(posts);
  });

  it("다른 기기가 먼저 고치고 이 기기가 나중에 고쳤어도 둘 다 남는다", async () => {
    const { h, base } = await synced();
    saveOnOtherDevice(h, base, { label: "web" }, T2);
    new h.database.HostRepository().update("h1", { ...(base as object), port: 2222 } as never);

    await settle(h);

    expect(h.localHost()).toMatchObject({ label: "web", port: 2222 });
    expect(await onServer(h)).toMatchObject({ label: "web", port: 2222 });
  });

  it("이력을 모르는 앱이 옛 사본에서 별표만 눌러 올리면, 별표만 받아들이고 메모와 포트를 되살려 올린다", async () => {
    const { h, base } = await synced();
    const hosts = new h.database.HostRepository();
    hosts.update("h1", { ...(base as object), port: 2222 } as never);
    hosts.updateNotes("h1", () => ({ text: "재시작 금지" }));
    await settle(h);
    const { notes: _unknown, ...old } = base;
    h.server.writePersonal(
      CONTEXT.userId,
      "hosts",
      h.record({ ...old, favorite: true, updatedAt: new Date(Date.now() + 60_000).toISOString() } as HostRecord),
    );

    await settle(h);

    const expected = { port: 2222, favorite: true, notes: { text: "재시작 금지" } };
    expect(h.localHost()).toMatchObject(expected);
    expect(await onServer(h)).toMatchObject(expected);
  });

  it("이력을 모르는 앱이 지운 호스트와 고친 스니펫은 이 기기가 대신 이력에 적는다", async () => {
    const { h, base } = await synced();
    const snippet = { id: "s1", label: "disk", command: "df", keyword: null, createdAt: T1, updatedAt: T1 };
    h.storage.updateState((state) => {
      state.data.snippets = [snippet as never];
    });
    await settle(h);
    h.server.writePersonal(CONTEXT.userId, "snippets", h.record({ ...snippet, command: "df -h", updatedAt: T2 } as never));
    h.server.writePersonal(CONTEXT.userId, "hosts", h.record({ ...base, updatedAt: T3 }, T3));

    await settle(h);

    const logs = h.storage.getState().data.changes;
    expect(logs.find((log) => log.kind === "snippets")!.changes).toMatchObject([
      { time: T2, base: 0, fields: { command: ["df", "df -h"] } },
    ]);
    expect(logs.find((log) => log.kind === "hosts")!.changes).toMatchObject([
      { time: T3, base: 0, deleted: { id: "h1", label: "box" } },
    ]);
    // 그 이력도 볼트에 올라가 다른 기기에서 보인다.
    const { decodeEncryptedPayload } = await import("./sync-service");
    const uploaded = h.server.personal(CONTEXT.userId, "changes", logs[0]!.id)!;
    expect(decodeEncryptedPayload<ChangeLog>(uploaded.encrypted_payload, CONTEXT.vaultKeyBase64)).toEqual(logs[0]);
  });

  it("비밀번호의 이력은 이 기기에 잠가 두고, 올릴 때는 볼트 키로 잠근 것에 담는다", async () => {
    const { h } = await synced();
    const { SecretStore } = await import("./secret-store");
    const secrets = new SecretStore();
    const secret = (password: string) =>
      JSON.stringify({ secretRef: "secret:1", label: "box", password, updatedAt: new Date().toISOString() });
    await secrets.save("secret:1", secret("pw-old"));
    await secrets.save("secret:1", secret("pw-new"));

    await settle(h);

    const [log] = h.storage.getState().data.changes;
    expect(log).toMatchObject({ kind: "secrets", recordId: "secret:1", changes: [], sealed: { encrypted: true } });
    const { decodeEncryptedPayload } = await import("./sync-service");
    const uploaded = decodeEncryptedPayload<ChangeLog>(
      h.server.personal(CONTEXT.userId, "changes", log!.id)!.encrypted_payload,
      CONTEXT.vaultKeyBase64,
    );
    expect(uploaded).not.toHaveProperty("sealed");
    expect(uploaded.changes[0]!.fields!.secret![0]).toMatchObject({ password: "pw-old" });
  });

  it("폰이 만든 자격 증명(id 모양이 다르다)도 받는 즉시 읽고, 폰이 바꾸면 이력에 남는다", async () => {
    const { h } = await synced();
    const { SecretStore } = await import("./secret-store");
    const ref = "secret-1798117031853-a1b2c3d4";
    const password = async () => JSON.parse((await new SecretStore().load(ref)) ?? "null")?.password;
    const savedOnPhone = (value: string, updatedAt: string) => {
      const secret = { id: ref, secretRef: ref, label: "box", password: value, updatedAt };
      h.server.writePersonal(CONTEXT.userId, "secrets", h.record(secret));
    };
    savedOnPhone("pw-1", T2);
    await settle(h);
    expect(await password()).toBe("pw-1");

    savedOnPhone("pw-2", T3);
    await settle(h);
    expect(await password()).toBe("pw-2");
    expect(h.storage.getState().data.changes).toMatchObject([{ kind: "secrets", recordId: ref }]);
  });

  it("목록만 새것이고 비밀번호는 옛것으로 남아 있으면(옛 버전) 서버의 새것을 받는다", async () => {
    const h = await createHarness();
    const { SecretStore, encodeSecretForStorage } = await import("./secret-store");
    const ref = "secret-1798117031853-a1b2c3d4";
    const secret = (password: string, updatedAt: string) => ({ id: ref, secretRef: ref, label: "box", password, updatedAt });
    h.server.writePersonal(CONTEXT.userId, "secrets", h.record(secret("pw-new", T3)));
    h.storage.updateState((state) => {
      state.data.secretMetadata = [{ secretRef: ref, label: "box", hasPassword: true, updatedAt: T3 } as never];
      state.secure.managedSecretsByRef[ref] = encodeSecretForStorage(JSON.stringify(secret("pw-old", T1)));
    });

    await settle(h);

    expect(JSON.parse((await new SecretStore().load(ref))!)).toMatchObject({ password: "pw-new" });
  });

  it("두 기기가 같은 이름으로 만든 그룹을 앱이 하나로 합친 것은 내가 지운 것으로 보이지 않는다", async () => {
    const h = await createHarness();
    const group = (id: string, updatedAt: string) => ({
      id,
      name: "운영",
      path: "운영",
      parentPath: null,
      createdAt: updatedAt,
      updatedAt,
    });
    h.storage.updateState((state) => {
      state.data.groups = [group("mine", T2)];
    });
    h.server.writePersonal(CONTEXT.userId, "groups", h.record(group("theirs", T1)));

    await settle(h);

    expect(h.storage.getState().data.groups).toHaveLength(1);
    const deleted = ["mine", "theirs"].filter((id) => h.server.personal(CONTEXT.userId, "groups", id)?.deleted_at);
    expect(deleted).toHaveLength(1);
    const logs = h.storage.getState().data.changes;
    expect(listChangeSets(logs)).toEqual([]);
    // 다른 기기가 지움을 받아 대신 적지 않도록, 앱이 한 것이라는 줄은 함께 올라간다.
    expect(logs).toMatchObject([{ kind: "groups", recordId: deleted[0], changes: [{ by: { app: true } }] }]);
    expect(h.server.personal(CONTEXT.userId, "changes", logs[0]!.id)).toBeTruthy();
  });

  it("로그아웃하면 이력도 비운다", async () => {
    const { h, base } = await synced();
    new h.database.HostRepository().update("h1", { ...(base as object), port: 2222 } as never);
    expect(h.storage.getState().data.changes).toHaveLength(1);
    await h.service.purgeSyncedCache();
    expect(h.storage.getState().data.changes).toEqual([]);
  });
});
