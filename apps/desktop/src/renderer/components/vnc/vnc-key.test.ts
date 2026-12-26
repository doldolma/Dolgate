import { afterEach, describe, expect, it } from 'vitest';
import { vncKeyFor, vncKeyForCharacter } from './vnc-key';

afterEach(() => {
  delete document.documentElement.dataset.platform;
});

const onMac = () => {
  document.documentElement.dataset.platform = 'darwin';
};

/** 그 키로 나갈 keysym. */
function keysym(
  key: string,
  code: string,
  init: KeyboardEventInit = {},
  altGraph = false,
): number | null {
  return vncKeyFor(new KeyboardEvent('keydown', { key, code, ...init }), altGraph)?.keysym ?? null;
}

const char = (character: string) => character.codePointAt(0)!;
const unicode = (character: string) => 0x01000000 + char(character);

describe('그냥 친 키', () => {
  it('나온 글자를 그대로 보낸다', () => {
    expect(keysym('a', 'KeyA')).toBe(char('a'));
    expect(keysym('A', 'KeyA', { shiftKey: true })).toBe(char('A'));
    // 자판이 다르면 같은 자리에서 다른 글자가 나온다. 자리를 보면 이걸 틀린다.
    expect(keysym('@', 'Digit2', { shiftKey: true })).toBe(char('@'));
    expect(keysym('é', 'Digit2')).toBe(0xe9);
  });

  it('기능 키와 조합 키는 좌우까지 가려 보낸다', () => {
    expect(keysym('Enter', 'Enter')).toBe(0xff0d);
    expect(keysym('Enter', 'NumpadEnter')).toBe(0xff8d);
    expect(keysym('ArrowUp', 'ArrowUp')).toBe(0xff52);
    expect(keysym('Shift', 'ShiftLeft', { shiftKey: true })).toBe(0xffe1);
    expect(keysym('Shift', 'ShiftRight', { shiftKey: true })).toBe(0xffe2);
    // 맥의 오른쪽 Option 은 AltGr 자리로 보낸다.
    expect(keysym('Alt', 'AltRight', { altKey: true })).toBe(0xfe03);
  });

  it('스캔코드를 함께 싣는다', () => {
    expect(vncKeyFor(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA' }), false)).toEqual({
      kind: 'key',
      keysym: char('a'),
      keycode: 0x1e,
    });
  });

  // 우리가 모르는 키를 글자로 오해해 보내면 원격에 엉뚱한 문자가 찍힌다.
  it('이름이 여러 글자인 모르는 키는 보내지 않는다', () => {
    expect(keysym('Unidentified', 'KeyQ')).toBeNull();
    expect(keysym('AudioVolumeUp', 'AudioVolumeUp')).toBeNull();
    expect(keysym('', '')).toBeNull();
  });
});

describe('입력기가 쓰는 키', () => {
  // 여기서도 보내면 같은 글자가 두 번 들어간다. 글자는 입력기가 따로 준다.
  it('조합하는 글자는 보내지 않는다', () => {
    expect(keysym('ㅎ', 'KeyG', { isComposing: true })).toBeNull();
    expect(keysym('Process', 'KeyG', { keyCode: 229 } as KeyboardEventInit)).toBeNull();
    expect(keysym('Enter', 'Enter', { isComposing: true })).toBeNull();
  });

  it('조합하는 중에 누른 조합 키와 단축키는 보낸다', () => {
    expect(keysym('Shift', 'ShiftLeft', { isComposing: true, shiftKey: true })).toBe(0xffe1);
    expect(keysym('ㅊ', 'KeyC', { isComposing: true, ctrlKey: true })).toBe(char('c'));
  });

  // 한글을 치다 말고 Ctrl+C 를 누르면 윈도우는 Process 로 한 번, C 로 한 번 준다. 둘 다 보내면 붙여넣기가 두 번 된다.
  it('입력기가 먼저 받아 간 키는 단축키라도 보내지 않는다', () => {
    expect(keysym('Process', 'KeyC', { ctrlKey: true })).toBeNull();
    expect(keysym('Process', 'ControlLeft', { ctrlKey: true })).toBeNull();
  });

  // 원격에도 보내면 양쪽 입력기가 같이 바뀌어 한글이 두 번 조합된다.
  it('한/영·한자 키는 이 컴퓨터가 쓴다', () => {
    expect(keysym('HangulMode', 'Lang1')).toBeNull();
    expect(keysym('HangulMode', 'AltRight')).toBeNull();
    expect(keysym('HanjaMode', 'ControlRight')).toBeNull();
  });
});

describe('조합 키와 같이 누른 키', () => {
  // 한글 상태에서 누른 Ctrl+C 가 Ctrl+ㅊ 으로 갔다.
  it('한글이면 그 자리의 영문 키다', () => {
    expect(keysym('ㅊ', 'KeyC', { ctrlKey: true })).toBe(char('c'));
    expect(keysym('ㅊ', 'KeyC', { ctrlKey: true, shiftKey: true })).toBe(char('C'));
    expect(keysym('ㅍ', 'KeyV', { metaKey: true })).toBe(char('v'));
  });

  // 맥은 Option 과 함께 누르면 다른 글자를 준다. 원격에서는 Alt+F 여야 한다.
  it('맥의 왼쪽 Option 조합은 Alt 조합이다', () => {
    onMac();
    expect(keysym('ƒ', 'KeyF', { altKey: true })).toBe(char('f'));
    expect(keysym('Dead', 'KeyE', { altKey: true })).toBe(char('e'));
    expect(keysym('Ï', 'KeyF', { altKey: true, shiftKey: true })).toBe(char('F'));
    expect(keysym('¡', 'Digit1', { altKey: true })).toBe(char('1'));
  });

  it('오른쪽 Option(AltGr)으로 친 글자는 그 글자다', () => {
    onMac();
    expect(keysym('ƒ', 'KeyF', { altKey: true }, true)).toBe(unicode('ƒ'));
    expect(keysym('@', 'KeyQ', { ctrlKey: true, altKey: true }, true)).toBe(char('@'));
  });

  // 맥은 Cmd 와 함께 누르면 Shift 를 뺀 글자를 준다. 그대로 보내면 서버가 Shift 를 떼고 넣는다.
  it('Shift 를 살린다', () => {
    onMac();
    expect(keysym('z', 'KeyZ', { metaKey: true, shiftKey: true })).toBe(char('Z'));
    expect(keysym('1', 'Digit1', { ctrlKey: true, shiftKey: true })).toBe(char('!'));
    expect(keysym('!', 'Digit1', { ctrlKey: true, shiftKey: true })).toBe(char('!'));
  });

  it('CapsLock 은 단축키를 바꾸지 않는다', () => {
    expect(keysym('C', 'KeyC', { ctrlKey: true })).toBe(char('c'));
  });

  it('영문 글자가 왔으면 자판이 달라도 그 글자다', () => {
    expect(keysym('a', 'KeyQ', { ctrlKey: true })).toBe(char('a'));
    expect(keysym('1', 'Digit1', { ctrlKey: true, shiftKey: true })).toBe(char('1'));
  });

  it('기능 키는 그대로다', () => {
    expect(keysym('Enter', 'Enter', { ctrlKey: true })).toBe(0xff0d);
    expect(keysym('ArrowLeft', 'ArrowLeft', { altKey: true })).toBe(0xff51);
  });
});

describe('vncKeyForCharacter', () => {
  // 스캔코드를 실으면 그쪽을 앞세우는 서버가 자기 자판의 글자로 바꾼다.
  it('글자만 싣고 스캔코드는 싣지 않는다', () => {
    expect(vncKeyForCharacter('한')).toEqual({ kind: 'key', keysym: unicode('한'), keycode: 0 });
    expect(vncKeyForCharacter('\u0007')).toBeNull();
  });
});
