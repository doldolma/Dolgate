import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreEvent, FileEntry } from "@shared";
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

  // 받을 곳의 목록을 먼저 읽는데, 여기서 난 오류를 아무도 받지 않아 단추를 눌러도 아무 일이 없는 것처럼 보였다.
  it.each([
    ["받을 폴더가 없다", "Error invoking remote method 'sftp:list': Error: 폴더를 찾을 수 없습니다: /gone", "폴더를 찾을 수 없습니다: /gone"],
    ["서버가 답이 없다", "Error invoking remote method 'sftp:list': CoreResponseTimeoutError: Timed out waiting for SSH core response: sftpList", "SFTP 목록을 읽지 못했습니다."],
  ])("%s: 전송을 걸지 못하면 받는 칸에 알린다", async (_label, raw, shown) => {
    const { api, store } = await openPane();
    const file: FileEntry = { name: "a.txt", path: "/Users/tester/a.txt", isDirectory: false, size: 1, mtime: "2025-01-01T00:00:00.000Z", kind: "file" };
    store.setState(({ sftp }) => ({
      sftp: { ...sftp, leftPane: { ...sftp.leftPane, sourceKind: "local", currentPath: "/Users/tester", entries: [file], selectedPaths: [file.path] } },
    }));
    vi.mocked(api.sftp.list).mockRejectedValueOnce(new Error(raw));
    await store.getState().transferSftpSelectionToPane("left", "right");
    expect(store.getState().sftp.rightPane.errorMessage).toBe(shown);
    expect(store.getState().sftp.leftPane.errorMessage).toBeUndefined();
    expect(api.sftp.startTransfer).not.toHaveBeenCalled();

    await store.getState().transferSftpSelectionToPane("left", "right");
    expect(api.sftp.startTransfer).toHaveBeenCalledTimes(1);
  });
});
