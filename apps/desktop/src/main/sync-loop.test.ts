import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyMergeToSyncOutbox,
  enqueueSyncOutbox,
  mergeRemoteRecords,
  PERSONAL_VAULT,
  pullBeforeSave,
  removeSentSyncOutbox,
  resetSyncPushBatchBytes,
  SyncRejectedError,
  SyncStopError,
  parseTeamList,
  SyncTooLargeError,
  type SyncLoop,
  type SyncLoopTiming,
  type SyncOutboxEntry,
  type SyncRecord,
  type SyncVault,
} from "@shared";

import { FakeSyncDevice, FAST_TIMING, waitUntil } from "./sync-loop-device.test-support";
import { FakeSyncServer } from "./sync-loop-server.test-support";

/*
 * 동기화 루프(shared-core) — 감지 → 올리기 → 받기의 되풀이 하나. 가짜 서버(서버 규칙 그대로, 옛 서버 모드 포함)에 가짜 기기를
 * 붙여, 꼭 있어야 하는 넷(대기열, 나중 시각이 이김 + 쓸 때 시각, 키 바뀜·팀 빠짐 멈춤, 옛 서버의 통째 답)과 끊김·데이터 양을 본다.
 */

const P = PERSONAL_VAULT;
const team = (teamId: string): SyncVault => ({ kind: "team", teamId });
const mine = (teamId: string): SyncVault => ({ kind: "teamMine", teamId });

const devices: FakeSyncDevice[] = [];
function device(server: FakeSyncServer, userId: string, timing?: Partial<SyncLoopTiming>): FakeSyncDevice {
  const created = new FakeSyncDevice(server, userId, timing);
  devices.push(created);
  return created;
}
/** 쉬면 안 되는 자리에서 쉬면 시험이 시간을 넘기게. 첫 감시는 팀 쪽 상태를 몰라 바로 답이 오므로 그 뒤만 짧게 쉰다. */
const SLOW_RETRY: Partial<SyncLoopTiming> = { ...FAST_TIMING, retryMs: [20, 30_000], noProgressMs: 30_000 };

async function startAll(...list: FakeSyncDevice[]): Promise<void> {
  for (const item of list) {
    item.loop.start();
  }
  for (const item of list) {
    await item.loop.settled();
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  for (const item of devices.splice(0)) {
    item.loop.stop();
  }
  resetSyncPushBatchBytes();
});

describe("mergeRemoteRecords — 레코드마다 나중 시각이 이긴다", () => {
  const T1 = "2026-11-23T01:00:00.000Z";
  const T2 = "2026-11-23T02:00:00.000Z";
  const record = (id: string, at: string, deleted = false): SyncRecord => ({
    id,
    encrypted_payload: deleted ? "" : `v-${id}-${at}`,
    updated_at: at,
    deleted_at: deleted ? at : null,
  });
  const merge = (
    remote: SyncRecord[],
    local: Record<string, string>,
    outbox: SyncOutboxEntry[] = [],
    options: { full?: boolean; writable?: boolean } = {},
  ) =>
    mergeRemoteRecords({
      remote: { hosts: remote },
      full: options.full ?? false,
      outbox,
      writable: options.writable ?? true,
      localTime: (_kind, id) => local[id] ?? null,
      localRecords: () => Object.keys(local).map((id) => ({ kind: "hosts", id })),
    });
  const upsert = (id: string, seq = 1): SyncOutboxEntry => ({ kind: "hosts", id, op: "upsert", seq });
  const remove = (id: string, deletedAt: string, seq = 1): SyncOutboxEntry => ({ kind: "hosts", id, op: "delete", deletedAt, seq });
  const ids = (list: Array<{ id?: string; record?: SyncRecord }>) => list.map((item) => item.record?.id ?? item.id);

  it("받은 것이 새로우면 받고, 로컬이 새로우면 대기열에 넣고, 같은 시각이면(내 올리기의 메아리) 그대로 둔다", () => {
    expect(ids(merge([record("h", T2)], { h: T1 }).take)).toEqual(["h"]);
    const localNewer = merge([record("h", T1)], { h: T2 });
    expect(localNewer.take).toEqual([]);
    expect(localNewer.enqueue).toEqual([{ kind: "hosts", id: "h" }]);
    expect(merge([record("h", T1)], { h: T1 })).toEqual({ take: [], drop: [], enqueue: [], remove: [] });
    expect(ids(merge([record("new", T1)], {}).take)).toEqual(["new"]);
  });

  it("못 올린 변경은 받은 것보다 새로우면 남고, 옛것이면 받은 것이 이기고 대기열에서 빠진다 — 지움도 그 시각으로 견준다", () => {
    expect(merge([record("h", T1)], { h: T2 }, [upsert("h")])).toEqual({ take: [], drop: [], enqueue: [], remove: [] });
    const remoteWins = merge([record("h", T2)], { h: T1 }, [upsert("h")]);
    expect(ids(remoteWins.take)).toEqual(["h"]);
    expect(remoteWins.drop).toEqual([upsert("h")]);
    expect(merge([record("h", T1)], {}, [remove("h", T2)]).take).toEqual([]);
    const editAfterDelete = merge([record("h", T2)], {}, [remove("h", T1)]);
    expect(ids(editAfterDelete.take)).toEqual(["h"]);
    expect(editAfterDelete.drop).toEqual([remove("h", T1)]);
  });

  it("받은 지움은 로컬이 옛것이면 지우고, 로컬에 없으면 할 일이 없다", () => {
    expect(ids(merge([record("h", T2, true)], { h: T1 }).take)).toEqual(["h"]);
    expect(merge([record("gone", T2, true)], {}).take).toEqual([]);
  });

  it("통째 답에 없는 로컬 레코드는 서버에 없는 것 — 대기열에 넣는다(이미 있으면 그대로)", () => {
    const result = merge([record("a", T1)], { a: T1, onlyLocal: T1, queued: T1 }, [upsert("queued")], { full: true });
    expect(result.enqueue).toEqual([{ kind: "hosts", id: "onlyLocal" }]);
    expect(merge([], { onlyLocal: T1 }, [], { full: false }).enqueue).toEqual([]);
  });

  it("읽기 전용 볼트는 서버 것을 그대로 따른다 — 못 올린 변경은 버리고 서버에 없는 로컬 레코드는 지운다", () => {
    const result = merge([record("a", T1), record("b", T2)], { a: T2, b: T2, onlyLocal: T1 }, [upsert("a")], {
      full: true,
      writable: false,
    });
    expect(ids(result.take)).toEqual(["a"]);
    expect(result.drop).toEqual([upsert("a")]);
    expect(result.remove).toEqual([{ kind: "hosts", id: "onlyLocal" }]);
    expect(result.enqueue).toEqual([]);
  });

  it("대기열은 (종류, id)마다 마지막 변경 하나이고, 올리는 사이 다시 고친 줄은 '보냈다'로 지우지 않는다", () => {
    let outbox = enqueueSyncOutbox([], [{ kind: "hosts", id: "h", op: "upsert" }]);
    const sent = [...outbox];
    outbox = enqueueSyncOutbox(outbox, [{ kind: "hosts", id: "h", op: "delete", deletedAt: T2 }]);
    expect(outbox).toEqual([{ kind: "hosts", id: "h", op: "delete", deletedAt: T2, seq: 2 }]);
    expect(removeSentSyncOutbox(outbox, sent)).toEqual(outbox);
    expect(removeSentSyncOutbox(outbox, outbox)).toEqual([]);
    // 비었다가 다시 넣으면 seq 는 1 부터다 — 같은 볼트의 올리기와 받기는 겹치지 않고, 올리는 사이의 편집은 보낸 줄을 보고 더 큰
    // seq 를 받으므로 안전하다.
    expect(applyMergeToSyncOutbox(outbox, { drop: outbox, enqueue: [{ kind: "hosts", id: "x" }] })).toEqual([
      { kind: "hosts", id: "x", op: "upsert", seq: 1 },
    ]);
  });
});

describe("동기화 루프", () => {
  it("한 기기의 편집이 감시로 다른 기기에 닿고, 받는 쪽은 바뀐 것만 받는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    const b = device(server, "u");
    await startAll(a, b);
    a.edit(P, "hosts", "h0", "zero");
    await waitUntil(() => b.value(P, "hosts", "h0") === "zero", "B gets h0");
    await b.loop.settled();

    const mark = server.log.length;
    a.edit(P, "hosts", "h1", "one");
    await waitUntil(() => b.value(P, "hosts", "h1") === "one", "B gets h1");
    const pulls = server.log.slice(mark).filter((entry) => entry.user === "u" && entry.full !== undefined);
    expect(pulls.length).toBeGreaterThan(0);
    for (const pull of pulls) {
      expect(pull).toMatchObject({ full: false });
      expect(pull.records).toBeLessThanOrEqual(1);
    }
    expect(b.changed).toContain("personal");
  });

  it("한 번 맞추기를 마치면 알린다 — 실패한 동안은 알리지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    let idle = 0;
    a.onIdle = () => (idle += 1);
    await startAll(a);
    expect(idle).toBe(1);
    a.offline = true;
    a.edit(P, "hosts", "h", "x");
    await waitUntil(() => a.errors.length > 0, "fails offline");
    expect(idle).toBe(1);
    a.offline = false;
    a.loop.wake("reconnect");
    await waitUntil(() => idle === 2, "idle after reconnect");
  });

  it("끊긴 동안 고친 것(고침·지움)은 대기열에 남았다가 다시 이어지면 올라간다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    const b = device(server, "u");
    await startAll(a, b);
    a.edit(P, "hosts", "old", "bye");
    await waitUntil(() => b.value(P, "hosts", "old") === "bye", "B gets the record to delete");

    a.offline = true;
    a.edit(P, "hosts", "h1", "x");
    a.edit(P, "hosts", "h2", "y");
    a.remove(P, "hosts", "old");
    await waitUntil(() => a.errors.length >= 2, "A fails while offline");
    expect(a.outbox(P)).toHaveLength(3);

    a.offline = false;
    a.loop.wake("reconnect");
    await waitUntil(
      () => b.value(P, "hosts", "h2") === "y" && b.value(P, "hosts", "h1") === "x" && b.value(P, "hosts", "old") === undefined,
      "B gets the offline edits",
    );
    await waitUntil(() => a.outbox(P).length === 0, "A's queue drains");
    expect(a.stops).toEqual([]);
  });

  it("시계가 느린 기기도 마지막에 고치면 이긴다 — 쓸 때 시각을 그 레코드의 마지막 시각 뒤로 잡는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const fast = device(server, "u");
    const slow = device(server, "u");
    fast.clockSkewMs = 60 * 60 * 1000;
    await startAll(fast, slow);
    fast.edit(P, "hosts", "h", "from-fast");
    await waitUntil(() => slow.value(P, "hosts", "h") === "from-fast", "slow device gets the fast edit");

    slow.edit(P, "hosts", "h", "from-slow");
    await waitUntil(() => fast.value(P, "hosts", "h") === "from-slow", "fast device gets the later edit");
    expect(server.personal("u", "hosts", "h")?.encrypted_payload).toMatch(/\|from-slow$/);
  });

  it("로컬 편집으로 깨웠는데 올릴 것이 없으면 묻지 않는다 — 남의 변경은 감시가 알린다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    await startAll(a);
    const mark = server.log.length;
    a.loop.wake("localEdit", P);
    await a.loop.settled();
    expect(server.log.slice(mark).filter((entry) => entry.path !== "/sync/watch")).toEqual([]);
    a.edit(P, "hosts", "h", "x");
    await waitUntil(() => server.personal("u", "hosts", "h") !== undefined, "the edit goes up");
    // 올렸으면 받는다(내 올리기가 되돌아온 것으로 커서를 잇는다).
    expect(server.log.slice(mark).some((entry) => entry.method === "GET" && entry.path === "/sync")).toBe(true);
  });

  it("올리는 사이 다시 고친 것도 잃지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    await startAll(a);
    let release: (() => void) | null = null;
    server.beforeWrite = () => new Promise<void>((resolve) => (release = resolve));
    a.edit(P, "hosts", "h", "v1");
    await waitUntil(() => release !== null, "the first push is in flight");
    a.edit(P, "hosts", "h", "v2");
    server.beforeWrite = null;
    release!();
    await waitUntil(() => /\|v2$/.test(server.personal("u", "hosts", "h")?.encrypted_payload ?? ""), "the second edit reaches the server");
    await waitUntil(() => a.outbox(P).length === 0, "the queue drains");
  });

  it("처음 맞출 때 서버에 없는 로컬 레코드(대기열 없이 있던 것 — 출시된 앱의 데이터)는 올라간다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    a.records(P).set("hosts\0legacy", { kind: "hosts", id: "legacy", value: "kept", updatedAt: "2026-01-01T00:00:00.000Z" });
    await startAll(a);
    await waitUntil(() => server.personal("u", "hosts", "legacy") !== undefined, "the legacy record goes up");
    expect(a.outbox(P)).toEqual([]);
  });

  it("처음 맞추는 기기는 받은 뒤 서버에 없는 로컬 레코드를 같은 판에서 올리고, 그 판에 다시 받지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    a.edit(P, "hosts", "h1", "box", { wake: false });

    await startAll(a);

    const personal = (method: string) => server.log.filter((entry) => entry.method === method && entry.path === "/sync");
    expect(personal("GET")).toHaveLength(1);
    expect(personal("POST")).toHaveLength(1);
    expect(server.personal("u", "hosts", "h1")).toBeDefined();
  });

  it("다른 기기에서 동기화 암호를 바꾸면 섞어 쓰지 않고 멈춘다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    const b = device(server, "u");
    await startAll(a, b);
    a.edit(P, "hosts", "h", "old-key");
    await waitUntil(() => b.value(P, "hosts", "h") === "old-key", "B gets the record");

    server.resetVault("u");
    server.writePersonal("u", "hosts", { id: "fresh", encrypted_payload: "p-2|new-key", updated_at: new Date().toISOString() });
    await waitUntil(() => a.stops.length > 0 && b.stops.length > 0, "both devices stop");
    expect(a.stops).toEqual([{ reason: "keyChanged" }]);
    expect(b.stops).toEqual([{ reason: "keyChanged" }]);
    expect(b.value(P, "hosts", "fresh")).toBeUndefined();
    expect(server.personal("u", "hosts", "h")).toBeUndefined();
  });

  it("서버에 새 키의 레코드가 없어도, 옛 키로 올리면 서버가 거절(409)하고 루프는 멈춘다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    await startAll(a);
    a.edit(P, "hosts", "h", "old-key");
    await waitUntil(() => server.personal("u", "hosts", "h") !== undefined, "the record goes up");
    await a.loop.settled();

    server.resetVault("u");
    a.edit(P, "hosts", "h", "still-old-key");
    await waitUntil(() => a.stops.length > 0, "the loop stops");
    expect(a.stops).toEqual([{ reason: "keyChanged" }]);
    expect(server.personal("u", "hosts", "h")).toBeUndefined();
  });

  it("처음 맞추는 기기는 받기부터 한다 — 서버가 더 새로운 레코드의 옛 사본을 올리지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    server.writePersonal("u", "hosts", { id: "h", encrypted_payload: "p-1|server", updated_at: "2026-11-23T05:00:00.000Z" });
    const a = device(server, "u");
    a.records(P).set("hosts\0h", { kind: "hosts", id: "h", value: "stale", updatedAt: "2026-11-23T01:00:00.000Z" });
    a.outboxes.set("personal", enqueueSyncOutbox([], [{ kind: "hosts", id: "h", op: "upsert" }]));
    await startAll(a);
    expect(a.value(P, "hosts", "h")).toBe("server");
    expect(a.outbox(P)).toEqual([]);
    expect(server.log.filter((entry) => entry.method === "POST")).toEqual([]);
  });

  it("로그인이 끝나면 모두 멈추고 더 묻지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    await startAll(a);
    server.revoked.add("u");
    a.edit(P, "hosts", "h", "x");
    await waitUntil(() => a.stops.length > 0, "the loop stops");
    expect(a.stops).toEqual([{ reason: "auth" }]);
    const asked = server.log.length;
    await sleep(300);
    expect(server.log.length).toBe(asked);
  });

  it("옛 서버(since·팀을 모름)는 통째 답으로 맞추고, 앞단이 ETag 를 지워도 쉬지 않고 받지 않는다", async () => {
    const server = new FakeSyncServer({ old: true, stripEtag: true });
    server.addUser("u");
    const a = device(server, "u");
    const b = device(server, "u");
    await startAll(a, b);
    a.edit(P, "hosts", "h", "x");
    await waitUntil(() => b.value(P, "hosts", "h") === "x", "B gets the edit from an old server");
    await b.loop.settled();
    await sleep(100);

    const mark = server.log.length;
    await sleep(700);
    const idle = server.log.slice(mark);
    expect(idle.filter((entry) => entry.path === "/sync").length).toBe(0);
    expect(idle.filter((entry) => entry.path === "/sync/watch").length).toBeLessThanOrEqual(10);
    expect(a.stops).toEqual([]);
    expect(b.teamList).toEqual([]);
  });

  it("감시를 모르는 아주 옛 서버는 잠시마다 받는다", async () => {
    const server = new FakeSyncServer({ old: true, noWatch: true });
    server.addUser("u");
    const a = device(server, "u");
    const b = device(server, "u");
    await startAll(a, b);
    const mark = server.log.length;
    a.edit(P, "hosts", "h", "x");
    await waitUntil(() => b.value(P, "hosts", "h") === "x", "B polls the change");
    await sleep(600);
    const pulls = server.log.slice(mark).filter((entry) => entry.method === "GET" && entry.path === "/sync");
    expect(pulls.length).toBeLessThanOrEqual(12);
  });

  it("앞단이 If-None-Match 를 떼어 내 감시가 바로 끝나도 쉬지 않고 묻지 않는다", async () => {
    const server = new FakeSyncServer({ dropIfNoneMatch: true });
    server.addUser("u");
    const a = device(server, "u");
    await startAll(a);
    const mark = server.log.length;
    await sleep(600);
    expect(server.log.slice(mark).length).toBeLessThanOrEqual(15);
    a.edit(P, "hosts", "h", "x");
    await waitUntil(() => server.personal("u", "hosts", "h") !== undefined, "the edit still goes up");
  });

  it("올리기의 답이 오지 않으면 상한까지만 기다렸다 다시 올리고, 그 뒤로 남의 변경도 받는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u", { ...FAST_TIMING, requestTimeoutMs: 200 });
    const b = device(server, "u");
    await startAll(a, b);
    // 첫 올리기의 답만 끝내 오지 않는다(와이파이가 바뀌며 끊긴 연결).
    server.beforeWrite = () => {
      server.beforeWrite = null;
      return new Promise<void>(() => undefined);
    };

    a.edit(P, "hosts", "mine", "x");
    await waitUntil(() => server.personal("u", "hosts", "mine") !== undefined, "the second push gets through");
    expect(a.errors.map((error) => (error as Error).name)).toEqual(["SyncTimeoutError"]);

    b.edit(P, "hosts", "theirs", "y");
    await waitUntil(() => a.value(P, "hosts", "theirs") === "y", "A keeps receiving");
    expect(a.outbox(P)).toEqual([]);
  });

  it("느린 연결로 큰 것을 받는 중이면 상한을 늘려 끝내 받는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    server.writePersonal("u", "hosts", { id: "h", encrypted_payload: "p-1|big", updated_at: "2026-11-23T05:00:00.000Z" });
    const a = device(server, "u", { ...FAST_TIMING, requestTimeoutMs: 200 });
    const handle = server.handle.bind(server);
    vi.spyOn(server, "handle").mockImplementation(async (user, request) => {
      const response = await handle(user, request);
      if (request.method === "GET" && request.path.startsWith("/sync?")) await sleep(500);
      return response;
    });

    a.loop.start();
    await waitUntil(() => a.value(P, "hosts", "h") === "big", "the slow pull finishes");
    expect(a.errors.map((error) => (error as Error).name)).toEqual(["SyncTimeoutError", "SyncTimeoutError"]);
    a.loop.stop();
  });

  it("큰 올리기는 나눠 보내고, 하나만으로도 앞단 한도를 넘는 레코드는 알리고 대기열에서 뺀다", async () => {
    const server = new FakeSyncServer({ bodyLimit: 2_000 });
    server.addUser("u");
    const a = device(server, "u");
    await startAll(a);
    a.offline = true;
    for (let index = 0; index < 30; index += 1) {
      a.edit(P, "hosts", `h${index}`, "x".repeat(80), { wake: false });
    }
    a.edit(P, "hosts", "huge", "y".repeat(5_000), { wake: false });
    a.offline = false;
    a.loop.wake("reconnect");
    await waitUntil(() => a.outbox(P).length === 0, "the queue drains");
    for (let index = 0; index < 30; index += 1) {
      expect(server.personal("u", "hosts", `h${index}`)).toBeDefined();
    }
    expect(server.personal("u", "hosts", "huge")).toBeUndefined();
    const tooLarge = a.errors.find((error) => error instanceof SyncTooLargeError) as SyncTooLargeError | undefined;
    expect(tooLarge?.records.map((record) => record.id)).toEqual(["huge"]);
    expect(server.log.filter((entry) => entry.method === "POST" && entry.status === 202).length).toBeGreaterThan(1);
  });

  it("서버가 받지 않을 모양의 레코드(시각이 RFC3339 가 아님)는 보내지 않고 대기열에서 뺀다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    await startAll(a);
    a.records(P).set("hosts\0broken", { kind: "hosts", id: "broken", value: "x", updatedAt: "2026-10-23 09:29:00" });
    a.outboxes.set("personal", enqueueSyncOutbox(a.outbox(P), [{ kind: "hosts", id: "broken", op: "upsert" }]));
    a.edit(P, "hosts", "fine", "ok");
    await waitUntil(() => server.personal("u", "hosts", "fine") !== undefined, "the good edit goes up");
    await a.loop.settled();
    expect(server.personal("u", "hosts", "broken")).toBeUndefined();
    expect(server.log.some((entry) => entry.status === 400)).toBe(false);
    expect(a.outbox(P)).toEqual([]);
    expect(a.errors).toEqual([]);
    expect(a.stops).toEqual([]);
  });

  it("서버가 받지 않은 묶음(400)은 버리고 알린 뒤 나머지는 이어 간다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    server.refuse.add("refused");
    const a = device(server, "u");
    await startAll(a);
    a.edit(P, "hosts", "refused", "x");
    await waitUntil(() => a.errors.some((error) => error instanceof SyncRejectedError), "the refusal is reported");
    a.edit(P, "hosts", "fine", "ok");
    await waitUntil(() => server.personal("u", "hosts", "fine") !== undefined, "the next edit goes up");
    expect(server.personal("u", "hosts", "refused")).toBeUndefined();
    expect(a.outbox(P)).toEqual([]);
    expect(a.stops).toEqual([]);
  });

  it("판이 실패하면 기다리던 쪽(settled)을 깨운다 — 끊긴 동안 부른 쪽이 다시 이어질 때까지 멈추지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    await startAll(a);
    a.offline = true;
    a.loop.wake("reconnect");
    const outcome = await Promise.race([
      a.loop.settled().then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("stuck"), 2000)),
    ]);
    expect(outcome).toBe("settled");
    expect(a.errors.length).toBeGreaterThan(0);
    a.offline = false;
    a.edit(P, "hosts", "after", "ok");
    await waitUntil(() => server.personal("u", "hosts", "after") !== undefined, "it recovers once back online");
  });

  // 계정을 바꾸거나 볼트를 다시 열 때다. 앞 판은 하던 저장을 마치고서야 끝나는데, 그 끝이 새 루프의 끝으로 알려지면 부른 쪽이 아직
  // 받지 않은 상태를 본다.
  it("멈추고 바로 다시 띄우면, 늦게 끝난 앞 판이 새 루프를 기다리는 쪽을 풀지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const writer = device(server, "u");
    const reader = device(server, "u");
    writer.edit(P, "hosts", "h1", "값");
    await startAll(writer);
    writer.loop.stop();

    // 받기의 답을 하나씩 붙들어 둔다.
    const held: Array<() => void> = [];
    const handle = server.handle.bind(server);
    server.handle = async (userId, request) => {
      if (request.method === "GET" && /^\/sync(\?|$)/.test(request.path)) {
        await new Promise<void>((resolve) => held.push(resolve));
      }
      return handle(userId, request);
    };
    reader.loop.start();
    await waitUntil(() => held.length === 1, "the first pull");
    reader.loop.stop();
    reader.loop.start();
    await waitUntil(() => held.length === 2, "the pull of the new loop");
    let settled = false;
    const waiting = reader.loop.settled().then(() => {
      settled = true;
    });

    held[0]();
    await sleep(30);
    expect(settled).toBe(false);
    held[1]();
    await waiting;
    expect(reader.value(P, "hosts", "h1")).toBe("값");
  });

  it("다시 이어진 뒤에는 쉬지 않고 끝까지 맞춘 다음에 기다리던 쪽을 푼다 — 실패한 판은 잇달아 돈 판으로 세지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    let idles = 0;
    a.onIdle = () => {
      idles += 1;
    };
    a.offline = true;
    a.edit(P, "hosts", "h1", "box");
    a.loop.start();
    await waitUntil(() => a.errors.length >= 2, "passes fail while offline");
    a.offline = false;
    // 다시 이어진 첫 판이 올리는 사이 또 고쳤다 — 이어서 한 판 더 돌아야 한다.
    let edited = false;
    server.beforeWrite = async () => {
      if (!edited) {
        edited = true;
        a.edit(P, "hosts", "h2", "box2");
      }
    };
    const settled = a.loop.settled();
    a.loop.wake("localEdit", P);
    await settled;
    expect(idles).toBe(1);
    expect(server.personal("u", "hosts", "h1")).toBeDefined();
    expect(server.personal("u", "hosts", "h2")).toBeDefined();
  });

  it("서버가 데이터를 잃어 리비전이 되돌아가면 통째로 받고, 서버에 없는 로컬 레코드를 다음 판에 다시 올린다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    await startAll(a);
    // 따로 올려 서버 리비전이 2 가 되게 한다(데이터를 잃은 뒤의 리비전 1 과 달라야 감시가 알아챈다).
    a.edit(P, "hosts", "h1", "one");
    await waitUntil(() => server.personal("u", "hosts", "h1") !== undefined, "h1 goes up");
    a.edit(P, "hosts", "h2", "two");
    await waitUntil(() => server.personal("u", "hosts", "h2") !== undefined, "h2 goes up");
    await waitUntil(() => a.cursors.get("personal")?.revision === 2, "a has the echo");

    // 서버를 옛 백업으로 되살렸다 — 레코드가 사라지고 리비전이 되돌아간다. 다른 기기가 그 뒤 하나를 올린다.
    const user = server.users.get("u")!;
    user.records.clear();
    user.revision = 0;
    const b = device(server, "u");
    b.edit(P, "hosts", "h3", "three", { wake: false });
    await startAll(b);

    await waitUntil(
      () => server.personal("u", "hosts", "h1") !== undefined && server.personal("u", "hosts", "h2") !== undefined,
      "a uploads what the server lost",
    );
    expect(a.records(P).get("hosts\0h3")?.value).toBe("three");
  });

  it("실패가 이어지면 기다림을 늘려 다시 한다 — 쉬지 않고 묻지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    await startAll(a);
    a.offline = true;
    a.loop.wake("reconnect");
    await sleep(500);
    // 20·40·80·80… ms — 0.5초에 열 번을 넘지 않는다.
    expect(a.errors.length).toBeGreaterThanOrEqual(3);
    expect(a.errors.length).toBeLessThanOrEqual(10);
  });

  it("서버(앞단)가 올린 것을 받기에 돌려주지 않아 판마다 또 올릴 것이 생겨도 쉬지 않고 두드리지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    let posts = 0;
    // 받기는 늘 같은 옛 통째 답이다(캐시하는 앞단 흉내) — 올린 레코드가 돌아오지 않아 '서버에 없는 로컬'로 다시 잡힌다.
    const stale = new FakeSyncDevice(null, "u", undefined, {
      epoch: 1,
      send: async (request) => {
        await sleep(1);
        const path = request.path.split("?")[0];
        if (path === "/sync" && request.method === "GET") {
          return { status: 200, etag: '"1"', body: { hosts: [] } };
        }
        if (path === "/sync" && request.method === "POST") {
          posts += 1;
        }
        return server.handle("u", request);
      },
    });
    devices.push(stale);
    stale.edit(P, "hosts", "h1", "box");
    stale.loop.start();
    await sleep(500);
    // 헛돈 판마다 50ms 쉰다 — 0.5초에 스무 번을 넘지 않는다(안전장치가 없으면 수천 번).
    expect(posts).toBeGreaterThan(0);
    expect(posts).toBeLessThanOrEqual(20);
  });

  // 잇달아 세 번 받으면 다음 받기를 1초에서 60초까지 늦추던 때가 있었다. 그동안 옛 내용을 들고 있다가 그 위에 저장해, 다른
  // 기기에서 막 고친 것을 통째로 되돌렸다(2026-12-24).
  it("다른 기기가 연달아 고쳐도 받기를 늦추지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u", SLOW_RETRY);
    const b = device(server, "u", SLOW_RETRY);
    await startAll(a, b);
    for (let n = 1; n <= 12; n += 1) {
      a.edit(P, "hosts", "h", `v${n}`);
      await waitUntil(() => b.value(P, "hosts", "h") === `v${n}`, `b gets edit ${n} at once`, 1_000);
    }
  });

  it("이 기기가 헛깨운 바로 뒤에도 남의 변경은 바로 받는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u", SLOW_RETRY);
    const b = device(server, "u", { ...SLOW_RETRY, quickAnswerMs: 500 });
    await startAll(a, b);
    a.edit(P, "hosts", "h", "v1");
    await waitUntil(() => b.value(P, "hosts", "h") === "v1", "b gets the first edit");
    b.loop.wake("localEdit", P);
    await b.loop.settled();
    a.edit(P, "hosts", "h", "v2");
    await waitUntil(() => b.value(P, "hosts", "h") === "v2", "b gets the next edit at once", 1_000);
  });

  it("'바뀌었다'고만 하고 새로 줄 것이 없는 서버에는 쉬어 가며 묻는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    let asked = 0;
    const misled = new FakeSyncDevice(null, "u", undefined, {
      epoch: 1,
      send: async (request) => {
        // 실제 왕복처럼 자리를 내준다 — 쉬지 않게 되면 시험이 멈추지 않고 실패하게.
        await sleep(1);
        if (request.path.startsWith("/sync/watch")) {
          return { status: 200, etag: null, body: { revision: 999 } };
        }
        asked += 1;
        return server.handle("u", request);
      },
    });
    devices.push(misled);
    misled.loop.start();
    await sleep(500);
    // 50ms 마다 한 판(팀 목록 한 번, 받기 한 번)이다. 쉬지 않으면 수천 번이 된다.
    expect(asked).toBeGreaterThan(2);
    expect(asked).toBeLessThanOrEqual(30);
  });
});

/*
 * 저장은 받고 나서 한다(pull, 저장, push). 기록은 통째로 올리므로, 못 받은 것이 있는 채로 옛 내용 위에 저장하면 다른 기기가
 * 고친 것을 덮는다.
 */
describe("저장하기 전에 받기", () => {
  it("끊겼다 이어진 순간 저장해도, 먼저 받고 풀려 다른 기기가 고친 것이 남는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    const b = device(server, "u", SLOW_RETRY);
    await startAll(a, b);
    a.edit(P, "hosts", "h", "old");
    await waitUntil(() => b.value(P, "hosts", "h") === "old", "b has the host");
    b.offline = true;
    b.loop.wake("reconnect");
    await waitUntil(() => b.errors.length > 1, "b loses the server");
    a.edit(P, "hosts", "h", "new");
    await waitUntil(() => server.personal("u", "hosts", "h")?.encrypted_payload.includes("new") ?? false, "the edit goes up");

    b.offline = false;
    // 다시 하기까지 30초가 남았지만 저장은 그것을 기다리지 않는다 — 지금 받는다.
    await b.loop.catchUp();
    expect(b.value(P, "hosts", "h")).toBe("new");
  });

  // 폰은 앱을 열 때마다 루프를 새로 띄우고 '앞으로 왔음'으로 또 깨운다. 겹쳐서 두 번 받으면 여는 순간의 저장이 그만큼 늦는다.
  it("모두 받는 중에 앞으로 왔다고 깨워도 한 번만 받는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    a.edit(P, "hosts", "h", "value", { wake: false });
    a.loop.start();
    a.loop.wake("foreground");
    await a.loop.catchUp();
    expect(server.log.filter((entry) => entry.path === "/teams")).toHaveLength(1);
    expect(server.personal("u", "hosts", "h")).toBeDefined();
  });

  // 팀을 만들거나 나간 뒤에 목록을 새로 읽는 길이다. 도는 판이 바뀌기 전 목록을 이미 받았을 수 있다.
  it("모두 받는 중이라도 '다시 연결'로 깨우면 그 뒤에 다시 받는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    a.loop.start();
    a.loop.wake("reconnect");
    await a.loop.settled();
    expect(server.log.filter((entry) => entry.path === "/teams")).toHaveLength(2);
  });

  it("다 받은 상태면 묻지 않고 바로 풀린다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    await startAll(a);
    const mark = server.log.length;
    await a.loop.catchUp();
    expect(server.log.slice(mark)).toEqual([]);
  });

  it("서버가 바뀌었다고 알린 뒤에는 받을 때까지 기다린다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    let release: () => void = () => undefined;
    let held = false;
    const slow = new FakeSyncDevice(null, "u", undefined, {
      epoch: 1,
      send: async (request) => {
        if (held && request.path.startsWith("/sync?")) {
          await new Promise<void>((resolve) => (release = resolve));
        }
        return server.handle("u", request);
      },
    });
    devices.push(slow);
    await startAll(a, slow);
    held = true;
    a.edit(P, "hosts", "h", "new");
    await waitUntil(() => server.log.some((entry) => entry.path === "/sync/watch" && entry.status === 200), "the watch says changed");
    await sleep(20);
    let saved = false;
    const saving = slow.loop.catchUp().then(() => {
      saved = true;
    });
    await sleep(30);
    expect(saved).toBe(false);
    held = false;
    release();
    await saving;
    expect(slow.value(P, "hosts", "h")).toBe("new");
  });

  it("연결이 안 되면 그 판이 실패하는 대로, 멈춘 루프면 바로 풀린다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u", SLOW_RETRY);
    await startAll(a);
    a.offline = true;
    a.loop.wake("reconnect");
    await waitUntil(() => a.errors.length > 0, "offline");
    await a.loop.catchUp();
    a.loop.stop();
    await a.loop.catchUp();
  });

  it("감시를 모르는 옛 서버는 물어야 아는 것이라, 저장할 때마다 먼저 받는다", async () => {
    const server = new FakeSyncServer({ noWatch: true });
    server.addUser("u");
    const a = device(server, "u", { ...FAST_TIMING, noWatchPollMs: 30_000 });
    const b = device(server, "u", { ...FAST_TIMING, noWatchPollMs: 30_000 });
    await startAll(a, b);
    a.edit(P, "hosts", "h", "new");
    await waitUntil(() => server.personal("u", "hosts", "h") !== undefined, "the edit goes up");
    await b.loop.catchUp();
    expect(b.value(P, "hosts", "h")).toBe("new");
  });

  it("다시 이어지면 받고 나서 올린다 — 더 나중에 고친 남의 것을 옛것으로 덮으려 하지 않는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("u");
    const a = device(server, "u");
    const b = device(server, "u");
    await startAll(a, b);
    b.offline = true;
    b.loop.wake("reconnect");
    await waitUntil(() => b.errors.length > 0, "b is offline");
    b.edit(P, "hosts", "mine", "offline edit");
    b.edit(P, "hosts", "both", "earlier");
    await sleep(5);
    a.edit(P, "hosts", "both", "later");
    await waitUntil(() => server.personal("u", "hosts", "both") !== undefined, "a's edit goes up");

    const mark = server.log.length;
    b.offline = false;
    b.loop.wake("reconnect");
    await b.loop.settled();
    const steps = server.log.slice(mark).filter((entry) => entry.path === "/sync").map((entry) => entry.method);
    expect(steps.slice(0, 2)).toEqual(["GET", "POST"]);
    expect(b.value(P, "hosts", "both")).toBe("later");
    expect(server.personal("u", "hosts", "both")?.encrypted_payload).toContain("later");
    expect(server.personal("u", "hosts", "mine")?.encrypted_payload).toContain("offline edit");
  });

  it("답이 없는 서버 때문에 저장이 2초 넘게 멈추지 않는다", async () => {
    vi.useFakeTimers();
    try {
      const stuck = { catchUp: () => new Promise<void>(() => undefined) } as unknown as SyncLoop;
      let saved = 0;
      void pullBeforeSave(stuck, Promise.resolve()).then(() => (saved += 1));
      // 막 띄워 아직 돌지 않는 루프도 같다.
      void pullBeforeSave(stuck, new Promise(() => undefined)).then(() => (saved += 1));
      await vi.advanceTimersByTimeAsync(1_900);
      expect(saved).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(saved).toBe(2);
      // 받지 못해도 저장은 막지 않는다.
      await pullBeforeSave(null, Promise.resolve());
      await pullBeforeSave(stuck, Promise.reject(new Error("could not start")));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("동기화 루프 — 팀", () => {
  async function teamOf(server: FakeSyncServer, owner: FakeSyncDevice, member: FakeSyncDevice): Promise<string> {
    const teamId = server.createTeam(owner.userId, "Acme");
    server.addMember(teamId, member.userId);
    await waitUntil(() => owner.teamList.length === 1 && member.teamList.length === 1, "both see the team");
    return teamId;
  }

  it("새 팀이 감시로 보이고, 팀 칸은 멤버가 함께 받고, 내 칸은 나만 받으며, 빠지면 그 팀의 로컬 데이터가 사라진다", async () => {
    const server = new FakeSyncServer();
    server.addUser("A");
    server.addUser("B");
    const a = device(server, "A");
    const b = device(server, "B");
    await startAll(a, b);
    const teamId = await teamOf(server, a, b);

    a.edit(team(teamId), "hosts", "shared", "S");
    await waitUntil(() => b.value(team(teamId), "hosts", "shared") === "S", "B gets the shared host");
    b.edit(mine(teamId), "hostPrefs", "p", "mine-b");
    await waitUntil(() => b.outbox(mine(teamId)).length === 0, "B's own slot goes up");
    await a.loop.settled();
    expect(a.value(mine(teamId), "hostPrefs", "p")).toBeUndefined();

    server.removeMember(teamId, "B");
    await waitUntil(() => b.teamList.length === 0 && b.value(team(teamId), "hosts", "shared") === undefined, "B drops the team");
    await b.loop.settled();
    const mark = server.log.length;
    a.edit(team(teamId), "hosts", "after", "x");
    await waitUntil(() => server.teamRecord(teamId, "hosts", "after") !== undefined, "A keeps syncing");
    // 다시 이어져 모든 볼트를 맞출 때도 빠진 팀은 묻지 않는다.
    b.loop.wake("reconnect");
    await sleep(100);
    await b.loop.settled();
    await sleep(200);
    expect(server.log.slice(mark).filter((entry) => entry.user === "B" && entry.path.startsWith("/teams/"))).toEqual([]);
  });

  it("쉬는 동안은 감시만 열려 있고, 바뀌면 바뀐 볼트만 받는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("A");
    server.addUser("B");
    const a = device(server, "A");
    const b = device(server, "B");
    await startAll(a, b);
    const teamId = await teamOf(server, a, b);
    await a.loop.settled();
    await b.loop.settled();
    await sleep(50);

    const mark = server.log.length;
    a.edit(team(teamId), "hosts", "x", "1");
    await waitUntil(() => b.value(team(teamId), "hosts", "x") === "1", "B gets the team edit");
    await b.loop.settled();
    const bRequests = server.log.slice(mark).filter((entry) => entry.user === "B" && entry.path !== "/sync/watch");
    expect(bRequests.map((entry) => `${entry.method} ${entry.path}`)).toEqual([`GET /teams/${teamId}/sync`]);
    expect(bRequests[0]).toMatchObject({ full: false, records: 1 });
  });

  it("rejects incomplete team lists before pruning local teams", () => {
    const row = { id: "11111111-1111-4111-8111-111111111111", name: "A", role: "member" };
    for (const teams of [null, undefined, [row, {}], [row, row], [{ ...row, id: "" }]]) {
      expect(() => parseTeamList({ teams })).toThrow();
    }
    expect(parseTeamList({ teams: [row] })).toHaveLength(1);
    expect(parseTeamList({ teams: [] })).toEqual([]);
  });

  it.each(["decode", "http", "disabled"])("isolates a team failure (%s)", async (mode) => {
    const server = new FakeSyncServer();
    server.addUser("A");
    const first = server.createTeam("A", "First");
    const second = server.createTeam("A", "Second");
    const d = device(server, "A");
    const send = server.handle.bind(server);
    server.handle = async (user, request) => {
      if (mode === "disabled" && request.path === "/teams") d.teamsOn = false;
      if (request.path.startsWith(`/teams/${first}/sync`)) {
        if (mode === "decode") throw new SyncStopError({ reason: "outdated", vault: team(first) });
        return { status: 500, body: {}, etag: null };
      }
      return send(user, request);
    };
    await startAll(d);
    expect(d.teamList.length).toBe(mode === "disabled" ? 0 : 2);
    expect(server.log.some(r => r.path === `/teams/${second}/sync`)).toBe(mode !== "disabled");
    d.edit(P, "hosts", "ok", "ok");
    await waitUntil(() => d.outbox(P).length === 0, "personal still syncs");
  });

  it.each([true, false])("읽기 전용이 되면 서버 것으로 돌아간다 (재시작 %s)", async (restart) => {
    const server = new FakeSyncServer();
    server.addUser("A");
    server.addUser("B");
    const a = device(server, "A");
    const b = device(server, "B");
    await startAll(a, b);
    const teamId = await teamOf(server, a, b);
    a.edit(team(teamId), "hosts", "kept", "server");
    await waitUntil(() => b.value(team(teamId), "hosts", "kept") === "server", "B has the team host");

    b.offline = true;
    if (restart) b.loop.stop();
    b.edit(team(teamId), "hosts", "localOnly", "x");
    server.setRole(teamId, "B", "viewer");
    b.offline = false;
    if (restart) b.loop.start();
    else b.loop.wake("reconnect");
    await waitUntil(
      () => b.value(team(teamId), "hosts", "localOnly") === undefined && b.outbox(team(teamId)).length === 0,
      "B drops the local-only team record",
    );
    expect(b.value(team(teamId), "hosts", "kept")).toBe("server");
    expect(server.teamRecord(teamId, "hosts", "localOnly")).toBeUndefined();
  });

  it("이 앱이 못 다루는 팀(426)은 그 팀만 멈추고 나머지는 이어 간다", async () => {
    const server = new FakeSyncServer();
    server.addUser("A");
    server.addUser("B");
    const a = device(server, "A");
    const b = device(server, "B");
    await startAll(a, b);
    const teamId = await teamOf(server, a, b);
    server.teams.get(teamId)!.outdated = true;
    a.edit(team(teamId), "hosts", "x", "1");
    await waitUntil(() => a.stops.length > 0, "the team stops on A");
    expect(a.stops).toEqual([{ reason: "outdated", vault: team(teamId) }]);
    a.edit(P, "hosts", "personal", "still");
    await waitUntil(() => server.personal("A", "hosts", "personal") !== undefined, "personal sync goes on");
  });

  it("팀을 끈 기기(개발자 모드 꺼짐)는 팀을 묻지 않고 감시도 개인 것만 기다리며, 받아 둔 팀 데이터는 그대로 두었다가 다시 켜면 따라잡는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("A");
    server.addUser("B");
    const a = device(server, "A");
    const b = device(server, "B");
    await startAll(a, b);
    const teamId = await teamOf(server, a, b);
    a.edit(team(teamId), "hosts", "shared", "S");
    await waitUntil(() => b.value(team(teamId), "hosts", "shared") === "S", "B has the team host");

    b.teamsOn = false;
    b.loop.wake("reconnect");
    await sleep(100);
    await b.loop.settled();
    const mark = server.log.length;
    a.edit(team(teamId), "hosts", "later", "L");
    await waitUntil(() => server.teamRecord(teamId, "hosts", "later") !== undefined, "A's edit reaches the server");
    b.edit(P, "hosts", "personal", "p");
    await waitUntil(() => server.personal("B", "hosts", "personal") !== undefined, "B's personal sync goes on");
    await sleep(300);

    const bLog = server.log.slice(mark).filter((entry) => entry.user === "B");
    expect(bLog.filter((entry) => entry.path === "/teams" || entry.path.startsWith("/teams/"))).toEqual([]);
    expect(bLog.filter((entry) => entry.path === "/sync/watch").every((entry) => entry.watchTeams === false)).toBe(true);
    expect(bLog.some((entry) => entry.path === "/sync/watch")).toBe(true);
    // 끈 동안에도 이 기기의 팀 데이터는 지우지 않는다(팀 목록도 빈 것으로 적용하지 않는다).
    expect(b.value(team(teamId), "hosts", "shared")).toBe("S");
    expect(b.value(team(teamId), "hosts", "later")).toBeUndefined();
    expect(b.teamList.map((item) => item.id)).toEqual([teamId]);

    b.teamsOn = true;
    b.loop.wake("reconnect");
    await waitUntil(() => b.value(team(teamId), "hosts", "later") === "L", "B catches up once teams are back on");
  });

  it("놓친 팀 목록 신호도 다시 이어질 때 팀 목록을 새로 읽어 따라잡는다", async () => {
    const server = new FakeSyncServer();
    server.addUser("A");
    server.addUser("B");
    const a = device(server, "A");
    const b = device(server, "B");
    await startAll(a, b);
    const teamId = await teamOf(server, a, b);
    server.rename(teamId, "Renamed", false);
    await sleep(300);
    expect(b.teamList[0].name).toBe("Acme");
    b.loop.wake("reconnect");
    await waitUntil(() => b.teamList[0]?.name === "Renamed", "B re-reads the team list");
  });
});
