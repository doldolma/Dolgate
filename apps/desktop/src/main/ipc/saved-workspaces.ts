import { ipcMain } from "electron";
import { PERSONAL_VAULT_ID, type SavedWorkspaceDraft, type SavedWorkspaceNode, type SavedWorkspaceRecord } from "@shared";
import { ipcChannels } from "../../common/ipc-channels";
import { t } from "../i18n";
import type { MainIpcContext } from "./context";
import { handleSave } from "./handle-save";

/** 창이 가리키는 호스트 id(로컬 창 빼고). 모양이 틀린 마디는 건너뛴다 — 검사는 저장소가 한다. */
export function listWorkspaceHostIds(node: SavedWorkspaceNode | null | undefined): string[] {
  if (node?.kind === "leaf") {
    return node.target?.kind === "host" ? [node.target.hostId] : [];
  }
  if (node?.kind === "split") {
    return [...listWorkspaceHostIds(node.first), ...listWorkspaceHostIds(node.second)];
  }
  return [];
}

/**
 * 새 워크스페이스가 들어갈 볼트 — 창의 호스트가 든 볼트다(로컬 창만이면 vaultId, 없으면 개인). 지워져 어디에도 없는
 * 호스트는 세지 않는다. 볼트가 섞였거나 vaultId 와 다르면 거절한다 — 팀 워크스페이스가 개인 호스트를(또는 그 반대를)
 * 가리키면 팀원에게는 없는 창이 된다.
 */
function resolveWorkspaceVault(ctx: MainIpcContext, draft: SavedWorkspaceDraft, vaultId?: string): string {
  const vaultIds = new Set(
    listWorkspaceHostIds(draft.root)
      .filter((hostId) => ctx.vaults.getHost(hostId) !== null)
      .map((hostId) => ctx.vaults.scopeOfHost(hostId).id),
  );
  if (vaultIds.size > 1 || (vaultId !== undefined && vaultIds.size === 1 && !vaultIds.has(vaultId))) {
    const involved = new Set([...vaultIds, ...(vaultId === undefined ? [] : [vaultId])]);
    throw new Error(t(involved.has(PERSONAL_VAULT_ID) ? "savedWorkspace.mixedVaults" : "savedWorkspace.mixedTeams"));
  }
  return [...vaultIds][0] ?? vaultId ?? PERSONAL_VAULT_ID;
}

/**
 * 저장된 Workspace 의 IPC 핸들러. 고칠 때마다 다른 창에 알린다 — 알리지 않으면 다른 창이 지운 카드를 계속 보이고, 거기서 이름을
 * 바꾸면 "Saved workspace not found" 로 거절된다.
 */
export function registerSavedWorkspacesIpcHandlers(ctx: MainIpcContext): void {
  const workspacesOf = (id: string) => ctx.vaults.scopeOf("workspaces", id).workspaces;
  const register = <Args extends unknown[]>(channel: string, change: (...args: Args) => SavedWorkspaceRecord | void) =>
    handleSave(channel, (event, ...args) => {
      const record = change(...(args as Args));
      ctx.emitWorkspaceChanged?.(event?.sender);
      return record;
    });

  // 목록·즐겨찾기·열기는 팀 워크스페이스까지 본다(팀 것은 즐겨찾기·연 시각이 내 칸에 있다).
  ipcMain.handle(ipcChannels.savedWorkspaces.list, async () => ctx.vaults.listAll(({ workspaces }) => workspaces.list()));
  register(ipcChannels.savedWorkspaces.create, (draft: SavedWorkspaceDraft, vaultId?: string) => {
    const scope = ctx.vaults.getScope(resolveWorkspaceVault(ctx, draft, vaultId));
    if (!scope) {
      throw new Error(t("teams.notOnDevice"));
    }
    return scope.workspaces.create(draft);
  });
  register(ipcChannels.savedWorkspaces.rename, (id: string, name: string) => workspacesOf(id).rename(id, name));
  register(ipcChannels.savedWorkspaces.moveToGroup, (id: string, groupName: string | null) =>
    workspacesOf(id).moveToGroup(id, groupName),
  );
  register(ipcChannels.savedWorkspaces.setFavorite, (id: string, favorite: boolean) => workspacesOf(id).setFavorite(id, favorite));
  register(ipcChannels.savedWorkspaces.touchOpened, (id: string) => workspacesOf(id).touchOpened(id));
  register(ipcChannels.savedWorkspaces.remove, (id: string) => workspacesOf(id).remove(id));
}
