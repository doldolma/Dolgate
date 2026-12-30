import { webUtils, type IpcRenderer } from "electron";
import type { DesktopApi } from "@shared";
import { ipcChannels } from "../../common/ipc-channels";
import { invokeVaultList } from "./vault-list";
import {
  subscribeActivityLogsChanged,
  subscribePersonalHistoryChanged,
  subscribeTailnetStatus,
  subscribeCloseActiveTab,
  subscribeTabCommand,
  subscribePortForwardEvent,
  subscribeSystemResume,
  subscribeUpdateEvent,
  subscribeWindowState,
  subscribeZoomChanged,
} from "../events/state";

export function buildShellBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["shell"] {
  return {
    pickPrivateKey: () => ipcRenderer.invoke(ipcChannels.shell.pickPrivateKey),
    pickSshCertificate: () =>
      ipcRenderer.invoke(ipcChannels.shell.pickSshCertificate),
    pickOpenSshConfig: () =>
      ipcRenderer.invoke(ipcChannels.shell.pickOpenSshConfig),
    pickXshellSessionFolder: () =>
      ipcRenderer.invoke(ipcChannels.shell.pickXshellSessionFolder),
    openExternal: (url: string) =>
      ipcRenderer.invoke(ipcChannels.shell.openExternal, url),
  };
}

export function buildWindowBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["window"] {
  return {
    getState: () => ipcRenderer.invoke(ipcChannels.window.getState),
    openNew: () => ipcRenderer.invoke(ipcChannels.window.openNew),
    openHost: (hostId: string) =>
      ipcRenderer.invoke(ipcChannels.window.openHost, hostId),
    consumeLaunchIntent: () =>
      ipcRenderer.invoke(ipcChannels.window.consumeLaunchIntent),
    minimize: () => ipcRenderer.invoke(ipcChannels.window.minimize),
    maximize: () => ipcRenderer.invoke(ipcChannels.window.maximize),
    restore: () => ipcRenderer.invoke(ipcChannels.window.restore),
    toggleFullScreen: () =>
      ipcRenderer.invoke(ipcChannels.window.toggleFullScreen),
    close: () => ipcRenderer.invoke(ipcChannels.window.close),
    onStateChanged: (listener) => subscribeWindowState(listener),
    onCloseActiveTab: (listener) => subscribeCloseActiveTab(listener),
    onTabCommand: (listener) => subscribeTabCommand(listener),
    onZoomChanged: (listener) => subscribeZoomChanged(listener),
  };
}

export function buildTabsBridge(ipcRenderer: IpcRenderer): DesktopApi["tabs"] {
  return {
    list: () => ipcRenderer.invoke(ipcChannels.tabs.list),
  };
}

export function buildSystemBridge(
  _ipcRenderer: IpcRenderer,
): DesktopApi["system"] {
  return {
    onResume: (listener) => subscribeSystemResume(listener),
  };
}

export function buildUpdaterBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["updater"] {
  return {
    getState: () => ipcRenderer.invoke(ipcChannels.updater.getState),
    check: () => ipcRenderer.invoke(ipcChannels.updater.check),
    download: () => ipcRenderer.invoke(ipcChannels.updater.download),
    installAndRestart: () =>
      ipcRenderer.invoke(ipcChannels.updater.installAndRestart),
    dismissAvailable: (version: string) =>
      ipcRenderer.invoke(ipcChannels.updater.dismissAvailable, version),
    onEvent: (listener) => subscribeUpdateEvent(listener),
  };
}

export function buildSettingsBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["settings"] {
  return {
    onMcpChanged: (fn) => {
      const receive = () => fn();
      ipcRenderer.on(ipcChannels.settings.mcpChanged, receive);
      return () => {
        ipcRenderer.removeListener(ipcChannels.settings.mcpChanged, receive);
      };
    },
    mcpJobs: (action) => ipcRenderer.invoke(ipcChannels.settings.mcpJobs, action),
    mcpSummary: () => ipcRenderer.invoke(ipcChannels.settings.mcpSummary),
    onMcpOpenConnection: (fn) => {
      const receive = (_event: unknown, request: unknown) => {
        const value = request as { requestId?: unknown; hostId?: unknown } | null;
        if (typeof value?.requestId === "string" && typeof value.hostId === "string")
          fn({ requestId: value.requestId, hostId: value.hostId });
      };
      ipcRenderer.on(ipcChannels.settings.mcpOpenConnection, receive);
      return () => {
        ipcRenderer.removeListener(ipcChannels.settings.mcpOpenConnection, receive);
      };
    },
    onMcpConnectionsWaiting: (fn) => {
      const receive = () => fn();
      ipcRenderer.on(ipcChannels.settings.mcpConnectionsWaiting, receive);
      return () => {
        ipcRenderer.removeListener(ipcChannels.settings.mcpConnectionsWaiting, receive);
      };
    },
    onMcpCancelConnection: (fn) => {
      const receive = (_event: unknown, requestId: unknown) => {
        if (typeof requestId === "string") fn(requestId);
      };
      ipcRenderer.on(ipcChannels.settings.mcpCancelConnection, receive);
      return () => {
        ipcRenderer.removeListener(ipcChannels.settings.mcpCancelConnection, receive);
      };
    },
    onMcpAgentScreen: (fn) => {
      const receive = (_event: unknown, change: Parameters<typeof fn>[0]) => fn(change);
      ipcRenderer.on(ipcChannels.settings.mcpAgentScreen, receive);
      return () => {
        ipcRenderer.removeListener(ipcChannels.settings.mcpAgentScreen, receive);
      };
    },
    mcpPendingConnections: () =>
      ipcRenderer.invoke(ipcChannels.settings.mcpPendingConnections),
    mcpConnectionState: (state) =>
      ipcRenderer.send(ipcChannels.settings.mcpConnectionState, state),
    mcpConnectionEnded: (ended) =>
      ipcRenderer.send(ipcChannels.settings.mcpConnectionEnded, ended),
    onMcpStartPortForward: (fn) => {
      const receive = (_event: unknown, ruleId: unknown) => {
        if (typeof ruleId === "string") fn(ruleId);
      };
      ipcRenderer.on(ipcChannels.settings.mcpStartPortForward, receive);
      return () => {
        ipcRenderer.removeListener(ipcChannels.settings.mcpStartPortForward, receive);
      };
    },
    mcpPortForwardFailed: (failed) =>
      ipcRenderer.send(ipcChannels.settings.mcpPortForwardFailed, failed),
    mcpRequestCurrent: () =>
      ipcRenderer.invoke(ipcChannels.settings.mcpRequestCurrent),
    mcpRequestAnswer: (id, answer) =>
      ipcRenderer.invoke(ipcChannels.settings.mcpRequestAnswer, id, answer),
    mcpHostRules: () => ipcRenderer.invoke(ipcChannels.settings.mcpHostRules),
    mcpSetHostRule: (input) => ipcRenderer.invoke(ipcChannels.settings.mcpSetHostRule, input),
    mcpConfirmAnswer: (id, decision) =>
      ipcRenderer.invoke(ipcChannels.settings.mcpConfirmAnswer, id, decision),
    onMcpRequestChanged: (fn) => {
      const receive = () => fn();
      ipcRenderer.on(ipcChannels.settings.mcpRequestChanged, receive);
      return () => {
        ipcRenderer.removeListener(ipcChannels.settings.mcpRequestChanged, receive);
      };
    },
    mcpRequestFit: (height) =>
      ipcRenderer.send(ipcChannels.settings.mcpRequestFit, height),
    mcpSaveConfig: (format) =>
      ipcRenderer.invoke(ipcChannels.settings.mcpSaveConfig, format),
    mcp: (action) => ipcRenderer.invoke(ipcChannels.settings.mcp, action),
    get: () => ipcRenderer.invoke(ipcChannels.settings.get),
    update: (input) => ipcRenderer.invoke(ipcChannels.settings.update, input),
  };
}

export function buildPortForwardsBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["portForwards"] {
  return {
    list: () => ipcRenderer.invoke(ipcChannels.portForwards.list),
    create: (draft) =>
      ipcRenderer.invoke(ipcChannels.portForwards.create, draft),
    update: (id: string, draft, opened) =>
      ipcRenderer.invoke(ipcChannels.portForwards.update, id, draft, opened),
    remove: (id: string) =>
      ipcRenderer.invoke(ipcChannels.portForwards.remove, id),
    start: (ruleId, attempt) =>
      ipcRenderer.invoke(ipcChannels.portForwards.start, ruleId, attempt),
    stop: (ruleId: string) =>
      ipcRenderer.invoke(ipcChannels.portForwards.stop, ruleId),
    onEvent: (listener) => subscribePortForwardEvent(listener),
  };
}

/** 볼트 인자는 줄 때만 넘긴다 — 개인으로 만드는 옛 호출의 모양을 바꾸지 않는다. */
function optionalVault(vaultId: string | undefined): [string] | [] {
  return vaultId === undefined ? [] : [vaultId];
}

export function buildDnsOverridesBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["dnsOverrides"] {
  return {
    list: () => ipcRenderer.invoke(ipcChannels.dnsOverrides.list),
    // 볼트를 주지 않으면 지금과 같은 호출이다(개인).
    create: (draft, vaultId) =>
      ipcRenderer.invoke(ipcChannels.dnsOverrides.create, draft, ...optionalVault(vaultId)),
    update: (id: string, draft, opened) =>
      ipcRenderer.invoke(ipcChannels.dnsOverrides.update, id, draft, opened),
    setStaticActive: (id: string, active: boolean) =>
      ipcRenderer.invoke(ipcChannels.dnsOverrides.setStaticActive, id, active),
    remove: (id: string) =>
      ipcRenderer.invoke(ipcChannels.dnsOverrides.remove, id),
  };
}

export function buildSnippetsBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["snippets"] {
  return {
    list: () => ipcRenderer.invoke(ipcChannels.snippets.list),
    create: (draft, vaultId) =>
      ipcRenderer.invoke(ipcChannels.snippets.create, draft, ...optionalVault(vaultId)),
    update: (id: string, draft, opened) =>
      ipcRenderer.invoke(ipcChannels.snippets.update, id, draft, opened),
    remove: (id: string) => ipcRenderer.invoke(ipcChannels.snippets.remove, id),
  };
}

export function buildSavedWorkspacesBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["savedWorkspaces"] {
  return {
    list: () => ipcRenderer.invoke(ipcChannels.savedWorkspaces.list),
    create: (draft, vaultId) =>
      ipcRenderer.invoke(ipcChannels.savedWorkspaces.create, draft, ...optionalVault(vaultId)),
    rename: (id: string, name: string) =>
      ipcRenderer.invoke(ipcChannels.savedWorkspaces.rename, id, name),
    moveToGroup: (id: string, groupName: string | null) =>
      ipcRenderer.invoke(ipcChannels.savedWorkspaces.moveToGroup, id, groupName),
    setFavorite: (id: string, favorite: boolean) =>
      ipcRenderer.invoke(ipcChannels.savedWorkspaces.setFavorite, id, favorite),
    touchOpened: (id: string) =>
      ipcRenderer.invoke(ipcChannels.savedWorkspaces.touchOpened, id),
    remove: (id: string) =>
      ipcRenderer.invoke(ipcChannels.savedWorkspaces.remove, id),
  };
}

export function buildNotificationsBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["notifications"] {
  return {
    commandFinished: (payload) =>
      ipcRenderer.invoke(ipcChannels.notifications.commandFinished, payload),
  };
}

export function buildTailnetBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["tailnet"] {
  return {
    list: (vaultId) => invokeVaultList(ipcRenderer, ipcChannels.tailnet.list, vaultId),
    save: (input) => ipcRenderer.invoke(ipcChannels.tailnet.save, input),
    remove: (id: string) => ipcRenderer.invoke(ipcChannels.tailnet.remove, id),
    test: (config) => ipcRenderer.invoke(ipcChannels.tailnet.test, config),
    forget: (id: string) => ipcRenderer.invoke(ipcChannels.tailnet.forget, id),
    disconnect: (id: string) =>
      ipcRenderer.invoke(ipcChannels.tailnet.disconnect, id),
    cancel: (id: string) => ipcRenderer.invoke(ipcChannels.tailnet.cancel, id),
    snapshot: () => ipcRenderer.invoke(ipcChannels.tailnet.snapshot),
    onStatus: (listener) => subscribeTailnetStatus(listener),
  };
}

export function buildKnownHostsBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["knownHosts"] {
  return {
    list: (vaultId) => invokeVaultList(ipcRenderer, ipcChannels.knownHosts.list, vaultId),
    probeHost: (input) =>
      ipcRenderer.invoke(ipcChannels.knownHosts.probeHost, input),
    trust: (input) => ipcRenderer.invoke(ipcChannels.knownHosts.trust, input),
    replace: (input) =>
      ipcRenderer.invoke(ipcChannels.knownHosts.replace, input),
    remove: (id: string) => ipcRenderer.invoke(ipcChannels.knownHosts.remove, id),
  };
}

export function buildLogsBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["logs"] {
  return {
    list: () => ipcRenderer.invoke(ipcChannels.logs.list),
    clear: () => ipcRenderer.invoke(ipcChannels.logs.clear),
    exportCsv: (input) => ipcRenderer.invoke(ipcChannels.logs.exportCsv, input),
    onChanged: (listener) => subscribeActivityLogsChanged(listener),
  };
}

export function buildPersonalHistoryBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["personalHistory"] {
  return {
    getState: () => ipcRenderer.invoke(ipcChannels.personalHistory.getState),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke(ipcChannels.personalHistory.setEnabled, enabled),
    setDeviceExcluded: (deviceId: string, excluded: boolean) =>
      ipcRenderer.invoke(ipcChannels.personalHistory.setDeviceExcluded, deviceId, excluded),
    onChanged: (listener) => subscribePersonalHistoryChanged(listener),
  };
}

export function buildSessionReplaysBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["sessionReplays"] {
  return {
    open: (recordingId: string, teamId?: string | null) =>
      ipcRenderer.invoke(ipcChannels.sessionReplays.open, recordingId, teamId ?? null),
    load: (recordingId: string, teamId?: string | null) =>
      ipcRenderer.invoke(ipcChannels.sessionReplays.load, recordingId, teamId ?? null),
    readSegment: (recordingId: string, segmentIndex: number, teamId?: string | null) =>
      ipcRenderer.invoke(
        ipcChannels.sessionReplays.readSegment,
        recordingId,
        segmentIndex,
        teamId ?? null,
      ),
    readSnapshot: (recordingId: string, segmentIndex: number, teamId: string) =>
      ipcRenderer.invoke(
        ipcChannels.sessionReplays.readSnapshot,
        recordingId,
        segmentIndex,
        teamId,
      ),
    storageUsage: () =>
      ipcRenderer.invoke(ipcChannels.sessionReplays.storageUsage),
  };
}

export function buildKeychainBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["keychain"] {
  return {
    list: (vaultId) => invokeVaultList(ipcRenderer, ipcChannels.keychain.list, vaultId),
    load: (secretRef: string) =>
      ipcRenderer.invoke(ipcChannels.keychain.load, secretRef),
    copyPassword: (secretRef: string) =>
      ipcRenderer.invoke(ipcChannels.keychain.copyPassword, secretRef),
    remove: (secretRefs: string[]) =>
      ipcRenderer.invoke(ipcChannels.keychain.remove, secretRefs),
    update: (input) => ipcRenderer.invoke(ipcChannels.keychain.update, input),
    cloneForHost: (input) =>
      ipcRenderer.invoke(ipcChannels.keychain.cloneForHost, input),
  };
}

export function buildSshKeysBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["sshKeys"] {
  return {
    generate: (input) => ipcRenderer.invoke(ipcChannels.sshKeys.generate, input),
    copyPublicKey: (secretRef: string) =>
      ipcRenderer.invoke(ipcChannels.sshKeys.copyPublicKey, secretRef),
    install: (input) => ipcRenderer.invoke(ipcChannels.sshKeys.install, input),
  };
}

export function buildFilesBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["files"] {
  return {
    getHomeDirectory: () =>
      ipcRenderer.invoke(ipcChannels.files.getHomeDirectory),
    getDownloadsDirectory: () =>
      ipcRenderer.invoke(ipcChannels.files.getDownloadsDirectory),
    getPathForDroppedFile: (file: File) => {
      try {
        const filePath = webUtils.getPathForFile(file);
        return filePath || null;
      } catch {
        return null;
      }
    },
    listRoots: () => ipcRenderer.invoke(ipcChannels.files.listRoots),
    getParentPath: (targetPath: string) =>
      ipcRenderer.invoke(ipcChannels.files.getParentPath, targetPath),
    list: (path: string) => ipcRenderer.invoke(ipcChannels.files.list, path),
    mkdir: (path: string, name: string) =>
      ipcRenderer.invoke(ipcChannels.files.mkdir, path, name),
    rename: (path: string, nextName: string) =>
      ipcRenderer.invoke(ipcChannels.files.rename, path, nextName),
    chmod: (path: string, mode: number) =>
      ipcRenderer.invoke(ipcChannels.files.chmod, path, mode),
    delete: (paths: string[]) =>
      ipcRenderer.invoke(ipcChannels.files.delete, paths),
    saveZmodemDownload: (input: { name: string; bytes: Uint8Array }) =>
      ipcRenderer.invoke(ipcChannels.files.saveZmodemDownload, input),
    reveal: (targetPath: string) =>
      ipcRenderer.invoke(ipcChannels.files.reveal, targetPath),
  };
}
