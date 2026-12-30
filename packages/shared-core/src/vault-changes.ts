// 볼트 이력 — 저장할 때마다 누가, 언제, 무엇을 무엇으로 바꿨는지 볼트 안에 남긴다. 개인·팀 볼트, 데스크톱·폰이 같은 것을 쓴다.
//
// - 이력은 레코드 밖의 따로 된 레코드다(동기화 종류 changes). 그래서 이력을 모르는 예전 앱은 손대지 못한다.
// - 줄 하나(ChangeLog)는 한 기기가 레코드 하나에 남긴 변경들이다. 그 기기만 고치므로 줄끼리 덮을 일이 없다.
// - 적는 것은 볼트가 저절로 한다(vault-core/history.ts). 여기는 이력의 모양과, 무엇이 바뀌었는지 가려내고 보는 법이다.

import { hasHistory, vaultKind, type HistoryKind } from "./vault-core/kinds";

/** 이력을 남기는 레코드 종류. */
export type ChangedKind = HistoryKind;

export function isChangedKind(kind: string): kind is ChangedKind {
  return hasHistory(kind);
}

/** 한 묶음 안에서 보이는 차례. */
const SHOWN_ORDER: readonly ChangedKind[] = [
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
];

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
  /** 1.10.1 앱이, 이력을 모르는 앱이 바꾼 것을 받아 대신 적은 줄이다 — 그 앱이 들고 있던 판의 시각(모르면 0). */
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

/** 이력을 두는 기간(90일). 더 오래된 것은 필드마다 마지막 변경만 남긴다. */
const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
/**
 * 줄 하나의 크기 한도(글자) — 긴 메모를 자주 고쳐도 고칠 때마다 올리는 양이 끝없이 늘지 않게. 한글로 가득 차도 잠그면 512KB 라, 앞단의
 * 본문 한도(흔히 1MB)를 넘지 않는다.
 */
const MAX_LOG_LENGTH = 128 * 1024;

/** 내용이 아닌 필드. */
const META: ReadonlySet<string> = new Set(["id", "kind", "version", "createdAt", "updatedAt"]);
/** 화면의 이력에 보이지 않는 필드 — 사람이 고치는 설정이 아니다(별표·순서, 앱이 알아낸 값). */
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

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(plain(left)) === JSON.stringify(plain(right));
}

function timeOf(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** 저장 전후를 견줘 바뀐 필드를 고른다. 짝이 어긋나면 안 되는 필드는 하나가 바뀌면 함께 고른다. 없으면 null. */
export function changedFields(kind: ChangedKind, before: object, after: object): Record<string, [unknown, unknown]> | null {
  const was = before as Fields;
  const now = after as Fields;
  const names = [...new Set([...Object.keys(was), ...Object.keys(now)])];
  const changed = new Set<string>();
  const { together = [] } = vaultKind(kind);
  for (const name of names) {
    if (META.has(name) || sameValue(was[name], now[name])) {
      continue;
    }
    const group = together.find((fields) => fields.includes(name)) ?? [name];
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

/** 화면의 이력에 보일 변경인가. */
function isShown(change: RecordChange): boolean {
  return (
    !change.by?.app &&
    (Boolean(change.deleted ?? change.restore) || Object.keys(change.fields ?? {}).some((name) => !NOT_SHOWN.has(name)))
  );
}

/**
 * 줄에 변경 하나를 더한다. 같은 저장에서 같은 레코드를 두 번 고쳤으면 하나로 합치고, 오래된 것은 뺀다. 혼자서 줄의 한도를 넘는 변경은
 * 남기지 않는다.
 */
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
    const size = JSON.stringify(item).length;
    if (last === undefined || size > MAX_LOG_LENGTH) {
      return false;
    }
    length += size;
    return last || length <= MAX_LOG_LENGTH;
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
 * 필드마다 마지막 변경은 남긴다 — 마지막으로 누가 바꿨는지 보이고, 1.10.1 앱이 호스트를 합칠 때 쓴다. 지운 레코드(exists 가 false)와
 * 비밀번호의 이전 값은 기간이 지나면 남기지 않는다. 지움은 앱이 정리한 것이어도 기간 동안 둔다 — 없으면 1.10.1 앱이 이력을 모르는 앱이
 * 지운 것으로 보고 대신 적는다.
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
  for (const { records } of sets.values()) {
    records.sort((a, b) => SHOWN_ORDER.indexOf(a.kind) - SHOWN_ORDER.indexOf(b.kind) || (a.recordId < b.recordId ? -1 : 1));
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
