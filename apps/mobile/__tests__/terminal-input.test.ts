import {
  TERMINAL_PRIMARY_SHORTCUTS,
  TERMINAL_SECONDARY_SHORTCUTS,
  stripTerminalQueryReplies,
  translateTerminalInputEventToSequence,
  undoPeriodShortcut,
  type NativeTerminalInputEvent,
} from "../src/lib/terminal-input";

describe("translateTerminalInputEventToSequence", () => {
  it("translates text deltas into terminal backspace and insert payloads", () => {
    const payload = translateTerminalInputEventToSequence({
      kind: "text-delta",
      deleteCount: 1,
      insertText: "간",
    });

    expect(payload).toBe("\u007f간");
  });

  it("passes punctuation text shortcuts through unchanged", () => {
    const cases: Array<[string, string]> = [
      [":", ":"],
      ["!", "!"],
      ["/", "/"],
      ["?", "?"],
    ];

    for (const [insertText, expected] of cases) {
      expect(
        translateTerminalInputEventToSequence({
          kind: "text-delta",
          deleteCount: 0,
          insertText,
        }),
      ).toBe(expected);
    }
  });

  it("translates special keys into terminal control sequences", () => {
    const cases: Array<[NativeTerminalInputEvent, string]> = [
      [{ kind: "special-key", key: "escape" }, "\u001b"],
      [{ kind: "special-key", key: "tab" }, "\t"],
      [{ kind: "special-key", key: "enter" }, "\r"],
      [{ kind: "special-key", key: "arrowUp" }, "\u001b[A"],
      [{ kind: "special-key", key: "home" }, "\u001b[1~"],
      [{ kind: "special-key", key: "end" }, "\u001b[4~"],
      [{ kind: "special-key", key: "pageDown" }, "\u001b[6~"],
      [{ kind: "special-key", key: "c", ctrl: true }, "\u0003"],
      [{ kind: "special-key", key: "d", ctrl: true }, "\u0004"],
      [{ kind: "special-key", key: "l", ctrl: true }, "\u000c"],
      [{ kind: "special-key", key: "z", ctrl: true }, "\u001a"],
    ];

    for (const [event, expected] of cases) {
      expect(translateTerminalInputEventToSequence(event)).toBe(expected);
    }
  });
});

describe("undoPeriodShortcut", () => {
  const delta = (
    deleteCount: number,
    insertText: string,
  ): NativeTerminalInputEvent => ({ kind: "text-delta", deleteCount, insertText });
  /** 이어서 온 입력을 셸이 받았을 때 줄에 남는 글. */
  const typed = (events: NativeTerminalInputEvent[]) => {
    let previous: NativeTerminalInputEvent | null = null;
    let line = "";
    for (const event of events) {
      for (const char of translateTerminalInputEventToSequence(
        undoPeriodShortcut(event, previous),
      )) {
        line = char === "\u007f" ? line.slice(0, -1) : line + char;
      }
      previous = event;
    }
    return line;
  };

  it.each([
    ["아이폰", [delta(1, "."), delta(0, " ")]],
    ["안드로이드", [delta(1, ""), delta(0, ". ")]],
  ])("빈칸 두 번을 마침표로 바꿔 보내도 빈칸 둘로 넣는다(%s)", (_os, second) => {
    const line = [delta(0, "a"), delta(0, " "), ...second];
    expect(typed([...line, delta(0, "b")])).toBe("a  b");
    expect(typed([...line, delta(0, " "), delta(0, "b")])).toBe("a   b");
  });

  it("그 밖의 마침표는 그대로 둔다", () => {
    const end = [delta(0, " "), delta(0, "b")];
    expect(typed([delta(0, "a"), delta(0, "."), ...end])).toBe("a. b");
    expect(typed([delta(0, "a"), delta(0, " "), delta(1, ""), delta(0, "."), ...end])).toBe("a. b");
    // 천지인 자판의 .,?! 를 한 바퀴 돌렸다.
    expect(typed([delta(0, "a"), delta(0, "!"), delta(1, "."), ...end])).toBe("a. b");
  });
});

describe("stripTerminalQueryReplies", () => {
  const ESC = String.fromCharCode(0x1b);
  const BEL = String.fromCharCode(0x07);
  const ST = `${ESC}${String.fromCharCode(0x5c)}`;

  it("removes terminal-generated query replies", () => {
    const cases: Array<[string, string]> = [
      [`${ESC}[>0;276;0c`, ""], // DA2 (xterm 버전)
      [`${ESC}[?1;2c`, ""], // DA1
      [`${ESC}[24;80R`, ""], // CPR
      [`${ESC}[?24;80;1R`, ""], // DECXCPR
      [`${ESC}[0n`, ""], // DSR ok
      [`${ESC}]11;rgb:fefe/fefe/ffff${ST}`, ""], // OSC 배경색 (ST 종단)
      [`${ESC}]10;rgb:0000/0000/0000${BEL}`, ""], // OSC 전경색 (BEL 종단)
      [`${ESC}P1+r626365${ST}`, ""], // DCS (XTGETTCAP)
      [`${ESC}[>0;276;0cls -al`, "ls -al"], // 응답+사용자 입력 혼합
      [`pwd${ESC}[2;1R${ESC}]11;rgb:aaaa/bbbb/cccc${BEL}`, "pwd"],
    ];

    for (const [input, expected] of cases) {
      expect(stripTerminalQueryReplies(input)).toBe(expected);
    }
  });

  it("keeps user input sequences untouched", () => {
    const cases = [
      "ls -al\r",
      "\u0003", // Ctrl+C
      `${ESC}[A`, // 화살표 위
      `${ESC}[15~`, // F5
      `${ESC}[<0;10;10M`, // SGR 마우스
      `${ESC}[200~pasted text${ESC}[201~`, // bracketed paste
      "한글 입력",
    ];

    for (const input of cases) {
      expect(stripTerminalQueryReplies(input)).toBe(input);
    }
  });
});

describe("단축키 버튼 표면", () => {
  const arrows = ["Left", "Right", "Up", "Down"];
  const all = [...TERMINAL_PRIMARY_SHORTCUTS, ...TERMINAL_SECONDARY_SHORTCUTS];

  it("방향키는 아이콘으로 그린다", () => {
    const icons = Object.fromEntries(
      all.filter(item => arrows.includes(item.label)).map(item => [item.label, item.icon]),
    );

    expect(icons).toEqual({
      Left: "arrow-back",
      Right: "arrow-forward",
      Up: "arrow-up",
      Down: "arrow-down",
    });
  });

  it("아이콘이 붙어도 label 은 남는다", () => {
    // label 은 화면에서 사라져도 accessibilityLabel 로 계속 쓰인다. 비우면 스크린리더
    // 사용자에게 방향키가 이름 없는 버튼이 된다.
    for (const item of all) {
      expect(item.label.length).toBeGreaterThan(0);
    }
  });

  it("이름 자체가 키캡인 키는 글자로 남긴다", () => {
    // ESC·TAB 등은 기호로 바꾸면 오히려 못 알아본다.
    for (const item of all) {
      if (!arrows.includes(item.label)) {
        expect(item.icon).toBeUndefined();
      }
    }
  });
});
