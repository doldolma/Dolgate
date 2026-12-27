import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { MAX_NOTES_LENGTH } from "@shared";
import {
  checkActions,
  frameRequired,
  MAX_TIMEOUT_MS,
  regionProblem,
  summarize,
  type DesktopAction,
} from "./desktop/actions";
import type { Picture } from "./desktop/screen";
import { badArgument, Fault } from "./fault";
import { atomic } from "./registration";
import type { McpDesktopStep } from "../../common/external-mcp";
export { Fault } from "./fault";
export const hash = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
/** 상대 경로는 셸의 현재 폴더가 아니라 SFTP 서버 기준으로 풀려 엉뚱한 곳을 가리킨다. */
const relativeRemotePath =
  'remotePath must be an absolute SFTP path starting with "/". Omit remotePath in list_files to see the SFTP home, then use the absolute paths it returns.';
/**
 * Dolgate 가 도는 컴퓨터의 전체 경로인가. Windows 는 드라이브(C:\… 나 C:/…)나 네트워크(\\서버\…) 경로다. 에이전트가 쓰는
 * 셸(Git Bash)의 /c/… 는 Windows 가 다른 자리로 읽는다.
 */
const isLocalPath = (file: string) =>
  process.platform === "win32"
    ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/.test(file)
    : file.startsWith("/");
const relativeLocalPath = () =>
  "localPath must be an absolute path on the Dolgate computer" +
  (process.platform === "win32"
    ? ', such as "C:\\Users\\me\\file.txt". Shell forms like "/c/Users/me/file.txt" or "~" do not work.'
    : ' starting with "/".');
/** 파일이 아니라 폴더를 가리키는 모양(구분 기호나 . · .. 로 끝난다). */
const endsInFolder = (file: string, windows = false) =>
  (windows ? /[\\/]\.{0,2}$/ : /\/\.{0,2}$/).test(file);
export interface Args {
  hostId: string;
  requestId?: string;
  operationId?: string;
  command: string;
  timeout?: number;
  /** run_command 를 root 로 돌린다. */
  sudo?: boolean;
  remotePath: string;
  localPath: string;
  search?: string;
  group?: string;
  tag?: string;
  limit?: number;
  cursor?: string;
  /** get_operation: 실행 중인 명령의 출력을 여기부터 받는다(지난 응답의 output.cursor). */
  outputCursor?: string;
  /** 앱의 저장 데이터를 다루는 도구(port_forward·snippet)가 할 일. */
  action?: string;
  ruleId?: string;
  snippetId?: string;
  /** 볼트(개인 personal, 팀은 그 id). 새로 만들 때 어디에 둘지, 목록을 어디로 좁힐지. */
  vaultId?: string;
  /** save_group: 바꿀 그룹의 지금 경로(없으면 새로 만든다)와 새 경로. delete_group: 지울 그룹의 경로. */
  path?: string;
  newPath?: string;
  /** delete_host: 지울 호스트들(1~100개). */
  hostIds?: string[];
  /** delete_group: 안의 것을 위로 올릴지(reparent-descendants, 기본) 함께 지울지(delete-subtree). */
  mode?: string;
  /** save_notes: 끝에 덧붙일 글, 또는 바꿀 부분(oldText)과 그 자리에 넣을 글(newText). */
  append?: string;
  oldText?: string;
  newText?: string;
  /** 저장할 내용(포트포워딩 규칙·호스트·스니펫). 준 필드만 바꾼다. */
  rule?: Record<string, unknown>;
  host?: Record<string, unknown>;
  snippet?: Record<string, unknown>;
  /** 원격 화면: desktop_connect 가 준 세션 번호, 좌표와 region 이 가리키는 그림, 볼 부분. */
  sessionId?: string;
  frameId?: string;
  region?: { x: number; y: number; width: number; height: number };
  /** desktop_execute_actions: 할 조작들, 끝에서 조용해지기를 기다릴지, 화면을 돌려줄지. */
  actions?: DesktopAction[];
  waitForStable?: boolean;
  returnScreenshot?: boolean;
  /** desktop_wait: 바뀔 때까지(change) 또는 조용해질 때까지(stable). */
  until?: string;
  timeoutMs?: number;
}
export interface Caller {
  account: string;
  program: string;
  owner: string;
  valid: () => boolean;
}
export interface Job {
  operationId: string;
  caller: Caller;
  name: string;
  args: Args;
  state: string;
  start: number;
  end?: number;
  controller: AbortController;
  result?: Record<string, unknown>;
  reason?: string;
  bytesCompleted?: number;
  bytesTotal?: number;
  stamp: string;
  label: string;
  /** 이 작업의 호스트. 원격 화면 도구는 세션 번호로 부르므로 인자에 없을 수 있다. 데이터 작업에는 없다. */
  hostId: string;
  hidden?: boolean;
  closed?: boolean;
  weight?: number;
  vaultId?: string;
  endpointId?: string;
  /** 지금 사람을 기다리는 이유(sudo 비밀번호 등). 연결을 기다리는 것은 백엔드가 따로 안다. */
  waitingFor?: string;
  /** 사람을 기다린 시간(ms, 끝난 기다림까지)과 지금 기다림이 시작된 때 — noteWaiting. */
  waitedMs?: number;
  waitingSince?: number;
  /** 실행 중인 명령의 출력(이어 받을 위치로 나눠 준다 — live-output.ts). */
  live?: { read(cursor?: string): Record<string, unknown> };
  /** 호스트가 아니라 앱의 저장 데이터(규칙·호스트·그룹·스니펫)를 다루는 작업이다 — 볼트를 아직 볼 수 있는지로 결과를 준다. */
  data?: boolean;
  /** 무엇에 대한 작업인지(규칙 이름 등). 활동 기록에 보인다. */
  subject?: string;
  /** 호스트 권한으로 받지 않은 요청 — 실행하지 않고 이 이유로 실패한다(활동에 거절로 남는다). */
  refused?: Fault;
  /** 데이터 작업이 무엇을 했는지(만듦·고침·지움)와 바꾼 칸 — 로그와 활동에 보인다. 에이전트의 응답에는 싣지 않는다. */
  change?: "create" | "update" | "delete";
  changes?: Array<{ field: string; before?: string | null; after?: string | null; secret?: boolean }>;
  /** 원격 화면에 한 조작의 요약. 친 글자는 들지 않는다. */
  steps?: McpDesktopStep[];
  /** 돌려줄 그림. 결과(result)와 따로 두고 끝난 뒤 PICTURE_MS 가 지나면 버린다. */
  picture?: Picture;
  /** 끝날 때까지 기다리는 약속. */
  done?: Promise<void>;
}
/** 작업의 대상. 호스트 작업은 describe(호스트), 데이터 작업은 Backend.target 이 정한다. */
export interface Target {
  vaultId?: string;
  stamp: string;
  label: string;
  hostId?: string;
  data?: boolean;
  subject?: string;
}
interface Ticket {
  target?: string;
  state?: string;
  exitCode?: number;
  id: string;
  owner: string;
  digest: string;
  created: number;
  /** 파일에 남기지 않는다(원격 화면). 앱을 다시 켜면 세션도 없어서 다시 보낼 일이 없고, 조작마다 파일을 쓰면 느려진다. */
  brief?: boolean;
}
export interface Backend {
  describe(id: string): { vaultId?: string; stamp: string; label: string };
  /** 호스트가 아닌 작업(앱의 저장 데이터)의 대상. 그런 작업이 아니면 undefined 다. 대상이 없으면 Fault 를 던진다. */
  target?(name: string, a: Args, caller: Caller): Target | undefined;
  /** 그 볼트를 이 계정이 아직 볼 수 있는지 — 데이터 작업의 결과를 줄지 정한다. */
  vaultOpen?(vaultId: string | undefined): boolean;
  waiting?(job: Job): string | undefined;
  /** 사람을 기다리는 동안 에이전트가 사용자에게 전할 안내. */
  waitingStep?(reason: string, job: Job): string | undefined;
  run(job: Job): Promise<Record<string, unknown>>;
  hasTarget?(target: string): boolean;
  /**
   * 새 작업을 받을지(MCP 호스트 권한). 받지 않으면 Fault 를 던진다 — 그 작업은 실행하지 않고 그 이유로 실패한다.
   * 이미 받은 작업과 열린 연결은 건드리지 않는다(권한을 바꿔도 하던 일은 끝까지 한다).
   */
  admit?(name: string, a: Args, caller: Caller): void;
  /** 작업을 로그에 남긴다 — 시작할 때와 끝날 때 불린다(같은 줄을 고친다). 실패해도 작업은 계속한다. */
  record?(job: Job): void;
}
/** 호스트 하나에 하는 명령·파일 작업(요청 기록을 남긴다). */
const fields: Record<string, string[]> = {
  run_command: ["command", "timeout", "sudo"],
  list_files: ["remotePath", "search", "limit", "cursor"],
  upload_file: ["remotePath", "localPath"],
  download_file: ["remotePath", "localPath"],
};
/** 앱의 저장 데이터를 바꾸는 작업(요청 기록을 남긴다). actions 가 있으면 action 은 그중 하나다. */
const dataTools: Record<string, { keys: string[]; actions?: string[] }> = {
  port_forward: {
    keys: ["action", "ruleId", "rule"],
    actions: ["start", "stop", "save", "delete"],
  },
  save_host: { keys: ["hostId", "vaultId", "host"] },
  delete_host: { keys: ["hostIds"] },
  save_group: { keys: ["vaultId", "path", "newPath"] },
  delete_group: { keys: ["vaultId", "path", "mode"] },
  save_notes: { keys: ["hostId", "vaultId", "path", "append", "oldText", "newText"] },
  snippet: {
    keys: ["action", "snippetId", "vaultId", "snippet"],
    actions: ["save", "delete"],
  },
};
/** 원격 화면 도구(요청 기록을 남긴다). 요청 번호는 브리지가 붙인다. */
const desktopTools: Record<string, string[]> = {
  desktop_connect: ["hostId"],
  desktop_disconnect: ["sessionId"],
  desktop_screenshot: ["sessionId", "region", "frameId"],
  desktop_execute_actions: ["sessionId", "actions", "frameId", "waitForStable", "returnScreenshot", "timeoutMs"],
  desktop_wait: ["sessionId", "until", "region", "frameId", "timeoutMs"],
};
/** 원격 화면을 다루는 작업이다. */
export function isDesktopTool(name: string) {
  return Object.hasOwn(desktopTools, name);
}
/** 원격 화면 작업은 이만큼 기다렸다 답한다(다른 작업은 9초). 브리지가 이어서 물으므로 소켓 제한(14초)만 안 넘으면 된다. */
const DESKTOP_PATIENCE_MS = 12_000;
/** 끝난 작업의 그림을 들고 있는 시간. */
const PICTURE_MS = 60_000;
/** 바로 답하는 읽기(요청 기록 없음). */
export const readTools: Record<string, string[]> = {
  list_hosts: ["search", "group", "tag", "limit", "cursor"],
  get_host: ["hostId"],
  list_credentials: ["vaultId", "search", "limit", "cursor"],
  list_groups: ["vaultId", "search"],
  list_port_forwards: ["hostId", "search", "limit", "cursor"],
  list_snippets: ["vaultId", "search", "limit", "cursor"],
  desktop_list_sessions: [],
  desktop_get_info: ["sessionId"],
};
/** 데이터 작업이다(호스트에 붙지 않는다). */
export function isDataTool(name: string) {
  return Object.hasOwn(dataTools, name);
}
/** 저장할 내용으로 받는 묶음 인자. JSON 으로 64KiB 까지다. */
const objectArgs = new Set(["rule", "host", "snippet"]);
/** 그룹을 지울 때 안의 것을 어떻게 할지(화면과 같은 값). */
const groupRemoveModes = ["reparent-descendants", "delete-subtree"];
/** 글자 인자 하나(빈 값·NUL·너무 긴 값은 받지 않는다). */
const badText = (v: unknown, max = 4096) =>
  typeof v !== "string" || !v.trim() || v.includes("\0") || v.length > max;
/** 인자 하나의 문제(없으면 undefined). 묶음 인자(host·rule·snippet) 안의 칸은 save-input.ts 가 본다. */
function argumentProblem(k: string, v: unknown, actions?: readonly string[]) {
  if (k === "limit" || k === "timeout") {
    const max = k === "limit" ? 500 : 1800;
    return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max
      ? undefined
      : `must be a number from 1 to ${max}${k === "timeout" ? " (seconds)" : ""}.`;
  }
  if (k === "sudo" || k === "waitForStable" || k === "returnScreenshot")
    return typeof v === "boolean" ? undefined : "must be true or false.";
  if (k === "timeoutMs")
    return Number.isFinite(v) && (v as number) >= 1 && (v as number) <= MAX_TIMEOUT_MS
      ? undefined
      : `must be a number from 1 to ${MAX_TIMEOUT_MS} (milliseconds).`;
  if (k === "until") return v === "change" || v === "stable" ? undefined : "must be change or stable.";
  if (k === "region") return regionProblem(v);
  if (k === "actions") return undefined; // 조작마다 checkActions 가 본다.
  if (objectArgs.has(k))
    return !v || typeof v !== "object" || Array.isArray(v)
      ? "must be an object with the fields to save."
      : JSON.stringify(v).length > 65536
        ? "is too large (at most 64 KiB)."
        : undefined;
  if (k === "action") return actions?.includes(v as string) ? undefined : `must be one of ${actions?.join(", ")}.`;
  if (k === "mode")
    return groupRemoveModes.includes(v as string) ? undefined : `must be one of ${groupRemoveModes.join(", ")}.`;
  if (k === "hostIds")
    return Array.isArray(v) && v.length >= 1 && v.length <= 100 && !v.some((id) => badText(id))
      ? undefined
      : "must be a list of 1 to 100 hostIds.";
  if (k === "newText" && v === "") return undefined; // 그 부분을 지운다.
  const max = k === "command" ? 65536 : ["append", "oldText", "newText"].includes(k) ? MAX_NOTES_LENGTH : 4096;
  return badText(v, max) ? `must be a non-empty string of at most ${max} characters.` : undefined;
}
export function validate(name: string, a: Args) {
  const data = Object.hasOwn(dataTools, name) ? dataTools[name] : undefined;
  const keys = Object.hasOwn(readTools, name)
    ? readTools[name]
    : name === "get_operation"
      ? ["operationId", "requestId", "outputCursor"]
      : name === "cancel_operation"
        ? ["operationId", "requestId"]
        : Object.hasOwn(desktopTools, name)
          ? ["requestId", ...desktopTools[name]]
        : data
          ? ["requestId", ...data.keys]
          : Object.hasOwn(fields, name)
            ? ["hostId", "requestId", ...fields[name]]
            : undefined;
  if (!keys) throw badArgument(`${name} is not a Dolgate tool.`);
  if (!a || typeof a !== "object" || Array.isArray(a)) throw badArgument("Arguments must be an object.");
  // 저장할 내용은 묶음 인자 안에 있어야 한다 — 밖에 풀어 넣은 칸은 어디로 옮길지 알린다.
  const inside = data?.keys.find((key) => objectArgs.has(key));
  for (const [k, v] of Object.entries(a)) {
    if (!keys.includes(k))
      throw badArgument(
        `${k} is not an argument of ${name}, which takes ${keys.join(", ") || "none"}.` +
          (inside ? ` Fields to save go inside ${inside}.` : ""),
        k,
      );
    const problem = argumentProblem(k, v, data?.actions);
    if (problem) throw badArgument(`${k} ${problem}`, k);
  }
  const need = (...required: (keyof Args)[]) => {
    for (const key of required) if (a[key] === undefined) throw badArgument(`${key} is required.`, key);
  };
  if (Object.hasOwn(readTools, name)) {
    if (name === "get_host") need("hostId");
    if (name === "desktop_get_info") need("sessionId");
    return;
  }
  if (Object.hasOwn(desktopTools, name)) {
    need(name === "desktop_connect" ? "hostId" : "sessionId", "requestId");
    if (name === "desktop_execute_actions") checkActions(a.actions, a.frameId);
    if (name === "desktop_wait") need("until");
    if (a.region && a.frameId === undefined) throw frameRequired("region is in pixels of a picture");
    return;
  }
  if (name.endsWith("_operation")) {
    if (!!a.operationId === !!a.requestId) throw badArgument("Give exactly one of operationId and requestId.");
    return;
  }
  if (data) {
    need("requestId");
    if (data.actions) need("action");
    if (name === "port_forward") need(a.action === "save" ? "rule" : "ruleId");
    if (name === "save_host") need("host");
    if (name === "delete_host") need("hostIds");
    if (name === "save_group") need("newPath");
    if (name === "delete_group") need("path");
    if (name === "save_notes") {
      if (!!a.hostId === !!a.path) throw badArgument("Give exactly one of hostId and path.");
      const replaces = a.oldText !== undefined && a.newText !== undefined;
      if (replaces === (a.append !== undefined) || (!replaces && (a.oldText ?? a.newText) !== undefined))
        throw badArgument("Give either append, or oldText and newText.");
    }
    if (name === "snippet") need(a.action === "save" ? "snippet" : "snippetId");
    return;
  }
  need("hostId");
  if (name !== "list_files") need("requestId");
  if (name === "run_command") {
    need("command");
    return;
  }
  if (a.remotePath !== undefined && !a.remotePath.startsWith("/")) throw badArgument(relativeRemotePath, "remotePath");
  if (name === "list_files") return;
  need("remotePath", "localPath");
  if (!isLocalPath(a.localPath)) throw badArgument(relativeLocalPath(), "localPath");
  for (const [key, windows] of [["remotePath", false], ["localPath", process.platform === "win32"]] as const)
    if (endsInFolder(a[key], windows)) throw badArgument(`${key} must name a file, not a folder.`, key);
}
export class Operations {
  jobs = new Map<string, Job>();
  private tickets = new Map<string, Ticket>();
  private broken = false;
  constructor(
    private file: string,
    private backend: Backend,
  ) {
    try {
      if (fs.existsSync(file))
        this.tickets = new Map(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {
      this.broken = true;
    }
  }
  private trim() {
    const done = [...this.jobs.values()]
      .filter((j) => j.end)
      .sort((a, b) => b.end! - a.end!);
    let size = 0;
    for (const [i, j] of done.entries()) {
      size += j.weight ?? 0;
      if (i >= 512 || size > 32 * 1024 * 1024) this.jobs.delete(j.operationId);
    }
  }
  private safe(j: Job) {
    try {
      if (!j.caller.valid()) return false;
      // 데이터 작업의 대상(규칙·스니펫 등)은 지웠을 수도 있다 — 그 볼트를 아직 볼 수 있는지로 본다.
      if (j.data) return this.backend.vaultOpen?.(j.vaultId) === true;
      return j.end
        ? j.vaultId === this.backend.describe(j.hostId).vaultId
        : j.stamp === this.backend.describe(j.hostId).stamp;
    } catch {
      return false;
    }
  }
  /** 작업의 대상. 데이터·원격 화면 작업이면 백엔드가 정하고, 아니면 호스트다. */
  private about(name: string, a: Args, c: Caller): Target {
    return this.backend.target?.(name, a, c) ?? this.backend.describe(a.hostId);
  }
  /** 요청 기록을 파일에 남긴다. */
  private saveTickets() {
    atomic(this.file, JSON.stringify([...this.tickets].filter(([, ticket]) => !ticket.brief)));
  }
  sweep() {
    const now = Date.now();
    for (const [k, t] of this.tickets)
      if ((t.brief || now - t.created >= 86400000) && !this.jobs.has(t.id))
        this.tickets.delete(k);
    for (const [id, j] of this.jobs) {
      if (j.picture && j.end && now - j.end >= PICTURE_MS) j.picture = undefined;
      if (j.end && now - j.end >= 900000) this.jobs.delete(id);
      else if (!j.hidden && !this.safe(j)) {
        j.hidden = true;
        this.cancel(j);
      }
    }
  }
  /**
   * 사람을 기다린 시간을 센다 — 기다리기 시작하거나 끝난 것을 볼 때마다 부른다(작업을 읽을 때, 끝날 때, 앱이 0.35초마다 보는
   * 때). durationMs 에서 이것을 빼면 Dolgate 와 원격이 쓴 시간이다.
   */
  noteWaiting(j: Job, now = Date.now()) {
    const waiting = !j.end && !!this.backend.waiting?.(j);
    if (waiting) j.waitingSince ??= now;
    else if (j.waitingSince !== undefined) {
      j.waitedMs = (j.waitedMs ?? 0) + now - j.waitingSince;
      j.waitingSince = undefined;
    }
  }
  cancel(j: Job) {
    if (!j.end && !j.controller.signal.aborted) {
      j.state = "cancelling";
      j.controller.abort();
    }
  }
  /** 작업을 로그에 남긴다(실패해도 작업은 계속한다). */
  private note(j: Job) {
    try {
      this.backend.record?.(j);
    } catch {
      // 로그를 못 써도 작업은 한다.
    }
  }
  private async execute(j: Job) {
    try {
      if (j.refused) throw j.refused;
      if (!this.safe(j)) throw new Fault("access_denied");
      j.result = await this.backend.run(j);
      // 터미널에 친 명령(mosh·SSM 셸)은 셸이 끝을 알려 주지 않으면 종료 코드를 모른다.
      j.state =
        j.result.exitCodeUnknown === true
          ? "unknown"
          : typeof j.result.exitCode === "number" && j.result.exitCode !== 0
            ? "failed"
            : "succeeded";
      if (j.state === "failed") j.reason = "nonzero_exit";
      if (j.state === "unknown") j.reason = "exit_code_unknown";
    } catch (e) {
      const aborted = j.controller.signal.aborted;
      j.reason =
        e instanceof Fault
          ? e.message
          : aborted
            ? "cancelled"
            : "execution_failed";
      if (e instanceof Fault && e.detail)
        j.result = { ...j.result, ...e.detail };
      // 시간이 다 된 명령은 원격에서 아직 돌 수 있다 — 멈춘 것을 확인했을 때(stopped)만 실패로 끝낸다.
      j.state =
        j.reason === "unknown" ||
        (e instanceof Fault && e.uncertain) ||
        (j.reason === "timeout" &&
          j.name === "run_command" &&
          j.result?.stopped !== true)
          ? "unknown"
          : aborted
            ? "cancelled"
            : "failed";
    } finally {
      // 성공과 실패가 같은 모양이 되게 방향은 끝날 때 붙인다.
      if (j.name.endsWith("_file"))
        j.result = {
          ...j.result,
          direction: j.name === "upload_file" ? "upload" : "download",
        };
      j.end = Date.now();
      this.noteWaiting(j, j.end);
      // 친 글은 끝나면 들고 있지 않는다. 기록에는 요약(steps)만 남는다.
      if (j.args.actions) j.args = { ...j.args, actions: undefined };
      j.weight = Buffer.byteLength(JSON.stringify([j.args, j.result]));
      const t = this.tickets.get(
        hash(j.caller.account, j.caller.program, j.args.requestId),
      );
      if (t && t.id === j.operationId) {
        t.state = j.state;
        if (typeof j.result?.exitCode === "number")
          t.exitCode = j.result.exitCode;
        try {
          if (!t.brief) this.saveTickets();
        } catch {
          this.broken = true;
        }
      }
      j.waitingFor = undefined;
      this.note(j);
      this.trim();
    }
  }
  /** 에이전트에게 돌려줄 응답(JSON). 실패의 원문·출처·안내 같은 값은 작업마다 다르게 실린다. */
  async call(
    c: Caller,
    name: string,
    a: Args,
  ): Promise<Record<string, unknown>> {
    try {
      validate(name, a);
    } catch (e) {
      // 고칠 수 있는 입력 오류는 이유 문구와 함께 돌려준다(던지면 이유 코드만 남는다).
      if (e instanceof Fault && e.detail)
        return { reason: e.message, ...e.detail };
      throw e;
    }
    this.sweep();
    const key = hash(c.account, c.program, a.requestId),
      owner = hash(c.account, c.program, c.owner);
    const ticket = a.requestId
      ? this.tickets.get(key)
      : a.operationId && !this.jobs.has(a.operationId)
        ? [...this.tickets.values()].find((t) => t.id === a.operationId)
        : undefined;
    const digest = hash(
      name,
      Object.entries(a).sort(([a], [b]) => a.localeCompare(b)),
    );
    const lookup = name === "get_operation" || name === "cancel_operation";
    let j = this.jobs.get(a.operationId ?? ticket?.id ?? "");
    if (ticket && ticket.owner !== owner) throw new Fault("owner_unverified");
    if (ticket && !lookup && ticket.digest !== digest)
      throw new Fault("request_conflict", {
        message: "This requestId was already used with other arguments.",
        nextStep:
          "Use a new requestId for a new or corrected request. To see what the earlier one did, call get_operation with this requestId.",
      });
    if (j) {
      if (
        hash(j.caller.account, j.caller.program, j.caller.owner) !== owner ||
        j.hidden ||
        !this.safe(j)
      )
        throw new Fault("owner_unverified");
      if (name === "cancel_operation") this.cancel(j);
    } else if (ticket) {
      // A receipt prevents replay after removal, but no longer grants access to the outcome.
      if (ticket.target && !this.backend.hasTarget?.(ticket.target))
        throw new Fault("access_denied");
      return {
        operationId: ticket.id,
        state: ticket.state ?? "unknown",
        exitCode: ticket.exitCode,
        reason: ticket.state ? "result_expired" : "result_unavailable",
      };
    } else if (lookup) throw new Fault("not_found");
    else {
      if (this.broken) throw new Fault("journal_unavailable");
      // 호스트 권한으로 받지 않는 요청도 작업으로 남긴다 — 실행하지 않고 실패해 활동에 거절로 보이고, 같은 요청 번호로
      // 다시 물으면 같은 답을 준다.
      let refused: Fault | undefined;
      try {
        this.backend.admit?.(name, a, c);
      } catch (error) {
        if (!(error instanceof Fault)) throw error;
        refused = error;
      }
      if (
        this.tickets.size >= 50000 ||
        [...this.jobs.values()].filter((x) => !x.end).length >= 128
      )
        throw new Fault("busy");
      const operationId = randomUUID(),
        start = Date.now();
      j = {
        operationId,
        start,
        caller: c,
        args: a,
        name,
        state: "queued",
        controller: new AbortController(),
        hostId: a.hostId,
        ...this.about(name, a, c),
        ...(refused ? { refused } : {}),
        ...(a.actions ? { steps: summarize(a.actions) } : {}),
      };
      const brief = isDesktopTool(name);
      if (a.requestId) {
        this.tickets.set(key, {
          target: this.backend.hasTarget
            ? j.data
              ? hash("vault", j.vaultId)
              : hash(j.hostId, j.vaultId)
            : undefined,
          id: operationId,
          created: start,
          owner,
          digest,
          ...(brief ? { brief } : {}),
        });
        try {
          if (!brief) this.saveTickets();
        } catch {
          this.tickets.delete(key);
          throw new Fault("journal_unavailable");
        }
      }
      this.jobs.set(operationId, j);
      this.note(j);
      j.done = this.execute(j);
      if (!brief) await within(j.done, 9000);
    }
    const desktop = isDesktopTool(j.name);
    if (desktop) await this.follow(j);
    if (!this.safe(j) || j.hidden) throw new Fault("access_denied");
    const now = Date.now();
    this.noteWaiting(j, now);
    const waited = (j.waitedMs ?? 0) + (j.waitingSince === undefined ? 0 : now - j.waitingSince);
    const waiting = j.end ? undefined : this.backend.waiting?.(j);
    const { operationId, state, reason, bytesCompleted, bytesTotal, result } =
      j;
    const step = waiting ? this.backend.waitingStep?.(waiting, j) : undefined;
    return {
      operationId,
      // 원격 화면 작업의 번호는 브리지가 붙인 것이라 에이전트에게 알리지 않는다.
      requestId: desktop ? undefined : j.args.requestId,
      durationMs: (j.end ?? now) - j.start,
      // 그중 사람의 답(로그인·비밀번호·승인)을 기다린 시간. 기다리지 않았으면 싣지 않는다.
      ...(waited > 0 ? { waitedMs: waited } : {}),
      state: waiting ? "waiting_auth" : state,
      reason: waiting ?? reason,
      bytesCompleted,
      bytesTotal,
      // 실행 중인 명령의 출력. 끝난 뒤에는 결과(stdout·stderr)가 있으니 이어 읽던 에이전트(outputCursor)에게만 준다.
      ...(j.live && (!j.end || a.outputCursor !== undefined)
        ? { output: j.live.read(a.outputCursor) }
        : {}),
      ...result,
      ...(desktop && j.end ? pictureOf(j, now) : {}),
      // 사람이 Dolgate 창에서 무엇을 해야 하는지. 에이전트가 사용자에게 그대로 전한다.
      ...(step ? { nextStep: step } : {}),
      ...(!j.end ? { retryAfterMs: 1500 } : {}),
    };
  }
  /** 원격 화면 작업은 끝나거나 사람을 기다리기 시작할 때까지 조금 기다렸다 답한다. */
  private async follow(j: Job) {
    const until = Date.now() + DESKTOP_PATIENCE_MS;
    while (j.done && !j.end && Date.now() < until) {
      await within(j.done, Math.min(200, until - Date.now()));
      if (this.backend.waiting?.(j)) return;
    }
  }
}
/** ms 까지만 기다린다. */
async function within(done: Promise<void>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    done,
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
/** 끝난 작업의 그림. 브리지가 picture 를 MCP 이미지로 바꾼다. 버린 그림이면 화면이 없다고 알린다. */
function pictureOf(j: Job, now: number): Record<string, unknown> {
  const image = j.result?.image as Record<string, unknown> | undefined;
  if (!image) return {};
  if (!j.picture) return { screen: "none", image: undefined };
  const { data, mimeType, at } = j.picture;
  return {
    // 오래전에 뜬 화면이면 알린다(늦게 물었다).
    ...(now - at > 1000 ? { image: { ...image, ageMs: now - at } } : {}),
    picture: { data, mimeType },
  };
}
