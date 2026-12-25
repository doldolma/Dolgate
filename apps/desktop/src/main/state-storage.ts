import { app } from 'electron';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import type {
  ActivityLogRecord,
  AppLanguage,
  AwsProfileMetadataRecord,
  TailnetRecord,
  AwsSsmPortForwardRuleRecord,
  AppTheme,
  ContainerPortForwardRuleRecord,
  DnsOverrideRecord,
  LinkedDnsOverrideRecord,
  StaticDnsOverrideRecord,
  GlobalTerminalThemeId,
  GroupRecord,
  HomeHostViewMode,
  HostRecord,
  HostStartupCommand,
  HostEnvVar,
  KnownHostRecord,
  PortForwardRuleRecord,
  SftpBrowserColumnWidths,
  SftpConflictPolicy,
  SshPortForwardRuleRecord,
  SecretMetadataRecord,
  SavedWorkspaceRecord,
  SnippetRecord,
  AiProviderId,
  AiSettings,
  PersonalHistorySettingsRecord,
  TerminalFontFamilyId,
  TerminalThemeId,
  RdpAwsSsmTarget,
  RdpDriveShare,
  RdpMonitorSelection
} from '@shared';
import {
  DEFAULT_AUTO_RECONNECT_SETTINGS,
  DEFAULT_COMMAND_NOTIFICATION_SETTINGS,
  DEFAULT_HOST_METRICS_SETTINGS,
  DEFAULT_SESSION_REPLAY_RETENTION_COUNT,
  DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS,
  MAX_SESSION_REPLAY_RETENTION_COUNT,
  DEFAULT_AI_SETTINGS,
  MAX_HOST_STARTUP_COMMAND_LENGTH,
  MIN_SESSION_REPLAY_RETENTION_COUNT,
  clampAiTemperature,
  clampAutoReconnectDelayMs,
  clampAutoReconnectMaxAttempts,
  clampCommandNotificationThresholdSeconds,
  normalizeAiBaseUrl,
  normalizeAiTokenLimit,
  normalizeHostEnvVars,
  normalizeJumpHostIds,
  normalizeNotes,
  normalizeSavedWorkspaceRecord,
  normalizeSftpBrowserColumnWidths,
  normalizeTeamRole,
  PERSONAL_HISTORY_SETTINGS_ID
} from '@shared';
import type { ChangedKind, ChangeLog, HostDetectedOs, McpHostRuleRecord, SyncKind, TeamHostPrefsRecord, TeamRole, TeamWorkspacePrefsRecord } from '@shared';
import { dedupeGroupPaths, isHostAuthType, serverTimeOf, normalizeMcpHostRules, normalizeTeamHostPrefsRecord, normalizeTeamWorkspacePrefsRecord } from '@shared';
import { normalizeAppLanguage } from '../common/i18n/locale';
import {
  resolveLocalHistoryScope,
  type LocalHistoryOwner
} from './local-history-scope';
import { assertTeamVaultEditable, PERSONAL_VAULT_ID, TeamVaultNotFoundError, vaultRootOf } from './vault-root';
import { beginVaultWrites, endVaultWrites, writeTimeAfter } from './vault-write-times';

const STORAGE_DIRNAME = 'storage';
const STATE_FILE_NAME = 'state.json';
const STATE_TEMP_FILE_NAME = 'state.json.tmp';
const STATE_BACKUP_FILE_NAME = 'state.json.bak';
const DESKTOP_STATE_SCHEMA_VERSION = 1;
const MAX_ACTIVITY_LOGS = 10_000;

export interface SyncDeletionRecord {
  kind: SyncKind;
  recordId: string;
  deletedAt: string;
}

export type StoredEncryptedValue = {
  encrypted: boolean;
  value: string;
};

/**
 * 멤버 개인 칸에 잠가 두는 내 자격 증명의 종류 — 팀 호스트의 내 자격 증명(사용자 이름·인증 방식·비밀값·키
 * 파일 경로). 값은 이 기기에서 safeStorage 로 잠가 두고, 서버에는 내 개인 DEK 로 잠가 올린다 — 팀원도 서버도
 * 못 본다.
 *
 * AWS 정적 키와 tailnet auth key 는 여기 없다. 개인 볼트와 똑같이 그 팀 볼트(secure)에 두고 동기화하지 않는다
 * (team-member-prefs.ts).
 */
export type TeamPrivateSecretKind = 'hostCredentials';
export const TEAM_PRIVATE_SECRET_KINDS: readonly TeamPrivateSecretKind[] = ['hostCredentials'];

/** 팀 개인 칸의 레코드 종류. 서버에는 이 이름 그대로 올라간다. */
export type TeamPrivateKind = 'hostPrefs' | 'workspacePrefs' | TeamPrivateSecretKind;
const TEAM_PRIVATE_KINDS: ReadonlySet<string> = new Set<TeamPrivateKind>([
  'hostPrefs',
  'workspacePrefs',
  ...TEAM_PRIVATE_SECRET_KINDS
]);

export interface TeamPrivateSecretRecord {
  /** 그 팀의 호스트·AWS 프로필·tailnet ID. */
  id: string;
  value: StoredEncryptedValue;
  updatedAt: string;
}

// 멤버 개인 칸의 모양은 모바일도 같은 것을 읽으므로 shared-core 에 있다(team-member-prefs.ts). 테마는 거기도 아니고
// 이 기기에만 둔다(DesktopTeamState.local).
export type { TeamHostPrefsRecord, TeamWorkspacePrefsRecord } from '@shared';
export { normalizeTeamHostPrefsRecord, normalizeTeamWorkspacePrefsRecord } from '@shared';

export interface TeamPrivateDeletionRecord {
  kind: TeamPrivateKind;
  recordId: string;
  deletedAt: string;
}

/** 팀 호스트에 대한 내 설정을 고칠 때 넘기는 값. 빠진 칸은 그대로 둔다. */
export interface TeamHostPrefsPatch {
  favorite?: boolean | null;
  agentForwarding?: boolean | null;
  rdpCertificateFingerprint?: string | null;
  knownHosts?: KnownHostRecord[];
}

/** 팀 워크스페이스에 대한 내 설정을 고칠 때 넘기는 값. 빠진 칸은 그대로 둔다. */
export interface TeamWorkspacePrefsPatch {
  favorite?: boolean;
  lastOpenedAt?: string | null;
}

/** 팀 볼트에서 사람마다 다른 값 전부 — 멤버 개인 칸과 이 기기의 테마. */
export interface TeamMemberPrefsSnapshot extends Record<TeamPrivateSecretKind, TeamPrivateSecretRecord[]> {
  hostPrefs: TeamHostPrefsRecord[];
  workspacePrefs: TeamWorkspacePrefsRecord[];
  terminalThemeByHostId: Record<string, TerminalThemeId>;
}

/**
 * 동기화 루프가 볼트마다 기억하는 것(shared-core sync-loop). cursor 는 마지막으로 적용한 서버 리비전(개인은 그 볼트 세대와
 * 함께), serverAt 은 '서버에 있는 시각' 표다 — `종류\0id` → 그 레코드가 서버에 있는 시각(ms, 지운 표시도). 로컬 레코드의
 * 시각이 이 표와 다르면 아직 올리지 못한 변경이다(올릴 것을 편집하는 곳마다 적지 않고 이 표로 센다). 받은 것을 적용할 때와
 * 서버가 올린 것을 받았을 때 고친다 — 받은 데이터와 같은 쓰기에서.
 */
export interface DesktopVaultSyncPosition {
  cursor: { revision: number; epoch: number | null } | null;
  serverAt: Record<string, number>;
}

/** 동기화 위치를 가리키는 볼트(shared-core SyncVault 와 같은 모양). */
export type SyncPositionVault = { kind: 'personal' } | { kind: 'team'; teamId: string } | { kind: 'teamMine'; teamId: string };

export function emptySyncPosition(): DesktopVaultSyncPosition {
  return { cursor: null, serverAt: {} };
}

/**
 * 팀 볼트 하나의 로컬 사본. 원본은 서버에 있어서, 지워져도(팀에서 빠짐·옛 버전으로 되돌림) 다시 받는다.
 *
 * 레코드(data)와 비밀값(secure)을 개인 것과 **따로** 둔다. 개인 pull 은 `data` 와 `secure` 의 비밀값
 * 맵을 통째로 갈아 끼우므로, 섞으면 팀 것이 지워지거나 개인 볼트로 올라간다.
 */
export interface DesktopTeamState {
  info: {
    name: string;
    role: TeamRole;
    /** 내 개인 DEK 로 감싼 팀 키(서버 GET /teams 값). 링크로 들어와 아직 안 올렸으면 null. */
    wrappedTeamDek: string | null;
    dataFloor: number;
    updatedAt: string;
  };
  data: DesktopVaultData;
  secure: DesktopVaultSecure;
  private: Record<TeamPrivateSecretKind, TeamPrivateSecretRecord[]> & {
    hostPrefs: TeamHostPrefsRecord[];
    workspacePrefs: TeamWorkspacePrefsRecord[];
    syncOutbox: TeamPrivateDeletionRecord[];
  };
  /** 이 기기에만 두는 것. 동기화하지 않는다. */
  local: {
    terminalThemeByHostId: Record<string, TerminalThemeId>;
    /** 팀 tailnet 에 이 기기에서 마지막으로 로그인한 계정. 로그인은 기기마다라 팀에 올리지 않는다. */
    tailnetLoginNameById: Record<string, string>;
  };
  sync: {
    /** 팀 레코드(팀 칸)의 동기화 위치. */
    records: DesktopVaultSyncPosition;
    /** 내 칸의 동기화 위치. */
    mine: DesktopVaultSyncPosition;
    updatedAt: string;
  };
}

export interface DesktopStateFile {
  schemaVersion: number;
  settings: {
    theme: AppTheme;
    language: AppLanguage;
    homeHostViewMode: HomeHostViewMode;
    sftpBrowserColumnWidths: SftpBrowserColumnWidths;
    sftpConflictPolicy: SftpConflictPolicy;
    sftpPreserveMtime: boolean;
    sftpPreservePermissions: boolean;
    sessionReplayRetentionCount: number;
    commandNotificationsEnabled: boolean;
    commandNotificationThresholdSeconds: number;
    commandNotificationOnlyWhenUnfocused: boolean;
    commandNotificationOnFailure: boolean;
    commandNotificationSound: boolean;
    hostMetricsEnabled: boolean;
    autoReconnectEnabled: boolean;
    autoReconnectMaxAttempts: number;
    autoReconnectBaseDelayMs: number;
    autoReconnectMaxDelayMs: number;
    tmuxPrefixKey: string;
    subshellReinjectEnabled: boolean;
    subshellReinjectPatterns: string[];
    ai: AiSettings | null;
    serverUrlOverride: string | null;
    // 기기 로컬 전용. settings 는 동기화 대상이 아니라 여기 두는 것만으로 그렇게 된다.
    tailnetHostname: string | null;
    /**
     * RDP 호스트별로 고른 모니터. 기기 로컬 전용이다.
     *
     * 호스트 레코드에 두지 않는 이유: 레코드는 동기화되는데 붙어 있는 모니터는 기기마다 다르다.
     * 다른 기기에서 고른 화면 배치가 넘어오면 없는 화면을 가리키게 된다. 호스트에는 "전체
     * 모니터를 쓸 것인가"(useAllMonitors)만 남고 세부 선택은 여기 있다.
     */
    rdpMonitorsByHostId: Record<string, RdpMonitorSelection[]>;
    rdpDrivesByHostId: Record<string, RdpDriveShare[]>;
    /** 개발자 모드(기기 로컬). null 은 고른 적 없음 — 빌드에 따른 기본값을 쓴다(developer-mode.ts). */
    developerMode: boolean | null;
    /**
     * 개인 기록·리플레이 동기화 설정(계정 단위, 개인 볼트로 동기화 — 종류 historySettings). null 은 이 기기가 고른 적도
     * 받은 적도 없음 — 꺼짐으로 보고, 올리지 않는다(새 기기의 기본값이 계정 설정을 덮어쓰지 않게).
     */
    personalHistory: PersonalHistorySettingsRecord | null;
    /**
     * MCP 호스트 권한 — 직접 정한 규칙만(정하지 않은 호스트는 허용). 사람마다 다른 설정이라 호스트 레코드가 아니라 여기
     * 두고 개인 볼트로 동기화한다(종류 mcpHostRules). 계정의 것이라 계정 데이터를 비울 때 같이 비운다.
     */
    mcpHostRules: McpHostRuleRecord[];
    updatedAt: string;
  };
  terminal: {
    globalThemeId: GlobalTerminalThemeId;
    /** 로컬 터미널 전용 팔레트. null 이면 전역을 따른다. */
    localThemeId: TerminalThemeId | null;
    globalThemeUpdatedAt: string;
    fontFamily: TerminalFontFamilyId;
    fontSize: number;
    scrollbackLines: number;
    lineHeight: number;
    letterSpacing: number;
    minimumContrastRatio: number;
    altIsMeta: boolean;
    webglEnabled: boolean;
    autocompleteEnabled: boolean;
    localUpdatedAt: string;
  };
  updater: {
    dismissedVersion: string | null;
    updatedAt: string;
  };
  auth: {
    // 'local-only' 는 계정 없이 쓰기로 고른 상태다 — 다음 실행에서 로그인 화면 대신 바로
    // 워크스페이스를 띄우기 위해 남긴다. 로그아웃하면 'unauthenticated' 로 되돌린다.
    status: 'unknown' | 'authenticated' | 'offline-authenticated' | 'unauthenticated' | 'local-only';
    updatedAt: string;
  };
  client: {
    installationId: string | null;
    updatedAt: string;
  };
  sync: {
    lastSuccessfulSyncAt: string | null;
    pendingPush: boolean;
    errorMessage: string | null;
    awsProfilesServerSupport: 'unknown' | 'supported' | 'unsupported';
    /**
     * 이 서버가 계정 데이터 수준(sync_data_floor)을 저장·판정할 수 있는가.
     *
     * 화면은 이 값으로 RDP 호스트 추가를 열고 닫는다. 그래서 기억해 둔다 — 오프라인으로 앱을
     * 켜면 `/api/info` 를 못 받아 판정이 비고, 그러면 어제 있던 기능이 사라진 것처럼 보인다.
     *
     * 어느 서버에 물어본 답인지 같이 둔다. 서버를 갈아타면 그 서버의 답을 새로 받아야 한다.
     */
    dataFloorServerSupport: 'unknown' | 'supported' | 'unsupported';
    dataFloorServerUrl: string | null;
    ownerUserId: string | null;
    ownerServerUrl: string | null;
    /** 개인 볼트의 동기화 위치. */
    position: DesktopVaultSyncPosition;
    updatedAt: string;
  };
  data: {
    groups: GroupRecord[];
    hosts: HostRecord[];
    knownHosts: KnownHostRecord[];
    portForwards: PortForwardRuleRecord[];
    dnsOverrides: DnsOverrideRecord[];
    secretMetadata: SecretMetadataRecord[];
    awsProfiles: AwsProfileMetadataRecord[];
    /** 등록된 tailnet. auth key 는 secure.tailnetAuthKeysById 에 따로 둔다. */
    tailnets: TailnetRecord[];
    snippets: SnippetRecord[];
    savedWorkspaces: SavedWorkspaceRecord[];
    /** 볼트 이력(vault-history.ts). */
    changes: StoredChangeLog[];
    syncOutbox: SyncDeletionRecord[];
  };
  secure: {
    refreshToken: StoredEncryptedValue | null;
    // sync 대상이 아닌 앱 자체 시크릿(auth:*, ai:* 등).
    // managedSecretsByRef 는 sync 스냅샷 적용 시 통째로 교체되므로 여기 두면 안 된다.
    appSecretsByAccount: Record<string, StoredEncryptedValue>;
    managedSecretsByRef: Record<string, StoredEncryptedValue>;
    managedAwsProfilesById: Record<string, StoredEncryptedValue>;
    /**
     * tailnet id → auth key. 설정(이름·ControlURL 등)은 평문 상태에 두지만 키는 비밀이라
     * 여기 둔다. 1b 에서 tailnet 설정이 동기화 대상이 되어도 키는 딸려 나가지 않는다.
     */
    tailnetAuthKeysById: Record<string, StoredEncryptedValue>;
  };
  /** 팀 ID → 그 팀 볼트의 로컬 사본(DesktopTeamState 주석 참고). */
  teams: Record<string, DesktopTeamState>;
}

/** 볼트 하나의 레코드. 개인 볼트는 `data`, 팀 볼트는 `teams[팀 ID].data` 이고 모양이 같다. */
export type DesktopVaultData = DesktopStateFile['data'];

/** 볼트 이력 한 줄. 비밀번호의 이력은 내용(changes)을 잠가 둔다 — sealed 가 있으면 changes 는 비어 있다. */
export interface StoredChangeLog extends ChangeLog {
  sealed?: StoredEncryptedValue;
}

/** 이력에 적을 이 기기의 번호. 없으면 만든다. */
export function changeDeviceId(state: DesktopStateFile): string {
  state.client.installationId ??= randomUUID();
  return state.client.installationId;
}

/** 볼트의 레코드 종류(이력과 삭제 대기열 빼고). */
export const VAULT_RECORD_KEYS = [
  'groups',
  'hosts',
  'knownHosts',
  'portForwards',
  'dnsOverrides',
  'secretMetadata',
  'awsProfiles',
  'tailnets',
  'snippets',
  'savedWorkspaces'
] as const satisfies ReadonlyArray<Exclude<keyof DesktopVaultData, 'changes' | 'syncOutbox'>>;

/** 동기화 종류 → 볼트의 칸. */
export const VAULT_FIELD_OF_KIND: Readonly<Record<ChangedKind, (typeof VAULT_RECORD_KEYS)[number]>> = {
  groups: 'groups',
  hosts: 'hosts',
  knownHosts: 'knownHosts',
  portForwards: 'portForwards',
  dnsOverrides: 'dnsOverrides',
  secrets: 'secretMetadata',
  awsProfiles: 'awsProfiles',
  tailnets: 'tailnets',
  snippets: 'snippets',
  workspaces: 'savedWorkspaces'
};

/** 볼트 하나에 딸린 비밀값. 개인 볼트는 `secure` 의 세 맵, 팀 볼트는 `teams[팀 ID].secure` 다. */
export type DesktopVaultSecure = Pick<
  DesktopStateFile['secure'],
  'managedSecretsByRef' | 'managedAwsProfilesById' | 'tailnetAuthKeysById'
>;

/** 볼트 하나의 내용 — 레코드와 비밀값. 개인 볼트는 상태 파일 그 자체가 이 모양이다. */
export interface DesktopVaultContents {
  data: DesktopVaultData;
  secure: DesktopVaultSecure;
}

/**
 * 볼트 사이 복사로 대상 볼트에 더할 것. 레코드는 새 id 라 기존 것과 겹치지 않는다. 비밀값은 이미 잠근 값이다.
 * 대상이 팀이면 복사한 사람의 개인 칸(memberHostPrefs)과 이 기기의 테마도 함께 쓴다.
 */
export interface VaultCopyWrite {
  groups: DesktopVaultData['groups'];
  hosts: DesktopVaultData['hosts'];
  knownHosts: DesktopVaultData['knownHosts'];
  portForwards: DesktopVaultData['portForwards'];
  dnsOverrides: DesktopVaultData['dnsOverrides'];
  secretMetadata: DesktopVaultData['secretMetadata'];
  awsProfiles: DesktopVaultData['awsProfiles'];
  snippets: DesktopVaultData['snippets'];
  savedWorkspaces: DesktopVaultData['savedWorkspaces'];
  tailnets: DesktopVaultData['tailnets'];
  secrets: Record<string, StoredEncryptedValue>;
  awsProfilePayloads: Record<string, StoredEncryptedValue>;
  tailnetAuthKeys: Record<string, StoredEncryptedValue>;
  memberHostPrefs: TeamHostPrefsRecord[];
  /** 복사한 사람의 내 자격 증명(대상이 팀일 때). 이 기기에서 잠근 값이다. */
  memberSecrets: Partial<Record<TeamPrivateSecretKind, Array<{ id: string; value: StoredEncryptedValue }>>>;
  terminalThemeByHostId: Record<string, TerminalThemeId>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function teamPrivateRecordKey(kind: TeamPrivateKind, recordId: string): string {
  return `${kind}\u0000${recordId}`;
}

function resolveUserDataPath(): string {
  const override = process.env.DOLSSH_USER_DATA_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }

  if (app?.getPath) {
    return app.getPath('userData');
  }

  return path.join(process.cwd(), '.tmp', `dolssh-desktop-storage-${process.pid}`);
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// 저장된 원본 AI 설정을 검증/정규화한다. 없거나 형식이 아니면 null(→ get()이 DEFAULT 폴백).
function normalizeAiSettings(value: unknown): AiSettings | null {
  if (!isObject(value)) {
    return null;
  }
  const providerId: AiProviderId =
    value.providerId === 'anthropic' || value.providerId === 'codex'
      ? value.providerId
      : 'openai-compat';
  return {
    enabled: typeof value.enabled === 'boolean' ? value.enabled : false,
    providerId,
    baseUrl: normalizeAiBaseUrl(typeof value.baseUrl === 'string' ? value.baseUrl : undefined),
    model: typeof value.model === 'string' ? value.model : '',
    temperature:
      typeof value.temperature === 'number' ? clampAiTemperature(value.temperature) : undefined,
    contextTokens: normalizeAiTokenLimit(value.contextTokens) ?? DEFAULT_AI_SETTINGS.contextTokens
  };
}

export function isTerminalThemeId(value: unknown): value is TerminalThemeId {
  return (
    value === 'dolssh-dark' ||
    value === 'dolssh-light' ||
    value === 'kanagawa-wave' ||
    value === 'kanagawa-dragon' ||
    value === 'kanagawa-lotus' ||
    value === 'everforest-dark' ||
    value === 'everforest-light' ||
    value === 'night-owl' ||
    value === 'light-owl' ||
    value === 'rose-pine' ||
    value === 'hacker-green' ||
    value === 'hacker-blue' ||
    value === 'hacker-red'
  );
}

function isGlobalTerminalThemeId(value: unknown): value is GlobalTerminalThemeId {
  return value === 'system' || isTerminalThemeId(value);
}

function isTerminalFontFamilyId(value: unknown): value is TerminalFontFamilyId {
  return (
    value === 'sf-mono' ||
    value === 'menlo' ||
    value === 'monaco' ||
    value === 'consolas' ||
    value === 'cascadia-mono' ||
    value === 'jetbrains-mono' ||
    value === 'fira-code' ||
    value === 'ibm-plex-mono' ||
    value === 'source-code-pro' ||
    value === 'cascadia-code' ||
    value === 'geist-mono' ||
    value === 'roboto-mono' ||
    value === 'ubuntu-mono' ||
    value === 'space-mono' ||
    value === 'inconsolata' ||
    value === 'victor-mono'
  );
}

function isMacOnlyTerminalFontFamily(value: TerminalFontFamilyId): boolean {
  return value === 'sf-mono' || value === 'menlo' || value === 'monaco';
}

function resolveDefaultTerminalFontFamily(platform: NodeJS.Platform = process.platform): TerminalFontFamilyId {
  if (platform === 'win32') {
    return 'consolas';
  }
  if (platform === 'linux') {
    return 'jetbrains-mono';
  }
  return 'sf-mono';
}

function normalizeTerminalFontSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 13;
  }
  return Math.min(18, Math.max(11, Math.round(value)));
}

function normalizeTerminalScrollbackLines(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 5000;
  }
  return Math.min(25_000, Math.max(1_000, Math.round(value)));
}

function normalizeTerminalLineHeight(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 1;
  }
  return Math.min(2, Math.max(1, Number(value)));
}

function normalizeTerminalLetterSpacing(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }
  return Math.min(2, Math.max(0, Math.round(value)));
}

function normalizeTerminalMinimumContrastRatio(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 1;
  }
  return Math.min(21, Math.max(1, Number(value)));
}

function normalizeTerminalAltIsMeta(value: unknown): boolean {
  return typeof value === 'boolean' ? value : false;
}

function normalizeTerminalFontFamily(value: unknown, fallback: TerminalFontFamilyId): TerminalFontFamilyId {
  const normalized = isTerminalFontFamilyId(value) ? value : fallback;
  if (process.platform !== 'darwin' && isMacOnlyTerminalFontFamily(normalized)) {
    return resolveDefaultTerminalFontFamily();
  }
  return normalized;
}

function resolveDefaultTerminalWebglEnabled(_platform: NodeJS.Platform = process.platform): boolean {
  return true;
}

function normalizeTerminalWebglEnabled(value: unknown): boolean {
  return typeof value === 'boolean' ? value : resolveDefaultTerminalWebglEnabled();
}

function normalizeSftpConflictPolicy(value: unknown): SftpConflictPolicy {
  return value === 'overwrite' || value === 'skip' || value === 'keepBoth' || value === 'ask'
    ? value
    : 'ask';
}

function normalizeHomeHostViewMode(value: unknown): HomeHostViewMode {
  return value === 'list' ? 'list' : 'grid';
}

function normalizeSessionReplayRetentionCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_SESSION_REPLAY_RETENTION_COUNT;
  }
  return Math.min(
    MAX_SESSION_REPLAY_RETENTION_COUNT,
    Math.max(MIN_SESSION_REPLAY_RETENTION_COUNT, Math.round(value)),
  );
}

export function normalizePortForwardRule(value: unknown): PortForwardRuleRecord | null {
  if (
    !isObject(value) ||
    typeof value.id !== 'string' ||
    typeof value.label !== 'string' ||
    typeof value.hostId !== 'string' ||
    typeof value.bindAddress !== 'string' ||
    typeof value.bindPort !== 'number' ||
    !Number.isFinite(value.bindPort) ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) {
    return null;
  }

  if (value.transport === 'container') {
    if (
      typeof value.containerId !== 'string' ||
      typeof value.containerName !== 'string' ||
      (value.containerRuntime !== 'docker' && value.containerRuntime !== 'podman') ||
      typeof value.networkName !== 'string' ||
      typeof value.targetPort !== 'number' ||
      !Number.isFinite(value.targetPort)
    ) {
      return null;
    }

    const record: ContainerPortForwardRuleRecord = {
      id: value.id,
      label: value.label.trim(),
      hostId: value.hostId,
      transport: 'container',
      bindAddress: '127.0.0.1',
      bindPort: Math.max(0, Math.round(value.bindPort)),
      containerId: value.containerId.trim(),
      containerName: value.containerName.trim(),
      containerRuntime: value.containerRuntime,
      networkName: value.networkName.trim(),
      targetPort: Math.round(value.targetPort),
      createdAt: value.createdAt,
      updatedAt: value.updatedAt
    };
    return record;
  }

  if (value.transport === 'ecs-task') {
    if (typeof value.targetPort !== 'number' || !Number.isFinite(value.targetPort)) {
      return null;
    }

    return {
      id: value.id,
      label: value.label.trim(),
      hostId: value.hostId,
      transport: 'ecs-task',
      bindAddress: '127.0.0.1',
      bindPort: Math.round(value.bindPort),
      serviceName: typeof value.serviceName === 'string' ? value.serviceName.trim() : '',
      containerName: typeof value.containerName === 'string' ? value.containerName.trim() : '',
      targetPort: Math.round(value.targetPort),
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
    };
  }

  const transport = value.transport === 'aws-ssm' ? 'aws-ssm' : 'ssh';
  if (transport === 'aws-ssm') {
    const targetKind = value.targetKind === 'remote-host' ? 'remote-host' : 'instance-port';
    if (typeof value.targetPort !== 'number' || !Number.isFinite(value.targetPort)) {
      return null;
    }

    const record: AwsSsmPortForwardRuleRecord = {
      id: value.id,
      label: value.label.trim(),
      hostId: value.hostId,
      transport,
      bindAddress: value.bindAddress.trim() || '127.0.0.1',
      bindPort: Math.round(value.bindPort),
      targetKind,
      targetPort: Math.round(value.targetPort),
      remoteHost: targetKind === 'remote-host' && typeof value.remoteHost === 'string' ? value.remoteHost.trim() : null,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt
    };
    return record;
  }

  const rawMode = value.mode;
  const mode = rawMode === 'remote' || rawMode === 'dynamic' ? rawMode : 'local';
  const record: SshPortForwardRuleRecord = {
    id: value.id,
    label: value.label.trim(),
    hostId: value.hostId,
    transport,
    mode,
    bindAddress: value.bindAddress.trim(),
    bindPort: Math.round(value.bindPort),
    targetHost: mode === 'dynamic' ? null : typeof value.targetHost === 'string' ? value.targetHost.trim() : null,
    targetPort: mode === 'dynamic' ? null : typeof value.targetPort === 'number' && Number.isFinite(value.targetPort) ? Math.round(value.targetPort) : null,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt
  };
  return record;
}

export function normalizeDnsOverrideRecord(value: unknown): DnsOverrideRecord | null {
  if (
    !isObject(value) ||
    typeof value.id !== 'string' ||
    typeof value.hostname !== 'string' ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) {
    return null;
  }

  const hostname = value.hostname.trim().toLowerCase();
  if (!hostname) {
    return null;
  }

  const normalizedType = value.type === 'static' ? 'static' : 'linked';
  if (normalizedType === 'linked') {
    if (typeof value.portForwardRuleId !== 'string') {
      return null;
    }
    const record: LinkedDnsOverrideRecord = {
      id: value.id,
      type: 'linked',
      hostname,
      portForwardRuleId: value.portForwardRuleId,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt
    };
    return record;
  }

  if (typeof value.address !== 'string') {
    return null;
  }
  const address = value.address.trim();
  if (!address || isIP(address) === 0) {
    return null;
  }

  const record: StaticDnsOverrideRecord = {
    id: value.id,
    type: 'static',
    hostname,
    address,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt
  };
  return record;
}

/**
 * 사용자가 고른 적 없는 전역 터미널 테마의 시각. 이 시각이면 올리지 않고, 계정에 있는 것이 늘 이긴다 — 새 기기의 기본값이
 * 만든 시각을 달고 올라가 다른 기기에서 고른 테마를 덮지 않게.
 */
export const GLOBAL_THEME_NEVER_PICKED = new Date(0).toISOString();

function createDefaultStateFile(): DesktopStateFile {
  const timestamp = nowIso();
  const defaultTerminalFontFamily = resolveDefaultTerminalFontFamily();
  const defaultTerminalWebglEnabled = resolveDefaultTerminalWebglEnabled();
  return {
    schemaVersion: DESKTOP_STATE_SCHEMA_VERSION,
    settings: {
      theme: 'system',
      language: 'system',
      homeHostViewMode: 'grid',
      sftpBrowserColumnWidths: { ...DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS },
      sftpConflictPolicy: 'ask',
      sftpPreserveMtime: true,
      sftpPreservePermissions: false,
      sessionReplayRetentionCount: DEFAULT_SESSION_REPLAY_RETENTION_COUNT,
      commandNotificationsEnabled: DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationsEnabled,
      commandNotificationThresholdSeconds:
        DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationThresholdSeconds,
      commandNotificationOnlyWhenUnfocused:
        DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationOnlyWhenUnfocused,
      commandNotificationOnFailure: DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationOnFailure,
      commandNotificationSound: DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationSound,
      hostMetricsEnabled: DEFAULT_HOST_METRICS_SETTINGS.hostMetricsEnabled,
      autoReconnectEnabled: DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectEnabled,
      autoReconnectMaxAttempts: DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectMaxAttempts,
      autoReconnectBaseDelayMs: DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectBaseDelayMs,
      autoReconnectMaxDelayMs: DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectMaxDelayMs,
      tmuxPrefixKey: 'C-b',
      subshellReinjectEnabled: true,
      subshellReinjectPatterns: [],
      ai: null,
      serverUrlOverride: null,
      tailnetHostname: null,
      rdpMonitorsByHostId: {},
      rdpDrivesByHostId: {},
      developerMode: null,
      personalHistory: null,
      mcpHostRules: [],
      updatedAt: timestamp
    },
    terminal: {
      globalThemeId: 'system',
      localThemeId: null,
      globalThemeUpdatedAt: GLOBAL_THEME_NEVER_PICKED,
      fontFamily: defaultTerminalFontFamily,
      fontSize: 13,
      scrollbackLines: 5000,
      lineHeight: 1,
      letterSpacing: 0,
      minimumContrastRatio: 1,
      altIsMeta: false,
      webglEnabled: defaultTerminalWebglEnabled,
      autocompleteEnabled: true,
      localUpdatedAt: timestamp
    },
    updater: {
      dismissedVersion: null,
      updatedAt: timestamp
    },
    auth: {
      status: 'unknown',
      updatedAt: timestamp
    },
    client: {
      installationId: null,
      updatedAt: timestamp
    },
    sync: {
      lastSuccessfulSyncAt: null,
      pendingPush: false,
      errorMessage: null,
      awsProfilesServerSupport: 'unknown',
      dataFloorServerSupport: 'unknown',
      dataFloorServerUrl: null,
      ownerUserId: null,
      ownerServerUrl: null,
      position: emptySyncPosition(),
      updatedAt: timestamp
    },
    data: createEmptyVaultData(),
    secure: {
      refreshToken: null,
      appSecretsByAccount: {},
      ...createEmptyVaultSecure()
    },
    teams: {}
  };
}

export function createEmptyVaultData(): DesktopVaultData {
  return {
    groups: [],
    hosts: [],
    knownHosts: [],
    portForwards: [],
    dnsOverrides: [],
    secretMetadata: [],
    awsProfiles: [],
    tailnets: [],
    snippets: [],
    savedWorkspaces: [],
    changes: [],
    syncOutbox: []
  };
}

function createEmptyVaultSecure(): DesktopVaultSecure {
  return {
    managedSecretsByRef: {},
    managedAwsProfilesById: {},
    tailnetAuthKeysById: {}
  };
}

/** 새로 알게 된 팀의 빈 로컬 사본. */
export function createTeamState(info: DesktopTeamState['info']): DesktopTeamState {
  const timestamp = nowIso();
  return {
    info: { ...info },
    data: createEmptyVaultData(),
    secure: createEmptyVaultSecure(),
    private: {
      hostPrefs: [],
      workspacePrefs: [],
      hostCredentials: [],
      syncOutbox: []
    },
    local: { terminalThemeByHostId: {}, tailnetLoginNameById: {} },
    sync: { records: emptySyncPosition(), mine: emptySyncPosition(), updatedAt: timestamp }
  };
}

function normalizeSyncPosition(value: unknown): DesktopVaultSyncPosition {
  if (!isObject(value)) {
    return emptySyncPosition();
  }
  const cursor = isObject(value.cursor) ? value.cursor : null;
  const revision = cursor && typeof cursor.revision === 'number' && Number.isFinite(cursor.revision) ? cursor.revision : null;
  const epoch = cursor && typeof cursor.epoch === 'number' && Number.isFinite(cursor.epoch) ? cursor.epoch : null;
  const serverAt: Record<string, number> = {};
  if (isObject(value.serverAt)) {
    for (const [key, at] of Object.entries(value.serverAt)) {
      if (typeof at === 'number' && Number.isFinite(at)) {
        serverAt[key] = at;
      }
    }
  }
  return { cursor: revision === null ? null : { revision, epoch }, serverAt };
}

type KeyedRecord = { id?: string; secretRef?: string; updatedAt?: string };

/** 레코드 목록에 같은 id 의 것은 갈아 끼우고 없는 것은 뒤에 더한다. 비밀값 메타데이터의 id 는 secretRef 다. */
function upsertById<T extends KeyedRecord>(
  current: readonly T[],
  incoming: readonly T[],
  bySecretRef: boolean
): T[] {
  if (incoming.length === 0) {
    return [...current];
  }
  const idOf = (record: T) => (bySecretRef ? record.secretRef : record.id);
  const replaced = new Map(incoming.map((record) => [idOf(record), record]));
  const kept = current.map((record) => replaced.get(idOf(record)) ?? record);
  const present = new Set(current.map(idOf));
  return [...kept, ...incoming.filter((record) => !present.has(idOf(record)))];
}

/** 쓸 볼트의 비밀값 맵. teamId 가 null 이면 개인이고, 이 기기에 없는 팀이면 던진다. */
function vaultSecureDraft(state: DesktopStateFile, teamId: string | null): DesktopVaultSecure {
  if (teamId === null) {
    return state.secure;
  }
  const team = state.teams[teamId];
  if (!team) {
    throw new TeamVaultNotFoundError(teamId);
  }
  return team.secure;
}

function normalizeStoredEncryptedValue(value: unknown): StoredEncryptedValue | null {
  if (!isObject(value) || typeof value.value !== 'string' || typeof value.encrypted !== 'boolean') {
    return null;
  }
  return {
    encrypted: value.encrypted,
    value: value.value
  };
}

/**
 * 저장된 SSM 경유 정보를 읽어들인다.
 *
 * 세 값이 다 있어야 의미가 있다 — 하나라도 비면 포워드를 열 수 없고, 그 상태로 두면 "SSM 으로
 * 붙는 호스트" 처럼 보이면서 매번 실패한다. 반쯤 깨진 값은 없는 것으로 본다(그러면 hostname 으로
 * 직접 붙는 평소 경로가 된다).
 */
function normalizeStoredRdpAwsSsm(value: unknown): RdpAwsSsmTarget | null {
  if (!isObject(value)) {
    return null;
  }
  const profileName = typeof value.profileName === 'string' ? value.profileName.trim() : '';
  const region = typeof value.region === 'string' ? value.region.trim() : '';
  const instanceId = typeof value.instanceId === 'string' ? value.instanceId.trim() : '';
  if (!profileName || !region || !instanceId) {
    return null;
  }
  // id 가 없어도 버리지 않는다 — 이 필드가 생기기 전에 만든 레코드와 관리하지 않는 프로파일은
  // 이름만 갖는다. 다만 여기 적지 않으면 디스크를 다시 읽는 순간 id 가 사라진다.
  const profileId =
    typeof value.profileId === 'string' && value.profileId.trim()
      ? value.profileId.trim()
      : null;
  return { profileId, profileName, region, instanceId };
}

/**
 * 저장된 모니터 선택을 읽어들인다.
 *
 * 저장 파일은 손으로 고칠 수도 있고 예전 버전이 쓴 것일 수도 있다. 모양이 어긋난 항목은 버린다 —
 * 반쯤 깨진 선택으로 접속하면 엉뚱한 화면 배치가 나온다.
 */
function normalizeStoredRdpMonitors(value: unknown): RdpMonitorSelection[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const monitors = value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') {
      return [];
    }
    const candidate = entry as Record<string, unknown>;
    const id = candidate.id;
    const width = candidate.width;
    const height = candidate.height;
    if (
      typeof id !== 'number' ||
      !Number.isFinite(id) ||
      typeof width !== 'number' ||
      !Number.isFinite(width) ||
      typeof height !== 'number' ||
      !Number.isFinite(height)
    ) {
      return [];
    }
    return [
      {
        id: Math.round(id),
        label: typeof candidate.label === 'string' ? candidate.label : '',
        width: Math.round(width),
        height: Math.round(height)
      }
    ];
  });
  return monitors.length > 0 ? monitors : null;
}

/**
 * 호스트별로 고른 모니터 묶음. 기기 로컬 설정이라 동기화되지 않는다.
 *
 * 선택이 빈 배열이 된 호스트는 항목째로 버린다 — "고른 것 없음"이 두 모양(없음/빈 배열)으로
 * 저장되면 접속 경로에서 판단이 갈린다.
 */
/**
 * 공유 폴더 목록. 없으면 옛 단일 필드(`drivePath`)를 한 항목으로 옮긴다.
 *
 * 이관을 안 하면 기존 사용자의 공유가 조용히 사라진다 — 원격에 드라이브가 안 뜨는데 설정
 * 화면에도 아무것도 없어서 왜 없어졌는지 알 수 없다.
 */
function normalizeStoredRdpDrives(
  value: unknown,
  legacyPath: unknown,
  legacyReadOnly: unknown
): RdpDriveShare[] | null {
  const fromList = Array.isArray(value)
    ? value.flatMap((entry) => {
        if (!isObject(entry) || typeof entry.path !== 'string' || !entry.path.trim()) {
          return [];
        }
        return [{ path: entry.path, readOnly: entry.readOnly === true ? true : null }];
      })
    : [];
  if (fromList.length > 0) {
    return fromList;
  }

  if (typeof legacyPath === 'string' && legacyPath.trim()) {
    return [{ path: legacyPath, readOnly: legacyReadOnly === true ? true : null }];
  }

  return null;
}

function normalizeStoredRdpMonitorsByHost(
  value: unknown
): Record<string, RdpMonitorSelection[]> {
  if (!isObject(value)) {
    return {};
  }
  const result: Record<string, RdpMonitorSelection[]> = {};
  for (const [hostId, monitors] of Object.entries(value)) {
    if (!hostId.trim()) {
      continue;
    }
    const normalized = normalizeStoredRdpMonitors(monitors);
    if (normalized) {
      result[hostId] = normalized;
    }
  }
  return result;
}

/**
 * 개인 기록·리플레이 동기화 설정. 모양이 맞지 않으면 null(고른 적 없음 — 꺼짐, 올리지 않음)이다. 받은 레코드에도 같은
 * 정규화를 쓴다(sync-service).
 */
export function normalizePersonalHistorySettings(value: unknown): PersonalHistorySettingsRecord | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const record = value as Partial<PersonalHistorySettingsRecord>;
  if (typeof record.enabled !== 'boolean' || typeof record.updatedAt !== 'string' || !record.updatedAt) {
    return null;
  }
  const excluded = Array.isArray(record.excludedDeviceIds)
    ? [...new Set(record.excludedDeviceIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
    : [];
  return {
    id: PERSONAL_HISTORY_SETTINGS_ID,
    enabled: record.enabled,
    excludedDeviceIds: excluded,
    updatedAt: record.updatedAt,
  };
}

/**
 * 기기 로컬 드라이브 목록. **빈 목록도 항목으로 남긴다** — "이 기기에서는 공유하지 않는다" 는
 * 결정이라, 지워 버리면 레코드에 남아 있는 옛 값이 다음 실행에 되살아난다(resolveHostDrives).
 */
function normalizeStoredRdpDrivesByHost(
  value: unknown
): Record<string, RdpDriveShare[]> {
  if (!isObject(value)) {
    return {};
  }
  const result: Record<string, RdpDriveShare[]> = {};
  for (const [hostId, drives] of Object.entries(value)) {
    if (!hostId.trim() || !Array.isArray(drives)) {
      continue;
    }
    const normalized: RdpDriveShare[] = [];
    for (const drive of drives) {
      if (!isObject(drive) || typeof drive.path !== 'string' || !drive.path.trim()) {
        continue;
      }
      normalized.push({ path: drive.path, readOnly: drive.readOnly === true });
    }
    result[hostId] = normalized;
  }
  return result;
}

/**
 * 접속할 때 감지한 OS.
 *
 * 폼에서 입력하는 값이 아니라 좁은 setter(HostRepository.setDetectedOs)로만 쓰는 필드라, 아래
 * 화이트리스트에서 빠뜨리기 쉽다. 빠지면 **파일에는 저장되는데 다시 켤 때 사라진다** —
 * 게다가 updatedAt 은 그대로 유지되므로, 벗겨진 레코드를 push 하면 서버의 정상 사본을
 * "같은 타임스탬프 · 다른 내용"으로 덮어써(마지막 쓰기 승) 다른 기기에서도 지워진다.
 */
function normalizeStoredDetectedOs(value: unknown): HostDetectedOs | null {
  if (!isObject(value) || typeof value.id !== 'string' || !value.id.trim()) {
    return null;
  }
  return {
    id: value.id,
    like: typeof value.like === 'string' ? value.like : null,
    prettyName: typeof value.prettyName === 'string' ? value.prettyName : null
  };
}

function normalizeStoredHostStartupCommand(value: unknown): HostStartupCommand | null {
  if (!isObject(value)) {
    return null;
  }
  if (value.type === 'command' && typeof value.command === 'string') {
    return value.command.trim() && value.command.length <= MAX_HOST_STARTUP_COMMAND_LENGTH
      ? { type: 'command', command: value.command }
      : null;
  }
  if (value.type === 'snippet' && typeof value.snippetId === 'string') {
    const snippetId = value.snippetId.trim();
    return snippetId ? { type: 'snippet', snippetId } : null;
  }
  return null;
}

export function normalizeHostRecord(value: unknown): HostRecord | null {
  const record = normalizeHostFields(value);
  // 메모는 종류를 가리지 않는다 — 종류마다의 필드 목록에 하나씩 넣지 않고 여기서 붙인다.
  const notes = record && normalizeNotes((value as { notes?: unknown }).notes);
  return record && notes ? { ...record, notes } : record;
}

function normalizeHostFields(value: unknown): HostRecord | null {
  if (!isObject(value) || typeof value.id !== 'string' || typeof value.label !== 'string') {
    return null;
  }

  const tags = Array.isArray(value.tags)
    ? value.tags
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];

  if (value.kind === 'aws-ec2') {
    if (typeof value.awsProfileName !== 'string' || typeof value.awsRegion !== 'string' || typeof value.awsInstanceId !== 'string') {
      return null;
    }
    return {
      id: value.id,
      kind: 'aws-ec2',
      label: value.label,
      groupName: typeof value.groupName === 'string' ? value.groupName : null,
      tags,
      terminalThemeId: isTerminalThemeId(value.terminalThemeId) ? value.terminalThemeId : null,
      startupCommand: normalizeStoredHostStartupCommand(value.startupCommand),
      awsProfileId: typeof value.awsProfileId === 'string' ? value.awsProfileId : null,
      awsProfileName: value.awsProfileName,
      awsRegion: value.awsRegion,
      awsInstanceId: value.awsInstanceId,
      awsAvailabilityZone: typeof value.awsAvailabilityZone === 'string' ? value.awsAvailabilityZone : null,
      awsInstanceName: typeof value.awsInstanceName === 'string' ? value.awsInstanceName : null,
      awsPlatform: typeof value.awsPlatform === 'string' ? value.awsPlatform : null,
      awsPrivateIp: typeof value.awsPrivateIp === 'string' ? value.awsPrivateIp : null,
      awsState: typeof value.awsState === 'string' ? value.awsState : null,
      awsSshUsername: typeof value.awsSshUsername === 'string' ? value.awsSshUsername : null,
      awsSshPort:
        typeof value.awsSshPort === 'number' && Number.isFinite(value.awsSshPort)
          ? Math.round(value.awsSshPort)
          : null,
      awsSshMetadataStatus:
        value.awsSshMetadataStatus === 'idle' ||
        value.awsSshMetadataStatus === 'loading' ||
        value.awsSshMetadataStatus === 'ready' ||
        value.awsSshMetadataStatus === 'error'
          ? value.awsSshMetadataStatus
          : null,
      awsSshMetadataError:
        typeof value.awsSshMetadataError === 'string' ? value.awsSshMetadataError : null,
      awsSsmServerProxyEnabled: value.awsSsmServerProxyEnabled === true,
      agentForwarding: value.agentForwarding === true ? true : null,
      detectedOs: normalizeStoredDetectedOs(value.detectedOs),
      favorite: value.favorite === true ? true : null,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : nowIso(),
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : nowIso()
    };
  }

  if (value.kind === 'aws-ecs') {
    if (
      typeof value.awsProfileName !== 'string' ||
      typeof value.awsRegion !== 'string' ||
      typeof value.awsEcsClusterArn !== 'string' ||
      typeof value.awsEcsClusterName !== 'string'
    ) {
      return null;
    }
    return {
      id: value.id,
      kind: 'aws-ecs',
      label: value.label,
      groupName: typeof value.groupName === 'string' ? value.groupName : null,
      tags,
      terminalThemeId: isTerminalThemeId(value.terminalThemeId) ? value.terminalThemeId : null,
      awsProfileId: typeof value.awsProfileId === 'string' ? value.awsProfileId : null,
      awsProfileName: value.awsProfileName,
      awsRegion: value.awsRegion,
      awsEcsClusterArn: value.awsEcsClusterArn,
      awsEcsClusterName: value.awsEcsClusterName,
      detectedOs: normalizeStoredDetectedOs(value.detectedOs),
      favorite: value.favorite === true ? true : null,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : nowIso(),
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : nowIso()
    };
  }

  if (value.kind === 'warpgate-ssh') {
    if (
      typeof value.warpgateBaseUrl !== 'string' ||
      typeof value.warpgateSshHost !== 'string' ||
      typeof value.warpgateSshPort !== 'number' ||
      typeof value.warpgateTargetId !== 'string' ||
      typeof value.warpgateTargetName !== 'string' ||
      typeof value.warpgateUsername !== 'string'
    ) {
      return null;
    }

    return {
      id: value.id,
      kind: 'warpgate-ssh',
      label: value.label,
      groupName: typeof value.groupName === 'string' ? value.groupName : null,
      tags,
      terminalThemeId: isTerminalThemeId(value.terminalThemeId) ? value.terminalThemeId : null,
      startupCommand: normalizeStoredHostStartupCommand(value.startupCommand),
      warpgateBaseUrl: value.warpgateBaseUrl,
      warpgateSshHost: value.warpgateSshHost,
      warpgateSshPort: value.warpgateSshPort,
      warpgateTargetId: value.warpgateTargetId,
      warpgateTargetName: value.warpgateTargetName,
      warpgateUsername: value.warpgateUsername,
      detectedOs: normalizeStoredDetectedOs(value.detectedOs),
      favorite: value.favorite === true ? true : null,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : nowIso(),
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : nowIso()
    };
  }

  if (value.kind === 'serial') {
    if (
      (value.transport !== 'local' && value.transport !== 'raw-tcp' && value.transport !== 'rfc2217') ||
      typeof value.baudRate !== 'number' ||
      !Number.isFinite(value.baudRate)
    ) {
      return null;
    }

    const rawDataBits = typeof value.dataBits === 'number' ? value.dataBits : 8;
    const dataBits = rawDataBits === 5 || rawDataBits === 6 || rawDataBits === 7 ? rawDataBits : 8;
    const rawStopBits = typeof value.stopBits === 'number' ? value.stopBits : 1;
    const stopBits = rawStopBits === 1.5 || rawStopBits === 2 ? rawStopBits : 1;
    const parity =
      value.parity === 'odd' ||
      value.parity === 'even' ||
      value.parity === 'mark' ||
      value.parity === 'space'
        ? value.parity
        : 'none';
    const flowControl =
      value.flowControl === 'xon-xoff' ||
      value.flowControl === 'rts-cts' ||
      value.flowControl === 'dsr-dtr'
        ? value.flowControl
        : 'none';

    return {
      id: value.id,
      kind: 'serial',
      label: value.label,
      groupName: typeof value.groupName === 'string' ? value.groupName : null,
      tags,
      terminalThemeId: isTerminalThemeId(value.terminalThemeId) ? value.terminalThemeId : null,
      transport: value.transport,
      devicePath: typeof value.devicePath === 'string' ? value.devicePath : null,
      host: typeof value.host === 'string' ? value.host : null,
      port:
        typeof value.port === 'number' && Number.isFinite(value.port)
          ? Math.round(value.port)
          : null,
      baudRate: Math.max(1, Math.round(value.baudRate)),
      dataBits,
      parity,
      stopBits,
      flowControl,
      transmitLineEnding:
        value.transmitLineEnding === 'cr' ||
        value.transmitLineEnding === 'lf' ||
        value.transmitLineEnding === 'crlf'
          ? value.transmitLineEnding
          : 'none',
      localEcho: Boolean(value.localEcho),
      localLineEditing: Boolean(value.localLineEditing),
      detectedOs: normalizeStoredDetectedOs(value.detectedOs),
      favorite: value.favorite === true ? true : null,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : nowIso(),
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : nowIso()
    };
  }

  if (value.kind === 'rdp') {
    // 계정은 자격증명에 있으므로 레코드에 없다. 옛 레코드에 남아 있어도 검사하지 않는다 —
    // 여기서 걸러 내면 그 호스트가 목록에서 통째로 사라진다.
    if (typeof value.hostname !== 'string') {
      return null;
    }

    return {
      id: value.id,
      kind: 'rdp',
      label: value.label,
      groupName: typeof value.groupName === 'string' ? value.groupName : null,
      tags,
      terminalThemeId: isTerminalThemeId(value.terminalThemeId) ? value.terminalThemeId : null,
      hostname: value.hostname,
      port:
        typeof value.port === 'number' && Number.isFinite(value.port)
          ? Math.round(value.port)
          : 3389,
      secretRef: typeof value.secretRef === 'string' ? value.secretRef : null,
      certificateFingerprint:
        typeof value.certificateFingerprint === 'string' ? value.certificateFingerprint : null,
      drives: normalizeStoredRdpDrives(value.drives, value.drivePath, value.driveReadOnly),
      // 옛 필드는 그대로 남긴다. 지우면 다른 기기의 옛 빌드와 동기화될 때 값이 왕복한다.
      drivePath: typeof value.drivePath === 'string' ? value.drivePath : null,
      driveReadOnly: value.driveReadOnly === true ? true : null,
      adminSession: value.adminSession === true ? true : null,
      useAllMonitors: value.useAllMonitors === true ? true : null,
      audioEnabled: value.audioEnabled === false ? false : null,
      microphoneEnabled: value.microphoneEnabled === true ? true : null,
      cameraEnabled: value.cameraEnabled === true ? true : null,
      clipboardEnabled: value.clipboardEnabled === false ? false : null,
      colorDepth: value.colorDepth === 16 ? 16 : null,
      tailnetId: typeof value.tailnetId === 'string' && value.tailnetId.trim() ? value.tailnetId.trim() : null,
      awsSsm: normalizeStoredRdpAwsSsm(value.awsSsm),
      monitors: normalizeStoredRdpMonitors(value.monitors),
      detectedOs: normalizeStoredDetectedOs(value.detectedOs),
      favorite: value.favorite === true ? true : null,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : nowIso(),
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : nowIso()
    };
  }

  if (value.kind === 'vnc') {
    // 계정이 없다(비밀번호만 쓴다). RDP 와 같은 이유로 hostname 만 필수다.
    if (typeof value.hostname !== 'string') {
      return null;
    }

    return {
      id: value.id,
      kind: 'vnc',
      label: value.label,
      groupName: typeof value.groupName === 'string' ? value.groupName : null,
      tags,
      terminalThemeId: isTerminalThemeId(value.terminalThemeId) ? value.terminalThemeId : null,
      hostname: value.hostname,
      port:
        typeof value.port === 'number' && Number.isFinite(value.port)
          ? Math.round(value.port)
          : 5900,
      secretRef: typeof value.secretRef === 'string' ? value.secretRef : null,
      // **명시 필드 화이트리스트다.** 여기 없는 필드는 디스크를 다시 읽는 순간 사라진다 —
      // 저장은 됐는데 앱을 다시 켜면 설정이 초기값으로 돌아가는 증상이 그것이다.
      //
      // 기본값이 "켜짐" 인 것은 false 만 저장한다. null 과 true 를 구분할 필요가 없고, 그래야
      // 기본값을 나중에 바꿀 여지가 남는다(RDP 의 audioEnabled 와 같은 규칙).
      shared: value.shared === false ? false : null,
      viewOnly: value.viewOnly === true ? true : null,
      tailnetId:
        typeof value.tailnetId === 'string' && value.tailnetId.trim()
          ? value.tailnetId.trim()
          : null,
      sshTunnelHostId:
        typeof value.sshTunnelHostId === 'string' && value.sshTunnelHostId.trim()
          ? value.sshTunnelHostId.trim()
          : null,
      // 모르는 값은 무손실(null)로 떨어진다. 여기서 빠뜨리면 화질 설정이 앱을 다시 켜는 순간
      // 사라진다(위 주석의 그 증상이다).
      imageQuality:
        value.imageQuality === 'balanced' || value.imageQuality === 'fast'
          ? value.imageQuality
          : null,
      detectedOs: normalizeStoredDetectedOs(value.detectedOs),
      favorite: value.favorite === true ? true : null,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : nowIso(),
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : nowIso()
    };
  }

  // 여기까지 왔으면 SSH 여야 한다.
  //
  // **`kind` 를 보고 SSH 로 넘기는 것은 이 한 줄뿐이다.** 예전에는 이 자리로 떨어진 것을 전부
  // `kind: 'ssh'` 로 바꿔 저장했다(`kind` 가 없거나 모르는 값이어도). 그래서 RDP 를 모르는
  // 빌드(1.8.10)가 동기화로 받은 RDP 호스트를 SSH 로 고쳐 쓰고, 전량 스냅샷 push + 서버의
  // 같은-타임스탬프 마지막-쓰기-승리로 **다른 기기의 원본까지 덮어썼다.** 호스트 종류는 계속
  // 추가되므로(RDP 가 그랬고 다음도 있을 것이다) 모르는 것은 고치지 않고 버린다.
  //
  // `kind` 가 없는 레코드도 버린다. 그 필드가 없던 시절의 레코드를 위한 폴백이 있었는데, pull 은
  // 이미 그런 레코드를 버리고 있어(`isKnownHostKind`) 두 계층의 판정이 갈려 있었다. 판정이 갈리면
  // 어느 쪽이 맞는지 알 수 없는 상태로 데이터가 오간다.
  //
  // 버린다고 사라지지 않는다 — 우리가 안 올리면 서버 사본은 upsert 라 그대로 남고, 이 기기를
  // 업데이트하면 다시 보인다. 억지로 끼워 맞추는 것보다 안 보이는 편이 낫다.
  if (value.kind !== 'ssh') {
    return null;
  }

  if (typeof value.hostname !== 'string' || typeof value.port !== 'number' || typeof value.username !== 'string') {
    return null;
  }

  const jumpHostIds = normalizeJumpHostIds(
    value.jumpHostIds as (string | null | undefined)[] | null | undefined,
    typeof value.jumpHostId === 'string' ? value.jumpHostId : null,
  );

  return {
    id: value.id,
    kind: 'ssh',
    label: value.label,
    groupName: typeof value.groupName === 'string' ? value.groupName : null,
    tags,
    terminalThemeId: isTerminalThemeId(value.terminalThemeId) ? value.terminalThemeId : null,
    startupCommand: normalizeStoredHostStartupCommand(value.startupCommand),
    hostname: value.hostname,
    port: value.port,
    username: value.username,
    // 아는 인증 방식은 그대로 둔다. 예전에는 키·인증서만 남기고 나머지를 비밀번호로 바꿔서, SSH Agent·키보드
    // 대화형 인증 호스트가 앱을 다시 켜면 비밀번호 인증으로 바뀌었다.
    authType: isHostAuthType(value.authType) ? value.authType : 'password',
    privateKeyPath: typeof value.privateKeyPath === 'string' ? value.privateKeyPath : null,
    certificatePath: typeof value.certificatePath === 'string' ? value.certificatePath : null,
    secretRef: typeof value.secretRef === 'string' ? value.secretRef : null,
    jumpHostId: jumpHostIds[0] ?? null,
    jumpHostIds: jumpHostIds.length > 0 ? jumpHostIds : null,
    // 이 정규화는 필드를 나열해 새로 만드는 화이트리스트다. 빠뜨리면 디스크 리로드와 동기화
    // 적용에서 조용히 사라진다 — 저장은 됐는데 앱을 다시 켜면 없다.
    tailnetId: typeof value.tailnetId === 'string' ? value.tailnetId : null,
    useMosh: value.useMosh === true ? true : null,
    agentForwarding: value.agentForwarding === true ? true : null,
    // env는 호스트 속성으로 저장된다(시크릿 분리). 디스크 리로드 시에도 보존돼야 한다.
    env: normalizeHostEnvVars(value.env as HostEnvVar[] | undefined),
    detectedOs: normalizeStoredDetectedOs(value.detectedOs),
    favorite: value.favorite === true ? true : null,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : nowIso(),
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : nowIso()
  };
}

function normalizeSecretMetadataRecord(value: unknown): SecretMetadataRecord | null {
  if (!isObject(value) || typeof value.secretRef !== 'string' || typeof value.label !== 'string') {
    return null;
  }

  return {
    secretRef: value.secretRef,
    label: value.label,
    // 모르는 값은 null(=SSH 취급)로 떨어진다. 종류를 늘릴 때 여기를 빼먹으면 그 자격증명이
    // 디스크를 다시 읽는 순간 SSH 로 강등돼 해당 폼의 목록에서 사라진다.
    kind:
      value.kind === 'rdp'
        ? 'rdp'
        : value.kind === 'vnc'
          ? 'vnc'
          : value.kind === 'ssh'
            ? 'ssh'
            : null,
    username: typeof value.username === 'string' && value.username.trim() ? value.username : null,
    domain: typeof value.domain === 'string' && value.domain.trim() ? value.domain : null,
    hasPassword: Boolean(value.hasPassword),
    hasPassphrase: Boolean(value.hasPassphrase),
    hasManagedPrivateKey: Boolean(value.hasManagedPrivateKey),
    hasCertificate: Boolean(value.hasCertificate),
    privateKeyEncrypted:
      typeof value.privateKeyEncrypted === 'boolean'
        ? value.privateKeyEncrypted
        : undefined,
    keyAlgorithm: typeof value.keyAlgorithm === 'string' ? value.keyAlgorithm : undefined,
    keyCurve: typeof value.keyCurve === 'string' ? value.keyCurve : undefined,
    keyBits: typeof value.keyBits === 'number' ? value.keyBits : undefined,
    privateKeyCipher:
      typeof value.privateKeyCipher === 'string'
        ? value.privateKeyCipher
        : undefined,
    privateKeyKdfRounds:
      typeof value.privateKeyKdfRounds === 'number'
        ? value.privateKeyKdfRounds
        : undefined,
    passphraseSaved:
      typeof value.passphraseSaved === 'boolean' ? value.passphraseSaved : undefined,
    linkedHostCount: typeof value.linkedHostCount === 'number' ? value.linkedHostCount : 0,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : nowIso(),
  };
}

function normalizeStateFile(value: unknown): DesktopStateFile {
  const fallback = createDefaultStateFile();
  if (!isObject(value)) {
    return fallback;
  }

  const settings = isObject(value.settings) ? value.settings : {};
  const terminal = isObject(value.terminal) ? value.terminal : {};
  const updater = isObject(value.updater) ? value.updater : {};
  const auth = isObject(value.auth) ? value.auth : {};
  const client = isObject(value.client) ? value.client : {};
  const sync = isObject(value.sync) ? value.sync : {};
  const data = isObject(value.data) ? value.data : {};
  const secure = isObject(value.secure) ? value.secure : {};
  const appSecrets = isObject(secure.appSecretsByAccount) ? secure.appSecretsByAccount : {};
  const managedSecrets = isObject(secure.managedSecretsByRef) ? secure.managedSecretsByRef : {};
  const managedAwsProfiles = isObject(secure.managedAwsProfilesById) ? secure.managedAwsProfilesById : {};
  const tailnetAuthKeys = isObject(secure.tailnetAuthKeysById) ? secure.tailnetAuthKeysById : {};
  const normalizedTerminalFontFamily = normalizeTerminalFontFamily(terminal.fontFamily, fallback.terminal.fontFamily);
  const normalizedTerminalWebglEnabled = normalizeTerminalWebglEnabled(terminal.webglEnabled);

  // 과거 버전은 앱 시크릿(auth:*, ai:*)을 자격 증명의 자리에 두거나, 폰이 만든 자격 증명을 앱 시크릿의 자리로 옮겨 두었다. 저마다
  // 제자리로 돌린다 — 제자리에 이미 있으면(동기화가 받은 새것) 그것을 둔다.
  const storedManagedSecrets = normalizeEncryptedValueMap(managedSecrets);
  const storedAppSecrets = normalizeEncryptedValueMap(appSecrets);
  const normalizedManagedSecrets = pickAccounts({ ...storedAppSecrets, ...storedManagedSecrets }, isCredentialRef);
  const normalizedAppSecrets = pickAccounts(
    { ...storedManagedSecrets, ...storedAppSecrets },
    (account) => !isCredentialRef(account)
  );
  const normalizedManagedAwsProfiles = normalizeEncryptedValueMap(managedAwsProfiles);
  const normalizedTailnetAuthKeys = normalizeEncryptedValueMap(tailnetAuthKeys);

  return {
    schemaVersion: DESKTOP_STATE_SCHEMA_VERSION,
    settings: {
      theme: settings.theme === 'light' || settings.theme === 'dark' ? settings.theme : 'system',
      language: normalizeAppLanguage(settings.language),
      homeHostViewMode: normalizeHomeHostViewMode(settings.homeHostViewMode),
      sftpBrowserColumnWidths: normalizeSftpBrowserColumnWidths(
        isObject(settings.sftpBrowserColumnWidths) ? settings.sftpBrowserColumnWidths : null
      ),
      sftpConflictPolicy: normalizeSftpConflictPolicy(settings.sftpConflictPolicy),
      sftpPreserveMtime:
        typeof settings.sftpPreserveMtime === 'boolean' ? settings.sftpPreserveMtime : true,
      sftpPreservePermissions:
        typeof settings.sftpPreservePermissions === 'boolean' ? settings.sftpPreservePermissions : false,
      sessionReplayRetentionCount: normalizeSessionReplayRetentionCount(settings.sessionReplayRetentionCount),
      commandNotificationsEnabled:
        typeof settings.commandNotificationsEnabled === 'boolean'
          ? settings.commandNotificationsEnabled
          : DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationsEnabled,
      commandNotificationThresholdSeconds:
        typeof settings.commandNotificationThresholdSeconds === 'number'
          ? clampCommandNotificationThresholdSeconds(settings.commandNotificationThresholdSeconds)
          : DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationThresholdSeconds,
      commandNotificationOnlyWhenUnfocused:
        typeof settings.commandNotificationOnlyWhenUnfocused === 'boolean'
          ? settings.commandNotificationOnlyWhenUnfocused
          : DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationOnlyWhenUnfocused,
      commandNotificationOnFailure:
        typeof settings.commandNotificationOnFailure === 'boolean'
          ? settings.commandNotificationOnFailure
          : DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationOnFailure,
      commandNotificationSound:
        typeof settings.commandNotificationSound === 'boolean'
          ? settings.commandNotificationSound
          : DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationSound,
      hostMetricsEnabled:
        typeof settings.hostMetricsEnabled === 'boolean'
          ? settings.hostMetricsEnabled
          : DEFAULT_HOST_METRICS_SETTINGS.hostMetricsEnabled,
      autoReconnectEnabled:
        typeof settings.autoReconnectEnabled === 'boolean'
          ? settings.autoReconnectEnabled
          : DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectEnabled,
      autoReconnectMaxAttempts:
        typeof settings.autoReconnectMaxAttempts === 'number'
          ? clampAutoReconnectMaxAttempts(settings.autoReconnectMaxAttempts)
          : DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectMaxAttempts,
      autoReconnectBaseDelayMs:
        typeof settings.autoReconnectBaseDelayMs === 'number'
          ? clampAutoReconnectDelayMs(settings.autoReconnectBaseDelayMs)
          : DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectBaseDelayMs,
      autoReconnectMaxDelayMs:
        typeof settings.autoReconnectMaxDelayMs === 'number'
          ? clampAutoReconnectDelayMs(settings.autoReconnectMaxDelayMs)
          : DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectMaxDelayMs,
      tmuxPrefixKey:
        typeof settings.tmuxPrefixKey === 'string' && settings.tmuxPrefixKey.trim()
          ? settings.tmuxPrefixKey.trim()
          : 'C-b',
      // Absent in a stored state (upgrading users) → default ON, matching the
      // fresh-install behavior of re-establishing shell integration in subshells.
      subshellReinjectEnabled:
        typeof settings.subshellReinjectEnabled === 'boolean'
          ? settings.subshellReinjectEnabled
          : true,
      subshellReinjectPatterns: Array.isArray(settings.subshellReinjectPatterns)
        ? settings.subshellReinjectPatterns.filter(
            (pattern): pattern is string => typeof pattern === 'string',
          )
        : [],
      ai: normalizeAiSettings(settings.ai),
      serverUrlOverride: typeof settings.serverUrlOverride === 'string' && settings.serverUrlOverride.trim() ? settings.serverUrlOverride.trim() : null,
      tailnetHostname:
        typeof settings.tailnetHostname === 'string' && settings.tailnetHostname.trim()
          ? settings.tailnetHostname.trim()
          : null,
      rdpMonitorsByHostId: normalizeStoredRdpMonitorsByHost(settings.rdpMonitorsByHostId),
      rdpDrivesByHostId: normalizeStoredRdpDrivesByHost(settings.rdpDrivesByHostId),
      developerMode: typeof settings.developerMode === 'boolean' ? settings.developerMode : null,
      personalHistory: normalizePersonalHistorySettings(settings.personalHistory),
      mcpHostRules: normalizeMcpHostRules(settings.mcpHostRules),
      updatedAt: typeof settings.updatedAt === 'string' ? settings.updatedAt : fallback.settings.updatedAt
    },
    terminal: {
      globalThemeId: isGlobalTerminalThemeId(terminal.globalThemeId) ? terminal.globalThemeId : fallback.terminal.globalThemeId,
      // **명시 필드 화이트리스트다** — 여기 없는 값은 디스크를 다시 읽는 순간 사라진다.
      localThemeId: isTerminalThemeId(terminal.localThemeId) ? terminal.localThemeId : null,
      globalThemeUpdatedAt:
        typeof terminal.globalThemeUpdatedAt === 'string' ? terminal.globalThemeUpdatedAt : fallback.terminal.globalThemeUpdatedAt,
      fontFamily: normalizedTerminalFontFamily,
      fontSize: normalizeTerminalFontSize(terminal.fontSize),
      scrollbackLines: normalizeTerminalScrollbackLines(terminal.scrollbackLines),
      lineHeight: normalizeTerminalLineHeight(terminal.lineHeight),
      letterSpacing: normalizeTerminalLetterSpacing(terminal.letterSpacing),
      minimumContrastRatio: normalizeTerminalMinimumContrastRatio(terminal.minimumContrastRatio),
      altIsMeta: normalizeTerminalAltIsMeta(terminal.altIsMeta),
      webglEnabled: normalizedTerminalWebglEnabled,
      // Absent in a stored state (existing users upgrading to the first version
      // with this feature) → default ON, matching the fresh-install default.
      autocompleteEnabled:
        typeof terminal.autocompleteEnabled === 'boolean'
          ? terminal.autocompleteEnabled
          : true,
      localUpdatedAt: typeof terminal.localUpdatedAt === 'string' ? terminal.localUpdatedAt : fallback.terminal.localUpdatedAt
    },
    updater: {
      dismissedVersion: typeof updater.dismissedVersion === 'string' ? updater.dismissedVersion : null,
      updatedAt: typeof updater.updatedAt === 'string' ? updater.updatedAt : fallback.updater.updatedAt
    },
    auth: {
      status:
        auth.status === 'authenticated' ||
        auth.status === 'offline-authenticated' ||
        auth.status === 'unauthenticated' ||
        auth.status === 'local-only'
          ? auth.status
          : 'unknown',
      updatedAt: typeof auth.updatedAt === 'string' ? auth.updatedAt : fallback.auth.updatedAt
    },
    client: {
      installationId:
        typeof client.installationId === 'string' && client.installationId.trim() ? client.installationId.trim() : null,
      updatedAt: typeof client.updatedAt === 'string' ? client.updatedAt : fallback.client.updatedAt
    },
    sync: {
      lastSuccessfulSyncAt: typeof sync.lastSuccessfulSyncAt === 'string' ? sync.lastSuccessfulSyncAt : null,
      pendingPush: typeof sync.pendingPush === 'boolean' ? sync.pendingPush : false,
      errorMessage: typeof sync.errorMessage === 'string' ? sync.errorMessage : null,
      awsProfilesServerSupport:
        sync.awsProfilesServerSupport === 'supported' || sync.awsProfilesServerSupport === 'unsupported'
          ? sync.awsProfilesServerSupport
          : 'unknown',
      dataFloorServerSupport:
        sync.dataFloorServerSupport === 'supported' || sync.dataFloorServerSupport === 'unsupported'
          ? sync.dataFloorServerSupport
          : 'unknown',
      dataFloorServerUrl: typeof sync.dataFloorServerUrl === 'string' ? sync.dataFloorServerUrl : null,
      ownerUserId: typeof sync.ownerUserId === 'string' ? sync.ownerUserId : null,
      ownerServerUrl: typeof sync.ownerServerUrl === 'string' ? sync.ownerServerUrl : null,
      position: normalizeSyncPosition(sync.position),
      updatedAt: typeof sync.updatedAt === 'string' ? sync.updatedAt : fallback.sync.updatedAt
    },
    data: normalizeVaultData(data),
    secure: {
      refreshToken: normalizeStoredEncryptedValue(secure.refreshToken),
      appSecretsByAccount: normalizedAppSecrets,
      managedSecretsByRef: normalizedManagedSecrets,
      managedAwsProfilesById: normalizedManagedAwsProfiles,
      tailnetAuthKeysById: normalizedTailnetAuthKeys
    },
    teams: normalizeTeams(value.teams)
  };
}

/** 볼트 하나의 레코드를 정규화한다. 개인과 팀이 같은 규칙을 쓴다. */
function normalizeVaultData(data: Record<string, unknown>): DesktopVaultData {
  return {
    groups: Array.isArray(data.groups) ? (data.groups as GroupRecord[]) : [],
    hosts: Array.isArray(data.hosts) ? data.hosts.map(normalizeHostRecord).filter((entry): entry is HostRecord => entry !== null) : [],
    knownHosts: Array.isArray(data.knownHosts) ? (data.knownHosts as KnownHostRecord[]) : [],
    portForwards: Array.isArray(data.portForwards)
      ? data.portForwards
          .map(normalizePortForwardRule)
          .filter((entry): entry is PortForwardRuleRecord => entry !== null)
      : [],
    dnsOverrides: Array.isArray(data.dnsOverrides)
      ? data.dnsOverrides
          .map(normalizeDnsOverrideRecord)
          .filter((entry): entry is DnsOverrideRecord => entry !== null)
      : [],
    secretMetadata: Array.isArray(data.secretMetadata)
      ? data.secretMetadata
          .map(normalizeSecretMetadataRecord)
          .filter((entry): entry is SecretMetadataRecord => entry !== null)
      : [],
    snippets: Array.isArray(data.snippets) ? (data.snippets as SnippetRecord[]) : [],
    savedWorkspaces: Array.isArray(data.savedWorkspaces)
      ? data.savedWorkspaces
          .map(normalizeSavedWorkspaceRecord)
          .filter((entry): entry is SavedWorkspaceRecord => entry !== null)
      : [],
    awsProfiles: Array.isArray(data.awsProfiles) ? (data.awsProfiles as AwsProfileMetadataRecord[]) : [],
    tailnets: Array.isArray(data.tailnets) ? (data.tailnets as TailnetRecord[]) : [],
    changes: Array.isArray(data.changes) ? data.changes.filter(isStoredChangeLog) : [],
    syncOutbox: Array.isArray(data.syncOutbox) ? (data.syncOutbox as SyncDeletionRecord[]) : []
  };
}

function isStoredChangeLog(value: unknown): value is StoredChangeLog {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.recordId === 'string' &&
    typeof value.updatedAt === 'string' &&
    Array.isArray(value.changes)
  );
}

/** 동기화하는 자격 증명의 id 인가 — 데스크톱은 secret:<uuid>, 폰은 secret-<시각>-<난수> 로 만든다. */
export function isCredentialRef(account: string): boolean {
  return /^secret[:-]/.test(account);
}

function pickAccounts(
  values: Record<string, StoredEncryptedValue>,
  wanted: (account: string) => boolean
): Record<string, StoredEncryptedValue> {
  return Object.fromEntries(Object.entries(values).filter(([account]) => wanted(account)));
}

function normalizeEncryptedValueMap(value: unknown): Record<string, StoredEncryptedValue> {
  const normalized: Record<string, StoredEncryptedValue> = {};
  if (!isObject(value)) {
    return normalized;
  }
  for (const [key, record] of Object.entries(value)) {
    const entry = normalizeStoredEncryptedValue(record);
    if (entry) {
      normalized[key] = entry;
    }
  }
  return normalized;
}

function normalizeTeams(value: unknown): Record<string, DesktopTeamState> {
  const teams: Record<string, DesktopTeamState> = {};
  if (!isObject(value)) {
    return teams;
  }
  for (const [teamId, raw] of Object.entries(value)) {
    if (!teamId.trim()) {
      continue;
    }
    const team = normalizeTeamState(raw);
    if (team) {
      teams[teamId] = team;
    }
  }
  return teams;
}

function normalizeTeamState(value: unknown): DesktopTeamState | null {
  if (!isObject(value) || !isObject(value.info)) {
    return null;
  }
  const info = value.info;
  if (typeof info.name !== 'string') {
    return null;
  }
  const secure = isObject(value.secure) ? value.secure : {};
  const managedSecrets = normalizeEncryptedValueMap(secure.managedSecretsByRef);
  for (const secretRef of Object.keys(managedSecrets)) {
    // 팀 비밀값은 secretRef 형식만 둔다(앱 시크릿이 섞일 길이 없다).
    if (!isCredentialRef(secretRef)) {
      delete managedSecrets[secretRef];
    }
  }
  const privateSection = isObject(value.private) ? value.private : {};
  const local = isObject(value.local) ? value.local : {};
  const sync = isObject(value.sync) ? value.sync : {};
  const fallbackTimestamp = nowIso();
  const themes: Record<string, TerminalThemeId> = {};
  if (isObject(local.terminalThemeByHostId)) {
    for (const [hostId, themeId] of Object.entries(local.terminalThemeByHostId)) {
      if (isTerminalThemeId(themeId)) {
        themes[hostId] = themeId;
      }
    }
  }
  const tailnetLoginNames: Record<string, string> = {};
  if (isObject(local.tailnetLoginNameById)) {
    for (const [tailnetId, loginName] of Object.entries(local.tailnetLoginNameById)) {
      if (typeof loginName === 'string' && loginName) {
        tailnetLoginNames[tailnetId] = loginName;
      }
    }
  }
  return {
    info: {
      name: info.name,
      role: normalizeTeamRole(info.role),
      wrappedTeamDek: typeof info.wrappedTeamDek === 'string' && info.wrappedTeamDek ? info.wrappedTeamDek : null,
      dataFloor: typeof info.dataFloor === 'number' && Number.isSafeInteger(info.dataFloor) && info.dataFloor > 0 ? info.dataFloor : 0,
      updatedAt: typeof info.updatedAt === 'string' ? info.updatedAt : fallbackTimestamp
    },
    data: normalizeVaultData(isObject(value.data) ? value.data : {}),
    secure: {
      managedSecretsByRef: managedSecrets,
      managedAwsProfilesById: normalizeEncryptedValueMap(secure.managedAwsProfilesById),
      tailnetAuthKeysById: normalizeEncryptedValueMap(secure.tailnetAuthKeysById)
    },
    private: {
      hostPrefs: Array.isArray(privateSection.hostPrefs)
        ? privateSection.hostPrefs
            .map(normalizeTeamHostPrefsRecord)
            .filter((entry): entry is TeamHostPrefsRecord => entry !== null)
        : [],
      workspacePrefs: Array.isArray(privateSection.workspacePrefs)
        ? privateSection.workspacePrefs
            .map(normalizeTeamWorkspacePrefsRecord)
            .filter((entry): entry is TeamWorkspacePrefsRecord => entry !== null)
        : [],
      hostCredentials: normalizeTeamPrivateSecretRecords(privateSection.hostCredentials),
      syncOutbox: Array.isArray(privateSection.syncOutbox)
        ? privateSection.syncOutbox.filter(
            (entry): entry is TeamPrivateDeletionRecord =>
              isObject(entry) &&
              typeof entry.kind === 'string' &&
              TEAM_PRIVATE_KINDS.has(entry.kind) &&
              typeof entry.recordId === 'string' &&
              typeof entry.deletedAt === 'string'
          )
        : []
    },
    local: { terminalThemeByHostId: themes, tailnetLoginNameById: tailnetLoginNames },
    sync: {
      records: normalizeSyncPosition(sync.records),
      mine: normalizeSyncPosition(sync.mine),
      updatedAt: typeof sync.updatedAt === 'string' ? sync.updatedAt : fallbackTimestamp
    }
  };
}

function normalizeTeamPrivateSecretRecords(value: unknown): TeamPrivateSecretRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((entry): TeamPrivateSecretRecord[] => {
    if (!isObject(entry) || typeof entry.id !== 'string' || !entry.id || typeof entry.updatedAt !== 'string') {
      return [];
    }
    const stored = normalizeStoredEncryptedValue(entry.value);
    return stored ? [{ id: entry.id, value: stored, updatedAt: entry.updatedAt }] : [];
  });
}

function compareIsoDesc(left: { createdAt?: string; deletedAt?: string }, right: { createdAt?: string; deletedAt?: string }): number {
  const leftValue = left.createdAt ?? left.deletedAt ?? '';
  const rightValue = right.createdAt ?? right.deletedAt ?? '';
  return rightValue.localeCompare(leftValue);
}

function normalizeActivityLogRecord(value: unknown): ActivityLogRecord | null {
  if (!isObject(value) || typeof value.id !== 'string' || typeof value.createdAt !== 'string' || typeof value.message !== 'string') {
    return null;
  }

  const rawCategory = typeof value.category === 'string' ? value.category : 'audit';
  const category =
    rawCategory === 'session' || rawCategory === 'ssh' || rawCategory === 'sftp'
      ? 'session'
      : rawCategory === 'mcp'
        ? 'mcp'
        : 'audit';

  const level = value.level === 'warn' || value.level === 'error' ? value.level : 'info';
  const kind =
    value.kind === 'session-lifecycle' ||
    value.kind === 'port-forward-lifecycle' ||
    value.kind === 'sftp-lifecycle' ||
    value.kind === 'container-lifecycle' ||
    value.kind === 'container-action' ||
    value.kind === 'mcp-operation' ||
    value.kind === 'generic'
      ? value.kind
      : 'generic';
  const metadata = isObject(value.metadata) ? value.metadata : null;
  const updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : undefined;
  // 예전 기록에는 messageKey 가 없다 — 그때는 저장된 message 를 그대로 보여준다.
  const messageKey = typeof value.messageKey === 'string' ? value.messageKey : undefined;
  const messageParams = isObject(value.messageParams) ? value.messageParams : null;

  return {
    id: value.id,
    level,
    category,
    kind,
    message: value.message,
    messageKey,
    messageParams,
    metadata,
    createdAt: value.createdAt,
    updatedAt
  };
}

class DesktopStateStorage {
  // 데이터 폴더는 만들어질 때 한 번 정한다. 앱에서는 이 값이 바뀌지 않는다. 시험은 기기마다 저장소를
  // 따로 만들어 한 프로세스에 여럿을 두는데, 쓸 때마다 환경 변수를 다시 읽으면 서로의 폴더에 쓴다.
  private readonly userDataPath = resolveUserDataPath();
  private loaded = false;
  private state = createDefaultStateFile();
  private activityLogs: ActivityLogRecord[] = [];
  private activityLogScopeId: string | null = null;
  private activityLogFilePath: string | null = null;
  /**
   * 서버에 있다고 아는 내 칸의 지움 — 팀마다 `종류\0id` → 지운 시각. 받은 내 칸에 있던 것과 이 기기가 올린 것이다. 지운
   * 칸은 이 기기에 남지 않아, 같은 칸을 다시 쓸 때 그 시각보다 뒤로 적으려고 기억한다(teamPrivateWriteTime). 이 실행
   * 동안만이다 — 다시 켜면 첫 받기가 다시 채운다.
   */
  private readonly knownTeamPrivateDeletions = new Map<string, Map<string, string>>();

  activateActivityLogScope(owner: LocalHistoryOwner): void {
    this.ensureLoaded();
    const scope = resolveLocalHistoryScope(owner);
    if (this.activityLogScopeId === scope.id) {
      return;
    }

    const scopedLogs = this.loadActivityLogs(scope.activityLogFilePath);
    const legacyLogs = this.loadActivityLogs(scope.legacyActivityLogFilePath);
    const mergedById = new Map<string, ActivityLogRecord>();
    for (const record of legacyLogs) {
      mergedById.set(record.id, record);
    }
    for (const record of scopedLogs) {
      mergedById.set(record.id, record);
    }

    this.activityLogScopeId = scope.id;
    this.activityLogFilePath = scope.activityLogFilePath;
    this.activityLogs = Array.from(mergedById.values())
      .sort(compareIsoDesc)
      .slice(0, MAX_ACTIVITY_LOGS);

    if (existsSync(scope.legacyActivityLogFilePath)) {
      this.rewriteLogsFile();
      rmSync(scope.legacyActivityLogFilePath, { force: true });
    }
  }

  deactivateActivityLogScope(): void {
    this.activityLogScopeId = null;
    this.activityLogFilePath = null;
    this.activityLogs = [];
  }

  /** 팀 볼트 하나의 로컬 사본. 모르는 팀이면 null. */
  getTeamState(teamId: string): DesktopTeamState | null {
    this.ensureLoaded();
    return this.state.teams[teamId] ?? null;
  }

  listTeamIds(): string[] {
    this.ensureLoaded();
    return Object.keys(this.state.teams);
  }

  getState(): DesktopStateFile {
    this.ensureLoaded();
    return deepClone(this.state);
  }

  /**
   * 상태에서 고른 것만 복사해 돌려준다. 레코드 하나를 찾는 읽기는 이것을 쓴다 — getState 는 상태 전체를 복사해서, 호스트마다
   * 부르면 호스트 수만큼 복사가 쌓인다(호스트 180개에서 MCP 의 호스트 목록이 2초를 넘었고 그동안 메인이 멈췄다).
   */
  read<T>(pick: (state: DesktopStateFile) => T): T {
    this.ensureLoaded();
    const picked = pick(this.state);
    return picked === undefined ? picked : deepClone(picked);
  }

  updateState(mutator: (draft: DesktopStateFile) => void): DesktopStateFile {
    this.ensureLoaded();
    // 볼트를 고친 쓰기는 끝날 때 그 레코드의 시각을 맞춘다(vault-write-times.ts). 볼트 뿌리의 edit 를 거치지 않은 쓰기
    // (받은 데이터를 담는 길 등)는 아무 일도 없다.
    beginVaultWrites();
    try {
      mutator(this.state);
    } catch (error) {
      endVaultWrites(null);
      throw error;
    }
    endVaultWrites({
      data: (vaultId) => (vaultId === PERSONAL_VAULT_ID ? this.state.data : this.state.teams[vaultId]?.data),
      deviceId: () => changeDeviceId(this.state)
    });
    this.persistState();
    return deepClone(this.state);
  }

  listActivityLogs(): ActivityLogRecord[] {
    this.ensureLoaded();
    return deepClone(this.activityLogs);
  }

  /** 한 종류의 줄만 최근 것부터 limit 개까지(전체를 복사하지 않는다). */
  listActivityLogsOfKind(kind: string, limit: number): ActivityLogRecord[] {
    this.ensureLoaded();
    const found: ActivityLogRecord[] = [];
    for (const record of this.activityLogs) {
      if (found.length >= limit) break;
      if (record.kind === kind) found.push(record);
    }
    return deepClone(found);
  }

  /**
   * 줄을 넣거나 고치되 파일 끝에 그 줄만 덧붙인다 — 전체를 다시 쓰지 않아 자주 고치는 줄(MCP 작업)에 쓴다. 읽을 때 같은 id 는
   * 나중 줄을 쓰고, 다른 길이 파일을 다시 쓸 때 겹친 줄이 정리된다.
   */
  appendActivityLogVersion(record: ActivityLogRecord): ActivityLogRecord {
    this.ensureLoaded();
    if (!this.activityLogFilePath) {
      return deepClone(record);
    }
    const currentIndex = this.activityLogs.findIndex((entry) => entry.id === record.id);
    if (currentIndex >= 0) {
      this.activityLogs[currentIndex] = { ...record };
    } else {
      this.activityLogs.unshift({ ...record });
      this.activityLogs.sort(compareIsoDesc);
    }
    mkdirSync(path.dirname(this.activityLogFilePath), { recursive: true });
    appendFileSync(this.activityLogFilePath, `${JSON.stringify(record)}\n`, 'utf8');
    if (this.activityLogs.length > MAX_ACTIVITY_LOGS) {
      this.activityLogs = this.activityLogs.slice(0, MAX_ACTIVITY_LOGS);
      this.rewriteLogsFile();
    }
    return deepClone(record);
  }

  appendActivityLog(record: ActivityLogRecord): ActivityLogRecord {
    this.ensureLoaded();
    if (!this.activityLogFilePath) {
      return deepClone(record);
    }
    this.activityLogs.unshift(record);
    mkdirSync(path.dirname(this.activityLogFilePath), { recursive: true });
    appendFileSync(this.activityLogFilePath, `${JSON.stringify(record)}\n`, 'utf8');
    if (this.activityLogs.length > MAX_ACTIVITY_LOGS) {
      this.activityLogs = this.activityLogs.slice(0, MAX_ACTIVITY_LOGS);
      this.rewriteLogsFile();
    }
    return record;
  }

  upsertActivityLog(record: ActivityLogRecord): ActivityLogRecord {
    return this.upsertActivityLogs([record])[0];
  }

  /** 여러 줄을 한 번에 고쳐 쓴다. 기록 파일은 한 번만 쓴다. */
  upsertActivityLogs(records: readonly ActivityLogRecord[]): ActivityLogRecord[] {
    this.ensureLoaded();
    if (!this.activityLogFilePath || records.length === 0) {
      return records.map((record) => deepClone(record));
    }
    for (const record of records) {
      const currentIndex = this.activityLogs.findIndex((entry) => entry.id === record.id);
      if (currentIndex >= 0) {
        this.activityLogs[currentIndex] = { ...record };
      } else {
        this.activityLogs.unshift(record);
      }
    }
    this.activityLogs.sort(compareIsoDesc);
    if (this.activityLogs.length > MAX_ACTIVITY_LOGS) {
      this.activityLogs = this.activityLogs.slice(0, MAX_ACTIVITY_LOGS);
    }
    this.rewriteLogsFile();
    return records.map((record) => deepClone(record));
  }

  clearActivityLogs(): void {
    this.ensureLoaded();
    if (!this.activityLogFilePath) {
      return;
    }
    this.activityLogs = [];
    this.rewriteLogsFile();
  }

  // 녹화 파일이 더 이상 없는(보존 한도로 prune된) 세션 로그의 hasReplay를 끈다.
  // 활동 로그는 녹화보다 훨씬 오래 보존돼서, 옛 로그가 이미 삭제된 녹화를 가리키면
  // Replay 버튼이 떠도 눌러지지 않는다 → 실제 존재하는 녹화만 hasReplay를 유지한다.
  reconcileReplayFlags(existingRecordingIds: ReadonlySet<string>): number {
    this.ensureLoaded();
    if (!this.activityLogFilePath) {
      return 0;
    }
    let changed = 0;
    for (let index = 0; index < this.activityLogs.length; index += 1) {
      const record = this.activityLogs[index];
      if (record.kind !== 'session-lifecycle') {
        continue;
      }
      const metadata = record.metadata as
        | { hasReplay?: boolean; recordingId?: string }
        | null;
      if (!metadata || metadata.hasReplay !== true) {
        continue;
      }
      const recordingId =
        typeof metadata.recordingId === 'string' ? metadata.recordingId : null;
      if (recordingId && existingRecordingIds.has(recordingId)) {
        continue;
      }
      this.activityLogs[index] = {
        ...record,
        metadata: { ...metadata, hasReplay: false },
      };
      changed += 1;
    }
    if (changed > 0) {
      this.rewriteLogsFile();
    }
    return changed;
  }

  // sync 스냅샷이 통째로 교체하는 맵은 managedSecretsByRef 뿐이므로,
  // sync 관리 시크릿(자격 증명)만 거기에 두고 나머지 계정은 appSecretsByAccount 에 격리한다.
  readSecureValue(account: string): StoredEncryptedValue | null {
    this.ensureLoaded();
    if (account === 'auth:refresh-token') {
      return this.state.secure.refreshToken ? { ...this.state.secure.refreshToken } : null;
    }
    const record = isCredentialRef(account)
      ? this.state.secure.managedSecretsByRef[account]
      : this.state.secure.appSecretsByAccount[account];
    return record ? { ...record } : null;
  }

  writeSecureValue(account: string, record: StoredEncryptedValue): void {
    this.updateState((draft) => {
      if (account === 'auth:refresh-token') {
        draft.secure.refreshToken = { ...record };
        draft.auth.updatedAt = nowIso();
        return;
      }
      if (isCredentialRef(account)) {
        draft.secure.managedSecretsByRef[account] = { ...record };
        return;
      }
      draft.secure.appSecretsByAccount[account] = { ...record };
    });
  }

  deleteSecureValue(account: string): void {
    this.updateState((draft) => {
      if (account === 'auth:refresh-token') {
        draft.secure.refreshToken = null;
        draft.auth.updatedAt = nowIso();
        return;
      }
      if (isCredentialRef(account)) {
        delete draft.secure.managedSecretsByRef[account];
        return;
      }
      delete draft.secure.appSecretsByAccount[account];
    });
  }

  // teamId 가 null 이면 개인 볼트, 아니면 그 팀 볼트의 값이다.
  readManagedAwsProfileValue(profileId: string, teamId: string | null = null): StoredEncryptedValue | null {
    this.ensureLoaded();
    const secure = teamId === null ? this.state.secure : this.state.teams[teamId]?.secure;
    const record = secure?.managedAwsProfilesById[profileId];
    return record ? { ...record } : null;
  }

  writeManagedAwsProfileValue(
    profileId: string,
    record: StoredEncryptedValue,
    teamId: string | null = null
  ): void {
    this.updateState((draft) => {
      vaultSecureDraft(draft, teamId).managedAwsProfilesById[profileId] = { ...record };
    });
  }

  deleteManagedAwsProfileValue(profileId: string, teamId: string | null = null): void {
    this.updateState((draft) => {
      delete vaultSecureDraft(draft, teamId).managedAwsProfilesById[profileId];
    });
  }

  // 팀 볼트의 비밀값(자격 증명). 개인 비밀값은 위의 read/write/deleteSecureValue 로만 다룬다 —
  // 개인 동기화가 그 길로 읽고 지우므로 팀 것이 섞이면 안 된다.
  readTeamSecret(teamId: string, secretRef: string): StoredEncryptedValue | null {
    this.ensureLoaded();
    const record = this.state.teams[teamId]?.secure.managedSecretsByRef[secretRef];
    return record ? { ...record } : null;
  }

  writeTeamSecret(teamId: string, secretRef: string, record: StoredEncryptedValue): void {
    // 팀 볼트에는 동기화되는 비밀값만 둔다. 다른 계정은 다시 읽을 때 normalizeTeamState 가 버린다.
    if (!isCredentialRef(secretRef)) {
      throw new Error(`team vault secrets must be secret:* refs: ${secretRef}`);
    }
    this.updateState((draft) => {
      // 팀 비밀값은 팀에 올라간다 — 읽기 전용이면 서버가 거절할 것을 여기서 먼저 막는다.
      assertTeamVaultEditable(draft, teamId);
      vaultSecureDraft(draft, teamId).managedSecretsByRef[secretRef] = { ...record };
    });
  }

  deleteTeamSecret(teamId: string, secretRef: string): void {
    this.updateState((draft) => {
      assertTeamVaultEditable(draft, teamId);
      delete vaultSecureDraft(draft, teamId).managedSecretsByRef[secretRef];
    });
  }

  /** 볼트 하나의 레코드와 비밀값 사본(개인 또는 이 기기에 있는 팀). 모르는 팀이면 던진다. */
  readVaultContents(vaultId: string): DesktopVaultContents {
    this.ensureLoaded();
    const vault = vaultId === PERSONAL_VAULT_ID ? this.state : this.requireTeam(vaultId);
    return deepClone({
      data: vault.data,
      secure: {
        managedSecretsByRef: vault.secure.managedSecretsByRef,
        managedAwsProfilesById: vault.secure.managedAwsProfilesById,
        tailnetAuthKeysById: vault.secure.tailnetAuthKeysById,
      },
    });
  }

  /**
   * 볼트 사이 복사의 결과를 대상 볼트에 더한다. 대상을 먼저 찾고 새 목록을 모두 만든 뒤 한꺼번에 바꿔
   * 끼운다 — 도중에 실패하면 아무것도 바뀌지 않는다(updateState 는 제자리에서 고친다).
   */
  applyVaultCopy(vaultId: string, write: VaultCopyWrite): void {
    this.updateState((draft) => {
      if (vaultId !== PERSONAL_VAULT_ID) {
        // 읽기 전용 팀으로는 복사해 넣지 못한다(팀에서 꺼내는 것은 된다).
        assertTeamVaultEditable(draft, vaultId);
      }
      const team = vaultId === PERSONAL_VAULT_ID ? null : this.requireTeam(vaultId, draft);
      const data = team ? team.data : draft.data;
      const secure = team ? team.secure : draft.secure;
      const nextData = {
        groups: [...data.groups, ...write.groups],
        hosts: [...data.hosts, ...write.hosts],
        knownHosts: [...data.knownHosts, ...write.knownHosts],
        portForwards: [...data.portForwards, ...write.portForwards],
        dnsOverrides: [...data.dnsOverrides, ...write.dnsOverrides],
        secretMetadata: [...data.secretMetadata, ...write.secretMetadata],
        awsProfiles: [...data.awsProfiles, ...write.awsProfiles],
        snippets: [...data.snippets, ...write.snippets],
        savedWorkspaces: [...data.savedWorkspaces, ...write.savedWorkspaces],
        tailnets: [...data.tailnets, ...write.tailnets],
      };
      const nextSecure = {
        managedSecretsByRef: { ...secure.managedSecretsByRef, ...write.secrets },
        managedAwsProfilesById: { ...secure.managedAwsProfilesById, ...write.awsProfilePayloads },
        tailnetAuthKeysById: { ...secure.tailnetAuthKeysById, ...write.tailnetAuthKeys },
      };
      const prefHostIds = new Set(write.memberHostPrefs.map((record) => record.id));
      const nextHostPrefs = team
        ? [...team.private.hostPrefs.filter((record) => !prefHostIds.has(record.id)), ...write.memberHostPrefs]
        : null;
      const copiedAt = nowIso();
      const nextMemberSecrets = team
        ? TEAM_PRIVATE_SECRET_KINDS.map((kind): [TeamPrivateSecretKind, TeamPrivateSecretRecord[]] => {
            const added = write.memberSecrets[kind] ?? [];
            const addedIds = new Set(added.map((record) => record.id));
            return [
              kind,
              [
                ...team.private[kind].filter((record) => !addedIds.has(record.id)),
                ...added.map((record) => ({ id: record.id, value: { ...record.value }, updatedAt: copiedAt }))
              ]
            ];
          })
        : [];

      Object.assign(data, nextData);
      Object.assign(secure, nextSecure);
      if (team && nextHostPrefs) {
        team.private.hostPrefs = nextHostPrefs;
        for (const record of write.memberHostPrefs) {
          this.markTeamPrivateChanged(team, 'hostPrefs', record.id);
        }
        for (const [kind, records] of nextMemberSecrets) {
          team.private[kind] = records;
          for (const record of write.memberSecrets[kind] ?? []) {
            this.markTeamPrivateChanged(team, kind, record.id);
          }
        }
        Object.assign(team.local.terminalThemeByHostId, write.terminalThemeByHostId);
      }
    });
  }

  /** 되돌리거나 되살린 레코드에 붙일 시각 — 지금, 그러나 서버에 있는 그 레코드와 지운 표시보다는 뒤다. */
  restoreTime(vaultId: string, kind: ChangedKind, id: string): string {
    this.ensureLoaded();
    const vault = vaultId === PERSONAL_VAULT_ID ? this.state : this.requireTeam(vaultId);
    const position = vaultId === PERSONAL_VAULT_ID ? this.state.sync.position : this.requireTeam(vaultId).sync.records;
    const deletion = vault.data.syncOutbox.find((entry) => entry.kind === kind && entry.recordId === id);
    return writeTimeAfter(writeTimeAfter(nowIso(), serverTimeOf(position.serverAt, kind, id)), deletion?.deletedAt);
  }

  /**
   * 되돌리거나 되살린 레코드를 그 볼트에 그 id 로 놓는다(있으면 갈아 끼운다). 보통 저장이라 고친 것은 이력에 남는다. 되살린
   * 것의 지움 대기열은 치운다 — 아직 올리지 못한 지움이 남아 있으면 다음 올리기가 되살린 것을 다시 지운다. 비밀번호와 AWS
   * 프로필은 내용이 잠근 값에 있어 부르는 쪽이 저장소로 쓰고, 여기서는 지움만 치운다. time 은 restoreTime 이다.
   */
  restoreVaultRecords(
    vaultId: string,
    records: ReadonlyArray<{ kind: ChangedKind; id: string; value: object; time: string }>,
  ): void {
    this.updateState((draft) => {
      const root = vaultRootOf(vaultId);
      const data = root.edit(draft);
      for (const { kind, id, value, time: updatedAt } of records) {
        data.syncOutbox = data.syncOutbox.filter((entry) => entry.kind !== kind || entry.recordId !== id);
        if (kind === 'secrets' || kind === 'awsProfiles') {
          continue;
        }
        const field = VAULT_FIELD_OF_KIND[kind];
        const current = (data[field] as KeyedRecord[]).find((record) => record.id === id);
        const record: KeyedRecord = {
          ...value,
          updatedAt,
          // 이력에 남기지 않는, 이 기기에만 뜻이 있는 값.
          ...(kind === 'workspaces' ? { lastOpenedAt: (current as SavedWorkspaceRecord | undefined)?.lastOpenedAt ?? null } : {}),
          ...(kind === 'knownHosts' ? { lastSeenAt: (current as KnownHostRecord | undefined)?.lastSeenAt ?? updatedAt } : {}),
          ...(kind === 'tailnets' ? { hasAuthKey: Boolean(root.secure(draft).tailnetAuthKeysById[id]) } : {})
        };
        (data as unknown as Record<string, KeyedRecord[]>)[field] = upsertById(data[field] as KeyedRecord[], [record], false);
      }
      // 되살린 그룹과 같은 경로의 그룹이 그사이 생겼으면 하나만 남긴다(받을 때와 같은 규칙).
      const deduped = dedupeGroupPaths(data.groups);
      for (const group of data.groups.filter(({ id }) => deduped.removedGroupIds.includes(id))) {
        data.syncOutbox.push({ kind: 'groups', recordId: group.id, deletedAt: writeTimeAfter(nowIso(), group.updatedAt) });
      }
      data.groups = deduped.groups;
    });
  }

  /** 팀 볼트에서 사람마다 다른 값. 모르는 팀이면 null. */
  readTeamMemberPrefs(teamId: string): TeamMemberPrefsSnapshot | null {
    this.ensureLoaded();
    const team = this.state.teams[teamId];
    if (!team) {
      return null;
    }
    return deepClone({
      hostPrefs: team.private.hostPrefs,
      workspacePrefs: team.private.workspacePrefs,
      hostCredentials: team.private.hostCredentials,
      terminalThemeByHostId: team.local.terminalThemeByHostId
    });
  }

  // 멤버 개인 칸은 내 기기끼리 맞추는 값이라, 바뀌면 올릴 대상으로 표시한다. 값이 그대로면
  // 아무것도 쓰지 않는다 — 편집 창을 저장할 때마다 같은 값이 들어온다.
  updateTeamHostPrefs(teamId: string, hostId: string, patch: TeamHostPrefsPatch): void {
    const current = this.requireTeam(teamId).private.hostPrefs.find((record) => record.id === hostId) ?? null;
    const favorite =
      patch.favorite === undefined ? (current?.favorite ?? null) : patch.favorite === true ? true : null;
    const agentForwarding =
      patch.agentForwarding === undefined
        ? (current?.agentForwarding ?? null)
        : patch.agentForwarding === true
          ? true
          : null;
    const rdpCertificateFingerprint =
      patch.rdpCertificateFingerprint === undefined
        ? (current?.rdpCertificateFingerprint ?? null)
        : patch.rdpCertificateFingerprint || null;
    const knownHosts = patch.knownHosts === undefined ? (current?.knownHosts ?? []) : patch.knownHosts;
    if (
      (current?.favorite ?? null) === favorite &&
      (current?.agentForwarding ?? null) === agentForwarding &&
      (current?.rdpCertificateFingerprint ?? null) === rdpCertificateFingerprint &&
      JSON.stringify(current?.knownHosts ?? []) === JSON.stringify(knownHosts)
    ) {
      return;
    }
    this.updateState((draft) => {
      const team = this.requireTeam(teamId, draft);
      const updatedAt = this.teamPrivateWriteTime(teamId, team, 'hostPrefs', hostId);
      team.private.hostPrefs = [
        ...team.private.hostPrefs.filter((record) => record.id !== hostId),
        {
          id: hostId,
          favorite,
          agentForwarding,
          rdpCertificateFingerprint,
          knownHosts: knownHosts.map((record) => ({ ...record })),
          updatedAt
        }
      ];
      this.markTeamPrivateChanged(team, 'hostPrefs', hostId);
    });
  }

  /** 그 팀의 호스트·AWS 프로필·tailnet 에 둔 내 자격 증명(잠긴 값). 없으면 null. */
  readTeamPrivateSecret(teamId: string, kind: TeamPrivateSecretKind, recordId: string): StoredEncryptedValue | null {
    const record = this.requireTeam(teamId).private[kind].find((entry) => entry.id === recordId);
    return record ? { ...record.value } : null;
  }

  /** 내 자격 증명을 둔다. null 이면 지우고, 지움 표시를 내 다른 기기로 올린다. */
  writeTeamPrivateSecret(
    teamId: string,
    kind: TeamPrivateSecretKind,
    recordId: string,
    value: StoredEncryptedValue | null
  ): void {
    const exists = this.requireTeam(teamId).private[kind].some((entry) => entry.id === recordId);
    if (!value && !exists) {
      return;
    }
    this.updateState((draft) => {
      const team = this.requireTeam(teamId, draft);
      // 지움도 지우는 판보다 뒤다 — 앞서면 서버가 그 판을 남기고, 다음 받기가 지운 것을 되살린다.
      const writtenAt = this.teamPrivateWriteTime(teamId, team, kind, recordId);
      const others = team.private[kind].filter((entry) => entry.id !== recordId);
      if (value) {
        team.private[kind] = [...others, { id: recordId, value: { ...value }, updatedAt: writtenAt }];
        this.markTeamPrivateChanged(team, kind, recordId);
        return;
      }
      team.private[kind] = others;
      team.private.syncOutbox = [
        ...team.private.syncOutbox.filter((entry) => !(entry.kind === kind && entry.recordId === recordId)),
        { kind, recordId, deletedAt: writtenAt }
      ];
    });
  }

  updateTeamWorkspacePrefs(teamId: string, workspaceId: string, patch: TeamWorkspacePrefsPatch): void {
    const current =
      this.requireTeam(teamId).private.workspacePrefs.find((record) => record.id === workspaceId) ?? null;
    const favorite = patch.favorite === undefined ? (current?.favorite ?? false) : patch.favorite === true;
    const lastOpenedAt =
      patch.lastOpenedAt === undefined ? (current?.lastOpenedAt ?? null) : patch.lastOpenedAt;
    if ((current?.favorite ?? false) === favorite && (current?.lastOpenedAt ?? null) === lastOpenedAt) {
      return;
    }
    this.updateState((draft) => {
      const team = this.requireTeam(teamId, draft);
      const updatedAt = this.teamPrivateWriteTime(teamId, team, 'workspacePrefs', workspaceId);
      team.private.workspacePrefs = [
        ...team.private.workspacePrefs.filter((record) => record.id !== workspaceId),
        { id: workspaceId, favorite, lastOpenedAt, updatedAt }
      ];
      this.markTeamPrivateChanged(team, 'workspacePrefs', workspaceId);
    });
  }

  /** 팀 호스트의 테마. 이 기기에만 둔다(동기화하지 않는다). null 이면 기본 테마로 돌린다. */
  /** 팀 tailnet 마다 이 기기에서 마지막으로 로그인한 계정(팀에 올리지 않는다). */
  readTeamTailnetLoginNames(teamId: string): Record<string, string> {
    return { ...this.requireTeam(teamId).local.tailnetLoginNameById };
  }

  setTeamTailnetLoginName(teamId: string, tailnetId: string, loginName: string | null): void {
    const next = loginName?.trim() || null;
    if ((this.requireTeam(teamId).local.tailnetLoginNameById[tailnetId] ?? null) === next) {
      return;
    }
    this.updateState((draft) => {
      const names = this.requireTeam(teamId, draft).local.tailnetLoginNameById;
      if (next) {
        names[tailnetId] = next;
      } else {
        delete names[tailnetId];
      }
    });
  }

  setTeamHostTerminalTheme(teamId: string, hostId: string, terminalThemeId: TerminalThemeId | null): void {
    if ((this.requireTeam(teamId).local.terminalThemeByHostId[hostId] ?? null) === terminalThemeId) {
      return;
    }
    this.updateState((draft) => {
      const themes = this.requireTeam(teamId, draft).local.terminalThemeByHostId;
      if (terminalThemeId === null) {
        delete themes[hostId];
      } else {
        themes[hostId] = terminalThemeId;
      }
    });
  }

  /**
   * 서버(GET /teams)에서 읽은 팀 정보를 담는다. 처음 보는 팀이면 빈 로컬 사본을 만든다.
   * 바뀐 것이 있으면 true.
   */
  upsertTeamInfo(teamId: string, info: DesktopTeamState['info']): boolean {
    this.ensureLoaded();
    const current = this.state.teams[teamId]?.info;
    if (
      current &&
      current.name === info.name &&
      current.role === info.role &&
      current.wrappedTeamDek === info.wrappedTeamDek &&
      current.dataFloor === info.dataFloor
    ) {
      return false;
    }
    this.updateState((draft) => {
      const team = draft.teams[teamId];
      if (team) {
        team.info = { ...info };
      } else {
        draft.teams[teamId] = createTeamState(info);
      }
    });
    return true;
  }

  /** 팀 볼트 하나를 이 기기에서 통째로 지운다 — 레코드·비밀값·개인 칸·이 기기의 값. 있었으면 true. */
  removeTeam(teamId: string): boolean {
    this.ensureLoaded();
    if (!this.state.teams[teamId]) {
      return false;
    }
    this.updateState((draft) => {
      delete draft.teams[teamId];
    });
    this.knownTeamPrivateDeletions.delete(teamId);
    return true;
  }

  /**
   * 팀 레코드를 받아 그 팀 볼트의 레코드와 비밀값을 한 번에 갈아 끼운다. 삭제 대기열은 그대로 둔다 —
   * 아직 올리지 못한 지움이 거기 있다.
   */
  replaceTeamVault(
    teamId: string,
    records: Omit<DesktopVaultData, 'syncOutbox'>,
    secure: DesktopVaultSecure,
    update?: { position?: DesktopVaultSyncPosition; clearDeletions?: ReadonlyArray<SyncDeletionRecord> }
  ): void {
    this.updateState((draft) => {
      const team = this.requireTeam(teamId, draft);
      const cleared = new Set(
        (update?.clearDeletions ?? []).map((entry) => `${entry.kind}\u0000${entry.recordId}\u0000${entry.deletedAt}`)
      );
      team.data = {
        ...records,
        syncOutbox: team.data.syncOutbox.filter(
          (entry) => !cleared.has(`${entry.kind}\u0000${entry.recordId}\u0000${entry.deletedAt}`)
        )
      };
      team.secure = {
        managedSecretsByRef: { ...secure.managedSecretsByRef },
        managedAwsProfilesById: { ...secure.managedAwsProfilesById },
        tailnetAuthKeysById: { ...secure.tailnetAuthKeysById }
      };
      if (update?.position) {
        team.sync.records = deepClone(update.position);
        team.sync.updatedAt = nowIso();
      }
    });
  }

  /**
   * 받은 팀 레코드를 그 팀 볼트에 얹는다 — 한 번의 쓰기에서(mutate 가 지금 사본을 고친다). 동기화 위치와, 받은 것이 이겨
   * 거둘 지움도 같은 쓰기에서 적는다. 받은 시각을 그대로 담는다(볼트 뿌리의 edit 를 거치지 않는다).
   */
  patchTeamVault(
    teamId: string,
    mutate: (vault: { data: DesktopVaultData; secure: DesktopVaultSecure }, deviceId: string) => void,
    update: { position: DesktopVaultSyncPosition; clearDeletions?: ReadonlyArray<SyncDeletionRecord> }
  ): void {
    this.updateState((draft) => {
      const team = this.requireTeam(teamId, draft);
      mutate({ data: team.data, secure: team.secure }, changeDeviceId(draft));
      const cleared = new Set(
        (update.clearDeletions ?? []).map((entry) => `${entry.kind}\u0000${entry.recordId}\u0000${entry.deletedAt}`)
      );
      if (cleared.size > 0) {
        team.data.syncOutbox = team.data.syncOutbox.filter(
          (entry) => !cleared.has(`${entry.kind}\u0000${entry.recordId}\u0000${entry.deletedAt}`)
        );
      }
      team.sync.records = deepClone(update.position);
      team.sync.updatedAt = nowIso();
    });
  }

  /** 동기화 위치(개인 또는 팀의 팀 칸·내 칸). 모르는 팀이면 빈 위치. */
  getSyncPosition(vault: SyncPositionVault): DesktopVaultSyncPosition {
    this.ensureLoaded();
    if (vault.kind === 'personal') {
      return deepClone(this.state.sync.position);
    }
    const team = this.state.teams[vault.teamId];
    if (!team) {
      return emptySyncPosition();
    }
    return deepClone(vault.kind === 'team' ? team.sync.records : team.sync.mine);
  }

  /** 동기화 위치를 고친다(서버가 올린 것을 받았을 때). 모르는 팀이면 아무것도 하지 않는다. */
  updateSyncPosition(vault: SyncPositionVault, update: (position: DesktopVaultSyncPosition) => void): void {
    this.ensureLoaded();
    if (vault.kind !== 'personal' && !this.state.teams[vault.teamId]) {
      return;
    }
    this.updateState((draft) => {
      if (vault.kind === 'personal') {
        update(draft.sync.position);
        return;
      }
      const team = this.requireTeam(vault.teamId, draft);
      update(vault.kind === 'team' ? team.sync.records : team.sync.mine);
      team.sync.updatedAt = nowIso();
    });
  }

  /** 그 볼트 말고 다른 볼트에 있는 레코드 ID(종류별). 팀 레코드를 받거나 복원할 때 겹치는 것을 버리는 데 쓴다. */
  collectRecordIdsOutsideVault(vaultId: string): Record<ChangedKind, Set<string>> {
    this.ensureLoaded();
    const others = [
      ...(vaultId === PERSONAL_VAULT_ID ? [] : [this.state.data]),
      ...Object.entries(this.state.teams).flatMap(([teamId, team]) => (teamId === vaultId ? [] : [team.data]))
    ];
    return Object.fromEntries(
      Object.entries(VAULT_FIELD_OF_KIND).map(([kind, field]) => [
        kind,
        new Set(
          others.flatMap((data) =>
            (data[field] as KeyedRecord[]).flatMap((record) => (kind === 'secrets' ? record.secretRef : record.id) ?? [])
          )
        )
      ])
    ) as Record<ChangedKind, Set<string>>;
  }

  /** 아직 올리지 못한 개인 칸 지움 표시. */
  listTeamPrivateDeletions(teamId: string): TeamPrivateDeletionRecord[] {
    this.ensureLoaded();
    return deepClone(this.state.teams[teamId]?.private.syncOutbox ?? []);
  }

  /**
   * 개인 칸을 받아 내 설정을 갈아 끼운다. 이 기기의 테마는 그대로다. deletions 는 받은 것 가운데 지운 칸이다 — 이 기기에는
   * 남지 않지만, 같은 칸을 다시 쓸 때 그보다 뒤로 적으려고 기억한다.
   */
  replaceTeamMemberPrefs(
    teamId: string,
    prefs: Record<TeamPrivateSecretKind, TeamPrivateSecretRecord[]> & {
      hostPrefs: TeamHostPrefsRecord[];
      workspacePrefs: TeamWorkspacePrefsRecord[];
    },
    deletions: ReadonlyArray<TeamPrivateDeletionRecord> = [],
    update?: { position?: DesktopVaultSyncPosition; clearDeletions?: ReadonlyArray<TeamPrivateDeletionRecord> }
  ): void {
    this.updateState((draft) => {
      const team = this.requireTeam(teamId, draft);
      if (update?.clearDeletions?.length) {
        const cleared = new Set(update.clearDeletions.map((entry) => teamPrivateRecordKey(entry.kind, entry.recordId)));
        team.private.syncOutbox = team.private.syncOutbox.filter(
          (entry) => !cleared.has(teamPrivateRecordKey(entry.kind, entry.recordId))
        );
      }
      if (update?.position) {
        team.sync.mine = deepClone(update.position);
        team.sync.updatedAt = nowIso();
      }
      team.private.hostPrefs = prefs.hostPrefs.map((record) => ({ ...record }));
      team.private.workspacePrefs = prefs.workspacePrefs.map((record) => ({ ...record }));
      for (const kind of TEAM_PRIVATE_SECRET_KINDS) {
        team.private[kind] = prefs[kind].map((record) => ({ ...record, value: { ...record.value } }));
      }
    });
    this.noteTeamPrivateDeletions(teamId, deletions);
  }

  /**
   * 팀 레코드에서 사라진 호스트·워크스페이스의 내 값을 지운다. 개인 칸은 지움 표시를
   * 남겨 내 다른 기기도 지우게 한다. 지운 것이 있으면 true.
   */
  pruneTeamMemberPrefs(teamId: string): boolean {
    this.ensureLoaded();
    const team = this.state.teams[teamId];
    if (!team) {
      return false;
    }
    const hostIds = new Set(team.data.hosts.map((host) => host.id));
    const workspaceIds = new Set(team.data.savedWorkspaces.map((workspace) => workspace.id));
    // 내 자격 증명은 그것을 쓰는 팀 레코드가 남아 있을 때만 둔다.
    const liveIdsBySecretKind: Record<TeamPrivateSecretKind, ReadonlySet<string>> = {
      hostCredentials: hostIds
    };
    const goneHostPrefs = team.private.hostPrefs.filter((record) => !hostIds.has(record.id));
    const goneWorkspacePrefs = team.private.workspacePrefs.filter((record) => !workspaceIds.has(record.id));
    const goneSecrets = TEAM_PRIVATE_SECRET_KINDS.flatMap((kind) =>
      team.private[kind]
        .filter((record) => !liveIdsBySecretKind[kind].has(record.id))
        .map((record) => ({ kind, recordId: record.id }))
    );
    const goneThemes = Object.keys(team.local.terminalThemeByHostId).filter((hostId) => !hostIds.has(hostId));
    if (
      goneHostPrefs.length === 0 &&
      goneWorkspacePrefs.length === 0 &&
      goneSecrets.length === 0 &&
      goneThemes.length === 0
    ) {
      return false;
    }
    this.updateState((draft) => {
      const target = this.requireTeam(teamId, draft);
      // 지움마다 그 칸의 마지막 시각보다 뒤 — 지우기 전에 센다.
      const tombstone = (kind: TeamPrivateKind, recordId: string): TeamPrivateDeletionRecord => ({
        kind,
        recordId,
        deletedAt: this.teamPrivateWriteTime(teamId, target, kind, recordId)
      });
      const tombstones: TeamPrivateDeletionRecord[] = [
        ...goneHostPrefs.map((record) => tombstone('hostPrefs', record.id)),
        ...goneWorkspacePrefs.map((record) => tombstone('workspacePrefs', record.id)),
        ...goneSecrets.map((secret) => tombstone(secret.kind, secret.recordId))
      ];
      target.private.hostPrefs = target.private.hostPrefs.filter((record) => hostIds.has(record.id));
      target.private.workspacePrefs = target.private.workspacePrefs.filter((record) => workspaceIds.has(record.id));
      for (const kind of TEAM_PRIVATE_SECRET_KINDS) {
        target.private[kind] = target.private[kind].filter((record) => liveIdsBySecretKind[kind].has(record.id));
      }
      for (const hostId of goneThemes) {
        delete target.local.terminalThemeByHostId[hostId];
      }
      if (tombstones.length > 0) {
        target.private.syncOutbox = [
          ...target.private.syncOutbox.filter(
            (entry) => !tombstones.some((tombstone) => tombstone.kind === entry.kind && tombstone.recordId === entry.recordId)
          ),
          ...tombstones
        ];
      }
    });
    return true;
  }

  /**
   * 개인 칸을 올렸다. 올린 지움 표시를 거두고(그 뒤에 새로 생긴 것은 남긴다), 남은 것이 없으면
   * 올릴 것 없음으로 둔다.
   */
  settleTeamPrivatePush(teamId: string, sentDeletions: TeamPrivateDeletionRecord[]): void {
    this.ensureLoaded();
    if (!this.state.teams[teamId]) {
      return;
    }
    this.updateState((draft) => {
      const team = this.requireTeam(teamId, draft);
      team.private.syncOutbox = team.private.syncOutbox.filter(
        (entry) =>
          !sentDeletions.some(
            (sent) => sent.kind === entry.kind && sent.recordId === entry.recordId && sent.deletedAt === entry.deletedAt
          )
      );
    });
    // 대기열에서는 거뒀지만 서버에는 있다(또는 서버가 더 나중 것을 갖고 있다) — 다시 쓸 때 그보다 뒤로.
    this.noteTeamPrivateDeletions(teamId, sentDeletions);
  }

  /**
   * 내 칸 레코드에 쓸 시각 — 지금, 단 이 기기가 아는 그 칸의 마지막 시각보다 뒤(vault-write-times 의 writeTimeAfter). 마지막
   * 시각은 이 기기에 있는 판(받은 것 포함), 아직 못 올린 지움, 서버에 있다고 아는 지움 가운데 가장 늦은 것이다.
   *
   * 올리기는 서버 사본보다 늦은 것만 보내고 서버도 늦은 것만 받는다. 내 다른 기기의 시계가 빠르면 그 기기가 쓴 판의 시각이
   * 내 '지금'보다 뒤라, 지금으로만 적으면 받은 뒤 고친 것·지운 것이 올라가지 않고 다음 받기에 덮였다. 팀
   * 레코드(vault-write-times)·모바일 내 칸(nextUpdatedAt)과 같은 규칙이다.
   */
  private teamPrivateWriteTime(teamId: string, team: DesktopTeamState, kind: TeamPrivateKind, recordId: string): string {
    const records: ReadonlyArray<{ id: string; updatedAt: string }> = team.private[kind];
    let time = writeTimeAfter(nowIso(), records.find((record) => record.id === recordId)?.updatedAt);
    time = writeTimeAfter(
      time,
      team.private.syncOutbox.find((entry) => entry.kind === kind && entry.recordId === recordId)?.deletedAt
    );
    return writeTimeAfter(time, this.knownTeamPrivateDeletions.get(teamId)?.get(teamPrivateRecordKey(kind, recordId)));
  }

  /** 서버에 있다고 아는 지움을 더한다 — 칸마다 가장 늦은 시각만. */
  private noteTeamPrivateDeletions(teamId: string, deletions: ReadonlyArray<TeamPrivateDeletionRecord>): void {
    if (deletions.length === 0) {
      return;
    }
    const known = this.knownTeamPrivateDeletions.get(teamId) ?? new Map<string, string>();
    for (const entry of deletions) {
      const key = teamPrivateRecordKey(entry.kind, entry.recordId);
      const current = known.get(key);
      if (current === undefined || Date.parse(entry.deletedAt) > Date.parse(current)) {
        known.set(key, entry.deletedAt);
      }
    }
    this.knownTeamPrivateDeletions.set(teamId, known);
  }

  private requireTeam(teamId: string, state?: DesktopStateFile): DesktopTeamState {
    if (!state) {
      this.ensureLoaded();
    }
    const team = (state ?? this.state).teams[teamId];
    if (!team) {
      throw new TeamVaultNotFoundError(teamId);
    }
    return team;
  }

  private markTeamPrivateChanged(team: DesktopTeamState, kind: TeamPrivateKind, recordId: string): void {
    // 다시 살아난 칸이면 지움 표시를 거둔다 — 남겨 두면 다음 올리기가 방금 쓴 값을 지운다.
    team.private.syncOutbox = team.private.syncOutbox.filter(
      (entry) => !(entry.kind === kind && entry.recordId === recordId)
    );
  }

  updateAuthStatus(status: DesktopStateFile['auth']['status']): void {
    this.updateState((draft) => {
      draft.auth.status = status;
      draft.auth.updatedAt = nowIso();
    });
  }

  getClientInstallationId(): string | null {
    this.ensureLoaded();
    return this.state.client.installationId;
  }

  getOrCreateClientInstallationId(factory: () => string): string {
    this.ensureLoaded();
    if (this.state.client.installationId) {
      return this.state.client.installationId;
    }

    const installationId = factory().trim();
    if (!installationId) {
      throw new Error('client installation id must not be empty');
    }

    this.updateState((draft) => {
      draft.client.installationId = installationId;
      draft.client.updatedAt = nowIso();
    });
    return installationId;
  }

  updateSyncState(snapshot: {
    lastSuccessfulSyncAt?: string | null;
    pendingPush: boolean;
    errorMessage?: string | null;
    awsProfilesServerSupport?: 'unknown' | 'supported' | 'unsupported';
  }): void {
    this.updateState((draft) => {
      draft.sync.lastSuccessfulSyncAt =
        Object.prototype.hasOwnProperty.call(snapshot, 'lastSuccessfulSyncAt') ? snapshot.lastSuccessfulSyncAt ?? null : draft.sync.lastSuccessfulSyncAt;
      draft.sync.pendingPush = snapshot.pendingPush;
      draft.sync.errorMessage = snapshot.errorMessage ?? null;
      if (snapshot.awsProfilesServerSupport) {
        draft.sync.awsProfilesServerSupport = snapshot.awsProfilesServerSupport;
      }
      draft.sync.updatedAt = nowIso();
    });
  }

  /**
   * 기억해 둔 dataFloor 지원 여부와, 그것을 물어본 서버.
   *
   * 오프라인으로 앱을 켜면 `/api/info` 를 못 받는다. 그때 판정을 비워 두면 화면이 RDP 호스트 추가를
   * 닫아, 사용자에겐 어제 있던 기능이 사라진 것으로 보인다.
   */
  getSyncDataFloorServerSupport(): {
    support: DesktopStateFile['sync']['dataFloorServerSupport'];
    serverUrl: string | null;
  } {
    this.ensureLoaded();
    return {
      support: this.state.sync.dataFloorServerSupport,
      serverUrl: this.state.sync.dataFloorServerUrl
    };
  }

  updateSyncDataFloorServerSupport(support: boolean, serverUrl: string | null): void {
    this.updateState((draft) => {
      draft.sync.dataFloorServerSupport = support ? 'supported' : 'unsupported';
      draft.sync.dataFloorServerUrl = serverUrl;
      draft.sync.updatedAt = nowIso();
    });
  }

  getSyncDataOwner(): { userId: string | null; serverUrl: string | null } {
    this.ensureLoaded();
    return {
      userId: this.state.sync.ownerUserId,
      serverUrl: this.state.sync.ownerServerUrl
    };
  }

  updateSyncDataOwner(owner: { userId: string | null; serverUrl: string | null }): void {
    this.updateState((draft) => {
      draft.sync.ownerUserId = owner.userId;
      draft.sync.ownerServerUrl = owner.serverUrl;
      draft.sync.updatedAt = nowIso();
    });
  }

  private ensureLoaded(): void {
    if (this.loaded) {
      return;
    }

    mkdirSync(this.storageDirectoryPath(), { recursive: true });
    this.state = this.loadStateWithRecovery();
    this.loaded = true;
  }

  private loadStateWithRecovery(): DesktopStateFile {
    for (const filePath of [this.stateFilePath(), this.backupStateFilePath()]) {
      try {
        if (!existsSync(filePath)) {
          continue;
        }
        return normalizeStateFile(JSON.parse(readFileSync(filePath, 'utf8')));
      } catch {
        continue;
      }
    }

    return createDefaultStateFile();
  }

  private loadActivityLogs(filePath: string): ActivityLogRecord[] {
    if (!existsSync(filePath)) {
      return [];
    }

    const lines = readFileSync(filePath, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    // 같은 id 가 여러 줄이면 나중 줄을 쓴다 — 고친 줄을 끝에 덧붙이는 길(appendActivityLogVersion)이 있다.
    const byId = new Map<string, ActivityLogRecord>();
    for (const line of lines) {
      try {
        const parsed = normalizeActivityLogRecord(JSON.parse(line));
        if (parsed) {
          byId.set(parsed.id, parsed);
        }
      } catch {
        continue;
      }
    }

    const logs = [...byId.values()];
    logs.sort(compareIsoDesc);
    return logs.slice(0, MAX_ACTIVITY_LOGS);
  }

  private persistState(): void {
    const serialized = JSON.stringify(this.state, null, 2);
    const tempPath = this.tempStateFilePath();
    const statePath = this.stateFilePath();
    const backupPath = this.backupStateFilePath();

    mkdirSync(this.storageDirectoryPath(), { recursive: true });
    const descriptor = openSync(tempPath, 'w');
    try {
      writeFileSync(descriptor, serialized, 'utf8');
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }

    if (existsSync(statePath)) {
      copyFileSync(statePath, backupPath);
    }
    renameSync(tempPath, statePath);
  }

  private rewriteLogsFile(): void {
    if (!this.activityLogFilePath) {
      return;
    }
    mkdirSync(path.dirname(this.activityLogFilePath), { recursive: true });
    const payload = this.activityLogs.map((entry) => JSON.stringify(entry)).join('\n');
    const tempPath = `${this.activityLogFilePath}.tmp`;
    const descriptor = openSync(tempPath, 'w');
    try {
      writeFileSync(descriptor, payload.length > 0 ? `${payload}\n` : '', 'utf8');
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(tempPath, this.activityLogFilePath);
  }

  private storageDirectoryPath(): string {
    return path.join(this.userDataPath, STORAGE_DIRNAME);
  }

  private stateFilePath(): string {
    return path.join(this.storageDirectoryPath(), STATE_FILE_NAME);
  }

  private tempStateFilePath(): string {
    return path.join(this.storageDirectoryPath(), STATE_TEMP_FILE_NAME);
  }

  private backupStateFilePath(): string {
    return path.join(this.storageDirectoryPath(), STATE_BACKUP_FILE_NAME);
  }

}

let desktopStateStorage: DesktopStateStorage | null = null;

export function getDesktopStateStorage(): DesktopStateStorage {
  if (!desktopStateStorage) {
    desktopStateStorage = new DesktopStateStorage();
  }
  return desktopStateStorage;
}

export function resetDesktopStateStorageForTests(): void {
  desktopStateStorage = null;
}
