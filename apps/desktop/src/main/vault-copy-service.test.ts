import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultReadOnlyError, type SshHostRecord, type Vault, type VaultSet } from "@shared";
import { createSyncedTeam as createSyncedTeamIn, open, PERSONAL_KEY, sshDraft, TEAM_ID } from "./team-sync.test-support";
import { VaultCopyService } from "./vault-copy-service";

// 볼트 사이 복사를 실제 볼트와 가짜 팀 서버 위에서 본다 — 쓰기, 동기화가 올리기, 못 쓰면 남지 않기.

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

const createSyncedTeam = () => createSyncedTeamIn(tempDir);

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "dolgate-vault-copy-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.DOLSSH_USER_DATA_DIR;
  rmSync(tempDir, { recursive: true, force: true });
});

/** 개인 볼트에 점프 호스트(bastion)를 거치는 web 을 둔다. 둘이 비밀값 하나를 함께 쓴다. */
function addPersonalHosts(harness: Awaited<ReturnType<typeof createSyncedTeam>>) {
  const { credentials, hosts } = harness.vaults.personal;
  credentials.save({ secretRef: "secret:mine", label: "mine", password: "hunter2" });
  hosts.create("bastion", sshDraft("bastion"), "secret:mine");
  hosts.create("web", { ...sshDraft("web"), jumpHostIds: ["bastion"] }, "secret:mine");
  hosts.setFavorite("web", true);
}

function createService(vaults: VaultSet) {
  const onCopied = vi.fn();
  return { service: new VaultCopyService({ vaults, onCopied }), onCopied };
}

/** 볼트 하나의 내용 전부. */
const contentOf = (vault: Vault) => JSON.stringify([...vault.stored()]);

describe("VaultCopyService", () => {
  it("copies a personal host and its jump host into a team, sealed so any member can open the secret", async () => {
    const harness = await createSyncedTeam();
    addPersonalHosts(harness);
    const personalBefore = contentOf(harness.vaults.personal.vault);
    const { service, onCopied } = createService(harness.vaults);

    const result = service.copy({
      sourceVaultId: "personal",
      targetVaultId: TEAM_ID,
      selection: { kind: "hosts", hostIds: ["web"] },
      targetGroupPath: null,
    });

    // 개인 원본은 그대로다.
    expect(contentOf(harness.vaults.personal.vault)).toBe(personalBefore);
    const { team } = harness;
    const webCopy = team.vault.get("hosts", result.hostIds.web)!;
    expect(team.hosts.list().map((host) => host.id).sort()).toEqual(
      ["team-a", "team-b", result.hostIds.web, result.hostIds.bastion].sort(),
    );
    expect(webCopy).toMatchObject({ jumpHostIds: [result.hostIds.bastion] });
    expect(webCopy.favorite ?? null).toBeNull();
    const secretRef = webCopy.secretRef as string;
    expect(secretRef).not.toBe("secret:mine");
    expect(team.credentials.list().map((secret) => secret.secretRef)).toEqual([secretRef]);
    expect(harness.vaults.getCredential(secretRef)).toMatchObject({ password: "hunter2" });
    // 즐겨찾기는 복사한 사람의 내 칸으로 간다.
    expect(team.mine!.hostValues(result.hostIds.web)).toMatchObject({ favorite: true });
    expect(onCopied).toHaveBeenCalledWith(
      expect.objectContaining({ counts: expect.objectContaining({ hosts: 2, dependencyHosts: 1, secrets: 1 }) }),
    );

    // 팀 동기화가 팀 키로 잠가 올린다 — 팀 키를 가진 멤버 누구나 연다.
    await harness.sync.bootstrap();
    const [push] = harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`);
    expect(push.body.hosts.map((record) => record.id).sort()).toEqual([result.hostIds.bastion, result.hostIds.web].sort());
    const [sealedSecret] = push.body.secrets;
    expect(sealedSecret.id).toBe(secretRef);
    expect(open(sealedSecret.encrypted_payload, harness.teamKey)).toMatchObject({ password: "hunter2" });
  });

  it("shares a host without its password: the team gets none, and it goes up only in my own slot", async () => {
    const harness = await createSyncedTeam();
    addPersonalHosts(harness);
    const { service, onCopied } = createService(harness.vaults);

    const result = service.copy({
      sourceVaultId: "personal",
      targetVaultId: TEAM_ID,
      selection: { kind: "hosts", hostIds: ["web"] },
      shareSecrets: false,
    });

    // 팀 쪽에는 비밀값이 없고, 나는 내 자격 증명으로 그대로 붙는다.
    const { team } = harness;
    for (const id of [result.hostIds.web, result.hostIds.bastion]) {
      expect(team.hosts.getById(id)).toMatchObject({ secretRef: null });
      expect(team.mine!.credentials(id)).toEqual({ password: "hunter2" });
    }
    expect(contentOf(team.vault)).not.toContain("hunter2");
    expect(onCopied).toHaveBeenCalledWith(expect.objectContaining({ counts: expect.objectContaining({ secrets: 0 }) }));

    // 팀에는 호스트만 올라가고, 비밀번호는 내 개인 칸에 내 개인 키로 잠겨 올라간다.
    await harness.sync.bootstrap();
    const [push] = harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`);
    expect(push.body.hosts.map((record) => record.id).sort()).toEqual([result.hostIds.bastion, result.hostIds.web].sort());
    expect(push.body.secrets ?? []).toEqual([]);
    const [mine] = harness.server.requestsTo("PUT", `/teams/${TEAM_ID}/me`);
    expect(
      mine.body.hostCredentials.map((record) => open(record.encrypted_payload, PERSONAL_KEY)).sort((left, right) =>
        String(left.id).localeCompare(String(right.id)),
      ),
    ).toEqual(
      [result.hostIds.bastion, result.hostIds.web]
        .sort()
        .map((id) => expect.objectContaining({ id, credentials: { password: "hunter2" } })),
    );
    expect(() => open(mine.body.hostCredentials[0].encrypted_payload, harness.teamKey)).toThrow();
  });

  // 4-6: 워크스페이스를 팀으로 — 창의 호스트까지 팀 볼트에 들어가고, 팀 동기화가 워크스페이스도 올린다.
  it("copies a personal workspace into a team with its panes' hosts and uploads both", async () => {
    const harness = await createSyncedTeam();
    addPersonalHosts(harness);
    const workspace = harness.vaults.personal.workspaces.create({
      name: "Web",
      // 저장된 워크스페이스는 창이 둘 이상이다.
      root: {
        id: "split",
        kind: "split",
        axis: "horizontal",
        ratio: 0.5,
        first: { id: "leaf-web", kind: "leaf", target: { kind: "host", hostId: "web", label: "web" } },
        second: { id: "leaf-local", kind: "leaf", target: { kind: "local", label: "Local" } },
      },
      favorite: true,
    });
    const { service } = createService(harness.vaults);

    const result = service.copy({
      sourceVaultId: "personal",
      targetVaultId: TEAM_ID,
      selection: { kind: "workspaces", workspaceIds: [workspace.id] },
    });

    const copy = harness.team.workspaces.getById(result.workspaceIds[workspace.id]);
    expect(copy).toMatchObject({ name: "Web", favorite: false, root: { first: { target: { hostId: result.hostIds.web } } } });
    expect(result.counts).toMatchObject({ workspaces: 1, hosts: 2 });
    // 개인 원본은 그대로다.
    expect(harness.vaults.personal.workspaces.list().map((record) => record.id)).toEqual([workspace.id]);

    await harness.sync.bootstrap();
    const [push] = harness.server.requestsTo("POST", `/teams/${TEAM_ID}/sync`);
    expect(push.body.workspaces.map((record) => record.id)).toEqual([copy?.id]);
  });

  it("previews what would come without writing anything", async () => {
    const harness = await createSyncedTeam();
    addPersonalHosts(harness);
    const before = contentOf(harness.team.vault);
    const { service, onCopied } = createService(harness.vaults);

    const counts = service.preview({
      sourceVaultId: "personal",
      targetVaultId: TEAM_ID,
      selection: { kind: "hosts", hostIds: ["web"] },
    });

    expect(counts).toMatchObject({ hosts: 2, dependencyHosts: 1, secrets: 1 });
    expect(contentOf(harness.team.vault)).toBe(before);
    expect(onCopied).not.toHaveBeenCalled();
  });

  it("copies a team host into my personal vault with my own favorite and credentials on it", async () => {
    const harness = await createSyncedTeam();
    const { team } = harness;
    team.hosts.setFavorite("team-a", true);
    team.mine!.setCredentials("team-a", { username: "alice", password: "alice-pw" });
    const teamBefore = contentOf(team.vault);
    const { service } = createService(harness.vaults);

    const result = service.copy({
      sourceVaultId: TEAM_ID,
      targetVaultId: "personal",
      selection: { kind: "hosts", hostIds: ["team-a"] },
    });

    const [copy] = harness.vaults.personal.hosts.list() as SshHostRecord[];
    expect(copy).toMatchObject({ id: result.hostIds["team-a"], favorite: true, username: "alice" });
    expect(harness.vaults.getCredential(copy.secretRef!)).toMatchObject({ password: "alice-pw" });
    expect(contentOf(team.vault)).toBe(teamBefore);
  });

  it("writes nothing for a team that is not on this device or that I can only view", async () => {
    const harness = await createSyncedTeam();
    addPersonalHosts(harness);
    const { service, onCopied } = createService(harness.vaults);
    const copyTo = (targetVaultId: string) => () =>
      service.copy({ sourceVaultId: "personal", targetVaultId, selection: { kind: "hosts", hostIds: ["web"] } });

    expect(copyTo("team-gone")).toThrow("이 기기에 없는 팀입니다.");
    harness.vaults.putTeam({ ...harness.vaults.getTeam(TEAM_ID)!.team, role: "viewer" });
    const before = contentOf(harness.team.vault);
    expect(copyTo(TEAM_ID)).toThrow(VaultReadOnlyError);
    expect(contentOf(harness.team.vault)).toBe(before);
    expect(onCopied).not.toHaveBeenCalled();
  });
});
