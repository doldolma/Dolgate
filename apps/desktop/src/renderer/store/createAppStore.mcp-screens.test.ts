// MCP 가 부탁한 원격 화면(RDP·VNC) 탭. 뒤에서 열고, 물어볼 것이 있으면 앞으로 꺼내고, 붙으면 탭으로 남긴다.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "@shared";
import { createAppStore } from "./createAppStore";
import { createMockApi } from "./createAppStore.test-support";
import { forgetMcpConnection, syncMcpConnections } from "./services/mcp-connections";
import {
  __resetReconnectOrchestratorForTest,
  isReconnecting,
  registerReconnectHandler,
  scheduleReconnect,
} from "./services/reconnect-orchestrator";
import { asSessionTabId } from "./utils/workspaces";
import { clearClosedHosts, popClosedHost } from "../lib/recently-closed-tabs";

const stamp = "2026-12-27T00:00:00.000Z";
const host = (id: string, kind: "rdp" | "vnc") =>
  ({
    id, kind, label: id, hostname: `${id}.internal`, port: 1, secretRef: null, groupName: null, createdAt: stamp, updatedAt: stamp,
  }) as unknown as HostRecord;

const settings = { mcpConnectionState: vi.fn(), mcpConnectionEnded: vi.fn() };

beforeEach(() => {
  for (const id of ["r1", "r2"]) forgetMcpConnection(id);
  settings.mcpConnectionState.mockReset();
  settings.mcpConnectionEnded.mockReset();
  Object.defineProperty(window, "dolssh", { configurable: true, value: { settings } });
});
// 이 시험이 끝나면 그 스토어는 더 보지 않는다(createAppStore.mcp.test.ts 와 같은 이유).
let stopWatching = () => {};
afterEach(() => {
  stopWatching();
  __resetReconnectOrchestratorForTest();
  Reflect.deleteProperty(window, "dolssh");
});

const connected = { desktopWidth: 1280, desktopHeight: 800, monitors: [] };
/** 답을 시험이 정하는 접속. */
function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise((yes, no) => ([resolve, reject] = [yes, no]));
  return { promise, resolve, reject };
}

async function setup() {
  const api = createMockApi();
  api.hosts.list = vi.fn().mockResolvedValue([host("win", "rdp"), host("mac", "vnc")]);
  const attempts: Array<ReturnType<typeof deferred>> = [];
  const connect = () => {
    attempts.push(deferred());
    return attempts.at(-1)!.promise;
  };
  api.rdp.connect = vi.fn(connect) as never;
  api.vnc.connect = vi.fn(connect) as never;
  const store = createAppStore(api);
  await store.getState().bootstrap();
  stopWatching = store.subscribe((state) => syncMcpConnections(state, store.setState));
  store.setState({ activeWorkspaceTab: "home" });
  const tab = (hostId = "win") => store.getState().tabs.find((item) => item.hostId === hostId);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const open = async (hostId = "win", requestId = "r1") => {
    void store.getState().openMcpConnection({ requestId, hostId });
    await vi.waitFor(() => expect(tab(hostId)?.mcpRequestId).toBe(requestId));
    await settle();
  };
  return { api, store, tab, settle, open, attempts, view: () => store.getState().activeWorkspaceTab };
}

describe("MCP remote screens", () => {
  it("opens behind the user's view, marked for the agent, and stays as a tab once it connects", async () => {
    const h = await setup();
    await h.open("win");
    await h.open("mac", "r2");
    expect(h.view()).toBe("home");
    const [win, mac] = [h.tab("win")!, h.tab("mac")!];
    expect(h.api.rdp.connect).toHaveBeenCalledWith(win.sessionId, "win", undefined, undefined, true);
    expect(h.api.vnc.connect).toHaveBeenCalledWith(mac.sessionId, "mac", undefined, true);

    for (const attempt of h.attempts) attempt.resolve(connected);
    await vi.waitFor(() => expect(h.tab("mac")?.status).toBe("connected"));
    expect(h.tab("win")).toMatchObject({ status: "connected", openedByAgent: true, sessionId: win.sessionId });
    expect(h.tab("win")?.mcpRequestId).toBeUndefined();
    expect(h.view()).toBe("home");
    // 붙은 것은 메인이 코어에게서 안다.
    expect(settings.mcpConnectionEnded).not.toHaveBeenCalled();
  });

  it("brings the tab forward to ask, keeps the mark through the retry, and goes back once it connects", async () => {
    const h = await setup();
    await h.open("win");
    h.attempts[0].resolve({ credentialsNeeded: { hostId: "win", reason: "missing", failure: "password-required", message: "" } });
    await vi.waitFor(() => expect(h.view()).toBe(asSessionTabId(h.tab()!.sessionId)));
    expect(settings.mcpConnectionState).toHaveBeenLastCalledWith({ requestId: "r1", waiting: "credentials_required" });

    void h.store.getState().submitCredentialRetry({ username: "me", password: "typed" });
    await vi.waitFor(() => expect(h.attempts).toHaveLength(2));
    expect(h.api.rdp.connect).toHaveBeenLastCalledWith(
      h.tab()!.sessionId, "win", undefined, { rdpSecrets: { username: "me", password: "typed", domain: "" } }, true,
    );
    h.attempts[1].resolve(connected);
    await vi.waitFor(() => expect(h.tab()?.status).toBe("connected"));
    expect(h.view()).toBe("home");
    expect(settings.mcpConnectionEnded).not.toHaveBeenCalled();
  });

  it("says that it waits for the certificate, or for the sign-in of the tunnel", async () => {
    const h = await setup();
    await h.open("win");
    const { sessionId } = h.tab()!;
    h.store.getState().setPendingRdpCertificatePrompt(sessionId, { sessionId } as never);
    expect(settings.mcpConnectionState).toHaveBeenLastCalledWith({ requestId: "r1", waiting: "certificate" });
    expect(h.view()).toBe(asSessionTabId(sessionId));
    h.store.getState().setPendingRdpCertificatePrompt(sessionId, null);
    expect(settings.mcpConnectionState).toHaveBeenLastCalledWith({ requestId: "r1", waiting: null });

    await h.open("mac", "r2");
    h.store.setState({
      pendingInteractiveAuths: [{ source: "vncTunnel", sessionId: h.tab("mac")!.sessionId } as never],
    });
    expect(settings.mcpConnectionState).toHaveBeenLastCalledWith({ requestId: "r2", waiting: "keyboard_interactive" });
  });

  it("knows a host key question that comes from the tunnel, not from the session", async () => {
    const h = await setup();
    await h.open("mac");
    const { sessionId } = h.tab("mac")!;
    h.store.setState({ pendingHostKeyPrompt: { sessionId: null, endpointId: `vnc:${sessionId}` } as never });
    expect(settings.mcpConnectionState).toHaveBeenLastCalledWith({ requestId: "r1", waiting: "host_key" });
    expect(h.view()).toBe(asSessionTabId(sessionId));
    h.store.setState({ pendingHostKeyPrompt: null });
    expect(settings.mcpConnectionState).toHaveBeenLastCalledWith({ requestId: "r1", waiting: null });
  });

  it("leaves a failed one as an ordinary tab that the user can retry as their own", async () => {
    const h = await setup();
    await h.open("mac");
    h.attempts[0].reject(new Error("connection refused"));
    await vi.waitFor(() => expect(h.tab("mac")?.status).toBe("error"));
    await vi.waitFor(() =>
      expect(settings.mcpConnectionEnded).toHaveBeenCalledWith({
        requestId: "r1", outcome: "failed", message: expect.stringContaining("connection refused"),
      }),
    );
    expect(h.tab("mac")).toMatchObject({ mcpRequestId: undefined, openedByAgent: undefined });
    void h.store.getState().retryVncConnection(h.tab("mac")!.sessionId);
    await vi.waitFor(() => expect(h.attempts).toHaveLength(2));
    expect(h.api.vnc.connect).toHaveBeenLastCalledWith(h.tab("mac")!.sessionId, "mac", undefined);
  });

  it("opens a new tab when the one that is left has failed", async () => {
    const h = await setup();
    await h.open("mac");
    h.attempts[0].reject(new Error("connection refused"));
    await vi.waitFor(() => expect(h.tab("mac")).toMatchObject({ status: "error", mcpRequestId: undefined }));
    void h.store.getState().openMcpConnection({ requestId: "r2", hostId: "mac" });
    await vi.waitFor(() => expect(h.attempts).toHaveLength(2));
    expect(h.store.getState().tabs.map((tab) => tab.mcpRequestId)).toEqual([undefined, "r2"]);
  });

  it("leaves the user where they are when they went to look at the tab themselves", async () => {
    const h = await setup();
    await h.open("win");
    const own = asSessionTabId(h.tab()!.sessionId);
    h.store.setState({ activeWorkspaceTab: own });
    h.attempts[0].resolve(connected);
    await vi.waitFor(() => expect(h.tab()?.status).toBe("connected"));
    expect(h.view()).toBe(own);
  });

  it("waits together with the user's own connection instead of opening another", async () => {
    const h = await setup();
    void h.store.getState().connectHost("win", 120, 32);
    await vi.waitFor(() => expect(h.attempts).toHaveLength(1));
    const { sessionId } = h.tab()!;
    expect(h.view()).toBe(asSessionTabId(sessionId));
    await h.open("win");
    expect(h.store.getState().tabs).toHaveLength(1);
    expect(h.attempts).toHaveLength(1);

    // MCP 가 그만둬도 사용자의 연결은 그대로다.
    await h.store.getState().cancelMcpConnection("r1");
    expect(h.tab()).toMatchObject({ sessionId, mcpRequestId: undefined });
    expect(h.api.rdp.disconnect).not.toHaveBeenCalled();

    await h.open("win", "r2");
    h.attempts[0].resolve(connected);
    await vi.waitFor(() => expect(h.tab()?.status).toBe("connected"));
    expect(h.tab()?.openedByAgent).toBeUndefined();
    expect(h.view()).toBe(asSessionTabId(sessionId));
  });

  it("removes its own tab without a trace when MCP withdraws it, and never connects afterwards", async () => {
    clearClosedHosts();
    const h = await setup();
    await h.open("win");
    const { sessionId } = h.tab()!;
    await h.store.getState().cancelMcpConnection("r1");
    expect(h.tab()).toBeUndefined();
    expect(h.api.rdp.disconnect).toHaveBeenCalledWith(sessionId);
    expect(h.view()).toBe("home");
    expect(popClosedHost()).toBeNull();
    expect(settings.mcpConnectionEnded).not.toHaveBeenCalled();
  });

  it("takes the tab away when the agent disconnects, stops its reconnect and keeps the user's view", async () => {
    const h = await setup();
    await h.open("win");
    h.attempts[0].resolve(connected);
    await vi.waitFor(() => expect(h.tab()?.status).toBe("connected"));
    const { sessionId, stableId } = h.tab()!;
    registerReconnectHandler("rdp", { renderScheduled: vi.fn(), perform: vi.fn(), renderGaveUp: vi.fn() });
    scheduleReconnect({ kind: "rdp", key: stableId });

    h.store.getState().changeAgentScreen({ type: "close", sessionId, hostId: "win" });
    expect(h.tab()).toBeUndefined();
    expect(isReconnecting(stableId)).toBe(false);
    expect(h.view()).toBe("home");
    // 세션은 메인이 끊는다.
    expect(h.api.rdp.disconnect).not.toHaveBeenCalled();
    h.store.getState().changeAgentScreen({ type: "close", sessionId: "unknown", hostId: "win" });
  });

  /** 에이전트가 연 탭이 끊겨 다시 붙는 중이 되게 한다. 시도는 시험이 하나씩 시킨다. */
  async function reconnecting(h: Awaited<ReturnType<typeof setup>>) {
    h.store.setState((state) => ({ settings: { ...state.settings, autoReconnectEnabled: true } }));
    registerReconnectHandler("vnc", {
      renderScheduled: (stableId) =>
        h.store.setState((state) => ({
          tabs: state.tabs.map((item) => (item.stableId === stableId ? { ...item, status: "connecting" as const } : item)),
        })),
      perform: vi.fn(),
      renderGaveUp: vi.fn(),
    });
    await h.open("mac");
    h.attempts[0].resolve(connected);
    await vi.waitFor(() => expect(h.tab("mac")?.status).toBe("connected"));
    h.store.getState().handleVncEvent({ type: "closed", sessionId: h.tab("mac")!.sessionId } as never);
    expect(h.tab("mac")?.status).toBe("connecting");
  }

  it("keeps waiting, and keeps the tab the agent's, when one attempt to reconnect fails", async () => {
    const h = await setup();
    await reconnecting(h);
    await h.open("mac", "r2");
    void h.store.getState().retryVncConnection(h.tab("mac")!.sessionId);
    await vi.waitFor(() => expect(h.attempts).toHaveLength(2));
    h.store.getState().handleVncEvent({ type: "error", sessionId: h.tab("mac")!.sessionId, message: "Connection refused (os error 61)" } as never);
    h.attempts[1].resolve({ failureReported: true });
    await h.settle();
    expect(settings.mcpConnectionEnded).not.toHaveBeenCalled();
    expect(h.tab("mac")).toMatchObject({ mcpRequestId: "r2", openedByAgent: true, status: "connecting" });

    void h.store.getState().retryVncConnection(h.tab("mac")!.sessionId);
    await vi.waitFor(() => expect(h.attempts).toHaveLength(3));
    expect(h.api.vnc.connect).toHaveBeenLastCalledWith(h.tab("mac")!.sessionId, "mac", undefined, true);

    // 더 다시 붙지 않으면 그때 실패를 알린다.
    registerReconnectHandler("vnc", { renderScheduled: vi.fn(), perform: vi.fn(), renderGaveUp: vi.fn() });
    __resetReconnectOrchestratorForTest();
    h.store.getState().handleVncEvent({ type: "error", sessionId: h.tab("mac")!.sessionId, message: "Connection refused (os error 61)" } as never);
    await vi.waitFor(() => expect(settings.mcpConnectionEnded).toHaveBeenCalledWith(expect.objectContaining({ requestId: "r2", outcome: "failed" })));
    expect(h.tab("mac")).toMatchObject({ mcpRequestId: undefined, openedByAgent: undefined });
  });

  it("stops the reconnect when MCP withdraws the request that waits for it", async () => {
    const h = await setup();
    await reconnecting(h);
    const { stableId, sessionId } = h.tab("mac")!;
    await h.open("mac", "r2");
    await h.store.getState().cancelMcpConnection("r2");
    expect(h.tab("mac")).toBeUndefined();
    expect(isReconnecting(stableId)).toBe(false);
    expect(h.api.vnc.disconnect).toHaveBeenCalledWith(sessionId);
  });

  it("finds the tab by its host when the agent leaves while it is reconnecting", async () => {
    const h = await setup();
    await reconnecting(h);
    const { stableId, sessionId } = h.tab("mac")!;
    // 다른 부탁이 그 탭을 기다리면 둔다.
    await h.open("mac", "r2");
    h.store.getState().changeAgentScreen({ type: "close", sessionId: "an older id", hostId: "mac" });
    expect(h.tab("mac")).toBeDefined();
    await h.store.getState().cancelMcpConnection("none");
    h.store.setState((state) => ({ tabs: state.tabs.map((item) => ({ ...item, mcpRequestId: undefined })) }));
    h.store.getState().changeAgentScreen({ type: "close", sessionId: "an older id", hostId: "mac" });
    expect(h.tab("mac")).toBeUndefined();
    expect(isReconnecting(stableId)).toBe(false);
    expect(h.api.vnc.disconnect).toHaveBeenCalledWith(sessionId);
  });

  it("makes the tab the user's own once the user works in it, also after a reconnect", async () => {
    const h = await setup();
    await h.open("win");
    h.attempts[0].resolve(connected);
    await vi.waitFor(() => expect(h.tab()?.status).toBe("connected"));
    const { sessionId } = h.tab()!;
    h.store.getState().changeAgentScreen({ type: "taken", sessionId });
    expect(h.tab()).toMatchObject({ sessionId, openedByAgent: undefined });
    void h.store.getState().retryRdpConnection(sessionId);
    await vi.waitFor(() => expect(h.attempts).toHaveLength(2));
    expect(vi.mocked(h.api.rdp.connect).mock.lastCall![4]).toBeUndefined();
    // 이제 에이전트가 떠나도 남는다.
    h.store.getState().changeAgentScreen({ type: "close", sessionId: h.tab()!.sessionId, hostId: "win" });
    expect(h.tab()).toBeDefined();
  });

  it("does not connect when the tab was closed while its network was coming up", async () => {
    const h = await setup();
    const ready = deferred();
    h.store.setState((state) => ({
      hosts: state.hosts.map((item) => (item.id === "mac" ? ({ ...item, tailnetId: "t1" } as HostRecord) : item)),
    }));
    h.api.tailnet.list = vi.fn().mockResolvedValue([{ id: "t1", label: "net" }]);
    h.api.tailnet.test = vi.fn(() => ready.promise) as never;
    void h.store.getState().openMcpConnection({ requestId: "r1", hostId: "mac" });
    await vi.waitFor(() => expect(h.api.tailnet.test).toHaveBeenCalled());
    await h.store.getState().cancelMcpConnection("r1");
    ready.resolve({ id: "t1", state: "running", ready: true });
    await h.settle();
    await h.settle();
    expect(h.api.vnc.connect).not.toHaveBeenCalled();
    expect(h.tab("mac")).toBeUndefined();
  });
});
