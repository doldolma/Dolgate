import { ipcMain } from "electron";
import { PERSONAL_VAULT_ID } from "@shared";
import { ipcChannels } from "../../common/ipc-channels";
import type { PersonalHistoryDeviceView, PersonalHistoryState } from "../../shared/ipc";
import type { MainIpcContext } from "./context";
import { handleSave } from "./handle-save";

type PersonalHistoryContext = Pick<MainIpcContext, "authService" | "logs" | "syncService" | "vaults">;

/** 개인 로그·리플레이 동기화 설정. 계정 단위로 켜고, 기기마다 뺀다. */
export function registerPersonalHistoryIpcHandlers(ctx: PersonalHistoryContext): void {
  const { settings } = ctx.vaults.personal;

  ipcMain.handle(ipcChannels.personalHistory.getState, async (): Promise<PersonalHistoryState> => stateOf(ctx));

  handleSave(ipcChannels.personalHistory.setEnabled, async (_event, enabled: unknown): Promise<PersonalHistoryState> => {
    if (typeof enabled !== "boolean") {
      throw new Error("enabled must be a boolean");
    }
    settings.setHistory({ enabled, excludedDeviceIds: settings.history?.excludedDeviceIds ?? [] });
    return stateOf(ctx);
  });

  handleSave(
    ipcChannels.personalHistory.setDeviceExcluded,
    async (_event, deviceId: unknown, excluded: unknown): Promise<PersonalHistoryState> => {
      if (typeof deviceId !== "string" || !deviceId.trim() || typeof excluded !== "boolean") {
        throw new Error("deviceId must be a string and excluded a boolean");
      }
      const id = deviceId.trim();
      const others = (settings.history?.excludedDeviceIds ?? []).filter((each) => each !== id);
      settings.setHistory({ enabled: settings.history?.enabled === true, excludedDeviceIds: excluded ? [...others, id] : others });
      return stateOf(ctx);
    },
  );
}

async function stateOf({ authService, logs, syncService, vaults }: PersonalHistoryContext): Promise<PersonalHistoryState> {
  const { history } = vaults.personal.settings;
  const isLoggedIn = authService.getState().status === "authenticated";
  const limits = isLoggedIn ? await syncService.replayLimits(PERSONAL_VAULT_ID).catch(() => null) : null;
  const here = logs.device!;
  const excluded = new Set(history?.excludedDeviceIds ?? []);
  const view = (id: string, more: Partial<PersonalHistoryDeviceView>): PersonalHistoryDeviceView => ({
    id,
    name: null,
    platform: null,
    lastSeenAt: null,
    current: id === here.id,
    excluded: excluded.has(id),
    ...more,
  });
  const seen = logs.devices();
  const others = [
    ...Object.entries(seen).map(([id, device]) => view(id, device)),
    // 줄을 하나도 받지 못한 기기도 빼 두었으면 보인다 — 다시 넣을 수 있게.
    ...[...excluded].filter((id) => id !== here.id && !(id in seen)).map((id) => view(id, {})),
  ].sort((left, right) => (right.lastSeenAt ?? "").localeCompare(left.lastSeenAt ?? ""));
  return {
    available: limits !== null,
    enabled: history?.enabled === true,
    uploading: logs.sendsPersonal,
    currentDeviceId: here.id,
    devices: [view(here.id, { name: here.name, platform: here.platform ?? null }), ...others],
  };
}
