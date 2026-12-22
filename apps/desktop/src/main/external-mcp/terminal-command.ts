/**
 * 명령 채널이 없는 연결(mosh·AWS SSM 셸)에서 MCP 명령을 사람처럼 터미널에 쳐서 돌린다.
 *
 * 끝과 종료 코드는 터미널의 셸 통합이 내보내는 표시(OSC 133)로 안다 — C 는 명령 시작, D;코드 는 끝, A 는 프롬프트다.
 * 셸 통합이 안 되는 셸(sh·ash 등)은 표시가 없어서 끝을 알 수 없다. 그때는 정한 시간까지 나온 출력을 돌려주고 종료
 * 코드는 모른다고 한다.
 */

const ESC = "\u001b";
const BEL = "\u0007";
const OSC_133 = ESC + "]133;";
/** 표시를 찾으려고 앞 조각에서 넘겨 두는 끝부분. 표시 하나보다 길면 된다. */
const CARRY = 64;
/** 돌려줄 출력으로 담는 앞·끝 부분. 그 사이는 버리고 줄인 양만 센다. */
const HEAD_LIMIT = 64 * 1024;
const TAIL_LIMIT = 448 * 1024;
/** 시간이 다 되거나 취소해 Ctrl+C 를 보낸 뒤, 프롬프트가 돌아오기를 기다리는 시간. */
const INTERRUPT_GRACE_MS = 3000;
/**
 * 표시가 없는 터미널에 한 줄로 칠 수 있는 길이(바이트). 셸이 줄 편집 없이 읽으면(dash·ash 등) 터미널이 줄을 4095바이트
 * (BSD 는 1024)에서 잘라, 잘린 명령이 그대로 돈다.
 */
export const MAX_TYPED_LINE = 1024;

export interface TerminalMark {
  /** C(명령 시작)·D(끝)·A(프롬프트). */
  kind: "C" | "D" | "A";
  /** D 의 종료 코드. 셸이 싣지 않았으면 없다. */
  exitCode?: number;
  /** 이 표시가 나온 자리까지의 글(표시 앞의 출력). */
  before: string;
}

/**
 * 터미널 출력에서 OSC 133 표시를 찾는다. 조각이 표시 가운데서 잘려 와도 이어 붙여 찾는다. 표시가 아닌 글은
 * 그대로 넘긴다.
 */
export class TerminalMarks {
  private decoder = new TextDecoder("utf-8");
  private pending = "";
  feed(chunk: Uint8Array): { text: string; marks: TerminalMark[] } {
    let text = this.pending + this.decoder.decode(chunk, { stream: true });
    const marks: TerminalMark[] = [];
    let out = "";
    for (;;) {
      const at = text.indexOf(OSC_133);
      if (at < 0) break;
      const bel = text.indexOf(BEL, at);
      const st = text.indexOf(ESC + "\\", at + 1);
      const end = bel >= 0 && (st < 0 || bel < st) ? bel : st >= 0 ? st : -1;
      if (end < 0) break;
      out += text.slice(0, at);
      const body = text.slice(at + OSC_133.length, end);
      const [kind, code] = body.split(";");
      if (kind === "C" || kind === "D" || kind === "A") {
        const exitCode =
          kind === "D" && code !== undefined && /^-?\d+$/.test(code)
            ? Number(code)
            : undefined;
        marks.push({ kind, exitCode, before: out });
      }
      text = text.slice(end + (text[end] === BEL ? 1 : 2));
    }
    // 끝에 표시가 걸쳐 있을 수 있으면 남겨 둔다.
    const open = text.lastIndexOf(ESC);
    if (open >= 0 && text.length - open < CARRY) {
      this.pending = text.slice(open);
      text = text.slice(0, open);
    } else {
      this.pending = "";
    }
    return { text: out + text, marks };
  }
}

/** 터미널 출력을 읽을 수 있는 글로 바꾼다. 색·커서 이동 같은 제어 순서를 지우고, 줄을 덮어 쓴 것(\r)은 마지막 것만 남긴다. */
export function plainTerminalText(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === ESC) {
      const next = raw[i + 1];
      if (next === "[") {
        i += 2;
        while (i < raw.length) {
          const code = raw.charCodeAt(i);
          if (code >= 0x40 && code <= 0x7e) break;
          i += 1;
        }
      } else if (next === "]" || next === "P" || next === "_" || next === "^") {
        i += 2;
        while (
          i < raw.length &&
          raw[i] !== BEL &&
          !(raw[i] === ESC && raw[i + 1] === "\\")
        )
          i += 1;
        if (raw[i] === ESC) i += 1;
      } else {
        i += 1;
      }
      continue;
    }
    const code = raw.charCodeAt(i);
    if (code < 0x20 && ch !== "\n" && ch !== "\r" && ch !== "\t") continue;
    if (code === 0x7f) continue;
    out += ch;
  }
  return out
    .split("\n")
    .map((line) => {
      const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
      const at = trimmed.lastIndexOf("\r");
      return at >= 0 ? trimmed.slice(at + 1) : trimmed;
    })
    .join("\n");
}

/** 앞·끝만 담는 글 상자. 그 사이는 버리고 버린 양만 센다. */
class Capture {
  private head = "";
  private tail = "";
  dropped = 0;
  add(text: string) {
    if (this.head.length < HEAD_LIMIT) {
      const room = HEAD_LIMIT - this.head.length;
      this.head += text.slice(0, room);
      text = text.slice(room);
    }
    if (!text) return;
    this.tail += text;
    if (this.tail.length > TAIL_LIMIT) {
      this.dropped += this.tail.length - TAIL_LIMIT;
      this.tail = this.tail.slice(-TAIL_LIMIT);
    }
  }
  reset() {
    this.head = "";
    this.tail = "";
    this.dropped = 0;
  }
  text() {
    const raw = this.dropped
      ? this.head +
        `\n... [${this.dropped} characters omitted] ...\n` +
        this.tail
      : this.head + this.tail;
    return plainTerminalText(raw);
  }
}

export interface TypedCommandIo {
  /** 사람이 키보드로 치듯 터미널에 보낸다. */
  write(data: string): void;
  /** 터미널 출력을 받는다. 돌려준 함수로 그만 받는다. */
  tap(listener: (chunk: Uint8Array) => void): () => void;
}

export interface TypedCommandResult {
  /** 화면에 나온 출력(표준 출력과 오류가 섞여 있다). */
  output: string;
  /** 셸이 알려 준 종료 코드. 모르면 없다. */
  exitCode?: number;
  /** 명령이 끝난 것을 봤다. */
  ended: boolean;
  /** 시간이 다 됐다. */
  timedOut: boolean;
  /** 취소했다. */
  cancelled: boolean;
  /** Ctrl+C 뒤에도 프롬프트가 돌아오지 않았다(편집기·대화형 프로그램 등) — 이 터미널은 더 쓰면 안 된다. */
  stuck: boolean;
  /** 한 줄이 MAX_TYPED_LINE 을 넘어 치지 않았다(표시가 없는 터미널). */
  tooLong?: boolean;
}

/**
 * 터미널에 칠 글 — 무엇을 칠지는 여기서만 정한다. 셸 통합 표시가 있으면(bash·zsh 등) 친 그대로 돌리고, 여러 줄은
 * 붙여넣기로 보낸다(한 줄씩 따로 돌지 않고 한 덩어리로 돈다 — 셸 통합이 괄호 붙여넣기를 켠다). 표시가 없으면 명령의
 * 끝도 종료 코드도 모르니, less·vim 같은 화면 프로그램이 터미널을 붙잡지 못하게 출력은 파이프로, 입력은 /dev/null 로
 * 돌린다 — 붙잡히면 다음 명령이 그 프로그램에 쳐진다. 그때 한 줄이 MAX_TYPED_LINE 을 넘으면 치지 않는다(null).
 */
export function typedInput(command: string, marks: boolean): string | null {
  const text = command.replace(/\r\n?/g, "\n");
  if (marks)
    return text.includes("\n")
      ? ESC + "[200~" + text + ESC + "[201~" + "\r"
      : text + "\r";
  const lines = ("{ " + text + "\n} </dev/null 2>&1 | cat").split("\n");
  if (lines.some((line) => Buffer.byteLength(line) > MAX_TYPED_LINE))
    return null;
  return lines.join("\r") + "\r";
}

/**
 * 명령을 터미널에 치고 끝날 때까지 출력을 모은다. marks 면(셸 통합이 표시를 내보낸다) D 표시에서 끝내고 그 종료
 * 코드를 쓴다. 아니면 정한 시간까지 모으고 끝낸다. 시간이 다 되거나 취소하면 Ctrl+C 를 보낸다.
 */
export function runTypedCommand(
  io: TypedCommandIo,
  command: string,
  options: {
    timeoutMs: number;
    signal: AbortSignal;
    marks: boolean;
    /** 명령의 출력으로 담는 글을 받을 때마다 부른다(실행 중 출력). 친 명령의 메아리(C 표시 앞)는 빼고 준다. */
    onText?: (text: string) => void;
  },
): Promise<TypedCommandResult> {
  return new Promise((resolve) => {
    const typed = typedInput(command, options.marks);
    if (typed === null) {
      resolve({
        output: "",
        ended: false,
        timedOut: false,
        cancelled: false,
        stuck: false,
        tooLong: true,
      });
      return;
    }
    const parser = new TerminalMarks();
    const capture = new Capture();
    // 담는 글을 실행 중 출력으로도 넘긴다. 표시가 있으면 C 표시(명령 시작) 뒤의 것만 — 그 앞은 메아리라 C 에서 버린다.
    const add = (text: string) => {
      capture.add(text);
      if (text && (started || !options.marks) && !interrupted)
        options.onText?.(text);
    };
    let started = false;
    let ended = false;
    let exitCode: number | undefined;
    let interrupted: "timeout" | "cancel" | null = null;
    let finished = false;
    let grace: NodeJS.Timeout | undefined;
    const finish = (stuck: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(grace);
      options.signal.removeEventListener("abort", cancel);
      stop();
      resolve({
        output: capture.text(),
        exitCode,
        ended,
        timedOut: interrupted === "timeout",
        cancelled: interrupted === "cancel",
        stuck,
      });
    };
    const stop = io.tap((chunk) => {
      if (finished) return;
      const { text, marks } = parser.feed(chunk);
      // mark.before 는 이 조각에서 그 표시 앞까지의 글이다 — 표시 사이의 글을 차례로 담는다.
      let offset = 0;
      for (const mark of marks) {
        add(mark.before.slice(offset));
        offset = mark.before.length;
        if (interrupted) {
          // Ctrl+C 뒤에는 프롬프트가 돌아왔는지만 본다.
          if (mark.kind === "D" || mark.kind === "A") {
            if (mark.kind === "D") exitCode = mark.exitCode;
            finish(false);
            return;
          }
          continue;
        }
        if (mark.kind === "C") {
          // 친 명령의 메아리는 C 앞에 있다. C 부터 모은다.
          started = true;
          capture.reset();
          continue;
        }
        if (mark.kind === "D" && (started || options.marks)) {
          ended = true;
          exitCode = mark.exitCode;
          finish(false);
          return;
        }
      }
      add(text.slice(offset));
    });
    const interrupt = (why: "timeout" | "cancel") => {
      if (finished || interrupted) return;
      interrupted = why;
      io.write("\u0003");
      if (!options.marks) {
        // 표시가 없으면 프롬프트가 돌아온 것을 알 수 없다 — 기다리지 않는다.
        finish(false);
        return;
      }
      grace = setTimeout(() => finish(true), INTERRUPT_GRACE_MS);
    };
    const cancel = () => interrupt("cancel");
    const timer = setTimeout(
      () => interrupt("timeout"),
      Math.max(0, options.timeoutMs),
    );
    if (options.signal.aborted) {
      clearTimeout(timer);
      stop();
      finished = true;
      resolve({
        output: "",
        ended: false,
        timedOut: false,
        cancelled: true,
        stuck: false,
      });
      return;
    }
    options.signal.addEventListener("abort", cancel, { once: true });
    io.write(typed);
  });
}

/** POSIX 셸의 홑따옴표 문자열. */
export function quotePosix(value: string) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}
