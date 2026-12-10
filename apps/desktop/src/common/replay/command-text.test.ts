import { describe, expect, it } from 'vitest';
import { splitPastedCommands } from './command-text';

describe('splitPastedCommands', () => {
  it('명령 수와 줄 수가 같으면 줄마다 나누고 양끝 공백을 뗀다', () => {
    expect(splitPastedCommands('echo one\n  echo two \necho three', 3)).toEqual([
      'echo one',
      'echo two',
      'echo three',
    ]);
  });

  it('수가 다르면 어느 줄이 어느 명령인지 모르므로 나누지 않는다', () => {
    expect(splitPastedCommands('for i in 1; do\necho $i\ndone', 1)).toBeNull();
    expect(splitPastedCommands('echo one\necho two', 3)).toBeNull();
  });

  it('빈 줄이 있으면 나누지 않는다 — 빈 명령을 붙이지 않는다', () => {
    expect(splitPastedCommands('echo one\n \necho three', 3)).toBeNull();
  });
});
