import { isObject, sameJson, type JsonObject } from "../json-merge";
import type { VaultKindName } from "../kinds";
import { cleared, freeze, type Vault } from "../vault";

/**
 * 한 종류의 기록을 다루는 자리. 볼트의 것을 화면이 쓰는 모양으로 건네고, 고친 것을 볼트에 합친다.
 *
 * 모양을 맞추는 것(show)은 건넬 때만 한다. 빠진 칸의 기본값도, 이 앱이 모르는 선택지를 아는 것으로 바꿔 보이는 것도 볼트에는 적지
 * 않는다 — 적으면 다른 기기의 것을 고쳐 버린다.
 */
export abstract class RecordList<T extends object> {
  private readonly shown = new WeakMap<JsonObject, T | null>();
  private readonly given = new WeakMap<JsonObject, T>();
  private listed: { version: string; records: T[] } | null = null;

  /** overlays 는 기록에 얹어 건네는 값의 출처다(내 칸, 이 기기의 값). */
  constructor(
    protected readonly vault: Vault,
    protected readonly kind: VaultKindName,
    private readonly overlays: ReadonlyArray<{ readonly version: number }> = [],
  ) {}

  /** 화면이 쓰는 모양. 이 앱이 다룰 수 없는 기록이면 null — 볼트에는 그대로 있다. */
  protected abstract show(record: JsonObject): T | null;

  protected abstract compare(left: T, right: T): number;

  list(): T[] {
    const version = [this.vault, ...this.overlays].map((source) => source.version).join();
    if (this.listed?.version !== version) {
      const records = this.vault.list(this.kind).flatMap((record) => this.give(record) ?? []);
      this.listed = { version, records: records.sort((left, right) => this.compare(left, right)) };
    }
    return [...this.listed.records];
  }

  getById(id: string): T | null {
    const record = this.vault.get(this.kind, id);
    return record && this.give(record);
  }

  remove(id: string): void {
    this.removeMany([id]);
  }

  removeMany(ids: readonly string[]): void {
    this.vault.batch(() => ids.forEach((id) => this.vault.put(this.kind, id, null)));
  }

  /** 볼트의 기록을 건넬 모양으로. 같은 기록은 한 번만 만든다. */
  protected present(record: JsonObject): T | null {
    let shown = this.shown.get(record);
    if (shown === undefined) {
      shown = freeze(this.show(record));
      this.shown.set(record, shown);
    }
    return shown;
  }

  /** 앞서 건넨 것과 내용이 같으면 같은 객체를 건넨다 — 화면은 같은 객체를 다시 그리지 않는다. */
  private give(record: JsonObject): T | null {
    const view = this.present(record);
    const last = this.given.get(record);
    if (!view || view === last || (last && sameJson(last, view))) {
      return view && (last ?? view);
    }
    this.given.set(record, freeze(view));
    return view;
  }

  protected require(id: string, what: string): T {
    const record = this.getById(id);
    if (!record) {
      throw new Error(`${what} not found`);
    }
    return record;
  }

  protected add(id: string, record: object): T {
    this.vault.put(this.kind, id, record);
    return this.getById(id)!;
  }

  /** 이 칸들을 이 값으로. 그 밖의 칸은 그대로다. 없는 기록이면 null. */
  protected patch(id: string, fields: object): T | null {
    const current = this.getById(id);
    return current && this.edit(id, current, fields);
  }

  /**
   * opened 를 보고 saved 로 고친 것을 합친다. opened 가 폼을 열었을 때의 값이면, 폼을 열어 둔 사이 다른 기기가 고친 칸이 남는다. saved
   * 에 없는 칸은 건드리지 않는다. 객체인 칸은 통째로 바꾼 것이다 — 이 앱이 아는 안쪽 칸이 빠졌으면 비운다.
   */
  protected edit(id: string, opened: object, saved: object): T {
    const before = opened as JsonObject;
    const after = Object.entries(saved).map(([name, value]) => {
      const had = before[name];
      return [name, isObject(value) && isObject(had) ? cleared(had, value) : value];
    });
    this.vault.merge(this.kind, id, before, Object.fromEntries(after));
    return this.getById(id)!;
  }
}

/** 새 기록의 시각. 고친 시각은 볼트가 적는다. */
export function created(): { createdAt: string } {
  return { createdAt: new Date().toISOString() };
}

/** 고친 칸 가운데 준 것만 — 주지 않은 칸은 모르는 칸이다. */
export function given<T extends object>(fields: T, draft: object, opened: object | undefined): Partial<T> {
  const names = new Set([draft, opened ?? {}].flatMap((source) => Object.entries(source).flatMap(([name, value]) => (value === undefined ? [] : name))));
  return Object.fromEntries(Object.entries(fields).filter(([name]) => names.has(name))) as Partial<T>;
}

export function trimmed(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

/** 빈 것과 겹치는 것을 뺀 태그. 대소문자만 다르면 앞의 것이 남는다. */
export function tagList(tags: unknown): string[] {
  const byKey = new Map<string, string>();
  for (const tag of Array.isArray(tags) ? tags : []) {
    const text = typeof tag === "string" ? tag.trim() : "";
    const key = text.toLocaleLowerCase();
    if (text && !byKey.has(key)) {
      byKey.set(key, text);
    }
  }
  return [...byKey.values()];
}
