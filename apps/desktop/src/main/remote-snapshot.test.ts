import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CoreFrameParser, encodeControlFrameOf, encodeStreamFrame } from "./core-framing";
import { rdpAdapter, vncAdapter } from "./external-mcp/desktop/adapter";
import { RdpManager } from "./rdp-manager";
import { PendingSnapshots, ScreenClosedError, type RemoteScreenEvent } from "./remote-snapshot";
import { VncManager } from "./vnc-manager";

/** 가짜 코어. 받은 부탁을 모으고, 넣어 준 답을 흘린다. */
function fakeCore() {
  const exits: Array<(code: number) => void> = [];
  const parser = new CoreFrameParser();
  const asked: Array<Record<string, any>> = [];
  const stdin = new PassThrough();
  stdin.on("data", (chunk: Buffer) => {
    for (const frame of parser.push(chunk)) asked.push(frame.metadata as never);
  });
  const stdout = new PassThrough();
  const child = {
    stdin,
    stdout,
    stderr: new PassThrough(),
    kill: vi.fn(),
    on: (event: string, handler: (code: number) => void) => {
      if (event === "exit") exits.push(handler);
      return child;
    },
  } as unknown as ChildProcessWithoutNullStreams;
  return {
    asked,
    child,
    exit: () => exits.forEach((handler) => handler(1)),
    tell: (message: object) => stdout.write(encodeControlFrameOf(message)),
    stream: (message: object, bytes = new Uint8Array()) =>
      stdout.write(encodeStreamFrame(message as never, bytes)),
  };
}

const launch = { command: "core", args: [], cwd: "." };
const lifecycle = { hostId: "h", hostLabel: "H", title: "H", connectionDetails: null };
const settle = () => new Promise((resolve) => setImmediate(resolve));

const kinds = {
  rdp: {
    open: async (core: ReturnType<typeof fakeCore>) => {
      const manager = new RdpManager({ getWindows: () => [], resolveLaunchConfig: () => launch, spawnProcess: () => core.child });
      const connecting = manager.connect("s", { monitors: [{ width: 1280, height: 800, primary: true }] } as never, lifecycle);
      core.tell({ type: "connected", requestId: "rdp-1", sessionId: "s", payload: { desktopWidth: 1280, desktopHeight: 800, monitors: [] } });
      await connecting;
      return manager;
    },
  },
  vnc: {
    open: async (core: ReturnType<typeof fakeCore>) => {
      const manager = new VncManager({ getWindows: () => [], resolveLaunchConfig: () => launch, spawnProcess: () => core.child });
      const connecting = manager.connect({ sessionId: "s", host: "10.0.0.5", port: 5900 }, lifecycle);
      core.tell({ type: "connected", requestId: "vnc-1", sessionId: "s", payload: { desktopWidth: 1280, desktopHeight: 800, name: "" } });
      await connecting;
      return manager;
    },
  },
};

describe.each(["rdp", "vnc"] as const)("원격 화면 뜨기(%s)", (kind) => {
  let core: ReturnType<typeof fakeCore>;
  let manager: RdpManager | VncManager;
  let heard: RemoteScreenEvent["type"][];
  const last = () => core.asked.at(-1)!;

  beforeEach(async () => {
    core = fakeCore();
    manager = await kinds[kind].open(core);
    heard = [];
    manager.screenListeners.add((event) => heard.push(event.type));
  });
  afterEach(() => vi.useRealTimers());

  it("부탁을 그대로 보내고 그림과 달라진 칸 수를 받는다", async () => {
    const request = { region: { x: 1, y: 2, width: 3, height: 4 }, since: 5, mark: 6, image: { side: 1568, patches: 1568 } };
    const answer = manager.snapshot("s", request);
    await settle();
    expect(last()).toMatchObject({ type: `${kind}Snapshot`, sessionId: "s", payload: request });

    core.stream(
      {
        type: `${kind}Snapshot`, requestId: last().id, sessionId: "s", desktopWidth: 1280, desktopHeight: 800, painted: true,
        changedTiles: 7, image: { area: request.region, width: 3, height: 4 },
      },
      Buffer.from("png"),
    );
    const snapshot = await answer;
    expect(snapshot).toMatchObject({ desktopWidth: 1280, desktopHeight: 800, painted: true, changedTiles: 7 });
    expect(snapshot.image).toMatchObject({ area: request.region, width: 3, height: 4 });
    expect(Buffer.from(snapshot.image!.png).toString()).toBe("png");
  });

  it("코어가 못 한다고 하면 그 까닭으로 끝난다", async () => {
    const answer = manager.snapshot("s", {});
    await settle();
    core.tell({ type: "snapshotFailed", requestId: last().id, sessionId: "s", payload: { message: "no such mark" } });
    await expect(answer).rejects.toThrow("no such mark");
  });

  it("코어가 답하지 않으면 기다리다 그만둔다", async () => {
    vi.useFakeTimers();
    const answer = manager.snapshot("s", {});
    const failed = expect(answer).rejects.toThrow("did not answer in time");
    await vi.advanceTimersByTimeAsync(15_000);
    await failed;
  });

  it("기다리는 동안 세션이 끝나면 바로 끝난다", async () => {
    const answer = manager.snapshot("s", {});
    core.tell({ type: "closed", sessionId: "s", payload: {} });
    await expect(answer).rejects.toBeInstanceOf(ScreenClosedError);
    await expect(manager.snapshot("s", {})).rejects.toBeInstanceOf(ScreenClosedError);
    expect(heard).toEqual(["closed"]);
    expect(manager.hostOf("s")).toBeUndefined();
  });

  it("오류로 끝난 세션과 죽은 코어도 끝난 것으로 알린다", async () => {
    const first = manager.snapshot("s", {});
    core.tell({ type: "error", sessionId: "s", payload: { message: "broken" } });
    if (kind === "rdp") core.tell({ type: "closed", sessionId: "s", payload: {} });
    await expect(first).rejects.toBeInstanceOf(ScreenClosedError);
    expect(heard).toEqual(["closed"]);

    core = fakeCore();
    manager = await kinds[kind].open(core);
    const second = manager.snapshot("s", {});
    core.exit();
    await expect(second).rejects.toBeInstanceOf(ScreenClosedError);
  });

  it("그려진 것과 크기가 바뀐 것을 알린다", async () => {
    core.stream({ type: `${kind}Frame`, sessionId: "s", x: 0, y: 0, width: 1, height: 1 }, new Uint8Array(4));
    core.tell({ type: "resized", sessionId: "s", payload: { desktopWidth: 800, desktopHeight: 600, monitors: [] } });
    await settle();
    expect(heard).toEqual(["changed", "resized"]);
  });

  it("호스트에 붙어 있는 세션만 준다 — 끊으라고 한 것은 아니다", () => {
    expect(manager.connectedSessionsOf("h")).toEqual(["s"]);
    expect(manager.connectedSessionsOf("other")).toEqual([]);
    manager.disconnect("s");
    expect(manager.connectedSessionsOf("h")).toEqual([]);
  });

  it("원격에서 복사한 글이 어느 세션의 것인지 알린다", async () => {
    const copied = vi.fn();
    manager.onRemoteClipboardText = copied;
    core.tell({ type: kind === "rdp" ? "clipboardText" : "clipboard", sessionId: "s", payload: { text: "hi" } });
    await settle();
    expect(copied).toHaveBeenCalledWith("hi", "s");
  });

  it("에이전트의 조작은 이 관리자를 거쳐 그 세션의 코어로 간다", async () => {
    const screen = kind === "rdp" ? rdpAdapter(manager as RdpManager) : vncAdapter(manager as VncManager);
    expect([screen.kind, screen.sessionsOf("h"), screen.hostOf("s")]).toEqual([kind, ["s"], "h"]);
    expect([screen.size("s"), screen.size("gone")]).toEqual([{ width: 1280, height: 800 }, null]);

    const told: RemoteScreenEvent[] = [];
    const stop = screen.subscribe((event) => told.push(event));
    core.stream({ type: `${kind}Frame`, sessionId: "s", x: 0, y: 0, width: 1, height: 1 }, new Uint8Array(4));
    await settle();
    expect(told).toEqual([{ type: "changed", sessionId: "s" }]);
    stop();

    screen.send("s", screen.encode([{ kind: "move", x: 3, y: 4 }]));
    screen.setClipboard("s", "글");
    screen.disconnect("s");
    await settle();
    expect(core.asked.slice(-3)).toMatchObject([
      { type: `${kind}Input`, sessionId: "s", payload: { events: [{ kind: "mouseMove", x: 3, y: 4 }] } },
      { type: `${kind}Clipboard`, sessionId: "s", payload: { text: "글" } },
      { type: kind === "rdp" ? "disconnect" : "disconnectVnc", sessionId: "s" },
    ]);
    expect(told).toHaveLength(1);
  });
});

it("끝난 세션의 부탁만 끝내고, 답한 부탁은 다시 끝나지 않는다", async () => {
  vi.useFakeTimers();
  try {
    const pending = new PendingSnapshots();
    const [first, second] = [pending.wait("a", "one"), pending.wait("b", "two")];
    const ended = expect(first).rejects.toBeInstanceOf(ScreenClosedError);
    pending.close("one");
    await ended;
    pending.resolve({ requestId: "b", desktopWidth: 8, desktopHeight: 6, painted: true } as never, new Uint8Array());
    expect(await second).toMatchObject({ desktopWidth: 8, desktopHeight: 6, painted: true });
    // 기다리는 시계도 함께 거둔다.
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
