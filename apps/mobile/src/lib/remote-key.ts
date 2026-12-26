/**
 * 폰의 원격 키보드가 보내는 키. 표와 규칙은 데스크톱과 같은 것을 쓴다(shared-core 의 remote-keys.ts).
 */

import {
  keysymForCharacter,
  keysymForKeyName,
  scancodeFor,
  usKeystrokeFor,
  type RemoteDesktopProtocol,
} from '@dolssh/shared-core';

/** 키 하나. RDP 는 스캔코드로, VNC 는 keysym 으로 나간다. 그쪽에 없는 키면 null 이다. */
export interface RemoteKey {
  keysym: number | null;
  scancode: number | null;
}

export type ModifierKey = 'ctrl' | 'shift' | 'alt' | 'meta';

/** KeyboardEvent.code 이름으로 찾는다. */
const named = (code: string): RemoteKey => ({
  keysym: keysymForKeyName(code),
  scancode: scancodeFor(code),
});

export const MODIFIER_KEYS: Readonly<Record<ModifierKey, RemoteKey>> = {
  ctrl: named('ControlLeft'),
  shift: named('ShiftLeft'),
  alt: named('AltLeft'),
  meta: named('MetaLeft'),
};

/** 글자를 내지 않는 키. 이름은 네이티브 입력 뷰가 주는 것이고, 바의 버튼도 같은 이름을 쓴다. */
const SPECIAL_KEYS: Readonly<Record<string, RemoteKey>> = {
  meta: named('MetaLeft'),
  escape: named('Escape'),
  tab: named('Tab'),
  enter: named('Enter'),
  backspace: named('Backspace'),
  delete: named('Delete'),
  arrowUp: named('ArrowUp'),
  arrowDown: named('ArrowDown'),
  arrowLeft: named('ArrowLeft'),
  arrowRight: named('ArrowRight'),
  home: named('Home'),
  end: named('End'),
  pageUp: named('PageUp'),
  pageDown: named('PageDown'),
};

/** 글자를 내는 키. */
export function characterKey(character: string): RemoteKey {
  return {
    keysym: keysymForCharacter(character),
    scancode: usKeystrokeFor(character)?.scancode ?? null,
  };
}

/** 네이티브 입력 뷰가 주는 이름의 키. `c`·`d` 처럼 Ctrl 과 같이 쓰는 글자도 온다. */
export function specialKey(name: string): RemoteKey {
  return SPECIAL_KEYS[name] ?? characterKey(name);
}

/** 키를 누르거나 뗀다. */
export function sendRemoteKey(
  protocol: RemoteDesktopProtocol,
  send: (keysym: number, pressed: boolean, keycode: number) => void,
  key: RemoteKey,
  pressed: boolean,
): void {
  if (protocol === 'rdp') {
    if (key.scancode !== null) send(0, pressed, key.scancode);
  } else if (key.keysym !== null) {
    send(key.keysym, pressed, 0);
  }
}
