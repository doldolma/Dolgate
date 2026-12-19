import type { SliceDeps } from "../services/context";
import type { SettingsSlice } from "../types";
import {
  formatCommandNotification,
  shouldNotifyCommandFinished,
} from "../../lib/command-notification";
import {
  AWS_SFTP_DEFAULT_PORT,
  DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS,
  getAwsEc2SftpDisabledMessage,
  getAwsEc2HostSshPort,
  getParentGroupPath,
  isAwsEc2HostRecord,
  isAwsEcsHostRecord,
  isLinkedDnsOverrideRecord,
  isSshHostDraft,
  isGroupWithinPath,
  isSshHostRecord,
  isWarpgateSshHostRecord,
  normalizeGroupPath,
  stripRemovedGroupSegment,
  mergeContainerLogLines,
  normalizeRemoteInvokeErrorMessage,
  normalizeErrorMessage,
  isAwsSsoAuthenticationErrorMessage,
  arePortForwardRuntimeRecordsEqual,
  areEcsTunnelTabStatesEqual,
  areContainerTunnelTabStatesEqual,
  normalizeContainerTunnelTabStateForPersistence,
  normalizeHomeSectionInput,
  detectRendererPlatform,
  resolveRendererDefaultTerminalFontFamily,
  defaultSettings,
  createEmptyPane,
  isPendingSessionInteractiveAuth,
  isPendingSftpInteractiveAuth,
  isPendingContainersInteractiveAuth,
  isPendingPortForwardInteractiveAuth,
  resolveSftpPaneIdByEndpoint,
  resolveContainersHostIdByEndpoint,
  createContainerConnectionProgress,
  buildSftpHostPickerPane,
  defaultSftpState,
  sortHosts,
  toHostDraft,
  findSshHostMissingUsername,
  getDuplicateHostBaseLabel,
  buildDuplicateHostLabel,
  normalizeTagValue,
  matchesSelectedTags,
  hasProvidedSecrets,
  sortGroups,
  sortPortForwards,
  sortDnsOverrides,
  sortKnownHosts,
  sortLogs,
  sortKeychainEntries,
  asSessionTabId,
  asWorkspaceTabId,
  buildContainersEndpointId,
  buildContainersTabTitle,
  DEFAULT_CONTAINER_LOGS_TAIL_WINDOW,
  CONTAINER_LOGS_TAIL_INCREMENT,
  MAX_CONTAINER_LOGS_TAIL_WINDOW,
  MAX_CONTAINER_METRICS_SAMPLES,
  ECS_UTILIZATION_HISTORY_WINDOW_MS,
  classifyContainerLogsErrorMessage,
  trimContainerMetricsSamples,
  createEmptyContainersTabState,
  clearEcsServiceUtilization,
  mergeEcsClusterUtilizationSnapshot,
  createEcsUtilizationHistoryState,
  mergeMetricHistory,
  mergeEcsUtilizationHistoryState,
  upsertContainersTab,
  resolveNextContainerHostId,
  createWorkspaceLeaf,
  directionAxis,
  createWorkspaceSplit,
  listWorkspaceSessionIds,
  countWorkspaceSessions,
  findFirstWorkspaceSessionId,
  insertSessionIntoWorkspaceLayout,
  removeSessionFromWorkspaceLayout,
  moveSessionWithinWorkspaceLayout,
  updateWorkspaceSplitRatio,
  buildSessionTitle,
  PENDING_SESSION_PREFIX,
  createPendingSessionId,
  isPendingSessionId,
  createConnectionProgress,
  createInactiveSessionShareState,
  normalizeSessionShareState,
  setSessionShareState,
  clearSessionShareChatNotifications,
  appendSessionShareChatNotification,
  dismissSessionShareChatNotification,
  createPendingSessionTab,
  findPendingConnectionAttempt,
  findPendingConnectionAttemptByHost,
  isPendingEcsShellAttempt,
  normalizeEcsExecShellPermissionMessage,
  replaceSessionIdInLayout,
  replaceSessionReferencesInState,
  removeSessionFromState,
  activateSessionContextInState,
  buildWorkspaceTitle,
  resolveNextVisibleTab,
  resolveAdjacentTarget,
  dynamicTabMatches,
  findContainersTab,
  parentPath,
  resolveCurrentGroupPathAfterGroupRemoval,
  resolveCredentialRetryKind,
  shouldPromptAwsSftpConfigRetry,
  resolveHostKeyCheckProgress,
  resolveAwaitingHostTrustProgress,
  resolveConnectingProgress,
  resolveLocalStartingProgress,
  resolveWaitingShellProgress,
  resolveLocalWaitingShellProgress,
  resolveCredentialRetryProgress,
  resolveErrorProgress,
  normalizeInteractiveText,
  parseWarpgateApprovalUrl,
  parseWarpgateAuthCode,
  isWarpgateCompletionPrompt,
  isWarpgateCodePrompt,
  shouldTreatAsWarpgate,
  resolveInteractiveAuthUiState,
  buildInteractiveBrowserChallengeKey,
  upsertTransferJob,
  upsertForwardRuntime,
  basenameFromPath,
  resolveSftpVisibleEntryPaths,
  resolveNextSftpSelection,
  resolveTransferItemsFromPane,
  isBrowsableSftpPane,
  pushHistory,
  getPane,
  updatePaneState,
  toTrustInput,
} from "../utils";
import { createBootstrapSyncServices } from "../services/bootstrap-sync";

export function createSettingsSlice(deps: SliceDeps): SettingsSlice {
  const { api, set, get } = deps;
  const services = createBootstrapSyncServices(deps);

  const {
    syncOperationalData,
    refreshHostAndKeychainState,
  } = services;

  return {
    settings: defaultSettings,
    activityLogs: [],
    keychainEntries: [],
    loadSettings: async () => {
            const settings = await api.settings.get();
            set({ settings });
          },
    updateSettings: async (input) => {
            const settings = await api.settings.update(input);
            set({ settings });
            if (input.globalTerminalThemeId) {
              void api.sync.pushDirty();
            }
          },
    notifyCommandFinished: (info, context) => {
            const settings = get().settings;
            if (
              !shouldNotifyCommandFinished(settings, {
                ...info,
                visibleToUser: context.visibleToUser,
              })
            ) {
              return;
            }
            const content = formatCommandNotification({
              hostLabel: context.hostLabel,
              command: info.command,
              exitCode: info.exitCode,
              durationMs: info.durationMs,
            });
            void api.notifications.commandFinished({
              ...content,
              silent: !settings.commandNotificationSound,
            });
          },
    clearLogs: async () => {
            await api.logs.clear();
            set({ activityLogs: [] });
          },
    // 여러 개는 한 번에 지운다 — 하나씩 지우면 지울 때마다 메인 왕복·목록 새로 읽기가 돌고, 그러다 화면이 죽으면 반쯤 남는다.
    removeKeychainSecrets: async (secretRefs) => {
            if (secretRefs.length === 0) {
              return;
            }
            await api.keychain.remove(secretRefs);
            await refreshHostAndKeychainState(set);
          },
    updateKeychainSecret: async (secretRef, secrets, label) => {
            await api.keychain.update({ secretRef, secrets, label });
            await syncOperationalData(set);
          },
    cloneKeychainSecretForHost: async (hostId, sourceSecretRef, secrets, label) => {
            await api.keychain.cloneForHost({
              hostId,
              sourceSecretRef,
              secrets,
              label,
            });
            await refreshHostAndKeychainState(set);
          },
    generateSshKey: async (input) => {
            const result = await api.sshKeys.generate(input);
            await refreshHostAndKeychainState(set);
            return result;
          },
    copySshPublicKey: async (secretRef) => {
            await api.sshKeys.copyPublicKey(secretRef);
          },
    installSshPublicKey: async (input) => {
            const result = await api.sshKeys.install(input);
            await refreshHostAndKeychainState(set);
            return result;
          },
    // 설정 화면의 리플레이 보관 용량 표시용. 컴포넌트는 desktopApi 를 직접 못 쓰므로 스토어로 노출.
    loadSessionReplayStorageUsage: () => api.sessionReplays.storageUsage(),
    // AI 설정 패널용 IPC 액션. 컴포넌트는 desktopApi 를 직접 못 쓰므로 스토어를 통해 노출한다.
    testAiConnection: (input) => api.ai.testConnection(input),
    setAiApiKey: (providerId, key) => api.ai.setApiKey(providerId, key),
    clearAiApiKey: (providerId) => api.ai.clearApiKey(providerId),
    getAiApiKeyStatus: (providerId) => api.ai.apiKeyStatus(providerId),
    getAiSearchKeyStatus: (backend) => api.ai.searchKeyStatus(backend),
    setAiSearchKey: (backend, key) => api.ai.setSearchKey(backend, key),
    clearAiSearchKey: (backend) => api.ai.clearSearchKey(backend),
    codexLoginStart: () => api.ai.codexLoginStart(),
    getCodexAuthStatus: () => api.ai.codexAuthStatus(),
    codexLogout: () => api.ai.codexLogout(),
    getCodexUsage: () => api.ai.codexUsage(),
    listCodexModels: () => api.ai.codexModels(),
    listAnthropicModels: () => api.ai.anthropicModels(),
    getPersonalHistoryState: () => api.personalHistory.getState(),
    setPersonalHistoryEnabled: (enabled) => api.personalHistory.setEnabled(enabled),
    setPersonalHistoryDeviceExcluded: (deviceId, excluded) => api.personalHistory.setDeviceExcluded(deviceId, excluded),
    subscribePersonalHistoryChanged: (listener) => api.personalHistory.onChanged(listener),
    openExternalUrl: (url) => api.shell.openExternal(url)
  };

}
