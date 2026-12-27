import type { ReplayCommandScanResult, ReplaySnapshot } from "../common/replay/replay-command-scan";
import type {
  ActivityLogRecord,
  AiProviderId,
  AiSearchBackend,
  AppSettings,
  DnsOverrideDraft,
  DnsOverrideResolvedRecord,
  SavedWorkspaceDraft,
  SavedWorkspaceRecord,
  SnippetRecord,
  SnippetDraft,
  AwsSsmPortForwardTargetKind,
  AwsEc2InstanceSummary,
  AwsWindowsPasswordResult,
  AwsEcsClusterListItem,
  AwsEcsClusterSnapshot,
  AwsEcsTaskTunnelServiceDetails,
  AwsEcsTaskTunnelServiceSummary,
  AwsEcsClusterUtilizationSnapshot,
  AwsEcsServiceActionContext,
  AwsEcsServiceLogsSnapshot,
  AwsHostSshInspectionInput,
  AwsHostSshInspectionResult,
  AwsProfileCreateInput,
  AwsProfileDetails,
  AwsExternalProfileImportInput,
  AwsExternalProfileImportResult,
  AwsProfileRenameInput,
  AwsProfileRegionUpdateInput,
  AwsSsoProfilePrepareInput,
  AwsSsoProfilePrepareResult,
  AwsProfileStatus,
  AwsProfileSummary,
  AwsProfileUpdateInput,
  AuthState,
  AuthType,
  DesktopBootstrapSnapshot,
  DesktopSyncedWorkspaceSnapshot,
  KeyboardInteractiveChallenge,
  LoadedManagedSecretPayload,
  ManagedSecretPayload,
  OpenSshSnapshotFileInput,
  OpenSshImportResult,
  PasskeyCredential,
  OpenSshImportSelectionInput,
  OpenSshProbeResult,
  XshellSnapshotFolderInput,
  XshellImportResult,
  XshellImportSelectionInput,
  XshellProbeResult,
  HostKeyProbeResult,
  KnownHostRecord,
  TailnetRecord,
  KnownHostTrustInput,
  PortForwardDraft,
  PortForwardListSnapshot,
  PortForwardMode,
  PortForwardRuleRecord,
  PortForwardRuntimeEvent,
  PortForwardRuntimeRecord,
  ResolvedAwsConnectPayload,
  SessionReplayIndex,
  SessionReplaySegment,
  DirectoryListing,
  GroupRecord,
  GroupPathMutationResult,
  GroupRemoveMode,
  GroupRemoveResult,
  HostDraft,
  HostEnvVar,
  HostSecretInput,
  HostContainerAction,
  HostContainerDetails,
  HostContainerListResult,
  HostContainerLogsSnapshot,
  HostContainerLogSearchResult,
  HostContainerStatsSample,
  HostDetectedOs,
  NotesInput,
  HostRecord,
  TerminalThemeId,
  ContainerConnectionProgressEvent,
  SecretMetadataRecord,
  SerialControlAction,
  SerialDataBits,
  SerialFlowControl,
  SerialHostDraft,
  SerialLineEnding,
  SerialParity,
  SerialPortSummary,
  SerialStopBits,
  SerialTransport,
  FileSystemRoot,
  SessionShareChatEvent,
  SessionShareControlSignal,
  SessionShareEvent,
  SessionShareInputToggleInput,
  SessionShareOwnerChatSnapshot,
  SessionShareSnapshotInput,
  SessionShareStartInput,
  SessionShareState,
  SshCertificateInfo,
  SftpConnectionProgressEvent,
  SftpEndpointSummary,
  SftpPrincipal,
  SyncStatus,
  TerminalTab,
  TermiusImportResult,
  TermiusImportSelectionInput,
  TermiusProbeResult,
  TransferJob,
  TransferJobEvent,
  TransferStartInput,
  DesktopWindowState,
  UpdateEvent,
  UpdateState,
  WarpgateConnectionInfo,
  WarpgateImportEvent,
  WarpgateTargetSummary,
} from "@dolssh/shared-core";
import type { ChangeAuthor, ChangedKind, SyncPayloadV2 } from "@dolssh/shared-core";
// 팀 역할은 shared-core 에 있다(모바일도 같은 규칙을 쓴다). 여기서는 받아 쓰기만 한다 — @shared 가 shared-core 를 함께 내보낸다.
import type { TeamAssignableRole, TeamInviteRole, TeamRole } from "@dolssh/shared-core";
// 팀 기록 본문도 모바일이 같은 모양으로 올리므로 shared-core 에 있다(team-history-crypto.ts).
import type { TeamActivityBody } from "@dolssh/shared-core";
import type {
  AiApiKeyStatus,
  AiApprovalResponse,
  AiChatEvent,
  AiChatStartInput,
  AiTerminalOutputRequest,
  AiTerminalOutputResponse,
  AiTestConnectionInput,
  AiTestResult,
  AiModelInfo,
  CodexAuthStatus,
  CodexLoginStart,
  CodexModel,
  CodexUsage,
} from "./ai";

export type DesktopWindowLaunchIntent = {
  type: "connect-host";
  hostId: string;
};

export type HostExportFormat = "dolgate" | "openssh";

export interface HostExportAssetSelection {
  hostIds: string[];
  workspaceIds: string[];
}

export interface HostExportPreview {
  selectedHostCount: number;
  selectedWorkspaceCount: number;
  dolgateHostCount: number;
  dolgateWorkspaceCount: number;
  opensshHostCount: number;
  opensshDependencyCount: number;
  opensshSkippedCount: number;
  opensshWorkspaceSkippedCount: number;
  opensshWarnings: string[];
}

export interface HostExportSelectionInput {
  hostIds: string[];
  workspaceIds?: string[];
  format: HostExportFormat;
  password?: string;
}

export interface HostExportResult {
  canceled: boolean;
  savedPath: string | null;
  exportedHostCount: number;
  exportedWorkspaceCount: number;
  skippedHostCount: number;
  skippedWorkspaceCount: number;
  warnings: string[];
}

export interface DolgateImportFileSelection {
  filePath: string;
  fileName: string;
}

export interface DolgateImportItemCounts {
  hosts: number;
  workspaces: number;
  groups: number;
  secrets: number;
  awsProfiles: number;
  snippets: number;
  portForwards: number;
  dnsOverrides: number;
  knownHosts: number;
  tailnets: number;
}

export interface DolgateImportPreview {
  snapshotId: string;
  hostCount: number;
  workspaceCount: number;
  groupCount: number;
  secretCount: number;
  awsProfileCount: number;
  snippetCount: number;
  portForwardCount: number;
  dnsOverrideCount: number;
  knownHostCount: number;
  tailnetCount: number;
  skippedCount: number;
  skippedCounts: DolgateImportItemCounts;
  warnings: string[];
}

export interface DolgateImportResult {
  importedHostCount: number;
  importedWorkspaceCount: number;
  importedGroupCount: number;
  importedSecretCount: number;
  importedAwsProfileCount: number;
  importedSnippetCount: number;
  importedPortForwardCount: number;
  importedDnsOverrideCount: number;
  importedKnownHostCount: number;
  importedTailnetCount: number;
  skippedCount: number;
  skippedCounts: DolgateImportItemCounts;
  warnings: string[];
}

// Electron main과 Go SSH 코어가 주고받는 명령/이벤트의 집합이다.
export type CoreCommandType =
  | "health"
  | "connect"
  | "awsConnect"
  | "localConnect"
  | "serialConnect"
  | "serialListPorts"
  | "serialControl"
  | "controlSignal"
  | "resize"
  | "flowStart"
  | "flowAck"
  | "flowStop"
  | "flowVisibility"
  | "disconnect"
  | "probeHostKey"
  | "inspectCertificate"
  | "generatePrivateKey"
  | "inspectPrivateKey"
  | "installAuthorizedKey"
  | "keyboardInteractiveRespond"
  | "hostKeyTrustRespond"
  | "tailnetTest"
  | "tailnetForget"
  | "tailnetDisconnect"
  | "tailnetCancel"
  | "tailnetSnapshot"
  | "tailnetForwardOpen"
  | "tailnetForwardClose"
  | "tailnetConfigure"
  | "portForwardStart"
  | "ssmPortForwardStart"
  | "portForwardStop"
  | "ssmPortForwardStop"
  | "sftpConnect"
  | "sftpAttach"
  | "sftpDisconnect"
  | "sftpList"
  | "sftpMkdir"
  | "sftpRename"
  | "sftpChmod"
  | "sftpChown"
  | "sftpListPrincipals"
  | "sftpDelete"
  | "sftpReadFile"
  | "sftpWriteFile"
  | "sftpTransferStart"
  | "sftpTransferCancel"
  | "sftpTransferPause"
  | "sftpTransferResume"
  | "containersConnect"
  | "containersDisconnect"
  | "containersList"
  | "containersInspect"
  | "containersLogs"
  | "containersStart"
  | "containersStop"
  | "containersRestart"
  | "containersRemove"
  | "containersStats"
  | "containersSearchLogs"
  | "terminalAutocompletePrepare"
  | "terminalAutocompleteRefresh"
  | "terminalAutocompleteStop"
  | "terminalCompletionQuery"
  | "hostMetricsQuery"
  | "terminalShellIntegrationInstall"
  | "terminalShellIntegrationReinject"
  | "cancelRunCommand"
  | "runCommand"
  | "tmuxConnect"
  | "tmuxSplitPane"
  | "tmuxNewWindow"
  | "tmuxSelectWindow"
  | "tmuxSelectPane"
  | "tmuxKillPane"
  | "tmuxKillWindow"
  | "tmuxKillSession"
  | "tmuxRefreshSessions"
  | "tmuxRenameWindow"
  | "tmuxDetach"
  | "tmuxCommand";
/** tailnet 노드가 올라오는 동안의 상태. ssh-core 의 State 와 같은 값이다. */
export type TailnetState =
  | "stopped"
  | "needsAuth"
  | "needsApproval"
  | "starting"
  | "running";

/** 연결 테스트 중 여러 번 도착한다. authUrl 이 있으면 브라우저에서 인가해야 한다. */
/**
 * tailnet 안의 기기 하나와, 그 기기까지 지금 어떤 경로로 가는지.
 *
 * 경로를 노출하는 이유: 유저스페이스 노드는 붙은 직후 릴레이로 시작해 홀펀칭이 되면 직결로
 * 승격한다. "느리다"가 릴레이 때문인지 아닌지는 이 값 없이는 추측밖에 안 된다.
 */
export interface TailnetPeer {
  /** 짧은 이름과 FQDN(끝점 제거). 호스트 주소가 어느 형태든 맞출 수 있어야 해서 둘 다 온다. */
  hostName?: string;
  dnsName?: string;
  ips?: string[];
  /** 직결 경로가 서 있는지. false 면 릴레이 경유. */
  direct: boolean;
  /** 이 기기와 쓰는 DERP 지역. 직결이어도 폴백으로 남아 채워질 수 있다. */
  relay?: string;
  /**
   * 이 기기가 서브넷 라우터로서 담당하는 대역(CIDR).
   *
   * tailnet 을 거쳐 가는 호스트가 전부 tailnet 노드인 것은 아니다 — tailscale 이 깔려 있지
   * 않은 사내망 장비는 이 대역을 통해 닿는다. 그런 호스트의 경로를 말하려면 라우터를 먼저
   * 찾아야 한다.
   */
  routes?: string[];
  rxBytes?: number;
  txBytes?: number;
}

export interface TailnetStatus {
  id: string;
  state: TailnetState;
  authUrl?: string;
  error?: string;

  /**
   * 붙은 뒤에만 채워진다.
   *
   * Tailscale 기본 서버는 폼이 전부 비어 있어서 여러 개를 등록하면 화면에서 구분할 수
   * 없다 — 누구로 어느 tailnet 에 붙었는지가 유일한 단서다.
   */
  loginName?: string;
  tailnetName?: string;
  nodeName?: string;
  nodeIp?: string;
  /**
   * 이 Tailscale 네트워크를 통해 **확실히** 통신할 수 있는지.
   *
   * 판정은 코어 한 곳에서만 한다(`tailnet.Status.Connected`). 화면과 연결 흐름은 이 값을 읽고,
   * state·expired·peers 로 다시 조합하지 않는다 — 곳곳에서 각자 판단하면 기준이 갈리고, 반쪽
   * 기준이 낡은 상태를 통과시킨다.
   */
  ready?: boolean;
  /**
   * 등록과 로그인이 끝났는지(`tailnet.Status.Authorized`).
   *
   * ready 와 나뉘어 있어야 하는 이유: 이 둘은 다른 질문이다. 등록·로그인이 끝났는지는 **지금
   * 컨트롤 플레인과 동기화되는지와 무관하다**. 하나로 답하면 동기화만 끊긴 상태에서 이미 끝난
   * 등록·로그인 단계가 "아직 안 됨" 으로 되돌아가고, 그 아래 단계에는 체크가 떠 있어서 화면의
   * 순서가 뒤바뀐 것처럼 보인다 — 실제로 그렇게 보였다.
   */
  authorized?: boolean;
  /** 컨트롤 플레인이 현재 노드 identity 를 더 이상 모른다고 확정했는지. */
  identityInvalid?: boolean;
  /**
   * 컨트롤 플레인과 세션이 살아 있는지(map poll 롱폴이 열려 있는지).
   *
   * state 와 expired 는 끊긴 뒤에도 낡은 값으로 남는다 — 등록이 만료돼도 연결됨으로, 기기
   * 목록까지 그대로다. ready 가 false 인 이유를 설명하는 값이다.
   *
   * 이것이 false 라고 통신이 불가능하다는 뜻은 아니다. 데이터 플레인은 이미 받아 둔 넷맵으로
   * 계속 통하고, 끊긴 것은 갱신 통로다 — 그래서 관문은 이 상태를 잠깐만 기다린 뒤 진행한다.
   */
  online?: boolean;
  /**
   * 동기화가 끊긴 채로 코어가 진행하기로 했는지.
   *
   * ready 가 아닌데도 통과시킨 결정이라, 이 값이 곧 "코어가 다음 단계로 넘겼다" 는 신호다.
   * 기다리는 쪽은 ready 와 함께 이것을 종료로 보고, 화면은 동기화 단계를 경고로 그린다.
   */
  degraded?: boolean;
  /** 노드 키가 만료됐는지. state 가 running 이어도 true 일 수 있다. */
  expired?: boolean;
  /**
   * 백엔드가 스스로 보고하는 문제들.
   *
   * state 가 정상으로 보이는데 통신이 안 될 때 유일하게 남는 단서다 — tailscale 은 로그아웃,
   * 마지막 로그인 오류, 컨트롤 플레인과 동기화 실패를 여기에 담는다.
   */
  health?: string[];
  /**
   * tsnet 이 보고한 원문 상태와 노드 키 만료 시각.
   *
   * state 는 몇 가지로 뭉치므로, 무엇을 보고 그렇게 판단했는지 확인하려면 원문이 필요하다.
   * 만료가 상태로 드러나지 않는 문제를 눈으로 확인하는 유일한 수단이다.
   */
  backendState?: string;
  keyExpiry?: string;
  /**
   * 사용자가 시도를 접어서 끝났는지. 실패가 아니라서 error 가 비어 있는데, 그렇다고 진행
   * 중인 것도 아니다 — 이 표시가 없으면 시도가 끝났는지 알 수 없다.
   */
  cancelled?: boolean;
  /**
   * 지금 이 tailnet 을 올리는 시도가 실제로 돌고 있는지.
   *
   * 상태만으로는 알 수 없다 — 인증이 필요한 노드는 아무도 손대지 않아도 계속 needsAuth 로
   * 보고된다. 그것을 진행 중으로 그리면 화면이 거짓 진행을 보여준다(스피너와 "링크를 받는 중"
   * 이 뜨는데 실제로는 아무 일도 일어나지 않고, 취소할 대상도 없다).
   */
  attempting?: boolean;
  /**
   * 인증 링크를 받으려고 코어가 노드를 다시 세운 횟수와, 마지막 시도가 거절됐는지.
   *
   * 링크가 오지 않으면 코어가 노드를 새로 만들어 등록을 처음부터 밟는다. 그 사실이 상태로
   * 나오지 않으면 화면에서는 아무 일도 없는 것과 구분되지 않는다 — 재시작 전후의 상태가
   * 완전히 같기 때문이다. 거절은 이 tailnet 을 쓰던 것이 아직 정리되지 않았다는 뜻이다.
   */
  restarts?: number;
  restartRefused?: boolean;
  /** 삭제된 identity 를 버리고 새 identity 로 등록을 시작한 횟수. */
  reRegistrations?: number;
  /**
   * 백엔드가 확정한 로그인 실패 이유(잘못된 auth key 등).
   *
   * 이 값이 있으면 **기다려서 풀리는 상태가 아니다** — 설정을 고쳐야 한다. state 만으로는 링크를
   * 기다리는 것과 구분되지 않아서, 이것 없이는 화면이 "링크를 받는 중" 을 계속 그린다.
   */
  loginError?: string;
  /** auth key 로 로그인하는 tailnet 인지. 그때는 로그인 링크가 오지 않으므로 키를 확인하는 중이라고 말한다. */
  usesAuthKey?: boolean;
  /**
   * 백엔드가 마지막으로 보고한 오류(IPN 버스의 ErrMessage).
   *
   * 컨트롤 플레인이 요청을 거부한 이유가 이 경로로만 오는 경우가 있다. 진단용으로 그대로 보여
   * 준다 — 이것 없이는 "왜 안 되는지" 를 화면에서 확인할 방법이 없다.
   */
  backendError?: string;

  /** 이 tailnet 안에서 보이는 기기들과 그 경로. 붙어 있지 않으면 비어 있다. */
  peers?: TailnetPeer[];
}

/**
 * tailnet 등록 정보. 컨트롤 플레인(서버)과 인증 방식은 직교한다 — 어느 서버든 auth key 와
 * 브라우저 로그인 둘 다 쓸 수 있다.
 */
/** 지금 살아 있는 노드들의 상태와, 이 기기가 등록에 쓰는 이름. */
export interface TailnetSnapshot {
  statuses: TailnetStatus[];
  /** 붙어 있지 않아도 알 수 있다 — 기기 목록에서 자기 기기를 찾는 단서다. */
  localNodeName?: string;
}

// 연결 요청에는 옵션이 없다.
//
// 예전에는 forceRelogin("기다리기 전에 노드를 버리고 다시 확인해라")이 있었다. 그러면 "강도"를
// 요청하는 쪽이 정하게 되고, 화면이 취소·플래그·재시도를 조립하게 된다. 다시 세울지는 코어가
// 링크를 확보하는 과정에서 판단한다. 사용자가 처음부터 다시 하려면 취소를 거치고, 취소가 노드를
// 없애므로 다음 요청이 새 노드로 시작한다.

export interface TailnetConfig {
  id: string;
  /** 비면 Tailscale, 채우면 Headscale 같은 다른 컨트롤 플레인. */
  controlUrl?: string;
  /** 있으면 브라우저 없이 등록한다. 비면 대화형 로그인으로 간다. */
  authKey?: string;
  /** 활동이 멈추면 노드를 지우도록 요청한다. 컨트롤 플레인이 최종 판단한다. */
  ephemeral?: boolean;
  /**
   * tailnet 기기 목록에 보일 이름. undefined 면 코어가 `dolgate-<기기이름>` 을 쓴다.
   *
   * 선택 필드가 아니다(값은 없을 수 있어도 키는 써야 한다). 코어는 이 config 로 저장된
   * 설정을 덮어쓰므로, 빠뜨리면 밀어 넣어 둔 이름이 지워진다. 필수로 두면 그것을 컴파일러가
   * 잡는다.
   */
  hostname: string | undefined;
}

/**
 * 화면이 "연결"을 눌렀을 때 메인으로 보내는 것. 코어 설정(TailnetConfig)과 다른 타입이다.
 *
 * 화면은 노드 이름도 저장된 auth key 도 모른다 — 둘 다 기기 로컬이라 메인이 채운다. 같은
 * 타입으로 두면 화면이 못 채우는 필드를 필수로 만들 수 없어, 정작 필요한 곳에서 누락을
 * 잡지 못한다.
 */
export interface TailnetTestRequest {
  id: string;
  controlUrl?: string;
  /** 아직 저장하지 않은 초안을 시험할 때만. 저장된 것은 메인이 읽어 넣는다. */
  authKey?: string;
}

export type CoreEventType =
  | "status"
  | "connected"
  | "data"
  | "error"
  | "closed"
  | "latency"
  | "connectionHopProgress"
  | "serialPortsListed"
  | "serialControlCompleted"
  | "hostKeyProbed"
  | "certificateInspected"
  | "tailnetStatus"
  | "tailnetForgot"
  | "tailnetSnapshot"
  | "tailnetForwardOpened"
  | "privateKeyGenerated"
  | "privateKeyInspected"
  | "authorizedKeyInstalled"
  | "keyboardInteractiveChallenge"
  // 연결 도중 처음 보는(또는 바뀐) 서버 키를 만나 사람의 판단을 기다린다.
  | "hostKeyTrustChallenge"
  | "keyboardInteractiveResolved"
  // 서버가 인증 단계에 보낸 배너(RFC 4252 §5.4). 원문을 그대로 나른다 — 화면이 터미널에 찍는다.
  | "sshBanner"
  | "portForwardStarted"
  | "portForwardStopped"
  | "portForwardError"
  | "sftpConnected"
  | "sftpDisconnected"
  | "sftpListed"
  | "sftpAck"
  | "sftpFileRead"
  | "sftpError"
  | "sftpSudoStatus"
  | "sftpPrincipalsListed"
  | "sftpTransferProgress"
  | "sftpTransferCompleted"
  | "sftpTransferFailed"
  | "sftpTransferCancelled"
  | "containersConnected"
  | "containersDisconnected"
  | "containersListed"
  | "containersInspected"
  | "containersLogs"
  | "containersActionCompleted"
  | "containersStats"
  | "containersLogsSearched"
  | "containersError"
  | "terminalAutocompleteCapability"
  | "terminalAutocompleteSnapshot"
  | "terminalAutocompleteShellState"
  | "terminalCompletionResult"
  | "hostMetricsResult"
  | "runCommandResult"
  | "runCommandOutput"
  | "moshState"
  | "agentForwardingStatus"
  | "tmuxAvailable"
  | "tmuxLayoutChange"
  | "tmuxWindowAdd"
  | "tmuxWindowClose"
  | "tmuxWindowRenamed"
  | "tmuxSessionChanged"
  | "tmuxSessionsChanged"
  | "tmuxPaused"
  | "tmuxContinue"
  | "tmuxActivePaneChanged"
  | "tmuxExit";
export type CoreStreamType = "write" | "data";

// renderer는 hostId만 넘기고, 실제 비밀값 해석은 main 프로세스가 담당한다.
export interface DesktopConnectInput {
  hostId: string;
  cols: number;
  rows: number;
  title?: string;
  command?: string;
  startupCommand?: string;
  secrets?: HostSecretInput;
  /** control mode(tmux -CC)로 연결할지. true면 main이 connect 대신 tmuxConnect command를 보낸다. */
  tmux?: boolean;
  /**
   * control mode 진입 시 원격에서 실행할 tmux 명령(예: "tmux -CC attach -t mysession").
   * 비우면 Go 코어가 기본값(기존 세션 있으면 attach, 없으면 'dolgate' 생성)을 쓴다. tmux=true 일 때만 의미가 있다.
   */
  tmuxCommand?: string;
  /**
   * 보조채널로 감지한 원격 tmux 버전("3.0a","2.6" 등). Go 코어가 입력 인코딩(-H vs
   * -l+키이름)과 refresh-client 인자 방언(콤마 vs WxH)을 버전별로 분기하는 데 쓴다.
   * tmux=true 일 때만 의미가 있고, 비우면 코어가 최신 가정으로 동작한다.
   */
  tmuxVersion?: string;
  /**
   * 이번 시도에서 요청 창에 넣은 점프 호스트의 값(점프 호스트 id → 값). 그 홉의 저장된 것보다 먼저 쓰고,
   * 붙으면 그 홉 제자리(팀 호스트는 내 자격 증명)에 저장한다.
   */
  jumpSecrets?: Record<string, HostSecretInput>;
  /**
   * MCP 가 부탁한 연결이면 그 요청 번호. 연결 과정은 사람이 연 것과 같고, 붙으면 MCP 가 가져가 화면에서 가린다.
   */
  mcpRequestId?: string;
}

/**
 * 메인이 "이 호스트의 자격 증명을 넣어야 붙는다"고 알린다. 화면은 요청 창을 이 호스트로 띄운다 — 점프
 * 체인이면 대상이 아니라 그 점프 호스트일 수 있다.
 */
export interface ConnectCredentialsNeeded {
  /** 물어야 할 호스트(점프 호스트 또는 대상). */
  hostId: string;
  /** missing: 쓸 비밀번호가 없다(붙기 전에 안다). rejected: 그 홉이 인증을 거절했다. */
  reason: "missing" | "rejected";
  /** rejected 일 때 코어가 올린 문구. */
  message?: string;
  /**
   * VNC·RDP 호스트 자신이 계정·비밀번호를 요구하거나 거절했을 때 그 까닭 코드 — 화면이 계정까지 묻는지와 문구를 고른다.
   * 어느 쪽인지는 hostId 의 호스트 종류가 정한다.
   */
  failure?: import("./vnc").VncCredentialFailure | import("./rdp").RdpCredentialFailure;
  /** 그 시도에서 VNC·RDP 가 쓴 계정. 계정까지 묻는 창에 미리 채운다(비밀이 아니다). */
  username?: string;
  /** 그 시도에서 RDP 가 쓴 도메인. 요청 창에 미리 채운다(비밀이 아니다). */
  domain?: string;
}

export interface CredentialsNeededResult {
  credentialsNeeded: ConnectCredentialsNeeded;
}

/**
 * 붙지 못했고, 코어가 그 실패를 화면에 이미 알렸다(까닭 코드와 함께, 세션 이벤트로) — 탭은 그 알림이 그렸으니(실패 표시·재연결
 * 예약) 화면 흐름은 다시 그리지 않는다. 메인은 그 시도의 통로를 닫고 끝냈다.
 */
export interface ConnectFailureReportedResult {
  failureReported: true;
}

/**
 * 한 접속 시도에서 요청 창에 넣은 값 — 대상의 것과 점프 호스트마다의 것. 저장된 것보다 먼저 쓰고, 붙으면 그 호스트
 * 제자리(팀 호스트는 내 자격 증명)에 저장한다. 포트 포워딩·컨테이너·VNC 터널이 SSH 터미널·SFTP 처럼 받는다.
 */
export interface ConnectAttemptSecrets {
  secrets?: HostSecretInput;
  jumpSecrets?: Record<string, HostSecretInput>;
  /**
   * VNC 호스트 자신의 값(계정·비밀번호) — SSH 터널의 값(secrets·jumpSecrets)과 따로 싣는다. username 이 실려 있으면 빈 값이라도
   * 그것을 쓴다(계정을 비워 VNC 암호로 붙기).
   */
  vncSecrets?: Pick<HostSecretInput, "username" | "password">;
  /** RDP 호스트 자신의 값(계정·비밀번호·도메인) — 요청 창이 셋을 함께 받으므로 실려 있으면 셋 모두 이것을 쓴다. */
  rdpSecrets?: Pick<HostSecretInput, "username" | "password" | "domain">;
}

export type AgentForwardingEndpointKind = "unix" | "windows-openssh-pipe";

// SSH Agent 인증 설정 시 HostForm에 표시할 로컬 ssh-agent 상태.
// ok=키 있음, empty=실행 중이나 키 없음, unreachable=연결 불가, not-found=소켓 못 찾음,
// unknown=상태 확인 불가(ssh-add 없음 등 — 인증 자체는 Go가 직접 처리하므로 무관).
export type SshAgentProbeStatus =
  | "ok"
  | "empty"
  | "unreachable"
  | "not-found"
  | "unknown";
export interface SshAgentProbeResult {
  status: SshAgentProbeStatus;
  keyCount?: number;
  endpoint?: string;
}

export interface DesktopLocalConnectInput {
  cols: number;
  rows: number;
  title?: string;
  shellKind?: string;
  executable?: string;
  args?: string[];
  env?: Record<string, string>;
  unsetEnv?: string[];
  workingDirectory?: string | null;
}

export interface DesktopSerialConnectInput {
  hostId: string;
  cols: number;
  rows: number;
  title?: string;
}

export interface DesktopSftpConnectInput {
  hostId: string;
  endpointId: string;
  secrets?: HostSecretInput;
  /** 이번 시도에서 요청 창에 넣은 점프 호스트의 값(DesktopConnectInput.jumpSecrets 와 같다). */
  jumpSecrets?: Record<string, HostSecretInput>;
}

// main 프로세스가 점프(베스천) 호스트의 자격증명/신뢰키까지 해석한 결과. Go 코어의
// JumpTarget(json: jump)에 1:1로 직렬화되며, 재귀 구조라 다단 체인도 표현 가능하다
// (현재 UI는 단일 홉만 설정). 필드명은 Go json 태그와 정확히 일치해야 한다.
export interface ResolvedJumpHost {
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  password?: string;
  privateKeyPem?: string;
  certificateText?: string;
  passphrase?: string;
  trustedHostKeyBase64: string;
  trustedHostKeysBase64?: string[];
  jump?: ResolvedJumpHost;
}

// main 프로세스가 키체인과 DB를 합쳐 최종적으로 Go 코어에 보내는 payload다.
// 서버 프록시 SSH 전송의 두 타입은 모바일도 쓴다 — 정의는 shared-core 에 두고 여기서는
// 다시 내보내기만 한다(@shared 로 부르던 곳들이 그대로 동작한다).
import type {
  AwsSessionFallback,
  AwsSessionTransport,
  AwsSshTunnelStartMessage,
  WsProxyTarget,
} from "@dolssh/shared-core";

export type { AwsSshTunnelStartMessage, WsProxyTarget };

export interface ResolvedCoreConnectPayload {
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  password?: string;
  privateKeyPem?: string;
  certificateText?: string;
  passphrase?: string;
  trustedHostKeyBase64: string;
  trustedHostKeysBase64?: string[];
  jump?: ResolvedJumpHost;
  // authType이 "agent"일 때 서명을 위임할 로컬 ssh-agent 소켓/파이프(연결 단위, config로 전파).
  authAgentEndpointKind?: string;
  authAgentEndpoint?: string;
  /** 있으면 이 tailnet 을 경유해 붙는다. */
  tailnetId?: string;
  /** 설정에 박아 둔 tailnet 이름. 실제로 붙은 곳과 다르면 코어가 연결을 거부한다. */
  tailnetName?: string;
  cols: number;
  rows: number;
  command?: string;
  env?: HostEnvVar[];
  agentForwarding?: boolean;
  agentForwardingEndpointKind?: AgentForwardingEndpointKind;
  agentForwardingEndpoint?: string;
  // true면 SSH 대신 mosh(UDP)로 연결한다. Go 코어의 ConnectPayload.UseMosh에 매핑된다.
  useMosh?: boolean;
  // 감지된 원격 tmux 버전 문자열. Go 코어의 ConnectPayload.TmuxVersion(json: tmuxVersion)에
  // 매핑돼 버전별 입력 인코딩/refresh-client 방언 분기에 쓰인다. tmuxConnect일 때만 의미.
  tmuxVersion?: string;
  // 설정되면 직접 dial 대신 sync-api WebSocket으로 SSH 전송을 라우팅한다(서버 프록시/bastion).
  wsProxy?: WsProxyTarget;
}

export interface ResolvedLocalConnectPayload {
  cols: number;
  rows: number;
  title?: string;
  shellKind?: string;
  executable?: string;
  args?: string[];
  env?: Record<string, string>;
  unsetEnv?: string[];
  workingDirectory?: string | null;
}

export interface ResolvedSerialConnectPayload {
  transport: SerialTransport;
  cols: number;
  rows: number;
  title?: string;
  devicePath?: string;
  host?: string;
  port?: number;
  baudRate: number;
  dataBits: SerialDataBits;
  parity: SerialParity;
  stopBits: SerialStopBits;
  flowControl: SerialFlowControl;
  transmitLineEnding: SerialLineEnding;
  localEcho: boolean;
  localLineEditing: boolean;
}

export interface ResolvedSerialListPortsPayload {
  includeBusy?: boolean;
}

export interface ResolvedSerialListPortsResult {
  ports: SerialPortSummary[];
}

export interface DesktopSerialControlInput {
  sessionId: string;
  action: SerialControlAction;
  enabled?: boolean;
}

export interface ResolvedSerialControlPayload {
  action: SerialControlAction;
  enabled?: boolean;
}

export interface ResolvedSerialControlResult {
  action: SerialControlAction;
  enabled?: boolean;
}

export interface ResolvedCertificateInspectPayload {
  certificateText: string;
}

export interface ResolvedCertificateInspectResult
  extends SshCertificateInfo {}

export interface ResolvedPrivateKeyInspectPayload {
  privateKeyPem: string;
  passphrase?: string;
}

export interface ResolvedPrivateKeyGeneratePayload {
  algorithm?: "ed25519" | "ecdsa" | "rsa";
  curve?: "nistp256" | "nistp384" | "nistp521";
  rsaBits?: 3072 | 4096;
  privateKeyCipher?: "aes256-ctr" | "aes256-cbc";
  kdfRounds?: number;
  comment?: string | null;
  passphrase?: string;
}

export interface ResolvedPrivateKeyGenerateResult {
  algorithm: string;
  privateKeyPem: string;
  publicKey: string;
  fingerprintSha256: string;
  privateKeyEncrypted: boolean;
  keyCurve?: string;
  keyBits?: number;
  privateKeyCipher?: string;
  privateKeyKdfRounds?: number;
}

export interface ResolvedPrivateKeyInspectResult {
  algorithm: string;
  publicKey: string;
  fingerprintSha256: string;
}

export interface ResolvedAuthorizedKeyInstallPayload
  extends ResolvedCoreConnectPayload {
  publicKey: string;
}

/**
 * 공개 키 설치의 상관 ID 접두어. **화면과의 약속이다.**
 *
 * 설치는 세션도 엔드포인트도 만들지 않는데, 호스트가 OTP 나 비밀번호를 물으면 코어는 그 답을
 * 기다려야 한다. 물음을 올릴 자리가 없으면 코어는 아무것도 묻지 못하고 "keyboard-interactive
 * responder is not configured" 로 끝난다 — 설치 대화상자에는 붉은 글씨만 남는다.
 *
 * 그래서 설치마다 이 접두어로 상관 ID 를 만들어 세션 자리에 실어 보낸다. 코어는 그것을 그대로
 * 물음에 달아 올리고, 화면은 접두어에서 호스트를 되꺼내 그 대화상자 안에 입력창을 띄운다.
 * 형식을 바꾸면 양쪽을 같이 바꿔야 한다(VNC 터널의 `vnc:<sessionId>` 와 같은 규약이다).
 *
 * 프레임 라우터가 이 값으로 줄을 가르는 효과도 있다 — 사람을 기다리는 설치가 다른 요청을 막지 않는다.
 */
export const KEY_INSTALL_CORRELATION_PREFIX = "keyinstall:";

export function keyInstallCorrelationId(hostId: string): string {
  return `${KEY_INSTALL_CORRELATION_PREFIX}${hostId}`;
}

/** 상관 ID 에서 호스트를 되꺼낸다. 설치의 것이 아니면 null. */
export function hostIdFromKeyInstallCorrelation(
  correlationId: string | null | undefined,
): string | null {
  if (!correlationId?.startsWith(KEY_INSTALL_CORRELATION_PREFIX)) {
    return null;
  }
  return correlationId.slice(KEY_INSTALL_CORRELATION_PREFIX.length) || null;
}

export interface ResolvedAuthorizedKeyInstallResult {
  status: "installed" | "already-present";
}

export interface AwsEcsServiceLogsInput {
  hostId: string;
  serviceName: string;
  taskArn?: string | null;
  containerName?: string | null;
  followCursor?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  limit?: number;
}

export interface AwsEcsExecShellInput {
  hostId: string;
  serviceName: string;
  taskArn: string;
  containerName: string;
  cols: number;
  rows: number;
  command?: string;
}

export interface AwsEcsEphemeralTunnelStartInput {
  hostId: string;
  serviceName: string;
  taskArn: string;
  containerName: string;
  targetPort: number;
  bindAddress: string;
  bindPort: number;
}

/** 프롬프트·신뢰 질의를 낸 홉. 점프 체인에서 누구의 것인지 구분한다. */
export interface KeyboardInteractiveHopRef {
  username?: string;
  host: string;
  port?: number;
}

/** 연결 도중 올라온 호스트 키 신뢰 질의. 화면은 이것으로 기존 신뢰 대화상자를 채운다. */
export interface HostKeyTrustChallengePayload {
  challengeId: string;
  hop?: KeyboardInteractiveHopRef | null;
  algorithm: string;
  fingerprintSha256: string;
  publicKeyBase64: string;
  /** 이미 저장된 키가 있는데 다른 키가 왔다는 뜻. 화면은 "교체" 로 묻는다. */
  mismatch: boolean;
}

/** 그 답. trust 가 거짓이면 코어가 그 연결을 끊는다. */
export interface HostKeyTrustRespondInput {
  challengeId: string;
  trust: boolean;
}

export interface KeyboardInteractiveRespondInput {
  sessionId?: string;
  endpointId?: string;
  challengeId: string;
  responses: string[];
  /**
   * "이 칸은 저장된 비밀번호로 채워라" 는 표시(프롬프트 인덱스).
   *
   * 값이 아니라 인덱스만 보내는 이유가 둘이다. 비밀번호를 렌더러로 내려받지 않는 것, 그리고
   * 어느 칸이 비밀번호인지 **우리가 판정하지 않는 것.** 라벨을 정규식으로 골라내면 서버가
   * `Password:` 라고 써 놓고 두 번째 요소를 묻는 경우에 비밀번호를 그 칸으로 보내게 되고,
   * 인증 기회가 한 번뿐이라 그걸로 연결이 끝난다. 그 판단은 사용자가 버튼으로 한다.
   */
  storedPasswordIndexes?: number[];
  /**
   * 사용자가 이 물음을 **닫았다**는 표시. 답을 기다리던 쪽이 즉시 실패로 끝난다.
   *
   * 이것 없이 화면에서 카드만 지우면 코어는 계속 기다린다 — 진행 카드가 "연결 중…"에 앉은 채로
   * 남고, tailnet 을 경유하면 그 노드의 리스까지 붙잡은 채라서 "연결 종료"도 거절된다. 사람을
   * 기다리는 구간은 코어의 정지 감시가 일부러 꺼져 있어 그쪽이 대신 끊어 주지도 않는다.
   */
  cancelled?: boolean;
}

export interface ControlSignalPayload {
  signal: SessionShareControlSignal;
}

export interface ResolvedSftpConnectPayload {
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  password?: string;
  privateKeyPem?: string;
  certificateText?: string;
  passphrase?: string;
  trustedHostKeyBase64: string;
  trustedHostKeysBase64?: string[];
  jump?: ResolvedJumpHost;
  authAgentEndpointKind?: string;
  authAgentEndpoint?: string;
  wsProxy?: WsProxyTarget;
  /** 있으면 이 tailnet 을 경유해 붙는다. */
  tailnetId?: string;
  /** 설정에 박아 둔 tailnet 이름. 실제로 붙은 곳과 다르면 코어가 연결을 거부한다. */
  tailnetName?: string;
}

export interface ResolvedContainersConnectPayload {
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  password?: string;
  privateKeyPem?: string;
  certificateText?: string;
  passphrase?: string;
  trustedHostKeyBase64: string;
  trustedHostKeysBase64?: string[];
  jump?: ResolvedJumpHost;
  authAgentEndpointKind?: string;
  authAgentEndpoint?: string;
  wsProxy?: WsProxyTarget;
  /** 있으면 이 tailnet 을 경유해 붙는다. */
  tailnetId?: string;
  /** 설정에 박아 둔 tailnet 이름. 실제로 붙은 곳과 다르면 코어가 연결을 거부한다. */
  tailnetName?: string;
}

export interface ResolvedHostKeyProbePayload {
  host: string;
  port: number;
  // 베스천 뒤의(직접 닿지 않는) 타깃 호스트 키를 읽을 때, 경유할 점프 호스트.
  jump?: ResolvedJumpHost;
  // 프로브 중 방출하는 홉 진행(connectionHopProgress)을 해당 연결의 오버레이에 매핑하기 위한
  // 상관 ID. 세션(터미널 탭)이면 sessionId, SFTP·컨테이너 등이면 endpointId를 채운다.
  sessionId?: string;
  endpointId?: string;
  // 설정되면 직접 dial 대신 sync-api WebSocket으로 전송을 라우팅해 호스트 키를 읽는다
  // (서버 프록시/bastion). 실연결과 동일하게 IP 제한 VPC에서도 probe가 서버 IP를 경유한다.
  wsProxy?: WsProxyTarget;
  /**
   * 프로브도 실연결과 같은 tailnet 을 타야 한다. 안 그러면 tailnet 안에만 있는 호스트의 키를
   * 읽을 수 없고, 읽더라도 tailnet 밖의 동명 호스트 키를 읽어 잘못 신뢰하게 된다.
   */
  tailnetId?: string;
  tailnetName?: string;
}

export interface ResolvedPortForwardStartPayload {
  host: string;
  port: number;
  username: string;
  authType: AuthType;
  password?: string;
  privateKeyPem?: string;
  certificateText?: string;
  passphrase?: string;
  trustedHostKeyBase64: string;
  trustedHostKeysBase64?: string[];
  jump?: ResolvedJumpHost;
  authAgentEndpointKind?: string;
  authAgentEndpoint?: string;
  mode: PortForwardMode;
  bindAddress: string;
  bindPort: number;
  targetHost?: string;
  targetPort?: number;
  sourceEndpointId?: string;
  // 설정되면 직접 dial 대신 sync-api WebSocket으로 SSH 전송을 라우팅한다(서버 프록시/bastion).
  // AWS EC2 포트포워딩을 네이티브 SSM 대신 SSH -L로 서버 경유시킬 때 쓴다.
  wsProxy?: WsProxyTarget;
  /** 있으면 이 tailnet 을 경유해 붙는다. */
  tailnetId?: string;
  /** 설정에 박아 둔 tailnet 이름. 실제로 붙은 곳과 다르면 코어가 연결을 거부한다. */
  tailnetName?: string;
}

export interface ResolvedSsmPortForwardStartPayload {
  profileName: string;
  region: string;
  targetType: 'instance' | 'ecs-task';
  targetId: string;
  bindAddress: string;
  bindPort: number;
  targetKind: AwsSsmPortForwardTargetKind;
  targetPort: number;
  remoteHost?: string;
  /**
   * In-process SSM data channel token (issued via ssm:StartSession with a
   * port-forwarding document). When present, ssh-core opens the SSM WebSocket
   * itself instead of spawning aws + session-manager-plugin.
   */
  streamUrl?: string;
  tokenValue?: string;
  ssmSessionId?: string;
}

export interface SftpListInput {
  endpointId: string;
  path: string;
}

export interface SftpMkdirInput {
  endpointId: string;
  path: string;
  name: string;
}

export interface SftpRenameInput {
  endpointId: string;
  path: string;
  nextName: string;
}

export interface SftpDeleteInput {
  endpointId: string;
  paths: string[];
}

export interface SftpReadFileInput {
  endpointId: string;
  path: string;
}

export interface SftpReadFileResult {
  path: string;
  content: string;
  size: number;
  mtime: string;
  mode: number;
}

export interface SftpWriteFileInput {
  endpointId: string;
  path: string;
  content: string;
  mode: number;
  preserveMtime?: boolean;
  expectedSize?: number;
  expectedMtime?: string;
  sudoPassword?: string;
  force?: boolean;
}

export interface SftpChmodInput {
  endpointId: string;
  path: string;
  mode: number;
}

export interface SftpChownInput {
  endpointId: string;
  path: string;
  owner?: string;
  group?: string;
  uid?: number;
  gid?: number;
  recursive?: boolean;
  sudoPassword?: string;
}

export interface SftpListPrincipalsInput {
  endpointId: string;
  kind: "user" | "group";
  query?: string;
  limit?: number;
}

export interface HostContainersLogsInput {
  hostId: string;
  containerId: string;
  tail: number;
  followCursor?: string | null;
  startTime?: string | null;
  endTime?: string | null;
}

export interface HostContainersActionInput {
  hostId: string;
  containerId: string;
  action: HostContainerAction;
}

export interface HostContainersStatsInput {
  hostId: string;
  containerId: string;
}

export interface HostContainersSearchLogsInput {
  hostId: string;
  containerId: string;
  tail: number;
  query: string;
  startTime?: string | null;
  endTime?: string | null;
}

export interface HostContainersEphemeralTunnelInput {
  hostId: string;
  containerId: string;
  /** 활동 로그 표시용 컨테이너 이름. 패널이 이미 읽은 값을 주면 코어가 다시 묻지 않는다. */
  containerName?: string | null;
  networkName: string;
  targetPort: number;
  bindAddress: string;
  bindPort: number;
  /**
   * 이 터널의 주인 세션. 주면 그 세션이 끝날 때(탭 닫기·연결 끊김) 메인이 함께 정지시킨다.
   * 세션 패널에서 연 터널이 이 값을 준다. 컨테이너 화면은 창 단위로만 매인다.
   */
  ownerSessionId?: string | null;
  /**
   * 컨테이너가 붙은 네트워크(이름·IP). 세션 패널은 이미 이 값을 알고 있으므로 실어 보낸다 —
   * 그러면 코어가 도커에 다시 묻지 않는다. **sudo 가 필요한 호스트에서 중요하다**: 패널은 그
   * 세션의 sudo 로 읽지만, 코어의 컨테이너 연결은 그 비밀번호를 모른다.
   */
  networks?: readonly { name: string; ipAddress: string }[];
}

export interface KnownHostProbeInput {
  hostId: string;
  endpointId?: string | null;
  // 프로브 홉 진행을 활성 오버레이(터미널 탭 등)에 매핑하기 위한 세션 상관 ID.
  sessionId?: string | null;
}

// 모든 stdio 요청은 동일한 envelope 구조를 사용한다.
export interface CoreRequest<TPayload = Record<string, unknown>> {
  id: string;
  type: CoreCommandType;
  sessionId?: string;
  endpointId?: string;
  jobId?: string;
  payload: TPayload;
}

// 모든 stdio 이벤트도 동일한 envelope 구조를 사용한다.
export interface CoreEvent<TPayload = Record<string, unknown>> {
  type: CoreEventType;
  requestId?: string;
  sessionId?: string;
  endpointId?: string;
  jobId?: string;
  payload: TPayload;
}

// control 메시지와 별도로 터미널 스트림용 binary frame 메타데이터를 둔다.
export interface CoreStreamFrame {
  type: CoreStreamType;
  sessionId: string;
  requestId?: string;
}

export interface PickedShellFile {
  path: string;
  name: string;
  content: string;
}

export interface KeychainSecretUpdateInput {
  secretRef: string;
  secrets: HostSecretInput;
  /** 표시 이름. 비면 기존 이름을 유지한다(이름은 조회 키가 아니라 표시용이다). */
  label?: string;
}

export interface KeychainSecretCloneInput {
  hostId: string;
  sourceSecretRef: string;
  secrets: HostSecretInput;
  /** 새로 만들 자격증명의 표시 이름. 비면 호스트 이름을 쓴다(기존 동작). */
  label?: string;
}

export interface SshKeyGenerateInput {
  label: string;
  algorithm?: "ed25519" | "ecdsa" | "rsa";
  curve?: "nistp256" | "nistp384" | "nistp521";
  rsaBits?: 3072 | 4096;
  privateKeyCipher?: "aes256-ctr" | "aes256-cbc";
  kdfRounds?: number;
  comment?: string | null;
  passphrase?: string | null;
  savePassphrase?: boolean;
}

export interface SshKeyMaterialResult {
  secretRef: string;
  label: string;
  algorithm: string;
  publicKey: string;
  fingerprintSha256: string;
}

// 세션 리플레이 저장소가 디스크에서 차지하는 용량(설정 화면 표시용).
export interface SessionReplayStorageUsage {
  totalBytes: number;
  recordingCount: number;
}

export type SshKeyInstallMode = "installOnly" | "installAndUse";

export interface SshKeyInstallInput {
  secretRef: string;
  hostIds: string[];
  mode: SshKeyInstallMode;
  passphraseOverride?: string | null;
}

export interface SshKeyInstallHostResult {
  hostId: string;
  hostLabel: string;
  status: "installed" | "already-present" | "failed";
  message?: string;
}

export interface SshKeyInstallResult {
  secretRef: string;
  mode: SshKeyInstallMode;
  results: SshKeyInstallHostResult[];
}

export interface AuthCallbackPayload {
  code: string;
  state?: string | null;
}

// preload가 renderer에 노출하는 공개 API 표면이다.
export interface CommandFinishedNotification {
  title: string;
  body: string;
  silent: boolean;
}

// 메뉴(탭 이동/다시 열기) 단축키가 렌더러로 보내는 명령. index 는 1-based 가시 탭 위치.
export type TabCommandPayload =
  | { kind: "next" }
  | { kind: "prev" }
  | { kind: "index"; index: number }
  | { kind: "last" }
  | { kind: "reopen" };

/**
 * 팀 볼트 동기화 상태.
 * - idle: 아직 돌지 않는다(막 생겼거나 볼트가 잠겼다)
 * - ready: 돌고 있다
 * - needs-rejoin: 팀 키를 열지 못했다 — 새 링크로 다시 들어와야 한다
 * - outdated: 이 팀에 이 앱이 모르는 것이 있다 — 업데이트해야 한다
 * - error: 마지막 동기화가 실패했다(다음 변경 때 다시 시도한다)
 */
export type TeamSyncStateName = "idle" | "ready" | "needs-rejoin" | "outdated" | "error";

/** 서버가 남긴 멤버 변화(평문). 이메일은 그때의 것이다. */
export interface TeamMemberChange {
  type: "member_joined" | "member_left" | "member_removed" | "owner_changed" | "role_changed" | (string & {});
  userId: string;
  email?: string;
  byUserId?: string;
  byEmail?: string;
  /** member_left 의 까닭(vault_reset·account_deleted)이나, 소유자가 저절로 바뀐 까닭(successor). */
  reason?: string;
  /** 들어온 사람의 역할(member_joined)이나 바뀐 역할(role_changed). */
  role?: string;
}

/** 화면에 주는 팀 기록 한 줄. 앱 활동이면 activity, 멤버 변화면 memberChange 가 있다. */
export interface TeamActivityItem {
  seq: number;
  id: string;
  source: "app" | "server";
  authorUserId: string;
  authorEmail: string;
  createdAt: string;
  receivedAt: string;
  activity: TeamActivityBody | null;
  memberChange: TeamMemberChange | null;
  /** 풀지 못한 줄 — 더 새 형식이면(업데이트하면 보인다) unsupported-version, 아니면 broken. */
  unreadable: "unsupported-version" | "broken" | null;
}

/** 기록 화면의 CSV 내보내기 — 글은 화면이 지금 거른 줄로 만든다. */
export interface LogsCsvExportInput {
  content: string;
  /** 저장 창에 미리 넣을 파일 이름. */
  fileName: string;
  /** 내보낸 줄 수 — 내보냈다는 기록에 남긴다. */
  rowCount: number;
  /** 팀 기록이면 그 팀 — 내보냈다는 줄이 그 팀 기록에도 남는다. */
  vaultId?: string | null;
}

export interface LogsCsvExportResult {
  canceled: boolean;
  savedPath: string | null;
}

export interface TeamActivityQuery {
  before?: number;
  after?: number;
  limit?: number;
}

/**
 * 팀 녹화 상태. live 는 아직 받는 중(열면 그때까지 재생), cut 은 끝을 알리지 못하고 끊김, truncated 는 한 개
 * 최대를 넘어 앞부분만, deleted 는 팀 녹화 한도로 지워짐.
 */
export type TeamReplayState = "live" | "ended" | "cut" | "truncated" | "deleted";

/** 서버에 있는 팀 녹화 하나의 상태 — 기록 화면의 Replay 단추가 본다. */
export interface TeamReplayStatus {
  recordingId: string;
  state: TeamReplayState;
  authorEmail: string;
  /** 서버에 온 구간 수. 0 이면 아직 볼 것이 없다(녹화한 쪽 앱이 첫 구간을 보내는 중). */
  segmentCount: number;
  /** 내가 받아 볼 수 있는지 — 관리자 이상이거나 내가 녹화한 것. 아니면 서버가 내주지 않는다. */
  viewable: boolean;
}

/** 개인 기록·리플레이 동기화의 기기 하나(설정 화면의 기기 목록). */
export interface PersonalHistoryDeviceView {
  id: string;
  /** 기기의 호스트명. 줄을 하나도 받지 못한 기기(제외 목록에만 있음)는 null. */
  name: string | null;
  platform: string | null;
  /** 그 기기가 남긴 가장 나중 줄의 시각. 이 기기는 null. */
  lastSeenAt: string | null;
  /** 이 기기인가. */
  current: boolean;
  /** 올리기를 끈 기기인가. */
  excluded: boolean;
}

/** 개인 기록·리플레이 동기화 상태(설정 화면). */
export interface PersonalHistoryState {
  /** 로그인한 서버가 개인 기록 동기화를 아는가. 모르면(옛 자체 호스팅 서버, 로그아웃) 설정 항목을 숨긴다. */
  available: boolean;
  /** 계정에서 켜져 있는가. */
  enabled: boolean;
  /** 이 기기가 올리는가(켜짐이고 이 기기가 빠지지 않음). */
  uploading: boolean;
  currentDeviceId: string;
  devices: PersonalHistoryDeviceView[];
}

/** 볼트 이력에서 바뀐 필드 하나. 값은 화면에 보일 모양이다(가리키는 것은 그 이름). 보이지 않는 값이면 이름만 있다. */
export interface VaultChangedField {
  name: string;
  was?: string | number | boolean | null;
  now?: string | number | boolean | null;
}

/** 볼트 이력의 항목 하나 — 그 저장이 고치거나 지우거나 되살린 레코드. */
export interface VaultChangeItem {
  kind: ChangedKind;
  recordId: string;
  /** 그때의 이름(호스트 이름·그룹 경로·포워딩 이름 등). 알 수 없으면 null. */
  label: string | null;
  /** 지웠는지(아니면 고쳤다). */
  deleted: boolean;
  /** 고친 것이고 그 뒤 이름이 바뀌었으면 지금 이름. */
  currentLabel: string | null;
  fields: VaultChangedField[];
}

/** 한 번에 저장한 변경. 복원하면 함께 되돌아온다. */
export interface VaultChangeSet {
  set: string;
  time: string;
  /** 바꾼 사람이나 에이전트. 계정 없이 고쳤거나 예전 앱이 고쳤으면 비어 있다. */
  by: ChangeAuthor;
  /** 이력에서 복원한 저장. 지웠던 것을 되살린 항목은 바뀐 필드가 없다. */
  isRestore: boolean;
  items: VaultChangeItem[];
  /** 그 뒤에 다시 바뀐 것이 있다 — 복원하면 그 변경을 덮는다. */
  changedLater: boolean;
  /** 복원할 것이 있다. 지운 것을 되살리기만 한 저장에는 없다. */
  restorable: boolean;
  /** 모두 지금 내용과 같다 — 이미 복원했거나 되돌려져 복원할 것이 없다. */
  restored: boolean;
}

export interface VaultChangesPage {
  sets: VaultChangeSet[];
  /** 더 오래된 묶음을 받을 기준(list 의 before). 끝이면 null. */
  nextBefore: string | null;
}

/** 복원할 것 — 묶음 전체, 또는 그 가운데 레코드 하나(호스트면 그 호스트의 비밀번호까지). */
export interface VaultChangeRef {
  set: string;
  record?: { kind: ChangedKind; id: string };
}

/** 복원에 든 레코드 하나. */
export interface VaultRestoredRecord {
  kind: ChangedKind;
  recordId: string;
  label: string | null;
}

/** 복원에서 건너뛴 레코드. */
export interface VaultRestoreSkipped extends VaultRestoredRecord {
  /** other-vault: 다른 볼트에 같은 것이 있다. unreadable: 남은 내용이 없거나 이 앱이 열 수 없다(더 새 버전이 만든 것 등). */
  reason: "other-vault" | "unreadable";
}

/** 복원하면 덮게 되는, 그 뒤의 변경. */
export interface VaultRestoreOverwrite extends VaultRestoredRecord {
  /** 그 뒤에 바꾼 사람과 시각. 지운 것을 그 뒤 다시 만든 것이면 알 수 없다(null). */
  by: ChangeAuthor | null;
  at: string | null;
}

export type VaultRestoreOutcome =
  /** 그 뒤에 바뀐 것을 덮게 된다 — 쓰지 않았다. 덮어도 되면 overwrite 로 다시 부른다. */
  | { status: "needs-confirm"; overwrites: VaultRestoreOverwrite[] }
  | {
      status: "restored";
      restored: VaultRestoredRecord[];
      /** 복원한 것이 쓰는데 지워져 있어 함께 돌아온 것(비밀번호·점프 호스트 등). */
      dependencies: VaultRestoredRecord[];
      /** 다른 볼트에 같은 것이 있거나 이 앱이 열 수 없어 건너뛴 것. */
      skipped: VaultRestoreSkipped[];
    };

/** 팀 녹화를 열 때 함께 받는 것. 이 기기의 녹화에는 없다. */
export interface TeamReplayView {
  teamId: string;
  authorEmail: string;
  state: TeamReplayState;
  /** 녹화한 쪽 앱이 세션 동안 만들어 올린 명령 목록. 이 앱이 모르는 형식이 섞였으면 null(업데이트하면 보인다). */
  commands: ReplayCommandScanResult | null;
  /** 스냅샷이 있는 구간(재생 창 구간 번호)과 그 시각. 화면은 멀리 건너뛸 때 readSnapshot 으로 받는다. */
  snapshots: Array<{ segment: number; atMs: number }>;
}

/** 재생 창이 처음 받는 것. 팀 녹화면 team 이 있다. */
export interface SessionReplayView extends SessionReplayIndex {
  team?: TeamReplayView;
}

/**
 * 동기화 암호를 초기화하거나 탈퇴하면 빠질 팀 하나(두 확인 창이 알린다). 혼자인 팀은 서버에서도 지워진다 — 혼자인지는 서버 목록에서만
 * 알아서, 못 읽었으면 null 이다.
 */
export interface TeamVaultResetItem {
  name: string;
  soleMember: boolean | null;
}

/** 이 기기에 있는 팀 하나. */
export interface TeamListItem {
  id: string;
  name: string;
  role: TeamRole;
  syncState: TeamSyncStateName;
  syncError: string | null;
}

export interface TeamMember {
  userId: string;
  email: string;
  role: TeamRole;
  /** 팀 키 사본을 올렸다(링크로 들어와 끝까지 마쳤다). */
  hasKey: boolean;
  addedBy: string;
  addedByEmail: string;
  addedAt: string;
}

export interface TeamInvite {
  code: string;
  createdBy: string;
  createdByEmail: string;
  /** 이 링크로 들어오는 사람의 역할. */
  role: TeamInviteRole;
  expiresAt: string;
  useCount: number;
  createdAt: string;
  active: boolean;
  revokedAt: string | null;
  /**
   * 다시 복사할 링크. 링크의 비밀값은 팀 키로 잠가 링크 기록에 함께 두므로 관리자 이상이 링크가 살아 있는
   * 동안 다시 복사한다. 쓸 수 없는 링크와 그 칸이 없는 링크(이 기능 전에 만든 것)는 null 이다.
   */
  link: string | null;
}

/** 만든 초대 링크. 같은 링크를 관리자 이상이 링크 목록(`TeamInvite.link`)에서 다시 복사할 수 있다. */
export interface TeamInviteCreated {
  link: string;
  invite: TeamInvite;
}

/** 링크를 열었을 때 참여 카드에 보일 것. */
export interface TeamInviteInfo {
  teamId: string;
  teamName: string;
  inviterEmail: string;
  memberCount: number;
  /** 들어가면 받을 역할. */
  role: TeamInviteRole;
  expiresAt: string;
  /** 이 기기에 이미 그 팀이 있다. */
  alreadyJoined: boolean;
}

/**
 * 참여 카드에 띄울 것. 열 수 있는 링크면 팀 정보(`ok`), 아니면 왜 못 여는지다.
 * - other-server: 다른 동기화 서버의 팀이다(그 서버로 로그인하면 들어갈 수 있다)
 * - expired: 기한이 지났거나 취소됐거나 없는 링크다
 * - update-required: 이 앱이 모르는 새 형식의 링크다
 * - invalid: 잘린 링크다
 */
export type TeamInvitePreview =
  | ({ status: "ok" } & TeamInviteInfo)
  | { status: "other-server"; serverHost: string }
  | { status: "expired" }
  | { status: "update-required" }
  | { status: "invalid" };

/** 볼트 사이 복사에서 고른 것 — 호스트 여럿, 또는 그룹 여럿(하위 그룹과 호스트 통째로). */
export type VaultCopySelection =
  | { kind: 'hosts'; hostIds: string[] }
  /** 그룹마다 놓은 자리 아래에 그 이름으로 간다. 그룹과 그 안의 그룹을 함께 고르면 바깥 그룹째 한 번 복사한다. */
  | { kind: 'groups'; groupPaths: string[] }
  /** 워크스페이스와 그 창의 호스트(호스트가 쓰는 것까지). 창은 복사본 호스트로 다시 잇는다. */
  | { kind: 'workspaces'; workspaceIds: string[] };

/** 개인 ↔ 팀(또는 팀 ↔ 팀) 복사. 볼트 id 는 'personal' 이나 팀 id 다. */
export interface VaultCopyRequest {
  sourceVaultId: string;
  targetVaultId: string;
  selection: VaultCopySelection;
  /** 대상 볼트에서 놓을 그룹 경로. 없으면 맨 위. */
  targetGroupPath?: string | null;
  /**
   * 대상이 팀일 때 호스트의 비밀번호·SSH 키도 팀에 함께 넣는다. 기본 켬. 끄면 복사한 사람의 내 자격 증명에만
   * 두고, 다른 멤버는 처음 접속할 때 자기 것을 넣는다. AWS 정적 키와 tailnet auth key 는 이 값과 상관없이 대상
   * 볼트에 따라가고, 팀이면 동기화하지 않아 복사한 기기에만 있다(팀에는 설정만).
   */
  shareSecrets?: boolean;
}

/** 확인 창에 보일 종류별 개수. */
export interface VaultCopyCounts {
  groups: number;
  hosts: number;
  /** 고르지 않았는데 함께 오는 호스트(점프·VNC 터널). hosts 에 들어 있다. */
  dependencyHosts: number;
  /**
   * 비밀번호와 키 — 대상 볼트에 들어가는 것만 센다. 팀으로 갈 때는 호스트 비밀값뿐이다(AWS 정적 키·tailnet auth
   * key 는 동기화하지 않아 복사한 기기에만 있다). 개인으로 가져올 때는 그 둘도 센다.
   */
  secrets: number;
  knownHosts: number;
  portForwards: number;
  dnsOverrides: number;
  snippets: number;
  awsProfiles: number;
  tailnets: number;
  workspaces: number;
}

/** 팀 호스트에 쓰는 내 자격 증명 — 넣을 때. 비운 칸은 호스트 것을 쓴다. */
export interface MyHostCredentialsInput {
  username?: string;
  authType?: AuthType;
  password?: string;
  passphrase?: string;
  privateKeyPem?: string;
  certificateText?: string;
  domain?: string;
  privateKeyPath?: string;
  certificatePath?: string;
}

/** 내 자격 증명이 무엇을 담았는지(비밀값은 돌려주지 않는다). */
export interface MyHostCredentialsSummary {
  username: string | null;
  authType: AuthType | null;
  domain: string | null;
  hasPassword: boolean;
  hasPrivateKey: boolean;
  hasCertificate: boolean;
  hasPassphrase: boolean;
}

export interface VaultCopyResult {
  /** 원본 호스트 id → 복사본 id. */
  hostIds: Record<string, string>;
  /** 원본 워크스페이스 id → 복사본 id(워크스페이스를 복사했을 때). */
  workspaceIds: Record<string, string>;
  counts: VaultCopyCounts;
}

/**
 * 이 계정으로 팀을 쓸 수 있는지. 못 쓰면 화면은 팀 메뉴(Teams 탭)를 그리지 않는다.
 * - signed-out: 로그인하지 않았다(계정 없이 쓰는 중 포함)
 * - vault-locked: 볼트가 잠겨 있다
 * - unsupported-vault: 팀 키를 감쌀 E2EE 볼트가 아니다(옛 볼트)
 * - server-unsupported: 서버가 팀을 모른다(옛 자체 호스팅)
 * - developer-mode-off: 이 기기에서 개발자 모드가 꺼져 있다(팀은 아직 실험 중인 기능이다)
 */
export type TeamAvailability =
  | { available: true }
  | {
      available: false;
      reason: "signed-out" | "vault-locked" | "unsupported-vault" | "server-unsupported" | "developer-mode-off";
    };

/** 이 기기에 있는 팀 볼트 하나와 그 그룹. 그룹 경로는 볼트 안에서만 유일해서 볼트마다 따로 준다. */
export interface TeamVaultEntry extends TeamListItem {
  groups: GroupRecord[];
}

/**
 * 화면이 레코드의 볼트를 찾는 표. 레코드 모양은 그대로 두고, 팀 레코드의 id 로 그 팀을 찾는다 — id 는 볼트를
 * 넘어 겹치지 않는다. 표에 없는 레코드는 개인 볼트 것이다.
 *
 * id 가 겹친 팀 레코드는 목록에 나오지 않으므로 표에도 없다(목록과 같은 규칙 — 개인이 이기고, 팀끼리는 먼저
 * 있는 팀이 이긴다).
 */
export interface VaultIndex {
  /** 이 기기의 팀 볼트. 개인 볼트는 늘 있으므로 따로 두지 않는다. */
  teams: TeamVaultEntry[];
  teamIdByHostId: Record<string, string>;
  teamIdByWorkspaceId: Record<string, string>;
  teamIdByPortForwardId: Record<string, string>;
  teamIdByDnsOverrideId: Record<string, string>;
  teamIdBySnippetId: Record<string, string>;
  /** 팀 호스트에 둔 내 사용자 이름(내 자격 증명에 있을 때만). 화면은 팀 레코드의 이름 대신 이것을 보인다. */
  myUsernameByHostId: Record<string, string>;
}

export interface DesktopApi {
  auth: {
    getState: () => Promise<AuthState>;
    bootstrap: () => Promise<AuthState>;
    retryOnline: () => Promise<AuthState>;
    /** 계정 없이 이 기기에서만 쓰기 시작한다(데스크톱 전용). */
    startLocalOnly: () => Promise<AuthState>;
    beginBrowserLogin: () => Promise<void>;
    reopenBrowserLogin: () => Promise<void>;
    cancelBrowserLogin: () => Promise<void>;
    logout: () => Promise<void>;
    // 회원 탈퇴 — 서버의 모든 사용자 데이터를 즉시 영구 삭제하고 로컬 세션을 정리한다.
    deleteAccount: () => Promise<void>;
    changeAccountPassword: (
      currentPassword: string,
      newPassword: string,
    ) => Promise<void>;
    // 패스키(WebAuthn) — 설정에서 추가(시스템 브라우저로 등록 페이지 오픈)/목록/삭제.
    addPasskey: () => Promise<void>;
    listPasskeys: () => Promise<PasskeyCredential[]>;
    deletePasskey: (credentialId: string) => Promise<void>;
    // E2EE 볼트 — 동기화 암호 설정/잠금해제/초기화/변경.
    setupVault: (passphrase: string) => Promise<void>;
    unlockVault: (passphrase: string) => Promise<void>;
    resetVault: () => Promise<void>;
    // 새 동기화 암호로 초기화 — 지우기와 새 암호 설정을 한 번에 한다(다른 기기가 "암호 없음" 사이를 보지 않게).
    resetVaultWithPassphrase: (passphrase: string) => Promise<void>;
    changeVaultPassphrase: (
      currentPassphrase: string,
      nextPassphrase: string,
    ) => Promise<void>;
    // 기존(v1) 유저의 E2EE 전환.
    migrateVault: (passphrase: string) => Promise<void>;
    onEvent: (listener: (state: AuthState) => void) => () => void;
  };
  sync: {
    bootstrap: () => Promise<SyncStatus>;
    /**
     * 다른 기기의 변경을 기다린다(서버 롱폴링). 'changed' 면 지금 bootstrap 으로 당긴다.
     * 서버가 대기를 모르면 30초마다 'changed' 가 온다(live: false).
     */
    pushDirty: () => Promise<SyncStatus>;
    /** 저장할 내용을 화면이 통째로 만들기 전에 — 못 받은 것을 받는다(길어야 2초). */
    pullFirst: () => Promise<void>;
    status: () => Promise<SyncStatus>;
    exportDecryptedSnapshot: () => Promise<SyncPayloadV2>;
  };
  bootstrap: {
    getInitialSnapshot: () => Promise<DesktopBootstrapSnapshot>;
    getSyncedWorkspaceSnapshot: () => Promise<DesktopSyncedWorkspaceSnapshot>;
    onWorkspaceChanged: (listener: () => void) => () => void;
  };
  hosts: {
    list: () => Promise<HostRecord[]>;
    /** vaultId 는 만들 볼트다. 없으면 개인, 팀 ID 면 그 팀 볼트(비밀값도 그 팀에 둔다). */
    create: (
      draft: HostDraft,
      secrets?: HostSecretInput,
      vaultId?: string | null,
    ) => Promise<HostRecord>;
    update: (
      id: string,
      draft: HostDraft,
      secrets?: HostSecretInput,
    ) => Promise<HostRecord>;
    /** 한 번에 지운다 — 동기화와 다른 창 알림도 한 번이다. */
    remove: (ids: string[]) => Promise<void>;
    setFavorite: (id: string, favorite: boolean) => Promise<HostRecord | null>;
    /**
     * SSH 로 붙을 사용자 이름을 둔다(사용자 이름이 없을 때 묻는 창). 개인 호스트는 레코드에, 팀 호스트는 내
     * 자격 증명에 둔다 — 팀 레코드에 쓰면 팀 모두의 사용자 이름이 바뀐다.
     */
    setLoginUsername: (id: string, username: string) => Promise<HostRecord | null>;
    /**
     * 이 호스트의 터미널 테마만 바꾼다. null 은 앱 설정을 따른다는 뜻.
     *
     * 호스트 폼을 거치지 않고 바꾸는 값이라 좁은 setter 로 둔다 — update() 로 통째로 저장하면
     * draft 에 없는 필드가 날아간다(setFavorite 과 같은 이유).
     */
    setTerminalTheme: (
      id: string,
      terminalThemeId: TerminalThemeId | null,
    ) => Promise<HostRecord | null>;
    /**
     * 연결할 때 감지한 운영체제를 기록한다(호스트 아이콘용).
     *
     * 폼을 거치지 않는 값이라 좁은 setter 로 둔다. 달라졌을 때만 부르는 것은 부르는 쪽의
     * 몫이다 — 매 연결마다 쓰면 동기화가 시끄러워진다.
     */
    setDetectedOs: (
      id: string,
      detectedOs: HostDetectedOs | null,
    ) => Promise<HostRecord | null>;
    /** 메모를 저장한다(준 것만). 누가 언제 고쳤는지는 메인이 남긴다. */
    saveNotes: (id: string, input: NotesInput) => Promise<HostRecord | null>;
  };
  /**
   * 개인 볼트의 그룹(list). 쓰기는 마지막 인자 vaultId 로 볼트를 고른다 — 없으면 개인, 팀 ID 면 그 팀 볼트
   * (이 기기에 없는 팀이면 던진다). 팀 볼트에 쓴 결과의 목록은 그 팀 것이라, 화면은 팀에 쓴 뒤 목록을 다시
   * 읽는다.
   */
  groups: {
    list: () => Promise<GroupRecord[]>;
    create: (name: string, parentPath?: string | null, vaultId?: string | null) => Promise<GroupRecord>;
    remove: (path: string, mode: GroupRemoveMode, vaultId?: string | null) => Promise<GroupRemoveResult>;
    move: (
      path: string,
      targetParentPath: string | null,
      vaultId?: string | null,
    ) => Promise<GroupPathMutationResult>;
    rename: (path: string, name: string, vaultId?: string | null) => Promise<GroupPathMutationResult>;
    /**
     * 직접 정렬 순서를 저장한다. 보통 한 건이지만, 형제 사이 간격이 닫히면 그 부모 아래를
     * 통째로 다시 매기므로 배열로 받는다(group-ordering 의 planGroupReorder).
     */
    setOrder: (
      assignments: Array<{ id: string; sortRank: number }>,
      vaultId?: string | null,
    ) => Promise<GroupRecord[]>;
    /** 그룹의 메모를 저장한다(준 것만). */
    saveNotes: (path: string, input: NotesInput, vaultId?: string | null) => Promise<GroupRecord | null>;
  };
  aws: {
    /** vaultId 는 볼 볼트다. 없으면 개인, 팀 ID 면 그 팀 볼트(이 기기에 없는 팀이면 빈 목록). */
    listProfiles: (vaultId?: string | null) => Promise<AwsProfileSummary[]>;
    listExternalProfiles: () => Promise<AwsProfileSummary[]>;
    createProfile: (input: AwsProfileCreateInput) => Promise<void>;
    prepareSsoProfile: (
      input: AwsSsoProfilePrepareInput,
    ) => Promise<AwsSsoProfilePrepareResult>;
    /**
     * vaultId 는 그 프로필이 든 볼트다(설정의 팀 묶음). 없으면 개인. 관리 입력(만들기·고치기·리전·이름 바꾸기)은
     * 입력의 vaultId 로 같은 뜻이다. 팀 것도 화면에서는 원래 이름으로 다룬다.
     */
    getProfileDetails: (profileName: string, vaultId?: string | null) => Promise<AwsProfileDetails>;
    getExternalProfileDetails: (profileName: string) => Promise<AwsProfileDetails>;
    importExternalProfiles: (
      input: AwsExternalProfileImportInput,
    ) => Promise<AwsExternalProfileImportResult>;
    updateProfile: (input: AwsProfileUpdateInput) => Promise<void>;
    updateProfileRegion: (input: AwsProfileRegionUpdateInput) => Promise<void>;
    renameProfile: (input: AwsProfileRenameInput) => Promise<void>;
    deleteProfile: (profileName: string, vaultId?: string | null) => Promise<void>;
    getProfileStatus: (profileName: string, vaultId?: string | null) => Promise<AwsProfileStatus>;
    getProfileStatusById: (profileId: string) => Promise<AwsProfileStatus>;
    login: (profileName: string, vaultId?: string | null) => Promise<void>;
    loginById: (profileId: string) => Promise<void>;
    /**
     * 가져오기 창의 찾기(지역·EC2·ECS, 아래 Windows 비밀번호·SSH 검사도). vaultId 는 창에서 고른 볼트다 — 팀이면 그
     * 팀의 프로필(원래 이름)로 찾는다. 없거나 개인이면 개인 프로필이다.
     */
    listRegions: (profileName: string, vaultId?: string | null) => Promise<string[]>;
    listEc2Instances: (
      profileName: string,
      region: string,
      vaultId?: string | null,
    ) => Promise<AwsEc2InstanceSummary[]>;
    /**
     * Windows 초기 관리자 비밀번호를 가져온다. 개인키는 메인 프로세스가 받아 그 자리에서 복호화하고
     * 어디에도 남기지 않는다. 못 가져오는 경우가 흔해서 이유를 함께 돌려준다.
     */
    getWindowsPassword: (input: {
      profileName: string;
      region: string;
      instanceId: string;
      privateKeyPem: string;
      vaultId?: string | null;
    }) => Promise<AwsWindowsPasswordResult>;
    listEcsClusters: (
      profileName: string,
      region: string,
      vaultId?: string | null,
    ) => Promise<AwsEcsClusterListItem[]>;
    loadEcsClusterSnapshot: (hostId: string) => Promise<AwsEcsClusterSnapshot>;
    loadEcsClusterUtilization: (
      hostId: string,
    ) => Promise<AwsEcsClusterUtilizationSnapshot>;
    loadEcsServiceActionContext: (
      hostId: string,
      serviceName: string,
    ) => Promise<AwsEcsServiceActionContext>;
    loadEcsServiceLogs: (
      input: AwsEcsServiceLogsInput,
    ) => Promise<AwsEcsServiceLogsSnapshot>;
    openEcsExecShell: (
      input: AwsEcsExecShellInput,
    ) => Promise<{ sessionId: string }>;
    startEcsServiceTunnel: (
      input: AwsEcsEphemeralTunnelStartInput,
    ) => Promise<PortForwardRuntimeRecord>;
    stopEcsServiceTunnel: (runtimeId: string) => Promise<void>;
    listEcsTaskTunnelServices: (
      hostId: string,
    ) => Promise<AwsEcsTaskTunnelServiceSummary[]>;
    loadEcsTaskTunnelService: (
      hostId: string,
      serviceName: string,
    ) => Promise<AwsEcsTaskTunnelServiceDetails>;
    inspectHostSshMetadata: (
      input: AwsHostSshInspectionInput & { vaultId?: string | null },
    ) => Promise<AwsHostSshInspectionResult>;
    loadHostSshMetadata: (hostId: string) => Promise<HostRecord>;
  };
  warpgate: {
    testConnection: (
      baseUrl: string,
      token: string,
    ) => Promise<WarpgateConnectionInfo>;
    getConnectionInfo: (
      baseUrl: string,
      token: string,
    ) => Promise<WarpgateConnectionInfo>;
    listSshTargets: (
      baseUrl: string,
      token: string,
    ) => Promise<WarpgateTargetSummary[]>;
    startBrowserImport: (baseUrl: string) => Promise<{ attemptId: string }>;
    cancelBrowserImport: (attemptId: string) => Promise<void>;
    onImportEvent: (listener: (event: WarpgateImportEvent) => void) => () => void;
  };
  termius: {
    probeLocal: () => Promise<TermiusProbeResult>;
    importSelection: (
      input: TermiusImportSelectionInput,
    ) => Promise<TermiusImportResult>;
    discardSnapshot: (snapshotId: string) => Promise<void>;
  };
  openssh: {
    probeDefault: () => Promise<OpenSshProbeResult>;
    addFileToSnapshot: (
      input: OpenSshSnapshotFileInput,
    ) => Promise<OpenSshProbeResult>;
    importSelection: (
      input: OpenSshImportSelectionInput,
    ) => Promise<OpenSshImportResult>;
    discardSnapshot: (snapshotId: string) => Promise<void>;
  };
  hostTransfer: {
    previewExport: (
      selection: HostExportAssetSelection | string[],
    ) => Promise<HostExportPreview>;
    exportSelection: (
      input: HostExportSelectionInput,
    ) => Promise<HostExportResult>;
    pickImportFile: () => Promise<DolgateImportFileSelection | null>;
    probeImport: (
      filePath: string,
      password: string,
    ) => Promise<DolgateImportPreview>;
    commitImport: (snapshotId: string) => Promise<DolgateImportResult>;
    discardImport: (snapshotId: string) => Promise<void>;
  };
  xshell: {
    probeDefault: () => Promise<XshellProbeResult>;
    addFolderToSnapshot: (
      input: XshellSnapshotFolderInput,
    ) => Promise<XshellProbeResult>;
    importSelection: (
      input: XshellImportSelectionInput,
    ) => Promise<XshellImportResult>;
    discardSnapshot: (snapshotId: string) => Promise<void>;
  };
  rdp: {
    connect: (
      sessionId: string,
      hostId: string,
      /**
       * 원격 화면이 들어갈 자리의 크기.
       *
       * 접속할 때 이 크기로 붙어야 화면이 뜨는 순간부터 창에 맞는다. 없으면 메인이 창 크기로
       * 대신한다.
       */
      viewport?: { width: number; height: number },
      /** 요청 창에 넣은 값(rdpSecrets). 저장된 것보다 먼저 쓰고, 붙으면 제자리에 저장한다. */
      attempt?: ConnectAttemptSecrets,
      /** 에이전트(MCP)를 위해 여는 화면이다. 화면 하나만 쓰고 소리·마이크·카메라·폴더를 잇지 않는다. */
      forAgent?: boolean,
    ) => Promise<import("./rdp").RdpConnectedPayload | CredentialsNeededResult | ConnectFailureReportedResult>;
    disconnect: (sessionId: string) => Promise<void>;
    sendInput: (
      sessionId: string,
      events: import("./rdp").RdpInputEvent[],
    ) => void;
    /** 캡처한 마이크 PCM(협상된 사양의 16-bit PCM). 사양은 `microphoneFormat` 이벤트가 알린다. */
    sendMicrophoneAudio: (sessionId: string, chunk: ArrayBuffer) => void;
    /** 인코딩된 카메라 프레임 한 장. 서버가 허락한 만큼만 보낸다(cameraCredit). */
    sendCameraFrame: (sessionId: string, chunk: ArrayBuffer) => void;
    trustCertificate: (sessionId: string, accept: boolean) => Promise<void>;
    /**
     * 신뢰한 서버 인증서를 해제한다(설정 › Security 목록). 갱신된 호스트 레코드를 돌려준다.
     *
     * 이 신뢰는 known_hosts 가 아니라 호스트 레코드에 있어서 세션이 아니라 hostId 를 받는다.
     */
    revokeCertificateTrust: (hostId: string) => Promise<HostRecord | null>;
    requestResize: (sessionId: string, width: number, height: number) => void;
    sendClipboardText: (sessionId: string, text: string) => void;
    syncClipboard: (sessionId: string) => void;
    /** 원격 화면이 키보드를 잡았는지. 메인이 자기 단축키를 비켜 주는 데 쓴다. */
    setKeyboardCapture: (active: boolean) => void;
    pickShareFolder: () => Promise<string | null>;
    /** 배치도 UI 가 그릴 로컬 디스플레이 목록. */
    listMonitors: () => Promise<import("./rdp").RdpLocalMonitor[]>;
    /** 이미 붙어 있는 세션의 접속 정보. 모니터별 창이 뒤늦게 붙을 때 쓴다. */
    describeSession: (
      sessionId: string,
    ) => Promise<import("./rdp").RdpConnectedPayload | null>;
    /** 지금 화면 전체를 한 번 더 보내게 한다. 도중에 붙는 창이 쓴다. */
    requestRefresh: (sessionId: string) => void;
    /** 원격 모니터를 물리 화면마다 펼친다. 메인 창이 맡을 모니터 번호를 돌려준다. */
    spreadMonitors: (sessionId: string) => Promise<number | null>;
    /** 펼친 창을 접고 메인 창을 데스크톱 전체 보기로 되돌린다. */
    collapseMonitors: (sessionId: string) => Promise<void>;
    onEvent: (
      listener: (event: import("./rdp").RdpSessionEvent) => void,
    ) => () => void;
    onFrame: (
      sessionId: string,
      listener: (frame: import("./rdp").RdpFramePayload) => void,
    ) => () => void;
    onAudio: (
      sessionId: string,
      listener: (audio: import("./rdp").RdpAudioPayload) => void,
    ) => () => void;
  };
  // RDP 와 같은 모양이되 RFB 에 없는 것들이 빠져 있다(오디오·클립보드 동기화·모니터 배치).
  vnc: {
    /** SSH 터널 호스트(또는 그 점프)의 자격 증명을 넣어야 붙으면 오류 대신 그 홉을 알린다. attempt 는 요청 창에 넣은 값. */
    connect: (
      sessionId: string,
      hostId: string,
      attempt?: ConnectAttemptSecrets,
      /** 에이전트(MCP)를 위해 여는 화면이다. */
      forAgent?: boolean,
    ) => Promise<import("./vnc").VncConnectedPayload | CredentialsNeededResult | ConnectFailureReportedResult>;
    disconnect: (sessionId: string) => Promise<void>;
    sendInput: (
      sessionId: string,
      events: import("./vnc").VncInputEvent[],
    ) => void;
    /**
     * 지금 로컬 클립보드를 원격에 올려 달라. 값은 메인이 읽는다 — 클립보드 소유자가 하나여야
     * 값이 왕복하지 않는다.
     */
    syncClipboard: (sessionId: string) => void;
    /** 창 크기에 맞춰 원격 화면 크기를 요청한다. 서버가 지원하지 않으면 코어가 버린다. */
    requestDesktopSize: (
      sessionId: string,
      width: number,
      height: number,
    ) => void;
    /** 화면 전체를 다시 받는다. 캔버스가 크기 변경으로 그림을 잃었을 때 쓴다. */
    refreshScreen: (sessionId: string) => void;
    /** 이미 붙어 있는 세션의 화면 크기. 뒤늦게 붙는 캔버스가 쓴다. */
    describeSession: (
      sessionId: string,
    ) => Promise<import("./vnc").VncConnectedPayload | null>;
    onEvent: (
      listener: (event: import("./vnc").VncSessionEvent) => void,
    ) => () => void;
    onFrame: (
      sessionId: string,
      listener: (frame: import("./vnc").VncFramePayload) => void,
    ) => () => void;
    /** 서버가 보낸 커서 모양. 이걸 그리지 않으면 원격 커서가 아예 보이지 않는다. */
    onCursor: (
      sessionId: string,
      listener: (cursor: import("./vnc").VncCursorPayload) => void,
    ) => () => void;
  };
  ssh: {
    /**
     * EC2 호스트면 **실제로 탄 전송**(`awsTransport`)과, SSM 셸로 물러났을 때의 사연
     * (`awsFallback`)이 함께 온다. 연결은 됐으니 오류가 아니라서 예전에는 아무 데도 안 나왔다.
     * 문장이 아니라 구조로 넘긴다 — 화면이 토스트·툴팁으로 나눠 쓴다.
     */
    connect: (input: DesktopConnectInput) => Promise<
      | {
          sessionId: string;
          awsTransport?: AwsSessionTransport;
          awsFallback?: AwsSessionFallback;
          sessionProtocol?: 'ssh' | 'mosh' | 'ssm-shell';
        }
      // 붙기 전에 쓸 비밀번호가 없는 홉을 찾으면 코어를 부르지 않고 그 홉을 알린다.
      | CredentialsNeededResult
    >;
    connectLocal: (
      input: DesktopLocalConnectInput,
    ) => Promise<{ sessionId: string }>;
    write: (sessionId: string, data: string) => Promise<void>;
    writeBinary: (sessionId: string, data: Uint8Array) => Promise<void>;
    resize: (sessionId: string, cols: number, rows: number) => Promise<void>;
    /**
     * 출력 흐름 제어. 세션 출력을 구독하면 flowStart, 처리한 만큼
     * flowAck(0 이면 "아직 처리 중"), 구독을 끊으면 flowStop. 창이 숨거나 다시 보이면
     * flowVisibility. 보내고 잊는다.
     */
    flowStart: (sessionId: string) => void;
    flowAck: (sessionId: string, bytes: number) => void;
    flowStop: (sessionId: string) => void;
    flowVisibility: (sessionId: string, hidden: boolean) => void;
    disconnect: (sessionId: string) => Promise<void>;
    prepareAutocomplete: (sessionId: string) => Promise<void>;
    refreshAutocomplete: (sessionId: string) => Promise<void>;
    stopAutocomplete: (sessionId: string) => Promise<void>;
    installShellIntegration: (sessionId: string) => Promise<void>;
    /** shell 은 렌더러가 실행된 명령에서 알아낸 셸 이름(모르면 생략). */
    reinjectShellIntegration: (sessionId: string, shell?: string) => Promise<void>;
    /**
     * 이 세션에서 지금까지 실행한 명령 수를 알린다(최근 로그에 적기 위한 값).
     *
     * 세는 주체가 렌더러다 — OSC 133 블록을 아는 것이 거기뿐이라서다. 명령이 시작될 때마다
     * 보내는 이유는 **끝나는 순간을 잡으려 들지 않기 위해서**다. 세션이 어떻게 닫히든
     * (정상 종료·오류·앱 종료) 마지막으로 보낸 값이 이미 메인에 있다.
     */
    noteCommandCount: (sessionId: string, count: number) => Promise<void>;
    /**
     * 보조 채널에서 짧은 read-only 명령을 돌리고 stdout 을 받는다.
     *
     * `background: true` 는 사람이 결과를 기다리지 않는 질의다(세션 패널의 도커·호스트 지표
     * 폴링). 그런 질의는 두 번째 보조 채널에서 돌아 자동완성을 막지 않는다 — 도커의
     * `stats --no-stream` 한 번이 2초를 넘기는 일이 흔하다. 생략하면 대화형이다.
     *
     * 실패는 **결과에 담아** 온다(`failed`). 거부로 보내면 렌더러가 정상적으로 물러나는 경우까지
     * Electron 메인 로그에 오류로 쌓인다 — 렌더러의 `queryTerminalCompletion` 이 예외로 바꾼다.
     *
     * `failed` 와 `exitCode` 는 **다른 말이다.** 앞은 왕복 자체가 없었다는 뜻이고(차례를 놓쳤다,
     * 채널이 끊겼다), 뒤는 명령이 돌긴 돌았는데 어떻게 끝났느냐다. 뒤가 없어서 "명령이 실패했다"
     * 와 "찍을 것이 없었다" 가 같은 빈 문자열로 도착했고, 세션 패널이 실패를 "없습니다" 로
     * 그렸다. `stderr` 는 그때 보여 줄 원문이다 — 문구를 분류하지 않는다.
     */
    queryCompletion: (
      sessionId: string,
      command: string,
      options?: { background?: boolean; elevate?: boolean },
    ) => Promise<{
      stdout: string;
      /** 원격 명령의 종료 코드. 알아내지 못했으면 -1(모름) — 모르는 것은 실패가 아니다. */
      exitCode: number;
      stderr: string;
      failed?: boolean;
      message?: string;
    }>;
    /**
     * 이 기계의 자원을 코어가 직접 읽어 온다(로컬 세션 전용).
     *
     * 로컬 터미널의 "호스트" 는 앱이 도는 바로 그 기계라 셸에 물어볼 것이 없고, Windows 에는
     * 애초에 `queryCompletion` 이 돌릴 POSIX 셸이 없어 자원 섹션이 통째로 비어 있었다.
     *
     * `supported: false` 는 실패가 아니라 답이다 — 이 플랫폼(유닉스)이나 세션 유형에서는
     * 네이티브로 읽지 않으니 셸 경로로 돌아가라는 뜻이다.
     */
    collectHostMetrics: (
      sessionId: string,
      options?: { processLimit?: number; system?: boolean },
    ) => Promise<{ supported: boolean; sample: unknown | null; message?: string }>;
    respondKeyboardInteractive: (
      input: KeyboardInteractiveRespondInput,
    ) => Promise<void>;
    /** 연결 도중 올라온 호스트 키 신뢰 질의에 답한다. */
    respondHostKeyTrust: (input: HostKeyTrustRespondInput) => Promise<void>;
    // SSH Agent 인증 설정 시 로컬 ssh-agent 상태(도달 여부·키 개수)를 조회한다.
    probeAgent: () => Promise<SshAgentProbeResult>;
    // tmux control mode 명령. sessionId 는 pane 가상 세션 id("tmux:<controlSessionId>:<paneNum>")다.
    tmuxSplitPane: (sessionId: string, direction: "h" | "v") => Promise<void>;
    tmuxNewWindow: (sessionId: string) => Promise<void>;
    tmuxSelectWindow: (sessionId: string, windowId: string) => Promise<void>;
    tmuxSelectPane: (sessionId: string) => Promise<void>;
    tmuxKillPane: (sessionId: string) => Promise<void>;
    tmuxKillWindow: (sessionId: string, windowId: string) => Promise<void>;
    tmuxKillSession: (sessionId: string, sessionName: string) => Promise<void>;
    tmuxRefreshSessions: (sessionId: string) => Promise<void>;
    tmuxRenameWindow: (
      sessionId: string,
      windowId: string,
      name: string,
    ) => Promise<void>;
    tmuxDetach: (sessionId: string) => Promise<void>;
    tmuxCommand: (sessionId: string, command: string) => Promise<void>;
    onEvent: (listener: (event: CoreEvent) => void) => () => void;
    onData: (
      sessionId: string,
      listener: (chunk: Uint8Array) => void,
    ) => () => void;
  };
  serial: {
    connect: (input: DesktopSerialConnectInput) => Promise<{ sessionId: string }>;
    listPorts: () => Promise<SerialPortSummary[]>;
    control: (input: DesktopSerialControlInput) => Promise<void>;
  };
  sessionShares: {
    start: (input: SessionShareStartInput) => Promise<SessionShareState>;
    updateSnapshot: (input: SessionShareSnapshotInput) => Promise<void>;
    setInputEnabled: (
      input: SessionShareInputToggleInput,
    ) => Promise<SessionShareState>;
    stop: (sessionId: string) => Promise<void>;
    openOwnerChatWindow: (sessionId: string) => Promise<void>;
    sendOwnerChatMessage: (sessionId: string, text: string) => Promise<void>;
    getOwnerChatSnapshot: (
      sessionId: string,
    ) => Promise<SessionShareOwnerChatSnapshot>;
    onEvent: (listener: (event: SessionShareEvent) => void) => () => void;
    onChatEvent: (listener: (event: SessionShareChatEvent) => void) => () => void;
  };
  shell: {
    pickPrivateKey: () => Promise<PickedShellFile | null>;
    pickSshCertificate: () => Promise<PickedShellFile | null>;
    pickOpenSshConfig: () => Promise<string | null>;
    pickXshellSessionFolder: () => Promise<string | null>;
    openExternal: (url: string) => Promise<void>;
  };
  window: {
    getState: () => Promise<DesktopWindowState>;
    openNew: () => Promise<void>;
    openHost: (hostId: string) => Promise<void>;
    consumeLaunchIntent: () => Promise<DesktopWindowLaunchIntent | null>;
    minimize: () => Promise<void>;
    maximize: () => Promise<void>;
    restore: () => Promise<void>;
    /**
     * 전체화면을 켜고 끈다. 최대화와 다른 상태다 — 화면 전체를 덮고 상단바(탭 포함)가 접힌다.
     *
     * 판정은 메인이 한다(현재 상태의 반대로). 렌더러가 방향을 정하면 F11 로 방금 바뀐 뒤의
     * 낡은 값으로 같은 상태를 다시 세팅해, 버튼이 안 먹는 것처럼 보인다.
     */
    toggleFullScreen: () => Promise<void>;
    close: () => Promise<void>;
    onStateChanged: (
      listener: (state: DesktopWindowState) => void,
    ) => () => void;
    /** 메뉴(Cmd+W)의 '탭 닫기' 신호 구독. */
    onCloseActiveTab: (listener: () => void) => () => void;
    /** 메뉴(탭 이동/다시 열기) 단축키 신호 구독. */
    onTabCommand: (listener: (payload: TabCommandPayload) => void) => () => void;
    /**
     * 화면 배율(webContents.zoomFactor)이 바뀔 때마다 그 값.
     *
     * 페이지 줌은 렌더러 전체를 키우는데 macOS 신호등은 OS 가 물리 좌표로 그린다. 상단바가
     * 같이 커지면 신호등과 어긋나므로, 상단바만 이 배율의 역수로 되돌려 크기를 고정한다.
     */
    onZoomChanged: (listener: (factor: number) => void) => () => void;
  };
  system: {
    /** OS 절전/잠금 복귀 알림 구독. 자동 재연결의 즉시 재검증 트리거. */
    onResume: (listener: () => void) => () => void;
  };
  tabs: {
    list: () => Promise<TerminalTab[]>;
  };
  updater: {
    getState: () => Promise<UpdateState>;
    check: () => Promise<void>;
    download: () => Promise<void>;
    installAndRestart: () => Promise<void>;
    dismissAvailable: (version: string) => Promise<void>;
    onEvent: (listener: (event: UpdateEvent) => void) => () => void;
  };
  settings: {
    onMcpChanged?: (fn: () => void) => () => void;
    /** (예전 메인) 메인이 이 창에 MCP 연결을 부탁한다(사람이 호스트를 눌렀을 때와 같은 연결을 뒤에서 연다). */
    onMcpOpenConnection?: (fn: (request: import('../common/external-mcp').McpConnectionRequest) => void) => () => void;
    /** 가져갈 MCP 연결 부탁이 있다 — mcpPendingConnections 로 가져간다. */
    onMcpConnectionsWaiting?: (fn: () => void) => () => void;
    /** 메인이 부탁한 연결을 그만둔다. */
    onMcpCancelConnection?: (fn: (requestId: string) => void) => () => void;
    /** 에이전트가 연 원격 화면 탭에 생긴 일(에이전트가 끊었거나 사용자가 조작하기 시작했다). */
    onMcpAgentScreen?: (
      fn: (change: import('../common/external-mcp').McpAgentScreenChange) => void,
    ) => () => void;
    /** 아직 아무 창도 가져가지 않은 연결 부탁을 가져간다. */
    mcpPendingConnections?: () => Promise<import('../common/external-mcp').McpConnectionRequest[]>;
    /** 연결 탭의 상태(사람을 기다리는 이유)를 알린다. */
    mcpConnectionState?: (state: import('../common/external-mcp').McpConnectionState) => void;
    /** 연결이 실패했거나 사용자가 탭을 닫았다고 알린다. */
    mcpConnectionEnded?: (ended: import('../common/external-mcp').McpConnectionEnded) => void;
    /** 메인이 이 창에 포트포워딩 규칙을 켜 달라고 한다(사람이 시작을 누른 것과 같다). */
    onMcpStartPortForward?: (fn: (ruleId: string) => void) => () => void;
    /** 부탁받은 포트포워딩을 켜지 못했다고 알린다. */
    mcpPortForwardFailed?: (failed: { ruleId: string; message: string }) => void;
    /** 요청 창: 지금 묻는 것. */
    mcpRequestCurrent?: () => Promise<import('../common/external-mcp').McpRequestItem | null>;
    /** 요청 창: 답한다(닫으면 null). */
    mcpRequestAnswer?: (id: string, answer: import('../common/external-mcp').McpRequestAnswer | null) => Promise<void>;
    onMcpRequestChanged?: (fn: () => void) => () => void;
    /** 요청 창: 내용에 맞는 높이를 알린다. */
    mcpRequestFit?: (height: number) => void;
    /** MCP 호스트 권한 — 직접 정한 규칙(정하지 않은 호스트는 허용). */
    mcpHostRules?: () => Promise<import('@shared').McpHostRuleRecord[]>;
    /** 규칙을 정하거나(access) 지운다(null). 정한 뒤의 규칙 목록을 돌려준다. */
    mcpSetHostRule?: (input: import('../common/external-mcp').McpHostRuleInput) => Promise<import('@shared').McpHostRuleRecord[]>;
    /** 매번 확인에 MCP 화면에서 답한다. */
    mcpConfirmAnswer?: (id: string, decision: 'allow' | 'deny') => Promise<void>;
    mcpJobs?: (action?: import('../common/external-mcp').McpControl) => Promise<import('../common/external-mcp').McpRow[]>;
    /** 배지·제목 표시줄용 요약. 설정 파일을 읽지 않아 변경 알림마다 불러도 된다. */
    mcpSummary?: () => Promise<import('../common/external-mcp').McpSummary | null>;
    /** 수동 등록용 설정을 저장 창으로 파일에 쓴다. 내용은 메인이 만든다. */
    mcpSaveConfig?: (format: import('../common/external-mcp').McpConfigFormat) => Promise<import('../common/external-mcp').McpSaveConfigResult>;
    mcp?: (action: import('../common/external-mcp').McpAction) => Promise<import('../common/external-mcp').McpSettings | null>;
    get: () => Promise<AppSettings>;
    update: (input: Partial<AppSettings>) => Promise<AppSettings>;
  };
  ai: {
    testConnection: (input: AiTestConnectionInput) => Promise<AiTestResult>;
    apiKeyStatus: (providerId: AiProviderId) => Promise<AiApiKeyStatus>;
    setApiKey: (providerId: AiProviderId, key: string) => Promise<AiApiKeyStatus>;
    clearApiKey: (providerId: AiProviderId) => Promise<AiApiKeyStatus>;
    searchKeyStatus: (backend: AiSearchBackend) => Promise<AiApiKeyStatus>;
    setSearchKey: (backend: AiSearchBackend, key: string) => Promise<AiApiKeyStatus>;
    clearSearchKey: (backend: AiSearchBackend) => Promise<AiApiKeyStatus>;
    chat: (input: AiChatStartInput) => Promise<{ requestId: string }>;
    cancelChat: (requestId: string) => Promise<void>;
    respondApproval: (input: AiApprovalResponse) => Promise<void>;
    onChatEvent: (listener: (event: AiChatEvent) => void) => () => void;
    respondTerminalOutput: (input: AiTerminalOutputResponse) => Promise<void>;
    onTerminalOutputRequest: (listener: (event: AiTerminalOutputRequest) => void) => () => void;
    // Codex(ChatGPT 계정) 인증. authUrl 은 렌더러가 openExternalUrl 로 연다.
    codexLoginStart: () => Promise<CodexLoginStart>;
    codexAuthStatus: () => Promise<CodexAuthStatus>;
    codexLogout: () => Promise<void>;
    codexUsage: () => Promise<CodexUsage>;
    codexModels: () => Promise<CodexModel[]>;
    // Claude 모델 목록(Models API) — 키체인에 Claude 키가 없으면 null.
    anthropicModels: () => Promise<AiModelInfo[] | null>;
  };
  portForwards: {
    list: () => Promise<PortForwardListSnapshot>;
    create: (draft: PortForwardDraft) => Promise<PortForwardRuleRecord>;
    update: (
      id: string,
      draft: PortForwardDraft,
    ) => Promise<PortForwardRuleRecord>;
    remove: (id: string) => Promise<void>;
    /** 그 홉의 자격 증명을 넣어야 붙으면(없음·거절) 오류 대신 그 홉을 알린다. attempt 는 요청 창에 넣은 값. */
    start: (
      ruleId: string,
      attempt?: ConnectAttemptSecrets,
    ) => Promise<PortForwardRuntimeRecord | CredentialsNeededResult>;
    stop: (ruleId: string) => Promise<PortForwardRuntimeRecord>;
    onEvent: (listener: (event: PortForwardRuntimeEvent) => void) => () => void;
  };
  dnsOverrides: {
    list: () => Promise<DnsOverrideResolvedRecord[]>;
    /** Linked 는 규칙의 볼트에 만든다. Static 은 vaultId 볼트에(없으면 개인). */
    create: (draft: DnsOverrideDraft, vaultId?: string) => Promise<DnsOverrideResolvedRecord>;
    update: (id: string, draft: DnsOverrideDraft) => Promise<DnsOverrideResolvedRecord>;
    setStaticActive: (id: string, active: boolean) => Promise<DnsOverrideResolvedRecord>;
    remove: (id: string) => Promise<void>;
  };
  snippets: {
    list: () => Promise<SnippetRecord[]>;
    /** vaultId 볼트에 만든다(없으면 개인). */
    create: (draft: SnippetDraft, vaultId?: string) => Promise<SnippetRecord>;
    update: (id: string, draft: SnippetDraft) => Promise<SnippetRecord>;
    remove: (id: string) => Promise<void>;
  };
  teams: {
    /** 이 기기에 있는 팀들. */
    list: () => Promise<TeamListItem[]>;
    /** 동기화 암호를 초기화하거나 탈퇴하면 빠질 팀들. 서버 목록을 먼저 보고(잠겨 있어도 된다), 못 읽으면 이 기기 목록이다. */
    listForVaultReset: () => Promise<TeamVaultResetItem[]>;
    /** 이 계정으로 팀을 쓸 수 있는지(로그인·E2EE 볼트·서버). */
    getAvailability: () => Promise<TeamAvailability>;
    /** 팀 볼트 목록·그룹과, 팀 레코드 id → 팀 표. 화면이 레코드의 볼트를 찾는다. */
    getVaultIndex: () => Promise<VaultIndex>;
    /** 서버에서 팀 목록을 다시 읽은 뒤의 목록. */
    refresh: () => Promise<TeamListItem[]>;
    create: (name: string) => Promise<TeamListItem>;
    /** 소유자만. */
    rename: (teamId: string, name: string) => Promise<void>;
    /** 팀을 지운다. 소유자만, 다른 멤버가 남아 있어도 된다. */
    remove: (teamId: string) => Promise<void>;
    /** 소유자만. */
    transferOwnership: (teamId: string, userId: string) => Promise<void>;
    listMembers: (teamId: string) => Promise<TeamMember[]>;
    /**
     * 관리자 이상. 관리자는 멤버·읽기 전용만 뺀다. 그 멤버의 접근이 끊기고 이 팀의 초대 링크가 모두 취소된다.
     */
    removeMember: (teamId: string, userId: string) => Promise<void>;
    /** 관리자 이상. 관리자는 멤버 ↔ 읽기 전용만 바꾸고, 관리자로 올리거나 관리자를 바꾸는 것은 소유자만 한다. */
    setMemberRole: (teamId: string, userId: string, role: TeamAssignableRole) => Promise<void>;
    /** 다른 멤버가 남은 소유자는 소유권을 넘긴 뒤에 나갈 수 있다. */
    leave: (teamId: string) => Promise<void>;
    /** 관리자 이상. 기한은 1시간~30일(시간 단위), 없으면 7일. 역할은 없으면 멤버. */
    createInvite: (
      teamId: string,
      options?: { expiresInHours?: number; role?: TeamInviteRole },
    ) => Promise<TeamInviteCreated>;
    /** 관리자 이상. */
    listInvites: (teamId: string) => Promise<TeamInvite[]>;
    /** 관리자 이상. */
    revokeInvite: (teamId: string, code: string) => Promise<void>;
    getInviteInfo: (link: string) => Promise<TeamInviteInfo>;
    /** 참여 카드에 띄울 것 — 열 수 없는 링크면 그 까닭(던지지 않는다). 팀 키 상자는 받지 않는다. */
    previewInvite: (link: string) => Promise<TeamInvitePreview>;
    /** 브라우저의 링크 페이지가 넘긴, 아직 화면이 가져가지 않은 초대 링크. 가져가면 비운다. */
    takePendingInviteLink: () => Promise<string | null>;
    /** 링크 페이지가 초대 링크를 넘겼다 — takePendingInviteLink 로 가져간다. */
    onInviteLink: (listener: () => void) => () => void;
    join: (link: string) => Promise<TeamListItem>;
    /** 볼트 사이 복사를 하면 무엇이 몇 개 오는지(쓰지 않는다). */
    previewCopy: (request: VaultCopyRequest) => Promise<VaultCopyCounts>;
    /** 고른 것과 그것이 쓰는 것을 새 id 로 대상 볼트에 복사한다. 원본은 그대로다. */
    copy: (request: VaultCopyRequest) => Promise<VaultCopyResult>;
    /** 그 팀 호스트에 둔 내 자격 증명(비밀값 없이). 없으면 null. */
    getMyCredentials: (hostId: string) => Promise<MyHostCredentialsSummary | null>;
    /** 팀 호스트에 내 자격 증명을 둔다(통째로 바꾼다). 내 기기끼리만 맞춰진다. */
    setMyCredentials: (hostId: string, credentials: MyHostCredentialsInput) => Promise<MyHostCredentialsSummary | null>;
    clearMyCredentials: (hostId: string) => Promise<void>;
    /** 팀 기록(서버). after 를 주면 그 뒤를 오래된 것부터, 아니면 before 앞을 최신부터 준다. */
    listActivity: (teamId: string, query?: TeamActivityQuery) => Promise<TeamActivityItem[]>;
    /** 그 녹화들이 팀 서버에 있는지와 상태. 서버에 없는 녹화는 결과에 없다. */
    getReplayStatuses: (teamId: string, recordingIds: string[]) => Promise<TeamReplayStatus[]>;
    /** 팀 목록이 바뀌었다(참여·빠짐·이름·역할). */
    onChanged: (listener: () => void) => () => void;
  };
  /** 볼트 이력 — 개인·팀 볼트가 같다(vaultId 는 개인이면 "personal", 팀이면 팀 ID). */
  vaultHistory: {
    /** 볼트에서 바뀐 것을 한 번에 저장한 묶음으로, 새것부터. before 를 주면 그 묶음의 앞을 준다. */
    list: (vaultId: string, query?: { before?: string }) => Promise<VaultChangesPage>;
    /** 레코드 하나의 이력(호스트면 그 호스트의 비밀번호까지). 메모는 고치기 전후의 글이 함께 온다. */
    listRecord: (vaultId: string, kind: ChangedKind, recordId: string) => Promise<VaultChangeSet[]>;
    /**
     * 그 변경을 되돌리거나 지운 것을 되살린다. 그것이 쓰는데 지워진 것(비밀번호·점프 호스트 등)도 함께 돌아온다. 그 뒤에
     * 바뀐 것을 덮게 되면 overwrite 없이는 쓰지 않고 needs-confirm 을 돌려준다.
     */
    restore: (vaultId: string, change: VaultChangeRef, options?: { overwrite?: boolean }) => Promise<VaultRestoreOutcome>;
  };
  savedWorkspaces: {
    list: () => Promise<SavedWorkspaceRecord[]>;
    /**
     * 창의 호스트가 든 볼트에 만든다(로컬 창만이면 vaultId, 없으면 개인). 호스트의 볼트가 섞이거나 vaultId 와
     * 다르면 거절한다.
     */
    create: (draft: SavedWorkspaceDraft, vaultId?: string) => Promise<SavedWorkspaceRecord>;
    rename: (id: string, name: string) => Promise<SavedWorkspaceRecord>;
    moveToGroup: (id: string, groupName: string | null) => Promise<SavedWorkspaceRecord>;
    setFavorite: (id: string, favorite: boolean) => Promise<SavedWorkspaceRecord>;
    touchOpened: (id: string) => Promise<SavedWorkspaceRecord>;
    remove: (id: string) => Promise<void>;
  };
  notifications: {
    commandFinished: (payload: CommandFinishedNotification) => Promise<void>;
  };
  tailnet: {
    /**
     * vaultId 는 볼 볼트다. 없으면 개인, 팀 ID 면 그 팀 볼트(이 기기에 없는 팀이면 빈 목록). 팀 tailnet 의
     * hasAuthKey 는 이 기기에 키가 있는지다 — 키는 팀에 올리지 않는다.
     */
    list: (vaultId?: string | null) => Promise<TailnetRecord[]>;
    /**
     * authKey 를 생략하면 기존 키를 그대로 둔다. 빈 문자열이면 지운다. vaultId 는 새 설정을 둘 볼트다(없으면 개인) —
     * 있는 설정은 그것이 든 볼트에 그대로 둔다. 팀 것의 auth key 는 이 기기에만 둔다(팀에 올리지 않는다).
     */
    save: (input: {
      record: TailnetRecord;
      authKey?: string;
      vaultId?: string | null;
    }) => Promise<TailnetRecord>;
    /** 노드를 정리하고 설정까지 지운다. */
    remove: (id: string) => Promise<void>;
    /**
     * 노드를 올려 running 까지 가는지 확인한다. 반환값은 마지막 상태이고, 그 전의 진행은
     * onStatus 로 온다 — 브라우저 로그인이면 사용자가 인증하는 구간이 있어서 응답 하나로는
     * 무엇을 기다리는지 보여줄 수 없다.
     */
    test: (config: TailnetTestRequest) => Promise<TailnetStatus>;
    /** 노드 등록을 해제한다. tailnet 설정 자체는 남는다. */
    forget: (id: string) => Promise<void>;
    /** 노드를 지금 내린다. 등록은 남으므로 다시 연결해도 재인증이 없다. */
    disconnect: (id: string) => Promise<void>;
    /** 진행 중인 연결 시도를 접는다. 브라우저 로그인은 최대 3 분까지 사람을 기다린다. */
    cancel: (id: string) => Promise<void>;
    /**
     * 지금 살아 있는 노드들의 상태.
     *
     * 여기 없는 tailnet 은 연결돼 있지 않다는 뜻이다. 없는 것을 위해 노드를 만들지 않으므로,
     * 설정 화면을 여는 것만으로 모든 tailnet 이 붙는 일은 없다.
     */
    snapshot: () => Promise<TailnetSnapshot>;
    onStatus: (listener: (status: TailnetStatus) => void) => () => void;
  };
  knownHosts: {
    /** vaultId 는 볼 볼트다. 없으면 개인, 팀 ID 면 그 팀 볼트(이 기기에 없는 팀이면 빈 목록). */
    list: (vaultId?: string | null) => Promise<KnownHostRecord[]>;
    probeHost: (input: KnownHostProbeInput) => Promise<HostKeyProbeResult>;
    trust: (input: KnownHostTrustInput) => Promise<KnownHostRecord>;
    replace: (input: KnownHostTrustInput) => Promise<KnownHostRecord>;
    remove: (id: string) => Promise<void>;
  };
  logs: {
    list: () => Promise<ActivityLogRecord[]>;
    clear: () => Promise<void>;
    /** 화면이 만든 CSV 를 저장 창으로 저장한다. 취소하면 아무것도 쓰지 않는다. */
    exportCsv: (input: LogsCsvExportInput) => Promise<LogsCsvExportResult>;
    onChanged: (listener: () => void) => () => void;
  };
  /** 개인 기록·리플레이 동기화(계정 단위, 기기마다 끄기). 켜져 있으면 logs.list 에 다른 기기의 개인 기록이 합쳐진다. */
  personalHistory: {
    getState: () => Promise<PersonalHistoryState>;
    setEnabled: (enabled: boolean) => Promise<PersonalHistoryState>;
    setDeviceExcluded: (deviceId: string, excluded: boolean) => Promise<PersonalHistoryState>;
    onChanged: (listener: () => void) => () => void;
  };
  sessionReplays: {
    /** teamId 를 주면 그 팀의 녹화(서버)를 연다. 없으면 이 기기의 녹화다. */
    open: (recordingId: string, teamId?: string | null) => Promise<void>;
    /** 녹화 정보와 구간 목록(출력은 담지 않는다). */
    load: (recordingId: string, teamId?: string | null) => Promise<SessionReplayView>;
    /** 한 구간의 항목. 재생 창이 재생 위치 근처만 받아 간다. */
    readSegment: (
      recordingId: string,
      segmentIndex: number,
      teamId?: string | null,
    ) => Promise<SessionReplaySegment>;
    /** 팀 녹화의 스냅샷 하나(멀리 건너뛸 때). 쓸 수 없으면 null — 재생 창은 처음부터 그린다. */
    readSnapshot: (
      recordingId: string,
      segmentIndex: number,
      teamId: string,
    ) => Promise<ReplaySnapshot | null>;
    storageUsage: () => Promise<SessionReplayStorageUsage>;
  };
  keychain: {
    /** vaultId 는 볼 볼트다. 없으면 개인, 팀 ID 면 그 팀 볼트(이 기기에 없는 팀이면 빈 목록). */
    list: (vaultId?: string | null) => Promise<SecretMetadataRecord[]>;
    load: (secretRef: string) => Promise<LoadedManagedSecretPayload | null>;
    copyPassword: (secretRef: string) => Promise<void>;
    /** 한 번에 지운다 — 동기화도 한 번이다. */
    remove: (secretRefs: string[]) => Promise<void>;
    update: (input: KeychainSecretUpdateInput) => Promise<void>;
    cloneForHost: (input: KeychainSecretCloneInput) => Promise<void>;
  };
  sshKeys: {
    generate: (input: SshKeyGenerateInput) => Promise<SshKeyMaterialResult>;
    copyPublicKey: (secretRef: string) => Promise<void>;
    install: (input: SshKeyInstallInput) => Promise<SshKeyInstallResult>;
  };
  containers: {
    beginLifecycle: (hostId: string) => Promise<{ lifecycleId: string }>;
    reportLifecycleError: (input: {
      lifecycleId: string;
      message: string;
    }) => Promise<void>;
    /** 그 홉의 자격 증명을 넣어야 붙으면(없음·거절) 오류 대신 그 홉을 알린다. attempt 는 요청 창에 넣은 값. */
    list: (
      hostId: string,
      attempt?: ConnectAttemptSecrets,
    ) => Promise<HostContainerListResult | CredentialsNeededResult>;
    inspect: (
      hostId: string,
      containerId: string,
    ) => Promise<HostContainerDetails>;
    logs: (
      input: HostContainersLogsInput,
    ) => Promise<HostContainerLogsSnapshot>;
    startTunnel: (
      input: HostContainersEphemeralTunnelInput,
    ) => Promise<PortForwardRuntimeRecord>;
    stopTunnel: (runtimeId: string) => Promise<void>;
    openShell: (
      hostId: string,
      containerId: string,
      attempt?: ConnectAttemptSecrets,
    ) => Promise<{ sessionId: string } | CredentialsNeededResult>;
    start: (hostId: string, containerId: string) => Promise<void>;
    stop: (hostId: string, containerId: string) => Promise<void>;
    restart: (hostId: string, containerId: string) => Promise<void>;
    remove: (hostId: string, containerId: string) => Promise<void>;
    stats: (input: HostContainersStatsInput) => Promise<HostContainerStatsSample>;
    searchLogs: (
      input: HostContainersSearchLogsInput,
    ) => Promise<HostContainerLogSearchResult>;
    release: (hostId: string, lifecycleId?: string) => Promise<void>;
    onConnectionProgress: (
      listener: (event: ContainerConnectionProgressEvent) => void,
    ) => () => void;
  };
  sftp: {
    /** 그 홉의 자격 증명을 넣어야 붙으면(없음·점프 홉 거절) 오류 대신 그 홉을 알린다. */
    connect: (input: DesktopSftpConnectInput) => Promise<SftpEndpointSummary | CredentialsNeededResult>;
    /** 열린 터미널 세션의 SSH 연결 위에 SFTP 를 연다(다시 로그인하지 않는다). SSH 연결이 없는 세션이면 실패한다. */
    attach: (input: { sessionId: string; endpointId: string }) => Promise<SftpEndpointSummary>;
    disconnect: (endpointId: string) => Promise<void>;
    list: (input: SftpListInput) => Promise<DirectoryListing>;
    mkdir: (input: SftpMkdirInput) => Promise<void>;
    rename: (input: SftpRenameInput) => Promise<void>;
    chmod: (input: SftpChmodInput) => Promise<void>;
    chown: (input: SftpChownInput) => Promise<void>;
    listPrincipals: (
      input: SftpListPrincipalsInput,
    ) => Promise<SftpPrincipal[]>;
    delete: (input: SftpDeleteInput) => Promise<void>;
    readFile: (input: SftpReadFileInput) => Promise<SftpReadFileResult>;
    writeFile: (input: SftpWriteFileInput) => Promise<void>;
    startTransfer: (input: TransferStartInput) => Promise<TransferJob>;
    cancelTransfer: (jobId: string) => Promise<void>;
    pauseTransfer: (jobId: string) => Promise<void>;
    resumeTransfer: (jobId: string) => Promise<void>;
    onConnectionProgress: (
      listener: (event: SftpConnectionProgressEvent) => void,
    ) => () => void;
    onTransferEvent: (
      listener: (event: TransferJobEvent) => void,
    ) => () => void;
  };
  files: {
    getHomeDirectory: () => Promise<string>;
    getDownloadsDirectory: () => Promise<string>;
    getPathForDroppedFile: (file: File) => string | null;
    listRoots: () => Promise<FileSystemRoot[]>;
    getParentPath: (targetPath: string) => Promise<string>;
    list: (path: string) => Promise<DirectoryListing>;
    mkdir: (path: string, name: string) => Promise<void>;
    rename: (path: string, nextName: string) => Promise<void>;
    chmod: (path: string, mode: number) => Promise<void>;
    delete: (paths: string[]) => Promise<void>;
    saveZmodemDownload: (input: {
      name: string;
      bytes: Uint8Array;
    }) => Promise<{ savedPath: string }>;
    reveal: (targetPath: string) => Promise<void>;
  };
}
