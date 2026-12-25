import {
  dropExpiredChanges,
  isMergedKind,
  mergeWithChanges,
  unrecordedChange,
  type ChangedKind,
  type ChangeLog,
  type GroupRecord,
  type HostRecord,
  type MergedKind,
  type RecordChange,
} from "@shared";
import { CHANGE_LOG_SEAL } from "./secret-store";
import { getDesktopStateStorage, type DesktopStateFile, type DesktopVaultData, type StoredChangeLog } from "./state-storage";
import type { SyncOutboxRepository } from "./database";
import { asOneSave, writeChange } from "./vault-history";
import type { VaultRoot } from "./vault-root";
import { rememberRemovedRecord, vaultRecord } from "./vault-write-times";

/*
 * 볼트 이력의 동기화 — 이력 줄을 올리는 모양과, 받은 레코드를 이력과 맞추는 일. 개인(sync-service)과 팀(team-sync-service)이
 * 같이 쓴다.
 */

/** 이력 한 줄을 올릴 모양으로. 잠근 것(비밀번호의 이력)은 실제로 올릴 때만 푼다 — 올릴 것은 고칠 때마다 센다. */
export function changeLogCandidate(log: StoredChangeLog) {
  return {
    kind: "changes" as const,
    id: log.id,
    updatedAt: log.updatedAt,
    get value(): ChangeLog {
      const { sealed: _sealed, ...plain } = log;
      return { ...plain, changes: CHANGE_LOG_SEAL.open(log) };
    },
  };
}

/** 받은 이력 한 줄을 이 기기에 담을 모양으로. */
export function storedChangeLog(value: unknown): StoredChangeLog {
  return CHANGE_LOG_SEAL.close(value as ChangeLog);
}

const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
/** 볼트마다 이 실행에서 마지막으로 치운 때. */
const sweptAt = new Map<string, number>();

/**
 * 기간이 지난 이력을 치운다 — 받은 뒤, 올릴 것을 세기 전에 부른다(고칠 수 있는 볼트만). 줄은 고칠 때만 줄어들므로 하루에 한 번
 * 모두 살핀다. 남은 것이 없는 줄은 지운다.
 */
export function sweepExpiredChanges(root: VaultRoot): void {
  const now = Date.now();
  if (now - (sweptAt.get(root.vaultId) ?? -Infinity) < SWEEP_EVERY_MS) {
    return;
  }
  sweptAt.set(root.vaultId, now);
  const storage = getDesktopStateStorage();
  const expired = storage.read((state) => expiredChanges(state, root, now));
  if (expired.length === 0) {
    return;
  }
  storage.updateState((state) => {
    const data = root.data(state);
    for (const log of expired) {
      const index = data.changes.findIndex((stored) => stored.id === log.id);
      if (log.changes.length > 0) {
        data.changes[index] = CHANGE_LOG_SEAL.close(log);
      } else {
        data.changes.splice(index, 1);
        data.syncOutbox.push({ kind: "changes", recordId: log.id, deletedAt: log.updatedAt });
      }
    }
  });
}

function expiredChanges(state: DesktopStateFile, root: VaultRoot, now: number): ChangeLog[] {
  const data = root.data(state);
  const byRecord = new Map<string, ChangeLog[]>();
  for (const stored of data.changes) {
    const key = `${stored.kind}\0${stored.recordId}`;
    byRecord.set(key, [...(byRecord.get(key) ?? []), changeLogCandidate(stored).value]);
  }
  return [...byRecord.values()].flatMap((logs) =>
    dropExpiredChanges(logs, vaultRecord(data, logs[0].kind, logs[0].recordId) !== null, now),
  );
}

/**
 * 같은 이름의 그룹을 앱이 하나로 합치며 뺀 것들을 지움으로 올린다. 사람이 지운 것이 아니라서 이력 화면에는 보이지 않는다. 줄은 남겨
 * 둔다 — 없으면 지움을 받은 기기가 이력을 모르는 앱이 지운 것으로 보고 대신 적는다.
 */
export function deleteMergedGroups(
  vaultId: string,
  outbox: Pick<SyncOutboxRepository, "upsertDeletions">,
  groups: readonly GroupRecord[],
): void {
  if (groups.length === 0) {
    return;
  }
  for (const group of groups) {
    rememberRemovedRecord(vaultId, "groups", group.id, { updatedAt: group.updatedAt, record: group });
  }
  asOneSave(() => outbox.upsertDeletions("groups", groups.map((group) => group.id)), { app: true });
}

/** 받은 레코드 하나 — 받기 전 이 기기의 것(before)과 받은 것(after, 지웠으면 null). */
export interface ReceivedRecord {
  kind: ChangedKind;
  id: string;
  time: string;
  before: object | null;
  after: object | null;
}

/**
 * 받은 것을 이력과 맞춘다. 받기가 레코드와 이력을 다 놓은 뒤, 같은 쓰기에서 부른다(고칠 수 있는 볼트만).
 *
 * - 호스트와 그룹은 이력과 합쳐 다시 놓는다. 서버에 있는 것과 달라지면 새 시각이 찍혀 다음 올리기가 가져간다.
 * - 이력 없이 바뀐 것(이력을 모르는 앱, 비밀번호를 고친 폰)은 이 기기가 대신 적는다.
 *
 * 합쳐서 받은 것과 달라진 레코드가 있으면 true.
 */
export function reconcileReceived(
  data: DesktopVaultData,
  deviceId: string,
  received: { records: readonly ReceivedRecord[]; logs: readonly ChangeLog[] },
): boolean {
  const changesOf = (kind: ChangedKind, recordId: string): RecordChange[] =>
    data.changes
      .filter((log) => log.kind === kind && log.recordId === recordId)
      .flatMap((log) => CHANGE_LOG_SEAL.open(log));
  const merging = new Map<string, Pick<ReceivedRecord, "id" | "before" | "after"> & { kind: MergedKind }>();
  for (const { kind, recordId } of received.logs) {
    if (isMergedKind(kind)) {
      merging.set(`${kind}\0${recordId}`, { kind, id: recordId, before: null, after: null });
    }
  }
  for (const { kind, id, time, before, after } of received.records) {
    if (isMergedKind(kind) && after) {
      merging.set(`${kind}\0${id}`, { kind, id, before, after });
      continue;
    }
    const change = before && unrecordedChange(kind, id, time, before, after, changesOf(kind, id));
    if (change) {
      writeChange(data, deviceId, kind, id, change, CHANGE_LOG_SEAL);
    }
  }
  let changed = false;
  for (const { kind, id, before, after } of merging.values()) {
    const records = data[kind] as Array<HostRecord | GroupRecord>;
    const index = records.findIndex((record) => record.id === id);
    // 이력만 받았으면(after 가 없다) 이 기기의 레코드를 이력과 합친다.
    const local = after ? before : records[index];
    const merged =
      index >= 0 &&
      mergeWithChanges(
        kind,
        after as HostRecord | GroupRecord | null,
        (local ?? null) as HostRecord | GroupRecord | null,
        changesOf(kind, id),
      );
    if (!merged) {
      continue;
    }
    records[index] = merged.record;
    changed ||= merged.changed;
    if (merged.adopted) {
      writeChange(data, deviceId, kind, id, merged.adopted);
    }
  }
  return changed;
}
