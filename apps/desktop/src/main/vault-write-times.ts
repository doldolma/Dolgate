import { changedFields, sameRecordContent, stamped, writeTimeAfter, type ChangedKind } from "@shared";
import type { DesktopVaultData } from "./state-storage";
import { currentSave, writeChange } from "./vault-history";

export { sameRecordContent, writeTimeAfter };

/*
 * 볼트(개인·팀)에 쓰는 시각과 이력.
 *
 * 동기화 레코드는 레코드마다 "나중에 쓴 쪽"이 이긴다 — 올리기는 서버 사본보다 늦은 것만 보내고 서버도 늦은 것만 받는다.
 * 그런데 시각은 쓴 기기의 시계다. 다른 기기(내 다른 기기든 다른 팀원 기기든)의 시계가 빠르면 그 기기가 막 고친 레코드의
 * 시각이 내 '지금'보다 뒤라서, 내가 고치거나 지운 것이 "옛것"이 되어 올라가지 않고 다음 받기에서 덮였다. 그래서 볼트에 쓸
 * 때는 시각을 "지금, 단 내가 본 그 레코드의 시각보다 뒤"로 적는다(shared-core writeTimeAfter — 폰도 같은 함수를 쓴다).
 *
 * 레코드 쓰기는 모두 볼트 뿌리의 edit() 를 거친다(vault-root-boundary.test.ts). edit 가 한 쓰기(updateState)에서 처음 불릴
 * 때 그 볼트 레코드들을 적어 두고, 쓰기가 끝날 때 시각이 바뀌었는데 앞서지 못한 레코드를 1ms 뒤로 민다. 내용이 그대로면 시각을
 * 되돌린다 — 바뀐 것이 없는 저장(고치지 않고 누른 저장, 같은 값을 다시 적는 자동 저장)은 올리지 않는다. 받은 데이터를 담는
 * 길(개인 받기의 적용, 팀의 replaceTeamVault)은 edit 를 거치지 않아 그대로다 — 서버 사본을 그대로 담아야 한다.
 * 비밀값·AWS 프로필은 올리는 시각이 잠근 값 안에 있어 그것을 쓰는 곳(SecretStore.save·TeamSecretStore.save·
 * AwsProfileRepository.upsert)이 따로 맞춘다. 지움 기록은 SyncOutboxRepository 가 맞춘다.
 *
 * 같은 자리에서 무엇이 바뀌었는지도 볼트 이력에 적는다(vault-history.ts) — 쓰기 전후를 아는 곳이 여기뿐이다.
 */

/** 시각을 견주는 레코드 칸과 그 동기화 종류(지움 기록의 kind). 비밀값 메타데이터는 아래에서 따로 본다. */
const TIMED_FIELDS = [
  ["groups", "groups"],
  ["hosts", "hosts"],
  ["knownHosts", "knownHosts"],
  ["portForwards", "portForwards"],
  ["dnsOverrides", "dnsOverrides"],
  ["snippets", "snippets"],
  ["savedWorkspaces", "workspaces"],
  ["tailnets", "tailnets"],
  ["awsProfiles", "awsProfiles"],
] as const satisfies ReadonlyArray<readonly [keyof DesktopVaultData, string]>;

/** 내용의 일부가 잠근 값에 있는 종류(auth key, 프로필 설정) — 레코드만 봐서는 바뀌었는지 모른다. 저장하는 곳이 따로 본다. */
const PARTLY_SEALED: ReadonlySet<string> = new Set(["tailnets", "awsProfiles"]);

/** 이력과 합치는 종류 — 이력을 모르는 앱이 고친 것을 가려내도록 쓸 때마다 표시를 찍는다(shared-core stamped). */
const MERGED: ReadonlySet<string> = new Set(["groups", "hosts"]);

/** 지운 레코드의 마지막 시각을 얼마나 기억하나. 지움 기록은 지운 바로 뒤에 남기므로 많을 일이 없다. */
const REMOVED_LIMIT = 2000;

/** 쓰기 전의 레코드들(id 로). 시각은 따로 적는다 — 레코드가 그 자리에서 고쳐져도 남게. */
type SeenRecords = Map<string, { updatedAt: string; record?: TimedRecord }>;
/** 종류마다 쓰기 전의 레코드들. */
type Before = Map<string, SeenRecords>;

/** 지운 레코드 — 지움 대기열에 넣을 때 시각을 맞추고 이력에 남긴다. */
export interface RemovedRecord {
  updatedAt: string;
  record?: object;
}

let depth = 0;
const pending = new Map<string, Before>();
const removed = new Map<string, RemovedRecord>();

/**
 * 잠근 비밀값(JSON)을 새로 저장할 때 — 안의 시각을 있던 것보다 뒤로. 내용이 그대로면 있던 것을 둔다. 시각을 그대로 둔 저장,
 * JSON 이 아니거나 시각이 없는 값(토큰 등)은 그대로 둔다.
 */
export function stampSecretAfterCurrent(next: string, current: string | null): string {
  if (!current) {
    return next;
  }
  try {
    const nextPayload = JSON.parse(next) as { updatedAt?: unknown };
    const currentPayload = JSON.parse(current) as { updatedAt?: unknown };
    if (
      !nextPayload ||
      !currentPayload ||
      typeof nextPayload.updatedAt !== "string" ||
      typeof currentPayload.updatedAt !== "string" ||
      nextPayload.updatedAt === currentPayload.updatedAt
    ) {
      return next;
    }
    if (sameRecordContent(nextPayload, currentPayload)) {
      return current;
    }
    const updatedAt = writeTimeAfter(nextPayload.updatedAt, currentPayload.updatedAt);
    return updatedAt === nextPayload.updatedAt ? next : JSON.stringify({ ...nextPayload, updatedAt });
  } catch {
    return next;
  }
}

/** updateState 가 mutator 를 부르기 전에. 바깥 쓰기가 연 것이면(중첩) 그대로 둔다. */
export function beginVaultWrites(): void {
  if (depth === 0) {
    pending.clear();
  }
  depth += 1;
}

/** 쓰기가 끝날 때 상태 저장소가 건네는 것 — 볼트의 로컬 사본과, 이력에 적을 이 기기. */
export interface WrittenVaults {
  data(vaultId: string): DesktopVaultData | undefined;
  deviceId(): string;
}

/**
 * updateState 가 mutator 를 마친 뒤 또는 mutator 가 던졌을 때(null). 바깥 쓰기가 끝날 때만 맞춘다. 볼트의 로컬 사본은 상태
 * 저장소가 건넨다 — 여기서 상태 파일을 만지지 않는다(vault-catalog-boundary.test.ts).
 */
export function endVaultWrites(written: WrittenVaults | null): void {
  depth = Math.max(0, depth - 1);
  if (depth > 0) {
    return;
  }
  if (written) {
    for (const [vaultId, before] of pending) {
      const data = written.data(vaultId);
      if (data) {
        settle(vaultId, before, data, written.deviceId);
      }
    }
  }
  pending.clear();
}

/** 볼트 뿌리의 edit() 가 부른다 — 이번 쓰기에서 그 볼트를 처음 고치기 직전의 레코드들을 적어 둔다. */
export function noteVaultWrite(vaultId: string, data: DesktopVaultData): void {
  if (depth === 0 || pending.has(vaultId)) {
    return;
  }
  const before: Before = new Map();
  for (const [field, kind] of TIMED_FIELDS) {
    before.set(
      kind,
      new Map(
        (data[field] as ReadonlyArray<TimedRecord>).map((record) => [record.id, { updatedAt: record.updatedAt, record }]),
      ),
    );
  }
  before.set("secrets", new Map(data.secretMetadata.map((record) => [record.secretRef, { updatedAt: record.updatedAt }])));
  pending.set(vaultId, before);
}

/** 볼트에 남아 있는 그 레코드(동기화 종류로 찾는다). 비밀값은 내용이 잠근 값에 있어 부르는 쪽이 본다. */
export function vaultRecord(data: DesktopVaultData, kind: string, recordId: string): TimedRecord | null {
  const field = TIMED_FIELDS.find(([, candidate]) => candidate === kind)?.[0];
  if (!field) {
    return null;
  }
  return (data[field] as TimedRecord[]).find((record) => record.id === recordId) ?? null;
}

/**
 * 앞선 쓰기에서 지운 그 레코드(한 번만 준다). 지움 기록을 레코드를 지운 뒤에 남기는 곳이 쓴다 — 그때는 레코드가 이미 없다.
 */
export function takeRemovedRecord(vaultId: string, kind: string, recordId: string): RemovedRecord | null {
  const key = removedKey(vaultId, kind, recordId);
  const record = removed.get(key) ?? null;
  removed.delete(key);
  return record;
}

/** 기억해 둔 지운 레코드를 버린다(로그아웃). */
export function forgetRemovedRecords(): void {
  removed.clear();
}

/** 지운 레코드를 기억한다 — 내용이 레코드 밖에 있는 것(AWS 프로필)은 지우는 곳이 부른다. */
export function rememberRemovedRecord(vaultId: string, kind: string, recordId: string, record: RemovedRecord): void {
  const key = removedKey(vaultId, kind, recordId);
  removed.delete(key);
  removed.set(key, record);
  if (removed.size > REMOVED_LIMIT) {
    removed.delete(removed.keys().next().value as string);
  }
}

interface TimedRecord {
  id: string;
  createdAt?: string;
  updatedAt: string;
}

function settle(vaultId: string, before: Before, data: DesktopVaultData, deviceId: () => string): void {
  const save = currentSave(vaultId);
  for (const [field, kind] of TIMED_FIELDS) {
    const last: SeenRecords = before.get(kind) ?? new Map();
    const present = new Set<string>();
    for (const record of data[field] as TimedRecord[]) {
      present.add(record.id);
      const seen = last.get(record.id);
      if (seen === undefined) {
        stamp(kind, record);
        continue;
      }
      // 시각을 바꾼 쓰기만 — 시각을 그대로 둔 쓰기(꾸밈 정보 등)는 올릴 뜻이 없다. 저장소가 돌려준 레코드와 같은 객체라 그
      // 자리에서 고친다.
      if (record.updatedAt === seen.updatedAt) {
        continue;
      }
      const previous = seen.record !== record ? seen.record : undefined;
      if (previous && !PARTLY_SEALED.has(kind) && sameRecordContent(record, previous)) {
        record.updatedAt = seen.updatedAt;
        continue;
      }
      record.updatedAt = writeTimeAfter(record.updatedAt, seen.updatedAt);
      stamp(kind, record);
      // AWS 프로필은 레코드에 이름만 있다 — 저장하는 곳이 내용으로 적는다.
      const fields = previous && kind !== "awsProfiles" ? changedFields(kind, previous, record) : null;
      if (fields) {
        writeChange(data, deviceId(), kind as ChangedKind, record.id, { ...save, time: record.updatedAt, fields });
      }
    }
    rememberRemoved(vaultId, kind, last, present);
  }
  rememberRemoved(
    vaultId,
    "secrets",
    before.get("secrets") ?? new Map(),
    new Set(data.secretMetadata.map((record) => record.secretRef)),
  );
}

/** 이력을 아는 앱이 썼다는 표시를 찍는다. 저장소가 돌려준 레코드와 같은 객체라 그 자리에서 고친다. */
function stamp(kind: string, record: TimedRecord): void {
  if (MERGED.has(kind) && record.createdAt) {
    record.createdAt = stamped({ createdAt: record.createdAt, updatedAt: record.updatedAt }).createdAt;
  }
}

function rememberRemoved(vaultId: string, kind: string, last: SeenRecords, present: ReadonlySet<string>): void {
  for (const [recordId, seen] of last) {
    if (!present.has(recordId)) {
      rememberRemovedRecord(vaultId, kind, recordId, seen);
    }
  }
}

function removedKey(vaultId: string, kind: string, recordId: string): string {
  return `${vaultId}\u0000${kind}\u0000${recordId}`;
}
