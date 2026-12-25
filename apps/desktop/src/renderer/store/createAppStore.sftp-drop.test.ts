import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreEvent } from "@shared";
import { createAppStore } from "./createAppStore";
import { createMockApi } from "./createAppStore.test-support";
import {
  __resetReconnectOrchestratorForTest,
  initReconnectOrchestrator,
  isReconnecting,
  registerReconnectHandler,
} from "./services/reconnect-orchestrator";

// SFTP 의 실패는 끊김이든 "없는 폴더" 든 모두 sftpError 로 온다. 전부 끊김으로 보면 시작 폴더가 없는 서버에 1.3초마다 새로 붙고(앞 연결은
// 닫지도 않는다), 보던 폴더가 지워지면 말없이 홈으로 돌아간다.

async function openPane() {
  const api = createMockApi();
  const store = createAppStore(api);
  await store.getState().bootstrap();
  store.setState((state) => ({ settings: { ...state.settings, autoReconnectEnabled: true } }));
  await store.getState().connectSftpHost("right", "host-1");
  const endpoint = store.getState().sftp.rightPane.endpoint!;
  expect(endpoint).toBeTruthy();
  return { api, store, endpointId: endpoint.id };
}

const sftpError = (endpointId: string, payload: Record<string, unknown>): CoreEvent =>
  ({ type: "sftpError", endpointId, payload }) as CoreEvent;

describe("SFTP 의 실패와 끊김", () => {
  beforeEach(() => {
    __resetReconnectOrchestratorForTest();
    initReconnectOrchestrator(() => ({
      autoReconnectEnabled: true,
      autoReconnectMaxAttempts: 10,
      autoReconnectBaseDelayMs: 60_000,
      autoReconnectMaxDelayMs: 60_000,
    }));
    registerReconnectHandler("sftp", {
      renderScheduled: () => undefined,
      perform: async () => undefined,
      renderGaveUp: () => undefined,
    });
  });

  afterEach(() => {
    __resetReconnectOrchestratorForTest();
    vi.restoreAllMocks();
  });

  it.each([
    ["없는 폴더", { message: "file does not exist", errorCode: "not_found" }],
    ["이미 있는 이름", { message: "sftp: \"Failure\" (SSH_FX_FAILURE)", errorCode: "failure" }],
    ["원인을 모르는 작업 실패", { message: "something odd", errorCode: "unknown" }],
  ])("%s 는 다시 붙지 않는다", async (_label, payload) => {
    const { store, endpointId } = await openPane();
    store.getState().handleCoreEvent(sftpError(endpointId, payload));
    expect(isReconnecting("right")).toBe(false);
    expect(store.getState().sftp.rightPane.endpoint?.id).toBe(endpointId);
  });

  it.each([
    ["연결이 끊긴 작업", { message: "connection lost", errorCode: "connection_lost" }],
    ["원인 코드가 없는 실패", { message: "ssh core exited" }],
  ])("%s 은 다시 붙는다", async (_label, payload) => {
    const { store, endpointId } = await openPane();
    store.getState().handleCoreEvent(sftpError(endpointId, payload));
    expect(isReconnecting("right")).toBe(true);
  });

  it("칸에 다른 연결을 열면 앞 연결을 닫는다", async () => {
    const { api, store, endpointId } = await openPane();
    vi.mocked(api.sftp.disconnect).mockClear();
    await store.getState().connectSftpHost("right", "host-1");
    expect(api.sftp.disconnect).toHaveBeenCalledWith(endpointId);
    expect(store.getState().sftp.rightPane.endpoint).toBeTruthy();
  });
});
