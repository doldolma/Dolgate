import { randomBytes } from '@noble/ciphers/utils.js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Keychain from 'react-native-keychain';
import { Platform } from 'react-native';
import type {
  AccountPasswordState,
  AuthSession,
  AuthState,
  ManagedSecretPayload,
  SyncStatus,
  ServerInfoResponse,
  VaultKdfDescriptor,
  VaultCacheRecord,
  VaultCacheOwner,
} from '@dolssh/shared-core';
import {
  normalizeServerUrl,
  parseVaultCacheRecord,
  type HostSecretInput,
  type MobileSettings,
} from '@dolssh/shared-core';
import { APP_VERSION } from './app-metadata';
import type { FormerSecrets } from '../store/former-vaults';
import { getServerUrlValidationMessage } from '../i18n/shared-messages';
import { getAppLocale, t } from '../i18n';

export const DEFAULT_SERVER_URL = 'https://ssh.doldolma.com';
export const AUTH_REDIRECT_URI = 'dolgate://auth/callback';
export const AUTH_CLIENT_ID = 'dolgate-mobile';
export const AWS_SSO_APP_CALLBACK_URI = 'dolgate://aws-sso/callback';
// 스토어 메타데이터에 등록한 것과 같은 처리방침 문서. App Store 심사 가이드라인 5.1.1(i)
// 은 스토어 필드와 **앱 안** 양쪽에서 접근 가능해야 한다고 요구한다.
export const PRIVACY_POLICY_URL =
  'https://github.com/doldolma/dolgate/blob/main/PRIVACY.md';

const AUTH_SESSION_SERVICE = 'dolgate.mobile.auth-session';
const CLIENT_INSTALLATION_ID_SERVICE = 'dolgate.mobile.client-installation-id';
// E2EE 볼트(v2)의 잠금해제된 DEK. 동기화 암호 입력 후 캐시해 재입력을 없앤다.
const VAULT_DEK_SERVICE = 'dolgate.mobile.vault-dek';
// 완전한 v2 cache record. 기존 서비스는 구버전 앱 downgrade 호환을 위해 계속 이중 기록한다.
const VAULT_CACHE_V2_SERVICE = 'dolgate.mobile.vault-cache-v2';
// 키체인 username 필드에 DEK 세대(epoch)를 함께 넣을 때 쓰는 접두사.
// DEK 와 epoch 이 한 엔트리로 원자적으로 저장돼 둘이 어긋날 수 없다.
// 이전 포맷('dolgate' 초기, 'dekid:*' dekId 시절)은 epoch 없음(null)으로 읽는다 —
// verifier 가 정체성을 증명하므로 epoch 부재는 순서 비교 불가일 뿐 위험하지 않다.
const VAULT_EPOCH_USERNAME_PREFIX = 'epoch:';
export const VAULT_MUTATION_TIMEOUT_MS = 30_000;
// 모듈 로드 시점에는 i18n 초기화 전이고 언어를 바꿔도 갱신되지 않으므로 호출 시점에 번역한다.
export function getVaultMutationTimeoutMessage(): string {
  return t('mobileLib.vaultRequestTimeout');
}
export const ACCOUNT_PASSWORD_REQUEST_TIMEOUT_MS = 10_000;
export function getAccountPasswordRequestTimeoutMessage(): string {
  return t('mobileLib.passwordChangeTimeout');
}

const CLIENT_HEADER_NAME = 'X-Dolgate-Client';
const CLIENT_VERSION_HEADER_NAME = 'X-Dolgate-Client-Version';
const CLIENT_PLATFORM_HEADER_NAME = 'X-Dolgate-Platform';
const CLIENT_INSTALLATION_ID_HEADER_NAME = 'X-Dolgate-Client-Installation-Id';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    // 서버가 오류 종류 구분용으로 주는 code (예: vault_dek_mismatch).
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface FetchRequestOptions {
  timeoutMs?: number;
  timeoutMessage?: string;
}

export interface MobileServerPublicKeyInfo {
  host: string;
  port: number;
  remoteIp?: string;
  algorithm: string;
  fingerprintSha256: string;
  keyBase64: string;
}

export function createDefaultMobileSettings(): MobileSettings {
  return {
    serverUrl: DEFAULT_SERVER_URL,
    theme: 'system',
    language: 'system',
    terminalAutocompleteEnabled: true,
    subshellReinjectPatterns: [],
  };
}

export function createDefaultSyncStatus(): SyncStatus {
  return {
    status: 'idle',
    pendingPush: false,
    lastSuccessfulSyncAt: null,
    errorMessage: null,
    awsSsmServerSupport: 'unknown',
    awsSftpServerSupport: 'unknown',
    vaultE2eeServerSupport: 'unknown',
  };
}

export function createUnauthenticatedState(): AuthState {
  return {
    status: 'unauthenticated',
    session: null,
    offline: null,
    errorMessage: null,
  };
}

export function buildBrowserLoginUrl(serverUrl: string, state: string): string {
  const normalized = normalizeServerUrl(serverUrl);
  const loginUrl = new URL('/login', normalized);
  loginUrl.searchParams.set('client', AUTH_CLIENT_ID);
  loginUrl.searchParams.set('redirect_uri', AUTH_REDIRECT_URI);
  loginUrl.searchParams.set('state', state);
  loginUrl.searchParams.set('platform', resolveMobileClientPlatform());
  // 로그인 페이지가 앱과 같은 언어로 뜨게 한다. 서버는 이 값이 없으면 브라우저 언어
  // (Accept-Language)를 따른다.
  loginUrl.searchParams.set('lang', getAppLocale());
  return loginUrl.toString();
}

export function createRandomStateToken(): string {
  return `state-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createLocalId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function createInstallationId(): string {
  return createRandomUuid();
}

/** 표준형 UUID(v4). 서버가 id 로 표준형만 받는 곳(팀 기록 등)에 쓴다. */
export function createRandomUuid(): string {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, value =>
    value.toString(16).padStart(2, '0'),
  ).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function resolveMobileClientPlatform(): string {
  if (Platform.OS === 'ios' || Platform.OS === 'android') {
    return Platform.OS;
  }
  return 'unknown';
}

export function formatRelativeTime(input: string | null | undefined): string {
  if (!input) {
    return t('mobileLib.justNow');
  }

  const value = new Date(input).getTime();
  if (Number.isNaN(value)) {
    return t('mobileLib.justNow');
  }

  const diffMs = Date.now() - value;
  const diffMinutes = Math.floor(diffMs / 60_000);
  if (diffMinutes <= 0) {
    return t('mobileLib.justNow');
  }
  if (diffMinutes < 60) {
    return t('mobileLib.minutesAgo', { minutes: diffMinutes });
  }
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) {
    return t('mobileLib.hoursAgo', { hours: diffHours });
  }
  const diffDays = Math.floor(diffHours / 24);
  return t('mobileLib.daysAgo', { days: diffDays });
}

export function getSettingsValidationMessage(serverUrl: string): string | null {
  return getServerUrlValidationMessage(serverUrl);
}

/**
 * 세션과 그 세션을 준 서버. 갱신 토큰은 이 서버에만 보낸다 — 저장된 앱 상태를 못 읽어 설정의 서버 주소가
 * 기본값으로 돌아갔을 때, 앱이 다른 서버로 갱신 토큰을 보냈다. 저장 세션에도 함께 적는다(옛 저장 모양에는 없다 — 옛 앱이
 * 읽어도 모르는 칸일 뿐이다).
 */
export type IssuedAuthSession = AuthSession & { issuerServerUrl?: string };

/** 세션을 준 서버. 옛 저장 모양이면 null. */
export function sessionIssuerServerUrl(session: AuthSession): string | null {
  const issuer = (session as IssuedAuthSession).issuerServerUrl;
  return typeof issuer === 'string' && issuer ? issuer : null;
}

/** 그 서버가 세션을 준 서버인가. 어느 서버 것인지 모르는 옛 세션이면 참이다(부르는 쪽이 먼저 묶는다). */
export function isSessionServer(session: AuthSession, serverUrl: string): boolean {
  const issuer = sessionIssuerServerUrl(session);
  if (!issuer) {
    return true;
  }
  try {
    return normalizeServerUrl(issuer) === normalizeServerUrl(serverUrl);
  } catch {
    return false;
  }
}

export async function loadStoredAuthSession(): Promise<AuthSession | null> {
  const credentials = await Keychain.getGenericPassword({
    service: AUTH_SESSION_SERVICE,
  });
  if (!credentials) {
    return null;
  }

  try {
    return JSON.parse(credentials.password) as AuthSession;
  } catch {
    return null;
  }
}

export async function saveStoredAuthSession(
  session: AuthSession,
): Promise<void> {
  const saved = await Keychain.setGenericPassword('dolgate', JSON.stringify(session), {
    service: AUTH_SESSION_SERVICE,
    accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
  if (!saved) {
    throw new Error(t('mobileLib.sessionStoreFailed'));
  }
}

export async function clearStoredAuthSession(): Promise<void> {
  await Keychain.resetGenericPassword({
    service: AUTH_SESSION_SERVICE,
  });
}

/** 볼트마다 하나 두는 키체인 칸 — 비밀이 든 기록과 이 폰에만 두는 값(store/vault-storage.ts). */
export const vaultKeychain = {
  load: (vaultId: string) => readKeychain(vaultService(vaultId)),
  async save(vaultId: string, text: string): Promise<void> {
    const saved = await Keychain.setGenericPassword('dolgate', text, {
      service: vaultService(vaultId),
      accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    if (saved === false) {
      throw new Error('could not write to the keychain');
    }
  },
  async remove(vaultId: string): Promise<void> {
    await Keychain.resetGenericPassword({ service: vaultService(vaultId) });
  },
};

function vaultService(vaultId: string): string {
  return `dolgate.mobile.vault.${vaultId}`;
}

async function readKeychain(service: string): Promise<string | null> {
  const found = await Keychain.getGenericPassword({ service });
  return found ? found.password : null;
}

/** 옛 앱(1.10.1 까지)이 볼트의 비밀값을 두던 칸. */
const FORMER_SERVICES = {
  secretsByRef: 'dolgate.mobile.managed-secrets',
  awsProfiles: 'dolgate.mobile.managed-aws-profiles',
  tailnets: 'dolgate.mobile.managed-tailnets',
  teams: 'dolgate.mobile.team-secrets',
} as const;

export async function readFormerKeychain(): Promise<FormerSecrets> {
  const read = async <T>(service: string, empty: T): Promise<T> => {
    const text = await readKeychain(service);
    try {
      return text ? (JSON.parse(text) as T) : empty;
    } catch {
      return empty;
    }
  };
  const [secretsByRef, awsProfiles, tailnets, teams] = await Promise.all([
    read<FormerSecrets['secretsByRef']>(FORMER_SERVICES.secretsByRef, {}),
    read<FormerSecrets['awsProfiles']>(FORMER_SERVICES.awsProfiles, []),
    read<FormerSecrets['tailnets']>(FORMER_SERVICES.tailnets, []),
    read<FormerSecrets['teams']>(FORMER_SERVICES.teams, {}),
  ]);
  return { secretsByRef, awsProfiles, tailnets, teams };
}

export async function clearFormerKeychain(): Promise<void> {
  await Promise.all(Object.values(FORMER_SERVICES).map(service => Keychain.resetGenericPassword({ service })));
}

export async function loadStoredClientInstallationId(): Promise<string | null> {
  const credentials = await Keychain.getGenericPassword({
    service: CLIENT_INSTALLATION_ID_SERVICE,
  });
  if (!credentials) {
    return null;
  }

  const installationId = credentials.password.trim();
  return installationId || null;
}

export async function saveStoredClientInstallationId(
  installationId: string,
): Promise<void> {
  await Keychain.setGenericPassword('dolgate', installationId, {
    service: CLIENT_INSTALLATION_ID_SERVICE,
    accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
}

// 설치 ID 는 불변이므로 한 번 확보하면 프로세스 수명 동안 재사용한다 — 매 sync 마다
// 키체인을 왕복하지 않는다. 실패한 promise 는 캐시에서 비워 다음 호출이 재시도한다.
let clientInstallationIdPromise: Promise<string> | null = null;

export function resetClientInstallationIdCacheForTests(): void {
  clientInstallationIdPromise = null;
}

export async function getOrCreateClientInstallationId(): Promise<string> {
  if (!clientInstallationIdPromise) {
    clientInstallationIdPromise = (async () => {
      const storedInstallationId = await loadStoredClientInstallationId();
      if (storedInstallationId) {
        return storedInstallationId;
      }
      const installationId = createInstallationId();
      await saveStoredClientInstallationId(installationId);
      return installationId;
    })().catch(error => {
      clientInstallationIdPromise = null;
      throw error;
    });
  }
  return clientInstallationIdPromise;
}

// 클라이언트 식별 헤더 — 세션 발급뿐 아니라 /sync 에도 실어, 서버의 v2 push 버전
// 게이트(426)가 최신 클라이언트를 구버전으로 오인하지 않게 한다.
export async function buildClientIdentificationHeaders(): Promise<
  Record<string, string>
> {
  return {
    [CLIENT_HEADER_NAME]: 'mobile',
    [CLIENT_VERSION_HEADER_NAME]: APP_VERSION,
    [CLIENT_PLATFORM_HEADER_NAME]: resolveMobileClientPlatform(),
    [CLIENT_INSTALLATION_ID_HEADER_NAME]:
      await getOrCreateClientInstallationId(),
  };
}

async function buildAuthRequestHeaders(): Promise<Record<string, string>> {
  return {
    'content-type': 'application/json',
    ...(await buildClientIdentificationHeaders()),
  };
}

export async function fetchExchangeSession(
  serverUrl: string,
  code: string,
): Promise<IssuedAuthSession> {
  const session = await fetchJson<AuthSession>(
    new URL('/auth/exchange', normalizeServerUrl(serverUrl)).toString(),
    {
      method: 'POST',
      headers: await buildAuthRequestHeaders(),
      body: JSON.stringify({ code }),
    },
  );
  // 받은 서버를 세션에 적는다 — 요청 사이 설정이 바뀌어도 이 세션은 이 서버 것이다(IssuedAuthSession 주석).
  return { ...session, issuerServerUrl: normalizeServerUrl(serverUrl) };
}

/** 토큰 갱신 하나의 상한. 답이 오지 않는 갱신을 기다리는 동안은 동기화도 함께 선다. */
const SESSION_REFRESH_TIMEOUT_MS = 60_000;

export async function refreshAuthSession(
  serverUrl: string,
  session: AuthSession,
  options: FetchRequestOptions = { timeoutMs: SESSION_REFRESH_TIMEOUT_MS },
): Promise<IssuedAuthSession> {
  // 갱신 토큰은 그 세션을 준 서버에만 보낸다(IssuedAuthSession 주석).
  if (!isSessionServer(session, serverUrl)) {
    throw new Error(t('mobileLib.sessionServerMismatch'));
  }
  const refreshed = await fetchJson<AuthSession>(
    new URL('/auth/refresh', normalizeServerUrl(serverUrl)).toString(),
    {
      method: 'POST',
      headers: await buildAuthRequestHeaders(),
      body: JSON.stringify({
        refreshToken: session.tokens.refreshToken,
      }),
    },
    options,
  );
  return { ...refreshed, issuerServerUrl: normalizeServerUrl(serverUrl) };
}

export async function logoutRemoteSession(
  serverUrl: string,
  session: AuthSession | null,
): Promise<void> {
  // 다른 서버에는 갱신 토큰을 보내지 않는다(IssuedAuthSession 주석) — 로그아웃은 이 기기에서만 끝난다.
  if (!session?.tokens.refreshToken || !isSessionServer(session, serverUrl)) {
    return;
  }

  await fetchEmpty(
    new URL('/auth/logout', normalizeServerUrl(serverUrl)).toString(),
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        refreshToken: session.tokens.refreshToken,
      }),
    },
  );
}

export interface VaultSetupRequestBody {
  wrappedDekBase64: string;
  // DEK 공개 검증자(HMAC) — 설정(POST)에는 필수, 암호 변경(PUT)에는 선택(verifier 이전
  // 볼트의 지연 백필). 다른 기기들이 캐시 DEK 를 로컬 검증하는 근거다.
  dekVerifierBase64?: string;
  kdf: VaultKdfDescriptor;
  expectedEpoch: number;
  expectedDekVerifierBase64?: string;
  expectedWrapRevision?: number;
}

// POST/PUT /auth/vault 응답 — 시작/유지된 DEK 세대(epoch). 구 서버는 204/{dekId}를
// 주므로 null(epoch 0 취급).
export interface VaultMutationResult {
  epoch: number | null;
  wrapRevision: number | null;
}

async function fetchVaultMutation(
  url: string,
  init: RequestInit,
): Promise<VaultMutationResult> {
  const response = await fetchWithOptions(url, init, {
    timeoutMs: VAULT_MUTATION_TIMEOUT_MS,
    timeoutMessage: getVaultMutationTimeoutMessage(),
  });
  if (!response.ok) {
    throw await toApiError(response);
  }
  if (response.status === 204) {
    return { epoch: null, wrapRevision: null };
  }
  try {
    const parsed = (await response.json()) as {
      epoch?: unknown;
      wrapRevision?: unknown;
    };
    return {
      epoch:
        typeof parsed.epoch === 'number' && Number.isSafeInteger(parsed.epoch)
          ? parsed.epoch
          : null,
      wrapRevision:
        typeof parsed.wrapRevision === 'number' &&
        Number.isSafeInteger(parsed.wrapRevision)
          ? parsed.wrapRevision
          : null,
    };
  } catch {
    return { epoch: null, wrapRevision: null };
  }
}

// E2EE 볼트 설정 — 동기화 암호로 감싼 DEK 를 서버에 저장한다(서버는 복호화 불가).
// 이미 다른 기기가 설정했으면 409 를 돌려주고, 클라이언트는 잠금해제 플로우로 전환한다.
export async function postVaultSetup(
  serverUrl: string,
  accessToken: string,
  body: VaultSetupRequestBody,
): Promise<VaultMutationResult> {
  return fetchVaultMutation(
    new URL('/auth/vault', normalizeServerUrl(serverUrl)).toString(),
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
}

// 동기화 암호 변경(rewrap) — DEK 는 그대로라 다른 기기의 캐시는 계속 유효하다.
export async function putVaultRewrap(
  serverUrl: string,
  accessToken: string,
  body: VaultSetupRequestBody,
): Promise<VaultMutationResult> {
  return fetchVaultMutation(
    new URL('/auth/vault', normalizeServerUrl(serverUrl)).toString(),
    {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
}

// 볼트 초기화 — 동기화 암호 분실 최후 수단. 서버의 볼트와 모든 sync 데이터가 삭제된다.
export async function postVaultReset(
  serverUrl: string,
  accessToken: string,
  expectedEpoch: number,
): Promise<VaultMutationResult> {
  return fetchVaultMutation(
    new URL('/auth/vault/reset', normalizeServerUrl(serverUrl)).toString(),
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ expectedEpoch }),
    },
  );
}

// 새 동기화 암호로 초기화 — 지우기와 새 볼트 설정을 한 번에 한다(본문은 설정과 같은 모양). 다른 기기는 "볼트 없음"
// 사이를 보지 않고 곧바로 새 암호의 잠금 해제로 간다. 이 기능을 모르는 옛 서버는 지우기만 하고 wrapRevision 없이
// 답한다 — 부르는 쪽이 그걸 보고 설정(postVaultSetup)을 이어서 보낸다.
export async function postVaultResetWithKey(
  serverUrl: string,
  accessToken: string,
  body: VaultSetupRequestBody,
): Promise<VaultMutationResult> {
  return fetchVaultMutation(
    new URL('/auth/vault/reset', normalizeServerUrl(serverUrl)).toString(),
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
}

export interface StoredVaultDek {
  dekBase64: string;
  owner?: VaultCacheOwner;
  // DEK 세대 — 세션 descriptor 의 epoch 과 크기 비교해 낡은 descriptor 를 무시하고,
  // push fence 헤더로 보낸다. epoch 도입 이전 엔트리(dekId 시절 포함)는 null.
  epoch: number | null;
  wrapRevision: number | null;
  wrappedDekBase64?: string;
  kdf?: VaultKdfDescriptor;
  dekVerifierBase64?: string;
}

export async function loadStoredVaultDek(): Promise<StoredVaultDek | null> {
  const v2Credentials = await Keychain.getGenericPassword({
    service: VAULT_CACHE_V2_SERVICE,
  });
  if (v2Credentials) {
    const record = parseVaultCacheRecord(v2Credentials.password);
    if (record) {
      return {
        dekBase64: record.dekBase64,
        epoch: record.epoch,
        wrapRevision: record.wrapRevision ?? 0,
        owner: record.owner,
        wrappedDekBase64: record.wrappedDekBase64,
        kdf: record.kdf,
        dekVerifierBase64: record.dekVerifierBase64,
      };
    }
  }
  const credentials = await Keychain.getGenericPassword({
    service: VAULT_DEK_SERVICE,
  });
  if (!credentials) {
    return null;
  }
  const dekBase64 = credentials.password.trim();
  if (!dekBase64) {
    return null;
  }
  const username = credentials.username ?? '';
  if (username.startsWith(VAULT_EPOCH_USERNAME_PREFIX)) {
    const parsed = Number(username.slice(VAULT_EPOCH_USERNAME_PREFIX.length));
    return {
      dekBase64,
      epoch: Number.isSafeInteger(parsed) ? parsed : null,
      wrapRevision: null,
    };
  }
  // 이전 포맷: 'dolgate'(초기) 또는 'dekid:*'(dekId 시절) — epoch 없음.
  return { dekBase64, epoch: null, wrapRevision: null };
}

export async function saveStoredVaultDek(
  dekBase64: string,
  epoch: number | null | undefined,
  owner: VaultCacheOwner,
  descriptor?: {
    wrappedDekBase64: string;
    kdf: VaultKdfDescriptor;
    dekVerifierBase64: string;
    wrapRevision: number;
  },
): Promise<void> {
  if (typeof epoch === 'number' && Number.isSafeInteger(epoch)) {
    const record: VaultCacheRecord = {
      version: 2,
      owner,
      dekBase64,
      epoch,
      wrapRevision: descriptor?.wrapRevision ?? 0,
      ...(descriptor
        ? {
            wrappedDekBase64: descriptor.wrappedDekBase64,
            kdf: descriptor.kdf,
            dekVerifierBase64: descriptor.dekVerifierBase64,
          }
        : {}),
    };
    const saved = await Keychain.setGenericPassword(
      'vault-cache:2',
      JSON.stringify(record),
      {
        service: VAULT_CACHE_V2_SERVICE,
        accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      },
    );
    if (!saved) {
      throw new Error(t('mobileLib.vaultKeyStoreFailed'));
    }
  } else {
    // epoch 없는 아주 오래된 캐시는 owner까지 원자적으로 묶을 수 없으므로 v2 레코드를
    // 남기지 않는다. 현재 서버의 v1/v2 descriptor를 받으면 즉시 epoch 포함 형식으로 승격된다.
    await Keychain.resetGenericPassword({
      service: VAULT_CACHE_V2_SERVICE,
    });
  }
  // epoch 을 username 필드에 함께 넣어 DEK 와 한 엔트리로 원자적으로 저장한다.
  const username =
    typeof epoch === 'number' && Number.isSafeInteger(epoch)
      ? `${VAULT_EPOCH_USERNAME_PREFIX}${epoch}`
      : 'dolgate';
  const hasV2Cache = typeof epoch === 'number' && Number.isSafeInteger(epoch);
  try {
    const legacySaved = await Keychain.setGenericPassword(username, dekBase64, {
      service: VAULT_DEK_SERVICE,
      accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
    if (!legacySaved && !hasV2Cache) {
      throw new Error(t('mobileLib.vaultKeyStoreFailed'));
    }
  } catch (error) {
    if (!hasV2Cache) {
      throw error;
    }
  }
}

export async function clearStoredVaultDek(): Promise<void> {
  // 한 서비스 정리 실패가 다른 서비스 정리를 막지 않게 한다. reset/logout의 서버 상태는
  // 이미 커밋됐을 수 있으므로 로컬 Keychain 오류를 전체 작업 실패로 승격하지 않는다.
  await Promise.allSettled([
    Keychain.resetGenericPassword({ service: VAULT_CACHE_V2_SERVICE }),
    Keychain.resetGenericPassword({ service: VAULT_DEK_SERVICE }),
  ]);
}

// 회원 탈퇴 — 서버의 모든 사용자 데이터(계정·vault 키·sync 레코드)를 즉시 영구 삭제한다.
export async function deleteRemoteAccount(
  serverUrl: string,
  accessToken: string,
): Promise<void> {
  await fetchEmpty(
    new URL('/auth/account', normalizeServerUrl(serverUrl)).toString(),
    {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    },
  );
}

export async function changeRemoteAccountPassword(
  serverUrl: string,
  accessToken: string,
  refreshToken: string,
  currentPassword: string,
  newPassword: string,
): Promise<{ passwordState: AccountPasswordState }> {
  return fetchJson<{ passwordState: AccountPasswordState }>(
    new URL('/auth/account/password', normalizeServerUrl(serverUrl)).toString(),
    {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ currentPassword, newPassword, refreshToken }),
    },
    {
      timeoutMs: ACCOUNT_PASSWORD_REQUEST_TIMEOUT_MS,
      timeoutMessage: getAccountPasswordRequestTimeoutMessage(),
    },
  );
}

export async function fetchServerInfo(
  serverUrl: string,
): Promise<ServerInfoResponse> {
  return fetchJson<ServerInfoResponse>(
    new URL('/api/info', normalizeServerUrl(serverUrl)).toString(),
  );
}

/** 요청 창에 넣은 값을 있던 자격 증명에 얹는다. 비운 칸은 있던 값이다. 키를 새로 넣었으면 앞 키에 딸린 것(공개키 등)은 버린다. */
export function mergePromptedSecrets(
  previous: ManagedSecretPayload | null,
  secretRef: string,
  hostLabel: string,
  prompt: HostSecretInput,
): Omit<ManagedSecretPayload, 'updatedAt'> {
  const newKey = prompt.privateKeyPem && prompt.privateKeyPem !== previous?.privateKeyPem;
  return {
    ...(newKey ? { kind: previous?.kind } : previous),
    secretRef,
    label: previous?.label ?? `${hostLabel} credentials`,
    password: prompt.password ?? previous?.password,
    passphrase: prompt.passphrase ?? previous?.passphrase,
    privateKeyPem: prompt.privateKeyPem ?? previous?.privateKeyPem,
    certificateText: prompt.certificateText ?? previous?.certificateText,
  };
}

export function sanitizeTerminalSnapshot(input: string): string {
  return input.replace(/\u0000/g, '').replace(/\r/g, '');
}

async function fetchJson<T>(
  url: string,
  init?: RequestInit,
  options?: FetchRequestOptions,
): Promise<T> {
  const response = await fetchWithOptions(url, init, options);
  if (!response.ok) {
    throw await toApiError(response);
  }
  return (await response.json()) as T;
}

async function fetchEmpty(
  url: string,
  init?: RequestInit,
  options?: FetchRequestOptions,
): Promise<void> {
  const response = await fetchWithOptions(url, init, options);
  if (!response.ok) {
    throw await toApiError(response);
  }
}

export async function fetchWithOptions(
  url: string,
  init?: RequestInit,
  options?: FetchRequestOptions,
): Promise<Response> {
  if (!options?.timeoutMs || options.timeoutMs <= 0) {
    return fetch(url, init);
  }

  const controller = new AbortController();
  const timeoutError = new Error(
    options.timeoutMessage ?? t('mobileLib.requestTimeout'),
  );
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timeoutError);
    }, options.timeoutMs);
  });

  try {
    return await Promise.race([
      fetch(url, {
        ...init,
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);
  } catch (error) {
    if (error === timeoutError || (error instanceof Error && error.name === 'AbortError')) {
      throw timeoutError;
    }
    throw error;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function toApiError(response: Response): Promise<ApiError> {
  const raw = await response.text();
  const trimmed = raw.trim();
  let code: string | undefined;
  try {
    const parsed = JSON.parse(trimmed) as { code?: unknown };
    if (typeof parsed.code === 'string' && parsed.code) {
      code = parsed.code;
    }
  } catch {
    // JSON 이 아니면 code 없음.
  }
  const message =
    extractApiErrorMessage(trimmed) ||
    t('mobileLib.requestFailed', { status: response.status });
  return new ApiError(message, response.status, code);
}

// 서버(sync-api)는 오류를 늘 JSON 의 error 로 준다. 그 밖의 본문 — 앞단 프록시가 대신 준 502·429 의 HTML 같은 것 —
// 은 서버가 한 말이 아니고 화면에 그대로 보일 글도 아니라서 쓰지 않는다. 부르는 쪽이 상태 번호가 든 문구로 바꾼다.
// (예전에는 nginx 의 502 HTML 이 로그인 화면 오류 칸에 그대로 찍혔다.)
function extractApiErrorMessage(raw: string): string | null {
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as { error?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
  } catch {
    return null;
  }

  return null;
}

export { AsyncStorage, Keychain };
