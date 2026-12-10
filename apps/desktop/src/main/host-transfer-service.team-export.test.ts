import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSyncedTeam as createSyncedTeamIn, host, sshDraft, TEAM_ID } from "./team-sync.test-support";

const T1 = "2026-11-20T01:00:00.000Z";

// 써 보는 점검 13번: 팀 호스트·그룹 내보내기. 실제 상태 파일과 가짜 팀 서버 위에서, IPC 가 쓰는 조합(팀 것은
// createTeamAssetExporter)으로 미리보기 → 파일 → 다시 가져오기까지 본다.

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

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "dolgate-team-export-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.DOLSSH_USER_DATA_DIR;
  rmSync(tempDir, { recursive: true, force: true });
});

/** 팀 그룹 dolma 에 호스트 둘 — nas 는 사용자 이름·비밀값 없이(내 자격 증명을 넣어 쓴다), router 는 그대로. */
async function teamWithGroup() {
  const harness = await createSyncedTeamIn(tempDir, [
    host("team-nas", { label: "nas", groupName: "dolma", username: "" }),
    host("team-router", { label: "router", groupName: "dolma" }),
  ]);
  const catalog = harness.catalog();
  catalog.setMyHostCredentials("team-nas", { username: "alice", password: "alice-pw" });
  const { HostTransferService } = await import("./host-transfer-service");
  const { createTeamExportSource } = await import("./vault-copy");
  const transfer = new HostTransferService({ teams: createTeamExportSource(catalog) });
  return { harness, transfer };
}

const teamSelection = { hostIds: ["team-nas", "team-router"], workspaceIds: [] };
// 파일 암호(키 늘리기)가 무거워 함께 돌리면 기본 5초를 넘는다.
const FILE_TIMEOUT = 30_000;

describe("HostTransferService exporting team hosts", () => {
  it("exports a team group's hosts and gives personal copies with my credentials when the file comes back in", async () => {
    const { harness, transfer } = await teamWithGroup();
    const teamBefore = harness.storage.readVaultContents(TEAM_ID);

    expect(transfer.previewExport(teamSelection)).toMatchObject({
      selectedHostCount: 2,
      dolgateHostCount: 2,
      opensshHostCount: 2,
      opensshSkippedCount: 0,
    });
    // OpenSSH 에도 내 사용자 이름이 들어간다(팀 레코드에는 없다).
    const openssh = transfer.createOpenSshExport(teamSelection);
    expect(openssh.content).toMatch(/Host nas[\s\S]*User alice/);
    expect(openssh.content).toContain("Host router");

    const exported = await transfer.createDolgateExport(teamSelection, "file-pass", "1.9.14-test");
    expect(exported).toMatchObject({ hostCount: 2, workspaceCount: 0 });

    // 같은 팀 사람(여기서는 나)이 그 파일을 가져와도 팀 호스트와 id 가 겹치지 않는 개인 사본이 생긴다.
    const preview = await transfer.probeImport(exported.bytes, "file-pass");
    expect(preview).toMatchObject({ hostCount: 2, groupCount: 1, skippedCount: 0 });
    transfer.commitImport(preview.snapshotId);
    const personal = harness.storage.getState().data;
    const copies = personal.hosts as unknown as Array<Record<string, unknown>>;
    expect(copies.map((record) => record.label).sort()).toEqual(["nas", "router"]);
    for (const copy of copies) {
      expect(["team-nas", "team-router"]).not.toContain(copy.id);
      expect(copy.groupName).toBe("dolma");
    }
    expect(personal.groups.map((group) => group.path)).toEqual(["dolma"]);
    const nas = copies.find((record) => record.label === "nas")!;
    expect(nas.username).toBe("alice");
    await expect(harness.secretStore.load(String(nas.secretRef))).resolves.toContain("alice-pw");
    // 팀 볼트는 그대로다.
    expect(harness.storage.readVaultContents(TEAM_ID)).toEqual(teamBefore);
  }, FILE_TIMEOUT);

  it("puts personal and team hosts picked together into one file", async () => {
    const { harness, transfer } = await teamWithGroup();
    const hosts = new harness.database.HostRepository();
    hosts.create("p-bastion", sshDraft("bastion"));
    hosts.create("p-web", { ...sshDraft("web"), jumpHostIds: ["p-bastion"] });

    const selection = { hostIds: ["p-web", "team-router"], workspaceIds: [] };
    expect(transfer.previewExport(selection)).toMatchObject({
      selectedHostCount: 2,
      // 개인 web 과 그 점프 bastion, 팀 router.
      dolgateHostCount: 3,
      opensshHostCount: 2,
      opensshDependencyCount: 1,
    });
    const exported = await transfer.createDolgateExport(selection, "file-pass", "1.9.14-test");
    expect(exported.hostCount).toBe(3);
  }, FILE_TIMEOUT);

  it("still says a host cannot be found when it is in no vault, and exports personal hosts as before", async () => {
    const { harness, transfer } = await teamWithGroup();
    expect(() => transfer.previewExport({ hostIds: ["gone"], workspaceIds: [] })).toThrow(
      "선택한 호스트를 찾을 수 없습니다. 목록을 새로고침해 주세요.",
    );
    expect(() => transfer.previewExport({ hostIds: [], workspaceIds: [] })).toThrow(
      "내보낼 호스트 또는 Workspace를 하나 이상 선택해 주세요.",
    );

    // 개인 것만 고르면 예전 그대로 원래 id 로 묶는다.
    new harness.database.HostRepository().create("p-only", sshDraft("only"));
    const exported = await transfer.createDolgateExport({ hostIds: ["p-only"], workspaceIds: [] }, "file-pass", "1.9.14-test");
    const preview = await transfer.probeImport(exported.bytes, "file-pass");
    // 같은 기기에 다시 가져오면 같은 id 라 건너뛴다(개인 내보내기의 예전 동작).
    expect(preview).toMatchObject({ hostCount: 0, skippedCount: 1 });
  }, FILE_TIMEOUT);

  it("exports a team workspace with the hosts in its panes, and counts those hosts for OpenSSH", async () => {
    const { harness, transfer } = await teamWithGroup();
    const leaf = (hostId: string) => ({ id: `leaf-${hostId}`, kind: "leaf", target: { kind: "host", hostId, label: hostId } });
    harness.server.putRecord(
      TEAM_ID,
      "workspaces",
      "team-ws",
      {
        version: 1,
        id: "team-ws",
        name: "NAS + router",
        root: { id: "split-1", kind: "split", axis: "horizontal", ratio: 0.5, first: leaf("team-nas"), second: leaf("team-router") },
        favorite: false,
        groupName: "ops",
        lastOpenedAt: null,
        createdAt: T1,
        updatedAt: T1,
      },
      harness.teamKey,
      T1,
      "user-2",
    );
    await harness.tickLoops();

    const selection = { hostIds: [], workspaceIds: ["team-ws"] };
    expect(transfer.previewExport(selection)).toMatchObject({
      selectedWorkspaceCount: 1,
      dolgateWorkspaceCount: 1,
      dolgateHostCount: 2,
      opensshHostCount: 2,
    });
    const exported = await transfer.createDolgateExport(selection, "file-pass", "1.9.14-test");
    expect(exported).toMatchObject({ hostCount: 2, workspaceCount: 1 });
  }, FILE_TIMEOUT);
});
