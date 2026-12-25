import type { IpcRenderer } from "electron";
import type { DesktopApi } from "@shared";
import { ipcChannels } from "../../common/ipc-channels";

export function buildVaultHistoryBridge(ipcRenderer: IpcRenderer): DesktopApi["vaultHistory"] {
  return {
    list: (vaultId, query) => ipcRenderer.invoke(ipcChannels.vaultHistory.list, vaultId, query),
    listRecord: (vaultId, kind, recordId) =>
      ipcRenderer.invoke(ipcChannels.vaultHistory.listRecord, vaultId, kind, recordId),
    restore: (vaultId, change, options) =>
      ipcRenderer.invoke(ipcChannels.vaultHistory.restore, vaultId, change, options),
  };
}
