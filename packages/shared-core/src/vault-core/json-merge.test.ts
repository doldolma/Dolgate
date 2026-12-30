import { describe, expect, it } from "vitest";
import { changedKeys, mergeJson, sameJson } from "./json-merge";
import { MERGE_PROPERTIES } from "./json-merge.random.test-support";
import { MERGE_CASES, SEQUENCES } from "./json-merge.test-support";
import { RECORD_SAMPLES, SAMPLE_CHECKS } from "./record-samples.test-support";

/** 성질마다 보는 횟수. 씨앗은 늘 1부터라 결과가 흔들리지 않는다. 더 넓게 보려면 JSON_MERGE_RUNS·JSON_MERGE_SEED 를 준다. */
const RUNS = Number(process.env.JSON_MERGE_RUNS ?? 10_000);
const FIRST_SEED = Number(process.env.JSON_MERGE_SEED ?? 1);

describe.each(MERGE_CASES)("JSON 병합 — $group", ({ cases }) => {
  it.each(cases.map((item) => [item.name, item] as const))("%s", (_name, { base, before, after, want, options }) => {
    expect(JSON.stringify(mergeJson(base, before, after, { prefer: "mine", ...options }))).toBe(JSON.stringify(want));
  });
});

describe("JSON 병합 — 이어진 수정", () => {
  it.each(SEQUENCES.map((item) => [item.name, item] as const))("%s", (_name, { run, want }) => {
    expect(JSON.stringify(run())).toBe(JSON.stringify(want));
  });
});

describe.each(SAMPLE_CHECKS)("JSON 병합 — 실제 기록: $name", ({ run }) => {
  it.each(RECORD_SAMPLES.map((item) => [item.name, item] as const))("%s", (_name, { record, rules }) => {
    expect(run(record, rules)).toBeGreaterThan(0);
  });
});

describe("JSON 병합 — 무작위", () => {
  it.each(MERGE_PROPERTIES.map((item) => [item.name, item] as const))("%s", (_name, { check }) => {
    for (let seed = FIRST_SEED; seed < FIRST_SEED + RUNS; seed += 1) {
      check(seed);
    }
  }, 120_000);
});

describe("바뀐 칸 찾기", () => {
  const together = [["authType", "secretRef"]];

  it.each([
    ["고친 것이 없다", { a: 1 }, { a: 1 }, []],
    ["고친 칸만", { a: 1, b: 1 }, { a: 2, b: 1 }, ["a"]],
    ["새 칸", {}, { a: 1 }, ["a"]],
    ["비운 칸", { a: 1 }, { a: null }, ["a"]],
    ["없는 칸은 고친 것이 아니다", { a: 1, b: 1 }, { a: 1 }, []],
    ["undefined 도 없는 칸이다", { a: 1 }, { a: undefined }, []],
    ["빈 값의 모양만 바뀐 것은 고친 것이 아니다", { a: null, b: "" }, { a: [], b: {} }, []],
    ["안쪽만 고쳐도 맨 위 칸의 이름이다", { o: { x: 1 } }, { o: { x: 2 } }, ["o"]],
    ["칸의 차례는 고친 쪽의 차례다", { a: 1, b: 1 }, { b: 2, a: 2 }, ["b", "a"]],
  ])("%s", (_name, before, after, want) => {
    expect(changedKeys(before, after)).toEqual(want);
  });

  it("함께 고르는 칸은 하나가 바뀌면 모두 든다", () => {
    const before = { authType: "password", secretRef: "a", label: "가" };
    expect(changedKeys(before, { ...before, secretRef: "b" }, together)).toEqual(["authType", "secretRef"]);
    expect(changedKeys(before, { ...before, label: "나" }, together)).toEqual(["label"]);
    expect(changedKeys(before, { secretRef: "b" }, together)).toEqual(["secretRef"]);
  });
});

describe("같은 내용인가", () => {
  const empties = [undefined, null, "", [], {}, { a: null }, { a: { b: [] } }];
  const filled = [false, true, 0, 1, " ", "a", [null], ["a"], { a: 0 }, { a: false }, { a: { b: "x" } }];

  it("빈 값끼리는 모두 같다", () => {
    empties.forEach((left) => empties.forEach((right) => expect(sameJson(left, right)).toBe(true)));
  });

  it("빈 값과 든 값은 다르다", () => {
    empties.forEach((left) =>
      filled.forEach((right) => {
        expect(sameJson(left, right)).toBe(false);
        expect(sameJson(right, left)).toBe(false);
      }),
    );
  });

  it("든 값은 저마다 자기와만 같다", () => {
    filled.forEach((left, at) =>
      filled.forEach((right, other) => expect(sameJson(left, structuredClone(right))).toBe(at === other)),
    );
  });

  it.each([
    ["칸의 차례만 다르다", { a: 1, b: 2 }, { b: 2, a: 1 }, true],
    ["한쪽에만 빈 칸이 있다", { a: 1, b: null }, { a: 1 }, true],
    ["한쪽에만 든 칸이 있다", { a: 1 }, { a: 1, b: 0 }, false],
    ["목록의 차례가 다르다", [1, 2], [2, 1], false],
    ["목록의 길이가 다르다", [1], [1, null], false],
    ["목록 안의 빈 값끼리", [null, 1], [{}, 1], true],
    ["목록과 객체", ["a"], { 0: "a" }, false],
    ["글자와 숫자", "1", 1, false],
    ["물려받은 이름의 칸", { constructor: "가" }, {}, false],
  ])("%s", (_name, left, right, want) => {
    expect(sameJson(left, right)).toBe(want);
    expect(sameJson(right, left)).toBe(want);
  });
});
