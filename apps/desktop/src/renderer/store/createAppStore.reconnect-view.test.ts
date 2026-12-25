import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreEvent, HostRecord, TerminalTab } from "@shared";
import { createAppStore } from "./createAppStore";
import { createMockApi } from "./createAppStore.test-support";
import {
  __resetReconnectOrchestratorForTest,
  initReconnectOrchestrator,
  isReconnecting,
  registerReconnectHandler,
  scheduleReconnect,
} from "./services/reconnect-orchestrator";

// 뒤에서 끊긴 연결이 저절로 다시 붙을 때 보던 화면이 바뀌면, 치던 글자가 그 서버로 들어간다(40글자 중 28글자가 다른 서버로 갔다).

const HOST: HostRecord = {
  id: "h1",
  kind: "ssh",
  label: "Prod",
  hostname: "prod.example.com",
  port: 22,
  username: "ubuntu",
  authType: "password",
  privateKeyPath: null,
  secretRef: null,
  jumpHostId: null,
  startupCommand: null,
  groupName: null,
  tags: [],
  terminalThemeId: null,
  createdAt: "2025-01-01T00:00:00.000Z",
  updatedAt: "2025-01-01T00:00:00.000Z",
};

function tab(sessionId: string): TerminalTab {
  return {
    id: sessionId,
    stableId: `stable-${sessionId}`,
    sessionId,
    source: "host",
    hostId: "h1",
    title: sessionId,
    status: "connected",
    hasReceivedOutput: true,
    sessionShare: null,
    lastEventAt: "2025-01-01T00:00:00.000Z",
  };
}

/** 앞에는 front, 뒤에는 back 이 붙어 있다. */
function seed() {
  const api = createMockApi();
  const store = createAppStore(api);
  store.setState({
    hosts: [HOST],
    tabs: [tab("front"), tab("back")],
    tabStrip: [
      { kind: "session", sessionId: "front" },
      { kind: "session", sessionId: "back" },
    ],
    activeWorkspaceTab: "session:front",
  });
  registerReconnectHandler("session", {
    renderScheduled: () => undefined,
    perform: async (stableId) => {
      const current = store.getState().tabs.find((item) => item.stableId === stableId);
      if (current) await store.getState().retrySessionConnection(current.sessionId);
    },
    renderGaveUp: () => undefined,
  });
  registerReconnectHandler("sftp", {
    renderScheduled: () => undefined,
    perform: async (paneId, meta) => {
      await store.getState().connectSftpHost(paneId as "left", String(meta.hostId), { reconnect: true });
    },
    renderGaveUp: () => undefined,
  });
  return { api, store };
}

const challenge = (target: { sessionId: string } | { endpointId: string }): CoreEvent =>
  ({
    type: "keyboardInteractiveChallenge",
    ...target,
    payload: { challengeId: "c1", attempt: 1, instruction: "", prompts: [{ label: "OTP:", echo: false }] },
  }) as CoreEvent;

describe("저절로 다시 붙을 때 보던 화면", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetReconnectOrchestratorForTest();
    initReconnectOrchestrator(() => ({
      autoReconnectEnabled: true,
      autoReconnectMaxAttempts: 10,
      autoReconnectBaseDelayMs: 1000,
      autoReconnectMaxDelayMs: 8000,
    }));
  });

  afterEach(() => {
    __resetReconnectOrchestratorForTest();
    vi.useRealTimers();
  });

  /** 뒤 탭이 끊겨 저절로 다시 붙는 중인 상태까지 간다. */
  async function dropBackTab() {
    const { api, store } = seed();
    store.getState().handleCoreEvent({
      type: "closed",
      sessionId: "back",
      payload: { reason: "transport", message: "connection reset" },
    } as CoreEvent);
    expect(isReconnecting("stable-back")).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(api.ssh.connect).toHaveBeenCalledTimes(1);
    const back = store.getState().tabs.find((item) => item.stableId === "stable-back")!;
    expect(back.sessionId).not.toBe("back");
    return { store, back };
  }

  it("뒤 탭이 다시 붙어도 앞 탭이 그대로 앞에 있다", async () => {
    const { store } = await dropBackTab();
    expect(store.getState().activeWorkspaceTab).toBe("session:front");
  });

  it("다시 붙으며 OTP 를 물어도 앞으로 나오지 않고, 답하기 전에 또 붙지 않는다", async () => {
    const { store, back } = await dropBackTab();

    store.getState().handleCoreEvent(challenge({ sessionId: back.sessionId }));

    expect(store.getState().activeWorkspaceTab).toBe("session:front");
    expect(store.getState().pendingInteractiveAuths).toHaveLength(1);
    expect(isReconnecting("stable-back")).toBe(false);
  });

  it("사람이 연 연결이 OTP 를 물으면 그 탭으로 간다", () => {
    const { store } = seed();
    store.getState().handleCoreEvent(challenge({ sessionId: "back" }));
    expect(store.getState().activeWorkspaceTab).toBe("session:back");
  });

  it("SFTP 가 저절로 다시 붙어도 SFTP 화면으로 넘어가지 않는다", async () => {
    const { api, store } = seed();
    scheduleReconnect({ kind: "sftp", key: "left", meta: { hostId: "h1" } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(api.sftp.connect).toHaveBeenCalledTimes(1);
    expect(store.getState().activeWorkspaceTab).toBe("session:front");
  });

  it("사람이 SFTP 를 열면 SFTP 화면으로 가고, 그 칸의 앞 연결을 되살리려던 것은 그만둔다", async () => {
    const { store } = seed();
    scheduleReconnect({ kind: "sftp", key: "left", meta: { hostId: "gone" } });
    await store.getState().connectSftpHost("left", "h1");
    expect(store.getState().activeWorkspaceTab).toBe("sftp");
    expect(isReconnecting("left")).toBe(false);
  });
});
