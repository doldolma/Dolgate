import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityLogRecord } from "../models";
import { TEAM_KEY, TEST_KEY, TestDevice, wrappedFor, type TestDeviceOptions } from "./device.test-support";
import { FakeSyncServer, type FakeServerOptions } from "./fake-server.test-support";
import { openLine, sealLine } from "./log-lines";
import { resetPushBatches } from "./push-batches";
import { sealRecord } from "./record-cipher";

const devices: TestDevice[] = [];
afterEach(() => {
  devices.splice(0).forEach((device) => device.stop());
  resetPushBatches();
});
const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 4_000, interval: 5 });
const uuid = (number: number) => `00000000-0000-4000-9000-${String(number).padStart(12, "0")}`;

function setup(options: FakeServerOptions = {}) {
  const server = new FakeSyncServer({ holdMs: 50, ...options });
  ["나", "동료"].forEach((user) => server.addUser(user));
  const teamId = server.createTeam("나", "운영");
  server.addMember(teamId, "동료", "member");
  ["나", "동료"].forEach((user) => server.setWrappedKey(teamId, user, wrappedFor(teamId)));
  const device = (name: string, more: TestDeviceOptions = {}) => {
    const made = new TestDevice(server, { name, teams: true, ...more });
    devices.push(made);
    return made;
  };
  const { log } = server.users.get("나")!;
  const teamLog = server.teams.get(teamId)!.log;
  const requests = (path: RegExp, method?: string) => server.log.filter((entry) => path.test(entry.path) && (!method || entry.method === method));
  return { server, teamId, device, log, teamLog, requests };
}

function act(id: string, over: Partial<ActivityLogRecord> = {}): ActivityLogRecord {
  const createdAt = over.createdAt ?? new Date().toISOString();
  return { id, level: "info", category: "audit", kind: "generic", message: id, metadata: null, createdAt, ...over };
}
const connect = (id: string, status: string, metadata: Record<string, unknown> = {}) => act(id, { kind: "session-lifecycle", metadata: { status, ...metadata } });
const share = (device: TestDevice, excludedDeviceIds: string[] = [], enabled = true) => device.vaults.personal.settings.setHistory({ enabled, excludedDeviceIds });
const shown = (device: TestDevice) => device.logs.withOthers(device.records).map(({ id }) => id).sort();
const opened = (lines: ReadonlyArray<Parameters<typeof openLine>[0]>, key: string, owner: string) => lines.map((line) => openLine(line, key, owner).activity?.record.id);

describe("로그 맞추기 — 개인", () => {
  it("켜면 두 기기의 기록이 서로 보이고, 끈 동안에는 이 기기에만 남는다", async () => {
    const { device, log } = setup();
    const [laptop, desktop] = [device("노트북"), device("데스크톱")];
    laptop.act(act("켜기 전 노트북"));
    desktop.act(act("켜기 전 데스크톱"));
    await Promise.all([laptop.start(), desktop.start()]);
    expect(log.lines).toEqual([]);
    share(laptop);
    await until(() => shown(laptop).length === 2 && shown(desktop).length === 2);
    laptop.act(act("켠 뒤 노트북"));
    await until(() => shown(desktop).includes("켠 뒤 노트북"));
    // 서버에는 한 줄씩만 있고, 내용은 볼 수 없다.
    expect(opened(log.lines, TEST_KEY, "personal").sort()).toEqual(["켜기 전 노트북", "켜기 전 데스크톱", "켠 뒤 노트북"]);
    expect(JSON.stringify(log.lines)).not.toContain("켜기 전");
    // 내 줄은 내 기기의 것 하나로 보인다.
    expect(shown(laptop)).toEqual(["켜기 전 노트북", "켜기 전 데스크톱", "켠 뒤 노트북"]);
    share(laptop, [], false);
    await until(() => shown(desktop).length === 1);
    laptop.act(act("끈 뒤 노트북"));
    await laptop.syncLogs();
    expect([shown(laptop), shown(desktop)]).toEqual([["끈 뒤 노트북", "켜기 전 노트북", "켠 뒤 노트북"], ["켜기 전 데스크톱"]]);
    expect(log.lines).toHaveLength(3);
    expect([laptop.logErrors, desktop.logErrors]).toEqual([[], []]);
  });

  it("뺀 기기는 올리지 않고 받기만 한다", async () => {
    const { device, log } = setup();
    const [laptop, desktop] = [device("노트북"), device("데스크톱")];
    share(laptop, ["노트북-id"]);
    laptop.act(act("노트북 일"));
    desktop.act(act("데스크톱 일"));
    await Promise.all([laptop.start(), desktop.start()]);
    await until(() => shown(laptop).length === 2);
    expect(opened(log.lines, TEST_KEY, "personal")).toEqual(["데스크톱 일"]);
    // 다시 넣으면 그동안의 것도 올라간다.
    share(laptop);
    await until(() => shown(desktop).length === 2);
  });

  it("접속의 시작과 끝은 두 줄로 올라가고 한 줄로 보인다. 녹화는 다 올라와야 볼 수 있다", async () => {
    const { device, log } = setup();
    const [laptop, desktop] = [device("노트북"), device("데스크톱")];
    share(laptop);
    await Promise.all([laptop.start(), desktop.start()]);
    laptop.act(connect("접속", "connected", { recordingId: uuid(1), hasReplay: true }));
    await until(() => shown(desktop).length === 1);
    expect(desktop.logs.withOthers([])[0]).toMatchObject({ deviceName: "노트북", metadata: { status: "connected", hasReplay: false } });
    log.replays.set(uuid(1), { recordingId: uuid(1), state: "live", segmentCount: 1, authorEmail: "", viewable: true });
    laptop.act(connect("접속", "closed", { recordingId: uuid(1), hasReplay: true }));
    await until(() => desktop.logs.withOthers([])[0].metadata?.status === "closed");
    await until(() => desktop.logs.withOthers([])[0].metadata?.hasReplay === true);
    expect(log.lines).toHaveLength(2);
    expect(shown(desktop)).toEqual(["접속"]);
  });

  it("예전 기록이 많아도 100줄씩 모두 올라가고, 껐다 켜도 다시 올리지 않는다", async () => {
    const { device, log, requests } = setup();
    const laptop = device("노트북");
    for (let index = 0; index < 450; index += 1) laptop.records.unshift(act(uuid(index), { createdAt: new Date(index * 1000).toISOString() }));
    share(laptop);
    await laptop.start();
    await until(() => log.lines.length === 450);
    expect(opened(log.lines, TEST_KEY, "personal")).toEqual(Array.from({ length: 450 }, (_, index) => uuid(index)));
    const sent = requests(/events$/, "POST").length;
    expect(sent).toBe(5);
    laptop.restart();
    await laptop.start();
    laptop.act(act("새 일"));
    await until(() => log.lines.length === 451);
    expect(requests(/events$/, "POST")).toHaveLength(sent + 1);
  });

  it("처음 받을 때 여러 쪽을 거슬러 받고, 그 뒤로는 새 줄만 받는다", async () => {
    const { device, log } = setup();
    const line = (index: number) => sealLine({ id: uuid(index), createdAt: new Date().toISOString(), body: { v: 1, device: { id: "옛 기기", name: "옛 기기" }, record: act(`옛일 ${index}`) } }, TEST_KEY, "personal");
    for (let start = 0; start < 700; start += 100) log.append("나", Array.from({ length: 100 }, (_, index) => line(start + index)));
    const laptop = device("노트북", { timing: { logPollMs: 50 } });
    share(laptop);
    await laptop.start();
    await until(() => shown(laptop).length === 700);
    const fetched: string[] = [];
    laptop.intercept = (request, send) => {
      // 새 줄을 받은 뒤에도 50ms 마다 다시 묻는다(after=700). 여기서는 그 줄이 오기까지의 요청만 본다.
      if (request.path.includes("/events?") && shown(laptop).length === 700) fetched.push(request.path);
      return send();
    };
    log.append("나", [line(900)]);
    laptop.vaults.personal.vault.put("snippets", "깨우기", { id: "깨우기" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    laptop.vaults.personal.vault.put("snippets", "깨우기", { id: "깨우기", label: "2" });
    await until(() => shown(laptop).length === 701);
    expect(new Set(fetched)).toEqual(new Set(["/me/history/events?after=699&limit=200"]));
  });

  it("동기화 암호를 새로 정하면 서버의 것이 지워지므로, 비우고 처음부터 다시 올린다", async () => {
    const { server, device, log } = setup();
    const [laptop, desktop] = [device("노트북"), device("데스크톱")];
    laptop.act(act("노트북 일"));
    desktop.act(act("데스크톱 일"));
    share(laptop);
    await Promise.all([laptop.start(), desktop.start()]);
    await until(() => shown(laptop).length === 2 && shown(desktop).length === 2);
    server.resetVault("나");
    await until(() => laptop.stops.length > 0 && desktop.stops.length > 0);
    expect(laptop.stops).toEqual(["keyChanged"]);
    const key = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA=";
    for (const each of [laptop, desktop]) {
      each.epoch = 2;
      each.key = key;
    }
    await laptop.start();
    await until(() => log.lines.length === 1);
    await desktop.start();
    await until(() => shown(laptop).length === 2 && shown(desktop).length === 2);
    expect(opened(log.lines, key, "personal").sort()).toEqual(["노트북 일", "데스크톱 일"]);
  });

  it("서버를 옛 백업으로 되돌려도 그 뒤의 줄이 보인다", async () => {
    const { server, device, log } = setup();
    const [laptop, desktop] = [device("노트북"), device("데스크톱")];
    share(laptop);
    for (let index = 0; index < 5; index += 1) laptop.act(act(`일 ${index}`));
    await Promise.all([laptop.start(), desktop.start()]);
    await until(() => shown(desktop).length === 5);
    const old = log.lines.slice(0, 2);
    Object.assign(log, { lines: old, last: 2 });
    laptop.act(act("되돌린 뒤"));
    await until(() => shown(desktop).includes("되돌린 뒤"));
    expect(shown(desktop)).toEqual(["되돌린 뒤", "일 0", "일 1"]);
    void server;
  });

  it("세대가 없는 옛 볼트에서는 로그를 주고받지 않는다", async () => {
    const { device, requests } = setup();
    const laptop = device("노트북", { epoch: null, teams: false });
    share(laptop);
    laptop.act(act("일"));
    await laptop.start();
    await laptop.account.flushLogs(100);
    expect(requests(/history/)).toEqual([]);
    expect(laptop.stops).toEqual([]);
  });
});

describe("로그 맞추기 — 팀", () => {
  const teamAct = (teamId: string, id: string, over: Partial<ActivityLogRecord> = {}) => act(id, { metadata: { vaultId: teamId }, ...over });

  it("설정과 상관없이 팀의 일은 팀 열쇠로 잠가 팀에 올리고, 멤버가 본다", async () => {
    const { device, teamId, teamLog, log } = setup();
    const [me, mate] = [device("내 기기"), device("동료 기기", { user: "동료" })];
    await Promise.all([me.start(), mate.start()]);
    me.act(teamAct(teamId, "배포"));
    await me.syncLogs();
    expect(opened(teamLog.lines, TEAM_KEY, teamId)).toEqual(["배포"]);
    expect(log.lines).toEqual([]);
    const seen = (await mate.account.readLog(teamId, { limit: 100 }))!;
    expect(seen).toMatchObject([{ seq: 1, authorEmail: "나@example.com", activity: { record: { id: "배포" } } }]);
    expect(seen[0].activity).not.toHaveProperty("device");
  });

  it("보지 않으면 팀 로그를 받지 않고, 볼 때 새 줄만 더 받는다", async () => {
    const { server, device, teamId, teamLog, requests } = setup();
    const line = (index: number) => sealLine({ id: uuid(index), createdAt: new Date().toISOString(), body: { v: 1, record: act(`일 ${index}`) } }, TEAM_KEY, teamId);
    teamLog.append("동료", Array.from({ length: 100 }, (_, index) => line(index)));
    const me = device("내 기기");
    await me.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(requests(/events$/)).toEqual([]);
    expect(await me.account.readLog(teamId, { limit: 50 })).toHaveLength(50);
    teamLog.append("동료", [line(500)]);
    server.log.length = 0;
    const fresh = (await me.account.readLog(teamId, { after: 100, limit: 50 }))!;
    expect(fresh.map(({ seq }) => seq)).toEqual([101]);
    // 두 화면이 함께 물어도 요청은 하나다.
    await Promise.all([me.account.readLog(teamId, {}), me.account.readLog(teamId, { after: 90 })]);
    expect(requests(/events$/)).toHaveLength(2);
  });

  it("내려가며 앞의 줄을 이어 받고, 받은 것은 다시 묻지 않는다", async () => {
    const { device, teamId, teamLog, requests } = setup();
    const line = (index: number) => sealLine({ id: uuid(index), createdAt: new Date().toISOString(), body: { v: 1, record: act(`일 ${index}`) } }, TEAM_KEY, teamId);
    for (let start = 0; start < 500; start += 100) teamLog.append("동료", Array.from({ length: 100 }, (_, index) => line(start + index)));
    const me = device("내 기기");
    await me.start();
    const all: number[] = [];
    for (let before: number | undefined; ; ) {
      const page = (await me.account.readLog(teamId, { before, limit: 100 }))!;
      all.push(...page.map(({ seq }) => seq));
      if (page.length < 100) break;
      before = page.at(-1)!.seq;
    }
    expect(all).toEqual(Array.from({ length: 500 }, (_, index) => 500 - index));
    const asked = requests(/events$/).length;
    expect((await me.account.readLog(teamId, { before: 200, limit: 100 }))!.map(({ seq }) => seq)).toEqual(Array.from({ length: 100 }, (_, index) => 199 - index));
    expect(requests(/events$/)).toHaveLength(asked);
  });

  it("오래 안 보는 사이 많이 쌓였으면 최신부터 다시 들고, 빠진 데는 서버에 묻는다", async () => {
    const { device, teamId, teamLog } = setup();
    const line = (index: number) => sealLine({ id: uuid(index), createdAt: new Date().toISOString(), body: { v: 1, record: act(`일 ${index}`) } }, TEAM_KEY, teamId);
    const fill = (from: number, to: number) => {
      for (let start = from; start < to; start += 100) teamLog.append("동료", Array.from({ length: Math.min(100, to - start) }, (_, index) => line(start + index)));
    };
    fill(0, 50);
    const me = device("내 기기");
    await me.start();
    await me.account.readLog(teamId, {});
    fill(50, 2_500);
    expect((await me.account.readLog(teamId, { limit: 3 }))!.map(({ seq }) => seq)).toEqual([2_500, 2_499, 2_498]);
    expect((await me.account.readLog(teamId, { after: 50, limit: 3 }))!.map(({ seq }) => seq)).toEqual([51, 52, 53]);
    expect((await me.account.readLog(teamId, { before: 40, limit: 3 }))!.map(({ seq }) => seq)).toEqual([39, 38, 37]);
  });

  it("녹화의 상태를 묻는다 — 이름표가 아닌 것은 빼고, 겹친 것은 한 번만", async () => {
    const { device, teamId, teamLog } = setup();
    teamLog.replays.set(uuid(1), { recordingId: uuid(1), state: "ended", segmentCount: 3, authorEmail: "a@example.com", viewable: false });
    const me = device("내 기기");
    await me.start();
    expect(await me.account.replayStatuses(teamId, [uuid(1), uuid(1), uuid(2), "../../sync"])).toEqual([
      { recordingId: uuid(1), state: "ended", segmentCount: 3, authorEmail: "a@example.com", viewable: false },
    ]);
  });

  it("열려 있지 않은 팀은 null 이고, 다시 켜도 안 올린 줄은 남아 열리면 올라간다", async () => {
    const { server, device, teamId, teamLog } = setup();
    server.setWrappedKey(teamId, "나", null);
    const me = device("내 기기");
    await me.start();
    expect(await me.account.readLog(teamId, {})).toBeNull();
    expect(await me.account.replayStatuses(teamId, [uuid(1)])).toBeNull();
    me.act(teamAct(teamId, "잠긴 동안"));
    await me.syncLogs();
    me.restart();
    await me.start();
    expect(teamLog.lines).toEqual([]);
    server.setWrappedKey(teamId, "나", wrappedFor(teamId));
    await until(() => teamLog.lines.length === 1);
  });

  it("팀에서 빠지면 그 팀의 로그를 이 기기에서 지운다", async () => {
    const { server, device, teamId } = setup();
    const mate = device("동료 기기", { user: "동료" });
    await mate.start();
    mate.act(teamAct(teamId, "일"));
    await mate.syncLogs();
    await mate.account.readLog(teamId, {});
    await until(() => mate.logFiles.files.has(teamId));
    server.removeMember(teamId, "동료");
    await until(() => !mate.logFiles.files.has(teamId));
  });
});

describe("로그 맞추기 — 고르기", () => {
  it("어디서부터 몇 줄을 달라고 하든, 무엇을 들고 있든 서버에 있는 그대로 준다", async () => {
    const { teamId, device, teamLog } = setup({ holdMs: 60_000 });
    let seed = 7;
    const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const append = (count: number) => {
      const first = teamLog.lines.length + 1;
      const line = (number: number) => ({ id: uuid(number), createdAt: new Date(number * 1_000).toISOString(), body: { v: 1, record: act(`일 ${number}`) } });
      teamLog.append("동료", Array.from({ length: count }, (_, index) => sealLine(line(first + index), TEAM_KEY, teamId)));
    };
    append(430);
    for (let round = 0; round < 12; round += 1) {
      const me = device(`기기 ${round}`);
      await me.start();
      for (let step = 0; step < 8; step += 1) {
        const last = teamLog.lines.length;
        const limit = [undefined, 1, 30, 100, 200][random(5)];
        const place = [{}, { before: 1 + random(last + 5) }, { after: 1 + random(last + 5) }][random(3)] as { before?: number; after?: number };
        const query = { ...place, ...(limit && { limit }) };
        const numbers = (await me.account.readLog(teamId, query))!.map(({ seq }) => seq);
        const all = Array.from({ length: last }, (_, index) => index + 1);
        const wanted = place.after ? all.slice(place.after).slice(0, limit ?? 100) : all.slice(0, (place.before ?? Infinity) - 1).reverse().slice(0, limit ?? 100);
        expect(numbers, JSON.stringify({ round, step, last, query })).toEqual(wanted);
        if (random(4) === 0) append([1, 40, 260][random(3)]);
      }
      me.stop();
    }
  });

  it("서버가 답하지 못하거나 엉뚱한 것을 주면 빈 목록으로 읽지 않고 실패로 알린다", async () => {
    const { teamId, device } = setup({ holdMs: 60_000 });
    const me = device("노트북");
    await me.start();
    for (const answer of [{ status: 503, etag: null, body: null }, { status: 200, etag: null, body: "<html>" }, { status: 200, etag: null, body: { events: null, replays: null } }]) {
      me.intercept = () => Promise.resolve(answer);
      await expect(me.account.readLog(teamId, {})).rejects.toMatchObject({ name: "SyncHttpError", status: answer.status });
      await expect(me.account.replayStatuses(teamId, [uuid(1)])).rejects.toMatchObject({ name: "SyncHttpError", status: answer.status });
    }
    me.intercept = null;
    expect(await me.account.replayStatuses(teamId, ["서버가 모르는 모양의 id"])).toEqual([]);
  });
});

describe("로그 맞추기 — 끊김과 앞단", () => {
  it("실패해도 줄이 남아 다음 판에 가고, 동기화가 실패했다고 하지 않는다", async () => {
    const { device, log } = setup({ holdMs: 20 });
    const laptop = device("노트북");
    let broken = true;
    laptop.intercept = (request, send) => (broken && request.path.includes("/history") ? Promise.resolve({ status: 503, etag: null, body: null }) : send());
    share(laptop);
    laptop.act(act("일"));
    await laptop.start();
    await until(() => laptop.logErrors.length > 0);
    expect([laptop.errors, laptop.problem]).toEqual([[], null]);
    broken = false;
    await until(() => log.lines.length === 1);
  });

  it("답을 못 받아 다시 보내도 서버에는 한 줄이다", async () => {
    const { device, log } = setup({ holdMs: 20 });
    const laptop = device("노트북");
    let lost = 0;
    laptop.intercept = async (request, send) => {
      const answer = await send();
      if (request.method === "POST" && request.path.includes("/events") && lost < 2) {
        lost += 1;
        throw new TypeError("끊김");
      }
      return answer;
    };
    share(laptop);
    laptop.act(act("일"));
    await laptop.start();
    await until(() => lost === 2 && !laptop.logs.hasQueued);
    expect(log.lines).toHaveLength(1);
  });

  it("한 팀이 막혀도 다른 볼트의 로그는 간다", async () => {
    const { device, teamId, log } = setup({ holdMs: 20 });
    const laptop = device("노트북");
    laptop.intercept = (request, send) => (request.path.startsWith(`/teams/${teamId}/sync`) ? Promise.resolve({ status: 500, etag: null, body: null }) : send());
    share(laptop);
    laptop.act(act("일"));
    void laptop.start();
    await until(() => log.lines.length === 1);
    expect(laptop.account.teamStatuses()[teamId].state).toBe("error");
  });

  it("열 수 없는 팀의 로그는 주고받지 않는다", async () => {
    const { server, device, teamId, requests } = setup();
    const at = new Date().toISOString();
    server.writeTeam(teamId, "snippets", { id: "s1", encrypted_payload: sealRecord({ id: "s1", updatedAt: at }, "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA="), updated_at: at });
    const me = device("내 기기");
    await me.start();
    expect(me.account.teamStatuses()[teamId].state).toBe("needs-rejoin");
    me.act(act("일", { metadata: { vaultId: teamId } }));
    await me.account.flushLogs(200);
    expect(requests(/^\/teams\/.*\/events/)).toEqual([]);
    expect([me.logErrors, me.logs.hasQueued]).toEqual([[], true]);
  });

  it("앞단의 본문 한도에 걸리면 줄여 보내고, 혼자서도 너무 큰 줄만 버린다", async () => {
    const { device, log } = setup({ bodyLimit: 9_000 });
    const laptop = device("노트북");
    share(laptop);
    for (let index = 0; index < 30; index += 1) laptop.act(act(`일 ${index}`, { message: index === 10 ? "x".repeat(9_000) : "y".repeat(500) }));
    await laptop.start();
    await until(() => !laptop.logs.hasQueued && log.lines.length > 0);
    await until(() => log.lines.length === 29);
    expect(opened(log.lines, TEST_KEY, "personal")).not.toContain("일 10");
  });

  it("서버가 받을 수 없다는 묶음은 버리고 다음 것을 보낸다", async () => {
    const { server, device, log } = setup();
    server.refuse.add(uuid(1));
    const laptop = device("노트북");
    share(laptop);
    await laptop.start();
    laptop.act(act(uuid(1)));
    await laptop.syncLogs();
    laptop.act(act(uuid(2)));
    await laptop.syncLogs();
    expect(opened(log.lines, TEST_KEY, "personal")).toEqual([uuid(2)]);
    expect(laptop.logs.hasQueued).toBe(false);
  });

  it("로그를 모르는 옛 서버에는 한 번만 물어보고, 줄은 남겨 둔다", async () => {
    const { device, requests } = setup({ noLogs: true, holdMs: 20 });
    const laptop = device("노트북");
    share(laptop);
    laptop.act(act("일"));
    await laptop.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(requests(/history/)).toHaveLength(1);
    expect([laptop.logs.hasQueued, laptop.stops, laptop.errors]).toEqual([true, [], []]);
  });

  it("앞단이 200 으로 다른 것을 돌려주면 빈 로그로 읽지 않는다", async () => {
    const { device, teamId } = setup();
    const me = device("내 기기");
    await me.start();
    me.intercept = (request, send) => (request.path.includes("/events") ? Promise.resolve({ status: 200, etag: null, body: null }) : send());
    await expect(me.account.readLog(teamId, {})).rejects.toThrow();
    me.intercept = null;
    expect(await me.account.readLog(teamId, {})).toEqual([]);
  });

  it("고친 것이 있으면 로그보다 먼저 올린다", async () => {
    const { server, device, log } = setup();
    const laptop = device("노트북");
    for (let index = 0; index < 1_000; index += 1) laptop.records.unshift(act(uuid(index), { createdAt: new Date(index * 1000).toISOString() }));
    const order: string[] = [];
    laptop.intercept = async (request, send) => {
      if (request.method === "POST") order.push(request.path);
      if (order.length === 3) laptop.vaults.personal.vault.put("snippets", "급한 것", { id: "급한 것" });
      return send();
    };
    share(laptop);
    await laptop.start();
    await until(() => log.lines.length === 1_000);
    expect(order.slice(0, 5)).toEqual(["/sync", "/me/history/events", "/me/history/events", "/sync", "/me/history/events"]);
    expect(server.personal("나", "snippets", "급한 것")).toBeDefined();
  });

  it("한 판에 정한 시간만 로그를 맞추고, 나머지는 다음 판에 한다", async () => {
    const { device, log, requests } = setup({ holdMs: 30 });
    const laptop = device("노트북", { timing: { logSliceMs: 0 } });
    for (let index = 0; index < 350; index += 1) laptop.records.unshift(act(uuid(index), { createdAt: new Date(index * 1000).toISOString() }));
    share(laptop);
    laptop.intercept = async (request, send) => {
      if (request.path.includes("/events")) await new Promise((resolve) => setTimeout(resolve, 3));
      return send();
    };
    await laptop.start();
    await until(() => log.lines.length === 350);
    // 묶음 넷 사이마다 감시를 기다렸다.
    expect(requests(/watch$/).length).toBeGreaterThanOrEqual(3);
    // 받는 쪽도 다 받을 때까지는 받는 간격을 기다리지 않고 잇는다.
    const desktop = device("데스크톱", { timing: { logSliceMs: 0, logPollMs: 60_000 } });
    await desktop.start();
    await until(() => shown(desktop).length === 350);
  });
});

describe("로그 맞추기 — 가만히 있을 때와 끌 때", () => {
  it("늘 받아 두는 로그도 정한 간격보다 자주 묻지 않고, 할 일이 없으면 저장하지 않는다", async () => {
    const { device, requests } = setup({ holdMs: 10 });
    const laptop = device("노트북", { timing: { logPollMs: 60_000, quickMs: 0 } });
    share(laptop);
    laptop.act(act("일"));
    await laptop.start();
    await until(() => !laptop.logs.hasQueued);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const [asked, saves] = [requests(/events$/, "GET").length, laptop.logFiles.saves];
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(requests(/events$/, "GET")).toHaveLength(asked);
    expect(asked).toBeLessThanOrEqual(1);
    expect(laptop.logFiles.saves).toBe(saves);
  });

  it("끄기 직전에 남은 줄을 바로 올린다", async () => {
    const { device, log } = setup({ holdMs: 60_000 });
    const laptop = device("노트북");
    share(laptop);
    await laptop.start();
    laptop.act(act("끝낸 일"));
    expect(log.lines).toEqual([]);
    const started = Date.now();
    await laptop.account.flushLogs(3_000);
    expect(log.lines).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(800);
  });

  it("서버가 답하지 않으면 정한 시간만 기다리고, 줄은 다음에 간다", async () => {
    const { device, log } = setup();
    const laptop = device("노트북");
    share(laptop);
    await laptop.start();
    laptop.intercept = (request, send) => (request.path.includes("/events") ? new Promise(() => undefined) : send());
    laptop.act(act("못 올린 일"));
    const started = Date.now();
    await laptop.account.flushLogs(50);
    expect(Date.now() - started).toBeLessThan(1_000);
    laptop.intercept = null;
    laptop.restart();
    await laptop.start();
    await until(() => log.lines.length === 1);
  });

  it("올릴 것이 없거나 멈춰 있으면 바로 끝난다", async () => {
    const { device } = setup();
    const laptop = device("노트북");
    share(laptop);
    await laptop.account.flushLogs(60_000);
    laptop.act(act("일"));
    await laptop.account.flushLogs(60_000);
    expect(laptop.logs.hasQueued).toBe(true);
  });
});
