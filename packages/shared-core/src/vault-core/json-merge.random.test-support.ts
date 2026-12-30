/*
 * JSON 병합을 무작위로 본다. 무엇을 넣어도 늘 맞아야 하는 성질이다. 틀리면 씨앗과, 줄일 수 있는 데까지 줄인 값을 담아 던진다.
 *
 * 검사는 결과를 다시 만들어 견주지 않는다 — 병합기를 두 번 쓰는 셈이라 같은 실수를 함께 한다. 결과가 지켜야 할 것만 본다.
 */
import { mergeJson, sameJson, type JsonMergeOptions } from "./json-merge";

type JsonObject = Record<string, unknown>;

/** 씨앗이 같으면 늘 같은 차례로 고른다. */
export class Random {
  constructor(private state: number) {}

  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }

  upTo(max: number): number {
    return Math.floor(this.next() * (max + 1));
  }

  pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.next() * from.length)];
  }

  shuffled<T>(from: readonly T[]): T[] {
    return from
      .map((item) => ({ item, at: this.next() }))
      .sort((left, right) => left.at - right.at)
      .map(({ item }) => item);
  }
}

// 이름이 적어야 서로 겹친다. 물려받은 이름과 같은 것도 넣는다.
const NAMES = ["a", "b", "c", "d", "가", "constructor", "__proto__"];
const IDS: ReadonlyArray<string | number> = ["p", "q", "r", "s", "constructor", 1, 2, 0];
const SCALARS: readonly unknown[] = [null, true, false, 0, 1, 2, -1.5, "", "x", "y", " ", "가", "🚀", "1"];

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: object, name: string): unknown =>
  Object.prototype.hasOwnProperty.call(value, name) ? (value as JsonObject)[name] : undefined;
const has = (value: object, name: string): boolean => own(value, name) !== undefined;
const text = (value: unknown): string => JSON.stringify(value) ?? "undefined";

/** 항목을 알아볼 수 있는 목록이면 id 들. 아니면 null. */
function idsOf(value: unknown): Array<string | number> | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const ids = value.map((item) => (isObject(item) ? own(item, "id") : undefined));
  const known = ids.every((id) => (typeof id === "string" && id !== "") || typeof id === "number");
  return known && new Set(ids).size === ids.length ? (ids as Array<string | number>) : null;
}

function randomValue(random: Random, depth: number): unknown {
  const roll = random.next();
  if (depth === 0 || roll < 0.45) {
    return random.pick(SCALARS);
  }
  if (roll < 0.7) {
    return randomObject(random, depth - 1);
  }
  if (roll < 0.8) {
    return Array.from({ length: random.upTo(3) }, () => random.pick(SCALARS));
  }
  if (roll < 0.95) {
    return random
      .shuffled(IDS)
      .slice(0, random.upTo(4))
      .map((id) => ({ id, ...randomObject(random, depth - 1) }));
  }
  // 알아볼 수 없는 항목이 섞인 목록.
  return Array.from({ length: random.upTo(3) }, () => randomValue(random, depth - 1));
}

function randomObject(random: Random, depth: number): JsonObject {
  return Object.fromEntries(
    NAMES.filter(() => random.chance(0.45)).map((name) => [name, randomValue(random, depth)]),
  );
}

/** 사람이 고친 것처럼 바꾼다. */
function edited(random: Random, value: unknown, depth: number): unknown {
  if (isObject(value) && random.chance(0.9)) {
    const kept = Object.entries(value).map(([name, item]) => {
      const roll = random.next();
      return [name, name === "id" || roll < 0.5 ? item : roll < 0.6 ? null : edited(random, item, depth - 1)];
    });
    const added = NAMES.filter((name) => !has(value, name) && random.chance(0.12)).map((name) => [
      name,
      randomValue(random, Math.max(0, depth - 1)),
    ]);
    return Object.fromEntries([...kept, ...added]);
  }
  const ids = idsOf(value);
  if (ids && random.chance(0.9)) {
    const kept = (value as unknown[])
      .filter(() => random.chance(0.8))
      .map((item) => (random.chance(0.6) ? item : edited(random, item, depth - 1)));
    const list = random.chance(0.3) ? random.shuffled(kept) : kept;
    for (const id of IDS.filter((candidate) => !ids.includes(candidate) && random.chance(0.12))) {
      list.splice(random.upTo(list.length), 0, { id, ...randomObject(random, 0) });
    }
    return list;
  }
  return randomValue(random, Math.max(0, depth));
}

/** 기록 하나를 고친다 — 기록은 늘 객체다. */
function editedRecord(random: Random, value: object): object {
  let next = edited(random, value, 3);
  while (!isObject(next)) {
    next = edited(random, value, 3);
  }
  return next;
}

/** 옛 앱의 화면 — 모르는 칸과 모르는 항목이 빠져 있다. */
function seenByOldApp(random: Random, value: unknown): unknown {
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([name]) => name === "id" || random.chance(0.75))
        .map(([name, item]) => [name, seenByOldApp(random, item)]),
    );
  }
  return Array.isArray(value)
    ? value.filter((item) => !isObject(item) || random.chance(0.85)).map((item) => seenByOldApp(random, item))
    : value;
}

/** 빈 값의 모양만 바꾼다 — 앱 버전마다 비운 칸을 달리 적는다. */
function reshaped(random: Random, value: unknown): unknown {
  if (sameJson(value, null)) {
    return random.pick([null, "", [], {}]);
  }
  if (isObject(value)) {
    const entries = Object.entries(value).filter(([, item]) => !sameJson(item, null) || random.chance(0.5));
    return Object.fromEntries(random.shuffled(entries).map(([name, item]) => [name, reshaped(random, item)]));
  }
  return value;
}

export interface MergeInput {
  base: object;
  before: object;
  after: object;
}

/** 앱은 모르는 칸과 모르는 항목을 적지 않는다 — 고친 것에 우연히 같은 이름이 들어갔으면 뺀다. */
function withoutHidden(base: unknown, before: unknown, after: unknown): unknown {
  if (isObject(after) && isObject(base)) {
    const seen = asObject(before);
    return Object.fromEntries(
      Object.entries(after)
        .filter(([name]) => !has(base, name) || has(seen, name))
        .map(([name, item]) => [name, withoutHidden(own(base, name), own(seen, name), item)]),
    );
  }
  if (Array.isArray(after) && Array.isArray(base)) {
    const seen = Array.isArray(before) ? before : [];
    const find = (list: unknown[], item: unknown) =>
      isObject(item) ? list.find((other) => isObject(other) && has(other, "id") && own(other, "id") === own(item, "id")) : undefined;
    return after
      .filter((item) => !find(base, item) || find(seen, item))
      .map((item) => withoutHidden(find(base, item), find(seen, item), item));
  }
  return after;
}

/** 원본, 그것을 본 옛 앱의 화면, 그 화면에서 고친 것. */
function editFromView(random: Random): MergeInput {
  const base = randomObject(random, 3);
  const before = seenByOldApp(random, base) as object;
  return { base, before, after: withoutHidden(base, before, editedRecord(random, before)) as object };
}

/** 고친 화면을 원본에 얹은 것 — 원본은 늘 이렇게만 생긴다. 그래서 있던 칸이 없어지지 않는다. */
const savedOn = (raw: object, saved: object): object => mergeJson(raw, raw, saved, { prefer: "mine" });

/** 같은 원본에서 두 기기가 저마다 고쳤다. base 는 그쪽이 고친 것이다. */
function editFromBoth(random: Random): MergeInput {
  const before = randomObject(random, 3);
  return {
    base: savedOn(before, editedRecord(random, before)),
    before,
    after: savedOn(before, editedRecord(random, before)),
  };
}

const asObject = (value: unknown): object => (isObject(value) ? value : {});

/** 내가 고치지 않은 것은 글자 하나 달라지지 않았어야 한다. 어긋난 자리를 돌려준다. */
function findDisturbed(base: object, before: object, after: object, result: object, at = ""): string | null {
  for (const [name, now] of Object.entries(base)) {
    const mine = own(after, name);
    const seen = own(before, name);
    const got = own(result, name);
    const here = `${at}/${name}`;
    if (mine === undefined || sameJson(seen, mine)) {
      if (text(got) !== text(now)) {
        return `${here}: 고치지 않았는데 ${text(now)} → ${text(got)}`;
      }
    } else if (isObject(now) && isObject(mine)) {
      const inside = findDisturbed(now, asObject(seen), mine, asObject(got), here);
      if (inside) {
        return inside;
      }
    } else if (Array.isArray(now) && idsOf(mine) && idsOf(seen ?? [])) {
      const inside = findDisturbedItem(now, (seen ?? []) as unknown[], mine as unknown[], got, here);
      if (inside) {
        return inside;
      }
    }
  }
  const invented = Object.keys(result).find((name) => !has(base, name) && !has(after, name) && own(result, name) !== undefined);
  return invented === undefined ? null : `${at}/${invented}: 아무도 적지 않은 칸이 생겼다`;
}

function findDisturbedItem(base: unknown[], before: unknown[], after: unknown[], result: unknown, at: string): string | null {
  const got = Array.isArray(result) ? result : [];
  const find = (list: unknown[], id: unknown) => list.find((item) => isObject(item) && own(item, "id") === id);
  const met = new Set<unknown>();
  for (const item of base) {
    const id = isObject(item) ? own(item, "id") : undefined;
    const known = ((typeof id === "string" && id !== "") || typeof id === "number") && !met.has(id);
    met.add(id);
    if (!known || (!find(before, id) && !find(after, id))) {
      if (!got.some((candidate) => text(candidate) === text(item))) {
        return `${at}: 내가 모르는 항목 ${text(item)} 이 사라지거나 바뀌었다`;
      }
      continue;
    }
    const mine = find(after, id);
    if (mine) {
      const merged = find(got, id);
      if (!merged) {
        return `${at}: 뺀 적 없는 항목 ${text(id)} 이 사라졌다`;
      }
      const inside = findDisturbed(item as object, asObject(find(before, id)), mine as object, merged as object, `${at}/${text(id)}`);
      if (inside) {
        return inside;
      }
    }
  }
  return null;
}

/** seen 을 보고 고쳐 저장한 것이 결과에 모두 들어 있는가. 들어 있지 않은 자리를 돌려준다. */
function findMissing(result: unknown, saved: unknown, seen: unknown, at = ""): string | null {
  if (sameJson(seen, saved)) {
    return null;
  }
  if (isObject(saved) && isObject(result)) {
    for (const [name, item] of Object.entries(saved)) {
      const inside = findMissing(own(result, name), item, own(asObject(seen), name), `${at}/${name}`);
      if (inside) {
        return inside;
      }
    }
    return null;
  }
  const ids = idsOf(saved);
  if (ids && ids.length > 0 && Array.isArray(result)) {
    const mine = result.filter((item) => isObject(item) && ids.includes(own(item, "id") as string));
    const order = mine.map((item) => own(item as object, "id"));
    if (text(order) !== text(ids)) {
      return `${at}: 항목의 차례가 ${text(ids)} 이어야 하는데 ${text(order)}`;
    }
    const before = Array.isArray(seen) ? seen : [];
    for (const [index, item] of (saved as unknown[]).entries()) {
      const was = before.find((candidate) => isObject(candidate) && own(candidate, "id") === ids[index]);
      const inside = findMissing(mine[index], item, was, `${at}/${text(ids[index])}`);
      if (inside) {
        return inside;
      }
    }
    return null;
  }
  return sameJson(result, saved) || (ids?.length === 0 && Array.isArray(result))
    ? null
    : `${at}: ${text(saved)} 로 저장했는데 ${text(result)}`;
}

/** 그쪽이 손대지 않은 곳(before 와 base 가 같은 곳)에서 내가 저장한 것이 빠졌는가. */
function findLost(result: unknown, base: unknown, before: unknown, after: unknown, at = ""): string | null {
  if (sameJson(before, base)) {
    return findMissing(result, after, before, at);
  }
  if (!isObject(base) || !isObject(after) || !isObject(result)) {
    return null;
  }
  for (const [name, item] of Object.entries(after)) {
    const inside = findLost(own(result, name), own(base, name), own(asObject(before), name), item, `${at}/${name}`);
    if (inside) {
      return inside;
    }
  }
  return null;
}

function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
}

/** 칸을 이름순으로 — 칸이 놓인 차례만 다른 것을 같게 본다. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  return isObject(value)
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)).map(([name, item]) => [name, sorted(item)]))
    : value;
}

const copied = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const PREFER: ReadonlyArray<JsonMergeOptions["prefer"]> = ["mine", "theirs"];

/** 틀렸으면 까닭을, 맞으면 null 을 돌려준다. */
type Check = (input: MergeInput) => string | null;

interface InputProperty {
  name: string;
  make(random: Random): MergeInput;
  check: Check;
}

const INPUT_PROPERTIES: readonly InputProperty[] = [
  {
    name: "고치지 않은 칸은 하나도 변하지 않고 모르는 칸은 늘 남는다(옛 앱의 화면에서 고침)",
    make: editFromView,
    check: ({ base, before, after }) =>
      findDisturbed(base, before, after, mergeJson(base, before, after, { prefer: "mine" })),
  },
  {
    name: "고치지 않은 칸은 하나도 변하지 않는다(두 기기가 함께 고침, 어느 쪽이 나중이든)",
    make: editFromBoth,
    check: ({ base, before, after }) =>
      PREFER.map((prefer) => findDisturbed(base, before, after, mergeJson(base, before, after, { prefer }))).find(Boolean) ??
      null,
  },
  {
    name: "저장한 값은 모두 결과에 들어 있다",
    make: editFromView,
    check: ({ base, before, after }) =>
      // 값을 줄이다 생긴, 있을 수 없는 입력(원본에 없는 것을 봤거나 모르는 칸을 적은 것)은 보지 않는다.
      findMissing(base, before, {}) || text(withoutHidden(base, before, after)) !== text(after)
        ? null
        : findMissing(mergeJson(base, before, after, { prefer: "mine" }), after, before),
  },
  {
    name: "그쪽이 나중이어도 그쪽이 고치지 않은 칸에는 내가 저장한 값이 들어 있다",
    make: editFromBoth,
    check: ({ base, before, after }) => findLost(mergeJson(base, before, after, { prefer: "theirs" }), base, before, after),
  },
  {
    name: "바뀐 것이 없으면 받은 것을 그대로 돌려준다 — 빈 값의 모양과 칸의 차례가 달라도",
    make: (random) => {
      const { base, before } = editFromView(random);
      return { base, before, after: asObject(reshaped(random, before)) };
    },
    check: ({ base, before, after }) =>
      mergeJson(base, before, after, { prefer: "mine" }) === base ? null : "고친 것이 없는데 새 값이 나왔다",
  },
  {
    name: "같은 수정을 두 번 합쳐도 한 번과 같다",
    make: editFromBoth,
    check: ({ base, before, after }) => {
      for (const prefer of PREFER) {
        const once = mergeJson(base, before, after, { prefer });
        const twice = mergeJson(once, before, after, { prefer });
        if (text(once) !== text(twice)) {
          return `${prefer}: 한 번 ${text(once)}, 두 번 ${text(twice)}`;
        }
      }
      return null;
    },
  },
  {
    name: "다른 칸을 고친 두 수정은 어느 쪽을 먼저 합쳐도 같다",
    make: (random) => {
      // base 와 after 가 서로 다른 칸만 고치게 — 칸을 둘로 나눠 저마다 고친다.
      const before = randomObject(random, 3);
      const theirs = new Set(NAMES.filter(() => random.chance(0.5)));
      const editSome = (names: (name: string) => boolean) =>
        savedOn(
          before,
          Object.fromEntries([
            ...Object.entries(before).map(([name, item]) => [name, names(name) ? edited(random, item, 2) : item]),
            ...NAMES.filter((name) => !has(before, name) && names(name) && random.chance(0.3)).map((name) => [
              name,
              randomValue(random, 2),
            ]),
          ]) as object,
        );
      return { base: editSome((name) => theirs.has(name)), before, after: editSome((name) => !theirs.has(name)) };
    },
    check: ({ base, before, after }) => {
      const names = [...new Set([base, before, after].flatMap((value) => Object.keys(value)))];
      const isShared = names.some(
        (name) =>
          (has(before, name) && !(has(base, name) && has(after, name))) ||
          (!sameJson(own(before, name), own(base, name)) && !sameJson(own(before, name), own(after, name))),
      );
      if (isShared) {
        return null;
      }
      const mineLast = mergeJson(base, before, after, { prefer: "mine" });
      const theirsLast = mergeJson(after, before, base, { prefer: "mine" });
      return text(sorted(mineLast)) === text(sorted(theirsLast)) || sameJson(mineLast, theirsLast)
        ? null
        : `내 것을 나중에 ${text(mineLast)}, 그쪽을 나중에 ${text(theirsLast)}`;
    },
  },
  {
    name: "넣은 값을 고치지 않는다",
    make: editFromBoth,
    check: (input) => {
      const { base, before, after } = frozen(copied(input));
      PREFER.forEach((prefer) => mergeJson(base, before, after, { prefer }));
      return null;
    },
  },
  {
    name: "JSON 으로 적었다 읽은 값으로 합쳐도 같다",
    make: editFromBoth,
    check: ({ base, before, after }) => {
      for (const prefer of PREFER) {
        const direct = text(mergeJson(base, before, after, { prefer }));
        const reread = text(mergeJson(copied(base), copied(before), copied(after), { prefer }));
        if (direct !== reread) {
          return `그대로 ${direct}, 적었다 읽어 ${reread}`;
        }
      }
      return null;
    },
  },
];

/** 한 군데씩 덜어 낸 것들. */
function* smaller(value: unknown): Generator<unknown> {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      yield value.filter((_, other) => other !== index);
      for (const less of smaller(item)) {
        yield value.map((kept, other) => (other === index ? less : kept));
      }
    }
  } else if (isObject(value)) {
    const entries = Object.entries(value);
    for (const [index, [name, item]] of entries.entries()) {
      yield Object.fromEntries(entries.filter((_, other) => other !== index));
      for (const less of smaller(item)) {
        yield Object.fromEntries(entries.map((kept, other) => (other === index ? [name, less] : kept)));
      }
    }
  }
}

/** 틀린 채로 가장 작은 값까지 줄인다. */
function shrink(input: MergeInput, fails: (input: MergeInput) => boolean): MergeInput {
  for (const name of ["base", "before", "after"] as const) {
    for (const less of smaller(input[name])) {
      const next = { ...input, [name]: less as object };
      if (fails(next)) {
        return shrink(next, fails);
      }
    }
  }
  return input;
}

function outcome(check: Check, input: MergeInput): string | null {
  try {
    return check(input);
  } catch (error) {
    return `던졌다: ${String(error)}`;
  }
}

/** 기기 하나 — 서버에서 받은 원본과, 아직 못 올린 수정. */
interface Device {
  base: object;
  pending: { before: object; after: object; time: number } | null;
}

const SHARED = ["a", "b", "c", "d"];

/**
 * 기기 넷이 서버 하나를 두고 마음대로 고치고 맞춘다. 끝나면 모두 같아야 하고, 한 기기만 고치는 칸은 그 기기가 마지막에 적은 값이어야
 * 한다 — 몇 번을 엇갈려도 내 수정이 사라지지 않는다. 뒤의 두 기기는 앞의 두 기기가 쓰는 칸을 모르는 옛 앱이다.
 */
function simulateDevices(random: Random): void {
  const start = randomObject(random, 2);
  let server: { value: object; time: number } = { value: start, time: 0 };
  let clock = 0;
  const devices: Device[] = Array.from({ length: 4 }, () => ({ base: start, pending: null }));
  const lastOwn = new Map<number, unknown>();
  const sync = (device: Device) => {
    const { pending } = device;
    if (pending) {
      const prefer = server.time > pending.time ? "theirs" : "mine";
      const value = mergeJson(server.value, pending.before, pending.after, { prefer });
      server = { value, time: Math.max(clock, server.time + 1) };
    }
    device.base = server.value;
    device.pending = null;
  };
  for (let step = 0; step < 24; step += 1) {
    clock += 1;
    const index = random.upTo(3);
    const device = devices[index];
    if (random.chance(0.35)) {
      sync(device);
      continue;
    }
    const current = device.pending?.after ?? device.base;
    const isOldApp = index >= 2;
    const view = isOldApp
      ? Object.fromEntries(Object.entries(current).filter(([name]) => SHARED.includes(name) || name === `own${index}`))
      : current;
    const change = random.chance(0.5)
      ? { [`own${index}`]: random.pick(["하나", "둘", "셋", null, false, 0]) }
      : { [random.pick(SHARED)]: randomValue(random, 1) };
    if (has(change, `own${index}`)) {
      lastOwn.set(index, own(change, `own${index}`));
    }
    device.pending = {
      before: device.pending?.before ?? device.base,
      after: mergeJson(current, view, { ...view, ...change }, { prefer: "mine" }),
      time: clock,
    };
  }
  devices.forEach(sync);
  devices.forEach(sync);
  for (const [index, device] of devices.entries()) {
    if (text(device.base) !== text(server.value)) {
      throw new Error(`기기 ${index} 가 서버와 다르다: ${text(device.base)} / ${text(server.value)}`);
    }
  }
  for (const [index, value] of lastOwn) {
    if (!sameJson(own(server.value, `own${index}`), value)) {
      throw new Error(`기기 ${index} 만 고친 칸이 ${text(value)} 이어야 하는데 ${text(own(server.value, `own${index}`))}`);
    }
  }
}

/** 성질마다 이름과, 씨앗 하나로 한 번 보는 함수. 틀리면 던진다. */
export const MERGE_PROPERTIES: ReadonlyArray<{ name: string; check(seed: number): void }> = [
  ...INPUT_PROPERTIES.map(({ name, make, check }) => ({
    name,
    check: (seed: number) => {
      const input = make(new Random(seed));
      if (outcome(check, input) !== null) {
        const least = shrink(input, (candidate) => outcome(check, candidate) !== null);
        throw new Error(
          `씨앗 ${seed}: ${outcome(check, least)}\nbase   ${text(least.base)}\nbefore ${text(least.before)}\nafter  ${text(least.after)}`,
        );
      }
    },
  })),
  {
    name: "기기 넷이 어떤 순서로 고치고 받아도 같은 값으로 모이고, 한 기기만 고친 칸은 사라지지 않는다",
    check: (seed: number) => {
      try {
        simulateDevices(new Random(seed));
      } catch (error) {
        throw new Error(`씨앗 ${seed}: ${String(error)}`);
      }
    },
  },
];
