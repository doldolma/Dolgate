import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ipcChannels } from "../../common/ipc-channels";
import type {
  McpRequestAnswer,
  McpRequestItem,
} from "../../common/external-mcp";
import type { McpWindows } from "../external-mcp/backend";
import { notifyMcpHostRulesChanged } from "../mcp-host-rules";
import { registerExternalMcp } from "./external-mcp";

const f = vi.hoisted(() => {
  const state = {
    pending: [] as Array<{
      key: string;
      path?: string;
      writable?: boolean;
      seen: string;
    }>,
    enabled: true,
    summary: {
      enabled: true,
      running: 0,
      waiting: [],
      pending: [],
      connections: [],
      commands: {},
    },
    rows: [] as unknown[],
    startedAt: 1000,
    listeners: new Set<() => void>(),
    // 앞에 있는 창의 id. null 이면 Dolgate 창이 앞에 없다.
    focused: null as number | null,
    onFocus: (_event: unknown, _window?: unknown) => {},
    // 앞 테스트의 등록을 끝낸다(will-quit).
    quitters: [] as Array<() => void>,
    save: vi.fn(),
    decide: vi.fn(),
    appFocus: vi.fn(),
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    windows: [] as FakeWindow[],
    created: 0,
    binary: "",
    // 백엔드가 받은 창 일꾼·원격 화면과 그 백엔드에 온 알림.
    mcpWindows: undefined as unknown,
    screens: undefined as unknown,
    accessChanged: vi.fn(),
    noteConnectionState: vi.fn(),
    connectionEnded: vi.fn(),
    connectionsInterrupted: vi.fn(),
    // 요청 창(가짜).
    asked: [] as Array<{
      item: McpRequestItem;
      resolve: (answer: McpRequestAnswer | null) => void;
      signal?: AbortSignal;
    }>,
    withdrawn: [] as string[],
    owner: null as unknown,
  };
  class FakeContents {
    send = vi.fn();
    mainFrame: { id: number };
    private events = new Map<string, Array<(...args: unknown[]) => void>>();
    constructor(
      public id: number,
      public url: string,
    ) {
      this.mainFrame = { id };
    }
    getURL() {
      return this.url;
    }
    isDestroyed() {
      return false;
    }
    on(event: string, fn: (...args: unknown[]) => void) {
      this.events.set(event, [...(this.events.get(event) ?? []), fn]);
    }
    once(event: string, fn: (...args: unknown[]) => void) {
      this.on(event, fn);
    }
    fire(event: string, ...args: unknown[]) {
      for (const fn of this.events.get(event) ?? []) fn(...args);
    }
  }
  class FakeWindow {
    minimized = false;
    restore = vi.fn();
    show = vi.fn();
    webContents: FakeContents;
    constructor(
      public id: number,
      url = "http://localhost:5173/?locale=ko",
    ) {
      this.webContents = new FakeContents(id, url);
    }
    isDestroyed() {
      return false;
    }
    isMinimized() {
      return this.minimized;
    }
    getParentWindow() {
      return null;
    }
    focus = vi.fn(() => {
      state.focused = this.id;
      state.onFocus({}, this);
    });
  }
  return Object.assign(state, { FakeWindow });
});
vi.mock("../external-mcp/backend", () => ({
  DesktopBackend: class {
    constructor(_context: unknown, windows: unknown, screens: unknown) {
      f.mcpWindows = windows;
      f.screens = screens;
    }
    accessChanged = f.accessChanged;
    noteConnectionState = f.noteConnectionState;
    connectionEnded = f.connectionEnded;
    connectionsInterrupted = f.connectionsInterrupted;
  },
}));
vi.mock("../external-mcp/request-window", () => ({
  McpRequestWindow: class {
    ask(item: McpRequestItem, signal?: AbortSignal) {
      return new Promise<McpRequestAnswer | null>((resolve) =>
        f.asked.push({ item, resolve, signal }),
      );
    }
    withdraw(id: string) {
      f.withdrawn.push(id);
      const index = f.asked.findIndex((entry) => entry.item.id === id);
      if (index >= 0) f.asked.splice(index, 1)[0].resolve(null);
    }
    current() {
      return f.asked[0]?.item ?? null;
    }
    answer(id: string, answer: McpRequestAnswer | null) {
      const index = f.asked.findIndex((entry) => entry.item.id === id);
      if (index >= 0) f.asked.splice(index, 1)[0].resolve(answer);
    }
    owns(sender: unknown) {
      return sender === f.owner;
    }
    fit() {}
  },
}));
vi.mock("../external-mcp/service", () => ({
  createMcpService: (_dir: string, binary: string) => (
    f.created++,
    (f.binary = binary),
    {
      pending: () => f.pending,
      summary: () => f.summary,
      isEnabled: () => f.enabled,
      get startedAt() {
        return f.startedAt;
      },
      socketPath: "/tmp/dolgate-501-test/mcp.sock",
      listeners: f.listeners,
      jobs: () => f.rows,
      settings: (a: { type: string; key: string }) => {
        f.decide(a);
        f.pending = f.pending.filter((p) => p.key !== a.key);
        return { enabled: true, agents: [], clients: [] };
      },
      close: () => undefined,
    }
  ),
}));
vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    getPath: () => os.tmpdir(),
    getLocale: () => "ko",
    once: (event: string, fn: () => void) => {
      if (event === "will-quit") f.quitters.push(fn);
    },
    off: vi.fn(),
    on: (_: string, fn: (event: unknown, window?: unknown) => void) => {
      f.onFocus = fn;
    },
    focus: f.appFocus,
  },
  BrowserWindow: {
    getAllWindows: () => f.windows,
    getFocusedWindow: () => f.windows.find((w) => w.id === f.focused) ?? null,
    fromWebContents: (contents: { id: number }) =>
      f.windows.find((w) => w.id === contents.id) ?? null,
  },
  nativeImage: {
    createFromBuffer: (png: Buffer) => ({ toJPEG: (quality: number) => Buffer.from(`${png.toString()} ${quality}`) }),
  },
  dialog: { showSaveDialog: f.save },
  shell: { showItemInFolder: vi.fn() },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) =>
      f.handlers.set(channel, fn),
    on: (channel: string, fn: (...args: unknown[]) => unknown) =>
      f.handlers.set(channel, fn),
  },
}));

// 이 시험은 따로 정하지 않으면 macOS 로 돈다(CI 의 ubuntu 나 Windows 에서도 같게).
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
function onPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, "platform", {
    ...realPlatform,
    value: platform,
  });
}
afterEach(() => Object.defineProperty(process, "platform", realPlatform));

const fresh = () => new Date(Date.now()).toISOString();
const refresh = () => f.listeners.forEach((fn) => fn());
const win = (id: number) => f.windows.find((w) => w.id === id)!;
const from = (w: InstanceType<typeof f.FakeWindow>) => ({
  sender: w.webContents,
  senderFrame: w.webContents.mainFrame,
});
const mcpWindows = () => f.mcpWindows as McpWindows;

function register(
  windows?: Parameters<typeof registerExternalMcp>[1],
  screens?: Parameters<typeof registerExternalMcp>[2],
) {
  for (const quit of f.quitters.splice(0)) quit();
  f.listeners.clear();
  f.handlers.clear();
  registerExternalMcp({} as Parameters<typeof registerExternalMcp>[0], windows, screens);
}

beforeEach(() => {
  onPlatform("darwin");
  f.created = 0;
  f.pending = [];
  f.enabled = true;
  f.rows = [];
  f.startedAt = 1000;
  f.focused = null;
  f.windows = [new f.FakeWindow(1), new f.FakeWindow(2)];
  f.save.mockReset();
  f.decide.mockReset();
  f.appFocus.mockReset();
  f.noteConnectionState.mockReset();
  f.connectionEnded.mockReset();
  f.connectionsInterrupted.mockReset();
  f.asked = [];
  f.withdrawn = [];
  f.owner = null;
  register();
});

describe("처음 보는 프로그램의 승인", () => {
  it("요청 창으로 하나씩 묻고 허용·차단을 저장한다", async () => {
    f.pending = [
      { key: "A/a", path: "/usr/bin/a", writable: true, seen: fresh() },
      { key: "B/b", seen: fresh() },
    ];
    refresh();
    refresh();
    // 같은 프로그램을 두 번 묻지 않는다.
    expect(f.asked.map((entry) => entry.item)).toEqual([
      expect.objectContaining({
        kind: "approval",
        key: "A/a",
        path: "/usr/bin/a",
        writable: true,
      }),
      expect.objectContaining({ kind: "approval", key: "B/b" }),
    ]);
    f.asked[0].resolve({ kind: "approval", decision: "allow" });
    f.asked[1].resolve({ kind: "approval", decision: "block" });
    await vi.waitFor(() => expect(f.decide).toHaveBeenCalledTimes(2));
    expect(f.decide).toHaveBeenCalledWith({ type: "allow", key: "A/a" });
    expect(f.decide).toHaveBeenCalledWith({ type: "block", key: "B/b" });
  });

  it("나중에·창 닫기는 이번 실행 동안 다시 묻지 않는다(MCP 를 껐다 켜도)", async () => {
    f.pending = [{ key: "A/a", seen: fresh() }];
    refresh();
    f.asked.splice(0, 1)[0].resolve({ kind: "approval", decision: "later" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    f.enabled = false;
    const kept = f.pending;
    f.pending = [];
    refresh();
    f.enabled = true;
    f.pending = kept;
    refresh();
    expect(f.asked).toHaveLength(0);
    expect(f.decide).not.toHaveBeenCalled();
  });

  it("지난 실행부터 기다리던 것은 묻지 않고, MCP 화면에서 정하면 묻던 것을 거둔다", () => {
    f.pending = [{ key: "Old/o", seen: new Date(500).toISOString() }];
    refresh();
    expect(f.asked).toHaveLength(0);
    f.pending = [{ key: "A/a", seen: fresh() }];
    refresh();
    const [{ item }] = f.asked;
    f.pending = [];
    refresh();
    expect(f.withdrawn).toEqual([item.id]);
  });
});

describe("MCP 연결 부탁", () => {
  const take = (w: InstanceType<typeof f.FakeWindow>) =>
    f.handlers.get(ipcChannels.settings.mcpPendingConnections)!(from(w));

  it("작업 창들에 가져갈 부탁이 있다고 알리고, 가져간 창이 그만두라는 알림도 받는다", () => {
    win(2).focus();
    mcpWindows().openConnection({ requestId: "r1", hostId: "h" });
    // 부탁은 보내지 않고 알리기만 한다 — 앞에 있던 창부터.
    expect(win(2).webContents.send).toHaveBeenCalledWith(
      ipcChannels.settings.mcpConnectionsWaiting,
    );
    expect(win(1).webContents.send).toHaveBeenCalledWith(
      ipcChannels.settings.mcpConnectionsWaiting,
    );
    expect(take(win(2))).toEqual([{ requestId: "r1", hostId: "h" }]);
    expect(take(win(1))).toEqual([]);
    mcpWindows().cancelConnection("r1");
    expect(win(2).webContents.send).toHaveBeenCalledWith(
      ipcChannels.settings.mcpCancelConnection,
      "r1",
    );
    expect(win(1).webContents.send).not.toHaveBeenCalledWith(
      ipcChannels.settings.mcpCancelConnection,
      "r1",
    );
  });

  // 받을 준비가 안 된 화면(막 여는 중·다시 불러오는 중·옛 볼트 옮기기)은 알림을 놓친다. 부탁은 남아 있다가 준비된
  // 화면이 가져간다.
  it("알림을 놓친 창도 준비되면 남아 있던 부탁을 가져간다", () => {
    mcpWindows().openConnection({ requestId: "r1", hostId: "h" });
    mcpWindows().openConnection({ requestId: "r2", hostId: "h2" });
    expect(take(win(1))).toEqual([
      { requestId: "r1", hostId: "h" },
      { requestId: "r2", hostId: "h2" },
    ]);
    // 가져가기 전에 그만둔 부탁은 사라진다.
    mcpWindows().openConnection({ requestId: "r3", hostId: "h3" });
    mcpWindows().cancelConnection("r3");
    expect(take(win(1))).toEqual([]);
  });

  it("재생 창 같은 다른 창에는 알리지 않고, 그 창은 가져가지 못한다", () => {
    f.windows = [
      new f.FakeWindow(3, "http://localhost:5173/?window=session-replay"),
      new f.FakeWindow(1),
    ];
    win(3).focus();
    mcpWindows().openConnection({ requestId: "r1", hostId: "h" });
    expect(win(3).webContents.send).not.toHaveBeenCalled();
    expect(win(1).webContents.send).toHaveBeenCalledWith(
      ipcChannels.settings.mcpConnectionsWaiting,
    );
    expect(take(win(3))).toEqual([]);
    expect(take(win(1))).toEqual([{ requestId: "r1", hostId: "h" }]);
  });

  it("창이 하나도 없으면 새 창을 열고, 그 창이 뜨면서 한 번 가져간다", async () => {
    const openWindow = vi.fn();
    register({ openWindow });
    f.windows = [];
    mcpWindows().openConnection({ requestId: "r1", hostId: "h" });
    await vi.waitFor(() => expect(openWindow).toHaveBeenCalledOnce());
    f.windows = [new f.FakeWindow(5)];
    expect(take(win(5))).toEqual([{ requestId: "r1", hostId: "h" }]);
    expect(take(win(5))).toEqual([]);
  });

  it("연결이 사람을 기다리기 시작하면 그 창을 앞으로 가져오고, 상태를 MCP 에 알린다", () => {
    mcpWindows().openConnection({ requestId: "r1", hostId: "h" });
    take(win(1));
    const state = f.handlers.get(ipcChannels.settings.mcpConnectionState)!;
    state(from(win(1)), { requestId: "r1", waiting: "keyboard_interactive" });
    state(from(win(1)), { requestId: "r1", waiting: "keyboard_interactive" });
    expect(f.noteConnectionState).toHaveBeenCalledWith(
      "r1",
      "keyboard_interactive",
    );
    expect(win(1).show).toHaveBeenCalledOnce();
    expect(win(1).focus).toHaveBeenCalledOnce();
    expect(f.appFocus).toHaveBeenCalledWith({ steal: true });
    state(from(win(1)), { requestId: "r1", waiting: null });
    expect(f.noteConnectionState).toHaveBeenLastCalledWith("r1", null);
    // 부탁을 가져가지 않은 창이 보낸 것은 받지 않는다.
    state(from(win(2)), { requestId: "r1", waiting: "host_key" });
    expect(f.noteConnectionState).toHaveBeenCalledTimes(3);
  });

  it("실패·탭 닫기를 MCP 에 넘기고, 창이 다시 읽히면 그 창이 열던 연결을 끝낸다", () => {
    mcpWindows().openConnection({ requestId: "r1", hostId: "h" });
    mcpWindows().openConnection({ requestId: "r2", hostId: "h2" });
    take(win(1));
    const ended = f.handlers.get(ipcChannels.settings.mcpConnectionEnded)!;
    ended(from(win(1)), { requestId: "r1", outcome: "cancelled" });
    expect(f.connectionEnded).toHaveBeenCalledWith(
      "r1",
      "cancelled",
      undefined,
    );
    ended(from(win(1)), { requestId: "r1", outcome: "failed", message: "x" });
    expect(f.connectionEnded).toHaveBeenCalledOnce();
    win(1).webContents.fire("render-process-gone");
    expect(f.connectionsInterrupted).toHaveBeenCalledWith(["r2"]);
  });
});

describe("원격 화면", () => {
  it("에이전트가 끊은 화면의 탭을 치우라고 작업 창들에 알린다", () => {
    f.windows = [new f.FakeWindow(1), new f.FakeWindow(3, "http://localhost:5173/?window=session-replay")];
    mcpWindows().closeDesktop!("s1", "h1");
    expect(win(1).webContents.send).toHaveBeenCalledWith(ipcChannels.settings.mcpAgentScreen, { type: "close", sessionId: "s1", hostId: "h1" });
    expect(win(3).webContents.send).not.toHaveBeenCalled();
  });

  it("호스트 권한이 바뀌면 백엔드와 화면에 알린다", () => {
    f.accessChanged.mockClear();
    notifyMcpHostRulesChanged();
    expect(f.accessChanged).toHaveBeenCalled();
    expect(win(1).webContents.send).toHaveBeenCalledWith(ipcChannels.settings.mcpChanged);
  });

  it("앱과 같은 원격 화면을 쓰고, 큰 그림은 JPEG 로 바꾼다", () => {
    const screens = { adapters: {}, control: {} };
    register(undefined, screens as never);
    const given = f.screens as typeof screens & { toJpeg: (png: Uint8Array) => Uint8Array };
    expect(given.control).toBe(screens.control);
    expect(Buffer.from(given.toJpeg(Buffer.from("png"))).toString()).toBe("png 85");
  });
});

describe("sudo 비밀번호", () => {
  it("요청 창으로 묻고 받은 값을 돌려준다(닫으면 null)", async () => {
    const signal = new AbortController().signal;
    const typed = mcpWindows().askSudo(
      {
        host: "nas",
        program: "claude",
        command: "id -u",
        message: "m",
        retry: false,
      },
      signal,
    );
    expect(f.asked[0].item).toMatchObject({
      kind: "sudo",
      host: "nas",
      program: "claude",
      command: "id -u",
      message: "m",
      retry: false,
    });
    expect(f.asked[0].signal).toBe(signal);
    f.asked.splice(0, 1)[0].resolve({ kind: "sudo", password: "pw" });
    expect(await typed).toBe("pw");
    const closed = mcpWindows().askSudo(
      { host: "nas", program: "claude", command: "id", retry: true },
      signal,
    );
    f.asked.splice(0, 1)[0].resolve(null);
    expect(await closed).toBeNull();
  });

  it("요청 창의 물음과 답은 그 창에서만 받는다", () => {
    void mcpWindows().askSudo(
      { host: "nas", program: "claude", command: "id", retry: false },
      new AbortController().signal,
    );
    const current = f.handlers.get(ipcChannels.settings.mcpRequestCurrent)!;
    const answer = f.handlers.get(ipcChannels.settings.mcpRequestAnswer)!;
    const requestWindow = new f.FakeWindow(
      9,
      "http://localhost:5173/?window=mcp-request",
    );
    f.owner = requestWindow.webContents;
    expect(current(from(win(1)))).toBeNull();
    expect(current(from(requestWindow))).toMatchObject({ kind: "sudo" });
    const id = f.asked[0].item.id;
    answer(from(win(1)), id, { kind: "sudo", password: "pw" });
    expect(f.asked).toHaveLength(1);
    answer(from(requestWindow), id, { kind: "approval", decision: "rm -rf" });
    expect(f.asked).toHaveLength(1);
    answer(from(requestWindow), id, { kind: "sudo", password: "pw" });
    expect(f.asked).toHaveLength(0);
  });
});

describe("매번 확인", () => {
  const ask = (signal = new AbortController().signal) =>
    mcpWindows().confirmConnection!(
      { hostId: "h1", host: "prod-db", program: "claude" },
      signal,
    );
  const summary = () =>
    f.handlers.get(ipcChannels.settings.mcpSummary)!(from(win(1))) as {
      confirming: Array<{ id: string; host: string; hostId: string }>;
    };

  it("작은 요청 창과 MCP 화면에 같이 띄우고, MCP 화면에서 먼저 답하면 요청 창은 거둔다", async () => {
    const answer = ask();
    expect(f.asked[0].item).toMatchObject({ kind: "connect", host: "prod-db", program: "claude" });
    expect(summary().confirming).toEqual([
      expect.objectContaining({ hostId: "h1", host: "prod-db", program: "claude" }),
    ]);
    const id = summary().confirming[0].id;
    // 보낸 창이 작업 창이 아니면 받지 않는다.
    f.handlers.get(ipcChannels.settings.mcpConfirmAnswer)!({ sender: {}, senderFrame: {} }, id, "allow");
    f.handlers.get(ipcChannels.settings.mcpConfirmAnswer)!(from(win(1)), id, "maybe");
    expect(summary().confirming).toHaveLength(1);
    f.handlers.get(ipcChannels.settings.mcpConfirmAnswer)!(from(win(1)), id, "allow");
    expect(await answer).toBe("allow");
    expect(f.withdrawn).toEqual([id]);
    expect(summary().confirming).toEqual([]);
  });

  it("요청 창에서 거부하면 거부로 끝나고, 창을 닫으면 MCP 화면에서 답할 수 있게 남는다", async () => {
    const denied = ask();
    f.asked.splice(0, 1)[0].resolve({ kind: "connect", decision: "deny" });
    expect(await denied).toBe("deny");
    const kept = ask();
    f.asked.splice(0, 1)[0].resolve(null);
    await Promise.resolve();
    expect(summary().confirming).toHaveLength(1);
    f.handlers.get(ipcChannels.settings.mcpConfirmAnswer)!(
      from(win(2)),
      summary().confirming[0].id,
      "deny",
    );
    expect(await kept).toBe("deny");
  });

  it("5분 안에 답이 없으면 timeout, 기다리던 작업이 그만두면 거둔다", async () => {
    vi.useFakeTimers();
    try {
      const late = ask();
      await vi.advanceTimersByTimeAsync(300000);
      expect(await late).toBe("timeout");
      expect(summary().confirming).toEqual([]);
      const controller = new AbortController();
      const stopped = ask(controller.signal);
      controller.abort();
      expect(await stopped).toBe("deny");
      expect(f.asked).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("요청 창의 연결 답은 허용·거부만 받는다", () => {
    void ask();
    const requestWindow = new f.FakeWindow(9, "http://localhost:5173/?window=mcp-request");
    f.owner = requestWindow.webContents;
    const id = f.asked[0].item.id;
    const answer = f.handlers.get(ipcChannels.settings.mcpRequestAnswer)!;
    answer(from(requestWindow), id, { kind: "connect", decision: "later" });
    expect(f.asked).toHaveLength(1);
    answer(from(requestWindow), id, { kind: "connect", decision: "allow" });
    expect(f.asked).toHaveLength(0);
  });
});

describe("호스트 권한 규칙", () => {
  function withRules(options: { editable?: boolean } = {}) {
    for (const quit of f.quitters.splice(0)) quit();
    f.listeners.clear();
    f.handlers.clear();
    const set = vi.fn();
    const replaceAll = vi.fn();
    const hosts = [
      { id: "h1", groupName: "lab/x" },
      { id: "h2", groupName: "prod" },
    ];
    const context = {
      queueSync: vi.fn(),
      pullFirst: vi.fn(async () => undefined),
      mcpHostRules: { list: () => [{ id: "host:h1" }], set },
      vaults: {
        getHost: (id: string) => hosts.find((h) => h.id === id) ?? null,
        listHosts: () => hosts,
        scopeOfHost: () => ({ id: "personal" }),
        canEditVault: () => options.editable ?? true,
        getScope: (id: string) =>
          id === "personal"
            ? {
                id,
                groups: {
                  list: () => [{ id: "g-prod", name: "prod", path: "prod", parentPath: null }],
                  replaceAll,
                },
              }
            : null,
      },
    };
    registerExternalMcp(context as unknown as Parameters<typeof registerExternalMcp>[0]);
    const call = (input: unknown) =>
      f.handlers.get(ipcChannels.settings.mcpSetHostRule)!(from(win(1)), input);
    return { context, set, replaceAll, call };
  }

  it("호스트는 id 로, 그룹은 볼트와 경로로 받아 그 그룹의 id 에 묶는다", async () => {
    const { set, call, context } = withRules();
    expect(await call({ target: "host", hostId: "h1", access: "block" })).toEqual([{ id: "host:h1" }]);
    expect(set).toHaveBeenCalledWith("host", "h1", "block");
    await call({ target: "group", vaultId: "personal", path: " prod ", access: "ask" });
    expect(set).toHaveBeenCalledWith("group", "g-prod", "ask");
    await call({ target: "host", hostId: "h1", access: null });
    expect(set).toHaveBeenCalledWith("host", "h1", null);
    expect(context.queueSync).toHaveBeenCalledTimes(3);
    // 모르는 단계·없는 호스트·없는 볼트는 아무것도 하지 않는다.
    await call({ target: "host", hostId: "h1", access: "sometimes" });
    await call({ target: "host", hostId: "gone", access: "block" });
    await call({ target: "group", vaultId: "team-x", path: "prod", access: "block" });
    expect(set).toHaveBeenCalledTimes(3);
  });

  it("기록 없이 호스트 경로로만 있는 그룹은 고칠 수 있는 볼트면 기록으로 만들어 id 를 굳힌다", async () => {
    const editable = withRules();
    await editable.call({ target: "group", vaultId: "personal", path: "lab", access: "block" });
    const id = editable.set.mock.calls[0][1] as string;
    expect(id).toMatch(/^implicit-/);
    expect(editable.replaceAll).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id, path: "lab" })]),
    );
    const viewer = withRules({ editable: false });
    await viewer.call({ target: "group", vaultId: "personal", path: "lab", access: "block" });
    expect(viewer.set).toHaveBeenCalledWith("group", id, "block");
    expect(viewer.replaceAll).not.toHaveBeenCalled();
  });
});

describe("MCP 화면", () => {
  it("모든 창에 같은 작업 목록을 준다", () => {
    f.rows = [
      { id: "1", name: "run_command", host: "h" },
      { id: "2", name: "upload_file", host: "h" },
    ];
    const handler = f.handlers.get(ipcChannels.settings.mcpJobs)!;
    for (const id of [1, 2])
      expect(handler(from(win(id)), undefined)).toEqual(f.rows);
    expect(
      f.handlers.get(ipcChannels.settings.mcpSummary)!({
        sender: { id: 2, mainFrame: {} },
        senderFrame: {},
      }),
    ).toBeNull();
  });

  it("설정 파일은 메인이 만든 내용으로 저장 창을 거쳐 쓴다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-save-"));
    try {
      f.save.mockResolvedValue({
        canceled: false,
        filePath: path.join(dir, "mine"),
      });
      const result = await f.handlers.get(ipcChannels.settings.mcpSaveConfig)!(
        from(win(1)),
        "TOML",
      );
      expect(result).toEqual({
        canceled: false,
        savedPath: path.join(dir, "mine.toml"),
      });
      const text = fs.readFileSync(path.join(dir, "mine.toml"), "utf8");
      expect(text).toContain("# BEGIN Dolgate managed MCP");
      expect(text).toContain('"--socket","/tmp/dolgate-501-test/mcp.sock"');
      await expect(
        f.handlers.get(ipcChannels.settings.mcpSaveConfig)!(
          from(win(1)),
          "YAML",
        ),
      ).rejects.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MCP 를 켜는 OS", () => {
  it.each([
    ["darwin", "dolgate-mcp"],
    ["linux", "dolgate-mcp"],
    // Windows 의 브리지는 dolgate-mcp.exe 다.
    ["win32", "dolgate-mcp.exe"],
  ] as const)("%s 에서 켠다", (platform, bridge) => {
    onPlatform(platform);
    f.created = 0;
    register();
    expect(f.created).toBe(1);
    expect(path.basename(f.binary)).toBe(bridge);
    expect(
      f.handlers.get(ipcChannels.settings.mcpSummary)!(from(win(1))),
    ).toEqual({ ...f.summary, confirming: [] });
  });
});
