import { beforeEach, expect, it, vi } from "vitest";
import type { McpRequestItem } from "../../common/external-mcp";
import { ipcChannels } from "../../common/ipc-channels";

const f = vi.hoisted(() => {
  const state = {
    windows: [] as FakeWindow[],
    appFocus: vi.fn(),
    quit: [] as Array<() => void>,
  };
  class FakeWindow {
    destroyed = false;
    content = [440, 300];
    events = new Map<string, Array<() => void>>();
    show = vi.fn();
    showInactive = vi.fn();
    moveTop = vi.fn();
    focus = vi.fn();
    restore = vi.fn();
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    loadURL = vi.fn(async () => {});
    loadFile = vi.fn(async () => {});
    webContents = { send: vi.fn() };
    constructor(public options: Record<string, unknown>) {
      state.windows.push(this);
    }
    on(event: string, fn: () => void) {
      this.events.set(event, [...(this.events.get(event) ?? []), fn]);
    }
    once(event: string, fn: () => void) {
      this.on(event, fn);
    }
    fire(event: string) {
      for (const fn of this.events.get(event) ?? []) fn();
    }
    isDestroyed() {
      return this.destroyed;
    }
    isMinimized() {
      return false;
    }
    destroy() {
      this.destroyed = true;
      this.fire("closed");
    }
    getContentSize() {
      return this.content;
    }
    setContentSize(width: number, height: number) {
      this.content = [width, height];
    }
  }
  return Object.assign(state, { FakeWindow });
});
vi.mock("electron", () => ({
  app: {
    once: (event: string, fn: () => void) => {
      if (event === "will-quit") f.quit.push(fn);
    },
    focus: f.appFocus,
  },
  BrowserWindow: f.FakeWindow,
}));
vi.mock("../i18n", () => ({ getMainLocale: () => "ko" }));
vi.stubGlobal("MAIN_WINDOW_VITE_DEV_SERVER_URL", "http://localhost:5173/");
vi.stubGlobal("MAIN_WINDOW_VITE_NAME", "main_window");

const { McpRequestWindow } = await import("./request-window");

const sudo = (id: string): McpRequestItem => ({
  kind: "sudo",
  id,
  host: "nas",
  program: "claude",
  command: "id",
  retry: false,
});

beforeEach(() => {
  f.windows = [];
  f.appFocus.mockReset();
});

it("asks one thing at a time in a window that floats above other apps without taking the keyboard", async () => {
  const requests = new McpRequestWindow();
  const first = requests.ask(sudo("a"));
  const second = requests.ask(sudo("b"));
  expect(f.windows).toHaveLength(1);
  const [w] = f.windows;
  expect(w.options).toMatchObject({
    alwaysOnTop: true,
    resizable: false,
    show: false,
    acceptFirstMouse: true,
  });
  // macOS 는 패널 창이다 — 일반 창을 전체 화면 위에 띄우는 설정(visibleOnFullScreen)은 Dock 과 메뉴 막대를 없앤다.
  expect(w.options.type).toBe(
    process.platform === "darwin" ? "panel" : undefined,
  );
  expect(w.setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
  expect(w.loadURL).toHaveBeenCalledWith(
    expect.stringContaining("window=mcp-request"),
  );
  w.fire("ready-to-show");
  // 다른 앱에서 치던 글(Enter 포함)이 이 창으로 들어가지 않게 키보드는 뺏지 않는다.
  expect(w.showInactive).toHaveBeenCalled();
  expect(w.focus).not.toHaveBeenCalled();
  expect(w.show).not.toHaveBeenCalled();
  expect(f.appFocus).not.toHaveBeenCalled();
  expect(requests.current()?.id).toBe("a");
  // 맨 앞이 아닌 것에 온 답은 받지 않는다.
  requests.answer("b", { kind: "sudo", password: "x" });
  expect(requests.current()?.id).toBe("a");
  requests.answer("a", { kind: "sudo", password: "pw" });
  expect(await first).toEqual({ kind: "sudo", password: "pw" });
  expect(w.webContents.send).toHaveBeenCalledWith(
    ipcChannels.settings.mcpRequestChanged,
  );
  expect(requests.current()?.id).toBe("b");
  requests.answer("b", null);
  expect(await second).toBeNull();
  // 다 끝나면 창을 닫는다.
  expect(w.destroyed).toBe(true);
});

it("ends what it was asking when the window is closed or the request is withdrawn", async () => {
  const requests = new McpRequestWindow();
  const controller = new AbortController();
  const asked = requests.ask(sudo("a"));
  const withdrawn = requests.ask(sudo("b"));
  const aborted = requests.ask(sudo("c"), controller.signal);
  requests.withdraw("b");
  expect(await withdrawn).toBeNull();
  controller.abort();
  expect(await aborted).toBeNull();
  expect(requests.items().map((item) => item.id)).toEqual(["a"]);
  f.windows[0].destroy();
  expect(await asked).toBeNull();
  expect(requests.items()).toEqual([]);
});

it("fits the window height to its content within limits, only for its own window", () => {
  const requests = new McpRequestWindow();
  void requests.ask(sudo("a"));
  const [w] = f.windows;
  const sender = w.webContents as unknown as Electron.WebContents;
  requests.fit(sender, 352.4);
  expect(w.content).toEqual([440, 352]);
  requests.fit(sender, 5000);
  expect(w.content).toEqual([440, 640]);
  requests.fit({} as Electron.WebContents, 200);
  expect(w.content).toEqual([440, 640]);
  expect(requests.owns(sender)).toBe(true);
});
