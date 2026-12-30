/*
 * 볼트 하나. 기록을 읽고 쓰는 유일한 곳이다. 개인 볼트도, 팀 볼트도, 팀 안의 내 칸도 이것이다.
 *
 * - 서버에서 받은 것(base)은 풀어서 그대로 들고 있는다. 고르거나 고치지 않는다 — 이 앱이 모르는 칸과 종류도 그대로다.
 * - 이 기기에서 고친 것(edit)은 서버에 들어간 것을 볼 때까지 따로 든다. 그 사이 다른 기기의 것을 받으면 base 만 갈아 끼우고, 내가 고친
 *   칸을 그 위에 다시 얹는다.
 * - 보이는 것은 edit 가 있으면 고친 뒤, 없으면 base 다.
 *
 * 메모리에서만 일한다. 저장하기와 서버에 다녀오기는 밖에서 한다(vault-set.ts, sync.ts).
 */
import type { SyncRecord } from "../api";
import { writeTimeAfter } from "../write-time";
import { HistoryWriter, type HistoryOptions } from "./history";
import { isObject, mergeJson, sameJson, type JsonObject } from "./json-merge";
import { hasHistory, isSecretRecord, vaultKind } from "./kinds";
import { stamped } from "./older-apps";
import { cipherMark, sealRecord } from "./record-cipher";

/** 이 기기에서 고치고 서버에 들어간 것을 아직 못 본 것. */
export interface VaultEdit {
  /** 고친 뒤의 기록. 지웠으면 null. */
  after: JsonObject | null;
  /** 고친 시각. */
  at: string;
  /** 올려 보낸 것. 서버에 들어갔으면 그 뒤에 고친 것은 이것을 보고 고친 것이다. */
  sent?: { after: JsonObject | null; at: string };
}

export interface VaultRecord {
  /** 서버에서 받은 것. 서버에 없거나 지워졌으면 null. */
  base: JsonObject | null;
  /** 서버에 있는 시각. 지운 표시도 든다. 서버에 없으면 null. */
  at: string | null;
  /** 받은 암호문을 알아볼 앞부분. 같으면 다시 풀지 않는다. */
  mark?: string;
  edit?: VaultEdit;
}

export interface StoredRecord extends VaultRecord {
  kind: string;
  id: string;
}

/** 어디까지 받았나. 개인 볼트는 열쇠의 세대도 든다 — 세대가 바뀌면 처음부터 받는다. */
export interface VaultCursor {
  revision: number;
  epoch: number | null;
}

export interface StoredVault {
  cursor: VaultCursor | null;
  records: StoredRecord[];
}

/** 받아서 푼 기록 하나. 지운 것이면 value 가 null. */
export interface ReceivedRecord {
  kind: string;
  id: string;
  at: string;
  value: JsonObject | null;
  mark?: string;
}

export interface ReceivedAnswer {
  records: readonly ReceivedRecord[];
  /** 서버에 있는 전부인가. 그러면 여기 없는 것은 서버에 없다. */
  full: boolean;
  cursor: VaultCursor | null;
}

/** 올릴 것 하나 — 그때의 고침을 든다. 올리는 사이 다시 고쳐도 무엇을 올렸는지 안다. */
export interface PendingRecord {
  kind: string;
  id: string;
  edit: VaultEdit;
}

export interface RecordId {
  kind: string;
  id: string;
}

export interface VaultChange {
  /** 저장할 것. 보이는 것은 그대로일 수 있다 — 내가 올린 것이 서버에 들어갔을 때. */
  touched: readonly RecordId[];
  /** 보이는 것이 달라진 것. */
  changed: readonly RecordId[];
  /** 받아서 바뀌었나, 이 기기에서 고쳤나. */
  from: "server" | "device";
}

/** 옛 저장소에 있던 기록. */
export interface FormerRecord extends RecordId {
  /** 지운 것이면 null. */
  value: JsonObject | null;
  at: string;
  /** 서버에 있는 것의 시각. 모르면 null. at 과 같으면 이미 올린 것이다. */
  serverAt: string | null;
}

export interface VaultOptions {
  stored?: StoredVault | null;
  writable?: boolean;
  /** 볼트 이력을 남기는 데 쓸 것. 팀의 내 칸처럼 이력이 없는 볼트는 주지 않는다. */
  history?: HistoryOptions;
  /** 바뀐 뒤에 한 번. 저장하고 알린다. */
  onChange?(change: VaultChange): void;
  now?(): number;
}

/** 읽기 전용 볼트를 고치려 했다. */
export class VaultReadOnlyError extends Error {
  constructor() {
    super("vault is read-only");
    this.name = "VaultReadOnlyError";
  }
}

export class Vault {
  cursor: VaultCursor | null = null;
  /** 앱을 켠 뒤 서버의 것을 통째로 받아 봤는가. 처음 한 번은 전부 받아 빠진 것이 없게 한다. */
  complete = false;
  /** 기록이 하나라도 바뀌면 오른다. 목록을 다시 만들지 이것으로 안다. */
  version = 0;
  private readonly kinds = new Map<string, Map<string, VaultRecord>>();
  private readonly history: HistoryWriter | null;
  private editable: boolean;
  /** 지금 묶음에서 바뀐 것과, 바뀌기 전에 보이던 것. */
  private touched: Map<string, RecordId & { before: JsonObject | null }> | null = null;

  constructor(private readonly options: VaultOptions = {}) {
    this.editable = options.writable ?? true;
    this.history = options.history ? new HistoryWriter(this, options.history) : null;
    if (options.stored) {
      this.load(options.stored);
    }
  }

  /** 저장해 둔 것을 담는다. 앱을 켤 때 한 번. */
  load({ cursor, records }: StoredVault): void {
    this.cursor = cursor;
    this.version += 1;
    for (const { kind, id, ...record } of records) {
      this.ofKind(kind).set(id, freeze(record));
    }
  }

  get writable(): boolean {
    return this.editable;
  }

  /** 고칠 수 있는지를 바꾼다. 못 고치게 되면 아직 안 올린 것은 버린다 — 서버가 받지 않는다. */
  setWritable(writable: boolean): void {
    this.editable = writable;
    if (writable) {
      return;
    }
    this.change("server", () => {
      for (const { kind, id } of this.pending()) {
        const { edit: _dropped, ...record } = this.ofKind(kind).get(id)!;
        this.set(kind, id, record.at === null ? null : record);
      }
    });
  }

  // ── 읽기 ─────────────────────────────────────────────────────────────────

  get(kind: string, id: string): JsonObject | null {
    return shown(this.kinds.get(kind)?.get(id));
  }

  list(kind: string): JsonObject[] {
    return [...(this.kinds.get(kind)?.values() ?? [])].map(shown).filter((record) => record !== null);
  }

  /** 저장할 것. secret 은 잠가 둘 기록이다. */
  *stored(): Generator<StoredRecord & { secret: boolean }> {
    for (const [kind, records] of this.kinds) {
      for (const [id, record] of records) {
        yield { kind, id, ...record, secret: isSecret(kind, record) };
      }
    }
  }

  /** 잠가 두는 기록인가. 없어진 기록이면 그랬을 수 있다. */
  isSecret(kind: string, id: string): boolean {
    const record = this.record(kind, id);
    return record === null || isSecret(kind, record);
  }

  /** 저장할 기록 하나. 없으면 null. */
  record(kind: string, id: string): VaultRecord | null {
    return this.kinds.get(kind)?.get(id) ?? null;
  }

  // ── 고치기 ───────────────────────────────────────────────────────────────

  /** 여러 개를 한 번에 고친다. 저장과 알림은 끝난 뒤 한 번이고, 이력에도 한 묶음으로 남는다. */
  batch<T>(run: () => T): T {
    return this.history ? this.history.asOneSave(() => this.change("device", run)) : this.change("device", run);
  }

  /** before 를 보고 after 로 고친 것을 지금 기록에 합친다. 내가 고치지 않은 칸은 그대로다. 없는 기록이면 아무 일도 없다. */
  merge(kind: string, id: string, before: object, after: object): JsonObject | null {
    const current = this.get(kind, id);
    if (!current) {
      return null;
    }
    const { together, itemKeys } = vaultKind(kind);
    this.put(kind, id, mergeJson(current, before, after, { prefer: "mine", together, itemKeys }));
    return this.get(kind, id);
  }

  /** 기록을 이 내용으로 바꾼다. 없으면 만들고, null 이면 지운다. 내용이 그대로면 아무 일도 없다 — 시각도 그대로다. */
  put(kind: string, id: string, next: object | null, time?: string): void {
    const current = this.get(kind, id);
    const after = next && cleared(current, JSON.parse(JSON.stringify(next)) as JsonObject);
    if (after && current ? sameContent(after, current) : after === current) {
      return;
    }
    if (!this.editable) {
      throw new VaultReadOnlyError();
    }
    this.batch(() => {
      const record = this.record(kind, id) ?? { base: null, at: null };
      const last = record.edit ? timeAfter(record.edit.at, record.at) : record.at;
      const at = timeAfter(time ?? new Date(this.now()).toISOString(), last);
      this.set(kind, id, {
        ...record,
        edit: { after: after && finished(kind, after, at), at, ...(record.edit?.sent && { sent: record.edit.sent }) },
      });
      if (hasHistory(kind)) {
        this.history?.write(kind, id, current, after, at);
      }
    });
  }

  /** 옛 저장소에서 옮겨 온 것을 놓는다. 여기에 더 새것이 있으면 그대로 둔다. */
  adopt(records: readonly FormerRecord[]): void {
    this.change("device", () => {
      for (const { kind, id, value, at, serverAt } of records) {
        const known = this.record(kind, id);
        const last = known && (known.edit?.at ?? known.at);
        if (last && !isAfter(at, last)) {
          continue;
        }
        const next = value && freeze(value);
        this.set(kind, id, serverAt === at ? { base: next, at } : { base: known?.base ?? null, at: known?.at ?? serverAt, edit: { after: next, at } });
      }
    });
  }

  /** 모두 비운다 — 로그아웃했거나 다른 계정으로 들어왔다. */
  clear(): void {
    this.change("server", () => {
      this.cursor = null;
      this.complete = false;
      for (const [kind, records] of this.kinds) {
        [...records.keys()].forEach((id) => this.set(kind, id, null));
      }
    });
  }

  /** 기간이 지난 이력을 치운다. */
  dropExpiredHistory(): void {
    if (this.editable) {
      this.history?.dropExpired(this.now());
    }
  }

  // ── 서버와 맞추기 ─────────────────────────────────────────────────────────

  /** 아직 서버에 없는 것. */
  pending(): PendingRecord[] {
    return [...this.kinds].flatMap(([kind, records]) =>
      [...records].flatMap(([id, { edit }]) => (edit ? [{ kind, id, edit }] : [])),
    );
  }

  /** 올릴 모양으로 잠근다. base_updated_at 은 내가 보고 고친 서버 것의 시각이다 — 그 사이 바뀌었으면 서버가 쓰지 않는다. */
  seal({ kind, id, edit }: PendingRecord, keyBase64: string): SyncRecord {
    const at = this.record(kind, id)?.at ?? null;
    const time = timeAfter(edit.at, at);
    return {
      id,
      encrypted_payload: edit.after ? sealRecord(edit.after, keyBase64) : "",
      updated_at: time,
      ...(edit.after ? {} : { deleted_at: time }),
      base_updated_at: at ?? "",
    };
  }

  /**
   * 이것을 올려 보낸다 — 보내기 전에 적는다. 답을 못 받아도 서버에는 들어갔을 수 있다. 고침은 서버의 것을 받아 볼 때까지 그대로 둔다.
   */
  noteSending(items: ReadonlyArray<PendingRecord & { sealed: SyncRecord }>): void {
    this.change("server", () => {
      for (const { kind, id, edit, sealed } of items) {
        const record = this.record(kind, id);
        if (record?.edit) {
          this.set(kind, id, { ...record, edit: { ...record.edit, sent: { after: edit.after, at: sealed.updated_at } } });
        }
      }
    });
  }

  /** 이미 든 것이라 풀 필요가 없는가. */
  has(kind: string, record: SyncRecord): boolean {
    const known = this.record(kind, record.id);
    return known !== null && known.at === record.updated_at && known.mark === markOf(record);
  }

  /** 받은 것을 한 번에 놓는다. */
  receive({ records, full, cursor }: ReceivedAnswer, present: ReadonlySet<string> = new Set()): void {
    this.change("server", () => {
      for (const { kind, id, at, value, mark } of records) {
        const record = this.record(kind, id) ?? { base: null, at: null };
        this.set(kind, id, { base: value && freeze(value), at, ...(mark && { mark }), ...rebased(kind, record, value, at) });
      }
      if (full) {
        const received = new Set([...present, ...records.map(({ kind, id }) => keyOf(kind, id))]);
        this.forgetMissing(received);
        this.complete = true;
      }
      this.cursor = cursor;
    });
  }

  /**
   * 있다고 알던 것이 서버에 없다 — 동기화 암호를 새로 정했거나 서버를 옛것으로 되돌렸다. 쓸 수 있는 볼트면 다시 올린다. 지운 것은 지운
   * 표시로 온다.
   */
  private forgetMissing(received: ReadonlySet<string>): void {
    for (const [kind, records] of this.kinds) {
      for (const [id, record] of [...records]) {
        if (record.at === null || received.has(keyOf(kind, id))) {
          continue;
        }
        const after = this.editable ? shown(record) : null;
        this.set(kind, id, after && { base: null, at: null, edit: { after, at: record.edit?.at ?? record.at } });
      }
    }
  }

  // ── 안쪽 ─────────────────────────────────────────────────────────────────

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private ofKind(kind: string): Map<string, VaultRecord> {
    let records = this.kinds.get(kind);
    if (!records) {
      records = new Map();
      this.kinds.set(kind, records);
    }
    return records;
  }

  private set(kind: string, id: string, record: VaultRecord | null): void {
    const key = keyOf(kind, id);
    this.version += 1;
    if (this.touched && !this.touched.has(key)) {
      this.touched.set(key, { kind, id, before: this.get(kind, id) });
    }
    if (record) {
      this.ofKind(kind).set(id, freeze(record));
    } else {
      this.kinds.get(kind)?.delete(id);
    }
  }

  /** run 안에서 바뀐 것을 모아 바깥 것이 끝날 때 한 번 알린다. */
  private change<T>(from: VaultChange["from"], run: () => T): T {
    if (this.touched) {
      return run();
    }
    const touched = new Map<string, RecordId & { before: JsonObject | null }>();
    this.touched = touched;
    try {
      return run();
    } finally {
      this.touched = null;
      if (touched.size > 0 || from === "server") {
        const ids = (all: Array<RecordId>): RecordId[] => all.map(({ kind, id }) => ({ kind, id }));
        const all = [...touched.values()];
        const changed = all.filter(({ kind, id, before }) => !sameJson(before, this.get(kind, id)));
        this.options.onChange?.({ touched: ids(all), changed: ids(changed), from });
      }
    }
  }
}

/** 새로 받은 것(base) 위에 내가 고친 것을 다시 얹는다. 서버의 것과 같아졌거나 진 것이면 고침을 지운다. */
function rebased(kind: string, { base: known, edit }: VaultRecord, base: JsonObject | null, at: string): Pick<VaultRecord, "edit"> {
  if (!edit) {
    return {};
  }
  const mine = isAfter(edit.at, at);
  if (!edit.after || !base) {
    // 한쪽은 지웠다. 합칠 수 없으니 나중에 한 쪽이 남는다. 둘 다 지웠으면 할 일이 없다.
    return mine && (edit.after || base) ? { edit: { after: edit.after, at: edit.at } } : {};
  }
  const { together, itemKeys } = vaultKind(kind);
  const merge = (seen: JsonObject, after: JsonObject, prefer: "mine" | "theirs") =>
    mergeJson(base, seen, after, { prefer, together, itemKeys });
  // 내가 고치기 전에 본 것. 올린 것이 서버에 들어갔으면 그것이다 — 받은 것에 내가 올린 수정이 그대로 있거나, 나만 알던 기록이다.
  const sent = edit.sent?.after;
  const landed = sent && (known ? sameContent(merge(known, sent, "mine"), base) : !isAfter(edit.sent!.at, at));
  const seen = landed ? sent : known;
  const merged = seen
    ? merge(seen, edit.after, mine ? "mine" : "theirs")
    : // 무엇을 고쳤는지 모른다(두 기기가 같은 것을 만들었거나 옛 앱이 고친 것이다) — 나중에 쓴 쪽이 이긴다.
      mine
      ? { ...base, ...edit.after }
      : base;
  return sameContent(merged, base) ? {} : { edit: { after: finished(kind, merged, timeAfter(edit.at, at)), at: edit.at } };
}

function shown(record: VaultRecord | undefined): JsonObject | null {
  return record ? (record.edit ? record.edit.after : record.base) : null;
}

function isSecret(kind: string, { base, edit }: VaultRecord): boolean {
  return [base, edit?.after].some((value) => value && isSecretRecord(kind, value));
}

/** 올릴 수 있는 모양으로 — 고친 시각을 적는다. */
function finished(kind: string, record: JsonObject, at: string): JsonObject {
  const timed = { ...record, updatedAt: at };
  return vaultKind(kind).stamped ? stamped(timed) : timed;
}

/** 시각을 빼고 같은 내용인가. */
function sameContent(left: JsonObject, right: JsonObject): boolean {
  const content = ({ createdAt: _created, updatedAt: _updated, ...rest }: JsonObject) => rest;
  return sameJson(content(left), content(right));
}

/** 있던 칸이 빠졌으면 null 로 적는다. 없는 칸은 "모른다"는 뜻이라, 비운 것이 되려면 적어야 한다. */
export function cleared(before: JsonObject | null, after: JsonObject): JsonObject {
  const had = new Map(Object.entries(before ?? {}));
  const now = new Map(Object.entries(after));
  for (const [name, value] of had) {
    const next = now.get(name);
    if (!now.has(name)) {
      now.set(name, null);
    } else if (isObject(value) && isObject(next)) {
      now.set(name, cleared(value, next));
    }
  }
  return Object.fromEntries(now);
}

export function markOf(record: SyncRecord): string | undefined {
  return record.deleted_at ? undefined : cipherMark(record.encrypted_payload);
}

/**
 * 그 시각, 단 last 보다는 뒤. 서버는 나중에 쓴 것만 받고 시각은 기기의 시계라, 시계가 빠른 기기가 고친 것 위에 고칠 때도 뒤로 적어야 한다.
 * 1.9.5 까지의 서버는 초까지만 돌려주므로 그 초의 끝으로 본다.
 */
function timeAfter(candidate: string, last: string | null): string {
  return writeTimeAfter(candidate, last?.replace(/(:\d\d)Z$/, "$1.999Z"));
}

function isAfter(left: string, right: string): boolean {
  return Date.parse(left) > Date.parse(right);
}

export function keyOf(kind: string, id: string): string {
  return `${kind}\0${id}`;
}

/** 밖에서 고칠 수 없게 얼린다 — 볼트를 거치지 않고 바뀌는 일이 없다. */
export function freeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
  return value;
}
