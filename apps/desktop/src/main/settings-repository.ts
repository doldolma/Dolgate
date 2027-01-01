import {
  clampAiTemperature,
  clampAutoReconnectDelayMs,
  clampAutoReconnectMaxAttempts,
  clampCommandNotificationThresholdSeconds,
  clampEditorMaxFileSizeMB,
  DEFAULT_AI_SETTINGS,
  DEFAULT_AUTO_RECONNECT_SETTINGS,
  DEFAULT_COMMAND_NOTIFICATION_SETTINGS,
  DEFAULT_HOST_METRICS_SETTINGS,
  DEFAULT_SESSION_REPLAY_RETENTION_COUNT,
  isTerminalThemeId,
  MAX_SESSION_REPLAY_RETENTION_COUNT,
  MIN_SESSION_REPLAY_RETENTION_COUNT,
  normalizeAiBaseUrl,
  normalizeAiTokenLimit,
  normalizeServerUrl,
  normalizeSftpBrowserColumnWidths,
  type AccountSettings,
  type AiSettings,
  type AppSettings,
  type GlobalTerminalThemeId,
  type HomeHostViewMode,
  type RdpDriveShare,
  type RdpMonitorSelection,
  type SftpBrowserColumnWidths,
  type TerminalFontFamilyId,
} from "@shared";
import { normalizeAppLanguage } from "../common/i18n/locale";
import { getServerUrlValidationMessage } from "../common/shared-messages";
import type { DesktopConfigService } from "./app-config";
import { resolveDeveloperMode } from "./developer-mode";
import { getDesktopStateStorage } from "./state-storage";

function clampSessionReplayRetentionCount(value: number): number {
  return Math.min(
    MAX_SESSION_REPLAY_RETENTION_COUNT,
    Math.max(MIN_SESSION_REPLAY_RETENTION_COUNT, Math.round(value)),
  );
}

function normalizeHomeHostViewMode(value: unknown): HomeHostViewMode {
  return value === 'list' ? 'list' : 'grid';
}

const DEFAULT_TERMINAL_FONT_FAMILY: TerminalFontFamilyId =
  process.platform === 'win32' ? 'consolas' : process.platform === 'linux' ? 'jetbrains-mono' : 'sf-mono';

function isMacOnlyTerminalFontFamily(value: TerminalFontFamilyId): boolean {
  return value === 'sf-mono' || value === 'menlo' || value === 'monaco';
}

function normalizeTerminalFontFamilyForPlatform(value: TerminalFontFamilyId): TerminalFontFamilyId {
  if (process.platform !== 'darwin' && isMacOnlyTerminalFontFamily(value)) {
    return DEFAULT_TERMINAL_FONT_FAMILY;
  }
  return value;
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function nowIso(): string {
  return new Date().toISOString();
}

function isGlobalTerminalThemeId(value: unknown): value is GlobalTerminalThemeId {
  return value === "system" || isTerminalThemeId(value);
}

export class SettingsRepository {
  constructor(
    private readonly configService: DesktopConfigService,
    /** 계정을 따라다니는 설정. 개인 볼트에 있다. */
    private readonly account: AccountSettings,
  ) {}

  private getDefaultServerUrl(): string {
    return this.configService.getConfig().sync.serverUrl;
  }

  /** 지금 설정 전부. 선택 필드까지 적게 한다(Required) — 두 설정이 여기와 update 에서 빠져, 바꿔도 저장되지 않았다. */
  get(): Required<AppSettings> {
    const state = getDesktopStateStorage().read(({ settings, terminal, updater }) => ({ settings, terminal, updater }));
    const serverUrlOverride = state.settings.serverUrlOverride ?? null;
    return {
      theme: state.settings.theme,
      language: normalizeAppLanguage(state.settings.language),
      homeHostViewMode: normalizeHomeHostViewMode(state.settings.homeHostViewMode),
      globalTerminalThemeId: this.account.terminalTheme,
      localTerminalThemeId: state.terminal.localThemeId,
      terminalFontFamily: state.terminal.fontFamily,
      terminalFontSize: state.terminal.fontSize,
      terminalScrollbackLines: state.terminal.scrollbackLines,
      terminalLineHeight: state.terminal.lineHeight,
      terminalLetterSpacing: state.terminal.letterSpacing,
      terminalMinimumContrastRatio: state.terminal.minimumContrastRatio,
      terminalAltIsMeta: state.terminal.altIsMeta,
      terminalWebglEnabled: state.terminal.webglEnabled,
      terminalAutocompleteEnabled: state.terminal.autocompleteEnabled,
      sftpBrowserColumnWidths: { ...state.settings.sftpBrowserColumnWidths },
      sftpConflictPolicy: state.settings.sftpConflictPolicy,
      sftpPreserveMtime: state.settings.sftpPreserveMtime,
      sftpPreservePermissions: state.settings.sftpPreservePermissions,
      editorMaxFileSizeMB: state.settings.editorMaxFileSizeMB,
      sessionReplayRetentionCount:
        state.settings.sessionReplayRetentionCount ??
        DEFAULT_SESSION_REPLAY_RETENTION_COUNT,
      commandNotificationsEnabled:
        state.settings.commandNotificationsEnabled ??
        DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationsEnabled,
      commandNotificationThresholdSeconds:
        state.settings.commandNotificationThresholdSeconds ??
        DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationThresholdSeconds,
      commandNotificationOnlyWhenUnfocused:
        state.settings.commandNotificationOnlyWhenUnfocused ??
        DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationOnlyWhenUnfocused,
      commandNotificationOnFailure:
        state.settings.commandNotificationOnFailure ??
        DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationOnFailure,
      commandNotificationSound:
        state.settings.commandNotificationSound ??
        DEFAULT_COMMAND_NOTIFICATION_SETTINGS.commandNotificationSound,
      hostMetricsEnabled:
        state.settings.hostMetricsEnabled ??
        DEFAULT_HOST_METRICS_SETTINGS.hostMetricsEnabled,
      autoReconnectEnabled:
        state.settings.autoReconnectEnabled ??
        DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectEnabled,
      autoReconnectMaxAttempts:
        state.settings.autoReconnectMaxAttempts ??
        DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectMaxAttempts,
      autoReconnectBaseDelayMs:
        state.settings.autoReconnectBaseDelayMs ??
        DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectBaseDelayMs,
      autoReconnectMaxDelayMs:
        state.settings.autoReconnectMaxDelayMs ??
        DEFAULT_AUTO_RECONNECT_SETTINGS.autoReconnectMaxDelayMs,
      tmuxPrefixKey: state.settings.tmuxPrefixKey ?? 'C-b',
      subshellReinjectEnabled: state.settings.subshellReinjectEnabled,
      subshellReinjectPatterns: [...state.settings.subshellReinjectPatterns],
      ai: state.settings.ai ?? { ...DEFAULT_AI_SETTINGS },
      serverUrl: serverUrlOverride || this.getDefaultServerUrl(),
      serverUrlOverride,
      tailnetHostname: state.settings.tailnetHostname ?? null,
      // 상태에서 읽어야 한다. 여기 빈 객체를 두면 저장은 되는데 읽을 때마다 사라진다 —
      // get() 은 필드를 하나하나 나열하는 화이트리스트다.
      rdpMonitorsByHostId: state.settings.rdpMonitorsByHostId ?? {},
      rdpDrivesByHostId: state.settings.rdpDrivesByHostId ?? {},
      developerMode: resolveDeveloperMode(state.settings.developerMode),
      dismissedUpdateVersion: state.updater.dismissedVersion,
      updatedAt: [
        state.settings.updatedAt,
        state.updater.updatedAt,
        state.terminal.localUpdatedAt
      ].sort((left, right) => right.localeCompare(left))[0]
    };
  }

  /**
   * 지운 호스트에 대해 이 기기에서 골라 둔 설정(RDP 모니터·공유 폴더)을 버린다. 남겨 두면 없는 호스트의 설정이 쌓이고, 같은 id 가 다시
   * 쓰이면(가져오기 등) 엉뚱한 배치가 되살아난다.
   */
  forgetHosts(hostIds: readonly string[]): void {
    const { rdpMonitorsByHostId, rdpDrivesByHostId } = getDesktopStateStorage().read(({ settings }) => settings);
    if (!hostIds.some((id) => id in rdpMonitorsByHostId || id in rdpDrivesByHostId)) {
      return;
    }
    getDesktopStateStorage().updateState(({ settings }) => {
      for (const id of hostIds) {
        delete settings.rdpMonitorsByHostId[id];
        delete settings.rdpDrivesByHostId[id];
      }
    });
  }

  update(input: Partial<AppSettings>): Required<AppSettings> {
    if (isGlobalTerminalThemeId(input.globalTerminalThemeId)) {
      this.account.setTerminalTheme(input.globalTerminalThemeId);
    }
    getDesktopStateStorage().updateState((state) => {
      const hasSftpBrowserColumnWidthsInput = Object.prototype.hasOwnProperty.call(input, 'sftpBrowserColumnWidths');
      const hasSftpConflictPolicyInput = Object.prototype.hasOwnProperty.call(input, 'sftpConflictPolicy');
      const hasSftpPreserveMtimeInput = Object.prototype.hasOwnProperty.call(input, 'sftpPreserveMtime');
      const hasSftpPreservePermissionsInput = Object.prototype.hasOwnProperty.call(input, 'sftpPreservePermissions');
      const hasHomeHostViewModeInput = Object.prototype.hasOwnProperty.call(input, 'homeHostViewMode');

      if (input.theme === 'light' || input.theme === 'dark' || input.theme === 'system') {
        state.settings.theme = input.theme;
        state.settings.updatedAt = nowIso();
      }

      if (input.language === 'ko' || input.language === 'en' || input.language === 'system') {
        state.settings.language = input.language;
        state.settings.updatedAt = nowIso();
      }

      if (input.homeHostViewMode === 'grid' || input.homeHostViewMode === 'list') {
        state.settings.homeHostViewMode = input.homeHostViewMode;
        state.settings.updatedAt = nowIso();
      }

      if (hasSftpBrowserColumnWidthsInput) {
        state.settings.sftpBrowserColumnWidths = normalizeSftpBrowserColumnWidths(
          input.sftpBrowserColumnWidths as Partial<Record<keyof SftpBrowserColumnWidths, unknown>> | null | undefined
        );
        state.settings.updatedAt = nowIso();
      }

      if (
        hasSftpConflictPolicyInput &&
        (input.sftpConflictPolicy === 'ask' ||
          input.sftpConflictPolicy === 'overwrite' ||
          input.sftpConflictPolicy === 'skip' ||
          input.sftpConflictPolicy === 'keepBoth')
      ) {
        state.settings.sftpConflictPolicy = input.sftpConflictPolicy;
        state.settings.updatedAt = nowIso();
      }

      if (hasSftpPreserveMtimeInput && typeof input.sftpPreserveMtime === 'boolean') {
        state.settings.sftpPreserveMtime = input.sftpPreserveMtime;
        state.settings.updatedAt = nowIso();
      }

      if (hasSftpPreservePermissionsInput && typeof input.sftpPreservePermissions === 'boolean') {
        state.settings.sftpPreservePermissions = input.sftpPreservePermissions;
        state.settings.updatedAt = nowIso();
      }

      if (typeof input.editorMaxFileSizeMB === 'number' && Number.isFinite(input.editorMaxFileSizeMB)) {
        state.settings.editorMaxFileSizeMB = clampEditorMaxFileSizeMB(input.editorMaxFileSizeMB);
        state.settings.updatedAt = nowIso();
      }

      if (
        typeof input.sessionReplayRetentionCount === 'number' &&
        Number.isFinite(input.sessionReplayRetentionCount)
      ) {
        state.settings.sessionReplayRetentionCount = clampSessionReplayRetentionCount(
          input.sessionReplayRetentionCount,
        );
        state.settings.updatedAt = nowIso();
      }

      if (typeof input.commandNotificationsEnabled === 'boolean') {
        state.settings.commandNotificationsEnabled = input.commandNotificationsEnabled;
        state.settings.updatedAt = nowIso();
      }

      if (
        typeof input.commandNotificationThresholdSeconds === 'number' &&
        Number.isFinite(input.commandNotificationThresholdSeconds)
      ) {
        state.settings.commandNotificationThresholdSeconds = clampCommandNotificationThresholdSeconds(
          input.commandNotificationThresholdSeconds,
        );
        state.settings.updatedAt = nowIso();
      }

      if (typeof input.commandNotificationOnlyWhenUnfocused === 'boolean') {
        state.settings.commandNotificationOnlyWhenUnfocused = input.commandNotificationOnlyWhenUnfocused;
        state.settings.updatedAt = nowIso();
      }

      if (typeof input.commandNotificationOnFailure === 'boolean') {
        state.settings.commandNotificationOnFailure = input.commandNotificationOnFailure;
        state.settings.updatedAt = nowIso();
      }

      if (typeof input.commandNotificationSound === 'boolean') {
        state.settings.commandNotificationSound = input.commandNotificationSound;
        state.settings.updatedAt = nowIso();
      }

      if (typeof input.hostMetricsEnabled === 'boolean') {
        state.settings.hostMetricsEnabled = input.hostMetricsEnabled;
        state.settings.updatedAt = nowIso();
      }

      if (typeof input.autoReconnectEnabled === 'boolean') {
        state.settings.autoReconnectEnabled = input.autoReconnectEnabled;
        state.settings.updatedAt = nowIso();
      }

      if (
        typeof input.autoReconnectMaxAttempts === 'number' &&
        Number.isFinite(input.autoReconnectMaxAttempts)
      ) {
        state.settings.autoReconnectMaxAttempts = clampAutoReconnectMaxAttempts(
          input.autoReconnectMaxAttempts,
        );
        state.settings.updatedAt = nowIso();
      }

      if (
        typeof input.autoReconnectBaseDelayMs === 'number' &&
        Number.isFinite(input.autoReconnectBaseDelayMs)
      ) {
        state.settings.autoReconnectBaseDelayMs = clampAutoReconnectDelayMs(
          input.autoReconnectBaseDelayMs,
        );
        state.settings.updatedAt = nowIso();
      }

      if (
        typeof input.autoReconnectMaxDelayMs === 'number' &&
        Number.isFinite(input.autoReconnectMaxDelayMs)
      ) {
        state.settings.autoReconnectMaxDelayMs = clampAutoReconnectDelayMs(
          input.autoReconnectMaxDelayMs,
        );
        state.settings.updatedAt = nowIso();
      }

      if (typeof input.tmuxPrefixKey === 'string' && input.tmuxPrefixKey.trim()) {
        state.settings.tmuxPrefixKey = input.tmuxPrefixKey.trim();
        state.settings.updatedAt = nowIso();
      }

      if (typeof input.subshellReinjectEnabled === 'boolean') {
        state.settings.subshellReinjectEnabled = input.subshellReinjectEnabled;
        state.settings.updatedAt = nowIso();
      }

      if (Array.isArray(input.subshellReinjectPatterns)) {
        state.settings.subshellReinjectPatterns = input.subshellReinjectPatterns.filter((pattern) => typeof pattern === 'string');
        state.settings.updatedAt = nowIso();
      }

      // AI 설정. providerId enum / baseUrl 정규화 / temperature clamp 로 하위필드별 검증한다.
      // API 키는 여기 오지 않는다(SecretStore 전용). 부분 병합이므로 현재값을 기준으로 덮어쓴다.
      if (Object.prototype.hasOwnProperty.call(input, 'ai') && input.ai && typeof input.ai === 'object') {
        const incoming = input.ai as Partial<AiSettings>;
        const next: AiSettings = { ...(state.settings.ai ?? DEFAULT_AI_SETTINGS) };
        if (typeof incoming.enabled === 'boolean') {
          next.enabled = incoming.enabled;
        }
        if (
          incoming.providerId === 'openai-compat' ||
          incoming.providerId === 'anthropic' ||
          incoming.providerId === 'codex'
        ) {
          next.providerId = incoming.providerId;
        }
        if (Object.prototype.hasOwnProperty.call(incoming, 'baseUrl')) {
          next.baseUrl = normalizeAiBaseUrl(
            typeof incoming.baseUrl === 'string' ? incoming.baseUrl : undefined
          );
        }
        if (typeof incoming.model === 'string') {
          next.model = incoming.model.trim();
        }
        if (Object.prototype.hasOwnProperty.call(incoming, 'temperature')) {
          next.temperature =
            typeof incoming.temperature === 'number'
              ? clampAiTemperature(incoming.temperature)
              : undefined;
        }
        if (Object.prototype.hasOwnProperty.call(incoming, 'contextTokens')) {
          next.contextTokens =
            normalizeAiTokenLimit(incoming.contextTokens) ?? DEFAULT_AI_SETTINGS.contextTokens;
        }
        state.settings.ai = next;
        state.settings.updatedAt = nowIso();
      }

      // **`null` 과 생략을 가른다.** null 은 "전역을 따른다"(로컬 전용 팔레트 해제)이고
      // 생략은 "건드리지 않는다" 다. truthy 검사로 묶으면 해제를 표현할 길이 없다.
      if (input.localTerminalThemeId !== undefined) {
        state.terminal.localThemeId = input.localTerminalThemeId;
        state.terminal.localUpdatedAt = nowIso();
      }

      if (input.terminalFontFamily) {
        state.terminal.fontFamily = normalizeTerminalFontFamilyForPlatform(input.terminalFontFamily);
        state.terminal.localUpdatedAt = nowIso();
      }

      if (typeof input.terminalFontSize === 'number' && Number.isFinite(input.terminalFontSize)) {
        state.terminal.fontSize = clampInteger(input.terminalFontSize, 11, 18);
        state.terminal.localUpdatedAt = nowIso();
      }

      if (typeof input.terminalScrollbackLines === 'number' && Number.isFinite(input.terminalScrollbackLines)) {
        state.terminal.scrollbackLines = clampInteger(input.terminalScrollbackLines, 1000, 25000);
        state.terminal.localUpdatedAt = nowIso();
      }

      if (typeof input.terminalLineHeight === 'number' && Number.isFinite(input.terminalLineHeight)) {
        state.terminal.lineHeight = clampNumber(input.terminalLineHeight, 1, 2);
        state.terminal.localUpdatedAt = nowIso();
      }

      if (typeof input.terminalLetterSpacing === 'number' && Number.isFinite(input.terminalLetterSpacing)) {
        state.terminal.letterSpacing = clampInteger(input.terminalLetterSpacing, 0, 2);
        state.terminal.localUpdatedAt = nowIso();
      }

      if (typeof input.terminalMinimumContrastRatio === 'number' && Number.isFinite(input.terminalMinimumContrastRatio)) {
        state.terminal.minimumContrastRatio = clampNumber(input.terminalMinimumContrastRatio, 1, 21);
        state.terminal.localUpdatedAt = nowIso();
      }

      if (typeof input.terminalAltIsMeta === 'boolean') {
        state.terminal.altIsMeta = input.terminalAltIsMeta;
        state.terminal.localUpdatedAt = nowIso();
      }

      if (typeof input.terminalWebglEnabled === 'boolean') {
        state.terminal.webglEnabled = input.terminalWebglEnabled;
        state.terminal.localUpdatedAt = nowIso();
      }

      if (typeof input.terminalAutocompleteEnabled === 'boolean') {
        state.terminal.autocompleteEnabled = input.terminalAutocompleteEnabled;
        state.terminal.localUpdatedAt = nowIso();
      }

      if (Object.prototype.hasOwnProperty.call(input, 'serverUrlOverride')) {
        const nextValue =
          typeof input.serverUrlOverride === 'string' && input.serverUrlOverride.trim() ? input.serverUrlOverride.trim() : null;
        if (nextValue) {
          const validationMessage = getServerUrlValidationMessage(nextValue);
          if (validationMessage) {
            throw new Error(validationMessage);
          }
        }
        state.settings.serverUrlOverride = nextValue ? normalizeServerUrl(nextValue) : null;
        state.settings.updatedAt = nowIso();
      }

      // 기기 로컬 전용이라 updatedAt 을 움직여도 동기화로 나가지 않는다(settings 는 동기화
      // 대상이 아니다). 빈 값은 null 로 — 코어가 기본값 `dolgate-<기기이름>` 으로 되돌린다.
      if (Object.prototype.hasOwnProperty.call(input, 'tailnetHostname')) {
        const nextHostname =
          typeof input.tailnetHostname === 'string' && input.tailnetHostname.trim()
            ? input.tailnetHostname.trim()
            : null;
        state.settings.tailnetHostname = nextHostname;
        state.settings.updatedAt = nowIso();
      }

      // RDP 호스트별 모니터 선택. tailnetHostname 과 같이 기기 로컬 전용이라 동기화로 나가지
      // 않는다. 선택이 빈 배열이면 항목째로 지운다 — "고른 것 없음"이 두 모양으로 저장되면
      // 접속 경로에서 판단이 갈린다.
      if (Object.prototype.hasOwnProperty.call(input, 'rdpMonitorsByHostId')) {
        const next: Record<string, RdpMonitorSelection[]> = {};
        for (const [hostId, monitors] of Object.entries(input.rdpMonitorsByHostId ?? {})) {
          if (hostId.trim() && Array.isArray(monitors) && monitors.length > 0) {
            next[hostId] = monitors;
          }
        }
        state.settings.rdpMonitorsByHostId = next;
        state.settings.updatedAt = nowIso();
      }

      // RDP 호스트별 공유 폴더. 같은 이유로 기기 로컬 전용이다.
      //
      // **모니터와 달리 빈 목록도 항목으로 남긴다.** 여기서 지우면 호스트 레코드에 남아 있는 옛
      // 값이 다시 보이게 된다(resolveHostDrives 의 폴백) — 이 기기에서 공유를 끈 것이 다음
      // 실행에 되살아난다.
      if (Object.prototype.hasOwnProperty.call(input, 'rdpDrivesByHostId')) {
        const next: Record<string, RdpDriveShare[]> = {};
        for (const [hostId, drives] of Object.entries(input.rdpDrivesByHostId ?? {})) {
          if (hostId.trim() && Array.isArray(drives)) {
            next[hostId] = drives.filter((drive) => drive?.path?.trim());
          }
        }
        state.settings.rdpDrivesByHostId = next;
        state.settings.updatedAt = nowIso();
      }

      // 개발자 모드 — 기기 로컬 전용. 고르면 그 값을 적어 두고, 그 뒤로는 빌드 기본값을 따르지 않는다.
      if (typeof input.developerMode === 'boolean') {
        state.settings.developerMode = input.developerMode;
        state.settings.updatedAt = nowIso();
      }

      if (Object.prototype.hasOwnProperty.call(input, 'dismissedUpdateVersion')) {
        state.updater.dismissedVersion = input.dismissedUpdateVersion ?? null;
        state.updater.updatedAt = nowIso();
      }
    });
    return this.get();
  }
}
