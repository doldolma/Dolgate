/*
 * JSON 병합의 시험 자료. 데스크톱(vitest)과 폰(jest)이 같은 것을 돌린다 — 두 앱의 빌드가 코드를 달리 바꾸기 때문이다.
 *
 * 시험 도구를 부르지 않는다. 경우(MERGE_CASES)는 넣을 값과 나와야 할 값이고, 이어진 수정(SEQUENCES)은 차례로 한 일과 끝난 모습이다.
 * 무작위로 보는 성질은 json-merge.random.test-support.ts 에 있다.
 */
import { mergeJson, type JsonMergeOptions } from "./json-merge";

export interface MergeCase {
  name: string;
  /** 지금 있는 것. */
  base: object;
  /** 내가 고치기 전에 본 것. */
  before: object;
  /** 내가 고친 것. */
  after: object;
  /** 나와야 할 것 — 칸의 순서와 빈 값의 모양까지 같아야 한다. */
  want: object;
  /** 적지 않으면 내 것이 남는다(prefer: "mine"). */
  options?: Partial<JsonMergeOptions>;
}

const THEIRS = { prefer: "theirs" } as const;

/** 값의 종류마다 서로 다른 값 셋. */
const KINDS: ReadonlyArray<{ kind: string; one: unknown; two: unknown; three: unknown }> = [
  { kind: "글자", one: "가", two: "나", three: "다" },
  { kind: "숫자", one: 1, two: 0, three: 3.5 },
  { kind: "참거짓", one: true, two: false, three: null },
  { kind: "객체", one: { x: 1 }, two: { x: 2 }, three: { x: 3 } },
  { kind: "글자 목록", one: ["가"], two: ["나", "가"], three: ["다"] },
  { kind: "항목 목록", one: [{ id: "a", v: 1 }], two: [{ id: "a", v: 2 }], three: [{ id: "a", v: 3 }] },
];

/** 없는 칸을 포함한 빈 값들. */
const EMPTIES: ReadonlyArray<{ kind: string; value: object }> = [
  { kind: "없는 칸", value: {} },
  { kind: "null", value: { f: null } },
  { kind: "빈 글자", value: { f: "" } },
  { kind: "빈 목록", value: { f: [] } },
  { kind: "빈 객체", value: { f: {} } },
];

/** 칸 하나에 일어나는 일을 값의 종류마다. 옆 칸(keep)은 늘 그대로여야 한다. */
function oneFieldCases(): MergeCase[] {
  const record = (f?: unknown) => (f === undefined ? { keep: "그대로" } : { keep: "그대로", f });
  const cases: MergeCase[] = [];
  for (const { kind, one, two, three } of KINDS) {
    const add = (name: string, base: object, before: object, after: object, want: object, options?: Partial<JsonMergeOptions>) =>
      cases.push({ name: `${kind}: ${name}`, base, before, after, want, options });
    add("없던 칸이 생긴다", record(), record(), record(two), record(two));
    add("칸이 바뀐다", record(one), record(one), record(two), record(two));
    add("고치지 않고 저장한다", record(one), record(one), record(one), record(one));
    add("비운다", record(two), record(two), record(null), record(null));
    add("비운 칸을 다시 채운다", record(null), record(null), record(two), record(two));
    add("그쪽만 고쳤다", record(three), record(one), record(one), record(three));
    add("양쪽이 달리 고쳤고 내가 나중이다", record(three), record(one), record(two), record(two));
    add("양쪽이 달리 고쳤고 그쪽이 나중이다", record(three), record(one), record(two), record(three), THEIRS);
    add("양쪽이 같은 값으로 고쳤다", record(two), record(one), record(two), record(two));
    add("양쪽이 같은 값으로 고쳤다(그쪽이 나중)", record(two), record(one), record(two), record(two), THEIRS);
    add("나는 비우고 그쪽은 고쳤다", record(three), record(one), record(null), record(null));
    add("나는 비우고 그쪽은 고쳤다(그쪽이 나중)", record(three), record(one), record(null), record(three), THEIRS);
    add("나는 고치고 그쪽은 비웠다", record(null), record(one), record(two), record(two));
    add("나는 고치고 그쪽은 비웠다(그쪽이 나중)", record(null), record(one), record(two), record(null), THEIRS);
    for (const other of KINDS.filter((candidate) => candidate.kind !== kind)) {
      add(`종류가 ${other.kind}(으)로 바뀐다`, record(one), record(one), record(other.two), record(other.two));
    }
  }
  for (const from of EMPTIES) {
    for (const to of EMPTIES.filter((candidate) => candidate !== from)) {
      cases.push({
        name: `빈 값끼리는 고친 것이 아니다: ${from.kind} → ${to.kind}`,
        base: from.value,
        before: from.value,
        after: to.value,
        want: from.value,
      });
    }
  }
  return cases;
}

/** 깊이 depth 까지 a 칸으로 이어지는 객체의 맨 안쪽에 inner 를 넣는다. */
export function nested(depth: number, inner: object, beside: (level: number) => object = () => ({})): object {
  let value = inner;
  for (let level = depth; level > 0; level -= 1) {
    value = { ...beside(level), a: value };
  }
  return value;
}

const UNKNOWN_CASES: MergeCase[] = [
  {
    name: "맨 위의 모르는 칸",
    base: { label: "가", color: "빨강" },
    before: { label: "가" },
    after: { label: "나" },
    want: { label: "나", color: "빨강" },
  },
  {
    name: "모르는 칸이 여럿이고 종류도 여럿",
    base: { a: 1, u1: "글", u2: 0, u3: false, u4: null, u5: [], u6: {}, u7: [{ x: 1 }], u8: { y: { z: 1 } } },
    before: { a: 1 },
    after: { a: 2 },
    want: { a: 2, u1: "글", u2: 0, u3: false, u4: null, u5: [], u6: {}, u7: [{ x: 1 }], u8: { y: { z: 1 } } },
  },
  {
    name: "아는 칸을 모두 고쳐도",
    base: { a: 1, u: "남음", b: 2, c: 3 },
    before: { a: 1, b: 2, c: 3 },
    after: { a: 10, b: 20, c: 30 },
    want: { a: 10, u: "남음", b: 20, c: 30 },
  },
  {
    name: "아는 칸을 모두 비워도",
    base: { a: 1, u: "남음", b: 2 },
    before: { a: 1, b: 2 },
    after: { a: null, b: null },
    want: { a: null, u: "남음", b: null },
  },
  {
    name: "아무것도 모르는 앱이 저장해도",
    base: { a: 1, b: { c: 2 } },
    before: {},
    after: {},
    want: { a: 1, b: { c: 2 } },
  },
  {
    name: "안쪽 2단계",
    base: { notes: { text: "가", format: "md" } },
    before: { notes: { text: "가" } },
    after: { notes: { text: "나" } },
    want: { notes: { text: "나", format: "md" } },
  },
  {
    name: "안쪽 3단계",
    base: { a: { b: { c: 1, u: 2 }, u: 3 }, u: 4 },
    before: { a: { b: { c: 1 } } },
    after: { a: { b: { c: 9 } } },
    want: { a: { b: { c: 9, u: 2 }, u: 3 }, u: 4 },
  },
  {
    name: "안쪽 10단계 — 단계마다 모르는 칸",
    base: nested(10, { v: 1, u: 0 }, (level) => ({ u: level })),
    before: nested(10, { v: 1 }),
    after: nested(10, { v: 2 }),
    want: nested(10, { v: 2, u: 0 }, (level) => ({ u: level })),
  },
  {
    name: "내가 아는 칸 옆에 안쪽 칸을 새로 넣어도",
    base: { notes: { text: "가", u: 1 } },
    before: { notes: { text: "가" } },
    after: { notes: { text: "가", agentEdit: true } },
    want: { notes: { text: "가", u: 1, agentEdit: true } },
  },
  {
    name: "안쪽을 비워도 그 안의 모르는 칸은",
    base: { notes: { text: "가", u: 1 } },
    before: { notes: { text: "가" } },
    after: { notes: { text: null } },
    want: { notes: { text: null, u: 1 } },
  },
  {
    name: "객체를 통째로 비우면 그 안의 모르는 칸도 비운 것이다",
    base: { notes: { text: "가", u: 1 }, u: 2 },
    before: { notes: { text: "가" } },
    after: { notes: null },
    want: { notes: null, u: 2 },
  },
  {
    name: "모르는 칸만 든 객체에 아는 칸을 처음 넣는다",
    base: { notes: { u: 1 } },
    before: {},
    after: { notes: { text: "가" } },
    want: { notes: { u: 1, text: "가" } },
  },
  {
    name: "목록 항목 안의 모르는 칸",
    base: { list: [{ id: 1, v: "가", u: 1 }, { id: 2, v: "나", u: 2 }] },
    before: { list: [{ id: 1, v: "가" }, { id: 2, v: "나" }] },
    after: { list: [{ id: 1, v: "다" }, { id: 2, v: "나" }] },
    want: { list: [{ id: 1, v: "다", u: 1 }, { id: 2, v: "나", u: 2 }] },
  },
  {
    name: "목록 항목의 안쪽 객체에 있는 모르는 칸",
    base: { list: [{ id: 1, o: { x: 1, u: 9 } }] },
    before: { list: [{ id: 1, o: { x: 1 } }] },
    after: { list: [{ id: 1, o: { x: 2 } }] },
    want: { list: [{ id: 1, o: { x: 2, u: 9 } }] },
  },
  {
    name: "목록 항목 안의 목록에 있는 모르는 칸",
    base: { list: [{ id: 1, sub: [{ id: "x", v: 1, u: 9 }] }] },
    before: { list: [{ id: 1, sub: [{ id: "x", v: 1 }] }] },
    after: { list: [{ id: 1, sub: [{ id: "x", v: 2 }] }] },
    want: { list: [{ id: 1, sub: [{ id: "x", v: 2, u: 9 }] }] },
  },
  {
    name: "항목의 순서만 바꿔도 항목 안의 모르는 칸은 따라간다",
    base: { list: [{ id: 1, u: 1 }, { id: 2, u: 2 }, { id: 3, u: 3 }] },
    before: { list: [{ id: 1 }, { id: 2 }, { id: 3 }] },
    after: { list: [{ id: 3 }, { id: 1 }, { id: 2 }] },
    want: { list: [{ id: 3, u: 3 }, { id: 1, u: 1 }, { id: 2, u: 2 }] },
  },
  {
    name: "내 화면에 안 보인 모르는 항목은 내가 뺀 것이 아니다",
    base: { list: [{ id: 1, v: 1 }, { kind: "새 종류", at: "s3" }, { id: 2, v: 2 }] },
    before: { list: [{ id: 1, v: 1 }, { id: 2, v: 2 }] },
    after: { list: [{ id: 1, v: 9 }, { id: 2, v: 2 }] },
    want: { list: [{ id: 1, v: 9 }, { kind: "새 종류", at: "s3" }, { id: 2, v: 2 }] },
  },
  {
    name: "알아볼 수 있지만 내가 못 본 항목도 남는다",
    base: { list: [{ id: 1 }, { id: 2, kind: "새 종류" }] },
    before: { list: [{ id: 1 }] },
    after: { list: [] },
    want: { list: [{ id: 2, kind: "새 종류" }] },
  },
  {
    name: "항목을 모두 빼도 모르는 항목은 남는다",
    base: { list: [{ id: 1 }, { at: "s3" }, { id: 2 }] },
    before: { list: [{ id: 1 }, { id: 2 }] },
    after: { list: [] },
    want: { list: [{ at: "s3" }] },
  },
  {
    name: "통째로 바꾸는 목록 옆의 모르는 칸",
    base: { tags: ["가"], u: ["모르는 목록"] },
    before: { tags: ["가"] },
    after: { tags: ["나", "다"] },
    want: { tags: ["나", "다"], u: ["모르는 목록"] },
  },
  {
    name: "아는 칸의 모르는 선택지는 고치지 않으면 남는다",
    base: { theme: "다음 버전의 테마", label: "가" },
    before: { theme: "다음 버전의 테마", label: "가" },
    after: { theme: "다음 버전의 테마", label: "나" },
    want: { theme: "다음 버전의 테마", label: "나" },
  },
  {
    name: "화면이 모르는 선택지를 기본값으로 보여 줬어도 손대지 않았으면 남는다",
    base: { theme: "다음 버전의 테마", label: "가" },
    before: { theme: null, label: "가" },
    after: { theme: null, label: "나" },
    want: { theme: "다음 버전의 테마", label: "나" },
  },
  {
    name: "화면이 기본값을 채워 보여 줬어도 손대지 않은 칸은 만들지 않는다",
    base: { label: "가" },
    before: { label: "가", port: 22, localEcho: false, tags: [] },
    after: { label: "나", port: 22, localEcho: false, tags: [] },
    want: { label: "나" },
  },
  {
    name: "그쪽이 나중이어도 모르는 칸과 내가 고친 칸이 함께 남는다",
    base: { a: 1, b: 1, u: "새것" },
    before: { a: 1, b: 1 },
    after: { a: 2, b: 1 },
    want: { a: 2, b: 1, u: "새것" },
    options: THEIRS,
  },
];

const CLEAR_CASES: MergeCase[] = [
  {
    name: "고친 것에 칸이 없으면 지운 것이 아니다",
    base: { a: 1, b: 2 },
    before: { a: 1, b: 2 },
    after: { a: 1 },
    want: { a: 1, b: 2 },
  },
  {
    name: "undefined 도 없는 칸이다",
    base: { a: 1, b: 2 },
    before: { a: 1, b: 2 },
    after: { a: 1, b: undefined },
    want: { a: 1, b: 2 },
  },
  {
    name: "빈 글자로 비우면 빈 글자가 적힌다",
    base: { a: "글" },
    before: { a: "글" },
    after: { a: "" },
    want: { a: "" },
  },
  {
    name: "빈 목록으로 비우면 빈 목록이 적힌다",
    base: { tags: ["가"] },
    before: { tags: ["가"] },
    after: { tags: [] },
    want: { tags: [] },
  },
  {
    name: "빈 객체로는 비우지 못한다 — 적힌 칸이 없으니 모두 모르는 칸이다",
    base: { notes: { text: "가" } },
    before: { notes: { text: "가" } },
    after: { notes: {} },
    want: { notes: { text: "가" } },
  },
  {
    name: "false 는 비운 것이 아니라 끈 것이다",
    base: { audio: null },
    before: { audio: null },
    after: { audio: false },
    want: { audio: false },
  },
  {
    name: "끈 것을 되돌려 비운다",
    base: { audio: false },
    before: { audio: false },
    after: { audio: null },
    want: { audio: null },
  },
  {
    name: "0 은 비운 것이 아니다",
    base: { port: null },
    before: { port: null },
    after: { port: 0 },
    want: { port: 0 },
  },
  {
    name: "그쪽이 채운 칸을, 비어 있는 줄 알던 내가 빈 채로 저장해도 지우지 않는다",
    base: { memo: "그쪽이 적음" },
    before: { memo: null },
    after: { memo: "" },
    want: { memo: "그쪽이 적음" },
  },
  {
    name: "그쪽이 비운 칸을 나는 고치지 않았다",
    base: { memo: null },
    before: { memo: "있던 글" },
    after: { memo: "있던 글" },
    want: { memo: null },
  },
  {
    name: "그쪽이 칸을 아예 없앴고 나는 고치지 않았다",
    base: { a: 1 },
    before: { a: 1, memo: "있던 글" },
    after: { a: 2, memo: "있던 글" },
    want: { a: 2 },
  },
  {
    name: "안에 빈 값만 든 객체는 비운 객체다",
    base: { notes: null },
    before: { notes: null },
    after: { notes: { text: "", tags: [] } },
    want: { notes: null },
  },
  {
    name: "빈 값이 든 목록은 비운 목록이 아니다",
    base: { list: [] },
    before: { list: [] },
    after: { list: [null] },
    want: { list: [null] },
  },
];

/** 목록 하나짜리 경우. 항목은 짧게 적는다: "a" → {id:"a"}, "a1" → {id:"a", v:1}. */
function items(text: string): object[] {
  return text
    .split(" ")
    .filter(Boolean)
    .map((item) => (item.length > 1 ? { id: item[0], v: Number(item.slice(1)) } : { id: item }));
}

function listCase(
  name: string,
  base: string,
  before: string,
  after: string,
  want: string,
  options?: Partial<JsonMergeOptions>,
): MergeCase {
  return {
    name,
    base: { list: items(base) },
    before: { list: items(before) },
    after: { list: items(after) },
    want: { list: items(want) },
    options,
  };
}

const LIST_CASES: MergeCase[] = [
  listCase("뒤에 더한다", "a b", "a b", "a b c", "a b c"),
  listCase("앞에 더한다", "a b", "a b", "c a b", "c a b"),
  listCase("가운데 더한다", "a b", "a b", "a c b", "a c b"),
  listCase("여러 곳에 더한다", "a b", "a b", "x a y z b w", "x a y z b w"),
  listCase("빈 목록에 더한다", "", "", "a b", "a b"),
  listCase("뺀다", "a b c", "a b c", "a c", "a c"),
  listCase("모두 뺀다", "a b", "a b", "", ""),
  listCase("빼면서 더한다", "a b c", "a b c", "a d c", "a d c"),
  listCase("모두 바꾼다", "a b", "a b", "c d", "c d"),
  listCase("순서를 바꾼다", "a b c", "a b c", "c a b", "c a b"),
  listCase("뒤집는다", "a b c d", "a b c d", "d c b a", "d c b a"),
  listCase("순서를 바꾸면서 더하고 뺀다", "a b c d", "a b c d", "d x a c", "d x a c"),
  listCase("항목을 고친다", "a1 b1", "a1 b1", "a2 b1", "a2 b1"),
  listCase("항목을 고치면서 순서를 바꾼다", "a1 b1", "a1 b1", "b2 a1", "b2 a1"),
  listCase("그쪽이 더한 것은 내가 안 고쳐도 남는다", "a z", "a", "a", "a z"),
  listCase("둘 다 뒤에 더한다", "a z", "a", "a c", "a c z"),
  listCase("그쪽이 나중이어도 내가 더한 항목은 남는다", "a z", "a", "a c", "a c z", THEIRS),
  listCase("둘 다 앞에 더한다", "z a", "a", "c a", "c z a"),
  listCase("둘 다 같은 항목을 더한다", "a z1", "a", "a z1", "a z1"),
  listCase("둘 다 같은 항목을 달리 더한다", "a z1", "a", "a z2", "a z2"),
  listCase("둘 다 같은 항목을 달리 더한다(그쪽이 나중)", "a z1", "a", "a z2", "a z1", THEIRS),
  listCase("나는 더하고 그쪽은 뺀다", "a", "a b", "a b c", "a c"),
  listCase("나는 빼고 그쪽은 더한다", "a b z", "a b", "a", "a z"),
  listCase("둘 다 같은 것을 뺀다", "a", "a b", "a", "a"),
  listCase("둘 다 다른 것을 뺀다", "a c", "a b c", "a b", "a"),
  listCase("나는 빼고 그쪽은 고친다", "a1 b2", "a1 b1", "a1", "a1"),
  listCase("나는 빼고 그쪽은 고친다(그쪽이 나중)", "a1 b2", "a1 b1", "a1", "a1 b2", THEIRS),
  listCase("나는 고치고 그쪽은 뺀다", "a1", "a1 b1", "a1 b2", "a1 b2"),
  listCase("나는 고치고 그쪽은 뺀다(그쪽이 나중)", "a1", "a1 b1", "a1 b2", "a1", THEIRS),
  listCase("내가 안 고친 항목을 그쪽이 뺐으면 되살리지 않는다", "a1", "a1 b1", "a2 b1", "a2"),
  listCase("다른 항목을 저마다 고친다", "a1 b2", "a1 b1", "a2 b1", "a2 b2"),
  listCase("같은 항목을 달리 고친다", "a3", "a1", "a2", "a2"),
  listCase("같은 항목을 달리 고친다(그쪽이 나중)", "a3", "a1", "a2", "a3", THEIRS),
  listCase("나만 순서를 바꾸고 그쪽은 더한다", "a b z", "a b", "b a", "b z a"),
  listCase("나는 빼고 그쪽은 순서를 바꾼다", "a c b", "a b c", "b c", "c b"),
  listCase("나는 앞엣것을 빼고 그쪽은 그것을 고치며 순서를 바꾼다(그쪽이 나중)", "a2 c b", "a1 b c", "b c", "a2 c b", THEIRS),
  listCase("그쪽만 순서를 바꾸고 나는 더한다", "b a", "a b", "a b c", "b c a"),
  listCase("둘 다 순서를 달리 바꾼다", "c b a", "a b c", "b a c", "b a c"),
  listCase("둘 다 순서를 달리 바꾼다(그쪽이 나중)", "c b a", "a b c", "b a c", "c b a", THEIRS),
  listCase("나만 순서를 바꿨으면 그쪽이 나중이어도 내 순서다", "a b c", "a b c", "c b a", "c b a", THEIRS),
  listCase("그쪽은 내가 뺀 항목만 옮겼으면 내 순서다(그쪽이 나중)", "b q a", "b a q", "a b", "a b", THEIRS),
  {
    name: "같은 항목의 다른 칸을 저마다 고친다",
    base: { list: [{ id: "a", x: 1, y: 9 }] },
    before: { list: [{ id: "a", x: 1, y: 1 }] },
    after: { list: [{ id: "a", x: 9, y: 1 }] },
    want: { list: [{ id: "a", x: 9, y: 9 }] },
  },
  {
    name: "id 가 숫자다",
    base: { list: [{ id: 0, v: 1, u: 1 }, { id: 1, v: 1 }] },
    before: { list: [{ id: 0, v: 1 }, { id: 1, v: 1 }] },
    after: { list: [{ id: 1, v: 1 }, { id: 0, v: 2 }] },
    want: { list: [{ id: 1, v: 1 }, { id: 0, v: 2, u: 1 }] },
  },
  {
    name: "숫자 1 과 글자 1 은 다른 항목이다",
    base: { list: [{ id: 1, v: "숫자" }, { id: "1", v: "글자" }] },
    before: { list: [{ id: 1, v: "숫자" }, { id: "1", v: "글자" }] },
    after: { list: [{ id: "1", v: "글자" }] },
    want: { list: [{ id: "1", v: "글자" }] },
  },
  {
    name: "이름으로 알아보는 목록(환경 변수)",
    base: { env: [{ key: "A", value: "1", secret: true }, { key: "B", value: "2" }] },
    before: { env: [{ key: "A", value: "1" }, { key: "B", value: "2" }] },
    after: { env: [{ key: "A", value: "9" }, { key: "C", value: "3" }] },
    want: { env: [{ key: "A", value: "9", secret: true }, { key: "C", value: "3" }] },
    options: { itemKeys: { env: "key" } },
  },
  {
    name: "경로로 알아보는 목록(공유 폴더)",
    base: { drives: [{ path: "/a", readOnly: null, label: "그쪽이 붙인 이름" }, { path: "/z" }] },
    before: { drives: [{ path: "/a", readOnly: null }] },
    after: { drives: [{ path: "/a", readOnly: true }, { path: "/b", readOnly: null }] },
    want: {
      drives: [
        { path: "/a", readOnly: true, label: "그쪽이 붙인 이름" },
        { path: "/b", readOnly: null },
        { path: "/z" },
      ],
    },
    options: { itemKeys: { drives: "path" } },
  },
  {
    name: "알아볼 칸을 적지 않은 목록은 통째로 바꾼다",
    base: { env: [{ key: "A", value: "1" }, { key: "Z", value: "그쪽" }] },
    before: { env: [{ key: "A", value: "1" }] },
    after: { env: [{ key: "A", value: "2" }] },
    want: { env: [{ key: "A", value: "2" }] },
  },
  {
    name: "글자 목록은 통째로 바꾼다",
    base: { tags: ["가", "그쪽"] },
    before: { tags: ["가"] },
    after: { tags: ["가", "나"] },
    want: { tags: ["가", "나"] },
  },
  {
    name: "글자 목록을 양쪽이 고쳤고 그쪽이 나중이다",
    base: { tags: ["가", "그쪽"] },
    before: { tags: ["가"] },
    after: { tags: ["가", "나"] },
    want: { tags: ["가", "그쪽"] },
    options: THEIRS,
  },
  {
    name: "글자 목록의 순서를 바꾼 것도 고친 것이다(점프 호스트의 차례)",
    base: { jump: ["a", "b"] },
    before: { jump: ["a", "b"] },
    after: { jump: ["b", "a"] },
    want: { jump: ["b", "a"] },
  },
  {
    name: "고친 목록에 알아볼 수 없는 항목이 섞이면 통째로 바꾼다",
    base: { list: [{ id: "a" }, { id: "z" }] },
    before: { list: [{ id: "a" }] },
    after: { list: [{ id: "a" }, { v: 1 }] },
    want: { list: [{ id: "a" }, { v: 1 }] },
  },
  {
    name: "본 목록에 알아볼 수 없는 항목이 섞여도 통째로 바꾼다",
    base: { list: [{ v: 1 }, { id: "z" }] },
    before: { list: [{ v: 1 }] },
    after: { list: [{ id: "a" }] },
    want: { list: [{ id: "a" }] },
  },
  {
    name: "원본끼리 견줄 때는 모르는 항목이 셋 다에 있다 — 더한 항목은 알아볼 수 있는 앞 항목의 뒤에 선다",
    base: { list: [{ id: "a", v: 1 }, { at: "s3" }, { id: "z" }] },
    before: { list: [{ id: "a", v: 1 }, { at: "s3" }] },
    after: { list: [{ id: "a", v: 2 }, { at: "s3" }, { id: "b" }] },
    want: { list: [{ id: "a", v: 2 }, { id: "b" }, { at: "s3" }, { id: "z" }] },
  },
  {
    name: "본 목록의 모르는 항목이 고친 목록에 없어도 뺀 것으로 보지 않는다",
    base: { list: [{ id: "a", v: 1, u: 1 }, { at: "s3" }] },
    before: { list: [{ id: "a", v: 1, u: 1 }, { at: "s3" }] },
    after: { list: [{ id: "a", v: 2 }] },
    want: { list: [{ id: "a", v: 2, u: 1 }, { at: "s3" }] },
  },
  {
    name: "알아볼 수 있는 항목이 하나도 없던 목록은 비울 수 있다",
    base: { list: [{ v: 1 }, { v: 2 }] },
    before: { list: [{ v: 1 }, { v: 2 }] },
    after: { list: [] },
    want: { list: [] },
  },
  {
    name: "모르는 항목의 차례를 바꾼 것은 통째로 바꾼 것이다",
    base: { list: ["x", "y", { id: "a" }] },
    before: { list: ["x", "y", { id: "a" }] },
    after: { list: ["y", "x", { id: "a" }] },
    want: { list: ["y", "x", { id: "a" }] },
  },
  {
    name: "고친 목록에 같은 id 가 둘이면 통째로 바꾼다",
    base: { list: [{ id: "a", v: 1 }] },
    before: { list: [{ id: "a", v: 1 }] },
    after: { list: [{ id: "a", v: 1 }, { id: "a", v: 2 }] },
    want: { list: [{ id: "a", v: 1 }, { id: "a", v: 2 }] },
  },
  {
    name: "지금 목록에 같은 id 가 둘이면 앞의 것을 고치고 뒤의 것은 둔다",
    base: { list: [{ id: "a", v: 1 }, { id: "a", v: 5 }] },
    before: { list: [{ id: "a", v: 1 }] },
    after: { list: [{ id: "a", v: 2 }] },
    want: { list: [{ id: "a", v: 2 }, { id: "a", v: 5 }] },
  },
  ...([["빈 글자", ""], ["null", null], ["참거짓", true], ["객체", { x: 1 }], ["목록", [1]]] as const).map(
    ([kind, id]): MergeCase => ({
      name: `id 가 ${kind}이면 알아볼 수 없는 항목이다 — 목록을 통째로 바꾼다`,
      base: { list: [{ id, v: 1, u: 1 }] },
      before: { list: [{ id, v: 1 }] },
      after: { list: [{ id: structuredClone(id), v: 2 }] },
      want: { list: [{ id, v: 2 }] },
    }),
  ),
  {
    name: "모르는 항목이 맨 앞에 있어도 내가 맨 앞에 더한 것은 맨 앞에 선다",
    base: { list: [{ at: "s3" }, { id: "a" }] },
    before: { list: [{ id: "a" }] },
    after: { list: [{ id: "x" }, { id: "a" }] },
    want: { list: [{ id: "x" }, { at: "s3" }, { id: "a" }] },
  },
  {
    name: "둘 다 같은 항목을 더했으면 그쪽이 넣은 모르는 칸도 남는다",
    base: { list: [{ id: "a", v: 1, u: 1 }] },
    before: { list: [] },
    after: { list: [{ id: "a", v: 2 }] },
    want: { list: [{ id: "a", v: 2, u: 1 }] },
  },
  {
    name: "없던 목록이 생긴다",
    base: {},
    before: {},
    after: { list: [{ id: "a" }] },
    want: { list: [{ id: "a" }] },
  },
  {
    name: "둘 다 없던 목록을 만들었다",
    base: { list: [{ id: "z" }] },
    before: {},
    after: { list: [{ id: "a" }] },
    want: { list: [{ id: "a" }, { id: "z" }] },
  },
  {
    name: "그쪽이 목록을 비웠고 나는 하나 더했다",
    base: { list: null },
    before: { list: [{ id: "a" }] },
    after: { list: [{ id: "a" }, { id: "b" }] },
    want: { list: [{ id: "b" }] },
  },
  {
    name: "안쪽 객체의 목록도 항목마다 합친다",
    base: { o: { list: [{ id: "a", v: 1, u: 1 }, { id: "z" }] } },
    before: { o: { list: [{ id: "a", v: 1 }] } },
    after: { o: { list: [{ id: "a", v: 2 }] } },
    want: { o: { list: [{ id: "a", v: 2, u: 1 }, { id: "z" }] } },
  },
  {
    name: "목록 칸을 비우면(null) 그쪽이 더한 것까지 비운다",
    base: { list: [{ id: "a" }, { id: "z" }] },
    before: { list: [{ id: "a" }] },
    after: { list: null },
    want: { list: null },
  },
];

const TWO_DEVICE_CASES: MergeCase[] = [
  {
    name: "다른 칸을 저마다 고쳤다",
    base: { label: "가", port: 2222 },
    before: { label: "가", port: 22 },
    after: { label: "나", port: 22 },
    want: { label: "나", port: 2222 },
  },
  {
    name: "다른 칸을 저마다 고쳤다(그쪽이 나중이어도 같다)",
    base: { label: "가", port: 2222 },
    before: { label: "가", port: 22 },
    after: { label: "나", port: 22 },
    want: { label: "나", port: 2222 },
    options: THEIRS,
  },
  {
    name: "여러 칸 가운데 하나만 겹친다 — 겹친 칸만 고른다",
    base: { a: 5, b: 5, c: 1 },
    before: { a: 1, b: 1, c: 1 },
    after: { a: 1, b: 9, c: 9 },
    want: { a: 5, b: 5, c: 9 },
    options: THEIRS,
  },
  {
    name: "안쪽의 다른 칸을 저마다 고쳤다",
    base: { notes: { text: "가", agentEdit: true } },
    before: { notes: { text: "가", agentEdit: false } },
    after: { notes: { text: "나", agentEdit: false } },
    want: { notes: { text: "나", agentEdit: true } },
  },
  {
    name: "안쪽의 같은 칸을 달리 고쳤고 그쪽이 나중이다",
    base: { notes: { text: "그쪽", agentEdit: false } },
    before: { notes: { text: "가", agentEdit: false } },
    after: { notes: { text: "나", agentEdit: true } },
    want: { notes: { text: "그쪽", agentEdit: true } },
    options: THEIRS,
  },
  {
    name: "나는 안쪽을 고치고 그쪽은 통째로 비웠다 — 고친 객체가 온전히 남는다",
    base: { cmd: null },
    before: { cmd: { type: "command", command: "ls" } },
    after: { cmd: { type: "command", command: "pwd" } },
    want: { cmd: { type: "command", command: "pwd" } },
  },
  {
    name: "나는 안쪽을 고치고 그쪽은 통째로 비웠다(그쪽이 나중)",
    base: { cmd: null },
    before: { cmd: { type: "command", command: "ls" } },
    after: { cmd: { type: "command", command: "pwd" } },
    want: { cmd: null },
    options: THEIRS,
  },
  {
    name: "나는 통째로 비우고 그쪽은 안쪽을 고쳤다",
    base: { cmd: { type: "command", command: "pwd" } },
    before: { cmd: { type: "command", command: "ls" } },
    after: { cmd: null },
    want: { cmd: null },
  },
  {
    name: "둘 다 없던 객체를 만들었고 칸이 겹치지 않는다",
    base: { notes: { agentEdit: true } },
    before: {},
    after: { notes: { text: "나" } },
    want: { notes: { agentEdit: true, text: "나" } },
  },
  {
    name: "둘 다 없던 객체를 만들었고 칸이 겹친다(그쪽이 나중)",
    base: { notes: { text: "그쪽", a: 1 } },
    before: { notes: null },
    after: { notes: { text: "나", b: 2 } },
    want: { notes: { text: "그쪽", a: 1, b: 2 } },
    options: THEIRS,
  },
  {
    name: "그쪽이 칸의 종류를 바꿨고 나는 고치지 않았다",
    base: { f: { x: 1 } },
    before: { f: "글" },
    after: { f: "글" },
    want: { f: { x: 1 } },
  },
  {
    name: "그쪽은 종류를 바꾸고 나는 값을 고쳤다",
    base: { f: { x: 1 } },
    before: { f: "글" },
    after: { f: "내 글" },
    want: { f: "내 글" },
  },
  {
    name: "그쪽은 종류를 바꾸고 나는 값을 고쳤다(그쪽이 나중)",
    base: { f: { x: 1 } },
    before: { f: "글" },
    after: { f: "내 글" },
    want: { f: { x: 1 } },
    options: THEIRS,
  },
  {
    name: "그쪽은 목록을 글자로 바꾸고 나는 항목을 더했다(그쪽이 나중)",
    base: { list: "글" },
    before: { list: [{ id: "a" }] },
    after: { list: [{ id: "a" }, { id: "b" }] },
    want: { list: "글" },
    options: THEIRS,
  },
  {
    name: "그쪽이 내 것과 같은 결과를 이미 만들었다",
    base: { label: "나", tags: ["가", "나"] },
    before: { label: "가", tags: ["가"] },
    after: { label: "나", tags: ["가", "나"] },
    want: { label: "나", tags: ["가", "나"] },
  },
  {
    name: "폼을 열어 둔 사이 그쪽이 고친 칸을 되돌리지 않는다",
    base: { label: "가", port: 2222, tags: ["그쪽"], theme: "어두움" },
    before: { label: "가", port: 22, tags: [], theme: null },
    after: { label: "나", port: 22, tags: [], theme: null },
    want: { label: "나", port: 2222, tags: ["그쪽"], theme: "어두움" },
  },
  {
    name: "칸의 순서만 다른 것은 고친 것이 아니다",
    base: { o: { x: 1, y: 9 } },
    before: { o: { x: 1, y: 2 } },
    after: { o: { y: 2, x: 1 } },
    want: { o: { x: 1, y: 9 } },
  },
  {
    name: "새 칸은 있던 칸 뒤에, 고친 차례대로 붙는다",
    base: { b: 1, u: 2 },
    before: { b: 1 },
    after: { z: 1, b: 2, a: 1 },
    want: { b: 2, u: 2, z: 1, a: 1 },
  },
];

const AUTH = { together: [["authType", "secretRef"], ["cmd"]] } as const;

const TOGETHER_CASES: MergeCase[] = [
  {
    name: "하나만 고쳐도 묶음이 함께 내 것이 된다",
    base: { authType: "key", secretRef: "그쪽 키" },
    before: { authType: "password", secretRef: "옛 비밀번호" },
    after: { authType: "password", secretRef: "새 비밀번호" },
    want: { authType: "password", secretRef: "새 비밀번호" },
    options: AUTH,
  },
  {
    name: "묶지 않으면 짝이 어긋난다 — 묶음이 필요한 까닭",
    base: { authType: "key", secretRef: "그쪽 키" },
    before: { authType: "password", secretRef: "옛 비밀번호" },
    after: { authType: "password", secretRef: "새 비밀번호" },
    want: { authType: "key", secretRef: "새 비밀번호" },
  },
  {
    name: "그쪽이 나중이면 묶음이 함께 그쪽 것이다",
    base: { authType: "key", secretRef: "그쪽 키" },
    before: { authType: "password", secretRef: "옛 비밀번호" },
    after: { authType: "agent", secretRef: null },
    want: { authType: "key", secretRef: "그쪽 키" },
    options: { ...AUTH, ...THEIRS },
  },
  {
    name: "그쪽이 묶음의 다른 칸만 고쳤어도 겹친 것이다",
    base: { authType: "password", secretRef: "그쪽 비밀번호" },
    before: { authType: "password", secretRef: "옛 비밀번호" },
    after: { authType: "agent", secretRef: "옛 비밀번호" },
    want: { authType: "password", secretRef: "그쪽 비밀번호" },
    options: { ...AUTH, ...THEIRS },
  },
  {
    name: "그쪽이 묶음을 고치지 않았으면 그쪽이 나중이어도 내 것이다",
    base: { authType: "password", secretRef: "옛 비밀번호", label: "그쪽" },
    before: { authType: "password", secretRef: "옛 비밀번호", label: "가" },
    after: { authType: "agent", secretRef: null, label: "가" },
    want: { authType: "agent", secretRef: null, label: "그쪽" },
    options: { ...AUTH, ...THEIRS },
  },
  {
    name: "나는 묶음을 고치지 않았다",
    base: { authType: "key", secretRef: "그쪽 키", label: "가" },
    before: { authType: "password", secretRef: "옛 비밀번호", label: "가" },
    after: { authType: "password", secretRef: "옛 비밀번호", label: "나" },
    want: { authType: "key", secretRef: "그쪽 키", label: "나" },
    options: AUTH,
  },
  {
    name: "고친 것에 묶음의 한 칸만 있으면 있는 것만 바꾼다",
    base: { authType: "password", secretRef: "비밀번호" },
    before: { authType: "password" },
    after: { authType: "agent" },
    want: { authType: "agent", secretRef: "비밀번호" },
    options: AUTH,
  },
  {
    name: "칸 하나짜리 묶음은 내가 적은 안쪽 칸이 모두 내 것이다",
    base: { cmd: { type: "command", command: "그쪽 명령" } },
    before: { cmd: { type: "command", command: "ls" } },
    after: { cmd: { type: "snippet", snippetId: "s1" } },
    want: { cmd: { type: "snippet", command: "그쪽 명령", snippetId: "s1" } },
    options: AUTH,
  },
  {
    name: "칸 하나짜리 묶음에서 그쪽이 나중이면 통째로 그쪽 것이다",
    base: { cmd: { type: "command", command: "그쪽 명령" } },
    before: { cmd: { type: "command", command: "ls" } },
    after: { cmd: { type: "snippet", snippetId: "s1" } },
    want: { cmd: { type: "command", command: "그쪽 명령" } },
    options: { ...AUTH, ...THEIRS },
  },
  {
    name: "묶음의 객체 안에 있는 모르는 칸도 남는다",
    base: { cmd: { type: "command", command: "ls", u: 1 } },
    before: { cmd: { type: "command", command: "ls" } },
    after: { cmd: { type: "command", command: "pwd" } },
    want: { cmd: { type: "command", command: "pwd", u: 1 } },
    options: AUTH,
  },
  {
    name: "묶음에 든 목록은 통째로 내 것이고 항목의 모르는 칸은 남는다",
    base: { all: true, monitors: [{ id: 1, w: 1, u: 9 }, { id: 3 }] },
    before: { all: null, monitors: [{ id: 1, w: 1 }] },
    after: { all: null, monitors: [{ id: 1, w: 2 }, { id: 2 }] },
    want: { all: null, monitors: [{ id: 1, w: 2, u: 9 }, { id: 2 }] },
    options: { together: [["all", "monitors"]] },
  },
  {
    name: "묶음에 든 목록에 모르는 항목이 섞여 있어도 그 항목과 모르는 칸이 남는다",
    base: { drives: [{ path: "/a", ro: true, u: 1 }, { at: "s3" }], old: null },
    before: { drives: [{ path: "/a", ro: true }], old: null },
    after: { drives: [{ path: "/a", ro: false }], old: null },
    want: { drives: [{ path: "/a", ro: false, u: 1 }, { at: "s3" }], old: null },
    options: { together: [["drives", "old"]], itemKeys: { drives: "path" } },
  },
  {
    name: "묶음에 든 목록도 적어 둔 칸으로 알아본다",
    base: { drives: [{ path: "/a", u: 1 }, { path: "/z" }], old: null },
    before: { drives: [{ path: "/a" }], old: null },
    after: { drives: [{ path: "/a" }, { path: "/b" }], old: null },
    want: { drives: [{ path: "/a", u: 1 }, { path: "/b" }], old: null },
    options: { together: [["drives", "old"]], itemKeys: { drives: "path" } },
  },
  {
    name: "묶음은 맨 위 칸의 이름이다 — 안쪽의 같은 이름에는 쓰지 않는다",
    base: { o: { authType: "key", secretRef: "그쪽" } },
    before: { o: { authType: "password", secretRef: "옛것" } },
    after: { o: { authType: "password", secretRef: "새것" } },
    want: { o: { authType: "key", secretRef: "새것" } },
    options: AUTH,
  },
  {
    name: "항목을 알아볼 칸도 맨 위 목록의 이름이다 — 안쪽은 id 로 알아본다",
    base: { o: { env: [{ key: "A", value: "1" }, { key: "Z", value: "그쪽" }] } },
    before: { o: { env: [{ key: "A", value: "1" }] } },
    after: { o: { env: [{ key: "A", value: "2" }] } },
    want: { o: { env: [{ key: "A", value: "2" }] } },
    options: { itemKeys: { env: "key" } },
  },
];

const numbered = <T>(count: number, make: (index: number) => T): T[] => Array.from({ length: count }, (_, index) => make(index));

const many = (count: number, value: (index: number) => unknown, rest: object = {}): object => ({
  ...Object.fromEntries(numbered(count, (index) => [`f${index}`, value(index)])),
  ...rest,
});

/** 글자 그대로의 JSON — 이름이 __proto__ 인 칸은 소스 코드로 적으면 칸이 되지 않는다. */
const json = (text: string): object => JSON.parse(text) as object;

const STRANGE_CASES: MergeCase[] = [
  {
    name: "한글·이모지·합쳐진 이모지",
    base: { 이름: "서버 🇰🇷", u: "👨‍👩‍👧" },
    before: { 이름: "서버 🇰🇷" },
    after: { 이름: "운영 서버 🚀" },
    want: { 이름: "운영 서버 🚀", u: "👨‍👩‍👧" },
  },
  {
    name: "자모가 나뉜 글자는 합친 글자와 다르다",
    base: { label: "가" },
    before: { label: "가" },
    after: { label: "\u1100\u1161" },
    want: { label: "\u1100\u1161" },
  },
  {
    name: "짝이 없는 서로게이트와 제어 문자",
    base: { a: "\ud83d", u: "\u0000\u001b[31m\u2028" },
    before: { a: "\ud83d" },
    after: { a: "\udc00\n\r\t" },
    want: { a: "\udc00\n\r\t", u: "\u0000\u001b[31m\u2028" },
  },
  {
    name: "빈칸만 든 글자는 비운 것이 아니다",
    base: { a: null },
    before: { a: null },
    after: { a: " " },
    want: { a: " " },
  },
  {
    name: "아주 큰 수·작은 수·소수·음수",
    base: { a: 1, b: 1, c: 1, d: 1, u: 9007199254740993 },
    before: { a: 1, b: 1, c: 1, d: 1 },
    after: { a: 1.7976931348623157e308, b: 5e-324, c: 0.1 + 0.2, d: -9007199254740991 },
    want: { a: 1.7976931348623157e308, b: 5e-324, c: 0.1 + 0.2, d: -9007199254740991, u: 9007199254740993 },
  },
  {
    name: "글자 1 과 숫자 1 은 다르다",
    base: { a: 1 },
    before: { a: 1 },
    after: { a: "1" },
    want: { a: "1" },
  },
  {
    name: "0 과 false 와 null 은 저마다 다르다",
    base: { a: 0, b: false },
    before: { a: 0, b: false },
    after: { a: false, b: 0 },
    want: { a: false, b: 0 },
  },
  {
    name: "이름이 __proto__ 인 모르는 칸",
    base: json('{"a":1,"__proto__":{"admin":true}}'),
    before: { a: 1 },
    after: { a: 2 },
    want: json('{"a":2,"__proto__":{"admin":true}}'),
  },
  {
    name: "이름이 __proto__ 인 칸을 고친다",
    base: json('{"__proto__":{"x":1,"u":2}}'),
    before: json('{"__proto__":{"x":1}}'),
    after: json('{"__proto__":{"x":9}}'),
    want: json('{"__proto__":{"x":9,"u":2}}'),
  },
  {
    name: "이름이 __proto__ 인 칸이 새로 생긴다",
    base: {},
    before: {},
    after: json('{"__proto__":{"x":1}}'),
    want: json('{"__proto__":{"x":1}}'),
  },
  {
    name: "객체가 물려받은 이름과 같은 칸",
    base: { constructor: "가", toString: "나", hasOwnProperty: "다" },
    before: { constructor: "가", toString: "나" },
    after: { constructor: "가", toString: "라", valueOf: "마" },
    want: { constructor: "가", toString: "라", hasOwnProperty: "다", valueOf: "마" },
  },
  {
    name: "물려받은 이름은 없는 칸이다",
    base: { constructor: "그쪽이 넣음" },
    before: {},
    after: { a: 1 },
    want: { constructor: "그쪽이 넣음", a: 1 },
  },
  {
    name: "이름이 비었거나 점·빗금이 든 칸",
    base: { "": 1, "a.b": 1, "a/b": 1, "0": 1 },
    before: { "": 1, "a.b": 1, "a/b": 1 },
    after: { "": 2, "a.b": 3, "a/b": 4 },
    want: { "0": 1, "": 2, "a.b": 3, "a/b": 4 },
  },
  {
    name: "항목의 id 가 물려받은 이름과 같다",
    base: { list: [{ id: "__proto__", v: 1, u: 1 }, { id: "constructor", v: 1 }] },
    before: { list: [{ id: "__proto__", v: 1 }, { id: "constructor", v: 1 }] },
    after: { list: [{ id: "constructor", v: 1 }, { id: "__proto__", v: 2 }] },
    want: { list: [{ id: "constructor", v: 1 }, { id: "__proto__", v: 2, u: 1 }] },
  },
  {
    name: "목록 칸의 이름이 물려받은 이름과 같다",
    base: { constructor: [{ id: "a", v: 1, u: 1 }] },
    before: { constructor: [{ id: "a", v: 1 }] },
    after: { constructor: [{ id: "a", v: 2 }] },
    want: { constructor: [{ id: "a", v: 2, u: 1 }] },
    options: { itemKeys: { env: "key" } },
  },
  {
    name: "목록 안의 목록",
    base: { grid: [[1, 2], [3]] },
    before: { grid: [[1, 2], [3]] },
    after: { grid: [[1, 2], [4]] },
    want: { grid: [[1, 2], [4]] },
  },
  {
    name: "null 이 든 목록",
    base: { list: [null, 1] },
    before: { list: [null, 1] },
    after: { list: [null, null] },
    want: { list: [null, null] },
  },
  {
    name: "100단계 깊이",
    base: nested(100, { v: 1, u: 1 }),
    before: nested(100, { v: 1 }),
    after: nested(100, { v: 2 }),
    want: nested(100, { v: 2, u: 1 }),
  },
  {
    name: "칸 1,000개 가운데 하나를 고친다",
    base: many(1000, (index) => index, { u: "모르는 칸" }),
    before: many(1000, (index) => index),
    after: many(1000, (index) => (index === 500 ? "고침" : index)),
    want: many(1000, (index) => (index === 500 ? "고침" : index), { u: "모르는 칸" }),
  },
  {
    name: "항목 10,000개 — 나는 하나를 고치고 하나를 빼고 하나를 더하고, 그쪽은 뒤에 더했다",
    base: { list: [...numbered(10_000, (id) => ({ id, v: 0, u: id })), { id: "그쪽" }] },
    before: { list: numbered(10_000, (id) => ({ id, v: 0 })) },
    after: {
      list: [
        ...numbered(10_000, (id) => ({ id, v: id === 5000 ? 1 : 0 })).filter(({ id }) => id !== 7000),
        { id: "나" },
      ],
    },
    want: {
      list: [
        ...numbered(10_000, (id) => ({ id, v: id === 5000 ? 1 : 0, u: id })).filter(({ id }) => id !== 7000),
        { id: "나" },
        { id: "그쪽" },
      ],
    },
  },
  {
    name: "항목 10,000개를 뒤집고, 그쪽은 5,000개를 더했다",
    base: { list: numbered(15_000, (id) => ({ id })) },
    before: { list: numbered(10_000, (id) => ({ id })) },
    after: { list: numbered(10_000, (id) => ({ id })).reverse() },
    want: {
      list: [
        { id: 9999 },
        ...numbered(5000, (index) => ({ id: 10_000 + index })),
        ...numbered(9999, (id) => ({ id })).reverse(),
      ],
    },
  },
  {
    name: "아주 긴 글자",
    base: { a: "가".repeat(100_000), u: "나".repeat(100_000) },
    before: { a: "가".repeat(100_000) },
    after: { a: `${"가".repeat(99_999)}다` },
    want: { a: `${"가".repeat(99_999)}다`, u: "나".repeat(100_000) },
  },
];

export const MERGE_CASES: ReadonlyArray<{ group: string; cases: readonly MergeCase[] }> = [
  { group: "칸 하나", cases: oneFieldCases() },
  { group: "모르는 칸은 남는다", cases: UNKNOWN_CASES },
  { group: "비우기", cases: CLEAR_CASES },
  { group: "목록", cases: LIST_CASES },
  { group: "두 기기가 함께 고친다", cases: TWO_DEVICE_CASES },
  { group: "함께 바뀌는 칸", cases: TOGETHER_CASES },
  { group: "이상한 값", cases: STRANGE_CASES },
];

/** 아직 못 올린 내 수정 — 고치기 전의 원본과 고친 뒤의 원본. */
export interface PendingEdit {
  before: object;
  after: object;
}

const mine = { prefer: "mine" } as const;

/** 화면에서 view 를 보고 saved 로 저장했다. 못 올린 수정이 이미 있으면 거기에 잇는다. */
export function editPending(pending: PendingEdit | null, base: object, view: object, saved: object): PendingEdit {
  return { before: pending?.before ?? base, after: mergeJson(pending?.after ?? base, view, saved, mine) };
}

/** 여러 번에 걸쳐 고치고 받는 경우. run 이 돌려준 것이 want 여야 한다. */
export const SEQUENCES: ReadonlyArray<{ name: string; run(): unknown; want: unknown }> = [
  {
    name: "두 번 고친 뒤에 그쪽 것이 온다",
    run: () => {
      const base = { label: "가", port: 22, u: 1 };
      let edit = editPending(null, base, { label: "가", port: 22 }, { label: "나", port: 22 });
      edit = editPending(edit, base, { label: "나", port: 22 }, { label: "나", port: 2222 });
      return mergeJson({ label: "가", port: 22, u: 1, theme: "그쪽" }, edit.before, edit.after, mine);
    },
    want: { label: "나", port: 2222, u: 1, theme: "그쪽" },
  },
  {
    name: "고쳤다가 되돌리면 고친 것이 없다 — 그쪽 수정이 남는다",
    run: () => {
      const base = { label: "가" };
      let edit = editPending(null, base, { label: "가" }, { label: "나" });
      edit = editPending(edit, base, { label: "나" }, { label: "가" });
      return mergeJson({ label: "그쪽" }, edit.before, edit.after, mine);
    },
    want: { label: "그쪽" },
  },
  {
    name: "항목을 더했다가 빼면 고친 것이 없다",
    run: () => {
      const base = { list: [{ id: "a" }] };
      let edit = editPending(null, base, base, { list: [{ id: "a" }, { id: "b" }] });
      edit = editPending(edit, base, { list: [{ id: "a" }, { id: "b" }] }, { list: [{ id: "a" }] });
      return mergeJson({ list: [{ id: "a" }, { id: "z" }] }, edit.before, edit.after, mine);
    },
    want: { list: [{ id: "a" }, { id: "z" }] },
  },
  {
    name: "비웠다가 다시 채운다",
    run: () => {
      const base = { memo: "처음", u: 1 };
      let edit = editPending(null, base, { memo: "처음" }, { memo: null });
      edit = editPending(edit, base, { memo: null }, { memo: "다시" });
      return mergeJson(base, edit.before, edit.after, mine);
    },
    want: { memo: "다시", u: 1 },
  },
  {
    name: "폼을 연 뒤에 그쪽 것을 받고 저장한다",
    run: () => {
      const opened = { label: "가", port: 22 };
      const received = { label: "가", port: 2222, u: "그쪽이 더함" };
      const edit = editPending(null, received, opened, { label: "나", port: 22 });
      return mergeJson(received, edit.before, edit.after, mine);
    },
    want: { label: "나", port: 2222, u: "그쪽이 더함" },
  },
  {
    name: "폼을 연 뒤에 받고, 저장한 뒤에 또 받는다",
    run: () => {
      const edit = editPending(null, { label: "가", port: 2222 }, { label: "가", port: 22 }, { label: "나", port: 22 });
      return mergeJson({ label: "가", port: 3333, theme: "새것" }, edit.before, edit.after, mine);
    },
    want: { label: "나", port: 3333, theme: "새것" },
  },
  {
    name: "같은 답을 두 번 받는다",
    run: () => {
      const edit = editPending(null, { a: 1, b: 1 }, { a: 1 }, { a: 2 });
      const received = { a: 1, b: 9, c: 1 };
      const once = mergeJson(received, edit.before, edit.after, mine);
      return mergeJson(received, received, once, mine);
    },
    want: { a: 2, b: 9, c: 1 },
  },
  {
    name: "올린 것이 서버의 것으로 돌아온다",
    run: () => {
      const edit = editPending(null, { a: 1, u: 1 }, { a: 1 }, { a: 2 });
      return mergeJson(edit.after, edit.before, edit.after, mine);
    },
    want: { a: 2, u: 1 },
  },
  {
    name: "그쪽 앱이 떨어뜨린 칸은 되살리지 않는다",
    run: () => {
      const edit = editPending(null, { label: "가", color: "빨강" }, { label: "가" }, { label: "나" });
      return mergeJson({ label: "가" }, edit.before, edit.after, mine);
    },
    want: { label: "나" },
  },
  {
    name: "기기 셋이 저마다 다른 칸을 고치고 차례로 올린다",
    run: () => {
      const base = { a: 1, b: 1, c: 1, u: 1 };
      const edits = [
        editPending(null, base, { a: 1 }, { a: 2 }),
        editPending(null, base, { b: 1 }, { b: 2 }),
        editPending(null, base, { c: 1 }, { c: 2 }),
      ];
      return edits.reduce((server: object, edit) => mergeJson(server, edit.before, edit.after, mine), base);
    },
    want: { a: 2, b: 2, c: 2, u: 1 },
  },
  {
    name: "항목 하나를 셋이 저마다 다른 칸을 고친다",
    run: () => {
      const base = { list: [{ id: "a", x: 1, y: 1, z: 1 }] };
      const edits = [{ x: 2 }, { y: 2 }, { z: 2 }].map((change) =>
        editPending(null, base, base, { list: [{ id: "a", x: 1, y: 1, z: 1, ...change }] }),
      );
      return edits.reduce((server: object, edit) => mergeJson(server, edit.before, edit.after, mine), base);
    },
    want: { list: [{ id: "a", x: 2, y: 2, z: 2 }] },
  },
  {
    name: "오래 끊겨 있던 기기가 뒤늦게 올린다 — 겹친 칸은 나중 것, 나머지는 내 것",
    run: () => {
      const base = { label: "가", port: 22, memo: null };
      const edit = editPending(null, base, base, { label: "내 이름", port: 22, memo: "내 메모" });
      const received = { label: "그쪽 이름", port: 2222, memo: null };
      return mergeJson(received, edit.before, edit.after, { prefer: "theirs" });
    },
    want: { label: "그쪽 이름", port: 2222, memo: "내 메모" },
  },
];
