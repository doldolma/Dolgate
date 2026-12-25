import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipcMain } from "electron";
import { ipcChannels } from "../../common/ipc-channels";
import { registerHostsGroupsIpcHandlers } from "./hosts-groups";
import { withVaults } from "../vault-catalog.test-support";
import { currentSave } from "../vault-history";

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn(),
  },
}));

function getRegisteredHandler(channel: string) {
  const calls = vi.mocked(ipcMain.handle).mock.calls;
  const match = calls.find(([registeredChannel]) => registeredChannel === channel);
  if (!match) {
    throw new Error(`Handler not registered for channel: ${channel}`);
  }
  return match[1] as (...args: unknown[]) => Promise<unknown>;
}

function createContext() {
  return withVaults({
    hosts: {
      list: vi.fn(),
      getById: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
    },
    groups: {
      list: vi.fn(),
      create: vi.fn(),
      remove: vi.fn(),
      move: vi.fn(),
      rename: vi.fn(),
    },
    persistSecret: vi.fn(),
    resolveManagedPrivateKeyPem: vi.fn(),
    resolveManagedCertificateText: vi.fn(),
    describeHostLabel: vi.fn(() => "Test Host"),
    describeHostTarget: vi.fn(() => "test.example.com:22"),
    activityLogs: {
      append: vi.fn(),
    },
    syncOutbox: {
      upsertDeletion: vi.fn(),
      upsertDeletions: vi.fn(),
    },
    queueSync: vi.fn(),
    pullFirst: vi.fn(async () => undefined),
  }) as any;
}

describe("registerHostsGroupsIpcHandlers", () => {
  beforeEach(() => {
    vi.mocked(ipcMain.handle).mockReset();
  });

  // 팀 호스트의 비밀값은 그 팀 볼트에 둔다. 개인에 두면 팀원은 못 쓰고 내 개인 동기화로 올라간다.
  // 사용자 이름이 없을 때 묻는 창: 어디에 둘지는 카탈로그가 정한다(개인=레코드, 팀=내 자격 증명).
  it("sets a login username through the catalog and lets sync and the windows know", async () => {
    const ctx = createContext();
    ctx.vaults = { ...ctx.vaults, setHostLoginUsername: vi.fn(() => ({ id: "host-1", username: "bob" })) };
    ctx.emitWorkspaceChanged = vi.fn();
    registerHostsGroupsIpcHandlers(ctx);

    const result = await getRegisteredHandler(ipcChannels.hosts.setLoginUsername)({ sender: "window" }, "host-1", "bob");

    expect(ctx.vaults.setHostLoginUsername).toHaveBeenCalledWith("host-1", "bob");
    expect(result).toEqual({ id: "host-1", username: "bob" });
    expect(ctx.queueSync).toHaveBeenCalled();
    expect(ctx.emitWorkspaceChanged).toHaveBeenCalledWith("window");
    expect(ctx.hosts.update).not.toHaveBeenCalled();
  });

  // 접속하며 알아낸 OS 는 카탈로그로 쓴다 — 읽기 전용 팀 호스트면 카탈로그가 쓰지 않는다.
  it("records a detected OS through the catalog, which knows read-only teams", async () => {
    const ctx = createContext();
    ctx.vaults = { ...ctx.vaults, setHostDetectedOs: vi.fn(() => ({ id: "host-1" })), writeHost: vi.fn() };
    ctx.emitWorkspaceChanged = vi.fn();
    registerHostsGroupsIpcHandlers(ctx);

    const os = { family: "linux", distro: "ubuntu" };
    await getRegisteredHandler(ipcChannels.hosts.setDetectedOs)({ sender: "window" }, "host-1", os);

    expect(ctx.vaults.setHostDetectedOs).toHaveBeenCalledWith("host-1", os);
    expect(ctx.vaults.writeHost).not.toHaveBeenCalled();
  });

  // 화면이 저장한 메모: 고친 사람은 로그인한 계정이고, 에이전트 수정 허용은 이력에 남지 않는다.
  it("saves notes, and the agent permission without touching the text", async () => {
    const ctx = createContext();
    let notes: any = { text: "a\nb" };
    const updateNotes = vi.fn((_id: string, change: (current: unknown) => unknown) => {
      notes = change(notes);
      return { id: "host-1", notes };
    });
    ctx.vaults = { ...ctx.vaults, writeHost: vi.fn((_id: string, write: (hosts: unknown) => unknown) => write({ updateNotes })) };
    ctx.emitWorkspaceChanged = vi.fn();
    registerHostsGroupsIpcHandlers(ctx);
    const saveNotes = getRegisteredHandler(ipcChannels.hosts.saveNotes);

    await saveNotes({ sender: "window" }, "host-1", { text: "a\nc" });
    expect(notes).toEqual({ text: "a\nc" });
    expect(ctx.queueSync).toHaveBeenCalled();
    expect(ctx.emitWorkspaceChanged).toHaveBeenCalledWith("window");

    await saveNotes({}, "host-1", { agentEdit: false });
    expect(notes).toEqual({ text: "a\nc", agentEdit: false });

    // 이력에서 복원한 글이면 이력에도 복원으로 남는다.
    const marks: unknown[] = [];
    updateNotes.mockImplementation((_id, change) => {
      marks.push(currentSave("team-1").restore);
      notes = change(notes);
      return { id: "host-1", notes };
    });
    await saveNotes({}, "host-1", { text: "a\nb", restore: true });
    await saveNotes({}, "host-1", { text: "a\nd" });
    expect(notes).toEqual({ text: "a\nd", agentEdit: false });
    expect(marks).toEqual([true, undefined]);

    // 그룹은 볼트까지 고른다.
    const updateGroup = vi.fn((_path: string, change: (current: unknown) => unknown) => ({ path: "Prod", notes: change(null) }));
    ctx.vaults = { ...ctx.vaults, getScope: vi.fn(() => ({ groups: { updateNotes: updateGroup } })) };
    await expect(
      getRegisteredHandler(ipcChannels.groups.saveNotes)({}, "Prod", { text: "x" }, "team-1"),
    ).resolves.toEqual({ path: "Prod", notes: { text: "x" } });
    expect(ctx.vaults.getScope).toHaveBeenCalledWith("team-1");
  });

  it("creates a host in a team vault and keeps its password in that team", async () => {
    const ctx = createContext();
    const teamScope = {
      id: "team-1",
      secrets: {},
      secretMetadata: { getBySecretRef: vi.fn(() => null) },
    };
    ctx.vaults = {
      ...ctx.vaults,
      getScope: vi.fn((vaultId: string) => (vaultId === "team-1" ? teamScope : null)),
      createHost: vi.fn((vaultId: string, id: string, draft: object) => ({ id, ...draft, vaultId })),
    };
    ctx.persistSecret.mockResolvedValue("secret:team-pw");
    ctx.resolveManagedPrivateKeyPem.mockResolvedValue(undefined);
    ctx.resolveManagedCertificateText.mockResolvedValue(undefined);
    registerHostsGroupsIpcHandlers(ctx);
    const create = getRegisteredHandler(ipcChannels.hosts.create);
    const draft = { kind: "ssh", label: "Prod", hostname: "prod.example.com", port: 22, username: "ubuntu", authType: "password" };

    await create({}, draft, { password: "pw" }, "team-1");

    expect(ctx.persistSecret).toHaveBeenCalledWith("Test Host", expect.objectContaining({ password: "pw" }), teamScope);
    expect(ctx.vaults.createHost).toHaveBeenCalledWith(
      "team-1",
      expect.any(String),
      expect.objectContaining({ label: "Prod", secretRef: "secret:team-pw" }),
      "secret:team-pw",
    );
    expect(ctx.hosts.create).not.toHaveBeenCalled();

    // 저장해 둔 내 자격 증명은 팀 호스트에 걸 수 없다.
    await expect(create({}, { ...draft, secretRef: "secret:mine" }, undefined, "team-1")).rejects.toThrow(
      /같은 볼트의 것만|must be in the same vault/,
    );
    await expect(create({}, draft, undefined, "missing-team")).rejects.toThrow(/Vault not found/);
  });

  // 호스트는 다른 볼트의 레코드를 가리킬 수 없다 — 팀원에게는 없는 것을 가리키거나, 팀에서 빠진 뒤 깨진다.
  it("refuses to save a host that points into another vault", async () => {
    const records = (ids: { host: string; tailnet: string; secret: string }) => ({
      hosts: { list: vi.fn(() => []), getById: vi.fn((id: string) => (id === ids.host ? { id } : null)) },
      tailnets: { list: vi.fn(() => [{ id: ids.tailnet }]) },
      awsProfiles: { getMetadataById: vi.fn(() => null) },
      snippets: { getById: vi.fn(() => null) },
      secretMetadata: { getBySecretRef: vi.fn((ref: string) => (ref === ids.secret ? { secretRef: ref } : null)) },
    });
    const personal = records({ host: "my-jump", tailnet: "my-tailnet", secret: "secret:mine" });
    const team = records({ host: "team-jump", tailnet: "team-tailnet", secret: "secret:team" });
    const base = createContext();
    delete base.vaults;
    const ctx = withVaults({ ...base, ...personal }, { "team-1": team }) as any;
    const created: unknown[] = [];
    const catalog = ctx.vaults;
    const myHost = { id: "my-host", kind: "ssh", label: "Mine", hostname: "h", port: 22, username: "u", authType: "password", tailnetId: "team-tailnet" };
    ctx.vaults = {
      ...catalog,
      createHost: vi.fn((vaultId: string, id: string, draft: object) => {
        created.push(vaultId);
        return { id, ...draft };
      }),
      // 고칠 호스트(my-host)만 따로 두고, 나머지는 진짜 카탈로그로 찾는다.
      getHost: vi.fn((id: string) => (id === "my-host" ? myHost : catalog.getHost(id))),
      scopeOfHost: vi.fn((id: string) => (id === "my-host" ? catalog.personal : catalog.scopeOfHost(id))),
      updateHost: vi.fn((id: string, draft: object) => ({ id, ...draft })),
    };
    ctx.persistSecret.mockResolvedValue(null);
    ctx.resolveManagedPrivateKeyPem.mockResolvedValue(undefined);
    ctx.resolveManagedCertificateText.mockResolvedValue(undefined);
    registerHostsGroupsIpcHandlers(ctx);
    const create = getRegisteredHandler(ipcChannels.hosts.create);
    const update = getRegisteredHandler(ipcChannels.hosts.update);
    const draft = { kind: "ssh", label: "Prod", hostname: "prod", port: 22, username: "ubuntu", authType: "password" };
    const refused = /같은 볼트의|must be in the same vault/;

    // 팀 호스트가 개인 점프 호스트·tailnet 을, 개인 호스트가 팀 자격 증명을 가리키면 저장하지 않는다.
    await expect(create({}, { ...draft, jumpHostIds: ["my-jump"] }, undefined, "team-1")).rejects.toThrow(refused);
    await expect(create({}, { ...draft, tailnetId: "my-tailnet" }, undefined, "team-1")).rejects.toThrow(refused);
    await expect(create({}, { ...draft, secretRef: "secret:team" })).rejects.toThrow(refused);
    expect(created).toEqual([]);

    // 같은 볼트 것·어디에도 없는 것은 된다.
    await create({}, { ...draft, jumpHostIds: ["team-jump"], tailnetId: "team-tailnet" }, undefined, "team-1");
    await create({}, { ...draft, tailnetId: "gone" });
    expect(created).toEqual(["team-1", "personal"]);

    // 고치기 전부터 가리키던 것은 그대로 두고(옛 레코드), 새로 바꾸면 막는다.
    await update({}, "my-host", { ...draft, tailnetId: "team-tailnet", label: "Renamed" });
    expect(ctx.vaults.updateHost).toHaveBeenCalledTimes(1);
    await expect(update({}, "my-host", { ...draft, tailnetId: "team-tailnet", jumpHostIds: ["team-jump"] })).rejects.toThrow(refused);
    expect(ctx.vaults.updateHost).toHaveBeenCalledTimes(1);
  });

  it("edits and removes a team host in its own vault", async () => {
    const ctx = createContext();
    const current = { id: "team-host", kind: "ssh", label: "Prod", hostname: "prod", port: 22, username: "ubuntu", authType: "password", secretRef: "secret:team" };
    const teamScope = { id: "team-1", secretMetadata: { getBySecretRef: vi.fn(() => null) } };
    ctx.vaults = {
      ...ctx.vaults,
      getHost: vi.fn(() => current),
      scopeOfHost: vi.fn(() => teamScope),
      updateHost: vi.fn((id: string, draft: object) => ({ id, ...draft })),
      removeHosts: vi.fn(() => [{ host: current, vaultId: "team-1" }]),
    };
    ctx.persistSecret.mockResolvedValue("secret:team-new");
    ctx.resolveManagedPrivateKeyPem.mockResolvedValue(undefined);
    ctx.resolveManagedCertificateText.mockResolvedValue(undefined);
    registerHostsGroupsIpcHandlers(ctx);
    const draft = { kind: "ssh", label: "Prod", hostname: "prod", port: 22, username: "ubuntu", authType: "password" };

    await getRegisteredHandler(ipcChannels.hosts.update)({}, "team-host", draft, { password: "new" });
    expect(ctx.persistSecret).toHaveBeenCalledWith("Test Host", expect.objectContaining({ password: "new" }), teamScope);
    expect(ctx.vaults.updateHost).toHaveBeenCalledWith("team-host", expect.any(Object), "secret:team-new");
    // 바꾼 기록에 이름도 — 호스트를 지운 뒤에도 최근 로그가 id 대신 이름을 보인다.
    expect(ctx.activityLogs.append).toHaveBeenCalledWith(
      "info",
      "audit",
      expect.anything(),
      expect.objectContaining({ hostId: "team-host", label: "Prod", secretRef: "secret:team-new" }),
    );

    // 저장해 둔 내 자격 증명으로는 바꿀 수 없다.
    await expect(
      getRegisteredHandler(ipcChannels.hosts.update)({}, "team-host", { ...draft, secretRef: "secret:mine" }),
    ).rejects.toThrow(/같은 볼트의 것만|must be in the same vault/);

    await getRegisteredHandler(ipcChannels.hosts.remove)({}, ["team-host"]);
    expect(ctx.vaults.removeHosts).toHaveBeenCalledWith(["team-host"]);
    expect(ctx.hosts.remove).not.toHaveBeenCalled();
    expect(ctx.syncOutbox.upsertDeletion).not.toHaveBeenCalled();
  });

  // 지울 때마다 동기화·창 알림을 하면 여러 개를 지우는 동안 그만큼 올리고 다시 읽는다.
  it("removes several hosts at once, leaving a record of each and telling sync and the windows once", async () => {
    const ctx = createContext();
    ctx.emitWorkspaceChanged = vi.fn();
    const web = { id: "web", label: "Web", kind: "ssh" };
    const db = { id: "db", label: "DB", kind: "ssh" };
    ctx.vaults = {
      ...ctx.vaults,
      removeHosts: vi.fn(() => [
        { host: web, vaultId: "personal" },
        { host: db, vaultId: "team-1" },
      ]),
    };
    ctx.mcpHostRules = { forget: vi.fn() };
    registerHostsGroupsIpcHandlers(ctx);

    await getRegisteredHandler(ipcChannels.hosts.remove)({ sender: "window" }, ["web", "db"]);
    // 지운 호스트의 MCP 호스트 권한 규칙도 지운다(팀 호스트여도 내 개인 설정).
    expect(ctx.mcpHostRules.forget).toHaveBeenCalledWith("host", ["web", "db"]);

    expect(ctx.vaults.removeHosts).toHaveBeenCalledWith(["web", "db"]);
    expect(ctx.activityLogs.append.mock.calls.map((call: unknown[]) => call[3])).toEqual([
      expect.objectContaining({ vaultId: "personal", hostId: "web", label: "Web" }),
      expect.objectContaining({ vaultId: "team-1", hostId: "db", label: "DB" }),
    ]);
    expect(ctx.queueSync).toHaveBeenCalledTimes(1);
    expect(ctx.emitWorkspaceChanged).toHaveBeenCalledTimes(1);
    expect(ctx.emitWorkspaceChanged).toHaveBeenCalledWith("window");
  });

  it("keeps an explicitly selected saved secret when creating a host", async () => {
    const ctx = createContext();
    const draft = {
      kind: "ssh",
      label: "Prod",
      tags: [],
      hostname: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKeyPath: "",
      certificatePath: "",
      secretRef: "secret:existing",
      groupName: "",
      terminalThemeId: null,
    } as const;
    const createdRecord = {
      id: "host-1",
      ...draft,
      privateKeyPath: null,
      certificatePath: null,
      createdAt: "2026-04-11T00:00:00.000Z",
      updatedAt: "2026-04-11T00:00:00.000Z",
    };

    ctx.resolveManagedPrivateKeyPem.mockResolvedValue(undefined);
    ctx.resolveManagedCertificateText.mockResolvedValue(undefined);
    ctx.persistSecret.mockResolvedValue(null);
    ctx.hosts.create.mockReturnValue(createdRecord);

    registerHostsGroupsIpcHandlers(ctx);
    const createHandler = getRegisteredHandler(ipcChannels.hosts.create);

    const result = await createHandler({}, draft);

    expect(ctx.persistSecret).toHaveBeenCalledWith("Test Host", {
      privateKeyPem: undefined,
      certificateText: undefined,
    });
    expect(ctx.hosts.create).toHaveBeenCalledWith(
      expect.any(String),
      {
        ...draft,
        privateKeyPath: null,
        certificatePath: null,
      },
      "secret:existing",
    );
    expect(result).toEqual(createdRecord);
    // 비밀값 기록에 이름도 남긴다 — 호스트를 지운 뒤 최근 로그가 id 대신 이름을 보인다.
    expect(ctx.activityLogs.append).toHaveBeenCalledWith(
      "info",
      "audit",
      expect.anything(),
      expect.objectContaining({ label: "Prod", secretRef: "secret:existing" }),
    );
  });

  it("stores the whole RDP credential — account, kind and password", async () => {
    // 여기서 필드를 하나라도 빠뜨리면 저장은 되는데 목록에 안 나온다(kind 가 없으면 RDP 목록
    // 필터에 안 걸린다). 실제로 그렇게 깨졌고, 이 테스트가 password 하나만 확인해서 통과했다.
    const ctx = createContext();
    const draft = {
      kind: "rdp",
      label: "Win Box",
      tags: [],
      hostname: "192.168.200.27",
      port: 3389,
      secretRef: null,
      groupName: "",
      terminalThemeId: null,
    } as const;

    ctx.persistSecret.mockResolvedValue("secret:rdp");
    ctx.hosts.create.mockReturnValue({ id: "rdp-1", ...draft });

    registerHostsGroupsIpcHandlers(ctx);
    const createHandler = getRegisteredHandler(ipcChannels.hosts.create);

    await createHandler({}, draft, {
      kind: "rdp",
      username: "Administrator",
      domain: "CORP",
      password: "hunter2",
    });

    // 비밀번호는 시크릿 저장소로 가고, 호스트 레코드에는 ref 만 남는다. 계정도 같이 간다.
    expect(ctx.persistSecret).toHaveBeenCalledWith("Test Host", {
      kind: "rdp",
      username: "Administrator",
      domain: "CORP",
      password: "hunter2",
    });
    expect(ctx.hosts.create).toHaveBeenCalledWith(
      expect.any(String),
      draft,
      "secret:rdp",
    );
  });

  // VNC 도 비밀번호를 자격증명으로 저장한다. 생성 경로가 RDP 만 보고 있어서 VNC 비밀번호는 조용히
  // 사라졌다 — 종류가 늘 때 이 자리를 같이 고쳐야 한다는 것을 두 번째로 보여 준 사례다.
  it("VNC 비밀번호도 자격증명으로 저장한다", async () => {
    const ctx = createContext();
    const draft = {
      kind: "vnc",
      label: "Lab VNC",
      tags: [],
      hostname: "192.168.0.10",
      port: 5900,
      secretRef: null,
      groupName: "",
      terminalThemeId: null,
    } as const;

    ctx.persistSecret.mockResolvedValue("secret:vnc");
    ctx.hosts.create.mockReturnValue({ id: "vnc-1", ...draft });

    registerHostsGroupsIpcHandlers(ctx);
    const createHandler = getRegisteredHandler(ipcChannels.hosts.create);

    await createHandler({}, draft, { kind: "vnc", password: "secret12" });

    // kind 가 'rdp' 로 굳어 있으면 VNC 자격증명이 RDP 목록에 섞인다.
    expect(ctx.persistSecret).toHaveBeenCalledWith("Test Host", {
      kind: "vnc",
      username: undefined,
      domain: undefined,
      password: "secret12",
    });
    expect(ctx.hosts.create).toHaveBeenCalledWith(
      expect.any(String),
      draft,
      "secret:vnc",
    );
  });

  it("stores the whole RDP credential when the password is replaced", async () => {
    const ctx = createContext();
    const draft = {
      kind: "rdp",
      label: "Win Box",
      tags: [],
      hostname: "192.168.200.27",
      port: 3389,
      secretRef: "secret:old",
      groupName: "",
      terminalThemeId: null,
    } as const;

    ctx.persistSecret.mockResolvedValue("secret:new");
    ctx.hosts.getById.mockReturnValue({ id: "rdp-1", ...draft });
    ctx.hosts.update.mockReturnValue({ id: "rdp-1", ...draft });

    registerHostsGroupsIpcHandlers(ctx);
    const updateHandler = getRegisteredHandler(ipcChannels.hosts.update);

    await updateHandler({}, "rdp-1", draft, {
      kind: "rdp",
      username: "Administrator",
      domain: "CORP",
      password: "next",
    });

    expect(ctx.persistSecret).toHaveBeenCalledWith("Test Host", {
      kind: "rdp",
      username: "Administrator",
      domain: "CORP",
      password: "next",
    });
    expect(ctx.activityLogs.append).toHaveBeenCalledWith(
      "info",
      "audit",
      expect.anything(),
      expect.objectContaining({ hostId: "rdp-1", label: "Win Box", secretRef: "secret:new" }),
    );
  });

  it("keeps the existing RDP secret when the password field was left blank", async () => {
    const ctx = createContext();
    const draft = {
      kind: "rdp",
      label: "Win Box",
      tags: [],
      hostname: "192.168.200.27",
      port: 3389,
      secretRef: "secret:rdp",
      groupName: "",
      terminalThemeId: null,
    } as const;

    ctx.hosts.getById.mockReturnValue({ id: "rdp-1", ...draft });
    ctx.hosts.update.mockReturnValue({ id: "rdp-1", ...draft });

    registerHostsGroupsIpcHandlers(ctx);
    const updateHandler = getRegisteredHandler(ipcChannels.hosts.update);

    await updateHandler({}, "rdp-1", draft, {});

    // 빈 비밀번호로 덮어써서 로그인을 깨뜨리면 안 된다.
    expect(ctx.persistSecret).not.toHaveBeenCalled();
    expect(ctx.hosts.update).toHaveBeenCalledWith(
      "rdp-1",
      draft,
      "secret:rdp",
    );
  });

  it("persists certificate secrets when certificate auth material is resolved", async () => {
    const ctx = createContext();
    const draft = {
      kind: "ssh",
      label: "Cert Host",
      tags: [],
      hostname: "cert.example.com",
      port: 22,
      username: "ubuntu",
      authType: "certificate",
      privateKeyPath: "/tmp/id_ed25519",
      certificatePath: "/tmp/id_ed25519-cert.pub",
      secretRef: null,
      groupName: "",
      terminalThemeId: null,
    } as const;
    const createdRecord = {
      id: "host-2",
      ...draft,
      createdAt: "2026-04-11T00:00:00.000Z",
      updatedAt: "2026-04-11T00:00:00.000Z",
    };

    ctx.resolveManagedPrivateKeyPem.mockResolvedValue("PRIVATE KEY");
    ctx.resolveManagedCertificateText.mockResolvedValue("ssh-ed25519-cert-v01@openssh.com AAAA");
    ctx.persistSecret.mockResolvedValue("secret:generated");
    ctx.hosts.create.mockReturnValue(createdRecord);

    registerHostsGroupsIpcHandlers(ctx);
    const createHandler = getRegisteredHandler(ipcChannels.hosts.create);

    await createHandler({}, draft);

    expect(ctx.persistSecret).toHaveBeenCalledWith("Test Host", {
      privateKeyPem: "PRIVATE KEY",
      certificateText: "ssh-ed25519-cert-v01@openssh.com AAAA",
    });
    expect(ctx.hosts.create).toHaveBeenCalledWith(
      expect.any(String),
      {
        ...draft,
        privateKeyPath: null,
        certificatePath: null,
        secretRef: "secret:generated",
      },
      "secret:generated",
    );
  });

  it("clears persisted key paths when updating a host that uses an existing saved secret", async () => {
    const ctx = createContext();
    const currentHost = {
      id: "host-1",
      kind: "ssh",
      label: "Prod",
      hostname: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "certificate",
      privateKeyPath: "/tmp/id_ed25519",
      certificatePath: "/tmp/id_ed25519-cert.pub",
      secretRef: "secret:existing",
      groupName: "",
      terminalThemeId: null,
      tags: [],
      createdAt: "2026-04-11T00:00:00.000Z",
      updatedAt: "2026-04-11T00:00:00.000Z",
    } as const;
    const draft = {
      kind: "ssh",
      label: "Prod",
      tags: [],
      hostname: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "certificate",
      privateKeyPath: "/tmp/id_ed25519",
      certificatePath: "/tmp/id_ed25519-cert.pub",
      secretRef: "secret:existing",
      groupName: "",
      terminalThemeId: null,
    } as const;
    ctx.hosts.getById.mockReturnValue(currentHost);
    ctx.resolveManagedPrivateKeyPem.mockResolvedValue(undefined);
    ctx.resolveManagedCertificateText.mockResolvedValue(undefined);
    ctx.hosts.update.mockReturnValue({
      ...currentHost,
      privateKeyPath: null,
      certificatePath: null,
    });

    registerHostsGroupsIpcHandlers(ctx);
    const updateHandler = getRegisteredHandler(ipcChannels.hosts.update);

    await updateHandler({}, "host-1", draft);

    expect(ctx.hosts.update).toHaveBeenCalledWith(
      "host-1",
      {
        ...draft,
        privateKeyPath: null,
        certificatePath: null,
      },
      "secret:existing",
    );
  });

  // 팀 그룹은 그 팀 볼트의 저장소와 삭제 대기열로 간다 — 개인 그룹·개인 대기열은 건드리지 않는다.
  it("writes a team's groups in that team, tombstones and all", async () => {
    const ctx = createContext();
    const mutation = { groups: [], hosts: [], savedWorkspaces: [] };
    const teamGroups = {
      create: vi.fn((id: string, name: string, parentPath?: string | null) => ({ id, name, path: name, parentPath: parentPath ?? null })),
      rename: vi.fn(() => ({ ...mutation, nextPath: "Prod2", removedGroupIds: [] })),
      move: vi.fn(() => ({ ...mutation, nextPath: "Ops/Prod2", removedGroupIds: [] })),
      setSortRanks: vi.fn(() => []),
      remove: vi.fn(() => ({
        ...mutation,
        removedGroupIds: ["group-t"],
        removedHostIds: ["host-t"],
        removedWorkspaceIds: ["workspace-t"],
      })),
    };
    const teamOutbox = { upsertDeletion: vi.fn(), upsertDeletions: vi.fn() };
    ctx.vaults = {
      ...ctx.vaults,
      getScope: vi.fn((vaultId: string) => (vaultId === "team-1" ? { id: "team-1", groups: teamGroups, syncOutbox: teamOutbox } : null)),
    };
    registerHostsGroupsIpcHandlers(ctx);

    await getRegisteredHandler(ipcChannels.groups.create)({}, "Prod", null, "team-1");
    await getRegisteredHandler(ipcChannels.groups.rename)({}, "Prod", "Prod2", "team-1");
    await getRegisteredHandler(ipcChannels.groups.move)({}, "Prod2", "Ops", "team-1");
    await getRegisteredHandler(ipcChannels.groups.setOrder)({}, [{ id: "group-t", sortRank: 1 }], "team-1");
    await getRegisteredHandler(ipcChannels.groups.remove)({}, "Ops/Prod2", "delete-subtree", "team-1");

    expect(teamGroups.create).toHaveBeenCalledWith(expect.any(String), "Prod", null);
    expect(teamGroups.rename).toHaveBeenCalledWith("Prod", "Prod2");
    expect(teamGroups.move).toHaveBeenCalledWith("Prod2", "Ops");
    expect(teamGroups.setSortRanks).toHaveBeenCalledWith([{ id: "group-t", sortRank: 1 }]);
    expect(teamGroups.remove).toHaveBeenCalledWith("Ops/Prod2", "delete-subtree");
    expect(teamOutbox.upsertDeletion.mock.calls).toEqual([
      ["groups", "group-t"],
      ["hosts", "host-t"],
      ["workspaces", "workspace-t"],
    ]);
    expect(ctx.groups.create).not.toHaveBeenCalled();
    expect(ctx.groups.remove).not.toHaveBeenCalled();
    expect(ctx.syncOutbox.upsertDeletion).not.toHaveBeenCalled();
    expect(ctx.queueSync).toHaveBeenCalledTimes(5);

    // 이 기기에 없는 팀이면 아무것도 쓰지 않고 던진다.
    await expect(getRegisteredHandler(ipcChannels.groups.create)({}, "X", null, "missing-team")).rejects.toThrow(
      /이 기기에 없는 팀입니다|isn't on this device/,
    );
    // 볼트를 안 주면 지금처럼 개인이다.
    ctx.groups.create.mockReturnValue({ id: "group-p", name: "Home", path: "Home", parentPath: null });
    await getRegisteredHandler(ipcChannels.groups.create)({}, "Home", null);
    expect(ctx.groups.create).toHaveBeenCalledWith(expect.any(String), "Home", null);
  });

  // 같은 이름 그룹이 둘(두 기기가 받기 전에 만듦)이면 이름 바꾸기·옮기기가 하나로 합친다 — 뺀 레코드는 지우기처럼 그
  // 볼트의 대기열에 지움을 남긴다. 화면에 돌려주는 모양은 그대로다.
  it("records the deletion of a same-path group that a rename or move merged, in that vault", async () => {
    const ctx = createContext();
    const merged = { groups: [{ id: "g-a", path: "prod2" }], hosts: [], savedWorkspaces: [], removedGroupIds: ["g-b"] };
    ctx.groups.rename.mockReturnValue({ ...merged, nextPath: "prod2" });
    const teamGroups = { move: vi.fn(() => ({ ...merged, nextPath: "infra/prod", removedGroupIds: ["t-b", "t-c"] })) };
    const teamOutbox = { upsertDeletion: vi.fn(), upsertDeletions: vi.fn() };
    ctx.vaults = {
      ...ctx.vaults,
      getScope: vi.fn((vaultId: string) => (vaultId === "team-1" ? { id: "team-1", groups: teamGroups, syncOutbox: teamOutbox } : null)),
    };
    ctx.mcpHostRules = { forget: vi.fn() };
    registerHostsGroupsIpcHandlers(ctx);

    const renamed = await getRegisteredHandler(ipcChannels.groups.rename)({}, "prod", "prod2");
    const moved = await getRegisteredHandler(ipcChannels.groups.move)({}, "prod", "infra", "team-1");
    // 합치며 뺀 그룹의 규칙도 지운다.
    expect(ctx.mcpHostRules.forget).toHaveBeenCalledWith("group", ["g-b"]);
    expect(ctx.mcpHostRules.forget).toHaveBeenCalledWith("group", ["t-b", "t-c"]);

    expect(ctx.syncOutbox.upsertDeletions).toHaveBeenCalledWith("groups", ["g-b"]);
    expect(teamOutbox.upsertDeletions).toHaveBeenCalledWith("groups", ["t-b", "t-c"]);
    expect(ctx.syncOutbox.upsertDeletions).toHaveBeenCalledTimes(1);
    expect(renamed).toEqual({ groups: [{ id: "g-a", path: "prod2" }], hosts: [], savedWorkspaces: [], nextPath: "prod2" });
    expect(moved).toEqual({ groups: [{ id: "g-a", path: "prod2" }], hosts: [], savedWorkspaces: [], nextPath: "infra/prod" });
    expect(ctx.queueSync).toHaveBeenCalledTimes(2);

    // 합친 것이 없으면 지움을 남기지 않는다.
    ctx.groups.rename.mockReturnValue({ ...merged, nextPath: "prod3", removedGroupIds: [] });
    await getRegisteredHandler(ipcChannels.groups.rename)({}, "prod2", "prod3");
    expect(ctx.syncOutbox.upsertDeletions).toHaveBeenCalledTimes(1);
  });

  it("writes Workspace tombstones when deleting a group subtree", async () => {
    const ctx = createContext();
    const savedWorkspaces = [{ id: "workspace-kept", groupName: null }];
    ctx.groups.remove.mockReturnValue({
      groups: [],
      hosts: [],
      savedWorkspaces,
      removedGroupIds: ["group-1"],
      removedHostIds: ["host-1"],
      removedWorkspaceIds: ["workspace-1"],
    });

    ctx.mcpHostRules = { forget: vi.fn() };
    registerHostsGroupsIpcHandlers(ctx);
    const removeHandler = getRegisteredHandler(ipcChannels.groups.remove);
    const result = await removeHandler(
      { sender: "renderer" },
      "Servers",
      "delete-subtree",
    );
    expect(ctx.mcpHostRules.forget).toHaveBeenCalledWith("group", ["group-1"]);
    expect(ctx.mcpHostRules.forget).toHaveBeenCalledWith("host", ["host-1"]);

    expect(ctx.syncOutbox.upsertDeletion).toHaveBeenCalledWith(
      "workspaces",
      "workspace-1",
    );
    expect(result).toEqual({ groups: [], hosts: [], savedWorkspaces });
    expect(ctx.queueSync).toHaveBeenCalledOnce();
  });
});
