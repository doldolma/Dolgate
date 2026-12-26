/**
 * 원격 화면(RDP·VNC)으로 보낼 키를 정하는 표와 규칙. 데스크톱과 폰이 같이 쓴다.
 *
 * 규칙은 하나다.
 *
 * - 그냥 치면 **글자**를 보낸다. 친 사람이 본 글자가 그대로 들어간다.
 * - Ctrl·Alt·Cmd(윈도우 키)와 같이 누르면 **키**를 보낸다. 단축키는 글자가 아니라 키의 자리로 정해진다 — 한글 상태에서
 *   누른 Ctrl+ㅊ 은 Ctrl+C 이고, 맥의 Option+F 는 ƒ 가 아니라 Alt+F 다.
 *
 * 데스크톱의 RDP 만은 늘 키를 보낸다. 원격 윈도우가 자기 한/영 상태로 조합하는 편이 맞기 때문이다.
 */

import { convertHangulToQwerty } from './hangul-keys';

/**
 * KeyboardEvent.code → Windows 스캔코드(PS/2 set 1).
 *
 * 값은 MDN 의 KeyboardEvent.code 표에서 오고, IronRDP 웹 클라이언트(Apache-2.0)의 같은 매핑을 뒤집어 만든 것이다.
 * 0xE000 비트가 서 있으면 확장 키다(E0 접두사).
 */
const SCANCODE_BY_CODE: Readonly<Record<string, number>> = {
  Escape: 0x0001,
  Digit1: 0x0002,
  Digit2: 0x0003,
  Digit3: 0x0004,
  Digit4: 0x0005,
  Digit5: 0x0006,
  Digit6: 0x0007,
  Digit7: 0x0008,
  Digit8: 0x0009,
  Digit9: 0x000A,
  Digit0: 0x000B,
  Minus: 0x000C,
  Equal: 0x000D,
  Backspace: 0x000E,
  Tab: 0x000F,
  KeyQ: 0x0010,
  KeyW: 0x0011,
  KeyE: 0x0012,
  KeyR: 0x0013,
  KeyT: 0x0014,
  KeyY: 0x0015,
  KeyU: 0x0016,
  KeyI: 0x0017,
  KeyO: 0x0018,
  KeyP: 0x0019,
  BracketLeft: 0x001A,
  BracketRight: 0x001B,
  Enter: 0x001C,
  ControlLeft: 0x001D,
  KeyA: 0x001E,
  KeyS: 0x001F,
  KeyD: 0x0020,
  KeyF: 0x0021,
  KeyG: 0x0022,
  KeyH: 0x0023,
  KeyJ: 0x0024,
  KeyK: 0x0025,
  KeyL: 0x0026,
  Semicolon: 0x0027,
  Quote: 0x0028,
  Backquote: 0x0029,
  ShiftLeft: 0x002A,
  Backslash: 0x002B,
  KeyZ: 0x002C,
  KeyX: 0x002D,
  KeyC: 0x002E,
  KeyV: 0x002F,
  KeyB: 0x0030,
  KeyN: 0x0031,
  KeyM: 0x0032,
  Comma: 0x0033,
  Period: 0x0034,
  Slash: 0x0035,
  ShiftRight: 0x0036,
  NumpadMultiply: 0x0037,
  AltLeft: 0x0038,
  Space: 0x0039,
  CapsLock: 0x003A,
  F1: 0x003B,
  F2: 0x003C,
  F3: 0x003D,
  F4: 0x003E,
  F5: 0x003F,
  F6: 0x0040,
  F7: 0x0041,
  F8: 0x0042,
  F9: 0x0043,
  F10: 0x0044,
  // 확장 비트를 붙이면(0xE045) 원격이 모르는 키가 되어 NumLock 이 안 먹는다.
  NumLock: 0x0045,
  ScrollLock: 0x0046,
  Numpad7: 0x0047,
  Numpad8: 0x0048,
  Numpad9: 0x0049,
  NumpadSubtract: 0x004A,
  Numpad4: 0x004B,
  Numpad5: 0x004C,
  Numpad6: 0x004D,
  NumpadAdd: 0x004E,
  Numpad1: 0x004F,
  Numpad2: 0x0050,
  Numpad3: 0x0051,
  Numpad0: 0x0052,
  NumpadDecimal: 0x0053,
  IntlBackslash: 0x0056,
  F11: 0x0057,
  F12: 0x0058,
  NumpadEqual: 0x0059,
  F13: 0x0064,
  F14: 0x0065,
  F15: 0x0066,
  F16: 0x0067,
  F17: 0x0068,
  F18: 0x0069,
  F19: 0x006A,
  F20: 0x006B,
  F21: 0x006C,
  F22: 0x006D,
  F23: 0x006E,
  KanaMode: 0x0070,
  Lang2: 0x0071,
  Lang1: 0x0072,
  IntlRo: 0x0073,
  F24: 0x0076,
  Lang4: 0x0077,
  Lang3: 0x0078,
  Convert: 0x0079,
  NonConvert: 0x007B,
  IntlYen: 0x007D,
  NumpadComma: 0x007E,
  Undo: 0xE008,
  Paste: 0xE00A,
  MediaTrackPrevious: 0xE010,
  Cut: 0xE017,
  Copy: 0xE018,
  MediaTrackNext: 0xE019,
  NumpadEnter: 0xE01C,
  ControlRight: 0xE01D,
  AudioVolumeMute: 0xE020,
  LaunchApp2: 0xE021,
  MediaPlayPause: 0xE022,
  MediaStop: 0xE024,
  Eject: 0xE02C,
  AudioVolumeDown: 0xE02E,
  AudioVolumeUp: 0xE030,
  BrowserHome: 0xE032,
  NumpadDivide: 0xE035,
  PrintScreen: 0xE037,
  AltRight: 0xE038,
  Help: 0xE03B,
  Pause: 0xE046,
  Home: 0xE047,
  ArrowUp: 0xE048,
  PageUp: 0xE049,
  ArrowLeft: 0xE04B,
  ArrowRight: 0xE04D,
  End: 0xE04F,
  ArrowDown: 0xE050,
  PageDown: 0xE051,
  Insert: 0xE052,
  Delete: 0xE053,
  MetaLeft: 0xE05B,
  MetaRight: 0xE05C,
  ContextMenu: 0xE05D,
  Power: 0xE05E,
  Sleep: 0xE05F,
  WakeUp: 0xE063,
  BrowserSearch: 0xE065,
  BrowserFavorites: 0xE066,
  BrowserRefresh: 0xE067,
  BrowserStop: 0xE068,
  BrowserForward: 0xE069,
  BrowserBack: 0xE06A,
  LaunchApp1: 0xE06B,
  LaunchMail: 0xE06C,
  MediaSelect: 0xE06D,
};

/** 그 자리 키의 스캔코드. 모르는 키면 null. */
export function scancodeFor(code: string): number | null {
  return SCANCODE_BY_CODE[code] ?? null;
}

/**
 * 글자를 만들지 않는 키의 X11 keysym(VNC 가 쓰는 번호). 이름은 KeyboardEvent 의 code·key 다.
 *
 * 값은 X11 `keysymdef.h` 에서 온다.
 */
const KEYSYM_BY_NAME: Readonly<Record<string, number>> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  NumpadEnter: 0xff8d,
  Escape: 0xff1b,
  Delete: 0xffff,
  Insert: 0xff63,
  Home: 0xff50,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
  // 조합 키. 좌우를 구분해야 원격의 좌우 구분 단축키가 맞는다.
  ShiftLeft: 0xffe1,
  ShiftRight: 0xffe2,
  ControlLeft: 0xffe3,
  ControlRight: 0xffe4,
  AltLeft: 0xffe9,
  // macOS 의 Option(오른쪽)은 AltGr 자리로 간다 — 리눅스 원격에서 그렇게 해석되는 것이 자연스럽다.
  AltRight: 0xfe03,
  // 윈도우 키(맥은 Cmd)는 Meta 가 아니라 Super 를 낸다. 리눅스 데스크톱의 단축키도 Super 에 걸려 있다.
  MetaLeft: 0xffeb,
  MetaRight: 0xffec,
  CapsLock: 0xffe5,
  NumLock: 0xff7f,
  ScrollLock: 0xff14,
  PrintScreen: 0xff61,
  Pause: 0xff13,
  ContextMenu: 0xff67,
};

/** 그 이름의 키가 내는 keysym. 글자를 만드는 키이거나 모르는 키면 null. */
export function keysymForKeyName(name: string): number | null {
  return KEYSYM_BY_NAME[name] ?? null;
}

/** 글자를 넣는 keysym. 줄바꿈과 탭은 그 키로 옮긴다. 넣을 수 없는 제어 문자면 null. */
export function keysymForCharacter(character: string): number | null {
  if (character === '\n' || character === '\r') {
    return KEYSYM_BY_NAME.Enter;
  }
  if (character === '\t') {
    return KEYSYM_BY_NAME.Tab;
  }
  const codePoint = character.codePointAt(0);
  if (codePoint === undefined || codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) {
    return null;
  }
  // Latin-1 은 코드포인트가 곧 keysym 이다. 그 밖(한글·이모지)은 0x01000000 을 더한다.
  return codePoint <= 0xff ? codePoint : 0x01000000 + codePoint;
}

/** 미국 자판에서 그 자리 키가 내는 글자. [그냥, Shift]. */
const US_CHARACTERS_BY_CODE: Readonly<Record<string, readonly [string, string]>> = {
  ...Object.fromEntries(
    [...'abcdefghijklmnopqrstuvwxyz'].map(
      letter => [`Key${letter.toUpperCase()}`, [letter, letter.toUpperCase()]] as const,
    ),
  ),
  Digit1: ['1', '!'],
  Digit2: ['2', '@'],
  Digit3: ['3', '#'],
  Digit4: ['4', '$'],
  Digit5: ['5', '%'],
  Digit6: ['6', '^'],
  Digit7: ['7', '&'],
  Digit8: ['8', '*'],
  Digit9: ['9', '('],
  Digit0: ['0', ')'],
  Minus: ['-', '_'],
  Equal: ['=', '+'],
  BracketLeft: ['[', '{'],
  BracketRight: [']', '}'],
  Backslash: ['\\', '|'],
  Semicolon: [';', ':'],
  Quote: ["'", '"'],
  Backquote: ['`', '~'],
  Comma: [',', '<'],
  Period: ['.', '>'],
  Slash: ['/', '?'],
  Space: [' ', ' '],
};

/** 미국 자판에서 그 글자를 내는 키. */
export interface UsKeystroke {
  scancode: number;
  /** Shift 를 눌러야 그 글자가 나오는지. */
  shift: boolean;
}

const US_KEYSTROKES: ReadonlyMap<string, UsKeystroke> = new Map<string, UsKeystroke>(
  Object.entries(US_CHARACTERS_BY_CODE).flatMap(([code, [plain, shifted]]) => {
    const scancode = SCANCODE_BY_CODE[code];
    // 스페이스는 둘이 같다. 뒤에 넣은 것(Shift 없는 쪽)이 남아야 한다.
    return [
      [shifted, { scancode, shift: true }],
      [plain, { scancode, shift: false }],
    ] as const;
  }),
);

const US_SHIFTED: ReadonlyMap<string, string> = new Map(Object.values(US_CHARACTERS_BY_CODE));

/** 미국 자판에서 그 글자를 내는 키. 자판에 없는 글자(한글 등)면 null. */
export function usKeystrokeFor(character: string): UsKeystroke | null {
  return US_KEYSTROKES.get(character) ?? null;
}

/** 미국 자판에서 그 자리 키가 내는 글자. 글자 키가 아니면 null. */
export function usCharacterFor(code: string): string | null {
  return US_CHARACTERS_BY_CODE[code]?.[0] ?? null;
}

/** 같은 키를 Shift 를 누르고 쳤을 때의 글자(a → A, 1 → !). 미국 자판에 없는 글자는 그대로다. */
export function shiftedCharacterFor(character: string): string {
  return US_SHIFTED.get(character) ?? character;
}

/**
 * 조합 키와 같이 친 글자가 가리키는 키의 글자. 한글이면 그 자리의 영문 글자다(ㅊ → c). 모르는 글자는 그대로다.
 *
 * 이미 조합된 글자(차)로 오면 마지막에 친 키(ㅏ → k)가 방금 누른 키다.
 */
export function shortcutCharacterFor(character: string): string {
  return [...convertHangulToQwerty(character)].pop() ?? character;
}
