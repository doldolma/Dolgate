// '서버에 있는 시각' 표 — 볼트마다 레코드(종류·id)가 서버에 있는 시각(ms, 지운 표시도)을 적어 둔다. 올릴 것은 편집하는 곳마다 적지
// 않고 이 표로 센다: 표와 시각이 다른 로컬 레코드(고쳤거나 서버에 없다)와 지움 대기열. 서버가 받으면 표에 그 시각을 적고, 통째 답이면
// 표를 그 답으로 갈아 끼운다(다른 기기가 볼트를 새로 만들면 로컬 것을 다시 올린다). 데스크톱·폰, 개인·팀 볼트가 함께 쓴다.
//
// 로컬에 없는 레코드를 지움으로 미루어 보지 않는다 — 폰은 아는 종류만 담아 로컬이 계정의 일부일 뿐이다. 지움은 지움 대기열로만 간다.

import type { SyncCursor, SyncRemoteAnswer } from "./sync-loop";
import type { SyncOutboxEntry } from "./sync-loop-merge";

/** 볼트 하나의 동기화 위치 — 커서(받은 리비전)와 '서버에 있는 시각' 표(`종류\0id` → ms). */
export interface SyncVaultPosition {
  cursor: SyncCursor | null;
  serverAt: Record<string, number>;
}

export function emptySyncVaultPosition(): SyncVaultPosition {
  return { cursor: null, serverAt: {} };
}

export function syncRecordKey(kind: string, id: string): string {
  return `${kind}\0${id}`;
}

/** 시각(ISO)을 견줄 수 있는 수로. 읽을 수 없으면 null. */
function timeOf(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 올릴 것 — 표와 시각이 다른 로컬 레코드와 지움 대기열. seq 는 그 레코드의 시각이다: 올리는 사이 다시 고치면 시각이 바뀌어
 * '보냈다'로 지워지지 않는다.
 */
export function deriveSyncOutbox(
  records: Iterable<{ kind: string; id: string; updatedAt: string }>,
  deletions: Iterable<{ kind: string; recordId: string; deletedAt: string }>,
  serverAt: Readonly<Record<string, number>>,
): SyncOutboxEntry[] {
  const entries: SyncOutboxEntry[] = [];
  for (const record of records) {
    const at = timeOf(record.updatedAt);
    if (at !== null && serverAt[syncRecordKey(record.kind, record.id)] !== at) {
      entries.push({ kind: record.kind, id: record.id, op: "upsert", seq: at });
    }
  }
  for (const deletion of deletions) {
    const at = timeOf(deletion.deletedAt);
    if (at !== null) {
      entries.push({ kind: deletion.kind, id: deletion.recordId, op: "delete", deletedAt: deletion.deletedAt, seq: at });
    }
  }
  return entries;
}

/** 서버 1.9.5 까지는 시각을 초까지만 돌려준다 — 내가 올린 시각을 초로 자른 것이면 같은 것이다(다르다고 보면 끝없이 다시 올린다). */
function isCutToSeconds(at: number, sent: number): boolean {
  return Math.floor(sent / 1000) * 1000 === at;
}

/** 받은 레코드의 시각을 표에 적는다. 통째 답이면 표를 그 답으로 갈아 끼운다(서버의 모든 것이다). */
export function nextServerAt(
  serverAt: Readonly<Record<string, number>>,
  answer: Pick<SyncRemoteAnswer, "records" | "full">,
): Record<string, number> {
  const next: Record<string, number> = answer.full ? {} : { ...serverAt };
  for (const [kind, records] of Object.entries(answer.records)) {
    for (const record of records ?? []) {
      const at = timeOf(record.updated_at);
      if (at !== null) {
        const key = syncRecordKey(kind, record.id);
        const known = serverAt[key];
        next[key] = known !== undefined && isCutToSeconds(at, known) ? known : at;
      }
    }
  }
  return next;
}

/** 서버가 받은 줄을 표에 적는다(지움도 그 시각으로). */
export function recordSentAt(serverAt: Record<string, number>, sent: readonly SyncOutboxEntry[]): void {
  for (const entry of sent) {
    serverAt[syncRecordKey(entry.kind, entry.id)] = entry.seq;
  }
}

/** 표가 아는 그 레코드의 마지막 시각(ISO) — 다음 쓰기를 그보다 뒤로 적을 때 쓴다(지운 표시도 든다). 모르면 null. */
export function serverTimeOf(serverAt: Readonly<Record<string, number>>, kind: string, id: string): string | null {
  const at = serverAt[syncRecordKey(kind, id)];
  return typeof at === "number" && Number.isFinite(at) ? new Date(at).toISOString() : null;
}
