import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostDraft, ManagedSecretPayload, VaultChangeSet, VaultRestoreOutcome } from "@shared";

// 볼트 이력 — 저장한 것이 이력에 남고, 보고, 복원되는지 실제 저장소로 본다. 개인 볼트와 팀 볼트가 똑같아야 하므로 같은
// 시험을 두 볼트에 돌린다.

let tempDir = "";

vi.mock("electron", () => ({
  app: { getPath: vi.fn((name: string) => (name === "userData" ? tempDir : os.tmpdir())), isPackaged: false },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(`locked:${value}`, "utf8")),
    decryptString: vi.fn((value: Buffer) => value.toString("utf8").replace(/^locked:/, "")),
  },
}));

const TEAM = "team-1";
const ME = { userId: "me", email: "me@acme.dev" };

const draft = (label: string, extra: Partial<HostDraft> = {}): HostDraft =>
  ({
    kind: "ssh",
    label,
    hostname: "10.0.0.1",
    port: 22,
    username: "ubuntu",
    authType: "password",
    groupName: null,
    tags: [],
    terminalThemeId: null,
    ...extra,
  }) as HostDraft;

const secret = (secretRef: string, label: string, password: string): ManagedSecretPayload =>
  ({ secretRef, label, password, updatedAt: new Date().toISOString() }) as ManagedSecretPayload;

async function open(vaultId: string) {
  vi.resetModules();
  process.env.DOLSSH_USER_DATA_DIR = tempDir;
  const stateStorage = await import("./state-storage");
  stateStorage.resetDesktopStateStorageForTests();
  const storage = stateStorage.getDesktopStateStorage();
  storage.updateState((state) => {
    state.settings.developerMode = true;
    state.teams[TEAM] = stateStorage.createTeamState({
      name: "Acme",
      role: "member",
      wrappedTeamDek: "w",
      dataFloor: 1,
      updatedAt: new Date().toISOString(),
    });
  });
  const db = await import("./database");
  const { SecretStore } = await import("./secret-store");
  const { createVaultCatalog, pickVaultRepositories } = await import("./vault-catalog");
  const { createStoredTeamVaults } = await import("./team-vault-scope");
  const { VaultHistoryService } = await import("./vault-history-service");
  const history = await import("./vault-history");
  history.setChangeAuthor(() => ME);
  const vaults = createVaultCatalog(
    pickVaultRepositories(
      {
        hosts: new db.HostRepository(),
        groups: new db.GroupRepository(),
        tailnets: new db.TailnetRepository(),
        portForwards: new db.PortForwardRepository(),
        dnsOverrides: new db.DnsOverrideRepository(),
        snippets: new db.SnippetRepository(),
        savedWorkspaces: new db.SavedWorkspaceRepository(),
        knownHosts: new db.KnownHostRepository(),
        secretMetadata: new db.SecretMetadataRepository(),
        awsProfiles: new db.AwsProfileRepository(),
        syncOutbox: new db.SyncOutboxRepository(),
      },
      new SecretStore(),
    ),
    createStoredTeamVaults(),
  );
  const onRestored = vi.fn();
  const service = new VaultHistoryService({ vaults, onRestored });
  const vault = vaults.getScope(vaultId)!;
  /** 저장 하나 — 화면의 저장 창구가 하는 것과 같다. */
  const save = <T>(run: () => T, by?: { agent: string }): T => history.asOneSave(run, by);
  return { storage, vaults, vault, service, onRestored, save, list: () => service.list(vaultId).sets };
}

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "dolgate-history-"));
  vi.useFakeTimers({ now: new Date("2026-12-24T01:00:00.000Z"), toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.DOLSSH_USER_DATA_DIR;
  rmSync(tempDir, { recursive: true, force: true });
});

const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
const summary = (set: VaultChangeSet) =>
  set.items.map((item) => [item.kind, item.label, item.deleted ? "deleted" : item.fields.map((field) => field.name)]);
const restored = (outcome: VaultRestoreOutcome) => {
  expect(outcome.status).toBe("restored");
  return outcome as Extract<VaultRestoreOutcome, { status: "restored" }>;
};

describe.each([
  ["개인 볼트", "personal"],
  ["팀 볼트", TEAM],
])("%s의 이력", (_name, vaultId) => {
  it("고칠 때마다 누가 무엇을 무엇으로 바꿨는지 남고, 만든 것은 남기지 않는다", async () => {
    const { vault, save, list } = await open(vaultId);
    save(() => vault.hosts.create("web", draft("web")));
    expect(list()).toEqual([]);
    later(1);
    save(() => vault.hosts.update("web", draft("web-01", { port: 2222 })));
    later(1);
    save(() => vault.hosts.updateNotes("web", () => ({ text: "재시작 금지" })), { agent: "Claude Code" });

    const [notes, edit] = list();
    expect(edit).toMatchObject({
      by: ME,
      time: "2026-12-24T01:01:00.000Z",
      items: [
        {
          kind: "hosts",
          recordId: "web",
          label: "web-01",
          deleted: false,
          fields: [
            { name: "label", was: "web", now: "web-01" },
            { name: "port", was: 22, now: 2222 },
          ],
        },
      ],
    });
    // 개인 볼트에는 어느 컴퓨터에서 고쳤는지도 적는다. 팀에 적으면 팀원이 내 컴퓨터 이름을 보게 된다.
    const device = vaultId === TEAM ? {} : { device: expect.any(String) };
    expect([edit.by, notes.by]).toEqual([
      { ...ME, ...device },
      { agent: "Claude Code", ...device },
    ]);
    // 볼트 전체 목록에는 메모 글을 싣지 않는다.
    expect(notes).toMatchObject({ by: { agent: "Claude Code" }, items: [{ fields: [{ name: "notes" }] }] });
  });

  it("바뀐 것이 없는 저장, 별표, 앱이 알아낸 OS 는 보이지 않는다", async () => {
    const { vault, save, list } = await open(vaultId);
    save(() => vault.hosts.create("web", draft("web")));
    later(1);
    save(() => vault.hosts.update("web", draft("web")));
    save(() => vault.hosts.setFavorite("web", true));
    save(() => vault.hosts.setDetectedOs("web", { id: "ubuntu", like: null, prettyName: null }));
    expect(list()).toEqual([]);
  });

  it("고친 것을 복원하면 그때 바뀐 필드만 돌아오고, 그것도 이력에 남는다", async () => {
    const { vault, service, save, list, onRestored } = await open(vaultId);
    save(() => vault.hosts.create("web", draft("web")));
    later(1);
    save(() => vault.hosts.update("web", draft("web", { port: 2222 })));
    later(1);
    save(() => vault.hosts.update("web", draft("web", { port: 2222, username: "deploy" })));
    later(1);

    const portChange = list()[1];
    const outcome = restored(await service.restore(vaultId, { set: portChange.set }));
    expect(outcome.restored).toEqual([{ kind: "hosts", recordId: "web", label: "web" }]);
    expect(vault.hosts.getById("web")).toMatchObject({ port: 22, username: "deploy" });
    expect(onRestored).toHaveBeenCalledTimes(1);
    const sets = list();
    expect(sets).toHaveLength(3);
    // 직접 고친 것과 구분되고, 누가 복원했는지 남는다.
    expect(sets[0]).toMatchObject({ isRestore: true, restorable: true, restored: false, by: ME });
    expect(sets[1].isRestore).toBe(false);
    expect(sets[0].items[0].fields).toEqual([{ name: "port", was: 2222, now: 22 }]);
    expect(sets[2]).toMatchObject({ set: portChange.set, restored: true });
    // 이미 지금과 같으면 쓸 것이 없다.
    expect(restored(await service.restore(vaultId, { set: portChange.set })).restored).toEqual([]);
    expect(list()).toHaveLength(3);
  });

  it("그 뒤에 다시 바뀐 것을 덮게 되면 먼저 묻는다", async () => {
    const { vault, service, save, list } = await open(vaultId);
    save(() => vault.hosts.create("web", draft("web")));
    later(1);
    save(() => vault.hosts.update("web", draft("web", { port: 2222 })));
    later(1);
    save(() => vault.hosts.update("web", draft("web", { port: 3333 })), { agent: "Codex" });

    const first = list()[1];
    expect(first.changedLater).toBe(true);
    expect(await service.restore(vaultId, { set: first.set })).toEqual({
      status: "needs-confirm",
      overwrites: [{ kind: "hosts", recordId: "web", label: "web", by: expect.objectContaining({ agent: "Codex" }), at: "2026-12-24T01:02:00.000Z" }],
    });
    expect(vault.hosts.getById("web")).toMatchObject({ port: 3333 });
    restored(await service.restore(vaultId, { set: first.set }, { overwrite: true }));
    expect(vault.hosts.getById("web")).toMatchObject({ port: 22 });
  });

  it("지운 호스트를 복원하면 비밀번호와 점프 호스트까지 함께 돌아온다", async () => {
    const { vault, service, save, list } = await open(vaultId);
    await vault.secrets.save("secret:web", JSON.stringify(secret("secret:web", "web", "pw-1")));
    vault.secretMetadata.upsert({ secretRef: "secret:web", label: "web", hasPassword: true, hasPassphrase: false });
    save(() => vault.hosts.create("bastion", draft("bastion")));
    save(() => vault.hosts.create("web", draft("web", { jumpHostIds: ["bastion"] } as never), "secret:web"));
    later(1);
    // 화면의 호스트 삭제와 같다 — 호스트들을 지우고, 이어서 아무도 쓰지 않는 비밀번호를 지운다.
    save(() => {
      vault.hosts.removeMany(["bastion", "web"]);
      vault.syncOutbox.upsertDeletions("hosts", ["bastion", "web"]);
    });
    later(1);
    await save(async () => {
      vault.syncOutbox.upsertDeletions("secrets", ["secret:web"]);
      await vault.secrets.remove("secret:web");
      vault.secretMetadata.removeMany(["secret:web"]);
    });

    expect(list().map(summary)).toEqual([
      [["secrets", "web", "deleted"]],
      [
        ["hosts", "bastion", "deleted"],
        ["hosts", "web", "deleted"],
      ],
    ]);
    later(1);
    const outcome = restored(await service.restore(vaultId, { set: list()[1].set, record: { kind: "hosts", id: "web" } }));
    expect(outcome.restored.map((record) => record.recordId)).toEqual(["web"]);
    expect(outcome.dependencies.map((record) => [record.kind, record.recordId]).sort()).toEqual([
      ["hosts", "bastion"],
      ["secrets", "secret:web"],
    ]);
    expect(vault.hosts.getById("web")).toMatchObject({ label: "web", secretRef: "secret:web", jumpHostIds: ["bastion"] });
    expect(JSON.parse((await vault.secrets.load("secret:web"))!)).toMatchObject({ password: "pw-1" });
    expect(vault.secretMetadata.getBySecretRef("secret:web")).toMatchObject({ label: "web", hasPassword: true });
    // 아직 올리지 못한 지움은 치운다 — 남으면 다음 올리기가 되살린 것을 지운다.
    expect(vault.syncOutbox.list()).toEqual([]);
    // 되살린 것도 누가 언제 했는지 한 묶음으로 남는다. 되돌릴 것은 없다.
    const [revival, ...deletions] = list();
    expect(revival).toMatchObject({ isRestore: true, restorable: false, restored: false, changedLater: false, by: ME });
    expect(summary(revival).sort()).toEqual([
      ["hosts", "bastion", []],
      ["hosts", "web", []],
      ["secrets", "web", []],
    ]);
    expect(deletions.every((set) => set.restored)).toBe(true);
    expect(service.listRecord(vaultId, "hosts", "web")[0]).toMatchObject({ set: revival.set, isRestore: true });
    // 다시 지워도 그 줄은 복원할 것이 없는 채로 남는다.
    later(1);
    save(() => {
      vault.hosts.removeMany(["web"]);
      vault.syncOutbox.upsertDeletions("hosts", ["web"]);
    });
    expect(list()[1]).toMatchObject({ set: revival.set, restorable: false, restored: false, changedLater: false });
    expect(restored(await service.restore(vaultId, { set: revival.set })).restored).toEqual([]);
    expect(vault.hosts.getById("web")).toBeNull();
  });

  it("비밀번호는 호스트의 이력에 바뀌었다고만 보이고, 복원하면 이전 비밀번호로 돌아간다", async () => {
    const { vault, service, save } = await open(vaultId);
    await vault.secrets.save("secret:web", JSON.stringify(secret("secret:web", "web", "pw-old")));
    save(() => vault.hosts.create("web", draft("web"), "secret:web"));
    later(1);
    await save(() => vault.secrets.save("secret:web", JSON.stringify(secret("secret:web", "web", "pw-new"))));

    const [change] = service.listRecord(vaultId, "hosts", "web");
    expect(change.items).toEqual([
      { kind: "secrets", recordId: "secret:web", label: "web", deleted: false, currentLabel: null, fields: [{ name: "secret" }] },
    ]);
    // 화면으로 가는 것에도, 디스크에 둔 것에도 이전 비밀번호가 그대로 보이지 않는다.
    expect(JSON.stringify([service.list(vaultId), service.listRecord(vaultId, "hosts", "web")])).not.toContain("pw-");
    expect(readFileSync(path.join(tempDir, "storage", "state.json"), "utf8")).not.toContain("pw-");

    later(1);
    restored(await service.restore(vaultId, { set: change.set, record: { kind: "hosts", id: "web" } }));
    expect(JSON.parse((await vault.secrets.load("secret:web"))!)).toMatchObject({ password: "pw-old" });
  });

  it("이력을 남기지 않는 앱(폰, 1.9.15)이 바꾼 비밀번호도 보이고 복원된다", async () => {
    const { storage, vault, service, save } = await open(vaultId);
    const { encodeSecretForStorage } = await import("./secret-store");
    const { reconcileReceived } = await import("./vault-history-sync");
    const { vaultRootOf } = await import("./vault-root");
    const before = secret("secret:web", "web", "pw-old");
    await vault.secrets.save("secret:web", JSON.stringify(before));
    vault.secretMetadata.upsert({ secretRef: "secret:web", label: "web", hasPassword: true, hasPassphrase: false });
    save(() => vault.hosts.create("web", draft("web"), "secret:web"));
    later(1);
    const after = secret("secret:web", "web", "pw-phone");
    storage.updateState((state) => {
      const root = vaultRootOf(vaultId);
      root.secure(state).managedSecretsByRef["secret:web"] = encodeSecretForStorage(JSON.stringify(after));
      reconcileReceived(root.data(state), "mac", {
        records: [{ kind: "secrets", id: "secret:web", time: after.updatedAt, before, after }],
        logs: [],
      });
    });
    const [change] = service.listRecord(vaultId, "hosts", "web");
    expect(change.items).toMatchObject([{ kind: "secrets", label: "web", fields: [{ name: "secret" }] }]);
    expect(JSON.stringify(change)).not.toMatch(/pw-/);
    restored(await service.restore(vaultId, change));
    expect(JSON.parse((await vault.secrets.load("secret:web"))!)).toMatchObject({ password: "pw-old" });
  });

  it("환경 변수는 값 없이, 가리키는 것은 이름으로 보인다", async () => {
    const { vault, service, save } = await open(vaultId);
    save(() => vault.hosts.create("bastion", draft("bastion")));
    save(() => vault.hosts.create("web", draft("web")));
    later(1);
    save(() =>
      vault.hosts.update(
        "web",
        draft("web", { jumpHostIds: ["bastion"], env: [{ key: "TOKEN", value: "s3cret" }], tags: ["db", "prod"] } as never),
      ),
    );
    const [change] = service.listRecord(vaultId, "hosts", "web");
    expect(change.items[0].fields).toEqual(
      expect.arrayContaining([
        { name: "env" },
        { name: "tags", was: null, now: "db, prod" },
        { name: "jumpHostIds", was: null, now: "bastion" },
      ]),
    );
    expect(JSON.stringify(change)).not.toContain("s3cret");
  });

  it("폰이 만든 자격 증명(id 모양이 다르다)을 고쳐도 남고, 자격 증명이 아닌 값은 남기지 않는다", async () => {
    const { vault, save, list } = await open(vaultId);
    const ref = "secret-1798117031853-a1b2c3d4";
    await vault.secrets.save(ref, JSON.stringify(secret(ref, "web", "p1")));
    later(1);
    await save(() => vault.secrets.save(ref, JSON.stringify(secret(ref, "web", "p2"))));
    const { SecretStore } = await import("./secret-store");
    await new SecretStore().save("ai:key", JSON.stringify({ key: "a" }));
    await new SecretStore().save("ai:key", JSON.stringify({ key: "b" }));
    expect(list().map(summary)).toEqual([[["secrets", "web", ["secret"]]]]);
  });

  it("다른 버전이 모르는 모양으로 남긴 자격 증명의 이력도 값은 보이지 않고, 나머지 이력은 그대로 열린다", async () => {
    const { storage, vault, save, list } = await open(vaultId);
    const { vaultRootOf } = await import("./vault-root");
    save(() => vault.hosts.create("web", draft("web")));
    later(1);
    save(() => vault.hosts.update("web", draft("web2")));
    storage.updateState((state) => {
      vaultRootOf(vaultId).data(state).changes.push({
        id: "other",
        kind: "secrets",
        recordId: "secret:web",
        deviceId: "other",
        changes: [{ set: "other", time: new Date().toISOString(), fields: { password: ["pw-1", "pw-2"] } }],
        updatedAt: new Date().toISOString(),
      });
    });
    expect(JSON.stringify(list())).not.toMatch(/pw-/);
    expect(list().flatMap((set) => set.items.map((item) => item.kind)).sort()).toEqual(["hosts", "secrets"]);
  });

  it("비밀번호를 새로 넣어 같은 이름의 자격 증명으로 바뀌면 이름을 되풀이하지 않고, 복원하면 이전 것을 다시 쓴다", async () => {
    const { vault, service, save } = await open(vaultId);
    for (const ref of ["secret:old", "secret:new"]) {
      await vault.secrets.save(ref, JSON.stringify(secret(ref, "web", ref)));
      vault.secretMetadata.upsert({ secretRef: ref, label: "web", hasPassword: true, hasPassphrase: false });
    }
    save(() => vault.hosts.create("web", draft("web"), "secret:old"));
    later(1);
    save(() => vault.hosts.update("web", draft("web"), "secret:new"));
    const [changed] = service.listRecord(vaultId, "hosts", "web");
    expect(changed.items[0].fields).toEqual([{ name: "secretRef" }]);
    restored(await service.restore(vaultId, changed));
    expect(vault.hosts.getById("web")).toMatchObject({ secretRef: "secret:old" });
  });

  it("그룹 이름을 바꾼 것은 안의 호스트까지 한 묶음이고, 함께 되돌아간다", async () => {
    const { vault, service, save, list } = await open(vaultId);
    save(() => vault.groups.create("g", "prod"));
    save(() => vault.hosts.create("web", draft("web", { groupName: "prod" })));
    later(1);
    save(() => vault.groups.rename("prod", "production"));
    const [change] = list();
    expect(summary(change)).toEqual([
      ["groups", "production", ["path"]],
      ["hosts", "web", ["groupName"]],
    ]);
    later(1);
    restored(await service.restore(vaultId, { set: change.set }));
    expect(vault.groups.list().map((group) => group.path)).toEqual(["prod"]);
    expect(vault.hosts.getById("web")).toMatchObject({ groupName: "prod" });
  });

  it("메모는 레코드 하나의 이력에 고치기 전후의 글이 함께 온다", async () => {
    const { vault, service, save } = await open(vaultId);
    save(() => vault.hosts.create("web", draft("web")));
    later(1);
    save(() => vault.hosts.updateNotes("web", () => ({ text: "첫 줄" })));
    later(1);
    save(() => vault.hosts.updateNotes("web", (notes) => ({ ...notes!, text: "첫 줄\n둘째 줄", agentEdit: false })));
    expect(service.listRecord(vaultId, "hosts", "web").map((set) => set.items[0].fields)).toEqual([
      [
        { name: "notes", was: "첫 줄", now: "첫 줄\n둘째 줄" },
        { name: "agentEdit", was: true, now: false },
      ],
      [{ name: "notes", was: "", now: "첫 줄" }],
    ]);
  });

  it("AWS 프로필은 키를 이력에 남기지 않고, 복원해도 이 기기의 키를 그대로 둔다", async () => {
    const { storage, vault, service, save, list } = await open(vaultId);
    const profile = {
      id: "p",
      name: "prod",
      kind: "static",
      region: "ap-northeast-2",
      accessKeyId: "AKIA-1",
      secretAccessKey: "aws-secret",
      updatedAt: new Date().toISOString(),
    } as never;
    save(() => vault.awsProfiles.upsert(profile));
    later(1);
    save(() => vault.awsProfiles.upsert({ ...(profile as object), region: "us-east-1", updatedAt: new Date().toISOString() } as never));
    expect(summary(list()[0])).toEqual([["awsProfiles", "prod", ["region"]]]);
    expect(JSON.stringify(storage.getState().data.changes) + JSON.stringify(storage.getState().teams)).not.toContain("AKIA");
    later(1);
    restored(await service.restore(vaultId, { set: list()[0].set }));
    expect(vault.awsProfiles.getPayloadById("p")).toMatchObject({ region: "ap-northeast-2", secretAccessKey: "aws-secret" });
  });

  it("다른 볼트가 쓰는 id 는 복원하지 않고 건너뛴 까닭을 준다", async () => {
    const { vaults, vault, service, save, list } = await open(vaultId);
    save(() => vault.hosts.create("web", draft("web")));
    later(1);
    save(() => {
      vault.hosts.remove("web");
      vault.syncOutbox.upsertDeletion("hosts", "web");
    });
    const other = vaults.getScope(vaultId === "personal" ? TEAM : "personal")!;
    other.hosts.create("web", draft("moved"));
    const outcome = restored(await service.restore(vaultId, { set: list()[0].set }));
    expect(outcome).toMatchObject({ restored: [], skipped: [{ recordId: "web", reason: "other-vault" }] });
  });
});

describe("팀의 읽기 전용 멤버", () => {
  it("이력을 보지만 복원하지 못한다", async () => {
    const { storage, vault, service, save, list } = await open(TEAM);
    save(() => vault.hosts.create("web", draft("web")));
    later(1);
    save(() => vault.hosts.update("web", draft("web", { port: 2222 })));
    storage.updateState((state) => {
      state.teams[TEAM].info.role = "viewer";
    });
    const [change] = list();
    expect(change.items[0].fields).toEqual([{ name: "port", was: 22, now: 2222 }]);
    await expect(service.restore(TEAM, { set: change.set })).rejects.toThrow();
    expect(vault.hosts.getById("web")).toMatchObject({ port: 2222 });
  });
});
