import { StringDecoder } from "node:string_decoder";
import { redactSecrets } from "../ai/redact";
import { Fault } from "./operations";
import { plainTerminalText } from "./terminal-command";

/** 실행 중에 스트림마다 기억하는 출력(글자 수). 넘치면 오래된 것부터 버린다 — 에이전트가 늦게 읽으면 건너뛴 양을 알린다. */
const KEEP = 1024 * 1024;
/** 명령이 끝난 뒤에 남겨 두는 양. 끝난 명령의 결과(stdout·stderr)는 따로 있고, 이것은 이어 읽던 에이전트가 끝을 마저 읽는 몫이다. */
const KEEP_AFTER = 64 * 1024;
/** 한 번에 스트림마다 주는 양(글자 수). 더 있으면 more 로 알린다. */
const READ = 32 * 1024;
const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

/** text 에서 END 로 닫히지 않은 마지막 개인 키 블록의 시작. 없으면 -1. */
function openPrivateKey(text: string) {
  let open = -1;
  for (const match of text.matchAll(PRIVATE_KEY_BEGIN))
    if (!PRIVATE_KEY_END.test(text.slice(match.index))) {
      open = match.index;
      break;
    }
  return open;
}

/**
 * 실행 중인 명령의 출력. MCP 의 get_operation 이 '이어 받을 위치'(cursor)로 나눠 준다. 에이전트에게 주는 글은 가린 글이라,
 * 가리기가 조각 경계에서 새지 않게 완성된 줄까지만 내놓는다(가리는 규칙은 개인 키 블록 말고는 모두 한 줄 안에서 본다).
 * 개인 키 블록은 END 줄이 올 때까지 붙잡았다가 통째로 가린다. 명령이 끝나면(finish) 남은 것을 다 내놓는다. 내놓은 글은
 * 다시 바뀌지 않으므로 위치가 흔들리지 않는다.
 */
export class LiveOutput {
  private readonly decoders = [
    new StringDecoder("utf8"),
    new StringDecoder("utf8"),
  ];
  /** 아직 내놓지 않은 원문(끝나지 않은 줄, 닫히지 않은 개인 키 블록). */
  private readonly pending = ["", ""];
  /** 내놓은 글 중 기억하는 부분과 그 첫 글자의 위치. */
  private readonly kept = ["", ""];
  private readonly start = [0, 0];
  private done = false;
  /** terminal 이면 터미널 출력이다(mosh·SSM 셸에 친 명령) — 줄마다 제어 문자를 걷어 낸다. */
  constructor(private readonly terminal = false) {}

  /** 코어가 보낸 출력 조각(바이트 그대로). skipped 는 그 앞에서 코어가 너무 많아 보내지 않은 바이트 수다. */
  push(stream: 0 | 1, data: Buffer, skipped = 0) {
    if (this.done) return;
    if (skipped > 0) {
      // 빠진 데 걸친 줄은 버린다 — 반쪽짜리 줄은 가리기가 놓칠 수 있다.
      this.decoders[stream].end();
      this.decoders[stream] = new StringDecoder("utf8");
      this.pending[stream] = "";
      this.add(
        stream,
        `\n... [${skipped} bytes skipped: the command printed faster than Dolgate streams] ...\n`,
      );
    }
    this.pending[stream] += this.decoders[stream].write(data);
    this.release(stream, false);
  }

  /** 터미널에 나온 글(이미 글자로 읽은 것). 터미널은 stdout 과 stderr 가 섞여 있다. */
  pushText(text: string) {
    if (this.done) return;
    this.pending[0] += text;
    this.release(0, false);
  }

  /** 명령이 끝났다. 남은 것을 다 내놓고, 이어 읽기 몫만 남긴다. */
  finish() {
    if (this.done) return;
    for (const stream of [0, 1] as const) {
      this.pending[stream] += this.decoders[stream].end();
      this.release(stream, true);
      this.trim(stream, KEEP_AFTER);
    }
    this.done = true;
  }

  private release(stream: 0 | 1, final: boolean) {
    const text = this.pending[stream];
    // 터미널은 \r 로 같은 줄을 덮어쓴다(진행 막대) — 줄이 끝나야 무엇이 남는지 안다.
    let cut = final
      ? text.length
      : this.terminal
        ? text.lastIndexOf("\n") + 1
        : Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
    if (!final) {
      const open = openPrivateKey(text.slice(0, cut));
      if (open >= 0) cut = open;
    }
    if (cut <= 0) return;
    this.pending[stream] = text.slice(cut);
    let out = text.slice(0, cut);
    if (this.terminal) out = plainTerminalText(out);
    out = redactSecrets(out);
    // 끝까지 닫히지 않은 개인 키 블록(출력이 잘렸다)은 가리기 규칙에 걸리지 않는다 — 그 뒤를 통째로 가린다.
    if (final) {
      const open = openPrivateKey(out);
      if (open >= 0) out = out.slice(0, open) + "[REDACTED PRIVATE KEY]";
    }
    this.add(stream, out);
  }

  private add(stream: 0 | 1, text: string) {
    this.kept[stream] += text;
    this.trim(stream, KEEP);
  }

  private trim(stream: 0 | 1, limit: number) {
    const over = this.kept[stream].length - limit;
    if (over > 0) {
      this.kept[stream] = this.kept[stream].slice(over);
      this.start[stream] += over;
    }
  }

  /** 지금까지 내놓은 글(기억하는 부분)을 통째로. 취소·시간 초과 때 그때까지의 출력으로 쓴다. */
  text(stream: 0 | 1) {
    return this.kept[stream];
  }

  /**
   * cursor 뒤의 출력. cursor 는 지난번에 준 값이고, 없으면 처음부터다. 기억하지 못하는 앞부분을 건너뛰었으면 그 글자 수를
   * skipped 로, 한 번에 다 주지 못했으면 more 로 알린다.
   */
  read(cursor?: string) {
    const from = [0, 0];
    if (cursor !== undefined) {
      const match = /^(\d{1,15})\.(\d{1,15})$/.exec(cursor);
      if (!match) throw new Fault("invalid_cursor");
      from[0] = Number(match[1]);
      from[1] = Number(match[2]);
    }
    const next = [0, 0];
    const part = ["", ""];
    let skipped = 0;
    let more = false;
    for (const stream of [0, 1] as const) {
      const end = this.start[stream] + this.kept[stream].length;
      const at = Math.min(Math.max(from[stream], this.start[stream]), end);
      skipped += at - Math.min(from[stream], at);
      part[stream] = this.kept[stream].slice(
        at - this.start[stream],
        at - this.start[stream] + READ,
      );
      next[stream] = at + part[stream].length;
      more ||= next[stream] < end;
    }
    return {
      stdout: part[0],
      stderr: part[1],
      cursor: `${next[0]}.${next[1]}`,
      ...(skipped ? { skipped } : {}),
      ...(more ? { more } : {}),
    };
  }
}
