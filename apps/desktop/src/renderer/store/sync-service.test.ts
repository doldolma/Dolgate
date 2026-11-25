import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCipheriv } from "node:crypto";
import type { SyncPayloadV2 } from "@shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyncService } from "../../main/sync-service";
import {
  getDesktopStateStorage,
  resetDesktopStateStorageForTests,
} from "../../main/state-storage";
import { FakeSyncServer, fetchViaFakeServer } from "../../main/sync-loop-server.test-support";

let tempDir = "";

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn((name: string) =>
      name === "userData" ? tempDir : os.tmpdir(),
    ),
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, "utf8")),
    decryptString: vi.fn((value: Buffer) =>
      Buffer.from(value).toString("utf8"),
    ),
  },
}));

function encodeEncryptedPayload(plaintext: string, keyBase64: string): string {
  const key = Buffer.from(keyBase64, "base64");
  const iv = Buffer.alloc(12, 1);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });
}

function createRemoteSnapshotWithManagedSecrets(
  keyBase64: string,
  secretCount = 220,
): SyncPayloadV2 {
  return {
    groups: [
      {
        id: "group-remote",
        encrypted_payload: encodeEncryptedPayload(
          JSON.stringify({
            id: "group-remote",
            name: "Remote",
            path: "Remote",
            parentPath: null,
            createdAt: "2026-03-22T00:00:00.000Z",
            updatedAt: "2026-03-22T00:00:00.000Z",
          }),
          keyBase64,
        ),
        updated_at: "2026-03-22T00:00:00.000Z",
      },
    ],
    hosts: Array.from({ length: secretCount }, (_value, index) => ({
      id: `host-${index + 1}`,
      encrypted_payload: encodeEncryptedPayload(
        JSON.stringify({
          id: `host-${index + 1}`,
          kind: "ssh",
          label: `Remote Host ${index + 1}`,
          hostname: `remote-${index + 1}.example.com`,
          port: 22,
          username: "ubuntu",
          authType: "password",
          privateKeyPath: null,
          secretRef: `secret:server-${index + 1}`,
          groupName: "Remote",
          terminalThemeId: null,
          createdAt: "2026-03-22T00:00:00.000Z",
          updatedAt: "2026-03-22T00:00:00.000Z",
        }),
        keyBase64,
      ),
      updated_at: "2026-03-22T00:00:00.000Z",
    })),
    secrets: Array.from({ length: secretCount }, (_value, index) => ({
      id: `secret:server-${index + 1}`,
      encrypted_payload: encodeEncryptedPayload(
        JSON.stringify({
          secretRef: `secret:server-${index + 1}`,
          label: `Server Secret ${index + 1}`,
          password: `pw-${index + 1}`,
          updatedAt: `2026-03-22T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
        }),
        keyBase64,
      ),
      updated_at: `2026-03-22T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
    })),
    knownHosts: [],
    portForwards: [],
    dnsOverrides: [],
    snippets: [],
    awsProfiles: [],
    tailnets: [],
    workspaces: [],
    preferences: [
      {
        id: "global-terminal",
        encrypted_payload: encodeEncryptedPayload(
          JSON.stringify({
            id: "global-terminal",
            globalTerminalThemeId: "kanagawa-wave",
            updatedAt: "2026-03-22T00:00:00.000Z",
          }),
          keyBase64,
        ),
        updated_at: "2026-03-22T00:00:00.000Z",
      },
    ],
  };
}

/** 가짜 서버(실제 동기화 규칙)로 잇는다. info 를 주면 /api/info 를 그것으로, null 이면 404(옛 서버)로 답한다. */
function connectFakeServer(info?: Record<string, unknown> | null) {
  const server = new FakeSyncServer();
  server.addUser("user-1");
  const posts: Array<Record<string, Array<{ id: string; deleted_at?: string | null }>>> = [];
  const fetchFake = fetchViaFakeServer(
    server,
    "user-1",
    ({ path, method, body }) => {
      if (method === "POST" && path === "/sync") {
        posts.push(body as Record<string, Array<{ id: string; deleted_at?: string | null }>>);
      }
    },
    info,
  );
  return { server, posts, fetchFake };
}

// 받은 것을 얹는 쓰기는 한 번이다. 나머지는 상태 표시·커서처럼 레코드 수와 상관없는 몇 번.
const UPDATE_STATE_BOUND = 8;

function createSyncService() {
  const authService = {
    getState: vi.fn().mockReturnValue({
      status: "authenticated",
    }),
    getAccessToken: vi.fn().mockReturnValue("access-token"),
    getServerUrl: vi.fn().mockReturnValue("https://ssh.doldolma.com"),
    getVaultKeyBase64: vi
      .fn()
      .mockReturnValue(Buffer.alloc(32, 1).toString("base64")),
    // E2EE 볼트 게이트 — 테스트 기본값은 잠금해제 상태(레거시 동작과 동일).
    isVaultReadyForSync: vi.fn().mockReturnValue(true),
    getVaultEpoch: vi.fn().mockReturnValue(1),
    getVaultStatus: vi.fn().mockReturnValue("unlocked"),
    getClientIdentificationHeaders: vi.fn().mockReturnValue({
      "X-Dolgate-Client": "desktop",
      "X-Dolgate-Client-Version": "1.8.0",
    }),
    handleVaultDekRejected: vi.fn().mockResolvedValue(undefined),
    forceUnauthenticated: vi.fn().mockResolvedValue(undefined),
    noteServerVaultSupport: vi.fn(),
    noteServerWebauthnSupport: vi.fn(),
    // 서버가 계정 데이터 수준을 저장할 수 있는지 알려 주는 자리. 목이 이걸 빠뜨리면 /api/info
    // 판정이 도중에 던져서 지원 여부가 'unknown' 으로 남는다.
    noteServerDataFloorSupport: vi.fn(),
    refreshSession: vi.fn().mockResolvedValue({
      status: "authenticated",
    }),
  };
  Object.assign(authService, {
    captureSyncContext: vi.fn(() => ({
      userId: "user-1",
      serverUrl: new URL(authService.getServerUrl()).toString(),
      accessToken: authService.getAccessToken(),
      vaultKeyBase64: authService.getVaultKeyBase64(),
      vaultEpoch: authService.getVaultEpoch(),
    })),
    isSyncContextCurrent: vi.fn(
      (context: {
        userId: string;
        serverUrl: string;
        vaultKeyBase64: string;
        vaultEpoch: number | null;
      }) =>
        context.userId === "user-1" &&
        context.serverUrl === new URL(authService.getServerUrl()).toString() &&
        context.vaultKeyBase64 === authService.getVaultKeyBase64() &&
        context.vaultEpoch === authService.getVaultEpoch(),
    ),
  });
  const hosts = {
    list: vi.fn().mockReturnValue([]),
    replaceAll: vi.fn(),
  };
  const groups = {
    list: vi.fn().mockReturnValue([]),
    replaceAll: vi.fn(),
  };
  const portForwards = {
    list: vi.fn().mockReturnValue([]),
    replaceAll: vi.fn(),
  };
  const dnsOverrides = {
    list: vi.fn().mockReturnValue([]),
    replaceAll: vi.fn(),
  };
  const snippets = {
    list: vi.fn().mockReturnValue([]),
    replaceAll: vi.fn(),
  };
  const tailnets = {
    listPayloads: vi.fn(() => []),
    replaceAll: vi.fn(),
  };
  const knownHosts = {
    list: vi.fn().mockReturnValue([]),
    replaceAll: vi.fn(),
  };
  const secretMetadata = {
    list: vi.fn().mockReturnValue([
      {
        secretRef: "secret:local",
        label: "Local Secret",
        hasPassword: true,
        hasPassphrase: false,
        hasManagedPrivateKey: false,
        hasCertificate: false,
        linkedHostCount: 1,
        updatedAt: "2026-03-22T00:00:00.000Z",
      },
      {
        secretRef: "secret:server",
        label: "Server Secret",
        hasPassword: false,
        hasPassphrase: true,
        hasManagedPrivateKey: true,
        hasCertificate: false,
        linkedHostCount: 2,
        updatedAt: "2026-03-22T00:00:00.000Z",
      },
    ]),
    remove: vi.fn(),
    replaceAll: vi.fn(),
    upsert: vi.fn(),
  };
  const secretStore = {
    remove: vi.fn().mockResolvedValue(undefined),
    load: vi.fn().mockResolvedValue(null),
    save: vi.fn().mockResolvedValue(undefined),
  };
  const awsProfiles = {
    listPayloads: vi.fn().mockReturnValue([]),
    replaceAll: vi.fn(),
  };
  const settings = {
    getSyncedTerminalPreferences: vi.fn().mockReturnValue({
      id: "global-terminal",
      globalTerminalThemeId: "dolssh-dark",
      updatedAt: "2026-03-22T00:00:00.000Z",
    }),
    replaceSyncedTerminalPreferences: vi.fn(),
    clearSyncedTerminalPreferences: vi.fn(),
  };
  const outboxRecords: Array<{
    kind:
      | "groups"
      | "hosts"
      | "secrets"
      | "knownHosts"
      | "portForwards"
      | "preferences"
      | "awsProfiles";
    recordId: string;
    deletedAt: string;
  }> = [];
  const outbox = {
    clearAll: vi.fn(() => {
      outboxRecords.splice(0, outboxRecords.length);
    }),
    clearMany: vi.fn(
      (
        records: Array<{
          kind:
            | "groups"
            | "hosts"
            | "secrets"
            | "knownHosts"
            | "portForwards"
            | "preferences"
            | "awsProfiles";
          recordId: string;
          deletedAt?: string;
        }>,
      ) => {
        const exactKeys = new Set(
          records
            .filter((record) => typeof record.deletedAt === "string")
            .map(
              (record) =>
                `${record.kind}:${record.recordId}:${record.deletedAt}`,
            ),
        );
        const fallbackKeys = new Set(
          records
            .filter((record) => typeof record.deletedAt !== "string")
            .map((record) => `${record.kind}:${record.recordId}`),
        );
        const remaining = outboxRecords.filter((entry) => {
          if (
            exactKeys.has(`${entry.kind}:${entry.recordId}:${entry.deletedAt}`)
          ) {
            return false;
          }
          if (fallbackKeys.has(`${entry.kind}:${entry.recordId}`)) {
            return false;
          }
          return true;
        });
        outboxRecords.splice(0, outboxRecords.length, ...remaining);
      },
    ),
    list: vi.fn(() => [...outboxRecords]),
    upsertDeletion: vi.fn(
      (
        kind:
          | "groups"
          | "hosts"
          | "secrets"
          | "knownHosts"
          | "portForwards"
          | "preferences"
          | "awsProfiles",
        recordId: string,
        deletedAt: string,
      ) => {
        const currentIndex = outboxRecords.findIndex(
          (entry) => entry.kind === kind && entry.recordId === recordId,
        );
        const nextRecord = { kind, recordId, deletedAt };
        if (currentIndex >= 0) {
          outboxRecords[currentIndex] = nextRecord;
          return;
        }
        outboxRecords.push(nextRecord);
      },
    ),
    records: outboxRecords,
  };
  const service = new SyncService(
    authService as never,
    hosts as never,
    groups as never,
    portForwards as never,
    dnsOverrides as never,
    snippets as never,
    knownHosts as never,
    secretMetadata as never,
    awsProfiles as never,
    settings as never,
    secretStore as never,
    outbox as never,
    tailnets as never,
    { list: vi.fn(() => []), replaceAll: vi.fn() } as never,
  );

  return {
    service,
    authService,
    hosts,
    groups,
    portForwards,
    dnsOverrides,
    knownHosts,
    secretMetadata,
    awsProfiles,
    settings,
    secretStore,
    outbox,
  };
}

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "dolssh-sync-service-"));
  process.env.DOLSSH_USER_DATA_DIR = tempDir;
  resetDesktopStateStorageForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetDesktopStateStorageForTests();
  delete process.env.DOLSSH_USER_DATA_DIR;
  delete process.env.DOLSSH_ALLOW_INSECURE_SECRET_STORAGE_FOR_TESTS;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("SyncService", () => {
  it("purges all synced cache and every local secret on logout", async () => {
    const {
      service,
      hosts,
      groups,
      portForwards,
      dnsOverrides,
      knownHosts,
      secretMetadata,
      settings,
      secretStore,
      outbox,
    } = createSyncService();

    await service.purgeSyncedCache();

    expect(secretStore.remove).toHaveBeenCalledTimes(2);
    expect(secretStore.remove).toHaveBeenCalledWith("secret:local");
    expect(secretStore.remove).toHaveBeenCalledWith("secret:server");
    expect(secretMetadata.remove).toHaveBeenCalledTimes(2);
    expect(secretMetadata.remove).toHaveBeenCalledWith("secret:local");
    expect(secretMetadata.remove).toHaveBeenCalledWith("secret:server");
    expect(hosts.replaceAll).toHaveBeenCalledWith([]);
    expect(groups.replaceAll).toHaveBeenCalledWith([]);
    expect(knownHosts.replaceAll).toHaveBeenCalledWith([]);
    expect(portForwards.replaceAll).toHaveBeenCalledWith([]);
    expect(dnsOverrides.replaceAll).toHaveBeenCalledWith([]);
    expect(settings.clearSyncedTerminalPreferences).toHaveBeenCalledWith();
    expect(outbox.clearAll).toHaveBeenCalledWith();
    expect(service.getState()).toEqual({
      status: "idle",
      lastSuccessfulSyncAt: null,
      // 이전 계정의 데이터 변경 시각이 다음 계정으로 새지 않게 명시적으로 지운다.
      lastDataChangeAt: null,
      pendingPush: false,
      errorMessage: null,
      awsProfilesServerSupport: "unknown",
    });
  });

  it("pauses remote sync while offline-authenticated and preserves pending work", async () => {
    const { service, authService, outbox } = createSyncService();
    authService.getState.mockReturnValue({
      status: "offline-authenticated",
    });
    outbox.list.mockReturnValue([
      {
        kind: "hosts",
        recordId: "host-1",
        deletedAt: "2026-03-22T00:00:00.000Z",
      },
    ]);

    const state = await service.pushDirty();

    expect(state.status).toBe("paused");
    expect(state.pendingPush).toBe(true);
  });

  it("marks pending push for offline local upserts even without deletion tombstones", async () => {
    const { service, authService } = createSyncService();
    authService.getState.mockReturnValue({
      status: "offline-authenticated",
    });

    const state = await service.pushDirty();

    expect(state.status).toBe("paused");
    expect(state.pendingPush).toBe(true);
    expect(getDesktopStateStorage().getState().sync.pendingPush).toBe(true);
  });

  it("refreshes the access token and retries when the server says it expired", async () => {
    const { service, authService } = createSyncService();
    let token = "expired-access-token";
    authService.getAccessToken.mockImplementation(() => token);
    authService.refreshSession.mockImplementation(async () => {
      token = "fresh-access-token";
      return { status: "authenticated" };
    });
    const { fetchFake, posts } = connectFakeServer();
    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      const expired = new Headers(init?.headers).get("Authorization") === "Bearer expired-access-token";
      if (expired && new URL(String(input)).pathname !== "/api/info") {
        return new Response(JSON.stringify({ error: "token has invalid claims: token is expired" }), { status: 401 });
      }
      return fetchFake(input, init);
    });

    const state = await service.bootstrap();
    service.pause();

    expect(authService.refreshSession).toHaveBeenCalledTimes(1);
    expect(state.status).toBe("ready");
    expect(posts).toHaveLength(1);
  });

  it("sends the user back to login when the session cannot be refreshed", async () => {
    const { service, authService } = createSyncService();
    authService.refreshSession.mockResolvedValue({ status: "unauthenticated" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string) =>
        new URL(String(input)).pathname === "/api/info"
          ? new Response("not found", { status: 404 })
          : new Response(JSON.stringify({ error: "token has invalid claims: token is expired" }), { status: 401 }),
      ),
    );

    const state = await service.bootstrap();

    expect(authService.forceUnauthenticated).toHaveBeenCalledTimes(1);
    expect(state.status).toBe("paused");
  });

  it("applies a large pull (220 hosts with secrets) in a bounded number of state writes", async () => {
    process.env.DOLSSH_ALLOW_INSECURE_SECRET_STORAGE_FOR_TESTS = "true";
    const { service, authService, secretMetadata } = createSyncService();
    secretMetadata.list.mockReturnValue([]);
    const { server, fetchFake } = connectFakeServer();
    const snapshot = createRemoteSnapshotWithManagedSecrets(authService.getVaultKeyBase64());
    for (const [kind, records] of Object.entries(snapshot)) {
      for (const record of records ?? []) {
        server.writePersonal("user-1", kind, record);
      }
    }
    vi.stubGlobal("fetch", fetchFake);
    const stateStorage = getDesktopStateStorage();
    const updateStateSpy = vi.spyOn(stateStorage, "updateState");

    const state = await service.bootstrap();
    service.pause();

    const persisted = stateStorage.getState();
    expect(state.status).toBe("ready");
    // 레코드 수와 상관없이 몇 번만 쓴다(받은 것은 한 번에 얹는다).
    expect(updateStateSpy.mock.calls.length).toBeLessThanOrEqual(UPDATE_STATE_BOUND);
    expect(persisted.data.hosts).toHaveLength(220);
    expect(persisted.data.secretMetadata).toHaveLength(220);
    expect(Object.keys(persisted.secure.managedSecretsByRef)).toHaveLength(220);
    expect(persisted.data.groups).toHaveLength(1);
  });

  it("keeps tombstones added during an in-flight push and sends them in a follow-up push", async () => {
    const { service, outbox } = createSyncService();
    outbox.records.push({ kind: "hosts", recordId: "host-1", deletedAt: "2026-03-22T00:00:00.000Z" });
    const { server, fetchFake, posts } = connectFakeServer();
    let releaseFirstPush: (() => void) | null = null;
    server.beforeWrite = () =>
      posts.length === 1
        ? new Promise<void>((resolve) => {
            releaseFirstPush = resolve;
          })
        : Promise.resolve();
    vi.stubGlobal("fetch", fetchFake);

    const first = service.bootstrap();
    await vi.waitFor(() => expect(releaseFirstPush).not.toBeNull());
    outbox.records.push({ kind: "hosts", recordId: "host-2", deletedAt: "2026-03-22T00:00:01.000Z" });
    outbox.records.push({ kind: "hosts", recordId: "host-3", deletedAt: "2026-03-22T00:00:02.000Z" });
    void service.pushDirty();
    releaseFirstPush!();
    const state = await first;
    service.pause();

    expect(state.status).toBe("ready");
    expect(state.pendingPush).toBe(false);
    expect(posts).toHaveLength(2);
    const deleted = (index: number) =>
      (posts[index]?.hosts ?? []).filter((record) => record.deleted_at).map((record) => record.id);
    expect(deleted(0)).toEqual(["host-1"]);
    expect(deleted(1)).toEqual(["host-2", "host-3"]);
    expect(outbox.records).toEqual([]);
  });

  it("does not clear tombstones when the push fails", async () => {
    const { service, outbox } = createSyncService();
    outbox.records.push({ kind: "hosts", recordId: "host-1", deletedAt: "2026-03-22T00:00:00.000Z" });
    const { fetchFake } = connectFakeServer();
    vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
      if (init?.method === "POST") {
        throw new Error("sync failed");
      }
      return fetchFake(input, init);
    });

    const state = await service.bootstrap();
    service.pause();

    expect(state.status).toBe("error");
    expect(state.pendingPush).toBe(true);
    expect(outbox.clearMany).not.toHaveBeenCalled();
    expect(outbox.records).toEqual([{ kind: "hosts", recordId: "host-1", deletedAt: "2026-03-22T00:00:00.000Z" }]);
  });

  it("leaves aws profiles and their tombstones out while the server does not support them", async () => {
    const { service, outbox } = createSyncService();
    outbox.records.push({ kind: "awsProfiles", recordId: "profile-1", deletedAt: "2026-04-07T00:00:00.000Z" });
    const { fetchFake, posts } = connectFakeServer({
      capabilities: { sync: { awsProfiles: false, watch: true }, vault: { e2ee: true } },
    });
    vi.stubGlobal("fetch", fetchFake);

    const state = await service.bootstrap();
    service.pause();

    expect(state.status).toBe("ready");
    expect(state.awsProfilesServerSupport).toBe("unsupported");
    expect(posts.length).toBeGreaterThan(0);
    expect(posts.every((body) => (body.awsProfiles ?? []).length === 0)).toBe(true);
    expect(outbox.records).toEqual([{ kind: "awsProfiles", recordId: "profile-1", deletedAt: "2026-04-07T00:00:00.000Z" }]);
  });

  it("treats a server without /api/info as not supporting aws profiles and leaves local ones alone", async () => {
    const { service } = createSyncService();
    const stateStorage = getDesktopStateStorage();
    const localProfile = { id: "profile-1", name: "default", kind: "sso", updatedAt: "2026-04-07T00:00:00.000Z" };
    stateStorage.updateState((state) => {
      state.data.awsProfiles = [localProfile] as never;
    });
    const { server, fetchFake } = connectFakeServer(null);
    // 서버 정보가 늦게 와도 — 그것을 읽기 전에는 맞추지 않는다(먼저 맞추면 모르는 서버에 AWS 프로필을 주고받는다).
    const slowInfo = async (input: URL | string, init?: RequestInit) => {
      if (new URL(String(input)).pathname === "/api/info") {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return fetchFake(input, init);
    };
    server.writePersonal("user-1", "awsProfiles", {
      id: "remote-profile",
      encrypted_payload: encodeEncryptedPayload(
        JSON.stringify({
          id: "remote-profile",
          name: "remote-default",
          kind: "static",
          region: "us-east-1",
          updatedAt: "2026-04-07T01:00:00.000Z",
        }),
        Buffer.alloc(32, 1).toString("base64"),
      ),
      updated_at: "2026-04-07T01:00:00.000Z",
    });
    vi.stubGlobal("fetch", slowInfo);

    const state = await service.bootstrap();
    service.pause();

    expect(state.awsProfilesServerSupport).toBe("unsupported");
    expect(stateStorage.getState().data.awsProfiles).toEqual([localProfile]);
  });
});
