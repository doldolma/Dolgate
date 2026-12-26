/**
 * 브라우저 키 이벤트 → 원격(VNC)으로 보낼 키.
 *
 * **RDP 와 다른 지점이다.** RDP 는 키의 자리만 보내고 원격이 자기 자판으로 해석한다. VNC 는 그 키가 낸 글자(keysym)를
 * 보내므로 무엇을 친 것인지 우리가 정해야 한다. 규칙은 shared-core 의 remote-keys.ts 에 있다 — 그냥 치면 글자, Ctrl·Alt·
 * Cmd 와 같이 누르면 키다.
 *
 * 한글처럼 조합하는 글자는 여기로 오지 않는다. 입력기가 따로 준다(useVncTextInput.ts).
 */

import {
  keysymForCharacter,
  keysymForKeyName,
  scancodeFor,
  shiftedCharacterFor,
  usCharacterFor,
} from '@shared';
import { isMac, type KeyPress } from '../../lib/app-shortcut';

export interface VncKey {
  kind: 'key';
  keysym: number;
  /** 스캔코드. 서버가 쓰는지는 코어가 안다. 0 이면 keysym 만 나간다. */
  keycode: number;
}

export const LEFT_CONTROL: VncKey = { kind: 'key', keysym: 0xffe3, keycode: 0x1d };
export const BACKSPACE: VncKey = { kind: 'key', keysym: 0xff08, keycode: 0x0e };

const MODIFIER_KEYS = ['Shift', 'Control', 'Alt', 'AltGraph', 'Meta'];

/** 글자 하나를 넣는 키. 스캔코드는 싣지 않는다 — 실으면 그쪽을 앞세우는 서버가 자기 자판의 다른 글자로 바꾼다. */
export function vncKeyForCharacter(character: string): VncKey | null {
  const keysym = keysymForCharacter(character);
  return keysym === null ? null : { kind: 'key', keysym, keycode: 0 };
}

/**
 * 이 키 이벤트로 보낼 키. 보내지 않을 것이면 null.
 *
 * `altGraph` 는 오른쪽 Alt(맥은 오른쪽 Option)를 누르고 있는지다. 그때 나오는 글자는 단축키가 아니라 친 글자다.
 */
export function vncKeyFor(
  event: KeyPress & { keyCode?: number; isComposing?: boolean },
  altGraph: boolean,
): VncKey | null {
  // 한/영·한자 키는 이 컴퓨터의 입력기가 쓴다. 원격에도 보내면 양쪽 입력기가 같이 바뀐다.
  // Process 는 입력기가 먼저 받아 간 키다(윈도우·리눅스). 입력기가 쓰지 않는 키였으면 바로 뒤에 진짜 이름으로 다시 온다.
  if (['HangulMode', 'HanjaMode', 'Process'].includes(event.key)) {
    return null;
  }
  const shortcut = event.metaKey || (!altGraph && (event.ctrlKey || event.altKey));
  // 입력기가 가져간 키다. 글자는 입력기가 따로 준다. 조합 키와 단축키는 입력기가 쓰지 않으므로 그대로 보낸다.
  if (
    (event.isComposing || event.keyCode === 229) &&
    !shortcut &&
    !MODIFIER_KEYS.includes(event.key)
  ) {
    return null;
  }
  const keysym =
    keysymForKeyName(event.code) ??
    keysymForKeyName(event.key) ??
    characterKeysym(event, shortcut);
  return keysym === null
    ? null
    : { kind: 'key', keysym, keycode: scancodeFor(event.code) ?? 0 };
}

function characterKeysym(event: KeyPress, shortcut: boolean): number | null {
  const character = (shortcut ? shortcutCharacter(event) : null) ?? event.key;
  // 이름이 여러 글자면("Unidentified", "Dead") 우리가 모르는 키다. 글자로 보내면 엉뚱한 글자가 찍힌다.
  return [...character].length === 1 ? keysymForCharacter(character) : null;
}

/** 조합 키와 같이 누른 키의 글자. 글자 키가 아니면 null. */
function shortcutCharacter(event: KeyPress): string | null {
  const inPlace = usCharacterFor(event.code);
  // 영문 글자가 왔으면 그것을 믿는다. 자판이 다르면(AZERTY) 자리와 글자가 다르다. 한글과, 맥이 Option 과 함께 주는 글자(ƒ)는
  // 자리로 정한다.
  const typed = /^[ -~]$/.test(event.key) && !(isMac() && event.altKey);
  const character = typed ? event.key : inPlace;
  if (character === null) {
    return null;
  }
  if (/^[a-z]$/i.test(character)) {
    // CapsLock 은 단축키를 바꾸지 않는다. 맥은 Cmd 와 함께 누르면 Shift 를 뺀 글자를 준다.
    return event.shiftKey ? character.toUpperCase() : character.toLowerCase();
  }
  // 자리에서 얻은 글자와 맥이 준 글자에는 Shift 가 들어 있지 않다.
  return event.shiftKey && character === inPlace && (!typed || isMac())
    ? shiftedCharacterFor(character)
    : character;
}
