import path from "node:path";
import { app, BrowserWindow } from "electron";
import { ipcChannels } from "../../common/ipc-channels";
import { APP_LOCALE_QUERY_PARAM } from "../../common/i18n/locale";
import type {
  McpRequestAnswer,
  McpRequestItem,
} from "../../common/external-mcp";
import { getMainLocale } from "../i18n";

/** 요청 창의 너비. 높이는 창이 내용에 맞춰 알려 준다(fit). */
const WIDTH = 440;
const MIN_HEIGHT = 180;
const MAX_HEIGHT = 640;

type Entry = {
  item: McpRequestItem;
  resolve: (answer: McpRequestAnswer | null) => void;
  signal?: AbortSignal;
  stop?: () => void;
};

/**
 * 사람의 답이 필요한 MCP 요청(처음 보는 프로그램의 승인, sudo 비밀번호)을 다른 앱 위에 뜨는 작은 창으로 묻는다.
 *
 * 한 번에 하나씩 묻는다. 답하거나 그만두면(취소·시간 초과·요청이 사라짐) 다음 것을 보여 주고, 모두 끝나면 창을
 * 닫는다. 창을 닫으면 지금 묻던 것을 "답하지 않음" 으로 끝낸다.
 */
export class McpRequestWindow {
  private queue: Entry[] = [];
  private window: BrowserWindow | null = null;
  private quitting = false;

  constructor() {
    app.once("will-quit", () => {
      this.quitting = true;
      for (const entry of [...this.queue]) this.settle(entry.item.id, null);
      this.window?.destroy();
    });
  }

  /** 물을 것을 줄에 세운다. 답(닫았으면 null)이 오면 풀린다. signal 이 끊기면 묻지 않고 null 로 끝난다. */
  ask(
    item: McpRequestItem,
    signal?: AbortSignal,
  ): Promise<McpRequestAnswer | null> {
    const full = item;
    return new Promise((resolve) => {
      if (signal?.aborted || this.quitting) {
        resolve(null);
        return;
      }
      const entry: Entry = { item: full, resolve, signal };
      entry.stop = () => this.settle(full.id, null);
      signal?.addEventListener("abort", entry.stop, { once: true });
      this.queue.push(entry);
      this.update();
    });
  }

  /** 아직 답하지 않은 것을 거둔다(예: 승인 대기를 MCP 화면에서 정했다). */
  withdraw(id: string) {
    this.settle(id, null);
  }

  /** 줄에 서 있는 것. */
  items(): McpRequestItem[] {
    return this.queue.map((entry) => entry.item);
  }

  /** 창이 보여 줄 것(맨 앞). */
  current(): McpRequestItem | null {
    return this.queue[0]?.item ?? null;
  }

  /** 창이 답했다. 지금 보여 주는 것에만 받는다. */
  answer(id: string, answer: McpRequestAnswer | null) {
    if (this.queue[0]?.item.id !== id) return;
    this.settle(id, answer);
  }

  /** 창이 내용에 맞는 높이를 알렸다. */
  fit(sender: Electron.WebContents, height: number) {
    const w = this.window;
    if (!w || w.isDestroyed() || w.webContents !== sender) return;
    if (!Number.isFinite(height)) return;
    const next = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height)));
    const [, current] = w.getContentSize();
    if (current !== next) w.setContentSize(WIDTH, next);
  }

  /** 이 창이 요청 창인가(답·높이 맞추기를 그 창에서만 받는다). */
  owns(sender: Electron.WebContents) {
    return (
      !!this.window &&
      !this.window.isDestroyed() &&
      this.window.webContents === sender
    );
  }

  private settle(id: string, answer: McpRequestAnswer | null) {
    const index = this.queue.findIndex((entry) => entry.item.id === id);
    if (index < 0) return;
    const [entry] = this.queue.splice(index, 1);
    if (entry.stop) entry.signal?.removeEventListener("abort", entry.stop);
    entry.resolve(answer);
    this.update();
  }

  private update() {
    if (this.quitting) return;
    if (!this.queue.length) {
      const w = this.window;
      this.window = null;
      if (w && !w.isDestroyed()) w.destroy();
      return;
    }
    const w = this.window;
    if (w && !w.isDestroyed()) {
      w.webContents.send(ipcChannels.settings.mcpRequestChanged);
      this.raise(w);
      return;
    }
    this.open();
  }

  /**
   * 다른 앱 위로 띄운다. 키보드는 뺏지 않는다 — 사람이 다른 앱에서 치던 글(Enter 포함)이 이 창으로 들어가면 모르는
   * 사이에 허용되거나 비밀번호 칸에 들어간다. 창을 누르면 입력할 수 있다.
   */
  private raise(w: BrowserWindow) {
    if (w.isMinimized()) w.restore();
    w.showInactive();
    w.moveTop();
  }

  private open() {
    const w = new BrowserWindow({
      width: WIDTH,
      height: 300,
      useContentSize: true,
      show: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      // macOS: 패널 창은 앱을 앞으로 가져오지 않고도 누를 수 있고, 모든 데스크톱과 다른 앱의 전체 화면 위에도 뜬다 —
      // 일반 창을 그렇게 띄우려면(setVisibleOnAllWorkspaces 의 visibleOnFullScreen) Dock 아이콘과 메뉴 막대가 사라진다.
      ...(process.platform === "darwin" ? { type: "panel" } : {}),
      // 앞에 있지 않은 창의 첫 클릭도 버튼에 닿게 한다(한 번 더 누르지 않게).
      acceptFirstMouse: true,
      title: "Dolgate",
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    w.setAlwaysOnTop(true, "floating");
    this.window = w;
    w.on("closed", () => {
      if (this.window === w) this.window = null;
      // 창을 닫았다 — 지금 묻던 것은 답하지 않은 것으로 끝낸다. 남은 것은 새 창으로 묻는다.
      const front = this.queue[0];
      if (front && !this.quitting) this.settle(front.item.id, null);
    });
    w.once("ready-to-show", () => {
      if (!w.isDestroyed()) this.raise(w);
    });
    void this.load(w).catch(() => {
      if (!w.isDestroyed()) w.destroy();
    });
  }

  private async load(w: BrowserWindow) {
    if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
      const target = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
      target.searchParams.set("window", "mcp-request");
      target.searchParams.set(APP_LOCALE_QUERY_PARAM, getMainLocale());
      await w.loadURL(target.toString());
      return;
    }
    await w.loadFile(
      path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
      {
        query: {
          window: "mcp-request",
          [APP_LOCALE_QUERY_PARAM]: getMainLocale(),
        },
      },
    );
  }
}
