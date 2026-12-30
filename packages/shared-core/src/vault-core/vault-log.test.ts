import { describe, expect, it } from "vitest";
import type { ActivityLogRecord } from "../models";
import { lineBytes, lineId, type TeamActivityItem } from "./log-lines";
import { VaultLog, type LogPart, type OlderLine, type StoredLog, type VaultLogOptions } from "./vault-log";

const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const time = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const uuid = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

function record(id: string, metadata: Record<string, unknown> | null = null, over: Partial<ActivityLogRecord> = {}): ActivityLogRecord {
  return { id, level: "info", category: "session", kind: "session-lifecycle", message: id, metadata, createdAt: time(0), ...over };
}
const bodyOf = (from: ActivityLogRecord) => ({ v: 1, record: from });

function setup(options: Partial<VaultLogOptions> = {}) {
  const changes: LogPart[] = [];
  const log = new VaultLog({ queueBytes: 1024 * 1024, onChange: (part) => changes.push(part), ...options });
  const add = (from: ActivityLogRecord, phase: "start" | "end" | null) => log.add(from, phase, bodyOf(from));
  const take = (maxBytes = 1024 * 1024) => log.next(maxBytes, 1);
  const takeAll = () => {
    const messages: string[] = [];
    for (let batch = take(); batch; batch = take()) {
      messages.push(...batch.items.map(({ line }) => line.body.record.message));
      batch.finish();
    }
    return messages;
  };
  return { log, add, take, takeAll, changes };
}

/** 서버의 줄. */
function item(seq: number, over: Partial<ActivityLogRecord> = {}, more: { device?: string; at?: string; receivedAt?: string } = {}): TeamActivityItem {
  const at = more.at ?? time(seq);
  const made = record(`일-${seq}`, null, { createdAt: at, ...over });
  const device = more.device ? { id: more.device, name: `${more.device} 컴퓨터` } : undefined;
  return {
    seq,
    id: `줄-${seq}`,
    source: "app",
    authorUserId: "나",
    authorEmail: "me@example.com",
    createdAt: at,
    receivedAt: more.receivedAt ?? at,
    activity: { v: 1, ...(device && { device }), record: made },
    memberChange: null,
    unreadable: null,
  };
}
const items = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => item(from + index));
const seqs = (list: readonly TeamActivityItem[]) => list.map(({ seq }) => seq);

describe("볼트의 로그 — 올릴 줄", () => {
  it("넣은 차례로 100줄씩 주고, 들어간 것만 뺀다", () => {
    const { log, add, take } = setup();
    for (let index = 0; index < 150; index += 1) add(record(uuid(index), null, { kind: "generic", message: String(index) }), null);
    const first = take()!;
    expect(first.items.map(({ line }) => line.body.record.message)).toEqual(Array.from({ length: 100 }, (_, index) => String(index)));
    // 답을 못 받으면 같은 것을 다시 준다.
    expect(take()!.items.map(({ line }) => line.id)).toEqual(first.items.map(({ line }) => line.id));
    first.finish();
    const second = take()!;
    expect(second.items).toHaveLength(50);
    second.finish();
    expect([take(), log.hasQueued]).toEqual([null, false]);
  });

  it("크기로도 자르고, 하나가 그보다 크면 그것 혼자 준다", () => {
    const { add, take } = setup();
    [1, 2, 3].forEach((index) => add(record(uuid(index), { error: "x".repeat(3_000) }, { kind: "generic" }), null));
    const size = take()!.items[0].bytes;
    expect(take(size * 2)!.items).toHaveLength(2);
    expect(take(size * 2 - 1)!.items).toHaveLength(1);
    expect(take(10)!.items).toHaveLength(1);
  });

  it("아직 안 보낸 시작 줄에 녹화가 붙으면 그 줄에 싣는다", () => {
    const { add, take, takeAll } = setup();
    add(record("세션", { status: "connected" }), "start");
    add(record("세션", { status: "connected", recordingId: "r1" }), "start");
    const { items: sent } = take()!;
    expect(sent).toHaveLength(1);
    expect(sent[0].line).toMatchObject({ id: lineId(record("세션"), "start"), body: { record: { metadata: { recordingId: "r1" } } } });
    expect(takeAll()).toEqual(["세션"]);
  });

  it("보낸 뒤에 녹화가 붙으면 새 이름표로 한 번 더 올리고, 다른 고침으로는 다시 올리지 않는다", () => {
    const { add, take } = setup();
    const start = record("세션", { status: "connected" });
    add(start, "start");
    take()!.finish();
    add({ ...start, updatedAt: time(5) }, "start");
    expect(take()).toBeNull();
    const recorded = record("세션", { status: "connected", recordingId: "r1" });
    add(recorded, "start");
    add({ ...recorded, updatedAt: time(6) }, "start");
    const batch = take()!;
    expect(batch.items.map(({ line }) => [line.id, line.createdAt])).toEqual([[lineId(start, "start", "r1"), time(6)]]);
    batch.finish();
    add({ ...recorded, updatedAt: time(7) }, "start");
    expect(take()).toBeNull();
  });

  it("보내는 중인 줄은 고치지 않는다 — 이미 서버에 들어갔을 수 있다", () => {
    const { add, take, takeAll } = setup();
    add(record("세션", { status: "connected" }), "start");
    const sending = take()!;
    add(record("세션", { status: "connected", recordingId: "r1" }), "start");
    expect(sending.items[0].line.body.record.metadata).toEqual({ status: "connected" });
    sending.finish();
    expect(takeAll()).toEqual(["세션"]);
  });

  it("시작과 끝은 다른 줄이다", () => {
    const { add, take } = setup();
    add(record("세션", { status: "connected" }), "start");
    add(record("세션", { status: "closed" }), "end");
    expect(take()!.items.map(({ line }) => line.id)).toEqual([lineId(record("세션"), "start"), lineId(record("세션"), "end")]);
  });

  it("앞선 실행이 남긴 줄도 새 내용으로 바꾼다", () => {
    const before = setup();
    before.add(record("세션", { status: "connected" }), "start");
    const { add, take } = setup({ stored: JSON.parse(JSON.stringify(before.log.stored())) as StoredLog });
    add(record("세션", { status: "connected", recordingId: "r1" }), "start");
    expect(take()!.items.map(({ line }) => line.body.record.metadata)).toEqual([{ status: "connected", recordingId: "r1" }]);
  });

  it("정한 크기를 넘으면 오래된 것부터, 넘는 만큼만 버린다", () => {
    const line = (index: number) => record(uuid(index), null, { kind: "generic", message: `일 ${index}` });
    const size = lineBytes({ id: uuid(0), createdAt: time(0), body: bodyOf(line(0)) });
    const { add, takeAll } = setup({ queueBytes: size * 3 });
    [0, 1, 2].forEach((index) => add(line(index), null));
    add(line(3), null);
    expect(takeAll()).toEqual(["일 1", "일 2", "일 3"]);
  });
});

describe("볼트의 로그 — 켜기 전부터 있던 기록", () => {
  const older = (count: number): OlderLine[] =>
    Array.from({ length: count }, (_, index) => {
      const made = record(uuid(index), null, { kind: "generic", message: `옛 ${index}` });
      return { position: String(index).padStart(5, "0"), line: () => ({ id: made.id, createdAt: made.createdAt, body: bodyOf(made) }) };
    }).reverse();

  it("새 줄을 먼저 올리고, 그다음 옛것을 오래된 것부터 100줄씩 올린다", () => {
    const { log, add, takeAll, take } = setup({ olderLines: () => older(130) });
    add(record("새 일", null, { kind: "generic" }), null);
    const messages = takeAll();
    expect(messages[0]).toBe("새 일");
    expect(messages.slice(1)).toEqual(Array.from({ length: 130 }, (_, index) => `옛 ${index}`));
    expect(log.stored().own.shared).toEqual({ epoch: 1, through: "00129", done: true });
    expect(take()).toBeNull();
  });

  it("도중에 껐다 켜면 올린 데서 잇는다", () => {
    const before = setup({ olderLines: () => older(130) });
    before.take()!.finish();
    const { takeAll } = setup({ olderLines: () => older(130), stored: before.log.stored() });
    expect(takeAll()).toEqual(Array.from({ length: 30 }, (_, index) => `옛 ${100 + index}`));
  });

  it("세대가 바뀌면 처음부터 다시 올린다", () => {
    const { log, takeAll } = setup({ olderLines: () => older(3) });
    expect(takeAll()).toHaveLength(3);
    const again = log.next(1024 * 1024, 2)!;
    expect(again.items).toHaveLength(3);
    again.finish();
    expect(log.stored().own.shared).toMatchObject({ epoch: 2, done: true });
  });

  it("껐다 다시 켜면 처음부터 맞추고, 끄는 사이 보내던 것은 아무것도 바꾸지 않는다", () => {
    const { log, add, take, takeAll } = setup({ olderLines: () => older(130) });
    const sending = take()!;
    add(record("버려질 일", null, { kind: "generic" }), null);
    log.stopSending();
    sending.finish();
    expect(log.stored().own).toMatchObject({ queue: [], shared: null });
    expect(takeAll()).toHaveLength(130);
  });

  it("올리는 중에 기록을 지우면 남은 옛것은 올리지 않는다", () => {
    let left = older(130);
    const { log, take, takeAll } = setup({ olderLines: () => left });
    take()!.finish();
    left = [];
    log.clear(time(10));
    expect(takeAll()).toEqual([]);
  });

  it("올릴 옛것이 없으면 그대로 끝난다", () => {
    const { log, take } = setup({ olderLines: () => [] });
    expect(take()).toBeNull();
    expect(log.stored().own.shared).toMatchObject({ done: true });
  });
});

describe("볼트의 로그 — 받은 줄", () => {
  it("뒤와 앞으로 이어 들고, 화면이 달라는 만큼 준다", () => {
    const { log } = setup();
    log.receive(items(101, 300), false);
    expect([log.from, log.to, log.whole, log.full]).toEqual([101, 300, false, false]);
    log.receive(items(301, 305), log.whole);
    log.receive(items(1, 100), true);
    expect([log.from, log.to, log.whole, log.full]).toEqual([1, 305, true, true]);
    expect(seqs(log.page({ limit: 3 }))).toEqual([305, 304, 303]);
    expect(seqs(log.page({ before: 303, limit: 2 }))).toEqual([302, 301]);
    expect(seqs(log.page({ after: 300, limit: 3 }))).toEqual([301, 302, 303]);
    expect(seqs(log.page({ after: 305 }))).toEqual([]);
    expect(log.page({})).toHaveLength(100);
  });

  it("같은 쪽을 두 번 받아도 한 번만 든다", () => {
    const { log, changes } = setup();
    log.receive(items(5, 8), false);
    log.receive(items(6, 9), false);
    expect(changes).toEqual(["received", "received"]);
    log.receive(items(5, 9), false);
    expect(changes).toHaveLength(2);
    log.receive(items(2, 5), false);
    expect(seqs(log.lines)).toEqual([9, 8, 7, 6, 5, 4, 3, 2]);
  });

  it("빈 로그는 다 받은 것이다", () => {
    const { log, changes } = setup();
    log.receive([], true);
    expect([log.to, log.whole]).toEqual([0, true]);
    changes.length = 0;
    log.receive([], true);
    expect(changes).toEqual([]);
  });

  it("가장 나중 1만 번호만 든다", () => {
    const { log } = setup();
    log.receive(items(1, 9_999), true);
    expect([log.from, log.whole]).toEqual([1, true]);
    log.receive(items(10_000, 10_002), log.whole);
    expect([log.from, log.to, log.whole, log.full]).toEqual([3, 10_002, false, true]);
    expect(log.lines).toHaveLength(10_000);
  });

  it("이 기기가 남긴 줄은 두지 않되 번호는 받은 것으로 센다", () => {
    const { log } = setup({ deviceId: "여기" });
    log.receive([item(1, {}, { device: "여기" }), item(2, {}, { device: "저기" }), item(3, {}, { device: "여기" })], true);
    expect(seqs(log.lines)).toEqual([2]);
    expect([log.from, log.to]).toEqual([1, 3]);
    expect(log.devices).toEqual({ 저기: { name: "저기 컴퓨터", platform: null, lastSeenAt: time(2) } });
  });

  it("다른 기기는 가장 나중에 남긴 때로 적는다", () => {
    const { log } = setup({ deviceId: "여기" });
    log.receive([item(1, {}, { device: "저기", at: time(9) }), item(2, {}, { device: "저기", at: time(4) })], true);
    expect(log.devices.저기.lastSeenAt).toBe(time(9));
    log.receive([item(3, {}, { device: "저기", at: time(20) }), item(4, {}, { device: "셋째", at: time(5) })], true);
    expect([log.devices.저기.lastSeenAt, log.devices.셋째.lastSeenAt]).toEqual([time(20), time(5)]);
    // 새 줄이 와도 앞서 안 기기는 남는다.
    log.receive([item(5, {}, { device: "넷째" })], true);
    expect(Object.keys(log.devices).sort()).toEqual(["넷째", "셋째", "저기"].sort());
  });

  it("기록을 지우면 그 전의 줄은 다시 들지 않고, 거슬러 받는 것도 거기서 멈춘다", () => {
    const { log } = setup();
    log.receive(items(1, 4), true);
    log.clear(time(10));
    expect([log.lines.length, log.to, log.whole]).toEqual([0, 4, true]);
    // 끊겨 있던 기기가 지우기 전의 일을 늦게 올렸다.
    log.receive([item(5, {}, { at: time(3), receivedAt: time(30) }), item(6, {}, { at: time(30) })], log.whole);
    expect(seqs(log.lines)).toEqual([6]);
    // 로그아웃해 받은 것을 지워도 지운 때는 남는다.
    const { log: again } = setup({ stored: { own: log.stored().own } });
    again.receive([item(5, {}, { at: time(3), receivedAt: time(30) }), item(6, {}, { at: time(30) })], false);
    expect([seqs(again.lines), again.full]).toEqual([[6], false]);
    again.receive(items(3, 4), false);
    expect([seqs(again.lines), again.full]).toEqual([[6], true]);
  });

  it("받은 것을 놓으면 줄·기기·녹화가 모두 비고, 다시 받을 수 있다", () => {
    const { log } = setup({ deviceId: "여기" });
    const line = item(1, { metadata: { recordingId: uuid(1) } }, { device: "저기" });
    log.receive([line], true);
    log.noteReplays([uuid(1)], [], NOW);
    log.dropReceived();
    expect([log.from, log.to, log.lines.length, log.devices, log.replay(uuid(1)), log.full]).toEqual([0, 0, 0, {}, undefined, false]);
    log.receive([line], true);
    expect([seqs(log.lines), Object.keys(log.devices), log.full]).toEqual([[1], ["저기"], true]);
  });
});

describe("볼트의 로그 — 녹화", () => {
  const recorded = (seq: number, recording: number, minutes: number) => item(seq, { metadata: { recordingId: uuid(recording) } }, { at: time(minutes) });
  const status = (recording: number, state: "live" | "ended", segmentCount = 1) => ({ recordingId: uuid(recording), state, segmentCount, authorEmail: "", viewable: true });

  it("모르는 것과 아직 안 끝난 것만 묻는다 — 최근 것은 늘, 옛것은 30분마다", () => {
    const { log } = setup();
    log.receive([recorded(1, 1, -300), recorded(2, 2, -299), recorded(3, 3, -5), recorded(4, 4, -4), item(5)], true);
    const all = [4, 3, 2, 1].map(uuid);
    expect(log.replaysToCheck(NOW)).toEqual(all);
    log.noteReplays(all, [status(1, "ended"), status(3, "live")], NOW);
    // 2 는 아직 없고 오래됐다. 3 은 올라오는 중, 4 는 아직 없지만 최근이다.
    expect(log.replaysToCheck(NOW)).toEqual([uuid(4), uuid(3)]);
    expect(log.replaysToCheck(NOW + 29 * 60_000)).toEqual([uuid(4), uuid(3)]);
    expect(log.replaysToCheck(NOW + 30 * 60_000)).toEqual([uuid(4), uuid(3), uuid(2)]);
  });

  it("달라진 것이 없으면 저장하지 않는다", () => {
    const { log, changes } = setup();
    log.receive([recorded(1, 1, -5)], true);
    log.noteReplays([uuid(1)], [status(1, "live", 2)], NOW);
    changes.length = 0;
    log.noteReplays([uuid(1)], [status(1, "live", 2)], NOW + 1);
    expect([changes, log.replay(uuid(1))?.checkedAt]).toEqual([[], NOW + 1]);
    // 하나라도 달라지면 저장하고, 이번에 묻지 않은 것은 그대로다.
    log.noteReplays([uuid(2)], [], NOW + 1);
    log.noteReplays([uuid(1), uuid(3)], [status(1, "live", 3)], NOW + 2);
    expect(changes).toEqual(["received", "received"]);
    expect(log.replay(uuid(1))).toEqual({ state: "live", segmentCount: 3, checkedAt: NOW + 2 });
    expect([log.replay(uuid(2))?.state, log.replay(uuid(3))?.state]).toEqual(["missing", "missing"]);
  });

  it("같은 일의 새 줄이 오면 그 녹화를 다시 묻는다", () => {
    const { log } = setup();
    log.receive([recorded(1, 1, -300)], true);
    log.noteReplays([uuid(1)], [], NOW);
    expect(log.replaysToCheck(NOW)).toEqual([]);
    log.receive([recorded(2, 1, -299)], true);
    expect(log.replaysToCheck(NOW)).toEqual([uuid(1)]);
  });
});
