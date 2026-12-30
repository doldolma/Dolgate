/** 데스크톱의 동기화 코드가 불러오는 만큼의 Electron. 잠그기는 하지 않는다. */
const nothing = new Proxy(function () {}, { get: (_, name) => (name === Symbol.toPrimitive ? () => "" : name === "then" ? undefined : nothing), apply: () => nothing, construct: () => nothing });

export const app = {
  getPath: () => process.env.DATA_DIR,
  getVersion: () => process.env.APP_VERSION,
  getName: () => "Dolgate",
  getLocale: () => "ko",
  isPackaged: false,
  on: () => undefined,
  whenReady: async () => undefined,
};
export const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text, "utf8"),
  decryptString: (bytes) => bytes.toString("utf8"),
};
export const net = { fetch: (...request) => fetch(...request) };
export const ipcMain = { on: () => undefined, handle: () => undefined };
export const BrowserWindow = { getAllWindows: () => [], getFocusedWindow: () => null };
export class Notification {}
export const [shell, dialog, clipboard, nativeTheme, powerMonitor, screen, session, webContents, Menu, Tray, systemPreferences, nativeImage, protocol, utilityProcess, globalShortcut] =
  Array.from({ length: 15 }, () => nothing);
export default { app, safeStorage, net, ipcMain, BrowserWindow, Notification };
