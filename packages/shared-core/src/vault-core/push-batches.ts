/*
 * 올리기를 작은 묶음으로 나눈다. 기록은 저마다 이기고 지고 로그는 덧붙기만 하므로, 나눠 보내도 결과가 같다.
 *
 * 나누는 까닭은 서버 앞의 리버스 프록시다. nginx 는 기본으로 본문을 1MB 까지만 받고, 넘으면 서버에 닿기도 전에 413 을 준다. 앞단 설정에 따라
 * 갈리므로, 어떤 설정이어도 올라가게 한다.
 */
import type { SyncRecord } from "../api";
import { VAULT_KINDS } from "./kinds";

/**
 * 묶음 하나의 처음 크기(바이트). nginx 기본 한도의 1/4 이다. 앞단이 413 을 주면서 연결을 먼저 끊으면 앱에는 네트워크 오류로 보일 수 있어,
 * 처음부터 413 이 드물게 한다.
 */
export const PUSH_BATCH_BYTES = 256 * 1024;

/** 413 을 받아 줄인 크기 — 앱이 켜져 있는 동안 서버마다 기억한다. */
const learned = new Map<string, number>();

/** 이 서버로 한 번에 보낼 크기. */
export function pushBatchBytes(serverKey: string): number {
  return learned.get(serverKey) ?? PUSH_BATCH_BYTES;
}

/** 앞단이 이 묶음을 크다고 거절했다 — 앞으로 그 반씩 보낸다. */
export function halveBatches(serverKey: string, rejected: ReadonlyArray<{ bytes: number }>): void {
  learned.set(serverKey, Math.max(1, Math.floor(rejected.reduce((sum, { bytes }) => sum + bytes, 0) / 2)));
}

/** 시험용 — 기억한 크기를 잊는다. */
export function resetPushBatches(): void {
  learned.clear();
}

/** 앞에서부터 한 묶음을 뗀다. 하나가 그 자체로 크면 그것 혼자 간다 — 앞단의 한도가 더 클 수 있다. */
export function takeBatch<T extends { bytes: number }>(items: Iterable<T>, maxBytes: number, maxItems = Infinity): T[] {
  const batch: T[] = [];
  let bytes = 0;
  for (const item of items) {
    if (batch.length > 0 && (batch.length === maxItems || bytes + item.bytes > maxBytes)) {
      break;
    }
    batch.push(item);
    bytes += item.bytes;
  }
  return batch;
}

/** 본문에서 차지하는 바이트 — 뒤따르는 쉼표까지. */
export function sentBytes(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value)) + 1;
}

const KIND_ORDER = Object.keys(VAULT_KINDS);

/**
 * 싣는 차례 — 가리킴을 받는 것부터(kinds.ts 의 차례), 모르는 종류는 끝에. 지운 것은 그 뒤에 거꾸로 싣는다. 묶음 사이에 다른 기기가 받아 가도
 * 없는 것을 가리키는 기록을 보지 않는다.
 */
export function pushOrder<T extends { kind: string; record: SyncRecord }>(entries: readonly T[]): T[] {
  const rank = ({ kind }: T) => (KIND_ORDER.includes(kind) ? KIND_ORDER.indexOf(kind) : KIND_ORDER.length);
  const written = entries.filter(({ record }) => !record.deleted_at).sort((left, right) => rank(left) - rank(right));
  const deleted = entries.filter(({ record }) => record.deleted_at).sort((left, right) => rank(right) - rank(left));
  return [...written, ...deleted];
}

/** 문자열이 UTF-8 로 몇 바이트인가(TextEncoder 없이 — React Native 에서도 돈다). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      // 서로게이트 짝 하나가 4바이트다.
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}
