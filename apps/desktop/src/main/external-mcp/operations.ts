import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { atomic } from "./registration";
export const hash = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export class Fault extends Error {}
export interface Args {
  hostId: string;
  requestId?: string;
  operationId?: string;
  command: string;
  timeout?: number;
  remotePath: string;
  localPath: string;
  search?: string;
  group?: string;
  tag?: string;
  limit?: number;
  cursor?: string;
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
}
interface Ticket {
  state?: string;
  exitCode?: number;
  id: string;
  owner: string;
  digest: string;
  created: number;
}
export interface Backend {
  describe(id: string): { vaultId?: string; stamp: string; label: string };
  waiting?(job: Job): string | undefined;
  run(job: Job): Promise<Record<string, unknown>>;
  audit(job: Job): void;
}
const fields: Record<string, string[]> = {
  run_command: ["command", "timeout"],
  list_files: ["remotePath", "search", "limit", "cursor"],
  upload_file: ["remotePath", "localPath"],
  download_file: ["remotePath", "localPath"],
};
export function validate(name: string, a: Args) {
  if (
    ![
      "list_hosts",
      "get_operation",
      "cancel_operation",
      ...Object.keys(fields),
    ].includes(name)
  )
    throw new Fault("invalid_arguments");
  const keys =
    name === "list_hosts"
      ? ["search", "group", "tag", "limit", "cursor"]
      : name.endsWith("_operation")
        ? ["operationId", "requestId"]
        : ["hostId", "requestId", ...(fields[name] ?? [])];
  if (
    !a ||
    typeof a !== "object" ||
    Array.isArray(a) ||
    Object.entries(a).some(
      ([k, v]) =>
        !keys.includes(k) ||
        (["limit", "timeout"].includes(k)
          ? !Number.isInteger(v) || v < 1 || v > (k === "limit" ? 500 : 1800)
          : typeof v !== "string" ||
            !v.trim() ||
            v.includes("\0") ||
            v.length > (k === "command" ? 65536 : 4096)),
    )
  )
    throw new Fault("invalid_arguments");
  if (name === "list_hosts") return;
  if (name.endsWith("_operation")) {
    if (!!a.operationId === !!a.requestId) throw new Fault("invalid_arguments");
    return;
  }
  if (
    !Object.hasOwn(fields, name) ||
    !a.hostId ||
    (!a.requestId && name !== "list_files") ||
    (name === "run_command"
      ? !a.command
      : !a.remotePath?.startsWith("/") ||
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
      return (
        j.caller.valid() &&
        (j.end
          ? j.vaultId === this.backend.describe(j.args.hostId).vaultId
          : j.stamp === this.backend.describe(j.args.hostId).stamp)
      );
    } catch {
      return false;
    }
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
  private async execute(j: Job) {
    try {
      if (!this.safe(j)) throw new Fault("access_denied");
      this.log(j);
      j.result = await this.backend.run(j);
      j.state =
        typeof j.result.exitCode === "number" && j.result.exitCode !== 0
          ? "failed"
          : "succeeded";
      if (j.state === "failed") j.reason = "nonzero_exit";
      if (j.name.endsWith("_file"))
        j.result.direction = j.name === "upload_file" ? "upload" : "download";
    } catch (e) {
      j.reason = e instanceof Fault ? e.message : "execution_failed";
      j.state =
        j.reason === "unknown" ||
        (j.reason === "timeout" && j.name === "run_command")
          ? "unknown"
          : j.controller.signal.aborted
            ? "cancelled"
            : "failed";
    } finally {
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
      this.trim();
      this.log(j);
    }
  }
  private log(j: Job) {
    try {
      this.backend.audit(j);
    } catch {
      /* failed audit must never trigger a retry */
    }
  }
  async call(c: Caller, name: string, a: Args) {
    validate(name, a);
    this.sweep();
    const key = hash(c.account, c.program, a.requestId),
      owner = hash(c.account, c.program, c.owner);
    const ticket = a.requestId ? this.tickets.get(key) : undefined;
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
    } else if (ticket)
      return {
        operationId: ticket.id,
        state: ticket.state ?? "unknown",
        exitCode: ticket.exitCode,
        reason: ticket.state ? "result_expired" : "result_unavailable",
      };
    else if (lookup) throw new Fault("not_found");
    else {
      if (this.broken) throw new Fault("journal_unavailable");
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
        ...this.backend.describe(a.hostId),
      };
      if (a.requestId) {
        this.tickets.set(key, {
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
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.execute(j),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 9000);
        }),
      ]).finally(() => clearTimeout(timer));
    }
    if (!this.safe(j) || j.hidden) throw new Fault("access_denied");
    const waiting = this.backend.waiting?.(j);
    const { operationId, state, reason, bytesCompleted, bytesTotal, result } =
      j;
    return {
      operationId,
      requestId: j.args.requestId,
      durationMs: (j.end ?? Date.now()) - j.start,
      state: waiting ? "waiting_auth" : state,
      reason: waiting ?? reason,
      bytesCompleted,
      bytesTotal,
      ...result,
      ...(!j.end ? { retryAfterMs: 1500 } : {}),
    };
  }
}
