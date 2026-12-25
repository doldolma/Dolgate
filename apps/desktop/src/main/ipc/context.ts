import type { McpHostRuleStore } from "../mcp-host-rules";
import type {
  ActivityLogRecord,
  AppSettings,
  AwsSftpDiagnosticDetails,
  AwsSftpDiagnosticReasonCode,
  ConnectAttemptSecrets,
  DesktopBootstrapSnapshot,
  DesktopConnectInput,
  DesktopLocalConnectInput,
  DesktopSftpConnectInput,
  DesktopSyncedWorkspaceSnapshot,
  DesktopWindowState,
  DnsOverrideDraft,
  DnsOverrideResolvedRecord,
  HostContainerRuntime,
  HostDraft,
  HostKeyProbeResult,
  HostRecord,
  HostSecretInput,
  KeyboardInteractiveRespondInput,
  KnownHostProbeInput,
  ManagedSecretPayload,
  PortForwardDraft,
  PortForwardRuntimeRecord,
  ResolvedJumpHost,
  SshKeyGenerateInput,
  SshKeyInstallInput,
  SshKeyInstallResult,
  SshKeyMaterialResult,
  SshCertificateInfo,
} from "@shared";
import type { BrowserWindow, WebContents } from "electron";
import type { AuthService } from "../auth-service";
import type { AwsSsmTunnelService } from "../aws-ssm-tunnel-service";
import type { AiService } from "../ai-service";
import type { AwsService } from "../aws-service";
import type { CoreManager } from "../core-manager";
import type {
  ActivityLogRepository,
  DnsOverrideRepository,
  GroupRepository,
  HostRepository,
  KnownHostRepository,
  PortForwardRepository,
  SecretMetadataRepository,
  SettingsRepository,
  TailnetRepository,
  SnippetRepository,
  SavedWorkspaceRepository,
  SyncOutboxRepository,
} from "../database";
import type { LocalFileService } from "../file-service";
import type { HostsOverrideManager } from "../hosts-override-manager";
import type { OpenSshImportService } from "../openssh-import-service";
import type { PortForwardLifecycleLogger } from "../port-forward-lifecycle-logger";
import type { SecretStore } from "../secret-store";
import type { SessionReplayService } from "../session-replay-service";
import type { SessionShareService } from "../session-share-service";
import type { SyncService } from "../sync-service";
import type { TeamService } from "../team-service";
import type { TeamHistoryService } from "../team-history-service";
import type { PersonalHistoryService } from "../personal-history-service";
import type { TermiusImportService } from "../termius-import-service";
import type { UpdateService } from "../update-service";
import type { VaultCatalog, VaultScope } from "../vault-catalog";
import type { VaultHistoryService } from "../vault-history-service";
import type { WarpgateService } from "../warpgate-service";
import type { XshellImportService } from "../xshell-import-service";

export type SshHostRecord = Extract<HostRecord, { kind: "ssh" }>;

/** SSH 로 붙을 때 쓸 자격 증명 — 사용자 이름·인증 방식·비밀값. SSH 계열 접속 경로는 모두 이것을 쓴다. */
/** 붙은 뒤 제자리에 저장할 한 홉의 요청 창 값(점프 호스트). */
export interface PendingHopSecret {
  hostId: string;
  label: string;
  secrets: HostSecretInput;
  username?: string | null;
}

export interface ResolvedSshAuth {
  username: string;
  authType: SshHostRecord["authType"];
  secrets: HostSecretInput;
  /** 요청 창에서 넣은 값이 들어왔다 — 접속에 성공하면 저장한다. */
  shouldPersistHostSecret: boolean;
  /** 요청 창에서 넣은 사용자 이름(이번 시도에 쓴다). 넣지 않았으면 null. */
  typedUsername: string | null;
}
export type SftpCompatibleHostRecord = Extract<
  HostRecord,
  { kind: "ssh" | "warpgate-ssh" | "aws-ec2" }
>;
export type AwsEc2HostRecord = Extract<HostRecord, { kind: "aws-ec2" }>;
export type AwsEcsHostRecord = Extract<HostRecord, { kind: "aws-ecs" }>;

/**
 * 신뢰 키를 찾을 대상.
 *
 * known hosts 는 주소로 찾지만, 어느 볼트의 known hosts 에서 찾을지는 호스트가 정한다 — 같은 주소가
 * 개인과 팀에 따로 있을 수 있다. 그래서 그 호스트의 id 가 함께 와야 한다.
 */
export interface TrustedHostKeyTarget {
  id: string;
  hostname: string;
  port: number;
  tailnetId?: string | null;
}

export type AwsSftpProgressStage =
  | "loading-instance-metadata"
  | "checking-profile"
  | "browser-login"
  | "checking-ssm"
  | "probing-host-key"
  | "generating-key"
  | "sending-public-key"
  | "opening-tunnel"
  | "connecting-sftp";

export type AwsConnectionProgressStage =
  | AwsSftpProgressStage
  | "connecting-containers";

export type AwsConnectionProgressEmitter = (event: {
  endpointId: string;
  hostId: string;
  stage: AwsConnectionProgressStage;
  message: string;
  reasonCode?: AwsSftpDiagnosticReasonCode;
  diagnosticId?: string;
  details?: AwsSftpDiagnosticDetails;
}) => void;

export interface MainIpcContext {
  /** 호스트를 읽을 때는 이것을 쓴다(쓰기는 아직 hosts). */
  vaults: VaultCatalog;
  hosts: HostRepository;
  groups: GroupRepository;
  settings: SettingsRepository;
  tailnets: TailnetRepository;
  portForwards: PortForwardRepository;
  dnsOverrides: DnsOverrideRepository;
  snippets: SnippetRepository;
  savedWorkspaces: SavedWorkspaceRepository;
  knownHosts: KnownHostRepository;
  activityLogs: ActivityLogRepository;
  secretMetadata: SecretMetadataRepository;
  syncOutbox: SyncOutboxRepository;
  /** MCP 호스트 권한 규칙(개인 설정). 없으면 규칙이 없는 것(모두 허용)으로 본다. */
  mcpHostRules?: McpHostRuleStore;
  secretStore: SecretStore;
  awsService: AwsService;
  awsSsmTunnelService: AwsSsmTunnelService;
  warpgateService: WarpgateService;
  coreManager: CoreManager;
  hostsOverrideManager: HostsOverrideManager;
  updater: UpdateService;
  authService: AuthService;
  syncService: SyncService;
  /** 팀 볼트 관리(만들기·멤버·초대 링크·참여). */
  teams: TeamService;
  /** 팀 기록(서버의 팀 기록 읽기·녹화 상태). 시험에서는 없을 수 있다. */
  teamHistory?: TeamHistoryService;
  /** 개인 기록·리플레이 동기화(다른 기기의 개인 기록 합치기, 설정). 시험에서는 없을 수 있다. */
  personalHistory?: PersonalHistoryService;
  /** 볼트 이력 보기와 복원. 시험에서는 없을 수 있다. */
  vaultHistory?: VaultHistoryService;
  termiusImportService: TermiusImportService;
  opensshImportService: OpenSshImportService;
  xshellImportService: XshellImportService;
  sessionShareService: SessionShareService;
  sessionReplayService: SessionReplayService;
  aiService: AiService;
  localFiles: LocalFileService;
  portForwardLifecycleLogger: PortForwardLifecycleLogger;
  queueSync: () => void;
  /** 저장하기 전에 못 받은 것을 받는다(길어야 2초). 다 받은 상태면 바로 풀린다. 저장 창구는 handleSave 가 부른다. */
  pullFirst: () => Promise<void>;
  /** 화면의 기록 목록 — 이 기기의 기록에 다른 기기의 개인 기록을 합친다. 앱을 켤 때도 다시 읽을 때도 이것이다. */
  listActivityLogs: () => ActivityLogRecord[];
  getInitialBootstrapSnapshot: (
    ownerWebContentsId?: number,
  ) => Promise<DesktopBootstrapSnapshot>;
  getSyncedWorkspaceSnapshot: () => Promise<DesktopSyncedWorkspaceSnapshot>;
  listPortForwardSnapshot: () => {
    rules: ReturnType<PortForwardRepository["list"]>;
    runtimes: ReturnType<CoreManager["listPortForwardRuntimes"]>;
  };
  listResolvedDnsOverrides: () => DnsOverrideResolvedRecord[];
  emitSftpConnectionProgress: AwsConnectionProgressEmitter;
  emitSftpConnectionFailureProgress: (input: {
    endpointId: string;
    host: AwsEc2HostRecord;
    stage: AwsSftpProgressStage;
    error: unknown;
    reasonCode?: AwsSftpDiagnosticReasonCode;
    details?: AwsSftpDiagnosticDetails;
    emitProgress?: AwsConnectionProgressEmitter;
  }) => Error;
  emitContainersConnectionProgress: AwsConnectionProgressEmitter;
  pendingSessionSecrets: Map<
    string,
    {
      hostId: string;
      label: string;
      secrets: HostSecretInput;
      /** 요청 창에서 넣은 사용자 이름. 붙으면 그 자리(개인=호스트, 팀=내 칸)에 저장한다. */
      username?: string | null;
      /** 요청 창에서 넣은 점프 호스트의 값. 붙으면 홉마다 그 자리에 저장한다. */
      jumps?: PendingHopSecret[];
    }
  >;
  trackAwsSftpTunnelRuntime: (endpointId: string, runtimeId: string) => void;
  trackAwsContainerShellTunnelRuntime: (
    sessionId: string,
    runtimeId: string,
  ) => void;
  stopAwsSftpTunnelForEndpoint: (endpointId: string) => Promise<void>;
  buildContainersEndpointId: (hostId: string) => string;
  buildContainerPortForwardEndpointId: (
    hostId: string,
    ruleId: string,
  ) => string;
  stopAwsContainersTunnelForEndpoint: (endpointId: string) => Promise<void>;
  moveAwsContainersTunnelRuntime: (
    sourceKey: string,
    nextKey: string,
  ) => void;
  stopAwsContainerShellTunnelForSession: (sessionId: string) => Promise<void>;
  storeAwsSftpPreflight: (
    endpointId: string,
    hydratedHost: AwsEc2HostRecord,
  ) => void;
  clearAwsSftpPreflight: (endpointId: string) => void;
  consumeAwsSftpPreflight: (
    endpointId: string,
    hostId: string,
  ) => AwsEc2HostRecord | null;
  rewriteActiveDnsOverrides: (
    runtimeOverride?: PortForwardRuntimeRecord[],
  ) => Promise<void>;
  stopPortForwardWithDnsOverrideCleanup: (ruleId: string) => Promise<void>;
  persistHostSpecificSecret: (
    hostId: string,
    label: string,
    secrets: HostSecretInput,
    typedUsername?: string | null,
  ) => Promise<string | null>;
  resolveAwsSftpPreflight: (input: {
    endpointId: string;
    host: AwsEc2HostRecord;
    allowBrowserLogin: boolean;
    signal?: AbortSignal;
    onLogin?: (active: boolean) => void;
    emitProgress?: AwsConnectionProgressEmitter;
  }) => Promise<AwsEc2HostRecord>;
  /**
   * attempt 는 요청 창에 넣은 값 — 붙을 때 쓰고, 붙으면 제자리에 저장한다. 넣은 값을 거절하면
   * CredentialsNeededError(connect-credentials.ts)를 던진다.
   */
  ensureContainersEndpoint: (
    host: SftpCompatibleHostRecord,
    endpointId?: string,
    attempt?: ConnectAttemptSecrets,
  ) => Promise<{
    endpointId: string;
    runtime: HostContainerRuntime | null;
    runtimeCommand: string | null;
    unsupportedReason: string | null;
    hydratedHost?: AwsEc2HostRecord | null;
  }>;
  startContainerTunnelRuntime: (input: {
    ruleId: string;
    host: SftpCompatibleHostRecord;
    containerId: string;
    /** 활동 로그 표시용 컨테이너 이름(패널이 이미 읽은 값). */
    containerName?: string | null;
    networkName: string;
    targetPort: number;
    bindAddress: string;
    bindPort: number;
    /** 패널이 이미 알고 있는 네트워크. 있으면 코어에 다시 묻지 않는다. */
    networks?: readonly { name: string; ipAddress: string }[];
    /** 요청 창에 넣은 값(컨테이너 연결에 쓴다 — ensureContainersEndpoint 의 attempt). */
    attempt?: ConnectAttemptSecrets;
  }) => Promise<unknown>;
  resolveWindowFromSender: (sender: WebContents) => BrowserWindow;
  buildWindowState: (window: BrowserWindow) => DesktopWindowState;
  emitWorkspaceChanged: (sender?: WebContents) => void;
  /** target 은 비밀값을 둘 볼트다(없으면 개인). 팀 호스트의 비밀값은 그 팀 볼트에 둔다. */
  persistSecret: (
    label: string,
    secrets?: HostSecretInput,
    target?: Pick<VaultScope, "secrets" | "secretMetadata">,
  ) => Promise<string | null>;
  persistImportedSecret: (
    label: string,
    secrets: HostSecretInput,
  ) => Promise<string | null>;
  loadSecrets: (secretRef?: string | null) => Promise<HostSecretInput>;
  /** RDP·VNC 처럼 비밀값만 읽는 접속. 팀 호스트는 내 자격 증명이 먼저다. */
  loadHostSecrets: (host: { id: string; secretRef?: string | null }) => Promise<HostSecretInput>;
  hasSecretValue: (secrets: HostSecretInput) => boolean;
  mergeSecrets: (
    current: HostSecretInput,
    patch: HostSecretInput,
  ) => HostSecretInput;
  /**
   * SSH 로 붙을 자격 증명. 호스트의 사용자 이름·인증 방식·비밀값을 따로 읽지 말고 이것을 쓴다 — 팀
   * 호스트는 내 자격 증명이 먼저다(작업 3).
   */
  resolveSshAuth: (host: SshHostRecord, secrets?: HostSecretInput) => Promise<ResolvedSshAuth>;
  // host.jumpHostId가 있으면 그 점프 호스트를 해석한 ResolvedJumpHost, 없으면
  // undefined를 돌려준다. 4개 connect 핸들러가 payload.jump로 실어 보낸다.
  // jumpSecrets 는 이번 시도에서 요청 창에 넣은 점프 호스트의 값(id → 값)이다.
  resolveJumpHostTarget: (
    host: SshHostRecord,
    jumpSecrets?: Record<string, HostSecretInput>,
  ) => Promise<ResolvedJumpHost | undefined>;
  resolveManagedPrivateKeyPem: (
    draft: HostDraft,
    nextSecrets: HostSecretInput | undefined,
    currentSecretRef: string | null,
  ) => Promise<string | undefined>;
  resolveManagedCertificateText: (
    draft: HostDraft,
    nextSecrets: HostSecretInput | undefined,
    currentSecretRef: string | null,
  ) => Promise<string | undefined>;
  inspectCertificate: (certificateText: string) => Promise<SshCertificateInfo>;
  generateSshKey: (input: SshKeyGenerateInput) => Promise<SshKeyMaterialResult>;
  resolveSshPublicKey: (
    secretRef: string,
    passphraseOverride?: string | null,
  ) => Promise<SshKeyMaterialResult>;
  installSshPublicKey: (
    input: SshKeyInstallInput,
  ) => Promise<SshKeyInstallResult>;
  inspectStoredCertificate: (input: {
    secretRef?: string | null;
    certificateText?: string | undefined;
  }) => Promise<SshCertificateInfo | null>;
  ensureCertificateAuthReady: (
    host: SshHostRecord,
    secrets: HostSecretInput,
    authType?: SshHostRecord["authType"],
  ) => Promise<SshCertificateInfo | null>;
  requireTrustedHostKey: (host: TrustedHostKeyTarget) => string;
  resolveTrustedHostKeys: (host: TrustedHostKeyTarget) => string[];
  requireTrustedHostKeys: (host: TrustedHostKeyTarget) => string[];
  /**
   * 이 호스트를 어느 tailnet 으로 보낼지. tailnet 이 없으면 빈 객체다.
   *
   * 기대 이름(tailnetName)까지 함께 넘기는 이유는, 코어가 실제로 붙은 tailnet 과 대조해
   * 다르면 연결을 거부해야 하기 때문이다 — 다른 계정으로 로그인해 엉뚱한 tailnet 의 동명
   * 머신에 붙는 것을 막는다. 그 이름은 tailnet 설정에만 있으므로 여기서 읽어 넣는다.
   */
  resolveTailnetRoute: (host: { id: string; tailnetId?: string | null }) => {
    tailnetId?: string;
    tailnetName?: string;
  };
  buildKnownSshDuplicateKeys: () => Set<string>;
  assertSshHost: (host: ReturnType<HostRepository["getById"]>) => void;
  assertSftpCompatibleHost: (
    host: ReturnType<HostRepository["getById"]>,
  ) => void;
  assertAwsEc2Host: (host: ReturnType<HostRepository["getById"]>) => void;
  assertAwsEcsHost: (host: ReturnType<HostRepository["getById"]>) => void;
  describeHostLabel: (host: HostDraft | HostRecord) => string;
  describeHostTarget: (
    host: HostDraft | ReturnType<HostRepository["getById"]>,
  ) => string | null;
  buildHostKeyProbeResult: (
    emitProgress: AwsConnectionProgressEmitter,
    input: KnownHostProbeInput,
    jump?: ResolvedJumpHost,
  ) => Promise<HostKeyProbeResult>;
  loadAwsHostSshMetadataRecord: (
    host: AwsEc2HostRecord,
  ) => Promise<AwsEc2HostRecord>;
  /** 이번 실행에서 마지막으로 그 EC2 호스트의 SSH 설정을 확인하지 못한 이유. 확인했거나 해 본 적 없으면 null. */
  awsSshMetadataErrorOf: (hostId: string) => string | null;
  normalizeEcsExecPermissionError: (error: unknown) => Error;
  createEphemeralAwsSftpKeyPair: () => {
    privateKeyPem: string;
    publicKey: string;
  };
  reserveLoopbackPort: () => Promise<number>;
  buildContainerShellCommand: (
    runtimeCommand: string,
    containerId: string,
  ) => string;
  formatSftpStageError: (
    stage: AwsSftpProgressStage,
    error: unknown,
    options?: {
      reasonCode?: AwsSftpDiagnosticReasonCode;
      diagnosticId?: string;
      details?: AwsSftpDiagnosticDetails;
    },
  ) => Error;
}

export interface DesktopSessionShellInput {
  connectInput: DesktopConnectInput;
  localConnectInput: DesktopLocalConnectInput;
  sftpConnectInput: DesktopSftpConnectInput;
  keyboardInteractiveInput: KeyboardInteractiveRespondInput;
  portForwardDraft: PortForwardDraft;
  dnsOverrideDraft: DnsOverrideDraft;
  keychainPayload: ManagedSecretPayload;
  appSettings: AppSettings;
}
