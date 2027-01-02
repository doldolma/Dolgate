export type TerminalSpecialKey =
  | "escape"
  | "tab"
  | "enter"
  | "backspace"
  | "delete"
  | "arrowUp"
  | "arrowDown"
  | "arrowLeft"
  | "arrowRight"
  | "home"
  | "end"
  | "pageUp"
  | "pageDown"
  | "c"
  | "d"
  | "l"
  | "z";

export type NativeTerminalInputEvent =
  | {
      kind: "text-delta";
      deleteCount: number;
      /** 넣을 글. 키보드에서 여러 줄을 붙여넣으면 줄바꿈이 섞여 온다. */
      insertText: string;
    }
  | {
      kind: "special-key";
      key: TerminalSpecialKey;
      ctrl?: boolean;
    };

const TERMINAL_BACKSPACE = "\u007f";

// xterm.js가 원격의 터미널 질의(DA/DSR/OSC 색상 등)에 자동 생성하는 응답 시퀀스들.
// 질의를 보낸 프로세스(vi 등)가 이미 종료됐으면 응답이 셸 프롬프트에 명령어처럼 꽂히고,
// 셸이 이를 에코하면 xterm이 자기 DA 응답(ESC[>0;276;0c)을 새 질의로 재해석해 또 응답
// → 무한 핑퐁이 된다. 세션 히스토리 리플레이가 과거 질의를 재생할 때도 같은 문제가
// 나므로, 터미널의 자동 응답은 SSH 로 보내기 전에 전부 걸러낸다. 사용자 키 입력(화살표
// ESC[A, 펑션키 ESC[15~, SGR 마우스 ESC[<...M, bracketed paste)은 패턴이 달라 걸리지
// 않는다. 부작용: 원격 앱이 터미널 기능 질의 응답을 못 받는데, vim 등은 짧은 타임아웃
// 후 정상 진행한다.
const TERMINAL_QUERY_REPLY_PATTERN = new RegExp(
  [
    "\\u001b\\[\\??\\d+(?:;\\d+)*R", // CPR/DECXCPR 커서 위치 응답
    "\\u001b\\[\\?\\d+(?:;\\d+)*c", // DA1 응답
    "\\u001b\\[>\\d+(?:;\\d+)*c", // DA2 응답 (xterm 버전)
    "\\u001b\\[\\d+n", // DSR 상태 응답
    "\\u001b\\]\\d+;[^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)", // OSC 응답 (rgb: 색상 등)
    "\\u001bP[\\s\\S]*?\\u001b\\\\", // DCS 응답 (XTGETTCAP/DECRQSS)
  ].join("|"),
  "g",
);

// 터미널(xterm)이 만들어낸 질의 응답 시퀀스를 제거한다. 위 패턴 주석 참고.
export function stripTerminalQueryReplies(value: string): string {
  if (!value.includes("\u001b")) {
    return value;
  }
  return value.replace(TERMINAL_QUERY_REPLY_PATTERN, "");
}

const TERMINAL_SPECIAL_KEY_SEQUENCES: Record<TerminalSpecialKey, string> = {
  escape: "\u001b",
  tab: "\t",
  enter: "\r",
  backspace: TERMINAL_BACKSPACE,
  delete: "\u001b[3~",
  arrowUp: "\u001b[A",
  arrowDown: "\u001b[B",
  arrowLeft: "\u001b[D",
  arrowRight: "\u001b[C",
  // home/end 는 모드 무관 VT220 시퀀스 — ESC[H/ESC[F 는 커서키 애플리케이션
  // 모드(DECCKM, vi 등이 켬)에서 인식되지 않는다.
  home: "\u001b[1~",
  end: "\u001b[4~",
  pageUp: "\u001b[5~",
  pageDown: "\u001b[6~",
  c: "c",
  d: "d",
  l: "l",
  z: "z",
};

const TERMINAL_CTRL_SEQUENCES: Partial<Record<TerminalSpecialKey, string>> = {
  c: "\u0003",
  d: "\u0004",
  l: "\u000c",
  z: "\u001a",
};

/**
 * 폰 키보드는 글자 뒤에 빈칸을 두 번 치면 앞 빈칸을 ". " 로 바꾼다 — 글을 쓸 때의 기능이라 입력 뷰가 끌 수 없다.
 * 터미널에서는 친 그대로 빈칸 둘이어야 한다. 아이폰은 앞 빈칸을 "." 로 바꾼 것과 더한 빈칸을 따로 주고,
 * 안드로이드는 빈칸을 지운 것과 넣은 ". " 를 따로 준다.
 */
export function undoPeriodShortcut(
  event: NativeTerminalInputEvent,
  previous: NativeTerminalInputEvent | null,
): NativeTerminalInputEvent {
  const is = (
    input: NativeTerminalInputEvent | null,
    deleteCount: number,
    insertText: string,
  ) =>
    input?.kind === "text-delta" &&
    input.deleteCount === deleteCount &&
    input.insertText === insertText;
  // 천지인 자판도 ".,?!" 를 돌려 넣을 때 한 글자를 "." 로 바꾼다. 바꾼 것이 방금 친 빈칸일 때만이다.
  if (is(previous, 0, " ") && is(event, 1, ".")) {
    return { kind: "text-delta", deleteCount: 0, insertText: "" };
  }
  if (is(previous, 1, "") && is(event, 0, ". ")) {
    return { kind: "text-delta", deleteCount: 0, insertText: "  " };
  }
  return event;
}

export function translateTerminalInputEventToSequence(
  event: NativeTerminalInputEvent,
): string {
  if (event.kind === "text-delta") {
    return `${TERMINAL_BACKSPACE.repeat(event.deleteCount)}${event.insertText}`;
  }

  if (event.ctrl) {
    return TERMINAL_CTRL_SEQUENCES[event.key] ?? "";
  }

  return TERMINAL_SPECIAL_KEY_SEQUENCES[event.key] ?? "";
}

export type TerminalShortcutItem = {
  /**
   * 버튼에 보여줄 글자. icon 이 있으면 화면에는 아이콘이 대신 그려지지만 label 은
   * 여전히 접근성 이름으로 쓰이므로(스크린리더는 "Up" 을 읽는다) 비우지 말 것.
   */
  label: string;
  /**
   * 있으면 label 대신 이 Ionicons 아이콘을 그린다. 방향키처럼 글자보다 기호가 훨씬
   * 빨리 읽히는 키에만 쓴다 — ESC·TAB 같이 이름 자체가 키캡인 것은 글자가 낫다.
   */
  icon?: string;
  event: NativeTerminalInputEvent;
};

function createTextShortcut(
  label: string,
  insertText: string,
): TerminalShortcutItem {
  return {
    label,
    event: {
      kind: "text-delta",
      deleteCount: 0,
      insertText,
    } satisfies NativeTerminalInputEvent,
  };
}

export const TERMINAL_PRIMARY_SHORTCUTS: readonly TerminalShortcutItem[] = [
  {
    label: "ESC",
    event: { kind: "special-key", key: "escape" } satisfies NativeTerminalInputEvent,
  },
  {
    label: "TAB",
    event: { kind: "special-key", key: "tab" } satisfies NativeTerminalInputEvent,
  },
  {
    label: "Ctrl+C",
    event: {
      kind: "special-key",
      key: "c",
      ctrl: true,
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "Left",
    icon: "arrow-back",
    event: {
      kind: "special-key",
      key: "arrowLeft",
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "Right",
    icon: "arrow-forward",
    event: {
      kind: "special-key",
      key: "arrowRight",
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "Up",
    icon: "arrow-up",
    event: {
      kind: "special-key",
      key: "arrowUp",
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "Down",
    icon: "arrow-down",
    event: {
      kind: "special-key",
      key: "arrowDown",
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "Enter",
    event: {
      kind: "special-key",
      key: "enter",
    } satisfies NativeTerminalInputEvent,
  },
];

export const TERMINAL_SECONDARY_SHORTCUTS: readonly TerminalShortcutItem[] = [
  {
    label: "Backspace",
    event: {
      kind: "special-key",
      key: "backspace",
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "Delete",
    event: {
      kind: "special-key",
      key: "delete",
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "Home",
    event: {
      kind: "special-key",
      key: "home",
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "End",
    event: {
      kind: "special-key",
      key: "end",
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "PageUp",
    event: {
      kind: "special-key",
      key: "pageUp",
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "PageDown",
    event: {
      kind: "special-key",
      key: "pageDown",
    } satisfies NativeTerminalInputEvent,
  },
  createTextShortcut(":", ":"),
  createTextShortcut("!", "!"),
  createTextShortcut("/", "/"),
  createTextShortcut("?", "?"),
  {
    label: "Ctrl+D",
    event: {
      kind: "special-key",
      key: "d",
      ctrl: true,
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "Ctrl+L",
    event: {
      kind: "special-key",
      key: "l",
      ctrl: true,
    } satisfies NativeTerminalInputEvent,
  },
  {
    label: "Ctrl+Z",
    event: {
      kind: "special-key",
      key: "z",
      ctrl: true,
    } satisfies NativeTerminalInputEvent,
  },
] as const;
