import { Slots } from "./queue";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  normalizeGroupPath,
  normalizeJumpHostIds,
  isAwsEc2WindowsPlatform,
  getAwsEc2HostSshPort,
  getParentGroupPath,
  classifyReconnect,
  findTailnetTarget,
  getConnectionFailureReason,
  isTailnetIpAddress,
  jumpHostIdAtDepth,
  resolveCredentialRetryKind,
  isRdpHostRecord,
  isVncHostRecord,
  type AwsSftpDiagnosticReasonCode,
  type ConnectionFailureCode,
  type HostRecord,
  type TransferJob,
} from "@shared";
import type { MainIpcContext, SftpCompatibleHostRecord } from "../ipc/context";
import { connectSftpEndpoint } from "../ipc/sftp";
import { redactSecrets } from "../ai/redact";
import { logMessage } from "../activity-log-message";
import { isOperationMetadata, operationLogRecord, operationStatus } from "./operation-log";
import type { McpOperationLogMetadata } from "../../common/external-mcp";
import {
  coreErrorCodesOf,
  jumpDepthOfCoreError,
  type CoreRunCommandResult,
  type CoreTransferFailure,
  type McpSessionEvent,
} from "../core-manager";
import { describeMcpAgent } from "../../common/mcp-name";
import {
  MAX_TYPED_LINE,
  quotePosix,
  runTypedCommand,
} from "./terminal-command";
import { PERSONAL_VAULT_ID } from "../vault-root";
import { getAwsSftpDiagnosticMessage } from "../../common/aws-diagnostics";
import {
  hash,
  Fault,
  isDataTool,
  isDesktopTool,
  type Args,
  type Caller,
  type Job,
  type Backend,
  type Target,
} from "./operations";
import { DesktopTools, placeOf, type DesktopHost, type DesktopToolsOptions } from "./desktop/tools";
import { LiveOutput } from "./live-output";
import { DataTools, type DataWindows } from "./data-tools";
import { mcpHostAccessOf } from "../mcp-host-rules";
import { connectionDenied, hostBlocked } from "./host-access";

function supported(h: HostRecord | null): h is SftpCompatibleHostRecord {
  return (
    !!h &&
    (h.kind === "ssh" ||
      h.kind === "warpgate-ssh" ||
      (h.kind === "aws-ec2" && !isAwsEc2WindowsPlatform(h.awsPlatform)))
  );
}
/** 원격 화면으로 붙는 호스트(RDP·VNC). */
const isDesktopHost = (h: HostRecord | null): h is DesktopHost =>
  !!h && (isRdpHostRecord(h) || isVncHostRecord(h));
export function page<T>(
  rows: T[],
  a: Args,
  key: (r: T) => string,
  scope: string,
) {
  const filter = hash(scope, a.hostId, a.remotePath, a.search, a.group, a.tag);
  rows.sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
  const index = a.cursor
    ? rows.findIndex((r) => hash(filter, key(r)) === a.cursor) + 1
    : 0;
  if (a.cursor && !index) throw new Fault("invalid_cursor");
  const items = rows.slice(index, index + (a.limit ?? 100));
  return {
    items,
    nextCursor:
      index + items.length < rows.length
        ? hash(filter, key(items[items.length - 1]))
        : null,
  };
}
/**
 * MCP 가 쓰는 연결. 메인 창에 사람이 호스트를 눌렀을 때와 같은 연결을 부탁해 열고(탭·인증·호스트 키·tailnet 이
 * 모두 같다), 붙으면 화면에서 가린 채 계속 쓴다. 호스트마다 하나를 여러 에이전트가 같이 쓴다.
 */
interface Link {
  /** links 에서 이 연결을 찾는 키(호스트 도장). */
  key: string;
  hostId: string;
  label: string;
  /** 메인 창에 부탁한 연결의 요청 번호. */
  requestId: string;
  /**
   * 이 연결을 닫으면(붙기 전이든 뒤든) 멈춘다. 이 연결을 쓰는 작업은 이 신호를 따라 같이 끝난다 — 작업은 시작할 때
   * 잡은 연결 하나만 본다.
   */
  controller: AbortController;
  /** 붙은 세션. 셸이 없는 계정의 연결(파일만)에는 없다. */
  id?: string;
  /** 쓸 수 있게 된 시각. 붙자마자 셸이 끝나면 셸을 쓸 수 없는 계정이다. */
  openedAt?: number;
  /** 이 연결로 명령이나 파일 작업을 해냈다 — 그 뒤에 끊기면 셸이 없는 계정이 아니라 그냥 끊긴 것이다. */
  used?: boolean;
  ready: Promise<string>;
  /** 이 연결을 기다리거나 쓰는 작업 수. */
  users: number;
  last: number;
  valid: () => boolean;
  /** 연결 화면이 사람을 기다리는 이유(메인 창이 알려 준다). */
  waiting?: string;
  /** 이 연결을 쓴 에이전트. 연결 시도 기록은 에이전트마다 한 번 남긴다. */
  agents: Set<string>;
  /**
   * 명령을 돌리는 방법: 명령 채널(SSH), 터미널에 친다(명령 채널이 없는 mosh·AWS SSM 셸), 못 한다(셸이 없는 계정).
   * 붙을 때 정한다.
   */
  commands: "exec" | "typed" | "none";
  /** 파일을 옮기는 방법: 이 연결 위에서 SFTP 를 연다(SSH), 따로 연결한다(mosh·SSM 셸, 셸이 없는 계정). */
  files: "attach" | "separate";
  /** 터미널이 셸 통합 표시(OSC 133)를 내보낸다 — 명령의 끝과 종료 코드를 안다. */
  marks?: boolean;
  /** 터미널 출력 받기를 그만둔다. */
  untap?: () => void;
  /** 한 번에 돌리는 명령 수(SSH 3, 터미널 1). */
  slots: Slots;
  /** 이 연결로 연 SFTP(끝점 id). */
  sftp?: Promise<string>;
}
/** 한꺼번에 열어 두는 연결 수. 다 일하는 중이면 새 호스트는 하나가 쉴 때까지 기다린다. */
const MAX_LINKS = 20;
/** 사람이 인증·호스트 키 등에 답하기를 기다리는 시간(연결, 따로 여는 SFTP). */
const CONNECT_MS = 300000;
/** 이 안에 셸이 저절로 끝난 연결은 셸을 쓸 수 없는 계정이다(nologin 등). */
const SHELL_EXIT_MS = 3000;
/** 메인 창(연결)과 요청 창(sudo)에 일을 맡긴다 — ipc/external-mcp.ts 가 준다. */
export interface McpWindows extends DataWindows {
  /** 메인 창에 이 호스트 연결을 부탁한다. 사람이 호스트를 눌렀을 때와 같은 연결이고, 보던 화면은 그대로 둔 채 뒤에서 연다. */
  openConnection(request: { requestId: string; hostId: string }): void;
  /** 부탁한 연결을 그만둔다(아직 붙지 않았으면 그 탭을 닫는다). */
  cancelConnection(requestId: string): void;
  /**
   * 에이전트가 연 원격 화면 탭을 치운다. 보던 화면은 그대로 둔다. 세션이 끊겨 다시 붙는 중이면 탭의 세션 번호가 바뀌어
   * 있으므로 호스트로도 찾는다.
   */
  closeDesktop?(sessionId: string, hostId: string): void;
  /** sudo 비밀번호를 사람에게 묻는다(다른 앱 위에 뜨는 작은 창). 닫았으면 null. */
  askSudo(request: SudoAsk, signal: AbortSignal): Promise<string | null>;
}
export interface SudoAsk {
  host: string;
  /** 에이전트(프로그램 키). */
  program: string;
  command: string;
  /** sudo 가 남긴 말. */
  message?: string;
  /** 방금 넣은 비밀번호가 틀렸다. */
  retry: boolean;
}
/** SFTP 를 열지 못한 이유(작업을 알기 전에 정해진다). transfer 가 그 작업의 실패로 바꾼다. */
function sftpOpenFailure(reason: string, detail?: string) {
  return Object.assign(new Error(reason), { mcpReason: reason, detail });
}
function reasonOf(error: unknown) {
  const reason = (error as { mcpReason?: unknown } | null)?.mcpReason;
  return typeof reason === "string" ? reason : undefined;
}
/** sudo 비밀번호를 사람에게 묻는 횟수. sudo 의 기본 시도 횟수와 같다. */
const SUDO_ATTEMPTS = 3;
/**
 * 사람이 Dolgate 에서 무엇을 해야 하는지(연결·sudo 가 기다리는 동안). 에이전트는 이것을 사용자에게 전한다.
 */
const waitingSteps: Record<string, string> = {
  credentials_required:
    "Dolgate is waiting for the user to enter the password for this host (or one of its jump hosts) in the Dolgate window. Tell the user to enter it there. The request continues by itself; keep calling get_operation.",
  keyboard_interactive:
    "Dolgate is waiting for the user to answer this host's sign-in prompt (verification code, OTP or approval link) in the Dolgate window. Tell the user to complete it there. The request continues by itself; keep calling get_operation.",
  certificate:
    "Dolgate is waiting for the user to check this server's certificate in the Dolgate window. Tell the user to check it and accept or decline it there. The request continues by itself; keep calling get_operation.",
  host_key:
    "Dolgate is waiting for the user to confirm this host's key in the Dolgate window. Tell the user to check the fingerprint and confirm it there. The request continues by itself; keep calling get_operation.",
  tailnet_login:
    "Dolgate is waiting for the user to sign in to the tailnet in the browser Dolgate opened. Tell the user to finish signing in. The request continues by itself; keep calling get_operation.",
  aws_sso:
    "Dolgate is waiting for the user to finish the AWS sign-in in the browser Dolgate opened. Tell the user to finish it. The request continues by itself; keep calling get_operation.",
  user_input:
    "Dolgate is waiting for the user in the Dolgate window to continue connecting to this host. Tell the user to check the Dolgate window. The request continues by itself; keep calling get_operation.",
  sudo_password:
    "sudo on this host needs a password Dolgate does not have, so Dolgate opened a small window asking the user for it. Tell the user to enter the sudo password there. The command runs once it is entered; keep calling get_operation.",
  connect_confirm:
    "The user set this host to ask before AI agents connect, so Dolgate is asking them in a small window and in its MCP screen. Tell the user to allow it there. The request continues by itself once allowed; keep calling get_operation.",
};
/** 셸 통합을 넣은 직후의 출력이 가라앉기를 기다린다(조용히 0.4초, 길어야 3초). */
function settle(
  core: MainIpcContext["coreManager"],
  sessionId: string,
  signal: AbortSignal,
) {
  return new Promise<void>((resolve) => {
    let quiet: NodeJS.Timeout | undefined;
    const done = () => {
      clearTimeout(quiet);
      clearTimeout(limit);
      untap();
      signal.removeEventListener("abort", done);
      resolve();
    };
    const arm = () => {
      clearTimeout(quiet);
      quiet = setTimeout(done, 400);
    };
    const untap = core.tapSessionOutput(sessionId, arm);
    const limit = setTimeout(done, 3000);
    signal.addEventListener("abort", done, { once: true });
    arm();
  });
}
/** 코어(Go)의 원인 코드 → MCP 이유. 모르는 코드(unknown, failure 포함)는 execution_failed 다. */
const transferReasons: Record<string, string> = {
  permission_denied: "permission_denied",
  not_found: "not_found",
  not_a_directory: "not_a_directory",
  is_a_directory: "is_a_directory",
  destination_exists: "destination_exists",
  read_only: "read_only",
  no_space: "no_space",
  connection_lost: "connection_lost",
  timeout: "timeout",
  operation_unsupported: "unsupported",
  not_a_file: "unsupported",
};
export function transferReason(code: string) {
  return Object.hasOwn(transferReasons, code)
    ? transferReasons[code]
    : "execution_failed";
}
/** 이유별 문구(소문자로 본다)와 errno 이름(대소문자를 가려 단어로만 본다). */
const textReasons: [RegExp, RegExp, string][] = [
  [
    /permission denied|access is denied|operation not permitted/i,
    /\bE(ACCES|PERM)\b/,
    "permission_denied",
  ],
  [
    /no such file|does not exist|file not found|path not found|cannot find the/i,
    /\bENOENT\b/,
    "not_found",
  ],
  [/file exists|already exists/i, /\bEEXIST\b/, "destination_exists"],
  [/not a directory/i, /\bENOTDIR\b/, "not_a_directory"],
  [/is a directory/i, /\bEISDIR\b/, "is_a_directory"],
  [/read-only file ?system|write protected/i, /\bEROFS\b/, "read_only"],
  [
    /no space left|not enough space|disk full|quota exceeded/i,
    /\bE(NOSPC|DQUOT)\b/,
    "no_space",
  ],
  [
    /connection (lost|reset|closed|aborted)|broken pipe|unexpected EOF/i,
    /\bE(CONNRESET|PIPE)\b/,
    "connection_lost",
  ],
  [/timed out|timeout|deadline exceeded/i, /\bETIMEDOUT\b/, "timeout"],
  [
    /operation (not supported|unsupported)|subsystem request failed/i,
    /\bE(NOTSUP|OPNOTSUPP)\b/,
    "unsupported",
  ],
];
/**
 * 코드가 없을 때만 쓰는 문구 판정(옛 코어 등). 경로는 빼고 본다 — 경로에 든 단어("deepermind" 의 eperm,
 * "permission" 이라는 폴더)가 원인으로 읽히면 디스크 부족이 권한 문제로 보인다. 아는 경로(공백 포함)를 먼저
 * 지우고, 남은 경로처럼 생긴 토큰을 지운다.
 */
export function sftpReason(
  message: string,
  paths: (string | null | undefined)[] = [],
  fallback = "execution_failed",
) {
  let text = message;
  for (const known of paths)
    if (known && known.length > 1 && /[\\/]/.test(known))
      text = text.split(known).join(" ");
  text = text.replace(/(^|[\s"'(=[])(?:[A-Za-z]:)?[\\/][^\s"')\]]*/g, "$1");
  return (
    textReasons.find(([, errno]) => errno.test(text))?.[2] ??
    textReasons.find(([phrase]) => phrase.test(text))?.[2] ??
    fallback
  );
}
/**
 * 코어(Go)가 명령 출력을 스트림마다 담는 앞부분의 상한(sshsession 의 runHostCommandMaxBytes) — 다른 기능도 쓰는
 * 값이라 MCP 를 위해 바꾸지 않는다. 새 코어는 이를 넘은 스트림의 끝 64KiB 와 실제 전체 길이를 따로 준다(CoreTail).
 * 이 값은 그것을 주지 않는 옛 코어에서 잘린 스트림을 길이로 짐작할 때만 쓴다.
 */
export const CORE_OUTPUT_CAP = 256 * 1024;
/** MCP 응답의 출력 상한(스트림마다). 앞 16KiB 와 끝 48KiB 를 남긴다 — 오류는 대개 끝에 있다. */
const OUTPUT_HEAD = 16 * 1024;
const OUTPUT_TAIL = 48 * 1024;
/**
 * 코어가 스트림을 자른 자리(앞부분의 끝, 끝부분의 시작)에서 원문 기준으로 이만큼은 보여 주지 않는다. 그 자리에 걸친
 * 비밀값은 키나 앞쪽이 잘려 가려지지 않는다("ssword=값", BEGIN 줄 없는 개인키 본문, END 없이 잘린 개인키) — 그
 * 조각이 이 안에 든다. 가린 뒤의 길이로 재면 안 된다: 토큰·개인키가 많은 출력은 가리기로 크게 줄어 여유가 사라진다.
 */
const CUT_MARGIN = 16 * 1024;
/**
 * 코어가 앞부분 상한에서 자른 스트림의 끝(새 코어만 준다). tail 은 그 스트림의 마지막 부분(코어가 담은 64KiB, 가리기
 * 전 원문), bytes 는 그 스트림의 실제 전체 바이트 수다.
 */
export interface CoreTail {
  tail: string;
  bytes: number;
}
/** at 이 UTF-8 글자 가운데면 그 글자 앞으로 물린다(이어지는 바이트는 10xxxxxx). */
function charFloor(b: Buffer, at: number) {
  while (at > 0 && (b[at] & 0xc0) === 0x80) at--;
  return at;
}
/** at 이 UTF-8 글자 가운데면 다음 글자로 민다. */
function charCeil(b: Buffer, at: number) {
  while (at < b.length && (b[at] & 0xc0) === 0x80) at++;
  return at;
}
const redactBytes = (raw: Buffer) =>
  Buffer.from(redactSecrets(raw.toString("utf8")), "utf8");
/** 원문 조각에 UTF-8 이 아니던 바이트(코어가 JSON 에 실으며 U+FFFD 로 바꿈)가 있을 수 있다 — 바이트 수가 달라진다. */
const replaced = (raw: Buffer) => raw.includes("\ufffd");
/**
 * 코어가 자른 스트림의 앞부분에서 보여 줄 것: 원문의 앞 limit 바이트(끝 CUT_MARGIN 은 빼고)를 가린 것. raw 는 앞부분
 * 원문, all 은 그것을 통째로 가린 글이다. 앞자리만 따로 가린 글(part)과 통째로 가린 글이 처음부터 같은 데까지만
 * 보여 준다 — part 는 그 원문 범위에서만 나오니 범위 밖(코어가 자른 끝 쪽)의 조각이 섞이지 않고, 통째로 가린 글과
 * 같으니 자른 자리에 걸친 비밀값 조각(part 에서는 키나 값이 잘려 가려지지 않은 것)도 보이지 않는다.
 * bytes 는 보여 준 것이 차지하는 원문 바이트 수다. 끝까지 같았으면 정확하고(exact), 아니면 end 로 어림한다.
 */
function coreHead(raw: Buffer, all: Buffer, limit: number) {
  const end = charFloor(
    raw,
    Math.min(limit, Math.max(0, raw.length - CUT_MARGIN)),
  );
  const part = redactBytes(raw.subarray(0, end));
  let same = 0;
  const most = Math.min(part.length, all.length, limit);
  while (same < most && part[same] === all[same]) same++;
  const cut = charFloor(all, same);
  return {
    text: all.subarray(0, cut).toString("utf8"),
    bytes: end,
    exact: cut === part.length && !replaced(raw.subarray(0, end)),
  };
}
/**
 * 코어가 준 끝부분(원문)에서 보여 줄 것: 원문의 끝 OUTPUT_TAIL 바이트(앞 CUT_MARGIN 은 빼고)를 가린 것. coreHead 와
 * 거꾸로, 뒤쪽만 따로 가린 글(part)과 통째로 가린 글이 끝에서부터 같은 데까지만 보여 준다 — 코어가 자른 첫머리의
 * 조각은 part 에 없고, start 에 걸친 비밀값 조각은 통째로 가린 글과 달라 빠진다.
 */
function coreTail(raw: Buffer) {
  const all = redactBytes(raw);
  const start = charCeil(
    raw,
    Math.max(Math.min(CUT_MARGIN, raw.length), raw.length - OUTPUT_TAIL),
  );
  const part = redactBytes(raw.subarray(start));
  let same = 0;
  const most = Math.min(part.length, all.length, OUTPUT_TAIL);
  while (
    same < most &&
    part[part.length - 1 - same] === all[all.length - 1 - same]
  )
    same++;
  const from = charCeil(all, all.length - same);
  return {
    text: all.subarray(from).toString("utf8"),
    bytes: raw.length - start,
    exact: all.length - from === part.length && !replaced(raw.subarray(start)),
  };
}
/**
 * 출력을 가린 뒤 MCP 상한에 맞춘다. raw 는 가리기 전 출력(코어가 잘랐으면 그 앞부분)이고, end 는 끝을 어떻게 받았는지다.
 * - true: 스트림을 다 받았다. 통째로 가린 글의 앞 16KiB + 뺀 양 + 끝 48KiB(뺀 양은 가린 글 기준 — 예전 그대로).
 * - CoreTail: 코어가 잘랐지만 끝부분과 전체 길이를 줬다. 원문의 앞 16KiB 와 끝 48KiB 를 가려 보여 주고(가리기가
 *   줄였으면 그만큼 짧다) 그 사이에서 뺀 원문 바이트 수를 적는다. 앞부분(256KiB)·끝부분(64KiB)은 각각 통째로 가린
 *   글에서 자른다(coreHead·coreTail). 코어가 자른 자리 쪽 원문 16KiB(CUT_MARGIN)는 보여 주지 않는다 — 코어가 글자
 *   가운데서 시작한 끝부분의 앞(U+FFFD)도 여기서 버려진다. 우리가 자른 자리에 비밀값이 걸쳤거나 보여 줄 원문에
 *   U+FFFD 가 있으면 뺀 양은 원문 기준 어림이라 "about" 을 붙인다.
 * - false: 코어가 잘랐고 끝을 주지 않았다(옛 코어). 받은 조각의 끝은 실제 출력의 가운데라서 "끝" 으로 보여 주면
 *   안 되고 버린 양도 모른다 — 원문의 앞 64KiB(끝 CUT_MARGIN 은 빼고)를 가린 것만 남기고 끝이 없다고 적는다.
 */
export function capOutput(raw: string, end: boolean | CoreTail = true) {
  const text = redactSecrets(raw);
  const bytes = Buffer.from(text, "utf8");
  if (end === true) {
    if (bytes.length <= OUTPUT_HEAD + OUTPUT_TAIL) return { text, cut: false };
    // UTF-8 글자 가운데서 자르지 않는다.
    const head = charFloor(bytes, OUTPUT_HEAD);
    const tail = charCeil(bytes, bytes.length - OUTPUT_TAIL);
    return {
      text:
        bytes.subarray(0, head).toString("utf8") +
        `\n... [${tail - head} bytes omitted] ...\n` +
        bytes.subarray(tail).toString("utf8"),
      cut: true,
    };
  }
  const original = Buffer.from(raw, "utf8");
  if (end === false) {
    const head = coreHead(original, bytes, OUTPUT_HEAD + OUTPUT_TAIL).text;
    return {
      text:
        head +
        `\n... [only the first ${Buffer.byteLength(head)} bytes are shown: this stream was longer than ${CORE_OUTPUT_CAP} bytes and Dolgate kept only its beginning, so the end of the output is missing. Re-run with tail, head or grep to read other parts] ...\n`,
      cut: true,
    };
  }
  const head = coreHead(original, bytes, OUTPUT_HEAD);
  const tail = coreTail(Buffer.from(end.tail, "utf8"));
  const omitted = Math.max(0, end.bytes - head.bytes - tail.bytes);
  return {
    text:
      head.text +
      `\n... [${head.exact && tail.exact ? "" : "about "}${omitted} bytes omitted] ...\n` +
      tail.text,
    cut: true,
  };
}
/**
 * 코어가 준 한 스트림의 끝을 capOutput 의 end 로 바꾼다. 새 코어는 잘린 스트림마다 표시(*Truncated)를 준다 — 하나라도
 * 있으면 표시 없는 스트림은 다 받은 것이다. 표시가 하나도 없는데 truncated 면 옛 코어다: 상한만큼 온 스트림을 잘린
 * 것으로 짐작한다(가리기 전 길이로). 이 짐작은 다른 스트림만 잘렸을 때 틀리므로 옛 코어에서만 쓴다.
 */
function streamEnd(
  r: CoreRunCommandResult,
  stream: "stdout" | "stderr",
): boolean | CoreTail {
  if (r.stdoutTruncated !== true && r.stderrTruncated !== true)
    return !(r.truncated && Buffer.byteLength(r[stream]) >= CORE_OUTPUT_CAP);
  const [cut, tail, bytes] =
    stream === "stdout"
      ? [r.stdoutTruncated, r.stdoutTail, r.stdoutBytes]
      : [r.stderrTruncated, r.stderrTail, r.stderrBytes];
  if (cut !== true) return true;
  // 끝부분은 가리기 전 원문 그대로 넘긴다 — capOutput 이 앞부분과 따로 가린다.
  return typeof tail === "string" && typeof bytes === "number"
    ? { tail, bytes }
    : false;
}
interface FailureContext {
  list: boolean;
  /** 접속 단계에서 실패했다. */
  connection?: boolean;
  /** 코어 코드 그대로(not_a_file, failure 등 이유보다 자세하다). */
  code?: string;
  /** 코어의 단계 이름(source_*, target_*). */
  operation?: string;
  source?: string;
  uncertain?: boolean;
}
const browse =
  "Call list_files without remotePath to see the SFTP home, then use the absolute paths it returns (SFTP paths can differ from shell paths).";
/** 실패 뒤 에이전트가 할 일. Dolgate 가 원인을 아는 만큼 구체적으로 만든다. list_files 를 볼 수 있는 것은 원격뿐이다. */
export function nextStep(reason: string, f: FailureContext) {
  // 목록은 requestId 없이도 부를 수 있다 — 새 값은 넘겼을 때만 필요하다.
  const retry = f.list
    ? "retry (with a new requestId if you passed one)"
    : "retry with a new requestId";
  switch (reason) {
    case "not_found":
      return f.source === "local"
        ? "localPath (or its folder) was not found on the Dolgate computer. Check the path."
        : "remotePath was not found. " + browse;
    case "permission_denied":
      return f.source === "local"
        ? "Dolgate cannot access localPath on this computer. Choose another localPath or ask the user to fix its permissions."
        : "The SSH user cannot access this remote path. Choose a path it can use or ask the user to fix the permissions. " +
            browse;
    case "not_a_directory":
      if (f.list)
        return "remotePath is a file, not a directory. List its parent directory instead.";
      if (f.source === "local")
        return "A folder in localPath is a file on the Dolgate computer. Choose another localPath.";
      return f.source === "remote"
        ? "A folder in remotePath is actually a file. Check the path with list_files."
        : "A folder in remotePath or localPath is actually a file. Check both paths.";
    case "is_a_directory":
      if (f.source === "local")
        return "localPath is a directory on the Dolgate computer. Only single regular files can be transferred, so choose a file.";
      return f.source === "remote"
        ? "remotePath is a directory. Only single regular files can be transferred. Use a file path, or list the directory with list_files."
        : "The path is a directory. Only single regular files can be transferred, so use a file path.";
    case "destination_exists":
      return "Dolgate never overwrites files. Choose a destination path that does not exist yet.";
    case "read_only":
      return "The destination file system is read-only. Choose another destination.";
    case "no_space":
      return "The destination is out of space or over its quota. Free up space or choose another destination.";
    case "connection_lost":
      if (f.uncertain)
        return "The connection dropped while the file was being published, so it may or may not exist at remotePath. Check with list_files before retrying with a new requestId.";
      if (f.connection)
        return `The connection was reset while Dolgate was connecting to this host. Check that it is reachable, then ${retry}.`;
      return f.list
        ? `The connection dropped before the listing finished. Check that the host is reachable, then ${retry}.`
        : "The connection dropped and the transfer did not finish. Retry with a new requestId.";
    case "timeout":
      return `The host did not respond in time. Check that it is reachable, then ${retry}.`;
    case "credentials_required":
      return `The saved password or key for this host or one of its jump hosts is missing or was rejected. Ask the user to fix the saved credentials in Dolgate, then ${retry}.`;
    case "authentication_timeout":
      return `Nobody finished connecting to this host in Dolgate within 5 minutes (a password, sign-in code, host key, tailnet or AWS sign-in was waiting for the user). Ask the user to be at the Dolgate window, then ${retry}.`;
    case "exit_code_unknown":
      return "This host's connection is a terminal without a command channel (mosh or AWS SSM shell) and its shell does not report when a command ends, so Dolgate waited for the timeout and returned what the terminal showed. The exit code is unknown. Check the outcome with another command if it matters.";
    case "connection_cancelled":
      return "The user closed the connection tab in Dolgate, so the connection was cancelled. Ask the user before trying again.";
    case "shell_unavailable":
      return "This account cannot open a shell on this host (its shell ends right after login, for example nologin), so Dolgate cannot run commands there. File tools still work through a separate SFTP connection. Tell the user if commands are needed.";
    case "files_need_login":
      return "This connection (mosh or AWS SSM shell) cannot carry SFTP, and a separate SFTP connection to this host asks for a sign-in code that Dolgate cannot answer for file transfers. Use run_command for file work on this host, or ask the user to transfer the file in Dolgate.";
    case "unsupported":
      if (f.connection)
        return "This host does not offer the SFTP subsystem. Use run_command for file work on this host, or ask the user to enable SFTP on the server.";
      if (f.code === "not_a_file")
        return "Only regular files can be transferred, not devices, sockets or pipes.";
      if (f.operation === "target_link")
        return f.source === "local"
          ? "Dolgate saves downloads with a hard link so it never overwrites a file, and the file system of localPath does not support hard links. Choose a localPath on another disk, for example under the home folder."
          : "Dolgate publishes uploads with a hard link (hardlink@openssh.com) so it never overwrites a file, and this SFTP server or its file system does not support that. Upload to a file system that supports hard links, or ask the user to transfer the file in Dolgate's SFTP panel.";
      return "The server does not support this SFTP operation. Known causes: the host has no SFTP subsystem, or the hard link Dolgate uses to avoid overwriting files is not supported by the server or the local file system.";
    case "sudo_password_required":
      return "sudo on this host needs a password, and Dolgate has none to give it. The command did not run. Read message for what sudo said, and tell the user.";
    case "sudo_refused":
      return "sudo refused to run the command, so it did not run. Read message for what sudo said: the password may be wrong, or this account may not be allowed to use sudo on this host. Tell the user before trying again.";
    case "sudo_cancelled":
      return "The user closed Dolgate's sudo password window, so the command did not run. Ask the user before trying again.";
    case "sudo_timeout":
      return "Nobody entered the sudo password in Dolgate's window within 5 minutes, so the command did not run. Ask the user to be ready to enter it, then retry with a new requestId.";
    case "execution_failed":
      if (f.connection)
        return `Dolgate could not connect to this host. Read message for the cause (authentication, network or host key), ask the user to check the host in Dolgate, then ${retry}.`;
      if (f.code === "failure")
        return f.list
          ? `The SFTP server reported a generic failure (SSH_FX_FAILURE) without a cause. Check remotePath with run_command (for example ls -ld), then ${retry}.`
          : "The SFTP server reported a generic failure (SSH_FX_FAILURE) without a cause. Common causes are a full disk or quota, a read-only file system or an invalid file name. Check the destination with run_command (for example df -h and ls -ld) before retrying with a new requestId.";
      return `Read message for the cause, then ${retry}.`;
  }
  return undefined;
}
/** 코어가 sudo 로 명령을 시작하지 못했다고 알린 오류(sshcmd.ErrSudoPasswordUnavailable·ErrSudoRefused)의 이유. */
function sudoReason(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message === "sudo password unavailable") return "sudo_password_required";
  if (message === "sudo refused the replayed password") return "sudo_refused";
}
/**
 * sudo 가 비밀번호가 아니라 이 계정에 허락하지 않아서 거절했다(sudoers 에 없음·그 명령은 안 됨·tty 필요) — 비밀번호를
 * 물어도 소용없다. 코어의 SFTP sudo 판정(classifySudoFailure)과 같은 문구다.
 */
function sudoNotAllowed(said: string) {
  return /not in the sudoers|may not run sudo|is not allowed to execute|a terminal is required|must have a tty/i.test(
    said,
  );
}
/** 활동 목록에 보이는 명령. root 로 돌린 명령은 sudo 를 붙여 보인다. */
export function shownCommand(a: { command: string; sudo?: boolean }) {
  return (a.sudo ? "sudo " : "") + a.command;
}
/** 접속 단계 실패의 이유. 파일 시스템 이유(권한 등)로 읽지 않는다 — 인증 실패가 permission_denied 로 보이면 엉뚱한 곳을 고친다. */
function connectionReason(error: unknown, message: string) {
  const { failure } = coreErrorCodesOf(error);
  if (
    awsDiagnosticOf(error)?.reasonCode === "sftp-subsystem-failed" ||
    /subsystem request failed/i.test(message)
  )
    return "unsupported";
  if (failure === "timeout" || /timed out|i\/o timeout/i.test(message))
    return "timeout";
  if (failure === "reset") return "connection_lost";
  return "execution_failed";
}
/** 연결 실패가 난 단계(에이전트가 읽는다). 앱의 원인 코드(연결 단계 화면과 같은 분류)로 정한다. */
const failureStages: Partial<Record<ConnectionFailureCode, string>> = {
  "dns-unresolved": "dns",
  refused: "network",
  "no-route": "network",
  reset: "network",
  timeout: "network",
  "address-in-use": "network",
  "host-key-declined": "host_key",
  "host-key-untrusted": "host_key",
  "certificate-declined": "host_key",
  "certificate-undecided": "host_key",
  "auth-rejected": "authentication",
  "account-auth-rejected": "authentication",
  "account-required": "authentication",
  "account-disabled": "authentication",
  "account-locked": "authentication",
  "agent-unreachable": "authentication",
  "logon-denied": "authentication",
  "password-required": "authentication",
  "password-expired": "authentication",
  "password-truncated": "authentication",
  "tailnet-expired": "tailscale",
  "tailnet-mismatch": "tailscale",
  "tailnet-needs-approval": "tailscale",
  "tailnet-needs-auth": "tailscale",
  "aws-auth": "aws",
  "aws-permission": "aws",
  cancelled: "cancelled",
};
/**
 * 다시 해 볼 만한지: later(잠시 뒤 그대로 다시 하면 될 수 있다), credentials(저장한 비밀번호·키를 사용자가 고쳐야 한다),
 * user(사용자가 Dolgate·브라우저에서 먼저 할 일이 있다), settings(호스트 설정을 고쳐야 한다), no(사용자가 그만뒀다).
 */
const failureRetries: Partial<Record<ConnectionFailureCode, string>> = {
  refused: "later",
  "no-route": "later",
  reset: "later",
  timeout: "later",
  "auth-rejected": "credentials",
  "account-auth-rejected": "credentials",
  "account-required": "credentials",
  "password-required": "credentials",
  "password-truncated": "credentials",
  "logon-denied": "credentials",
  "host-key-untrusted": "user",
  "certificate-undecided": "user",
  "tailnet-needs-auth": "user",
  "tailnet-needs-approval": "user",
  "tailnet-expired": "user",
  "aws-auth": "user",
  "password-expired": "user",
  "account-locked": "user",
  "account-disabled": "user",
  "agent-unreachable": "user",
  "dns-unresolved": "settings",
  "tailnet-mismatch": "settings",
  "address-in-use": "settings",
  "aws-permission": "settings",
  cancelled: "no",
  "host-key-declined": "no",
  "certificate-declined": "no",
};
/** 원인별로 에이전트가 할 일. 없는 원인은 예전 안내(원문을 읽으라)를 쓴다. */
const failureSteps: Partial<Record<ConnectionFailureCode, string>> = {
  "dns-unresolved":
    "Dolgate could not resolve this host's address (DNS). Ask the user to check the host's address in Dolgate.",
  refused:
    "The host refused the connection on its SSH port: the SSH server may be down or listening on another port. Check with the user, then retry later.",
  "no-route":
    "There is no network route to this host (VPN, tailnet or network down?). Ask the user to check the network, then retry later.",
  reset:
    "The connection was reset while connecting. It is often temporary; retry later.",
  timeout:
    "The host did not answer in time (it may be down, or a firewall or VPN is in the way). Retry later, or ask the user to check that it is reachable.",
  "host-key-untrusted":
    "This host's key is not trusted yet. Ask the user to connect to it in Dolgate once and confirm the key, then retry.",
  "host-key-declined":
    "The user declined this host's key in Dolgate. Do not retry unless the user asks.",
  "auth-rejected":
    "The host rejected the saved credentials. Ask the user to fix the password or key for this host in Dolgate, then retry.",
  "password-required":
    "This host needs a password Dolgate does not have. Ask the user to save it in Dolgate, then retry.",
  "account-locked":
    "The account is locked on this host. Do not retry; tell the user.",
  "password-expired":
    "The account's password has expired on this host. Tell the user; they need to change it.",
  "agent-unreachable":
    "This host signs in with the SSH agent, and Dolgate could not reach it. Ask the user to start the SSH agent, then retry.",
  "tailnet-needs-auth":
    "The tailnet this host is reached through needs signing in. Ask the user to sign in to it in Dolgate, then retry.",
  "tailnet-needs-approval":
    "This computer is waiting for approval in the tailnet. Ask the user to approve it in the tailnet's admin console, then retry.",
  "tailnet-expired":
    "This computer's tailnet login expired. Ask the user to sign in to the tailnet again in Dolgate, then retry.",
  "tailnet-mismatch":
    "The tailnet Dolgate signed in to is not the one this host is in. Ask the user to check the host's tailnet in Dolgate.",
  "aws-auth":
    "The AWS sign-in for this host is missing or expired. Ask the user to sign in to AWS in Dolgate, then retry.",
  "aws-permission":
    "The AWS account lacks a permission this connection needs. Read message for which one and tell the user.",
};
/**
 * 연결 실패의 원인: 앱이 연결 화면에 쓰는 분류(코드·단계·다시 해 볼 만한지)와 실패한 점프 호스트. 그 연결 시도가 남긴
 * 것만 쓴다 — 다시 붙어 보거나 로그인해 보지 않는다.
 */
function failureOf(
  error: unknown,
  message: string,
  host: HostRecord | null,
  hop: (hostId: string) => HostRecord | null | undefined,
) {
  const { failure } = coreErrorCodesOf(error);
  const depth = jumpDepthOfCoreError(error);
  const hopId =
    depth && host?.kind === "ssh" ? jumpHostIdAtDepth(host, depth) : null;
  const failed = hopId ? hop(hopId) : host;
  let { code } = getConnectionFailureReason(message, { failure });
  // SSH 인증 실패는 원인 코드가 따로 없다 — 앱이 비밀번호·키를 다시 물을지 정하는 판단(실패한 홉의 인증 방식으로)을 쓴다.
  if (
    code === "unknown" &&
    resolveCredentialRetryKind(failed ?? undefined, message) === "auth"
  )
    code = "auth-rejected";
  const retry =
    failureRetries[code] ??
    (classifyReconnect(message) === "transient" ? "later" : undefined);
  const out: { code: ConnectionFailureCode } & Record<string, unknown> = {
    code,
  };
  if (failureStages[code]) out.stage = failureStages[code];
  if (retry) out.retry = retry;
  if (hopId) out.jumpHost = { hostId: hopId, label: failed?.label };
  return out;
}
/** AWS SFTP 접속 실패에 붙는 진단(단계, 원인 코드, 원문). */
function awsDiagnosticOf(error: unknown) {
  return (
    error as {
      awsSftpDiagnostic?: {
        reasonCode?: AwsSftpDiagnosticReasonCode;
        message?: string;
      };
    } | null
  )?.awsSftpDiagnostic;
}
/**
 * 호스트가 바뀌었는지 볼 때 쓰는 값: 어디에 누구로 붙는지(주소·포트·사용자·경유·전송 방식 등). 보이는 것(이름·태그·
 * 그룹·메모 등)과 인증 방법·저장한 비밀은 뺀다 — 연결 화면은 사람이 넣은 비밀번호로 로그인하면 그것을 호스트에 저장하고
 * 인증 방식을 바꾸는데, 그래도 같은 호스트다(넣으면 사람이 MCP 연결을 마치자마자 "호스트가 바뀜" 으로 끊긴다).
 */
function routeOf(record: HostRecord) {
  const route: Record<string, unknown> = { ...record };
  for (const key of [
    "updatedAt",
    "createdAt",
    "detectedOs",
    "favorite",
    "tags",
    "groupName",
    "label",
    "notes",
    "terminalThemeId",
    "secretRef",
    "authType",
    "privateKeyPath",
    "certificatePath",
  ])
    delete route[key];
  return route;
}
export class DesktopBackend implements Backend {
  links = new Map<string, Link>();
  /** 메인 창에 부탁하고 아직 붙지 않은 연결. 요청 번호로 찾는다. */
  private readonly requests = new Map<
    string,
    {
      link: Link;
      resolve: (sessionId: string) => void;
      reject: (error: unknown) => void;
      /** 코어가 알린 마지막 오류의 원인 코드와 실패한 점프 단계(메인 창은 실패 문구만 알린다). */
      failure?: string;
      jumpDepth?: number;
    }
  >();
  private commandSlots = new Slots(10);
  private fileSlots = new Slots(3);
  /**
   * 셸을 쓸 수 없는 계정(로그인하자마자 셸이 끝난다 — nologin 등)으로 밝혀진 호스트(도장). 이 앱이 켜져 있는 동안
   * 그 호스트의 파일 작업은 따로 연 SFTP 로 하고, 명령은 터미널을 다시 열지 않고 바로 실패한다. 호스트를 고치면 도장이
   * 바뀌어 다시 본다.
   */
  private readonly shellless = new Set<string>();
  /** 앱의 저장 데이터를 다루는 도구(포트포워딩 규칙·호스트·그룹·스니펫) — 연결 없이 화면과 같은 함수를 부른다. */
  private readonly data: DataTools;
  /** 원격 화면(RDP·VNC)을 다루는 도구. */
  private readonly desktop?: DesktopTools;
  constructor(
    private ctx: MainIpcContext,
    private windows?: McpWindows,
    screens?: Pick<DesktopToolsOptions, "adapters" | "control" | "toJpeg">,
  ) {
    ctx.coreManager?.mcpSessionListeners?.add((event) => this.onSession(event));
    this.data = new DataTools(ctx, windows, () =>
      hash(this.account(), this.ctx.authService?.getState().session?.user.id),
    );
    if (screens)
      this.desktop = new DesktopTools({
        ...screens,
        windows,
        host: (id) => {
          const host = this.ctx.vaults.getHost(id);
          return isDesktopHost(host) ? host : null;
        },
        hosts: () => this.ctx.vaults.listHosts().filter(isDesktopHost),
        access: (hostId) => this.accessOf(hostId),
        describe: (hostId) => this.describe(hostId),
        connectionFailed: (j, message) => this.connectionFailure(j, new Error(message), false),
      });
  }
  private accessOf(hostId: string) {
    return mcpHostAccessOf(this.ctx.vaults, this.ctx.mcpHostRules?.list()).host(hostId).access;
  }
  target(name: string, a: Args, caller?: Caller): Target | undefined {
    if (isDesktopTool(name)) {
      if (!this.desktop) throw new Fault("tool_unavailable");
      const hostId = this.desktop.hostId(name, a, caller);
      return { ...this.describe(hostId), hostId };
    }
    const target = this.data.target(name, a);
    // 명령과 파일은 SSH 로 붙는 호스트만 된다.
    if (!target && !supported(this.ctx.vaults.getHost(a.hostId))) throw new Fault("host_unavailable");
    return target;
  }
  /** 새 작업을 받을지(MCP 호스트 권한) — 막은 호스트의 작업은 만들기 전에 거절한다. */
  admit(name: string, a: Args, caller?: Caller) {
    if (isDataTool(name)) {
      this.data.admit(name, a);
      return;
    }
    const hostId = isDesktopTool(name) ? this.desktop?.hostId(name, a, caller) : a.hostId;
    if (hostId && this.accessOf(hostId) === "block") throw hostBlocked();
  }
  vaultOpen(vaultId: string | undefined) {
    return this.data.vaultOpen(vaultId);
  }
  /** 바로 답하는 읽기(list_hosts 와 데이터 목록). */
  read(name: string, a: Args, account: string) {
    if (name === "list_hosts") return this.hosts(a, account);
    if (this.desktop && name.startsWith("desktop_")) return this.desktop.read(name, a, account);
    const result = this.data.read(name, a, account);
    if (!result) throw new Fault("tool_unavailable");
    return result;
  }
  /**
   * MCP 작업 하나를 로그 한 줄로 남긴다(분류 mcp, 종류 mcp-operation). 시작할 때 쓰고 끝나면 같은 줄을 고친다 — MCP
   * 화면의 활동이 다시 켠 뒤에도 이 로그로 기록을 보인다. 명령은 비밀값을 가리고, 출력은 넣지 않는다.
   */
  record(j: Job) {
    const logs = this.ctx.activityLogs;
    if (!logs?.upsertAppend) return;
    // 보기만 한 것은 활동에만 보인다. 조작마다 여러 번이라, 남기면 로그의 다른 기록을 밀어낸다.
    if (j.name === "desktop_screenshot" || j.name === "desktop_wait") return;
    const r = j.result;
    const ssh = j.name === "run_command";
    const text = (value: unknown) =>
      typeof value === "string" && value ? redactSecrets(value).slice(0, 2048) : undefined;
    const remotePath =
      !ssh && !j.data && !isDesktopTool(j.name)
        ? text(j.args.remotePath || (r?.sftpHome as string | undefined))
        : undefined;
    const message = text(r?.message);
    const displayMessage = text(r?.displayMessage);
    const metadata: McpOperationLogMetadata = {
      operationId: j.operationId,
      tool: j.data && j.args.action ? `${j.name}_${j.args.action}` : j.name,
      agent: j.caller.program,
      ...(j.data ? {} : { host: j.stamp, hostId: j.hostId }),
      label: j.label,
      ...(j.vaultId ? { vaultId: j.vaultId } : {}),
      ...(j.subject ? { subject: j.subject } : {}),
      status: operationStatus(j.state, !!j.end),
      state: j.state,
      ...(j.reason ? { reason: j.reason } : {}),
      ...(message ? { message } : {}),
      ...(displayMessage ? { displayMessage } : {}),
      ...(ssh ? { command: redactSecrets(shownCommand(j.args)) } : {}),
      ...(ssh && typeof r?.exitCode === "number" ? { exitCode: r.exitCode } : {}),
      ...(remotePath ? { remotePath } : {}),
      ...(j.bytesCompleted !== undefined ? { bytes: j.bytesCompleted } : {}),
      ...(j.bytesTotal !== undefined ? { total: j.bytesTotal } : {}),
      startedAt: j.start,
      ...(j.end ? { endedAt: j.end } : {}),
      ...(j.change ? { change: j.change } : {}),
      ...(j.changes?.length ? { changes: j.changes } : {}),
      ...(j.steps?.length ? { steps: j.steps } : {}),
    };
    // 작업마다 두 번(받을 때·끝날 때) 쓴다 — 파일 전체를 다시 쓰지 않는 길로.
    logs.upsertAppend(
      operationLogRecord(metadata, describeMcpAgent(j.caller.program).name, new Date().toISOString()),
    );
  }
  /** 로그에 남은 MCP 작업(이 계정의 것, 최근 것부터). MCP 화면의 활동이 앱을 다시 켠 뒤에도 보인다. */
  pastOperations(limit = 1000): McpOperationLogMetadata[] {
    const logs = this.ctx.activityLogs;
    if (!logs?.listOfKind) return [];
    const operations: McpOperationLogMetadata[] = [];
    for (const record of logs.listOfKind("mcp-operation", limit))
      if (isOperationMetadata(record.metadata)) operations.push(record.metadata);
    return operations;
  }
  /** 창이 부탁받은 포트포워딩을 켜지 못했다. */
  portForwardFailed(ruleId: string, message: string) {
    this.data.portForwardFailed(ruleId, message);
  }
  describe(id: string) {
    const host = this.ctx.vaults.getHost(id);
    if (!supported(host) && !isDesktopHost(host)) throw new Fault("host_unavailable");
    // 원격 화면은 어디로 어떻게 붙는지만 본다. 붙는 동안에도 호스트가 고쳐진다(인증서를 믿으면 지문이 저장된다).
    const connection = isDesktopHost(host) ? [host.id, placeOf(host)] : routeOf(host);
    const vaultId = this.ctx.vaults.scopeOfHost(id).id;
    const hops =
      host.kind === "ssh"
        ? normalizeJumpHostIds(host.jumpHostIds, host.jumpHostId).map((hop) => {
            const record = this.ctx.vaults.getHostInSameVault(host.id, hop);
            return record ? routeOf(record) : null;
          })
        : [];
    return {
      label: host.label,
      vaultId,
      stamp: hash(
        this.account(),
        this.ctx.authService?.getState().session?.user.id,
        vaultId,
        host.kind === "aws-ec2"
          ? [
              host.id,
              host.awsProfileId ?? host.awsProfileName,
              host.awsRegion,
              host.awsInstanceId,
              !!host.awsSsmServerProxyEnabled,
            ]
          : connection,
        hops,
      ),
    };
  }
  account() {
    return this.ctx.settings.get().serverUrl;
  }
  hasTarget(target: string) {
    return (
      this.ctx.vaults
        .listHosts()
        .some(
          (h) =>
            (supported(h) || isDesktopHost(h)) &&
            hash(h.id, this.ctx.vaults.scopeOfHost(h.id).id) === target,
        ) || this.data.hasVaultTarget(target)
    );
  }
  hosts(a: Args, account: string) {
    // 안내문이 개인/팀 호스트를 구분하라고 하므로 볼트를 함께 알린다(팀은 이름까지). 모든 종류를 보이고, 어느 도구를 쓸 수
    // 있는지는 capabilities 로 알린다(명령·파일은 SSH 로 붙는 호스트만, 호스트 설정은 모두).
    const teams = new Map(
      (this.ctx.teams?.list() ?? []).map((team) => [team.id, team.name]),
    );
    // 막은 호스트는 에이전트에게 없는 것처럼 뺀다. 매번 확인 호스트는 연결할 때 사용자에게 묻는다고 알린다.
    const access = mcpHostAccessOf(this.ctx.vaults, this.ctx.mcpHostRules?.list());
    // 읽을 메모가 있는 그룹 — 그 안의 호스트에도 메모가 있다고 알린다(get_host 가 함께 돌려준다).
    const noted = new Set<string>();
    for (const scope of this.ctx.vaults.listScopes())
      for (const group of scope.groups.list())
        if (group.notes?.text && access.group(scope.id, group.path).access !== "block")
          noted.add(scope.id + "\0" + group.path);
    const hasNotes = (host: HostRecord, vaultId: string) => {
      if (host.notes?.text) return true;
      for (let path = normalizeGroupPath(host.groupName); path; path = getParentGroupPath(path))
        if (noted.has(vaultId + "\0" + path)) return true;
      return false;
    };
    const rows = this.ctx.vaults
      .listHosts()
      .filter((h) => access.host(h.id).access !== "block")
      .map((h) => {
        const scope = this.ctx.vaults.scopeOfHost(h.id).id;
        const remote = supported(h);
        const info =
          h.kind === "ssh" || h.kind === "rdp" || h.kind === "vnc"
            ? {
                address: h.hostname,
                port: h.port,
                ...(h.kind === "ssh" ? { username: h.username } : {}),
              }
            : h.kind === "aws-ec2"
              ? {
                  address: h.awsPrivateIp ?? h.awsInstanceId,
                  port: getAwsEc2HostSshPort(h),
                  username: h.awsSshUsername,
                  description: h.awsInstanceName,
                }
              : h.kind === "warpgate-ssh"
                ? {
                    address: h.warpgateSshHost,
                    port: h.warpgateSshPort,
                    username: h.warpgateUsername,
                    description: h.warpgateTargetName,
                  }
                : h.kind === "aws-ecs"
                  ? { description: h.awsEcsClusterName }
                  : h.kind === "serial"
                    ? {
                        address:
                          h.transport === "local"
                            ? (h.devicePath ?? undefined)
                            : (h.host ?? undefined),
                        ...(h.transport === "local" ? {} : { port: h.port }),
                      }
                    : {};
        return {
          connected: remote
            ? this.links.size > 0 && !!this.links.get(this.describe(h.id).stamp)?.id
            : !!this.desktop?.isConnected(h.id),
          hostId: h.id,
          label: h.label,
          kind: h.kind,
          os: h.detectedOs,
          group: h.groupName,
          tags: h.tags,
          vaultId: scope,
          vault:
            scope === PERSONAL_VAULT_ID
              ? { kind: "personal" }
              : { kind: "team", name: teams.get(scope) },
          capabilities: [
            ...(remote
              ? ["run_command", "list_files", "upload_file", "download_file"]
              : this.desktop && isDesktopHost(h)
                ? ["desktop_connect"]
                : []),
            "get_host",
            "save_host",
          ],
          ...(access.host(h.id).access === "ask" ? { access: "ask" } : {}),
          ...(hasNotes(h, scope) ? { hasNotes: true } : {}),
          ...info,
        };
      })
      .filter(
        (h) =>
          (!a.group ||
            h.group === a.group ||
            h.group?.startsWith(a.group + "/")) &&
          (!a.tag || h.tags?.includes(a.tag)) &&
          (!a.search ||
            [h.label, h.address, h.description].some((v) =>
              v?.toLowerCase().includes(a.search!.toLowerCase()),
            )),
      );
    return page(rows, a, (h) => h.label + "\0" + h.hostId, account);
  }
  /** 메인 창이 알려 준 연결 화면의 상태 — 사람을 기다리면 그 이유다. */
  noteConnectionState(requestId: string, waiting: string | null) {
    if (this.desktop?.noteConnectionState(requestId, waiting)) return;
    const pending = this.requests.get(requestId);
    if (pending) pending.link.waiting = waiting ?? undefined;
  }
  /**
   * 메인 창이 연결을 끝냈다고 알렸다 — 실패했거나(실패 화면이 그 탭에 남는다) 사용자가 탭을 닫았다. 붙은 것은
   * 코어가 알린다(onSession).
   */
  connectionEnded(
    requestId: string,
    outcome: "failed" | "cancelled",
    message?: string,
  ) {
    if (this.desktop?.connectionEnded(requestId, outcome, message)) return;
    const pending = this.requests.get(requestId);
    if (!pending) return;
    this.requests.delete(requestId);
    pending.reject(
      outcome === "cancelled"
        ? new Fault("connection_cancelled", {
            source: "connection",
            nextStep: nextStep("connection_cancelled", { list: false }),
          })
        : Object.assign(new Error(message || "Connection failed"), {
            ...(pending.failure ? { coreFailure: pending.failure } : {}),
            ...(pending.jumpDepth ? { jumpDepth: pending.jumpDepth } : {}),
          }),
    );
  }
  /** 메인 창이 사라졌다(닫힘·다시 읽기·충돌) — 그 창에 부탁한 연결은 더 진행되지 않는다. */
  connectionsInterrupted(requestIds: Iterable<string>) {
    for (const requestId of requestIds)
      this.connectionEnded(
        requestId,
        "failed",
        "The Dolgate window that was connecting to this host closed or reloaded.",
      );
  }
  /**
   * 코어가 알린 MCP 연결의 붙음·끊김. 붙음에는 가져갔는지를 돌려준다 — 아무도 기다리지 않는 연결(그사이 그만뒀다)은
   * 코어가 가리지 않고 보통 탭처럼 닫는다.
   */
  private onSession(event: McpSessionEvent): boolean {
    if (event.type === "error") {
      // 붙기 전의 실패는 메인 창이 문구만 알린다 — 코어가 준 원인 코드와 실패한 점프 단계를 기억해 둔다.
      const pending = this.requests.get(event.requestId);
      if (pending) {
        pending.failure = event.failure;
        pending.jumpDepth = event.jumpDepth;
      }
    }
    if (event.type === "connected") {
      const pending = this.requests.get(event.requestId);
      if (pending) {
        this.requests.delete(event.requestId);
        pending.resolve(event.sessionId);
        return true;
      }
      return [...this.links.values()].some((l) => l.id === event.sessionId);
    }
    // 끊긴 연결은 버린다. 다음 요청이 새로 연결한다. 붙기 전의 실패는 메인 창이 끝을 알린다(다시 물을 수 있다).
    for (const link of [...this.links.values()]) {
      if (link.id !== event.sessionId) continue;
      if (
        event.type === "closed" &&
        link.commands === "exec" &&
        !link.used &&
        link.openedAt !== undefined &&
        Date.now() - link.openedAt < SHELL_EXIT_MS
      ) {
        this.toFilesOnly(link);
        continue;
      }
      this.drop(link);
    }
    return false;
  }
  /**
   * 로그인하자마자 셸이 저절로 끝났다 — 셸을 쓸 수 없는 계정이다(nologin 등). 이 연결을 파일 전용으로 바꾼다: 파일은
   * 따로 연결해서 옮기고(그 위에서 연 SFTP 는 세션과 함께 닫혔다), 명령은 바로 실패한다.
   */
  private toFilesOnly(link: Link) {
    this.shellless.add(link.key);
    link.id = undefined;
    link.commands = "none";
    link.files = "separate";
    link.sftp = undefined;
    link.ready = Promise.resolve("");
  }
  /** 메인 창에 연결을 부탁하고, 붙으면 그 세션을 준다. */
  private requestConnection(link: Link): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (!this.windows) {
        reject(new Fault("tool_unavailable"));
        return;
      }
      const signal = link.controller.signal;
      const stop = () => {
        if (this.requests.get(link.requestId)?.link !== link) return;
        this.requests.delete(link.requestId);
        this.windows?.cancelConnection(link.requestId);
        reject(signal.reason ?? new Fault("cancelled"));
      };
      if (signal.aborted) {
        reject(signal.reason ?? new Fault("cancelled"));
        return;
      }
      this.requests.set(link.requestId, {
        link,
        resolve: (sessionId) => {
          signal.removeEventListener("abort", stop);
          resolve(sessionId);
        },
        reject: (error) => {
          signal.removeEventListener("abort", stop);
          reject(error);
        },
      });
      signal.addEventListener("abort", stop, { once: true });
      this.windows.openConnection({
        requestId: link.requestId,
        hostId: link.hostId,
      });
    });
  }
  /**
   * 매번 확인 — 이 호스트에 연결해도 되는지 사람에게 묻는다(작은 요청 창과 MCP 화면). 허용하면 이 연결이 끊길 때까지 다시
   * 묻지 않는다. 거부했거나 5분 안에 답이 없으면 connection_denied, 이 연결을 기다리던 작업이 모두 그만두면 그만둔다.
   */
  private async confirm(link: Link, j: Job) {
    const signal = link.controller.signal;
    if (!this.windows?.confirmConnection) throw new Fault("tool_unavailable");
    link.waiting = "connect_confirm";
    try {
      const answer = await this.windows.confirmConnection(
        { hostId: link.hostId, host: link.label, program: j.caller.program },
        signal,
      );
      if (signal.aborted) throw signal.reason ?? new Fault("cancelled");
      if (answer !== "allow") throw connectionDenied(answer);
    } finally {
      if (link.waiting === "connect_confirm") link.waiting = undefined;
    }
  }
  /**
   * 이 호스트의 연결을 잡는다(쓰는 작업 수를 센다). 없으면 메인 창에 부탁해 연다. 열린 연결이 MAX_LINKS 개면 가장
   * 오래 쓰지 않은 것을 닫고, 모두 일하는 중이면 하나가 쉴 때까지 기다린다.
   */
  private async hold(j: Job, h: SftpCompatibleHostRecord): Promise<Link> {
    for (;;) {
      this.sweep();
      const existing = this.links.get(j.stamp);
      if (existing) {
        existing.users++;
        return existing;
      }
      if (this.links.size < MAX_LINKS) break;
      const idle = [...this.links.values()]
        .filter((l) => !l.users)
        .sort((a, b) => a.last - b.last)[0];
      if (idle) {
        this.drop(idle);
        break;
      }
      await wait(250, undefined, { signal: j.controller.signal });
    }
    const link = this.newLink(j, h);
    link.users++;
    this.links.set(link.key, link);
    return link;
  }
  private newLink(j: Job, h: SftpCompatibleHostRecord): Link {
    const key = j.stamp;
    // EC2 의 SSH 사용자·포트는 도장에 없다(붙을 때 정해지기도 한다) — 붙은 뒤의 값을 적어 두고, 바뀌면 이 연결을 버린다.
    let target: string | undefined;
    const ec2Target = () => {
      const record = this.ctx.vaults.getHost(h.id);
      return record?.kind === "aws-ec2"
        ? hash(record.awsSshUsername, getAwsEc2HostSshPort(record))
        : undefined;
    };
    const link: Link = {
      key,
      hostId: h.id,
      label: j.label,
      requestId: randomUUID(),
      controller: new AbortController(),
      users: 0,
      last: Date.now(),
      agents: new Set(),
      commands: "exec",
      files: "attach",
      slots: new Slots(3),
      valid: () => {
        try {
          return (
            this.describe(h.id).stamp === key &&
            (target === undefined || ec2Target() === target)
          );
        } catch {
          return false;
        }
      },
      ready: Promise.resolve(""),
    };
    // 매번 확인 호스트 — 연결하기 전에 사람에게 묻는다. 이 연결을 기다리는 작업 모두가 같은 물음을 기다린다.
    const confirmed =
      mcpHostAccessOf(this.ctx.vaults, this.ctx.mcpHostRules?.list()).host(h.id).access === "ask"
        ? this.confirm(link, j)
        : null;
    if (this.shellless.has(key)) {
      // 셸을 쓸 수 없는 계정이다 — 터미널을 열지 않고 파일만 따로 연결해서 옮긴다.
      link.commands = "none";
      link.files = "separate";
      if (!confirmed) {
        link.openedAt = Date.now();
        return link;
      }
      link.ready = confirmed.then(() => {
        link.openedAt = Date.now();
        return "";
      });
      link.ready.catch(() => {
        if (this.links.get(key) === link && link.openedAt === undefined)
          this.links.delete(key);
      });
      return link;
    }
    link.ready = (confirmed ?? Promise.resolve())
      .then(() => this.requestConnection(link))
      .then((sessionId) => {
      if (this.links.get(key) !== link || !link.valid()) {
        this.ctx.coreManager.disconnect(sessionId);
        throw new Fault("access_denied");
      }
      target = ec2Target();
      link.id = sessionId;
      link.openedAt = Date.now();
      link.waiting = undefined;
      const transport = this.ctx.coreManager.getSessionTransport(sessionId);
      if (
        transport === "mosh" ||
        transport === "aws-ssm" ||
        transport === "aws-ssm-server-proxy"
      )
        this.useTerminal(link, sessionId);
      else if (this.ctx.coreManager.sessionStatus(sessionId) === undefined) {
        // 붙었다는 알림을 받기도 전에 셸이 저절로 끝났다(끝났다는 알림이 먼저 지나갔다).
        this.toFilesOnly(link);
        return "";
      }
      return sessionId;
    });
    link.ready.catch(() => {
      if (this.links.get(key) === link && link.openedAt === undefined)
        this.links.delete(key);
    });
    return link;
  }
  /**
   * 명령 채널이 없는 연결(mosh·SSM 셸). 명령을 터미널에 친다. 셸 통합을 넣어 두고, 그 표시(OSC 133)가 보이면
   * 명령의 끝과 종료 코드를 안다.
   */
  private useTerminal(link: Link, sessionId: string) {
    link.commands = "typed";
    link.files = "separate";
    link.slots = new Slots(1);
    const core = this.ctx.coreManager;
    link.untap = core.tapSessionOutput(sessionId, (chunk) => {
      if (link.marks) return;
      if (Buffer.from(chunk).includes("\u001b]133;A")) link.marks = true;
    });
    void core.installShellIntegration(sessionId).catch(() => undefined);
  }
  /** 이 에이전트가 이 연결을 처음 쓴다 — 연결 시도 기록을 남긴다(연결 기록은 코어가 따로 남긴다). */
  private noteAgent(link: Link, j: Job) {
    if (link.agents.has(j.caller.program)) return;
    link.agents.add(j.caller.program);
    try {
      this.ctx.activityLogs.append(
        "info",
        "mcp",
        logMessage("mcp.log.connectAttempt", {
          agent: describeMcpAgent(j.caller.program).name,
          host: link.label,
        }),
        { hostId: link.hostId, actor: j.caller.program },
      );
    } catch {
      // 기록에 실패해도 작업은 한다.
    }
  }
  /**
   * 이 연결을 닫는다. 그 연결을 쓰던 작업은 닫힘 신호를 보고 끝난다. 같은 호스트에 새로 연 연결은 건드리지 않는다.
   */
  private drop(link: Link) {
    if (this.links.get(link.key) === link) this.links.delete(link.key);
    if (link.controller.signal.aborted) return;
    link.controller.abort(new Fault("cancelled"));
    link.untap?.();
    this.closeFiles(link);
    if (link.id) this.ctx.coreManager.disconnect(link.id);
  }
  /** 이 호스트 도장의 연결을 닫는다(MCP 화면의 연결 끊기·MCP 끄기). */
  close(key: string) {
    const link = this.links.get(key);
    if (link) this.drop(link);
    this.desktop?.close(key);
  }
  /** 모든 연결을 닫는다. 원격 화면은 에이전트가 연 것만 닫고 사용자의 탭에서는 떼기만 한다. */
  closeAll() {
    for (const link of [...this.links.values()]) this.drop(link);
    this.desktop?.closeAll();
  }
  /** 연결이 있는 호스트 도장들(활동 화면). */
  connections(): string[] {
    return [
      ...[...this.links].filter(([, link]) => link.id).map(([stamp]) => stamp),
      ...(this.desktop?.connections() ?? []),
    ];
  }
  /** 대화가 끝났다(에이전트가 꺼졌다). SSH 연결은 여러 대화가 같이 쓰므로 그대로 두고, 원격 화면에서만 뗀다. */
  conversationEnded(conversation: string) {
    this.desktop?.conversationEnded(conversation);
  }
  /** 호스트 권한이 바뀌었다. */
  accessChanged() {
    this.desktop?.accessChanged();
  }
  /** 이 연결로 연 SFTP 를 닫는다(따로 연 것은 그 터널까지). 다음 파일 작업이 새로 연다. */
  private closeFiles(link: Link) {
    const sftp = link.sftp;
    link.sftp = undefined;
    void sftp?.then(
      (endpointId) => {
        void this.ctx.coreManager
          .sftpDisconnect(endpointId)
          .catch(() => undefined);
        void this.ctx
          .stopAwsSftpTunnelForEndpoint?.(endpointId)
          .catch(() => undefined);
      },
      () => undefined,
    );
  }
  /** 쓸 수 없게 된 연결(호스트가 바뀜·사라짐, 세션이 끊김)을 닫는다. 쓰지 않는다고 닫지는 않는다 — 사람이 연 터미널처럼 둔다. */
  sweep() {
    for (const link of [...this.links.values()])
      if (
        !link.valid() ||
        (link.id &&
          this.ctx.coreManager.sessionStatus(link.id) !== "connected")
      )
        this.drop(link);
  }
  private check(j: Job) {
    j.controller.signal.throwIfAborted();
    if (!j.caller.valid() || this.describe(j.args.hostId).stamp !== j.stamp)
      throw new Fault("access_denied");
  }
  /** 이 연결을 아직 쓸 수 있는지. 닫혔거나 같은 호스트의 다른 연결로 바뀌었으면 connection_lost 다. */
  private alive(link: Link) {
    if (link.controller.signal.aborted || this.links.get(link.key) !== link)
      throw new Fault("connection_lost");
  }
  /** 자리를 기다린다. 그사이 이 연결이 닫히면 connection_lost 다(에이전트가 그만둔 것과 가른다). */
  private async queue(slots: Slots, j: Job, link: Link) {
    try {
      return await slots.acquire(
        AbortSignal.any([j.controller.signal, link.controller.signal]),
      );
    } catch (error) {
      if (!j.controller.signal.aborted) this.alive(link);
      throw error;
    }
  }
  async run(j: Job) {
    if (j.data) return this.data.run(j);
    if (this.desktop && isDesktopTool(j.name)) return this.desktop.run(j);
    try {
      return await this.runOn(j);
    } catch (error) {
      throw await this.withTailnet(j, error);
    }
  }
  /**
   * 테일넷을 거치는 호스트의 연결이 테일넷·네트워크·DNS 단계에서 실패했으면 그 순간의 테일넷 상태를 실패에 붙인다. 이미
   * 떠 있는 테일넷의 상태만 읽는다 — 새로 띄우거나 로그인 창을 열지 않는다. 못 읽으면 실패만 그대로 알린다.
   */
  private async withTailnet(j: Job, error: unknown) {
    const failure =
      error instanceof Fault
        ? (error.detail?.failure as Record<string, unknown> | undefined)
        : undefined;
    if (!failure || !["tailscale", "network", "dns"].includes(String(failure.stage)))
      return error;
    try {
      const host = this.ctx.vaults.getHost(j.args.hostId);
      if (host?.kind !== "ssh") return error;
      const { tailnetId, tailnetName } = this.ctx.resolveTailnetRoute(host);
      if (!tailnetId) return error;
      const snapshot = await Promise.race([
        this.ctx.coreManager.snapshotTailnets(),
        wait(2000, undefined, { ref: false }),
      ]);
      if (!snapshot) return error;
      const status = snapshot.statuses.find((entry) => entry.id === tailnetId);
      // 소켓을 여는 것은 첫 홉이다 — 테일넷에서 찾을 대상도 그 주소다.
      const hops = normalizeJumpHostIds(host.jumpHostIds, host.jumpHostId);
      const entry = hops.length
        ? this.ctx.vaults.getHostInSameVault(host.id, hops[0])
        : host;
      const address = entry?.kind === "ssh" ? entry.hostname : undefined;
      const peers = status?.peers ?? [];
      const found =
        address && peers.length ? findTailnetTarget(address, peers) : undefined;
      failure.tailnet = {
        name: tailnetName ?? status?.tailnetName,
        // 상태가 없으면 이 테일넷은 지금 떠 있지 않다.
        state: status?.state ?? "stopped",
        ...(status
          ? {
              ready: status.ready === true,
              signedIn: status.authorized === true,
              ...(status.error ? { error: status.error } : {}),
            }
          : {}),
        ...(address && found
          ? {
              target: found.peer
                ? {
                    address,
                    found: true,
                    direct: found.peer.direct,
                    ...(found.peer.relay ? { relay: found.peer.relay } : {}),
                  }
                : found.via
                  ? { address, via: found.via.hostName ?? found.via.dnsName }
                  : {
                      address,
                      found: false,
                      // IP 는 테일넷 밖의 경로로 닿을 수도 있다 — 이름이면 이 테일넷에 그 기기가 없다.
                      ...(isTailnetIpAddress(address) ? {} : { missing: true }),
                    },
            }
          : {}),
      };
    } catch {
      // 테일넷 상태를 못 읽어도 실패는 그대로 알린다.
    }
    return error;
  }
  private async runOn(j: Job) {
    const h = this.ctx.vaults.getHost(j.args.hostId);
    if (!supported(h)) throw new Fault("host_unavailable");
    const signal = j.controller.signal;
    j.state = "connecting";
    // 작업은 여기서 잡은 연결 하나만 본다. 그 연결이 닫히면 같이 끝난다.
    const link = await this.hold(j, h);
    this.noteAgent(link, j);
    try {
      const sessionId = await this.ready(
        j,
        link.ready,
        j.start + CONNECT_MS,
      ).catch((error: unknown) => {
        throw this.connectionFailure(j, error, false);
      });
      this.check(j);
      this.alive(link);
      j.state = "queued";
      if (j.name !== "run_command") {
        const release = await this.queue(this.fileSlots, j, link);
        try {
          this.check(j);
          this.alive(link);
          const result = await this.transfer(j, link, sessionId);
          link.used = true;
          return result;
        } finally {
          release();
        }
      }
      if (link.commands === "none")
        throw this.fault(j, "shell_unavailable", {}, {});
      // 호스트 자리를 먼저 잡는다 — 한 호스트에 몰린 명령이 전체 자리를 쥐고 기다리면 다른 호스트의 명령이 못 돈다.
      const unlock = await this.queue(link.slots, j, link);
      try {
        const release = await this.queue(this.commandSlots, j, link);
        try {
          this.check(j);
          this.alive(link);
          j.state = "running";
          const result =
            link.commands === "typed"
              ? await this.typeCommand(j, link, sessionId)
              : await this.command(j, sessionId, signal);
          link.used = true;
          return result;
        } finally {
          release();
        }
      } finally {
        unlock();
      }
    } finally {
      link.last = Date.now();
      // 붙지 못한 채 아무도 기다리지 않는 연결은 거둔다.
      if (!--link.users && link.openedAt === undefined) this.drop(link);
    }
  }
  /**
   * 명령을 그 연결의 명령 채널로 돌린다. sudo 면 코어가 root 로 돌린다 — 비밀번호 없이 되면 그대로, 비밀번호가
   * 필요하면 접속 비밀번호를 한 번 넣는다. 그래도 안 되면 작은 창으로 사람에게 묻고 그 값으로 다시 한다(sudo 가 받아
   * 들이면 그 연결 동안 기억한다). sudo 가 명령을 시작하지 못했으면 명령은 돌지 않았다.
   */
  private async command(j: Job, sessionId: string, signal: AbortSignal) {
    // 실행 중에도 출력을 받아 둔다(get_operation 이 나눠 준다). sudo 가 명령을 시작하지 못한 시도는 아무것도 흘리지 않아
    // (코어가 표식 뒤부터 흘린다) 비밀번호를 물은 뒤 다시 돌려도 같은 곳에 이어 받는다.
    const live = new LiveOutput();
    j.live = live;
    try {
      return await this.commandAttempts(j, sessionId, signal, live);
    } finally {
      live.finish();
    }
  }
  private async commandAttempts(
    j: Job,
    sessionId: string,
    signal: AbortSignal,
    live: LiveOutput,
  ) {
    let typed: string | undefined;
    for (let attempt = 0; ; attempt++) {
      let r: CoreRunCommandResult;
      try {
        r = await this.ctx.coreManager.runCommand(sessionId, j.args.command, {
          timeoutMs: (j.args.timeout ?? 60) * 1000,
          signal,
          sudo: j.args.sudo === true,
          sudoPassword: typed,
          onOutput: (stream, data, skipped) => live.push(stream, data, skipped),
        });
      } catch (e) {
        // 로그인 셸이 우리 명령을 돌리지 않았다(로그인 설정이 다른 셸로 갈아탄다) — sudo 도 명령도 돌지 않았고,
        // 비밀번호도 보내지 않았다. 사람에게 물어도 소용없다.
        if (
          e instanceof Error &&
          e.message === "sudo not started: the login shell did not run the command"
        )
          throw this.fault(
            j,
            "execution_failed",
            {
              message:
                "sudo did not start, so the command did not run: this host's login profile switches to another shell (for example exec zsh in ~/.profile).",
            },
            {},
          );
        const sudo = sudoReason(e);
        if (!sudo) {
          // 취소·시간 초과면 코어가 원격 명령에 멈추라고 알린다. 멈춘 것을 확인했으면(stopped) 취소·시간 초과로 끝내고,
          // 아니면 원격에서 아직 돌 수 있어 결과를 모른다(unknown). 어느 쪽이든 그때까지 나온 출력을 함께 준다.
          const stopped = (e as { stopped?: unknown }).stopped === true;
          live.finish();
          const stdout = capOutput(live.text(0));
          const stderr = capOutput(live.text(1));
          const partial = {
            stdout: stdout.text,
            stderr: stderr.text,
            truncated: stdout.cut || stderr.cut,
            ...(stopped ? { stopped } : {}),
          };
          throw new Fault(
            signal.aborted
              ? stopped
                ? "cancelled"
                : "unknown"
              : /timeout|deadline exceeded/i.test(String(e))
                ? "timeout"
                : "unknown",
            partial,
          );
        }
        const said = String((e as { stderr?: unknown }).stderr ?? "");
        if (attempt >= SUDO_ATTEMPTS || sudoNotAllowed(said))
          throw this.fault(j, "sudo_refused", { message: said }, {});
        typed = await this.askSudo(j, said, typed !== undefined);
        continue;
      }
      // 가린 뒤에 자른다 — 잘린 자리에 비밀값 조각이 남지 않게(capOutput). 코어가 자른 스트림은 앞부분과
      // 끝부분을 따로 받아 각각 가린다(streamEnd).
      const stdout = capOutput(r.stdout, streamEnd(r, "stdout"));
      const stderr = capOutput(r.stderr, streamEnd(r, "stderr"));
      // 결과는 필드를 골라 만든다 — 코어의 *Tail 은 가리기 전 원문이라 그대로 실으면 안 된다.
      return {
        stdout: stdout.text,
        stderr: stderr.text,
        exitCode: r.exitCode,
        truncated: r.truncated || stdout.cut || stderr.cut,
      };
    }
  }
  /** sudo 비밀번호를 작은 창으로 사람에게 묻는다. 닫으면·5분이 지나면 명령을 돌리지 않고 끝낸다. */
  private async askSudo(j: Job, message: string, retry: boolean) {
    if (!this.windows)
      throw this.fault(j, "sudo_password_required", { message }, {});
    const asking = new AbortController();
    const follow = () => asking.abort(j.controller.signal.reason);
    j.controller.signal.addEventListener("abort", follow, { once: true });
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      asking.abort(new Fault("sudo_timeout"));
    }, 300000);
    j.waitingFor = "sudo_password";
    try {
      const typed = await this.windows.askSudo(
        {
          host: j.label,
          program: j.caller.program,
          command: j.args.command,
          message: message.trim() || undefined,
          retry,
        },
        asking.signal,
      );
      j.controller.signal.throwIfAborted();
      if (expired) throw this.fault(j, "sudo_timeout", { message }, {});
      if (typed === null || !typed)
        throw this.fault(j, "sudo_cancelled", { message }, {});
      return typed;
    } finally {
      clearTimeout(timer);
      j.controller.signal.removeEventListener("abort", follow);
      j.waitingFor = undefined;
    }
  }
  /**
   * 명령 채널이 없는 연결(mosh·SSM 셸)에서는 사람처럼 터미널에 명령을 친다. 셸 통합 표시가 있으면 끝과 종료 코드를
   * 알고, 없으면 정한 시간까지 나온 출력을 돌려준다. sudo 는 비밀번호 없이(sudo -n) 해 본다 — 비밀번호가 필요하면
   * 바로 실패하고 sudo 가 남긴 말이 출력에 있다.
   */
  private async typeCommand(j: Job, link: Link, sessionId: string) {
    const core = this.ctx.coreManager;
    // 연결이 닫히면 기다리지 않는다 — 칠 곳도 출력도 없다.
    const signal = AbortSignal.any([j.controller.signal, link.controller.signal]);
    // 셸 통합을 넣은 직후면 그 출력이 가라앉을 때까지 잠깐 기다린다 — 넣는 중의 표시를 명령의 것으로 읽지 않게.
    if (!link.marks) await settle(core, sessionId, signal);
    const command =
      j.args.sudo === true
        ? "sudo -n -- sh -c " + quotePosix(j.args.command)
        : j.args.command;
    // 터미널에 나온 글도 실행 중에 받아 둔다(get_operation 이 나눠 준다).
    const live = new LiveOutput(true);
    j.live = live;
    const result = await runTypedCommand(
      {
        write: (data) =>
          core.writeBinary(sessionId, new TextEncoder().encode(data)),
        tap: (listener) => core.tapSessionOutput(sessionId, listener),
      },
      command,
      {
        timeoutMs: (j.args.timeout ?? 60) * 1000,
        signal,
        marks: !!link.marks,
        onText: (text) => live.pushText(text),
      },
    ).finally(() => live.finish());
    if (result.tooLong)
      throw this.fault(
        j,
        "invalid_arguments",
        {
          message: `This host's terminal (mosh or AWS SSM shell without shell integration) cuts lines longer than ${MAX_TYPED_LINE} bytes, so Dolgate did not type the command. Split it into shorter lines.`,
        },
        {},
      );
    // 편집기 같은 것이 Ctrl+C 로도 끝나지 않았다 — 이 터미널에 다음 명령을 치면 그 프로그램에 들어간다. 이 연결을
    // 닫는다(그사이 같은 호스트에 새로 연 연결은 그대로 둔다).
    if (result.stuck) this.drop(link);
    const output = capOutput(result.output);
    if (result.cancelled) throw new Fault("unknown", { stdout: output.text });
    if (result.timedOut && link.marks)
      throw new Fault("timeout", { stdout: output.text });
    return {
      stdout: output.text,
      stderr: "",
      ...(result.ended && typeof result.exitCode === "number"
        ? { exitCode: result.exitCode }
        : {
            exitCodeUnknown: true,
            nextStep: nextStep("exit_code_unknown", { list: false }),
          }),
      truncated: output.cut,
      terminal: true,
    };
  }
  /**
   * 사람을 기다리는 이유. 연결 중이면 메인 창이 알려 준 연결 화면의 상태, 명령 중이면 sudo 비밀번호다.
   */
  waiting(j: Job) {
    if (this.desktop && isDesktopTool(j.name)) return this.desktop.waiting(j);
    if (j.waitingFor) return j.waitingFor;
    if (j.state !== "connecting") return undefined;
    return this.links.get(j.stamp)?.waiting;
  }
  waitingStep(reason: string) {
    return waitingSteps[reason];
  }
  /** p 를 기다린다. 에이전트가 그만두면 cancelled, deadline 이 지나면 인증 시간 초과(사람이 답하지 않았다)다. */
  private async ready<T>(j: Job, p: Promise<T>, deadline: number) {
    const signal = j.controller.signal;
    let stop!: () => void;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          stop = () => reject(new Fault("cancelled"));
          signal.addEventListener("abort", stop, { once: true });
          if (signal.aborted) stop();
          timer = setTimeout(
            () => reject(this.authenticationTimeout(j)),
            Math.max(0, deadline - Date.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
  /** 이 연결로 쓸 SFTP. 한 번 열어 두고 같이 쓴다. 닫힌 연결에는 열지 않는다(열면 닫을 사람이 없다). */
  private sftpOf(link: Link, sessionId: string): Promise<string> {
    if (link.controller.signal.aborted)
      return Promise.reject(new Fault("connection_lost"));
    return (link.sftp ??= this.openSftp(link, sessionId));
  }
  /**
   * 이 연결로 SFTP 를 연다. SSH 연결이면 그 위에 연다 — 다시 로그인하지 않는다. mosh·SSM 셸과 셸이 없는 계정은 그 위에
   * 열 수 없어서 터미널 끌어다 놓기처럼 저장된 비밀번호로 따로 연결한다(사람에게 묻지 않는다).
   */
  private openSftp(link: Link, sessionId: string): Promise<string> {
    const endpointId = randomUUID();
    const core = this.ctx.coreManager;
    const opened = link.files === "separate"
      ? this.openSeparateSftp(link, endpointId)
      : core
          .sftpAttach({ sessionId, endpointId, title: "MCP · " + link.label })
          .then(() => endpointId);
    opened.catch(() => {
      if (link.sftp === opened) link.sftp = undefined;
    });
    return opened;
  }
  private async openSeparateSftp(link: Link, endpointId: string) {
    const attempt = new AbortController();
    const follow = () => attempt.abort(link.controller.signal.reason);
    link.controller.signal.addEventListener("abort", follow, { once: true });
    // 따로 연 연결이 OTP 같은 입력을 물으면 답할 사람이 없다 — 기다리지 않고 그만둔다.
    const unwatch = this.ctx.coreManager.watchEndpointEvents(
      endpointId,
      (event) => {
        if (event.type === "keyboardInteractiveChallenge")
          attempt.abort(sftpOpenFailure("files_need_login"));
      },
    );
    try {
      const endpoint = await connectSftpEndpoint(
        this.ctx,
        { endpointId, hostId: link.hostId },
        { ephemeral: true, signal: attempt.signal, onLogin: () => undefined },
      ).catch((error: unknown) => {
        throw reasonOf(attempt.signal.reason) ? attempt.signal.reason : error;
      });
      if ("credentialsNeeded" in endpoint) {
        // 쓸 자격 증명이 없거나 점프 호스트가 거절했다(거절이면 원문이 있다).
        const needed = endpoint.credentialsNeeded;
        throw sftpOpenFailure(
          "credentials_required",
          "message" in needed ? needed.message : undefined,
        );
      }
      return endpointId;
    } finally {
      unwatch();
      link.controller.signal.removeEventListener("abort", follow);
    }
  }
  /**
   * 파일 작업. 붙자마자 실패했으면 셸이 저절로 끝나는 계정(nologin 등)인지 잠깐 지켜본다 — 그렇다면 곧 끝났다는 알림이
   * 와서 이 연결이 파일 전용이 되고, 따로 연결해서 한 번 더 한다.
   */
  private async transfer(
    j: Job,
    link: Link,
    sessionId: string,
  ): Promise<Record<string, unknown>> {
    const mode = link.files;
    try {
      return await this.transferOnce(j, link, sessionId);
    } catch (error) {
      if (j.controller.signal.aborted || mode !== "attach") throw error;
      if (
        !link.used &&
        link.openedAt !== undefined &&
        Date.now() - link.openedAt < SHELL_EXIT_MS
      )
        for (let n = 0; n < 20 && link.files === mode; n++) await wait(50);
      if (link.files === mode) throw error;
      return this.transferOnce(j, link, sessionId);
    }
  }
  private async transferOnce(
    j: Job,
    link: Link,
    sessionId: string,
  ): Promise<Record<string, unknown>> {
    const a = j.args,
      core = this.ctx.coreManager;
    j.state = "connecting";
    let home: string | undefined;
    let held: Promise<string> | undefined;
    try {
      // 줄 서서 기다린 시간은 세지 않는다 — SFTP 를 열기 시작할 때부터 사람이 답할 시간을 준다.
      const endpointId = await this.ready(
        j,
        this.sftpOf(link, sessionId),
        Date.now() + CONNECT_MS,
      );
      held = link.sftp;
      j.endpointId = endpointId;
      this.check(j);
      this.alive(link);
      j.state = "running";
      // 서버가 알려 준 홈만 홈이라고 한다. 못 알려 줬으면 sftpHome 을 빼고 코어가 시작한 "/" 를 보여 준다.
      home = core.sftpHome(endpointId);
      if (j.name === "list_files") {
        const listing = await this.ready(
          j,
          core.sftpList({ endpointId, path: a.remotePath ?? home ?? "" }),
          Date.now() + CONNECT_MS,
        );
        return {
          ...(home ? { sftpHome: home } : {}),
          currentPath: listing.path,
          ...page(
            listing.entries.filter(
              (e) =>
                !a.search ||
                e.name.toLowerCase().includes(a.search.toLowerCase()),
            ),
            a,
            (e) => e.name,
            hash(j.stamp, j.caller.program, j.caller.owner, home),
          ),
        };
      }
      const upload = j.name === "upload_file";
      const local = { kind: "local" as const, path: path.dirname(a.localPath) },
        remote = {
          kind: "remote" as const,
          endpointId,
          path: path.posix.dirname(a.remotePath),
        };
      const { id } = await core.startSftpTransfer(
        {
          source: upload ? local : remote,
          target: upload ? remote : local,
          items: [
            {
              // 원격 이름은 이 컴퓨터가 Windows 여도 / 로만 나눈다(이름에 \ 가 들 수 있다).
              name: upload
                ? path.posix.basename(a.remotePath)
                : path.basename(a.localPath),
              path: upload ? a.localPath : a.remotePath,
              size: 0,
              isDirectory: false,
            },
          ],
          conflictResolution: "skip",
        },
        true,
        j.controller.signal,
      );
      let stopped = false;
      try {
        for (;;) {
          const job = core.readPrivateTransfer(id);
          if (!job)
            throw new Fault("unknown", {
              nextStep:
                "Dolgate lost track of this transfer (its SSH core stopped), so the file may or may not have been transferred. Check with list_files before retrying with a new requestId.",
            });
          j.bytesCompleted = job.bytesCompleted;
          j.bytesTotal = job.bytesTotal;
          if (job.status === "completed") return home ? { sftpHome: home } : {};
          if (job.status === "cancelled") throw new Fault("cancelled");
          if (job.status === "failed")
            throw this.transferFailure(
              j,
              job,
              core.privateTransferFailure(id),
              home,
            );
          if (!stopped && j.controller.signal.aborted) {
            stopped = true;
            await core.cancelSftpTransfer(id);
          }
          await wait(150);
        }
      } finally {
        core.releasePrivateTransfer(id);
      }
    } catch (error) {
      // SFTP 를 열지 못했다(따로 연 연결의 자격 증명·OTP) — 접속 단계 실패로 알린다.
      const reason = reasonOf(error);
      if (reason)
        throw this.fault(
          j,
          reason,
          {
            message: (error as { detail?: string }).detail,
            source: "connection",
          },
          { connection: true },
        );
      const failure = this.sftpFailure(j, error, home);
      // 열어 둔 SFTP 의 연결이 끊겼다(따로 연 SFTP 의 터널이 닫힘·네트워크가 바뀜 등) — 버린다. 다음 작업이 새로 연다.
      if (
        held &&
        link.sftp === held &&
        (failure as Fault).detail?.source === "connection"
      )
        this.closeFiles(link);
      throw failure;
    }
  }
  /**
   * 실패를 에이전트에게 돌려줄 모양으로 만든다 — 즉시 응답과 get_operation 이 같다. message 는 원문(가린 뒤
   * 512자), displayMessage 는 화면용으로 이미 번역된 문구가 따로 있을 때만, nextStep 은 Dolgate 가 만든다.
   */
  private fault(
    j: Job,
    reason: string,
    f: {
      message?: string;
      displayMessage?: string;
      source?: string;
      home?: string;
    },
    context: Omit<FailureContext, "list" | "source" | "uncertain">,
    uncertain = false,
  ) {
    const clip = (text?: string) =>
      text ? redactSecrets(text).slice(0, 512) : undefined;
    const list = j.name === "list_files";
    const detail: Record<string, unknown> = {
      message: clip(f.message),
      displayMessage: clip(f.displayMessage),
      source: f.source,
      remotePath: j.args.remotePath ?? (list ? f.home : undefined),
      sftpHome: f.home,
      nextStep: nextStep(reason, {
        ...context,
        list,
        source: f.source,
        uncertain,
      }),
    };
    for (const key of Object.keys(detail))
      if (detail[key] === undefined) delete detail[key];
    return new Fault(reason, detail, uncertain);
  }
  /**
   * 접속 단계 실패(인증, 네트워크, SFTP 서브시스템 없음)에 원문과 출처를 싣는다. 이유가 정해진 실패(Fault)와
   * 취소는 그대로 둔다. 명령은 이유를 바꾸지 않는다 — timeout 은 명령에서 "실행됐는지 모름" 이 된다.
   */
  private connectionFailure(j: Job, error: unknown, sftp: boolean) {
    if (error instanceof Fault || j.controller.signal.aborted) return error;
    const diagnostic = awsDiagnosticOf(error);
    const message =
      diagnostic?.message ??
      (error instanceof Error ? error.message : String(error));
    const reason = sftp ? connectionReason(error, message) : "execution_failed";
    const fault = this.fault(
      j,
      reason,
      {
        message,
        displayMessage:
          diagnostic?.reasonCode && diagnostic.reasonCode !== "unknown"
            ? getAwsSftpDiagnosticMessage(diagnostic.reasonCode)
            : undefined,
        source: "connection",
      },
      { connection: true },
    );
    // 원인(앱이 연결 화면에 쓰는 분류)을 붙인다. 원인을 알면 할 일도 그 원인에 맞춘다(이유가 따로 정해진 SFTP 실패는
    // 그 안내를 둔다).
    const host = this.ctx.vaults.getHost(j.args.hostId);
    const failure = failureOf(error, message, host, (hopId) =>
      host ? this.ctx.vaults.getHostInSameVault(host.id, hopId) : null,
    );
    fault.detail!.failure = failure;
    const step =
      failure.code === "refused" && isDesktopHost(host)
        ? "The host refused the connection: its remote desktop server may be off or listening on another port. Check with the user, then retry later."
        : failureSteps[failure.code];
    if (step && reason === "execution_failed") fault.detail!.nextStep = step;
    return fault;
  }
  /** 목록·전송 단계의 실패. 코어가 준 원인 코드를 먼저 믿고, 없을 때만(옛 코어) 경로를 뺀 문구를 본다. */
  private sftpFailure(j: Job, error: unknown, home: string | undefined) {
    if (error instanceof Fault || j.controller.signal.aborted) return error;
    if (j.state !== "running") return this.connectionFailure(j, error, true);
    const message = error instanceof Error ? error.message : String(error);
    const { errorCode } = coreErrorCodesOf(error);
    const reason = errorCode
      ? transferReason(errorCode)
      : sftpReason(message, [j.args.remotePath, home]);
    // 끊김·시간 초과는 연결 문제다(전송과 같은 규칙). 목록의 나머지 실패는 원격에서 났다.
    return this.fault(
      j,
      reason,
      {
        message,
        source:
          reason === "connection_lost" || reason === "timeout"
            ? "connection"
            : j.name === "list_files"
              ? "remote"
              : undefined,
        home,
      },
      { code: errorCode },
    );
  }
  /** 사용자가 5분 안에 인증 요청(비밀번호, OTP, 호스트 키, AWS 로그인)에 답하지 않았다 — 접속 단계 실패다. */
  private authenticationTimeout(j: Job) {
    return this.fault(
      j,
      "authentication_timeout",
      { source: "connection" },
      { connection: true },
    );
  }
  /**
   * 전송 실패. 원인 코드와 단계(source_*: 보내는 쪽, target_*: 받는 쪽)는 코어가 준 그대로 쓰고, 어느 쪽인지는
   * 단계와 방향으로 정한다(다운로드: 보내는 쪽=원격, 업로드: 보내는 쪽=로컬). 화면용 요약은 displayMessage 로만.
   */
  private transferFailure(
    j: Job,
    job: TransferJob,
    failure: CoreTransferFailure | undefined,
    home: string | undefined,
  ) {
    const upload = j.name === "upload_file";
    const first = job.failedItems?.[0];
    const code = failure?.code ?? job.errorCode ?? first?.errorCode;
    const operation =
      failure?.operation ??
      job.errorOperation ??
      first?.errorOperation ??
      undefined;
    const message =
      failure?.message ??
      first?.errorMessage ??
      job.detailMessage ??
      job.errorMessage ??
      "Transfer failed";
    const reason = code
      ? transferReason(code)
      : sftpReason(message, [
          j.args.remotePath,
          j.args.localPath,
          failure?.path ?? job.errorPath,
        ]);
    const side = operation?.startsWith("source_")
      ? upload
        ? "local"
        : "remote"
      : operation?.startsWith("target_")
        ? upload
          ? "remote"
          : "local"
        : undefined;
    // 끊김은 연결 문제다. 시간 초과도 원격 쪽이면 연결이 답하지 않은 것이다(로컬 쪽이면 네트워크 드라이브 등 로컬).
    const source =
      reason === "connection_lost" || (reason === "timeout" && side !== "local")
        ? "connection"
        : side;
    return this.fault(
      j,
      reason,
      {
        message,
        displayMessage:
          job.errorMessage && job.errorMessage !== message
            ? job.errorMessage
            : undefined,
        source,
        home,
      },
      { code, operation },
      // 링크를 거는 중에 끊기면 파일이 생겼는지 알 수 없다.
      reason === "connection_lost" && operation === "target_link",
    );
  }
}
