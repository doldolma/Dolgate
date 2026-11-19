import { compareText } from '../src/lib/text-compare';

// 이름 정렬의 비교는 localeCompare 와 같은 결과여야 한다 — 바꾼 것은 속도뿐이다(Hermes 의
// localeCompare 는 부를 때마다 collator 를 만들어 이름 5,000개 정렬이 폰에서 3초 걸렸다).

const NAMES = [
  'b',
  'B',
  'a',
  'A',
  'a10',
  'a2',
  'a 2',
  'a-2',
  'a_2',
  '가나',
  '가',
  '나',
  '한글 서버',
  'Zeta',
  'zeta',
  'éclair',
  'eclair',
  'Eclair',
  'ä',
  'Å',
  '10',
  '9',
  '01',
  '',
  ' ',
  'web-01',
  'web-1',
  'Web-01',
  'ｗｅｂ',
];

function byLocaleCompare(left: string, right: string): number {
  return left.localeCompare(right);
}

describe('compareText', () => {
  it('정렬 결과가 localeCompare 와 같다', () => {
    expect([...NAMES].sort(compareText)).toEqual(
      [...NAMES].sort(byLocaleCompare),
    );
  });

  it('어느 둘이든 비교의 부호가 localeCompare 와 같다', () => {
    for (const left of NAMES) {
      for (const right of NAMES) {
        expect([left, right, Math.sign(compareText(left, right))]).toEqual([
          left,
          right,
          Math.sign(left.localeCompare(right)),
        ]);
      }
    }
  });

  it('Intl 이 없는 엔진이면 localeCompare 로 같은 결과를 낸다', () => {
    const intl = Intl as { Collator?: typeof Intl.Collator };
    const original = intl.Collator;
    try {
      intl.Collator = undefined;
      jest.isolateModules(() => {
        const isolated = jest.requireActual<
          typeof import('../src/lib/text-compare')
        >('../src/lib/text-compare');
        expect([...NAMES].sort(isolated.compareText)).toEqual(
          [...NAMES].sort(byLocaleCompare),
        );
      });
    } finally {
      intl.Collator = original;
    }
  });
});
