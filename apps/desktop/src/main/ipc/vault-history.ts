import { ipcMain } from "electron";
import { isChangedKind, type ChangedKind, type VaultChangeRef } from "@shared";
import { ipcChannels } from "../../common/ipc-channels";
import type { MainIpcContext } from "./context";
import { handleSave } from "./handle-save";

/** 볼트 이력 보기와 복원 — 개인·팀 볼트가 같다. */
export function registerVaultHistoryIpcHandlers(ctx: Pick<MainIpcContext, "vaultHistory" | "pullFirst">): void {
  const service = () => {
    if (!ctx.vaultHistory) {
      throw new Error("Vault history is not available");
    }
    return ctx.vaultHistory;
  };

  ipcMain.handle(ipcChannels.vaultHistory.list, async (_event, vaultId: string, query?: { before?: unknown }) =>
    service().list(vaultId, { before: typeof query?.before === "string" ? query.before : undefined }),
  );

  ipcMain.handle(ipcChannels.vaultHistory.listRecord, async (_event, vaultId: string, kind: unknown, recordId: unknown) => {
    const record = parseRecord({ kind, id: recordId });
    return service().listRecord(vaultId, record.kind, record.id);
  });

  handleSave(
    ctx,
    ipcChannels.vaultHistory.restore,
    async (_event, vaultId: string, change: VaultChangeRef, options?: { overwrite?: unknown }) => {
      if (typeof change?.set !== "string") {
        throw new Error("invalid change");
      }
      const record = change.record ? parseRecord(change.record) : undefined;
      return service().restore(vaultId, { set: change.set, record }, { overwrite: options?.overwrite === true });
    },
  );
}

function parseRecord({ kind, id }: { kind: unknown; id: unknown }): { kind: ChangedKind; id: string } {
  if (typeof kind !== "string" || !isChangedKind(kind) || typeof id !== "string") {
    throw new Error("invalid record");
  }
  return { kind, id };
}
