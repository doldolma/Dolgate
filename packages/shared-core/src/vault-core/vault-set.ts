/*
 * 이 기기에 있는 볼트 전부 — 개인 하나와 팀들. 여닫고, 바뀌면 저장하고, 듣는 쪽에 알린다. 앱에 하나만 있다.
 *
 * 저장하는 법은 플랫폼이 넘긴다(데스크톱은 볼트마다 파일 하나, 폰은 앱 저장소와 키체인).
 */
import { mcpHostRuleId } from "../mcp-host-access";
import type { HostRecord, ManagedSecretPayload } from "../models";
import { canEditTeamVault, type TeamRole } from "../team-roles";
import type { VaultSave } from "./history";
import type { JsonObject } from "./json-merge";
import type { VaultKindName } from "./kinds";
import { LocalValues } from "./local-values";
import { openPersonalScope, openTeamScope, PERSONAL_VAULT_ID, type PersonalScope, type TeamScope, type VaultScope } from "./scope";
import { Vault, VaultReadOnlyError, type RecordId, type StoredVault, type VaultChange, type VaultOptions } from "./vault";

export interface TeamInfo {
  id: string;
  name: string;
  role: TeamRole;
  /** 내 개인 열쇠로 감싼 팀 열쇠. 아직 없으면 null. */
  wrappedTeamDek: string | null;
}

/** 볼트 하나와 딸린 것 — 저장소가 이대로 둔다. */
export interface VaultContents {
  /** 개인 볼트는 PERSONAL_VAULT_ID, 팀 볼트는 팀 ID. */
  id: string;
  team: TeamInfo | null;
  vault: Vault;
  /** 팀 볼트의 내 칸. */
  mine: Vault | null;
  local: LocalValues;
}

export interface StoredContents {
  id: string;
  team: TeamInfo | null;
  vault: StoredVault;
  mine: StoredVault | null;
  local: Readonly<JsonObject>;
}

export interface VaultStore {
  /** 바뀔 때마다 부른다. touched 는 바뀐 기록이다. */
  save(contents: VaultContents, touched: { vault: readonly RecordId[]; mine: readonly RecordId[] }): void;
  remove(id: string): void;
}

export interface VaultSetOptions {
  store: VaultStore;
  /** 이력에 적을 이 기기의 번호. */
  deviceId(): string;
  /** 지금 하는 저장 — 누가, 어느 묶음인가. */
  currentSave(vaultId: string): Partial<VaultSave>;
  /** 이 기기에서 팀을 쓰는가. 쓰지 않으면 있는 팀도 보이지 않는다. */
  teamsEnabled(): boolean;
  now?(): number;
}

export interface VaultSetChange {
  vaultId: string;
  /** 보이는 것이 달라진 기록. 팀의 내 칸이면 mine 이 참이다. */
  records: readonly RecordId[];
  mine: boolean;
  /** 받아서 바뀌었나, 이 기기에서 고쳤나. */
  from: VaultChange["from"];
}

interface Team {
  contents: VaultContents & { team: TeamInfo; mine: Vault };
  scope: TeamScope;
}

const NOTHING = { vault: [], mine: [] };

/** 하나가 던져도 나머지를 마저 하고, 처음 것을 던진다. */
export function runAll(steps: ReadonlyArray<() => unknown>): void {
  const failures = steps.flatMap((step) => {
    try {
      step();
      return [];
    } catch (error) {
      return [error];
    }
  });
  if (failures.length > 0) {
    throw failures[0];
  }
}

export class VaultSet {
  readonly personal: PersonalScope;
  private readonly personalContents: VaultContents;
  private readonly teams = new Map<string, Team>();
  private readonly listeners = new Set<(change: VaultSetChange) => void>();

  constructor(private readonly options: VaultSetOptions) {
    this.personalContents = this.open(PERSONAL_VAULT_ID, null);
    this.personal = openPersonalScope(this.personalContents.vault, this.personalContents.local);
  }

  /** 저장해 둔 것을 담는다. 앱을 켤 때 부르고, 그 전에는 비어 있다. 한 볼트를 나눠 담아도 된다(폰은 키체인의 것을 나중에 담는다). */
  load(stored: readonly StoredContents[]): void {
    for (const { id, team, vault, mine, local } of stored) {
      const contents = team ? (this.getTeam(team.id) ?? this.openTeam(team)) : this.personalContents;
      if (contents.id === id) {
        contents.vault.load(vault);
        contents.local.load(local);
        if (mine) {
          contents.mine?.load(mine);
        }
      }
    }
  }

  // ── 찾기 ─────────────────────────────────────────────────────────────────

  /** 개인 볼트, 그다음 팀 볼트들. */
  listScopes(): VaultScope[] {
    return [this.personal, ...this.teamScopes()];
  }

  teamScopes(): TeamScope[] {
    return this.options.teamsEnabled() ? [...this.teams.values()].map(({ scope }) => scope) : [];
  }

  /** 이 기기에 없는 볼트면 null. */
  getScope(vaultId: string): VaultScope | null {
    return this.listScopes().find(({ id }) => id === vaultId) ?? null;
  }

  /** 그 기록이 든 볼트. 어디에도 없으면 개인이다. 둘에 있으면 앞의 것 — 개인이 이긴다. */
  scopeOf(kind: VaultKindName, id: string): VaultScope {
    return this.listScopes().find(({ vault }) => vault.get(kind, id) !== null) ?? this.personal;
  }

  /** 모든 볼트의 목록을 잇는다. id 가 겹치면 앞 볼트의 것이다. */
  listAll<T extends { id: string }>(list: (scope: VaultScope) => T[]): T[] {
    const byId = new Map<string, T>();
    for (const record of this.listScopes().flatMap(list)) {
      if (!byId.has(record.id)) {
        byId.set(record.id, record);
      }
    }
    return [...byId.values()];
  }

  listHosts(): HostRecord[] {
    return this.listAll(({ hosts }) => hosts.list());
  }

  getHost(id: string): HostRecord | null {
    return this.scopeOfHost(id).hosts.getById(id);
  }

  scopeOfHost(id: string): VaultScope {
    return this.scopeOf("hosts", id);
  }

  /** 그 호스트와 같은 볼트에서만 찾는다(점프 호스트) — 팀 호스트가 개인 호스트를, 또는 그 반대로 가리켜도 따라가지 않는다. */
  getHostInSameVault(anchorHostId: string, id: string): HostRecord | null {
    return this.scopeOfHost(anchorHostId).hosts.getById(id);
  }

  getCredential(secretRef: string): ManagedSecretPayload | null {
    return this.scopeOf("secrets", secretRef).credentials.getById(secretRef);
  }

  /** 서버에 아직 없는 것이 있는가. 볼트를 비우면 사라진다. */
  hasPending(): boolean {
    const teams = [...this.teams.values()].flatMap(({ contents }) => [contents.vault, contents.mine]);
    return [this.personal.vault, ...teams].some((vault) => vault.pending().length > 0);
  }

  // ── 고치기 ───────────────────────────────────────────────────────────────

  /** 고칠 수 없는 볼트가 하나라도 있으면 아무것도 고치기 전에 던진다. */
  assertWritable(scopes: Iterable<VaultScope>): void {
    for (const { vault } of scopes) {
      if (!vault.writable) {
        throw new VaultReadOnlyError();
      }
    }
  }

  /** 호스트들을 저마다의 볼트에서 지운다. 지운 것을 돌려준다. */
  removeHosts(ids: readonly string[]): Array<{ host: HostRecord; vaultId: string }> {
    const found = [...new Set(ids)].map((id) => ({ id, scope: this.scopeOfHost(id), host: this.getHost(id) }));
    const scopes = new Set(found.map(({ scope }) => scope));
    this.assertWritable(scopes);
    for (const scope of scopes) {
      scope.hosts.removeMany(found.filter((entry) => entry.scope === scope).map(({ id }) => id));
    }
    return found.flatMap(({ host, scope }) => (host ? [{ host, vaultId: scope.id }] : []));
  }

  // ── 팀 ───────────────────────────────────────────────────────────────────

  listTeams(): TeamInfo[] {
    return [...this.teams.values()].map(({ contents }) => contents.team);
  }

  getTeam(id: string): (VaultContents & { team: TeamInfo; mine: Vault }) | null {
    return this.teams.get(id)?.contents ?? null;
  }

  /** 팀을 두거나 고친다. 달라졌으면 true. */
  putTeam(info: TeamInfo): boolean {
    const { id, name, role, wrappedTeamDek } = info;
    const next = { id, name, role, wrappedTeamDek };
    const known = this.teams.get(id);
    if (known && JSON.stringify(known.contents.team) === JSON.stringify(next)) {
      return false;
    }
    if (known) {
      known.contents.team = next;
      known.contents.vault.setWritable(canEditTeamVault(role));
    } else {
      this.openTeam(next);
    }
    this.options.store.save(this.teams.get(id)!.contents, NOTHING);
    return true;
  }

  /** 팀을 이 기기에서 지운다. 원본은 서버에 있다. */
  removeTeam(id: string): boolean {
    if (!this.teams.delete(id)) {
      return false;
    }
    this.options.store.remove(id);
    return true;
  }

  /**
   * 모두 지운다 — 로그아웃했거나 다른 계정으로 들어왔다. 저장하지 못하면 던지지만 메모리에서는 모두 지운다. 하나라도 남으면 다음에
   * 로그인한 계정의 것이 된다.
   */
  clear(): void {
    runAll([
      ...[...this.teams.keys()].map((id) => () => this.removeTeam(id)),
      () => this.personalContents.local.clear(),
      () => this.personal.vault.clear(),
    ]);
  }

  // ── 알리기 ───────────────────────────────────────────────────────────────

  onChange(listener: (change: VaultSetChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ── 안쪽 ─────────────────────────────────────────────────────────────────

  private openTeam(team: TeamInfo): VaultContents {
    const contents = this.open(team.id, team) as Team["contents"];
    this.teams.set(team.id, { contents, scope: openTeamScope(team.id, contents.vault, contents.mine, contents.local) });
    return contents;
  }

  private open(id: string, team: TeamInfo | null): VaultContents {
    const { store, deviceId, currentSave, now } = this.options;
    const openVault = (options: VaultOptions, mine: boolean) =>
      new Vault({
        ...options,
        now,
        onChange: (change) => {
          this.forgetWith(contents, mine, change);
          store.save(contents, { ...NOTHING, [mine ? "mine" : "vault"]: change.touched });
          if (change.changed.length > 0) {
            this.listeners.forEach((listener) => listener({ vaultId: id, records: change.changed, mine, from: change.from }));
          }
        },
      });
    const contents: VaultContents = {
      id,
      team,
      vault: openVault(
        { writable: team === null || canEditTeamVault(team.role), history: { deviceId, save: () => currentSave(id) } },
        false,
      ),
      mine: team && openVault({}, true),
      local: new LocalValues({}, () => store.save(contents, NOTHING)),
    };
    return contents;
  }

  /**
   * 기록이 없어지면 거기 딸린 것도 지운다. 이 기기에만 둔 값은 누가 지웠든, 내 칸과 에이전트 권한은 이 기기에서 지웠을 때만 —
   * 받은 것 때문에 새로 올릴 것이 생기지 않게 한다.
   */
  private forgetWith({ vault, mine, local }: VaultContents, isMine: boolean, { changed, from }: VaultChange): void {
    const gone = isMine ? [] : changed.filter(({ kind, id }) => vault.get(kind, id) === null);
    if (gone.length === 0) {
      return;
    }
    local.forget(new Set(gone.map(({ id }) => id)));
    if (from === "server") {
      return;
    }
    const idsOf = (wanted: VaultKindName) => gone.flatMap(({ kind, id }) => (kind === wanted ? id : []));
    mine?.batch(() => {
      idsOf("hosts").forEach((id) => ["hostPrefs", "hostCredentials"].forEach((kind) => mine.put(kind, id, null)));
      idsOf("workspaces").forEach((id) => mine.put("workspacePrefs", id, null));
    });
    const personal = this.personal.vault;
    const rules = [...idsOf("hosts").map((id) => mcpHostRuleId("host", id)), ...idsOf("groups").map((id) => mcpHostRuleId("group", id))];
    personal.batch(() => rules.forEach((id) => personal.put("mcpHostRules", id, null)));
  }
}
