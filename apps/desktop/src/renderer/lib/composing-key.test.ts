import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { describe, expect, it } from 'vitest';
import { isComposingKey } from './composing-key';

describe('isComposingKey', () => {
  it.each([
    ['한글을 조합하다 누른 Enter', { key: 'Enter', isComposing: true }, true],
    ['조합을 마치며 오는 키(229)', { key: 'Process', keyCode: 229 }, true],
    ['그냥 누른 Enter', { key: 'Enter', keyCode: 13 }, false],
  ])('%s', (_name, init, expected) => {
    const event = new KeyboardEvent('keydown', init);
    expect(isComposingKey(event)).toBe(expected);
    expect(isComposingKey({ nativeEvent: event } as unknown as ReactKeyboardEvent)).toBe(expected);
  });
});
