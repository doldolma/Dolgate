import { createGroupIn, dedupeGroupPaths, materializeImplicitHostGroups, moveGroupIn, removeGroupFrom, renameGroupIn } from "../../group-mutations";
import { isGroupWithinPath, normalizeGroupPath, rebaseGroupPath, stripRemovedGroupSegment } from "../../group-paths";
import type { GroupRecord, GroupRemoveMode, HostRecord, SavedWorkspaceRecord } from "../../models";
import type { NotesRecord } from "../../notes";
import { compareText } from "../../text-compare";
import type { JsonObject } from "../json-merge";
import type { Vault } from "../vault";
import type { ChangeNotes } from "./hosts";
import { RecordList } from "./record-list";

/** 그룹과 함께 지운 것. */
export interface GroupRemoval {
  groupIds: string[];
  hostIds: string[];
  workspaceIds: string[];
}

type Workspace = SavedWorkspaceRecord & JsonObject;

/**
 * 그룹은 경로로 이어진다 — 호스트와 워크스페이스는 제 그룹의 경로를 든다. 그래서 그룹을 바꾸면 그 안의 것을 모두 함께 고친다. 이 앱이
 * 모르는 종류의 호스트도 그렇다.
 *
 * 두 기기가 서로 받기 전에 같은 이름의 그룹을 만들면 같은 경로의 기록이 둘이 된다. 목록에는 하나로 보이고, 그 그룹을 고칠 때 하나로
 * 합쳐진다.
 */
export class Groups extends RecordList<GroupRecord> {
  constructor(vault: Vault) {
    super(vault, "groups");
  }

  protected show(record: JsonObject): GroupRecord | null {
    const group = record as unknown as GroupRecord;
    return typeof group.path === "string" ? { ...group, parentPath: normalizeGroupPath(group.parentPath) } : null;
  }

  protected compare(left: GroupRecord, right: GroupRecord): number {
    return compareText(left.path, right.path);
  }

  list(): GroupRecord[] {
    return dedupeGroupPaths(super.list()).groups;
  }

  getByPath(path: string): GroupRecord | null {
    return this.list().find((group) => group.path === path) ?? null;
  }

  create(id: string, name: string, parentPath?: string | null): GroupRecord {
    const { created } = createGroupIn(this.list(), { id, name, parentPath, timestamp: new Date().toISOString() });
    return this.add(id, created);
  }

  /** 기록 없이 호스트의 경로로만 있는 그룹이면 기록을 만든다. 어느 기기에서 만들어도 id 가 같다. 그런 그룹이 없으면 null. */
  materialize(path: string): GroupRecord | null {
    const known = this.getByPath(path);
    const implied = known ? null : materializeImplicitHostGroups(this.list(), this.hosts(), path).find((group) => group.path === path);
    return implied ? this.add(implied.id, implied) : known;
  }

  /** 이름을 바꾼다. 바뀐 경로를 돌려준다. */
  rename(path: string, name: string): string {
    return this.repath(path, (groups, hosts, options) => renameGroupIn(groups, hosts, path, name, options));
  }

  /** 다른 그룹 아래로 옮긴다. 바뀐 경로를 돌려준다. */
  move(path: string, parentPath: string | null): string {
    return this.repath(path, (groups, hosts, options) => moveGroupIn(groups, hosts, path, parentPath, options));
  }

  private repath(path: string, change: PathChange): string {
    const { groups, hosts, nextPath, removedGroupIds } = change(this.all(), this.hosts(), this.options(path));
    const workspaces = this.workspaces().map((workspace) => regrouped(workspace, rebaseGroupPath(groupOf(workspace), path, nextPath)));
    this.replace({ groups, hosts, workspaces, removedGroupIds });
    return nextPath;
  }

  /** 그룹을 지운다. 안의 것까지 지우거나, 한 단계 위로 올린다. */
  removeAt(path: string, mode: GroupRemoveMode): GroupRemoval {
    const target = normalizeGroupPath(path)!;
    const { groups, hosts, removedGroupIds, removedHostIds } = removeGroupFrom(this.all(), this.hosts(), path, mode, this.options(path));
    const inside = this.workspaces().filter((workspace) => isGroupWithinPath(groupOf(workspace), target));
    const removedWorkspaceIds = mode === "delete-subtree" ? inside.map(({ id }) => id) : [];
    const workspaces = mode === "delete-subtree" ? [] : inside.map((workspace) => regrouped(workspace, stripRemovedGroupSegment(groupOf(workspace), target)));
    this.replace({ groups, hosts, workspaces, removedGroupIds, removedHostIds, removedWorkspaceIds });
    return { groupIds: removedGroupIds, hostIds: removedHostIds, workspaceIds: removedWorkspaceIds };
  }

  /** 직접 정한 순서. 이름과 경로는 그대로다. */
  setSortRanks(assignments: ReadonlyArray<{ id: string; sortRank: number }>): GroupRecord[] {
    this.vault.batch(() => assignments.forEach(({ id, sortRank }) => this.patch(id, { sortRank })));
    return this.list();
  }

  updateNotes(path: string, change: ChangeNotes): GroupRecord | null {
    return this.vault.batch(() => {
      const group = this.materialize(path);
      return group && this.patch(group.id, { notes: change((group.notes as NotesRecord | null | undefined) ?? null) });
    });
  }

  /** 같은 경로의 것까지 모두. */
  private all(): GroupRecord[] {
    return this.vault.list("groups") as unknown as GroupRecord[];
  }

  private hosts(): HostRecord[] {
    return this.vault.list("hosts") as unknown as HostRecord[];
  }

  private workspaces(): Workspace[] {
    return this.vault.list("workspaces") as Workspace[];
  }

  private options(path: string) {
    const target = normalizeGroupPath(path);
    return {
      timestamp: new Date().toISOString(),
      // 호스트 없이 워크스페이스만 든 그룹도 있는 그룹이다.
      pathAlsoOccupied: Boolean(target) && this.workspaces().some((workspace) => isGroupWithinPath(groupOf(workspace), target)),
    };
  }

  /** 바뀐 기록만 쓴다. 바뀌지 않은 것은 같은 객체로 돌아온다. */
  private replace(next: {
    groups: GroupRecord[];
    hosts: HostRecord[];
    workspaces: Workspace[];
    removedGroupIds: string[];
    removedHostIds?: string[];
    removedWorkspaceIds?: string[];
  }): void {
    const write = (kind: string, records: ReadonlyArray<{ id: string }>) =>
      records.filter((record) => (record as object) !== this.vault.get(kind, record.id)).forEach((record) => this.vault.put(kind, record.id, record));
    this.vault.batch(() => {
      write("groups", next.groups);
      write("hosts", next.hosts);
      write("workspaces", next.workspaces);
      next.removedGroupIds.forEach((id) => this.vault.put("groups", id, null));
      next.removedHostIds?.forEach((id) => this.vault.put("hosts", id, null));
      next.removedWorkspaceIds?.forEach((id) => this.vault.put("workspaces", id, null));
    });
  }
}

type PathChange = (
  groups: GroupRecord[],
  hosts: HostRecord[],
  options: { timestamp: string; pathAlsoOccupied: boolean },
) => { groups: GroupRecord[]; hosts: HostRecord[]; nextPath: string; removedGroupIds: string[] };

function groupOf(workspace: Workspace): string | null {
  return normalizeGroupPath(workspace.groupName);
}

function regrouped(workspace: Workspace, groupName: string | null): Workspace {
  return groupName === groupOf(workspace) ? workspace : { ...workspace, groupName };
}

