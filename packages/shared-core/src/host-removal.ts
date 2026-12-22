import { isSshHostRecord, normalizeJumpHostIds } from './models';
import type { HostRecord } from './models';

// 호스트를 지우는 규칙 하나. 데스크톱(호스트 삭제·그룹째 삭제)과 폰(호스트 삭제·그룹째 삭제)이 모두 이것으로 지운다.
// 지우는 곳마다 목록에서 따로 걸러 내다가, 남은 호스트의 점프 호스트 정리가 데스크톱 호스트 삭제에만 들어가 나머지에서
// 빠졌다 — 그룹째 지운 베스천을 다른 호스트가 계속 점프 호스트로 가리켜 연결이 "점프 호스트를 찾을 수 없습니다" 로 멈췄다.

/**
 * hosts 에서 ids 의 호스트를 뺀다. 남은 SSH 호스트의 점프 호스트 목록에서도 지운 호스트를 빼고(옛 단일 필드는 첫 홉으로
 * 맞춘다), 그렇게 바뀐 호스트에는 timestamp 를 찍는다 — 동기화는 바뀐 시각이 서버와 다른 레코드만 올리므로, 안 찍으면 이
 * 정리가 지운 기기에만 남고 다른 기기는 지운 호스트를 계속 가리킨다. 바뀌지 않은 호스트는 그대로(같은 객체) 둔다.
 */
export function removeHostsFrom<T extends HostRecord>(
  hosts: readonly T[],
  ids: Iterable<string>,
  timestamp: string,
): T[] {
  const removed = new Set(ids);
  const next: T[] = [];
  for (const host of hosts) {
    if (removed.has(host.id)) {
      continue;
    }
    if (!isSshHostRecord(host)) {
      next.push(host);
      continue;
    }
    const chain = normalizeJumpHostIds(host.jumpHostIds, host.jumpHostId);
    if (!chain.some((id) => removed.has(id))) {
      next.push(host);
      continue;
    }
    const kept = chain.filter((id) => !removed.has(id));
    next.push({
      ...host,
      jumpHostId: kept[0] ?? null,
      jumpHostIds: kept.length > 0 ? kept : null,
      updatedAt: timestamp,
    });
  }
  return next;
}
