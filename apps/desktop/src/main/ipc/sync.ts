import { ipcMain } from "electron";
import { ipcChannels } from "../../common/ipc-channels";
import type { MainIpcContext } from "./context";

export function registerSyncIpcHandlers(ctx: MainIpcContext): void {
  ipcMain.handle(ipcChannels.sync.bootstrap, async () => ctx.syncService.bootstrap());
  ipcMain.handle(ipcChannels.bootstrap.getInitialSnapshot, async (event) =>
    ctx.getInitialBootstrapSnapshot(event.sender.id),
  );
  ipcMain.handle(ipcChannels.bootstrap.getSyncedWorkspaceSnapshot, async () => ctx.getSyncedWorkspaceSnapshot());
}
