import { app, BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import { ipcChannels } from "../../common/ipc-channels";
import type { MainIpcContext } from "./context";
import { DesktopBackend } from "../external-mcp/backend";
import { createMcpService } from "../external-mcp/service";

export function registerExternalMcp(mcpContext: MainIpcContext) {
  const externalMcp =
    process.platform === "darwin"
      ? createMcpService(
          app.getPath("userData"),
          app.isPackaged
            ? path.join(process.resourcesPath, "bin", "dolgate-mcp")
            : path.resolve(__dirname, "../../.tmp/mcp/dolgate-mcp"),
          app.isPackaged,
          () => mcpContext.authService.getState(),
          undefined,
          new DesktopBackend(mcpContext),
        )
      : null;
  ipcMain.handle(ipcChannels.settings.mcpJobs, (event, action) => {
    if (
      event.senderFrame !== event.sender.mainFrame ||
      !BrowserWindow.fromWebContents(event.sender)
    )
      return [];
    return externalMcp?.jobs(action) ?? [];
  });
  ipcMain.handle(ipcChannels.settings.mcp, (event, action) => {
    if (
      event.senderFrame !== event.sender.mainFrame ||
      !BrowserWindow.fromWebContents(event.sender)
    )
      return null;
    return externalMcp?.settings(action) ?? null;
  });
  app.once("will-quit", () => externalMcp?.server.close());
}
