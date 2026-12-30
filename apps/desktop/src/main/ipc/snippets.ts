import { ipcMain } from "electron";
import { PERSONAL_VAULT_ID, type SnippetDraft } from "@shared";
import { ipcChannels } from "../../common/ipc-channels";
import { t } from "../i18n";
import type { MainIpcContext } from "./context";
import { handleSave } from "./handle-save";

/** 스니펫 저장·삭제. 화면(IPC)과 MCP 가 같은 함수를 쓴다. 쓰기는 그 스니펫이 든 볼트로 간다. */
export function snippetActions({ vaults }: Pick<MainIpcContext, "vaults">) {
  const snippetsOf = (id: string) => vaults.scopeOf("snippets", id).snippets;
  return {
    create: (draft: SnippetDraft, vaultId?: string) => {
      const scope = vaults.getScope(vaultId ?? PERSONAL_VAULT_ID);
      if (!scope) {
        throw new Error(t("teams.notOnDevice"));
      }
      return scope.snippets.create(draft);
    },
    update: (id: string, draft: SnippetDraft, opened?: SnippetDraft) => snippetsOf(id).update(id, draft, opened),
    remove: (id: string) => snippetsOf(id).remove(id),
  };
}

export function registerSnippetsIpcHandlers(ctx: MainIpcContext): void {
  const { create, update, remove } = snippetActions(ctx);
  // 목록은 모든 볼트의 스니펫이다 — 화면이 볼트 표로 묶는다.
  ipcMain.handle(ipcChannels.snippets.list, async () => ctx.vaults.listAll(({ snippets }) => snippets.list()));
  handleSave(ipcChannels.snippets.create, (_event, draft: SnippetDraft, vaultId?: string) => create(draft, vaultId));
  handleSave(ipcChannels.snippets.update, (_event, id: string, draft: SnippetDraft, opened?: SnippetDraft) =>
    update(id, draft, opened),
  );
  handleSave(ipcChannels.snippets.remove, (_event, id: string) => remove(id));
}
