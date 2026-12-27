// MCP 가 부탁한 연결 탭. 연결 과정은 사람이 호스트를 눌렀을 때와 같고, 이 시험은 그 탭을 MCP 에 맞게 다루는 것만
// 본다 — 뒤에서 열기, 사람이 필요하면 앞으로 꺼내기, 붙으면 가리기(끊지 않는다), 실패·닫기 알리기.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppStore } from "./createAppStore";
import { createMockApi } from "./createAppStore.test-support";
import {
  forgetMcpConnection,
  mcpWaitingOf,
  syncMcpConnections,
} from "./services/mcp-connections";
import { asSessionTabId } from "./utils/workspaces";
import { clearClosedHosts, popClosedHost } from "../lib/recently-closed-tabs";

const settings = {
  mcpConnectionState: vi.fn(),
  mcpConnectionEnded: vi.fn(),
};

beforeEach(() => {
  // 지켜보는 부탁은 모듈에 남는다 — 앞선 시험의 부탁이 이 시험에서 '그만뒀음' 으로 알려지지 않게 지운다.
  for (const id of ["r1", "r2", "r9", "bg", "fg", "busy", "w", "u1", "u2"])
    forgetMcpConnection(id);
  settings.mcpConnectionState.mockReset();
  settings.mcpConnectionEnded.mockReset();
  Object.defineProperty(window, "dolssh", {
    configurable: true,
    value: { settings },
  });
});

/** 이 시험이 끝나면 그 스토어는 더 보지 않는다. 앞 시험의 스토어가 늦게 바뀌면 지금 시험의 부탁이 '그만뒀음' 으로 지워진다. */
const watching: Array<() => void> = [];
const watch = (store: ReturnType<typeof createAppStore>) =>
  watching.push(store.subscribe((state) => syncMcpConnections(state, store.setState)));
afterEach(() => {
  for (const stop of watching.splice(0)) stop();
  Reflect.deleteProperty(window, "dolssh");
});

async function setup() {
  const api = createMockApi();
  const store = createAppStore(api);
  await store.getState().bootstrap();
  watch(store);
  const before = store.getState().activeWorkspaceTab;
  await store
    .getState()
    .openMcpConnection({ requestId: "r1", hostId: "host-1" });
  const tab = store.getState().tabs.find((item) => item.mcpRequestId === "r1")!;
  return { api, store, before, sessionId: tab.sessionId };
}

describe("MCP connection tabs", () => {
  it("opens the host like a person would, in the background, and hides the tab once it connects", async () => {
    const { api, store, before, sessionId } = await setup();
    expect(store.getState().activeWorkspaceTab).toBe(before);
    expect(store.getState().tabStrip).toContainEqual({
      kind: "session",
      sessionId,
    });
    expect(api.ssh.connect).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "host-1", mcpRequestId: "r1" }),
    );
    store.getState().handleCoreEvent({
      type: "connected",
      sessionId,
      payload: { status: "connected" },
    });
    expect(
      store.getState().tabs.some((tab) => tab.sessionId === sessionId),
    ).toBe(false);
    expect(store.getState().tabStrip).not.toContainEqual({
      kind: "session",
      sessionId,
    });
    // 끊지 않는다 — 메인이 그 연결을 MCP 에 넘긴다.
    expect(api.ssh.disconnect).not.toHaveBeenCalled();
    expect(settings.mcpConnectionEnded).not.toHaveBeenCalled();
    expect(store.getState().activeWorkspaceTab).toBe(before);
  });

  it("brings the tab forward while it waits for a person and goes back when it connects", async () => {
    const { store, before, sessionId } = await setup();
    store.getState().handleCoreEvent({
      type: "keyboardInteractiveChallenge",
      sessionId,
      payload: {
        challengeId: "c1",
        instruction: "Enter code",
        prompts: [{ label: "Code", echo: false }],
      },
    });
    expect(settings.mcpConnectionState).toHaveBeenLastCalledWith({
      requestId: "r1",
      waiting: "keyboard_interactive",
    });
    expect(store.getState().activeWorkspaceTab).toBe(asSessionTabId(sessionId));
    store.getState().handleCoreEvent({
      type: "keyboardInteractiveResolved",
      sessionId,
      payload: { challengeId: "c1" },
    });
    expect(settings.mcpConnectionState).toHaveBeenLastCalledWith({
      requestId: "r1",
      waiting: null,
    });
    store.getState().handleCoreEvent({
      type: "connected",
      sessionId,
      payload: { status: "connected" },
    });
    expect(store.getState().activeWorkspaceTab).toBe(before);
  });

  it("leaves a failed connection as an ordinary tab with its failure screen and reports the failure", async () => {
    const { store, sessionId } = await setup();
    store.getState().handleCoreEvent({
      type: "error",
      sessionId,
      payload: { message: "connection refused" },
    });
    await vi.waitFor(() =>
      expect(settings.mcpConnectionEnded).toHaveBeenCalledWith({
        requestId: "r1",
        outcome: "failed",
        message: "connection refused",
      }),
    );
    const tab = store
      .getState()
      .tabs.find((item) => item.sessionId === sessionId);
    expect(tab).toMatchObject({ status: "error" });
    expect(tab?.mcpRequestId).toBeUndefined();
  });

  // 다른 세션 탭이 열려 있어도, 가린 MCP 탭 때문에 보던 화면이 그 탭으로 옮겨 가지 않는다.
  it("keeps the user's view when hiding the tab while other session tabs are open", async () => {
    const api = createMockApi();
    const store = createAppStore(api);
    await store.getState().bootstrap();
    watch(store);
    await store.getState().connectHost("host-1", 120, 32);
    store.setState({ activeWorkspaceTab: "home" });

    // 뒤에서 붙은 탭.
    await store
      .getState()
      .openMcpConnection({ requestId: "bg", hostId: "host-1" });
    const background = store
      .getState()
      .tabs.find((tab) => tab.mcpRequestId === "bg")!;
    store.getState().handleCoreEvent({
      type: "connected",
      sessionId: background.sessionId,
      payload: { status: "connected" },
    });
    expect(store.getState().activeWorkspaceTab).toBe("home");

    // 사람을 기다리느라 앞으로 꺼냈던 탭 — 붙으면 꺼내기 전 화면으로 돌아간다.
    await store
      .getState()
      .openMcpConnection({ requestId: "fg", hostId: "host-1" });
    const asked = store
      .getState()
      .tabs.find((tab) => tab.mcpRequestId === "fg")!;
    store.getState().handleCoreEvent({
      type: "keyboardInteractiveChallenge",
      sessionId: asked.sessionId,
      payload: {
        challengeId: "c",
        instruction: "",
        prompts: [{ label: "Code", echo: false }],
      },
    });
    expect(store.getState().activeWorkspaceTab).toBe(
      asSessionTabId(asked.sessionId),
    );
    store.getState().handleCoreEvent({
      type: "connected",
      sessionId: asked.sessionId,
      payload: { status: "connected" },
    });
    expect(store.getState().activeWorkspaceTab).toBe("home");
    expect(store.getState().tabs).toHaveLength(1);
  });

  it("returns to the user's view when they close a failed tab that had been brought forward", async () => {
    const { store, before, sessionId } = await setup();
    store.getState().handleCoreEvent({
      type: "keyboardInteractiveChallenge",
      sessionId,
      payload: {
        challengeId: "c",
        instruction: "",
        prompts: [{ label: "Code", echo: false }],
      },
    });
    expect(store.getState().activeWorkspaceTab).toBe(asSessionTabId(sessionId));
    store.getState().handleCoreEvent({
      type: "error",
      sessionId,
      payload: { message: "connection reset" },
    });
    // 실패 화면이 남은 사람의 탭이다. 닫으면 보던 곳으로 돌아간다.
    await vi.waitFor(() =>
      expect(
        store.getState().tabs.find((tab) => tab.sessionId === sessionId),
      ).toMatchObject({ status: "error", mcpRequestId: undefined }),
    );
    await store.getState().disconnectTab(sessionId);
    store.getState().handleCoreEvent({
      type: "closed",
      sessionId,
      payload: { message: "closed" },
    });
    expect(
      store.getState().tabs.some((tab) => tab.sessionId === sessionId),
    ).toBe(false);
    expect(store.getState().activeWorkspaceTab).toBe(before);
  });

  it("keeps the request when the user retries with another password in the tab", async () => {
    const { api, store, sessionId } = await setup();
    store.getState().handleCoreEvent({
      type: "error",
      sessionId,
      payload: { message: "authentication failed" },
    });
    expect(settings.mcpConnectionState).toHaveBeenLastCalledWith({
      requestId: "r1",
      waiting: "credentials_required",
    });
    // 다시 시도는 탭을 새 대기 탭으로 바꾼다 — 그 탭도 MCP 의 부탁이다.
    await store
      .getState()
      .submitCredentialRetry({ username: "ubuntu", password: "right" });
    const retried = store
      .getState()
      .tabs.find((tab) => tab.mcpRequestId === "r1");
    expect(retried).toBeDefined();
    expect(retried?.sessionId).not.toBe(sessionId);
    expect(settings.mcpConnectionEnded).not.toHaveBeenCalled();
    expect(api.ssh.connect).toHaveBeenLastCalledWith(
      expect.objectContaining({ mcpRequestId: "r1" }),
    );
    store.getState().handleCoreEvent({
      type: "connected",
      sessionId: retried!.sessionId,
      payload: { status: "connected" },
    });
    expect(
      store.getState().tabs.some((tab) => tab.sessionId === retried!.sessionId),
    ).toBe(false);
    expect(settings.mcpConnectionEnded).not.toHaveBeenCalled();
  });

  it("reports a cancellation when the user closes the tab, but not when MCP withdraws it", async () => {
    const { store, sessionId } = await setup();
    await store.getState().disconnectTab(sessionId);
    // 메인이 끊었다고 알리면 탭이 사라진다.
    store.getState().handleCoreEvent({
      type: "closed",
      sessionId,
      payload: { message: "client requested disconnect" },
    });
    expect(settings.mcpConnectionEnded).toHaveBeenCalledWith({
      requestId: "r1",
      outcome: "cancelled",
    });

    settings.mcpConnectionEnded.mockReset();
    await store
      .getState()
      .openMcpConnection({ requestId: "r2", hostId: "host-1" });
    const second = store
      .getState()
      .tabs.find((item) => item.mcpRequestId === "r2")!;
    await store.getState().cancelMcpConnection("r2");
    store.getState().handleCoreEvent({
      type: "closed",
      sessionId: second.sessionId,
      payload: { message: "client requested disconnect" },
    });
    expect(
      store.getState().tabs.some((tab) => tab.sessionId === second.sessionId),
    ).toBe(false);
    expect(settings.mcpConnectionEnded).not.toHaveBeenCalled();
  });

  it("tells MCP right away when the host is not in this window", async () => {
    const api = createMockApi();
    const store = createAppStore(api);
    await store.getState().bootstrap();
    await store
      .getState()
      .openMcpConnection({ requestId: "r9", hostId: "missing" });
    expect(settings.mcpConnectionEnded).toHaveBeenCalledWith({
      requestId: "r9",
      outcome: "failed",
      message: expect.any(String),
    });
    expect(api.ssh.connect).not.toHaveBeenCalled();
  });
  const challenge = (
    store: Awaited<ReturnType<typeof setup>>["store"],
    sessionId: string,
    challengeId: string,
  ) =>
    store.getState().handleCoreEvent({
      type: "keyboardInteractiveChallenge",
      sessionId,
      payload: {
        challengeId,
        instruction: "",
        prompts: [{ label: "Code", echo: false }],
      },
    });
  const resolve = (
    store: Awaited<ReturnType<typeof setup>>["store"],
    sessionId: string,
    challengeId: string,
  ) => {
    store.getState().handleCoreEvent({
      type: "keyboardInteractiveResolved",
      sessionId,
      payload: { challengeId },
    });
    store.getState().handleCoreEvent({
      type: "connected",
      sessionId,
      payload: { status: "connected" },
    });
  };

  // 에이전트가 붙는 중인 호스트를 사람이 눌러도 사람의 연결이 따로 열린다 — 에이전트 탭으로 가면, 그 탭은 붙자마자
  // 숨어 버린다.
  it("opens the person's own tab when they click a host the agent is connecting to", async () => {
    const api = createMockApi();
    const store = createAppStore(api);
    await store.getState().bootstrap();
    watch(store);
    // 에이전트의 연결은 아직 붙는 중이다(사람이 OTP·비밀번호를 넣기 전).
    const connect = vi.mocked(api.ssh.connect);
    const answered = connect.getMockImplementation();
    connect.mockImplementationOnce(() => new Promise(() => undefined));
    void store
      .getState()
      .openMcpConnection({ requestId: "busy", hostId: "host-1" });
    await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
    if (answered) connect.mockImplementation(answered);
    store.setState({ activeWorkspaceTab: "home" });
    await store.getState().connectHost("host-1", 120, 32);
    const mine = store
      .getState()
      .tabs.filter((tab) => tab.hostId === "host-1" && !tab.mcpRequestId);
    expect(mine).toHaveLength(1);
    expect(store.getState().activeWorkspaceTab).toBe(
      asSessionTabId(mine[0].sessionId),
    );
    expect(api.ssh.connect).toHaveBeenCalledTimes(2);
  });

  // 메인이 그만두게 한 탭은 사람이 닫은 것이 아니다 — 앞에 꺼내 두었어도 보던 곳으로 돌아가고, 닫은 탭 다시 열기에
  // 들어가지 않는다.
  it("withdraws a tab without moving the user's view or remembering it as closed", async () => {
    clearClosedHosts();
    const { api, store } = await setup();
    await store.getState().connectHost("host-1", 120, 32);
    store.setState({ activeWorkspaceTab: "home" });
    await store
      .getState()
      .openMcpConnection({ requestId: "w", hostId: "host-1" });
    const waiting = store
      .getState()
      .tabs.find((tab) => tab.mcpRequestId === "w")!;
    challenge(store, waiting.sessionId, "c");
    expect(store.getState().activeWorkspaceTab).toBe(
      asSessionTabId(waiting.sessionId),
    );
    await store.getState().cancelMcpConnection("w");
    expect(store.getState().activeWorkspaceTab).toBe("home");
    expect(
      store.getState().tabs.some((tab) => tab.mcpRequestId === "w"),
    ).toBe(false);
    expect(popClosedHost()).toBeNull();
    expect(settings.mcpConnectionEnded).not.toHaveBeenCalled();
    expect(api.ssh.disconnect).toHaveBeenCalledWith(waiting.sessionId);
  });

  // 사용자 이름이 빈 호스트는 사람 연결처럼 먼저 묻는다. 묻는 동안 사람을 기다리고, 넣으면 뒤에서 연결한다. 물음을
  // 닫으면 그만둔 것이다.
  it("asks for a missing username first and connects in the background once it is entered", async () => {
    const api = createMockApi();
    const store = createAppStore(api);
    await store.getState().bootstrap();
    watch(store);
    const host = store.getState().hosts.find((item) => item.id === "host-1")!;
    store.setState({
      hosts: store
        .getState()
        .hosts.map((item) =>
          item.id === "host-1" ? { ...host, username: "" } : item,
        ),
    });
    vi.mocked(api.hosts.setLoginUsername).mockResolvedValue({
      ...host,
      username: "me",
    } as never);
    const before = store.getState().activeWorkspaceTab;
    await store
      .getState()
      .openMcpConnection({ requestId: "u1", hostId: "host-1" });
    expect(store.getState().pendingMissingUsernamePrompt).toMatchObject({
      hostId: "host-1",
      mcpRequestId: "u1",
    });
    expect(api.ssh.connect).not.toHaveBeenCalled();
    expect(settings.mcpConnectionState).toHaveBeenLastCalledWith({
      requestId: "u1",
      waiting: "user_input",
    });
    await store.getState().submitMissingUsernamePrompt({ username: "me" });
    expect(api.ssh.connect).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "host-1", mcpRequestId: "u1" }),
    );
    expect(store.getState().activeWorkspaceTab).toBe(before);
    expect(settings.mcpConnectionEnded).not.toHaveBeenCalled();

    store.setState({
      hosts: store
        .getState()
        .hosts.map((item) =>
          item.id === "host-1" ? { ...host, username: "" } : item,
        ),
    });
    await store
      .getState()
      .openMcpConnection({ requestId: "u2", hostId: "host-1" });
    store.getState().dismissPendingMissingUsernamePrompt();
    expect(settings.mcpConnectionEnded).toHaveBeenCalledWith({
      requestId: "u2",
      outcome: "cancelled",
    });
  });

  // 사람을 기다리는 탭이 둘이면 차례로 앞에 나오고, 둘 다 끝나면 원래 보던 곳으로 돌아간다 — 서로를 돌아갈 화면으로
  // 가리키지 않는다.
  it("returns to the original view after two tabs waited for a person in turn", async () => {
    const { store, sessionId: first } = await setup();
    await store.getState().connectHost("host-1", 120, 32);
    store.setState({ activeWorkspaceTab: "home" });
    await store
      .getState()
      .openMcpConnection({ requestId: "r2", hostId: "host-1" });
    const second = store
      .getState()
      .tabs.find((tab) => tab.mcpRequestId === "r2")!.sessionId;
    challenge(store, first, "c1");
    expect(store.getState().activeWorkspaceTab).toBe(asSessionTabId(first));
    challenge(store, second, "c2");
    expect(store.getState().activeWorkspaceTab).toBe(asSessionTabId(second));
    resolve(store, second, "c2");
    // 남은 물음이 있는 탭이 다시 앞에 나온다.
    expect(store.getState().activeWorkspaceTab).toBe(asSessionTabId(first));
    resolve(store, first, "c1");
    expect(store.getState().activeWorkspaceTab).toBe("home");
  });
});

// 이 이유가 에이전트에게 가고, 창을 앞으로 꺼낼지도 정한다.
describe("why a connection waits for a person", () => {
  const nothing = {
    pendingCredentialRetry: null,
    pendingHostKeyPrompt: null,
    pendingInteractiveAuths: [],
    pendingRdpCertificatePrompts: {},
  };
  const reason = (
    asked: object,
    stage = "connecting",
    { blockingKind = "none", status = "connecting" } = {},
  ) =>
    mcpWaitingOf(
      { ...nothing, ...asked } as never,
      { sessionId: "s", status, connectionProgress: { stage, blockingKind, message: "" } } as never,
    );

  it("tells whose question it is", () => {
    const auth = (source: string, sessionId: string) => ({ pendingInteractiveAuths: [{ source, sessionId }] });
    expect(reason({ pendingCredentialRetry: { sessionId: "s" } })).toBe("credentials_required");
    expect(reason({ pendingHostKeyPrompt: { sessionId: "s", endpointId: null } })).toBe("host_key");
    expect(reason({ pendingRdpCertificatePrompts: { s: {} } })).toBe("certificate");
    expect(reason(auth("ssh", "s"))).toBe("keyboard_interactive");
    for (const others of [
      { pendingCredentialRetry: { sessionId: "other" } },
      { pendingHostKeyPrompt: { sessionId: "other", endpointId: null } },
      { pendingRdpCertificatePrompts: { other: {} } },
      auth("ssh", "other"),
      auth("sftp", "s"),
    ])
      expect(reason(others)).toBeNull();
  });

  it.each([
    ["awaiting-credentials", "none", "credentials_required"],
    ["awaiting-host-trust", "none", "host_key"],
    ["waiting-interactive-auth", "none", "keyboard_interactive"],
    ["browser-login", "none", "aws_sso"],
    ["tailnet-connecting", "browser", "tailnet_login"],
    ["tailnet-connecting", "none", null],
    ["checking-profile", "dialog", "user_input"],
    ["connecting", "none", null],
  ])("reads the stage %s (%s)", (stage, blockingKind, expected) => {
    expect(reason({}, stage, { blockingKind })).toBe(expected);
    expect(reason({}, stage, { blockingKind, status: "pending" })).toBe(expected);
    // 끝난 연결에 남은 단계는 기다림이 아니다.
    for (const status of ["connected", "error"]) expect(reason({}, stage, { blockingKind, status })).toBeNull();
  });
});
