// 이름 정렬의 비교.
//
// `left.localeCompare(right)` 와 같은 규칙(기본 로캘·기본 옵션)이다 — 규격상 localeCompare 는 부를 때마다
// `new Intl.Collator()` 를 만들어 비교하므로, 한 번 만든 것을 쓰면 정렬 결과는 그대로다.
//
// 따로 둔 이유는 속도다. Hermes 의 localeCompare 는 정말로 부를 때마다 collator 를 새로 만든다 — 폰(안드로이드
// 에뮬레이터, 개발 빌드)에서 이름 5,000개 정렬이 2.9초, 한 번 만든 collator 로는 0.15초였다. 호스트가 많은 팀을
// 받으면 홈 검색이 글자마다 몇 초씩 멈췄다.

let collator: Intl.Collator | null | undefined;

function sharedCollator(): Intl.Collator | null {
  if (collator === undefined) {
    // Intl 이 없는 엔진이면 localeCompare 로 돌아간다(느리지만 같은 결과).
    collator =
      typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
        ? new Intl.Collator()
        : null;
  }
  return collator;
}

/** `left.localeCompare(right)` 와 같은 결과를 한 번 만든 collator 로 낸다. */
export function compareText(left: string, right: string): number {
  const shared = sharedCollator();
  return shared ? shared.compare(left, right) : left.localeCompare(right);
}
