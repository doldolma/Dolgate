import { ipcMain, type IpcMainInvokeEvent } from "electron";
import type { MainIpcContext } from "./context";

/**
 * 동기화되는 기록을 저장하는 창구를 등록한다 — 못 받은 것이 있으면 먼저 받고 저장한다(pull, 저장, push). 기록은 통째로 올리므로
 * 옛 내용 위에 저장하면 다른 기기가 고친 것을 덮는다. 새 저장 창구도 ipcMain.handle 대신 이것으로 등록한다.
 */
export function handleSave<Args extends unknown[]>(
  ctx: Pick<MainIpcContext, "pullFirst">,
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: Args) => unknown,
): void {
  ipcMain.handle(channel, async (event, ...args) => {
    await ctx.pullFirst();
    return handler(event, ...(args as Args));
  });
}
