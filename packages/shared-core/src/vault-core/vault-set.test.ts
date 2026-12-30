import { describe, expect, it, vi } from "vitest";
import { mcpHostRuleId } from "../mcp-host-access";
import type { HostDraft } from "../models";
import { contentsToStore } from "./device.test-support";
import { PERSONAL_VAULT_ID } from "./scope";
import { VaultReadOnlyError } from "./vault";
import { VaultSet, type StoredContents, type TeamInfo, type VaultSetChange } from "./vault-set";

const team = (id: string, role: TeamInfo["role"] = "member"): TeamInfo => ({ id, name: `팀 ${id}`, role, wrappedTeamDek: null });
const ssh = (label: string): HostDraft => ({ kind: "ssh", label, hostname: "h", port: 22, username: "u", authType: "password" });

function openSet(files = new Map<string, StoredContents>(), { teams = true } = {}) {
  /** held 면 파일이 막혀 저장하지 못한다. */
  const state = { teams, held: false };
  const write = () => {
    if (state.held) throw new Error("막힘");
  };
  const saves: string[] = [];
  /** 저장할 때 함께 준, 바뀐 기록들. */
  const touched: unknown[] = [];
  const changes: VaultSetChange[] = [];
  const set = new VaultSet({
    store: {
      save: (contents, parts) => {
        write();
        saves.push(contents.id);
        touched.push(parts);
        files.set(contents.id, contentsToStore(contents));
      },
      remove: (id) => {
        write();
        files.delete(id);
      },
    },
    deviceId: () => "기기",
    currentSave: (vaultId) => ({ by: { userId: vaultId } }),
    teamsEnabled: () => state.teams,
  });
  set.load([...files.values()]);
  set.onChange((change) => changes.push(change));
  return { set, files, saves, touched, changes, state, reopen: () => openSet(files, state).set };
}

describe("볼트 묶음 — 저장", () => {
  it("고칠 때마다 저장하고, 다시 열면 그대로다", () => {
    const { set, files, reopen } = openSet();
    set.putTeam(team("t1"));
    set.personal.hosts.create("h1", ssh("내 것"));
    set.getScope("t1")!.hosts.create("h2", ssh("팀 것"));
    set.getScope("t1")!.hosts.setFavorite("h2", true);
    set.getScope("t1")!.hosts.setTerminalTheme("h2", "night-owl");
    const again = reopen();
    expect(again.listHosts().map(({ label }) => label)).toEqual(["내 것", "팀 것"]);
    expect(again.getHost("h2")).toMatchObject({ favorite: true, terminalThemeId: "night-owl" });
    expect(again.personal.vault.pending()).toHaveLength(1);
    expect([...files.keys()].sort()).toEqual([PERSONAL_VAULT_ID, "t1"]);
  });

  it("그대로인 것을 다시 저장하면 쓰지 않는다", () => {
    const { set, saves } = openSet();
    set.putTeam(team("t1"));
    set.personal.hosts.create("h1", ssh("가"));
    saves.length = 0;
    set.personal.hosts.update("h1", ssh("가"));
    set.personal.hosts.setTerminalTheme("h1", null);
    expect(set.putTeam(team("t1"))).toBe(false);
    expect(saves).toEqual([]);
  });

  it("저장할 때 무엇이 바뀌었는지 함께 준다 — 볼트의 것과 내 칸의 것을 갈라", () => {
    const { set, touched } = openSet();
    set.putTeam(team("t1"));
    set.getScope("t1")!.hosts.create("h1", ssh("팀"));
    set.getScope("t1")!.hosts.setFavorite("h1", true);
    set.getScope("t1")!.local.set("hostTheme", "h1", "night-owl");
    expect(touched).toEqual([
      { vault: [], mine: [] },
      { vault: [{ kind: "hosts", id: "h1" }], mine: [] },
      { vault: [], mine: [{ kind: "hostPrefs", id: "h1" }] },
      { vault: [], mine: [] },
    ]);
  });

  it("나눠 담아도 같은 볼트다. 내 칸은 팀에만 있다", () => {
    const { set, files } = openSet();
    set.putTeam(team("t1"));
    set.getScope("t1")!.hosts.create("h1", ssh("팀"));
    set.personal.hosts.create("h2", ssh("개인"));
    const [first, later] = [new Map(files), openSet(new Map(files)).set];
    const scope = later.getScope("t1");
    // 폰처럼 비밀이 든 것을 나중에 담는다.
    const secret = { kind: "secrets", id: "secret:1", base: { secretRef: "secret:1", label: "비번", password: "p" }, at: "2026-01-01T00:00:00.000Z" };
    later.load([...first.values()].map((contents) => ({ ...contents, vault: { ...contents.vault, records: [secret] }, mine: null })));
    expect(later.getScope("t1")).toBe(scope);
    expect(scope!.hosts.list()).toHaveLength(1);
    expect(scope!.credentials.getById("secret:1")?.password).toBe("p");
    expect(first.get(PERSONAL_VAULT_ID)!.mine).toBeNull();
    expect(later.getTeam("없음")).toBeNull();
  });

  it("안 올린 것이 어느 볼트에 있든 안다", () => {
    const { set } = openSet();
    const sent = (vault: { pending(): Array<{ kind: string; id: string; edit: { at: string; after: object | null } }>; receive: (answer: never) => void }) =>
      vault.receive({ records: vault.pending().map(({ kind, id, edit }) => ({ kind, id, at: edit.at, value: edit.after })), full: false, cursor: null } as never);
    expect(set.hasPending()).toBe(false);
    set.personal.hosts.create("h1", ssh("개인"));
    expect(set.hasPending()).toBe(true);
    sent(set.personal.vault);
    expect(set.hasPending()).toBe(false);
    set.putTeam(team("t1"));
    expect(set.hasPending()).toBe(false);
    set.getScope("t1")!.hosts.create("h2", ssh("팀"));
    sent(set.getScope("t1")!.vault);
    expect(set.hasPending()).toBe(false);
    set.getScope("t1")!.hosts.setFavorite("h2", true);
    expect(set.hasPending()).toBe(true);
  });

  it("이력에는 그 볼트의 저장이 적힌다", () => {
    const { set } = openSet();
    set.putTeam(team("t1"));
    for (const { id, hosts, vault } of set.listScopes()) {
      hosts.create(`${id}-h`, ssh("가"));
      hosts.updateNotes(`${id}-h`, () => ({ text: "메모" }));
      expect(vault.list("changes")).toMatchObject([{ deviceId: "기기", changes: [{ by: { userId: id } }] }]);
    }
    expect(set.getTeam("t1")!.mine.list("changes")).toEqual([]);
  });
});

describe("볼트 묶음 — 찾기", () => {
  it("개인이 먼저고, id 가 겹치면 개인 것이다", () => {
    const { set } = openSet();
    set.putTeam(team("t1"));
    set.putTeam(team("t2"));
    set.getScope("t2")!.hosts.create("h", ssh("팀 2"));
    set.getScope("t1")!.hosts.create("h", ssh("팀 1"));
    expect(set.getHost("h")?.label).toBe("팀 1");
    expect(set.scopeOfHost("h").id).toBe("t1");
    set.personal.hosts.create("h", ssh("개인"));
    expect(set.listHosts().map(({ label }) => label)).toEqual(["개인"]);
    expect(set.scopeOfHost("h").id).toBe(PERSONAL_VAULT_ID);
    expect(set.scopeOfHost("없음").id).toBe(PERSONAL_VAULT_ID);
    expect(set.getHost("없음")).toBeNull();
  });

  it("팀을 쓰지 않는 기기면 팀은 보이지 않고, 켜면 그대로 있다", () => {
    const { set, state } = openSet();
    set.putTeam(team("t1"));
    set.getScope("t1")!.hosts.create("h", ssh("팀"));
    state.teams = false;
    expect(set.listScopes()).toHaveLength(1);
    expect(set.getScope("t1")).toBeNull();
    expect(set.getHost("h")).toBeNull();
    state.teams = true;
    expect(set.getHost("h")?.label).toBe("팀");
  });

  it("점프 호스트는 같은 볼트에서만 찾는다", () => {
    const { set } = openSet();
    set.putTeam(team("t1"));
    set.personal.hosts.create("mine", ssh("개인"));
    set.getScope("t1")!.hosts.create("ours", ssh("팀"));
    set.getScope("t1")!.hosts.create("bastion", ssh("팀 점프"));
    expect(set.getHostInSameVault("ours", "bastion")?.label).toBe("팀 점프");
    expect(set.getHostInSameVault("ours", "mine")).toBeNull();
    expect(set.getHostInSameVault("mine", "bastion")).toBeNull();
  });

  it("저장된 비밀번호를 어느 볼트에서든 찾는다", () => {
    const { set } = openSet();
    set.putTeam(team("t1"));
    set.getScope("t1")!.credentials.save({ secretRef: "secret:1", label: "팀 비밀번호", password: "p" });
    expect(set.getCredential("secret:1")).toMatchObject({ password: "p" });
    expect(set.getCredential("secret:2")).toBeNull();
  });
});

describe("볼트 묶음 — 지우기", () => {
  it("호스트를 저마다의 볼트에서 지우고, 지운 것을 돌려준다", () => {
    const { set } = openSet();
    set.putTeam(team("t1"));
    set.personal.hosts.create("h1", ssh("개인"));
    set.getScope("t1")!.hosts.create("h2", ssh("팀"));
    expect(set.removeHosts(["h1", "h2", "없음", "h1"]).map(({ host, vaultId }) => [host.id, vaultId])).toEqual([
      ["h1", PERSONAL_VAULT_ID],
      ["h2", "t1"],
    ]);
    expect(set.listHosts()).toEqual([]);
    // 저마다의 볼트에서만 지운다 — 다른 볼트에 없는 것의 지움 표시가 남지 않는다.
    const removed = (vaultId: string) => set.getScope(vaultId)!.vault.pending().flatMap(({ kind, id }) => (kind === "hosts" ? id : []));
    expect(removed(PERSONAL_VAULT_ID)).toEqual(["h1"]);
    expect(removed("t1")).toEqual(["h2"]);
  });

  it("하나를 지워도 다른 것에 딸린 값은 그대로다", () => {
    const { set } = openSet();
    set.putTeam(team("t1"));
    const { hosts, local, mine } = set.getScope("t1")!;
    for (const id of ["h1", "h2"]) {
      hosts.create(id, { ...ssh(id), terminalThemeId: "night-owl" });
      hosts.setFavorite(id, true);
      set.personal.settings.setMcpHostRule("host", id, "block");
    }
    hosts.remove("h1");
    expect([local.get("hostTheme", "h1"), local.get("hostTheme", "h2")]).toEqual([null, "night-owl"]);
    expect(mine!.hostValues("h2").favorite).toBe(true);
    expect(set.personal.settings.mcpHostRules.map(({ targetId }) => targetId)).toEqual(["h2"]);
  });

  it("한 볼트라도 고칠 수 없으면 아무것도 지우지 않는다", () => {
    const { set } = openSet();
    set.putTeam(team("t1"));
    set.personal.hosts.create("h1", ssh("개인"));
    set.getScope("t1")!.hosts.create("h2", ssh("팀"));
    const { vault } = set.getScope("t1")!;
    vault.receive({ records: vault.pending().map(({ kind, id, edit }) => ({ kind, id, at: edit.at, value: edit.after })), full: false, cursor: null });
    set.putTeam(team("t1", "viewer"));
    expect(() => set.removeHosts(["h1", "h2"])).toThrow(VaultReadOnlyError);
    expect(set.listHosts()).toHaveLength(2);
  });

  it("내가 지우면 거기 딸린 내 값·이 기기의 값·에이전트 권한도 지운다", () => {
    const { set } = openSet();
    set.putTeam(team("t1"));
    const { hosts, workspaces, groups, mine, local } = set.getScope("t1")!;
    const { settings } = set.personal;
    hosts.create("h1", { ...ssh("팀"), groupName: "가", terminalThemeId: "night-owl" });
    groups.create("g1", "가");
    hosts.setFavorite("h1", true);
    mine!.setCredentials("h1", { username: "나", password: "p" });
    const leaf = { kind: "leaf", target: { kind: "local", label: "L" } } as const;
    const { id } = workspaces.create({ name: "워크", root: { id: "r", kind: "split", axis: "horizontal", ratio: 0.5, first: { id: "a", ...leaf }, second: { id: "b", ...leaf } } });
    workspaces.setFavorite(id, true);
    settings.setMcpHostRule("host", "h1", "block");
    settings.setMcpHostRule("group", "g1", "block");
    groups.removeAt("가", "delete-subtree");
    workspaces.remove(id);
    const { vault } = { vault: set.getTeam("t1")!.mine };
    expect(["hostPrefs", "hostCredentials", "workspacePrefs"].flatMap((kind) => vault.list(kind))).toEqual([]);
    expect(local.stored()).toEqual({});
    expect(settings.mcpHostRules).toEqual([]);
    expect(set.personal.vault.get("mcpHostRules", mcpHostRuleId("host", "h1"))).toBeNull();
  });

  it("다른 사람이 지운 것이면 이 기기의 값만 지운다 — 받고서 새로 올릴 것을 만들지 않는다", () => {
    const { set } = openSet();
    set.putTeam(team("t1"));
    const { hosts, local, vault } = set.getScope("t1")!;
    hosts.create("h1", { ...ssh("팀"), terminalThemeId: "night-owl" });
    hosts.setFavorite("h1", true);
    set.personal.settings.setMcpHostRule("host", "h1", "block");
    const mine = set.getTeam("t1")!.mine;
    const before = [mine.pending().length, set.personal.vault.pending().length];
    vault.receive({ records: [{ kind: "hosts", id: "h1", at: "2030-01-01T00:00:00.000Z", value: null }], full: false, cursor: null });
    expect(hosts.getById("h1")).toBeNull();
    expect(local.stored()).toEqual({});
    expect([mine.pending().length, set.personal.vault.pending().length]).toEqual(before);
    expect(mine.get("hostPrefs", "h1")).toMatchObject({ favorite: true });
  });

  it("팀을 지우면 저장한 것도 지운다. 모두 비우면 개인도 비운다", () => {
    const { set, files, reopen } = openSet();
    set.putTeam(team("t1"));
    set.putTeam(team("t2"));
    set.personal.hosts.create("h1", ssh("개인"));
    set.personal.local.set("knownHostSeenAt", "k1", "언제");
    expect(set.removeTeam("t1")).toBe(true);
    expect(set.removeTeam("t1")).toBe(false);
    expect([...files.keys()].sort()).toEqual([PERSONAL_VAULT_ID, "t2"]);
    set.clear();
    const again = reopen();
    expect(again.listTeams()).toEqual([]);
    expect(again.listHosts()).toEqual([]);
    expect([...again.personal.vault.stored()]).toEqual([]);
    expect(again.personal.local.stored()).toEqual({});
  });

  it("저장하지 못해도 메모리에서는 모두 비운다 — 남으면 다음에 로그인한 계정의 것이 된다", () => {
    const { set, state } = openSet();
    set.putTeam(team("t1"));
    set.putTeam(team("t2"));
    set.personal.hosts.create("h1", ssh("개인"));
    set.personal.local.set("knownHostSeenAt", "k1", "언제");
    state.held = true;
    expect(() => set.clear()).toThrow("막힘");
    expect(set.listTeams()).toEqual([]);
    expect([...set.personal.vault.stored()]).toEqual([]);
    expect(set.personal.local.stored()).toEqual({});
  });
});

describe("볼트 묶음 — 알리기", () => {
  it("어느 볼트의 무엇이 누구 때문에 바뀌었는지 알린다", () => {
    const { set, changes } = openSet();
    set.putTeam(team("t1"));
    set.personal.hosts.create("h1", ssh("가"));
    set.getScope("t1")!.hosts.create("h2", ssh("나"));
    set.getScope("t1")!.hosts.setFavorite("h2", true);
    set.personal.vault.receive({ records: [{ kind: "snippets", id: "s1", at: "2026-01-01T00:00:00.000Z", value: { id: "s1" } }], full: false, cursor: null });
    expect(changes).toEqual([
      { vaultId: PERSONAL_VAULT_ID, records: [{ kind: "hosts", id: "h1" }], mine: false, from: "device" },
      { vaultId: "t1", records: [{ kind: "hosts", id: "h2" }], mine: false, from: "device" },
      { vaultId: "t1", records: [{ kind: "hostPrefs", id: "h2" }], mine: true, from: "device" },
      { vaultId: PERSONAL_VAULT_ID, records: [{ kind: "snippets", id: "s1" }], mine: false, from: "server" },
    ]);
  });

  it("보이는 것이 그대로면 저장만 하고 알리지 않는다", () => {
    const { set, changes, saves } = openSet();
    set.personal.vault.receive({ records: [], full: true, cursor: { revision: 3, epoch: 1 } });
    expect(changes).toEqual([]);
    expect(saves).toEqual([PERSONAL_VAULT_ID]);
  });

  it("그만 들으면 부르지 않는다", () => {
    const { set } = openSet();
    const listener = vi.fn();
    set.onChange(listener)();
    set.personal.hosts.create("h1", ssh("가"));
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("볼트 묶음 — 팀 역할", () => {
  it("역할이 바뀌면 고칠 수 있는지도 바뀐다. 다시 켜도 그렇다", () => {
    const { set, reopen } = openSet();
    expect(set.putTeam(team("t1", "viewer"))).toBe(true);
    const { hosts, vault } = set.getScope("t1")!;
    expect(vault.writable).toBe(false);
    expect(() => hosts.create("h1", ssh("가"))).toThrow(VaultReadOnlyError);
    expect(reopen().getScope("t1")!.vault.writable).toBe(false);
    set.putTeam(team("t1", "member"));
    expect(hosts.create("h1", ssh("가")).label).toBe("가");
  });
});
