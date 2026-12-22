import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { atomic } from "./registration";
export const hash = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
/** 에이전트에게 돌려줄 실패. message 는 이유 코드(reason)다. */
export class Fault extends Error {
  constructor(
    reason: string,
    /** 응답에 함께 실을 값(원문 message, source, nextStep 등). state·reason 은 넣지 않는다. */
    readonly detail?: Record<string, unknown>,
    /** 실행됐는지 알 수 없다 — state 를 unknown 으로 둔다(자동 재시도 금지). */
    readonly uncertain = false,
  ) {
    super(reason);
  }
}
/** 상대 경로는 셸의 현재 폴더가 아니라 SFTP 서버 기준으로 풀려 엉뚱한 곳을 가리킨다. */
const relativeRemotePath =
  'remotePath must be an absolute SFTP path starting with "/". Omit remotePath in list_files to see the SFTP home, then use the absolute paths it returns.';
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
  /** 저장할 내용(포트포워딩 규칙·호스트·스니펫). 준 필드만 바꾼다. */
  rule?: Record<string, unknown>;
  host?: Record<string, unknown>;
  snippet?: Record<string, unknown>;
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
  hidden?: boolean;
  closed?: boolean;
  weight?: number;
  vaultId?: string;
  endpointId?: string;
  /** 지금 사람을 기다리는 이유(sudo 비밀번호 등). 연결을 기다리는 것은 백엔드가 따로 안다. */
  waitingFor?: string;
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
}
/** 작업의 대상. 호스트 작업은 describe(호스트), 데이터 작업은 Backend.target 이 정한다. */
export interface Target {
  vaultId?: string;
  stamp: string;
  label: string;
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
}
export interface Backend {
  describe(id: string): { vaultId?: string; stamp: string; label: string };
  /** 호스트가 아닌 작업(앱의 저장 데이터)의 대상. 그런 작업이 아니면 undefined 다. 대상이 없으면 Fault 를 던진다. */
  target?(name: string, a: Args): Target | undefined;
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
  admit?(name: string, a: Args): void;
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
  snippet: {
    keys: ["action", "snippetId", "vaultId", "snippet"],
    actions: ["save", "delete"],
  },
};
/** 바로 답하는 읽기(요청 기록 없음). */
export const readTools: Record<string, string[]> = {
  list_hosts: ["search", "group", "tag", "limit", "cursor"],
  get_host: ["hostId"],
  list_credentials: ["vaultId", "search", "limit", "cursor"],
  list_groups: ["vaultId", "search"],
  list_port_forwards: ["hostId", "search", "limit", "cursor"],
  list_snippets: ["vaultId", "search", "limit", "cursor"],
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
export function validate(name: string, a: Args) {
  const data = Object.hasOwn(dataTools, name) ? dataTools[name] : undefined;
  const keys = Object.hasOwn(readTools, name)
    ? readTools[name]
    : name === "get_operation"
      ? ["operationId", "requestId", "outputCursor"]
      : name === "cancel_operation"
        ? ["operationId", "requestId"]
        : data
          ? ["requestId", ...data.keys]
          : Object.hasOwn(fields, name)
            ? ["hostId", "requestId", ...fields[name]]
            : undefined;
  if (!keys) throw new Fault("invalid_arguments");
  if (
    !a ||
    typeof a !== "object" ||
    Array.isArray(a) ||
    Object.entries(a).some(
      ([k, v]) =>
        !keys.includes(k) ||
        (["limit", "timeout"].includes(k)
          ? !Number.isInteger(v) || v < 1 || v > (k === "limit" ? 500 : 1800)
          : k === "sudo"
            ? typeof v !== "boolean"
            : objectArgs.has(k)
              ? !v ||
                typeof v !== "object" ||
                Array.isArray(v) ||
                JSON.stringify(v).length > 65536
              : k === "action"
                ? !data?.actions?.includes(v as string)
                : k === "hostIds"
                  ? !Array.isArray(v) ||
                    v.length < 1 ||
                    v.length > 100 ||
                    v.some((id) => badText(id))
                  : k === "mode"
                    ? !groupRemoveModes.includes(v as string)
                    : badText(v, k === "command" ? 65536 : 4096)),
    )
  )
    throw new Fault("invalid_arguments");
  if (Object.hasOwn(readTools, name)) {
    if (name === "get_host" && !a.hostId) throw new Fault("invalid_arguments");
    return;
  }
  if (name.endsWith("_operation")) {
    if (!!a.operationId === !!a.requestId) throw new Fault("invalid_arguments");
    return;
  }
  if (data) {
    const need = (ok: unknown) => {
      if (!ok) throw new Fault("invalid_arguments");
    };
    need(a.requestId);
    if (data.actions) need(a.action);
    if (name === "port_forward")
      need(a.action === "save" ? a.rule : a.ruleId);
    if (name === "save_host") need(a.host);
    if (name === "delete_host") need(a.hostIds);
    if (name === "save_group") need(a.newPath);
    if (name === "delete_group") need(a.path);
    if (name === "snippet")
      need(a.action === "save" ? a.snippet : a.snippetId);
    return;
  }
  if (
    name !== "run_command" &&
    a.remotePath !== undefined &&
    !a.remotePath.startsWith("/")
  )
    throw new Fault("invalid_arguments", { message: relativeRemotePath });
  if (
    !Object.hasOwn(fields, name) ||
    !a.hostId ||
    (!a.requestId && name !== "list_files") ||
    (name === "run_command"
      ? !a.command
      : (!(name === "list_files" && a.remotePath === undefined) &&
          !a.remotePath?.startsWith("/")) ||
        (name !== "list_files" &&
          (!a.localPath?.startsWith("/") ||
            [a.remotePath, a.localPath].some((p) => /\/(\.{0,2})$/.test(p)))))
  )
    throw new Fault("invalid_arguments");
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
        ? j.vaultId === this.backend.describe(j.args.hostId).vaultId
        : j.stamp === this.backend.describe(j.args.hostId).stamp;
    } catch {
      return false;
    }
  }
  /** 작업의 대상. 데이터 작업이면 백엔드가 정하고, 아니면 호스트다. */
  private about(name: string, a: Args): Target {
    return this.backend.target?.(name, a) ?? this.backend.describe(a.hostId);
  }
  sweep() {
    const now = Date.now();
    for (const [k, t] of this.tickets)
      if (now - t.created >= 86400000 && !this.jobs.has(t.id))
        this.tickets.delete(k);
    for (const [id, j] of this.jobs) {
      if (j.end && now - j.end >= 900000) this.jobs.delete(id);
      else if (!j.hidden && !this.safe(j)) {
        j.hidden = true;
        this.cancel(j);
      }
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
      j.weight = Buffer.byteLength(JSON.stringify([j.args, j.result]));
      const t = this.tickets.get(
        hash(j.caller.account, j.caller.program, j.args.requestId),
      );
      if (t && t.id === j.operationId) {
        t.state = j.state;
        if (typeof j.result?.exitCode === "number")
          t.exitCode = j.result.exitCode;
        try {
          atomic(this.file, JSON.stringify([...this.tickets]));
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
      throw new Fault("request_conflict");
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
        this.backend.admit?.(name, a);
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
        ...this.about(name, a),
        ...(refused ? { refused } : {}),
      };
      if (a.requestId) {
        this.tickets.set(key, {
          target: this.backend.hasTarget
            ? j.data
              ? hash("vault", j.vaultId)
              : hash(j.args.hostId, j.vaultId)
            : undefined,
          id: operationId,
          created: start,
          owner,
          digest,
        });
        try {
          atomic(this.file, JSON.stringify([...this.tickets]));
        } catch {
          this.tickets.delete(key);
          throw new Fault("journal_unavailable");
        }
      }
      this.jobs.set(operationId, j);
      this.note(j);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.execute(j),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 9000);
        }),
      ]).finally(() => clearTimeout(timer));
    }
    if (!this.safe(j) || j.hidden) throw new Fault("access_denied");
    const waiting = j.end ? undefined : this.backend.waiting?.(j);
    const { operationId, state, reason, bytesCompleted, bytesTotal, result } =
      j;
    const step = waiting ? this.backend.waitingStep?.(waiting, j) : undefined;
    return {
      operationId,
      requestId: j.args.requestId,
      durationMs: (j.end ?? Date.now()) - j.start,
      state: waiting ? "waiting_auth" : state,
      reason: waiting ?? reason,
      bytesCompleted,
      bytesTotal,
      // 실행 중인 명령의 출력. 끝난 뒤에는 결과(stdout·stderr)가 있으니 이어 읽던 에이전트(outputCursor)에게만 준다.
      ...(j.live && (!j.end || a.outputCursor !== undefined)
        ? { output: j.live.read(a.outputCursor) }
        : {}),
      ...result,
      // 사람이 Dolgate 창에서 무엇을 해야 하는지. 에이전트가 사용자에게 그대로 전한다.
      ...(step ? { nextStep: step } : {}),
      ...(!j.end ? { retryAfterMs: 1500 } : {}),
    };
  }
}
