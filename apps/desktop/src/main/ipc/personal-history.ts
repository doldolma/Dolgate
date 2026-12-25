import { ipcMain } from "electron";
import { ipcChannels } from "../../common/ipc-channels";
import type { PersonalHistoryState } from "../../shared/ipc";
import type { MainIpcContext } from "./context";
import { handleSave } from "./handle-save";

/** 개인 기록·리플레이 동기화 설정(계정 단위로 켜고, 기기마다 끈다). */
export function registerPersonalHistoryIpcHandlers(ctx: Pick<MainIpcContext, "personalHistory" | "pullFirst">): void {
  const service = () => {
    if (!ctx.personalHistory) {
      throw new Error("Personal history sync is not available");
    }
    return ctx.personalHistory;
  };

  ipcMain.handle(ipcChannels.personalHistory.getState, async (): Promise<PersonalHistoryState> => service().getState());

  handleSave(ctx, ipcChannels.personalHistory.setEnabled, async (_event, enabled: unknown): Promise<PersonalHistoryState> => {
    if (typeof enabled !== "boolean") {
      throw new Error("enabled must be a boolean");
    }
    service().setEnabled(enabled);
    return service().getState();
  });

  handleSave(
    ctx,
    ipcChannels.personalHistory.setDeviceExcluded,
    async (_event, deviceId: unknown, excluded: unknown): Promise<PersonalHistoryState> => {
      if (typeof deviceId !== "string" || !deviceId.trim() || typeof excluded !== "boolean") {
        throw new Error("deviceId must be a string and excluded a boolean");
      }
      service().setDeviceExcluded(deviceId.trim(), excluded);
      return service().getState();
    },
  );
}
