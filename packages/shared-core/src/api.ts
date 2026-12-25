// 인증 API가 반환하는 토큰 쌍이다.
export interface AuthTokenPair {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

// 데스크톱이 로그인 후 세션에 올려둘 최소 사용자 정보다.
export interface SessionUser {
  id: string;
  email: string;
  // 구버전 서버에서는 필드가 없으며 클라이언트가 관련 UI를 숨긴다.
  passwordState?: import('./account-password').AccountPasswordState;
}

// 동기화 암호 → KEK 유도 파라미터. 서버는 보관·배포만 하고 해석하지 않는다.
export interface VaultKdfDescriptor {
  algorithm: string;
  saltBase64: string;
  memoryKib: number;
  timeCost: number;
  parallelism: number;
}

// 서버가 세션 발급 시 돌려주는 vault descriptor 다.
// version 0: 볼트 없음(신규 유저) — 클라이언트가 동기화 암호 설정 플로우를 시작한다.
// version 1: 레거시 — 서버 보관 DEK 원문(keyBase64)을 그대로 내려준다.
// version 2: E2EE — 동기화 암호로 감싼 DEK(wrappedDekBase64)만 내려준다. 서버는 복호화 불가.
// version 이 없는 응답은 v2 도입 이전 서버 — v1 로 취급한다.
export interface VaultBootstrap {
  version?: number;
  keyBase64?: string;
  wrappedDekBase64?: string;
  // 계정은 이미 v2 floor인데 과거 배포에서 v1 행이 남은 복구 상태. 이 경우 v1 키로
  // 동기화하지 않고 즉시 E2EE 마이그레이션을 완료해야 한다.
  e2eeRequired?: boolean;
  // DEK 세대 번호(단조 증가). 초기화(reset)와 재설정이 각각 +1, 암호 변경(rewrap)은 유지.
  // 캐시한 epoch 과 크기 비교해 "낡은 descriptor 무시 / DEK 세대 교체 감지"를 순서 있게
  // 판별하고, push 시 fence 헤더로 보낸다. epoch 도입 이전 서버 응답에는 없다(0 취급).
  epoch?: number;
  // 같은 DEK 세대 안에서 wrapped DEK/KDF가 갱신된 순서다. 신규 v2는 1부터 시작하고,
  // 필드 도입 이전 v2 행/서버는 0으로 취급한다. rewrap만 +1 한다.
  wrapRevision?: number;
  // DEK 공개 검증자(HMAC-SHA256(key=DEK, msg=고정라벨), base64). 캐시한 DEK 로 같은 값을
  // 계산해 일치하면 그 DEK 가 이 볼트의 DEK 임이 증명된다. 도입 이전 볼트/서버에는 없다.
  dekVerifierBase64?: string;
  kdf?: VaultKdfDescriptor | null;
}

// POST/PUT /auth/vault 응답 — 방금 시작/유지된 DEK 세대(epoch)를 돌려준다.
export interface VaultMutationResponse {
  epoch?: number;
  wrapRevision?: number;
}

export interface OfflineLease {
  token: string;
  issuedAt: string;
  expiresAt: string;
  verificationPublicKeyPem: string;
}

// 로그인/교환/refresh 성공 시 desktop이 한 번에 받아야 하는 세션 정보다.
export interface AuthSession {
  user: SessionUser;
  tokens: AuthTokenPair;
  vaultBootstrap: VaultBootstrap;
  offlineLease: OfflineLease;
  syncServerTime: string;
}

// 브라우저 로그인 완료 후 desktop이 one-time code를 교환할 때 쓰는 본문이다.
export interface BrowserAuthExchangeRequest {
  code: string;
}

export type SyncKind =
  | 'groups'
  | 'hosts'
  | 'secrets'
  | 'knownHosts'
  | 'portForwards'
  | 'dnsOverrides'
  | 'preferences'
  | 'awsProfiles'
  | 'snippets'
  | 'workspaces'
  | 'tailnets'
  | 'historySettings'
  | 'mcpHostRules'
  | 'changes';

// 서버는 payload를 해석하지 않고 암호문 그대로 저장한다.
export interface SyncRecord {
  id: string;
  encrypted_payload: string;
  updated_at: string;
  deleted_at?: string | null;
}

// 동기화 조회/업서트 응답 본문.
export interface SyncPayloadV2 {
  groups: SyncRecord[];
  hosts: SyncRecord[];
  secrets: SyncRecord[];
  knownHosts: SyncRecord[];
  portForwards: SyncRecord[];
  dnsOverrides: SyncRecord[];
  preferences: SyncRecord[];
  awsProfiles: SyncRecord[];
  snippets: SyncRecord[];
  /** 저장된 데스크톱 split 배치. 모바일은 읽지 않고 빈 변경으로 보존한다. */
  workspaces: SyncRecord[];
  /** 서버는 kind 를 열거하지 않는다 — 항목 추가는 클라이언트만 고치면 된다. */
  tailnets: SyncRecord[];
  /**
   * 개인 기록·리플레이 동기화 설정(계정 단위, 레코드 하나: PersonalHistorySettingsRecord). 모르는 앱(옛 데스크톱·폰)은
   * 이 종류를 읽지도 올리지도 않는다 — `preferences` 에 함께 두면 옛 데스크톱이 그 레코드를 터미널 테마로 읽는다.
   * 폰은 다루지 않으므로 선택 칸이다(부분 push 에서 빈 것과 같다).
   */
  historySettings?: SyncRecord[];
  /**
   * MCP 호스트 권한(규칙 하나가 레코드 하나: McpHostRuleRecord). 데스크톱만 다룬다 — 폰과 옛 데스크톱은 이 종류를 읽지도
   * 올리지도 않는다(historySettings 와 같은 방식). 서버는 종류를 따로 가리지 않는다.
   */
  mcpHostRules?: SyncRecord[];
  /** 볼트 이력(줄 하나가 레코드 하나: ChangeLog, vault-changes.ts). 이력을 모르는 앱은 읽지도 올리지도 않는다. */
  changes?: SyncRecord[];
}

export interface ServerInfoResponse {
  serverVersion: string;
  capabilities: {
    sync: {
      awsProfiles: boolean;
      /**
       * 서버가 계정 데이터 수준(sync_data_floor)을 저장·판정하는가.
       *
       * 이 값이 없는 서버(자체 호스팅 옛 버전)에서는 클라이언트가 보내는 수준 헤더를 아무도
       * 읽지 않아, 옛 클라이언트를 막아 주는 장치가 조용히 없는 상태가 된다. 화면은 이 값으로
       * 그 보호가 필요한 기능(RDP 호스트 추가)을 닫는다.
       */
      dataFloor?: boolean;
      /**
       * 변경 대기(GET /sync/watch, 롱폴링)를 지원하는가. 없으면 30초 폴링으로 물러선다.
       */
      watch?: boolean;
      /**
       * 합친 감시(POST /sync/watch/all — 개인과 내 팀들을 한 요청으로 기다림)를 지원하는가. 없으면(옛 서버) 폰은
       * 개인 감시와 팀마다 감시를 따로 붙잡는다.
       */
      watchAll?: boolean;
      /**
       * 바뀐 것만 받기(GET /sync/changes, GET /teams/:id/sync/changes)를 지원하는가. 없으면(옛 서버) 볼트를 통째로
       * 받는다.
       */
      changes?: boolean;
    };
    sessions: {
      awsSsm: boolean;
      awsSftp?: boolean;
      awsSsoBrowserFlow?: boolean;
    };
    // v2 도입 이전 서버 응답에는 없다.
    vault?: {
      e2ee: boolean;
    };
    // 패스키(WebAuthn) 로그인 지원 여부. 도입 이전/미지원 서버 응답에는 없다.
    auth?: {
      webauthn: boolean;
    };
    // 팀 볼트 API(/teams, /invite)가 있는가. 도입 이전 서버 응답에는 없다.
    teams?: {
      enabled: boolean;
      /**
       * 팀 기록·녹화 API 와 그 한도(바이트). 없는 서버(옛 자체 호스팅)에서는 앱이 팀 기록·녹화를 올리지 않는다.
       */
      history?: {
        replayMaxCount: number;
        replayMaxBytes: number;
        replayMaxBytesPerRecording: number;
        segmentMaxBytes: number;
      };
    };
    /**
     * 개인 기록·녹화 API(/me/history)와 그 한도(바이트). 없는 서버(옛 자체 호스팅)에서는 앱이 개인 기록·리플레이 동기화를
     * 켜는 항목을 숨기고 올리지 않는다.
     */
    history?: {
      enabled: boolean;
      eventMaxCount: number;
      replayMaxCount: number;
      replayMaxBytes: number;
      replayMaxBytesPerRecording: number;
      segmentMaxBytes: number;
    };
  };
}

export interface AwsSftpHostKeyInfo {
  host: string;
  port: number;
  remoteIp?: string | null;
  algorithm: string;
  fingerprintSha256: string;
  keyBase64: string;
}

export interface AwsSftpCreateSessionRequest {
  hostId: string;
  label: string;
  profileName: string;
  region: string;
  instanceId: string;
  availabilityZone: string;
  sshUsername: string;
  sshPort: number;
  env: Record<string, string>;
  unsetEnv?: string[];
  trustedHostKeyBase64?: string | null;
  trustedHostKeysBase64?: string[] | null;
}

export interface AwsSftpSessionResponse {
  sessionId: string;
  path: string;
  connectedAt: string;
}

export interface AwsSftpHostKeyChallengeResponse {
  code: 'host_key_required' | 'host_key_mismatch';
  message: string;
  info: AwsSftpHostKeyInfo;
}

export interface AwsSftpDirectoryListResponse {
  path: string;
  entries: Array<{
    name: string;
    path: string;
    isDirectory: boolean;
    size: number;
    mtime: string;
    kind: 'folder' | 'file' | 'symlink' | 'unknown';
    permissions?: string;
  }>;
}

export interface AwsSftpReadChunkRequest {
  path: string;
  offset: number;
  length: number;
}

export interface AwsSftpReadChunkResponse {
  bytesBase64: string;
  bytesRead: number;
  eof: boolean;
}

export interface AwsSftpWriteChunkRequest {
  path: string;
  offset: number;
  bytesBase64: string;
}

export interface AwsTemporaryCredentialPayload {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiresAt?: string | null;
}

export interface AwsSsoMobileLoginStartRequest {
  targetProfileName: string;
  sourceProfileName: string;
  sourceProfileFingerprint: string;
  ssoStartUrl: string;
  ssoRegion: string;
  ssoAccountId: string;
  ssoRoleName: string;
  redirectUri: string;
}

export interface AwsSsoMobileLoginHandoffRequest {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

export type AwsSsoLoginState =
  | "pending"
  | "ready"
  | "cancelled"
  | "expired"
  | "error";

export interface AwsSsoMobileLoginStartResponse {
  loginId: string;
  status: AwsSsoLoginState;
  browserUrl?: string | null;
  expiresAt?: string | null;
  message?: string | null;
  credential?: AwsTemporaryCredentialPayload | null;
}

export interface AwsSsoMobileHandoffResponse {
  loginId: string;
  status: AwsSsoLoginState;
  expiresAt?: string | null;
  message?: string | null;
  credential?: AwsTemporaryCredentialPayload | null;
}
