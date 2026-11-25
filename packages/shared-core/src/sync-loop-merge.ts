// 동기화 루프의 순수한 규칙 — 대기열 다루기와, 받은 레코드를 로컬과 견주기(레코드마다 나중 시각이 이긴다). 데스크톱·폰 공용.
//
// 플랫폼은 받은 것을 적용할 때(applyRemote) mergeRemoteRecords 로 정하고, 로컬 저장·대기열 바꾸기·커서 저장을 한 번에 한다.
// 정하는 것과 저장하는 것 사이에 로컬 편집이 끼지 않게 — 읽기·정하기·쓰기를 한 자리에서 한다.

import type { SyncRecord } from "./api";

/**
 * 대기열 한 줄 — 서버가 받았다고 답할 때까지 들고 있는 로컬 변경. 값은 담지 않는다(올릴 때 로컬에서 다시 만든다 — 같은
 * 레코드를 열 번 고쳐도 한 줄이고, 옛 값이 나중에 올라가는 일이 없다). 지움만 시각을 든다 — 로컬에 레코드가 없어 다시 만들
 * 근거가 없다. seq 는 넣을 때마다 커진다: 올리는 사이 다시 고친 줄을 '보냈다'로 지우지 않게 한다.
 */
export type SyncOutboxEntry =
  | { kind: string; id: string; op: "upsert"; seq: number }
  | { kind: string; id: string; op: "delete"; deletedAt: string; seq: number };

/** 대기열에 넣을 변경 하나. */
export type SyncOutboxChange =
  | { kind: string; id: string; op: "upsert" }
  | { kind: string; id: string; op: "delete"; deletedAt: string };

// 서버(Go time.RFC3339)가 받는 시각 모양. toISOString() 이 이것을 만든다.
const SYNC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * 서버가 받는 레코드인가 — id 는 빈 칸 아닌 문자열, 시각은 RFC3339. 서버는 하나라도 어긋나면 올리기 전체를 400 으로
 * 거절한다(2026-10-23, 옛 빌드가 지움 기록의 id 자리에 배열을 썼다). 그래서 루프가 올리기 전에 거른다.
 */
export function isPushableSyncRecord(record: SyncRecord): boolean {
  const deletedAt = record.deleted_at;
  return (
    typeof record.id === "string" &&
    record.id.length > 0 &&
    typeof record.updated_at === "string" &&
    SYNC_TIMESTAMP_PATTERN.test(record.updated_at) &&
    (deletedAt === undefined ||
      deletedAt === null ||
      deletedAt === "" ||
      (typeof deletedAt === "string" && SYNC_TIMESTAMP_PATTERN.test(deletedAt)))
  );
}

/** 서버가 받지 않을 모양의 레코드를 뺀다(빠진 것이 있으면 알린다). 걸러서 빈 종류는 싣지 않고, 처음부터 빈 종류는 그대로 둔다. */
export function keepPushableSyncRecords(payload: Record<string, SyncRecord[]>): Record<string, SyncRecord[]> {
  let dropped = 0;
  const kept: Record<string, SyncRecord[]> = {};
  for (const [kind, records] of Object.entries(payload)) {
    const pushable = records.filter(isPushableSyncRecord);
    dropped += records.length - pushable.length;
    if (pushable.length > 0 || records.length === 0) {
      kept[kind] = pushable;
    }
  }
  if (dropped > 0) {
    console.warn("[sync] dropped records the server would reject", { dropped });
  }
  return kept;
}

function entryKey(kind: string, id: string): string {
  return `${kind}\0${id}`;
}

/** 변경을 대기열에 넣는다. 같은 (종류, id)는 마지막 변경 하나만 남는다(고쳤다가 지웠으면 지움만). */
export function enqueueSyncOutbox(outbox: readonly SyncOutboxEntry[], changes: readonly SyncOutboxChange[]): SyncOutboxEntry[] {
  let seq = outbox.reduce((highest, entry) => Math.max(highest, entry.seq), 0);
  const byKey = new Map(outbox.map((entry) => [entryKey(entry.kind, entry.id), entry]));
  for (const change of changes) {
    seq += 1;
    byKey.delete(entryKey(change.kind, change.id));
    byKey.set(entryKey(change.kind, change.id), { ...change, seq });
  }
  return [...byKey.values()];
}

/** 서버가 받은 줄을 뺀다. 그 사이 다시 고쳐 seq 가 바뀐 줄은 남긴다. */
export function removeSentSyncOutbox(outbox: readonly SyncOutboxEntry[], sent: readonly SyncOutboxEntry[]): SyncOutboxEntry[] {
  const sentSeq = new Map(sent.map((entry) => [entryKey(entry.kind, entry.id), entry.seq]));
  return outbox.filter((entry) => sentSeq.get(entryKey(entry.kind, entry.id)) !== entry.seq);
}

/** 받은 것을 로컬과 견줄 때 필요한 것. */
export interface SyncRemoteMergeInput {
  /** 받은 레코드(종류 → 레코드, 지운 표시 포함). */
  remote: Readonly<Record<string, readonly SyncRecord[] | undefined>>;
  /** 통째 답인가 — 그러면 답에 없는 로컬 레코드는 서버에 없는 것이다. */
  full: boolean;
  outbox: readonly SyncOutboxEntry[];
  /** 살아 있는 로컬 레코드의 시각(updatedAt). 없으면 null. */
  localTime(kind: string, id: string): string | null;
  /** 살아 있는 로컬 레코드 전부 — 통째 답일 때만 부른다. */
  localRecords(): Iterable<{ kind: string; id: string }>;
  /** 이 기기가 이 볼트에 쓸 수 있는가. 팀의 읽기 전용 멤버면 false — 서버 것을 그대로 따른다. */
  writable: boolean;
}

/** 견준 결과 — 플랫폼이 한 번에 적용한다. */
export interface SyncRemoteMerge {
  /** 이긴 받은 레코드 — 풀어 저장한다. 지운 표시면 로컬에서 지운다. */
  take: Array<{ kind: string; record: SyncRecord }>;
  /** 받은 것이 이겨 대기열에서 뺄 줄. */
  drop: SyncOutboxEntry[];
  /** 대기열에 넣을 레코드 — 로컬이 더 새로운데 대기열에 없거나, 통째 답에 없는 로컬 레코드(아직 안 올라간 것). */
  enqueue: Array<{ kind: string; id: string }>;
  /** 로컬에서 지울 레코드 — 읽기 전용 볼트에서 통째 답에 없는 로컬 레코드. */
  remove: Array<{ kind: string; id: string }>;
}

function timeOf(value: string | null | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * 받은 레코드를 로컬과 견준다 — 레코드마다 나중 시각이 이긴다(서버도 같은 규칙이다). 시각이 같으면 로컬을 둔다: 내가 올린 것이
 * 되돌아온 것이 거의 늘 이 경우라 다시 풀지 않는다. 아직 못 올린 로컬 변경(대기열)은 지움이면 그 시각으로 견준다.
 */
export function mergeRemoteRecords(input: SyncRemoteMergeInput): SyncRemoteMerge {
  const pending = new Map(input.outbox.map((entry) => [entryKey(entry.kind, entry.id), entry]));
  const result: SyncRemoteMerge = { take: [], drop: [], enqueue: [], remove: [] };
  const seen = new Set<string>();

  for (const [kind, records] of Object.entries(input.remote)) {
    for (const record of records ?? []) {
      const key = entryKey(kind, record.id);
      seen.add(key);
      const entry = pending.get(key);
      const deleted = Boolean(record.deleted_at);
      const local = input.localTime(kind, record.id);

      if (!input.writable) {
        // 서버 것을 그대로 — 못 올린 변경은 버린다(올릴 수 없다).
        if (entry) {
          result.drop.push(entry);
        }
        if (deleted ? local !== null : local === null || timeOf(local) !== timeOf(record.updated_at)) {
          result.take.push({ kind, record });
        }
        continue;
      }

      const localAt = entry?.op === "delete" ? entry.deletedAt : local;
      if (localAt === null) {
        if (entry) {
          result.drop.push(entry);
        }
        if (!deleted) {
          result.take.push({ kind, record });
        }
        continue;
      }
      const remoteMs = timeOf(record.updated_at);
      const localMs = timeOf(localAt);
      if (remoteMs > localMs) {
        if (entry) {
          result.drop.push(entry);
        }
        if (!deleted || local !== null) {
          result.take.push({ kind, record });
        }
      } else if (localMs > remoteMs && !entry) {
        result.enqueue.push({ kind, id: record.id });
      }
    }
  }

  if (input.full) {
    for (const { kind, id } of input.localRecords()) {
      const key = entryKey(kind, id);
      if (seen.has(key)) {
        continue;
      }
      if (input.writable) {
        if (!pending.has(key)) {
          result.enqueue.push({ kind, id });
        }
      } else {
        result.remove.push({ kind, id });
        const entry = pending.get(key);
        if (entry) {
          result.drop.push(entry);
        }
      }
    }
  }
  return result;
}

/** 견준 결과의 대기열 몫(drop·enqueue)을 대기열에 반영한다. */
export function applyMergeToSyncOutbox(outbox: readonly SyncOutboxEntry[], merge: Pick<SyncRemoteMerge, "drop" | "enqueue">): SyncOutboxEntry[] {
  const kept = removeSentSyncOutbox(outbox, merge.drop);
  return enqueueSyncOutbox(
    kept,
    merge.enqueue.map(({ kind, id }) => ({ kind, id, op: "upsert" as const })),
  );
}

/**
 * 통째 답에서 살아 있는(지운 표시가 아닌) 레코드 하나 — 플랫폼이 풀어 지금 키가 맞는지 본다. 받은 것은 시각이 같으면 풀지 않고
 * 넘어가므로(내 올리기의 메아리), 다른 기기가 동기화 암호를 바꾸고 같은 시각으로 다시 올린 통째 답은 이것으로만 알아챈다.
 * kinds 를 주면 그 종류에서만 고른다.
 */
export function firstLiveSyncRecord(
  records: Readonly<Record<string, readonly SyncRecord[] | undefined>>,
  kinds?: ReadonlySet<string>,
): SyncRecord | null {
  for (const [kind, list] of Object.entries(records)) {
    if (kinds && !kinds.has(kind)) {
      continue;
    }
    const live = (list ?? []).find((record) => !record.deleted_at && Boolean(record.encrypted_payload));
    if (live) {
      return live;
    }
  }
  return null;
}

