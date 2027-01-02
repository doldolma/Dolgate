import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSyncServer } from "../../../../packages/shared-core/src/vault-core/fake-server.test-support";
import { TestDevice } from "../../../../packages/shared-core/src/vault-core/device.test-support";
import { AccountSync, PERSONAL_VAULT_ID, type HostDraft, type VaultSet } from "@shared";
import { getDesktopStateStorage, resetDesktopStateStorageForTests } from "./state-storage";
import { asOneSave, setChangeAuthor, vaultsSaved } from "./vault-history";
import { createDesktopVaults } from "./vaults";
import { createTestLogs } from "./vaults.test-support";

/** 잠갔는지 알아볼 수 있는 가짜 보안 저장소. */
const keychain = vi.hoisted(() => ({ available: true, broken: false, seals: 0, beforeSeal: async () => undefined as void }));
vi.mock("electron", () => {
  const lock = (text: string) => {
    if (keychain.broken) throw new Error("잠그지 못했다");
    keychain.seals += 1;
    return Buffer.from(text);
  };
  const unlock = (data: Buffer) => {
    if (!keychain.available) throw new Error("열쇠고리가 바뀌었다");
    return data.toString();
  };
  return {
    app: { getPath: () => "", isPackaged: false },
    // 앱은 Linux 에서만 동기 호출을 쓴다(secret-store.ts).
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: lock,
      decryptString: unlock,
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (text: string) => {
        await keychain.beforeSeal();
        return lock(text);
      },
      decryptStringAsync: async (data: Buffer) => ({ result: unlock(data), shouldReEncrypt: false }),
    },
  };
});

const TEAM = "22222222-2222-4222-8222-222222222222";
const ssh = (label: string, more: object = {}): HostDraft =>
  ({ kind: "ssh", label, hostname: "h", port: 22, username: "u", authType: "password", ...more }) as HostDraft;

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "vaults-"));
  process.env.DOLSSH_USER_DATA_DIR = directory;
  keychain.available = true;
  keychain.broken = false;
  keychain.beforeSeal = async () => undefined;
  resetDesktopStateStorageForTests();
});
afterEach(async () => {
  await vaultsSaved().catch(() => undefined);
  delete process.env.DOLSSH_USER_DATA_DIR;
  setChangeAuthor(() => undefined);
  rmSync(directory, { recursive: true, force: true });
});

const storageFile = (...names: string[]) => path.join(directory, "storage", ...names);
const vaultFile = (id: string) => readFileSync(storageFile("vaults", `${id}.json`), "utf8");
/** 앱을 껐다 켠다 — 저장된 것만 남는다. */
async function launch(): Promise<VaultSet> {
  await vaultsSaved();
  resetDesktopStateStorageForTests();
  const { vaults, open } = createDesktopVaults();
  await open();
  return vaults;
}
const signIn = (userId: string | null) =>
  getDesktopStateStorage().updateSyncDataOwner({ userId, serverUrl: userId && "https://sync.example.test" });
const team = { id: TEAM, name: "우리 팀", role: "member", wrappedTeamDek: null } as const;

describe("볼트 파일", () => {
  it("볼트마다 파일 하나에 두고, 다시 켜면 그대로다", async () => {
    const vaults = await launch();
    vaults.personal.hosts.create("h1", ssh("개인"));
    vaults.putTeam(team);
    vaults.getScope(TEAM)!.hosts.create("h2", ssh("팀"));
    vaults.getScope(TEAM)!.hosts.setFavorite("h2", true);
    await vaultsSaved();
    expect(readdirSync(storageFile("vaults")).sort()).toEqual([`${TEAM}.json`, "personal.json"].sort());
    const again = await launch();
    expect(again.listHosts().map(({ label, favorite }) => [label, favorite])).toEqual([["개인", null], ["팀", true]]);
    again.removeTeam(TEAM);
    expect((await launch()).listTeams()).toEqual([]);
  });

  it("비밀이 든 기록과 이 기기의 값은 잠가서 둔다", async () => {
    const vaults = await launch();
    const { credentials, awsProfiles, tailnets, hosts, vault } = vaults.personal;
    credentials.save({ secretRef: "secret:1", label: "가", password: "비밀-하나" });
    credentials.save({ secretRef: "secret:1", label: "가", password: "비밀-둘" });
    awsProfiles.save({ id: "p", name: "prod", kind: "static", accessKeyId: "AK", secretAccessKey: "비밀-셋" } as never);
    tailnets.save({ id: "t", label: "회사", createdAt: "", updatedAt: "" }, "비밀-넷");
    hosts.create("h1", ssh("보이는 호스트"));
    vault.receive({ records: [{ kind: "새종류", id: "n", at: "2026-01-01T00:00:00.000Z", value: { id: "n", token: "비밀-다섯" } }], full: false, cursor: null });
    vaults.putTeam(team);
    const scope = vaults.getScope(TEAM)!;
    scope.tailnets.save({ id: "t2", label: "팀 망", createdAt: "", updatedAt: "" }, "비밀-여섯");
    scope.mine!.setCredentials("h2", { password: "비밀-일곱" });
    await vaultsSaved();
    const { sealed, ...open } = JSON.parse(vaultFile(PERSONAL_VAULT_ID));
    const teamFile = JSON.parse(vaultFile(TEAM));
    expect(JSON.stringify(open)).toContain("보이는 호스트");
    expect(JSON.stringify([open, { ...teamFile, sealed: null }])).not.toContain("비밀-");
    expect(sealed.encrypted && teamFile.sealed.encrypted).toBe(true);
    const again = await launch();
    expect(again.getCredential("secret:1")).toMatchObject({ password: "비밀-둘" });
    expect(again.personal.vault.list("changes")).toHaveLength(1);
    expect(again.personal.vault.get("새종류", "n")).toMatchObject({ token: "비밀-다섯" });
    expect(again.getScope(TEAM)!.tailnets.getById("t2")).toMatchObject({ authKey: "비밀-여섯" });
    expect(again.getScope(TEAM)!.mine!.credentials("h2")).toEqual({ password: "비밀-일곱" });
  });

  it("비밀이 그대로면 다시 잠그지 않는다", async () => {
    const { personal } = await launch();
    personal.credentials.save({ secretRef: "secret:1", label: "가", password: "비밀" });
    await vaultsSaved();
    const { seals } = keychain;
    personal.hosts.create("h1", ssh("가"));
    personal.hosts.setFavorite("h1", true);
    await vaultsSaved();
    expect(keychain.seals).toBe(seals);
    expect((await launch()).getCredential("secret:1")).toMatchObject({ password: "비밀" });
  });

  it("잠근 것을 열 수 없으면 그것만 빠지고 나머지는 있다", async () => {
    const { personal } = await launch();
    personal.credentials.save({ secretRef: "secret:1", label: "가", password: "비밀" });
    personal.hosts.create("h1", ssh("가"));
    keychain.available = false;
    const again = await launch();
    expect(again.getCredential("secret:1")).toBeNull();
    expect(again.listHosts()).toHaveLength(1);
  });

  it("잠근 것을 한 번 열지 못했다고 잃지 않는다 — 그동안 다른 것을 고쳐 저장해도 다음에 열리면 다시 있다", async () => {
    (await launch()).personal.credentials.save({ secretRef: "secret:1", label: "가", password: "비밀" });
    keychain.available = false;
    const { personal } = await launch();
    expect(personal.credentials.list()).toEqual([]);
    personal.hosts.create("h1", ssh("새로 만든 것"));
    keychain.available = true;
    const again = (await launch()).personal;
    expect(again.credentials.getById("secret:1")).toMatchObject({ password: "비밀" });
    expect(again.hosts.getById("h1")).toMatchObject({ label: "새로 만든 것" });
  });

  it("깨진 파일은 버리고 켠다", async () => {
    (await launch()).personal.hosts.create("h1", ssh("가"));
    await vaultsSaved();
    writeFileSync(storageFile("vaults", "personal.json"), "{ 깨짐");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const again = await launch();
    expect(again.listHosts()).toEqual([]);
    again.personal.hosts.create("h2", ssh("나"));
    expect((await launch()).listHosts()).toHaveLength(1);
  });

  describe("잠그는 사이에", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    beforeEach(() => Object.defineProperty(process, "platform", { value: "darwin" }));
    afterEach(() => Object.defineProperty(process, "platform", platform));

    /** 다음에 잠글 때 그 사이에 이것을 한다. */
    const whileSealing = (run: () => void) => {
      keychain.beforeSeal = async () => {
        keychain.beforeSeal = async () => undefined;
        await new Promise((resolve) => setTimeout(resolve, 5));
        run();
        await new Promise((resolve) => setTimeout(resolve, 5));
      };
    };

    it("고친 것도 남는다 — 늦게 잠근 것이 덮지 않는다", async () => {
      const { personal } = await launch();
      whileSealing(() => {
        personal.hosts.create("h1", ssh("나중에"));
        personal.credentials.save({ secretRef: "secret:2", label: "나", password: "비밀-둘" });
      });
      personal.credentials.save({ secretRef: "secret:1", label: "가", password: "비밀-하나" });
      const again = await launch();
      expect(again.getHost("h1")).toMatchObject({ label: "나중에" });
      expect(["secret:1", "secret:2"].map((ref) => again.getCredential(ref)?.password)).toEqual(["비밀-하나", "비밀-둘"]);
    });

    it("지운 팀은 되살아나지 않는다", async () => {
      const vaults = await launch();
      vaults.putTeam(team);
      whileSealing(() => vaults.removeTeam(TEAM));
      vaults.getScope(TEAM)!.credentials.save({ secretRef: "secret:1", label: "가", password: "비밀" });
      await vaultsSaved();
      expect(existsSync(storageFile("vaults", `${TEAM}.json`))).toBe(false);
      expect((await launch()).listTeams()).toEqual([]);
    });

    it("다른 계정으로 바뀌면 앞 계정의 것이 남지 않는다", async () => {
      signIn("user-1");
      const vaults = await launch();
      whileSealing(() => {
        vaults.clear();
        signIn("user-2");
      });
      vaults.personal.credentials.save({ secretRef: "secret:1", label: "가", password: "앞 계정의 비밀" });
      await vaultsSaved();
      expect(JSON.parse(vaultFile(PERSONAL_VAULT_ID))).toMatchObject({ owner: expect.stringContaining("user-2"), sealed: null });
      expect((await launch()).getCredential("secret:1")).toBeNull();
    });
  });

  it("이력에 누가 어느 컴퓨터에서 고쳤는지 남는다. 팀에는 컴퓨터 이름을 적지 않는다", async () => {
    setChangeAuthor(() => ({ userId: "u", email: "me@example.test" }));
    const vaults = await launch();
    vaults.putTeam(team);
    asOneSave(() => {
      for (const { id, hosts } of vaults.listScopes()) {
        hosts.create(`h-${id}`, ssh("가"));
        hosts.updateNotes(`h-${id}`, () => ({ text: "메모" }));
      }
    });
    const [own, shared] = vaults.listScopes().map(({ vault }) => (vault.list("changes")[0].changes as Array<{ set: string; by: object }>)[0]);
    expect(own.by).toEqual({ userId: "u", email: "me@example.test", device: expect.any(String) });
    expect(shared.by).toEqual({ userId: "u", email: "me@example.test" });
    expect(own.set).toBe(shared.set);
  });
});

// 다른 프로그램이 파일을 잡고 있는 것을 권한(읽기)과 폴더(바꾸기)로 흉내 낸다. 윈도우의 권한으로는 읽기를 막을 수 없다.
describe("다른 프로그램이 볼트 파일을 잡고 있을 때", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const file = () => storageFile("vaults", "personal.json");
  /** 그 OS 인 것처럼 한다. 잡은 쪽은 앱이 다섯 번째로 기다릴 때 놓는다. */
  const heldOn = (os: NodeJS.Platform, release: () => void = () => undefined) => {
    Object.defineProperty(process, "platform", { value: os });
    const waits = vi.spyOn(Atomics, "wait").mockImplementation(() => {
      if (waits.mock.calls.length === 5) release();
      return "timed-out";
    });
    return waits;
  };
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.restoreAllMocks();
  });

  it("윈도우 — 놓기를 기다렸다가 저장한다", async () => {
    const { personal } = await launch();
    mkdirSync(file());
    const waits = heldOn("win32", () => rmdirSync(file()));
    personal.hosts.create("h1", ssh("가"));
    await vaultsSaved();
    expect(waits.mock.calls.map(([, , , ms]) => ms)).toEqual([100, 100, 100, 100, 100]);
    expect((await launch()).listHosts()).toHaveLength(1);
  });

  it("윈도우 — 놓지 않으면 저장하지 못했다고 알리고, 놓으면 다음에 저장할 때 함께 적는다", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { personal } = await launch();
    mkdirSync(file());
    const waits = heldOn("win32");
    personal.hosts.create("h1", ssh("가"));
    await expect(vaultsSaved()).rejects.toThrow();
    expect(waits).toHaveBeenCalledTimes(5);
    expect(readdirSync(storageFile("vaults"))).toEqual(["personal.json"]);
    rmdirSync(file());
    expect((await launch()).listHosts()).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")("윈도우 — 놓기를 기다렸다가 켠다", async () => {
    (await launch()).personal.hosts.create("h1", ssh("가"));
    await vaultsSaved();
    chmodSync(file(), 0o000);
    heldOn("win32", () => chmodSync(file(), 0o600));
    expect((await launch()).listHosts()).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")("윈도우 — 놓지 않으면 켜지 않고, 파일을 지우지도 않는다", async () => {
    (await launch()).personal.hosts.create("h1", ssh("가"));
    await vaultsSaved();
    chmodSync(file(), 0o000);
    const waits = heldOn("win32");
    await expect(launch()).rejects.toThrow("EACCES");
    expect(waits).toHaveBeenCalledTimes(5);
    chmodSync(file(), 0o600);
    expect((await launch()).listHosts()).toHaveLength(1);
  });

  it("윈도우 — 설정을 저장할 때도 기다린다. 사본부터 만든다", async () => {
    await launch();
    getDesktopStateStorage().updateState((state) => void (state.settings.theme = "dark"));
    const backup = storageFile("state.json.bak");
    rmSync(backup, { force: true });
    mkdirSync(backup);
    const waits = heldOn("win32", () => rmdirSync(backup));
    getDesktopStateStorage().updateState((state) => void (state.settings.theme = "light"));
    expect(waits).toHaveBeenCalledTimes(5);
    expect(JSON.parse(readFileSync(storageFile("state.json"), "utf8")).settings.theme).toBe("light");
  });

  it("맥과 리눅스 — 다른 프로그램 때문에 막히는 일이 없으니 기다리지 않는다", async () => {
    const { personal } = await launch();
    mkdirSync(file());
    const waits = heldOn("darwin");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    personal.hosts.create("h1", ssh("가"));
    await expect(vaultsSaved()).rejects.toThrow();
    expect(waits).not.toHaveBeenCalled();
    rmdirSync(file());
  });
});

describe("볼트의 주인", () => {
  it("계정 없이 쓰던 것은 로그인한 계정의 것이 된다", async () => {
    (await launch()).personal.hosts.create("h1", ssh("계정 없이"));
    signIn("user-1");
    const vaults = await launch();
    expect(vaults.listHosts()).toHaveLength(1);
    vaults.personal.hosts.create("h2", ssh("계정으로"));
    expect((await launch()).listHosts()).toHaveLength(2);
  });

  it.each(["user-2", null])("다른 계정의 것이 남아 있으면 담지 않고 지운다 — 지금 %s", async (user) => {
    signIn("user-1");
    const vaults = await launch();
    vaults.personal.hosts.create("h1", ssh("한 계정"));
    vaults.putTeam(team);
    await vaultsSaved();
    signIn(user);
    const again = await launch();
    expect(again.listHosts()).toEqual([]);
    expect(again.listTeams()).toEqual([]);
    expect(readdirSync(storageFile("vaults"))).toEqual([]);
  });
});

describe("옛 상태 파일에서 옮기기", () => {
  const former = (version: string) => {
    mkdirSync(storageFile(), { recursive: true });
    copyFileSync(path.join(__dirname, "fixtures", `state-${version}.json`), storageFile("state.json"));
  };

  it.each(["1.9.15", "1.10.1"])("%s 의 것을 모두 옮긴다", async (version) => {
    former(version);
    const vaults = await launch();
    const { hosts, groups, snippets, portForwards, dnsOverrides, workspaces, knownHosts, credentials, awsProfiles, tailnets, settings, vault } = vaults.personal;
    expect(hosts.list().map(({ kind }) => kind).sort()).toEqual(["aws-ec2", "aws-ecs", "rdp", "serial", "ssh", "vnc", "warpgate-ssh"]);
    expect(groups.list().map(({ path: at }) => at)).toEqual(["운영"]);
    expect(snippets.list().map(({ label }) => label).sort()).toEqual(["안 올린 스니펫", "올린 스니펫"]);
    expect([portForwards.list().length, dnsOverrides.list().length]).toEqual([2, 1]);
    expect(workspaces.list()).toMatchObject([{ id: "w1", lastOpenedAt: "2026-06-02T00:00:00.000Z" }]);
    expect(knownHosts.list()).toMatchObject([{ id: "k1", lastSeenAt: "2026-06-03T00:00:00.000Z" }]);
    expect(credentials.getById("secret:1")).toMatchObject({ password: "p-1-바꿈" });
    expect(credentials.getById("secret-1700000000000-phone")).toMatchObject({ password: "p-2" });
    expect(awsProfiles.getByName("prod")).toMatchObject({ accessKeyId: "AK-내것", secretAccessKey: "sk-내것" });
    expect(tailnets.list()).toMatchObject([{ label: "회사", authKey: "tskey-내것" }]);
    expect(settings.terminalTheme).toBe("kanagawa-wave");
    // 지우고 아직 올리지 못한 것은 서버에서도 지워야 한다.
    expect(vault.pending()).toContainEqual({ kind: "snippets", id: "s2", edit: { after: null, at: expect.any(String) } });
  });

  it("1.10.1 — 올린 것은 다시 올리지 않고, 고친 것만 올릴 것으로 남는다", async () => {
    former("1.10.1");
    const { personal } = await launch();
    const kinds = personal.vault.pending().map(({ kind, id }) => (kind === "snippets" && id !== "s2" ? "새 스니펫" : `${kind}/${id}`));
    expect(kinds.filter((name) => !name.startsWith("changes/")).sort()).toEqual(
      ["historySettings/personal-history", "hosts/h0", "mcpHostRules/host:h0", "preferences/global-terminal", "secrets/secret:1", "snippets/s2", "새 스니펫"].sort(),
    );
    expect(personal.settings.history).toMatchObject({ enabled: true, excludedDeviceIds: ["d-1"] });
    expect(personal.settings.mcpHostRules).toMatchObject([{ targetId: "h0", access: "ask" }]);
    const lines = personal.vault.list("changes");
    expect(lines.map(({ kind }) => kind).sort()).toEqual(["hosts", "secrets", "snippets"]);
    expect(JSON.stringify(lines.find(({ kind }) => kind === "secrets"))).toContain("p-1");
  });

  it("1.10.1 — 팀과 내 칸, 이 기기에만 두던 열쇠도 옮긴다", async () => {
    former("1.10.1");
    const vaults = await launch();
    expect(vaults.listTeams()).toEqual([{ id: TEAM, name: "우리 팀", role: "member", wrappedTeamDek: "감싼 열쇠" }]);
    const { hosts, awsProfiles, tailnets, credentials, mine, vault } = vaults.getScope(TEAM)!;
    expect(hosts.getById("th1")).toMatchObject({ label: "팀 호스트", favorite: true, terminalThemeId: "night-owl" });
    expect(mine!.credentials("th1")).toEqual({ username: "나", password: "내 비밀번호" });
    expect(credentials.getById("secret:t1")).toMatchObject({ password: "tp-1" });
    expect(awsProfiles.getByName("팀 prod")).toMatchObject({ accessKeyId: "AK-팀에서 내것" });
    expect(tailnets.list()).toMatchObject([{ authKey: "tskey-팀에서 내것", loginName: "me@example.test" }]);
    // 팀으로 올라갈 것에 사람의 열쇠가 없다.
    expect(JSON.stringify([...vault.stored()])).not.toMatch(/AK-팀에서|sk-팀에서|tskey|me@example/);
  });

  it("옮긴 뒤에도 옛 앱이 두던 것은 그대로 둔다 — 옛 앱으로 되돌려도 볼트가 있다. 설정만 새로 적고, 다시 켜도 또 옮기지 않는다", async () => {
    former("1.10.1");
    const before = JSON.parse(readFileSync(storageFile("state.json"), "utf8"));
    (await launch()).personal.hosts.remove("h1");
    getDesktopStateStorage().updateState((state) => {
      state.settings.theme = "light";
      delete state.secure.appSecretsByAccount["ai:key"];
    });
    const after = JSON.parse(readFileSync(storageFile("state.json"), "utf8"));
    for (const name of ["data", "teams"]) {
      expect(after[name], name).toEqual(before[name]);
    }
    expect(after.sync.position).toEqual(before.sync.position);
    expect(after.terminal.globalThemeId).toBe(before.terminal.globalThemeId);
    expect(after.secure).toEqual({ ...before.secure, appSecretsByAccount: {} });
    expect(after.settings).toEqual({ ...after.settings, mcpHostRules: before.settings.mcpHostRules, theme: "light" });
    expect((await launch()).getHost("h1")).toBeNull();
  });

  it("볼트를 비우면 옛 앱이 두던 것도 지운다", async () => {
    former("1.10.1");
    await launch();
    getDesktopStateStorage().dropFormerVaults();
    const state = JSON.parse(readFileSync(storageFile("state.json"), "utf8"));
    expect([state.data, state.teams, state.sync.position, state.secure.managedSecretsByRef]).toEqual([undefined, undefined, undefined, undefined]);
    expect(state.settings.theme).toBe("dark");
    expect(state.secure.refreshToken).toBeTruthy();
  });

  it("옮기다 꺼지면 다음에 켤 때 다시 옮긴다 — 그 사이 상태 파일을 고쳐 써도 잃지 않는다", async () => {
    former("1.10.1");
    resetDesktopStateStorageForTests();
    getDesktopStateStorage().updateAuthStatus("authenticated");
    getDesktopStateStorage().updateAuthStatus("authenticated");
    expect((await launch()).listHosts()).toHaveLength(8);
  });

  it("옮긴 것을 파일에 적지 못했으면 옮겼다고 적지 않는다 — 다음에 켤 때 다시 옮긴다", async () => {
    former("1.10.1");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    keychain.broken = true;
    await expect(launch()).rejects.toThrow("잠그지 못했다");
    keychain.broken = false;
    resetDesktopStateStorageForTests();
    expect(getDesktopStateStorage().readFormerVaults()).not.toBeNull();
    const again = await launch();
    expect(again.listHosts()).toHaveLength(8);
    expect(again.getCredential("secret:1")).toMatchObject({ password: "p-1-바꿈" });
  });

  it("옛 앱으로 내렸다가 다시 올리면 그 사이 고친 것을 옮긴다. 더 새것은 덮지 않는다", async () => {
    former("1.10.1");
    const { personal } = await launch();
    personal.hosts.updateNotes("h1", () => ({ text: "새 앱에서" }));
    const state = JSON.parse(readFileSync(path.join(__dirname, "fixtures", "state-1.10.1.json"), "utf8"));
    const [h0, h1] = [0, 1].map((index) => state.data.hosts.find(({ id }: { id: string }) => id === `h${index}`));
    Object.assign(h0, { label: "내린 앱에서", updatedAt: "2030-01-01T00:00:00.000Z" });
    Object.assign(h1, { label: "오래된 것" });
    writeFileSync(storageFile("state.json"), JSON.stringify(state));
    const again = await launch();
    expect(again.getHost("h0")).toMatchObject({ label: "내린 앱에서" });
    expect(again.getHost("h1")).toMatchObject({ label: "EC2 호스트", notes: { text: "새 앱에서" } });
  });

  it("옮긴 뒤 서버와 맞추면 — 옛 앱이 버린 칸은 서버 것이 남고, 안 올린 것은 올라간다", async () => {
    former("1.10.1");
    const server = new FakeSyncServer({ holdMs: 1_000 });
    server.addUser("나");
    const other = new TestDevice(server, { name: "새 앱" });
    for (const host of (await launch()).listHosts().filter(({ id }) => id.startsWith("h"))) {
      other.vault.put("hosts", host.id, { ...host, notes: null, 새칸: "새 앱이 적음" }, "2026-06-01T00:00:00.000Z");
    }
    other.vault.put("snippets", "s2", { id: "s2", label: "지울 스니펫", command: "x" }, "2026-06-01T00:00:00.000Z");
    await other.syncOnce();
    const vaults = await launch();
    const account = new AccountSync({ vaults, logs: createTestLogs(vaults), teamsEnabled: () => false, text: { failed: String, refused: String }, timing: { retryMs: [2], watchMs: 1_000 } });
    account.start({ serverUrl: "http://fake", keyBase64: other.key, epoch: 1, send: (request) => server.handle("나", request) });
    await account.settled();
    account.stop();
    await other.syncOnce();
    expect(vaults.personal.vault.pending()).toEqual([]);
    expect(vaults.personal.vault.get("hosts", "h0")).toMatchObject({ 새칸: "새 앱이 적음", notes: { text: "옛 앱에서 쓴 메모" } });
    expect(other.vault.get("hosts", "h0")).toMatchObject({ 새칸: "새 앱이 적음", notes: { text: "옛 앱에서 쓴 메모" } });
    expect(other.vault.list("snippets").map(({ label }) => label).sort()).toEqual(["안 올린 스니펫", "올린 스니펫"]);
    expect(other.vault.get("secrets", "secret:1")).toMatchObject({ password: "p-1-바꿈" });
  });
});
