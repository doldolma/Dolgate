import { describe, expect, it, vi } from "vitest";
import {
  boundTeamEventBody,
  createTeamEventOutbox,
  SYNC_PUSH_BATCH_BYTES,
  TEAM_EVENT_MAX_BODY_BYTES,
  teamEventStoredBytes,
  utf8ByteLength,
  type ActivityLogRecord,
  type TeamActivityBody,
  type TeamEventOutboxEntry,
  type TeamEventSendOutcome,
} from "@shared";

/*
 * 팀 기록 올리기 대기열(shared-core) — 데스크톱 메인과 폰이 같은 코드를 쓴다. 저장·보내기·타이머를 가짜로 끼워 규칙만 본다.
 * 두 플랫폼의 대기열 시험(데스크톱 팀 기록 서비스·폰 팀 기록)은 그대로 이 대기열 위에서 돈다.
 */

function body(message = "SSH session", metadata: Record<string, unknown> = {}): TeamActivityBody {
  return {
    v: 1,
    phase: "end",
    record: {
      id: "log-1",
      level: "info",
      category: "session",
      kind: "session-lifecycle",
      message,
      messageKey: null,
      messageParams: null,
      metadata,
      createdAt: "2026-11-21T00:00:00.000Z",
    } as unknown as ActivityLogRecord,
  };
}

let nextId = 0;
function entry(overrides: Partial<TeamEventOutboxEntry> = {}): TeamEventOutboxEntry {
  nextId += 1;
  return { eventId: `e${nextId}`, createdAt: "2026-11-21T00:00:00.000Z", body: body(), queuedAt: nextId, ...overrides };
}

/** 타이머를 손으로 돌린다. 보내기는 차례로 답을 고른다(없으면 sent). */
function createHarness(options: { perTeam?: number; total?: number; totalBytes?: number } = {}) {
  const timers: Array<{ callback: () => void; delayMs: number; cancelled: boolean }> = [];
  const saves: Array<Record<string, string[]>> = [];
  const sent: Array<{ teamId: string; ids: string[] }> = [];
  const answers: Array<TeamEventSendOutcome | Error | Promise<TeamEventSendOutcome>> = [];
  let ready: Promise<void> = Promise.resolve();
  const outbox = createTeamEventOutbox({
    send: async (teamId, batch) => {
      sent.push({ teamId, ids: batch.map((item) => item.eventId) });
      const answer = answers.shift() ?? "sent";
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
    save: (teams) => {
      saves.push(Object.fromEntries(Object.entries(teams).map(([teamId, entries]) => [teamId, entries.map((item) => item.eventId)])));
    },
    limits: options,
    ready: () => ready,
    setTimer: (callback, delayMs) => {
      const timer = { callback, delayMs, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
    warn: () => undefined,
  });
  const live = () => timers.filter((timer) => !timer.cancelled);
  /**
   * 걸린 타이머를 모두 돌리고 그것이 시작한 보내기가 끝나기를 기다린다. 여기서 flush 를 또 부르면 '보내는 중이면 끝난
   * 뒤 한 번 더' 때문에 보내기가 한 번 더 일어난다.
   */
  const runTimers = async () => {
    for (const timer of timers.splice(0)) {
      if (!timer.cancelled) {
        timer.callback();
      }
    }
    for (let turn = 0; turn < 5; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  return { outbox, timers, live, saves, sent, answers, runTimers, setReady: (next: Promise<void>) => { ready = next; } };
}

const ids = (teams: Readonly<Record<string, readonly TeamEventOutboxEntry[]>>) =>
  Object.fromEntries(Object.entries(teams).map(([teamId, entries]) => [teamId, entries.map((item) => item.eventId)]));

describe("team event outbox", () => {
  it("coalesces a burst of saves and discards pending saves on account change", async () => {
    const sizes: number[] = [];
    const box = createTeamEventOutbox({
      send: async () => "sent",
      save: teams => sizes.push(teams.t?.length ?? 0),
      batchCommits: true,
    });
    for (let i = 0; i < 100; i++) {
      box.enqueue("t", entry());
      box.commit();
    }
    await Promise.resolve();
    expect(sizes).toEqual([1, 100]);
    box.commit();
    box.commit();
    box.reset();
    await Promise.resolve();
    expect(sizes).toEqual([1, 100, 100]);
  });

  it("saves what it queued, sends it a second after, and saves again as each batch goes", async () => {
    const harness = createHarness();
    const first = entry();
    const second = entry();
    harness.outbox.enqueue("t1", first);
    harness.outbox.enqueue("t1", second);
    harness.outbox.commit();

    expect(harness.saves.at(-1)).toEqual({ t1: [first.eventId, second.eventId] });
    expect(harness.live().map((timer) => timer.delayMs)).toEqual([1000]);
    await harness.runTimers();
    expect(harness.sent).toEqual([{ teamId: "t1", ids: [first.eventId, second.eventId] }]);
    expect(harness.saves.at(-1)).toEqual({});
    expect(harness.outbox.hasPending()).toBe(false);
  });

  it("keeps the send it planned when more lines come before it — a steady stream does not push it back", async () => {
    vi.useFakeTimers();
    try {
      const sent: string[][] = [];
      const outbox = createTeamEventOutbox({
        send: async (_teamId, batch) => {
          sent.push(batch.map((item) => item.eventId));
          return "sent";
        },
        save: () => undefined,
        warn: () => undefined,
      });
      for (let index = 0; index < 4; index += 1) {
        outbox.enqueue("t1", entry({ eventId: `s${index}` }));
        outbox.commit();
        await vi.advanceTimersByTimeAsync(400);
      }
      // 첫 줄을 넣고 1초가 지나면 그때까지 모인 줄을 보낸다 — 줄이 쉬지 않고 와도 미뤄지지 않는다.
      expect(sent).toEqual([["s0", "s1", "s2"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps at most so many lines a team, dropping that team's earliest first", () => {
    const harness = createHarness({ perTeam: 2 });
    const lines = [entry(), entry(), entry()];
    for (const line of lines) {
      harness.outbox.enqueue("t1", line);
    }
    harness.outbox.enqueue("t2", entry({ eventId: "other" }));
    expect(ids(harness.outbox.teams())).toEqual({ t1: [lines[1]!.eventId, lines[2]!.eventId], t2: ["other"] });
  });

  it("keeps all teams within the line count and the stored size, dropping the line queued first wherever it is", () => {
    const harness = createHarness({ total: 3 });
    harness.outbox.enqueue("t1", entry({ eventId: "a", queuedAt: 1 }));
    harness.outbox.enqueue("t2", entry({ eventId: "b", queuedAt: 2 }));
    harness.outbox.enqueue("t1", entry({ eventId: "c", queuedAt: 3 }));
    harness.outbox.enqueue("t2", entry({ eventId: "d", queuedAt: 4 }));
    expect(ids(harness.outbox.teams())).toEqual({ t2: ["b", "d"], t1: ["c"] });
    // 가장 먼저 넣은 줄이 뒤에 들어온 팀에 있어도 그 줄부터 버린다.
    harness.outbox.enqueue("t1", entry({ eventId: "e", queuedAt: 5 }));
    expect(ids(harness.outbox.teams())).toEqual({ t1: ["c", "e"], t2: ["d"] });

    const sized = createHarness({ totalBytes: 0 });
    const line = entry({ eventId: "x", queuedAt: 1 });
    const fits = createHarness({ totalBytes: teamEventStoredBytes(line) });
    fits.outbox.enqueue("t1", line);
    expect(ids(fits.outbox.teams())).toEqual({ t1: ["x"] });
    sized.outbox.enqueue("t1", line);
    expect(sized.outbox.hasPending()).toBe(false);
    expect(teamEventStoredBytes(line)).toBe(utf8ByteLength(JSON.stringify(line)) + 1);
  });

  it("changes a line not yet sent, and says so", () => {
    const harness = createHarness();
    const line = entry();
    harness.outbox.enqueue("t1", line);
    expect(harness.outbox.replace("t1", line.eventId, { body: body("changed"), createdAt: "2026-11-21T01:00:00.000Z" })).toBe(true);
    expect(harness.outbox.teams().t1![0]).toMatchObject({ body: { record: { message: "changed" } }, createdAt: "2026-11-21T01:00:00.000Z" });
    expect(harness.outbox.replace("t1", "missing", { body: body(), createdAt: "" })).toBe(false);
  });

  // 보내는 묶음은 이미 잠가 나갔다 — 그 줄을 고쳤다고 하면, 답이 오며 줄이 빠질 때 고친 내용이 소리 없이 사라진다.
  it("does not change a line that is being sent, and leaves it to go as it was", async () => {
    const harness = createHarness();
    const line = entry();
    harness.outbox.enqueue("t1", line);
    let release!: (outcome: TeamEventSendOutcome) => void;
    harness.answers.push(new Promise<TeamEventSendOutcome>((resolve) => { release = resolve; }));
    const flushing = harness.outbox.flush();
    await vi.waitFor(() => expect(harness.sent).toHaveLength(1));

    expect(harness.outbox.replace("t1", line.eventId, { body: body("changed"), createdAt: "" })).toBe(false);
    release("sent");
    await flushing;
    expect(harness.outbox.hasPending()).toBe(false);
    // 보내기가 실패해 남은 줄은 다시 고칠 수 있다.
    const kept = entry();
    harness.outbox.enqueue("t1", kept);
    harness.answers.push(new Error("offline"));
    await harness.outbox.flush();
    expect(harness.outbox.replace("t1", kept.eventId, { body: body("changed"), createdAt: "" })).toBe(true);
  });

  // 폰은 대기열을 1MB 로 묶는다. 줄을 넣을 때마다 쌓인 줄 전부의 크기를 다시 재면, 오래 끊겨 꽉 찬 대기열에서는 기록 한 줄마다
  // 1MB 를 JSON 으로 바꾼다.
  it("measures each line once to keep the stored size, not the whole queue on every line", () => {
    const harness = createHarness({ total: 1000, totalBytes: 1024 * 1024 });
    const lines = Array.from({ length: 300 }, () => entry());
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      for (const line of lines) {
        harness.outbox.enqueue("t1", line);
      }
      expect(stringify.mock.calls.length).toBeLessThanOrEqual(lines.length);
    } finally {
      stringify.mockRestore();
    }
    // 고친 줄은 다시 잰다 — 커진 줄이 상한을 넘기면 먼저 넣은 줄이 빠진다.
    const tight = createHarness({ totalBytes: teamEventStoredBytes(lines[0]!) * 2 });
    tight.outbox.enqueue("t1", entry({ eventId: "a", queuedAt: 1 }));
    tight.outbox.enqueue("t1", entry({ eventId: "b", queuedAt: 2 }));
    tight.outbox.replace("t1", "b", { body: body("x".repeat(200)), createdAt: "2026-11-21T00:00:00.000Z" });
    tight.outbox.enqueue("t1", entry({ eventId: "c", queuedAt: 3 }));
    expect(ids(tight.outbox.teams())).toEqual({ t1: ["c"] });
  });

  it("puts lines left from the last run in front, without one it already has, and within the limits", () => {
    const harness = createHarness({ perTeam: 3 });
    harness.outbox.enqueue("t1", entry({ eventId: "new" }));
    harness.outbox.restore({ t1: [entry({ eventId: "old1" }), entry({ eventId: "old2" }), entry({ eventId: "new" }), entry({ eventId: "old3" })], t2: [] });
    expect(ids(harness.outbox.teams())).toEqual({ t1: ["old2", "old3", "new"] });
  });

  it("keeps a team it cannot open yet without backing off, and sends it once the team list is read again", async () => {
    const harness = createHarness();
    harness.outbox.enqueue("t1", entry());
    harness.answers.push("not-open");
    harness.outbox.commit();
    await harness.runTimers();
    expect(harness.outbox.hasPending()).toBe(true);
    expect(harness.live()).toHaveLength(0);

    harness.outbox.kick();
    expect(harness.live().map((timer) => timer.delayMs)).toEqual([0]);
    await harness.runTimers();
    expect(harness.outbox.hasPending()).toBe(false);
  });

  it("drops a team's lines when the member left or the server does not know team history, and sends the other teams", async () => {
    for (const outcome of ["gone", "unsupported"] as const) {
      const harness = createHarness();
      harness.outbox.enqueue("t1", entry());
      harness.outbox.enqueue("t1", entry());
      harness.outbox.enqueue("t2", entry({ eventId: `keep-${outcome}` }));
      harness.answers.push(outcome);
      harness.outbox.commit();
      await harness.runTimers();
      expect(harness.sent.map((call) => call.teamId)).toEqual(["t1", "t2"]);
      expect(harness.outbox.hasPending()).toBe(false);
    }
  });

  it("drops only a batch the server turned away, and goes on with the next", async () => {
    const harness = createHarness();
    const lines = Array.from({ length: 101 }, () => entry());
    for (const line of lines) {
      harness.outbox.enqueue("t1", line);
    }
    harness.answers.push("rejected");
    harness.outbox.commit();
    await harness.runTimers();
    expect(harness.sent.map((call) => call.ids.length)).toEqual([100, 1]);
    expect(harness.outbox.hasPending()).toBe(false);
  });

  it("halves the batch on a 413 and keeps the smaller size; a line too large on its own is dropped so it does not block the rest", async () => {
    const harness = createHarness();
    const big = (index: number) => entry({ eventId: `big${index}`, body: body("x".repeat(9000)) });
    for (let index = 0; index < 40; index += 1) {
      harness.outbox.enqueue("t1", big(index));
    }
    harness.answers.push("too-large");
    harness.outbox.commit();
    await harness.runTimers();
    const [first, second] = harness.sent;
    expect(second!.ids.length).toBeLessThan(first!.ids.length);
    expect(harness.outbox.hasPending()).toBe(false);

    harness.outbox.enqueue("t1", big(100));
    harness.outbox.enqueue("t1", big(101));
    harness.outbox.commit();
    const sentBefore = harness.sent.length;
    await harness.runTimers();
    // 줄인 크기를 기억해 이번에도 작게 묶는다.
    expect(harness.sent.slice(sentBefore).every((call) => call.ids.length <= second!.ids.length)).toBe(true);

    // 둘을 묶어 413 → 반으로 줄여 한 줄씩 → 그 한 줄도 413 이면 그 줄만 버리고 뒤의 줄을 보낸다.
    const single = createHarness();
    single.outbox.enqueue("t1", entry({ eventId: "huge", body: body("x".repeat(9000)) }));
    single.outbox.enqueue("t1", entry({ eventId: "after", body: body("y".repeat(9000)) }));
    single.answers.push("too-large", "too-large");
    single.outbox.commit();
    await single.runTimers();
    expect(single.sent.map((call) => call.ids)).toEqual([["huge", "after"], ["huge"], ["after"]]);
    expect(single.outbox.hasPending()).toBe(false);
  });

  it("keeps lines it could not send and tries again 2, 4 … 60 seconds later, back to 1 second after it gets through", async () => {
    const harness = createHarness();
    harness.outbox.enqueue("t1", entry());
    harness.outbox.commit();
    const delays: number[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      harness.answers.push(new TypeError("fetch failed"));
      await harness.runTimers();
      delays.push(harness.live().at(-1)!.delayMs);
    }
    expect(delays).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
    expect(harness.outbox.hasPending()).toBe(true);

    await harness.runTimers();
    expect(harness.outbox.hasPending()).toBe(false);
    harness.outbox.enqueue("t1", entry());
    harness.outbox.commit();
    harness.answers.push(new TypeError("fetch failed"));
    await harness.runTimers();
    expect(harness.live().at(-1)!.delayMs).toBe(2000);
  });

  it("forgets the back-off when the team list is read again", async () => {
    const harness = createHarness();
    harness.outbox.enqueue("t1", entry());
    harness.outbox.commit();
    harness.answers.push(new TypeError("fetch failed"), new TypeError("fetch failed"));
    await harness.runTimers();
    await harness.runTimers();
    expect(harness.live().at(-1)!.delayMs).toBe(4000);
    harness.outbox.kick();
    harness.answers.push(new TypeError("fetch failed"));
    await harness.runTimers();
    expect(harness.live().at(-1)!.delayMs).toBe(2000);
  });

  it("before quitting, drops the planned send and tries within the time given, leaving what it could not send", async () => {
    const harness = createHarness();
    harness.outbox.enqueue("t1", entry());
    harness.outbox.commit();
    let release!: (outcome: TeamEventSendOutcome) => void;
    harness.answers.push(new Promise<TeamEventSendOutcome>((resolve) => { release = resolve; }));

    const done = harness.outbox.flushWithin(3000);
    expect(harness.timers[0]!.cancelled).toBe(true);
    const timeout = harness.live().find((timer) => timer.delayMs === 3000)!;
    timeout.callback();
    await done;
    expect(harness.outbox.hasPending()).toBe(true);
    release("sent");

    const empty = createHarness();
    await empty.outbox.flushWithin(3000);
    expect(empty.sent).toEqual([]);
  });

  it("forgets everything on reset — a send that ends later changes nothing, and the batch size starts over", async () => {
    const harness = createHarness();
    for (let index = 0; index < 40; index += 1) {
      harness.outbox.enqueue("t1", entry({ body: body("x".repeat(9000)) }));
    }
    let release!: (outcome: TeamEventSendOutcome) => void;
    harness.answers.push("too-large", new Promise<TeamEventSendOutcome>((resolve) => { release = resolve; }));
    harness.outbox.commit();
    for (const timer of harness.timers.splice(0)) {
      timer.callback();
    }
    await vi.waitFor(() => expect(harness.sent).toHaveLength(2));
    const shrunk = harness.sent[1]!.ids.length;
    harness.outbox.reset();
    const savesBefore = harness.saves.length;
    release("sent");
    await harness.outbox.flush();
    expect(harness.saves.length).toBe(savesBefore);
    expect(harness.outbox.hasPending()).toBe(false);

    for (let index = 0; index < 40; index += 1) {
      harness.outbox.enqueue("t1", entry({ body: body("x".repeat(9000)) }));
    }
    harness.outbox.commit();
    const sentBefore = harness.sent.length;
    await harness.runTimers();
    expect(harness.sent[sentBefore]!.ids.length).toBeGreaterThan(shrunk);
  });

  it("waits for the lines left from the last run to be read before it sends", async () => {
    const harness = createHarness();
    let loaded!: () => void;
    harness.setReady(new Promise<void>((resolve) => { loaded = resolve; }));
    harness.outbox.enqueue("t1", entry());
    const flushing = harness.outbox.flush();
    await Promise.resolve();
    expect(harness.sent).toEqual([]);
    loaded();
    await flushing;
    expect(harness.sent).toHaveLength(1);
  });

  it("goes round once more when asked to send while it is sending", async () => {
    const harness = createHarness();
    harness.outbox.enqueue("t1", entry({ eventId: "first" }));
    let release!: (outcome: TeamEventSendOutcome) => void;
    harness.answers.push(new Promise<TeamEventSendOutcome>((resolve) => { release = resolve; }));
    const first = harness.outbox.flush();
    await vi.waitFor(() => expect(harness.sent).toHaveLength(1));
    harness.outbox.enqueue("t2", entry({ eventId: "second" }));
    void harness.outbox.flush();
    release("sent");
    await first;
    await vi.waitFor(() => expect(harness.sent.map((call) => call.ids)).toEqual([["first"], ["second"]]));
  });

  it("does not plan a send when there is nothing to send", () => {
    const harness = createHarness();
    harness.outbox.commit();
    harness.outbox.kick();
    expect(harness.live()).toEqual([]);
    expect(SYNC_PUSH_BATCH_BYTES).toBeGreaterThan(0);
  });
});

describe("team event body bound", () => {
  it("keeps a body that fits, and shortens long text so a body fits in 11KB", () => {
    const small = body("short", { hostLabel: "web-1" });
    expect(boundTeamEventBody(small)).toBe(small);

    const long = body("m".repeat(20_000), { error: "e".repeat(20_000), count: 3, ok: true, nothing: null, nested: { a: 1 } });
    const bounded = boundTeamEventBody(long);
    expect(utf8ByteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(TEAM_EVENT_MAX_BODY_BYTES);
    expect(bounded.record.message).toBe(`${"m".repeat(500)}…`);
    expect(bounded.record.metadata).toEqual({ error: `${"e".repeat(300)}…`, count: 3, ok: true, nothing: null });
    expect(bounded.record.messageParams).toBeNull();
    expect(TEAM_EVENT_MAX_BODY_BYTES).toBe(11 * 1024);
  });
});
