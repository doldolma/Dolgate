import { normalizeGroupPath } from "../../group-paths";
import { normalizeSavedWorkspaceRecord, type SavedWorkspaceDraft, type SavedWorkspaceRecord } from "../../models";
import { compareText } from "../../text-compare";
import { newId } from "../ids";
import type { JsonObject } from "../json-merge";
import type { LocalValues } from "../local-values";
import type { Vault } from "../vault";
import { created, RecordList } from "./record-list";

export class Workspaces extends RecordList<SavedWorkspaceRecord> {
  constructor(
    vault: Vault,
    protected readonly local: LocalValues,
    overlays: ReadonlyArray<{ readonly version: number }> = [],
  ) {
    super(vault, "workspaces", [local, ...overlays]);
  }

  protected show(record: JsonObject): SavedWorkspaceRecord | null {
    const workspace = normalizeSavedWorkspaceRecord(record);
    return workspace && ({ ...record, ...workspace } as SavedWorkspaceRecord);
  }

  /** 연 때는 기기마다 다르다. */
  protected present(record: JsonObject): SavedWorkspaceRecord | null {
    const workspace = super.present(record);
    return workspace && { ...workspace, lastOpenedAt: this.local.get("workspaceOpenedAt", workspace.id) };
  }

  protected compare(left: SavedWorkspaceRecord, right: SavedWorkspaceRecord): number {
    const openedAt = (workspace: SavedWorkspaceRecord) => Date.parse(workspace.lastOpenedAt ?? "") || 0;
    return (
      Number(right.favorite) - Number(left.favorite) ||
      openedAt(right) - openedAt(left) ||
      compareText(left.name, right.name) ||
      compareText(left.id, right.id)
    );
  }

  create(draft: SavedWorkspaceDraft): SavedWorkspaceRecord {
    const id = newId();
    const record = { version: 1, id, ...draft, favorite: draft.favorite === true, groupName: normalizeGroupPath(draft.groupName), ...created() };
    if (!normalizeSavedWorkspaceRecord({ ...record, updatedAt: record.createdAt })) {
      throw new Error("Invalid saved workspace");
    }
    return this.add(id, { ...record, name: draft.name.trim() });
  }

  rename(id: string, name: string): SavedWorkspaceRecord {
    if (!name.trim()) {
      throw new Error("Workspace name is required");
    }
    return this.change(id, { name: name.trim() });
  }

  setFavorite(id: string, favorite: boolean): SavedWorkspaceRecord {
    return this.change(id, { favorite });
  }

  moveToGroup(id: string, groupName: string | null): SavedWorkspaceRecord {
    return this.change(id, { groupName: normalizeGroupPath(groupName) });
  }

  touchOpened(id: string): SavedWorkspaceRecord {
    this.require(id, "Saved workspace");
    this.local.set("workspaceOpenedAt", id, new Date().toISOString());
    return this.getById(id)!;
  }

  private change(id: string, fields: object): SavedWorkspaceRecord {
    this.require(id, "Saved workspace");
    return this.patch(id, fields)!;
  }
}
