let collator: Intl.Collator | null | undefined;

/**
 * 이름 정렬의 비교. `left.localeCompare(right)` 와 같은 결과를 한 번 만든 collator 로 낸다. 폰의 Hermes 는 localeCompare 를 부를 때마다
 * collator 를 새로 만들어, 이름 5,000개 정렬이 2.9초 걸렸다(이것으로는 0.15초). Intl 이 없는 엔진이면 localeCompare 로 돌아간다.
 */
export function compareText(left: string, right: string): number {
  if (collator === undefined) {
    collator = typeof Intl !== "undefined" && typeof Intl.Collator === "function" ? new Intl.Collator() : null;
  }
  return collator ? collator.compare(left, right) : left.localeCompare(right);
}
