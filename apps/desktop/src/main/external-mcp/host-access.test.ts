// MCP 호스트 권한을 도구에 거는 것 — 막음은 에이전트에게 없는 것처럼, 매번 확인은 연결할 때마다 사람에게 묻고, 규칙이 걸린
// 호스트·그룹은 에이전트가 고치거나 옮기거나 지우지 못한다.

import { describe, expect, it, vi } from "vitest";
import { mcpHostRuleId, type McpHostAccess, type McpHostRuleRecord } from "@shared";
import type { MainIpcContext } from "../ipc/context";
import { DesktopBackend } from "./backend";
import type { ConnectConfirmAnswer, ConnectConfirmRequest } from "./host-access";
import { Fault, type Args, type Job } from "./operations";

vi.mock("electron", () => ({ ipcMain: {} }));

const forwards = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("../ipc/port-forwards-dns", () => ({ portForwardActions: () => forwards }));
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

const at = "2026-12-01T00:00:00.000Z";
const ssh = (id: string, groupName: string | null) => ({
  id,
  kind: "ssh",
  label: id,
  hostname: `${id}.internal`,
  port: 22,
  username: "me",
  authType: "password",
  secretRef: null,
  privateKeyPath: null,
  groupName,
  tags: [],
  terminalThemeId: null,
  createdAt: at,
  updatedAt: at,
});
// prod(막음) 안에 prod-db(호스트 규칙: 매번 확인)와 prod-web(물려받아 막음), stage(매번 확인) 안에 stage-api,
// dev 안에 dev-box, 그룹 없는 loose.
const hosts = [
  ssh("prod-web", "prod"),
  ssh("prod-db", "prod"),
  ssh("stage-api", "stage"),
  ssh("dev-box", "dev"),
  ssh("loose", null),
];
const groups = [
  { id: "g-prod", name: "prod", path: "prod", parentPath: null, createdAt: at, updatedAt: at },
  { id: "g-stage", name: "stage", path: "stage", parentPath: null, createdAt: at, updatedAt: at },
  { id: "g-dev", name: "dev", path: "dev", parentPath: null, createdAt: at, updatedAt: at },
];
const rule = (target: "host" | "group", targetId: string, access: McpHostAccess): McpHostRuleRecord => ({
  id: mcpHostRuleId(target, targetId),
  target,
  targetId,
  access,
  updatedAt: at,
});
const defaultRules = [
  rule("group", "g-prod", "block"),
  rule("host", "prod-db", "ask"),
  rule("group", "g-stage", "ask"),
];

function setup(options: { rules?: McpHostRuleRecord[]; confirm?: ConnectConfirmAnswer | "manual" } = {}) {
  const rules = options.rules ?? defaultRules;
  const listeners = new Set<(event: { type: string; requestId: string; sessionId: string }) => boolean | void>();
  const status = new Map<string, string>();
  let sessions = 0;
  const core = {
    mcpSessionListeners: listeners,
    getSessionTransport: () => "ssh",
    sessionStatus: (id: string) => status.get(id),
    disconnect: vi.fn((id: string) => status.delete(id)),
    runCommand: vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "", truncated: false })),
    listPortForwardRuntimes: () => [] as unknown[],
  };
  const pending: Array<{ request: ConnectConfirmRequest; answer: (value: ConnectConfirmAnswer) => void }> = [];
  const windows = {
    openConnection: vi.fn((request: { requestId: string; hostId: string }) => {
      queueMicrotask(() => {
        const sessionId = "session-" + ++sessions;
        status.set(sessionId, "connected");
        for (const listener of [...listeners])
          listener({ type: "connected", requestId: request.requestId, sessionId });
      });
    }),
    cancelConnection: vi.fn(),
    askSudo: vi.fn(async () => null),
    startPortForward: vi.fn(() => true),
    confirmConnection: vi.fn(
      (request: ConnectConfirmRequest, _signal: AbortSignal) =>
        new Promise<ConnectConfirmAnswer>((resolve) => {
          if (options.confirm && options.confirm !== "manual") resolve(options.confirm);
          else pending.push({ request, answer: resolve });
        }),
    ),
  };
  const scope = {
    id: "personal",
    groups: { list: () => groups },
    secretMetadata: { getBySecretRef: () => null, list: () => [] },
  };
  const forwardRules = [
    { id: "fw-prod", label: "prod db", hostId: "prod-web", transport: "ssh", mode: "local", bindAddress: "127.0.0.1", bindPort: 1, targetHost: "x", targetPort: 1, createdAt: at, updatedAt: at },
    { id: "fw-stage", label: "stage api", hostId: "stage-api", transport: "ssh", mode: "local", bindAddress: "127.0.0.1", bindPort: 2, targetHost: "x", targetPort: 2, createdAt: at, updatedAt: at },
  ];
  saving.groupVault.mockReturnValue({ groups: { list: () => groups } });
  const ctx = {
    coreManager: core,
    activityLogs: { append: vi.fn() },
    settings: { get: () => ({ serverUrl: "local" }) },
    teams: { list: () => [] },
    vaults: {
      getHost: (id: string) => hosts.find((h) => h.id === id) ?? null,
      getHostInSameVault: (_anchor: string, id: string) => hosts.find((h) => h.id === id) ?? null,
      listHosts: () => [...hosts],
      scopeOfHost: () => scope,
      getScope: (id: string) => (id === "personal" ? scope : null),
      listScopes: () => [scope],
      canEditVault: () => true,
      getPortForward: (id: string) => forwardRules.find((r) => r.id === id) ?? null,
      scopeOfPortForward: () => scope,
    },
    listPortForwardSnapshot: () => ({ rules: forwardRules, runtimes: [] }),
    mcpHostRules: { list: () => rules },
    resolveTailnetRoute: () => ({}),
    stopAwsSftpTunnelForEndpoint: async () => {},
    emitWorkspaceChanged: vi.fn(),
  } as unknown as MainIpcContext;
  const backend = new DesktopBackend(ctx, windows as never);
  let n = 0;
  const job = (name: string, args: Partial<Args>) => {
    const full = { requestId: "r" + ++n, ...args } as Args;
    return {
      ...(backend.target(name, full) ?? backend.describe(full.hostId)),
      start: Date.now(),
      operationId: "op" + n,
      name,
      state: "queued",
      args: full,
      controller: new AbortController(),
      caller: { program: "2DC432GLL2/codex", account: "a", owner: "o", valid: () => true },
    } as Job;
  };
  const reason = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return error instanceof Fault ? error.message : String(error);
    }
    return null;
  };
  return { backend, windows, core, pending, job, reason, forwards };
}

describe("목록과 거절", () => {
  it("list_hosts 는 막은 호스트를 빼고, 매번 확인 호스트에 표시를 단다 — 막은 그룹 안이라도 따로 정한 것은 보인다", () => {
    const { backend } = setup();
    const rows = (backend.read("list_hosts", {} as Args, "acct") as { items: Array<Record<string, unknown>> })
      .items;
    expect(rows.map((row) => row.hostId).sort()).toEqual(["dev-box", "loose", "prod-db", "stage-api"]);
    expect(rows.find((row) => row.hostId === "prod-db")?.access).toBe("ask");
    expect(rows.find((row) => row.hostId === "stage-api")?.access).toBe("ask");
    expect(rows.find((row) => row.hostId === "dev-box")).not.toHaveProperty("access");
  });

  it("막은 호스트의 명령·파일 작업은 작업을 만들기 전에 거절하고, 규칙이 없으면 아무것도 막지 않는다", () => {
    const { backend, reason } = setup();
    expect(reason(() => backend.admit("run_command", { hostId: "prod-web" } as Args))).toBe("host_blocked");
    expect(reason(() => backend.admit("list_files", { hostId: "prod-web" } as Args))).toBe("host_blocked");
    expect(reason(() => backend.admit("run_command", { hostId: "prod-db" } as Args))).toBeNull();
    expect(reason(() => backend.admit("run_command", { hostId: "dev-box" } as Args))).toBeNull();
    const open = setup({ rules: [] });
    expect(open.reason(() => open.backend.admit("run_command", { hostId: "prod-web" } as Args))).toBeNull();
  });

  it("get_host 는 막은 호스트를 거절하고, 매번 확인 호스트에는 그렇다고 알린다", () => {
    const { backend } = setup();
    expect(() => backend.read("get_host", { hostId: "prod-web" } as Args, "acct")).toThrow("host_blocked");
    expect(backend.read("get_host", { hostId: "stage-api" } as Args, "acct")).toMatchObject({
      hostId: "stage-api",
      access: "ask",
    });
    expect(backend.read("get_host", { hostId: "dev-box" } as Args, "acct")).not.toHaveProperty("access");
  });

  it("list_groups 는 막은 그룹을 빼되, 안에 따로 허용한 호스트가 있으면 그 경로는 보인다", () => {
    const blockedOnly = setup({ rules: [rule("group", "g-prod", "block")] });
    const paths = (r: { groups: Array<{ path: string }> }) => r.groups.map((g) => g.path);
    expect(paths(blockedOnly.backend.read("list_groups", {} as Args, "acct") as never)).toEqual(["dev", "stage"]);
    const { backend } = setup();
    const listed = backend.read("list_groups", {} as Args, "acct") as {
      groups: Array<{ path: string; hosts: number; access?: string }>;
    };
    // prod 는 막았지만 prod-db 를 따로 매번 확인으로 정했다 — 경로는 보이고, 보이는 호스트만 센다.
    expect(listed.groups.find((g) => g.path === "prod")).toMatchObject({ hosts: 1 });
    expect(listed.groups.find((g) => g.path === "stage")).toMatchObject({ access: "ask" });
  });

  it("list_port_forwards 는 막은 호스트의 포트포워딩을 빼고, 막은 호스트로 거르면 거절한다", () => {
    const { backend } = setup();
    const listed = backend.read("list_port_forwards", {} as Args, "acct") as { items: Array<{ ruleId: string }> };
    expect(listed.items.map((item) => item.ruleId)).toEqual(["fw-stage"]);
    expect(() => backend.read("list_port_forwards", { hostId: "prod-web" } as Args, "acct")).toThrow(
      "host_blocked",
    );
  });

  it("규칙이 걸린 호스트·그룹은 에이전트가 고치거나 옮기거나 지우지 못한다 — 확인을 피하는 길을 막는다", () => {
    const { backend, reason } = setup();
    const admit = (name: string, args: Record<string, unknown>) =>
      reason(() => backend.admit(name, args as unknown as Args));
    expect(admit("save_host", { hostId: "stage-api", host: { label: "x" } })).toBe("host_restricted");
    expect(admit("save_host", { hostId: "prod-web", host: { label: "x" } })).toBe("host_blocked");
    // 허용 호스트를 매번 확인 그룹으로 옮기는 것(더 엄해짐)은 된다. 막은 그룹에는 넣지 못한다(보이지 않는 그룹).
    expect(admit("save_host", { hostId: "dev-box", host: { groupName: "stage" } })).toBeNull();
    expect(admit("save_host", { host: { kind: "ssh", groupName: "prod" } })).toBe("host_blocked");
    expect(admit("save_host", { host: { kind: "ssh", groupName: "dev" } })).toBeNull();
    // list_hosts 의 이름(group)으로 줘도 막은 그룹에는 넣지 못한다. 둘 다 오면 둘 다 본다.
    expect(admit("save_host", { host: { kind: "ssh", group: "prod" } })).toBe("host_blocked");
    expect(admit("save_host", { hostId: "dev-box", host: { group: "prod" } })).toBe("host_blocked");
    expect(admit("save_host", { host: { kind: "ssh", groupName: "dev", group: "prod" } })).toBe("host_blocked");
    expect(admit("delete_host", { hostIds: ["dev-box", "stage-api"] })).toBe("host_restricted");
    expect(admit("delete_host", { hostIds: ["dev-box"] })).toBeNull();
    expect(admit("save_group", { path: "stage", newPath: "elsewhere" })).toBe("host_restricted");
    expect(admit("save_group", { newPath: "prod/new" })).toBe("host_blocked");
    expect(admit("save_group", { newPath: "dev/new" })).toBeNull();
    expect(admit("delete_group", { path: "stage" })).toBe("host_restricted");
    expect(admit("delete_group", { path: "dev" })).toBeNull();
    expect(admit("port_forward", { action: "start", ruleId: "fw-prod" })).toBe("host_blocked");
    expect(admit("port_forward", { action: "save", rule: { hostId: "prod-web" } })).toBe("host_blocked");
    expect(admit("port_forward", { action: "start", ruleId: "fw-stage" })).toBeNull();
  });

  it("허용인 그룹이라도 안에 규칙이 걸린 호스트가 있으면 지우지 못한다", () => {
    const { backend, reason } = setup({ rules: [rule("host", "dev-box", "ask")] });
    expect(reason(() => backend.admit("delete_group", { path: "dev" } as unknown as Args))).toBe(
      "host_restricted",
    );
  });
});

describe("매번 확인", () => {
  it("연결하기 전에 한 번 묻고, 그동안 에이전트에게는 사용자를 기다린다고 알리며, 허용하면 그 연결을 같이 쓴다", async () => {
    const { backend, windows, core, pending, job } = setup({ confirm: "manual" });
    const first = job("run_command", { hostId: "stage-api", command: "id" });
    const second = job("run_command", { hostId: "stage-api", command: "uptime" });
    const running = [backend.run(first), backend.run(second)];
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0]!.request).toEqual({
      hostId: "stage-api",
      host: "stage-api",
      program: "2DC432GLL2/codex",
    });
    expect(backend.waiting(first)).toBe("connect_confirm");
    expect(backend.waitingStep("connect_confirm")).toMatch(/allow it there/);
    expect(windows.openConnection).not.toHaveBeenCalled();
    pending[0]!.answer("allow");
    await Promise.all(running);
    expect(windows.confirmConnection).toHaveBeenCalledTimes(1);
    expect(windows.openConnection).toHaveBeenCalledTimes(1);
    expect(core.runCommand).toHaveBeenCalledTimes(2);
    // 붙은 연결은 끊길 때까지 다시 묻지 않는다.
    await backend.run(job("run_command", { hostId: "stage-api", command: "id" }));
    expect(windows.confirmConnection).toHaveBeenCalledTimes(1);
  });

  it("거부하거나 답이 없으면 연결하지 않고 connection_denied 로 끝내며, 다음 요청은 다시 묻는다", async () => {
    for (const answer of ["deny", "timeout"] as const) {
      const { backend, windows, job } = setup({ confirm: answer });
      await expect(backend.run(job("run_command", { hostId: "stage-api", command: "id" }))).rejects.toMatchObject({
        message: "connection_denied",
        detail: { source: "connection" },
      });
      expect(windows.openConnection).not.toHaveBeenCalled();
      await expect(backend.run(job("run_command", { hostId: "stage-api", command: "id" }))).rejects.toThrow(
        "connection_denied",
      );
      expect(windows.confirmConnection).toHaveBeenCalledTimes(2);
    }
  });

  it("허용 호스트는 묻지 않고 바로 연결한다", async () => {
    const { backend, windows, job } = setup({ confirm: "manual" });
    await backend.run(job("run_command", { hostId: "dev-box", command: "id" }));
    expect(windows.confirmConnection).not.toHaveBeenCalled();
    expect(windows.openConnection).toHaveBeenCalledTimes(1);
  });

  it("매번 확인 호스트의 포트포워딩도 켜기 전에 묻는다", async () => {
    const denied = setup({ confirm: "deny" });
    await expect(
      denied.backend.run({ ...denied.job("port_forward", { action: "start", ruleId: "fw-stage" }), data: true }),
    ).rejects.toThrow("connection_denied");
    expect(denied.forwards.start).not.toHaveBeenCalled();
    const allowed = setup({ confirm: "allow" });
    allowed.forwards.start.mockResolvedValue({ ruleId: "fw-stage", status: "running" });
    await expect(
      allowed.backend.run({ ...allowed.job("port_forward", { action: "start", ruleId: "fw-stage" }), data: true }),
    ).resolves.toMatchObject({ ruleId: "fw-stage" });
    expect(allowed.windows.confirmConnection).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "stage-api", host: "stage-api" }),
      expect.any(AbortSignal),
    );
  });
});
