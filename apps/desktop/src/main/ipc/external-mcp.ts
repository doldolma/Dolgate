import { dialog, app, BrowserWindow, ipcMain, Notification } from "electron";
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
  let owner: BrowserWindow | null = null;
  let waiting = new Set<string>();
  const choose = () => {
    const windows = BrowserWindow.getAllWindows().filter(
      (w) => !w.isDestroyed() && !w.getParentWindow(),
    );
    if (!owner || owner.isDestroyed()) {
      owner = windows.find((w) => w.isFocused()) ?? windows[0] ?? null;
      owner?.once("closed", () => {
        owner = null;
        setImmediate(refresh);
      });
    }
    return owner;
  };
  function refresh() {
    const rows = externalMcp?.jobs() ?? [];
    if (rows.length) choose();
    const prompts = rows.filter((r) => r.state === "waiting_auth");
    if (
      prompts.some((r) => !waiting.has(r.id)) &&
      !BrowserWindow.getFocusedWindow() &&
      Notification.isSupported()
    ) {
      const note = new Notification({
        title: "Dolgate MCP",
        body: prompts[0].label + " · " + prompts[0].reason,
      });
      note.on("click", () => choose()?.show());
      note.show();
    }
    waiting = new Set(prompts.map((r) => r.id));
    for (const w of BrowserWindow.getAllWindows())
      if (!w.isDestroyed()) w.webContents.send(ipcChannels.settings.mcpChanged);
  }
  externalMcp?.listeners.add(refresh);
  ipcMain.handle(ipcChannels.settings.mcpJobs, (event, action) => {
    if (
      event.senderFrame !== event.sender.mainFrame ||
      !BrowserWindow.fromWebContents(event.sender)
    )
      return [];
    const rows = externalMcp?.jobs(action) ?? [];
    if (!rows.length) return [];
    return choose()?.webContents === event.sender
      ? rows
      : rows.filter((r) => r.name !== "run_command");
  });
  ipcMain.handle(ipcChannels.settings.mcp, (event, action) => {
    if (
      event.senderFrame !== event.sender.mainFrame ||
      !BrowserWindow.fromWebContents(event.sender)
    )
      return null;
    if (action?.type === "locate" && externalMcp) {
      const file = dialog.showOpenDialogSync({
        properties: ["openFile", "showHiddenFiles"],
      })?.[0];
      return externalMcp.settings({
        type: "locate",
        client: action.client,
        path: file,
      });
    }
    return externalMcp?.settings(action) ?? null;
  });
  app.once("will-quit", () => externalMcp?.server.close());
}
