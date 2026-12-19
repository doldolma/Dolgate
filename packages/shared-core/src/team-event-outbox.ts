// 팀 기록 올리기 대기열 — 데스크톱 메인과 폰이 같은 코드를 쓴다. 저장(파일·앱 저장소)·보내기(팀 API)·타이머만 플랫폼마다
// 끼운다. 무엇을 줄로 만드나(데스크톱은 로컬 기록을 옮기고, 폰은 세션을 지켜본다)는 플랫폼마다 따로다.
//
// - 줄은 쓴 직후 1초 모았다가 팀마다 보낸다. 끊김·5xx 처럼 다시 해 볼 실패면 1·2·4…60초로 늦춰 다시 보낸다.
// - 묶음은 줄 수(서버 한도 100)와 본문 크기로 자른다. 앞단이 413 이면 묶음을 반으로 줄이고, 다 버릴 때(계정·서버가
//   바뀜)까지 기억한다. 한 줄만으로도 너무 크면 그 줄만 버린다(뒤의 줄을 막지 않게).
// - 서버가 받을 수 없다는 묶음은 버린다. 팀에서 빠졌거나 팀 기록을 모르는 서버면 그 팀 것을 다 버린다. 팀을 아직 열지
//   못했으면 남겨 두고, 팀 목록을 다시 읽으면(kick) 보낸다.
//
// React Native 에서도 돌아야 하므로 Node·브라우저 전용 API 를 쓰지 않는다.

import { SYNC_PUSH_BATCH_BYTES, utf8ByteLength } from "./sync-push-batches";
import { shrinkTeamEventBatchBytes, takeTeamEventBatch } from "./team-event-batches";
import type { TeamActivityBody } from "./team-history-crypto";

/** 본문(잠그기 전 JSON)의 상한. 서버는 잠근 것을 16KB 까지 받는다 — base64·iv·tag 를 빼고 남는 만큼이다. */
export const TEAM_EVENT_MAX_BODY_BYTES = 11 * 1024;
/** 쓴 직후 모아 보내기까지 기다리는 시간. 다시 보내기를 늦추는 첫 간격이기도 하다. */
export const TEAM_EVENT_FLUSH_DELAY_MS = 1000;
/** 다시 보내기를 늦추는 상한. */
export const TEAM_EVENT_MAX_RETRY_DELAY_MS = 60_000;

/** 본문이 너무 크면 메타데이터의 큰 값을 줄인다(긴 오류 문구 등). */
export function boundTeamEventBody(body: TeamActivityBody): TeamActivityBody {
  if (utf8ByteLength(JSON.stringify(body)) <= TEAM_EVENT_MAX_BODY_BYTES) {
    return body;
  }
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body.record.metadata ?? {})) {
    if (typeof value === "string") {
      metadata[key] = value.length > 300 ? `${value.slice(0, 300)}…` : value;
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      metadata[key] = value;
    }
  }
  const message = body.record.message.length > 500 ? `${body.record.message.slice(0, 500)}…` : body.record.message;
  return { ...body, record: { ...body.record, message, metadata, messageParams: null } };
}

/** 대기열의 한 줄. 본문은 잠그기 전이다(보낼 때 팀 키로 잠근다). */
export interface TeamEventOutboxEntry {
  eventId: string;
  createdAt: string;
  body: TeamActivityBody;
  /** 넣은 때(ms) — 모든 팀을 합친 상한을 넘으면 이것이 이른 줄부터 버린다(폰). 없으면 가장 이른 것으로 본다. */
  queuedAt?: number;
}

/** 묶음 하나를 보낸 결과. 끊김·5xx 처럼 다시 해 볼 실패는 결과가 아니라 던진다. */
export type TeamEventSendOutcome = "sent" | "not-open" | "gone" | "unsupported" | "rejected" | "too-large";

/** 대기열 상한 — 넘으면 먼저 넣은 줄부터 버린다. */
export interface TeamEventOutboxLimits {
  /** 팀마다 줄 수. */
  perTeam?: number;
  /** 모든 팀을 합친 줄 수. */
  total?: number;
  /** 모든 팀을 합친 저장 크기(바이트) — 줄마다 JSON 과 줄 사이 쉼표로 센다(teamEventStoredBytes). */
  totalBytes?: number;
}

export interface TeamEventOutboxOptions {
  /** 그 팀에 묶음 하나를 보낸다. */
  send(teamId: string, batch: readonly TeamEventOutboxEntry[]): Promise<TeamEventSendOutcome>;
  /** 대기열이 바뀌었다 — 저장한다. 비었으면 빈 것을 준다. */
  save(teams: Readonly<Record<string, readonly TeamEventOutboxEntry[]>>): void;
  /** 같은 호출 스택에서 잇달아 넣은 줄은 첫 저장 뒤 마이크로태스크에서 한 번 더 저장한다. */
  batchCommits?: boolean;
  limits?: TeamEventOutboxLimits;
  /** 보내기 전에 기다릴 것 — 앞선 실행이 남긴 대기열을 다 읽을 때까지(폰). */
  ready?: () => Promise<void>;
  setTimer?(callback: () => void, delayMs: number): { cancel(): void };
  warn?(message: string, detail?: unknown): void;
}

export interface TeamEventOutbox {
  /** 줄을 넣는다(상한을 넘으면 먼저 넣은 줄부터 버린다). 저장·보내기 예약은 commit 이 한다. */
  enqueue(teamId: string, entry: TeamEventOutboxEntry): void;
  /**
   * 아직 보내지 않은 그 줄의 본문(과 시각)을 바꾼다. 그런 줄이 있으면 true. 보내는 중인 줄은 이미 잠가 나갔으므로 바꾸지 않고
   * false 다 — 부르는 쪽이 새 줄로 넣는다. 저장은 persist 가 한다.
   */
  replace(teamId: string, eventId: string, update: Pick<TeamEventOutboxEntry, "body" | "createdAt">): boolean;
  /** 앞선 실행이 남긴 줄을 앞에 들인다(이미 있는 줄은 빼고). 상한을 넘으면 먼저 넣은 줄부터 버린다. */
  restore(teams: Readonly<Record<string, readonly TeamEventOutboxEntry[]>>): void;
  /** 저장하고, 보낼 것이 있으면 보내기를 예약한다(기본 1초 뒤). */
  commit(delayMs?: number): void;
  /** 저장만 한다. */
  persist(): void;
  /** 보낼 것이 있으면 보내기를 예약한다. */
  schedule(delayMs?: number): void;
  /** 팀마다 보낸다. 이미 보내는 중이면 끝난 뒤 한 번 더 돈다. */
  flush(): Promise<void>;
  /** 팀 목록이 바뀌었다(팀이 열렸을 수 있다) — 늦추기를 잊고 바로 보내 본다. */
  kick(): void;
  /** 그 팀 것을 버린다(그 팀에는 더 올릴 수 없다). */
  forgetTeam(teamId: string): void;
  /** 끝내기 직전 — 예약을 거두고 timeoutMs 안에 보내 본다. 못 보낸 것은 남는다. */
  flushWithin(timeoutMs: number): Promise<void>;
  hasPending(): boolean;
  /** 지금 대기열(팀마다 넣은 차례). */
  teams(): Readonly<Record<string, readonly TeamEventOutboxEntry[]>>;
  /** 다 버린다(계정·서버가 바뀜) — 줄인 묶음 크기와 늦추기도 잊는다. 늦게 끝난 보내기는 아무것도 바꾸지 않는다. 저장하지 않는다. */
  reset(): void;
}

/** 줄 하나가 저장한 대기열(JSON)에서 차지하는 바이트 — 줄 사이 쉼표까지. 팀 키 등 줄 밖의 몫은 팀마다 수십 바이트라 세지 않는다. */
export function teamEventStoredBytes(entry: TeamEventOutboxEntry): number {
  return utf8ByteLength(JSON.stringify(entry)) + 1;
}

function defaultTimer(callback: () => void, delayMs: number): { cancel(): void } {
  const handle = setTimeout(callback, delayMs);
  return { cancel: () => clearTimeout(handle) };
}

export function createTeamEventOutbox(options: TeamEventOutboxOptions): TeamEventOutbox {
  const setTimer = options.setTimer ?? defaultTimer;
  const warn = options.warn ?? ((message: string, detail?: unknown) => console.warn(`[team-history] ${message}`, detail ?? ""));
  const limits = options.limits ?? {};
  let teams: Record<string, TeamEventOutboxEntry[]> = {};
  let timer: { cancel(): void } | null = null;
  let timerDueAt = 0;
  let flushing: Promise<void> | null = null;
  let flushAgain = false;
  let retryDelayMs = TEAM_EVENT_FLUSH_DELAY_MS;
  // 올리기 묶음 하나의 본문 크기 상한 — 앞단이 413 을 주면 반으로 줄이고 reset 까지 기억한다.
  let eventBatchBytes = SYNC_PUSH_BATCH_BYTES;
  // reset 마다 오른다 — 늦게 끝난 보내기가 그 뒤의 대기열을 건드리지 않게.
  let generation = 0;
  // 지금 보내는 묶음의 줄(팀\0ID) — 이미 잠가 나갔으니 고치지 않는다(replace).
  const sending = new Set<string>();
  // 줄마다 잰 저장 크기 — 줄을 넣을 때마다 쌓인 줄 전부를 다시 JSON 으로 바꾸지 않게. 고친 줄은 다시 잰다.
  const measured = new WeakMap<TeamEventOutboxEntry, number>();

  const storedBytes = (entry: TeamEventOutboxEntry): number => {
    let bytes = measured.get(entry);
    if (bytes === undefined) {
      bytes = teamEventStoredBytes(entry);
      measured.set(entry, bytes);
    }
    return bytes;
  };
  const sendingKey = (teamId: string, eventId: string) => `${teamId}\0${eventId}`;

  let total = 0;
  let bytes = 0;
  const account = (entry: TeamEventOutboxEntry, delta: 1 | -1) => {
    total += delta;
    if (limits.totalBytes !== undefined) bytes += delta * storedBytes(entry);
  };
  const hasPending = () => total > 0;
  let batching = false;
  let pendingSave = false;
  const persist = () => {
    pendingSave = false;
    options.save(teams);
  };
  const commitChanges = () => {
    if (!options.batchCommits) return persist();
    if (batching) {
      pendingSave = true;
      return;
    }
    persist();
    batching = true;
    const current = generation;
    void Promise.resolve().then(() => {
      if (generation !== current) return;
      batching = false;
      if (pendingSave) persist();
    });
  };

  const trimTeam = (teamId: string) => {
    const entries = teams[teamId];
    if (limits.perTeam !== undefined && entries && entries.length > limits.perTeam) {
      for (const entry of entries.splice(0, entries.length - limits.perTeam)) account(entry, -1);
    }
  };

  /** 모든 팀을 합쳐 줄 수나 크기가 상한을 넘으면 먼저 넣은 줄부터 버린다 — 팀마다 넣은 차례대로 놓였으니 맨 앞만 견준다. */
  const trimTotal = () => {
    if (limits.total === undefined && limits.totalBytes === undefined) {
      return;
    }
    const over = () =>
      (limits.total !== undefined && total > limits.total) ||
      (limits.totalBytes !== undefined && bytes > limits.totalBytes);
    while (over()) {
      let oldest: string | null = null;
      for (const [teamId, entries] of Object.entries(teams)) {
        if (
          entries.length > 0 &&
          (oldest === null || (entries[0]!.queuedAt ?? 0) < (teams[oldest]![0]!.queuedAt ?? 0))
        ) {
          oldest = teamId;
        }
      }
      if (oldest === null) {
        return;
      }
      const dropped = teams[oldest]!.shift()!;
      account(dropped, -1);
      if (teams[oldest]!.length === 0) {
        delete teams[oldest];
      }
    }
  };

  const schedule = (delayMs = TEAM_EVENT_FLUSH_DELAY_MS) => {
    if (!hasPending()) {
      return;
    }
    const dueAt = Date.now() + delayMs;
    if (timer && timerDueAt <= dueAt) {
      return;
    }
    timer?.cancel();
    timerDueAt = dueAt;
    timer = setTimer(() => {
      timer = null;
      void flush();
    }, delayMs);
  };

  const dropTeam = (teamId: string) => {
    if (teams[teamId]) {
      for (const entry of teams[teamId]) account(entry, -1);
      delete teams[teamId];
      persist();
    }
  };

  /** 그 팀의 대기열을 묶음씩 보낸다. 팀을 아직 열지 못했으면 남긴다(팀 목록을 다시 읽으면 kick 이 깨운다). */
  const flushTeam = async (teamId: string, current: number) => {
    for (;;) {
      const entries = teams[teamId];
      if (!entries || entries.length === 0) {
        return;
      }
      const batch = takeTeamEventBatch(entries, eventBatchBytes);
      const keys = batch.map((entry) => sendingKey(teamId, entry.eventId));
      for (const key of keys) {
        sending.add(key);
      }
      let outcome: TeamEventSendOutcome;
      try {
        outcome = await options.send(teamId, batch);
      } finally {
        for (const key of keys) {
          sending.delete(key);
        }
      }
      if (generation !== current || outcome === "not-open") {
        return;
      }
      if (outcome === "gone" || outcome === "unsupported") {
        // 팀에서 빠졌거나 팀 기록을 모르는 서버 — 쌓아 두지 않는다.
        dropTeam(teamId);
        return;
      }
      if (outcome === "too-large" && batch.length > 1) {
        // 앞단(또는 서버)의 본문 한도가 이 묶음보다 작다 — 반으로 줄여 다시 묶는다.
        eventBatchBytes = shrinkTeamEventBatchBytes(batch);
        continue;
      }
      if (outcome === "too-large") {
        // 한 줄만으로도 너무 크다 — 다시 보내도 같으니 버리고 다음으로 간다(뒤의 줄을 막지 않게).
        warn("a line of team activity was too large to send");
      }
      if (outcome === "rejected") {
        // 서버가 이 묶음을 받을 수 없다고 답했다(형식 오류) — 다시 보내도 같으니 버리고 다음으로 간다.
        warn("the server rejected a batch of team activity");
      }
      const sent = new Set(batch.map((entry) => entry.eventId));
      const rest = (teams[teamId] ?? []).filter((entry) => {
        if (!sent.has(entry.eventId)) return true;
        account(entry, -1);
        return false;
      });
      if (rest.length > 0) {
        teams[teamId] = rest;
      } else {
        delete teams[teamId];
      }
      persist();
    }
  };

  const runFlush = async () => {
    const current = generation;
    await options.ready?.();
    let failed = false;
    for (const teamId of Object.keys(teams)) {
      if (generation !== current) {
        return;
      }
      try {
        await flushTeam(teamId, current);
      } catch (error) {
        failed = true;
        warn("kept team activity for the next upload", error instanceof Error ? error.message : String(error));
      }
    }
    if (generation !== current) {
      return;
    }
    if (failed) {
      retryDelayMs = Math.min(TEAM_EVENT_MAX_RETRY_DELAY_MS, retryDelayMs * 2);
      schedule(retryDelayMs);
    } else {
      retryDelayMs = TEAM_EVENT_FLUSH_DELAY_MS;
    }
  };

  function flush(): Promise<void> {
    if (flushing) {
      flushAgain = true;
      return flushing;
    }
    flushing = runFlush().finally(() => {
      flushing = null;
      if (flushAgain) {
        flushAgain = false;
        void flush();
      }
    });
    return flushing;
  }

  return {
    enqueue(teamId, entry) {
      (teams[teamId] ??= []).push(entry);
      account(entry, 1);
      trimTeam(teamId);
      trimTotal();
    },
    replace(teamId, eventId, update) {
      const queued = teams[teamId]?.find((entry) => entry.eventId === eventId);
      if (!queued || sending.has(sendingKey(teamId, eventId))) {
        return false;
      }
      account(queued, -1);
      queued.body = update.body;
      queued.createdAt = update.createdAt;
      measured.delete(queued);
      account(queued, 1);
      return true;
    },
    restore(restored) {
      for (const [teamId, entries] of Object.entries(restored)) {
        if (!Array.isArray(entries) || entries.length === 0) {
          continue;
        }
        const fresh = teams[teamId] ?? [];
        const known = new Set(fresh.map((entry) => entry.eventId));
        const restoredEntries = entries.filter((entry) => !known.has(entry.eventId));
        for (const entry of restoredEntries) account(entry, 1);
        teams[teamId] = [...restoredEntries, ...fresh];
        trimTeam(teamId);
      }
      trimTotal();
    },
    commit(delayMs = TEAM_EVENT_FLUSH_DELAY_MS) {
      commitChanges();
      schedule(delayMs);
    },
    persist,
    schedule,
    flush,
    kick() {
      if (hasPending()) {
        retryDelayMs = TEAM_EVENT_FLUSH_DELAY_MS;
        schedule(0);
      }
    },
    forgetTeam: dropTeam,
    async flushWithin(timeoutMs) {
      timer?.cancel();
      timer = null;
      if (!hasPending()) {
        return;
      }
      let timeout: { cancel(): void } | undefined;
      await Promise.race([
        flush(),
        new Promise<void>((resolve) => {
          timeout = setTimer(resolve, timeoutMs);
        }),
      ]);
      timeout?.cancel();
    },
    hasPending,
    teams: () => teams,
    reset() {
      generation += 1;
      batching = pendingSave = false;
      timer?.cancel();
      timer = null;
      teams = {};
      total = bytes = 0;
      retryDelayMs = TEAM_EVENT_FLUSH_DELAY_MS;
      // 다음 계정·서버는 다른 앞단일 수 있다.
      eventBatchBytes = SYNC_PUSH_BATCH_BYTES;
    },
  };
}
