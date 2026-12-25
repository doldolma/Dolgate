import { describe, expect, it } from 'vitest';
import { changedHunks, diffLines } from './line-diff';

const show = (lines: Array<{ mark: string; text: string }>) => lines.map((line) => line.mark + line.text);

describe('줄 비교', () => {
  it('더한 줄과 뺀 줄을 순서대로 가른다', () => {
    expect(show(diffLines('a\nb\nc', 'a\nx\nc\nd'))).toEqual([' a', '-b', '+x', ' c', '+d']);
    expect(show(diffLines('', 'a\n\nb'))).toEqual(['+a', '+', '+b']);
    expect(show(diffLines('a', ''))).toEqual(['-a']);
    // 앞뒤의 같은 줄이 겹쳐도 한 번씩만 센다.
    expect(show(diffLines('a\nb\na', 'a\nb\na\nb\na'))).toEqual([' a', ' b', ' a', '+b', '+a']);
    expect(show(diffLines('a\na\na', 'a'))).toEqual([' a', '-a', '-a']);
  });

  it('바뀐 줄과 그 앞뒤 한 줄만 덩어리로 모은다', () => {
    const before = ['1', '2', '3', '4', '5', '6', '7', '8'].join('\n');
    const after = ['1', 'X', '3', '4', '5', '6', '7', '8', '9'].join('\n');
    expect(changedHunks(diffLines(before, after)).map(show)).toEqual([
      [' 1', '-2', '+X', ' 3'],
      [' 8', '+9'],
    ]);
    // 한 줄만 사이에 두면 한 덩어리다.
    expect(changedHunks(diffLines('a\nb\nc', 'x\nb\ny')).map(show)).toEqual([['-a', '+x', ' b', '-c', '+y']]);
    expect(changedHunks(diffLines('a', 'a'))).toEqual([]);
  });
});
