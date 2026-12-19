import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord, SyncRecord } from "@shared";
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

async function createHarness(serverOptions: FakeServerOptions = {}) {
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
    settings as never,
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
    service,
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

  it("다시 켠 뒤 — 꺼져 있는 동안 고친 것은 받기 전에 올린다", async () => {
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
    expect(firstPost).toBeGreaterThanOrEqual(0);
    expect(firstPull === -1 || firstPost < firstPull).toBe(true);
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
    expect(h.posts).toHaveLength(postsBefore);
    expect(h.server.personal(CONTEXT.userId, "hosts", "h1")?.deleted_at).toBe(T2);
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
    expect(h.posts).toHaveLength(1);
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
