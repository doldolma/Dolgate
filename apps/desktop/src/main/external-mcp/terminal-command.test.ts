import { describe, expect, it, vi } from "vitest";
import {
  MAX_TYPED_LINE,
  TerminalMarks,
  plainTerminalText,
  quotePosix,
  runTypedCommand,
  typedInput,
} from "./terminal-command";

const OSC = (body: string, end = "\u0007") => "\u001b]133;" + body + end;
const bytes = (text: string) => new TextEncoder().encode(text);

describe("TerminalMarks", () => {
  it("finds C, D with its exit code and A, and passes the rest through", () => {
    const marks = new TerminalMarks();
    const { text, marks: found } = marks.feed(
      bytes("echo\r\n" + OSC("C") + "out\r\n" + OSC("D;3") + OSC("A") + "$ "),
    );
    expect(text).toBe("echo\r\nout\r\n$ ");
    expect(found.map((m) => [m.kind, m.exitCode, m.before])).toEqual([
      ["C", undefined, "echo\r\n"],
      ["D", 3, "echo\r\nout\r\n"],
      ["A", undefined, "echo\r\nout\r\n"],
    ]);
  });

  it("joins a mark cut between chunks and reads the ST terminator", () => {
    const marks = new TerminalMarks();
    const whole = "x" + OSC("D;0", "\u001b\\") + "y";
    const first = marks.feed(bytes(whole.slice(0, 5)));
    const second = marks.feed(bytes(whole.slice(5)));
    expect(first.marks).toEqual([]);
    expect(second.marks.map((m) => [m.kind, m.exitCode])).toEqual([["D", 0]]);
    expect(first.text + second.text).toBe("xy");
  });

  it("keeps a multibyte character cut between chunks", () => {
    const marks = new TerminalMarks();
    const raw = bytes("한글");
    const a = marks.feed(raw.slice(0, 2));
    const b = marks.feed(raw.slice(2));
    expect(a.text + b.text).toBe("한글");
  });
});

describe("plainTerminalText", () => {
  it("drops colors and other control sequences and keeps the last overwrite of a line", () => {
    expect(
      plainTerminalText(
        "\u001b[31mred\u001b[0m\r\n10%\r50%\r100%\r\n\u001b]0;title\u0007done\u0007\r\n",
      ),
    ).toBe("red\n100%\ndone\n");
  });
});

describe("typedInput", () => {
  it("sends one line as typed and several lines as one paste when the shell can take it", () => {
    expect(typedInput("ls -la", true)).toBe("ls -la\r");
    expect(typedInput("a\nb", true)).toBe("\u001b[200~a\nb\u001b[201~\r");
  });

  // 표시가 없으면 끝을 모른다 — less·vim 이 터미널을 붙잡으면 다음 명령이 그 안에 쳐진다(less 에서는 원격에 파일이
  // 생긴다). 출력은 파이프로, 입력은 /dev/null 로 돌린다.
  it("keeps screen programs off the terminal when the shell has no marks", () => {
    expect(typedInput("git log", false)).toBe(
      "{ git log\r} </dev/null 2>&1 | cat\r",
    );
    expect(typedInput("a\nb", false)).toBe("{ a\rb\r} </dev/null 2>&1 | cat\r");
  });

  // 줄 편집 없이 읽는 셸(dash 등)은 긴 줄이 잘린 채 돈다 — 표시가 없는 터미널에는 치지 않는다.
  it("refuses lines a plain terminal would cut", () => {
    const long = "echo " + "x".repeat(MAX_TYPED_LINE);
    expect(typedInput(long, false)).toBeNull();
    expect(typedInput("echo 가\n" + "y".repeat(MAX_TYPED_LINE - 2), false)).not.toBeNull();
    expect(typedInput(long, true)).toBe(long + "\r");
  });
});

describe("quotePosix", () => {
  it("quotes for a POSIX shell", () => {
    expect(quotePosix("it's")).toBe("'it'\\''s'");
  });
});

function terminal() {
  const listeners = new Set<(chunk: Uint8Array) => void>();
  const written: string[] = [];
  return {
    written,
    io: {
      write: (data: string) => written.push(data),
      tap: (listener: (chunk: Uint8Array) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    print: (text: string) => {
      for (const listener of [...listeners]) listener(bytes(text));
    },
    listening: () => listeners.size,
  };
}

describe("runTypedCommand", () => {
  it("collects the output between the command start and end marks", async () => {
    const t = terminal();
    const result = runTypedCommand(t.io, "uname", {
      timeoutMs: 5000,
      signal: new AbortController().signal,
      marks: true,
    });
    expect(t.written).toEqual(["uname\r"]);
    t.print("uname\r\n" + OSC("C") + "Linux\r\n");
    t.print("box\r\n" + OSC("D;0") + OSC("A") + "$ ");
    expect(await result).toEqual({
      output: "Linux\nbox\n",
      exitCode: 0,
      ended: true,
      timedOut: false,
      cancelled: false,
      stuck: false,
    });
    expect(t.listening()).toBe(0);
  });

  it("returns what the terminal showed when the shell has no marks, and sends Ctrl+C", async () => {
    vi.useFakeTimers();
    try {
      const t = terminal();
      const result = runTypedCommand(t.io, "ls", {
        timeoutMs: 1000,
        signal: new AbortController().signal,
        marks: false,
      });
      t.print("ls\r\na b\r\n$ ");
      await vi.advanceTimersByTimeAsync(1000);
      expect(await result).toMatchObject({
        output: "ls\na b\n$ ",
        ended: false,
        timedOut: true,
        stuck: false,
      });
      expect(t.written).toEqual([
        "{ ls\r} </dev/null 2>&1 | cat\r",
        "\u0003",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("types nothing when a line is too long for a plain terminal", async () => {
    const t = terminal();
    const result = await runTypedCommand(t.io, "x".repeat(MAX_TYPED_LINE + 1), {
      timeoutMs: 1000,
      signal: new AbortController().signal,
      marks: false,
    });
    expect(result).toMatchObject({ tooLong: true, ended: false });
    expect(t.written).toEqual([]);
    expect(t.listening()).toBe(0);
  });

  it("waits for the prompt after Ctrl+C and calls the terminal stuck when it does not come back", async () => {
    vi.useFakeTimers();
    try {
      const t = terminal();
      const controller = new AbortController();
      const cancelled = runTypedCommand(t.io, "sleep 100", {
        timeoutMs: 60000,
        signal: controller.signal,
        marks: true,
      });
      t.print(OSC("C"));
      controller.abort();
      t.print("^C\r\n" + OSC("D;130") + OSC("A"));
      expect(await cancelled).toMatchObject({
        cancelled: true,
        exitCode: 130,
        stuck: false,
      });

      const stuck = runTypedCommand(t.io, "vim", {
        timeoutMs: 1000,
        signal: new AbortController().signal,
        marks: true,
      });
      t.print(OSC("C") + "~\r\n");
      await vi.advanceTimersByTimeAsync(5000);
      expect(await stuck).toMatchObject({ timedOut: true, stuck: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the head and the end of very long output", async () => {
    const t = terminal();
    const result = runTypedCommand(t.io, "cat big", {
      timeoutMs: 5000,
      signal: new AbortController().signal,
      marks: true,
    });
    t.print(
      OSC("C") + "start\n" + "x".repeat(700 * 1024) + "\nend\n" + OSC("D;0"),
    );
    const { output } = await result;
    expect(output.startsWith("start\n")).toBe(true);
    expect(output.endsWith("\nend\n")).toBe(true);
    expect(output).toContain("characters omitted");
    expect(output.length).toBeLessThan(600 * 1024);
  });
});
