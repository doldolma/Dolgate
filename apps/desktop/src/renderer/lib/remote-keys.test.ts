import { describe, expect, it } from 'vitest';
import {
  keysymForCharacter,
  keysymForKeyName,
  scancodeFor,
  shiftedCharacterFor,
  shortcutCharacterFor,
  usCharacterFor,
  usKeystrokeFor,
} from '@shared';

describe('원격 화면 키 표', () => {
  it('스캔코드는 확장 키를 0xE0xx 로 적는다', () => {
    expect(scancodeFor('KeyA')).toBe(0x1e);
    expect(scancodeFor('ControlRight')).toBe(0xe01d);
    expect(scancodeFor('ArrowUp')).toBe(0xe048);
    expect(scancodeFor('SomethingUnknown')).toBeNull();
  });

  // 0xE045 로 보내면 원격 윈도우가 모르는 키라 NumLock 이 안 먹었다.
  it('NumLock 은 확장 키가 아니다', () => {
    expect(scancodeFor('NumLock')).toBe(0x45);
  });

  it('기능 키와 조합 키는 X11 keysym 으로 옮긴다', () => {
    expect(keysymForKeyName('Enter')).toBe(0xff0d);
    expect(keysymForKeyName('ShiftRight')).toBe(0xffe2);
    expect(keysymForKeyName('MetaLeft')).toBe(0xffeb);
    expect(keysymForKeyName('KeyA')).toBeNull();
  });
});

describe('글자의 keysym', () => {
  it('Latin-1 은 그대로, 그 밖은 0x01000000 을 더한다', () => {
    expect(keysymForCharacter('a')).toBe(0x61);
    expect(keysymForCharacter('~')).toBe(0x7e);
    expect(keysymForCharacter('ÿ')).toBe(0xff);
    expect(keysymForCharacter('한')).toBe(0x01000000 + 0xd55c);
    expect(keysymForCharacter('€')).toBe(0x01000000 + 0x20ac);
  });

  // 폰 VNC 에서 이모지와 줄바꿈·탭이 빠졌다.
  it('이모지는 한 글자로, 줄바꿈과 탭은 그 키로 보낸다', () => {
    expect(keysymForCharacter('😀')).toBe(0x01000000 + 0x1f600);
    expect(keysymForCharacter('\n')).toBe(0xff0d);
    expect(keysymForCharacter('\t')).toBe(0xff09);
  });

  it('그 밖의 제어 문자는 보내지 않는다', () => {
    expect(keysymForCharacter('\u0007')).toBeNull();
    expect(keysymForCharacter('\u007f')).toBeNull();
    expect(keysymForCharacter('')).toBeNull();
  });
});

describe('미국 자판', () => {
  it('글자를 내는 키를 안다', () => {
    expect(usKeystrokeFor('a')).toEqual({ scancode: 0x1e, shift: false });
    expect(usKeystrokeFor('A')).toEqual({ scancode: 0x1e, shift: true });
    expect(usKeystrokeFor('?')).toEqual({ scancode: 0x35, shift: true });
    expect(usKeystrokeFor(' ')).toEqual({ scancode: 0x39, shift: false });
    expect(usKeystrokeFor('한')).toBeNull();
  });

  it('자리에서 글자를, 글자에서 Shift 를 누른 글자를 안다', () => {
    expect(usCharacterFor('KeyC')).toBe('c');
    expect(usCharacterFor('Slash')).toBe('/');
    expect(usCharacterFor('ArrowUp')).toBeNull();
    expect(shiftedCharacterFor('z')).toBe('Z');
    expect(shiftedCharacterFor('1')).toBe('!');
    expect(shiftedCharacterFor('Z')).toBe('Z');
    expect(shiftedCharacterFor('한')).toBe('한');
  });
});

// 한글 상태에서 누른 Ctrl+ㅊ 은 Ctrl+C 다.
describe('단축키로 친 글자의 키', () => {
  it('한글은 그 자리의 영문 키다', () => {
    expect(shortcutCharacterFor('ㅊ')).toBe('c');
    expect(shortcutCharacterFor('ㅍ')).toBe('v');
    expect(shortcutCharacterFor('ㄲ')).toBe('R');
  });

  it('조합된 글자로 오면 마지막에 친 키다', () => {
    expect(shortcutCharacterFor('차')).toBe('k');
    expect(shortcutCharacterFor('ㄳ')).toBe('t');
  });

  it('그 밖의 글자는 그대로다', () => {
    expect(shortcutCharacterFor('c')).toBe('c');
    expect(shortcutCharacterFor('1')).toBe('1');
    expect(shortcutCharacterFor('😀')).toBe('😀');
  });
});
