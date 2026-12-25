import { afterEach, describe, expect, it, vi } from "vitest";
import { hostRecordToDraft, type HostRecord } from "@shared";
import type { MainIpcContext } from "../ipc/context";
import { DataTools, forwardDraft } from "./data-tools";
import { Fault, type Args, type Job } from "./operations";

const actions = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("../ipc/port-forwards-dns", () => ({ portForwardActions: () => actions }));

const host = { id: "h1", kind: "ssh", label: "web" };
const cluster = { id: "c1", kind: "aws-ecs", label: "cluster" };
const rule = {
  id: "r1",
  label: "db",
  hostId: "h1",
  transport: "ssh",
  mode: "local",
  bindAddress: "127.0.0.1",
  bindPort: 15432,
  targetHost: "db.internal",
  targetPort: 5432,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

function setup(options: { window?: boolean } = {}) {
  const runtimes: Record<string, unknown>[] = [];
  const prompts = new Map<string, string>();
  const emitWorkspaceChanged = vi.fn();
  const startPortForward = vi.fn(() => options.window !== false);
  const ctx = {
    vaults: {
      getPortForward: (id: string) => (id === rule.id ? rule : null),
      getHost: (id: string) => [host, cluster].find((entry) => entry.id === id) ?? null,
      scopeOfPortForward: () => ({ id: "personal" }),
      scopeOfHost: () => ({ id: "personal" }),
      getScope: (id: string) => (id === "personal" ? { id } : null),
      listScopes: () => [{ id: "personal" }],
    },
    listPortForwardSnapshot: () => ({ rules: [rule], runtimes }),
    coreManager: {
      listPortForwardRuntimes: () => runtimes,
      endpointPrompt: (id: string) => prompts.get(id),
    },
    emitWorkspaceChanged,
    pullFirst: async () => undefined,
  } as unknown as MainIpcContext;
  const tools = new DataTools(ctx, { startPortForward }, () => "owner");
  const job = (args: Partial<Args>) =>
    ({
      operationId: "op",
      name: "port_forward",
      args: { requestId: "r", ...args },
      state: "queued",
      start: Date.now(),
      controller: new AbortController(),
      caller: { program: "p", account: "a", owner: "o", valid: () => true },
      ...tools.target("port_forward", { requestId: "r", ...args } as Args),
    }) as Job;
  return { tools, job, runtimes, prompts, emitWorkspaceChanged, startPortForward };
}

afterEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});

describe("포트포워딩 도구", () => {
  it("준 필드만 바꾸고, 방식을 바꾸면 앞 방식의 필드를 남기지 않는다", () => {
    expect(forwardDraft(rule as never, { bindPort: 25432 })).toMatchObject({
      transport: "ssh",
      bindPort: 25432,
      targetHost: "db.internal",
      targetPort: 5432,
    });
    const ecs = forwardDraft(rule as never, {
      transport: "ecs-task",
      serviceName: "api",
      containerName: "app",
    });
    expect(ecs).not.toHaveProperty("targetHost");
    expect(ecs).toMatchObject({ bindAddress: "127.0.0.1", targetPort: 5432 });
    expect(() => forwardDraft(null, { transport: "udp" })).toThrow(Fault);
  });

  it("저장은 화면과 같은 검사를 거쳐 저장 함수를 부르고 열린 창이 다시 읽게 한다", async () => {
    const { tools, job, emitWorkspaceChanged } = setup();
    actions.update.mockImplementation(async (id, draft) => ({ ...rule, ...draft, id }));
    const saved = await tools.run(job({ action: "save", ruleId: "r1", rule: { targetPort: 5433 } }));
    expect(actions.update).toHaveBeenCalledWith(
      "r1",
      expect.objectContaining({ targetPort: 5433, targetHost: "db.internal" }),
    );
    expect(saved).toMatchObject({ rule: { ruleId: "r1", targetPort: 5433, vaultId: "personal" } });
    expect(emitWorkspaceChanged).toHaveBeenCalledOnce();
    // 화면과 같은 검사: 포트는 65535 까지다.
    await expect(
      tools.run(job({ action: "save", rule: { ...rule, id: undefined, bindPort: 70000 } })),
    ).rejects.toMatchObject({ message: "invalid_arguments", detail: { message: expect.stringContaining("1 to 65535") } });
    expect(actions.create).not.toHaveBeenCalled();
  });

  it("저장한 비밀번호로 바로 켜지면 그 상태를 돌려준다", async () => {
    const { tools, job } = setup();
    actions.start.mockResolvedValue({ ruleId: "r1", status: "running", bindAddress: "127.0.0.1", bindPort: 15432 });
    expect(await tools.run(job({ action: "start", ruleId: "r1" }))).toEqual({
      ruleId: "r1",
      runtime: { status: "running", bindAddress: "127.0.0.1", bindPort: 15432 },
    });
  });

  it("코어가 OTP·호스트 키를 물으면 사용자를 기다린다고 알린다", async () => {
    vi.useFakeTimers();
    try {
      const { tools, job, prompts } = setup();
      let finish!: (value: unknown) => void;
      actions.start.mockReturnValue(new Promise((resolve) => (finish = resolve)));
      const j = job({ action: "start", ruleId: "r1" });
      const running = tools.run(j);
      prompts.set("r1", "keyboard_interactive");
      await vi.advanceTimersByTimeAsync(250);
      expect(j.waitingFor).toBe("keyboard_interactive");
      prompts.delete("r1");
      finish({ ruleId: "r1", status: "running", bindAddress: "127.0.0.1", bindPort: 1 });
      await running;
      expect(j.waitingFor).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("저장한 비밀번호가 없으면 창에 맡기고, 사람이 넣어 켜질 때까지 기다린다", async () => {
    const { tools, job, runtimes, startPortForward } = setup();
    actions.start.mockResolvedValue({ credentialsNeeded: { hostId: "h1", reason: "missing" } });
    const j = job({ action: "start", ruleId: "r1" });
    const running = tools.run(j);
    await vi.waitFor(() => expect(startPortForward).toHaveBeenCalledWith("r1"));
    expect(j.waitingFor).toBe("credentials_required");
    runtimes.push({ ruleId: "r1", status: "running", bindAddress: "127.0.0.1", bindPort: 15432 });
    expect(await running).toMatchObject({ runtime: { status: "running" } });
    // 창이 켜지 못했다고 알리면 그 이유로 끝난다.
    runtimes.length = 0;
    const again = job({ action: "start", ruleId: "r1" });
    const failing = tools.run(again).catch((error: unknown) => error);
    await vi.waitFor(() => expect(startPortForward).toHaveBeenCalledTimes(2));
    tools.portForwardFailed("r1", "host key was not trusted");
    expect(await failing).toMatchObject({
      message: "execution_failed",
      detail: { message: "host key was not trusted" },
    });
  });

  it("맡길 창이 없으면 사용자에게 Dolgate 에서 한 번 켜 달라고 하라고 알린다", async () => {
    const { tools, job } = setup({ window: false });
    actions.start.mockResolvedValue({ credentialsNeeded: { hostId: "h1", reason: "missing" } });
    await expect(tools.run(job({ action: "start", ruleId: "r1" }))).rejects.toMatchObject({
      message: "credentials_required",
      detail: { nextStep: expect.stringContaining("start this port forward there once") },
    });
  });

  // 화면의 저장(handleSave)과 같다 — 못 받은 채로 저장하면 다른 기기가 고친 것을 옛 내용으로 덮는다.
  it("저장하는 작업은 못 받은 것을 먼저 받고, 그사이 그만두면 저장하지 않는다. 켜고 끄기는 기다리지 않는다", async () => {
    const { tools, job } = setup();
    const ctx = (tools as unknown as { ctx: { pullFirst: () => Promise<void> } }).ctx;
    let received: () => void = () => undefined;
    const pullFirst = vi.fn(() => new Promise<void>((resolve) => (received = resolve)));
    ctx.pullFirst = pullFirst;

    const deleting = tools.run(job({ action: "delete", ruleId: "r1" }));
    await Promise.resolve();
    expect(actions.remove).not.toHaveBeenCalled();
    received();
    await deleting;
    expect(actions.remove).toHaveBeenCalledWith("r1");

    actions.remove.mockClear();
    const cancelled = job({ action: "delete", ruleId: "r1" });
    const running = tools.run(cancelled).catch((error: unknown) => error);
    cancelled.controller.abort();
    received();
    expect(await running).toMatchObject({ message: "cancelled" });
    expect(actions.remove).not.toHaveBeenCalled();

    await tools.run(job({ action: "stop", ruleId: "r1" }));
    expect(pullFirst).toHaveBeenCalledTimes(2);
  });

  it("그만두면 켜던 포워딩도 끄고 취소로 끝낸다", async () => {
    const { tools, job } = setup();
    actions.start.mockReturnValue(new Promise(() => undefined));
    actions.stop.mockResolvedValue(undefined);
    const j = job({ action: "start", ruleId: "r1" });
    const running = tools.run(j).catch((error: unknown) => error);
    j.controller.abort();
    expect(await running).toMatchObject({ message: "cancelled" });
    expect(actions.stop).toHaveBeenCalledWith("r1");
  });

  it("지우기·끄기는 저장 함수를 그대로 부르고, 없는 규칙은 목록을 보라고 한다", async () => {
    const { tools, job, emitWorkspaceChanged } = setup();
    await tools.run(job({ action: "delete", ruleId: "r1" }));
    expect(actions.remove).toHaveBeenCalledWith("r1");
    expect(emitWorkspaceChanged).toHaveBeenCalledOnce();
    await tools.run(job({ action: "stop", ruleId: "r1" }));
    expect(actions.stop).toHaveBeenCalledWith("r1");
    expect(() => tools.target("port_forward", { action: "stop", ruleId: "gone" } as Args)).toThrow(
      expect.objectContaining({ message: "not_found" }),
    );
    // 고칠 수 없는 팀 볼트의 거절은 권한 문제로 알린다.
    actions.remove.mockRejectedValueOnce(
      Object.assign(new Error("읽기 전용"), { name: "TeamVaultReadOnlyError" }),
    );
    await expect(tools.run(job({ action: "delete", ruleId: "r1" }))).rejects.toMatchObject({
      message: "permission_denied",
    });
  });

  it("무엇을 만들고 고치고 지웠는지 남긴다(호스트는 이름으로, 방식을 바꾸면 없어진 칸도)", async () => {
    const { tools, job } = setup();
    actions.update.mockImplementation(async (id, draft) => ({ ...rule, ...draft, id }));
    const changed = job({ action: "save", ruleId: "r1", rule: { targetPort: 5433 } });
    await tools.run(changed);
    expect(changed.change).toBe("update");
    expect(changed.changes).toEqual([{ field: "targetPort", before: "5432", after: "5433" }]);

    const moved = job({
      action: "save",
      ruleId: "r1",
      rule: { transport: "ecs-task", hostId: "c1", serviceName: "api", containerName: "app" },
    });
    await tools.run(moved);
    expect(moved.changes).toEqual(
      expect.arrayContaining([
        { field: "hostId", before: "web", after: "cluster" },
        { field: "transport", before: "ssh", after: "ecs-task" },
        { field: "serviceName", after: "api" },
        { field: "targetHost", before: "db.internal" },
        { field: "mode", before: "local" },
      ]),
    );

    actions.create.mockImplementation(async (draft) => ({ ...draft, id: "r2", createdAt: "x", updatedAt: "x" }));
    const created = job({
      action: "save",
      rule: { label: "api", hostId: "h1", bindPort: 18080, targetHost: "api.internal", targetPort: 8080 },
    });
    await tools.run(created);
    expect(created.change).toBe("create");
    expect(created.changes).toEqual(
      expect.arrayContaining([
        { field: "label", after: "api" },
        { field: "hostId", after: "web" },
        { field: "bindPort", after: "18080" },
        { field: "targetHost", after: "api.internal" },
      ]),
    );

    const removed = job({ action: "delete", ruleId: "r1" });
    await tools.run(removed);
    expect(removed.change).toBe("delete");
    expect(removed.changes).toEqual(
      expect.arrayContaining([
        { field: "label", before: "db" },
        { field: "hostId", before: "web" },
        { field: "targetPort", before: "5432" },
      ]),
    );
    // 켜기·끄기는 저장 데이터를 바꾸지 않는다.
    const stopped = job({ action: "stop", ruleId: "r1" });
    await tools.run(stopped);
    expect(stopped.change).toBeUndefined();
  });

  it("틀린 규칙은 어느 칸이 왜 틀렸는지 알리고, 호스트의 종류가 전송 방식에 맞는지 저장 전에 본다", async () => {
    const { tools, job } = setup();
    const refused = async (given: Record<string, unknown>, ruleId?: string) => {
      try {
        await tools.run(job({ action: "save", ruleId, rule: given }));
      } catch (error) {
        return error;
      }
      return undefined;
    };
    const good = { label: "db", hostId: "h1", bindPort: 15432, targetHost: "db.internal", targetPort: 5432 };
    for (const [given, field, message] of [
      [{ ...good, hostId: undefined }, "rule.hostId", "is required"],
      [{ ...good, label: " " }, "rule.label", "must not be empty"],
      [{ ...good, bindPort: undefined }, "rule.bindPort", "1 to 65535"],
      [{ ...good, bindPort: 0 }, "rule.bindPort", "0 picks a free port for ecs-task"],
      [{ ...good, targetHost: undefined }, "rule.targetHost", "is required for local and remote ssh rules"],
      [{ ...good, targetPort: null }, "rule.targetPort", "is required for local and remote ssh rules"],
      [{ ...good, hostId: "c1" }, "rule.transport", "ssh does not work with this host (aws-ecs). It takes ecs-task."],
      [
        { label: "x", hostId: "h1", transport: "ecs-task", bindPort: 0, serviceName: "api", containerName: "app", targetPort: 80 },
        "rule.transport",
        "ecs-task does not work with this host (ssh). It takes ssh or container.",
      ],
    ] as const)
      expect(await refused(given), field).toMatchObject({
        message: "invalid_arguments",
        detail: { field, message: expect.stringContaining(message), nextStep: expect.any(String) },
      });
    // 호스트를 바꾸지 않으면 다시 보지 않는다(지워진 호스트의 규칙도 이름은 고칠 수 있다).
    actions.update.mockImplementation(async (id, draft) => ({ ...rule, ...draft, id }));
    expect(await refused({ label: "db2" }, "r1")).toBeUndefined();
    expect(await refused({ hostId: "gone" }, "r1")).toMatchObject({ detail: { field: "rule.hostId" } });
    expect(actions.create).not.toHaveBeenCalled();
  });

  it("목록은 저장할 때와 같은 필드에 지금 상태를 붙인다", () => {
    const { tools, runtimes } = setup();
    runtimes.push({ ruleId: "r1", status: "error", message: "bind: address already in use", bindAddress: "127.0.0.1", bindPort: 15432 });
    expect(tools.read("list_port_forwards", {} as Args, "scope")).toMatchObject({
      items: [
        {
          ruleId: "r1",
          label: "db",
          hostLabel: "web",
          vaultId: "personal",
          targetHost: "db.internal",
          runtime: { status: "error", message: "bind: address already in use" },
        },
      ],
      nextCursor: null,
    });
    expect(tools.vaultOpen("personal")).toBe(true);
    expect(tools.vaultOpen("team-gone")).toBe(false);
  });
});

const saving = vi.hoisted(() => ({
  createHost: vi.fn(),
  updateHost: vi.fn(),
  removeHosts: vi.fn(),
  createGroup: vi.fn(),
  moveGroup: vi.fn(),
  renameGroup: vi.fn(),
  removeGroup: vi.fn(),
  groupVault: vi.fn(),
}));
vi.mock("../ipc/hosts-groups", () => ({ hostGroupActions: () => saving }));
const credentialRemoval = vi.hoisted(() => vi.fn());
vi.mock("../ipc/known-hosts-logs-keychain", () => ({ removeSavedCredentials: credentialRemoval }));

describe("호스트·그룹 도구", () => {
  const sshHost = {
    id: "h1",
    kind: "ssh",
    label: "web",
    groupName: "prod/web",
    tags: ["a"],
    terminalThemeId: null,
    hostname: "web.internal",
    port: 22,
    username: "deploy",
    authType: "password",
    secretRef: "secret:1",
    privateKeyPath: null,
    certificatePath: null,
    startupCommand: { type: "command", command: "cd /srv" },
    favorite: true,
    detectedOs: "linux",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const rdpHost = {
    id: "r1",
    kind: "rdp",
    label: "win",
    tags: [],
    terminalThemeId: null,
    hostname: "win.internal",
    port: 3389,
    secretRef: "secret:2",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  // db 는 web 과 같은 비밀번호(secret:1)를 쓴다.
  const dbHost = { ...sshHost, id: "h3", label: "db", groupName: null, hostname: "db.internal" };
  const credential = (secretRef: string, label: string, extra: Record<string, unknown>) => ({
    secretRef,
    label,
    hasPassword: false,
    hasPassphrase: false,
    hasManagedPrivateKey: false,
    hasCertificate: false,
    linkedHostCount: 0,
    updatedAt: "t",
    ...extra,
  });
  function hosts(options: { groups?: string[] } = {}) {
    const records: Record<string, unknown>[] = [sshHost, rdpHost, dbHost];
    const metadata: Record<string, Record<string, unknown>> = {
      "secret:1": credential("secret:1", "web password", { hasPassword: true, linkedHostCount: 2 }),
      "secret:2": credential("secret:2", "win admin", {
        kind: "rdp",
        hasPassword: true,
        username: "Administrator",
        domain: "CORP",
        linkedHostCount: 1,
      }),
      "secret:3": credential("secret:3", "deploy key", { kind: "ssh", hasManagedPrivateKey: true, hasPassphrase: true }),
      "secret:4": credential("secret:4", "vnc pass", { kind: "vnc", hasPassword: true }),
    };
    const scope = {
      id: "personal",
      groups: { list: () => [] },
      secretMetadata: {
        getBySecretRef: (ref: string) => metadata[ref] ?? null,
        list: () => Object.values(metadata),
      },
      tailnets: { list: () => [{ id: "tailnet-1" }] },
      snippets: { getById: (id: string) => (id === "s1" ? { id } : null) },
      awsProfiles: { getMetadataById: (id: string) => (id === "p1" ? { id } : null) },
    };
    const emitWorkspaceChanged = vi.fn();
    const ctx = {
      vaults: {
        getHost: (id: string) => records.find((h) => h.id === id) ?? null,
        listHosts: () => [...records],
        scopeOfHost: () => scope,
        getScope: (id: string) => (id === "personal" ? scope : null),
        listScopes: () => [scope],
        canEditVault: () => true,
      },
      teams: { list: () => [] },
      emitWorkspaceChanged,
      pullFirst: async () => undefined,
    } as unknown as MainIpcContext;
    // 화면의 삭제 함수처럼 저장소에서 뺀다(지우기 전에 본 호스트로 자격증명을 가르는지 보려고).
    saving.removeHosts.mockImplementation((ids: string[]) =>
      ids.map((id) => {
        const host = records.splice(records.findIndex((h) => h.id === id), 1)[0];
        return { host, vaultId: "personal" };
      }),
    );
    saving.groupVault.mockReturnValue({
      groups: { list: () => (options.groups ?? []).map((path) => ({ path })) },
    });
    const tools = new DataTools(ctx, {}, () => "owner");
    const job = (name: string, args: Partial<Args>) =>
      ({
        operationId: "op",
        name,
        args: { requestId: "r", ...args },
        state: "queued",
        start: Date.now(),
        controller: new AbortController(),
        caller: { program: "p", account: "a", owner: "o", valid: () => true },
        ...tools.target(name, { requestId: "r", ...args } as Args),
      }) as Job;
    return { tools, job, records, emitWorkspaceChanged };
  }
  afterEach(() => {
    for (const fn of Object.values(saving)) fn.mockReset();
    credentialRemoval.mockReset();
  });

  it("get_host 는 save_host 가 받는 모양으로 설정을 주고, 비밀값은 저장 여부만 알린다", () => {
    const { tools } = hosts();
    const view = tools.read("get_host", { hostId: "h1" } as Args, "s") as Record<string, unknown>;
    expect(view).toMatchObject({
      hostId: "h1",
      vaultId: "personal",
      vault: { kind: "personal" },
      host: { kind: "ssh", hostname: "web.internal", startupCommand: { type: "command" } },
      credentials: { credentialId: "secret:1", password: true, privateKey: false },
    });
    expect(view.host).not.toHaveProperty("secretRef");
    expect(view.host).not.toHaveProperty("favorite");
    expect(() => tools.read("get_host", { hostId: "gone" } as Args, "s")).toThrow(
      expect.objectContaining({ message: "host_unavailable" }),
    );
  });

  it("save_host 는 준 필드만 바꾸고, 자격증명은 비밀 저장소로만 보낸다", async () => {
    const { tools, job } = hosts();
    saving.updateHost.mockImplementation(async (id, draft) => ({ ...sshHost, ...draft, id }));
    const view = await tools.run(
      job("save_host", { hostId: "h1", host: { port: 2222, password: "hunter22" } }),
    );
    const [, draft, secrets] = saving.updateHost.mock.calls[0];
    expect(draft).toMatchObject({
      kind: "ssh",
      port: 2222,
      hostname: "web.internal",
      secretRef: "secret:1",
      startupCommand: { type: "command", command: "cd /srv" },
    });
    expect(draft).not.toHaveProperty("password");
    expect(secrets).toEqual({ password: "hunter22" });
    expect(JSON.stringify(view)).not.toContain("hunter22");
    // 자격증명을 주지 않으면 지금 것을 그대로 둔다.
    await tools.run(job("save_host", { hostId: "h1", host: { label: "web-2" } }));
    expect(saving.updateHost.mock.calls[1][2]).toBeUndefined();
  });

  it("save_host 는 호스트 폼과 같은 규칙으로 거절한다", async () => {
    const { tools, job } = hosts();
    const refused = (host: Record<string, unknown>, hostId?: string) =>
      tools.run(job("save_host", { hostId, host })).catch((error: unknown) => error);
    expect(await refused({ kind: "rdp" }, "h1")).toMatchObject({
      message: "invalid_arguments",
      detail: { message: expect.stringContaining("cannot change") },
    });
    expect(await refused({ port: 70000 }, "h1")).toMatchObject({ message: "invalid_arguments" });
    // 키 인증은 키가 있어야 한다(저장한 것도 없다).
    expect(await refused({ authType: "privateKey" }, "h1")).toMatchObject({
      detail: { message: expect.stringContaining("privateKey") },
    });
    // 다시 읽을 때 버려질 모양(EC2 인데 리전이 없다)은 저장하지 않는다.
    expect(await refused({ kind: "aws-ec2", label: "x", awsProfileName: "p", awsInstanceId: "i-1" })).toMatchObject({
      message: "invalid_arguments",
    });
    expect(saving.updateHost).not.toHaveBeenCalled();
    expect(saving.createHost).not.toHaveBeenCalled();
  });

  it("새 호스트는 폼의 기본값으로 만들고, RDP 비밀번호만 바꾸면 계정은 그대로 둔다", async () => {
    const { tools, job } = hosts();
    saving.createHost.mockImplementation(async (draft) => ({ ...draft, id: "new", createdAt: "x", updatedAt: "x" }));
    await tools.run(job("save_host", { host: { kind: "ssh", label: "db", hostname: "db.internal" } }));
    expect(saving.createHost).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "ssh", port: 22, username: "", authType: "password" }),
      {},
      "personal",
    );
    saving.updateHost.mockImplementation(async (id, draft) => ({ ...rdpHost, ...draft, id }));
    await tools.run(job("save_host", { hostId: "r1", host: { password: "new-pass" } }));
    expect(saving.updateHost.mock.calls[0][2]).toEqual({
      password: "new-pass",
      username: "Administrator",
      domain: "CORP",
    });
  });

  it("save_host 는 바꾼 칸을 전·후로 남기고, 비밀값은 바꿨다는 것만 남긴다", async () => {
    const { tools, job } = hosts();
    saving.updateHost.mockImplementation(async (id, draft) => ({ ...sshHost, ...draft, id }));
    const port = job("save_host", { hostId: "h1", host: { port: 2222, label: "web", password: "hunter22" } });
    await tools.run(port);
    expect(port.change).toBe("update");
    expect(port.changes).toEqual([
      { field: "port", before: "22", after: "2222" },
      { field: "password", secret: true },
    ]);
    expect(JSON.stringify(port.changes)).not.toContain("hunter22");

    // 고른 저장된 자격증명은 이름으로, 환경 변수는 이름만(값은 비밀일 수 있다).
    const key = job("save_host", {
      hostId: "h1",
      host: { authType: "privateKey", credentialId: "secret:3", env: [{ key: "TOKEN", value: "abc123" }] },
    });
    await tools.run(key);
    expect(key.changes).toEqual([
      { field: "authType", before: "password", after: "privateKey" },
      { field: "env", after: "TOKEN" },
      { field: "credential", before: "web password", after: "deploy key" },
    ]);
    expect(JSON.stringify(key.changes)).not.toContain("abc123");

    saving.createHost.mockImplementation(async (draft) => ({ ...draft, id: "new", createdAt: "x", updatedAt: "x" }));
    const created = job("save_host", { host: { label: "db", kind: "ssh", hostname: "db.internal", password: "pw" } });
    await tools.run(created);
    expect(created.change).toBe("create");
    expect(created.changes).toEqual([
      { field: "kind", after: "ssh" },
      { field: "label", after: "db" },
      { field: "hostname", after: "db.internal" },
      { field: "password", secret: true },
    ]);

    // RDP 비밀번호만 바꾸면 계정은 그대로라 남지 않는다. 계정을 바꾸면 전·후로 남는다.
    saving.updateHost.mockImplementation(async (id, draft) => ({ ...rdpHost, ...draft, id }));
    const rdp = job("save_host", { hostId: "r1", host: { password: "new-pass" } });
    await tools.run(rdp);
    expect(rdp.changes).toEqual([{ field: "password", secret: true }]);
    const account = job("save_host", { hostId: "r1", host: { username: "ops", password: "new-pass" } });
    await tools.run(account);
    expect(account.changes).toEqual([
      { field: "username", before: "Administrator", after: "ops" },
      { field: "password", secret: true },
    ]);
  });

  // 실제 에이전트(ChatGPT)가 list_hosts 의 응답을 보고 만든 입력이다. 전에는 "Cannot read properties of undefined" 로 실패했다.
  it("list_hosts 의 이름(address·group)으로 온 새 호스트를 저장한다", async () => {
    const { tools, job } = hosts();
    saving.createHost.mockImplementation(async (draft) => ({ ...draft, id: "new", createdAt: "x", updatedAt: "x" }));
    const j = job("save_host", {
      vaultId: "personal",
      host: { label: "test", group: "test", kind: "ssh", address: "192.0.2.1", port: 22, username: "test" },
    });
    expect(await tools.run(j)).toMatchObject({ host: { hostname: "192.0.2.1", groupName: "test", authType: "password" } });
    const [draft] = saving.createHost.mock.calls[0];
    expect(draft).toMatchObject({ hostname: "192.0.2.1", groupName: "test" });
    expect(draft).not.toHaveProperty("address");
    expect(draft).not.toHaveProperty("group");
    // 이름을 주지 않으면 폼처럼 주소로 짓는다(빈 이름으로 저장하지 않는다).
    await tools.run(job("save_host", { host: { kind: "ssh", hostname: "db.internal" } }));
    expect(saving.createHost.mock.calls[1][0]).toMatchObject({ label: "db.internal" });
  });

  // 에이전트는 get_host 로 받은 것에서 한 칸만 바꿔 통째로 되돌려 보내곤 한다.
  it.each([
    { kind: "ssh", hostname: "a", port: 22, username: "", authType: "agent", env: [{ key: "A", value: " 1 " }], jumpHostId: "gone", jumpHostIds: ["gone"], tailnetId: "gone", useMosh: false },
    { kind: "rdp", hostname: "a", port: 3389, certificateFingerprint: "ab", monitors: [1], drivePath: "C:\\x", colorDepth: 32 },
    { kind: "vnc", hostname: "a", port: 5900, sshTunnelHostId: "gone", viewOnly: true, imageQuality: "fast" },
    { kind: "serial", transport: "local", devicePath: "COM3", baudRate: 9600, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none", transmitLineEnding: "none", localEcho: false, localLineEditing: false },
    // AWS 프로필을 지우면 그것을 쓰던 호스트의 이름 칸이 빈다.
    { kind: "aws-ec2", awsProfileName: "", awsProfileId: "gone", awsRegion: "r", awsInstanceId: "i-1", awsSshMetadataStatus: "ready", awsSshPort: 2222 },
    { kind: "aws-ecs", awsProfileName: "", awsRegion: "r", awsEcsClusterArn: "arn", awsEcsClusterName: "c" },
    { kind: "warpgate-ssh", warpgateBaseUrl: "https://w", warpgateSshHost: "w", warpgateSshPort: 2222, warpgateTargetId: "t", warpgateTargetName: "db", warpgateUsername: "me" },
  ])("$kind: get_host 가 보여 준 것을 이름만 바꿔 되돌려 보내면 나머지 칸은 그대로 저장된다", async (fields) => {
    const { tools, job, records } = hosts();
    const record = { id: "x1", label: "old", groupName: "prod", tags: ["t"], terminalThemeId: null, favorite: true, createdAt: "x", updatedAt: "x", ...fields };
    records.push(record);
    saving.updateHost.mockImplementation(async (id, draft) => ({ ...record, ...draft, id }));
    const { host: shown } = tools.read("get_host", { hostId: "x1" } as Args, "s") as { host: Record<string, unknown> };
    const j = job("save_host", { hostId: "x1", host: { ...JSON.parse(JSON.stringify(shown)), label: "new" } });
    await tools.run(j);
    expect(saving.updateHost.mock.lastCall![1]).toEqual({ ...hostRecordToDraft(record as unknown as HostRecord), label: "new" });
    expect(j.changes).toEqual(expect.arrayContaining([{ field: "label", before: "old", after: "new" }]));
    expect(j.changes).toHaveLength(1);
  });

  it("점프 호스트를 비우면 옛 한 홉 칸도 비운다(남으면 저장소가 그 홉을 되살린다)", async () => {
    const { tools, job, records } = hosts();
    records.push({ ...sshHost, id: "h4", jumpHostId: "h3", jumpHostIds: ["h3"] });
    saving.updateHost.mockImplementation(async (id, draft) => ({ ...sshHost, ...draft, id }));
    const saved = async (given: Record<string, unknown>) => {
      await tools.run(job("save_host", { hostId: "h4", host: given }));
      return saving.updateHost.mock.lastCall![1];
    };
    expect(await saved({ jumpHostIds: [] })).toMatchObject({ jumpHostId: null, jumpHostIds: [] });
    expect(await saved({ jumpHostIds: ["h1", "h3"] })).toMatchObject({ jumpHostId: "h1", jumpHostIds: ["h1", "h3"] });
    expect(await saved({ jumpHostId: "h1" })).toMatchObject({ jumpHostId: "h1", jumpHostIds: ["h1"] });
    // 다른 칸만 고치면 그대로다.
    expect(await saved({ port: 2222 })).toMatchObject({ jumpHostId: "h3", jumpHostIds: ["h3"] });
  });

  it("없는 것을 가리키거나 함께 쓸 수 없는 칸은 저장 전에 알린다", async () => {
    const { tools, job, records } = hosts();
    records.push({ ...sshHost, id: "h4", jumpHostId: "deleted", jumpHostIds: ["deleted"], tailnetId: "gone" });
    const refused = (given: Record<string, unknown>, hostId?: string) =>
      tools.run(job("save_host", { hostId, host: given })).then(
        () => undefined,
        (error: Fault) => error.detail,
      );
    const ssh = { kind: "ssh", hostname: "a" };
    for (const [given, field] of [
      [{ ...ssh, jumpHostIds: ["web"] }, "host.jumpHostIds[0]"],
      [{ ...ssh, jumpHostIds: ["h1", "r1"] }, "host.jumpHostIds[1]"],
      [{ ...ssh, tailnetId: "work" }, "host.tailnetId"],
      [{ ...ssh, startupCommand: { type: "snippet", snippetId: "deploy" } }, "host.startupCommand.snippetId"],
      [{ ...ssh, useMosh: true, jumpHostIds: ["h1"] }, "host.useMosh"],
      [{ kind: "vnc", hostname: "a", sshTunnelHostId: "r1" }, "host.sshTunnelHostId"],
      [{ kind: "vnc", hostname: "a", sshTunnelHostId: "h1", tailnetId: "tailnet-1" }, "host.sshTunnelHostId"],
      [{ kind: "serial", label: "x" }, "host.devicePath"],
      [{ kind: "serial", label: "x", transport: "raw-tcp", host: "10.0.0.1" }, "host.port"],
      [{ kind: "serial", label: "x", devicePath: "COM3", host: "10.0.0.1" }, "host.host"],
      [
        { kind: "aws-ec2", awsProfileName: "p", awsRegion: "r", awsInstanceId: "i", awsProfileId: "nope" },
        "host.awsProfileId",
      ],
      [{ kind: "ftp", hostname: "a" }, "host.kind"],
    ] as const)
      expect(await refused(given), field).toMatchObject({ field });
    expect(saving.createHost).not.toHaveBeenCalled();
    // 자기 자신을 거칠 수 없다.
    expect(await refused({ jumpHostIds: ["h1"] }, "h1")).toMatchObject({ field: "host.jumpHostIds[0]" });
    // 전부터 있던 참조는 가리키는 것이 지워졌어도 다른 칸을 고칠 때 막지 않는다.
    saving.updateHost.mockImplementation(async (id, draft) => ({ ...sshHost, ...draft, id }));
    expect(await refused({ label: "x", jumpHostIds: ["deleted"], tailnetId: "gone" }, "h4")).toBeUndefined();
  });

  // 저장 함수는 새 비밀번호가 있을 때만 RDP·VNC 의 계정을 저장한다 — 계정만 받아 놓고 바꿨다고 답하면 안 된다.
  it("RDP·VNC 의 계정만 바꾸려 하면 비밀번호와 함께 달라고 한다", async () => {
    const { tools, job } = hosts();
    for (const args of [{ hostId: "r1", host: { username: "ops" } }, { host: { kind: "vnc", hostname: "a", domain: "CORP" } }])
      await expect(tools.run(job("save_host", args))).rejects.toMatchObject({
        message: "invalid_arguments",
        detail: { field: expect.stringMatching(/^host\.(username|domain)$/), message: expect.stringContaining("Give host.password too") },
      });
    expect(saving.updateHost).not.toHaveBeenCalled();
    expect(saving.createHost).not.toHaveBeenCalled();
  });

  it("앱의 버그로 난 내부 오류는 원문을 에이전트에게 보이지 않고, 저장이 거절한 이유는 그대로 알린다", async () => {
    const { tools, job } = hosts();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      saving.updateHost.mockRejectedValueOnce(new TypeError("Cannot read properties of undefined (reading 'trim')"));
      await expect(tools.run(job("save_host", { hostId: "h1", host: { port: 23 } }))).rejects.toMatchObject({
        message: "execution_failed",
        detail: {
          message: expect.not.stringContaining("undefined"),
          nextStep: expect.stringContaining("Do not repeat"),
        },
      });
      // 개발자가 볼 곳에는 남긴다.
      expect(String(logged.mock.calls[0])).toContain("reading 'trim'");
      saving.updateHost.mockRejectedValueOnce(new Error("다른 볼트의 점프 호스트입니다."));
      await expect(tools.run(job("save_host", { hostId: "h1", host: { port: 23 } }))).rejects.toMatchObject({
        message: "execution_failed",
        detail: { message: "다른 볼트의 점프 호스트입니다." },
      });
    } finally {
      logged.mockRestore();
    }
  });

  it("list_credentials 는 볼트마다 저장된 자격증명과, 무엇이 저장됐는지만 보인다", () => {
    const { tools } = hosts();
    const listed = tools.read("list_credentials", {} as Args, "s") as {
      items: Record<string, unknown>[];
      nextCursor: string | null;
    };
    expect(listed.items.map((row) => row.label)).toEqual([
      "deploy key",
      "vnc pass",
      "web password",
      "win admin",
    ]);
    expect(listed.items[3]).toEqual({
      credentialId: "secret:2",
      vaultId: "personal",
      label: "win admin",
      kind: "rdp",
      username: "Administrator",
      domain: "CORP",
      password: true,
      privateKey: false,
      passphrase: false,
      certificate: false,
      linkedHosts: 1,
      updatedAt: "t",
    });
    // kind 가 없는 옛 항목은 SSH 용이다.
    expect(listed.items[2]).toMatchObject({ credentialId: "secret:1", kind: "ssh", linkedHosts: 2 });
    expect(
      (tools.read("list_credentials", { search: "administrator" } as Args, "s") as { items: unknown[] }).items,
    ).toHaveLength(1);
    expect(() => tools.read("list_credentials", { vaultId: "team-gone" } as Args, "s")).toThrow(
      expect.objectContaining({ message: "not_found" }),
    );
  });

  it("save_host 는 고른 저장된 자격증명을 새로 만들지 않고 걸며, 폼과 같은 규칙으로만 고르게 한다", async () => {
    const { tools, job } = hosts();
    saving.updateHost.mockImplementation(async (id, draft) => ({ ...sshHost, ...draft, id }));
    const view = await tools.run(
      job("save_host", { hostId: "h1", host: { authType: "privateKey", credentialId: "secret:3" } }),
    );
    const [, draft, secrets] = saving.updateHost.mock.calls[0];
    expect(draft).toMatchObject({ authType: "privateKey", secretRef: "secret:3" });
    expect(draft).not.toHaveProperty("credentialId");
    // 새 값이 없으니 새 자격증명을 만들지 않는다.
    expect(secrets).toBeUndefined();
    expect(view).toMatchObject({ credentials: { credentialId: "secret:3", privateKey: true } });

    const refused = (host: Record<string, unknown>, hostId?: string) =>
      tools.run(job("save_host", { hostId, host })).catch((error: unknown) => error);
    expect(await refused({ credentialId: "secret:1", password: "pw" }, "h1")).toMatchObject({
      message: "invalid_arguments",
      detail: { message: expect.stringContaining("not both") },
    });
    // 인증 방식에 맞지 않는 것(비밀번호뿐인 것으로 키 인증), SSH 에 RDP 것, agent 인증.
    expect(await refused({ authType: "privateKey", credentialId: "secret:1" }, "h1")).toMatchObject({
      message: "invalid_arguments",
      detail: { message: expect.stringContaining("does not fit") },
    });
    expect(await refused({ credentialId: "secret:2" }, "h1")).toMatchObject({ message: "invalid_arguments" });
    expect(await refused({ authType: "agent", credentialId: "secret:3" }, "h1")).toMatchObject({
      detail: { message: expect.stringContaining("agent") },
    });
    // 이 호스트의 볼트에 없는 것.
    expect(await refused({ credentialId: "secret:elsewhere" }, "h1")).toMatchObject({ message: "not_found" });
    // RDP 에는 RDP 것만(VNC 비밀번호는 안 된다).
    expect(await refused({ credentialId: "secret:4" }, "r1")).toMatchObject({ message: "invalid_arguments" });
    expect(saving.updateHost).toHaveBeenCalledTimes(1);

    saving.createHost.mockImplementation(async (draft) => ({ ...draft, id: "new", createdAt: "x", updatedAt: "x" }));
    await tools.run(
      job("save_host", { host: { kind: "rdp", label: "win2", hostname: "win2.internal", credentialId: "secret:2" } }),
    );
    expect(saving.createHost).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "rdp", secretRef: "secret:2" }),
      {},
      "personal",
    );
  });

  it("delete_host 는 화면과 같은 함수로 지우고, 이제 아무도 안 쓰는 저장된 자격증명만 함께 지운다", async () => {
    const { tools, job, emitWorkspaceChanged } = hosts();
    credentialRemoval.mockResolvedValue(undefined);
    const result = await tools.run(job("delete_host", { hostIds: ["h1", "r1", "h1"] }));
    expect(saving.removeHosts).toHaveBeenCalledWith(["h1", "r1"]);
    // web 의 비밀번호는 db 가 아직 쓴다 — RDP 것만 지운다.
    expect(credentialRemoval).toHaveBeenCalledWith(expect.anything(), ["secret:2"]);
    expect(result).toEqual({
      deleted: [
        { hostId: "h1", label: "web", vaultId: "personal" },
        { hostId: "r1", label: "win", vaultId: "personal" },
      ],
      credentials: { deleted: 1 },
    });
    expect(emitWorkspaceChanged).toHaveBeenCalled();
  });

  it("delete_host 는 없는 호스트가 섞이거나 볼 수만 있으면 아무것도 지우지 않고, 자격증명을 못 지워도 지운 호스트는 알린다", async () => {
    const { tools, job, records } = hosts();
    expect(() => job("delete_host", { hostIds: ["h3", "gone"] })).toThrow(
      expect.objectContaining({
        message: "host_unavailable",
        detail: expect.objectContaining({ message: expect.stringContaining("gone") }),
      }),
    );
    // 요청을 받은 뒤 사라졌어도 지우기 전에 다시 본다.
    const later = job("delete_host", { hostIds: ["h3", "h1"] });
    records.splice(records.findIndex((h) => h.id === "h3"), 1);
    await expect(tools.run(later)).rejects.toMatchObject({ message: "host_unavailable" });
    expect(saving.removeHosts).not.toHaveBeenCalled();

    saving.removeHosts.mockImplementationOnce(() => {
      throw Object.assign(new Error("read only"), { name: "TeamVaultReadOnlyError" });
    });
    await expect(tools.run(job("delete_host", { hostIds: ["h1"] }))).rejects.toMatchObject({
      message: "permission_denied",
    });
    expect(credentialRemoval).not.toHaveBeenCalled();

    credentialRemoval.mockRejectedValueOnce(new Error("keychain locked"));
    expect(await tools.run(job("delete_host", { hostIds: ["h1"] }))).toMatchObject({
      deleted: [{ hostId: "h1" }],
      credentials: { failed: true, message: "keychain locked" },
    });
  });

  it("delete_group 은 기본으로 안의 것을 위로 올리고, delete-subtree 면 그 호스트들이 쓰던 자격증명도 정리한다", async () => {
    const { tools, job, records } = hosts();
    credentialRemoval.mockResolvedValue(undefined);
    saving.removeGroup.mockReturnValueOnce({ removedGroupIds: ["g"], removedHostIds: [], removedWorkspaceIds: [] });
    expect(await tools.run(job("delete_group", { path: "prod/web" }))).toEqual({
      vaultId: "personal",
      path: "prod/web",
      mode: "reparent-descendants",
      deletedGroups: 1,
      deletedHosts: 0,
      deletedSavedWorkspaces: 0,
      credentials: { deleted: 0 },
    });
    expect(saving.removeGroup).toHaveBeenCalledWith("prod/web", "reparent-descendants", "personal");
    expect(credentialRemoval).not.toHaveBeenCalled();

    saving.removeGroup.mockImplementationOnce(() => {
      records.splice(records.findIndex((h) => h.id === "r1"), 1);
      return { removedGroupIds: ["g"], removedHostIds: ["r1"], removedWorkspaceIds: ["w"] };
    });
    expect(await tools.run(job("delete_group", { path: "win", mode: "delete-subtree" }))).toMatchObject({
      mode: "delete-subtree",
      deletedHosts: 1,
      deletedSavedWorkspaces: 1,
      credentials: { deleted: 1 },
    });
    expect(credentialRemoval).toHaveBeenCalledWith(expect.anything(), ["secret:2"]);

    saving.removeGroup.mockImplementationOnce(() => {
      throw new Error("Group not found");
    });
    await expect(tools.run(job("delete_group", { path: "nope" }))).rejects.toMatchObject({
      message: "not_found",
    });
  });

  it("호스트·그룹을 지우면 무엇을 지웠는지(함께 지운 자격증명까지) 남긴다", async () => {
    const { tools, job, records } = hosts();
    credentialRemoval.mockResolvedValue(undefined);
    const removed = job("delete_host", { hostIds: ["h1", "r1"] });
    await tools.run(removed);
    expect(removed.change).toBe("delete");
    expect(removed.changes).toEqual([
      { field: "hosts", before: "web, win" },
      { field: "credentials", before: "win admin" },
    ]);

    saving.removeGroup.mockReturnValueOnce({ removedGroupIds: ["g"], removedHostIds: [], removedWorkspaceIds: [] });
    const group = job("delete_group", { path: "prod/web" });
    await tools.run(group);
    expect(group.changes).toEqual([{ field: "path", before: "prod/web" }]);

    records.push({ ...dbHost, id: "h4", label: "cache", secretRef: "secret:9" });
    saving.removeGroup.mockImplementationOnce(() => {
      records.splice(records.findIndex((h) => h.id === "h4"), 1);
      return { removedGroupIds: ["g"], removedHostIds: ["h4"], removedWorkspaceIds: [] };
    });
    const subtree = job("delete_group", { path: "cache", mode: "delete-subtree" });
    await tools.run(subtree);
    expect(subtree.changes).toEqual([
      { field: "path", before: "cache" },
      { field: "hosts", before: "cache" },
    ]);
  });

  it("그룹은 새로 만든 경로, 옮긴 전·후를 남기고 이미 있으면 남기지 않는다", async () => {
    const { tools, job } = hosts({ groups: ["prod"] });
    const created = job("save_group", { newPath: "prod/db/primary" });
    await tools.run(created);
    expect(created.change).toBe("create");
    expect(created.changes).toEqual([{ field: "groups", after: "prod/db, prod/db/primary" }]);

    const existing = job("save_group", { newPath: "prod" });
    await tools.run(existing);
    expect(existing.change).toBeUndefined();

    saving.moveGroup.mockResolvedValue({ nextPath: "stage/web" });
    saving.renameGroup.mockResolvedValue({ nextPath: "stage/api" });
    const moved = job("save_group", { path: "prod/web", newPath: "stage/api" });
    await tools.run(moved);
    expect(moved.change).toBe("update");
    expect(moved.changes).toEqual([
      { field: "path", before: "prod/web", after: "stage/api" },
      { field: "groups", after: "stage" },
    ]);
  });

  it("그룹을 옮길 수 없는 이유를 알린다(없는 그룹, 이미 있는 경로, 자기 안)", async () => {
    const { tools, job } = hosts({ groups: ["prod", "prod/web", "dev"] });
    const refused = (args: Partial<Args>) => tools.run(job("save_group", args)).catch((error: unknown) => error);
    saving.renameGroup.mockRejectedValueOnce(new Error("Group not found"));
    expect(await refused({ path: "gone", newPath: "gone2" })).toMatchObject({
      message: "not_found",
      detail: { nextStep: expect.stringContaining("list_groups") },
    });
    saving.renameGroup.mockRejectedValueOnce(new Error("Group already exists"));
    expect(await refused({ path: "dev", newPath: "prod" })).toMatchObject({
      message: "invalid_arguments",
      detail: { field: "newPath", message: expect.stringContaining("already a group") },
    });
    // 자기 안으로 옮기는 것은 위 그룹을 만들기 전에 거절한다.
    expect(await refused({ path: "prod", newPath: "prod/new/prod" })).toMatchObject({
      message: "invalid_arguments",
      detail: { field: "newPath", message: expect.stringContaining("inside the group") },
    });
    expect(saving.createGroup).not.toHaveBeenCalled();
    expect(saving.moveGroup).not.toHaveBeenCalled();
    expect(await refused({ newPath: " / " })).toMatchObject({ detail: { field: "newPath" } });
  });

  it("그룹은 호스트가 쓰는 경로까지 보이고, 없는 위 그룹부터 만들며, 옮기고 이름을 바꾼다", async () => {
    const { tools, job } = hosts({ groups: ["prod"] });
    expect(tools.read("list_groups", {} as Args, "s")).toEqual({
      groups: [
        { vaultId: "personal", path: "prod", hosts: 0 },
        { vaultId: "personal", path: "prod/web", hosts: 1 },
      ],
    });
    await tools.run(job("save_group", { newPath: "prod/db/primary" }));
    expect(saving.createGroup.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["db", "prod"],
      ["primary", "prod/db"],
    ]);
    saving.moveGroup.mockResolvedValue({ nextPath: "stage/web" });
    saving.renameGroup.mockResolvedValue({ nextPath: "stage/api" });
    expect(
      await tools.run(job("save_group", { path: "prod/web", newPath: "stage/api" })),
    ).toEqual({ vaultId: "personal", path: "stage/api" });
    expect(saving.moveGroup).toHaveBeenCalledWith("prod/web", "stage", "personal");
    expect(saving.renameGroup).toHaveBeenCalledWith("stage/web", "api", "personal");
  });
});

const snippetSaving = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("../ipc/snippets", () => ({ snippetActions: () => snippetSaving }));

describe("스니펫 도구", () => {
  const deploy = {
    id: "s1",
    label: "deploy",
    command: "cd {{dir}} && make deploy",
    keyword: "dep",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  function snippets() {
    const records = [deploy];
    const scope = {
      id: "personal",
      snippets: { getById: (id: string) => records.find((r) => r.id === id) ?? null },
    };
    const emitWorkspaceChanged = vi.fn();
    const ctx = {
      vaults: {
        listSnippets: () => records,
        scopeOfSnippet: () => scope,
        getScope: (id: string) => (id === "personal" ? scope : null),
      },
      emitWorkspaceChanged,
      pullFirst: async () => undefined,
    } as unknown as MainIpcContext;
    const tools = new DataTools(ctx, {}, () => "owner");
    const job = (args: Partial<Args>) =>
      ({
        operationId: "op",
        name: "snippet",
        args: { requestId: "r", ...args },
        state: "queued",
        start: Date.now(),
        controller: new AbortController(),
        caller: { program: "p", account: "a", owner: "o", valid: () => true },
        ...tools.target("snippet", { requestId: "r", ...args } as Args),
      }) as Job;
    return { tools, job, emitWorkspaceChanged };
  }
  afterEach(() => {
    for (const fn of Object.values(snippetSaving)) fn.mockReset();
  });

  it("목록은 저장할 때와 같은 필드를 주고 명령·키워드로도 찾는다", () => {
    const { tools } = snippets();
    expect(tools.read("list_snippets", { search: "make" } as Args, "s")).toMatchObject({
      items: [{ snippetId: "s1", vaultId: "personal", label: "deploy", keyword: "dep" }],
    });
    expect(tools.read("list_snippets", { search: "nothing" } as Args, "s")).toMatchObject({ items: [] });
  });

  it("준 필드만 바꾸고, 지우기와 함께 열린 창이 다시 읽게 한다", async () => {
    const { tools, job, emitWorkspaceChanged } = snippets();
    snippetSaving.update.mockImplementation(async (id, draft) => ({ ...deploy, ...draft, id }));
    expect(
      await tools.run(job({ action: "save", snippetId: "s1", snippet: { command: "make all" } })),
    ).toMatchObject({ snippetId: "s1", label: "deploy", command: "make all", keyword: "dep" });
    expect(snippetSaving.update).toHaveBeenCalledWith("s1", { label: "deploy", command: "make all", keyword: "dep" });
    snippetSaving.create.mockImplementation(async (draft) => ({ ...draft, id: "s2", createdAt: "x", updatedAt: "x" }));
    await tools.run(job({ action: "save", snippet: { label: " uptime ", command: "uptime" } }));
    expect(snippetSaving.create).toHaveBeenCalledWith({ label: "uptime", command: "uptime", keyword: null }, "personal");
    await tools.run(job({ action: "delete", snippetId: "s1" }));
    expect(snippetSaving.remove).toHaveBeenCalledWith("s1");
    expect(emitWorkspaceChanged).toHaveBeenCalledTimes(3);
    await expect(tools.run(job({ action: "save", snippet: { label: "x", command: " " } }))).rejects.toMatchObject({
      message: "invalid_arguments",
    });
    expect(() => tools.target("snippet", { action: "delete", snippetId: "gone" } as Args)).toThrow(
      expect.objectContaining({ message: "not_found" }),
    );
  });

  it("무엇을 만들고 고치고 지웠는지 남긴다", async () => {
    const { tools, job } = snippets();
    snippetSaving.update.mockImplementation(async (id, draft) => ({ ...deploy, ...draft, id }));
    const changed = job({ action: "save", snippetId: "s1", snippet: { command: "make all" } });
    await tools.run(changed);
    expect(changed.change).toBe("update");
    expect(changed.changes).toEqual([{ field: "command", before: "cd {{dir}} && make deploy", after: "make all" }]);

    snippetSaving.create.mockImplementation(async (draft) => ({ ...draft, id: "s2", createdAt: "x", updatedAt: "x" }));
    const created = job({ action: "save", snippet: { label: "uptime", command: "uptime" } });
    await tools.run(created);
    expect(created.change).toBe("create");
    expect(created.changes).toEqual([
      { field: "label", after: "uptime" },
      { field: "command", after: "uptime" },
    ]);

    const removed = job({ action: "delete", snippetId: "s1" });
    await tools.run(removed);
    expect(removed.change).toBe("delete");
    expect(removed.changes).toEqual([
      { field: "label", before: "deploy" },
      { field: "command", before: "cd {{dir}} && make deploy" },
      { field: "keyword", before: "dep" },
    ]);
  });
});
