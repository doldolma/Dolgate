import type { IpcRenderer } from "electron";
import type { DesktopApi } from "@shared";
import {
  buildAuthBridge,
  buildBootstrapBridge,
  buildSyncBridge,
} from "./bridges/auth-sync";
import {
  buildAwsBridge,
  buildGroupsBridge,
  buildHostTransferBridge,
  buildHostsBridge,
  buildOpenSshBridge,
  buildTermiusBridge,
  buildWarpgateBridge,
  buildXshellBridge,
} from "./bridges/catalog";
import {
  buildContainersBridge,
  buildSerialBridge,
  buildSessionSharesBridge,
  buildSftpBridge,
  buildSshBridge,
} from "./bridges/session";
import {
  buildDnsOverridesBridge,
  buildFilesBridge,
  buildKeychainBridge,
  buildKnownHostsBridge,
  buildTailnetBridge,
  buildLogsBridge,
  buildPersonalHistoryBridge,
  buildNotificationsBridge,
  buildPortForwardsBridge,
  buildSessionReplaysBridge,
  buildSavedWorkspacesBridge,
  buildSettingsBridge,
  buildShellBridge,
  buildSnippetsBridge,
  buildSshKeysBridge,
  buildSystemBridge,
  buildTabsBridge,
  buildUpdaterBridge,
  buildWindowBridge,
} from "./bridges/system";
import { buildAiBridge } from "./bridges/ai";
import { buildRdpBridge } from "./bridges/rdp";
import { buildVncBridge } from "./bridges/vnc";
import { buildTeamsBridge } from "./bridges/teams";
import { buildVaultHistoryBridge } from "./bridges/vault-history";
import { normalizeRemoteInvokeErrorMessage } from "../common/remote-invoke-error";

/**
 * 메인이 던진 오류를 화면에 그대로 보여도 되는 문구로 넘긴다.
 *
 * 화면이 오류를 보이는 자리마다 일렉트론의 앞머리를 떼면, 빠뜨린 자리에서 그것이 그대로 보인다. 메인을 부르는 길은 모두 여기를
 * 지난다.
 */
function withReadableErrors(ipcRenderer: IpcRenderer): IpcRenderer {
  const invoke: IpcRenderer["invoke"] = async (channel, ...args) => {
    try {
      return await ipcRenderer.invoke(channel, ...args);
    } catch (error) {
      throw error instanceof Error
        ? new Error(normalizeRemoteInvokeErrorMessage(error.message))
        : error;
    }
  };
  return new Proxy(ipcRenderer, {
    get: (target, key) => (key === "invoke" ? invoke : Reflect.get(target, key)),
  });
}

export function createDesktopApi(rawIpcRenderer: IpcRenderer): DesktopApi {
  const ipcRenderer = withReadableErrors(rawIpcRenderer);
  return {
    auth: buildAuthBridge(ipcRenderer),
    sync: buildSyncBridge(ipcRenderer),
    bootstrap: buildBootstrapBridge(ipcRenderer),
    hosts: buildHostsBridge(ipcRenderer),
    groups: buildGroupsBridge(ipcRenderer),
    aws: buildAwsBridge(ipcRenderer),
    warpgate: buildWarpgateBridge(ipcRenderer),
    termius: buildTermiusBridge(ipcRenderer),
    openssh: buildOpenSshBridge(ipcRenderer),
    hostTransfer: buildHostTransferBridge(ipcRenderer),
    xshell: buildXshellBridge(ipcRenderer),
    ssh: buildSshBridge(ipcRenderer),
    rdp: buildRdpBridge(ipcRenderer),
    vnc: buildVncBridge(ipcRenderer),
    serial: buildSerialBridge(ipcRenderer),
    sessionShares: buildSessionSharesBridge(ipcRenderer),
    shell: buildShellBridge(ipcRenderer),
    window: buildWindowBridge(ipcRenderer),
    system: buildSystemBridge(ipcRenderer),
    tabs: buildTabsBridge(ipcRenderer),
    updater: buildUpdaterBridge(ipcRenderer),
    settings: buildSettingsBridge(ipcRenderer),
    ai: buildAiBridge(ipcRenderer),
    portForwards: buildPortForwardsBridge(ipcRenderer),
    dnsOverrides: buildDnsOverridesBridge(ipcRenderer),
    snippets: buildSnippetsBridge(ipcRenderer),
    teams: buildTeamsBridge(ipcRenderer),
    vaultHistory: buildVaultHistoryBridge(ipcRenderer),
    savedWorkspaces: buildSavedWorkspacesBridge(ipcRenderer),
    notifications: buildNotificationsBridge(ipcRenderer),
    knownHosts: buildKnownHostsBridge(ipcRenderer),
    tailnet: buildTailnetBridge(ipcRenderer),
    logs: buildLogsBridge(ipcRenderer),
    personalHistory: buildPersonalHistoryBridge(ipcRenderer),
    sessionReplays: buildSessionReplaysBridge(ipcRenderer),
    keychain: buildKeychainBridge(ipcRenderer),
    sshKeys: buildSshKeysBridge(ipcRenderer),
    files: buildFilesBridge(ipcRenderer),
    containers: buildContainersBridge(ipcRenderer),
    sftp: buildSftpBridge(ipcRenderer),
  };
}
