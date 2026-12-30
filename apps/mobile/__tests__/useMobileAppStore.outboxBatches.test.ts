import { act } from "react-test-renderer";
import type {
  AuthSession,
  AuthState,
  LoadedManagedSecretPayload,
  SshHostRecord,
} from "@dolssh/shared-core";
import { computeVaultDekVerifier, createVaultKdfDescriptor } from "@dolssh/shared-core";
import { resetPushBatches } from "../../../packages/shared-core/src/vault-core/push-batches";
import { toByteArray } from "base64-js";
import { Buffer } from "buffer";
import {
  createDefaultMobileSettings,
  createDefaultSyncStatus,
} from "../src/lib/mobile";
import {
  resetMobileStoreRuntimeForTests,
  useMobileAppStore,
} from "../src/store/useMobileAppStore";
import { installFakeSync, jsonResponse, type FakeSync } from "../test-support/fake-sync";
import { vaults } from "../src/store/vaults";
import { setAppState } from "../test-support/app-vaults";

/*
 * 모바일 올리기 — 묶음으로 나눠, 너무 큰 레코드는 이름을 알리고 다시 보내지 않는다.
 *
 * 서버 앞의 리버스 프록시(nginx 기본 1MB)는 본문이 크면 서버에 닿기 전에 413 을 준다. 올릴 것이 많으면(오프라인에서 많이
 * 고쳤을 때) 요청 하나가 그것을 넘어 통째로 못 올라갔다(2026-11-13). 묶음 나누기는 코어가 한다 — 여기서는 폰의 동기화째(토큰
 * 갱신·실패 뒤 다시 하기 포함) 본다.
 */

const VAULT_KEY_BASE64 = Buffer.alloc(32, 7).toString("base64");
const T1 = "2026-11-13T00:00:00.000Z";

function createAuthenticatedState(): AuthState {
  const session: AuthSession = {
    user: { id: "user-1", email: "batches@example.com" },
    tokens: {
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresInSeconds: 900,
    },
    vaultBootstrap: { keyBase64: VAULT_KEY_BASE64 },
    offlineLease: {
      token: "offline-token",
      issuedAt: "2026-11-13T00:00:00.000Z",
      expiresAt: "2026-11-14T00:00:00.000Z",
      verificationPublicKeyPem: "public-key",
    },
    syncServerTime: "2026-11-13T00:00:00.000Z",
  };
  return { status: "authenticated", session, offline: null, errorMessage: null };
}

function host(n: number, label = `bulk-${n}`): SshHostRecord {
  return {
    id: `host-${n}`,
    kind: "ssh",
    label,
    hostname: `10.60.0.${n % 250}`,
    port: 22,
    username: "ec2-user",
    authType: "password",
    secretRef: `secret-${n}`,
    groupName: null,
    createdAt: T1,
    updatedAt: T1,
  } as SshHostRecord;
}

function secret(n: number, password: string, updatedAt = T1): LoadedManagedSecretPayload {
  return { secretRef: `secret-${n}`, label: `bulk-${n} credentials`, password, updatedAt };
}

const LIMIT = 1024 * 1024;

/**
 * 앞단(본문 한도 1MB) 뒤의 가짜 동기화 서버. fail 에 넣은 차례의 올리기는 그 상태로 답한다(서버에 닿지 않는다). 한도를 넘는
 * 본문은 서버가 413 으로 거절한다.
 */
function startServer() {
  let posted = 0;
  const fail = new Map<number, number>();
  const failed = new Set<number>();
  let refreshes = 0;
  const fake: FakeSync = installFakeSync({
    serverOptions: { bodyLimit: LIMIT },
    info: null,
    routes: (url, init) => {
      if (url.pathname === "/auth/refresh") {
        refreshes += 1;
        return jsonResponse({
          ...(createAuthenticatedState().session as AuthSession),
          tokens: { accessToken: `access-${refreshes + 1}`, refreshToken: `refresh-${refreshes + 1}`, expiresInSeconds: 900 },
        });
      }
      if (url.pathname === "/sync" && init?.method === "POST") {
        posted += 1;
        const status = fail.get(posted);
        if (status) {
          failed.add(posted);
          return jsonResponse({ error: "실패" }, status);
        }
      }
      return undefined;
    },
  });
  /** 서버가 받은 올리기마다 그 안의 레코드(종류:id). */
  const accepted = () =>
    fake.requests
      .filter(request => request.method === "POST" && request.path === "/sync")
      .map((request, index) => ({ ordinal: index + 1, body: request.body as Record<string, Array<{ id: string }>> }))
      .filter(({ ordinal, body }) => !failed.has(ordinal) && Buffer.byteLength(JSON.stringify(body)) <= LIMIT)
      .map(({ body }) => Object.entries(body).flatMap(([kind, records]) => records.map(record => `${kind}:${record.id}`)));
  const bodies = () =>
    fake.requests
      .filter(request => request.method === "POST" && request.path === "/sync")
      .map(request => Buffer.byteLength(JSON.stringify(request.body)));
  return { fake, fail, accepted, bodies, sentIds: () => accepted().flat() };
}

/** E2EE(v2) 볼트 — 바뀐 것만 받는다. 옛 v1 볼트는 서버가 받을 때마다 통째로 답한다. */
function e2eeState(): { auth: AuthState; vault: ReturnType<typeof useMobileAppStore.getState>["vault"] } {
  const base = createAuthenticatedState();
  const kdf = createVaultKdfDescriptor();
  const session = {
    ...(base.session as AuthSession),
    vaultBootstrap: {
      version: 2,
      wrappedDekBase64: "wrapped-dek",
      epoch: 1,
      dekVerifierBase64: computeVaultDekVerifier(toByteArray(VAULT_KEY_BASE64)),
      kdf,
    },
  } as AuthSession;
  return {
    auth: { ...base, session },
    vault: {
      status: "unlocked",
      dekBase64: VAULT_KEY_BASE64,
      wrappedDekBase64: "wrapped-dek",
      kdf,
      epoch: 1,
      wrapRevision: 0,
    },
  };
}

function seed(input: { hosts: SshHostRecord[]; secrets: LoadedManagedSecretPayload[]; e2ee?: boolean }): void {
  setAppState({
    hydrated: true,
    bootstrapping: false,
    authGateResolved: true,
    secureStateReady: true,
    auth: createAuthenticatedState(),
    vault: { status: "legacy", epoch: 0, migrationRequired: false },
    ...(input.e2ee ? e2eeState() : {}),
    settings: createDefaultMobileSettings(),
    syncStatus: createDefaultSyncStatus(),
    sessions: [],
  });
  // 아직 서버에 없는 것 — 끊긴 채 만든 것과 같다.
  const { vault } = vaults.personal;
  vault.batch(() => {
    input.hosts.forEach(item => vault.put("hosts", item.id, item));
    input.secrets.forEach(item => vault.put("secrets", item.secretRef, item));
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await useMobileAppStore.getState().syncNow();
  });
}

async function waitUntil(what: string, predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting: ${what}`);
    }
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
    });
  }
}

describe("mobile push in batches", () => {
  const originalFetch = globalThis.fetch;
  const count = 900;
  const bulk = () => ({
    hosts: Array.from({ length: count }, (_, n) => host(n)),
    secrets: Array.from({ length: count }, (_, n) => secret(n, `pw-${n}-${"x".repeat(1200)}`)),
  });

  beforeEach(() => {
    resetMobileStoreRuntimeForTests();
    resetPushBatches();
  });

  afterEach(() => {
    resetMobileStoreRuntimeForTests();
    globalThis.fetch = originalFetch;
  });

  it("uploads more than the proxy limit in batches, all of it once", async () => {
    const server = startServer();
    seed(bulk());

    await flush();
    await waitUntil("everything is uploaded", () => new Set(server.sentIds()).size === count * 2);

    expect(server.bodies().length).toBeGreaterThan(1);
    expect(Math.max(...server.bodies())).toBeLessThanOrEqual(256 * 1024 + 1024);
    expect(server.sentIds()).toHaveLength(count * 2);
    expect(useMobileAppStore.getState().syncStatus.pendingPush).toBe(false);
  });

  it("when a later batch fails, sends only what did not go in — never a record twice", async () => {
    const server = startServer();
    server.fail.set(2, 500);
    seed(bulk());

    await flush();
    const firstRound = server.sentIds();
    expect(firstRound.length).toBeGreaterThan(0);
    expect(firstRound.length).toBeLessThan(count * 2);

    await flush();
    await waitUntil("the rest is uploaded", () => new Set(server.sentIds()).size === count * 2);

    const all = server.sentIds();
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(count * 2);
  });

  it("after a token refresh in the middle, sends only the batches that had not gone in", async () => {
    const server = startServer();
    // 둘째 묶음에서 토큰이 만료됐다(401) — 갱신한 뒤 같은 요청을 다시 보내고 이어 간다.
    server.fail.set(2, 401);
    seed(bulk());

    await flush();
    await waitUntil("everything is uploaded", () => new Set(server.sentIds()).size === count * 2);

    const all = server.sentIds();
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(count * 2);
    expect(useMobileAppStore.getState().auth.session?.tokens.accessToken).toBe("access-2");
  });

  // 알림은 그 기록을 줄이거나 지울 때까지 남는다.
  it("names a record too large for the proxy, does not resend it, and sends it once it shrinks", async () => {
    const server = startServer();
    const notices: string[] = [];
    const unsubscribe = useMobileAppStore.subscribe(state => {
      const message = state.syncStatus.errorMessage;
      if (state.syncStatus.status === "error" && message && notices.at(-1) !== message) {
        notices.push(message);
      }
    });
    seed({
      hosts: [host(0, "web-1"), host(1, "jump-box")],
      secrets: [secret(0, "short"), secret(1, "k".repeat(1_200_000))],
      e2ee: true,
    });

    try {
      await flush();
    } finally {
      unsubscribe();
    }

    expect(server.sentIds().sort()).toEqual(["hosts:host-0", "hosts:host-1", "secrets:secret-0"]);
    expect(server.bodies().filter(bytes => bytes > LIMIT)).toHaveLength(1);
    expect(notices).toEqual([expect.stringContaining("bulk-1 credentials")]);
    let state = useMobileAppStore.getState();

    // 그대로면 다시 보내지 않는다 — 다른 기기의 변경을 받아도.
    server.fake.writePersonal("hosts", "host-9", host(9, "from desktop"), "2026-11-13T02:00:00.000Z", VAULT_KEY_BASE64);
    await waitUntil("the other edit arrives", () => vaults.personal.hosts.list().some(item => item.id === "host-9"));
    await flush();
    expect(server.bodies().filter(bytes => bytes > LIMIT)).toHaveLength(1);
    expect(server.fake.personalRecord("secrets", "secret-1")).toBeUndefined();

    // 줄이면(새 시각) 다시 간다.
    act(() => {
      vaults.personal.credentials.save({ ...secret(1, "now-short") });
    });
    await flush();
    state = useMobileAppStore.getState();
    expect(server.sentIds()).toContain("secrets:secret-1");
    expect(state.syncStatus.status).toBe("ready");
    expect(state.syncStatus.errorMessage).toBeNull();
    expect(state.syncStatus.pendingPush).toBe(false);
  });
});
