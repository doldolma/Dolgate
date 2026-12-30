import type { IpcRenderer } from "electron";
import type {
  DesktopApi,
  GroupRemoveMode,
  HostDetectedOs,
  HostDraft,
  HostSecretInput,
  NotesInput,
  TerminalThemeId,
} from "@shared";
import { ipcChannels } from "../../common/ipc-channels";
import { invokeVaultList } from "./vault-list";
import { subscribeWarpgateImportEvent } from "../events/state";

export function buildHostsBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["hosts"] {
  return {
    list: () => ipcRenderer.invoke(ipcChannels.hosts.list),
    create: (draft: HostDraft, secrets?: HostSecretInput, vaultId?: string | null) =>
      ipcRenderer.invoke(ipcChannels.hosts.create, draft, secrets, vaultId),
    update: (id: string, draft: HostDraft, secrets?: HostSecretInput, opened?: HostDraft) =>
      ipcRenderer.invoke(ipcChannels.hosts.update, id, draft, secrets, opened),
    remove: (ids: string[]) => ipcRenderer.invoke(ipcChannels.hosts.remove, ids),
    setFavorite: (id: string, favorite: boolean) =>
      ipcRenderer.invoke(ipcChannels.hosts.setFavorite, id, favorite),
    setLoginUsername: (id: string, username: string) =>
      ipcRenderer.invoke(ipcChannels.hosts.setLoginUsername, id, username),
    setTerminalTheme: (id: string, terminalThemeId: TerminalThemeId | null) =>
      ipcRenderer.invoke(ipcChannels.hosts.setTerminalTheme, id, terminalThemeId),
    setDetectedOs: (id: string, detectedOs: HostDetectedOs | null) =>
      ipcRenderer.invoke(ipcChannels.hosts.setDetectedOs, id, detectedOs),
    saveNotes: (id: string, input: NotesInput) =>
      ipcRenderer.invoke(ipcChannels.hosts.saveNotes, id, input),
  };
}

export function buildGroupsBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["groups"] {
  return {
    list: () => ipcRenderer.invoke(ipcChannels.groups.list),
    // 볼트는 줄 때만 싣는다 — 개인 쓰기는 지금과 같은 인자로 간다.
    create: (name: string, parentPath?: string | null, vaultId?: string | null) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.groups.create, name, parentPath ?? null, vaultId)
        : ipcRenderer.invoke(ipcChannels.groups.create, name, parentPath),
    remove: (path: string, mode: GroupRemoveMode, vaultId?: string | null) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.groups.remove, path, mode, vaultId)
        : ipcRenderer.invoke(ipcChannels.groups.remove, path, mode),
    move: (path: string, targetParentPath: string | null, vaultId?: string | null) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.groups.move, path, targetParentPath, vaultId)
        : ipcRenderer.invoke(ipcChannels.groups.move, path, targetParentPath),
    rename: (path: string, name: string, vaultId?: string | null) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.groups.rename, path, name, vaultId)
        : ipcRenderer.invoke(ipcChannels.groups.rename, path, name),
    setOrder: (assignments, vaultId) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.groups.setOrder, assignments, vaultId)
        : ipcRenderer.invoke(ipcChannels.groups.setOrder, assignments),
    saveNotes: (path: string, input: NotesInput, vaultId?: string | null) =>
      ipcRenderer.invoke(ipcChannels.groups.saveNotes, path, input, vaultId),
  };
}

export function buildAwsBridge(ipcRenderer: IpcRenderer): DesktopApi["aws"] {
  return {
    listProfiles: (vaultId) => invokeVaultList(ipcRenderer, ipcChannels.aws.listProfiles, vaultId),
    listExternalProfiles: () =>
      ipcRenderer.invoke(ipcChannels.aws.listExternalProfiles),
    createProfile: (input) =>
      ipcRenderer.invoke(ipcChannels.aws.createProfile, input),
    prepareSsoProfile: (input) =>
      ipcRenderer.invoke(ipcChannels.aws.prepareSsoProfile, input),
    // 볼트는 줄 때만 싣는다 — 개인 프로필은 지금과 같은 인자로 간다.
    getProfileDetails: (profileName: string, vaultId?: string | null) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.aws.getProfileDetails, profileName, vaultId)
        : ipcRenderer.invoke(ipcChannels.aws.getProfileDetails, profileName),
    getExternalProfileDetails: (profileName: string) =>
      ipcRenderer.invoke(ipcChannels.aws.getExternalProfileDetails, profileName),
    importExternalProfiles: (input) =>
      ipcRenderer.invoke(ipcChannels.aws.importExternalProfiles, input),
    updateProfile: (input) =>
      ipcRenderer.invoke(ipcChannels.aws.updateProfile, input),
    updateProfileRegion: (input) =>
      ipcRenderer.invoke(ipcChannels.aws.updateProfileRegion, input),
    renameProfile: (input) =>
      ipcRenderer.invoke(ipcChannels.aws.renameProfile, input),
    deleteProfile: (profileName: string, vaultId?: string | null) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.aws.deleteProfile, profileName, vaultId)
        : ipcRenderer.invoke(ipcChannels.aws.deleteProfile, profileName),
    getProfileStatus: (profileName: string, vaultId?: string | null) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.aws.getProfileStatus, profileName, vaultId)
        : ipcRenderer.invoke(ipcChannels.aws.getProfileStatus, profileName),
    getProfileStatusById: (profileId: string) =>
      ipcRenderer.invoke(ipcChannels.aws.getProfileStatusById, profileId),
    login: (profileName: string, vaultId?: string | null) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.aws.login, profileName, vaultId)
        : ipcRenderer.invoke(ipcChannels.aws.login, profileName),
    loginById: (profileId: string) =>
      ipcRenderer.invoke(ipcChannels.aws.loginById, profileId),
    listRegions: (profileName: string, vaultId?: string | null) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.aws.listRegions, profileName, vaultId)
        : ipcRenderer.invoke(ipcChannels.aws.listRegions, profileName),
    listEc2Instances: (profileName: string, region: string, vaultId?: string | null) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.aws.listEc2Instances, profileName, region, vaultId)
        : ipcRenderer.invoke(ipcChannels.aws.listEc2Instances, profileName, region),
    getWindowsPassword: (input) =>
      ipcRenderer.invoke(ipcChannels.aws.getWindowsPassword, input),
    listEcsClusters: (profileName: string, region: string, vaultId?: string | null) =>
      vaultId
        ? ipcRenderer.invoke(ipcChannels.aws.listEcsClusters, profileName, region, vaultId)
        : ipcRenderer.invoke(ipcChannels.aws.listEcsClusters, profileName, region),
    loadEcsClusterSnapshot: (hostId: string) =>
      ipcRenderer.invoke(ipcChannels.aws.loadEcsClusterSnapshot, hostId),
    loadEcsClusterUtilization: (hostId: string) =>
      ipcRenderer.invoke(ipcChannels.aws.loadEcsClusterUtilization, hostId),
    loadEcsServiceActionContext: (hostId: string, serviceName: string) =>
      ipcRenderer.invoke(
        ipcChannels.aws.loadEcsServiceActionContext,
        hostId,
        serviceName,
      ),
    loadEcsServiceLogs: (input) =>
      ipcRenderer.invoke(ipcChannels.aws.loadEcsServiceLogs, input),
    openEcsExecShell: (input) =>
      ipcRenderer.invoke(ipcChannels.aws.openEcsExecShell, input),
    startEcsServiceTunnel: (input) =>
      ipcRenderer.invoke(ipcChannels.aws.startEcsServiceTunnel, input),
    stopEcsServiceTunnel: (runtimeId: string) =>
      ipcRenderer.invoke(ipcChannels.aws.stopEcsServiceTunnel, runtimeId),
    listEcsTaskTunnelServices: (hostId: string) =>
      ipcRenderer.invoke(ipcChannels.aws.listEcsTaskTunnelServices, hostId),
    loadEcsTaskTunnelService: (hostId: string, serviceName: string) =>
      ipcRenderer.invoke(
        ipcChannels.aws.loadEcsTaskTunnelService,
        hostId,
        serviceName,
      ),
    inspectHostSshMetadata: (input) =>
      ipcRenderer.invoke(ipcChannels.aws.inspectHostSshMetadata, input),
    loadHostSshMetadata: (hostId: string) =>
      ipcRenderer.invoke(ipcChannels.aws.loadHostSshMetadata, hostId),
  };
}

export function buildWarpgateBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["warpgate"] {
  return {
    testConnection: (baseUrl: string, token: string) =>
      ipcRenderer.invoke(ipcChannels.warpgate.testConnection, baseUrl, token),
    getConnectionInfo: (baseUrl: string, token: string) =>
      ipcRenderer.invoke(
        ipcChannels.warpgate.getConnectionInfo,
        baseUrl,
        token,
      ),
    listSshTargets: (baseUrl: string, token: string) =>
      ipcRenderer.invoke(ipcChannels.warpgate.listSshTargets, baseUrl, token),
    startBrowserImport: (baseUrl: string) =>
      ipcRenderer.invoke(ipcChannels.warpgate.startBrowserImport, baseUrl),
    cancelBrowserImport: (attemptId: string) =>
      ipcRenderer.invoke(ipcChannels.warpgate.cancelBrowserImport, attemptId),
    onImportEvent: (listener) => subscribeWarpgateImportEvent(listener),
  };
}

export function buildTermiusBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["termius"] {
  return {
    probeLocal: () => ipcRenderer.invoke(ipcChannels.termius.probeLocal),
    importSelection: (input) =>
      ipcRenderer.invoke(ipcChannels.termius.importSelection, input),
    discardSnapshot: (snapshotId: string) =>
      ipcRenderer.invoke(ipcChannels.termius.discardSnapshot, snapshotId),
  };
}

export function buildOpenSshBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["openssh"] {
  return {
    probeDefault: () => ipcRenderer.invoke(ipcChannels.openssh.probeDefault),
    addFileToSnapshot: (input) =>
      ipcRenderer.invoke(ipcChannels.openssh.addFileToSnapshot, input),
    importSelection: (input) =>
      ipcRenderer.invoke(ipcChannels.openssh.importSelection, input),
    discardSnapshot: (snapshotId: string) =>
      ipcRenderer.invoke(ipcChannels.openssh.discardSnapshot, snapshotId),
  };
}

export function buildHostTransferBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["hostTransfer"] {
  return {
    previewExport: (hostIds) =>
      ipcRenderer.invoke(ipcChannels.hostTransfer.previewExport, hostIds),
    exportSelection: (input) =>
      ipcRenderer.invoke(ipcChannels.hostTransfer.exportSelection, input),
    pickImportFile: () =>
      ipcRenderer.invoke(ipcChannels.hostTransfer.pickImportFile),
    probeImport: (filePath, password) =>
      ipcRenderer.invoke(ipcChannels.hostTransfer.probeImport, filePath, password),
    commitImport: (snapshotId) =>
      ipcRenderer.invoke(ipcChannels.hostTransfer.commitImport, snapshotId),
    discardImport: (snapshotId) =>
      ipcRenderer.invoke(ipcChannels.hostTransfer.discardImport, snapshotId),
  };
}

export function buildXshellBridge(
  ipcRenderer: IpcRenderer,
): DesktopApi["xshell"] {
  return {
    probeDefault: () => ipcRenderer.invoke(ipcChannels.xshell.probeDefault),
    addFolderToSnapshot: (input) =>
      ipcRenderer.invoke(ipcChannels.xshell.addFolderToSnapshot, input),
    importSelection: (input) =>
      ipcRenderer.invoke(ipcChannels.xshell.importSelection, input),
    discardSnapshot: (snapshotId: string) =>
      ipcRenderer.invoke(ipcChannels.xshell.discardSnapshot, snapshotId),
  };
}
