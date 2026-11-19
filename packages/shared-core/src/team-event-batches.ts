// 팀 기록 올리기(POST /teams/:id/events)를 묶음으로 자른다 — 데스크톱·모바일 공용.
//
// 서버는 한 번에 100줄까지 받는다. 줄 수로만 묶으면 긴 줄(긴 오류 문구가 실린 접속 실패 등, 본문 11KB 까지)이 모인
// 묶음이 1MB 를 넘어 서버 앞의 리버스 프록시(nginx 기본 본문 한도 1MB)가 413 을 준다 — 앱은 같은 묶음을 끝없이 다시
// 보내 그 팀 기록이 영영 올라가지 않았다. 그래서 크기로도 자른다. 처음 크기는 레코드 올리기와 같고
// (SYNC_PUSH_BATCH_BYTES — 앞단 기본 한도의 1/4), 그래도 413 이면 부르는 쪽이 반으로 줄여 다시 묶는다.
//
// React Native 에서도 돌아야 하므로 Node·브라우저 전용 API 를 쓰지 않는다.

import { utf8ByteLength } from "./sync-push-batches";
import { sealedTeamEventLength } from "./team-history-crypto";

/** 서버가 한 번에 받는 줄 수(sync-api 의 teamEventBatchMax). */
export const TEAM_EVENT_BATCH_MAX = 100;

/** 대기열의 한 줄 — 데스크톱·모바일 대기열이 같은 칸을 쓴다. 본문은 잠그기 전이다. */
export interface TeamEventBatchEntry {
  eventId: string;
  createdAt: string;
  body: { v: number };
}

/** 줄 하나의 JSON 겉 — {"id":"…","createdAt":"…","payload":"…"}. */
const EVENT_FRAME_BYTES = '{"id":"","createdAt":"","payload":""}'.length;
/** 본문 전체의 겉 — {"events":[…]}. */
const ENVELOPE_BYTES = '{"events":[]}'.length;

/** 한 줄이 올리기 본문에서 차지하는 바이트(줄 사이 쉼표는 빼고). */
export function teamEventUploadBytes(entry: TeamEventBatchEntry): number {
  return (
    EVENT_FRAME_BYTES +
    utf8ByteLength(entry.eventId) +
    utf8ByteLength(entry.createdAt) +
    sealedTeamEventLength(entry.body)
  );
}

/** 묶음의 올리기 본문 크기(바이트) — 앱이 보내는 JSON 과 같다. */
export function teamEventBatchBytes(entries: readonly TeamEventBatchEntry[]): number {
  let bytes = ENVELOPE_BYTES + Math.max(0, entries.length - 1);
  for (const entry of entries) {
    bytes += teamEventUploadBytes(entry);
  }
  return bytes;
}

/**
 * 앞에서부터 한 묶음을 뗀다 — 줄 수(서버 한도)와 본문 크기(maxBytes)로 자른다. 줄 순서는 그대로다. 한 줄이 그 자체로
 * maxBytes 보다 크면 그 줄 혼자 한 묶음이다(앞단 한도는 더 클 수 있다).
 */
export function takeTeamEventBatch<T extends TeamEventBatchEntry>(entries: readonly T[], maxBytes: number): T[] {
  const batch: T[] = [];
  let bytes = ENVELOPE_BYTES;
  for (const entry of entries) {
    if (batch.length >= TEAM_EVENT_BATCH_MAX) {
      break;
    }
    const next = teamEventUploadBytes(entry) + (batch.length > 0 ? 1 : 0);
    if (batch.length > 0 && bytes + next > maxBytes) {
      break;
    }
    batch.push(entry);
    bytes += next;
  }
  return batch;
}

/**
 * 앞단이 이 묶음(여러 줄)을 413 으로 거절했다 — 다음에 쓸 묶음 크기는 그 반이다. 여러 줄 든 묶음은 늘 그 크기 안에서
 * 떼었으므로 매번 줄어 끝이 난다(한 줄만 남아도 413 이면 그 줄이 너무 크다 — 부르는 쪽이 버린다).
 */
export function shrinkTeamEventBatchBytes(rejected: readonly TeamEventBatchEntry[]): number {
  return Math.max(1, Math.floor(teamEventBatchBytes(rejected) / 2));
}
