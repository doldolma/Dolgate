import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changedFields, stamped, type ChangeLog, type HostRecord } from "@shared";
import { createSyncedTeam, host, open, TEAM_ID } from "./team-sync.test-support";

// 팀 볼트에 받은 것을 얹을 때 — 받기는 로컬 목록을 모으며 팀 비밀값을 읽느라 기다린다. 그 사이 이 기기에서 고친 팀 레코드를
// 받은 것으로 덮으면 내 편집이 조용히 사라진다. 쓰는 순간 그 레코드의 로컬 시각을 다시 본다.

let tempDir = "";

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn((name: string) => (name === "userData" ? tempDir : os.tmpdir())),
    getVersion: vi.fn(() => "1.9.16-test"),
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, "utf8")),
    decryptString: vi.fn((value: Buffer) => value.toString("utf8")),
  },
}));

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "dolgate-team-apply-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(tempDir, { recursive: true, force: true });
});

const T1 = "2026-11-20T01:00:00.000Z";
const T2 = "2026-11-20T02:00:00.000Z";

describe("team vault sync", () => {
  it("forgets a team the server no longer lists, along with its pending join link", async () => {
    const harness = await createSyncedTeam(tempDir);
    await harness.secretStore.save(harness.pendingTeamJoinAccount(TEAM_ID), "leftover");
    harness.server.teams.get(TEAM_ID)!.members.delete("user-1");

    await harness.service.refreshTeams();

    expect(harness.storage.getState().teams).toEqual({});
    await expect(harness.secretStore.load(harness.pendingTeamJoinAccount(TEAM_ID))).resolves.toBeNull();
    expect(harness.activeLoops()).toBe(0);
    expect(harness.onChanged).toHaveBeenCalled();
    // 지우기 직전에 그 팀 호스트를 실어 알린다 — 그 호스트의 열린 연결을 닫는다(main.ts).
    expect(harness.forgotten).toEqual([{ teamId: TEAM_ID, hostIds: ["team-a", "team-b"], stillStored: true }]);
  });

  it("keeps a team record this device edited while the pull was reading, and pushes it next", async () => {
    const harness = await createSyncedTeam(tempDir, []);
    harness.server.putRecord(TEAM_ID, "secrets", "secret:db", { secretRef: "secret:db", label: "db", password: "pw", updatedAt: T1 }, harness.teamKey, T1);
    harness.server.putRecord(TEAM_ID, "hosts", "team-h", host("team-h", { label: "box", updatedAt: T1 }), harness.teamKey, T1);
    await harness.tickLoops();
    expect(harness.catalog().getHost("team-h")).toMatchObject({ label: "box" });

    // 다른 멤버가 T2 에 고쳤다. 이 기기는 다음 받기가 팀 비밀값을 읽는 사이(로컬 목록을 다 모은 뒤) 고친다.
    harness.server.putRecord(TEAM_ID, "hosts", "team-h", host("team-h", { label: "remote", updatedAt: T2 }), harness.teamKey, T2);
    const seen = harness.server.requests.length;
    const readTeamSecret = harness.storage.readTeamSecret.bind(harness.storage);
    let edited = false;
    vi.spyOn(harness.storage, "readTeamSecret").mockImplementation((teamId, secretRef) => {
      const pulling = harness.server.requests
        .slice(seen)
        .some((request) => request.method === "GET" && request.path === `/teams/${TEAM_ID}/sync`);
      if (pulling && !edited) {
        edited = true;
        harness.catalog().updateHost("team-h", { kind: "ssh", label: "local", hostname: "team-h.example.com", port: 22, username: "ubuntu", authType: "password" }, null);
      }
      return readTeamSecret(teamId, secretRef);
    });

    await harness.tickLoops();
    expect(edited).toBe(true);
    expect(harness.catalog().getHost("team-h")).toMatchObject({ label: "local" });

    await harness.tickLoops();
    const row = harness.server.teams.get(TEAM_ID)!.records.get("hosts")!.get("team-h")!;
    expect(open<{ label: string }>(row.encrypted_payload, harness.teamKey).label).toBe("local");
    expect(harness.catalog().getHost("team-h")).toMatchObject({ label: "local" });
  });

  // 개인과 같은 규칙 — 받은 지움으로 사라진 그룹에 남은 Workspace 는 남은 가장 가까운 위 그룹으로 옮겨 올린다(지우지 않는다).
  it("moves a team workspace out of a group another device deleted, up to the nearest group left", async () => {
    const harness = await createSyncedTeam(tempDir, []);
    const group = (id: string, path: string, parentPath: string | null) => ({
      id,
      name: path.split("/").pop()!,
      path,
      parentPath,
      createdAt: T1,
      updatedAt: T1,
    });
    harness.server.putRecord(TEAM_ID, "groups", "g-ops", group("g-ops", "ops", null), harness.teamKey, T1);
    harness.server.putRecord(TEAM_ID, "groups", "g-db", group("g-db", "ops/db", "ops"), harness.teamKey, T1);
    harness.server.putRecord(
      TEAM_ID,
      "workspaces",
      "w-db",
      {
        version: 1,
        id: "w-db",
        name: "db panes",
        root: {
          id: "split",
          kind: "split",
          axis: "horizontal",
          ratio: 0.5,
          first: { id: "left", kind: "leaf", target: { kind: "local", label: "local" } },
          second: { id: "right", kind: "leaf", target: { kind: "local", label: "local" } },
        },
        favorite: false,
        groupName: "ops/db",
        createdAt: T1,
        updatedAt: T1,
      },
      harness.teamKey,
      T1,
    );
    await harness.tickLoops();
    expect(harness.storage.getTeamState(TEAM_ID)!.data.savedWorkspaces.map((entry) => entry.groupName)).toEqual([
      "ops/db",
    ]);

    harness.server.deleteRecord(TEAM_ID, "groups", "g-db", T2);
    await harness.tickLoops();
    await harness.tickLoops();

    expect(harness.storage.getTeamState(TEAM_ID)!.data.savedWorkspaces[0]).toMatchObject({ id: "w-db", groupName: "ops" });
    const row = harness.server.teams.get(TEAM_ID)!.records.get("workspaces")!.get("w-db")!;
    expect(open<{ groupName: string }>(row.encrypted_payload, harness.teamKey).groupName).toBe("ops");
  });

  // MCP 호스트 권한은 내 개인 설정이다 — 팀원이 그 팀 호스트를 지우면 내가 정해 둔 규칙도 지워 개인 볼트의 지움으로 올린다.
  it("forgets my MCP host rules for team hosts and groups another member deleted", async () => {
    const harness = await createSyncedTeam(tempDir, []);
    harness.server.putRecord(TEAM_ID, "hosts", "team-h", host("team-h", { updatedAt: T1 }), harness.teamKey, T1);
    await harness.tickLoops();
    harness.storage.updateState((state) => {
      state.settings.mcpHostRules = [
        { id: "host:team-h", target: "host", targetId: "team-h", access: "block", updatedAt: T1 },
        { id: "host:other", target: "host", targetId: "other", access: "ask", updatedAt: T1 },
      ];
    });

    harness.server.deleteRecord(TEAM_ID, "hosts", "team-h", T2);
    await harness.tickLoops();

    expect(harness.storage.getState().settings.mcpHostRules.map((rule) => rule.id)).toEqual(["host:other"]);
    expect(harness.storage.getState().data.syncOutbox).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "mcpHostRules", recordId: "host:team-h" })]),
    );
  });
});

// 팀 볼트도 개인 볼트와 똑같이 이력과 합친다(sync-service.loop.test.ts 와 같은 규칙).
describe("team vault history", () => {
  /** 다른 멤버의 저장 — 레코드와 이력을 함께 올린다. */
  function saveAsMember(
    harness: Awaited<ReturnType<typeof createSyncedTeam>>,
    before: HostRecord,
    patch: object,
    updatedAt: string,
  ) {
    const after = stamped({ ...before, ...patch, updatedAt } as HostRecord);
    const log: ChangeLog = {
      id: "log-member",
      kind: "hosts",
      recordId: before.id,
      deviceId: "member-device",
      changes: [
        {
          set: "member-save",
          time: updatedAt,
          by: { userId: "user-2", email: "sora@example.com" },
          fields: changedFields("hosts", before, after)!,
        },
      ],
      updatedAt,
    };
    harness.server.putRecord(TEAM_ID, "changes", log.id, log, harness.teamKey, updatedAt);
    harness.server.putRecord(TEAM_ID, "hosts", after.id, after, harness.teamKey, updatedAt);
  }
  const uploaded = <T>(harness: Awaited<ReturnType<typeof createSyncedTeam>>, kind: string) =>
    [...(harness.server.teams.get(TEAM_ID)!.records.get(kind)?.values() ?? [])].map((row) =>
      open<T>(row.encrypted_payload, harness.teamKey),
    );

  it("keeps both edits when two members changed different fields, and shares who changed what", async () => {
    const harness = await createSyncedTeam(tempDir, [host("team-h", { label: "box" })]);
    const base = harness.storage.getTeamState(TEAM_ID)!.data.hosts[0]!;
    const { asOneSave, setChangeAuthor } = await import("./vault-history");
    setChangeAuthor(() => ({ userId: "user-1", email: "me@example.com" }));
    asOneSave(() => harness.catalog().updateHost("team-h", { ...(base as object), port: 2222 } as never));
    saveAsMember(harness, base, { label: "web" }, new Date(Date.now() + 60_000).toISOString());

    await harness.tickLoops();
    await harness.tickLoops();

    expect(harness.storage.getTeamState(TEAM_ID)!.data.hosts[0]).toMatchObject({ label: "web", port: 2222 });
    expect(uploaded(harness, "hosts")).toEqual([expect.objectContaining({ label: "web", port: 2222 })]);
    // 이력은 팀 키로 잠근 줄로 오가고, 저마다 자기 줄만 쓴다.
    expect(
      uploaded<ChangeLog>(harness, "changes")
        .flatMap((log) => log.changes.map((change) => [change.by?.userId, Object.keys(change.fields!)]))
        .sort(),
    ).toEqual([
      ["user-1", ["port"]],
      ["user-2", ["label"]],
    ]);
  });

  it("shows the history to a read-only member and pushes nothing for them", async () => {
    const harness = await createSyncedTeam(tempDir, [host("team-h", { label: "box" })]);
    harness.server.teams.get(TEAM_ID)!.members.get("user-1")!.role = "viewer";
    await harness.service.refreshTeams();
    const base = harness.storage.getTeamState(TEAM_ID)!.data.hosts[0]!;
    saveAsMember(harness, base, { label: "web" }, T2);
    // 이력을 모르는 앱이 고친 것도 대신 적지 않는다 — 올릴 수 없다.
    harness.server.requests.length = 0;
    await harness.tickLoops();

    expect(harness.storage.getTeamState(TEAM_ID)!.data.changes).toMatchObject([{ id: "log-member", recordId: "team-h" }]);
    expect(harness.server.requests.filter((request) => request.method === "POST")).toEqual([]);
  });
});
