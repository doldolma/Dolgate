import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountSync } from "./account-sync";
import { contentsToStore, TEAM_KEY, TEST_KEY, TestDevice, wrappedFor, type TestDeviceOptions } from "./device.test-support";
import { FakeSyncServer } from "./fake-server.test-support";
import type { SyncHttpRequest } from "./http";
import { VaultLogs } from "./vault-logs";
import { VaultSet } from "./vault-set";

const OTHER_KEY = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA=";
const running: Array<{ stop(): void }> = [];
afterEach(() => running.splice(0).forEach((each) => each.stop()));
const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 3_000, interval: 2 });

function setup() {
  const server = new FakeSyncServer({ holdMs: 60_000 });
  ["나", "동료"].forEach((user) => server.addUser(user));
  const addTeam = (name: string, wrapped: ((teamId: string) => string) | null = wrappedFor) => {
    const teamId = server.createTeam("동료", name);
    server.addMember(teamId, "나", "member");
    server.setWrappedKey(teamId, "나", wrapped?.(teamId) ?? null);
    return teamId;
  };
  const device = (options: TestDeviceOptions = {}) => {
    const made = new TestDevice(server, { teams: true, ...options });
    running.push(made);
    return made;
  };
  return { server, addTeam, device };
}

describe("계정 동기화 — 팀 열기", () => {
  it("팀 열쇠를 풀어 열고, 이름과 역할을 따라간다", async () => {
    const { server, addTeam, device } = setup();
    const teamId = addTeam("운영");
    const me = device();
    await me.start();
    expect(me.vaults.listTeams()).toMatchObject([{ id: teamId, name: "운영", role: "member" }]);
    expect(me.account.keyOf(teamId)).toBe(TEAM_KEY);
    expect(me.account.teamStatuses()).toEqual({ [teamId]: { state: "ready", errorMessage: null } });
    server.rename(teamId, "새 이름");
    await until(() => me.vaults.listTeams()[0].name === "새 이름");
    server.setRole(teamId, "나", "viewer");
    await until(() => !me.team(teamId).vault.writable);
  });

  it("내 열쇠로 풀 수 없는 팀만 멈추고, 새 사본이 오면 연다", async () => {
    const { server, addTeam, device } = setup();
    const [broken, fine] = [addTeam("깨진 팀", (id) => wrappedFor(id, OTHER_KEY)), addTeam("멀쩡한 팀")];
    const me = device();
    await me.start();
    expect(me.account.teamStatuses()).toMatchObject({ [broken]: { state: "needs-rejoin" }, [fine]: { state: "ready" } });
    expect(me.account.keyOf(broken)).toBeNull();
    server.setWrappedKey(broken, "나", wrappedFor(broken));
    await until(() => me.account.teamStatuses()[broken].state === "ready");
    expect(me.account.keyOf(broken)).toBe(TEAM_KEY);
  });

  it("팀 열쇠가 바뀌면 새 열쇠로 다시 맞춘다 — 옛 열쇠로 멈춘 팀도 돈다", async () => {
    const { server, addTeam, device } = setup();
    const teamId = addTeam("팀");
    const [me, mate] = [device(), device({ user: "동료" })];
    server.setWrappedKey(teamId, "동료", wrappedFor(teamId, TEST_KEY, OTHER_KEY));
    await mate.start();
    mate.team(teamId).vault.put("snippets", "s1", { id: "s1", label: "새 열쇠로" });
    await until(() => mate.team(teamId).vault.pending().length === 0);
    await me.start();
    expect(me.account.teamStatuses()[teamId].state).toBe("needs-rejoin");
    server.setWrappedKey(teamId, "나", wrappedFor(teamId, TEST_KEY, OTHER_KEY));
    await until(() => me.team(teamId).vault.get("snippets", "s1") !== null);
    expect(me.account.teamStatuses()[teamId].state).toBe("ready");
  });

  it("열려 있던 팀의 내 열쇠 사본이 사라지면 그 팀을 닫는다. 볼트는 남는다", async () => {
    const { server, addTeam, device } = setup();
    const teamId = addTeam("팀");
    const me = device();
    await me.start();
    me.team(teamId).vault.put("snippets", "s1", { id: "s1", label: "가" });
    await until(() => me.team(teamId).vault.pending().length === 0);
    server.setWrappedKey(teamId, "나", null);
    await until(() => me.account.teamStatuses()[teamId].state === "needs-rejoin");
    expect(me.account.keyOf(teamId)).toBeNull();
    expect(me.team(teamId).vault.get("snippets", "s1")).toMatchObject({ label: "가" });
  });

  it("목록에 없는 팀의 로그가 남아 있으면 지운다", async () => {
    const { addTeam, device } = setup();
    const teamId = addTeam("팀");
    const me = device();
    const line = { from: 1, lines: [], replays: [] } as never;
    ["personal", teamId, "없는 팀"].forEach((id) => me.logFiles.files.set(id, { received: line }));
    me.restart();
    await me.start();
    expect([...me.logFiles.files.keys()].sort()).toEqual([teamId, "personal"].sort());
  });

  it("빠진 팀은 지우기 직전에 호스트와 함께 알리고 지운다", async () => {
    const { server, addTeam, device } = setup();
    const [gone, kept] = [addTeam("빠질 팀"), addTeam("남을 팀")];
    const me = device();
    await me.start();
    me.team(gone).vault.put("hosts", "h1", { id: "h1", kind: "새 종류", label: "팀 호스트" });
    await until(() => me.team(gone).vault.pending().length === 0);
    server.removeMember(gone, "나");
    await until(() => me.vaults.listTeams().length === 1);
    expect(me.removedTeams).toEqual([[gone, ["h1"]]]);
    expect([...me.files.keys()].sort()).toEqual(["personal", kept].sort());
    expect(Object.keys(me.account.teamStatuses())).toEqual([kept]);
  });

  it("다시 켜면 팀 열쇠를 다시 푼다 — 열쇠는 저장하지 않는다", async () => {
    const { addTeam, device } = setup();
    const teamId = addTeam("팀");
    const me = device();
    await me.start();
    expect(JSON.stringify([...me.files.values()])).not.toContain(TEAM_KEY);
    me.stop();
    expect(me.account.keyOf(teamId)).toBeNull();
    expect(me.account.teamStatuses()).toEqual({});
    me.restart();
    await me.start();
    expect(me.account.keyOf(teamId)).toBe(TEAM_KEY);
  });
});

describe("계정 동기화 — 초대 링크로 들어온 팀", () => {
  const joining = async (finishJoin: (teamId: string) => Promise<string | null>) => {
    const { server, addTeam } = setup();
    const [first, second] = [addTeam("사본 없는 팀", null), addTeam("둘째 팀")];
    const vaults = new VaultSet({
      store: { save: () => undefined, remove: () => undefined },
      deviceId: () => "기기",
      currentSave: () => ({}),
      teamsEnabled: () => true,
    });
    const text = { failed: String, refused: () => "" };
    const logs = new VaultLogs({ vaults, queueBytes: 1024 });
    const account = new AccountSync({ vaults, logs, teamsEnabled: () => true, finishJoin, text, timing: { retryMs: [2, 5], watchMs: 2_000 } });
    running.push(account);
    account.start({ serverUrl: "http://fake", keyBase64: TEST_KEY, epoch: 1, send: (request: SyncHttpRequest) => server.handle("나", request) });
    await account.settled();
    return { account, first, second };
  };

  it("기억해 둔 링크가 있으면 마저 들어가 연다", async () => {
    const { account, first, second } = await joining(async () => TEAM_KEY);
    expect(account.keyOf(first)).toBe(TEAM_KEY);
    expect(account.teamStatuses()).toMatchObject({ [first]: { state: "ready" }, [second]: { state: "ready" } });
  });

  it("링크가 없으면 다시 들어오라고 한다", async () => {
    const { account, first, second } = await joining(async () => null);
    expect(account.teamStatuses()).toMatchObject({ [first]: { state: "needs-rejoin" }, [second]: { state: "ready" } });
  });

  it("마저 들어가다 끊기면 다른 팀은 열고, 이어지면 다시 한다", async () => {
    let tries = 0;
    const { account, first, second } = await joining(async () => {
      tries += 1;
      if (tries < 3) throw new Error("끊김");
      return TEAM_KEY;
    });
    expect(account.teamStatuses()).toEqual({
      [first]: { state: "error", errorMessage: "Error: 끊김" },
      [second]: { state: "ready", errorMessage: null },
    });
    await until(() => account.teamStatuses()[first]?.state === "ready");
    expect(tries).toBe(3);
  });

  it("마저 들어가는 사이 멈췄으면 그 팀을 열지 않는다", async () => {
    let release = (_key: string) => {};
    const held = new Promise<string>((resolve) => (release = resolve));
    const { account } = await joining(() => {
      queueMicrotask(() => running.at(-1)!.stop());
      return held;
    });
    release(TEAM_KEY);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(account.teamStatuses()).toEqual({});
  });
});

describe("계정 동기화 — 알림과 여닫기", () => {
  it("달라진 것이 있을 때만 팀이 바뀌었다고 알린다", async () => {
    const { server, addTeam, device } = setup();
    const teamId = addTeam("팀");
    const me = device();
    await me.start();
    expect(me.teamChanges).toBeGreaterThan(0);
    me.teamChanges = 0;
    await me.account.refresh();
    expect(me.teamChanges).toBe(0);
    server.rename(teamId, "새 이름");
    await until(() => me.vaults.listTeams()[0].name === "새 이름");
    await me.account.settled();
    expect(me.teamChanges).toBe(1);
  });

  it("팀을 지우면 열쇠·상태·로그까지 지우고 한 번 알린다. 없는 팀이면 아무 일도 없다", async () => {
    const { addTeam, device } = setup();
    const teamId = addTeam("팀");
    const me = device();
    await me.start();
    me.team(teamId).vault.put("hosts", "h1", { id: "h1", kind: "ssh", label: "팀 호스트" });
    me.act({ id: "일", level: "info", category: "audit", kind: "generic", message: "일", metadata: { hostId: "h1" }, createdAt: new Date().toISOString() });
    await until(() => me.logFiles.files.has(teamId));
    me.teamChanges = 0;
    me.account.removeTeam(teamId);
    me.account.removeTeam(teamId);
    expect(me.teamChanges).toBe(1);
    expect([me.account.keyOf(teamId), me.account.teamStatuses(), me.logFiles.files.has(teamId)]).toEqual([null, {}, false]);
    expect(me.removedTeams).toEqual([[teamId, ["h1"]]]);
  });

  it("멈추면 아무것도 열려 있지 않다. 다시 켜면 앞의 것은 그만 돈다", async () => {
    const { addTeam, device } = setup();
    const teamId = addTeam("팀");
    const me = device();
    await me.start();
    const { session } = me.account;
    expect(session).toMatchObject({ keyBase64: TEST_KEY });
    expect(me.account.keyOf("personal")).toBe(TEST_KEY);
    me.account.stop();
    expect([me.account.session, me.account.keyOf("personal"), me.account.keyOf(teamId), me.account.refused()]).toEqual([null, null, null, []]);
    expect([await me.account.readLog(teamId, {}), await me.account.replayStatuses(teamId, [])]).toEqual([null, null]);
    await me.account.settled();
    let inFlight = 0;
    me.intercept = async (_request, send) => {
      inFlight += 1;
      return send().finally(() => (inFlight -= 1));
    };
    me.account.start(session!);
    me.account.start(session!);
    await me.account.settled();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(inFlight).toBe(1);
  });

  it("로그에 넣은 줄은 곧 저절로, 잇따라 넣은 것은 한 번에 올라간다", async () => {
    const { server, addTeam, device } = setup();
    const teamId = addTeam("팀");
    const me = device();
    await me.start();
    me.team(teamId).vault.put("hosts", "h1", { id: "h1", kind: "ssh", label: "팀 호스트" });
    await until(() => me.team(teamId).vault.pending().length === 0);
    await me.account.settled();
    server.log.length = 0;
    for (const id of ["하나", "둘", "셋"]) {
      me.act({ id, level: "info", category: "audit", kind: "generic", message: id, metadata: { hostId: "h1" }, createdAt: new Date().toISOString() });
    }
    await until(() => server.teams.get(teamId)!.log.lines.length === 3);
    expect(server.log.filter(({ method }) => method === "POST").map(({ path }) => path)).toEqual([`/teams/${teamId}/events`]);
    me.act({ id: "넷", level: "info", category: "audit", kind: "generic", message: "넷", metadata: { hostId: "h1" }, createdAt: new Date().toISOString() });
    await until(() => server.teams.get(teamId)!.log.lines.length === 4);
  });
});

describe("계정 동기화 — 실패와 되돌아옴", () => {
  it("팀 하나를 받지 못하면 그 팀에만 적고, 다시 되면 지운다", async () => {
    const { addTeam, device } = setup();
    const teamId = addTeam("팀");
    const me = device();
    let broken = true;
    me.intercept = async (request, send) =>
      broken && request.path.startsWith(`/teams/${teamId}/sync`) ? { status: 503, etag: null, body: null } : send();
    me.vault.put("snippets", "s1", { id: "s1", label: "가" });
    void me.start();
    await until(() => me.account.teamStatuses()[teamId]?.state === "error");
    await until(() => me.vault.pending().length === 0);
    expect(me.errors).toEqual([]);
    // 같은 실패가 이어지는 동안 다시 알리지 않는다.
    me.teamChanges = 0;
    const tried = me.requests.length;
    await until(() => me.requests.length > tried + 6);
    expect(me.teamChanges).toBe(0);
    broken = false;
    await until(() => me.account.teamStatuses()[teamId].state === "ready");
    expect(me.teamChanges).toBe(1);
  });

  it("서버가 받지 않은 것은 어느 볼트의 무엇인지 알리고, 고치면 지운다", async () => {
    const { server, addTeam, device } = setup();
    const teamId = addTeam("팀");
    const me = device();
    await me.start();
    ["s1", "s2"].forEach((id) => server.refuse.add(id));
    me.vault.put("snippets", "s1", { id: "s1", label: "개인" });
    me.team(teamId).vault.put("snippets", "s2", { id: "s2", label: "팀" });
    await until(() => me.account.teamStatuses()[teamId].state === "error");
    expect(me.account.teamStatuses()[teamId].errorMessage).toBe("못 올림 s2");
    await until(() => me.problem === "못 올림 s1");
    server.refuse.clear();
    me.vault.put("snippets", "s1", { id: "s1", label: "고침" });
    me.team(teamId).vault.put("snippets", "s2", { id: "s2", label: "고침" });
    await until(() => me.problem === null && me.account.teamStatuses()[teamId].state === "ready");
  });

  it("다른 계정으로 바꾸는 사이 늦게 온 팀 목록을 적용하지 않는다", async () => {
    const { addTeam, device } = setup();
    addTeam("팀");
    const me = device();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    me.intercept = async (request, send) => {
      const answer = await send();
      if (request.path === "/teams") await held;
      return answer;
    };
    void me.start();
    await until(() => me.requests.some(({ path }) => path === "/teams"));
    me.stop();
    me.vaults.clear();
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(me.vaults.listTeams()).toEqual([]);
  });

  it("시작할 때 기간이 지난 이력을 치운다", async () => {
    const { device } = setup();
    let now = Date.UTC(2026, 0, 1);
    const me = device({ now: () => now });
    me.vault.put("snippets", "s1", { id: "s1", label: "가" });
    me.vault.put("snippets", "s1", null);
    expect(me.vault.list("changes")).toHaveLength(1);
    now += 100 * 24 * 3_600_000;
    await me.start();
    expect(me.vault.list("changes")).toEqual([]);
  });
});

it("저장한 모양을 되읽으면 같은 볼트다", async () => {
  const { addTeam, device } = setup();
  const teamId = addTeam("팀");
  const me = device();
  await me.start();
  me.team(teamId).vault.put("hosts", "h1", { id: "h1", kind: "ssh", label: "가" });
  me.stop();
  const before = me.files.get(teamId)!;
  expect(before.vault.records).toHaveLength(1);
  me.restart();
  expect(contentsToStore(me.team(teamId))).toEqual(before);
});
