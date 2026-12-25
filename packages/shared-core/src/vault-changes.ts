// 볼트 이력 — 저장할 때마다 누가, 언제, 무엇을 무엇으로 바꿨는지 볼트 안에 남긴다. 개인·팀 볼트, 데스크톱·폰이 같은 것을 쓴다.
//
// - 이력은 레코드 밖의 따로 된 레코드다(동기화 종류 changes). 그래서 이력을 모르는 예전 앱은 손대지 못한다.
// - 줄 하나(ChangeLog)는 한 기기가 레코드 하나에 남긴 변경들이다. 그 기기만 고치므로 줄끼리 덮을 일이 없다.
// - 호스트와 그룹은 이력으로 합친다(mergeWithChanges): 필드마다 나중에 고친 값이 남는다. 합친 모습은 레코드에도 넣어 두어, 예전
//   앱은 지금처럼 그 레코드만 보고 쓴다.

import type { SyncKind, SyncRecord } from "./api";
import type { SyncOutboxEntry, SyncRemoteMerge } from "./sync-loop-merge";

/** 이력을 남기는 레코드 종류. 앱 설정은 볼트의 내용이 아니라서 뺀다. */
export type ChangedKind = Exclude<SyncKind, "preferences" | "historySettings" | "mcpHostRules" | "changes">;

const CHANGED_KINDS: ReadonlySet<string> = new Set<ChangedKind>([
  "groups",
  "hosts",
  "secrets",
  "knownHosts",
  "portForwards",
  "dnsOverrides",
  "awsProfiles",
  "snippets",
  "workspaces",
  "tailnets",
]);

export function isChangedKind(kind: string): kind is ChangedKind {
  return CHANGED_KINDS.has(kind);
}

/** 누가 바꿨나. 에이전트면 그 이름, 사람이면 그 계정이다(계정 없이 쓰는 중이면 비어 있다). app 은 앱이 스스로 알아낸 값이다. */
export interface ChangeAuthor {
  agent?: string;
  userId?: string;
  email?: string;
  app?: true;
  /** 어느 기기에서 — 컴퓨터 이름이나 "Mobile". 개인 볼트에만 적는다(팀에 적으면 팀원이 내 컴퓨터 이름을 본다). */
  device?: string;
}

export interface RecordChange {
  /** 한 번에 저장한 것끼리 같다. */
  set: string;
  /** 그 저장의 시각 — 저장한 레코드의 updatedAt(지웠으면 지운 시각)이다. */
  time: string;
  by?: ChangeAuthor;
  /** 바뀐 필드 → [이전 값, 새 값]. 없던 값은 null 이다. */
  fields?: Record<string, [was: unknown, now: unknown]>;
  /** 지운 것이면 지우기 직전의 내용. */
  deleted?: Record<string, unknown>;
  /** 이력에서 복원한 것. 지운 것을 되살렸으면 바뀐 필드가 없다. */
  restore?: true;
  /** 이력을 모르는 앱이 바꾼 것을 받은 쪽이 대신 적었다 — 그 앱이 들고 있던 판의 시각(모르면 0). */
  base?: number;
}

export interface ChangeLog {
  id: string;
  kind: ChangedKind;
  recordId: string;
  /** 이 줄을 쓰는 기기. */
  deviceId: string;
  /** 새것부터. */
  changes: RecordChange[];
  updatedAt: string;
}

type Fields = Record<string, unknown>;

/** 이력을 두는 기간. 더 오래된 것은 필드마다 마지막 변경만 남긴다. */
export const CHANGES_KEEP_DAYS = 90;
const KEEP_MS = CHANGES_KEEP_DAYS * 24 * 60 * 60 * 1000;
/** 줄 하나의 크기 한도(글자) — 긴 메모를 자주 고쳐도 고칠 때마다 올리는 양이 끝없이 늘지 않게. */
const MAX_LOG_LENGTH = 256 * 1024;

/** 내용이 아닌 필드. */
const META: ReadonlySet<string> = new Set(["id", "kind", "version", "createdAt", "updatedAt"]);
/** 이 기기에만 뜻이 있어 이력에 적지 않는 필드. */
const LOCAL_ONLY: Partial<Record<ChangedKind, readonly string[]>> = {
  workspaces: ["lastOpenedAt"],
  knownHosts: ["lastSeenAt"],
  tailnets: ["hasAuthKey", "ephemeral", "loginName"],
};
/** 화면의 이력에 보이지 않는 필드 — 사람이 고치는 설정이 아니다(별표·순서, 앱이 알아낸 값). 합칠 때는 쓴다. */
const NOT_SHOWN: ReadonlySet<string> = new Set([
  "favorite",
  "sortRank",
  "detectedOs",
  "tailnetName",
  "awsAvailabilityZone",
  "awsInstanceName",
  "awsPlatform",
  "awsPrivateIp",
  "awsState",
  "awsSshMetadataStatus",
  "awsSshMetadataError",
]);
/** 따로 바뀌면 뜻이 어긋나는 필드 — 하나가 바뀌면 함께 적고, 합칠 때도 함께 고른다. */
const TOGETHER: ReadonlyArray<readonly string[]> = [
  ["authType", "secretRef", "privateKeyPath", "certificatePath"],
  ["jumpHostId", "jumpHostIds"],
  ["awsProfileId", "awsProfileName"],
  ["drives", "drivePath", "driveReadOnly"],
  ["monitors", "useAllMonitors"],
  ["transport", "devicePath", "host"],
  ["name", "path", "parentPath"],
];
/** 이력을 모르는 앱(1.9.15 까지)이 모르는 필드 — 그 앱이 쓴 레코드에 없어도 지운 것이 아니다. */
const UNKNOWN_TO_OLD_APPS: ReadonlySet<string> = new Set(["notes"]);

/** 비운 값은 모두 같게 — 앱 버전마다 비운 필드를 싣지 않거나 null·false·''·[] 로 달리 적는다. */
function plain(value: unknown): unknown {
  if (value === undefined || value === "" || value === false) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map(plain) : null;
  }
  if (value && typeof value === "object") {
    const filled = Object.entries(value)
      .map(([name, item]) => [name, plain(item)] as const)
      .filter(([, item]) => item !== null)
      .sort(([left], [right]) => (left < right ? -1 : 1));
    return filled.length > 0 ? Object.fromEntries(filled) : null;
  }
  return value;
}

export function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(plain(left)) === JSON.stringify(plain(right));
}

function timeOf(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** 저장 전후를 견줘 바뀐 필드를 고른다. 없으면 null. */
export function changedFields(kind: ChangedKind, before: object, after: object): Record<string, [unknown, unknown]> | null {
  const was = before as Fields;
  const now = after as Fields;
  const names = [...new Set([...Object.keys(was), ...Object.keys(now)])];
  const changed = new Set<string>();
  for (const name of names) {
    if (META.has(name) || LOCAL_ONLY[kind]?.includes(name) || sameValue(was[name], now[name])) {
      continue;
    }
    const group = TOGETHER.find((fields) => fields.includes(name)) ?? [name];
    group.filter((field) => names.includes(field)).forEach((field) => changed.add(field));
  }
  if (changed.size === 0) {
    return null;
  }
  // 값은 복사해 둔다 — 레코드와 같은 배열을 나눠 쓰면 레코드를 고칠 때 이력도 바뀐다.
  return JSON.parse(
    JSON.stringify(Object.fromEntries([...changed].map((name) => [name, [was[name] ?? null, now[name] ?? null]]))),
  ) as Record<string, [unknown, unknown]>;
}

/**
 * 이력에 적을 바뀐 필드. 비밀번호는 필드로 가르지 않고 고치기 전의 것을 통째로 둔다 — 화면에는 바뀌었다고만 보이고, 복원할 때
 * 통째로 되돌린다. 바뀐 것이 없으면 null.
 */
export function editedFields(kind: ChangedKind, before: object, after: object): Record<string, [unknown, unknown]> | null {
  const fields = changedFields(kind, before, after);
  return fields && kind === "secrets" ? { secret: [before, null] } : fields;
}

/** 지운 레코드의 내용 — 이 기기에만 뜻이 있는 필드는 뺀다. */
export function deletedContent(kind: ChangedKind, record: object): Record<string, unknown> {
  const content = JSON.parse(JSON.stringify(record)) as Fields;
  for (const field of LOCAL_ONLY[kind] ?? []) {
    delete content[field];
  }
  return content;
}

/** 화면의 이력에 보일 변경인가. */
function isShown(change: RecordChange): boolean {
  return (
    !change.by?.app &&
    (Boolean(change.deleted ?? change.restore) || Object.keys(change.fields ?? {}).some((name) => !NOT_SHOWN.has(name)))
  );
}

/** 줄에 변경 하나를 더한다. 같은 저장에서 같은 레코드를 두 번 고쳤으면 하나로 합치고, 오래된 것은 뺀다. */
export function withChange(kind: ChangedKind, changes: readonly RecordChange[], change: RecordChange): RecordChange[] {
  const [last, ...rest] = changes;
  const joined = last?.set === change.set && last.fields && change.fields ? joinFields(last.fields, change.fields) : null;
  const next = !joined
    ? [change, ...changes]
    : Object.keys(joined).length > 0
      ? [{ ...change, fields: joined }, ...rest]
      : rest;
  const kept = keptChanges(kind, next, timeOf(change.time));
  let length = 0;
  return next.filter((item) => {
    const last = kept.get(item);
    length += last === undefined ? 0 : JSON.stringify(item).length;
    return last !== undefined && (last || length <= MAX_LOG_LENGTH);
  });
}

function joinFields(first: NonNullable<RecordChange["fields"]>, then: NonNullable<RecordChange["fields"]>) {
  const joined = { ...first };
  for (const [name, [was, now]] of Object.entries(then)) {
    joined[name] = [first[name] ? first[name][0] : was, now];
  }
  return Object.fromEntries(Object.entries(joined).filter(([, [was, now]]) => !sameValue(was, now))) as typeof joined;
}

/**
 * 기간이 지나도 남길 변경 → 그것이 어느 필드의 마지막 변경인가. changes 는 새것부터다.
 *
 * 필드마다 마지막 변경은 남긴다 — 합칠 때 쓰고, 화면에도 마지막으로 누가 바꿨는지 보인다. 지운 레코드(exists 가 false)와
 * 비밀번호의 이전 값은 기간이 지나면 남기지 않는다. 지움은 앱이 정리한 것이어도 기간 동안 둔다 — 없으면 받은 기기가 이력을
 * 모르는 앱이 지운 것으로 보고 대신 적는다.
 */
function keptChanges(
  kind: ChangedKind,
  changes: readonly RecordChange[],
  now: number,
  exists = true,
): Map<RecordChange, boolean> {
  const seen = new Set<string>();
  const kept = new Map<RecordChange, boolean>();
  for (const change of changes) {
    const names = Object.keys(change.fields ?? {});
    const last = exists && kind !== "secrets" && names.some((name) => !seen.has(name));
    names.forEach((name) => seen.add(name));
    if (last || (now - timeOf(change.time) <= KEEP_MS && (isShown(change) || change.deleted))) {
      kept.set(change, last);
    }
  }
  return kept;
}

/**
 * 한 레코드의 줄들(logs)에서 기간이 지난 변경을 뺀다. 달라진 줄만 돌려준다 — 남은 변경이 없으면 changes 가 비어 있다(그 줄은
 * 지운다). exists 는 그 레코드가 볼트에 아직 있는가다.
 *
 * 쓰지 않게 된 기기의 줄도 있으므로 어느 기기든 치운다. 시각은 1ms 만 미룬다 — 그 사이 줄의 주인이 적은 것이 언제나 이기고,
 * 여러 기기가 저마다 치워도 같은 것이 된다.
 */
export function dropExpiredChanges(logs: readonly ChangeLog[], exists: boolean, now: number): ChangeLog[] {
  const [first] = logs;
  if (!first) {
    return [];
  }
  const changes = logs.flatMap((log) => log.changes).sort((a, b) => timeOf(b.time) - timeOf(a.time));
  const kept = keptChanges(first.kind, changes, now, exists);
  return logs
    .filter((log) => log.changes.length === 0 || log.changes.some((change) => !kept.has(change)))
    .map((log) => ({
      ...log,
      changes: log.changes.filter((change) => kept.has(change)),
      updatedAt: new Date(timeOf(log.updatedAt) + 1).toISOString(),
    }));
}

// ── 합치기 ───────────────────────────────────────────────────────────────────

/** 이력과 합치는 종류 — 나머지는 지금처럼 나중에 쓴 레코드가 통째로 이긴다. */
export type MergedKind = "hosts" | "groups";

export function isMergedKind(kind: string): kind is MergedKind {
  return kind === "hosts" || kind === "groups";
}

/**
 * 이 기기에서 고치고 아직 못 올렸는데 서버에도 다른 판이 있는 호스트·그룹. 이 기기 것이 더 새로워 받지는 않지만, 그쪽이 고친
 * 필드는 합쳐야 한다.
 */
export function contestedRecords(
  remote: Readonly<Record<string, readonly SyncRecord[] | undefined>>,
  outbox: readonly SyncOutboxEntry[],
  merge: SyncRemoteMerge,
): Array<{ kind: MergedKind; record: SyncRecord }> {
  const pending = new Set(outbox.filter((entry) => entry.op === "upsert").map((entry) => `${entry.kind}\0${entry.id}`));
  const taken = new Set(merge.take.map(({ kind, record }) => `${kind}\0${record.id}`));
  return (["hosts", "groups"] as const).flatMap((kind) =>
    (remote[kind] ?? [])
      .filter((record) => {
        const key = `${kind}\0${record.id}`;
        return !record.deleted_at && pending.has(key) && !taken.has(key);
      })
      .map((record) => ({ kind, record })),
  );
}

const CREATED_AT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3})(\d*))?Z$/;

interface DatedRecord {
  id: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * 이력을 아는 앱이 쓴 레코드라는 표시 — 만든 시각(createdAt)의 밀리초 뒤에 그 판의 시각을 붙인다.
 *
 * 이력을 모르는 앱은 저장할 때 createdAt 을 받은 그대로 돌려주고 updatedAt 만 바꾼다. 그래서 둘이 어긋나면 그 앱이 고친
 * 것이고, 붙은 시각은 그 앱이 들고 있던 판이다 — 그 판과 견주면 무엇을 고쳤는지 안다.
 */
export function stamped<T extends { createdAt: string; updatedAt: string }>(record: T): T {
  const created = CREATED_AT.exec(record.createdAt);
  return created
    ? { ...record, createdAt: `${created[1]}.${(created[2] ?? "").padEnd(3, "0")}${timeOf(record.updatedAt)}Z` }
    : record;
}

function stampOf(record: DatedRecord): number {
  const stamp = CREATED_AT.exec(record.createdAt)?.[3];
  return stamp ? Number(stamp) : 0;
}

/** 이력을 모르는 앱이 쓴 레코드인가. */
export function writtenByOldApp(record: DatedRecord): boolean {
  return stampOf(record) !== timeOf(record.updatedAt);
}

export interface RecordMerge<T> {
  record: T;
  /** 서버에 있는 것과 달라졌다 — 새 시각을 찍었으므로 다음 올리기가 가져간다. */
  changed: boolean;
  /** 이력을 모르는 앱이 고친 것 — 받은 쪽이 대신 이력에 적는다. */
  adopted: RecordChange | null;
}

/**
 * 받은 호스트·그룹을 이력과 합친다. 필드마다 나중에 고친 값이 남으므로, 두 기기가 저마다 다른 필드를 고쳐도 둘 다 남는다.
 *
 * received 는 받은 레코드(이력만 받았으면 null), local 은 받기 전 이 기기의 것, changes 는 그 레코드의 이력 전부다. 둘 다
 * 없으면 null 을 돌려준다. 이력에 없는 필드는 지금처럼 나중에 쓴 레코드의 것을 쓴다. 같은 것을 받은 기기들은 같은 결과(시각까지)를
 * 만든다 — 저마다 올려도 서로 밀어내지 않는다.
 *
 * 이력은 레코드보다 먼저 올라간다. 레코드보다 나중의 변경이 있으면 그 레코드가 곧 오는 것이므로 그때 합친다 — 먼저 합치면 같은
 * 시각에 내용이 다른 레코드가 생긴다.
 */
export function mergeWithChanges<T extends DatedRecord>(
  kind: ChangedKind,
  received: T | null,
  local: T | null,
  known: readonly RecordChange[],
): RecordMerge<T> | null {
  const server = received ?? local;
  if (!server) {
    return null;
  }
  const newest = received && local && timeOf(local.updatedAt) > timeOf(received.updatedAt) ? local : server;
  const at = timeOf(newest.updatedAt);
  const changes = known.filter((change) => timeOf(change.time) <= at);
  const old = received !== null && writtenByOldApp(received);
  const adopted = old ? findOldAppEdit(kind, received, newest === received ? local : null, changes) : null;
  const byField = changesByField(adopted ? [adopted, ...changes] : changes);
  const record = { ...newest } as Fields;
  for (const [name, history] of byField) {
    if (sameValue(record[name], history[0].now)) {
      continue;
    }
    const lostByOldApp = UNKNOWN_TO_OLD_APPS.has(name) && plain(record[name]) === null;
    // 이력에 없는 값이면 그 변경을 적은 줄이 아직 안 온 것이다 — 받은 값을 둔다.
    if (old || lostByOldApp || history.some(({ was, now }) => sameValue(record[name], was) || sameValue(record[name], now))) {
      record[name] = history[0].now;
    }
  }
  for (const [name, value] of keptFromOldApp(received, local)) {
    if (!byField.has(name)) {
      record[name] = value;
    }
  }
  if (!changedFields(kind, server, record)) {
    return { record: server, changed: false, adopted };
  }
  if (!changedFields(kind, newest, record)) {
    return { record: newest, changed: true, adopted };
  }
  return {
    record: stamped({ ...(record as unknown as T), updatedAt: new Date(at + 1).toISOString() }),
    changed: true,
    adopted,
  };
}

/** 이력을 모르는 앱이 몰라서 빠뜨린 필드 — 이 기기에 있던 값으로 채울 것. */
function keptFromOldApp(received: DatedRecord | null, local: DatedRecord | null): Array<[name: string, value: unknown]> {
  if (!received || !local || !writtenByOldApp(received)) {
    return [];
  }
  const now = received as unknown as Fields;
  const had = local as unknown as Fields;
  return [...UNKNOWN_TO_OLD_APPS]
    .filter((name) => plain(now[name]) === null && plain(had[name]) !== null)
    .map((name) => [name, had[name]]);
}

/**
 * 받은 레코드에 아직 못 올린 내 변경(mine)을 다시 얹는다. 볼트의 이력을 다 들고 있지 않은 폰이 mergeWithChanges 대신 쓴다 —
 * 나머지는 이력을 다 가진 데스크톱이 합친다.
 *
 * 받은 것보다 나중에 고친 필드는 내 것이 남는다. 먼저 고친 필드는 받은 값이 내가 고치기 전의 값일 때만 — 그 기기는 내 것을 못
 * 보았고 그 필드를 고치지도 않았다.
 */
export function rebaseChanges<T extends DatedRecord>(
  kind: ChangedKind,
  received: T,
  local: T | null,
  mine: readonly RecordChange[],
): T {
  const at = timeOf(received.updatedAt);
  const record = { ...received, ...Object.fromEntries(keptFromOldApp(received, local)) } as Fields;
  const byField = changesByField(mine);
  const untouched = (name: string) => byField.get(name)!.some((change) => sameValue(record[name], change.was));
  const applied = [...byField].filter(([name, history]) => {
    const group = TOGETHER.find((fields) => fields.includes(name))?.filter((field) => byField.has(field)) ?? [name];
    return history[0].time > at || group.every(untouched);
  });
  const rebased = { ...record, ...Object.fromEntries(applied.map(([name, history]) => [name, history[0].now])) };
  if (!changedFields(kind, record, rebased)) {
    // 채운 값은 올리지 않는다 — 데스크톱이 그 앱의 레코드를 그대로 보고 무엇을 고쳤는지 가려내야 한다.
    return record as unknown as T;
  }
  const last = Math.max(...applied.map(([, history]) => history[0].time));
  return stamped({ ...(rebased as unknown as T), updatedAt: new Date(Math.max(last, at + 1)).toISOString() });
}

interface FieldChange {
  time: number;
  base?: number;
  was: unknown;
  now: unknown;
}

/** 필드마다의 변경, 새것부터. */
function changesByField(changes: readonly RecordChange[]): Map<string, FieldChange[]> {
  const byField = new Map<string, FieldChange[]>();
  const sorted = [...changes].sort((a, b) => timeOf(b.time) - timeOf(a.time) || (a.set < b.set ? 1 : -1));
  for (const { time, base, fields } of sorted) {
    for (const [name, [was, now]] of Object.entries(fields ?? {})) {
      const change = { time: timeOf(time), base, was, now };
      byField.set(name, [...(byField.get(name) ?? []), change]);
    }
  }
  return byField;
}

/**
 * 이력을 모르는 앱이 고친 필드 — 그 앱이 들고 있던 판의 값과 다른 것만이다. 이미 적은 것이거나 없으면 null. 이력에 없는
 * 필드는 이 기기의 것(local)과 견준다. 이 기기의 것이 더 새것이면 견줄 수 없으므로 부르는 쪽이 null 을 준다.
 */
function findOldAppEdit<T extends DatedRecord>(
  kind: ChangedKind,
  received: T,
  local: T | null,
  changes: readonly RecordChange[],
): RecordChange | null {
  const set = `old:${received.id}:${received.updatedAt}`;
  if (changes.some((change) => change.set === set)) {
    return null;
  }
  const base = stampOf(received);
  const now = received as unknown as Fields;
  const latest = { ...(local ?? received) } as unknown as Fields;
  const had = { ...latest };
  for (const [name, history] of changesByField(changes)) {
    latest[name] = history[0].now;
    const known = history.find((change) => change.time <= base || change.base === base);
    had[name] = known ? known.now : history[history.length - 1].was;
  }
  const edited = { ...latest };
  for (const name of Object.keys(changedFields(kind, had, now) ?? {})) {
    if (!UNKNOWN_TO_OLD_APPS.has(name) || plain(now[name]) !== null) {
      edited[name] = now[name];
    }
  }
  const fields = changedFields(kind, latest, edited);
  return fields ? { set, time: received.updatedAt, base, fields } : null;
}

/**
 * 이력 없이 바뀐 레코드(이력을 모르는 앱, 비밀번호를 고친 폰)를 받은 쪽이 대신 적을 변경. 그 시각의 이력이 이미 있거나 달라진
 * 것이 없으면 null.
 */
export function unrecordedChange(
  kind: ChangedKind,
  recordId: string,
  time: string,
  before: object,
  after: object | null,
  changes: readonly RecordChange[],
): RecordChange | null {
  if (changes.some((change) => timeOf(change.time) === timeOf(time))) {
    return null;
  }
  const set = `old:${recordId}:${time}`;
  if (after === null) {
    return { set, time, base: 0, deleted: deletedContent(kind, before) };
  }
  const fields = editedFields(kind, before, after);
  return fields ? { set, time, base: 0, fields } : null;
}

// ── 보기 ─────────────────────────────────────────────────────────────────────

/** 이력에 든 레코드 하나 — 화면이 보일 것만 남긴다. */
export interface ChangedRecord {
  kind: ChangedKind;
  recordId: string;
  change: RecordChange;
  /** 바뀐 것 중 화면에 보일 필드. 지운 것이면 비어 있다. */
  fields: Record<string, [was: unknown, now: unknown]>;
}

/** 한 번에 저장한 변경. */
export interface ChangeSet {
  set: string;
  time: string;
  by?: ChangeAuthor;
  /** 이력에서 복원한 저장. */
  restore?: true;
  records: ChangedRecord[];
}

/** 줄들을 한 번에 저장한 묶음으로, 새것부터. 여러 기기가 대신 적은 같은 변경은 하나만 보인다. */
export function listChangeSets(logs: readonly ChangeLog[]): ChangeSet[] {
  const own = new Set<string>();
  for (const log of logs) {
    for (const change of log.changes) {
      if (change.base === undefined) {
        own.add(`${log.kind}\0${log.recordId}\0${timeOf(change.time)}`);
      }
    }
  }
  const sets = new Map<string, ChangeSet>();
  for (const log of logs) {
    for (const change of log.changes) {
      const recorded = own.has(`${log.kind}\0${log.recordId}\0${timeOf(change.time)}`);
      if (!isShown(change) || (change.base !== undefined && recorded)) {
        continue;
      }
      const set = sets.get(change.set) ?? {
        set: change.set,
        time: change.time,
        by: change.by,
        restore: change.restore,
        records: [],
      };
      sets.set(change.set, set);
      if (set.records.some((record) => record.kind === log.kind && record.recordId === log.recordId)) {
        continue;
      }
      set.time = timeOf(change.time) > timeOf(set.time) ? change.time : set.time;
      set.records.push({
        kind: log.kind,
        recordId: log.recordId,
        change,
        fields: Object.fromEntries(
          Object.entries(change.fields ?? {}).filter(([name, [was, now]]) => !NOT_SHOWN.has(name) && !sameValue(was, now)),
        ),
      });
    }
  }
  // 묶음 안의 순서는 어느 기기에서 보아도 같게 — 줄은 기기마다 받은 순서대로 있다.
  const order = [...CHANGED_KINDS];
  for (const { records } of sets.values()) {
    records.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (a.recordId < b.recordId ? -1 : 1));
  }
  return [...sets.values()].sort((a, b) => timeOf(b.time) - timeOf(a.time) || (a.set < b.set ? 1 : -1));
}

/** 레코드의 이름 — 호스트·포워딩·스니펫은 label, 그룹은 경로다. 없으면 null. */
export function recordLabel(kind: ChangedKind, record: object | null | undefined): string | null {
  const fields = (record ?? {}) as Fields;
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);
  switch (kind) {
    case "groups":
      return text(fields.path) ?? text(fields.name);
    case "knownHosts":
      return text(fields.host) ? `${String(fields.host)}:${String(fields.port ?? 22)}` : null;
    case "dnsOverrides":
      return text(fields.hostname);
    case "workspaces":
    case "awsProfiles":
      return text(fields.name);
    default:
      return text(fields.label);
  }
}
