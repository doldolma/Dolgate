import {
  changedFields,
  deletedContent,
  stamped,
  type ChangeAuthor,
  type ChangeLog,
  type GroupRecord,
  type HostRecord,
  type RecordChange,
} from '@dolssh/shared-core';
import { createRandomUuid } from './mobile';
import type { SyncOutboxEntry } from './sync-outbox';

/*
 * 폰에서 고친 호스트·그룹을 볼트 이력에 남긴다(규칙은 shared-core vault-changes.ts, 데스크톱과 같다).
 *
 * 이력을 보고 합치는 것은 데스크톱이 한다. 폰은 고친 것을 올리기만 하므로 이력을 쌓아 두지 않는다 — 고칠 때마다 새 줄을 만들고, 그
 * 레코드까지 서버에 닿으면 지운다(store/personal-vault-sync.ts). 비밀번호는 적지 않는다: 이 줄은 앱 저장소에 그대로 남는다. 받은
 * 데스크톱이 대신 적는다.
 */

/** 줄을 쓴 기기 — 폰의 줄은 한 번만 쓰고 고치지 않으므로 어느 폰인지 가릴 일이 없다. */
const PHONE = 'phone';

export interface EditedRecords {
  hosts?: HostRecord[];
  groups?: GroupRecord[];
}

/** 고친 목록에 "이력을 아는 앱이 썼다"는 표시를 찍고, 무엇이 바뀌었는지 적을 줄을 만든다. 지운 것은 deletions 다. */
export function recordEdits(
  before: Required<EditedRecords>,
  next: EditedRecords,
  deletions: readonly SyncOutboxEntry[],
  by: ChangeAuthor,
): { records: EditedRecords; changes: ChangeLog[] } {
  const set = createRandomUuid();
  const changes: ChangeLog[] = [];
  const write = (
    kind: 'hosts' | 'groups',
    recordId: string,
    time: string,
    change: Pick<RecordChange, 'fields' | 'deleted'>,
  ) => {
    changes.push({
      id: createRandomUuid(),
      kind,
      recordId,
      deviceId: PHONE,
      changes: [{ set, time, by, ...change }],
      updatedAt: time,
    });
  };
  const settle = <T extends HostRecord | GroupRecord>(
    kind: 'hosts' | 'groups',
    records: T[] | undefined,
    had: readonly T[],
  ): T[] | undefined => {
    const previous = new Map(had.map(record => [record.id, record]));
    return records?.map(record => {
      const was = previous.get(record.id);
      if (was?.updatedAt === record.updatedAt) {
        return record;
      }
      const fields = was && changedFields(kind, was, record);
      if (fields) {
        write(kind, record.id, record.updatedAt, { fields });
      }
      return stamped(record);
    });
  };
  const records: EditedRecords = {
    hosts: settle('hosts', next.hosts, before.hosts),
    groups: settle('groups', next.groups, before.groups),
  };
  for (const entry of deletions) {
    if (entry.op === 'delete') {
      const record = [...before.hosts, ...before.groups].find(item => item.id === entry.id);
      if (record) {
        write(entry.kind, entry.id, entry.deletedAt, { deleted: deletedContent(entry.kind, record) });
      }
    }
  }
  return { records, changes };
}
