import { act } from "react-test-renderer";
import type {
  AuthSession,
  AuthState,
  LoadedManagedSecretPayload,
  SshHostRecord,
  SyncRecord,
} from "@dolssh/shared-core";
import { isSshHostRecord, normalizeJumpHostIds, openRecord } from "@dolssh/shared-core";
import { Buffer } from "buffer";
import {
  createDefaultMobileSettings,
  createDefaultSyncStatus,
  createUnauthenticatedState,
} from "../src/lib/mobile";
import {
  resetMobileStoreRuntimeForTests,
  useMobileAppStore,
} from "../src/store/useMobileAppStore";
import { installFakeSync, type FakeSync } from "../test-support/fake-sync";
import { vaults } from "../src/store/vaults";
import {
  personalSecrets,
  putTeamVault,
  setAppState,
} from "../test-support/app-vaults";

const VAULT_KEY_BASE64 = Buffer.alloc(32, 7).toString("base64");

function createAuthSession(): AuthSession {
  return {
    user: { id: "user-1", email: "hosts@example.com" },
    tokens: {
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresInSeconds: 900,
    },
    vaultBootstrap: { keyBase64: VAULT_KEY_BASE64 },
    offlineLease: {
      token: "offline-token",
      issuedAt: "2026-07-11T00:00:00.000Z",
      expiresAt: "2026-07-12T00:00:00.000Z",
      verificationPublicKeyPem: "public-key",
    },
    syncServerTime: "2026-07-11T00:00:00.000Z",
  };
}

function createAuthenticatedState(): AuthState {
  return {
    status: "authenticated",
    session: createAuthSession(),
    offline: null,
    errorMessage: null,
  };
}

// push 페이로드의 암호화 레코드를 열어서 실제 내용까지 검증한다.
function decryptRecord<T>(encryptedPayload: string): T {
  return openRecord(encryptedPayload, VAULT_KEY_BASE64) as T;
}

function createExistingHost(): SshHostRecord {
  return {
    id: "host-1",
    kind: "ssh",
    label: "Existing host",
    hostname: "old.example.com",
    port: 22,
    username: "ubuntu",
    authType: "password",
    secretRef: "secret-1",
    groupName: "work",
    // 모바일 폼이 다루지 않는 데스크톱 관리 필드 — 수정 후에도 보존돼야 한다.
    jumpHostIds: ["jump-1"],
    env: [{ key: "FOO", value: "bar" }],
    favorite: true,
    startupCommand: { type: "command", command: "cd /srv" },
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
}

function resetStore(overrides?: {
  auth?: AuthState;
  hosts?: SshHostRecord[];
  secretsByRef?: Record<string, LoadedManagedSecretPayload>;
}): void {
  const auth = overrides?.auth ?? createUnauthenticatedState();
  setAppState({
    hydrated: true,
    bootstrapping: false,
    authGateResolved: true,
    secureStateReady: true,
    auth,
    vault: auth.session?.vaultBootstrap.keyBase64
      ? { status: "legacy", epoch: 0, migrationRequired: false }
      : { status: "none" },
    settings: createDefaultMobileSettings(),
    syncStatus: createDefaultSyncStatus(),
    groups: [],
    hosts: overrides?.hosts ?? [],
    awsProfiles: [],
    knownHosts: [],
    sessions: [],
    sftpSessions: [],
    sftpTransfers: [],
    sftpCopyBuffer: null,
    activeSessionTabId: null,
    activeConnectionTab: null,
    secretsByRef: overrides?.secretsByRef ?? {},
    pendingBrowserLoginState: null,
    pendingServerKeyPrompt: null,
    pendingCredentialPrompt: null,
    pendingCredentialRetry: null,
  });
}

describe("useMobileAppStore host mutations", () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = jest.fn<
    Promise<Response>,
    [RequestInfo | URL, RequestInit?]
  >();

  beforeAll(() => {
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(async () => {
    resetMobileStoreRuntimeForTests();
    fetchMock.mockReset();
    jest.clearAllMocks();
    await act(async () => {
      resetStore();
    });
  });

  afterEach(async () => {
    resetMobileStoreRuntimeForTests();
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
    fake = null;
    await act(async () => {
      resetStore();
    });
  });

  let fake: FakeSync | null = null;
  let offline = false;
  /**
   * 가짜 동기화 서버를 붙인다(동기화 루프가 쓰는 길 전부). 지금 로컬에 있는 호스트·비밀값은 서버에도 있는 것으로 둔다 — 맞춰
   * 둔 상태라 고친 것만 올라간다.
   */
  function useServer(): FakeSync {
    offline = false;
    fake = installFakeSync({
      routes: () => {
        if (offline) {
          throw new TypeError("Network request failed");
        }
        return undefined;
      },
    });
    for (const [kind, idName] of [["hosts", "id"], ["secrets", "secretRef"]]) {
      for (const record of vaults.personal.vault.list(kind)) {
        fake.writePersonal(kind, String(record[idName]), record, String(record.updatedAt), VAULT_KEY_BASE64);
      }
    }
    return fake;
  }
  /** 앱이 서버에 올린 본문(POST /sync). */
  const pushedPayloads = (): Record<string, SyncRecord[]>[] =>
    (fake?.requests ?? [])
      .filter((request) => request.method === "POST" && request.path === "/sync")
      .map((request) => request.body as Record<string, SyncRecord[]>);
  /** 루프가 올릴 것을 다 올릴 때까지 기다린다. */
  async function flush(): Promise<void> {
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
  }

  it("creates a host with credentials and pushes both records before updating local state", async () => {

    await act(async () => {
      resetStore({ auth: createAuthenticatedState() });
    });
    useServer();

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        label: "  New host  ",
        hostname: " new.example.com ",
        port: 2222,
        username: " deploy ",
        authType: "password",
        groupName: "work/aws",
        credentials: { password: "hunter2" },
      });
    });
    await flush();

    // push 내용 검증 — 호스트와 시크릿이 같은 요청에 담긴다.
    expect(pushedPayloads()).toHaveLength(1);
    const payload = pushedPayloads()[0];
    expect(payload.hosts).toHaveLength(1);
    expect(payload.secrets).toHaveLength(1);
    const pushedHost = decryptRecord<SshHostRecord>(
      payload.hosts[0].encrypted_payload,
    );
    expect(pushedHost.label).toBe("New host");
    expect(pushedHost.hostname).toBe("new.example.com");
    expect(pushedHost.port).toBe(2222);
    expect(pushedHost.username).toBe("deploy");
    expect(pushedHost.groupName).toBe("work/aws");
    expect(pushedHost.secretRef).toBeTruthy();
    const pushedSecret = decryptRecord<LoadedManagedSecretPayload>(
      payload.secrets[0].encrypted_payload,
    );
    expect(payload.secrets[0].id).toBe(pushedHost.secretRef);
    expect(pushedSecret.password).toBe("hunter2");

    // 로컬 반영 검증.
    expect(vaults.personal.hosts.list().map(({ label }) => label)).toEqual(["New host"]);
    const secretRef = pushedHost.secretRef ?? "";
    expect(personalSecrets()[secretRef]?.password).toBe("hunter2");
    expect(vaults.personal.credentials.getMetadata(secretRef)?.linkedHostCount).toBe(1);
  });

  // 인증서 인증은 개인 키와 인증서를 한 시크릿에 함께 담아야 한다 — 엔진이 둘을 같이 받는다.
  it("stores a certificate credential with its private key", async () => {

    await act(async () => {
      resetStore({ auth: createAuthenticatedState() });
    });
    useServer();

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        label: "Cert host",
        hostname: "cert.example.com",
        port: 22,
        username: "ubuntu",
        authType: "certificate",
        credentials: {
          privateKeyPem: "-----BEGIN OPENSSH PRIVATE KEY-----",
          certificateText: "ssh-ed25519-cert-v01@openssh.com AAAA",
          passphrase: "pass",
        },
      });
    });
    await flush();

    const payload = pushedPayloads()[0];
    const pushedHost = decryptRecord<SshHostRecord>(
      payload.hosts[0].encrypted_payload,
    );
    expect(pushedHost.authType).toBe("certificate");
    const pushedSecret = decryptRecord<LoadedManagedSecretPayload>(
      payload.secrets[0].encrypted_payload,
    );
    expect(pushedSecret.privateKeyPem).toBe(
      "-----BEGIN OPENSSH PRIVATE KEY-----",
    );
    expect(pushedSecret.certificateText).toBe(
      "ssh-ed25519-cert-v01@openssh.com AAAA",
    );
    expect(pushedSecret.passphrase).toBe("pass");
    expect(
      vaults.personal.credentials.getMetadata(pushedHost.secretRef!)?.hasCertificate,
    ).toBe(true);
  });

  // 인증서 없이 개인 키만 오면 자격 증명이 성립하지 않는다 — 반쪽 시크릿을 만들지 않는다.
  it("rejects a certificate credential that is missing the certificate", async () => {
    await act(async () => {
      resetStore({ auth: createAuthenticatedState() });
    });

    await expect(
      useMobileAppStore.getState().saveHost({
        hostId: undefined,
        label: "Cert host",
        hostname: "cert.example.com",
        port: 22,
        username: "ubuntu",
        authType: "certificate",
        credentials: {
          privateKeyPem: "-----BEGIN OPENSSH PRIVATE KEY-----",
        },
      }),
    ).rejects.toThrow("개인 키와 인증서를 함께");
    expect(vaults.personal.hosts.list()).toHaveLength(0);
  });

  // 쓰기는 로컬 우선이다 — 서버가 죽어 있어도 호스트는 저장되고, 못 민 변경은 남아 다음 기회에 나간다. 예전에는 push 가 실패하면 로컬도 안 바뀌어 오프라인에서
  // 아무것도 할 수 없었다.
  it("keeps the local change and queues it when the push fails", async () => {
    await act(async () => {
      resetStore({ auth: createAuthenticatedState() });
    });
    const server = useServer();
    offline = true;

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        label: "Broken push",
        hostname: "example.com",
        port: 22,
        username: "ubuntu",
        authType: "password",
      });
    });
    await flush();

    // 로컬에는 남고, 못 올린 것이 있다고 표시한다.
    expect(vaults.personal.hosts.list()).toHaveLength(1);
    expect(useMobileAppStore.getState().syncStatus.pendingPush).toBe(true);
    expect(server.personal("hosts", VAULT_KEY_BASE64)).toEqual([]);

    // 다시 닿으면 올라간다.
    offline = false;
    await flush();
    expect(server.personal<SshHostRecord>("hosts", VAULT_KEY_BASE64).map((host) => host.label)).toEqual([
      "Broken push",
    ]);
    expect(useMobileAppStore.getState().syncStatus.pendingPush).toBe(false);
  });

  it("preserves desktop-managed fields and identity when editing", async () => {

    const existing = createExistingHost();
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [existing],
      });
    useServer();
    });

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        hostId: existing.id,
        label: "Renamed host",
        hostname: "new.example.com",
        port: 2200,
        username: "deploy",
        authType: "password",
        groupName: null,
      });
    });
    await flush();

    const pushedHost = decryptRecord<SshHostRecord>(
      pushedPayloads()[0].hosts[0].encrypted_payload,
    );
    // 폼 필드는 갱신되고
    expect(pushedHost.label).toBe("Renamed host");
    expect(pushedHost.authType).toBe("password");
    expect(pushedHost.groupName).toBeNull();
    // 정체성과 데스크톱 관리 필드는 보존된다.
    expect(pushedHost.id).toBe(existing.id);
    expect(pushedHost.secretRef).toBe(existing.secretRef);
    // 만든 시각은 그대로다 — 밀리초 뒤에 "이력을 아는 앱이 썼다"는 표시만 붙는다.
    expect(pushedHost.createdAt.startsWith(existing.createdAt.slice(0, -1))).toBe(true);
    expect(pushedHost.jumpHostIds).toEqual(["jump-1"]);
    expect(pushedHost.env).toEqual([{ key: "FOO", value: "bar" }]);
    expect(pushedHost.favorite).toBe(true);
    // 필드를 생략하면 보존이다. undefined 를 그대로 쓰면 직렬화에서 키가 빠져 지워진다.
    expect(pushedHost.startupCommand).toEqual({
      type: "command",
      command: "cd /srv",
    });
    // 자격증명을 안 넣었으니 시크릿은 push 되지 않는다.
    expect(pushedPayloads()[0].secrets ?? []).toHaveLength(0);

    expect(vaults.personal.hosts.list()[0].label).toBe("Renamed host");
  });

  // 읽는 쪽(normalizeJumpHostIds)은 배열이 비면 레거시 jumpHostId 로 폴백한다. 배열만 비우면
  // 방금 지운 홉을 계속 경유하고, 데스크톱이 그것을 배열로 되살려 모든 기기에 되밀었다.
  it("clears the legacy jumpHostId mirror when the chain is emptied", async () => {
    const existing: SshHostRecord = {
      ...createExistingHost(),
      jumpHostIds: ["jump-1"],
      jumpHostId: "jump-1",
    } as SshHostRecord;
    await act(async () => {
      resetStore({ hosts: [existing] });
    });

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        hostId: existing.id,
        label: existing.label,
        hostname: existing.hostname,
        port: existing.port,
        username: existing.username,
        authType: "password",
        groupName: existing.groupName,
        jumpHostIds: null,
      });
    });

    const saved = vaults.personal.hosts.list()[0] as SshHostRecord & {
      jumpHostId?: string | null;
    };
    expect(saved.jumpHostIds).toBeNull();
    expect(saved.jumpHostId).toBeNull();
    expect(
      normalizeJumpHostIds(saved.jumpHostIds, saved.jumpHostId),
    ).toEqual([]);
  });

  // 반대 방향도 맞아야 한다 — 첫 홉이 미러에 들어가야 옛 클라이언트가 같은 경로를 쓴다.
  it("mirrors the first hop into the legacy jumpHostId field", async () => {
    const existing = createExistingHost();
    await act(async () => {
      resetStore({ hosts: [existing] });
    });

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        hostId: existing.id,
        label: existing.label,
        hostname: existing.hostname,
        port: existing.port,
        username: existing.username,
        authType: "password",
        groupName: existing.groupName,
        jumpHostIds: ["jump-2", "jump-3"],
      });
    });

    const saved = vaults.personal.hosts.list()[0] as SshHostRecord & {
      jumpHostId?: string | null;
    };
    expect(saved.jumpHostIds).toEqual(["jump-2", "jump-3"]);
    expect(saved.jumpHostId).toBe("jump-2");
  });

  it("unlinks the credential of an RDP host", async () => {
    const existing = {
      id: "rdp-1",
      kind: "rdp",
      label: "Office PC",
      hostname: "10.0.0.5",
      port: 3389,
      secretRef: "secret-rdp",
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
    } as unknown as SshHostRecord;
    await act(async () => {
      resetStore({ hosts: [existing] });
    });

    await act(async () => {
      await useMobileAppStore.getState().saveRemoteDesktopHost({
        hostId: existing.id,
        kind: "rdp",
        label: existing.label,
        hostname: existing.hostname,
        port: existing.port,
        secretRef: null,
      });
    });

    expect(vaults.personal.vault.get("hosts", "rdp-1")?.secretRef).toBeNull();
  });

  // 새로 넣은 것은 늘 새 인증 정보다(데스크톱과 같다). 같이 쓰던 것을 덮으면 다른 호스트의 비밀번호까지 바뀐다.
  it("makes a new credential for the host from what was typed, and leaves the one it used alone", async () => {
    const existing = createExistingHost();
    const copy = { ...existing, id: "host-2", label: "Copy" };
    const shared = { secretRef: "secret-1", label: "Shared", password: "old-password", updatedAt: "2026-07-01T00:00:00.000Z" };
    await act(async () => {
      resetStore({ auth: createAuthenticatedState(), hosts: [existing, copy], secretsByRef: { "secret-1": shared } });
      useServer();
    });

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        ...{ hostname: existing.hostname, port: existing.port, username: existing.username, hostId: existing.id, label: existing.label },
        authType: "privateKey",
        credentials: { privateKeyPem: " PRIVATE KEY\n", passphrase: "pp" },
      });
    });
    await flush();
    const [mine, other] = ["host-1", "host-2"].map((id) => vaults.personal.hosts.getById(id) as SshHostRecord);
    expect(other).toMatchObject({ authType: "password", secretRef: "secret-1" });
    expect(personalSecrets()["secret-1"]).toMatchObject({ label: "Shared", password: "old-password" });
    expect(mine.authType).toBe("privateKey");
    expect(personalSecrets()[mine.secretRef!]).toMatchObject({ label: "Existing host", privateKeyPem: "PRIVATE KEY", passphrase: "pp" });
    expect(personalSecrets()[mine.secretRef!]?.password).toBeUndefined();
    // 새것만 올린다.
    expect(pushedPayloads()[0].secrets.map(({ id }) => id)).toEqual([mine.secretRef]);
  });

  it("links a saved credential picked from the list", async () => {
    const existing = createExistingHost();
    const at = "2026-07-01T00:00:00.000Z";
    await act(async () => {
      resetStore({
        hosts: [existing],
        secretsByRef: {
          "secret-1": { secretRef: "secret-1", label: "Old", password: "old", updatedAt: at },
          "secret-key": { secretRef: "secret-key", label: "Key", privateKeyPem: "KEY", updatedAt: at },
        },
      });
    });
    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        ...{ hostname: existing.hostname, port: existing.port, username: existing.username, hostId: existing.id, label: existing.label },
        authType: "privateKey",
        secretRef: "secret-key",
      });
    });
    expect(vaults.personal.vault.get("hosts", existing.id)).toMatchObject({ authType: "privateKey", secretRef: "secret-key" });
    expect(Object.keys(personalSecrets())).toHaveLength(2);
  });

  // 편집 화면. 데스크톱의 편집 창과 같다.
  describe("editing a saved credential", () => {
    const at = "2026-07-01T00:00:00.000Z";
    const rdp = (id: string) =>
      ({ id, kind: "rdp", label: id, hostname: "10.0.0.5", port: 3389, secretRef: "secret-1", createdAt: at, updatedAt: at }) as unknown as SshHostRecord;
    const ssh = (id: string): SshHostRecord => ({ ...createExistingHost(), id, label: id });
    const secretOf = (id: string) => personalSecrets()[(vaults.personal.hosts.getById(id) as SshHostRecord).secretRef!];
    const seed = async (host: (id: string) => SshHostRecord, saved: object) => {
      await act(async () => {
        resetStore({ hosts: [host("a"), host("b")], secretsByRef: { "secret-1": { secretRef: "secret-1", label: "Shared", updatedAt: at, ...saved } } });
      });
    };
    const save = async (input: Partial<Parameters<ReturnType<typeof useMobileAppStore.getState>["saveCredential"]>[0]>) => {
      let edited!: Awaited<ReturnType<ReturnType<typeof useMobileAppStore.getState>["saveCredential"]>>;
      await act(async () => {
        edited = await useMobileAppStore.getState().saveCredential({
          ...{ secretRef: "secret-1", hostId: null, label: "Shared", use: { kind: "ssh", authType: "password" }, credentials: {} },
          ...input,
        });
      });
      return edited;
    };

    it("changes every host that uses it, together with how they sign in", async () => {
      await seed(ssh, { password: "old" });
      const edited = await save({ label: " Keys ", use: { kind: "ssh", authType: "privateKey" }, credentials: { password: "typed before", privateKeyPem: "KEY" } });
      expect(edited).toEqual({ secretRef: "secret-1", authType: "privateKey" });
      for (const id of ["a", "b"]) {
        expect(vaults.personal.vault.get("hosts", id)).toMatchObject({ secretRef: "secret-1", authType: "privateKey" });
      }
      expect(secretOf("a")).toMatchObject({ label: "Keys", privateKeyPem: "KEY" });
      expect(secretOf("a")).not.toHaveProperty("password");
    });

    it("gives only this host a new one", async () => {
      await seed(ssh, { password: "old" });
      const edited = await save({ hostId: "a", credentials: { password: "new" } });
      expect(vaults.personal.vault.get("hosts", "a")).toMatchObject({ secretRef: edited.secretRef, authType: "password" });
      expect(edited.secretRef).not.toBe("secret-1");
      expect(secretOf("a")).toMatchObject({ label: "Shared", password: "new" });
      expect(secretOf("b")).toMatchObject({ secretRef: "secret-1", password: "old" });
    });

    // 비운 필드는 비운 것이다. 종류가 적히지 않은 옛 RDP 것도 그렇다.
    it.each([
      ["", { kind: "rdp" as const }],
      [" even when its kind was never written down", {}],
    ])("clears an emptied RDP domain%s", async (_name, written) => {
      await seed(rdp, { ...written, username: "Administrator", domain: "CORP", password: "pw" });
      await save({ use: { kind: "rdp" }, credentials: { username: " operator ", domain: "", password: "pw" } });
      expect(secretOf("a")).toMatchObject({ kind: "rdp", username: "operator", password: "pw" });
      expect(secretOf("a")).not.toHaveProperty("domain");
    });

    it("keeps an RDP host's own copy a complete account", async () => {
      await seed(rdp, { kind: "rdp", username: "Administrator", password: "pw" });
      await save({ hostId: "a", use: { kind: "rdp" }, credentials: { username: "operator", domain: "LAB", password: "new" } });
      expect(secretOf("a")).toMatchObject({ kind: "rdp", username: "operator", domain: "LAB", password: "new" });
      expect(secretOf("b")).toMatchObject({ username: "Administrator", password: "pw" });
    });

    it.each([
      ["an SSH password", ssh, { kind: "ssh" as const, authType: "password" as const }, {}, "비밀번호를"],
      ["an SSH key", ssh, { kind: "ssh" as const, authType: "privateKey" as const }, { passphrase: "pp" }, "개인 키를"],
      ["an RDP account", rdp, { kind: "rdp" as const }, { password: "pw" }, "사용자 이름을"],
      ["a VNC password", rdp, { kind: "vnc" as const }, { username: "alice" }, "비밀번호를"],
    ])("refuses to save without %s", async (_name, host, use, credentials, reason) => {
      await seed(host, { password: "old" });
      await expect(useMobileAppStore.getState().saveCredential({ secretRef: "secret-1", hostId: null, label: "Shared", use, credentials })).rejects.toThrow(reason);
      expect(personalSecrets()["secret-1"]?.password).toBe("old");
    });

    it("says so when it was deleted meanwhile", async () => {
      await seed(ssh, { password: "old" });
      vaults.personal.credentials.remove("secret-1");
      await expect(
        useMobileAppStore.getState().saveCredential({ secretRef: "secret-1", hostId: "a", label: "", use: { kind: "ssh", authType: "password" }, credentials: { password: "new" } }),
      ).rejects.toThrow("불러오지 못했습니다");
    });
  });

  it("refuses an RDP account that has no password to go with it", async () => {
    await act(async () => {
      resetStore();
    });
    await expect(
      useMobileAppStore.getState().saveRemoteDesktopHost({
        ...{ kind: "rdp", label: "pc", hostname: "10.0.0.5", port: 3389 },
        credentials: { username: "Administrator" },
      }),
    ).rejects.toThrow("비밀번호를 입력해 주세요");
    expect(vaults.personal.hosts.list()).toEqual([]);
  });

  it("preserves leading and trailing whitespace in SSH passwords", async () => {
    await act(async () => {
      resetStore({ auth: createAuthenticatedState() });
    });
    useServer();

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        label: "Whitespace password",
        hostname: "example.com",
        port: 22,
        username: "ubuntu",
        authType: "password",
        credentials: { password: "  secret with spaces  " },
      });
    });
    await flush();

    const secret = decryptRecord<LoadedManagedSecretPayload>(
      pushedPayloads()[0]!.secrets[0].encrypted_payload,
    );
    expect(secret.password).toBe("  secret with spaces  ");
  });

  it("unlinks a credential from one host without deleting the shared secret", async () => {
    const existing = createExistingHost();
    const secret: LoadedManagedSecretPayload = {
      secretRef: "secret-1",
      label: "Shared credentials",
      password: "shared-password",
      updatedAt: "2026-07-01T00:00:00.000Z",
    };
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [existing],
        secretsByRef: { "secret-1": secret },
      });
    useServer();
    });

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        hostId: existing.id,
        label: existing.label,
        hostname: existing.hostname,
        port: existing.port,
        username: existing.username,
        authType: "password",
        secretRef: null,
      });
    });
    await flush();

    const pushedHost = decryptRecord<SshHostRecord>(
      pushedPayloads()[0].hosts[0].encrypted_payload,
    );
    expect(pushedHost.secretRef).toBeNull();
    expect(pushedPayloads()[0].secrets ?? []).toHaveLength(0);
    expect(personalSecrets()["secret-1"]?.password).toBe("shared-password");
    expect(vaults.personal.credentials.getMetadata("secret-1")?.linkedHostCount).toBe(0);
  });

  it("deletes a host with a tombstone push and keeps the shared secret", async () => {

    const existing = createExistingHost();
    const secret: LoadedManagedSecretPayload = {
      secretRef: "secret-1",
      label: "Existing credentials",
      password: "hunter2",
      updatedAt: "2026-07-01T00:00:00.000Z",
    };
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [existing],
        secretsByRef: { "secret-1": secret },
      });
    useServer();
    });

    await act(async () => {
      await useMobileAppStore.getState().deleteHost(existing.id);
    });
    await flush();

    expect(pushedPayloads()).toHaveLength(1);
    const tombstone = pushedPayloads()[0].hosts[0];
    expect(tombstone.id).toBe(existing.id);
    expect(tombstone.encrypted_payload).toBe("");
    expect(tombstone.deleted_at).toBeTruthy();
    expect(tombstone.updated_at).toBe(tombstone.deleted_at);

    expect(vaults.personal.hosts.list()).toHaveLength(0);
    // 시크릿은 남고 linkedHostCount 만 0 이 된다.
    expect(vaults.personal.credentials.getMetadata("secret-1")?.linkedHostCount).toBe(0);
  });

  // 지우는 규칙은 데스크톱과 같은 것이다 — 지운 호스트를 남은 호스트의 점프 호스트 목록에서도 빼고, 그렇게 고친 호스트는
  // 지움과 함께 올린다(안 올리면 다른 기기는 지운 베스천을 계속 가리켜 연결이 "점프 호스트를 찾을 수 없습니다" 로 멈춘다).
  it("takes a deleted host out of other hosts' jump chains and pushes them with the tombstone", async () => {
    const bastion = { ...createExistingHost(), id: "bastion", secretRef: null, jumpHostIds: null };
    const app = { ...createExistingHost(), id: "app", secretRef: null, jumpHostIds: ["bastion"], jumpHostId: "bastion" };
    await act(async () => {
      resetStore({ auth: createAuthenticatedState(), hosts: [bastion, app] });
      useServer();
    });

    await act(async () => {
      await useMobileAppStore.getState().deleteHost("bastion");
    });
    await flush();

    const pushed = pushedPayloads().flatMap((payload) => payload.hosts);
    expect(pushed.find((record) => record.id === "bastion")?.deleted_at).toBeTruthy();
    const pushedApp = pushed.find((record) => record.id === "app");
    expect(pushedApp?.deleted_at ?? null).toBeNull();
    expect(decryptRecord<SshHostRecord>(pushedApp!.encrypted_payload)).toMatchObject({
      jumpHostIds: null,
      jumpHostId: null,
    });
    expect(vaults.personal.hosts.list()).toEqual([
      expect.objectContaining({ id: "app", jumpHostIds: null, jumpHostId: null }),
    ]);
  });

  // 로그아웃 상태에서도 저장된다. 서버로 밀 수 없을 뿐이라 큐에 남고, 로그인하면 나간다.
  it("saves locally while signed out and queues the push", async () => {
    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        label: "Offline",
        hostname: "example.com",
        port: 22,
        username: "ubuntu",
        authType: "password",
      });
    });

    expect(vaults.personal.hosts.list()).toHaveLength(1);
    // 올릴 것으로 남는다 — 로그인하면 올라간다.
    expect(useMobileAppStore.getState().syncStatus.pendingPush).toBe(true);
    // 세션이 없으니 서버에 닿지도 않는다.
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("sets and clears the startup command", async () => {

    const existing = createExistingHost();
    await act(async () => {
      resetStore({ auth: createAuthenticatedState(), hosts: [existing] });
    });
    useServer();

    const base = {
      hostId: existing.id,
      label: "Existing host",
      hostname: "old.example.com",
      port: 22,
      username: "ubuntu",
      authType: "password" as const,
      groupName: "work",
    };

    // 스니펫으로 바꾼다.
    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        ...base,
        startupCommand: { type: "snippet", snippetId: "snippet-1" },
      });
    });
    await flush();
    expect(
      decryptRecord<SshHostRecord>(pushedPayloads()[0].hosts[0].encrypted_payload)
        .startupCommand,
    ).toMatchObject({ type: "snippet", snippetId: "snippet-1" });

    // null 은 해제다 — 보존(생략)과 구분돼야 한다.
    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        ...base,
        startupCommand: null,
      });
    });
    await flush();
    expect(
      decryptRecord<SshHostRecord>(pushedPayloads()[1].hosts[0].encrypted_payload)
        .startupCommand,
    ).toBeNull();
  });

  it("rejects a startup command over the length limit", async () => {
    await act(async () => {
      resetStore({ auth: createAuthenticatedState() });
    });

    await expect(
      useMobileAppStore.getState().saveHost({
        label: "Host",
        hostname: "example.com",
        port: 22,
        username: "root",
        authType: "password",
        startupCommand: {
          type: "command",
          command: "x".repeat(32 * 1024 + 1),
        },
      }),
    ).rejects.toThrow();
  });
  // ── 인증 실패 재시도 ────────────────────────────────────────────────────────
  // 데스크톱 CredentialRetryDialog 와 같은 자리다. 여기서 고친 사용자명은 호스트에 남고,
  // 다시 넣은 비밀은 **저장된 값을 덮어** 다음 연결에 쓰인다.

  it("saves the corrected username and retries with the new credentials", async () => {
    const resumeSession = jest.fn(async () => "session-1");
    resetStore({
      auth: createAuthenticatedState(),
      hosts: [createExistingHost()],
      secretsByRef: {
        "secret-1": {
          secretRef: "secret-1",
          label: "Existing host",
          updatedAt: "2026-07-01T00:00:00.000Z",
          password: "stale-password",
        },
      },
    });
    useMobileAppStore.setState({
      resumeSession,
      pendingCredentialRetry: {
        hostId: "host-1",
        hostLabel: "Existing host",
        target: { kind: "terminal", recordId: "session-1" },
        authType: "password",
        message: "인증에 실패했습니다.",
        initialUsername: "ubuntu",
      },
    });

    await act(async () => {
      await useMobileAppStore
        .getState()
        .submitCredentialRetry({ username: "  admin  ", password: "fresh" });
    });

    const host = vaults.personal.hosts.list().find((item) => item.id === "host-1");
    expect(host).toMatchObject({ username: "admin" });
    // 로컬 우선 — 로그인·네트워크 없이도 고쳐지고, 올릴 것으로 남는다.
    expect(useMobileAppStore.getState().syncStatus.pendingPush).toBe(true);

    // 저장된(틀린) 비밀번호가 아니라 방금 넣은 것으로 다시 붙는다. 이 덮어쓰기가 없으면
    // 서버에서 비번을 바꾼 호스트는 모바일에서 영영 못 고친다.
    expect(resumeSession).toHaveBeenCalledWith("session-1", {
      credentialOverride: expect.objectContaining({ password: "fresh" }),
    });
    expect(useMobileAppStore.getState().pendingCredentialRetry).toBeNull();

    // 비밀은 아직 저장하지 않는다 — 연결이 성공해야 저장한다.
    expect(
      personalSecrets()["secret-1"]?.password,
    ).toBe("stale-password");
  });

  it("writes the corrected username after the host's last time when another device's clock ran ahead", async () => {
    // 시계가 빠른 다른 기기가 막 고친 호스트 — 그 시각이 폰의 '지금'보다 뒤다. 그대로 '지금'으로 적으면 서버가 받지 않는다.
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const resumeSession = jest.fn(async () => "session-1");
    resetStore({
      auth: createAuthenticatedState(),
      hosts: [{ ...createExistingHost(), updatedAt: future }],
      secretsByRef: {
        "secret-1": {
          secretRef: "secret-1",
          label: "Existing host",
          updatedAt: "2026-07-01T00:00:00.000Z",
          password: "stale-password",
        },
      },
    });
    useMobileAppStore.setState({
      resumeSession,
      pendingCredentialRetry: {
        hostId: "host-1",
        hostLabel: "Existing host",
        target: { kind: "terminal", recordId: "session-1" },
        authType: "password",
        message: "인증에 실패했습니다.",
        initialUsername: "ubuntu",
      },
    });

    await act(async () => {
      await useMobileAppStore
        .getState()
        .submitCredentialRetry({ username: "admin", password: "fresh" });
    });

    const host = vaults.personal.hosts.list().find((item) => item.id === "host-1");
    expect(host).toMatchObject({ username: "admin" });
    expect(Date.parse(host!.updatedAt)).toBeGreaterThan(Date.parse(future));
  });

  it("keeps the window open when the username is blank", async () => {
    const resumeSession = jest.fn(async () => null);
    resetStore({
      auth: createAuthenticatedState(),
      hosts: [createExistingHost()],
    });
    const pending = {
      hostId: "host-1",
      hostLabel: "Existing host",
      target: { kind: "terminal" as const, recordId: "session-1" },
      authType: "password" as const,
      message: null,
      initialUsername: "ubuntu",
    };
    useMobileAppStore.setState({ resumeSession, pendingCredentialRetry: pending });

    await act(async () => {
      await expect(
        useMobileAppStore
          .getState()
          .submitCredentialRetry({ username: "   ", password: "fresh" }),
      ).rejects.toThrow();
    });

    expect(resumeSession).not.toHaveBeenCalled();
    expect(useMobileAppStore.getState().pendingCredentialRetry).toEqual(pending);
  });

  it("leaves the username alone when it did not change", async () => {
    const resumeSession = jest.fn(async () => "session-1");
    resetStore({
      auth: createAuthenticatedState(),
      hosts: [createExistingHost()],
    });
    useMobileAppStore.setState({
      resumeSession,
      pendingCredentialRetry: {
        hostId: "host-1",
        hostLabel: "Existing host",
        target: { kind: "terminal", recordId: "session-1" },
        authType: "password",
        message: null,
        initialUsername: "ubuntu",
      },
    });

    await act(async () => {
      await useMobileAppStore
        .getState()
        .submitCredentialRetry({ username: "ubuntu", password: "fresh" });
    });

    // 비밀번호만 고친 경우다. 호스트를 건드리지 않아야 updatedAt 이 튀지 않고, 올릴 것도 없다.
    expect(vaults.personal.vault.pending()).toEqual([]);
    expect(
      vaults.personal.hosts.list().find((item) => item.id === "host-1")
        ?.updatedAt,
    ).toBe("2026-07-01T00:00:00.000Z");
    expect(resumeSession).toHaveBeenCalled();
  });
  it("saves a username corrected in the pre-connect window", async () => {
    resetStore({
      auth: createAuthenticatedState(),
      hosts: [createExistingHost()],
    });
    useMobileAppStore.setState({
      pendingCredentialPrompt: {
        hostId: "host-1",
        hostLabel: "Existing host",
        authType: "password",
        message: null,
        initialValue: {},
        initialUsername: "ubuntu",
      },
    });

    await act(async () => {
      await useMobileAppStore
        .getState()
        .submitCredentialPrompt({ username: "admin", password: "fresh" });
    });

    // 이 창에서 고친 사용자명도 호스트에 남아야 한다 — 안 그러면 붙어 보고 실패할 때까지
    // 기다렸다 재시도 창에서 다시 고쳐야 한다.
    expect(
      vaults.personal.hosts.list().find((item) => item.id === "host-1"),
    ).toMatchObject({ username: "admin" });
    // 올릴 것으로 남는다.
    expect(useMobileAppStore.getState().syncStatus.pendingPush).toBe(true);
    expect(useMobileAppStore.getState().pendingCredentialPrompt).toBeNull();
  });

  // 팀 호스트의 사용자 이름을 고치면 내 칸에만 남는다 — 팀 것을 바꾸거나, 팀 호스트가 개인 볼트로 새면 안 된다.
  it("does not copy a team host into the personal vault when its username is corrected", async () => {
    const teamHost = { ...createExistingHost(), id: "team-host-1", label: "Team host" };
    resetStore({ auth: createAuthenticatedState(), hosts: [] });
    putTeamVault({ id: "team-1", hosts: [teamHost] });
    useMobileAppStore.setState({
      pendingCredentialPrompt: {
        hostId: "team-host-1",
        hostLabel: "Team host",
        authType: "password",
        message: null,
        initialValue: {},
        initialUsername: "ubuntu",
      },
    });

    await act(async () => {
      await useMobileAppStore
        .getState()
        .submitCredentialPrompt({ username: "admin", password: "fresh" });
    });

    expect(vaults.personal.hosts.list()).toEqual([]);
    const team = vaults.getTeam("team-1")!;
    expect(team.vault.get("hosts", "team-host-1")).toEqual(teamHost);
    expect([...vaults.personal.vault.pending(), ...team.vault.pending()]).toEqual([]);
    // 고친 이름은 내 칸에 남아 내 기기끼리 맞춰진다.
    expect(team.mine.get("hostCredentials", "team-host-1")).toMatchObject({ credentials: { username: "admin" } });
    expect(useMobileAppStore.getState().pendingCredentialPrompt).toBeNull();
  });

  it("rejects a blank username in the pre-connect window", async () => {
    resetStore({
      auth: createAuthenticatedState(),
      hosts: [createExistingHost()],
    });
    const prompt = {
      hostId: "host-1",
      hostLabel: "Existing host",
      authType: "password" as const,
      message: null,
      initialValue: {},
      initialUsername: "ubuntu",
    };
    useMobileAppStore.setState({ pendingCredentialPrompt: prompt });

    await act(async () => {
      await expect(
        useMobileAppStore
          .getState()
          .submitCredentialPrompt({ username: "  ", password: "fresh" }),
      ).rejects.toThrow();
    });

    expect(useMobileAppStore.getState().pendingCredentialPrompt).toEqual(prompt);
  });
  it("does not sync until the keychain is read, then uploads what was waiting", async () => {
    // 비밀이 든 기록은 키체인에 있다. 읽기 전에 맞추면 없는 것으로 보인다. 읽지 못했으면(폰이 잠겨 있었다) 앱이 앞으로 올 때 다시 읽는다.
    resetStore({
      auth: createAuthenticatedState(),
      hosts: [createExistingHost()],
    });
    const server = useServer();
    vaults.personal.credentials.save({ secretRef: "secret-1", label: "Existing host", password: "hunter2" });
    setAppState({ secureStateReady: false });

    await flush();
    expect(server.requests.filter(({ path }) => path !== "/api/info")).toEqual([]);

    await act(async () => useMobileAppStore.getState().ensureSecureStateRestored());
    await act(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
    });
    expect(useMobileAppStore.getState().secureStateReady).toBe(true);
    await flush();

    expect(server.personal<LoadedManagedSecretPayload>("secrets", VAULT_KEY_BASE64).map((secret) => secret.password)).toEqual([
      "hunter2",
    ]);
  });

  it("uploads the password created while offline once the network returns", async () => {
    // 오프라인에서 만든 자격증명이 나중에 실제로 서버로 나가는지 — 호스트만 올라가고 비밀 본문이 빠지면 다른 기기에서
    // 연결이 안 된다.
    resetStore({ auth: createAuthenticatedState() });
    const server = useServer();
    offline = true;

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        label: "Offline host",
        hostname: "offline.example.com",
        port: 22,
        username: "ubuntu",
        authType: "password",
        groupName: null,
        credentials: { password: "hunter2" },
      });
    });
    await flush();

    // 로컬에는 비밀이 들어갔고, 아직 못 올렸다.
    const created = vaults.personal.hosts.list().filter(isSshHostRecord)
      .find((host) => host.hostname === "offline.example.com");
    expect(created?.secretRef).toBeTruthy();
    expect(
      personalSecrets()[created!.secretRef!]?.password,
    ).toBe("hunter2");
    expect(useMobileAppStore.getState().syncStatus.pendingPush).toBe(true);
    expect(pushedPayloads()).toHaveLength(0);

    offline = false;
    await flush();

    expect(server.personal("hosts", VAULT_KEY_BASE64)).toHaveLength(1);
    // 비밀 본문이 함께 올라가야 한다.
    expect(
      server.personal<{ password?: string }>("secrets", VAULT_KEY_BASE64).map((secret) => secret.password),
    ).toEqual(["hunter2"]);
  });

  it("uploads a credential added to an existing host while offline", async () => {
    // 이미 있던 호스트에 오프라인에서 자격증명을 붙인 경우. 호스트만 올라가고 비밀 본문이 빠지면, 다른 기기에는 "자격증명이
    // 달린 호스트" 만 생기고 실제 비밀번호는 없다.
    const bare: SshHostRecord = {
      ...createExistingHost(),
      secretRef: null,
      jumpHostIds: undefined,
      env: undefined,
      startupCommand: undefined,
    };
    resetStore({ auth: createAuthenticatedState(), hosts: [bare] });
    const server = useServer();
    offline = true;

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        hostId: bare.id,
        label: bare.label,
        hostname: bare.hostname,
        port: bare.port,
        username: bare.username,
        authType: "password",
        groupName: bare.groupName,
        credentials: { password: "hunter2" },
      });
    });
    await flush();

    const updated = vaults.personal.hosts.list().filter(isSshHostRecord)
      .find((host) => host.id === bare.id);
    expect(updated?.secretRef).toBeTruthy();

    offline = false;
    await flush();

    expect(
      server.personal<{ password?: string }>("secrets", VAULT_KEY_BASE64).map((secret) => secret.password),
    ).toEqual(["hunter2"]);
  });

});
