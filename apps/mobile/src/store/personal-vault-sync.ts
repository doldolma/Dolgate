import {
  contestedRecords,
  deriveSyncOutbox,
  firstLiveSyncRecord,
  isAwsEc2HostRecord,
  isMergedKind,
  isRdpHostRecord,
  isSshHostRecord,
  isVncHostRecord,
  mergeRemoteRecords,
  nextServerAt,
  rebaseChanges,
  recordSentAt,
  syncRecordKey,
  SyncStopError,
  type ChangeLog,
  type GroupRecord,
  type HostRecord,
  type KnownHostRecord,
  type LoadedManagedSecretPayload,
  type ManagedAwsProfilePayload,
  type RecordChange,
  type SnippetRecord,
  type SyncCursor,
  type SyncOutboxEntry,
  type SyncRecord,
  type SyncRemoteAnswer,
  type SyncVaultPosition,
  type TailnetPayload,
} from '@dolssh/shared-core';
import {
  encodeEncryptedPayload,
  isSyncRecordDecryptError,
  openSyncRecord,
} from '../lib/mobile';
import type { SyncOutboxEntry as MobileOutboxEntry } from '../lib/sync-outbox';
import { compareText } from '../lib/text-compare';

/*
 * 폰의 개인 볼트 동기화 — 공통 동기화 루프(shared-core sync-loop)의 개인 볼트 몫(커서·올릴 것·만들기·보냄·받은 것 적용).
 *
 * 올릴 것은 편집하는 곳마다 적지 않고 '서버에 있는 시각' 표로 센다(데스크톱과 같다): 표와 시각이 다른 로컬 레코드와 지움 대기열.
 * 폰은 아는 종류만 담아(호스트는 ssh·ec2·rdp·vnc) 로컬이 계정의 일부일 뿐이다 — 그래서 로컬에 없는 것을 지움으로 미루어 보지 않고,
 * 지움은 지움 대기열(syncOutbox 의 delete)로만 간다.
 *
 * 받은 것은 레코드마다 나중 시각이 이긴 것만 로컬에 얹는다. 키체인(비밀값)·AWS 프로필·tailnet 을 먼저 저장하고, 그 뒤 로컬 목록과
 * 위치(커서·표)를 한 번에 놓는다 — 중간에 앱이 죽으면 위치가 앞서지 않아 다음에 다시 받는다. 쓰는 순간 그 레코드의 로컬 시각을
 * 다시 봐서, 받는 사이 이 기기에서 고친 것은 덮지 않는다.
 *
 * 이 폰이 고친 호스트·그룹의 볼트 이력(changes)은 올리기만 한다. 그 레코드까지 서버에 닿으면 폰에서는 지우므로, 남아 있는 줄은
 * 곧 아직 못 올린 내 수정이다 — 받은 레코드 위에 그 필드들을 다시 얹는다(shared-core rebaseChanges).
 */

/** 저장하는 위치 — 누구의(계정@서버) 것인지와 적은 앱 버전을 함께 든다. 다르면 버리고 처음부터 받는다. */
export interface StoredSyncPosition extends SyncVaultPosition {
  owner: string;
  /** 새 버전은 예전에 모르던 종류·호스트를 알 수 있다 — 버전이 바뀌면 통째로 다시 받아 그것을 들인다. */
  appVersion: string;
}

export interface PersonalRecords {
  hosts: HostRecord[];
  groups: GroupRecord[];
  knownHosts: KnownHostRecord[];
  snippets: SnippetRecord[];
  awsProfiles: ManagedAwsProfilePayload[];
  tailnets: TailnetPayload[];
  secretsByRef: Record<string, LoadedManagedSecretPayload>;
}

export interface PersonalSyncStoreState extends PersonalRecords {
  syncOutbox: MobileOutboxEntry[];
  changes: ChangeLog[];
  syncPosition: StoredSyncPosition | null;
}

/** 받은 것을 놓을 때 바뀐 묶음 — 스토어가 저장·상태 반영을 맡는다. */
export interface PersonalApplyWrite {
  records: Partial<PersonalRecords>;
  syncOutbox?: MobileOutboxEntry[];
  syncPosition: StoredSyncPosition;
}

export interface PersonalSyncDeps {
  getState(): PersonalSyncStoreState;
  setState(patch: Partial<PersonalSyncStoreState>): void;
  /** 이 루프의 계정@서버. */
  owner: string;
  appVersion: string;
  /** 이 루프의 볼트 키(DEK, 옛 v1 이면 세션 키). */
  vaultKeyBase64: string;
  /** 이 서버에 올려도 되는 종류인가 — AWS 프로필을 모르는 옛 서버에는 그 종류를 보내지 않는다(데스크톱과 같다). */
  canPush(kind: string): boolean;
  /** 키체인·AWS·tailnet 을 저장한다(바뀐 것만 넘어온다). 상태는 바꾸지 않는다. */
  saveSecrets(secretsByRef: Record<string, LoadedManagedSecretPayload>): Promise<void>;
  saveAwsProfiles(profiles: ManagedAwsProfilePayload[]): Promise<void>;
  saveTailnets(tailnets: TailnetPayload[]): Promise<void>;
  /** 저장이 끝난 뒤 상태를 한 번에 놓는다(목록·파생 메타데이터·위치). */
  commit(write: PersonalApplyWrite): void;
}

/**
 * 폰이 담는 개인 볼트 종류. 그 밖의 종류(포트 포워딩·설정 등)는 받아도 담지 않고 올리지도 않는다. 폰이 고치는 것은 호스트·그룹·
 * 알려진 호스트·비밀값이고 AWS 프로필·tailnet·스니펫은 받기만 하지만 규칙은 같다 — 받은 뒤에는 시각이 표와 같아 올라가지 않고,
 * 서버에 없을 때(다른 기기가 볼트를 새로 만듦)만 다시 올라간다.
 */
const PERSONAL_KINDS = [
  'hosts',
  'groups',
  'knownHosts',
  'secrets',
  'snippets',
  'awsProfiles',
  'tailnets',
] as const;

type PersonalKind = (typeof PERSONAL_KINDS)[number];

const KIND_SET: ReadonlySet<string> = new Set(PERSONAL_KINDS);

function isPersonalKind(kind: string): kind is PersonalKind {
  return KIND_SET.has(kind);
}

/** 폰이 다루는 호스트 종류인가(그 밖의 종류는 데스크톱 것이라 담지 않는다). */
export function isMobileSupportedHost(host: HostRecord): boolean {
  return (
    isSshHostRecord(host) ||
    isAwsEc2HostRecord(host) ||
    isRdpHostRecord(host) ||
    isVncHostRecord(host)
  );
}

interface LocalRecord {
  kind: PersonalKind;
  id: string;
  updatedAt: string;
  value: unknown;
}

function* localRecordsOf(state: PersonalRecords): Generator<LocalRecord> {
  for (const value of state.hosts) yield { kind: 'hosts', id: value.id, updatedAt: value.updatedAt, value };
  for (const value of state.groups) yield { kind: 'groups', id: value.id, updatedAt: value.updatedAt, value };
  for (const value of state.knownHosts) yield { kind: 'knownHosts', id: value.id, updatedAt: value.updatedAt, value };
  for (const value of state.snippets) yield { kind: 'snippets', id: value.id, updatedAt: value.updatedAt, value };
  for (const value of state.awsProfiles) yield { kind: 'awsProfiles', id: value.id, updatedAt: value.updatedAt, value };
  for (const value of state.tailnets) yield { kind: 'tailnets', id: value.id, updatedAt: value.updatedAt, value };
  for (const value of Object.values(state.secretsByRef)) {
    yield { kind: 'secrets', id: value.secretRef, updatedAt: value.updatedAt, value };
  }
}

function indexLocal(state: PersonalRecords): Map<string, LocalRecord> {
  const index = new Map<string, LocalRecord>();
  for (const record of localRecordsOf(state)) {
    index.set(syncRecordKey(record.kind, record.id), record);
  }
  return index;
}

/** 지움 대기열 — 옛 앱이 남긴 '고침' 줄은 표가 대신 세므로 쓰지 않는다. */
function deletionsOf(outbox: readonly MobileOutboxEntry[]) {
  return outbox.flatMap(entry =>
    entry.op === 'delete'
      ? [{ kind: entry.kind, recordId: entry.id, deletedAt: entry.deletedAt }]
      : [],
  );
}

function sortRecords(kind: PersonalKind, list: unknown[]): unknown[] {
  switch (kind) {
    case 'hosts':
      return (list as HostRecord[]).sort((a, b) => compareText(a.label, b.label));
    case 'groups':
      return (list as GroupRecord[]).sort((a, b) => compareText(a.path, b.path));
    case 'knownHosts':
      return (list as KnownHostRecord[]).sort(
        (a, b) => compareText(a.host, b.host) || a.port - b.port,
      );
    case 'awsProfiles':
      return (list as ManagedAwsProfilePayload[]).sort((a, b) => compareText(a.name, b.name));
    case 'tailnets':
      return (list as TailnetPayload[]).sort((a, b) => compareText(a.label, b.label));
    case 'snippets':
      return (list as SnippetRecord[]).sort((a, b) => compareText(a.label, b.label));
    default:
      return list;
  }
}

/** 받아 놓을 것 하나 — 값이 null 이면 지운다. */
interface Change {
  kind: PersonalKind;
  id: string;
  value: unknown | null;
}

/** 담을 수 있는 받은 값인가(종류마다 폰이 버리는 모양). 못 담으면 그 레코드는 폰에 없는 것으로 둔다. */
function storable(kind: PersonalKind, value: unknown): boolean {
  if (kind === 'hosts') {
    return isMobileSupportedHost(value as HostRecord);
  }
  if (kind === 'tailnets') {
    const id = (value as TailnetPayload | null)?.id;
    return typeof id === 'string' && id.trim().length > 0;
  }
  return value !== null && typeof value === 'object';
}

export interface PersonalVaultSync {
  cursor(): SyncCursor | null;
  outbox(): SyncOutboxEntry[];
  build(kind: string, id: string): SyncRecord | null;
  markSent(sent: SyncOutboxEntry[]): void;
  applyRemote(answer: SyncRemoteAnswer): Promise<boolean>;
}

export function createPersonalVaultSync(deps: PersonalSyncDeps): PersonalVaultSync {
  // 옛 앱이 남긴 '고침' 줄은 표가 대신 센다 — 지움 줄만 남긴다(안 지우면 보낼 일이 없는 줄이 대기열에 영영 남는다).
  const leftover = deps.getState().syncOutbox;
  if (leftover.some(entry => entry.op !== 'delete')) {
    deps.setState({ syncOutbox: leftover.filter(entry => entry.op === 'delete') });
  }
  const usable = (position: StoredSyncPosition | null): StoredSyncPosition | null =>
    position && position.owner === deps.owner && position.appVersion === deps.appVersion ? position : null;

  const positionOf = (state: PersonalSyncStoreState): StoredSyncPosition =>
    usable(state.syncPosition) ?? { cursor: null, serverAt: {}, owner: deps.owner, appVersion: deps.appVersion };

  const outboxOf = (state: PersonalSyncStoreState): SyncOutboxEntry[] =>
    deriveSyncOutbox(
      [
        ...state.changes.map(log => ({ kind: 'changes', id: log.id, updatedAt: log.updatedAt })),
        ...[...localRecordsOf(state)].filter(record => deps.canPush(record.kind)),
      ],
      deletionsOf(state.syncOutbox).filter(deletion => deps.canPush(deletion.kind)),
      positionOf(state).serverAt,
    );

  /** 이 실행에서 서버에 보낸 이력 줄 — 그 레코드까지 올라가면 지운다. */
  const sentLogs = new Set<string>();

  /** 보냈고 그 레코드도 올릴 것이 없는 줄을 뺀 나머지. */
  const unsentChanges = (state: PersonalSyncStoreState): ChangeLog[] => {
    const pending = new Set(outboxOf(state).map(entry => syncRecordKey(entry.kind, entry.id)));
    return state.changes.filter(
      log => !sentLogs.has(log.id) || pending.has(syncRecordKey(log.kind, log.recordId)),
    );
  };

  /** 그 레코드에서 아직 못 올린 내 수정. */
  const unsentOf = (state: PersonalSyncStoreState, kind: string, id: string): RecordChange[] =>
    state.changes.filter(log => log.kind === kind && log.recordId === id).flatMap(log => log.changes);

  /** 받은 호스트·그룹에 아직 못 올린 내 수정을 다시 얹는다. */
  const rebased = (state: PersonalSyncStoreState, kind: string, id: string, value: unknown): unknown => {
    if (!isMergedKind(kind)) {
      return value;
    }
    const local = (state[kind] as Array<HostRecord | GroupRecord>).find(record => record.id === id);
    return rebaseChanges(kind, value as HostRecord | GroupRecord, local ?? null, unsentOf(state, kind, id));
  };

  /** 받은 레코드를 푼다. 지금 볼트 키로 못 풀면(다른 기기에서 동기화 암호를 바꿈) 동기화를 멈춘다. */
  const open = (record: SyncRecord): unknown => {
    try {
      return openSyncRecord<unknown>(record, deps.vaultKeyBase64);
    } catch (error) {
      if (isSyncRecordDecryptError(error)) {
        throw new SyncStopError({ reason: 'keyChanged' });
      }
      throw error;
    }
  };

  /** 받은 값을 지금 목록에 얹는다 — 고르는 사이 로컬이 다시 바뀐 레코드(skip)는 건너뛴다. */
  const nextRecords = (
    state: PersonalRecords,
    changes: readonly Change[],
    skip: ReadonlySet<string>,
  ): Partial<PersonalRecords> => {
    const touched = new Map<PersonalKind, Change[]>();
    for (const change of changes) {
      if (!skip.has(syncRecordKey(change.kind, change.id))) {
        touched.set(change.kind, [...(touched.get(change.kind) ?? []), change]);
      }
    }
    const next: Partial<PersonalRecords> = {};
    for (const [kind, list] of touched) {
      if (kind === 'secrets') {
        const secrets = { ...state.secretsByRef };
        for (const change of list) {
          if (change.value === null) {
            delete secrets[change.id];
          } else {
            secrets[change.id] = change.value as LoadedManagedSecretPayload;
          }
        }
        next.secretsByRef = secrets;
        continue;
      }
      const byId = new Map(
        (state[kind] as Array<{ id: string }>).map(record => [record.id, record as unknown]),
      );
      for (const change of list) {
        if (change.value === null) {
          byId.delete(change.id);
        } else {
          byId.set(change.id, change.value);
        }
      }
      (next as Record<string, unknown>)[kind] = sortRecords(kind, [...byId.values()]);
    }
    return next;
  };

  return {
    cursor: () => usable(deps.getState().syncPosition)?.cursor ?? null,

    outbox: () => outboxOf(deps.getState()),

    build: (kind, id) => {
      const log = kind === 'changes' && deps.getState().changes.find(item => item.id === id);
      if (log) {
        return {
          id,
          encrypted_payload: encodeEncryptedPayload(log, deps.vaultKeyBase64),
          updated_at: log.updatedAt,
        };
      }
      if (!isPersonalKind(kind) || !deps.canPush(kind)) {
        return null;
      }
      const record = indexLocal(deps.getState()).get(syncRecordKey(kind, id));
      if (!record) {
        return null;
      }
      return {
        id,
        encrypted_payload: encodeEncryptedPayload(record.value, deps.vaultKeyBase64),
        updated_at: record.updatedAt,
      };
    },

    markSent: sent => {
      const state = deps.getState();
      const position = positionOf(state);
      const serverAt = { ...position.serverAt };
      // 이력 줄은 곧 지우므로 표에 적지 않는다 — 적으면 지운 줄의 시각이 표에 쌓인다.
      recordSentAt(serverAt, sent.filter(entry => entry.kind !== 'changes'));
      const sentDeletes = new Set(
        sent.flatMap(entry => (entry.op === 'delete' ? [`${entry.kind}\0${entry.id}\0${entry.deletedAt}`] : [])),
      );
      const next = {
        syncPosition: { ...position, serverAt },
        ...(sentDeletes.size > 0
          ? {
              syncOutbox: state.syncOutbox.filter(
                entry =>
                  entry.op !== 'delete' ||
                  !sentDeletes.has(`${entry.kind}\0${entry.id}\0${entry.deletedAt}`),
              ),
            }
          : {}),
      };
      for (const entry of sent) {
        if (entry.kind === 'changes') {
          sentLogs.add(entry.id);
        }
      }
      deps.setState({ ...next, changes: unsentChanges({ ...state, ...next }) });
    },

    applyRemote: async received => {
      // 다른 기기의 이력은 폰에 담지 않는다.
      const { changes: _history, ...remote } = received.records;
      const answer: SyncRemoteAnswer = { ...received, records: remote };
      const before = deps.getState();
      const local = indexLocal(before);
      const outbox = outboxOf(before);
      // 레코드마다 나중 시각이 이긴다 — 못 올린 내 변경은 남는다.
      const merge = mergeRemoteRecords({
        remote: answer.records,
        full: answer.full,
        outbox,
        writable: true,
        localTime: (kind, id) => local.get(syncRecordKey(kind, id))?.updatedAt ?? null,
        localRecords: () => local.values(),
      });

      // 이긴 것부터 푼다 — 지금 볼트 키로 못 풀면(다른 기기에서 동기화 암호를 바꿈) 아무것도 바꾸지 않고 멈춘다. 통째 답이면
      // (처음·볼트 세대가 바뀜·옛 서버) 한 레코드를 먼저 풀어 본다 — 다른 기기가 동기화 암호를 바꾸고 같은 시각으로 다시 올렸으면
      // 이긴 것이 없어도 여기서 알아챈다.
      const probe = answer.full ? firstLiveSyncRecord(answer.records, KIND_SET) : null;
      if (probe) {
        open(probe);
      }
      const changes: Change[] = [];
      for (const { kind, record } of merge.take) {
        if (!isPersonalKind(kind)) {
          continue;
        }
        const key = syncRecordKey(kind, record.id);
        if (record.deleted_at) {
          if (local.has(key)) {
            changes.push({ kind, id: record.id, value: null });
          }
          continue;
        }
        const value = open(record);
        if (storable(kind, value)) {
          changes.push({ kind, id: record.id, value: rebased(before, kind, record.id, value) });
        } else if (local.has(key)) {
          // 폰이 다룰 수 없는 모양으로 바뀌었다(예: 호스트 종류) — 폰에서는 뺀다(서버의 것은 그대로).
          changes.push({ kind, id: record.id, value: null });
        }
      }
      // 내가 고친 것이 더 나중이라 받지 않는 레코드도, 내가 고치지 않은 필드는 그쪽 것을 쓴다.
      for (const { kind, record } of contestedRecords(answer.records, outbox, merge)) {
        const value = open(record);
        if (unsentOf(before, kind, record.id).length > 0 && storable(kind, value)) {
          changes.push({ kind, id: record.id, value: rebased(before, kind, record.id, value) });
        }
      }
      // 받은 것이 이겨 되살아난 레코드의 지움은 거둔다 — 남기면 다음 올리기가 방금 받은 것을 지운다.
      const revived = new Set(
        merge.drop.flatMap(entry => (entry.op === 'delete' ? [`${entry.kind}\0${entry.id}\0${entry.deletedAt}`] : [])),
      );

      const planned = nextRecords(before, changes, new Set());
      if (planned.secretsByRef) {
        await deps.saveSecrets(planned.secretsByRef);
      }
      if (planned.awsProfiles) {
        await deps.saveAwsProfiles(planned.awsProfiles);
      }
      if (planned.tailnets) {
        await deps.saveTailnets(planned.tailnets);
      }

      // 쓰는 순간 다시 본다 — 저장하는 사이 이 기기에서 고친 레코드는 받은 것으로 덮지 않는다(다음 올리기가 가져간다).
      const now = deps.getState();
      const latest = indexLocal(now);
      const skip = new Set<string>();
      for (const change of changes) {
        const key = syncRecordKey(change.kind, change.id);
        if (latest.get(key)?.updatedAt !== local.get(key)?.updatedAt) {
          skip.add(key);
        }
      }
      // 목록은 늘 지금 상태에서 다시 만든다 — 저장하는 사이 더한 다른 레코드(새 호스트 등)를 처음 읽은 목록으로 지우지 않게.
      let records = nextRecords(now, changes, skip);
      if (records.secretsByRef && (now.secretsByRef !== before.secretsByRef || skip.size > 0)) {
        // 저장하는 사이 비밀값이 바뀌었다 — 키체인을 지금 것으로 한 번 더 쓴다.
        await deps.saveSecrets(records.secretsByRef);
        records = nextRecords(deps.getState(), changes, skip);
      }
      const latestState = deps.getState();
      const position = positionOf(latestState);
      const syncOutbox =
        revived.size > 0
          ? latestState.syncOutbox.filter(
              entry =>
                entry.op !== 'delete' || !revived.has(`${entry.kind}\0${entry.id}\0${entry.deletedAt}`),
            )
          : undefined;
      deps.commit({
        records,
        ...(syncOutbox ? { syncOutbox } : {}),
        syncPosition: {
          ...position,
          cursor: answer.cursor,
          serverAt: nextServerAt(position.serverAt, answer),
        },
      });
      return changes.length > skip.size;
    },
  };
}

/** 너무 커서 못 올린 레코드를 알릴 이름 — 호스트·자격 증명은 label, 그룹은 name, 알려진 호스트는 host. */
export function personalSyncRecordLabel(value: unknown, id: string): string {
  if (value && typeof value === 'object') {
    const named = value as { label?: unknown; name?: unknown; host?: unknown };
    for (const candidate of [named.label, named.name, named.host]) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate;
      }
    }
  }
  return id;
}
