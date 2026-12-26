import { afterEach, describe, expect, it } from 'vitest';
import { isAppShortcut, isLetterKey } from './app-shortcut';

function setPlatform(platform: 'darwin' | 'win32' | 'linux') {
  document.documentElement.dataset.platform = platform;
}

function press(key: string, init: KeyboardEventInit = {}) {
  return new KeyboardEvent('keydown', { key, code: `Key${key.toUpperCase()}`, ...init });
}

afterEach(() => {
  delete document.documentElement.dataset.platform;
});

describe('isAppShortcut', () => {
  // 맥에서 Ctrl 까지 가져가면 셸의 Ctrl+T(fzf)·vim 의 Ctrl+F 를 쓸 수 없다.
  it('맥에서는 ⌘ 만 앱 단축키다', () => {
    setPlatform('darwin');
    expect(isAppShortcut(press('f', { metaKey: true }), 'f')).toBe(true);
    expect(isAppShortcut(press('f', { ctrlKey: true }), 'f')).toBe(false);
    expect(isAppShortcut(press('f', { ctrlKey: true, metaKey: true }), 'f')).toBe(false);
  });

  it('윈도우와 리눅스에서는 Ctrl 만 앱 단축키다', () => {
    for (const platform of ['win32', 'linux'] as const) {
      setPlatform(platform);
      expect(isAppShortcut(press('f', { ctrlKey: true }), 'f')).toBe(true);
      expect(isAppShortcut(press('f', { metaKey: true }), 'f')).toBe(false);
    }
  });

  it('Alt 가 붙었거나 다른 글자면 우리 것이 아니다', () => {
    setPlatform('linux');
    expect(isAppShortcut(press('f', { ctrlKey: true, altKey: true }), 'f')).toBe(false);
    expect(isAppShortcut(press('g', { ctrlKey: true }), 'f')).toBe(false);
    expect(isAppShortcut(press('f'), 'f')).toBe(false);
  });
});

describe('isLetterKey', () => {
  it('대소문자를 가리지 않고, 한글이면 자리로 본다', () => {
    expect(isLetterKey({ key: 'F', code: 'KeyF' }, 'f')).toBe(true);
    expect(isLetterKey({ key: 'ㄹ', code: 'KeyF' }, 'f')).toBe(true);
    expect(isLetterKey({ key: 'ㄹ', code: 'KeyF' }, 'g')).toBe(false);
  });

  it('영문 글자가 왔으면 자리가 달라도 글자를 따른다', () => {
    expect(isLetterKey({ key: 'a', code: 'KeyQ' }, 'a')).toBe(true);
    expect(isLetterKey({ key: 'a', code: 'KeyQ' }, 'q')).toBe(false);
  });
});
