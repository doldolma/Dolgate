import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    harness.server.putRecord(TEAM_ID, "secrets", "secret:db", { secretRef: "secret:db", label: "db", password: "pw", updatedAt: T1 }, harness.teamKey, T1, "user-2");
    harness.server.putRecord(TEAM_ID, "hosts", "team-h", host("team-h", { label: "box", updatedAt: T1 }), harness.teamKey, T1, "user-2");
    await harness.tickLoops();
    expect(harness.catalog().getHost("team-h")).toMatchObject({ label: "box" });

    // 다른 멤버가 T2 에 고쳤다. 이 기기는 다음 받기가 팀 비밀값을 읽는 사이(로컬 목록을 다 모은 뒤) 고친다.
    harness.server.putRecord(TEAM_ID, "hosts", "team-h", host("team-h", { label: "remote", updatedAt: T2 }), harness.teamKey, T2, "user-2");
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
});
