// 에이전트가 쓰는 키 이름을 원격으로 보낼 키로 바꾼다. 키의 번호는 사람이 누를 때와 같은 표(shared-core 의
// remote-keys.ts)에서 온다.

import {
  keysymForCharacter,
  keysymForKeyName,
  scancodeFor,
  shiftedCharacterFor,
  usKeystrokeFor,
} from "@shared";

/** 원격으로 보낼 키 하나. RDP 는 스캔코드를, VNC 는 keysym 을 쓴다(vncKeycode 는 스캔코드를 받는 서버에만 나간다). */
export interface DesktopKey {
  scancode: number;
  keysym: number;
  vncKeycode: number;
}

/** 키 이름 → KeyboardEvent.code. 이름은 대문자로, 빈칸·_·- 를 빼고 찾는다(PAGE_UP, PageUp, page up). */
const CODES: Readonly<Record<string, string>> = {
  ENTER: "Enter",
  RETURN: "Enter",
  ESC: "Escape",
  ESCAPE: "Escape",
  TAB: "Tab",
  SPACE: "Space",
  BACKSPACE: "Backspace",
  DELETE: "Delete",
  DEL: "Delete",
  INSERT: "Insert",
  INS: "Insert",
  HOME: "Home",
  END: "End",
  PAGEUP: "PageUp",
  PGUP: "PageUp",
  PAGEDOWN: "PageDown",
  PGDN: "PageDown",
  UP: "ArrowUp",
  DOWN: "ArrowDown",
  LEFT: "ArrowLeft",
  RIGHT: "ArrowRight",
  ARROWUP: "ArrowUp",
  ARROWDOWN: "ArrowDown",
  ARROWLEFT: "ArrowLeft",
  ARROWRIGHT: "ArrowRight",
  SHIFT: "ShiftLeft",
  CTRL: "ControlLeft",
  CONTROL: "ControlLeft",
  ALT: "AltLeft",
  OPTION: "AltLeft",
  ALTGR: "AltRight",
  WIN: "MetaLeft",
  WINDOWS: "MetaLeft",
  META: "MetaLeft",
  SUPER: "MetaLeft",
  CMD: "MetaLeft",
  COMMAND: "MetaLeft",
  MENU: "ContextMenu",
  CONTEXTMENU: "ContextMenu",
  CAPSLOCK: "CapsLock",
  NUMLOCK: "NumLock",
  SCROLLLOCK: "ScrollLock",
  PRINTSCREEN: "PrintScreen",
  PAUSE: "Pause",
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, `F${i + 1}`])),
};

/** 한/영 키. 한글 윈도우는 오른쪽 Alt 를 한/영으로 쓰고, 리눅스는 XK_Hangul 을 받는다. */
const HANGUL: DesktopKey = {
  scancode: scancodeFor("AltRight")!,
  keysym: 0xff31,
  vncKeycode: 0,
};

const named = (code: string): DesktopKey => {
  const scancode = scancodeFor(code)!;
  // 스페이스는 글자를 내는 키라 이름표(keysymForKeyName)에 없다.
  return {
    scancode,
    keysym: code === "Space" ? 0x20 : keysymForKeyName(code)!,
    vncKeycode: scancode,
  };
};

export const SHIFT = named("ShiftLeft");
export const CTRL = named("ControlLeft");
export const ENTER = named("Enter");
export const TAB = named("Tab");

/**
 * 이름으로 키를 찾는다. 모르는 이름이면 null.
 *
 * 글자 하나는 그 글자가 찍힌 키다. 영문은 대소문자를 가리지 않는다(A 도 a 키) — 모델은 단축키를 대문자로 적는다. `?` 처럼
 * Shift 를 눌러야 나오는 기호는 shift 가 참이다.
 */
export function parseKey(name: string): { key: DesktopKey; shift: boolean } | null {
  if ([...name].length === 1 && name !== " ") {
    const character = name.toLowerCase();
    const stroke = usKeystrokeFor(character);
    const keysym = keysymForCharacter(character);
    return stroke && keysym !== null
      ? {
          key: { scancode: stroke.scancode, keysym, vncKeycode: stroke.scancode },
          shift: stroke.shift,
        }
      : null;
  }
  const plain = name.toUpperCase().replace(/[\s_-]/g, "");
  if (plain === "HANGUL") return { key: HANGUL, shift: false };
  const code = name === " " ? "Space" : Object.hasOwn(CODES, plain) ? CODES[plain] : undefined;
  return code ? { key: named(code), shift: false } : null;
}

/** Shift 를 누른 채 그 키가 내는 keysym(VNC). 영문과 기호만 달라진다. */
export function withShift(key: DesktopKey): DesktopKey {
  const character = key.keysym >= 0x21 && key.keysym <= 0x7e ? String.fromCharCode(key.keysym) : null;
  const shifted = character && keysymForCharacter(shiftedCharacterFor(character));
  return shifted ? { ...key, keysym: shifted } : key;
}

const MODIFIERS = new Set(
  ["ShiftLeft", "ShiftRight", "ControlLeft", "ControlRight", "AltLeft", "AltRight", "MetaLeft", "MetaRight"].flatMap(
    (code) => [scancodeFor(code)!, keysymForKeyName(code)!],
  ),
);

/** 보조 키(Ctrl·Shift·Alt·Win)인가. RDP 의 스캔코드와 VNC 의 keysym 은 겹치지 않아 한 표로 본다. */
export const isModifier = (code: number) => MODIFIERS.has(code);
