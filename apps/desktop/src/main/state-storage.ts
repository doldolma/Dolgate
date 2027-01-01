import { app } from 'electron';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type {
  ActivityLogRecord,
  AppLanguage,
  AppTheme,
  HomeHostViewMode,
  SftpBrowserColumnWidths,
  SftpConflictPolicy,
  AiProviderId,
  AiSettings,
  TerminalFontFamilyId,
  TerminalThemeId,
  RdpDriveShare,
  RdpMonitorSelection
} from '@shared';
import {
  DEFAULT_AUTO_RECONNECT_SETTINGS,
  DEFAULT_COMMAND_NOTIFICATION_SETTINGS,
  DEFAULT_EDITOR_MAX_FILE_SIZE_MB,
  DEFAULT_HOST_METRICS_SETTINGS,
  DEFAULT_SESSION_REPLAY_RETENTION_COUNT,
  DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS,
  MAX_SESSION_REPLAY_RETENTION_COUNT,
  DEFAULT_AI_SETTINGS,
  MIN_SESSION_REPLAY_RETENTION_COUNT,
  clampAiTemperature,
  clampAutoReconnectDelayMs,
  clampAutoReconnectMaxAttempts,
  clampCommandNotificationThresholdSeconds,
  clampEditorMaxFileSizeMB,
  isTerminalThemeId,
  normalizeAiBaseUrl,
  normalizeAiTokenLimit,
  normalizeSftpBrowserColumnWidths
} from '@shared';
import { normalizeAppLanguage } from '../common/i18n/locale';
import {
  resolveLocalHistoryScope,
  type LocalHistoryOwner
} from './local-history-scope';
import { retryWhileHeld, writeFileAtomically } from './write-file-atomically';

const STORAGE_DIRNAME = 'storage';
const STATE_FILE_NAME = 'state.json';
const STATE_BACKUP_FILE_NAME = 'state.json.bak';
const DESKTOP_STATE_SCHEMA_VERSION = 1;
const MAX_ACTIVITY_LOGS = 10_000;

export type StoredEncryptedValue = {
  encrypted: boolean;
  value: string;
};

/** 이 기기의 설정과 상태. 볼트는 여기 없다 — 볼트마다 파일이 따로 있다(vault-files.ts). */
export interface DesktopStateFile {
  schemaVersion: number;
  /** 옛 앱(1.10.1 까지)이 이 파일에 둔 볼트를 옮겼다. 옛 앱이 파일을 다시 쓰면 이 칸이 없어져, 다음에 켤 때 또 옮긴다. */
  vaultsMoved: boolean;
  settings: {
    theme: AppTheme;
    language: AppLanguage;
    homeHostViewMode: HomeHostViewMode;
    sftpBrowserColumnWidths: SftpBrowserColumnWidths;
    sftpConflictPolicy: SftpConflictPolicy;
    sftpPreserveMtime: boolean;
    sftpPreservePermissions: boolean;
    editorMaxFileSizeMB: number;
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
    updatedAt: string;
  };
  terminal: {
    /** 로컬 터미널 전용 팔레트. null 이면 전역을 따른다. */
    localThemeId: TerminalThemeId | null;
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
    /** 볼트의 주인. 계정 없이 쓰는 중이면 null. */
    ownerUserId: string | null;
    ownerServerUrl: string | null;
    updatedAt: string;
  };
  secure: {
    refreshToken: StoredEncryptedValue | null;
    /** 앱 자체의 비밀값(auth:*, ai:* 등). 볼트의 자격 증명은 볼트에 있다. */
    appSecretsByAccount: Record<string, StoredEncryptedValue>;
  };
}

function nowIso(): string {
  return new Date().toISOString();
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

function createDefaultStateFile(): DesktopStateFile {
  const timestamp = nowIso();
  const defaultTerminalFontFamily = resolveDefaultTerminalFontFamily();
  const defaultTerminalWebglEnabled = resolveDefaultTerminalWebglEnabled();
  return {
    schemaVersion: DESKTOP_STATE_SCHEMA_VERSION,
    vaultsMoved: false,
    settings: {
      theme: 'system',
      language: 'system',
      homeHostViewMode: 'grid',
      sftpBrowserColumnWidths: { ...DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS },
      sftpConflictPolicy: 'ask',
      sftpPreserveMtime: true,
      sftpPreservePermissions: false,
      editorMaxFileSizeMB: DEFAULT_EDITOR_MAX_FILE_SIZE_MB,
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
      updatedAt: timestamp
    },
    terminal: {
      localThemeId: null,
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
      ownerUserId: null,
      ownerServerUrl: null,
      updatedAt: timestamp
    },
    secure: {
      refreshToken: null,
      appSecretsByAccount: {}
    }
  };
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
  const secure = isObject(value.secure) ? value.secure : {};
  const normalizedTerminalFontFamily = normalizeTerminalFontFamily(terminal.fontFamily, fallback.terminal.fontFamily);
  const normalizedTerminalWebglEnabled = normalizeTerminalWebglEnabled(terminal.webglEnabled);

  return {
    schemaVersion: DESKTOP_STATE_SCHEMA_VERSION,
    vaultsMoved: value.vaultsMoved === true,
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
      editorMaxFileSizeMB:
        typeof settings.editorMaxFileSizeMB === 'number'
          ? clampEditorMaxFileSizeMB(settings.editorMaxFileSizeMB)
          : DEFAULT_EDITOR_MAX_FILE_SIZE_MB,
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
      updatedAt: typeof settings.updatedAt === 'string' ? settings.updatedAt : fallback.settings.updatedAt
    },
    terminal: {
      // **명시 필드 화이트리스트다** — 여기 없는 값은 디스크를 다시 읽는 순간 사라진다.
      localThemeId: isTerminalThemeId(terminal.localThemeId) ? terminal.localThemeId : null,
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
      ownerUserId: typeof sync.ownerUserId === 'string' ? sync.ownerUserId : null,
      ownerServerUrl: typeof sync.ownerServerUrl === 'string' ? sync.ownerServerUrl : null,
      updatedAt: typeof sync.updatedAt === 'string' ? sync.updatedAt : fallback.sync.updatedAt
    },
    secure: {
      refreshToken: normalizeStoredEncryptedValue(secure.refreshToken),
      appSecretsByAccount: appSecrets(secure)
    }
  };
}

/** 예전 버전은 앱 비밀값을 자격 증명의 자리에 두거나, 폰이 만든 자격 증명을 앱 비밀값의 자리에 두었다. 앱 비밀값만 고른다. */
function appSecrets(secure: Record<string, unknown>): Record<string, StoredEncryptedValue> {
  const all = { ...normalizeEncryptedValueMap(secure.managedSecretsByRef), ...normalizeEncryptedValueMap(secure.appSecretsByAccount) };
  return Object.fromEntries(Object.entries(all).filter(([account]) => !isCredentialRef(account)));
}

/** 동기화하는 자격 증명의 id 인가 — 데스크톱은 secret:<uuid>, 폰은 secret-<시각>-<난수> 로 만든다. */
export function isCredentialRef(account: string): boolean {
  return /^secret[:-]/.test(account);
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

/** 이 앱이 쓰지 않는 옛 칸은 그대로 두고, 쓰는 칸만 새로 적는다. */
function withFormer(former: Record<string, unknown>, state: DesktopStateFile): object {
  const sections = Object.entries(state).map(([name, section]) => {
    const had = former[name];
    return [name, isObject(section) && isObject(had) ? { ...had, ...section } : section];
  });
  return { ...former, ...Object.fromEntries(sections) };
}

class DesktopStateStorage {
  // 데이터 폴더는 만들어질 때 한 번 정한다. 앱에서는 이 값이 바뀌지 않는다. 시험은 기기마다 저장소를
  // 따로 만들어 한 프로세스에 여럿을 두는데, 쓸 때마다 환경 변수를 다시 읽으면 서로의 폴더에 쓴다.
  private readonly userDataPath = resolveUserDataPath();
  private loaded = false;
  private state = createDefaultStateFile();
  /** 옛 앱이 볼트를 함께 두던 파일이면 그 내용. 옛 앱으로 되돌려도 볼트가 있게, 쓸 때 그대로 남긴다. */
  private former: Record<string, unknown> | null = null;
  private activityLogs: ActivityLogRecord[] = [];
  private activityLogScopeId: string | null = null;
  private activityLogFilePath: string | null = null;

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
    mutator(this.state);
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

  readSecureValue(account: string): StoredEncryptedValue | null {
    this.ensureLoaded();
    if (account === 'auth:refresh-token') {
      return this.state.secure.refreshToken ? { ...this.state.secure.refreshToken } : null;
    }
    const record = this.state.secure.appSecretsByAccount[account];
    return record ? { ...record } : null;
  }

  writeSecureValue(account: string, record: StoredEncryptedValue): void {
    this.updateState((draft) => {
      if (account === 'auth:refresh-token') {
        draft.secure.refreshToken = { ...record };
        draft.auth.updatedAt = nowIso();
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
      delete draft.secure.appSecretsByAccount[account];
    });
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

  updateLastSuccessfulSyncAt(at: string | null): void {
    this.updateState((draft) => {
      draft.sync.lastSuccessfulSyncAt = at;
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

  private persistState(): void {
    const statePath = this.stateFilePath();
    if (existsSync(statePath)) {
      retryWhileHeld(() => copyFileSync(statePath, this.backupStateFilePath()));
    }
    writeFileAtomically(statePath, JSON.stringify(this.former ? withFormer(this.former, this.state) : this.state, null, 2));
  }

  private rewriteLogsFile(): void {
    if (this.activityLogFilePath) {
      writeFileAtomically(this.activityLogFilePath, this.activityLogs.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    }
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
        const stored: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
        this.former = isObject(stored) && 'data' in stored ? stored : null;
        return normalizeStateFile(stored);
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

  /** 옛 앱이 이 파일에 둔 볼트. 이미 옮겼으면 null. */
  readFormerVaults(): unknown {
    this.ensureLoaded();
    return this.state.vaultsMoved ? null : this.former;
  }

  noteVaultsMoved(): void {
    this.updateState((draft) => {
      draft.vaultsMoved = true;
    });
  }

  /** 볼트를 비울 때 옛 앱이 두던 것도 지운다. */
  dropFormerVaults(): void {
    this.updateState((draft) => {
      draft.vaultsMoved = false;
      this.former = null;
    });
  }

  /** 볼트 파일을 두는 곳. */
  vaultDirectoryPath(): string {
    return path.join(this.storageDirectoryPath(), 'vaults');
  }

  private storageDirectoryPath(): string {
    return path.join(this.userDataPath, STORAGE_DIRNAME);
  }

  private stateFilePath(): string {
    return path.join(this.storageDirectoryPath(), STATE_FILE_NAME);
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
