import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTeamDek,
  createTeamInviteSecret,
  openTeamInviteBox,
  parseTeamInviteLink,
  sealTeamInviteSecret,
  unwrapTeamDek,
} from "@shared";
import { createTeamHarness, PERSONAL_KEY, SERVER, sshDraft, T0 } from "./team-sync.test-support";

// 팀 관리(만들기·초대 링크·참여·멤버·나가기)를 가짜 서버로 시험한다. 같은 서버의 두 계정은 서버의
// userId 와 앱의 로그인 컨텍스트를 함께 바꿔 흉내 낸다(로그아웃 → 다른 계정으로 로그인).

let tempDir = "";

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn((name: string) => (name === "userData" ? tempDir : os.tmpdir())),
    getVersion: vi.fn(() => "1.9.14-test"),
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, "utf8")),
    decryptString: vi.fn((value: Buffer) => value.toString("utf8")),
  },
}));

const OTHER_PERSONAL_KEY = Buffer.alloc(32, 9).toString("base64");
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "dolgate-team-service-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.DOLSSH_USER_DATA_DIR;
  rmSync(tempDir, { recursive: true, force: true });
});

/** 다른 계정으로 로그인한 것처럼 바꾼다 — 서버의 사용자와 앱의 동기화 컨텍스트(개인 DEK 포함). */
function signInAs(
  harness: Awaited<ReturnType<typeof createTeamHarness>>,
  userId: string,
  personalKey: string,
): void {
  harness.server.userId = userId;
  harness.context.userId = userId;
  harness.context.vaultKeyBase64 = personalKey;
  harness.context.accessToken = `access-${userId}`;
}

describe("TeamService", () => {
  it("creates a team, shares a host through an invite link, and the second account receives it", async () => {
    const harness = await createTeamHarness(tempDir);

    const created = await harness.teams.create("  Acme  ");

    const [post] = harness.server.requestsTo("POST", "/teams");
    expect(post.body.id).toMatch(UUID_V4);
    expect(post.body.name).toBe("Acme");
    expect(post.headers.get("X-Dolgate-Vault-Epoch")).toBe("3");
    // 팀 키는 이 기기에서 만들고 내 개인 DEK 로 감싼 사본만 올린다.
    const teamDek = unwrapTeamDek(String(post.body.wrappedTeamDek), Buffer.from(PERSONAL_KEY, "base64"), created.id);
    expect(created).toEqual({ id: post.body.id, name: "Acme", role: "owner", syncState: "ready", syncError: null });
    expect(harness.teams.list()).toEqual([created]);
    expect(harness.onChanged).toHaveBeenCalled();

    // 팀에 비밀번호가 든 호스트를 둔다(호스트를 만드는 IPC 가 하는 일과 같다).
    const owner = harness.catalog();
    const scope = owner.getScope(created.id)!;
    await scope.secrets.save(
      "secret:team-pw",
      JSON.stringify({ secretRef: "secret:team-pw", label: "prod", password: "hunter2", updatedAt: T0 }),
    );
    scope.secretMetadata.upsert({ secretRef: "secret:team-pw", label: "prod", hasPassword: true, hasPassphrase: false });
    owner.createHost(created.id, "team-host", { ...sshDraft("prod"), agentForwarding: true }, "secret:team-pw");
    await harness.service.pushDirty();

    const { link, invite } = await harness.teams.createInvite(created.id);
    expect(link.startsWith(`${SERVER}/invite/${invite.code}#v1.`)).toBe(true);
    const days = (Date.parse(invite.expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7);
    // 상자는 링크의 비밀값으로만 열리고, 그 안에 팀 키가 있다.
    const stored = harness.server.invites.get(invite.code)!;
    const opened = openTeamInviteBox({ secret: parseTeamInviteLink(link).secret, teamId: created.id, box: stored.box });
    expect(opened.teamDek).toEqual(teamDek);

    // 로그아웃하고 같은 서버의 다른 계정으로 들어간다.
    await harness.service.purgeAll();
    signInAs(harness, "user-2", OTHER_PERSONAL_KEY);

    const info = await harness.teams.getInviteInfo(link);
    expect(info).toEqual({
      teamId: created.id,
      teamName: "Acme",
      inviterEmail: "user-1@example.com",
      memberCount: 1,
      role: "member",
      expiresAt: invite.expiresAt,
      alreadyJoined: false,
    });
    const joined = await harness.teams.join(link);
    expect(joined).toMatchObject({ id: created.id, name: "Acme", role: "member", syncState: "ready" });
    await harness.tickLoops();

    const member = harness.catalog();
    // agent forwarding 은 만든 사람의 값이라 따라오지 않는다.
    expect(member.getHost("team-host")).toMatchObject({ label: "prod", agentForwarding: null });
    await expect(member.loadSecret("secret:team-pw")).resolves.toContain("hunter2");
    const wrappedForB = harness.server.teams.get(created.id)!.members.get("user-2")!.wrapped;
    expect(unwrapTeamDek(wrappedForB, Buffer.from(OTHER_PERSONAL_KEY, "base64"), created.id)).toEqual(teamDek);
    await expect(harness.teams.getInviteInfo(link)).resolves.toMatchObject({ alreadyJoined: true, memberCount: 2 });
  });

  it("recovers an unreadable owner copy without changing membership", async () => {
    const h = await createTeamHarness(tempDir);
    const team = await h.teams.create("Recovery");
    const { link } = await h.teams.createInvite(team.id);
    h.server.teams.get(team.id)!.members.get("user-1")!.wrapped = "invalid";
    await h.teams.refresh();
    expect(await h.teams.previewInvite(link)).toMatchObject({ alreadyJoined: false });
    expect(await h.teams.join(link)).toMatchObject({ syncState: "ready", role: "owner" });
    expect(await h.teams.previewInvite(link)).toMatchObject({ alreadyJoined: true });
  });

  it("rejects an invite withdrawn between lookup and join without a placeholder", async () => {
    const h = await createTeamHarness(tempDir);
    const team = await h.teams.create("Withdrawn");
    const { link } = await h.teams.createInvite(team.id);
    await h.service.purgeAll();
    signInAs(h, "user-2", OTHER_PERSONAL_KEY);
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/join") ? Response.json({ code: "team_invite_invalid" }, { status: 404 }) : send(input, init));
    await expect(h.teams.join(link)).rejects.toMatchObject({ code: "team_invite_invalid" });
    expect(await h.teams.refresh()).toEqual([]);
    expect(await h.secretStore.load(h.pendingTeamJoinAccount(team.id))).toBeNull();
  });

  it("keeps a created team on this device even when reading the team list fails right after", async () => {
    const harness = await createTeamHarness(tempDir);
    harness.server.failNextList = true;

    const created = await harness.teams.create("Acme");

    // 서버에는 만들어졌고 이 기기 목록에도 있다. 만들기는 루프의 다시 하기를 기다리지 않고 돌아오고(끊긴 동안 화면이
    // 멈추지 않게), 루프가 스스로 목록을 다시 읽어 키를 풀고 그 팀을 연다.
    expect(created).toMatchObject({ name: "Acme", role: "owner" });
    await vi.waitFor(() => expect(harness.teams.list()).toEqual([{ ...created, syncState: "ready" }]));
  });

  it("renames, hands over ownership, and leaves, keeping the local list in step", async () => {
    const harness = await createTeamHarness(tempDir);
    const created = await harness.teams.create("Acme");
    harness.server.teams.get(created.id)!.members.set("user-2", harness.server.newMember("member", "wrapped-2"));

    await harness.teams.rename(created.id, "Acme Ops");
    expect(harness.server.teams.get(created.id)!.name).toBe("Acme Ops");
    expect(harness.teams.list()[0]).toMatchObject({ name: "Acme Ops", role: "owner" });

    // 다른 멤버가 남은 소유자는 넘기기 전에 나갈 수 없다(서버가 거절한다).
    await expect(harness.teams.leave(created.id)).rejects.toThrow(/소유권/);
    expect(harness.teams.list()).toHaveLength(1);

    await harness.teams.transferOwnership(created.id, "user-2");
    expect(harness.server.teams.get(created.id)!.members.get("user-2")!.role).toBe("owner");
    // 옛 소유자는 관리자가 된다.
    expect(harness.teams.list()[0]).toMatchObject({ role: "admin" });

    harness.onChanged.mockClear();
    await harness.teams.leave(created.id);
    expect(harness.server.teams.get(created.id)!.members.has("user-1")).toBe(false);
    expect(harness.teams.list()).toEqual([]);
    expect(harness.storage.listTeamIds()).toEqual([]);
    expect(harness.onChanged).toHaveBeenCalled();
  });

  it("lists and removes members and revokes links", async () => {
    const harness = await createTeamHarness(tempDir);
    const created = await harness.teams.create("Acme");
    harness.server.teams.get(created.id)!.members.set("user-2", harness.server.newMember("member", "wrapped-2"));
    const { invite } = await harness.teams.createInvite(created.id, { expiresInHours: 24 });

    expect((await harness.teams.listMembers(created.id)).map((member) => [member.userId, member.role])).toEqual([
      ["user-1", "owner"],
      ["user-2", "member"],
    ]);
    expect(await harness.teams.listInvites(created.id)).toEqual([
      expect.objectContaining({ code: invite.code, active: true, revokedAt: null }),
    ]);

    await harness.teams.revokeInvite(created.id, invite.code);
    expect(await harness.teams.listInvites(created.id)).toEqual([
      expect.objectContaining({ code: invite.code, active: false, revokedAt: expect.any(String) }),
    ]);

    await harness.teams.removeMember(created.id, "user-2");
    expect((await harness.teams.listMembers(created.id)).map((member) => member.userId)).toEqual(["user-1"]);
  });

  it("lets admins copy a live invite link again, and only while the link lives", async () => {
    const harness = await createTeamHarness(tempDir);
    const created = await harness.teams.create("Acme");
    const { link, invite } = await harness.teams.createInvite(created.id);
    expect(invite.link).toBe(link);
    // 서버에는 팀 키로 잠근 비밀값만 간다 — 링크의 비밀값 그대로는 요청 어디에도 없다.
    const [post] = harness.server.requestsTo("POST", `/teams/${created.id}/invites`);
    expect(post.body.sealedSecret).toEqual(expect.any(String));
    expect(JSON.stringify(post.body)).not.toContain(link.split("#v1.")[1]);
    expect(await harness.teams.listInvites(created.id)).toEqual([expect.objectContaining({ code: invite.code, link })]);

    // 링크로 들어온 다른 계정(다른 개인 키)은 멤버로는 링크 목록을 받지 못한다 — 링크는 관리자 이상의 일이다.
    await harness.service.purgeAll();
    signInAs(harness, "user-2", OTHER_PERSONAL_KEY);
    await harness.teams.join(link);
    await expect(harness.teams.listInvites(created.id)).rejects.toThrow("팀 관리자만 할 수 있습니다.");
    // 소유자가 관리자로 올리면 자기 팀 키로 같은 링크를 다시 복사한다.
    harness.server.teams.get(created.id)!.members.get("user-2")!.role = "admin";
    expect(await harness.teams.listInvites(created.id)).toEqual([expect.objectContaining({ code: invite.code, link })]);

    // 잠근 비밀값이 없거나(이 기능 전에 만든 링크) 다른 팀 키로 잠겨 열리지 않으면 그 링크만 다시 복사할 수 없다.
    const mine = await harness.teams.createInvite(created.id);
    const older = await harness.teams.createInvite(created.id);
    harness.server.invites.get(older.invite.code)!.sealedSecret = null;
    const foreign = await harness.teams.createInvite(created.id);
    harness.server.invites.get(foreign.invite.code)!.sealedSecret = sealTeamInviteSecret({
      secret: createTeamInviteSecret(),
      teamId: created.id,
      teamDek: createTeamDek(),
    });
    await harness.teams.revokeInvite(created.id, invite.code);

    const links = Object.fromEntries((await harness.teams.listInvites(created.id)).map((item) => [item.code, item.link]));
    expect(links).toEqual({
      [invite.code]: null,
      [mine.invite.code]: mine.link,
      [older.invite.code]: null,
      [foreign.invite.code]: null,
    });
  });

  it("invites with a role, joins as that role, and lets an admin change roles while a viewer cannot invite", async () => {
    const harness = await createTeamHarness(tempDir);
    const created = await harness.teams.create("Acme");
    const { link } = await harness.teams.createInvite(created.id, { role: "viewer" });
    const [post] = harness.server.requestsTo("POST", `/teams/${created.id}/invites`);
    expect(post.body.role).toBe("viewer");
    expect(await harness.teams.listInvites(created.id)).toEqual([expect.objectContaining({ role: "viewer" })]);
    // 역할 칸을 모르는 서버의 링크는 멤버 링크로 읽는다.
    const older = await harness.teams.createInvite(created.id);
    delete (harness.server.invites.get(older.invite.code) as { role?: string }).role;
    expect((await harness.teams.listInvites(created.id)).find((item) => item.code === older.invite.code)?.role).toBe("member");
    await harness.teams.revokeInvite(created.id, older.invite.code);

    await harness.service.purgeAll();
    signInAs(harness, "user-2", OTHER_PERSONAL_KEY);
    // 참여 카드가 역할을 미리 알리고, 들어오면 그 역할이다 — 팀 목록을 다시 읽기 전에도.
    await expect(harness.teams.previewInvite(link)).resolves.toMatchObject({ status: "ok", role: "viewer" });
    await expect(harness.teams.join(link)).resolves.toMatchObject({ id: created.id, role: "viewer" });
    // 읽기 전용은 링크를 만들지 못한다(서버가 거절하고, 앱 언어 문구로 알린다).
    await expect(harness.teams.createInvite(created.id)).rejects.toThrow("팀 관리자만 할 수 있습니다.");

    // 소유자가 읽기 전용을 멤버로 올린다.
    await harness.service.purgeAll();
    signInAs(harness, "user-1", PERSONAL_KEY);
    await harness.service.refreshTeams();
    await harness.teams.setMemberRole(created.id, "user-2", "member");
    const [put] = harness.server.requestsTo("PUT", `/teams/${created.id}/members/user-2/role`);
    expect(put.body).toEqual({ role: "member" });
    expect(harness.server.teams.get(created.id)!.members.get("user-2")!.role).toBe("member");
    // 소유자 자리는 역할 바꾸기로 바뀌지 않는다.
    await expect(harness.teams.setMemberRole(created.id, "user-1", "admin")).rejects.toThrow("줄 수 없는 역할입니다.");
  });

  it("deletes a team and it leaves this device at once", async () => {
    const harness = await createTeamHarness(tempDir);
    const created = await harness.teams.create("Acme");

    await harness.teams.remove(created.id);

    expect(harness.server.teams.has(created.id)).toBe(false);
    expect(harness.teams.list()).toEqual([]);
    expect(harness.activeLoops()).toBe(0);
  });

  it("previews a link for the join card and says why one cannot be opened", async () => {
    const harness = await createTeamHarness(tempDir);
    const created = await harness.teams.create("Acme");
    const { link, invite } = await harness.teams.createInvite(created.id, { expiresInHours: 1 });
    const hours = (Date.parse(invite.expiresAt) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(0.98);
    expect(hours).toBeLessThanOrEqual(1);
    const revoked = await harness.teams.createInvite(created.id);
    await harness.teams.revokeInvite(created.id, revoked.invite.code);

    await harness.service.purgeAll();
    signInAs(harness, "user-2", OTHER_PERSONAL_KEY);
    await expect(harness.teams.previewInvite(link)).resolves.toEqual({
      status: "ok",
      teamId: created.id,
      teamName: "Acme",
      inviterEmail: "user-1@example.com",
      memberCount: 1,
      role: "member",
      expiresAt: invite.expiresAt,
      alreadyJoined: false,
    });
    // 미리 보기는 팀 키 상자를 받지 않는다 — 참여할 때만 받는다.
    expect(harness.server.requestsTo("POST", `/invite/${invite.code}/join`)).toHaveLength(0);
    await harness.teams.join(link);
    await expect(harness.teams.previewInvite(link)).resolves.toMatchObject({ status: "ok", alreadyJoined: true });

    await expect(harness.teams.previewInvite(revoked.link)).resolves.toEqual({ status: "expired" });
    await expect(harness.teams.previewInvite(link.replace(SERVER, "https://other.example.com:8443"))).resolves.toEqual({
      status: "other-server",
      serverHost: "other.example.com:8443",
    });
    await expect(harness.teams.previewInvite(link.slice(0, link.indexOf("#")))).resolves.toEqual({ status: "invalid" });
    await expect(harness.teams.previewInvite(link.replace("#v1.", "#v2."))).resolves.toEqual({ status: "update-required" });
  });

  it("refuses what it cannot do: a locked vault, odd link lifetimes, another server's link", async () => {
    const harness = await createTeamHarness(tempDir);
    const created = await harness.teams.create("Acme");

    for (const expiresInHours of [30 * 24 + 1, 0, 1.5]) {
      await expect(harness.teams.createInvite(created.id, { expiresInHours })).rejects.toThrow("초대 링크 기한은 1시간~30일로 정할 수 있습니다.");
    }
    const { link } = await harness.teams.createInvite(created.id);
    const foreign = link.replace(SERVER, "https://other.example.com");
    await expect(harness.teams.getInviteInfo(foreign)).rejects.toThrow("다른 동기화 서버의 초대 링크입니다.");
    await expect(harness.teams.create("   ")).rejects.toThrow("팀 이름을 입력해 주세요.");

    harness.vault.status = "locked";
    await expect(harness.teams.create("Second")).rejects.toThrow("로그인하고 동기화 암호를 입력한 뒤에 팀을 쓸 수 있습니다.");
    expect(harness.server.requestsTo("POST", "/teams")).toHaveLength(1);
  });
});

// 동기화 암호를 초기화하면 서버가 그 사람을 모든 팀에서 빼고 혼자인 팀은 지운다. 초기화 확인 창이 그것을 알리려고 묻는다.
describe("TeamService.listForVaultReset", () => {
  const SHARED_TEAM = "11111111-1111-4111-8111-111111111111";
  const SOLO_TEAM = "22222222-2222-4222-8222-222222222222";

  async function withServerTeams() {
    const harness = await createTeamHarness(tempDir);
    const { TeamService } = await import("./team-service");
    const shared = harness.server.addTeam(SHARED_TEAM, "Acme", "wrapped-acme");
    shared.members.set("user-2", harness.server.newMember("member", "wrapped-2"));
    harness.server.addTeam(SOLO_TEAM, "Solo", "wrapped-solo");
    const teams = new TeamService({ auth: harness.auth, teamSync: harness.service, serverUrl: () => SERVER });
    return { harness, teams };
  }

  it("reads the server's list with the teams I am alone in, even while the vault is locked", async () => {
    const { harness, teams } = await withServerTeams();
    harness.vault.status = "locked";

    expect(await teams.listForVaultReset()).toEqual([
      { name: "Acme", soleMember: false },
      { name: "Solo", soleMember: true },
    ]);
    expect(harness.server.requestsTo("GET", "/teams")).toHaveLength(1);
  });

  it("falls back to the teams on this device when the server cannot be read", async () => {
    const { harness, teams } = await withServerTeams();
    harness.storage.upsertTeamInfo(SHARED_TEAM, {
      name: "Acme",
      role: "member",
      wrappedTeamDek: null,
      dataFloor: 0,
      updatedAt: T0,
    });
    const { TeamService } = await import("./team-service");
    const hidden = new TeamService({ auth: harness.auth, teamSync: harness.service, serverUrl: () => SERVER, teamsEnabled: () => false });
    harness.server.failNextList = true;
    expect(await hidden.listForVaultReset()).toEqual([{ name: "Acme", soleMember: null }]);
    harness.server.failNextList = true;

    expect(await teams.listForVaultReset()).toEqual([{ name: "Acme", soleMember: null }]);
  });

  it("uses this device's list without a known server or a session", async () => {
    const { harness } = await withServerTeams();
    harness.storage.upsertTeamInfo(SOLO_TEAM, { name: "Solo", role: "owner", wrappedTeamDek: null, dataFloor: 0, updatedAt: T0 });

    // main 이 서버 주소를 넘기지 않은 서비스(시험 기본)는 서버에 묻지 않는다.
    expect(await harness.teams.listForVaultReset()).toEqual([{ name: "Solo", soleMember: null }]);
    const { TeamService } = await import("./team-service");
    const signedOut = new TeamService({
      auth: { ...harness.auth, getState: () => ({ status: "unauthenticated" }) },
      teamSync: harness.service,
      serverUrl: () => SERVER,
    });
    expect(await signedOut.listForVaultReset()).toEqual([{ name: "Solo", soleMember: null }]);
    expect(harness.server.requestsTo("GET", "/teams")).toEqual([]);
  });
});
