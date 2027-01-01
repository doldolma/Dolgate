import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipcMain } from "electron";
import type { ChangeLog, HostDraft, SshHostRecord, VaultScope } from "@shared";
import { ipcChannels } from "../../common/ipc-channels";
import { addTeam, rdpHost, seed, sshHost, vaultsWith } from "../vaults.test-support";
import { registerHostsGroupsIpcHandlers } from "./hosts-groups";

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn(),
  },
}));

const ssh = (label: string, more: object = {}): HostDraft =>
  ({ kind: "ssh", label, hostname: `${label}.example.com`, port: 22, username: "ubuntu", authType: "password", ...more }) as HostDraft;

/** 개인 볼트와 팀 볼트 하나. */
function open(personal: Record<string, object[]> = {}, team: Record<string, object[]> = {}) {
  const vaults = vaultsWith(personal);
  const teamScope = addTeam(vaults, "team-1");
  seed(teamScope, team);
  const activityLogs = { append: vi.fn() };
  const ctx = {
    vaults,
    activityLogs,
    describeHostLabel: ({ label }: { label: string }) => label,
    describeHostTarget: () => "target",
    emitWorkspaceChanged: vi.fn(),
  };
  vi.mocked(ipcMain.handle).mockReset();
  registerHostsGroupsIpcHandlers(ctx as never);
  const handlers = new Map(vi.mocked(ipcMain.handle).mock.calls);
  const call = (channel: string, ...args: unknown[]): Promise<any> => handlers.get(channel)!({ sender: "window" } as never, ...args) as Promise<any>;
  const secretOf = (host: unknown) => vaults.getCredential((host as SshHostRecord).secretRef ?? "");
  const logged = () => activityLogs.append.mock.calls.map((args) => args[3] as Record<string, unknown>);
  return { ctx, vaults, personal: vaults.personal, team: teamScope, call, secretOf, logged };
}

const labels = ({ hosts }: VaultScope) => hosts.list().map(({ label }) => label);
const refused = /같은 볼트의/;

describe("hosts IPC — saving", () => {
  let opened: ReturnType<typeof open>;
  beforeEach(() => {
    opened = open(
      {
        hosts: [sshHost("my-jump"), sshHost("my-host", { tailnetId: "team-net" })],
        tailnets: [{ id: "my-net", label: "내 망" }],
        secrets: [
          { secretRef: "secret:mine", label: "내 것", password: "my-pw" },
          { secretRef: "secret:my-key", label: "내 키", privateKeyPem: "KEY" },
        ],
      },
      {
        hosts: [sshHost("team-jump"), sshHost("team-host", { label: "Prod", secretRef: "secret:team" })],
        tailnets: [{ id: "team-net", label: "팀 망" }],
        secrets: [{ secretRef: "secret:team", label: "팀 것", password: "team-pw" }],
      },
    );
  });

  it("creates a host in the vault the screen picked and keeps its password there", async () => {
    const { call, personal, team, secretOf, logged, ctx } = opened;
    const created = await call(ipcChannels.hosts.create, ssh("new"), { password: "pw" }, "team-1");
    expect(labels(team)).toContain("new");
    expect(labels(personal)).not.toContain("new");
    expect(secretOf(created)).toMatchObject({ label: "new", password: "pw" });
    expect(team.credentials.list()).toHaveLength(2);
    expect(personal.credentials.list()).toHaveLength(2);
    // 이름도 남긴다 — 호스트를 지운 뒤에도 최근 로그가 id 대신 이름을 보인다.
    expect(logged()).toContainEqual(expect.objectContaining({ hostId: created.id, label: "new", secretRef: created.secretRef }));
    expect(ctx.emitWorkspaceChanged).toHaveBeenCalledExactlyOnceWith("window");

    await call(ipcChannels.hosts.create, ssh("mine"));
    expect(labels(personal)).toContain("mine");
    await expect(call(ipcChannels.hosts.create, ssh("x"), undefined, "missing-team")).rejects.toThrow("이 기기에 없는 팀입니다.");
  });

  it("keeps an explicitly selected saved secret, and leaves no file paths on the host", async () => {
    const { call, personal, logged } = opened;
    const created = await call(ipcChannels.hosts.create, ssh("with-key", { authType: "privateKey", privateKeyPath: "/tmp/id", secretRef: "secret:my-key" }));
    expect(personal.hosts.getById(created.id)).toMatchObject({ secretRef: "secret:my-key", privateKeyPath: null, certificatePath: null });
    expect(personal.credentials.list()).toHaveLength(2);
    expect(logged()).toContainEqual(expect.objectContaining({ label: "with-key", secretRef: "secret:my-key" }));
  });

  // 방식을 바꾸기 전에 고른 키가 비밀번호로 붙는 호스트에 남지 않는다.
  it.each([
    ["password", { password: "pw" }],
    ["privateKey", { password: "pw", privateKeyPem: "KEY", passphrase: "pp", publicKey: "PUB" }],
    ["certificate", { password: "pw", privateKeyPem: "KEY", certificateText: "CERT", passphrase: "pp", publicKey: "PUB" }],
  ])("stores only what %s sign-in uses", async (authType, kept) => {
    const { call, secretOf } = opened;
    const all = { password: "pw", privateKeyPem: "KEY", certificateText: "CERT", passphrase: "pp", publicKey: "PUB" };
    const created = await call(ipcChannels.hosts.create, ssh("new", { authType }), all);
    const { secretRef, label, createdAt, updatedAt, ...content } = secretOf(created) as unknown as Record<string, unknown>;
    expect(content).toEqual(kept);
  });

  // 비밀번호로 붙는 호스트에 키가 걸려 있으면 붙지 못한다.
  it("drops the saved credential when the new sign-in method cannot use it, and keeps it otherwise", async () => {
    const { call, personal } = opened;
    const { id } = await call(ipcChannels.hosts.create, ssh("h", { secretRef: "secret:mine" }));
    const written = () => personal.vault.get("hosts", id);
    await call(ipcChannels.hosts.update, id, ssh("h", { port: 2222 }));
    expect(written()).toMatchObject({ port: 2222, secretRef: "secret:mine" });
    await call(ipcChannels.hosts.update, id, ssh("h", { authType: "agent" }));
    expect(written()).toMatchObject({ authType: "agent", secretRef: "secret:mine" });
    await call(ipcChannels.hosts.update, id, ssh("h", { authType: "privateKey" }));
    expect(written()).toMatchObject({ authType: "privateKey", secretRef: null });
    expect(personal.credentials.list()).toHaveLength(2);
  });

  // 비밀번호 없이 넣은 계정은 둘 곳이 없다. 말없이 버리면서 쓰던 것까지 떼었다.
  it.each([
    ["an RDP account without a password", { kind: "rdp", port: 3389 }, { username: "admin" }, "비밀번호를"],
    ["an RDP password without an account", { kind: "rdp", port: 3389 }, { password: "pw" }, "계정을"],
    ["a VNC account without a password", { kind: "vnc", port: 5900 }, { username: "alice" }, "비밀번호를"],
    ["a certificate without a key", { kind: "ssh", port: 22, username: "u", authType: "certificate" }, { certificateText: "CERT" }, "개인키"],
  ])("refuses %s and changes nothing", async (_name, fields, secrets, reason) => {
    const { call, vaults, personal } = opened;
    const draft = { label: "Box", hostname: "box", ...fields };
    const saved = fields.kind === "ssh" ? { privateKeyPem: "KEY", certificateText: "OLD" } : { username: "old", password: "old" };
    const created = await call(ipcChannels.hosts.create, draft, saved);
    await expect(call(ipcChannels.hosts.update, created.id, { ...draft, label: "Box 2", secretRef: null }, secrets)).rejects.toThrow(reason);
    await expect(call(ipcChannels.hosts.create, draft, secrets)).rejects.toThrow(reason);
    expect(vaults.getHost(created.id)).toMatchObject({ label: "Box", secretRef: created.secretRef });
    expect(personal.credentials.list()).toHaveLength(3);
  });

  // 여기서 필드를 하나라도 빠뜨리면 저장은 되는데 목록에 안 나온다(kind 가 없으면 그 종류의 목록에 안 걸린다).
  it.each([
    [{ kind: "rdp", hostname: "win", port: 3389 }, { kind: "rdp", username: "Administrator", domain: "CORP", password: "hunter2" }],
    [{ kind: "vnc", hostname: "lab", port: 5900 }, { kind: "vnc", password: "secret12" }],
  ])("stores the whole credential — account, kind and password: %o", async (draft, secrets) => {
    const { call, secretOf, vaults } = opened;
    const created = await call(ipcChannels.hosts.create, { label: "Box", ...draft }, secrets);
    expect(secretOf(created)).toMatchObject(secrets);
    const next = { ...secrets, password: "next" };
    await call(ipcChannels.hosts.update, created.id, { label: "Box", ...draft }, next);
    const updated = vaults.getHost(created.id);
    expect(secretOf(updated)).toMatchObject(next);
    // 비밀번호 칸을 비워 두고 저장하면 있던 것을 그대로 쓴다.
    await call(ipcChannels.hosts.update, created.id, { label: "Box 2", ...draft, secretRef: (updated as SshHostRecord).secretRef }, {});
    expect(vaults.getHost(created.id)).toMatchObject({ label: "Box 2", secretRef: (updated as SshHostRecord).secretRef });
  });

  it("edits a team host in its own vault", async () => {
    const { call, team, personal, secretOf, logged } = opened;
    const updated = await call(ipcChannels.hosts.update, "team-host", ssh("Prod", { hostname: "new" }), { password: "new-pw" });
    expect(team.hosts.getById("team-host")).toMatchObject({ hostname: "new" });
    expect(secretOf(updated)).toMatchObject({ password: "new-pw" });
    expect(personal.credentials.list()).toHaveLength(2);
    expect(logged()).toContainEqual(expect.objectContaining({ hostId: "team-host", label: "Prod", secretRef: updated.secretRef }));
    await expect(call(ipcChannels.hosts.update, "없는 것", ssh("x"))).rejects.toThrow("Host not found");
  });

  it("keeps what another device changed while the form was open", async () => {
    const { call, personal } = opened;
    const openedDraft = ssh("my-host", { hostname: "my-host.example.com", tailnetId: "team-net" });
    personal.hosts.update("my-host", { ...openedDraft, port: 2222 } as HostDraft);
    await call(ipcChannels.hosts.update, "my-host", { ...openedDraft, label: "renamed" }, undefined, openedDraft);
    expect(personal.hosts.getById("my-host")).toMatchObject({ label: "renamed", port: 2222 });
  });

  // 호스트는 다른 볼트의 레코드를 가리킬 수 없다 — 팀원에게는 없는 것을 가리키거나, 팀에서 빠진 뒤 깨진다.
  it("refuses to save a host that points into another vault", async () => {
    const { call, personal, team } = opened;
    const before = [labels(personal), labels(team)];
    await expect(call(ipcChannels.hosts.create, ssh("a", { jumpHostIds: ["my-jump"] }), undefined, "team-1")).rejects.toThrow(refused);
    await expect(call(ipcChannels.hosts.create, ssh("a", { tailnetId: "my-net" }), undefined, "team-1")).rejects.toThrow(refused);
    await expect(call(ipcChannels.hosts.create, ssh("a", { secretRef: "secret:mine" }), undefined, "team-1")).rejects.toThrow(refused);
    await expect(call(ipcChannels.hosts.create, ssh("a", { secretRef: "secret:team" }))).rejects.toThrow(refused);
    await expect(call(ipcChannels.hosts.update, "team-host", ssh("Prod", { secretRef: "secret:mine" }))).rejects.toThrow(refused);
    expect([labels(personal), labels(team)]).toEqual(before);

    // 같은 볼트 것·어디에도 없는 것은 된다.
    await call(ipcChannels.hosts.create, ssh("a", { jumpHostIds: ["team-jump"], tailnetId: "team-net" }), undefined, "team-1");
    await call(ipcChannels.hosts.create, ssh("b", { tailnetId: "gone" }));
    // 고치기 전부터 가리키던 것은 그대로 두고(옛 레코드), 새로 바꾸면 막는다.
    await call(ipcChannels.hosts.update, "my-host", ssh("Renamed", { tailnetId: "team-net" }));
    await expect(call(ipcChannels.hosts.update, "my-host", ssh("Renamed", { tailnetId: "team-net", jumpHostIds: ["team-jump"] }))).rejects.toThrow(refused);
    expect(personal.hosts.getById("my-host")).toMatchObject({ label: "Renamed", jumpHostIds: null });
  });
});

describe("hosts IPC — small changes and removal", () => {
  it("puts a login username where it belongs and tells the windows", async () => {
    const { call, vaults, personal, team, ctx } = open({ hosts: [sshHost("p", { username: "" })] }, { hosts: [sshHost("t", { username: "" })] });
    await call(ipcChannels.hosts.setLoginUsername, "p", "bob");
    await expect(call(ipcChannels.hosts.setLoginUsername, "t", "bob")).resolves.toMatchObject({ username: "bob" });
    expect(personal.vault.get("hosts", "p")).toMatchObject({ username: "bob" });
    // 팀 기록에 쓰면 팀 모두의 사용자 이름이 바뀐다 — 내 칸에 둔다.
    expect(team.vault.get("hosts", "t")).toMatchObject({ username: "" });
    expect(vaults.getHost("t")).toMatchObject({ username: "bob" });
    expect(ctx.emitWorkspaceChanged.mock.calls).toEqual([["window"], ["window"]]);
  });

  it("does not record a detected OS for a team the user can only view", async () => {
    const { call, vaults, personal, team } = open({ hosts: [sshHost("p")] }, { hosts: [sshHost("t")] });
    vaults.putTeam({ id: "team-1", name: "팀", role: "viewer", wrappedTeamDek: null });
    await call(ipcChannels.hosts.setDetectedOs, "p", { id: "ubuntu" });
    await call(ipcChannels.hosts.setDetectedOs, "t", { id: "ubuntu" });
    expect(personal.hosts.getById("p")).toMatchObject({ detectedOs: { id: "ubuntu" } });
    expect(team.hosts.getById("t")?.detectedOs ?? null).toBeNull();
  });

  it("saves notes and the agent permission separately, and marks a restored text in the history", async () => {
    const { call, vaults, personal, team, ctx } = open({ hosts: [sshHost("p", { notes: { text: "a\nb" } })] });
    await call(ipcChannels.hosts.saveNotes, "p", { text: "a\nc" });
    expect(personal.hosts.getById("p")?.notes).toEqual({ text: "a\nc" });
    expect(ctx.emitWorkspaceChanged).toHaveBeenCalledWith("window");
    await call(ipcChannels.hosts.saveNotes, "p", { agentEdit: false });
    expect(personal.hosts.getById("p")?.notes).toEqual({ text: "a\nc", agentEdit: false });
    await call(ipcChannels.hosts.saveNotes, "p", { text: "a\nb", restore: true });
    const [line] = vaults.personal.vault.list("changes") as unknown as ChangeLog[];
    // 에이전트 수정 허용은 이력에 남기지 않는다.
    expect(line.changes.map(({ restore }) => restore)).toEqual([true, undefined]);
    // 그룹은 볼트까지 고른다.
    team.groups.create("g", "Prod");
    await expect(call(ipcChannels.groups.saveNotes, "Prod", { text: "x" }, "team-1")).resolves.toMatchObject({ path: "Prod", notes: { text: "x" } });
  });

  // 지울 때마다 저장·창 알림을 하면 여러 개를 지우는 동안 그만큼 쓰고 다시 읽는다.
  it("removes several hosts at once, leaving a record of each and telling the windows once", async () => {
    const { call, vaults, ctx, logged } = open({ hosts: [sshHost("web", { label: "Web" }), sshHost("kept")] }, { hosts: [rdpHost("db", { label: "DB" })] });
    await call(ipcChannels.hosts.remove, ["web", "db", "없던 것"]);
    expect(vaults.listHosts().map(({ id }) => id)).toEqual(["kept"]);
    expect(logged()).toEqual([
      expect.objectContaining({ vaultId: "personal", hostId: "web", label: "Web" }),
      expect.objectContaining({ vaultId: "team-1", hostId: "db", label: "DB" }),
    ]);
    expect(ctx.emitWorkspaceChanged).toHaveBeenCalledExactlyOnceWith("window");
  });

  it("removes nothing when one of the hosts is in a read-only team", async () => {
    const { call, vaults, ctx } = open({ hosts: [sshHost("web")] }, { hosts: [sshHost("db")] });
    vaults.putTeam({ id: "team-1", name: "팀", role: "viewer", wrappedTeamDek: null });
    await expect(call(ipcChannels.hosts.remove, ["web", "db"])).rejects.toThrow("읽기 전용 팀입니다.");
    expect(vaults.listHosts()).toHaveLength(2);
    expect(ctx.activityLogs.append).not.toHaveBeenCalled();
  });
});

describe("groups IPC", () => {
  const paths = ({ groups }: VaultScope) => groups.list().map(({ path }) => path);

  it("writes a team's groups in that team, and the personal ones when no vault is given", async () => {
    const { call, personal, team, ctx } = open({}, { hosts: [sshHost("t", { groupName: "Prod" })] });
    const created = await call(ipcChannels.groups.create, "Prod", null, "team-1");
    await expect(call(ipcChannels.groups.rename, "Prod", "Prod2", "team-1")).resolves.toMatchObject({ nextPath: "Prod2", hosts: [{ id: "t", groupName: "Prod2" }] });
    await call(ipcChannels.groups.create, "Ops", null, "team-1");
    await expect(call(ipcChannels.groups.move, "Prod2", "Ops", "team-1")).resolves.toMatchObject({ nextPath: "Ops/Prod2" });
    await call(ipcChannels.groups.setOrder, [{ id: created.id, sortRank: 7 }], "team-1");
    expect(team.groups.getByPath("Ops/Prod2")).toMatchObject({ id: created.id, sortRank: 7 });
    expect(paths(team)).toEqual(["Ops", "Ops/Prod2"]);
    expect(paths(personal)).toEqual([]);

    const result = await call(ipcChannels.groups.remove, "Ops/Prod2", "delete-subtree", "team-1");
    expect(result).toEqual({ groups: [expect.objectContaining({ path: "Ops" })], hosts: [], savedWorkspaces: [] });
    expect(ctx.emitWorkspaceChanged).toHaveBeenCalledTimes(6);

    // 이 기기에 없는 팀이면 아무것도 쓰지 않고 던진다.
    await expect(call(ipcChannels.groups.create, "X", null, "missing-team")).rejects.toThrow("이 기기에 없는 팀입니다.");
    await call(ipcChannels.groups.create, "Home", null);
    expect([paths(personal), paths(team)]).toEqual([["Home"], ["Ops"]]);
  });

  it("counts what a removal took and gives the screen the lists that are left", async () => {
    const leaf = (id: string) => ({ id, kind: "leaf", target: { kind: "local", label: "L" } });
    const root = { id: "r", kind: "split", axis: "horizontal", ratio: 0.5, first: leaf("a"), second: leaf("b") };
    const { call, logged } = open({
      groups: [{ id: "g", name: "Servers", path: "Servers" }],
      hosts: [sshHost("h", { groupName: "Servers" }), sshHost("kept")],
      workspaces: [
        { version: 1, id: "w", name: "W", root, groupName: "Servers" },
        { version: 1, id: "w-kept", name: "K", root, groupName: null },
      ],
    });
    const result = await call(ipcChannels.groups.remove, "Servers", "delete-subtree");
    expect(result).toMatchObject({ groups: [], hosts: [{ id: "kept" }], savedWorkspaces: [{ id: "w-kept" }] });
    expect(result).not.toHaveProperty("removed");
    expect(logged()).toEqual([
      expect.objectContaining({ path: "Servers", removedGroupCount: 1, removedHostCount: 1, removedWorkspaceCount: 1 }),
    ]);
  });
});
