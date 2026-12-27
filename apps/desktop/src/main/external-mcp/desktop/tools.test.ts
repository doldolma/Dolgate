// 도구를 에이전트가 부르는 그대로(작업 저장소 → 백엔드 → 도구) 돌려 본다. 원격 화면만 가짜다.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpHostRuleId, type McpHostAccess } from "@shared";
import type { MainIpcContext } from "../../ipc/context";
import { DesktopBackend, type McpWindows } from "../backend";
import type { ConnectConfirmAnswer } from "../host-access";
import { hash, Operations, type Args, type Caller } from "../operations";
import { DesktopControl } from "./control";
import { FakeRemote } from "./fake-remote";

vi.mock("electron", () => ({ ipcMain: {} }));

const at = "2026-12-27T00:00:00.000Z";
const host = (id: string, kind: string, extra = {}) => ({
  id, kind, label: `my ${id}`, hostname: `${id}.internal`, port: kind === "ssh" ? 22 : 3389, username: "me", authType: "password",
  secretRef: null, groupName: null, tags: [], createdAt: at, updatedAt: at, ...extra,
});

let dir: string;
let vnc: FakeRemote;
let rdp: FakeRemote;
let control: DesktopControl;
let backend: DesktopBackend;
let operations: Operations;
let hosts: Array<Record<string, any>>;
let rules: Array<{ hostId: string; access: McpHostAccess }>;
let answers: ConnectConfirmAnswer[];
let logged: any[];
const windows = {
  openConnection: vi.fn<McpWindows["openConnection"]>(),
  cancelConnection: vi.fn<McpWindows["cancelConnection"]>(),
  closeDesktop: vi.fn<NonNullable<McpWindows["closeDesktop"]>>(),
  confirmConnection: vi.fn(async () => answers.shift() ?? "deny"),
  askSudo: vi.fn(),
  startPortForward: vi.fn(),
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dolgate-desktop-tools-"));
  vnc = new FakeRemote("vnc");
  vnc.sessions = new Map([["vnc-1", "v"]]);
  rdp = new FakeRemote("rdp");
  rdp.sessions = new Map();
  control = new DesktopControl({ rdp, vnc });
  hosts = [host("v", "vnc"), host("w", "rdp"), host("s", "ssh")];
  rules = [];
  answers = [];
  logged = [];
  const scope = { id: "personal", groups: { list: () => [] } };
  const ctx = {
    settings: { get: () => ({ serverUrl: "https://sync.example.test" }) },
    authService: { getState: () => ({ session: { user: { id: "u" } } }) },
    vaults: {
      getHost: (id: string) => hosts.find((item) => item.id === id) ?? null,
      listHosts: () => hosts,
      scopeOfHost: () => scope,
      getScope: () => scope,
      listScopes: () => [scope],
    },
    mcpHostRules: {
      list: () =>
        rules.map(({ hostId, access }) => ({ id: mcpHostRuleId("host", hostId), target: "host", targetId: hostId, access, updatedAt: at })),
    },
    activityLogs: { append: vi.fn(), upsertAppend: (record: unknown) => void logged.push(record) },
  } as unknown as MainIpcContext;
  backend = new DesktopBackend(ctx, windows as unknown as McpWindows, {
    adapters: { rdp, vnc },
    control,
    toJpeg: (png) => png,
  });
  operations = new Operations(path.join(dir, "mcp-requests.json"), backend);
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

const caller = (owner = "chat-1"): Caller => ({ account: "a", program: "claude", owner, valid: () => true });
const conversation = (owner = "chat-1") => hash("a", "claude", owner);

async function run<T>(promise: Promise<T>) {
  let out: { value?: T; error?: any } | undefined;
  promise.then((value) => (out = { value }), (error) => (out = { error }));
  for (let step = 0; !out && step < 400_000; step++) await vi.advanceTimersByTimeAsync(1);
  if (!out) throw new Error("끝나지 않았다");
  if (out.error) return { reason: out.error.message, ...out.error.detail } as T;
  return out.value as T;
}
let requests = 0;
const start = (name: string, args: Partial<Args> & Record<string, unknown> = {}, owner?: string) =>
  operations.call(
    caller(owner),
    name,
    (args.operationId ? args : { requestId: `r${++requests}`, ...args }) as Args,
  );
const call = (...args: Parameters<typeof start>) => run(start(...args)) as Promise<any>;
const read = (name: string, args = {}, owner?: string): any => backend.read(name, args as Args, conversation(owner));
const connect = async (hostId = "v", owner?: string) => (await call("desktop_connect", { hostId }, owner)).sessionId as string;

describe("연결", () => {
  it("사용자가 열어 둔 탭이 있으면 그 탭을 같이 쓰고 첫 화면을 준다", async () => {
    const reply = await call("desktop_connect", { hostId: "v" });
    expect(reply).toMatchObject({
      state: "succeeded", hostId: "v", label: "my v", kind: "vnc", openedBy: "user", canAct: true, screen: "full",
      desktop: { width: 1280, height: 800 }, image: { frameId: "f1" }, picture: { mimeType: "image/png" },
    });
    expect(reply.sessionId).toMatch(/^[a-z2-9]{4}$/);
    // 요청 번호는 브리지가 붙인 것이라 알리지 않는다.
    expect(reply.requestId).toBeUndefined();
    expect(windows.openConnection).not.toHaveBeenCalled();
    expect(await connect()).toBe(reply.sessionId);
  });

  it("없으면 창에 부탁해 열고, 관리자가 붙었다고 알리면 이어 간다", async () => {
    const pending = start("desktop_connect", { hostId: "w" });
    await vi.advanceTimersByTimeAsync(5);
    const [{ requestId, hostId }] = windows.openConnection.mock.lastCall!;
    expect(hostId).toBe("w");
    backend.noteConnectionState(requestId, "certificate");
    // 사람을 기다리면 바로 답해서 에이전트가 사용자에게 알리게 한다.
    expect(await run(pending)).toMatchObject({ state: "waiting_auth", reason: "certificate", nextStep: expect.stringContaining("certificate") });
    backend.noteConnectionState(requestId, null);
    const again = start("get_operation", { operationId: [...operations.jobs.keys()][0]});
    rdp.open("rdp-1", "w");
    control.openedByAgent("rdp-1");
    expect(await run(again)).toMatchObject({ state: "succeeded", kind: "rdp", openedBy: "agent", image: { frameId: "f1" } });
  });

  it("새로 연 윈도우는 띄엄띄엄 오는 첫 그림이 다 올 때까지 본다", async () => {
    const pending = start("desktop_connect", { hostId: "w" });
    await vi.advanceTimersByTimeAsync(5);
    rdp.painted = false;
    rdp.open("rdp-1", "w");
    // 검은 화면이 2초, 그 뒤 그림이 0.6초마다 세 조각.
    for (const ms of [2000, 2600, 3200])
      setTimeout(() => {
        rdp.painted = true;
        rdp.paint();
      }, ms);
    const began = performance.now();
    expect(await run(pending)).toMatchObject({ state: "succeeded", screen: "full" });
    expect(performance.now() - began).toBeGreaterThan(4100);
    // 이미 열려 있던 화면이면 바로 준다.
    const again = performance.now();
    await call("desktop_connect", { hostId: "w" }, "chat-2");
    expect(performance.now() - again).toBeLessThan(400);
  });

  it("같은 호스트를 여럿이 기다리면 한 번만 열고, 모두 그만둬야 거둔다", async () => {
    const [first, second] = [start("desktop_connect", { hostId: "w" }), start("desktop_connect", { hostId: "w" }, "chat-2")];
    await vi.advanceTimersByTimeAsync(5);
    expect(windows.openConnection).toHaveBeenCalledOnce();
    const [one, two] = [...operations.jobs.values()];
    operations.cancel(one);
    expect(await run(first)).toMatchObject({ state: "cancelled" });
    expect(windows.cancelConnection).not.toHaveBeenCalled();
    operations.cancel(two);
    expect(await run(second)).toMatchObject({ state: "cancelled" });
    expect(windows.cancelConnection).toHaveBeenCalledOnce();
  });

  it("창이 실패나 닫힘을 알리면 그 까닭으로 끝난다", async () => {
    const failing = start("desktop_connect", { hostId: "w" });
    await vi.advanceTimersByTimeAsync(5);
    backend.connectionEnded(windows.openConnection.mock.lastCall![0].requestId, "failed", "connection refused");
    expect(await run(failing)).toMatchObject({
      state: "failed", reason: "execution_failed", failure: { code: "refused", retry: "later" }, nextStep: expect.stringContaining("remote desktop server"),
    });
    const slow = start("desktop_connect", { hostId: "w" });
    await vi.advanceTimersByTimeAsync(5);
    backend.connectionEnded(windows.openConnection.mock.lastCall![0].requestId, "failed", "connect: connection timed out");
    const timedOut = (await run(slow)) as any;
    expect(timedOut).toMatchObject({ failure: { code: "timeout" }, nextStep: expect.any(String) });
    expect(timedOut.nextStep).not.toContain("remote desktop server");
    const closing = start("desktop_connect", { hostId: "w" });
    await vi.advanceTimersByTimeAsync(5);
    backend.connectionEnded(windows.openConnection.mock.lastCall![0].requestId, "cancelled");
    expect(await run(closing)).toMatchObject({ state: "failed", reason: "connection_cancelled" });
  });

  it("매번 확인하는 호스트는 화면을 보여 주기 전에 한 번만 묻는다", async () => {
    rules = [{ hostId: "v", access: "ask" }];
    expect(await call("desktop_connect", { hostId: "v" })).toMatchObject({ state: "failed", reason: "connection_denied" });
    expect(vnc.asked).toEqual([]);
    answers = ["allow"];
    const id = await connect();
    await connect();
    await call("desktop_screenshot", { sessionId: id });
    expect(windows.confirmConnection).toHaveBeenCalledTimes(2);
    // 떨어졌다가 다시 붙으면 다시 묻는다. 다른 대화에도 따로 묻는다.
    await call("desktop_disconnect", { sessionId: id });
    answers = ["allow", "allow"];
    await connect();
    await connect("v", "chat-2");
    expect(windows.confirmConnection).toHaveBeenCalledTimes(4);
  });

  it("묻는 동안에는 사용자의 답을 기다린다고 바로 알린다", async () => {
    rules = [{ hostId: "v", access: "ask" }];
    let answer!: (value: ConnectConfirmAnswer) => void;
    windows.confirmConnection.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const reply = await call("desktop_connect", { hostId: "v" });
    expect(reply).toMatchObject({ state: "waiting_auth", reason: "connect_confirm", nextStep: expect.any(String) });
    answer("allow");
    expect(await call("get_operation", { operationId: reply.operationId })).toMatchObject({ state: "succeeded", image: {} });
  });

  it("붙는 중에 모두 종료하면 그 연결도 거둔다", async () => {
    const pending = start("desktop_connect", { hostId: "w" });
    await vi.advanceTimersByTimeAsync(5);
    backend.closeAll();
    expect(await run(pending)).toMatchObject({ state: "cancelled" });
    expect(windows.cancelConnection).toHaveBeenCalledOnce();
  });

  it("막은 호스트와 원격 화면이 아닌 호스트에는 붙지 못한다", async () => {
    rules = [{ hostId: "v", access: "block" }];
    expect(await call("desktop_connect", { hostId: "v" })).toMatchObject({ reason: "host_blocked" });
    expect(await call("desktop_connect", { hostId: "s" })).toMatchObject({ reason: "host_unavailable" });
    expect(await call("run_command", { hostId: "w", command: "id" })).toMatchObject({ reason: "host_unavailable" });
  });

  it("탭이 여럿이면 사용자가 가장 최근에 쓴 것을 고른다", async () => {
    vnc.sessions.set("vnc-2", "v");
    const send = vi.spyOn(vnc, "send");
    /** 새 대화가 연결하면 어느 탭을 조작하게 되는가. */
    const picked = async (owner: string) => {
      const sessionId = await connect("v", owner);
      await call("desktop_execute_actions", { sessionId, actions: [{ type: "key_press", key: "a" }] }, owner);
      return send.mock.lastCall![0];
    };
    const use = async (sessionId: string) => {
      control.fromUser(sessionId, [{ kind: "wheel", vertical: true, delta: 1, x: 0, y: 0 }]);
      await vi.advanceTimersByTimeAsync(4000);
    };
    // 쓴 것이 없으면 가장 나중에 붙은 것이다.
    expect(await picked("chat-1")).toBe("vnc-2");
    await use("vnc-1");
    expect(await picked("chat-2")).toBe("vnc-1");
    await use("vnc-2");
    expect(await picked("chat-3")).toBe("vnc-2");
  });
});

describe("주소가 바뀐 호스트", () => {
  it("열려 있던 옛 컴퓨터의 화면을 쓰지 않는다", async () => {
    vnc.close("vnc-1");
    vnc.open("vnc-2", "v");
    const id = await connect();
    hosts[0].label = "새 이름";
    expect(await call("desktop_screenshot", { sessionId: id })).toMatchObject({ state: "succeeded" });
    hosts[0].hostname = "other.internal";
    expect(await call("desktop_execute_actions", { sessionId: id, actions: [{ type: "key_press", key: "a" }] })).toMatchObject({ reason: "session_closed" });
    expect(vnc.sent).toEqual([]);

    // 다시 연결하면 새 컴퓨터로 새로 연다. 사용자의 옛 탭은 그대로 둔다.
    const pending = start("desktop_connect", { hostId: "v" });
    await vi.advanceTimersByTimeAsync(5);
    expect(windows.openConnection).toHaveBeenCalledOnce();
    vnc.open("vnc-3", "v");
    const reply = (await run(pending)) as any;
    expect(reply).toMatchObject({ state: "succeeded" });
    expect(reply.sessionId).not.toBe(id);
    expect(vnc.disconnect).not.toHaveBeenCalled();
  });

  it.each([
    ["VNC 의 SSH 터널", "v", { sshTunnelHostId: "s" }],
    ["RDP 의 네트워크", "w", { tailnetId: "t" }],
    ["RDP 의 SSM 터널", "w", { awsSsm: { instanceId: "i" } }],
  ])("%s 을 바꿔도 그렇다", async (_what, hostId, change) => {
    vnc.close("vnc-1");
    vnc.open("vnc-2", "v");
    rdp.open("rdp-1", "w");
    const id = await connect(hostId);
    Object.assign(hosts.find((item) => item.id === hostId)!, change);
    expect(await call("desktop_screenshot", { sessionId: id })).toMatchObject({ reason: "session_closed" });
  });

  it("에이전트가 열었던 옛 화면은 닫는다", async () => {
    rdp.open("rdp-1", "w");
    control.openedByAgent("rdp-1");
    await connect("w");
    hosts[1].port = 3390;
    void start("desktop_connect", { hostId: "w" });
    await vi.advanceTimersByTimeAsync(5);
    expect(rdp.disconnect).toHaveBeenCalledWith("rdp-1");
    expect(windows.openConnection).toHaveBeenCalledOnce();
  });
});

describe("세션 번호", () => {
  it("답을 기다리다 다시 불러도 한 대화는 한 화면에 한 번만 붙는다", async () => {
    const [one, two] = [start("desktop_connect", { hostId: "w" }), start("desktop_connect", { hostId: "w" })];
    await vi.advanceTimersByTimeAsync(5);
    rdp.open("rdp-1", "w");
    control.openedByAgent("rdp-1");
    const [first, second] = [(await run(one)) as any, (await run(two)) as any];
    expect(second.sessionId).toBe(first.sessionId);
    expect(await call("desktop_disconnect", { sessionId: first.sessionId })).toMatchObject({ closed: true });
    expect(rdp.disconnect).toHaveBeenCalledWith("rdp-1");
  });

  it("붙자마자 끝난 세션은 끝났다고 알리고, 다음에는 새로 연다", async () => {
    const pending = start("desktop_connect", { hostId: "w" });
    await vi.advanceTimersByTimeAsync(5);
    rdp.open("rdp-1", "w");
    rdp.close("rdp-1");
    expect(await run(pending)).toMatchObject({ reason: "session_closed" });
    void start("desktop_connect", { hostId: "w" });
    await vi.advanceTimersByTimeAsync(5);
    expect(windows.openConnection).toHaveBeenCalledTimes(2);
  });

  it("다른 대화의 번호나 모르는 번호로는 아무것도 하지 못한다", async () => {
    const id = await connect();
    for (const [name, args] of [
      ["desktop_screenshot", {}],
      ["desktop_execute_actions", { actions: [{ type: "key_press", key: "a" }] }],
      ["desktop_wait", { until: "stable" }],
      ["desktop_disconnect", {}],
    ] as Array<[string, Partial<Args>]>)
      expect(await call(name, { sessionId: id, ...args }, "chat-2")).toMatchObject({
        reason: "not_connected", nextStep: expect.stringContaining("desktop_connect"),
      });
    expect(() => read("desktop_get_info", { sessionId: id }, "chat-2")).toThrow("not_connected");
    expect(vnc.sent).toEqual([]);
  });

  it("목록에는 허용된 화면만 있고, 이 대화의 것에만 번호가 있다", async () => {
    vnc.sessions.set("vnc-9", "blocked");
    hosts.push(host("blocked", "vnc"));
    rules = [{ hostId: "blocked", access: "block" }];
    expect(read("desktop_list_sessions").sessions).toMatchObject([{ hostId: "v", connected: true, desktop: { width: 1280, height: 800 } }]);
    expect(read("desktop_list_sessions").sessions[0].sessionId).toBeUndefined();
    const id = await connect();
    expect(read("desktop_list_sessions").sessions[0].sessionId).toBe(id);
    expect(read("desktop_list_sessions", {}, "chat-2").sessions[0].sessionId).toBeUndefined();
    expect(read("desktop_get_info", { sessionId: id })).toMatchObject({ sessionId: id, connected: true, openedBy: "user", canAct: true });
  });

  it("list_hosts 는 어느 호스트가 원격 화면인지와 붙어 있는지를 알린다", async () => {
    const rows = () => read("list_hosts").items as any[];
    expect(rows().map((row) => [row.hostId, row.capabilities[0], row.connected])).toEqual([
      ["s", "run_command", false], ["v", "desktop_connect", false], ["w", "desktop_connect", false],
    ]);
    await connect();
    expect(rows().find((row) => row.hostId === "v").connected).toBe(true);
  });
});

describe("원격 화면이 아닌 도구", () => {
  it("SSH 명령과 저장된 데이터 읽기는 예전 길로 간다", async () => {
    void start("run_command", { hostId: "s", command: "id" });
    await vi.advanceTimersByTimeAsync(5);
    expect(windows.openConnection).toHaveBeenCalledWith(expect.objectContaining({ hostId: "s" }));
    const data = vi.spyOn((backend as unknown as { data: { read: () => unknown } }).data, "read").mockReturnValue({ items: ["저장된 것"] });
    expect(read("list_groups")).toEqual({ items: ["저장된 것"] });
    expect(data).toHaveBeenCalledOnce();
  });

  it("list_hosts 는 연결된 SSH 호스트만 연결됐다고 알린다", () => {
    hosts.push(host("s2", "ssh"));
    const connected = () => (read("list_hosts").items as any[]).filter((row) => row.connected).map((row) => row.hostId);
    expect(connected()).toEqual([]);
    backend.links.set(backend.describe("s").stamp, { id: "session" } as never);
    expect(connected()).toEqual(["s"]);
  });

  it("앱을 다시 켜도 어느 호스트의 작업이었는지 안다", () => {
    expect(["s", "v", "w"].map((id) => backend.hasTarget(hash(id, "personal")))).toEqual([true, true, true]);
    expect(backend.hasTarget(hash("gone", "personal"))).toBe(false);
  });
});

describe("끊기", () => {
  /** 에이전트가 연 화면 하나. */
  const opened = async (owner?: string) => {
    rdp.sessions.set("rdp-1", "w");
    control.openedByAgent("rdp-1");
    return connect("w", owner);
  };

  it("에이전트가 연 것은 탭부터 치우고 닫는다", async () => {
    const id = await opened();
    const reply = await call("desktop_disconnect", { sessionId: id });
    expect(reply).toMatchObject({ state: "succeeded", closed: true });
    expect(reply.message).toBeUndefined();
    expect(windows.closeDesktop).toHaveBeenCalledWith("rdp-1", "w");
    expect(rdp.disconnect).toHaveBeenCalledWith("rdp-1");
    expect(windows.closeDesktop.mock.invocationCallOrder[0]).toBeLessThan(rdp.disconnect.mock.invocationCallOrder[0]);
    expect(await call("desktop_screenshot", { sessionId: id })).toMatchObject({ reason: "not_connected" });
  });

  it("사용자의 탭, 다른 대화가 쓰는 화면, 사용자가 조작한 화면은 두고 떨어지기만 한다", async () => {
    expect(await call("desktop_disconnect", { sessionId: await connect() })).toMatchObject({
      closed: false, message: expect.stringContaining("stays open"),
    });
    const [one, two] = [await opened(), await opened("chat-2")];
    expect(await call("desktop_disconnect", { sessionId: one })).toMatchObject({ closed: false });
    control.fromUser("rdp-1", [{ kind: "mouseButton", button: 0, pressed: true }]);
    expect(await call("desktop_disconnect", { sessionId: two }, "chat-2")).toMatchObject({ closed: false });
    expect(vnc.disconnect).not.toHaveBeenCalled();
    expect(rdp.disconnect).not.toHaveBeenCalled();
  });

  it("끊긴 뒤에 그만둬도 Dolgate 가 다시 붙이는 탭까지 거둔다", async () => {
    const id = await opened();
    rdp.close("rdp-1");
    // 아직 다시 붙는 중이면 창이 호스트로 찾아 치운다.
    expect(await call("desktop_disconnect", { sessionId: id })).toMatchObject({ state: "succeeded" });
    expect(windows.closeDesktop).toHaveBeenLastCalledWith("rdp-1", "w");

    const again = await opened();
    rdp.close("rdp-1");
    // 벌써 새 번호로 다시 붙었으면 그것을 닫는다.
    rdp.open("rdp-2", "w");
    control.openedByAgent("rdp-2");
    expect(await call("desktop_disconnect", { sessionId: again })).toMatchObject({ closed: true });
    expect(rdp.disconnect).toHaveBeenLastCalledWith("rdp-2");
  });

  it("대화가 끝나면 떼기만 하고, 모두 종료하면 남겨 둔 것까지 닫는다", async () => {
    const id = await opened();
    await connect("v");
    backend.conversationEnded(conversation());
    expect(await call("desktop_screenshot", { sessionId: id })).toMatchObject({ reason: "not_connected" });
    expect(rdp.disconnect).not.toHaveBeenCalled();
    expect(backend.connections()).toHaveLength(1);
    backend.closeAll();
    expect(rdp.disconnect).toHaveBeenCalledWith("rdp-1");
    expect(vnc.disconnect).not.toHaveBeenCalled();
    expect(backend.connections()).toEqual([]);
  });

  it("대화가 끝나면 그 대화가 하던 일만 멈춘다", async () => {
    rdp.open("rdp-1", "w");
    const wait = async (hostId: string, owner: string) =>
      start("desktop_execute_actions", { sessionId: await connect(hostId, owner), actions: [{ type: "wait", ms: 3000 }] }, owner);
    const [mine, other] = [run(wait("v", "chat-1").then((job) => job)), run(wait("w", "chat-2").then((job) => job))];
    await vi.advanceTimersByTimeAsync(1500);
    backend.conversationEnded(conversation("chat-1"));
    expect(await mine).toMatchObject({ state: "cancelled" });
    expect(await other).toMatchObject({ state: "succeeded" });
  });

  it("도는 중인 조작은 멈추고 눌러 둔 키를 뗀다", async () => {
    const id = await connect();
    const acting = start("desktop_execute_actions", { sessionId: id, actions: [{ type: "key_down", key: "CTRL" }, { type: "wait", ms: 9000 }] });
    await vi.advanceTimersByTimeAsync(300);
    backend.closeAll();
    expect(await run(acting)).toMatchObject({ state: "cancelled" });
    expect((vnc.sent as any[]).map((input) => input.pressed)).toEqual([true, false]);
  });

  it("붙어서 첫 화면을 보는 사이에 막으면 그림을 주지 않는다", async () => {
    const busy = setInterval(() => vnc.paint(), 50);
    const pending = start("desktop_connect", { hostId: "v" });
    await vi.advanceTimersByTimeAsync(500);
    rules = [{ hostId: "v", access: "block" }];
    backend.accessChanged();
    const reply = (await run(pending)) as any;
    clearInterval(busy);
    expect(reply).toMatchObject({ state: "cancelled" });
    expect(reply.picture).toBeUndefined();
  });

  it("호스트를 막으면 그 화면에서만 떨어진다", async () => {
    const [w, v] = [await opened(), await connect("v")];
    rules = [{ hostId: "w", access: "block" }];
    backend.accessChanged();
    expect(rdp.disconnect).toHaveBeenCalledWith("rdp-1");
    expect(await call("desktop_screenshot", { sessionId: v })).toMatchObject({ state: "succeeded" });
    expect(await call("desktop_screenshot", { sessionId: w })).toMatchObject({ reason: "not_connected" });
  });

  it("에이전트가 떠나며 남겨 둔 화면도 막은 호스트의 것만 닫는다", async () => {
    hosts.push(host("w2", "rdp"));
    await opened();
    rdp.sessions.set("rdp-2", "w2");
    control.openedByAgent("rdp-2");
    await connect("w2");
    await connect("v");
    backend.conversationEnded(conversation());
    // 아직 쓰는 대화가 하나 있다.
    await connect("v", "chat-2");
    rules = [{ hostId: "w", access: "block" }];
    backend.accessChanged();
    expect(rdp.disconnect.mock.calls).toEqual([["rdp-1"]]);
  });

  it("그 호스트만 닫는다", async () => {
    await opened();
    const v = await connect("v");
    backend.close(backend.describe("w").stamp);
    expect(rdp.disconnect).toHaveBeenCalled();
    expect(await call("desktop_screenshot", { sessionId: v })).toMatchObject({ state: "succeeded" });
  });
});

describe("조작과 대기", () => {
  it("결과와 최신 화면을 함께 주고, 친 글자는 어디에도 남기지 않는다", async () => {
    const id = await connect();
    vnc.onInput = () => vnc.paint();
    const reply = await call("desktop_execute_actions", {
      sessionId: id, actions: [{ type: "type_text", text: "hunter22!" }, { type: "key_press", key: "ENTER" }],
    });
    expect(reply).toMatchObject({ state: "succeeded", completed: 2, changed: true, stable: true, image: { frameId: "f2" } });
    expect(reply.picture.data).toBeTruthy();
    expect(logged.at(-1).metadata).toMatchObject({
      tool: "desktop_execute_actions", hostId: "v", label: "my v", state: "succeeded",
      steps: [{ type: "type_text", chars: 9 }, { type: "key_press", keys: "ENTER" }],
    });
    expect(JSON.stringify(logged)).not.toContain("hunter22");
    expect(JSON.stringify([...operations.jobs.values()].map((j) => [j.args, j.result, j.steps]))).not.toContain("hunter22");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("보기만 한 것은 로그에 남기지 않는다", async () => {
    const id = await connect();
    logged.length = 0;
    await call("desktop_screenshot", { sessionId: id });
    await call("desktop_wait", { sessionId: id, until: "stable" });
    expect(logged).toEqual([]);
  });

  it("같은 요청이 다시 와도 한 번만 실행한다", async () => {
    const id = await connect();
    const args = { requestId: "same", sessionId: id, actions: [{ type: "key_press", key: "a" }] };
    const [first, second] = await Promise.all([call("desktop_execute_actions", args), call("desktop_execute_actions", args)]);
    expect(first.operationId).toBe(second.operationId);
    expect(vnc.sent).toHaveLength(2);
  });

  it("실패해도 화면을 주고 할 일을 알린다", async () => {
    const id = await connect();
    expect(
      await call("desktop_execute_actions", { sessionId: id, actions: [{ type: "wait_for_screen_change", timeoutMs: 500 }] }),
    ).toMatchObject({ state: "failed", reason: "wait_timeout", failedIndex: 0, picture: {}, nextStep: expect.stringContaining("Look at the picture") });
    expect(await call("desktop_execute_actions", { sessionId: id, frameId: "f99", actions: [{ type: "click", x: 1, y: 1 }] })).toMatchObject({
      state: "failed", reason: "frame_outdated", completed: 0, picture: {},
    });
    expect(await call("desktop_execute_actions", { sessionId: id, actions: [{ type: "click", x: 1, y: 1 }] })).toMatchObject({
      reason: "frame_required", nextStep: expect.stringContaining("Nothing was sent"),
    });
  });

  it("빠지거나 틀린 인자는 어느 것인지 알리고 아무것도 하지 않는다", async () => {
    const sessionId = await connect();
    const actions = [{ type: "key_press", key: "a" }];
    vnc.asked.length = 0;
    for (const [name, args, field] of [
      ["desktop_connect", {}, "hostId"],
      ["desktop_screenshot", {}, "sessionId"],
      ["desktop_wait", { sessionId }, "until"],
      ["desktop_wait", { sessionId, until: "later" }, "until"],
      ["desktop_wait", { sessionId, until: "stable", timeoutMs: 0 }, "timeoutMs"],
      ["desktop_wait", { sessionId, until: "stable", timeoutMs: "5" }, "timeoutMs"],
      ["desktop_execute_actions", { sessionId, actions, timeoutMs: 999_999 }, "timeoutMs"],
      ["desktop_execute_actions", { sessionId, actions, returnScreenshot: "no" }, "returnScreenshot"],
      ["desktop_screenshot", { sessionId, region: { x: 0, y: 0, width: 5 } }, "region"],
    ] as Array<[string, Record<string, unknown>, string]>)
      expect(await call(name, args), `${name} ${JSON.stringify(args)}`).toMatchObject({ reason: "invalid_arguments", field });
    expect([vnc.asked, vnc.sent]).toEqual([[], []]);
  });

  it("보기 전용 호스트는 화면만 준다", async () => {
    hosts[0].viewOnly = true;
    const id = await connect();
    expect(read("desktop_get_info", { sessionId: id }).canAct).toBe(false);
    expect(await call("desktop_execute_actions", { sessionId: id, actions: [{ type: "key_press", key: "a" }] })).toMatchObject({
      state: "failed", reason: "view_only", picture: {},
    });
    expect(vnc.sent).toEqual([]);
  });

  it("기다림은 에이전트가 본 그림을 기준으로 한다", async () => {
    const id = await connect();
    vnc.paint();
    const began = performance.now();
    expect(await call("desktop_wait", { sessionId: id, until: "change", frameId: "f1" })).toMatchObject({ changed: true, screen: "full" });
    expect(performance.now() - began).toBeLessThan(400);
    expect(await call("desktop_wait", { sessionId: id, until: "change", timeoutMs: 700 })).toMatchObject({ state: "succeeded", changed: false });
    vnc.paint();
    const { image } = await call("desktop_screenshot", { sessionId: id });
    expect(await call("desktop_wait", { sessionId: id, until: "change", frameId: image.frameId, timeoutMs: 700 })).toMatchObject({ changed: false });
  });

  it("기다리는 사이에 끊기면 바로 끝나고, 다시 연결하라고 알린다", async () => {
    const id = await connect();
    const waiting = start("desktop_wait", { sessionId: id, until: "change", timeoutMs: 20_000 });
    // 조용한 화면은 코어의 알림이 올 때까지 쉰다.
    await vi.advanceTimersByTimeAsync(3100);
    const began = performance.now();
    vnc.close("vnc-1");
    expect(await run(waiting)).toMatchObject({ state: "failed", reason: "session_closed", nextStep: expect.stringContaining("desktop_connect") });
    expect(performance.now() - began).toBeLessThan(70);
  });

  it("옛 그림의 자리를 보라고 하면 새 화면 전체를 준다", async () => {
    const id = await connect();
    vnc.resize(1024, 768);
    vnc.tell("resized", "vnc-1");
    const region = { x: 0, y: 0, width: 9, height: 9 };
    for (const [name, args] of [["desktop_screenshot", {}], ["desktop_wait", { until: "stable" }]] as const)
      expect(await call(name, { sessionId: id, frameId: "f1", region, ...args })).toMatchObject({
        state: "failed", reason: "frame_outdated", screen: "full", desktop: { width: 1024, height: 768 }, picture: {},
      });
  });

  it("부분만 원본 크기로 본다", async () => {
    vnc.resize(2560, 1440);
    const id = await connect();
    expect(
      await call("desktop_screenshot", { sessionId: id, frameId: "f1", region: { x: 0, y: 0, width: 728, height: 410 } }),
    ).toMatchObject({ screen: "region", image: { width: 1280, height: 721 } });
    expect(await call("desktop_screenshot", { sessionId: id, region: { x: 0, y: 0, width: 9, height: 9 } })).toMatchObject({ reason: "frame_required" });
  });

  it("한 화면을 둘이 조작하면 차례를 지키고, 너무 오래 기다리면 그만둔다", async () => {
    const [one, two] = [await connect(), await connect("v", "chat-2")];
    const long = start("desktop_execute_actions", { sessionId: one, actions: [{ type: "wait", ms: 4000 }, { type: "key_press", key: "a" }] });
    await vi.advanceTimersByTimeAsync(10);
    const impatient = start("desktop_execute_actions", { sessionId: two, actions: [{ type: "key_press", key: "b" }], timeoutMs: 1000 }, "chat-2");
    const patient = start("desktop_execute_actions", { sessionId: two, actions: [{ type: "key_press", key: "c" }] }, "chat-2");
    expect(await run(impatient)).toMatchObject({ state: "failed", reason: "session_busy" });
    expect(await run(long)).toMatchObject({ state: "succeeded" });
    expect(await run(patient)).toMatchObject({ state: "succeeded" });
    expect((vnc.sent as any[]).filter((input) => input.pressed).map((input) => String.fromCharCode(input.keysym))).toEqual(["a", "c"]);
  });

  it("오래 걸리면 도는 중이라고 답하고, 다시 물으면 끝날 때까지 기다린다", async () => {
    const id = await connect();
    const reply = await call("desktop_wait", { sessionId: id, until: "change", timeoutMs: 20_000 });
    expect(reply).toMatchObject({ state: "running", retryAfterMs: 1500 });
    expect(await call("get_operation", { operationId: reply.operationId})).toMatchObject({ state: "succeeded", changed: false });
  });

  it("그림은 1분 뒤에 버리고, 늦게 물으면 얼마나 된 화면인지 알린다", async () => {
    const id = await connect();
    const { operationId } = await call("desktop_screenshot", { sessionId: id });
    const ask = () => call("get_operation", { operationId});
    await vi.advanceTimersByTimeAsync(5000);
    expect((await ask()).image.ageMs).toBeGreaterThanOrEqual(5000);
    await vi.advanceTimersByTimeAsync(56_000);
    const late = await ask();
    expect(late).toMatchObject({ state: "succeeded", screen: "none" });
    expect(late.picture ?? late.image).toBeUndefined();
  });
});
