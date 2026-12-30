import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../common/ipc-channels";

const electronMocks = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: any[]) => any>(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      electronMocks.ipcHandlers.set(channel, handler);
    }),
  },
}));

import { PERSONAL_VAULT_ID } from "@shared";
import { createTestLogs, vaultsWith } from "../vaults.test-support";
import { registerPersonalHistoryIpcHandlers } from "./personal-history";

const LIMITS = { enabled: true };

/** 로그인한 앱. 다른 기기 하나가 줄을 남겼다. */
function setup() {
  electronMocks.ipcHandlers.clear();
  const vaults = vaultsWith();
  const logs = createTestLogs(vaults);
  logs.open({ list: () => [], load: () => null, save: () => undefined, remove: () => undefined });
  const auth = { status: "authenticated" };
  const replayLimits = vi.fn(async (_vaultId: string): Promise<unknown> => LIMITS);
  registerPersonalHistoryIpcHandlers({ vaults, logs, authService: { getState: () => auth } as never, syncService: { replayLimits } as never });
  const call = (channel: string, ...args: unknown[]) => electronMocks.ipcHandlers.get(channel)!({}, ...args);
  const receive = (id: string, name: string, createdAt: string, seq: number) =>
    logs.link(PERSONAL_VAULT_ID)!.log.receive(
      [
        {
          seq,
          id,
          source: "app",
          authorUserId: "나",
          authorEmail: "",
          createdAt,
          receivedAt: createdAt,
          activity: { v: 1, device: { id, name, platform: "win32" }, record: { id: `일 ${id}`, level: "info", category: "audit", message: "", metadata: null, createdAt } },
          memberChange: null,
          unreadable: null,
        },
      ],
      true,
    );
  return { vaults, logs, auth, replayLimits, receive, call };
}

describe("개인 로그 동기화 설정", () => {
  beforeEach(() => vi.clearAllMocks());

  it("처음에는 꺼져 있고 이 기기만 보인다", async () => {
    const { call } = setup();
    expect(await call(ipcChannels.personalHistory.getState)).toEqual({
      available: true,
      enabled: false,
      uploading: false,
      currentDeviceId: "test-device",
      devices: [{ id: "test-device", name: "이 컴퓨터", platform: "darwin", lastSeenAt: null, current: true, excluded: false }],
    });
  });

  it("켜고 끄면 계정 설정에 적히고, 뺀 기기는 그대로다", async () => {
    const { call, vaults } = setup();
    expect(await call(ipcChannels.personalHistory.setEnabled, true)).toMatchObject({ enabled: true, uploading: true });
    expect(await call(ipcChannels.personalHistory.setDeviceExcluded, " device-b ", true)).toMatchObject({ enabled: true, uploading: true });
    expect(await call(ipcChannels.personalHistory.setEnabled, false)).toMatchObject({ enabled: false, uploading: false });
    expect(vaults.personal.settings.history).toMatchObject({ enabled: false, excludedDeviceIds: ["device-b"] });
    expect(vaults.personal.vault.pending().map(({ kind }) => kind)).toContain("historySettings");
  });

  it("이 기기를 빼면 이 기기만 올리지 않고, 다시 넣을 수 있다", async () => {
    const { call, vaults } = setup();
    await call(ipcChannels.personalHistory.setEnabled, true);
    await call(ipcChannels.personalHistory.setDeviceExcluded, "device-b", true);
    expect(await call(ipcChannels.personalHistory.setDeviceExcluded, "test-device", true)).toMatchObject({ enabled: true, uploading: false });
    expect(await call(ipcChannels.personalHistory.setDeviceExcluded, "test-device", false)).toMatchObject({ uploading: true });
    expect(vaults.personal.settings.history!.excludedDeviceIds).toEqual(["device-b"]);
  });

  it("다른 기기는 최근에 쓴 것부터, 줄이 없어도 뺀 기기는 보인다", async () => {
    const { call, receive } = setup();
    await call(ipcChannels.personalHistory.setEnabled, true);
    receive("old", "회사 PC", "2026-12-01T00:00:00.000Z", 1);
    receive("new", "집 맥", "2026-12-30T00:00:00.000Z", 2);
    await call(ipcChannels.personalHistory.setDeviceExcluded, "old", true);
    const { devices } = await call(ipcChannels.personalHistory.setDeviceExcluded, "gone", true);
    expect(devices.map(({ id, name, excluded, lastSeenAt }: Record<string, unknown>) => [id, name, excluded, lastSeenAt])).toEqual([
      ["test-device", "이 컴퓨터", false, null],
      ["new", "집 맥", false, "2026-12-30T00:00:00.000Z"],
      ["old", "회사 PC", true, "2026-12-01T00:00:00.000Z"],
      ["gone", null, true, null],
    ]);
  });

  it("로그인하지 않았거나, 서버가 모르거나, 서버에 닿지 못하면 쓸 수 없다고 한다", async () => {
    const { call, auth, replayLimits } = setup();
    replayLimits.mockResolvedValueOnce(null);
    expect((await call(ipcChannels.personalHistory.getState)).available).toBe(false);
    replayLimits.mockRejectedValueOnce(new Error("끊김"));
    expect((await call(ipcChannels.personalHistory.getState)).available).toBe(false);
    auth.status = "offline-authenticated";
    expect((await call(ipcChannels.personalHistory.getState)).available).toBe(false);
    auth.status = "authenticated";
    expect((await call(ipcChannels.personalHistory.getState)).available).toBe(true);
    expect(replayLimits).toHaveBeenLastCalledWith(PERSONAL_VAULT_ID);
  });

  it("엉뚱한 값은 쓰지 않는다", async () => {
    const { call, vaults } = setup();
    await expect(call(ipcChannels.personalHistory.setEnabled, "yes")).rejects.toThrow();
    await expect(call(ipcChannels.personalHistory.setDeviceExcluded, "", true)).rejects.toThrow();
    await expect(call(ipcChannels.personalHistory.setDeviceExcluded, "device-b", "no")).rejects.toThrow();
    expect(vaults.personal.settings.history).toBeNull();
  });
});
