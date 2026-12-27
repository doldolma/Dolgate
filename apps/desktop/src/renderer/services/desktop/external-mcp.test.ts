import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpAgentScreenChange } from "../../../common/external-mcp";
import { subscribeMcpConnections } from "./external-mcp";

type Settings = NonNullable<Window["dolssh"]>["settings"];

function install(settings: Partial<Settings>) {
  Object.defineProperty(window, "dolssh", {
    configurable: true,
    value: { settings },
  });
}

afterEach(() => {
  Reflect.deleteProperty(window, "dolssh");
});

describe("MCP 연결 부탁 받기", () => {
  it("막 뜬 창이면 쌓인 부탁을 함께 받고, 그 뒤의 부탁과 그만두라는 알림도 받는다", async () => {
    let open!: (request: { requestId: string; hostId: string }) => void;
    let cancel!: (requestId: string) => void;
    let screenChanged!: (change: McpAgentScreenChange) => void;
    const offOpen = vi.fn();
    const offCancel = vi.fn();
    const offScreen = vi.fn();
    install({
      onMcpOpenConnection: (fn) => {
        open = fn;
        return offOpen;
      },
      onMcpCancelConnection: (fn) => {
        cancel = fn;
        return offCancel;
      },
      onMcpAgentScreen: (fn) => {
        screenChanged = fn;
        return offScreen;
      },
      mcpPendingConnections: vi
        .fn()
        .mockResolvedValue([{ requestId: "r0", hostId: "h0" }]),
    });
    const handlers = { open: vi.fn(), cancel: vi.fn(), screenChanged: vi.fn() };
    const stop = subscribeMcpConnections(handlers);
    await vi.waitFor(() =>
      expect(handlers.open).toHaveBeenCalledWith({
        requestId: "r0",
        hostId: "h0",
      }),
    );
    open({ requestId: "r1", hostId: "h1" });
    expect(handlers.open).toHaveBeenLastCalledWith({
      requestId: "r1",
      hostId: "h1",
    });
    cancel("r1");
    expect(handlers.cancel).toHaveBeenCalledWith("r1");
    screenChanged({ type: "close", sessionId: "s1", hostId: "h1" });
    expect(handlers.screenChanged).toHaveBeenCalledWith({ type: "close", sessionId: "s1", hostId: "h1" });
    stop();
    expect(offScreen).toHaveBeenCalled();
    expect(offOpen).toHaveBeenCalled();
    expect(offCancel).toHaveBeenCalled();
  });

  it("가져갈 부탁이 있다는 알림을 받으면 메인이 들고 있는 부탁을 가져간다", async () => {
    let waiting!: () => void;
    const offWaiting = vi.fn();
    const pending = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ requestId: "r2", hostId: "h2" }]);
    install({
      onMcpConnectionsWaiting: (fn) => {
        waiting = fn;
        return offWaiting;
      },
      mcpPendingConnections: pending,
    });
    const handlers = { open: vi.fn(), cancel: vi.fn(), screenChanged: vi.fn() };
    const stop = subscribeMcpConnections(handlers);
    await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
    expect(handlers.open).not.toHaveBeenCalled();
    waiting();
    await vi.waitFor(() =>
      expect(handlers.open).toHaveBeenCalledWith({
        requestId: "r2",
        hostId: "h2",
      }),
    );
    stop();
    expect(offWaiting).toHaveBeenCalled();
  });

  it("예전 메인이라 통로가 없거나 가져갈 것이 없으면 아무것도 열지 않는다", async () => {
    const handlers = { open: vi.fn(), cancel: vi.fn(), screenChanged: vi.fn() };
    install({});
    subscribeMcpConnections(handlers)();
    install({
      mcpPendingConnections: vi
        .fn()
        .mockRejectedValue(new Error("No handler registered")),
    });
    subscribeMcpConnections(handlers)();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handlers.open).not.toHaveBeenCalled();
  });
});
