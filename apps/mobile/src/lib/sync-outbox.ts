// 아직 서버에 밀지 못한 지움(개인 볼트의 syncOutbox). 고친 것은 여기 넣지 않는다 — 동기화 루프가 '서버에 있는 시각' 표와
// 견줘 센다(store/personal-vault-sync.ts). 지움만 남기는 것은 로컬에 그 레코드가 이미 없어 셀 근거가 없기 때문이다. 고침
// 줄(upsert)은 출시된 앱이 남긴 대기열을 읽을 때의 모양이다 — 읽으면 버린다.

export type SyncOutboxKind = 'hosts' | 'groups' | 'knownHosts' | 'secrets';

/**
 * 삭제를 서버로 실제 보낼 수 있는 종류.
 *
 * 페이로드에 tombstone 자리가 있는 것이 호스트와 그룹뿐이다. 나머지 종류의 삭제를 큐에
 * 넣을 수 있게 두면, 그 항목은 **보내지지도 않고 큐에서 빠져** 모바일에서만 지워지고
 * 서버에는 남는다 — 오류도 안 나고 알 방법도 없다. 그런 항목을 아예 만들 수 없게 한다.
 */
export type SyncOutboxDeletableKind = Extract<
  SyncOutboxKind,
  'hosts' | 'groups'
>;

export type SyncOutboxEntry =
  | { kind: SyncOutboxKind; id: string; op: 'upsert' }
  | {
      kind: SyncOutboxDeletableKind;
      id: string;
      op: 'delete';
      /** 툼스톤의 시각. 로컬에 레코드가 이미 없어 다시 만들 근거가 없기 때문에 들고 간다. */
      /**
       * 언제 지웠는가. **필수다** — 서버·다른 기기의 병합이 이 값을 `updatedAt` 과 견주므로,
       * 빠지면 그 삭제는 어떤 레코드보다도 오래된 것이 되어 진다(= 지운 것이 되살아난다).
       */
      deletedAt: string;
    };

/**
 * 항목을 큐에 넣는다. 같은 (kind, id) 는 하나만 남는다.
 *
 * 삭제가 수정을 이긴다 — 고쳤다가 지웠으면 지운 것만 밀어야 한다. 반대로 지웠다가 같은 id 로
 * 다시 만드는 일은 없다(id 는 새로 생성된다).
 */
export function enqueueSyncOutbox(
  queue: SyncOutboxEntry[],
  entry: SyncOutboxEntry
): SyncOutboxEntry[] {
  const rest = queue.filter(
    (item) => !(item.kind === entry.kind && item.id === entry.id)
  );
  return [...rest, entry];
}

export function enqueueManySyncOutbox(
  queue: SyncOutboxEntry[],
  entries: SyncOutboxEntry[]
): SyncOutboxEntry[] {
  return entries.reduce(enqueueSyncOutbox, queue);
}
