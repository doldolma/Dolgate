import { Slots } from "./queue";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  normalizeJumpHostIds,
  isAwsEc2WindowsPlatform,
  getAwsEc2HostSshPort,
  type HostRecord,
  type HostSecretInput,
} from "@shared";
import type { MainIpcContext, SftpCompatibleHostRecord } from "../ipc/context";
import { connectAwsEc2OverSsm } from "../ipc/aws-ec2-ssh-over-ssm";
import { connectSftpEndpoint } from "../ipc/sftp";
import { findHostNeedingPassword } from "../ipc/connect-credentials";
import { resolveLocalAgentEndpoint } from "../ipc/agent-endpoint";
import { redactSecrets } from "../ai/redact";
import { hash, Fault, type Args, type Job, type Backend } from "./operations";

function supported(h: HostRecord | null): h is SftpCompatibleHostRecord {
  return (
    !!h &&
    (h.kind === "ssh" ||
      h.kind === "warpgate-ssh" ||
      (h.kind === "aws-ec2" && !isAwsEc2WindowsPlatform(h.awsPlatform)))
  );
}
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
interface Link {
  login?: boolean;
  credentials?: string;
  controller: AbortController;
  id?: string;
  ready: Promise<string>;
  users: number;
  last: number;
  valid: () => boolean;
}
type Answers = Record<string, HostSecretInput>;
export class DesktopBackend implements Backend {
  readonly passwords = new Map<
    string,
    { challenge: string; label: string; answer: (value: string) => void }
  >();
  private ask(j: Job, label: string, signal: AbortSignal) {
    const key = this.passwordKey(j);
    signal.throwIfAborted();
    return new Promise<string>((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.passwords.delete(key);
      };
      const abort = () => {
        clear();
        reject(signal.reason);
      };
      const timer = setTimeout(
        () => {
          clear();
          reject(new Fault("authentication_timeout"));
        },
        Math.max(0, j.start + 300000 - Date.now()),
      );
      signal.addEventListener("abort", abort, { once: true });
      this.passwords.set(key, {
        challenge: randomUUID(),
        label,
        answer: (value) => {
          if (typeof value === "string" && value) {
            clear();
            resolve(value);
          }
        },
      });
    });
  }
  links = new Map<string, Link>();
  private commands = new Slots(10);
  private hostsInUse = new Map<string, { slots: Slots; count: number }>();
  private files = new Slots(3);
  constructor(private ctx: MainIpcContext) {}
  describe(id: string) {
    const host = this.ctx.vaults.getHost(id);
    if (!supported(host)) throw new Fault("host_unavailable");
    const {
      updatedAt,
      createdAt,
      detectedOs,
      favorite,
      tags,
      groupName,
      label,
      terminalThemeId,
      ...connection
    } = host;
    const vaultId = this.ctx.vaults.scopeOfHost(id).id;
    const hops =
      host.kind === "ssh"
        ? normalizeJumpHostIds(host.jumpHostIds, host.jumpHostId).map((hop) =>
            (() => {
              const record = this.ctx.vaults.getHostInSameVault(host.id, hop);
              if (!record) return null;
              const {
                updatedAt,
                createdAt,
                detectedOs,
                favorite,
                tags,
                groupName,
                label,
                terminalThemeId,
                ...route
              } = record;
              return route;
            })(),
          )
        : [];
    return {
      label,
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
  hosts(a: Args, account: string) {
    const rows = this.ctx.vaults
      .listHosts()
      .filter(supported)
      .map((h) => {
        const info =
          h.kind === "ssh"
            ? { address: h.hostname, port: h.port, username: h.username }
            : h.kind === "aws-ec2"
              ? {
                  address: h.awsPrivateIp ?? h.awsInstanceId,
                  port: getAwsEc2HostSshPort(h),
                  username: h.awsSshUsername,
                  description: h.awsInstanceName,
                }
              : {
                  address: h.warpgateSshHost,
                  port: h.warpgateSshPort,
                  username: h.warpgateUsername,
                  description: h.warpgateTargetName,
                };
        return {
          connected:
            this.links.size > 0 &&
            !!this.links.get(this.describe(h.id).stamp)?.id,
          hostId: h.id,
          label: h.label,
          kind: h.kind,
          os: h.detectedOs,
          group: h.groupName,
          tags: h.tags,
          capabilities: [
            "run_command",
            "list_files",
            "upload_file",
            "download_file",
          ],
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
  audit(j: Job) {
    const { hostId, command, remotePath } = j.args;
    if (
      !j.caller.valid() &&
      (!j.end ||
        j.caller.account !==
          hash(
            this.account(),
            this.ctx.authService.getState().session?.user.id ??
              this.ctx.authService.getState().status,
          ))
    )
      return;
    if (!j.end && this.ctx.vaults.scopeOfHost(hostId).id !== j.vaultId) return;
    this.ctx.activityLogs.append(
      "info",
      "audit",
      "MCP " + j.name + " " + (j.end ? j.state : "started"),
      {
        hostId,
        vaultId: j.vaultId,
        operationId: j.operationId,
        actor: j.caller.program,
        operationPhase: j.end ? "end" : "start",
        status: j.end ? j.state : "started",
        direction:
          j.name === "upload_file"
            ? "upload"
            : j.name === "download_file"
              ? "download"
              : undefined,
        fileName: remotePath
          ? redactSecrets(path.posix.basename(remotePath))
          : undefined,
        durationMs: Date.now() - j.start,
        command: command ? redactSecrets(command).slice(0, 160) : undefined,
        remotePath: remotePath ? redactSecrets(remotePath) : undefined,
        bytes: j.bytesCompleted,
        exitCode: j.result?.exitCode,
      },
    );
  }
  private async credentials(h: SftpCompatibleHostRecord, answers: Answers) {
    if (h.kind !== "ssh") return undefined;
    const auth = await this.ctx.resolveSshAuth(h, answers[h.id]);
    const jump = await this.ctx.resolveJumpHostTarget(h, answers);
    return hash(auth.username, auth.authType, auth.secrets, jump);
  }
  private async open(
    h: SftpCompatibleHostRecord,
    signal: AbortSignal,
    answers: Answers,
    onLogin: (active: boolean) => void,
  ) {
    const c = this.ctx;
    const common = {
      hostId: h.id,
      hostLabel: h.label,
      title: "MCP · " + h.label,
      cols: 100,
      rows: 30,
      execOnly: true,
    };
    if (h.kind === "aws-ec2")
      return connectAwsEc2OverSsm(c, h, {
        ...common,
        awaitReady: true,
        onLogin,
        signal,
      });
    if (h.kind === "warpgate-ssh") {
      const keys = c.resolveTrustedHostKeys({
        id: h.id,
        hostname: h.warpgateSshHost,
        port: h.warpgateSshPort,
      });
      signal.throwIfAborted();
      return c.coreManager.connectAndAwaitReady(
        {
          ...common,
          host: h.warpgateSshHost,
          port: h.warpgateSshPort,
          username: h.warpgateUsername + ":" + h.warpgateTargetName,
          authType: "keyboardInteractive",
          transport: "warpgate",
          trustedHostKeysBase64: keys,
          trustedHostKeyBase64: keys[0],
        },
        signal,
      );
    }
    const { username, authType, secrets } = await c.resolveSshAuth(
      h,
      answers[h.id],
    );
    await c.ensureCertificateAuthReady(h, secrets, authType);
    const jump = await c.resolveJumpHostTarget(h, answers);
    const keys = c.resolveTrustedHostKeys(h);
    const agent =
      authType === "agent" ? await resolveLocalAgentEndpoint() : null;
    signal.throwIfAborted();
    return c.coreManager.connectAndAwaitReady(
      {
        ...common,
        host: h.hostname,
        port: h.port,
        username,
        authType,
        password: secrets.password,
        privateKeyPem: secrets.privateKeyPem,
        certificateText: secrets.certificateText,
        passphrase: secrets.passphrase,
        jump,
        ...c.resolveTailnetRoute(h),
        trustedHostKeysBase64: keys,
        trustedHostKeyBase64: keys[0],
        authAgentEndpoint: agent?.endpoint,
        authAgentEndpointKind: agent?.kind,
        transport: "ssh",
      },
      signal,
    );
  }
  close(key: string) {
    const link = this.links.get(key);
    this.links.delete(key);
    link?.controller.abort();
    if (link?.id) this.ctx.coreManager.disconnect(link.id);
  }
  sweep() {
    for (const [key, l] of this.links)
      if (
        !l.valid() ||
        (!l.users && Date.now() - l.last >= 300000) ||
        (l.id && !this.ctx.coreManager.hasExecSession(l.id))
      )
        this.close(key);
  }
  private check(j: Job) {
    j.controller.signal.throwIfAborted();
    if (!j.caller.valid() || this.describe(j.args.hostId).stamp !== j.stamp)
      throw new Fault("access_denied");
  }
  private async collectAnswers(
    h: SftpCompatibleHostRecord,
    j: Job,
    signal: AbortSignal,
  ) {
    const answers: Answers = Object.create(null);
    if (h.kind === "ssh") {
      for (;;) {
        const id = await findHostNeedingPassword(
          this.ctx,
          h,
          answers[h.id],
          answers,
        );
        if (!id) break;
        signal.throwIfAborted();
        if (answers[id]) throw new Fault("credentials_required");
        const hop =
          id === h.id ? h : this.ctx.vaults.getHostInSameVault(h.id, id);
        if (!hop) throw new Fault("host_unavailable");

        answers[id] = { password: await this.ask(j, hop.label, signal) };
        signal.throwIfAborted();
      }
    }
    return answers;
  }
  passwordKey(j: Job) {
    return j.name === "run_command" ? j.stamp : j.operationId;
  }
  async run(j: Job) {
    const h = this.ctx.vaults.getHost(j.args.hostId);
    if (!supported(h)) throw new Fault("host_unavailable");
    const signal = j.controller.signal;
    const pause = () => wait(150, undefined, { signal });
    if (j.name !== "run_command") {
      j.state = "connecting";
      const answers = await this.collectAnswers(h, j, signal);
      j.state = "queued";

      const release = await this.files.acquire(signal);
      try {
        this.check(j);
        return await this.transfer(j, answers);
      } finally {
        release();
      }
    }
    const key = j.stamp,
      core = this.ctx.coreManager;
    const group = this.hostsInUse.get(key) ?? { slots: new Slots(3), count: 0 };
    group.count++;
    this.hostsInUse.set(key, group);
    let unlock: (() => void) | undefined;
    try {
      unlock = await group.slots.acquire(signal);
      const credentials = await this.credentials(h, {});
      let link: Link;
      for (;;) {
        this.check(j);
        this.sweep();
        const existing = this.links.get(key);
        if (existing && existing.credentials !== credentials) {
          if (existing.users) {
            await pause();
            continue;
          }
          this.close(key);
          continue;
        }
        if (existing) {
          if (existing.users >= 3) {
            await pause();
            continue;
          }
          link = existing;
          break;
        }
        if (this.links.size >= 20) {
          const idle = [...this.links]
            .filter(([, l]) => !l.users)
            .sort((a, b) => a[1].last - b[1].last)[0];
          if (!idle) {
            await pause();
            continue;
          }
          this.close(idle[0]);
        }
        let awsTarget: string | undefined;
        const target = () => {
          const record = this.ctx.vaults.getHost(h.id);
          return record?.kind === "aws-ec2"
            ? hash(record.awsSshUsername, getAwsEc2HostSshPort(record))
            : undefined;
        };
        const valid = () => {
          try {
            return (
              this.describe(h.id).stamp === key &&
              (!awsTarget || target() === awsTarget)
            );
          } catch {
            return false;
          }
        };
        const controller = new AbortController();
        link = {
          controller,
          credentials,
          valid,
          users: 0,
          last: Date.now(),
          ready: this.collectAnswers(h, j, controller.signal)
            .then(async (answers) => {
              controller.signal.throwIfAborted();
              if (credentials !== (await this.credentials(h, {})) || !valid())
                throw new Fault("access_denied");
              controller.signal.throwIfAborted();
              return this.open(h, controller.signal, answers, (active) => {
                if (link) link.login = active;
              });
            })
            .then(({ sessionId }) => {
              if (this.links.get(key) !== link || !valid()) {
                core.disconnect(sessionId);
                throw new Fault("access_denied");
              }
              awsTarget = target();
              link.id = sessionId;
              return sessionId;
            }),
        };
        this.links.set(key, link);
        break;
      }
      link.users++;
      try {
        j.state = "connecting";
        const sessionId = await this.ready(j, link.ready);
        j.state = "queued";
        const release = await this.commands.acquire(signal);
        try {
          this.check(j);
          if (credentials !== (await this.credentials(h, {})))
            throw new Fault("access_denied");
          this.check(j);
          if (!link.valid() || this.links.get(key) !== link)
            throw new Fault("connection_lost");

          j.state = "running";
          const r = await core.runCommand(sessionId, j.args.command, {
            timeoutMs: (j.args.timeout ?? 60) * 1000,
            signal,
          });
          return {
            ...r,
            stdout: redactSecrets(r.stdout),
            stderr: redactSecrets(r.stderr),
          };
        } catch (e) {
          if (e instanceof Fault || j.state !== "running") throw e;
          throw new Fault(
            signal.aborted
              ? "unknown"
              : /timeout|deadline exceeded/i.test(String(e))
                ? "timeout"
                : "unknown",
          );
        } finally {
          release();
        }
      } finally {
        link.last = Date.now();
        if (!--link.users && !link.id && this.links.get(key) === link)
          this.close(key);
      }
    } finally {
      unlock?.();
      if (!--group.count) this.hostsInUse.delete(key);
    }
  }
  private async ready<T>(j: Job, p: Promise<T>) {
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
            () => reject(new Fault("authentication_timeout")),
            j.state === "connecting"
              ? Math.max(0, j.start + 300000 - Date.now())
              : 300000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
  waiting(j: Job) {
    if (j.state !== "connecting") return undefined;
    if (this.passwords.has(this.passwordKey(j))) return "credentials_required";
    if (this.prompt(j)) return "keyboard_interactive";
    if (
      j.reason === "aws_sso" ||
      (!j.endpointId && this.links.get(j.stamp)?.login)
    )
      return "aws_sso";
    if (this.ctx.coreManager.mcpTrustPending(j.args.hostId, j.endpointId))
      return "host_key";
  }
  prompt(j: Job) {
    if (j.state !== "connecting") return;
    return this.ctx.coreManager.mcpPrompt(j.args.hostId, j.endpointId);
  }
  private async transfer(
    j: Job,
    answers: Answers,
  ): Promise<Record<string, unknown>> {
    const a = j.args,
      endpointId = randomUUID(),
      core = this.ctx.coreManager;
    j.endpointId = endpointId;
    core.trackMcpEndpoint(endpointId, true);
    const cleanup = async () => {
      await core.sftpDisconnect(endpointId).catch(() => {});
      await this.ctx.stopAwsSftpTunnelForEndpoint(endpointId).catch(() => {});
    };
    j.state = "connecting";
    let pending = true;
    const connection = connectSftpEndpoint(
      this.ctx,
      {
        endpointId,
        hostId: a.hostId,
        secrets: answers[a.hostId],
        jumpSecrets: answers,
      },
      {
        ephemeral: true,
        signal: j.controller.signal,
        onLogin: (active) => {
          j.reason = active ? "aws_sso" : undefined;
        },
      },
    ).finally(() => {
      pending = false;
    });
    try {
      const endpoint = await this.ready(j, connection);
      if ("credentialsNeeded" in endpoint)
        throw new Fault("credentials_required");
      this.check(j);
      j.state = "running";
      if (j.name === "list_files") {
        const listing = await this.ready(
          j,
          core.sftpList({ endpointId, path: a.remotePath }),
        );
        return page(
          listing.entries.filter(
            (e) =>
              !a.search ||
              e.name.toLowerCase().includes(a.search.toLowerCase()),
          ),
          a,
          (e) => e.name,
          hash(j.stamp, j.caller.program, j.caller.owner),
        );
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
              name: path.basename(upload ? a.remotePath : a.localPath),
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
          if (!job) throw new Fault("unknown");
          j.bytesCompleted = job.bytesCompleted;
          j.bytesTotal = job.bytesTotal;
          if (job.status === "completed") return {};
          if (job.status === "cancelled") throw new Fault("cancelled");
          if (job.status === "failed") {
            const message = JSON.stringify([
              job.detailMessage,
              job.errorMessage,
              job.failedItems,
            ]);
            throw new Fault(
              message.includes("destination_exists")
                ? "destination_exists"
                : message.includes("unsupported") ||
                    job.errorCode === "operation_unsupported"
                  ? "unsupported"
                  : (job.errorCode ?? "transfer_failed"),
            );
          }
          if (!stopped && j.controller.signal.aborted) {
            stopped = true;
            await core.cancelSftpTransfer(id);
          }
          await wait(150);
        }
      } finally {
        core.releasePrivateTransfer(id);
      }
    } finally {
      if (pending) void connection.then(cleanup, cleanup);
      if (pending) j.controller.abort();
      await cleanup();
      core.trackMcpEndpoint(endpointId, false);
    }
  }
}
