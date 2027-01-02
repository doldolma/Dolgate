import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { VaultReadOnlyError } from "@shared";
import { t } from "../i18n";
import { asOneSave, vaultsSaved } from "../vault-history";

/**
 * 볼트의 기록을 저장하는 창구를 등록한다. 한 번 부른 것이 저장 하나다 — 그 안에서 고친 것(호스트와 비밀번호 등)은 볼트 이력에 한
 * 묶음으로 남는다. 새 저장 창구도 ipcMain.handle 대신 이것으로 등록한다.
 */
export function handleSave<Args extends unknown[]>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => unknown,
): void {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      const result = await asOneSave(() => handler(event, ...(args as Args)));
      // 파일에 적지 못했으면 화면이 알아야 한다.
      await vaultsSaved();
      return result;
    } catch (error) {
      // 화면이 길을 닫지 못한 곳의 마지막 관문이다.
      if (error instanceof VaultReadOnlyError) {
        throw new Error(t("teams.readOnly"));
      }
      // 규칙이 던지는 영어 문구는 MCP 가 보고 가르므로, 화면으로 가는 여기서만 바꾼다.
      if (error instanceof Error && error.message === "Group already exists") {
        throw new Error(t("hostsIpc.groupExists"));
      }
      throw error;
    }
  });
}
