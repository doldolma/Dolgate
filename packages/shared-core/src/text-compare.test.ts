import { afterEach, describe, expect, it, vi } from "vitest";
import { compareText } from "./text-compare";

// localeCompare 와 같은 결과여야 한다 — 다른 것은 속도뿐이다.
const NAMES = ["b", "B", "a", "A", "a10", "a2", "a 2", "a-2", "a_2", "가나", "가", "나", "한글 서버", "Zeta", "éclair", "eclair", "ä", "Å", "10", "9", "01", "", " ", "web-01", "Web-01", "ｗｅｂ"];
const expected = [...NAMES].sort((left, right) => left.localeCompare(right));

describe("compareText", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("어느 둘이든 localeCompare 와 같은 쪽이 앞이다", () => {
    expect([...NAMES].sort(compareText)).toEqual(expected);
    for (const left of NAMES) {
      for (const right of NAMES) {
        expect([left, right, Math.sign(compareText(left, right))]).toEqual([left, right, Math.sign(left.localeCompare(right))]);
      }
    }
  });

  it("Intl 이 없는 엔진에서도 같다", async () => {
    vi.resetModules();
    vi.stubGlobal("Intl", undefined);
    const isolated = await import("./text-compare");
    expect([...NAMES].sort(isolated.compareText)).toEqual(expected);
  });
});
