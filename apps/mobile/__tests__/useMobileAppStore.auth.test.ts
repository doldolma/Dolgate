import {
  AppState,
  DeviceEventEmitter,
  Linking,
  NativeModules,
} from "react-native";
import { act } from "react-test-renderer";
import { gcm } from "@noble/ciphers/aes.js";
import { randomBytes } from "@noble/ciphers/utils.js";
import type {
  AwsEc2HostRecord,
  AuthSession,
  AuthState,
  GroupRecord,
  KnownHostRecord,
  LoadedManagedSecretPayload,
  MobileSessionRecord,
  ManagedAwsProfilePayload,
  RdpHostRecord,
  SshHostRecord,
  SnippetRecord,
  SyncPayloadV2,
  SyncRecord,
  TailnetPayload,
  TeamHostCredentials,
  TeamHostPrefsRecord,
  VncHostRecord,
} from "@dolssh/shared-core";
import { fromByteArray, toByteArray } from "base64-js";
import { Buffer } from "buffer";
import {
  buildEmptySyncPayload,
  createDefaultMobileSettings,
  createDefaultSyncStatus,
  createUnauthenticatedState,
  resolveMobileSyncDataFloor,
} from "../src/lib/mobile";
import {
  resetReportedTerminalGridForTests,
  setReportedTerminalGrid,
} from "../src/lib/terminal-size";
import { configureSyncedTailnets } from "../src/lib/tailnet-runtime";
import {
  resetMobileStoreRuntimeForTests,
  useMobileAppStore,
} from "../src/store/useMobileAppStore";
import {
  createTeamVaultStore,
  TEAM_VAULTS_INDEX_KEY,
} from "../src/store/team-vault-storage";
import { listHosts, teamAwsKeyToEnter } from "../src/store/vault-catalog";
import { STSClient } from "@aws-sdk/client-sts";

const REPORTED_TEST_GRID = { cols: 57, rows: 46 };

// The SSH engine's native module, installed once by jest.setup.js. The store
// reaches the engine through it, so connection assertions are made here rather
// than on a stand-in connection object.
const engineNative = NativeModules.GoSshEngineModule as Record<
  string,
  jest.Mock
>;

// 계정 로그인은 앱 안의 브라우저 시트(iOS SFSafariViewController / Android Custom Tabs)에서
// 이뤄진다. 네이티브 모듈이 없으면 시스템 브라우저로 폴백하므로, 시트를 쓰는지 자체를
// 단정하려면 모듈이 붙어 있어야 한다.
const inAppBrowserNative = {
  openBrowser: jest.fn<Promise<void>, [string]>(),
  closeBrowser: jest.fn<Promise<void>, []>(),
};
(NativeModules as Record<string, unknown>).AwsSsoBridgeModule =
  inAppBrowserNative;

// connect and startShell take their arguments as JSON, the same wire format the
// desktop sends ssh-core, so a test has to decode before it can assert.
function lastConnectRequest(): Record<string, unknown> {
  const { calls } = engineNative.connect.mock;
  return JSON.parse(calls[calls.length - 1][1] as string) as Record<
    string,
    unknown
  >;
}

function lastStartShellOptions(): Record<string, unknown> {
  const { calls } = engineNative.startShell.mock;
  return JSON.parse(calls[calls.length - 1][1] as string) as Record<
    string,
    unknown
  >;
}

/**
 * A known-host record matching the key the engine's probe reports.
 *
 * The engine probes the host key first and the store only connects once that
 * key is trusted, so a connection test that starts with an empty known-hosts
 * list stops at the approval prompt and never reaches the engine at all. The
 * key is read back from the probe mock rather than restated here, so the two
 * cannot drift apart.
 */
async function trustedHostKey(
  hostname: string,
  port: number,
  tailnetId?: string,
): Promise<KnownHostRecord> {
  const probed = JSON.parse(
    (await engineNative.probeHostKey("{}")) as string,
  ) as {
    algorithm: string;
    publicKeyBase64: string;
    fingerprintSha256: string;
  };
  engineNative.probeHostKey.mockClear();

  return {
    id: `known-host-${hostname}-${port}`,
    ...(tailnetId ? { tailnetId } : {}),
    host: hostname,
    port,
    algorithm: probed.algorithm,
    publicKeyBase64: probed.publicKeyBase64,
    fingerprintSha256: probed.fingerprintSha256,
    createdAt: "2026-04-13T00:00:00.000Z",
    lastSeenAt: "2026-04-13T00:00:00.000Z",
    updatedAt: "2026-04-13T00:00:00.000Z",
  };
}

async function createPasswordSshFixture(id = "host-lifecycle") {
  const host: SshHostRecord = {
    id,
    kind: "ssh",
    label: "Lifecycle SSH",
    hostname: "lifecycle.example.com",
    port: 22,
    username: "deploy",
    authType: "password",
    secretRef: `${id}-secret`,
    privateKeyPath: null,
    certificatePath: null,
    createdAt: "2026-04-13T00:00:00.000Z",
    updatedAt: "2026-04-13T00:00:00.000Z",
  };
  const secret: LoadedManagedSecretPayload = {
    secretRef: host.secretRef as string,
    label: "Lifecycle credentials",
    password: "super-secret",
    updatedAt: "2026-04-13T00:00:00.000Z",
  };
  const knownHost = await trustedHostKey(host.hostname, host.port);
  return { host, secret, knownHost };
}

jest.mock("@aws-sdk/client-sts", () => ({
  STSClient: jest.fn().mockImplementation(() => ({
    send: jest.fn(async () => ({
      Account: "123456789012",
      Arn: "arn:aws:iam::123456789012:user/test",
      UserId: "test",
    })),
    destroy: jest.fn(),
  })),
  GetCallerIdentityCommand: jest.fn(),
  AssumeRoleCommand: jest.fn(),
}));
// 직접 경로가 실제로 도는지 보려면 AWS 호출을 대역으로 둬야 한다. 값은 테스트마다 바꾼다.
const mockSsmDirect = {
  assertSsmManagedInstance: jest.fn(),
  startSsmShellSession: jest.fn(),
  startSsmPortForwardSession: jest.fn(),
  pushEc2InstanceConnectKey: jest.fn(),
};
jest.mock("../src/lib/aws-ssm-direct", () => ({
  assertSsmManagedInstance: (...args: unknown[]) =>
    mockSsmDirect.assertSsmManagedInstance(...args),
  startSsmShellSession: (...args: unknown[]) =>
    mockSsmDirect.startSsmShellSession(...args),
  startSsmPortForwardSession: (...args: unknown[]) =>
    mockSsmDirect.startSsmPortForwardSession(...args),
  pushEc2InstanceConnectKey: (...args: unknown[]) =>
    mockSsmDirect.pushEc2InstanceConnectKey(...args),
}));

// 서버 프록시 경로를 태우려면 WebSocket 을 대역으로 둬야 한다. RN 의 것은 네이티브를 부른다.
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(payload: string) {
    // 실제 WebSocket 도 열리기 전에 보내면 던진다. 그 규칙을 지켜야 "입력이 조용히 사라지는"
    // 상황이 테스트에서도 재현된다.
    if (this.readyState !== 1) {
      throw new Error("INVALID_STATE_ERR");
    }
    this.sent.push(payload);
  }

  close() {
    this.readyState = 3;
  }

  acceptConnection() {
    this.readyState = 1;
    this.onopen?.();
  }

  deliver(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  lastSent(): Record<string, unknown> | null {
    const raw = this.sent[this.sent.length - 1];
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  }
}

jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => null),
  removeItem: jest.fn(async () => null),
  clear: jest.fn(async () => null),
}));
jest.mock("react-native-keychain", () => ({
  ACCESSIBLE: {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: "WHEN_UNLOCKED_THIS_DEVICE_ONLY",
  },
  getGenericPassword: jest.fn(async () => null),
  setGenericPassword: jest.fn(async () => true),
  resetGenericPassword: jest.fn(async () => true),
}));

const keychainMock = jest.requireMock("react-native-keychain") as {
  getGenericPassword: jest.Mock;
  setGenericPassword: jest.Mock;
  resetGenericPassword: jest.Mock;
};
const asyncStorageMock = jest.requireMock(
  "@react-native-async-storage/async-storage",
) as {
  getItem: jest.Mock;
  setItem: jest.Mock;
  removeItem: jest.Mock;
  clear: jest.Mock;
};

function createAuthSession(overrides?: Partial<AuthSession>): AuthSession {
  return {
    user: {
      id: "user-1",
      email: "mobile@example.com",
    },
    tokens: {
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresInSeconds: 900,
    },
    vaultBootstrap: {
      keyBase64: "a2V5",
    },
    offlineLease: {
      token: "offline-token",
      issuedAt: "2026-04-13T00:00:00.000Z",
      expiresAt: "2026-04-14T00:00:00.000Z",
      verificationPublicKeyPem: "public-key",
    },
    syncServerTime: "2026-04-13T00:00:00.000Z",
    ...overrides,
  };
}

function createAuthenticatedState(
  session: AuthSession = createAuthSession(),
): AuthState {
  return {
    status: "authenticated",
    session,
    offline: null,
    errorMessage: null,
  };
}

function createJsonResponse(
  body: unknown,
  status = 200,
  etag?: string,
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === "etag" ? (etag ?? null) : null,
    },
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response;
}

function resetStore(
  overrides?: Partial<
    Pick<
      ReturnType<typeof useMobileAppStore.getState>,
      | "auth"
      | "authGateResolved"
      | "settings"
      | "secureStateReady"
      | "syncStatus"
      | "groups"
      | "hosts"
      | "awsProfiles"
      | "tailnets"
      | "knownHosts"
      | "secretMetadata"
      | "sessions"
      | "sftpSessions"
      | "sftpTransfers"
      | "sftpCopyBuffer"
      | "activeConnectionTab"
      | "secretsByRef"
      | "pendingBrowserLoginState"
      | "pendingServerKeyPrompt"
      | "pendingCredentialPrompt"
    >
  >,
): void {
  useMobileAppStore.setState({
    hydrated: true,
    bootstrapping: false,
    authGateResolved: true,
    secureStateReady: true,
    auth: createUnauthenticatedState(),
    settings: createDefaultMobileSettings(),
    syncStatus: createDefaultSyncStatus(),
    groups: [],
    hosts: [],
    awsProfiles: [],
    tailnets: [],
    knownHosts: [],
    secretMetadata: [],
    sessions: [],
    sftpSessions: [],
    sftpTransfers: [],
    sftpCopyBuffer: null,
    activeConnectionTab: null,
    secretsByRef: {},
    teamVaults: [],
    teamSecrets: {},
    pendingBrowserLoginState: null,
    pendingServerKeyPrompt: null,
    pendingCredentialPrompt: null,
    ...overrides,
  });
}

function mockStoredCredentials(input?: {
  session?: AuthSession | null;
  secretsByRef?: Record<string, LoadedManagedSecretPayload> | null;
  awsProfiles?: ManagedAwsProfilePayload[] | null;
  tailnets?: TailnetPayload[] | null;
}): void {
  const values = new Map<string, string>();

  if (input?.session) {
    values.set("dolgate.mobile.auth-session", JSON.stringify(input.session));
  }
  if (input?.secretsByRef) {
    values.set(
      "dolgate.mobile.managed-secrets",
      JSON.stringify(input.secretsByRef),
    );
  }
  if (input?.awsProfiles) {
    values.set(
      "dolgate.mobile.managed-aws-profiles",
      JSON.stringify(input.awsProfiles),
    );
  }
  if (input?.tailnets) {
    values.set(
      "dolgate.mobile.managed-tailnets",
      JSON.stringify(input.tailnets),
    );
  }

  keychainMock.getGenericPassword.mockImplementation(
    async ({ service }: { service: string }) => {
      const password = values.get(service);
      if (!password) {
        return null;
      }
      return {
        username: "dolgate",
        password,
      };
    },
  );
}

async function flushAsyncWork(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function flushAsyncWorkDeep(): Promise<void> {
  await flushAsyncWork();
  await flushAsyncWork();
  await flushAsyncWork();
}

function createEncryptedRecord<T>(
  id: string,
  value: T,
  keyBase64: string,
  updatedAt = "2026-04-13T00:00:00.000Z",
): SyncRecord {
  const key = toByteArray(keyBase64);
  const iv = randomBytes(12);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const sealed = gcm(key, iv).encrypt(plaintext);
  const tag = sealed.slice(sealed.length - 16);
  const ciphertext = sealed.slice(0, sealed.length - 16);

  return {
    id,
    encrypted_payload: JSON.stringify({
      v: 1,
      iv: fromByteArray(iv),
      tag: fromByteArray(tag),
      ciphertext: fromByteArray(ciphertext),
    }),
    updated_at: updatedAt,
  };
}


/**
 * 동기화 루프가 새로 묻는 길(팀 목록·변경 감시)에 옛 서버처럼 답한다 — 이 시험들은 로그인·볼트를 보며, 각 시험의 fetch 흉내는
 * 그 길을 모른다. 흉내가 답하지 못하면(던지면) 팀 목록은 404(팀을 모르는 서버), 감시는 끊을 때까지 기다린다.
 */
/** 앱이 보낸 요청의 경로 — 감시(롱폴)는 뺀다: 언제 걸리는지는 이 시험들이 보는 것이 아니다. */
function requestPaths(mock: { mock: { calls: Array<[RequestInfo | URL, RequestInit?]> } }): string[] {
  return mock.mock.calls
    .map(([input]) => new URL(String(input)).pathname)
    .filter(path => path !== "/sync/watch");
}

function withLoopDefaults(
  inner: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const fallback = (): Promise<Response> | null => {
      if (url.pathname === '/teams' && method === 'GET') {
        return Promise.resolve(new Response('{"error":"not found"}', { status: 404 }));
      }
      if (url.pathname === '/sync/watch') {
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (signal?.aborted) {
            abort();
          } else {
            signal?.addEventListener('abort', abort);
          }
        });
      }
      return null;
    };
    try {
      return await inner(input, init);
    } catch (error) {
      const answer = fallback();
      if (answer) {
        return answer;
      }
      throw error;
    }
  }) as typeof globalThis.fetch;
}

describe("useMobileAppStore auth and sync flows", () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = jest.fn<
    Promise<Response>,
    [RequestInfo | URL, RequestInit?]
  >();

  beforeAll(() => {
    globalThis.fetch = withLoopDefaults(fetchMock);
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(async () => {
    resetMobileStoreRuntimeForTests();
    // 접속은 xterm 이 보고한 실제 그리드를 기다린다(없으면 추정값으로 폴백하며 대기).
    // 테스트는 보고된 상태를 전제로 PTY 크기 전달을 검증한다.
    resetReportedTerminalGridForTests();
    setReportedTerminalGrid(REPORTED_TEST_GRID);
    fetchMock.mockReset();
    jest.clearAllMocks();
    asyncStorageMock.setItem.mockClear();
    // 앞 테스트가 심어둔 거부/해결 구현이 남지 않게 매번 기본 성공으로 되돌린다.
    inAppBrowserNative.openBrowser.mockReset();
    inAppBrowserNative.openBrowser.mockResolvedValue(undefined);
    inAppBrowserNative.closeBrowser.mockReset();
    inAppBrowserNative.closeBrowser.mockResolvedValue(undefined);
    (Linking.openURL as jest.Mock).mockResolvedValue(undefined);
    engineNative.startTailnet.mockResolvedValue(undefined);
    keychainMock.getGenericPassword.mockResolvedValue(null);
    keychainMock.setGenericPassword.mockResolvedValue(true);
    keychainMock.resetGenericPassword.mockResolvedValue(true);
    await act(async () => {
      resetStore();
    });
  });

  afterEach(async () => {
    resetMobileStoreRuntimeForTests();
    await act(async () => {
      resetStore();
    });
  });

  // 저장된 앱 상태를 못 읽어(안드로이드는 한 값이 2MB 를 넘으면 못 읽는다) 설정의 서버가 기본값으로 돌아갔을 때, 앱이 기본
  // 서버로 갱신 토큰을 보내고 로그아웃됐다. 세션은 그 세션을 준 서버와 묶인다.
  describe("세션은 그 세션을 준 서버와 묶인다", () => {
    const SELF = "https://self.example.com";

    async function settle(predicate: () => boolean): Promise<void> {
      for (let index = 0; index < 50 && !predicate(); index += 1) {
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
      }
    }

    function answerRefreshOnly(): void {
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        if (new URL(String(input)).pathname === "/auth/refresh") {
          return createJsonResponse(createAuthSession());
        }
        // 그 밖의 요청은 붙들어 둔다 — 이 시험은 어디로 가는지만 본다.
        return new Promise<Response>(() => undefined);
      });
    }

    function failToReadAppState(): void {
      asyncStorageMock.getItem.mockImplementation(async (key: string) => {
        if (key === "dolgate-mobile-store") {
          throw new Error("Row too big to fit into CursorWindow");
        }
        return null;
      });
    }

    const origins = () =>
      fetchMock.mock.calls.map(([input]) => new URL(String(input)).origin);

    afterEach(() => {
      asyncStorageMock.getItem.mockImplementation(async () => null);
    });

    it("앱 상태를 못 읽었으면 설정을 세션의 서버로 되돌리고, 다른 서버로는 아무것도 보내지 않는다", async () => {
      mockStoredCredentials({
        session: { ...createAuthSession(), issuerServerUrl: SELF } as AuthSession,
      });
      answerRefreshOnly();
      failToReadAppState();

      await act(async () => {
        resetStore({ authGateResolved: false, secureStateReady: false });
        await useMobileAppStore.persist.rehydrate();
        await useMobileAppStore.getState().initializeApp();
      });
      await settle(() => origins().length > 0);

      expect(useMobileAppStore.getState().settings.serverUrl).toBe(SELF);
      expect(origins()).toContain(SELF);
      expect(origins().every(origin => origin === SELF)).toBe(true);
    });

    it("어느 서버 것인지 모르는 옛 세션은, 앱 상태를 못 읽었으면 어디에도 보내지 않고 지운다", async () => {
      mockStoredCredentials({ session: createAuthSession() });
      answerRefreshOnly();
      failToReadAppState();

      await act(async () => {
        resetStore({ authGateResolved: false, secureStateReady: false });
        await useMobileAppStore.persist.rehydrate();
        await useMobileAppStore.getState().initializeApp();
      });
      await settle(() => false);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(useMobileAppStore.getState().auth.status).toBe("unauthenticated");
      expect(keychainMock.resetGenericPassword).toHaveBeenCalledWith(
        expect.objectContaining({ service: "dolgate.mobile.auth-session" }),
      );
    });

    it("옛 세션은 앱 상태를 읽었으면 지금 서버로 한 번 묶어 저장하고, 그 서버로 갱신한다", async () => {
      mockStoredCredentials({ session: createAuthSession() });
      // 오프라인으로 켠다(갱신 실패) — 묶은 것은 갱신과 상관없이 먼저 남아야 한다.
      fetchMock.mockImplementation(async () => {
        throw new TypeError("Network request failed");
      });

      await act(async () => {
        resetStore({
          authGateResolved: false,
          secureStateReady: false,
          settings: { ...createDefaultMobileSettings(), serverUrl: SELF },
        });
        await useMobileAppStore.getState().initializeApp();
      });
      await settle(() => origins().length > 0);

      const savedSessions = keychainMock.setGenericPassword.mock.calls
        .filter(([, , options]) => options?.service === "dolgate.mobile.auth-session")
        .map(([, value]) => JSON.parse(value as string) as { issuerServerUrl?: string });
      expect(savedSessions[0]?.issuerServerUrl).toBe(SELF);
      expect(origins()).toContain(SELF);
      expect(origins().every(origin => origin === SELF)).toBe(true);
    });

    it("나눠 둔 팀 칸은 다시 켤 때 읽어 온다 — 앱 상태를 못 읽어도, 다 읽기 전에는 지우지 않는다", async () => {
      const team = {
        id: "team-split",
        name: "Split",
        role: "member",
        wrappedTeamDek: "wrapped",
        state: "ready",
        errorMessage: null,
        hosts: [],
        groups: [],
        knownHosts: [],
        awsProfiles: [],
        tailnets: [],
        snippets: [],
        hostPrefs: [],
      };
      const disk = new Map<string, string>();
      await createTeamVaultStore({
        getItem: async key => disk.get(key) ?? null,
        setItem: async (key, value) => {
          disk.set(key, value);
        },
        removeItem: async key => {
          disk.delete(key);
        },
      }).save([team as never]);
      asyncStorageMock.getItem.mockImplementation(async (key: string) => {
        if (key === "dolgate-mobile-store") {
          throw new Error("Row too big to fit into CursorWindow");
        }
        return disk.get(key) ?? null;
      });
      asyncStorageMock.setItem.mockImplementation(async (key: string, value: string) => {
        disk.set(key, value);
      });
      asyncStorageMock.removeItem.mockImplementation(async (key: string) => {
        disk.delete(key);
      });

      // 앱이 막 켜졌을 때처럼 — 다 읽기 전이고, 저장 모듈은 아직 아무것도 쓰지 않았다.
      await act(async () => {
        useMobileAppStore.setState({ hydrated: false });
      });
      resetMobileStoreRuntimeForTests();
      await act(async () => {
        // 다 읽기 전의 빈 칸 — 이것을 쓰면 저장된 팀이 지워진다.
        useMobileAppStore.setState({ teamVaults: [] });
      });
      // (잘못) 쓴다면 그것이 다 끝날 시간을 준 뒤 읽는다 — 읽기와 겹치면 곧이어 다시 써져 흔적이 사라진다.
      await settle(() => false);
      await act(async () => {
        await useMobileAppStore.persist.rehydrate();
      });
      await settle(() => useMobileAppStore.getState().teamVaults.length > 0);

      expect(useMobileAppStore.getState().teamVaults).toEqual([team]);
      asyncStorageMock.setItem.mockImplementation(async () => null);
      asyncStorageMock.removeItem.mockImplementation(async () => null);
    });

    it("옛 저장 모양(앱 상태 안의 팀 칸)은 다 읽은 뒤 팀마다 따로 옮겨 쓰고, 앱 상태 값에서는 뺀다", async () => {
      const oldTeam = {
        id: "team-old",
        name: "Old",
        role: "member",
        wrappedTeamDek: "wrapped",
        state: "ready",
        errorMessage: null,
        hosts: [
          {
            id: "old-host",
            kind: "ssh",
            label: "old",
            hostname: "old.internal",
            port: 22,
            username: "ops",
            authType: "password",
            groupName: null,
            createdAt: "2026-10-27T00:00:00.000Z",
            updatedAt: "2026-10-27T00:00:00.000Z",
          },
        ],
        groups: [],
        knownHosts: [],
        awsProfiles: [],
        tailnets: [],
        snippets: [],
        hostPrefs: [],
      };
      asyncStorageMock.getItem.mockImplementation(async (key: string) =>
        key === "dolgate-mobile-store"
          ? JSON.stringify({ state: { teamVaults: [oldTeam] }, version: 0 })
          : null,
      );
      const lastWrite = (key: string) =>
        asyncStorageMock.setItem.mock.calls.filter(([written]) => written === key).at(-1)?.[1] as
          | string
          | undefined;

      await act(async () => {
        useMobileAppStore.setState({ hydrated: false });
        await useMobileAppStore.persist.rehydrate();
      });
      await settle(() => lastWrite(TEAM_VAULTS_INDEX_KEY) !== undefined);

      expect(useMobileAppStore.getState().teamVaults).toEqual([oldTeam]);
      expect(
        JSON.parse(lastWrite(TEAM_VAULTS_INDEX_KEY) ?? "{}").teams.map(
          (entry: { id: string }) => entry.id,
        ),
      ).toEqual(["team-old"]);
      expect(lastWrite("dolgate-mobile-team-vault:team-old:meta")).toBeDefined();
      expect(JSON.parse(lastWrite("dolgate-mobile-store") ?? "{}").state).not.toHaveProperty(
        "teamVaults",
      );
    });
  });

  it("restores unauthenticated state when opening the sign-in sheet fails", async () => {
    const openUrlSpy = jest.spyOn(Linking, "openURL");
    inAppBrowserNative.openBrowser.mockRejectedValue(
      new Error("브라우저를 표시할 화면을 찾지 못했습니다."),
    );

    await act(async () => {
      await useMobileAppStore.getState().startBrowserLogin();
    });

    expect(inAppBrowserNative.openBrowser).toHaveBeenCalledTimes(1);
    expect(openUrlSpy).not.toHaveBeenCalled();
    expect(useMobileAppStore.getState().auth.status).toBe("unauthenticated");
    expect(useMobileAppStore.getState().pendingBrowserLoginState).toBeNull();
    // 네이티브 reject 문구는 지역화돼 있지 않고 시트를 공유하는 여러 맥락에서 오므로, 사용자는
    // 이 경로의 문구만 봐야 한다 — 원문이 그대로 새면 영어 사용자에게 한국어가 뜬다.
    expect(useMobileAppStore.getState().auth.errorMessage).toBe(
      "로그인 창을 열지 못했습니다.",
    );
  });

  // 시스템 브라우저로 내보내면 App Store 심사 Guideline 4.0("앱을 벗어나 로그인")에 걸린다 —
  // 1.8.5 가 그 이유로 리젝됐으므로 시트 경로를 회귀 테스트로 못박는다.
  it("opens the sign-in page in the in-app sheet instead of the system browser", async () => {
    const openUrlSpy = jest.spyOn(Linking, "openURL");

    await act(async () => {
      await useMobileAppStore.getState().startBrowserLogin();
    });

    expect(openUrlSpy).not.toHaveBeenCalled();
    expect(inAppBrowserNative.openBrowser).toHaveBeenCalledTimes(1);

    const openedUrl = new URL(inAppBrowserNative.openBrowser.mock.calls[0][0]);
    expect(openedUrl.pathname).toBe("/login");
    expect(openedUrl.searchParams.get("redirect_uri")).toBe(
      "dolgate://auth/callback",
    );
    expect(openedUrl.searchParams.get("state")).toBe(
      useMobileAppStore.getState().pendingBrowserLoginState,
    );
    expect(useMobileAppStore.getState().auth.status).toBe("authenticating");
  });

  it("cancels a pending browser login and clears the pending state", async () => {
    await act(async () => {
      resetStore({
        auth: {
          status: "authenticating",
          session: null,
          offline: null,
          errorMessage: null,
        },
        pendingBrowserLoginState: "expected-state",
      });
    });

    act(() => {
      useMobileAppStore.getState().cancelBrowserLogin();
    });

    expect(useMobileAppStore.getState().auth.status).toBe("unauthenticated");
    expect(useMobileAppStore.getState().pendingBrowserLoginState).toBeNull();
    expect(useMobileAppStore.getState().auth.errorMessage).toBeNull();
    // 취소했으면 떠 있던 시트도 닫혀야 한다.
    expect(inAppBrowserNative.closeBrowser).toHaveBeenCalled();
  });

  it("ignores a late auth callback after browser login was cancelled", async () => {
    await act(async () => {
      resetStore();
    });

    await act(async () => {
      await useMobileAppStore
        .getState()
        .handleAuthCallbackUrl(
          "dolgate://auth/callback?code=exchange-code&state=late-state",
        );
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(useMobileAppStore.getState().auth.status).toBe("unauthenticated");
    expect(useMobileAppStore.getState().auth.errorMessage).toBeNull();
  });

  it("rejects auth callbacks whose state does not match the pending login request", async () => {
    await act(async () => {
      resetStore({
        auth: {
          status: "authenticating",
          session: null,
          offline: null,
          errorMessage: null,
        },
        pendingBrowserLoginState: "expected-state",
      });
    });

    await act(async () => {
      await useMobileAppStore
        .getState()
        .handleAuthCallbackUrl(
          "dolgate://auth/callback?code=exchange-code&state=wrong-state",
        );
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(useMobileAppStore.getState().auth.status).toBe("unauthenticated");
    expect(useMobileAppStore.getState().auth.errorMessage).toContain(
      "일치하지 않습니다",
    );
    // 거부된 콜백이어도 앱으로 돌아왔으니 시트는 닫아야 오류 문구가 보인다.
    expect(inAppBrowserNative.closeBrowser).toHaveBeenCalled();
  });

  it("exchanges a verified login callback and syncs hosts successfully", async () => {
    const session = createAuthSession();
    fetchMock.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/info") {
        return createJsonResponse({
          serverVersion: "test",
          capabilities: {
            sync: {
              awsProfiles: true,
            },
            sessions: {
              awsSsm: true,
            },
          },
        });
      }
      if (path === "/auth/exchange") {
        return createJsonResponse(session);
      }
      if (path === "/sync") {
        return createJsonResponse(buildEmptySyncPayload());
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    await act(async () => {
      resetStore({
        auth: {
          status: "authenticating",
          session: null,
          offline: null,
          errorMessage: null,
        },
        pendingBrowserLoginState: "expected-state",
      });
    });

    await act(async () => {
      await useMobileAppStore
        .getState()
        .handleAuthCallbackUrl(
          "dolgate://auth/callback?code=exchange-code&state=expected-state",
        );
    });

    const state = useMobileAppStore.getState();
    expect(state.auth.status).toBe("authenticated");
    expect(state.auth.session?.tokens.accessToken).toBe("access-token");
    expect(state.pendingBrowserLoginState).toBeNull();
    expect(state.syncStatus.status).toBe("ready");
    expect(
      requestPaths(fetchMock),
    ).toEqual(["/auth/exchange", "/api/info", "/teams", "/sync"]);
    // 로그인이 성공했어도 시트는 네이티브에 그대로 떠 있다 — 딥링크가 앱을 앞으로 끌어올릴
    // 뿐이라, 닫아주지 않으면 로그인 페이지가 홈 화면을 덮은 채 남는다.
    expect(inAppBrowserNative.closeBrowser).toHaveBeenCalled();
  });

  it("refreshes an expired access token and retries sync once", async () => {
    const staleSession = createAuthSession();
    const refreshedSession = createAuthSession({
      tokens: {
        accessToken: "fresh-access-token",
        refreshToken: "fresh-refresh-token",
        expiresInSeconds: 900,
      },
    });
    let syncAttemptCount = 0;

    fetchMock.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/info") {
        return createJsonResponse({
          serverVersion: "test",
          capabilities: {
            sync: {
              awsProfiles: true,
            },
            sessions: {
              awsSsm: true,
            },
          },
        });
      }
      if (path === "/sync") {
        syncAttemptCount += 1;
        if (syncAttemptCount === 1) {
          return createJsonResponse({ error: "expired" }, 401);
        }
        return createJsonResponse(buildEmptySyncPayload());
      }
      if (path === "/auth/refresh") {
        return createJsonResponse(refreshedSession);
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(staleSession),
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });

    const state = useMobileAppStore.getState();
    expect(state.auth.status).toBe("authenticated");
    expect(state.auth.session?.tokens.accessToken).toBe("fresh-access-token");
    expect(state.syncStatus.status).toBe("ready");
    expect(
      requestPaths(fetchMock),
    ).toEqual(["/api/info", "/teams", "/sync", "/auth/refresh", "/sync"]);
  });

  it("changes the account password and persists the updated password state", async () => {
    const session = createAuthSession({
      user: {
        id: "user-1",
        email: "mobile@example.com",
        passwordState: "unset",
      },
    });
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/account/password" && init?.method === "PUT") {
        expect(init.headers).toMatchObject({
          authorization: "Bearer access-token",
        });
        expect(JSON.parse(String(init.body))).toEqual({
          currentPassword: "",
          newPassword: "new-password",
          refreshToken: "refresh-token",
        });
        return createJsonResponse({ passwordState: "set" });
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    await act(async () => {
      resetStore({ auth: createAuthenticatedState(session) });
    });
    await act(async () => {
      await useMobileAppStore
        .getState()
        .changeAccountPassword("", "new-password");
    });

    expect(useMobileAppStore.getState().auth.session?.user.passwordState).toBe(
      "set",
    );
    expect(keychainMock.setGenericPassword).toHaveBeenCalledWith(
      "dolgate",
      expect.stringContaining('\"passwordState\":\"set\"'),
      expect.objectContaining({ service: "dolgate.mobile.auth-session" }),
    );
  });

  it("deletes the account remotely and clears local state without a logout call", async () => {
    const session = createAuthSession();
    const host: SshHostRecord = {
      id: "host-1",
      kind: "ssh",
      label: "Test host",
      hostname: "example.com",
      port: 22,
      username: "ubuntu",
      authType: "password",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/account" && init?.method === "DELETE") {
        return createJsonResponse("", 204);
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(session),
        hosts: [host],
        tailnets: [
          {
            id: "tailnet-work",
            label: "Work",
            createdAt: "2026-04-13T00:00:00.000Z",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        ],
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().deleteAccount();
    });

    const state = useMobileAppStore.getState();
    expect(state.auth.status).toBe("unauthenticated");
    expect(state.auth.session).toBeNull();
    expect(state.hosts).toEqual([]);
    expect(state.tailnets).toEqual([]);
    expect(engineNative.forgetTailnet).toHaveBeenCalledWith("tailnet-work");
    expect(engineNative.closeTailnets).toHaveBeenCalledTimes(1);
    expect(
      fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname),
    ).toEqual(["/auth/account"]);
    for (const service of [
      "dolgate.mobile.auth-session",
      "dolgate.mobile.managed-secrets",
      "dolgate.mobile.managed-aws-profiles",
      "dolgate.mobile.aws-sso-tokens",
      "dolgate.mobile.managed-tailnets",
    ]) {
      expect(keychainMock.resetGenericPassword).toHaveBeenCalledWith({
        service,
      });
    }
  });

  it("retries account deletion once after refreshing an expired access token", async () => {
    const staleSession = createAuthSession();
    const refreshedSession = createAuthSession({
      tokens: {
        accessToken: "fresh-access-token",
        refreshToken: "fresh-refresh-token",
        expiresInSeconds: 900,
      },
    });
    const deleteAuthHeaders: Array<string | undefined> = [];

    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/account") {
        const headers = init?.headers as Record<string, string> | undefined;
        deleteAuthHeaders.push(headers?.authorization);
        if (deleteAuthHeaders.length === 1) {
          return createJsonResponse({ error: "expired" }, 401);
        }
        return createJsonResponse("", 204);
      }
      if (path === "/auth/refresh") {
        return createJsonResponse(refreshedSession);
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(staleSession),
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().deleteAccount();
    });

    expect(deleteAuthHeaders).toEqual([
      "Bearer access-token",
      "Bearer fresh-access-token",
    ]);
    expect(useMobileAppStore.getState().auth.status).toBe("unauthenticated");
    expect(
      fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname),
    ).toEqual(["/auth/account", "/auth/refresh", "/auth/account"]);
  });

  it("keeps the current session when account deletion fails on the server", async () => {
    const session = createAuthSession();
    fetchMock.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/account") {
        return createJsonResponse({ error: "서버 오류가 발생했습니다." }, 500);
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(session),
      });
    });

    await expect(useMobileAppStore.getState().deleteAccount()).rejects.toThrow(
      "서버 오류가 발생했습니다.",
    );

    const state = useMobileAppStore.getState();
    expect(state.auth.status).toBe("authenticated");
    expect(state.auth.session?.tokens.accessToken).toBe("access-token");
    expect(keychainMock.resetGenericPassword).not.toHaveBeenCalled();
  });

  it("rejects account deletion while running on the offline cache", async () => {
    await act(async () => {
      resetStore({
        auth: {
          status: "offline-authenticated",
          session: createAuthSession(),
          offline: {
            expiresAt: "2026-04-14T00:00:00.000Z",
            lastOnlineAt: "2026-04-13T00:00:00.000Z",
            reason: "network",
          },
          errorMessage: null,
        },
      });
    });

    await expect(useMobileAppStore.getState().deleteAccount()).rejects.toThrow(
      "온라인 로그인 상태에서만 회원 탈퇴할 수 있습니다.",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(useMobileAppStore.getState().auth.status).toBe(
      "offline-authenticated",
    );
  });

  it("resolves startup auth gating without waiting for refresh to finish", async () => {
    const storedSession = createAuthSession({
      offlineLease: {
        token: "offline-token",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        verificationPublicKeyPem: "public-key",
      },
    });
    const refreshedSession = createAuthSession({
      offlineLease: storedSession.offlineLease,
      tokens: {
        accessToken: "fresh-access-token",
        refreshToken: "fresh-refresh-token",
        expiresInSeconds: 900,
      },
    });
    const storedSecrets = {
      "secret-1": {
        secretRef: "secret-1",
        label: "Stored SSH secret",
        password: "super-secret",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
    } satisfies Record<string, LoadedManagedSecretPayload>;
    const storedAwsProfiles: ManagedAwsProfilePayload[] = [
      {
        id: "profile-prod",
        name: "prod",
        kind: "static",
        region: "ap-northeast-2",
        accessKeyId: "AKIAPROD",
        secretAccessKey: "prod-secret",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
    ];
    const storedTailnets: TailnetPayload[] = [
      {
        id: "tailnet-work",
        label: "Work",
        controlUrl: "https://control.example.com",
        authKey: "tskey-cached",
        hasAuthKey: true,
        createdAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
    ];
    let resolveStoredSecrets: (
      value: {
        username: string;
        password: string;
      } | null,
    ) => void = () => undefined;
    let resolveStoredAwsProfiles: (
      value: {
        username: string;
        password: string;
      } | null,
    ) => void = () => undefined;

    keychainMock.getGenericPassword.mockImplementation(
      async ({ service }: { service: string }) => {
        if (service === "dolgate.mobile.auth-session") {
          return {
            username: "dolgate",
            password: JSON.stringify(storedSession),
          };
        }
        if (service === "dolgate.mobile.managed-secrets") {
          return await new Promise(resolve => {
            resolveStoredSecrets = resolve;
          });
        }
        if (service === "dolgate.mobile.managed-aws-profiles") {
          return await new Promise(resolve => {
            resolveStoredAwsProfiles = resolve;
          });
        }
        if (service === "dolgate.mobile.managed-tailnets") {
          return {
            username: "dolgate",
            password: JSON.stringify(storedTailnets),
          };
        }
        return null;
      },
    );
    let resolveRefresh: ((response: Response) => void) | null = null;
    let resolveSyncSnapshot: ((response: Response) => void) | null = null;

    fetchMock.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/refresh") {
        return await new Promise<Response>(resolve => {
          resolveRefresh = resolve;
        });
      }
      if (path === "/api/info") {
        return createJsonResponse({
          serverVersion: "test",
          capabilities: {
            sync: {
              awsProfiles: true,
            },
            sessions: {
              awsSsm: true,
            },
          },
        });
      }
      if (path === "/sync") {
        return await new Promise<Response>(resolve => {
          resolveSyncSnapshot = resolve;
        });
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    await act(async () => {
      resetStore({
        authGateResolved: false,
        secureStateReady: false,
      });
      await useMobileAppStore.getState().initializeApp();
      await flushAsyncWork();
    });

    const state = useMobileAppStore.getState();
    expect(state.auth.status).toBe("authenticated");
    expect(state.auth.session?.tokens.accessToken).toBe("access-token");
    expect(state.authGateResolved).toBe(true);
    expect(state.secureStateReady).toBe(false);
    expect(state.syncStatus.status).toBe("syncing");
    expect(state.awsProfiles).toEqual([]);
    expect(state.secretsByRef).toEqual({});
    expect(NativeModules.GoSshEngineModule.connect).not.toHaveBeenCalled();
    expect(
      fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname),
    ).toEqual(["/auth/refresh"]);

    await act(async () => {
      resolveStoredSecrets({
        username: "dolgate",
        password: JSON.stringify(storedSecrets),
      });
      resolveStoredAwsProfiles({
        username: "dolgate",
        password: JSON.stringify(storedAwsProfiles),
      });
      await flushAsyncWorkDeep();
    });

    expect(useMobileAppStore.getState().secureStateReady).toBe(true);
    expect(useMobileAppStore.getState().awsProfiles[0]?.name).toBe("prod");
    expect(useMobileAppStore.getState().tailnets[0]?.id).toBe("tailnet-work");
    expect(engineNative.configureTailnets).toHaveBeenCalledWith(
      "https://ssh.doldolma.com\nuser-1",
      JSON.stringify({
        configs: [
          {
            id: "tailnet-work",
            controlUrl: "https://control.example.com",
            authKey: "tskey-cached",
            ephemeral: false,
          },
        ],
      }),
    );
    expect(
      useMobileAppStore.getState().secretsByRef["secret-1"]?.password,
    ).toBe("super-secret");

    await act(async () => {
      resolveRefresh?.(createJsonResponse(refreshedSession));
      await flushAsyncWorkDeep();
    });

    expect(useMobileAppStore.getState().auth.session?.tokens.accessToken).toBe(
      "fresh-access-token",
    );
    expect(
      requestPaths(fetchMock),
    ).toEqual(["/auth/refresh", "/api/info", "/teams", "/sync"]);

    await act(async () => {
      resolveSyncSnapshot?.(createJsonResponse(buildEmptySyncPayload()));
      await flushAsyncWork();
    });
  });

  it("blocks host connections until secure state restore finishes", async () => {
    const host: SshHostRecord = {
      id: "host-1",
      kind: "ssh",
      label: "Delayed SSH",
      hostname: "host.example.com",
      port: 22,
      username: "deploy",
      authType: "password",
      secretRef: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        secureStateReady: false,
        hosts: [host],
      });
    });

    let sessionId: string | null = "placeholder";
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    expect(sessionId).toBeNull();
    expect(useMobileAppStore.getState().sessions).toHaveLength(0);
    expect(useMobileAppStore.getState().syncStatus.errorMessage).toContain(
      "저장된 보안 정보를 복구하는 중입니다.",
    );
  });

  it("falls back to offline mode when startup refresh times out and the offline lease is still valid", async () => {
    jest.useFakeTimers();
    const storedSession = createAuthSession({
      offlineLease: {
        token: "offline-token",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        verificationPublicKeyPem: "public-key",
      },
    });

    mockStoredCredentials({
      session: storedSession,
    });

    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path !== "/auth/refresh") {
        throw new Error(`unexpected fetch path: ${path}`);
      }

      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener("abort", () => {
          const error = Object.assign(new Error("aborted"), {
            name: "AbortError",
          });
          reject(error);
        });
      });
    });

    try {
      await act(async () => {
        resetStore({
          authGateResolved: false,
          secureStateReady: false,
        });
        await useMobileAppStore.getState().initializeApp();
        await flushAsyncWork();
      });

      let state = useMobileAppStore.getState();
      expect(state.auth.status).toBe("authenticated");
      expect(state.auth.session?.tokens.accessToken).toBe("access-token");
      expect(state.authGateResolved).toBe(true);
      expect(state.secureStateReady).toBe(true);
      expect(state.syncStatus.status).toBe("syncing");

      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
        await flushAsyncWorkDeep();
      });

      state = useMobileAppStore.getState();
      expect(state.auth.status).toBe("offline-authenticated");
      expect(state.syncStatus.status).toBe("paused");
      expect(state.syncStatus.errorMessage).toContain("지연");
    } finally {
      jest.useRealTimers();
    }
  });

  it("recovers back to authenticated mode after a startup timeout fallback when refresh later succeeds", async () => {
    jest.useFakeTimers();
    const storedSession = createAuthSession({
      offlineLease: {
        token: "offline-token",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        verificationPublicKeyPem: "public-key",
      },
    });
    const refreshedSession = createAuthSession({
      offlineLease: storedSession.offlineLease,
      tokens: {
        accessToken: "fresh-access-token",
        refreshToken: "fresh-refresh-token",
        expiresInSeconds: 900,
      },
    });
    let refreshAttempt = 0;

    mockStoredCredentials({
      session: storedSession,
    });

    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/refresh") {
        refreshAttempt += 1;
        if (refreshAttempt === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal as AbortSignal | undefined;
            signal?.addEventListener("abort", () => {
              const error = Object.assign(new Error("aborted"), {
                name: "AbortError",
              });
              reject(error);
            });
          });
        }

        return createJsonResponse(refreshedSession);
      }
      if (path === "/api/info") {
        return createJsonResponse({
          serverVersion: "test",
          capabilities: {
            sync: {
              awsProfiles: true,
            },
            sessions: {
              awsSsm: true,
            },
          },
        });
      }
      if (path === "/sync") {
        return createJsonResponse(buildEmptySyncPayload());
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    try {
      await act(async () => {
        resetStore({
          authGateResolved: false,
          secureStateReady: false,
        });
        await useMobileAppStore.getState().initializeApp();
        await flushAsyncWork();
      });

      expect(useMobileAppStore.getState().auth.status).toBe("authenticated");

      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
        await flushAsyncWorkDeep();
      });

      const state = useMobileAppStore.getState();
      expect(state.auth.status).toBe("authenticated");
      expect(state.auth.session?.tokens.accessToken).toBe("fresh-access-token");
      expect(state.auth.offline).toBeNull();
      expect(state.syncStatus.status).toBe("ready");
      expect(state.syncStatus.errorMessage).toBeNull();
      expect(
        requestPaths(fetchMock),
      ).toEqual(["/auth/refresh", "/auth/refresh", "/api/info", "/teams", "/sync"]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps retrying startup offline recovery until the network comes back", async () => {
    jest.useFakeTimers();
    const storedSession = createAuthSession({
      offlineLease: {
        token: "offline-token",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        verificationPublicKeyPem: "public-key",
      },
    });
    const refreshedSession = createAuthSession({
      offlineLease: storedSession.offlineLease,
      tokens: {
        accessToken: "fresh-access-token",
        refreshToken: "fresh-refresh-token",
        expiresInSeconds: 900,
      },
    });
    let refreshAttempt = 0;

    mockStoredCredentials({
      session: storedSession,
    });

    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/refresh") {
        refreshAttempt += 1;
        if (refreshAttempt === 1) {
          return await new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal as AbortSignal | undefined;
            signal?.addEventListener("abort", () => {
              const error = Object.assign(new Error("aborted"), {
                name: "AbortError",
              });
              reject(error);
            });
          });
        }
        if (refreshAttempt === 2) {
          throw new Error("Network request failed");
        }
        return createJsonResponse(refreshedSession);
      }
      if (path === "/api/info") {
        return createJsonResponse({
          serverVersion: "test",
          capabilities: {
            sync: {
              awsProfiles: true,
            },
            sessions: {
              awsSsm: true,
            },
          },
        });
      }
      if (path === "/sync") {
        return createJsonResponse(buildEmptySyncPayload());
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    try {
      await act(async () => {
        resetStore({
          authGateResolved: false,
          secureStateReady: false,
        });
        await useMobileAppStore.getState().initializeApp();
        await flushAsyncWork();
      });

      expect(useMobileAppStore.getState().auth.status).toBe("authenticated");

      await act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
        await flushAsyncWorkDeep();
      });

      expect(useMobileAppStore.getState().auth.status).toBe(
        "offline-authenticated",
      );

      await act(async () => {
        await jest.advanceTimersByTimeAsync(2_000);
        await flushAsyncWorkDeep();
      });

      const state = useMobileAppStore.getState();
      expect(state.auth.status).toBe("authenticated");
      expect(state.auth.session?.tokens.accessToken).toBe("fresh-access-token");
      expect(state.syncStatus.status).toBe("ready");
      expect(
        requestPaths(fetchMock),
      ).toEqual([
        "/auth/refresh",
        "/auth/refresh",
        "/auth/refresh",
        "/api/info",
        "/teams",
        "/sync",
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("returns from offline-authenticated to authenticated after a later recovery retry succeeds", async () => {
    jest.useFakeTimers();
    const session = createAuthSession({
      offlineLease: {
        token: "offline-token",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        verificationPublicKeyPem: "public-key",
      },
    });
    const refreshedSession = createAuthSession({
      offlineLease: session.offlineLease,
      tokens: {
        accessToken: "fresh-access-token",
        refreshToken: "fresh-refresh-token",
        expiresInSeconds: 900,
      },
    });
    let syncAttempt = 0;

    fetchMock.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/refresh") {
        return createJsonResponse(refreshedSession);
      }
      if (path === "/api/info") {
        return createJsonResponse({
          serverVersion: "test",
          capabilities: {
            sync: {
              awsProfiles: true,
            },
            sessions: {
              awsSsm: true,
            },
          },
        });
      }
      if (path === "/sync") {
        syncAttempt += 1;
        if (syncAttempt === 1) {
          // RN 의 fetch 는 끊기면 TypeError('Network request failed') 를 던진다.
          throw new TypeError("Network request failed");
        }
        return createJsonResponse(buildEmptySyncPayload());
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    try {
      await act(async () => {
        resetStore({
          auth: createAuthenticatedState(session),
        });
        await useMobileAppStore.getState().syncNow();
        await flushAsyncWorkDeep();
      });

      expect(useMobileAppStore.getState().auth.status).toBe(
        "offline-authenticated",
      );

      await act(async () => {
        await jest.advanceTimersByTimeAsync(2_000);
        await flushAsyncWorkDeep();
      });

      const state = useMobileAppStore.getState();
      expect(state.auth.status).toBe("authenticated");
      expect(state.auth.session?.tokens.accessToken).toBe("fresh-access-token");
      expect(state.syncStatus.status).toBe("ready");
      // 다시 이어 동기화를 시작하면 서버 정보를 새로 한 번 읽는다(그사이 서버를 올렸을 수 있다).
      expect(
        requestPaths(fetchMock),
      ).toEqual(["/api/info", "/teams", "/sync", "/auth/refresh", "/api/info", "/teams", "/sync"]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("clears protected cached data when startup refresh reports the session as invalid", async () => {
    const storedSession = createAuthSession({
      offlineLease: {
        token: "offline-token",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        verificationPublicKeyPem: "public-key",
      },
    });
    const cachedHost: SshHostRecord = {
      id: "cached-host",
      kind: "ssh",
      label: "Cached SSH",
      hostname: "cached.example.com",
      port: 22,
      username: "deploy",
      authType: "password",
      secretRef: "secret-1",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    mockStoredCredentials({
      session: storedSession,
      secretsByRef: {
        "secret-1": {
          secretRef: "secret-1",
          label: "Stored SSH secret",
          password: "super-secret",
          updatedAt: "2026-04-13T00:00:00.000Z",
        },
      },
      awsProfiles: [
        {
          id: "profile-prod",
          name: "prod",
          kind: "static",
          region: "ap-northeast-2",
          accessKeyId: "AKIAPROD",
          secretAccessKey: "prod-secret",
          updatedAt: "2026-04-13T00:00:00.000Z",
        },
      ],
    });

    fetchMock.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/refresh") {
        return createJsonResponse({ error: "expired" }, 401);
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    await act(async () => {
      resetStore({
        authGateResolved: false,
        secureStateReady: false,
        groups: [
          {
            id: "group-1",
            path: "Servers",
            name: "Servers",
            createdAt: "2026-04-13T00:00:00.000Z",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        ],
        hosts: [cachedHost],
        sessions: [
          {
            id: "session-1",
            sessionId: "session-1",
            hostId: cachedHost.id,
            title: cachedHost.label,
            status: "closed",
            hasReceivedOutput: true,
            isRestorable: true,
            lastViewportSnapshot: "prompt",
            lastEventAt: "2026-04-13T00:00:00.000Z",
            lastConnectedAt: "2026-04-13T00:00:00.000Z",
            lastDisconnectedAt: "2026-04-13T00:00:00.000Z",
            errorMessage: null,
          },
        ],
      });
      await useMobileAppStore.getState().initializeApp();
      await flushAsyncWork();
    });

    const state = useMobileAppStore.getState();
    expect(state.auth.status).toBe("unauthenticated");
    expect(state.auth.errorMessage).toContain("expired");
    expect(state.authGateResolved).toBe(true);
    expect(state.hosts).toHaveLength(0);
    expect(state.groups).toHaveLength(0);
    expect(state.awsProfiles).toHaveLength(0);
    expect(state.secretsByRef).toEqual({});
    expect(state.sessions).toHaveLength(0);
    expect(keychainMock.resetGenericPassword).toHaveBeenCalled();
  });

  // 앞단 점검 ②(2026-11-12): 앱을 켤 때 토큰 갱신이 서버의 판정을 받지 못하면(앞단 프록시의 502·429·HTML,
  // 5xx, 연결 실패) 아무것도 지우지 않는다 — 예전에는 키체인과 저장된 호스트·대기열까지 지웠다(실측).
  // 서버가 거절한 것(401·403)만 로그아웃 사유다.
  describe("startup refresh without the server's verdict", () => {
    const keyBase64 = Buffer.from(
      "12345678901234567890123456789012",
      "utf8",
    ).toString("base64");
    const waitingHost: SshHostRecord = {
      id: "waiting-host",
      kind: "ssh",
      label: "Waiting SSH",
      hostname: "waiting.example.com",
      port: 22,
      username: "deploy",
      authType: "password",
      secretRef: "secret-1",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const waitingGroup: GroupRecord = {
      id: "group-1",
      path: "Servers",
      name: "Servers",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    // 오프라인에서 고치고 아직 못 보낸 변경.
    const pendingOutbox = [
      { kind: "hosts" as const, id: "waiting-host", op: "upsert" as const },
    ];
    const storedSecrets: Record<string, LoadedManagedSecretPayload> = {
      "secret-1": {
        secretRef: "secret-1",
        label: "Stored SSH secret",
        password: "super-secret",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
    };
    const serverInfo = {
      serverVersion: "test",
      capabilities: { sync: { awsProfiles: true }, sessions: { awsSsm: true } },
    };
    const WAIT_MESSAGE = "다시 로그인이 필요합니다";

    function sessionWithLease(
      expiresInMs: number,
      overrides?: Partial<AuthSession>,
    ): AuthSession {
      return createAuthSession({
        vaultBootstrap: { keyBase64 },
        offlineLease: {
          token: "offline-token",
          issuedAt: new Date(Date.now() - 3_600_000).toISOString(),
          expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
          verificationPublicKeyPem: "public-key",
        },
        ...overrides,
      });
    }

    // 앞단 nginx 가 서버 대신 준 HTML 페이지(서버가 죽었거나 다시 뜨는 중).
    function proxyHtmlResponse(status: number): Response {
      const html = `<html>\r\n<head><title>${status} Bad Gateway</title></head>\r\n<body>\r\n<center><h1>${status} Bad Gateway</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>`;
      return {
        ok: false,
        status,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "content-type" ? "text/html" : null,
        },
        json: async () => {
          throw new SyntaxError("Unexpected token <");
        },
        text: async () => html,
      } as unknown as Response;
    }

    function fetchedPaths(): string[] {
      return fetchMock.mock.calls.map(
        ([input]) => new URL(String(input)).pathname,
      );
    }

    function refreshCount(): number {
      return fetchedPaths().filter(path => path === "/auth/refresh").length;
    }

    // 서버에는 다른 기기가 올린 호스트가 하나 있다. 서버가 비어 있으면 '빈 서버면 로컬을 통째 다시 올리기' 길을 타
    // 대기열이 그 길로 비워지는데, 그러면 복구 직후 첫 밀기가 미뤄지는 결함(실제 앱에서 봄)이 가려진다.
    const serverHost: SshHostRecord = {
      ...waitingHost,
      id: "server-host",
      label: "Server SSH",
      hostname: "server.example.com",
      secretRef: null,
    };
    // 가짜 서버는 계정마다 레코드를 들고, 올린 것을 기억해 다음 받기에 돌려준다 — 실제 서버처럼. 이 기기(user-1)는
    // 오프라인으로 고치기 전에 서버와 맞춰 둔 상태다(호스트의 옛 판·그룹·비밀이 서버에 있다). 안 그러면 받기가
    // '서버에 없는 로컬 것'을 지키려고 다시 대기열에 넣어, 대기열이 비었는지 볼 수 없다.
    function fakeSyncServer(): (
      path: string,
      init?: RequestInit,
    ) => Response | null {
      const byUser: Record<string, Record<string, SyncRecord[]>> = {
        "user-1": {
          hosts: [
            createEncryptedRecord("server-host", serverHost, keyBase64),
            createEncryptedRecord(
              "waiting-host",
              {
                ...waitingHost,
                label: "Waiting SSH (before the offline edit)",
                updatedAt: "2026-04-12T00:00:00.000Z",
              },
              keyBase64,
              "2026-04-12T00:00:00.000Z",
            ),
          ],
          groups: [createEncryptedRecord("group-1", waitingGroup, keyBase64)],
          secrets: [
            createEncryptedRecord(
              "secret-1",
              storedSecrets["secret-1"],
              keyBase64,
            ),
          ],
        },
        "user-2": {},
      };
      return (path, init) => {
        if (path === "/api/info") {
          return createJsonResponse(serverInfo);
        }
        if (path !== "/sync") {
          return null;
        }
        const authorization = String(
          (init?.headers as Record<string, string> | undefined)
            ?.authorization ?? "",
        );
        const records =
          byUser[authorization.includes("other-access") ? "user-2" : "user-1"];
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          for (const [kind, value] of Object.entries(body)) {
            if (!Array.isArray(value)) {
              continue;
            }
            const current = records[kind] ?? [];
            for (const record of value as SyncRecord[]) {
              const index = current.findIndex(item => item.id === record.id);
              if (index >= 0) {
                current[index] = record;
              } else {
                current.push(record);
              }
            }
            records[kind] = current;
          }
          return createJsonResponse({ revision: 2 }, 202);
        }
        return createJsonResponse({ ...buildEmptySyncPayload(), ...records });
      };
    }
    let serverAfterRecovery = fakeSyncServer();
    beforeEach(() => {
      serverAfterRecovery = fakeSyncServer();
    });

    async function startApp(
      storedSession: AuthSession,
      refresh: (attempt: number) => Response | Promise<Response>,
      other: (path: string, init?: RequestInit) => Response | null = () =>
        null,
      options?: { secretsArriveAfterRefresh?: boolean; holdSecrets?: boolean },
    ): Promise<() => void> {
      mockStoredCredentials({
        session: storedSession,
        secretsByRef: storedSecrets,
      });
      // 키체인이 갱신 실패보다 늦게 답하는 순서. 기다리기에 들어가면 auth.session 이 비어, 시작 때의 비밀
      // 복원이 아무것도 안 하고 끝난다(secureStateReady 가 false 로 남는다).
      let releaseSecrets: () => void = () => undefined;
      if (options?.secretsArriveAfterRefresh || options?.holdSecrets) {
        const gate = new Promise<void>(resolve => {
          releaseSecrets = resolve;
        });
        const stored = keychainMock.getGenericPassword.getMockImplementation();
        keychainMock.getGenericPassword.mockImplementation(
          async (args: { service: string }) => {
            if (args.service === "dolgate.mobile.managed-secrets") {
              await gate;
            }
            return stored?.(args);
          },
        );
      }
      let attempt = 0;
      fetchMock.mockImplementation(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/auth/refresh") {
          attempt += 1;
          return refresh(attempt);
        }
        const response = other(path, init);
        if (response) {
          return response;
        }
        throw new Error(`unexpected fetch path: ${path}`);
      });
      await act(async () => {
        resetStore({
          authGateResolved: false,
          secureStateReady: false,
          hosts: [waitingHost],
          groups: [waitingGroup],
        });
        // 볼트는 앱을 막 켠 상태 그대로다(정해지지 않음). resetStore 는 볼트를 되돌리지 않아, 앞 시험이 남긴
        // 볼트가 남으면 '기다리기에서 빠져나올 때 볼트를 먼저 정한다'를 시험이 못 본다(실제 앱에서는 'none').
        useMobileAppStore.setState({
          syncOutbox: pendingOutbox,
          vault: { status: "none" },
        });
        await useMobileAppStore.getState().initializeApp();
        await flushAsyncWorkDeep();
      });
      if (options?.secretsArriveAfterRefresh) {
        await act(async () => {
          releaseSecrets();
          await flushAsyncWorkDeep();
        });
        expect(useMobileAppStore.getState().secureStateReady).toBe(false);
      }
      return releaseSecrets;
    }

    function expectNothingCleared(): void {
      const state = useMobileAppStore.getState();
      expect(state.hosts.map(host => host.id)).toEqual(["waiting-host"]);
      expect(state.groups.map(group => group.id)).toEqual(["group-1"]);
      expect(state.syncOutbox).toEqual(pendingOutbox);
      // 키체인의 저장 세션·비밀값·팀 비밀·AWS 프로필·tailnet 을 지우는 것은 모두 resetGenericPassword 다.
      // 팀 기록 대기열 지우기(purge)도 같은 정리 함수 안에서만 돈다. (removeItem 은 대기열이 비어 있기만 해도
      // 평소에 불려 지움의 표지가 못 된다.)
      expect(keychainMock.resetGenericPassword).not.toHaveBeenCalled();
    }

    function expectStoredSessionCleared(): void {
      expect(keychainMock.resetGenericPassword).toHaveBeenCalledWith(
        expect.objectContaining({ service: "dolgate.mobile.auth-session" }),
      );
    }

    afterEach(() => {
      useMobileAppStore.setState({ syncOutbox: [] });
    });

    const unconfirmed: Array<[string, () => Response]> = [
      ["the proxy's 502 HTML", () => proxyHtmlResponse(502)],
      ["the proxy's 503 HTML", () => proxyHtmlResponse(503)],
      [
        "a 500 from the server",
        () => createJsonResponse({ error: "서버 오류가 발생했습니다." }, 500),
      ],
      [
        "the proxy's 429",
        () => createJsonResponse({ error: "too many requests" }, 429),
      ],
      ["the proxy's 404 HTML", () => proxyHtmlResponse(404)],
      ["the proxy's 413 HTML", () => proxyHtmlResponse(413)],
    ];

    it.each(unconfirmed)(
      "waits for the server and clears nothing on %s once the offline lease has ended",
      async (_label, respond) => {
        await startApp(sessionWithLease(-60_000), () => respond());

        const state = useMobileAppStore.getState();
        expect(state.auth.status).toBe("unauthenticated");
        expect(state.auth.errorMessage).toContain(WAIT_MESSAGE);
        expect(state.authGateResolved).toBe(true);
        expectNothingCleared();
      },
    );

    it.each(unconfirmed)(
      "opens the offline cache and clears nothing on %s while the offline lease is valid",
      async (_label, respond) => {
        await startApp(sessionWithLease(60_000), () => respond());

        expect(useMobileAppStore.getState().auth.status).toBe(
          "offline-authenticated",
        );
        expectNothingCleared();
      },
    );

    it("also waits instead of clearing when the server cannot be reached at all", async () => {
      await startApp(sessionWithLease(-60_000), () => {
        throw new Error("Network request failed");
      });

      const state = useMobileAppStore.getState();
      expect(state.auth.status).toBe("unauthenticated");
      expect(state.auth.errorMessage).toContain(WAIT_MESSAGE);
      expectNothingCleared();
    });

    it("shows the status instead of the proxy's HTML page", async () => {
      await startApp(sessionWithLease(60_000), () => proxyHtmlResponse(502));

      const state = useMobileAppStore.getState();
      expect(state.syncStatus.errorMessage).toBe("요청이 실패했습니다. (502)");
    });

    it("keeps asking while it waits and signs back in by itself once the server answers", async () => {
      jest.useFakeTimers();
      try {
        const refreshed = sessionWithLease(3_600_000, {
          tokens: {
            accessToken: "fresh-access-token",
            refreshToken: "refresh-token",
            expiresInSeconds: 900,
          },
        });
        await startApp(
          sessionWithLease(-60_000),
          attempt =>
            attempt <= 2
              ? proxyHtmlResponse(502)
              : createJsonResponse(refreshed),
          serverAfterRecovery,
        );
        expect(useMobileAppStore.getState().auth.status).toBe(
          "unauthenticated",
        );
        expect(refreshCount()).toBe(1);

        // 2초 뒤 두 번째 물음도 502 — 지우지 않고 계속 기다린다.
        await act(async () => {
          await jest.advanceTimersByTimeAsync(2_000);
          await flushAsyncWorkDeep();
        });
        expect(refreshCount()).toBe(2);
        expect(useMobileAppStore.getState().auth.status).toBe(
          "unauthenticated",
        );
        expectNothingCleared();

        // 5초 뒤 세 번째 물음에 서버가 답한다 — 저절로 로그인하고 못 보낸 변경을 올린다.
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5_000);
          await flushAsyncWorkDeep();
          await flushAsyncWorkDeep();
        });
        const state = useMobileAppStore.getState();
        expect(refreshCount()).toBe(3);
        expect(state.auth.status).toBe("authenticated");
        expect(state.auth.session?.tokens.accessToken).toBe(
          "fresh-access-token",
        );
        expect(state.auth.errorMessage).toBeNull();
        expect(keychainMock.resetGenericPassword).not.toHaveBeenCalled();
        const pushes = fetchMock.mock.calls.filter(
          ([input, init]) =>
            new URL(String(input)).pathname === "/sync" &&
            init?.method === "POST",
        );
        expect(pushes.length).toBeGreaterThan(0);
        expect(state.syncOutbox).toHaveLength(0);

        // 돌아온 뒤에는 더 묻지 않는다.
        await act(async () => {
          await jest.advanceTimersByTimeAsync(30_000);
          await flushAsyncWorkDeep();
        });
        expect(refreshCount()).toBe(3);
      } finally {
        jest.useRealTimers();
      }
    });

    it("signs out and clears this device when the server, back again, rejects the waiting token", async () => {
      jest.useFakeTimers();
      try {
        await startApp(sessionWithLease(-60_000), attempt =>
          attempt === 1
            ? proxyHtmlResponse(502)
            : createJsonResponse({ error: "인증에 실패했습니다." }, 401),
        );
        expectNothingCleared();

        await act(async () => {
          await jest.advanceTimersByTimeAsync(2_000);
          await flushAsyncWorkDeep();
        });
        const state = useMobileAppStore.getState();
        expect(state.auth.status).toBe("unauthenticated");
        expect(state.hosts).toHaveLength(0);
        expect(state.syncOutbox).toHaveLength(0);
        expectStoredSessionCleared();

        await act(async () => {
          await jest.advanceTimersByTimeAsync(30_000);
          await flushAsyncWorkDeep();
        });
        expect(refreshCount()).toBe(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it("signs out and clears this device on 403 just like 401", async () => {
      await startApp(sessionWithLease(60_000), () =>
        createJsonResponse({ error: "forbidden" }, 403),
      );

      const state = useMobileAppStore.getState();
      expect(state.auth.status).toBe("unauthenticated");
      expect(state.hosts).toHaveLength(0);
      expect(state.syncOutbox).toHaveLength(0);
      expectStoredSessionCleared();
    });

    it("treats a 403 during offline recovery as a rejection instead of asking forever", async () => {
      await startApp(sessionWithLease(60_000), attempt =>
        attempt === 1
          ? proxyHtmlResponse(502)
          : createJsonResponse({ error: "forbidden" }, 403),
      );
      await act(async () => {
        await flushAsyncWorkDeep();
      });

      const state = useMobileAppStore.getState();
      expect(refreshCount()).toBe(2);
      expect(state.auth.status).toBe("unauthenticated");
      expect(state.hosts).toHaveLength(0);
      expectStoredSessionCleared();
    });

    it("only explains an outdated app on 426 — even with a valid lease, without clearing or asking again", async () => {
      jest.useFakeTimers();
      try {
        await startApp(sessionWithLease(60_000), () =>
          createJsonResponse(
            {
              error:
                "이 계정은 종단간 암호화가 적용되어 있습니다. 앱을 최신 버전으로 업데이트한 뒤 다시 시도해 주세요.",
            },
            426,
          ),
        );

        const state = useMobileAppStore.getState();
        expect(state.auth.status).toBe("unauthenticated");
        expect(state.auth.errorMessage).toContain("업데이트");
        expectNothingCleared();

        await act(async () => {
          await jest.advanceTimersByTimeAsync(60_000);
          await flushAsyncWorkDeep();
        });
        expect(refreshCount()).toBe(1);
      } finally {
        jest.useRealTimers();
      }
    });

    async function signInWhileWaiting(exchanged: AuthSession): Promise<void> {
      await startApp(
        sessionWithLease(-60_000),
        () => proxyHtmlResponse(502),
        (path, init) =>
          path === "/auth/exchange"
            ? createJsonResponse(exchanged)
            : serverAfterRecovery(path, init),
      );
      expect(useMobileAppStore.getState().auth.errorMessage).toContain(
        WAIT_MESSAGE,
      );
      await act(async () => {
        useMobileAppStore.setState({
          pendingBrowserLoginState: "expected-state",
        });
      });
      await act(async () => {
        await useMobileAppStore
          .getState()
          .handleAuthCallbackUrl(
            "dolgate://auth/callback?code=exchange-code&state=expected-state",
          );
        await flushAsyncWorkDeep();
      });
    }

    it("keeps this device's data when the same account signs in while waiting", async () => {
      jest.useFakeTimers();
      try {
        await signInWhileWaiting(
          sessionWithLease(3_600_000, {
            tokens: {
              accessToken: "same-account-access",
              refreshToken: "same-account-refresh",
              expiresInSeconds: 900,
            },
          }),
        );

        const state = useMobileAppStore.getState();
        expect(state.auth.status).toBe("authenticated");
        expect(state.auth.session?.tokens.accessToken).toBe(
          "same-account-access",
        );
        expect(keychainMock.resetGenericPassword).not.toHaveBeenCalledWith(
          expect.objectContaining({ service: "dolgate.mobile.auth-session" }),
        );
        expect(state.hosts.map(host => host.id)).toContain("waiting-host");
        // 기다리는 동안 남긴 호스트는 같은 계정으로 올라간다.
        const pushedWaitingHost = fetchMock.mock.calls.some(
          ([input, init]) =>
            new URL(String(input)).pathname === "/sync" &&
            init?.method === "POST" &&
            String(init.body).includes("waiting-host"),
        );
        expect(pushedWaitingHost).toBe(true);

        // 로그인 직후 첫 동기화가 남긴 대기열을 민다(다음 회차를 기다리지 않는다).
        expect(state.syncOutbox).toHaveLength(0);

        // 로그인으로 기다리기는 끝났다 — 남긴 토큰으로 더 묻지 않는다.
        await act(async () => {
          await jest.advanceTimersByTimeAsync(30_000);
          await flushAsyncWorkDeep();
        });
        expect(refreshCount()).toBe(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it("clears the waiting account's data before another account signs in", async () => {
      jest.useFakeTimers();
      try {
        await signInWhileWaiting(
          sessionWithLease(3_600_000, {
            user: { id: "user-2", email: "other@example.com" },
            tokens: {
              accessToken: "other-access",
              refreshToken: "other-refresh",
              expiresInSeconds: 900,
            },
          }),
        );

        const state = useMobileAppStore.getState();
        expect(state.auth.status).toBe("authenticated");
        expect(state.auth.session?.user.id).toBe("user-2");
        expect(state.hosts.map(host => host.id)).not.toContain(
          "waiting-host",
        );
        expect(state.groups).toHaveLength(0);
        expect(state.syncOutbox).toHaveLength(0);
        expect(keychainMock.resetGenericPassword).toHaveBeenCalledWith(
          expect.objectContaining({ service: "dolgate.mobile.team-secrets" }),
        );
        expect(keychainMock.resetGenericPassword).toHaveBeenCalledWith(
          expect.objectContaining({ service: "dolgate.mobile.vault-dek" }),
        );
        // 앞 계정의 것을 다 지운 뒤에 새 계정의 세션을 저장한다.
        const cleared = keychainMock.resetGenericPassword.mock.calls.findIndex(
          ([options]) =>
            (options as { service?: string })?.service ===
            "dolgate.mobile.auth-session",
        );
        expect(cleared).toBeGreaterThanOrEqual(0);
        const savedNew = keychainMock.setGenericPassword.mock.calls.findIndex(
          ([, password, options]) =>
            (options as { service?: string })?.service ===
              "dolgate.mobile.auth-session" &&
            String(password).includes("user-2"),
        );
        expect(savedNew).toBeGreaterThanOrEqual(0);
        expect(
          keychainMock.resetGenericPassword.mock.invocationCallOrder[cleared],
        ).toBeLessThan(
          keychainMock.setGenericPassword.mock.invocationCallOrder[savedNew],
        );
        // 앞 계정의 대기열은 새 계정으로 올라가지 않았다.
        const pushedWaitingHost = fetchMock.mock.calls.some(
          ([input, init]) =>
            new URL(String(input)).pathname === "/sync" &&
            init?.method === "POST" &&
            String(init.body).includes("waiting-host"),
        );
        expect(pushedWaitingHost).toBe(false);
      } finally {
        jest.useRealTimers();
      }
    });

    it("does not ask in the background while the user is signing in", async () => {
      jest.useFakeTimers();
      try {
        await startApp(sessionWithLease(-60_000), () => proxyHtmlResponse(502));
        await act(async () => {
          useMobileAppStore.setState({
            pendingBrowserLoginState: "expected-state",
            auth: {
              ...useMobileAppStore.getState().auth,
              status: "authenticating",
            },
          });
        });
        await act(async () => {
          await jest.advanceTimersByTimeAsync(30_000);
          await flushAsyncWorkDeep();
        });
        expect(refreshCount()).toBe(1);
        expectNothingCleared();
      } finally {
        jest.useRealTimers();
      }
    });

    it("stops asking and explains when the server answers 426 while waiting", async () => {
      jest.useFakeTimers();
      try {
        await startApp(sessionWithLease(-60_000), attempt =>
          attempt === 1
            ? proxyHtmlResponse(502)
            : createJsonResponse(
                { error: "앱을 최신 버전으로 업데이트한 뒤 다시 시도해 주세요." },
                426,
              ),
        );
        await act(async () => {
          await jest.advanceTimersByTimeAsync(2_000);
          await flushAsyncWorkDeep();
        });
        expect(refreshCount()).toBe(2);
        const state = useMobileAppStore.getState();
        expect(state.auth.status).toBe("unauthenticated");
        expect(state.auth.errorMessage).toContain("업데이트");
        expectNothingCleared();

        await act(async () => {
          await jest.advanceTimersByTimeAsync(60_000);
          await flushAsyncWorkDeep();
        });
        expect(refreshCount()).toBe(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it("reads the secrets again after signing back in by itself, so what was left still goes up", async () => {
      jest.useFakeTimers();
      try {
        const refreshed = sessionWithLease(3_600_000, {
          tokens: {
            accessToken: "fresh-access-token",
            refreshToken: "refresh-token",
            expiresInSeconds: 900,
          },
        });
        await startApp(
          sessionWithLease(-60_000),
          attempt =>
            attempt === 1
              ? proxyHtmlResponse(502)
              : createJsonResponse(refreshed),
          serverAfterRecovery,
          { secretsArriveAfterRefresh: true },
        );
        await act(async () => {
          await jest.advanceTimersByTimeAsync(2_000);
          await flushAsyncWorkDeep();
          await flushAsyncWorkDeep();
        });
        expect(useMobileAppStore.getState().auth.status).toBe("authenticated");
        expect(useMobileAppStore.getState().secureStateReady).toBe(true);
        expect(useMobileAppStore.getState().syncOutbox).toHaveLength(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it("reads the secrets again after the same account signs in while waiting", async () => {
      jest.useFakeTimers();
      try {
        await startApp(
          sessionWithLease(-60_000),
          () => proxyHtmlResponse(502),
          (path, init) =>
            path === "/auth/exchange"
              ? createJsonResponse(
                  sessionWithLease(3_600_000, {
                    tokens: {
                      accessToken: "same-account-access",
                      refreshToken: "same-account-refresh",
                      expiresInSeconds: 900,
                    },
                  }),
                )
              : serverAfterRecovery(path, init),
          { secretsArriveAfterRefresh: true },
        );
        await act(async () => {
          useMobileAppStore.setState({
            pendingBrowserLoginState: "expected-state",
          });
        });
        await act(async () => {
          await useMobileAppStore
            .getState()
            .handleAuthCallbackUrl(
              "dolgate://auth/callback?code=exchange-code&state=expected-state",
            );
          await flushAsyncWorkDeep();
        });
        expect(useMobileAppStore.getState().secureStateReady).toBe(true);
        expect(useMobileAppStore.getState().syncOutbox).toHaveLength(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it("ignores a late answer for the waiting token once the user has signed in", async () => {
      jest.useFakeTimers();
      try {
        let answerLate: (response: Response) => void = () => undefined;
        await startApp(
          sessionWithLease(-60_000),
          attempt =>
            attempt === 1
              ? proxyHtmlResponse(502)
              : new Promise<Response>(resolve => {
                  answerLate = resolve;
                }),
          (path, init) =>
            path === "/auth/exchange"
              ? createJsonResponse(
                  sessionWithLease(3_600_000, {
                    tokens: {
                      accessToken: "login-access",
                      refreshToken: "login-refresh",
                      expiresInSeconds: 900,
                    },
                  }),
                )
              : serverAfterRecovery(path, init),
        );
        // 2초 뒤 두 번째 물음이 나가 답을 기다린다.
        await act(async () => {
          await jest.advanceTimersByTimeAsync(2_000);
          await flushAsyncWorkDeep();
        });
        expect(refreshCount()).toBe(2);

        // 그 사이 사용자가 직접 로그인했다.
        await act(async () => {
          useMobileAppStore.setState({
            pendingBrowserLoginState: "expected-state",
          });
        });
        await act(async () => {
          await useMobileAppStore
            .getState()
            .handleAuthCallbackUrl(
              "dolgate://auth/callback?code=exchange-code&state=expected-state",
            );
          await flushAsyncWorkDeep();
        });
        expect(useMobileAppStore.getState().auth.session?.tokens.accessToken).toBe(
          "login-access",
        );

        // 늦게 온 답이 옛 토큰을 거절해도, 막 로그인한 사람을 내보내거나 지우지 않는다.
        await act(async () => {
          answerLate(createJsonResponse({ error: "인증에 실패했습니다." }, 401));
          await flushAsyncWorkDeep();
        });
        const state = useMobileAppStore.getState();
        expect(state.auth.status).toBe("authenticated");
        expect(state.auth.session?.tokens.accessToken).toBe("login-access");
        expect(keychainMock.resetGenericPassword).not.toHaveBeenCalledWith(
          expect.objectContaining({ service: "dolgate.mobile.auth-session" }),
        );
      } finally {
        jest.useRealTimers();
      }
    });

    // 예전부터 있던 것(11-13 실제 앱에서 봄): 서버가 멀쩡해도, 못 보낸 대기열이 남은 채 앱을 켜면 첫 동기화가
    // 볼트가 정해지기 전에 밀려다 미뤄져 그 회차에 안 올라갔다.
    it("pushes what was left offline on the first sync when the app starts with the server up", async () => {
      const refreshed = sessionWithLease(3_600_000, {
        tokens: {
          accessToken: "fresh-access-token",
          refreshToken: "refresh-token",
          expiresInSeconds: 900,
        },
      });
      await startApp(
        sessionWithLease(60_000),
        () => createJsonResponse(refreshed),
        serverAfterRecovery,
      );

      const state = useMobileAppStore.getState();
      expect(state.auth.status).toBe("authenticated");
      expect(state.syncOutbox).toHaveLength(0);
      const pushedWaitingHost = fetchMock.mock.calls.some(
        ([input, init]) =>
          new URL(String(input)).pathname === "/sync" &&
          init?.method === "POST" &&
          String(init.body).includes("waiting-host"),
      );
      expect(pushedWaitingHost).toBe(true);
    });

    it("waits for the keychain secrets before that first push", async () => {
      const refreshed = sessionWithLease(3_600_000, {
        tokens: {
          accessToken: "fresh-access-token",
          refreshToken: "refresh-token",
          expiresInSeconds: 900,
        },
      });
      const releaseSecrets = await startApp(
        sessionWithLease(60_000),
        () => createJsonResponse(refreshed),
        serverAfterRecovery,
        { holdSecrets: true },
      );
      // 갱신은 끝났지만 키체인이 아직 답하지 않았다 — 비밀 없이 밀면 비밀값이 빠지므로 아직 밀지 않는다.
      expect(useMobileAppStore.getState().auth.status).toBe("authenticated");
      expect(
        fetchMock.mock.calls.some(
          ([input, init]) =>
            new URL(String(input)).pathname === "/sync" &&
            init?.method === "POST",
        ),
      ).toBe(false);

      await act(async () => {
        releaseSecrets();
        await flushAsyncWorkDeep();
        await flushAsyncWorkDeep();
      });
      expect(useMobileAppStore.getState().secureStateReady).toBe(true);
      expect(useMobileAppStore.getState().syncOutbox).toHaveLength(0);
    });

    it("stops asking the old server once the server address changes while waiting", async () => {
      jest.useFakeTimers();
      try {
        await startApp(sessionWithLease(-60_000), () => proxyHtmlResponse(502));
        await act(async () => {
          await useMobileAppStore
            .getState()
            .updateSettings({ serverUrl: "https://other.example.com" });
        });
        await act(async () => {
          await jest.advanceTimersByTimeAsync(30_000);
          await flushAsyncWorkDeep();
        });
        expect(refreshCount()).toBe(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it("persists lightweight startup cache without secret metadata or terminal snapshots", async () => {
    await act(async () => {
      resetStore({
        secretMetadata: [
          {
            secretRef: "secret-1",
            label: "Stored SSH secret",
            hasPassword: true,
            hasManagedPrivateKey: false,
            hasPassphrase: false,
            hasCertificate: false,
            linkedHostCount: 1,
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        ],
        tailnets: [
          {
            id: "tailnet-secret",
            label: "Secret Tailnet",
            authKey: "tskey-must-not-enter-async-storage",
            createdAt: "2026-04-13T00:00:00.000Z",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        ],
        sessions: [
          {
            id: "session-1",
            sessionId: "session-1",
            hostId: "host-1",
            title: "Persisted Session",
            status: "closed",
            hasReceivedOutput: true,
            isRestorable: true,
            lastViewportSnapshot: "user@host:~$ prompt",
            lastEventAt: "2026-04-13T00:00:00.000Z",
            lastConnectedAt: "2026-04-13T00:00:00.000Z",
            lastDisconnectedAt: "2026-04-13T00:00:00.000Z",
            errorMessage: null,
          },
        ],
      });
      await flushAsyncWorkDeep();
    });

    const lastPersistCall = asyncStorageMock.setItem.mock.calls.at(-1);
    expect(lastPersistCall).toBeDefined();

    const persistedPayload = JSON.parse(lastPersistCall?.[1] as string) as {
      state: {
        secretMetadata?: unknown;
        tailnets?: unknown;
        sessions: Array<{ lastViewportSnapshot: string }>;
      };
    };

    expect(persistedPayload.state.secretMetadata).toBeUndefined();
    expect(persistedPayload.state.tailnets).toBeUndefined();
    expect(lastPersistCall?.[1]).not.toContain(
      "tskey-must-not-enter-async-storage",
    );
    expect(persistedPayload.state.sessions[0]?.lastViewportSnapshot).toBe("");
  });

  it("hydrates groups from sync payloads and keeps them sorted by path", async () => {
    const keyBase64 = Buffer.from(
      "12345678901234567890123456789012",
      "utf8",
    ).toString("base64");
    const session = createAuthSession({
      vaultBootstrap: {
        keyBase64,
      },
    });
    const groups: GroupRecord[] = [
      {
        id: "group-nas",
        path: "Servers/NAS",
        name: "NAS",
        createdAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
      {
        id: "group-servers",
        path: "Servers",
        name: "Servers",
        createdAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
    ];
    const host: SshHostRecord = {
      id: "host-nas",
      kind: "ssh",
      label: "NAS SSH",
      hostname: "nas.example.com",
      port: 22,
      username: "admin",
      authType: "password",
      secretRef: null,
      groupName: "Servers/NAS",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const payload: SyncPayloadV2 = {
      ...buildEmptySyncPayload(),
      groups: groups.map(group =>
        createEncryptedRecord(group.id, group, keyBase64),
      ),
      hosts: [createEncryptedRecord(host.id, host, keyBase64)],
    };

    fetchMock.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/info") {
        return createJsonResponse({
          serverVersion: "test",
          capabilities: {
            sync: {
              awsProfiles: true,
            },
            sessions: {
              awsSsm: true,
            },
          },
        });
      }
      if (path === "/sync") {
        return createJsonResponse(payload);
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(session),
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });

    const state = useMobileAppStore.getState();
    expect(state.groups.map(group => group.path)).toEqual([
      "Servers",
      "Servers/NAS",
    ]);
    expect(state.hosts[0]?.groupName).toBe("Servers/NAS");
    expect(state.syncStatus.status).toBe("ready");
  });

  it("hydrates RDP and VNC hosts from sync payloads", async () => {
    const keyBase64 = Buffer.from(
      "12345678901234567890123456789012",
      "utf8",
    ).toString("base64");
    const session = createAuthSession({
      vaultBootstrap: { keyBase64 },
    });
    const remoteHosts: Array<RdpHostRecord | VncHostRecord> = [
      {
        id: "host-rdp-1",
        kind: "rdp",
        label: "Office Windows",
        hostname: "windows.internal",
        port: 3389,
        secretRef: "secret-rdp-1",
        groupName: null,
        createdAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
      {
        id: "host-vnc-1",
        kind: "vnc",
        label: "Lab Console",
        hostname: "console.internal",
        port: 5900,
        secretRef: "secret-vnc-1",
        groupName: null,
        createdAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
    ];
    const payload: SyncPayloadV2 = {
      ...buildEmptySyncPayload(),
      hosts: remoteHosts.map(host =>
        createEncryptedRecord(host.id, host, keyBase64),
      ),
    };
    // 옛 앱이 모르는 호스트 종류다 — 올릴 때 데이터 수준을 높여 단다.
    expect(resolveMobileSyncDataFloor(remoteHosts)).toBe(1);

    fetchMock.mockImplementation(async input => {
      const requestPath = new URL(String(input)).pathname;
      if (requestPath === "/api/info") {
        return createJsonResponse({
          serverVersion: "test",
          capabilities: {
            sync: { awsProfiles: true },
            sessions: { awsSsm: true },
          },
        });
      }
      if (requestPath === "/sync") {
        return createJsonResponse(payload);
      }
      throw new Error(`unexpected fetch path: ${requestPath}`);
    });

    await act(async () => {
      resetStore({ auth: createAuthenticatedState(session) });
    });

    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });

    expect(
      useMobileAppStore.getState().hosts.map(host => [host.kind, host.label]),
    ).toEqual([
      ["vnc", "Lab Console"],
      ["rdp", "Office Windows"],
    ]);
  });

  it("hydrates AWS profiles and aws-ec2 hosts from sync payloads", async () => {
    const keyBase64 = Buffer.from(
      "12345678901234567890123456789012",
      "utf8",
    ).toString("base64");
    const session = createAuthSession({
      vaultBootstrap: {
        keyBase64,
      },
    });
    const awsHost: AwsEc2HostRecord = {
      id: "host-aws-1",
      kind: "aws-ec2",
      label: "Production EC2",
      awsProfileId: "profile-prod",
      awsProfileName: "prod",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-0123456789",
      awsInstanceName: "prod-web-1",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const awsProfile: ManagedAwsProfilePayload = {
      id: "profile-prod",
      name: "prod",
      kind: "static",
      region: "ap-northeast-2",
      accessKeyId: "AKIAPROD",
      secretAccessKey: "prod-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const payload: SyncPayloadV2 = {
      ...buildEmptySyncPayload(),
      hosts: [createEncryptedRecord(awsHost.id, awsHost, keyBase64)],
      awsProfiles: [
        createEncryptedRecord(awsProfile.id, awsProfile, keyBase64),
      ],
    };

    fetchMock.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/info") {
        return createJsonResponse({
          serverVersion: "test",
          capabilities: {
            sync: {
              awsProfiles: true,
            },
            sessions: {
              awsSsm: true,
            },
          },
        });
      }
      if (path === "/sync") {
        return createJsonResponse(payload);
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(session),
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });

    const state = useMobileAppStore.getState();
    expect(state.hosts).toHaveLength(1);
    expect(state.hosts[0]?.kind).toBe("aws-ec2");
    expect(state.awsProfiles).toHaveLength(1);
    expect(state.awsProfiles[0]?.name).toBe("prod");
    expect(state.syncStatus.awsProfilesServerSupport).toBe("supported");
    expect(state.syncStatus.awsSsmServerSupport).toBe("supported");
  });

  it("hydrates Tailnet settings into Keychain and the account-scoped native runtime", async () => {
    const keyBase64 = Buffer.from(
      "12345678901234567890123456789012",
      "utf8",
    ).toString("base64");
    const session = createAuthSession({
      vaultBootstrap: { keyBase64 },
    });
    const tailnet: TailnetPayload = {
      id: "tailnet-corp",
      label: "Corp",
      controlUrl: " https://control.example.com ",
      authKey: " tskey-secret ",
      ephemeral: true,
      hasAuthKey: true,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const payload: SyncPayloadV2 = {
      ...buildEmptySyncPayload(),
      tailnets: [createEncryptedRecord(tailnet.id, tailnet, keyBase64)],
    };

    fetchMock.mockImplementation(async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/info") {
        return createJsonResponse({
          serverVersion: "test",
          capabilities: {
            sync: { awsProfiles: true },
            sessions: { awsSsm: true },
          },
        });
      }
      if (path === "/sync") {
        return createJsonResponse(payload, 200, '"12"');
      }
      throw new Error(`unexpected fetch path: ${path}`);
    });

    await act(async () => {
      resetStore({ auth: createAuthenticatedState(session) });
      await useMobileAppStore.getState().syncNow();
    });

    expect(useMobileAppStore.getState().tailnets).toEqual([tailnet]);
    expect(keychainMock.setGenericPassword).toHaveBeenCalledWith(
      "dolgate",
      JSON.stringify([tailnet]),
      expect.objectContaining({ service: "dolgate.mobile.managed-tailnets" }),
    );
    expect(engineNative.configureTailnets).toHaveBeenCalledWith(
      "https://ssh.doldolma.com\nuser-1",
      JSON.stringify({
        configs: [
          {
            id: "tailnet-corp",
            controlUrl: "https://control.example.com",
            authKey: "tskey-secret",
            ephemeral: false,
          },
        ],
      }),
    );

    const appStateListener = (AppState.addEventListener as jest.Mock).mock
      .calls[0]?.[1] as ((state: string) => void) | undefined;
    expect(appStateListener).toBeDefined();
    appStateListener?.("background");
    expect(engineNative.cancelTailnet).not.toHaveBeenCalled();
    expect(engineNative.closeTailnets).not.toHaveBeenCalled();
  });

  it("reconnects an existing live host tab instead of only focusing stale state", async () => {
    const host: SshHostRecord = {
      id: "host-synology",
      kind: "ssh",
      label: "Synology",
      hostname: "doldolma.com",
      port: 2788,
      username: "doyoung",
      authType: "password",
      secretRef: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const session: MobileSessionRecord = {
      id: "session-synology",
      sessionId: "session-synology",
      hostId: host.id,
      title: host.label,
      status: "connected",
      hasReceivedOutput: true,
      isRestorable: true,
      lastViewportSnapshot: "prompt",
      lastEventAt: "2026-04-13T00:00:00.000Z",
      lastConnectedAt: "2026-04-13T00:00:00.000Z",
      lastDisconnectedAt: null,
      errorMessage: null,
    };
    const resumeSession = jest.fn(async () => session.id);
    const originalResumeSession = useMobileAppStore.getState().resumeSession;

    try {
      await act(async () => {
        resetStore({
          hosts: [host],
          sessions: [session],
        });
        useMobileAppStore.setState({
          resumeSession,
        });
      });

      let connectedSessionId: string | null = null;
      await act(async () => {
        connectedSessionId = await useMobileAppStore
          .getState()
          .connectToHost(host.id);
      });

      expect(connectedSessionId).toBe(session.id);
      expect(resumeSession).toHaveBeenCalledWith(session.id);
      expect(useMobileAppStore.getState().activeSessionTabId).toBe(session.id);
    } finally {
      useMobileAppStore.setState({
        resumeSession: originalResumeSession,
      });
    }
  });

  // 서버 능력 게이트는 **서버 프록시를 켠 호스트에만** 적용된다. 직접 붙는 호스트는 서버가 SSM 을
  // 못 해도 상관없다 — 기기가 직접 AWS 를 부른다.
  it("blocks AWS host connections when the server reports SSM support is unavailable", async () => {
    const awsHost: AwsEc2HostRecord = {
      id: "host-aws-1",
      kind: "aws-ec2",
      label: "Production EC2",
      awsSsmServerProxyEnabled: true,
      awsProfileId: "profile-prod",
      awsProfileName: "prod",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-0123456789",
      awsInstanceName: "prod-web-1",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const awsProfile: ManagedAwsProfilePayload = {
      id: "profile-prod",
      name: "prod",
      kind: "static",
      region: "ap-northeast-2",
      accessKeyId: "AKIAPROD",
      secretAccessKey: "prod-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [awsHost],
        awsProfiles: [awsProfile],
        syncStatus: {
          ...createDefaultSyncStatus(),
          awsProfilesServerSupport: "supported",
          awsSsmServerSupport: "unsupported",
        },
      });
    });

    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(awsHost.id);
      await flushAsyncWork();
    });

    expect(sessionId).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    const session = useMobileAppStore
      .getState()
      .sessions.find(item => item.id === sessionId);
    expect(session?.connectionKind).toBe("aws-ssm");
    expect(session?.status).toBe("error");
    expect(session?.errorMessage).toContain("지원하지 않습니다");
  });

  // **서버 프록시를 끈 호스트는 기기에서 직접 붙는다.** 서버가 SSM 을 못 한다고 해도 막지 않고,
  // 자격증명을 서버로 보내지도 않는다.
  it("connects AWS hosts directly when the server proxy is off", async () => {
    const awsHost: AwsEc2HostRecord = {
      id: "host-aws-direct",
      kind: "aws-ec2",
      label: "Direct EC2",
      awsProfileId: "profile-prod",
      awsProfileName: "prod",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-direct",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const awsProfile: ManagedAwsProfilePayload = {
      id: "profile-prod",
      name: "prod",
      kind: "static",
      region: "ap-northeast-2",
      accessKeyId: "AKIAPROD",
      secretAccessKey: "prod-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    // SSM 셸 시작이 실패하는 상황으로 둔다. 그 오류 문구가 세션에 그대로 오면 게이트를 지나
    // 직접 경로가 돌았다는 뜻이다(서버 능력은 unsupported 로 두었다).
    mockSsmDirect.startSsmShellSession.mockRejectedValueOnce(
      new Error("ssm:StartSession 권한이 없습니다"),
    );

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [awsHost],
        awsProfiles: [awsProfile],
        syncStatus: {
          ...createDefaultSyncStatus(),
          awsProfilesServerSupport: "supported",
          // 서버가 못 한다고 해도 직접 경로는 막히지 않아야 한다.
          awsSsmServerSupport: "unsupported",
        },
      });
    });

    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(awsHost.id);
      await flushAsyncWork();
    });
    expect(sessionId).not.toBeNull();

    const session = useMobileAppStore
      .getState()
      .sessions.find(item => item.id === sessionId);
    expect(session?.status).toBe("error");
    expect(session?.errorMessage).toContain("ssm:StartSession");
    // 자격증명이 서버로 나가지 않는다 — 직접 경로는 우리 서버에 아무것도 보내지 않는다.
    expect(mockSsmDirect.startSsmShellSession).toHaveBeenCalledTimes(1);
    // 붙기 전에 관리 대상인지 확인한다(데스크톱과 같은 순서).
    expect(mockSsmDirect.assertSsmManagedInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        region: "ap-northeast-2",
        instanceId: "i-direct",
      }),
    );
  });

  // 에이전트가 죽은 인스턴스에 두 경로를 다 시도해 보고 나서 "세션을 시작하지 못했습니다" 로
  // 끝나면 무엇을 고쳐야 하는지 알 수 없다. 먼저 확인해서 원인을 말하고 멈춘다.
  it("stops before connecting when the instance is not SSM managed", async () => {
    const awsHost: AwsEc2HostRecord = {
      id: "host-aws-unmanaged",
      kind: "aws-ec2",
      label: "Unmanaged EC2",
      awsProfileId: "profile-prod",
      awsProfileName: "prod",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-unmanaged",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const awsProfile: ManagedAwsProfilePayload = {
      id: "profile-prod",
      name: "prod",
      kind: "static",
      region: "ap-northeast-2",
      accessKeyId: "AKIAPROD",
      secretAccessKey: "prod-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    mockSsmDirect.assertSsmManagedInstance.mockRejectedValueOnce(
      new Error("이 인스턴스가 SSM 관리 대상으로 확인되지 않습니다."),
    );

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [awsHost],
        awsProfiles: [awsProfile],
        syncStatus: {
          ...createDefaultSyncStatus(),
          awsProfilesServerSupport: "supported",
          awsSsmServerSupport: "unsupported",
        },
      });
    });

    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(awsHost.id);
      await flushAsyncWork();
    });

    const session = useMobileAppStore
      .getState()
      .sessions.find(item => item.id === sessionId);
    expect(session?.status).toBe("error");
    expect(session?.errorMessage).toContain("SSM 관리 대상");
    expect(mockSsmDirect.startSsmShellSession).not.toHaveBeenCalled();
    expect(mockSsmDirect.pushEc2InstanceConnectKey).not.toHaveBeenCalled();
  });

  // **SSM 셸 세션에도 타이핑이 들어가야 한다.** 이 경로에는 SSH 연결이 없어서(셸만 있다)
  // writeToSession 이 셸로 바로 보내는지가 유일한 확인 지점이다 — 실기기에서 "프롬프트는
  // 뜨는데 입력이 안 되는" 증상이 여기서 갈린다.
  it("types into a directly opened SSM shell", async () => {
    const awsHost: AwsEc2HostRecord = {
      id: "host-aws-windows",
      kind: "aws-ec2",
      label: "Windows EC2",
      awsProfileId: "profile-prod",
      awsProfileName: "prod",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-windows",
      // 윈도우 인스턴스는 SSH 를 건너뛰고 바로 SSM 셸로 간다.
      awsPlatform: "windows",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const awsProfile: ManagedAwsProfilePayload = {
      id: "profile-prod",
      name: "prod",
      kind: "static",
      region: "ap-northeast-2",
      accessKeyId: "AKIAPROD",
      secretAccessKey: "prod-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    mockSsmDirect.startSsmShellSession.mockResolvedValueOnce({
      sessionId: "ssm-session-1",
      streamUrl: "wss://ssm.example/stream",
      tokenValue: "token-1",
    });

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [awsHost],
        awsProfiles: [awsProfile],
        syncStatus: {
          ...createDefaultSyncStatus(),
          awsProfilesServerSupport: "supported",
          awsSsmServerSupport: "unsupported",
        },
      });
    });

    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(awsHost.id);
      await flushAsyncWork();
    });

    const session = useMobileAppStore
      .getState()
      .sessions.find(item => item.id === sessionId);
    expect(session?.status).toBe("connected");
    expect(engineNative.startAwsSsmShell).toHaveBeenCalledTimes(1);

    engineNative.sendData.mockClear();
    await act(async () => {
      await useMobileAppStore
        .getState()
        .writeToSession(String(sessionId), "whoami\r");
    });

    expect(engineNative.sendData).toHaveBeenCalledWith(
      "test-ssm-shell",
      Buffer.from("whoami\r", "utf8").toString("base64"),
    );
  });

  // **서버 프록시 세션에도 타이핑이 들어가야 한다.** 이 경로는 소켓으로 input 메시지를 보내는데,
  // 여태 테스트가 없어서 "붙기는 하는데 입력이 안 되는" 상태를 아무도 못 잡았다.
  it("types into a server-proxied SSM session", async () => {
    const awsHost: AwsEc2HostRecord = {
      id: "host-aws-proxy",
      kind: "aws-ec2",
      label: "Proxied EC2",
      awsSsmServerProxyEnabled: true,
      awsProfileId: "profile-prod",
      awsProfileName: "prod",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-proxy",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const awsProfile: ManagedAwsProfilePayload = {
      id: "profile-prod",
      name: "prod",
      kind: "static",
      region: "ap-northeast-2",
      accessKeyId: "AKIAPROD",
      secretAccessKey: "prod-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    FakeWebSocket.instances = [];
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;

    try {
      await act(async () => {
        resetStore({
          auth: createAuthenticatedState(),
          hosts: [awsHost],
          awsProfiles: [awsProfile],
          syncStatus: {
            ...createDefaultSyncStatus(),
            awsProfilesServerSupport: "supported",
            awsSsmServerSupport: "supported",
          },
        });
      });

      let sessionId: string | null = null;
      await act(async () => {
        sessionId = await useMobileAppStore.getState().connectToHost(awsHost.id);
        await flushAsyncWork();
      });

      const socket = FakeWebSocket.instances[0];
      expect(socket).toBeDefined();

      await act(async () => {
        socket.acceptConnection();
        await flushAsyncWork();
      });
      expect(socket.lastSent()?.type).toBe("start");

      await act(async () => {
        socket.deliver({ type: "ready" });
        await flushAsyncWork();
      });
      const session = useMobileAppStore
        .getState()
        .sessions.find(item => item.id === sessionId);
      expect(session?.status).toBe("connected");

      await act(async () => {
        await useMobileAppStore
          .getState()
          .writeToSession(String(sessionId), "whoami\r");
      });

      expect(socket.lastSent()).toEqual({
        type: "input",
        dataBase64: Buffer.from("whoami\r", "utf8").toString("base64"),
      });
    } finally {
      (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
    }
  });

  it("connects private key SSH hosts with passphrase-backed saved credentials", async () => {
    const host: SshHostRecord = {
      id: "host-key",
      kind: "ssh",
      label: "Key SSH",
      hostname: "host.example.com",
      port: 22,
      username: "deploy",
      authType: "privateKey",
      secretRef: "secret-key",
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const secret: LoadedManagedSecretPayload = {
      secretRef: "secret-key",
      label: "Key SSH credentials",
      privateKeyPem: "PRIVATE KEY",
      passphrase: "key-passphrase",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    const knownHost = await trustedHostKey(host.hostname, host.port);

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [knownHost],
        secretsByRef: {
          [secret.secretRef]: secret,
        },
      });
    });

    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    expect(sessionId).not.toBeNull();
    expect(engineNative.inspectPrivateKey).toHaveBeenCalledWith(
      "PRIVATE KEY",
      "key-passphrase",
    );
    expect(lastConnectRequest()).toEqual(
      expect.objectContaining({
        host: host.hostname,
        port: host.port,
        username: host.username,
        authType: "privateKey",
        privateKeyPem: "PRIVATE KEY",
        passphrase: "key-passphrase",
      }),
    );
    expect(engineNative.startShell).toHaveBeenCalledTimes(1);
  });

  // 데스크톱에서 agent 인증으로 설정한 호스트. 모바일에는 ssh-agent 가 없어 연결할 수 없다.
  // 예전에는 "이 인증 방식은 지원하지 않습니다"만 떠서 무엇을 바꿔야 하는지 알 수 없었다.
  it("explains why an ssh-agent host cannot connect from mobile", async () => {
    const host: SshHostRecord = {
      id: "host-agent",
      kind: "ssh",
      label: "Agent SSH",
      hostname: "agent.example.com",
      port: 22,
      username: "deploy",
      authType: "agent",
      secretRef: null,
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const knownHost = await trustedHostKey(host.hostname, host.port);

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [knownHost],
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    const session = useMobileAppStore
      .getState()
      .sessions.find(entry => entry.hostId === host.id);
    expect(session?.status).toBe("error");
    expect(session?.errorMessage).toContain("SSH Agent");
    // 무엇을 바꿔야 하는지까지 말해 준다 — "지원하지 않습니다"만으로는 알 수 없다.
    expect(session?.errorMessage).toContain("데스크톱");
    expect(engineNative.connect).not.toHaveBeenCalled();
  });

  // Probing costs a whole extra TCP connection and key exchange, so a host that
  // was approved once must not pay for it again.
  // xterm 이 화면에 맞춰 다시 fit 해도 원격은 접속 순간의 크기에 갇혀 있었다 — 화면을 채우는
  // 프로그램(htop·vim)이 옛 행/열로 그려서 큰 화면의 절반이 비었다. 크기 보고가 오면 살아 있는
  // 셸에도 알려야 한다.
  it("tells live shells about a new terminal grid", async () => {
    const host: SshHostRecord = {
      id: "host-grid",
      kind: "ssh",
      label: "Grid host",
      hostname: "grid.example.com",
      port: 22,
      username: "ubuntu",
      authType: "password",
      secretRef: "secret-grid",
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [],
        secretsByRef: {
          "secret-grid": {
            secretRef: "secret-grid",
            label: "Grid host credentials",
            password: "pw",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        },
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });
    engineNative.resize.mockClear();

    await act(async () => {
      useMobileAppStore.getState().reportTerminalGrid({ cols: 52, rows: 47 });
      await flushAsyncWork();
    });

    expect(engineNative.resize).toHaveBeenCalledWith(
      expect.any(String),
      47,
      52,
    );
  });

  // 같은 크기가 다시 보고되는 일이 잦다(리마운트·재구독). 그때마다 원격에 알리면 화면을
  // 채우는 프로그램이 매번 다시 그린다.
  it("does not tell shells about an unchanged grid", async () => {
    const host: SshHostRecord = {
      id: "host-grid2",
      kind: "ssh",
      label: "Grid host 2",
      hostname: "grid2.example.com",
      port: 22,
      username: "ubuntu",
      authType: "password",
      secretRef: "secret-grid2",
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [],
        secretsByRef: {
          "secret-grid2": {
            secretRef: "secret-grid2",
            label: "Grid host 2 credentials",
            password: "pw",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        },
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    await act(async () => {
      useMobileAppStore.getState().reportTerminalGrid({ cols: 40, rows: 30 });
      await flushAsyncWork();
    });
    engineNative.resize.mockClear();

    await act(async () => {
      useMobileAppStore.getState().reportTerminalGrid({ cols: 40, rows: 30 });
      await flushAsyncWork();
    });

    expect(engineNative.resize).not.toHaveBeenCalled();
  });

  it("connects without probing when the host key is already on file", async () => {
    const host: SshHostRecord = {
      id: "host-known",
      kind: "ssh",
      label: "Known SSH",
      hostname: "host.example.com",
      port: 22,
      username: "deploy",
      authType: "password",
      secretRef: "secret-known",
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const secret: LoadedManagedSecretPayload = {
      secretRef: "secret-known",
      label: "Known SSH credentials",
      password: "super-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const knownHost = await trustedHostKey(host.hostname, host.port);

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [knownHost],
        secretsByRef: { [secret.secretRef]: secret },
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    expect(engineNative.probeHostKey).not.toHaveBeenCalled();
    expect(engineNative.startTailnet).not.toHaveBeenCalled();
    expect(engineNative.connect).toHaveBeenCalledTimes(1);
    // The key on file is what the connect is checked against.
    expect(lastConnectRequest().trustedHostKeysBase64).toEqual([
      knownHost.publicKeyBase64,
    ]);
    expect(useMobileAppStore.getState().pendingServerKeyPrompt).toBeNull();
  });

  it("routes SSH through its synced Tailnet and only trusts keys from that scope", async () => {
    const host: SshHostRecord = {
      id: "host-tailnet",
      kind: "ssh",
      label: "Tailnet SSH",
      tailnetId: "corp",
      hostname: "shared-name",
      port: 22,
      username: "deploy",
      authType: "password",
      secretRef: "secret-tailnet",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const secret: LoadedManagedSecretPayload = {
      secretRef: "secret-tailnet",
      label: "Tailnet SSH credentials",
      password: "super-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const scopedKey = await trustedHostKey(host.hostname, host.port, "corp");
    const directKey: KnownHostRecord = {
      ...scopedKey,
      id: "known-host-direct",
      tailnetId: undefined,
      publicKeyBase64: "DIRECT-NETWORK-KEY",
    };
    const tailnet: TailnetPayload = {
      id: "corp",
      label: "Corp",
      tailnetName: "example.com",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        tailnets: [tailnet],
        knownHosts: [directKey, scopedKey],
        secretsByRef: { [secret.secretRef]: secret },
      });
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    expect(engineNative.probeHostKey).not.toHaveBeenCalled();
    expect(engineNative.startTailnet).toHaveBeenCalledTimes(1);
    expect(engineNative.startTailnet.mock.invocationCallOrder[0]).toBeLessThan(
      engineNative.connect.mock.invocationCallOrder[0],
    );
    expect(lastConnectRequest()).toEqual(
      expect.objectContaining({
        tailnetId: "corp",
        tailnetName: "example.com",
        trustedHostKeysBase64: [scopedKey.publicKeyBase64],
      }),
    );
  });

  it("opens Tailnet authorization and continues the SSH connection after it becomes ready", async () => {
    const { host, secret } =
      await createPasswordSshFixture("host-tailnet-auth");
    host.tailnetId = "corp";
    const knownHost = await trustedHostKey(host.hostname, host.port, "corp");
    const tailnet: TailnetPayload = {
      id: "corp",
      label: "Corp",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    await configureSyncedTailnets({
      serverUrl: "https://sync.example.com",
      userId: "user-1",
      tailnets: [tailnet],
    });
    let finishTailnet: (() => void) | undefined;
    engineNative.startTailnet.mockImplementationOnce(
      requestId =>
        new Promise<void>(resolve => {
          finishTailnet = resolve;
          DeviceEventEmitter.emit("GoSshEngine:tailnet", {
            eventJson: JSON.stringify({
              type: "tailnetStatus",
              requestId,
              payload: {
                id: "corp",
                state: "needsAuth",
                authUrl: "https://login.tailscale.com/a/mobile",
              },
            }),
          });
        }),
    );

    let sessionId: string | null = null;
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        tailnets: [tailnet],
        knownHosts: [knownHost],
        secretsByRef: { [secret.secretRef]: secret },
      });
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });

    expect(inAppBrowserNative.openBrowser).toHaveBeenCalledWith(
      "https://login.tailscale.com/a/mobile",
    );
    expect(Linking.openURL).not.toHaveBeenCalled();
    expect(
      useMobileAppStore
        .getState()
        .sessions.find(session => session.id === sessionId)
        ?.connectionStatusMessage,
    ).toContain("브라우저");
    expect(engineNative.connect).not.toHaveBeenCalled();

    await act(async () => {
      finishTailnet?.();
      await flushAsyncWorkDeep();
    });

    const session = useMobileAppStore
      .getState()
      .sessions.find(record => record.id === sessionId);
    expect(engineNative.connect).toHaveBeenCalledTimes(1);
    expect(session?.status).toBe("connected");
    expect(session?.connectionStatusMessage).toBeNull();
    expect(inAppBrowserNative.closeBrowser).not.toHaveBeenCalled();
  });

  // auth key 로 붙는 tailnet 에는 로그인 링크가 오지 않는다. 거부되면 코어가 노드를 내리면서 마지막 상태에 이유를 실어
  // 보낸다 — 상태가 stopped 라고 그냥 실패로 말하면 키를 고쳐야 한다는 것을 알 수 없다.
  //
  // 팀 네트워크는 키가 공유되지 않아 이 폰의 브라우저로 로그인한다. 없는 키를 새로 넣으라고 하면 안 된다.
  it.each([
    {
      login: "auth key",
      authKey: "tskey-auth-wrong",
      waiting: "Tailscale 인증키를 확인하는 중입니다.",
      rejected:
        "Tailscale 인증키가 거부됐습니다. 데스크톱의 설정 → Tailscale에서 새 키를 넣어 주세요.",
    },
    {
      login: "browser",
      authKey: undefined,
      waiting: "Tailnet 인증을 준비하는 중입니다.",
      rejected: "Tailscale 로그인이 거부됐습니다. 다시 연결해 주세요.",
    },
  ])("reports what it waits for and then the rejection ($login)", async ({
    authKey,
    waiting,
    rejected,
  }) => {
    const { host, secret } = await createPasswordSshFixture(
      "host-tailnet-auth-key",
    );
    host.tailnetId = "corp";
    const tailnet: TailnetPayload = {
      id: "corp",
      label: "Corp",
      ...(authKey ? { authKey } : {}),
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    await configureSyncedTailnets({
      serverUrl: "https://sync.example.com",
      userId: "user-1",
      tailnets: [tailnet],
    });

    const loginError = "invalid key: API key does not exist";
    let refuse: (() => void) | undefined;
    let endAttempt: (() => void) | undefined;
    engineNative.startTailnet.mockImplementationOnce(
      requestId =>
        new Promise<void>((_resolve, reject) => {
          const emit = (payload: Record<string, unknown>) =>
            DeviceEventEmitter.emit("GoSshEngine:tailnet", {
              eventJson: JSON.stringify({
                type: "tailnetStatus",
                requestId,
                // 코어는 키를 쓸 때만 이 표시를 싣는다.
                payload: {
                  id: "corp",
                  ...(authKey ? { usesAuthKey: true } : {}),
                  ...payload,
                },
              }),
            });
          emit({ state: "needsAuth" });
          refuse = () =>
            emit({ state: "stopped", error: loginError, loginError });
          endAttempt = () => reject(new Error(loginError));
        }),
    );

    let sessionId: string | null = null;
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        tailnets: [tailnet],
        knownHosts: [await trustedHostKey(host.hostname, host.port, "corp")],
        secretsByRef: { [secret.secretRef]: secret },
      });
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });
    const session = () =>
      useMobileAppStore
        .getState()
        .sessions.find(record => record.id === sessionId);
    expect(session()?.connectionStatusMessage).toBe(waiting);
    expect(inAppBrowserNative.openBrowser).not.toHaveBeenCalled();

    await act(async () => {
      refuse?.();
      await flushAsyncWorkDeep();
    });
    expect(session()?.connectionStatusMessage).toBe(rejected);

    await act(async () => {
      endAttempt?.();
      await flushAsyncWorkDeep();
    });
    expect(engineNative.connect).not.toHaveBeenCalled();
    expect(session()?.status).toBe("error");
    expect(session()?.errorMessage).toBe(rejected);
  });

  it("cancels Tailnet preparation when its SSH tab is closed", async () => {
    const { host, secret } = await createPasswordSshFixture(
      "host-tailnet-cancel",
    );
    host.tailnetId = "corp";
    const knownHost = await trustedHostKey(host.hostname, host.port, "corp");
    const tailnet: TailnetPayload = {
      id: "corp",
      label: "Corp",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    let finishTailnet: (() => void) | undefined;
    engineNative.startTailnet.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishTailnet = resolve;
        }),
    );
    engineNative.cancelTailnet.mockImplementationOnce(async () => {
      finishTailnet?.();
    });

    let sessionId: string | null = null;
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        tailnets: [tailnet],
        knownHosts: [knownHost],
        secretsByRef: { [secret.secretRef]: secret },
      });
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });
    expect(sessionId).not.toBeNull();
    expect(engineNative.startTailnet).toHaveBeenCalledTimes(1);

    await act(async () => {
      await useMobileAppStore.getState().disconnectSession(sessionId as string);
      await flushAsyncWorkDeep();
    });

    expect(engineNative.cancelTailnet).toHaveBeenCalledWith(
      expect.stringContaining("mobile-terminal-"),
      "corp",
    );
    expect(engineNative.connect).not.toHaveBeenCalled();
    expect(
      useMobileAppStore
        .getState()
        .sessions.find(record => record.id === sessionId)?.status,
    ).toBe("closed");
  });

  it("keeps a second Tailnet authorization from replacing the active browser", async () => {
    const firstFixture = await createPasswordSshFixture("host-tailnet-first");
    const secondFixture = await createPasswordSshFixture("host-tailnet-second");
    firstFixture.host.tailnetId = "corp";
    secondFixture.host.tailnetId = "personal";
    const tailnets: TailnetPayload[] = [
      {
        id: "corp",
        label: "Corp",
        createdAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
      {
        id: "personal",
        label: "Personal",
        createdAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
    ];
    const finishes = new Map<string, () => void>();
    engineNative.startTailnet.mockImplementation(
      (requestId: string, payloadJson: string) =>
        new Promise<void>(resolve => {
          finishes.set(requestId, resolve);
          const payload = JSON.parse(payloadJson) as {
            config: { id: string };
          };
          DeviceEventEmitter.emit("GoSshEngine:tailnet", {
            eventJson: JSON.stringify({
              type: "tailnetStatus",
              requestId,
              payload: {
                id: payload.config.id,
                state: "needsAuth",
                authUrl: `https://login.tailscale.com/a/${payload.config.id}`,
              },
            }),
          });
        }),
    );
    engineNative.cancelTailnet.mockImplementation(async requestId => {
      finishes.get(requestId)?.();
    });

    let firstSessionId: string | null = null;
    let secondSessionId: string | null = null;
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [firstFixture.host, secondFixture.host],
        tailnets,
        secretsByRef: {
          [firstFixture.secret.secretRef]: firstFixture.secret,
          [secondFixture.secret.secretRef]: secondFixture.secret,
        },
      });
      firstSessionId = await useMobileAppStore
        .getState()
        .connectToHost(firstFixture.host.id);
      await flushAsyncWorkDeep();
      secondSessionId = await useMobileAppStore
        .getState()
        .connectToHost(secondFixture.host.id);
      await flushAsyncWorkDeep();
    });

    expect(inAppBrowserNative.openBrowser).toHaveBeenCalledTimes(1);
    expect(inAppBrowserNative.openBrowser).toHaveBeenCalledWith(
      "https://login.tailscale.com/a/corp",
    );
    expect(
      useMobileAppStore
        .getState()
        .sessions.find(record => record.id === secondSessionId)?.errorMessage,
    ).toContain("다른 Tailnet 인증");

    await act(async () => {
      await useMobileAppStore
        .getState()
        .disconnectSession(firstSessionId as string);
      await flushAsyncWorkDeep();
    });
  });

  it("does not open SSH with a stale Tailnet route after synced settings change", async () => {
    const { host, secret } = await createPasswordSshFixture(
      "host-tailnet-generation",
    );
    host.tailnetId = "corp";
    const knownHost = await trustedHostKey(host.hostname, host.port, "corp");
    const original: TailnetPayload = {
      id: "corp",
      label: "Corp",
      authKey: "old-key",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const changed: TailnetPayload = {
      ...original,
      authKey: "new-key",
      updatedAt: "2026-04-14T00:00:00.000Z",
    };

    await configureSyncedTailnets({
      serverUrl: "https://sync.example.com",
      userId: "user-1",
      tailnets: [original],
    });
    let finishTailnet: (() => void) | undefined;
    engineNative.startTailnet.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishTailnet = resolve;
        }),
    );
    engineNative.cancelTailnet.mockImplementationOnce(async () => {
      finishTailnet?.();
    });

    let sessionId: string | null = null;
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        tailnets: [original],
        knownHosts: [knownHost],
        secretsByRef: { [secret.secretRef]: secret },
      });
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });

    await act(async () => {
      // Model the narrow sync window: the runtime has received the new
      // generation, but Zustand has not committed the decoded snapshot yet.
      await configureSyncedTailnets({
        serverUrl: "https://sync.example.com",
        userId: "user-1",
        tailnets: [changed],
      });
      await flushAsyncWorkDeep();
    });

    expect(engineNative.cancelTailnet).toHaveBeenCalledWith(
      expect.stringContaining("mobile-terminal-"),
      "corp",
    );
    expect(engineNative.connect).not.toHaveBeenCalled();
    expect(
      useMobileAppStore
        .getState()
        .sessions.find(record => record.id === sessionId)?.errorMessage,
    ).toContain("변경");
  });

  it("normalizes a Tailnet administrator approval timeout", async () => {
    const { host, secret } = await createPasswordSshFixture(
      "host-tailnet-approval",
    );
    host.tailnetId = "corp";
    const knownHost = await trustedHostKey(host.hostname, host.port, "corp");
    const tailnet: TailnetPayload = {
      id: "corp",
      label: "Corp",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    await configureSyncedTailnets({
      serverUrl: "https://sync.example.com",
      userId: "user-1",
      tailnets: [tailnet],
    });
    engineNative.startTailnet.mockImplementationOnce(async requestId => {
      DeviceEventEmitter.emit("GoSshEngine:tailnet", {
        eventJson: JSON.stringify({
          type: "tailnetStatus",
          requestId,
          payload: { id: "corp", state: "needsApproval" },
        }),
      });
      throw new Error("native timeout detail");
    });

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        tailnets: [tailnet],
        knownHosts: [knownHost],
        secretsByRef: { [secret.secretRef]: secret },
      });
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });

    const session = useMobileAppStore.getState().sessions[0];
    expect(engineNative.connect).not.toHaveBeenCalled();
    expect(session?.status).toBe("error");
    expect(session?.errorMessage).toContain("관리자");
    expect(session?.errorMessage).not.toContain("native timeout detail");
  });

  it("refuses a Tailnet host when its synced network configuration is missing", async () => {
    const { host, secret } = await createPasswordSshFixture(
      "host-missing-tailnet",
    );
    host.tailnetId = "deleted-tailnet";

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        tailnets: [],
        secretsByRef: { [secret.secretRef]: secret },
      });
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    expect(engineNative.probeHostKey).not.toHaveBeenCalled();
    expect(engineNative.connect).not.toHaveBeenCalled();
    expect(useMobileAppStore.getState().sessions[0]?.errorMessage).toContain(
      "Tailnet",
    );
  });

  // The other side of that skip: nothing on file means the user still decides,
  // and no connection is opened until they do.
  // 모바일은 점프 체인을 아예 보내지 않았다 — 데스크톱에서 설정해 동기화해도 폰은 대상 주소로
  // 직접 붙었고, 베스천 경유만 가능한 호스트는 타임아웃으로 끝났다. 다단 TOFU·중간 홉 OTP 도
  // 이것이 없으면 성립하지 않는다.
  // tailnet 준비는 붙는 시간의 대부분이고, 사람이 브라우저에서 승인해야 하는 구간이 그 안에 있다.
  // 그 구간이 화면에 보이려면 연결 뷰가 준비 **전에** 서 있어야 한다 — 뒤에 세우면 그때까지 올라온
  // 상태가 버려지고 화면은 "노드 시작 중" 에 얼어붙는다(실기기에서 그렇게 보였다).
  it("shows the tailnet layer while the node is still coming up", async () => {
    const host: SshHostRecord = {
      id: "host-tailnet",
      kind: "ssh",
      label: "Tailnet host",
      hostname: "oracle1",
      port: 22,
      username: "ubuntu",
      authType: "password",
      secretRef: "secret-tailnet",
      privateKeyPath: null,
      certificatePath: null,
      tailnetId: "tailnet-1",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    } as SshHostRecord;

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [],
        tailnets: [
          {
            id: "tailnet-1",
            label: "corp",
            authKey: "tskey-abc",
            hasAuthKey: true,
            createdAt: "2026-04-13T00:00:00.000Z",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        ],
        secretsByRef: {
          "secret-tailnet": {
            secretRef: "secret-tailnet",
            label: "Tailnet host credentials",
            password: "pw",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        },
      });
    });

    // 노드가 올라오는 동안 붙잡는다. startTailnet 이 끝나지 않으면 그 구간에 멈춘 상태가 된다.
    let releaseTailnet: (() => void) | null = null;
    engineNative.startTailnet.mockImplementationOnce(
      async () =>
        new Promise<void>(resolve => {
          releaseTailnet = () => resolve();
        }),
    );

    await act(async () => {
      void useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    const state = useMobileAppStore.getState();
    const session = state.sessions.find(entry => entry.hostId === host.id);
    expect(session).toBeDefined();
    const view = state.connectionViews[session!.id];
    expect(view).toBeDefined();
    expect(view?.hasTailnet).toBe(true);
    expect(view?.targetAddress).toBe("oracle1");

    await act(async () => {
      releaseTailnet?.();
      await flushAsyncWork();
    });
  });

  it("sends the jump chain, innermost first", async () => {
    const bastion: SshHostRecord = {
      id: "host-bastion",
      kind: "ssh",
      label: "Bastion",
      hostname: "gw.example.com",
      port: 2222,
      username: "jump",
      authType: "password",
      secretRef: "secret-bastion",
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const target: SshHostRecord = {
      ...bastion,
      id: "host-behind",
      label: "Behind",
      hostname: "10.1.1.9",
      port: 22,
      username: "deploy",
      secretRef: "secret-behind",
      jumpHostIds: [bastion.id],
    } as SshHostRecord;

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [bastion, target],
        knownHosts: [],
        secretsByRef: {
          "secret-bastion": {
            secretRef: "secret-bastion",
            label: "Bastion credentials",
            password: "bastion-pw",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
          "secret-behind": {
            secretRef: "secret-behind",
            label: "Behind credentials",
            password: "behind-pw",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        },
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().connectToHost(target.id);
      await flushAsyncWork();
    });

    const request = lastConnectRequest();
    expect(request.host).toBe("10.1.1.9");
    // 홉은 자기 주소·사용자·자격증명을 그대로 들고 간다. 대상의 것을 물려받으면 베스천 인증이
    // 실패하고, 그 실패는 "연결할 수 없음" 으로만 보인다.
    expect(request.jump).toEqual(
      expect.objectContaining({
        host: "gw.example.com",
        port: 2222,
        username: "jump",
        authType: "password",
        password: "bastion-pw",
      }),
    );
    // 한 홉짜리 체인이므로 그 안쪽은 없다 — 그것이 이 기기에서 직접 소켓을 여는 홉이다.
    expect((request.jump as Record<string, unknown>).jump).toBeUndefined();
  });

  // 점프 호스트에 tailnet 이 설정돼 있고 대상에는 없는 경우. 소켓을 여는 것은 첫 홉뿐이라 올려야
  // 하는 노드도 그쪽이다 — 대상에서 읽으면 베스천을 일반 네트워크로 찾다 실패한다.
  it("brings up the first hop's tailnet, not the target's", async () => {
    const bastion: SshHostRecord = {
      id: "host-bastion",
      kind: "ssh",
      label: "Bastion",
      hostname: "gw",
      port: 22,
      username: "jump",
      authType: "password",
      secretRef: "secret-bastion",
      privateKeyPath: null,
      certificatePath: null,
      tailnetId: "tailnet-1",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    } as SshHostRecord;
    const target: SshHostRecord = {
      ...bastion,
      id: "host-behind",
      label: "Behind",
      hostname: "192.168.50.10",
      secretRef: "secret-behind",
      tailnetId: null,
      jumpHostIds: [bastion.id],
    } as SshHostRecord;

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [bastion, target],
        knownHosts: [],
        tailnets: [
          {
            id: "tailnet-1",
            label: "corp",
            authKey: "tskey-abc",
            hasAuthKey: true,
            createdAt: "2026-04-13T00:00:00.000Z",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        ],
        secretsByRef: {
          "secret-bastion": {
            secretRef: "secret-bastion",
            label: "Bastion credentials",
            password: "bastion-pw",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
          "secret-behind": {
            secretRef: "secret-behind",
            label: "Behind credentials",
            password: "behind-pw",
            updatedAt: "2026-04-13T00:00:00.000Z",
          },
        },
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().connectToHost(target.id);
      await flushAsyncWork();
    });

    // 대상에는 tailnet 설정이 없지만 첫 홉의 것으로 노드가 올라가야 한다.
    expect(engineNative.startTailnet).toHaveBeenCalled();
    const startPayload = JSON.parse(
      engineNative.startTailnet.mock.calls[0][1] as string,
    ) as { config?: { id?: string } };
    expect(startPayload.config?.id).toBe("tailnet-1");

    // 그리고 실제로 붙어야 한다. 노드를 올린 것만 확인하면, 준비가 끝난 뒤 "설정이 바뀌었나" 를
    // 다시 판정하는 곳이 대상 기준으로 검사해 매번 거절하는 것을 놓친다 — 실기기에서 그랬다.
    expect(engineNative.connect).toHaveBeenCalledTimes(1);
    expect(lastConnectRequest().tailnetId).toBe("tailnet-1");
    expect(
      useMobileAppStore.getState().sessions.find(s => s.hostId === target.id)
        ?.errorMessage,
    ).toBeNull();
  });

  it("prompts for an unknown host key instead of connecting", async () => {
    const host: SshHostRecord = {
      id: "host-unknown",
      kind: "ssh",
      label: "Unknown SSH",
      hostname: "fresh.example.com",
      port: 22,
      username: "deploy",
      authType: "password",
      secretRef: "secret-unknown",
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const secret: LoadedManagedSecretPayload = {
      secretRef: "secret-unknown",
      label: "Unknown SSH credentials",
      password: "super-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [],
        secretsByRef: { [secret.secretRef]: secret },
      });
    });

    // 코어가 연결 **도중에** 묻는다. 별도 프로브 연결은 없다 — 그것이 있으면 OTP 를 요구하는
    // 호스트에서 코드를 두 번 넣어야 하고, 30초마다 바뀌는 값이라 통과하지 못한다.
    // Once 로 심는다 — 이 스위트의 beforeEach 는 clearAllMocks 만 해서 구현은 남고, 뒤 테스트의
    // 연결이 여기서 심은 물음을 받게 된다.
    engineNative.connect.mockImplementationOnce(async (connectionId: string) => {
      const decided = new Promise<boolean>(resolve => {
        engineNative.respondHostKeyTrust.mockImplementationOnce(
          async (_challengeId: string, trust: boolean) => {
            resolve(trust);
          },
        );
      });
      DeviceEventEmitter.emit("GoSshEngine:connection", {
        eventJson: JSON.stringify({
          type: "hostKeyTrustChallenge",
          sessionId: connectionId,
          payload: {
            challengeId: "hostkey-trust-1",
            algorithm: "ssh-ed25519",
            fingerprintSha256: "SHA256:fresh",
            publicKeyBase64: "AAAAC3NzaC1lZDI1NTE5fresh",
            mismatch: false,
          },
        }),
      });
      if (!(await decided)) {
        throw new Error("connect: trusted host key is required");
      }
      return JSON.stringify({ id: connectionId });
    });

    await act(async () => {
      void useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    expect(engineNative.probeHostKey).not.toHaveBeenCalled();
    // 물음이 떠 있고, 아직 아무 답도 가지 않았다.
    expect(useMobileAppStore.getState().pendingServerKeyPrompt).not.toBeNull();
    expect(engineNative.respondHostKeyTrust).not.toHaveBeenCalled();

    // 사용자가 승낙하면 그 답이 그 물음으로 돌아가고 연결이 이어진다.
    await act(async () => {
      await useMobileAppStore.getState().acceptServerKeyPrompt();
      await flushAsyncWork();
    });

    expect(engineNative.respondHostKeyTrust).toHaveBeenCalledWith(
      "hostkey-trust-1",
      true,
    );
    expect(useMobileAppStore.getState().pendingServerKeyPrompt).toBeNull();
  });

  // 팀 호스트(작업 8-2): 찾기 입구로 팀 볼트에서 찾고 그 팀의 비밀번호로 붙는다. 새 호스트 키를 받아들여도 개인
  // 볼트에는 남기지 않는다 — 남기면 개인 동기화로 팀 것이 샌다(내 개인 칸에 남기는 것은 8-4).
  it("connects a team host with its team password and keeps an accepted key out of the personal vault", async () => {
    const host: SshHostRecord = {
      id: "team-host-1",
      kind: "ssh",
      label: "Team SSH",
      hostname: "team.example.com",
      port: 22,
      username: "ops",
      authType: "password",
      secretRef: "team-secret-1",
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-10-27T00:00:00.000Z",
      updatedAt: "2026-10-27T00:00:00.000Z",
    };

    await act(async () => {
      resetStore({ auth: createAuthenticatedState(), hosts: [], knownHosts: [] });
      useMobileAppStore.setState({
        // 앞 시험이 남긴 개인 대기열과 섞이지 않게 비운다.
        syncOutbox: [],
        teamVaults: [
          {
            id: "team-1",
            name: "Acme",
            role: "member",
            wrappedTeamDek: "wrapped",
            state: "ready",
            errorMessage: null,
            hosts: [host],
            groups: [],
            knownHosts: [],
            awsProfiles: [],
            tailnets: [],
            snippets: [],
            hostPrefs: [],
          },
        ],
        teamSecrets: {
          "team-1": {
            secretsByRef: {
              "team-secret-1": {
                secretRef: "team-secret-1",
                label: "Team SSH credentials",
                password: "team-pw",
                updatedAt: "2026-10-27T00:00:00.000Z",
              },
            },
            hostCredentials: {},
          },
        },
      });
    });

    engineNative.connect.mockImplementationOnce(async (connectionId: string) => {
      const decided = new Promise<boolean>(resolve => {
        engineNative.respondHostKeyTrust.mockImplementationOnce(
          async (_challengeId: string, trust: boolean) => {
            resolve(trust);
          },
        );
      });
      DeviceEventEmitter.emit("GoSshEngine:connection", {
        eventJson: JSON.stringify({
          type: "hostKeyTrustChallenge",
          sessionId: connectionId,
          payload: {
            challengeId: "hostkey-trust-team",
            algorithm: "ssh-ed25519",
            fingerprintSha256: "SHA256:team",
            publicKeyBase64: "AAAAC3NzaC1lZDI1NTE5team",
            mismatch: false,
          },
        }),
      });
      if (!(await decided)) {
        throw new Error("connect: trusted host key is required");
      }
      return JSON.stringify({ id: connectionId });
    });

    await act(async () => {
      void useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });
    expect(useMobileAppStore.getState().pendingServerKeyPrompt).not.toBeNull();

    await act(async () => {
      await useMobileAppStore.getState().acceptServerKeyPrompt();
      await flushAsyncWork();
    });

    expect(engineNative.respondHostKeyTrust).toHaveBeenCalledWith(
      "hostkey-trust-team",
      true,
    );
    expect(lastConnectRequest()).toEqual(
      expect.objectContaining({
        host: "team.example.com",
        username: "ops",
        authType: "password",
        password: "team-pw",
      }),
    );
    expect(useMobileAppStore.getState().knownHosts).toEqual([]);
    expect(
      useMobileAppStore
        .getState()
        .syncOutbox.some(entry => entry.kind === "knownHosts"),
    ).toBe(false);
  });

  // ── 팀 호스트 — 내 개인 칸(작업 8-4) ─────────────────────────────────────────
  // 자격 증명은 내 것 → 팀 것 → 묻기. 폰에서 생긴 내 것(호스트 키·물어서 넣은 비밀값·사용자 이름·별표)은 내 개인
  // 칸에 남고 개인 볼트로 새지 않는다.

  it("uses my credentials for a team host before its team password", async () => {
    const host = teamSshHost();
    const known = await trustedHostKey(host.hostname, host.port);
    await act(async () => {
      resetStore({ auth: createAuthenticatedState(), hosts: [], knownHosts: [] });
      setTeamVault({
        hosts: [host],
        knownHosts: [known],
        secretsByRef: { "team-secret-1": teamSecret("team-pw") },
        hostCredentials: { [host.id]: { username: "me", password: "my-pw" } },
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });

    expect(lastConnectRequest()).toEqual(
      expect.objectContaining({ username: "me", password: "my-pw" }),
    );
  });

  it("falls back to the team password when I only set my username", async () => {
    const host = teamSshHost();
    const known = await trustedHostKey(host.hostname, host.port);
    await act(async () => {
      resetStore({ auth: createAuthenticatedState(), hosts: [], knownHosts: [] });
      setTeamVault({
        hosts: [host],
        knownHosts: [known],
        secretsByRef: { "team-secret-1": teamSecret("team-pw") },
        hostCredentials: { [host.id]: { username: "me" } },
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });

    expect(lastConnectRequest()).toEqual(
      expect.objectContaining({ username: "me", password: "team-pw" }),
    );
  });

  it("asks for a team host password, uses the typed username this time, and keeps both as my credentials", async () => {
    const host = teamSshHost({ secretRef: null });
    const known = await trustedHostKey(host.hostname, host.port);
    await act(async () => {
      resetStore({ auth: createAuthenticatedState(), hosts: [], knownHosts: [] });
      setTeamVault({ hosts: [host], knownHosts: [known] });
    });

    await act(async () => {
      void useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });
    expect(useMobileAppStore.getState().pendingCredentialPrompt).toEqual(
      expect.objectContaining({ hostId: host.id, initialUsername: "ops" }),
    );

    await act(async () => {
      await useMobileAppStore
        .getState()
        .submitCredentialPrompt({ username: "other", password: "typed" });
      await flushAsyncWorkDeep();
    });

    // 이번 시도부터 고친 이름으로 나간다.
    expect(lastConnectRequest()).toEqual(
      expect.objectContaining({ username: "other", password: "typed" }),
    );
    const state = useMobileAppStore.getState();
    expect(state.teamSecrets["team-1"].hostCredentials[host.id]).toEqual({
      username: "other",
      password: "typed",
    });
    // 내 칸에 올릴 것으로 남는다 — 쓴 시각을 적어 두면 루프가 서버에 있는 시각과 견줘 올린다.
    expect(
      Date.parse(state.teamVaults[0].credentialsUpdatedAt?.[host.id] ?? ""),
    ).not.toBeNaN();
    // 개인 볼트에는 아무것도 안 남는다.
    expect(state.hosts).toEqual([]);
    expect(state.secretsByRef).toEqual({});
    expect(state.syncOutbox).toEqual([]);
  });

  it("saves a password asked for on a personal host after the host's last time when another device's clock ran ahead", async () => {
    // 시계가 빠른 다른 기기가 막 고친 개인 호스트 — 붙은 뒤 자격 증명을 붙이며 호스트를 고칠 때 그 시각보다 뒤로 적어야
    // 서버가 받는다(그대로 '지금'이면 자격 증명이 달린 호스트가 올라가지 않는다).
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const host: SshHostRecord = {
      ...teamSshHost({ id: "personal-host-1", secretRef: null }),
      updatedAt: future,
    };
    const known = await trustedHostKey(host.hostname, host.port);
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [known],
      });
    });

    await act(async () => {
      void useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });
    expect(useMobileAppStore.getState().pendingCredentialPrompt).toEqual(
      expect.objectContaining({ hostId: host.id }),
    );
    await act(async () => {
      await useMobileAppStore
        .getState()
        .submitCredentialPrompt({ username: "ops", password: "typed" });
      await flushAsyncWorkDeep();
    });

    const state = useMobileAppStore.getState();
    const saved = state.hosts.find(item => item.id === host.id) as SshHostRecord;
    expect(saved.secretRef).toBeTruthy();
    expect(state.secretsByRef[saved.secretRef as string]?.password).toBe("typed");
    expect(Date.parse(saved.updatedAt)).toBeGreaterThan(Date.parse(future));
  });

  it("keeps only what I typed as my credentials, not the team values the prompt was filled with", async () => {
    const host = teamSshHost();
    const known = await trustedHostKey(host.hostname, host.port);
    await act(async () => {
      resetStore({ auth: createAuthenticatedState(), hosts: [], knownHosts: [] });
      // 팀 비밀값에 비밀번호가 없어 묻는다 — 창은 팀의 패스프레이즈를 미리 채워 함께 돌려준다.
      setTeamVault({
        hosts: [host],
        knownHosts: [known],
        secretsByRef: { "team-secret-1": teamSecretWithoutPassword() },
      });
    });

    await act(async () => {
      void useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });
    expect(useMobileAppStore.getState().pendingCredentialPrompt).toEqual(
      expect.objectContaining({
        initialValue: expect.objectContaining({ passphrase: "team-pass" }),
      }),
    );
    await act(async () => {
      await useMobileAppStore.getState().submitCredentialPrompt({
        username: "ops",
        password: "typed",
        passphrase: "team-pass",
      });
      await flushAsyncWorkDeep();
    });

    // 팀 것과 같은 칸은 옮기지 않는다 — 옮기면 팀이 바꿔도 내 낡은 사본이 먼저 쓰인다(데스크톱과 같다).
    expect(
      useMobileAppStore.getState().teamSecrets["team-1"].hostCredentials[host.id],
    ).toEqual({ password: "typed" });
  });

  it("keeps my other credentials when the prompt leaves a field empty", async () => {
    const host = teamSshHost();
    const known = await trustedHostKey(host.hostname, host.port);
    await act(async () => {
      resetStore({ auth: createAuthenticatedState(), hosts: [], knownHosts: [] });
      setTeamVault({
        hosts: [host],
        knownHosts: [known],
        secretsByRef: { "team-secret-1": teamSecretWithoutPassword() },
        hostCredentials: { [host.id]: { passphrase: "my-pass" } },
      });
    });

    await act(async () => {
      void useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });
    // 패스프레이즈 칸을 비우고 비밀번호만 넣었다.
    await act(async () => {
      await useMobileAppStore
        .getState()
        .submitCredentialPrompt({ username: "ops", password: "typed" });
      await flushAsyncWorkDeep();
    });

    expect(
      useMobileAppStore.getState().teamSecrets["team-1"].hostCredentials[host.id],
    ).toEqual({ passphrase: "my-pass", password: "typed" });
  });

  it("remembers a team host key I trusted in my private slot, so the next connection does not ask", async () => {
    const host = teamSshHost();
    await act(async () => {
      resetStore({ auth: createAuthenticatedState(), hosts: [], knownHosts: [] });
      setTeamVault({
        hosts: [host],
        secretsByRef: { "team-secret-1": teamSecret("team-pw") },
      });
    });

    // 엔진이 붙는 중에 호스트 키를 묻는다 — 저장된 키와 견주어 답한다.
    const decisions: boolean[] = [];
    const challengeOnConnect = () =>
      engineNative.connect.mockImplementationOnce(
        async (connectionId: string) => {
          const decided = new Promise<boolean>(resolve => {
            engineNative.respondHostKeyTrust.mockImplementationOnce(
              async (_challengeId: string, trust: boolean) => {
                decisions.push(trust);
                resolve(trust);
              },
            );
          });
          DeviceEventEmitter.emit("GoSshEngine:connection", {
            eventJson: JSON.stringify({
              type: "hostKeyTrustChallenge",
              sessionId: connectionId,
              payload: {
                challengeId: `hostkey-${decisions.length}`,
                algorithm: "ssh-ed25519",
                fingerprintSha256: "SHA256:mine",
                publicKeyBase64: "AAAAC3NzaC1lZDI1NTE5mine",
                mismatch: false,
              },
            }),
          });
          if (!(await decided)) {
            throw new Error("connect: trusted host key is required");
          }
          return JSON.stringify({ id: connectionId });
        },
      );

    challengeOnConnect();
    await act(async () => {
      void useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });
    expect(useMobileAppStore.getState().pendingServerKeyPrompt).not.toBeNull();
    await act(async () => {
      await useMobileAppStore.getState().acceptServerKeyPrompt();
      await flushAsyncWorkDeep();
    });

    const state = useMobileAppStore.getState();
    expect(state.teamVaults[0].hostPrefs).toEqual([
      expect.objectContaining({
        id: host.id,
        knownHosts: [
          expect.objectContaining({
            host: host.hostname,
            port: host.port,
            publicKeyBase64: "AAAAC3NzaC1lZDI1NTE5mine",
          }),
        ],
      }),
    ]);
    expect(state.knownHosts).toEqual([]);
    expect(state.syncOutbox).toEqual([]);

    // 새로 붙으면(열린 세션을 다시 쓰지 않게 비운다) 내 개인 칸의 키로 바로 답한다 — 묻지 않는다.
    act(() => {
      useMobileAppStore.setState({ sessions: [] });
    });
    challengeOnConnect();
    await act(async () => {
      void useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });
    expect(useMobileAppStore.getState().pendingServerKeyPrompt).toBeNull();
    expect(decisions).toEqual([true, true]);
  });

  it("keeps a team host favorite in my private slot", async () => {
    const host = teamSshHost();
    act(() => {
      resetStore({ auth: createAuthenticatedState(), hosts: [], knownHosts: [] });
      setTeamVault({ hosts: [host] });
    });

    await act(async () => {
      await useMobileAppStore.getState().toggleHostFavorite(host.id);
    });
    let state = useMobileAppStore.getState();
    expect(state.teamVaults[0].hostPrefs).toEqual([
      expect.objectContaining({ id: host.id, favorite: true }),
    ]);
    expect(listHosts(state).find(item => item.id === host.id)?.favorite).toBe(true);
    expect(state.hosts).toEqual([]);
    expect(state.syncOutbox).toEqual([]);

    await act(async () => {
      await useMobileAppStore.getState().toggleHostFavorite(host.id);
    });
    state = useMobileAppStore.getState();
    expect(state.teamVaults[0].hostPrefs[0].favorite).toBeNull();
  });

  // ── 팀 AWS 정적 키 — 이 기기에서 넣기(작업 8-4b) ─────────────────────────────────
  // 팀 정적 프로필의 키는 기기마다 넣는다. 없으면 AWS 를 불러 보기 전에 무엇을 넣어야 하는지 말하고, 넣은 키는 STS 로
  // 확인해 맞을 때만 이 기기의 키체인에 둔다(데스크톱 M3 와 같다).

  /** 팀 정적 프로필(acme-static, 레코드에는 키가 없다)로 직접 붙는 팀 EC2 호스트. */
  function setTeamAwsHost(): AwsEc2HostRecord {
    const host: AwsEc2HostRecord = {
      id: "team-ec2",
      kind: "aws-ec2",
      label: "Team EC2",
      awsProfileId: "team-aws-static",
      awsProfileName: "acme-static",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-team",
      createdAt: "2026-10-27T00:00:00.000Z",
      updatedAt: "2026-10-27T00:00:00.000Z",
    };
    resetStore({
      auth: createAuthenticatedState(),
      hosts: [],
      syncStatus: {
        ...createDefaultSyncStatus(),
        awsProfilesServerSupport: "supported",
        awsSsmServerSupport: "unsupported",
      },
    });
    setTeamVault({
      hosts: [host],
      awsProfiles: [
        {
          id: "team-aws-static",
          name: "acme-static",
          kind: "static",
          region: "ap-northeast-2",
          accessKeyId: "",
          secretAccessKey: "",
          updatedAt: "2026-10-27T00:00:00.000Z",
        },
      ],
    });
    return host;
  }

  /** 키체인의 팀 비밀값 칸에 마지막으로 쓴 것. */
  function lastStoredTeamSecrets(): Record<string, { awsKeys?: unknown }> {
    const calls = keychainMock.setGenericPassword.mock.calls.filter(
      call =>
        (call[2] as { service?: string } | undefined)?.service ===
        "dolgate.mobile.team-secrets",
    );
    const last = calls[calls.length - 1];
    return last ? JSON.parse(String(last[1])) : {};
  }

  it("says which team profile needs a key on this device before calling AWS", async () => {
    let host!: AwsEc2HostRecord;
    act(() => {
      host = setTeamAwsHost();
    });
    const stsClients = (STSClient as unknown as jest.Mock).mock.calls.length;
    mockSsmDirect.startSsmShellSession.mockClear();

    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    const session = useMobileAppStore
      .getState()
      .sessions.find(item => item.id === sessionId);
    expect(session?.status).toBe("error");
    expect(session?.errorMessage).toBe(
      '팀 프로필 "acme-static" 에 이 기기의 AWS 키가 없습니다. 키는 동기화되지 않아 기기마다 넣습니다.',
    );
    expect((STSClient as unknown as jest.Mock).mock.calls.length).toBe(
      stsClients,
    );
    expect(mockSsmDirect.startSsmShellSession).not.toHaveBeenCalled();
  });

  it("says the same on SFTP for a team EC2 host without this device's key", async () => {
    let host!: AwsEc2HostRecord;
    act(() => {
      host = setTeamAwsHost();
    });
    const stsClients = (STSClient as unknown as jest.Mock).mock.calls.length;

    let sftpId: string | null = null;
    await act(async () => {
      sftpId = await useMobileAppStore.getState().openSftpForHost(host.id);
      await flushAsyncWork();
    });

    expect(
      useMobileAppStore
        .getState()
        .sftpSessions.find(item => item.id === sftpId),
    ).toEqual(
      expect.objectContaining({
        status: "error",
        errorMessage:
          '팀 프로필 "acme-static" 에 이 기기의 AWS 키가 없습니다. 키는 동기화되지 않아 기기마다 넣습니다.',
      }),
    );
    expect((STSClient as unknown as jest.Mock).mock.calls.length).toBe(
      stsClients,
    );
  });

  it("does not keep a team AWS key that STS rejects", async () => {
    let host!: AwsEc2HostRecord;
    act(() => {
      host = setTeamAwsHost();
    });
    keychainMock.setGenericPassword.mockClear();
    (STSClient as unknown as jest.Mock).mockImplementationOnce(() => ({
      send: jest.fn(async () => {
        throw Object.assign(
          new Error("The security token included in the request is invalid."),
          { name: "InvalidClientTokenId" },
        );
      }),
      destroy: jest.fn(),
    }));

    await expect(
      useMobileAppStore.getState().saveTeamAwsKey(host.id, {
        accessKeyId: "AKIAWRONG",
        secretAccessKey: "wrong",
      }),
    ).rejects.toThrow();

    expect(
      useMobileAppStore.getState().teamSecrets["team-1"].awsKeys,
    ).toBeUndefined();
    expect(lastStoredTeamSecrets()).toEqual({});
  });

  it("keeps a verified team AWS key only on this device and connects with it", async () => {
    let host!: AwsEc2HostRecord;
    act(() => {
      host = setTeamAwsHost();
    });
    keychainMock.setGenericPassword.mockClear();

    await act(async () => {
      await useMobileAppStore.getState().saveTeamAwsKey(host.id, {
        accessKeyId: " AKIAMINE ",
        secretAccessKey: "mine-secret",
      });
    });

    const key = { accessKeyId: "AKIAMINE", secretAccessKey: "mine-secret" };
    let state = useMobileAppStore.getState();
    expect(state.teamSecrets["team-1"].awsKeys).toEqual({
      "team-aws-static": key,
    });
    expect(lastStoredTeamSecrets()["team-1"]?.awsKeys).toEqual({
      "team-aws-static": key,
    });
    // 팀 레코드·개인 볼트·내 개인 칸 어디에도 안 들어간다.
    expect(state.teamVaults[0].awsProfiles[0]).toMatchObject({
      accessKeyId: "",
      secretAccessKey: "",
    });
    expect(state.awsProfiles).toEqual([]);
    expect(state.syncOutbox).toEqual([]);
    // 내 칸에 올릴 자격 증명도 없다(쓴 시각을 적지 않았다).
    expect(state.teamVaults[0].credentialsUpdatedAt ?? {}).toEqual({});

    // 다시 붙으면 넣은 키로 AWS 를 부른다(관리 대상 확인에서 멈추게 둔다).
    mockSsmDirect.assertSsmManagedInstance.mockRejectedValueOnce(
      new Error("stop after the key is used"),
    );
    await act(async () => {
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });
    expect(mockSsmDirect.assertSsmManagedInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        credentials: expect.objectContaining(key),
        instanceId: "i-team",
      }),
    );
    state = useMobileAppStore.getState();
    expect(
      state.sessions.find(item => item.hostId === host.id)?.errorMessage,
    ).toContain("stop after the key is used");
  });

  // ── AWS 가 이 기기의 팀 키를 거절했을 때 — 같은 자리에서 다시 넣는다 ─────────────────────────────────────
  // 폐기·교체된 키는 STS 가 거절한다(오류 코드로만 가린다). 키가 없을 때와 같이 '키 넣기'를 내고, 옛 키는 새 키가
  // 확인될 때 갈아 끼운다. 거절 표시가 있어도 다시 붙을 때는 AWS 에 다시 묻는다.

  const OLD_KEY = { accessKeyId: "AKIAOLD", secretAccessKey: "old-secret" };
  const REJECTED =
    '팀 프로필 "acme-static" 에 넣은 이 기기의 AWS 키를 AWS 가 받지 않았습니다(InvalidClientTokenId).';

  /** 이 기기에서 넣어 둔 팀 키. */
  function setDeviceAwsKey(key: {
    accessKeyId: string;
    secretAccessKey: string;
  }): void {
    useMobileAppStore.setState(state => ({
      teamSecrets: {
        ...state.teamSecrets,
        "team-1": {
          ...state.teamSecrets["team-1"],
          awsKeys: { "team-aws-static": key },
        },
      },
    }));
  }

  /** 다음 STS 확인 한 번을 그 오류로 끝낸다. */
  function failNextSts(error: Error): void {
    (STSClient as unknown as jest.Mock).mockImplementationOnce(() => ({
      send: jest.fn(async () => {
        throw error;
      }),
      destroy: jest.fn(),
    }));
  }

  function awsError(name: string, message: string): Error {
    return Object.assign(new Error(message), { name });
  }

  const INVALID_TOKEN = () =>
    awsError(
      "InvalidClientTokenId",
      "The security token included in the request is invalid.",
    );

  it("says AWS rejected this device's team key and offers a new one, asking AWS again on the next try", async () => {
    let host!: AwsEc2HostRecord;
    act(() => {
      host = setTeamAwsHost();
      setDeviceAwsKey(OLD_KEY);
    });
    mockSsmDirect.assertSsmManagedInstance.mockClear();
    failNextSts(INVALID_TOKEN());

    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    let state = useMobileAppStore.getState();
    expect(state.sessions.find(item => item.id === sessionId)).toEqual(
      expect.objectContaining({ status: "error", errorMessage: REJECTED }),
    );
    expect(state.teamAwsKeyRejections).toEqual({ "team-aws-static": true });
    expect(teamAwsKeyToEnter(state, host.id)).toEqual(
      expect.objectContaining({ teamId: "team-1", profileId: "team-aws-static" }),
    );
    // 옛 키는 그대로 둔다 — 새 키가 확인될 때 갈아 끼운다.
    expect(state.teamSecrets["team-1"].awsKeys).toEqual({
      "team-aws-static": OLD_KEY,
    });
    expect(mockSsmDirect.assertSsmManagedInstance).not.toHaveBeenCalled();

    // 관리자가 키를 다시 켰을 수 있다 — 다시 붙을 때는 AWS 에 다시 묻고, 받아들여지면 표시를 지운다.
    const stsClients = (STSClient as unknown as jest.Mock).mock.calls.length;
    mockSsmDirect.assertSsmManagedInstance.mockRejectedValueOnce(
      new Error("stop after the key is used"),
    );
    await act(async () => {
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });
    state = useMobileAppStore.getState();
    expect((STSClient as unknown as jest.Mock).mock.calls.length).toBe(
      stsClients + 1,
    );
    expect(mockSsmDirect.assertSsmManagedInstance).toHaveBeenLastCalledWith(
      expect.objectContaining({ credentials: expect.objectContaining(OLD_KEY) }),
    );
    expect(state.teamAwsKeyRejections).toEqual({});
    expect(teamAwsKeyToEnter(state, host.id)).toBeNull();
  });

  it("says the same on SFTP when AWS rejects this device's team key", async () => {
    let host!: AwsEc2HostRecord;
    act(() => {
      host = {
        ...setTeamAwsHost(),
        awsSshUsername: "ec2-user",
        awsAvailabilityZone: "ap-northeast-2a",
      };
      useMobileAppStore.setState(state => ({
        syncStatus: { ...state.syncStatus, awsSftpServerSupport: "supported" },
        teamVaults: [{ ...state.teamVaults[0], hosts: [host] }],
      }));
      setDeviceAwsKey(OLD_KEY);
    });
    failNextSts(
      awsError(
        "SignatureDoesNotMatch",
        "The request signature we calculated does not match the signature you provided.",
      ),
    );

    let sftpId: string | null = null;
    await act(async () => {
      sftpId = await useMobileAppStore.getState().openSftpForHost(host.id);
      await flushAsyncWork();
    });

    const state = useMobileAppStore.getState();
    expect(state.sftpSessions.find(item => item.id === sftpId)).toEqual(
      expect.objectContaining({
        status: "error",
        errorMessage:
          '팀 프로필 "acme-static" 에 넣은 이 기기의 AWS 키를 AWS 가 받지 않았습니다(SignatureDoesNotMatch).',
      }),
    );
    expect(state.teamAwsKeyRejections).toEqual({ "team-aws-static": true });
  });

  it("replaces a rejected team key only with one STS accepts, on this device only", async () => {
    let host!: AwsEc2HostRecord;
    act(() => {
      host = setTeamAwsHost();
      setDeviceAwsKey(OLD_KEY);
    });
    failNextSts(INVALID_TOKEN());
    await act(async () => {
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });
    expect(useMobileAppStore.getState().teamAwsKeyRejections).toEqual({
      "team-aws-static": true,
    });
    keychainMock.setGenericPassword.mockClear();

    // 틀린 새 키는 저장하지 않는다 — 옛 키와 거절 표시가 그대로다.
    failNextSts(INVALID_TOKEN());
    await expect(
      useMobileAppStore.getState().saveTeamAwsKey(host.id, {
        accessKeyId: "AKIAWRONG",
        secretAccessKey: "wrong",
      }),
    ).rejects.toThrow();
    let state = useMobileAppStore.getState();
    expect(state.teamSecrets["team-1"].awsKeys).toEqual({
      "team-aws-static": OLD_KEY,
    });
    expect(state.teamAwsKeyRejections).toEqual({ "team-aws-static": true });
    expect(lastStoredTeamSecrets()).toEqual({});

    // 맞는 새 키는 옛 키와 갈아 끼우고 표시를 지운다. 이 기기 키체인에만 둔다.
    const newKey = { accessKeyId: "AKIANEW", secretAccessKey: "new-secret" };
    await act(async () => {
      await useMobileAppStore.getState().saveTeamAwsKey(host.id, newKey);
    });
    state = useMobileAppStore.getState();
    expect(state.teamSecrets["team-1"].awsKeys).toEqual({
      "team-aws-static": newKey,
    });
    expect(lastStoredTeamSecrets()["team-1"]?.awsKeys).toEqual({
      "team-aws-static": newKey,
    });
    expect(state.teamAwsKeyRejections).toEqual({});
    expect(teamAwsKeyToEnter(state, host.id)).toBeNull();
    expect(state.teamVaults[0].awsProfiles[0]).toMatchObject({
      accessKeyId: "",
      secretAccessKey: "",
    });
    expect(state.syncOutbox).toEqual([]);
    // 내 칸에 올릴 자격 증명도 없다(쓴 시각을 적지 않았다).
    expect(state.teamVaults[0].credentialsUpdatedAt ?? {}).toEqual({});

    // 넣을 자리가 없으면(키가 있고 거절되지 않았다) 아무것도 하지 않는다 — AWS 도 부르지 않는다.
    const stsClients = (STSClient as unknown as jest.Mock).mock.calls.length;
    await act(async () => {
      await useMobileAppStore.getState().saveTeamAwsKey(host.id, {
        accessKeyId: "AKIAOTHER",
        secretAccessKey: "other",
      });
    });
    expect((STSClient as unknown as jest.Mock).mock.calls.length).toBe(
      stsClients,
    );
    expect(useMobileAppStore.getState().teamSecrets["team-1"].awsKeys).toEqual({
      "team-aws-static": newKey,
    });
  });

  it("does not ask for a new key on other AWS failures or for a personal profile's rejected key", async () => {
    let host!: AwsEc2HostRecord;
    act(() => {
      host = setTeamAwsHost();
      setDeviceAwsKey(OLD_KEY);
    });
    failNextSts(new TypeError("Network request failed"));
    const stsClients = () =>
      (STSClient as unknown as jest.Mock).mock.calls.length;
    let before = stsClients();

    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });
    expect(stsClients()).toBe(before + 1);
    let state = useMobileAppStore.getState();
    const offline = state.sessions.find(item => item.id === sessionId);
    expect(offline?.status).toBe("error");
    expect(offline?.errorMessage).not.toContain("받지 않았습니다");
    expect(state.teamAwsKeyRejections).toEqual({});
    expect(teamAwsKeyToEnter(state, host.id)).toBeNull();

    // 개인 정적 프로필의 키는 개인 볼트 것이다(데스크톱에서 고친다) — 다시 넣을 자리로 내밀지 않는다.
    const personal: AwsEc2HostRecord = {
      ...host,
      id: "host-aws-mine",
      awsProfileId: "profile-mine",
      awsProfileName: "mine",
    };
    act(() => {
      useMobileAppStore.setState({
        hosts: [personal],
        awsProfiles: [
          {
            id: "profile-mine",
            name: "mine",
            kind: "static",
            region: "ap-northeast-2",
            accessKeyId: "AKIAMINE",
            secretAccessKey: "mine-secret",
            updatedAt: "2026-10-28T00:00:00.000Z",
          },
        ],
      });
    });
    failNextSts(INVALID_TOKEN());
    before = stsClients();
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(personal.id);
      await flushAsyncWork();
    });
    expect(stsClients()).toBe(before + 1);
    state = useMobileAppStore.getState();
    const mine = state.sessions.find(item => item.id === sessionId);
    // 다시 로그인할 것이 없다 — 키를 바꿀 곳(데스크톱)을 말한다.
    expect(mine).toEqual(
      expect.objectContaining({
        status: "error",
        errorMessage:
          'AWS 가 프로필 "mine" 의 키를 받지 않았습니다(InvalidClientTokenId). 데스크톱에서 이 프로필의 키를 바꿔 주세요.',
      }),
    );
    expect(state.teamAwsKeyRejections).toEqual({});
    expect(teamAwsKeyToEnter(state, personal.id)).toBeNull();
  });

  // ── AWS 가 개인 정적 프로필의 키를 거절했을 때 — 키는 데스크톱에서 넣고 개인 동기화로 온다 ─────────────────
  const PERSONAL_STATIC = {
    id: "profile-mine",
    name: "mine",
    kind: "static" as const,
    region: "ap-northeast-2",
    accessKeyId: "AKIAMINE",
    secretAccessKey: "mine-secret",
    updatedAt: "2026-10-28T00:00:00.000Z",
  };

  it("points to the desktop when AWS rejects a personal profile's key — on SFTP, for a wrong secret, and as a role's source", async () => {
    let host!: AwsEc2HostRecord;
    act(() => {
      host = {
        ...setTeamAwsHost(),
        id: "host-aws-mine",
        awsProfileId: "profile-mine",
        awsProfileName: "mine",
        awsSshUsername: "ec2-user",
        awsAvailabilityZone: "ap-northeast-2a",
      };
      useMobileAppStore.setState(state => ({
        syncStatus: { ...state.syncStatus, awsSftpServerSupport: "supported" },
        hosts: [host],
        awsProfiles: [
          PERSONAL_STATIC,
          {
            id: "profile-mine-role",
            name: "mine-role",
            kind: "role",
            region: "ap-northeast-2",
            sourceProfileId: "profile-mine",
            roleArn: "arn:aws:iam::123456789012:role/mine",
            updatedAt: "2026-10-28T00:00:00.000Z",
          },
        ],
      }));
    });
    failNextSts(
      awsError(
        "SignatureDoesNotMatch",
        "The request signature we calculated does not match the signature you provided.",
      ),
    );

    let sftpId: string | null = null;
    await act(async () => {
      sftpId = await useMobileAppStore.getState().openSftpForHost(host.id);
      await flushAsyncWork();
    });
    let state = useMobileAppStore.getState();
    expect(state.sftpSessions.find(item => item.id === sftpId)).toEqual(
      expect.objectContaining({
        status: "error",
        errorMessage:
          'AWS 가 프로필 "mine" 의 키를 받지 않았습니다(SignatureDoesNotMatch). 데스크톱에서 이 프로필의 키를 바꿔 주세요.',
      }),
    );

    // role 은 원본 정적 프로필의 키로 붙는다 — 바꿀 것은 그 원본의 키다.
    const role: AwsEc2HostRecord = {
      ...host,
      id: "host-aws-mine-role",
      awsProfileId: "profile-mine-role",
      awsProfileName: "mine-role",
    };
    act(() => {
      useMobileAppStore.setState(current => ({
        hosts: [...current.hosts, role],
      }));
    });
    failNextSts(INVALID_TOKEN());
    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(role.id);
      await flushAsyncWork();
    });
    state = useMobileAppStore.getState();
    expect(state.sessions.find(item => item.id === sessionId)).toEqual(
      expect.objectContaining({
        status: "error",
        errorMessage:
          'AWS 가 프로필 "mine" 의 키를 받지 않았습니다(InvalidClientTokenId). 데스크톱에서 이 프로필의 키를 바꿔 주세요.',
      }),
    );
    expect(state.teamAwsKeyRejections).toEqual({});
    expect(teamAwsKeyToEnter(state, host.id)).toBeNull();
    expect(teamAwsKeyToEnter(state, role.id)).toBeNull();
  });

  // 키를 기기마다 두기 전의 팀 레코드에 든 키 — 이 기기의 것도, 데스크톱 개인 볼트의 것도 아니라 지금 문구 그대로다.
  it("leaves the message as it was when AWS rejects a key kept in an old team record", async () => {
    let host!: AwsEc2HostRecord;
    act(() => {
      host = setTeamAwsHost();
      useMobileAppStore.setState(state => ({
        teamVaults: [
          {
            ...state.teamVaults[0],
            awsProfiles: [
              {
                id: "team-aws-static",
                name: "acme-static",
                kind: "static",
                region: "ap-northeast-2",
                accessKeyId: "AKIARECORD",
                secretAccessKey: "record-secret",
                updatedAt: "2026-10-27T00:00:00.000Z",
              },
            ],
          },
        ],
      }));
    });
    failNextSts(INVALID_TOKEN());

    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });
    const state = useMobileAppStore.getState();
    expect(state.sessions.find(item => item.id === sessionId)).toEqual(
      expect.objectContaining({
        status: "error",
        errorMessage:
          "AWS 인증이 만료되었습니다. 데스크톱에서 다시 로그인한 뒤 시도해 주세요.",
      }),
    );
    expect(state.teamAwsKeyRejections).toEqual({});
  });

  it("runs a team host's startup snippet from its own team", async () => {
    const host = teamSshHost({
      startupCommand: { type: "snippet", snippetId: "team-snippet" },
    });
    const known = await trustedHostKey(host.hostname, host.port);
    await act(async () => {
      resetStore({ auth: createAuthenticatedState(), hosts: [], knownHosts: [] });
      setTeamVault({
        hosts: [host],
        knownHosts: [known],
        secretsByRef: { "team-secret-1": teamSecret("team-pw") },
        snippets: [
          {
            id: "team-snippet",
            label: "boot",
            command: "echo team-boot",
            createdAt: "2026-10-27T00:00:00.000Z",
            updatedAt: "2026-10-27T00:00:00.000Z",
          } as SnippetRecord,
        ],
      });
    });

    jest.useFakeTimers();
    try {
      engineNative.sendData.mockClear();
      await act(async () => {
        await useMobileAppStore.getState().connectToHost(host.id);
        await jest.advanceTimersByTimeAsync(3_000);
      });
      const sent = engineNative.sendData.mock.calls.map(call =>
        Buffer.from(String(call[1]), "base64").toString("utf8"),
      );
      expect(sent).toContain("echo team-boot\r");
    } finally {
      jest.useRealTimers();
    }
  });

  it("connects certificate SSH hosts with synced private key and certificate", async () => {
    const host: SshHostRecord = {
      id: "host-cert",
      kind: "ssh",
      label: "Cert SSH",
      hostname: "host.example.com",
      port: 22,
      username: "deploy",
      authType: "certificate",
      secretRef: "secret-cert",
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const secret: LoadedManagedSecretPayload = {
      secretRef: "secret-cert",
      label: "Cert SSH credentials",
      privateKeyPem: "PRIVATE KEY",
      certificateText: "SSH CERTIFICATE",
      passphrase: "cert-passphrase",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    const knownHost = await trustedHostKey(host.hostname, host.port);

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [knownHost],
        secretsByRef: {
          [secret.secretRef]: secret,
        },
      });
    });

    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    expect(sessionId).not.toBeNull();
    expect(engineNative.inspectPrivateKey).toHaveBeenCalledWith(
      "PRIVATE KEY",
      "cert-passphrase",
    );
    expect(engineNative.inspectCertificate).toHaveBeenCalledWith(
      "SSH CERTIFICATE",
    );
    expect(lastConnectRequest()).toEqual(
      expect.objectContaining({
        host: host.hostname,
        port: host.port,
        username: host.username,
        authType: "certificate",
        privateKeyPem: "PRIVATE KEY",
        certificateText: "SSH CERTIFICATE",
        passphrase: "cert-passphrase",
      }),
    );
    expect(engineNative.startShell).toHaveBeenCalledTimes(1);
  });

  it("connects certificate SFTP tabs with the same SSH credential material", async () => {
    const host: SshHostRecord = {
      id: "host-cert-sftp",
      kind: "ssh",
      label: "Cert SFTP",
      tailnetId: "corp",
      hostname: "host.example.com",
      port: 22,
      username: "deploy",
      authType: "certificate",
      secretRef: "secret-cert-sftp",
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const secret: LoadedManagedSecretPayload = {
      secretRef: "secret-cert-sftp",
      label: "Cert SFTP credentials",
      privateKeyPem: "PRIVATE KEY",
      certificateText: "SSH CERTIFICATE",
      passphrase: "cert-passphrase",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const session: MobileSessionRecord = {
      id: "session-cert-sftp",
      sessionId: "session-cert-sftp",
      hostId: host.id,
      title: host.label,
      status: "connected",
      hasReceivedOutput: true,
      isRestorable: true,
      lastViewportSnapshot: "",
      lastEventAt: "2026-04-13T00:00:00.000Z",
      lastConnectedAt: "2026-04-13T00:00:00.000Z",
      lastDisconnectedAt: null,
      errorMessage: null,
    };
    const knownHost = await trustedHostKey(host.hostname, host.port, "corp");
    const tailnet: TailnetPayload = {
      id: "corp",
      label: "Corp",
      tailnetName: "example.com",
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        tailnets: [tailnet],
        knownHosts: [knownHost],
        sessions: [session],
        secretsByRef: {
          [secret.secretRef]: secret,
        },
      });
    });

    let sftpSessionId: string | null = null;
    await act(async () => {
      sftpSessionId = await useMobileAppStore
        .getState()
        .openSftpForSession(session.id);
      await flushAsyncWorkDeep();
    });

    expect(sftpSessionId).not.toBeNull();
    expect(engineNative.startTailnet).toHaveBeenCalledTimes(1);
    expect(engineNative.startTailnet.mock.invocationCallOrder[0]).toBeLessThan(
      engineNative.connect.mock.invocationCallOrder[0],
    );
    expect(lastConnectRequest()).toEqual(
      expect.objectContaining({
        host: host.hostname,
        port: host.port,
        username: host.username,
        authType: "certificate",
        privateKeyPem: "PRIVATE KEY",
        certificateText: "SSH CERTIFICATE",
        passphrase: "cert-passphrase",
        tailnetId: "corp",
        tailnetName: "example.com",
      }),
    );
    // A file-transfer tab rides its own connection, so the subsystem is opened
    // on the id that connection was made with.
    expect(engineNative.startSftp).toHaveBeenCalledWith(
      engineNative.connect.mock.calls[0][0],
    );
    expect(engineNative.sftpList).toHaveBeenCalledWith("test-sftp", ".");
  });

  it("opens AWS EC2 SFTP tabs through the sync-api proxy", async () => {
    const host: AwsEc2HostRecord = {
      id: "host-aws-sftp",
      kind: "aws-ec2",
      label: "AWS SFTP",
      awsProfileId: "profile-prod",
      awsProfileName: "prod",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-0123456789abcdef0",
      awsAvailabilityZone: "ap-northeast-2a",
      awsSshUsername: "ec2-user",
      awsSshPort: 22,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const profile: ManagedAwsProfilePayload = {
      id: "profile-prod",
      name: "prod",
      kind: "static",
      region: "ap-northeast-2",
      accessKeyId: "AKIAPROD",
      secretAccessKey: "prod-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const session: MobileSessionRecord = {
      id: "session-aws-sftp",
      sessionId: "session-aws-sftp",
      hostId: host.id,
      title: host.label,
      connectionKind: "aws-ssm",
      status: "connected",
      hasReceivedOutput: true,
      isRestorable: true,
      lastViewportSnapshot: "",
      lastEventAt: "2026-04-13T00:00:00.000Z",
      lastConnectedAt: "2026-04-13T00:00:00.000Z",
      lastDisconnectedAt: null,
      errorMessage: null,
    };
    const knownHosts: KnownHostRecord[] = [
      {
        id: "known-host-ed25519",
        host: "aws-ssm:prod:ap-northeast-2:i-0123456789abcdef0",
        port: 22,
        algorithm: "ssh-ed25519",
        publicKeyBase64: "AAAED25519",
        fingerprintSha256: "SHA256:ed25519",
        createdAt: "2026-04-13T00:00:00.000Z",
        lastSeenAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
      {
        id: "known-host-ecdsa",
        host: "aws-ssm:prod:ap-northeast-2:i-0123456789abcdef0",
        port: 22,
        algorithm: "ecdsa-sha2-nistp256",
        publicKeyBase64: "AAAECDSA",
        fingerprintSha256: "SHA256:ecdsa",
        createdAt: "2026-04-13T00:00:00.000Z",
        lastSeenAt: "2026-04-13T00:00:00.000Z",
        updatedAt: "2026-04-13T00:00:00.000Z",
      },
    ];

    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (
        url.pathname === "/api/aws-sftp/sessions" &&
        init?.method === "POST"
      ) {
        return createJsonResponse(
          {
            sessionId: "aws-sftp-session-1",
            path: "/home/ec2-user",
            connectedAt: "2026-04-13T00:00:01.000Z",
          },
          201,
        );
      }
      if (url.pathname === "/api/aws-sftp/sessions/aws-sftp-session-1/list") {
        return createJsonResponse({
          path: "/home/ec2-user",
          entries: [
            {
              name: "app.log",
              path: "/home/ec2-user/app.log",
              isDirectory: false,
              size: 12,
              mtime: "2026-04-13T00:00:00Z",
              kind: "file",
              permissions: "-rw-r--r--",
            },
          ],
        });
      }
      if (
        url.pathname === "/api/aws-sftp/sessions/aws-sftp-session-1" &&
        init?.method === "DELETE"
      ) {
        return createJsonResponse({}, 204);
      }
      throw new Error(`unexpected fetch path: ${url.pathname}`);
    });

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        awsProfiles: [profile],
        knownHosts,
        sessions: [session],
        syncStatus: {
          ...createDefaultSyncStatus(),
          awsProfilesServerSupport: "supported",
          awsSsmServerSupport: "supported",
          awsSftpServerSupport: "supported",
        },
      });
    });

    let sftpSessionId: string | null = null;
    await act(async () => {
      sftpSessionId = await useMobileAppStore
        .getState()
        .openSftpForSession(session.id);
      await flushAsyncWorkDeep();
    });

    expect(sftpSessionId).not.toBeNull();
    const createCall = fetchMock.mock.calls.find(
      ([input, init]) =>
        new URL(String(input)).pathname === "/api/aws-sftp/sessions" &&
        init?.method === "POST",
    );
    expect(createCall).toBeTruthy();
    expect(JSON.parse(String(createCall?.[1]?.body))).toEqual(
      expect.objectContaining({
        hostId: host.id,
        profileName: "prod",
        region: "ap-northeast-2",
        instanceId: host.awsInstanceId,
        availabilityZone: "ap-northeast-2a",
        sshUsername: "ec2-user",
        sshPort: 22,
        env: expect.objectContaining({
          AWS_ACCESS_KEY_ID: "AKIAPROD",
          AWS_SECRET_ACCESS_KEY: "prod-secret",
        }),
        trustedHostKeyBase64: "AAAED25519",
        trustedHostKeysBase64: ["AAAED25519", "AAAECDSA"],
      }),
    );
    const sftpSession = useMobileAppStore
      .getState()
      .sftpSessions.find(item => item.id === sftpSessionId);
    expect(sftpSession?.status).toBe("connected");
    expect(sftpSession?.listing?.entries[0]?.name).toBe("app.log");
  });

  it("returns to login when AWS SFTP token refresh is expired", async () => {
    const host: AwsEc2HostRecord = {
      id: "host-aws-sftp-expired",
      kind: "aws-ec2",
      label: "Expired AWS SFTP",
      awsProfileId: "profile-prod",
      awsProfileName: "prod",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-0123456789abcdef0",
      awsAvailabilityZone: "ap-northeast-2a",
      awsSshUsername: "ec2-user",
      awsSshPort: 22,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const profile: ManagedAwsProfilePayload = {
      id: "profile-prod",
      name: "prod",
      kind: "static",
      region: "ap-northeast-2",
      accessKeyId: "AKIAPROD",
      secretAccessKey: "prod-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const session: MobileSessionRecord = {
      id: "session-aws-sftp-expired",
      sessionId: "session-aws-sftp-expired",
      hostId: host.id,
      title: host.label,
      connectionKind: "aws-ssm",
      status: "connected",
      hasReceivedOutput: true,
      isRestorable: true,
      lastViewportSnapshot: "",
      lastEventAt: "2026-04-13T00:00:00.000Z",
      lastConnectedAt: "2026-04-13T00:00:00.000Z",
      lastDisconnectedAt: null,
      errorMessage: null,
    };

    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (
        url.pathname === "/api/aws-sftp/sessions" &&
        init?.method === "POST"
      ) {
        return createJsonResponse(
          { error: "token has invalid claims: token is expired" },
          401,
        );
      }
      if (url.pathname === "/auth/refresh") {
        return createJsonResponse({ error: "refresh token is expired" }, 401);
      }
      throw new Error(`unexpected fetch path: ${url.pathname}`);
    });

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        awsProfiles: [profile],
        sessions: [session],
        syncStatus: {
          ...createDefaultSyncStatus(),
          awsProfilesServerSupport: "supported",
          awsSsmServerSupport: "supported",
          awsSftpServerSupport: "supported",
        },
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().openSftpForSession(session.id);
      await flushAsyncWorkDeep();
    });

    const state = useMobileAppStore.getState();
    expect(state.auth.status).toBe("unauthenticated");
    expect(state.auth.errorMessage).toContain("세션이 만료");
    expect(state.hosts).toEqual([]);
    expect(state.sessions).toEqual([]);
    expect(state.sftpSessions).toEqual([]);
    expect(
      fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname),
    ).toEqual(["/api/aws-sftp/sessions", "/auth/refresh"]);
  });

  it("disconnects live runtime sessions and clears synced state when the server changes", async () => {
    const host: SshHostRecord = {
      id: "host-1",
      kind: "ssh",
      label: "Dev SSH",
      hostname: "host.example.com",
      port: 22,
      username: "deploy",
      authType: "password",
      secretRef: "secret-1",
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const secret: LoadedManagedSecretPayload = {
      secretRef: "secret-1",
      label: "Dev SSH credentials",
      password: "super-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const knownHost = await trustedHostKey(host.hostname, host.port);

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [knownHost],
        secretsByRef: {
          [secret.secretRef]: secret,
        },
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWork();
    });

    expect(engineNative.connect).toHaveBeenCalledTimes(1);
    expect(engineNative.startShell).toHaveBeenCalledTimes(1);
    expect(lastStartShellOptions()).toEqual(
      expect.objectContaining({
        term: "xterm",
        cols: REPORTED_TEST_GRID.cols,
        rows: REPORTED_TEST_GRID.rows,
      }),
    );

    await act(async () => {
      await useMobileAppStore
        .getState()
        .updateSettings({ serverUrl: "https://next.example.com" });
    });

    const state = useMobileAppStore.getState();
    expect(engineNative.disconnect).toHaveBeenCalledTimes(1);
    expect(state.auth.status).toBe("unauthenticated");
    expect(state.hosts).toHaveLength(0);
    expect(state.sessions).toHaveLength(0);
    expect(state.secretsByRef).toEqual({});
    expect(state.pendingBrowserLoginState).toBeNull();
  });

  it("releases the shell and connection when a remote SSH shell closes", async () => {
    const { host, secret, knownHost } = await createPasswordSshFixture();
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [knownHost],
        secretsByRef: { [secret.secretRef]: secret },
      });
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });

    await act(async () => {
      DeviceEventEmitter.emit("GoSshEngine:shellClosed", {
        shellId: "test-shell",
      });
      await flushAsyncWorkDeep();
    });

    expect(engineNative.unfollowOutput).toHaveBeenCalledWith("test-shell", 1);
    expect(engineNative.closeShell).toHaveBeenCalledWith("test-shell");
    expect(engineNative.disconnect).toHaveBeenCalledWith(
      expect.stringContaining("session-"),
    );
    expect(useMobileAppStore.getState().sessions[0]?.status).toBe("closed");
  });

  it("rolls back the SSH connection when shell startup fails", async () => {
    const { host, secret, knownHost } =
      await createPasswordSshFixture("host-shell-failure");
    engineNative.startShell.mockRejectedValueOnce(new Error("shell refused"));
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [knownHost],
        secretsByRef: { [secret.secretRef]: secret },
      });
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });

    expect(engineNative.disconnect).toHaveBeenCalledTimes(1);
    expect(engineNative.closeShell).not.toHaveBeenCalled();
    expect(useMobileAppStore.getState().sessions[0]?.status).toBe("error");
  });

  it("rolls back the shell and connection when output follow fails", async () => {
    const { host, secret, knownHost } = await createPasswordSshFixture(
      "host-follow-failure",
    );
    engineNative.followOutput.mockRejectedValueOnce(
      new Error("follow refused"),
    );
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [knownHost],
        secretsByRef: { [secret.secretRef]: secret },
      });
      await useMobileAppStore.getState().connectToHost(host.id);
      await flushAsyncWorkDeep();
    });

    expect(engineNative.closeShell).toHaveBeenCalledWith("test-shell");
    expect(engineNative.disconnect).toHaveBeenCalledTimes(1);
    expect(useMobileAppStore.getState().sessions[0]?.status).toBe("error");
  });

  it("closes SFTP and SSH when the initial directory listing fails", async () => {
    const { host, secret, knownHost } = await createPasswordSshFixture(
      "host-sftp-list-failure",
    );
    const sourceSession: MobileSessionRecord = {
      id: "source-sftp-list-failure",
      sessionId: "source-sftp-list-failure",
      hostId: host.id,
      title: host.label,
      status: "connected",
      hasReceivedOutput: true,
      isRestorable: true,
      lastViewportSnapshot: "",
      lastEventAt: "2026-04-13T00:00:00.000Z",
      lastConnectedAt: "2026-04-13T00:00:00.000Z",
      lastDisconnectedAt: null,
      errorMessage: null,
    };
    engineNative.sftpList.mockRejectedValueOnce(new Error("permission denied"));
    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [knownHost],
        sessions: [sourceSession],
        secretsByRef: { [secret.secretRef]: secret },
      });
      await useMobileAppStore.getState().openSftpForSession(sourceSession.id);
      await flushAsyncWorkDeep();
    });

    expect(engineNative.closeSftp).toHaveBeenCalledWith("test-sftp");
    expect(engineNative.disconnect).toHaveBeenCalledTimes(1);
    expect(useMobileAppStore.getState().sftpSessions[0]?.status).toBe("error");
  });

  it("does not open a duplicate SSH connection while a session is already connecting", async () => {
    const host: SshHostRecord = {
      id: "host-1",
      kind: "ssh",
      label: "Dev SSH",
      hostname: "host.example.com",
      port: 22,
      username: "deploy",
      authType: "password",
      secretRef: "secret-1",
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-13T00:00:00.000Z",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    const secret: LoadedManagedSecretPayload = {
      secretRef: "secret-1",
      label: "Dev SSH credentials",
      password: "super-secret",
      updatedAt: "2026-04-13T00:00:00.000Z",
    };
    // Held open so the second attempt lands while the first is still in flight.
    // Only the first call is stubbed: were the guard to let a second through, it
    // would fall back to the default mock and connect for real, which is exactly
    // what the call count below catches.
    let resolveConnect: (() => void) | null = null;
    engineNative.connect.mockImplementationOnce(
      async () =>
        await new Promise<void>(resolve => {
          resolveConnect = () => resolve();
        }),
    );

    const knownHost = await trustedHostKey(host.hostname, host.port);

    await act(async () => {
      resetStore({
        auth: createAuthenticatedState(),
        hosts: [host],
        knownHosts: [knownHost],
        secretsByRef: {
          [secret.secretRef]: secret,
        },
      });
    });

    let sessionId: string | null = null;
    await act(async () => {
      sessionId = await useMobileAppStore.getState().connectToHost(host.id);
    });

    await act(async () => {
      const resumedSessionId = await useMobileAppStore
        .getState()
        .resumeSession(sessionId as string);
      expect(resumedSessionId).toBe(sessionId);
      await flushAsyncWork();
    });

    expect(engineNative.connect).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveConnect?.();
      await flushAsyncWork();
    });

    expect(engineNative.startShell).toHaveBeenCalledTimes(1);
    expect(lastStartShellOptions()).toEqual(
      expect.objectContaining({
        term: "xterm",
        cols: REPORTED_TEST_GRID.cols,
        rows: REPORTED_TEST_GRID.rows,
      }),
    );
    expect(useMobileAppStore.getState().sessions[0]?.status).toBe("connected");
  });
});

/** 팀 SSH 호스트 하나(팀 비밀값 team-secret-1 을 쓴다). */
function teamSshHost(overrides: Partial<SshHostRecord> = {}): SshHostRecord {
  return {
    id: "team-host-1",
    kind: "ssh",
    label: "Team SSH",
    hostname: "team.example.com",
    port: 22,
    username: "ops",
    authType: "password",
    secretRef: "team-secret-1",
    privateKeyPath: null,
    certificatePath: null,
    createdAt: "2026-10-27T00:00:00.000Z",
    updatedAt: "2026-10-27T00:00:00.000Z",
    ...overrides,
  };
}

function teamSecret(password: string): LoadedManagedSecretPayload {
  return {
    secretRef: "team-secret-1",
    label: "Team SSH credentials",
    password,
    updatedAt: "2026-10-27T00:00:00.000Z",
  } as LoadedManagedSecretPayload;
}

/** 비밀번호가 없는 팀 비밀값 — 패스프레이즈(team-pass)만 든다. */
function teamSecretWithoutPassword(): LoadedManagedSecretPayload {
  return {
    secretRef: "team-secret-1",
    label: "Team SSH credentials",
    passphrase: "team-pass",
    updatedAt: "2026-10-27T00:00:00.000Z",
  } as LoadedManagedSecretPayload;
}

/** 팀 하나(team-1)를 받아 둔 상태로 둔다. 개인 대기열은 비운다 — 앞 시험의 것과 섞이지 않게. */
function setTeamVault(options: {
  hosts: Array<SshHostRecord | AwsEc2HostRecord>;
  knownHosts?: KnownHostRecord[];
  awsProfiles?: ManagedAwsProfilePayload[];
  snippets?: SnippetRecord[];
  hostPrefs?: TeamHostPrefsRecord[];
  secretsByRef?: Record<string, LoadedManagedSecretPayload>;
  hostCredentials?: Record<string, TeamHostCredentials>;
}): void {
  useMobileAppStore.setState({
    syncOutbox: [],
    teamVaults: [
      {
        id: "team-1",
        name: "Acme",
        role: "member",
        wrappedTeamDek: "wrapped",
        state: "ready",
        errorMessage: null,
        hosts: options.hosts,
        groups: [],
        knownHosts: options.knownHosts ?? [],
        awsProfiles: options.awsProfiles ?? [],
        tailnets: [],
        snippets: options.snippets ?? [],
        hostPrefs: options.hostPrefs ?? [],
      },
    ],
    teamSecrets: {
      "team-1": {
        secretsByRef: options.secretsByRef ?? {},
        hostCredentials: options.hostCredentials ?? {},
      },
    },
  });
}
