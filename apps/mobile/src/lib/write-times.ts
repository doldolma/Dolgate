import { sameRecordContent, writeTimeAfter } from '@dolssh/shared-core';

// 여러 레코드를 한 시각으로 찍는 쓰기(그룹 이름 바꾸기·지우기)의 시각 맞추기.
//
// 레코드마다 시각이 늦은 쪽이 이기므로, 고치거나 지울 때는 그 레코드의 마지막 시각보다 뒤로 적어야 한다(writeTimeAfter —
// 시계가 빠른 다른 기기가 쓴 레코드에 지지 않게). 그룹 편집은 shared-core 의 순수 함수가 바뀐 레코드를 그 쓰기의 '지금'
// 하나로 찍으므로, 찍힌 레코드만 골라 각자 앞선 시각 뒤로 민다. 앞선 시각이 '지금'보다 이른 레코드는 그대로 '지금'이다.

interface TimedRecord {
  id: string;
  updatedAt: string;
}

/**
 * 고친 레코드 하나의 시각을 맞춘다 — 있던 것보다 뒤로. 내용이 그대로면 있던 레코드를 그대로 돌려준다: 시각만 바뀌면 바뀐 것이
 * 없는데도 올라가고, 그사이 다른 기기가 고친 것을 이긴다.
 */
export function settleEditedRecord<T extends { updatedAt: string }>(draft: T, current: T | null | undefined): T {
  if (current && sameRecordContent(draft, current)) {
    return current;
  }
  return { ...draft, updatedAt: writeTimeAfter(draft.updatedAt, current?.updatedAt) };
}

/** stamp 로 찍힌 레코드들을 각자 앞선 시각 뒤로 민다. 찍힌 레코드의 id(대기열에 넣을 것)를 함께 돌려준다. */
export function settleStampedRecords<T extends TimedRecord>(
  records: readonly T[],
  before: readonly TimedRecord[],
  stamp: string,
): { records: T[]; stampedIds: string[] } {
  const previous = new Map(before.map(record => [record.id, record.updatedAt]));
  const stampedIds: string[] = [];
  const settled = records.map(record => {
    if (record.updatedAt !== stamp) {
      return record;
    }
    stampedIds.push(record.id);
    const updatedAt = writeTimeAfter(stamp, previous.get(record.id));
    return updatedAt === stamp ? record : { ...record, updatedAt };
  });
  return { records: settled, stampedIds };
}

/** 지운 레코드들의 지움 시각 — 각자 앞선 시각 뒤로. */
export function deletionTimesAfter(
  ids: readonly string[],
  before: readonly TimedRecord[],
  stamp: string,
): Array<{ id: string; deletedAt: string }> {
  const previous = new Map(before.map(record => [record.id, record.updatedAt]));
  return ids.map(id => ({
    id,
    deletedAt: writeTimeAfter(stamp, previous.get(id)),
  }));
}
