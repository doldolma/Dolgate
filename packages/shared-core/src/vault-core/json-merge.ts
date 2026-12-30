/*
 * JSON 병합 — 내가 고친 칸만 바꾸고 나머지는 그대로 둔다. 볼트의 모든 기록이 이 함수 하나로 합쳐진다.
 *
 * 값을 셋 받는다. base 는 지금 있는 것(서버의 최신), before 는 내가 고치기 전에 본 것, after 는 내가 고친 것이다. before 와 after 가
 * 다른 칸만 내가 고친 것이라, 그 칸만 base 에 얹는다. 이 앱이 모르는 칸은 before·after 에 없으므로 base 의 것이 남는다.
 *
 * - after 에 없는 칸은 모르는 칸이지 지운 칸이 아니다. 지우려면 null 을 적는다(undefined 는 JSON 처럼 없는 칸이다).
 * - 객체는 안쪽 칸도 같은 규칙이다. 목록은 항목을 알아볼 값이 있으면 항목마다 합치고, 없으면 통째로 바꾼다.
 * - 빈 값(null·빈 글자·빈 목록·빈 객체·없는 칸)은 서로 같다. 앱 버전마다 비운 칸을 달리 적는데, 그것을 고친 것으로 보면 남의 수정을
 *   덮는다. false 와 0 은 빈 값이 아니다 — 끈 것은 고른 것이다.
 *
 * 순수 함수다. 시각·저장소·네트워크를 모르고, 넣은 값을 고치지 않는다. 결과는 넣은 값의 안쪽을 함께 쓸 수 있다.
 */

export interface JsonMergeOptions {
  /**
   * 양쪽이 고친 칸에서 남길 쪽 — mine 은 after, theirs 는 base. 누가 나중인지는 부르는 쪽이 안다. theirs 면 그쪽이 무엇을 고쳤는지도
   * 가려야 하므로 before 는 base 의 옛 원본이어야 한다(모르는 칸을 뺀 것이면 그 칸을 그쪽이 고친 것으로 본다).
   */
  prefer: "mine" | "theirs";
  /** 목록 칸의 이름 → 그 항목을 알아볼 칸. 적지 않은 목록은 항목의 id 로 알아본다. */
  itemKeys?: Readonly<Record<string, string>>;
  /** 하나가 바뀌면 함께 고르는 칸의 묶음 — 짝이 어긋나면 안 되는 것(인증 방식과 자격 증명). */
  together?: ReadonlyArray<readonly string[]>;
}

export type JsonObject = Record<string, unknown>;
type Prefer = JsonMergeOptions["prefer"];

/** 기록 하나를 합친다. 바뀐 것이 없으면 base 를 그대로 돌려준다. */
export function mergeJson<T extends object>(base: T, before: object, after: object, options: JsonMergeOptions): T {
  return mergeObject(base as JsonObject, before as JsonObject, after as JsonObject, options) as T;
}

/** before 를 보고 after 로 고쳤을 때 바뀐 칸의 이름(맨 위 칸만). 함께 고르는 칸은 하나가 바뀌면 모두 든다. */
export function changedKeys(before: object, after: object, together: JsonMergeOptions["together"] = []): string[] {
  const names = Object.keys(after).filter((name) => field(after, name) !== undefined);
  const changed = new Set(names.filter((name) => !sameJson(field(before, name), field(after, name))));
  for (const group of together) {
    if (group.some((name) => changed.has(name))) {
      names.filter((name) => group.includes(name)).forEach((name) => changed.add(name));
    }
  }
  return names.filter((name) => changed.has(name));
}

/** 같은 내용인가. 칸의 순서는 보지 않고, 빈 값끼리는 같다. */
export function sameJson(left: unknown, right: unknown): boolean {
  if (left === right || (isEmpty(left) && isEmpty(right))) {
    return true;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => sameJson(item, right[index]));
  }
  if (isObject(left) && isObject(right)) {
    return (
      Object.keys(left).every((name) => sameJson(left[name], field(right, name))) &&
      Object.keys(right).every((name) => hasField(left, name) || isEmpty(right[name]))
    );
  }
  return false;
}

function mergeObject(
  base: JsonObject,
  before: JsonObject,
  after: JsonObject,
  { prefer, itemKeys, together = [] }: JsonMergeOptions,
): JsonObject {
  const changed = changedKeys(before, after, together);
  if (changed.length === 0) {
    return base;
  }
  // 칸을 객체에 하나씩 넣으면 이름이 __proto__ 인 칸이 사라진다. 모아서 한 번에 만든다.
  const merged = new Map(Object.entries(base));
  for (const name of changed) {
    const now = field(base, name);
    const mine = field(after, name);
    const itemKey = (itemKeys && (field(itemKeys, name) as string)) || "id";
    const group = together.find((names) => names.includes(name));
    if (group && prefer === "theirs" && group.some((other) => !sameJson(field(before, other), field(base, other)))) {
      continue;
    }
    // 묶음은 통째로 내 것이다. 지금 것을 보고 고친 셈으로 합치면 그 안의 모르는 칸은 남는다.
    merged.set(name, mergeValue(now, group ? now : field(before, name), mine, prefer, itemKey));
  }
  return Object.fromEntries(merged);
}

/** 내가 고친 칸 하나를 합친다. */
function mergeValue(base: unknown, before: unknown, after: unknown, prefer: Prefer, itemKey: string): unknown {
  if (isObject(base) && isObject(after)) {
    return mergeObject(base, isObject(before) ? before : {}, after, { prefer });
  }
  if (Array.isArray(after) && isList(base) && isList(before)) {
    const items = mergeItems(base ?? [], before ?? [], after, prefer, itemKey);
    if (items) {
      return sameJson(items, base) ? base : items;
    }
  }
  return prefer === "theirs" && !sameJson(before, base) ? base : after;
}

/**
 * 목록을 항목마다 합친다. 알아볼 수 없는 항목은 고칠 수도 뺄 수도 없으므로 base 의 것을 그 자리에 둔다. 내가 그런 항목을 더하거나 바꿨으면
 * null — 통째로 바꿔야 한다.
 */
function mergeItems(
  base: unknown[],
  before: unknown[],
  after: unknown[],
  prefer: Prefer,
  itemKey: string,
): unknown[] | null {
  const { byKey: seen, others } = splitItems(before, itemKey);
  const { byKey: mine, others: myOthers } = splitItems(after, itemKey);
  if (!sameJson(others, myOthers) && (myOthers.length > 0 || seen.size === 0)) {
    return null;
  }
  const merged = new Map<unknown, unknown>();
  const theirs = new Set<unknown>();
  for (const item of base) {
    const key = itemKeyOf(item, itemKey);
    if (key === undefined || theirs.has(key)) {
      const place = Symbol();
      theirs.add(place);
      merged.set(place, item);
      continue;
    }
    theirs.add(key);
    if (mine.has(key)) {
      merged.set(key, mergeObject(item as JsonObject, seen.get(key) ?? {}, mine.get(key)!, { prefer }));
    } else if (!seen.has(key) || (prefer === "theirs" && !sameJson(seen.get(key), item))) {
      // 그쪽이 더한 항목이거나, 내가 뺀 뒤에 그쪽이 고친 항목이다.
      merged.set(key, item);
    }
  }
  for (const [key, item] of mine) {
    // base 에 없는 것 — 내가 더했으면 넣고, 그쪽이 뺐으면 내가 나중에 고쳤을 때만 되살린다.
    if (!theirs.has(key) && (!seen.has(key) || (prefer === "mine" && !sameJson(seen.get(key), item)))) {
      merged.set(key, item);
    }
  }
  const mineLeads = isReordered(seen, mine, merged) && (prefer === "mine" || !isReordered(seen, theirs, merged));
  return mineLeads ? arrange(mine, theirs, merged) : arrange(theirs, mine, merged);
}

/** 차례를 아는 열쇠들 — Map 이나 Set. */
type Order = Pick<ReadonlySet<unknown>, "has" | "keys">;

/** 항목들을 leading 의 순서로 늘어놓고, 거기 없는 것은 following 에서 바로 앞에 있던 항목의 뒤에 넣는다. */
function arrange(leading: Order, following: Order, items: ReadonlyMap<unknown, unknown>): unknown[] {
  const order = [...leading.keys()].filter((key) => items.has(key));
  let previous: unknown;
  for (const key of [...following.keys()].filter((candidate) => items.has(candidate))) {
    if (!leading.has(key)) {
      order.splice(order.indexOf(previous) + 1, 0, key);
    }
    previous = key;
  }
  return order.map((key) => items.get(key));
}

/** 남은 항목(items) 가운데 둘 다 있는 것들의 앞뒤가 바뀌었나. 빠진 항목까지 보면 같은 수정을 두 번 합칠 때 답이 달라진다. */
function isReordered(from: Order, to: Order, items: ReadonlyMap<unknown, unknown>): boolean {
  const common = (order: Order, other: Order) => [...order.keys()].filter((key) => other.has(key) && items.has(key));
  const moved = common(to, from);
  return common(from, to).some((key, index) => key !== moved[index]);
}

/** 알아볼 수 있는 항목과 그 밖의 것(알아볼 값이 없거나 앞에 나온 것과 겹친다)으로 나눈다. */
function splitItems(items: unknown[], itemKey: string): { byKey: Map<unknown, JsonObject>; others: unknown[] } {
  const byKey = new Map<unknown, JsonObject>();
  const others: unknown[] = [];
  for (const item of items) {
    const key = itemKeyOf(item, itemKey);
    if (key === undefined || byKey.has(key)) {
      others.push(item);
    } else {
      byKey.set(key, item as JsonObject);
    }
  }
  return { byKey, others };
}

function itemKeyOf(item: unknown, itemKey: string): string | number | undefined {
  const key = isObject(item) ? field(item, itemKey) : undefined;
  return (typeof key === "string" && key) || typeof key === "number" ? key : undefined;
}

/** 그 객체의 칸. 없으면 undefined. */
function field(value: object, name: string): unknown {
  return hasField(value, name) ? (value as JsonObject)[name] : undefined;
}

/** 자기 칸만 본다 — 이름이 constructor 인 칸을 물려받은 것과 헷갈리지 않게. */
function hasField(value: object, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, name);
}

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 목록이거나 아직 없는 목록인가. */
function isList(value: unknown): value is unknown[] | null | undefined {
  return Array.isArray(value) || value === null || value === undefined;
}

function isEmpty(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  return value === undefined || value === null || value === "" || (isObject(value) && Object.values(value).every(isEmpty));
}
