import {
  enqueueManySyncOutbox,
  enqueueSyncOutbox,
  type SyncOutboxEntry,
} from "../src/lib/sync-outbox";

describe("enqueueSyncOutbox", () => {
  // 같은 레코드를 열 번 고쳐도 한 번만 밀려야 한다. 항목마다 쌓이면 오프라인에서 편집할수록
  // 큐가 커지고 같은 값을 여러 번 보낸다.
  it("collapses repeated edits of the same record", () => {
    let queue: SyncOutboxEntry[] = [];
    for (let index = 0; index < 5; index += 1) {
      queue = enqueueSyncOutbox(queue, { kind: "hosts", id: "h1", op: "upsert" });
    }

    expect(queue).toHaveLength(1);
  });

  // 고쳤다가 지웠으면 지운 것만 밀어야 한다. 수정이 뒤에 남으면 서버가 되살린다.
  it("lets a delete replace an earlier upsert", () => {
    const queue = enqueueManySyncOutbox(
      [],
      [
        { kind: "hosts", id: "h1", op: "upsert" },
        { kind: "hosts", id: "h1", op: "delete", deletedAt: "2026-08-23T00:00:00.000Z" },
      ],
    );

    expect(queue).toEqual([
      { kind: "hosts", id: "h1", op: "delete", deletedAt: "2026-08-23T00:00:00.000Z" },
    ]);
  });

  it("keeps different kinds with the same id apart", () => {
    const queue = enqueueManySyncOutbox(
      [],
      [
        { kind: "hosts", id: "x", op: "upsert" },
        { kind: "groups", id: "x", op: "upsert" },
      ],
    );

    expect(queue).toHaveLength(2);
  });
});

// 보낼 자리가 없는 삭제는 **큐에 넣을 수조차 없어야 한다.** 예전에는 넣을 수 있었고, 그
// 항목은 서버로 가지도 않은 채 큐에서 빠졌다 — 모바일에서만 지워지고 서버에는 남는다.
// 아래 줄의 주석을 풀면 컴파일이 깨진다(그게 이 시험의 내용이다).
describe('sync outbox delete safety', () => {
  it('삭제는 서버가 tombstone 을 받는 종류에만 허용된다', () => {
    const allowed: SyncOutboxEntry[] = [
      { kind: 'hosts', id: 'h1', op: 'delete', deletedAt: '2026-08-01T00:00:00.000Z' },
      { kind: 'groups', id: 'g1', op: 'delete', deletedAt: '2026-08-01T00:00:00.000Z' },
    ];
    expect(allowed).toHaveLength(2);

    // @ts-expect-error 자격증명 삭제는 보낼 자리가 없어 큐에 넣을 수 없다.
    const rejected: SyncOutboxEntry = { kind: 'secrets', id: 's1', op: 'delete' };
    // @ts-expect-error 호스트키 삭제도 마찬가지다.
    const rejectedKnownHost: SyncOutboxEntry = { kind: 'knownHosts', id: 'k1', op: 'delete' };
    expect([rejected, rejectedKnownHost]).toHaveLength(2);
  });
});
