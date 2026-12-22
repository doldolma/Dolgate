import os from "node:os";
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ActivityLogRecord,
  ContainerActionLogMetadata,
  ContainerLifecycleLogMetadata,
  CoreEvent,
  CoreRequest,
  SessionLifecycleLogMetadata,
} from "@shared";
import { encodeControlFrame, encodeStreamFrame } from "./core-framing";
import { ipcChannels } from "../common/ipc-channels";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    getAppPath: () => "/tmp/dolssh",
    isPackaged: false,
  },
  BrowserWindow: class {},
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    existsSync: vi.fn(() => true),
  };
});

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

import { CoreManager } from "./core-manager";

function decodeControlFrame(
  buffer: Buffer,
): CoreRequest<Record<string, unknown>> {
  const metadataLength = buffer.readUInt32BE(1);
  return JSON.parse(
    buffer.subarray(9, 9 + metadataLength).toString("utf8"),
  ) as CoreRequest<Record<string, unknown>>;
}

function createFakeChildProcess() {
  const stdout = new EventEmitter() as EventEmitter & {
    setEncoding: ReturnType<typeof vi.fn>;
  };
  const stderr = new EventEmitter() as EventEmitter & {
    setEncoding: ReturnType<typeof vi.fn>;
  };
  stdout.setEncoding = vi.fn();
  stderr.setEncoding = vi.fn();

  const writes: Buffer[] = [];
  const child = new EventEmitter() as EventEmitter & {
    stdin: {
      writable: boolean;
      destroyed: boolean;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    };
    stdout: typeof stdout;
    stderr: typeof stderr;
    kill: ReturnType<typeof vi.fn>;
    exitCode: number | null;
    killed: boolean;
  };

  // 실제 stdin 과 같은 성질을 준다 — 종료는 stdin 을 먼저 닫고, 코어 매니저는 그것을 보고
  // 프레임 보내기를 멈춘다(writableCoreStdin).
  child.stdin = Object.assign(new EventEmitter(), {
    writable: true,
    destroyed: false,
    write: vi.fn((chunk: Uint8Array) => {
      // 닫힌 뒤의 쓰기는 실제 스트림처럼 던진다. 조용히 받아 주면 "종료 중에는 안 보낸다" 를
      // 테스트가 통과시켜 버린다(실기기에서 터진 그 오류를 못 잡는다).
      if (!child.stdin.writable) {
        const error = new Error("write after end") as Error & { code?: string };
        error.code = "ERR_STREAM_WRITE_AFTER_END";
        throw error;
      }
      writes.push(Buffer.from(chunk));
      return true;
    }),
    end: vi.fn(() => {
      child.stdin.writable = false;
    }),
  });
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = vi.fn((signal?: NodeJS.Signals) => {
    child.killed = true;
    child.emit("exit", 0, signal ?? null);
    return true;
  });
  child.exitCode = null;
  child.killed = false;

  return {
    child,
    writes,
    emitControl(event: CoreEvent<Record<string, unknown>>) {
      child.stdout.emit("data", encodeControlFrame(event));
    },
  };
}

function createFakeWindow(webContentsId: number) {
  const window = new EventEmitter() as EventEmitter & {
    webContents: { id: number; send: ReturnType<typeof vi.fn> };
    isDestroyed: () => boolean;
  };
  window.webContents = { id: webContentsId, send: vi.fn() };
  window.isDestroyed = () => false;
  return window;
}

// MCP 가 부탁한 연결: 연결 과정은 사람이 연 것과 같고(창이 붙는 것을 본다), 붙은 뒤로는 화면에서 가린다.
describe("CoreManager MCP connections", () => {
  it("knows when an endpoint such as a port forward waits for the user's answer", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();
    await manager.start();
    fakeProcess.emitControl({ type: "keyboardInteractiveChallenge", endpointId: "rule-1", payload: {} });
    expect(manager.endpointPrompt("rule-1")).toBe("keyboard_interactive");
    fakeProcess.emitControl({ type: "keyboardInteractiveResolved", endpointId: "rule-1", payload: {} });
    expect(manager.endpointPrompt("rule-1")).toBeUndefined();
    fakeProcess.emitControl({ type: "hostKeyTrustChallenge", endpointId: "rule-2", payload: {} });
    expect(manager.endpointPrompt("rule-2")).toBe("host_key");
    fakeProcess.emitControl({ type: "portForwardStarted", endpointId: "rule-2", payload: {} });
    expect(manager.endpointPrompt("rule-2")).toBeUndefined();
  });

  it("passes the core's failure code and failing jump depth with an MCP connection error", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();
    const window = createFakeWindow(102);
    manager.registerWindow(window as never);
    const events: unknown[] = [];
    manager.mcpSessionListeners.add((event) => {
      events.push(event);
    });
    const { sessionId } = await manager.runWithSessionOwner(102, () =>
      manager.runWithMcpRequest("req-2", () =>
        manager.connectLocalSession({ cols: 80, rows: 24, title: "nas" }),
      ),
    );
    fakeProcess.emitControl({
      type: "error",
      sessionId,
      payload: { message: "connection refused", failure: "refused", jumpDepth: 2 },
    });
    expect(events).toEqual([
      {
        type: "error",
        requestId: "req-2",
        sessionId,
        message: "connection refused",
        failure: "refused",
        jumpDepth: 2,
      },
    ]);
  });

  it("tags the session made for an MCP request and hides it once connected", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();
    const window = createFakeWindow(101);
    manager.registerWindow(window as never);
    const events: unknown[] = [];
    manager.mcpSessionListeners.add((event) => {
      events.push(event);
      return true;
    });

    const { sessionId } = await manager.runWithSessionOwner(101, () =>
      manager.runWithMcpRequest("req-1", () =>
        manager.connectLocalSession({ cols: 120, rows: 32, title: "nas" }),
      ),
    );
    // 붙기 전에는 사람이 연 탭과 같다 — 목록에 있고 창이 일을 받는다.
    expect(manager.listTabs(101).map((tab) => tab.sessionId)).toEqual([
      sessionId,
    ]);

    fakeProcess.emitControl({
      type: "connected",
      sessionId,
      payload: { status: "connected" },
    });
    // 창은 붙었다는 것을 받아야 그 탭을 가린다.
    expect(window.webContents.send).toHaveBeenCalledWith(
      ipcChannels.ssh.event,
      expect.objectContaining({ type: "connected", sessionId }),
    );
    expect(events).toEqual([
      { type: "connected", requestId: "req-1", sessionId, message: undefined },
    ]);
    expect(manager.isSessionHidden(sessionId)).toBe(true);
    expect(manager.listTabs(101)).toEqual([]);
    expect(manager.sessionStatus(sessionId)).toBe("connected");
    // 창의 답을 기다리는 흐름 제어를 끝낸다.
    const sent = fakeProcess.writes.map((frame) => decodeControlFrame(frame));
    expect(
      sent.some(
        (request) =>
          request.type === "flowStop" && request.sessionId === sessionId,
      ),
    ).toBe(true);

    // 가린 뒤의 출력과 일은 창에 가지 않고, 따로 받는 곳은 받는다.
    window.webContents.send.mockClear();
    const tapped: string[] = [];
    const untap = manager.tapSessionOutput(sessionId, (chunk) =>
      tapped.push(Buffer.from(chunk).toString("utf8")),
    );
    fakeProcess.child.stdout.emit(
      "data",
      encodeStreamFrame(
        { type: "data", sessionId },
        Buffer.from("hidden", "utf8"),
      ),
    );
    untap();
    fakeProcess.child.stdout.emit(
      "data",
      encodeStreamFrame(
        { type: "data", sessionId },
        Buffer.from("again", "utf8"),
      ),
    );
    expect(tapped).toEqual(["hidden"]);
    manager.flowStart(sessionId);
    fakeProcess.emitControl({
      type: "closed",
      sessionId,
      payload: { message: "bye" },
    });
    expect(window.webContents.send).not.toHaveBeenCalled();
    expect(events.at(-1)).toEqual({
      type: "closed",
      requestId: "req-1",
      sessionId,
      message: "bye",
    });
    expect(manager.isSessionHidden(sessionId)).toBe(false);
    const after = fakeProcess.writes.map((frame) => decodeControlFrame(frame));
    expect(after.filter((request) => request.type === "flowStart")).toEqual([]);
  });

  it("leaves sessions people open alone", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();
    const events: unknown[] = [];
    manager.mcpSessionListeners.add((event) => {
      events.push(event);
    });
    const { sessionId } = await manager.connectLocalSession({
      cols: 120,
      rows: 32,
      title: "me",
    });
    fakeProcess.emitControl({ type: "connected", sessionId, payload: {} });
    expect(events).toEqual([]);
    expect(manager.isSessionHidden(sessionId)).toBe(false);
    expect(manager.listTabs()).toHaveLength(1);
  });

  it("opens SFTP on an open session's connection and forgets it when the session closes it", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();
    const { sessionId } = await manager.connectLocalSession({
      cols: 120,
      rows: 32,
      title: "nas",
    });
    (
      manager as unknown as { tabs: Map<string, { hostId: string | null }> }
    ).tabs.get(sessionId)!.hostId = "host-1";
    fakeProcess.emitControl({ type: "connected", sessionId, payload: {} });
    await expect(
      manager.sftpAttach({ sessionId: "nope", endpointId: "e0", title: "x" }),
    ).rejects.toThrow();

    const attached = manager.sftpAttach({
      sessionId,
      endpointId: "e1",
      title: "nas",
    });
    let request: CoreRequest<Record<string, unknown>> | undefined;
    for (let i = 0; i < 20 && !request; i++) {
      await Promise.resolve();
      request = fakeProcess.writes
        .map((frame) => decodeControlFrame(frame))
        .find((item) => item.type === "sftpAttach");
    }
    expect(request).toMatchObject({
      type: "sftpAttach",
      endpointId: "e1",
      payload: { sessionId },
    });
    fakeProcess.emitControl({
      type: "sftpConnected",
      requestId: request!.id,
      endpointId: "e1",
      payload: {
        path: "/home/me",
        sudoStatus: "unavailable",
        homeResolved: true,
      },
    });
    expect(await attached).toMatchObject({
      id: "e1",
      hostId: "host-1",
      title: "nas",
      path: "/home/me",
    });
    expect(manager.sftpHome("e1")).toBe("/home/me");

    // 세션이 닫히면 코어가 그 위의 SFTP 를 닫는다 — 따로 닫는 사람이 없으니 기록도 치운다.
    const watched: string[] = [];
    const unwatch = manager.watchEndpointEvents("e1", (event) =>
      watched.push(event.type),
    );
    fakeProcess.emitControl({
      type: "sftpDisconnected",
      endpointId: "e1",
      payload: {},
    });
    unwatch();
    expect(watched).toEqual(["sftpDisconnected"]);
    expect(manager.sftpHome("e1")).toBeUndefined();
  });
  // 아무도 가져가지 않은 MCP 연결(부탁한 쪽이 그사이 그만뒀다·창이 다시 읽혔다)은 가리지 않고 보통 탭처럼 닫는다 —
  // 창이 닫힌 것을 봐야 붙은 채로 남은 탭이 생기지 않는다.
  it("closes a connection nobody took where the window can see it", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();
    const window = createFakeWindow(101);
    manager.registerWindow(window as never);
    manager.mcpSessionListeners.add(() => false);
    const { sessionId } = await manager.runWithSessionOwner(101, () =>
      manager.runWithMcpRequest("gone", () =>
        manager.connectLocalSession({ cols: 120, rows: 32, title: "nas" }),
      ),
    );
    fakeProcess.emitControl({
      type: "connected",
      sessionId,
      payload: { status: "connected" },
    });
    expect(manager.isSessionHidden(sessionId)).toBe(false);
    const sent = fakeProcess.writes.map((frame) => decodeControlFrame(frame));
    expect(
      sent.some(
        (request) =>
          request.type === "disconnect" && request.sessionId === sessionId,
      ),
    ).toBe(true);
    window.webContents.send.mockClear();
    fakeProcess.emitControl({ type: "closed", sessionId, payload: {} });
    expect(window.webContents.send).toHaveBeenCalledWith(
      ipcChannels.ssh.event,
      expect.objectContaining({ type: "closed", sessionId }),
    );
  });

  // 다 붙은 뒤에 세션 번호를 받는 탭(SSM 을 거치는 EC2 SSH 등)은 첫 '붙음' 을 놓친다. 가린 뒤에도 다시 알림은 그
  // 창에 한 번 가야 그 탭이 스스로 숨는다.
  it("sends the replayed connected event to the tab after hiding it", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();
    const window = createFakeWindow(101);
    manager.registerWindow(window as never);
    manager.mcpSessionListeners.add(() => true);
    const connecting = manager.runWithSessionOwner(101, () =>
      manager.runWithMcpRequest("req-ec2", () =>
        manager.connectAndAwaitReady({
          host: "10.0.0.5",
          port: 22,
          username: "ec2-user",
          authType: "password",
          password: "secret",
          cols: 120,
          rows: 32,
          title: "web",
          hostId: "ec2-1",
          hostLabel: "web",
          transport: "ssh",
        } as never),
      ),
    );
    let request: CoreRequest<Record<string, unknown>> | undefined;
    for (let i = 0; i < 50 && !request; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      request = fakeProcess.writes
        .map((frame) => decodeControlFrame(frame))
        .find((item) => item.type === "connect");
    }
    const sessionId = request!.sessionId!;
    fakeProcess.emitControl({
      type: "connected",
      sessionId,
      payload: { status: "connected" },
    });
    await connecting;
    expect(manager.isSessionHidden(sessionId)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const connected = window.webContents.send.mock.calls.filter(
      ([channel, event]) =>
        channel === ipcChannels.ssh.event &&
        (event as { type?: string; sessionId?: string }).type === "connected" &&
        (event as { sessionId?: string }).sessionId === sessionId,
    );
    expect(connected).toHaveLength(2);
  });

  // 가린 세션(MCP 가 쓰는 연결)은 창의 것이 아니다 — 창을 닫거나(macOS 는 앱이 남는다) 모든 창이 닫혀도 에이전트의
  // 일은 이어진다. 사람이 연 세션은 전처럼 닫는다.
  it("keeps hidden connections when the window closes", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();
    const window = createFakeWindow(101);
    manager.registerWindow(window as never);
    manager.mcpSessionListeners.add(() => true);
    const agent = await manager.runWithSessionOwner(101, () =>
      manager.runWithMcpRequest("req-1", () =>
        manager.connectLocalSession({ cols: 120, rows: 32, title: "nas" }),
      ),
    );
    const person = await manager.runWithSessionOwner(101, () =>
      manager.connectLocalSession({ cols: 120, rows: 32, title: "me" }),
    );
    for (const sessionId of [agent.sessionId, person.sessionId])
      fakeProcess.emitControl({
        type: "connected",
        sessionId,
        payload: { status: "connected" },
      });
    const disconnects = () =>
      fakeProcess.writes
        .map((frame) => decodeControlFrame(frame))
        .filter((request) => request.type === "disconnect")
        .map((request) => request.sessionId);
    window.emit("closed");
    expect(disconnects()).toEqual([person.sessionId]);
    manager.disconnectAllSessions();
    expect(disconnects()).not.toContain(agent.sessionId);
    expect(manager.sessionStatus(agent.sessionId)).toBe("connected");
  });
});
