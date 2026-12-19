import type { DesktopBackend } from "./backend";
import { Operations, hash, validate, Fault } from "./operations";
import { redactSecrets } from "../ai/redact";
import type { McpControl, McpRow } from "../../common/external-mcp";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { AuthState } from "@shared";
import type { McpAction, McpSettings } from "../../common/external-mcp";
import {
  atomic,
  clients,
  configPath,
  installed,
  registration,
} from "./registration";

const known = new Set([
  "Q6L2SF6YDW/com.anthropic.claude-code",
  "Q6L2SF6YDW/com.anthropic.claudefordesktop",
  "2DC432GLL2/codex",
  "2DC432GLL2/com.openai.codex",
]);
type Peer = { team: string; id: string };
type Guard = { enabled: boolean; agents: McpSettings["agents"] };
export function status(auth: AuthState, guard: Guard, peer?: Peer) {
  const key = peer?.team + "/" + peer?.id;
  const allowed =
    !!peer?.team &&
    (guard.agents.find((a) => a.key === key)?.allowed ?? known.has(key));
  const local = auth.status === "local-only";
  const authenticated = ["authenticated", "offline-authenticated"].includes(
    auth.status,
  );
  const unlocked =
    local ||
    (authenticated &&
      (!auth.vault || ["unlocked", "legacy"].includes(auth.vault.status)));
  const visible = guard.enabled && allowed;
  const reason = !guard.enabled
    ? "mcp_disabled"
    : !allowed
      ? !peer?.team
        ? "unverified_client"
        : guard.agents.some((a) => a.key === key && a.allowed === false)
          ? "access_denied"
          : "approval_required"
      : !local && !authenticated
        ? "login_required"
        : !unlocked
          ? "vault_locked"
          : null;
  return {
    version: 1,
    appRunning: true,
    mcpEnabled: guard.enabled,
    authenticated: visible ? authenticated : null,
    vaultUnlocked: visible ? unlocked : null,
    ready: !reason,
    reason,
    supportedTools: [
      "get_status",
      "list_hosts",
      "list_files",
      "upload_file",
      "download_file",
      "run_command",
      "get_operation",
      "cancel_operation",
    ],
  };
}
function identify(
  binary: string,
  socket: net.Socket,
  packaged: boolean,
): Promise<Peer | undefined> {
  return new Promise((resolve) => {
    const child = spawn(binary, ["--identify", packaged ? "packaged" : "dev"], {
      stdio: ["ignore", "pipe", "ignore", socket],
      timeout: 3000,
    });
    let out = "";
    child.stdout?.on("data", (b) => (out += b));
    child.on("error", () => resolve(undefined));
    child.on("close", (code) => {
      try {
        resolve(code === 0 ? JSON.parse(out) : undefined);
      } catch {
        resolve(undefined);
      }
    });
  });
}
export function createMcpService(
  dir: string,
  binary: string,
  packaged: boolean,
  auth: () => AuthState,
  home = os.homedir(),
  backend?: DesktopBackend,
) {
  const file = path.join(dir, "external-mcp.json");
  let guard: Guard = { enabled: false, agents: [] };
  if (fs.existsSync(file)) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(saved.agents))
        guard = { enabled: saved.enabled === true, agents: saved.agents };
    } catch {
      /* fail closed */
    }
  }
  const save = () => atomic(file, JSON.stringify(guard));
  const base =
    "/tmp/dolgate-" +
    process.getuid!() +
    "-" +
    createHash("sha256").update(dir).digest("hex").slice(0, 16);
  const socketPath = base + "/mcp.sock";
  let issue: string | undefined;
  const ops =
    backend && new Operations(path.join(dir, "mcp-requests.json"), backend);
  const account = () =>
    hash(backend?.account(), auth().session?.user.id ?? auth().status);
  const sweep = () => {
    ops?.sweep();
    backend?.sweep();
  };
  const timer = setInterval(sweep, 2000);
  timer.unref();
  function jobs(action?: McpControl): McpRow[] {
    if (!ops || !backend) return [];
    sweep();
    const rows: McpRow[] = [];
    const recent = new Set(
      [...ops.jobs.values()]
        .filter(
          (j) =>
            !j.hidden &&
            !j.closed &&
            j.stamp === (action?.type === "detail" ? action.id : "") &&
            j.result,
        )
        .slice(-20),
    );
    const prompts = new Set<string>();
    for (const j of ops.jobs.values()) {
      if (j.hidden || j.closed) continue;
      const ssh = j.name === "run_command";
      if (action?.type === "stop" && action.id === j.operationId) ops.cancel(j);
      if (
        ssh &&
        (action?.type === "closeAll" ||
          (action?.type === "close" && action.id === j.stamp) ||
          (action?.type === "clearFinished" &&
            j.end &&
            !backend.links.has(j.stamp) &&
            ![...ops.jobs.values()].some(
              (x) => x.stamp === j.stamp && x.name === "run_command" && !x.end,
            )))
      ) {
        ops.cancel(j);
        backend.close(j.stamp);
        j.closed = true;
        continue;
      }
      const r = j.result;
      const prompt = backend.prompt(j);
      rows.push({
        start: j.start,
        end: j.end,
        id: j.operationId,
        host: j.stamp,
        label: j.label,
        name: j.name,
        prompt: prompt && !prompts.has(prompt.challengeId) ? prompt : undefined,
        state: prompt ? "waiting_auth" : j.state,
        reason: j.reason,
        program: j.caller.program,
        command: ssh ? redactSecrets(j.args.command) : undefined,
        done: !!j.end,
        bytes: j.bytesCompleted,
        total: j.bytesTotal,
        connected: !!backend.links.get(j.stamp)?.id,
        output:
          ssh && r && recent.has(j)
            ? [
                r.stdout,
                r.stderr ? "stderr:\n" + r.stderr : "",
                "exit " + r.exitCode + (r.truncated ? " (truncated)" : ""),
              ].join("\n")
            : undefined,
      });
      if (prompt) prompts.add(prompt.challengeId);
    }
    return rows;
  }
  async function dispatch(line: string, peer?: Peer) {
    try {
      const req = JSON.parse(line);
      if (req.version !== 1) return { reason: "protocol_mismatch" };
      const state = status(auth(), guard, peer);
      if (!state.ready || req.name === "get_status" || !peer) return state;
      if (!backend || !ops) return { reason: "tool_unavailable" };
      if (
        typeof req.owner !== "string" ||
        !/^[-a-f0-9]{36}$/i.test(req.owner) ||
        typeof req.name !== "string"
      )
        return { reason: "invalid_arguments" };
      const scope = account();
      const caller = {
        program: peer.team + "/" + peer.id,
        owner: req.owner,
        account: scope,
        valid: () => status(auth(), guard, peer).ready && account() === scope,
      };
      if (req.name === "list_hosts") {
        validate(req.name, req.arguments);
        return backend.hosts(req.arguments, scope);
      }
      return await ops.call(caller, req.name, req.arguments);
    } catch (e) {
      return { reason: e instanceof Fault ? e.message : "request_failed" };
    }
  }
  const server = net.createServer({ pauseOnConnect: true }, (socket) => {
    socket.on("error", () => {});
    socket.setTimeout(4500, () => socket.destroy());
    void identify(binary, socket, packaged)
      .then((peer) => {
        if (socket.destroyed) return;
        if (peer?.team && guard.enabled) {
          const key = peer.team + "/" + peer.id;
          const agent = guard.agents.find((a) => a.key === key);
          if (
            (!agent && guard.agents.length < 100) ||
            (agent && Date.now() - Date.parse(agent.seen) > 60000)
          ) {
            guard.agents = [
              ...guard.agents.filter((a) => a.key !== key),
              {
                key,
                allowed: agent?.allowed ?? (known.has(key) ? true : null),
                seen: new Date().toISOString(),
              },
            ];
            save();
          }
        }
        let line = "";
        socket.setEncoding("utf8");
        const read = (chunk: string) => {
          line += chunk;
          if (line.length > 1024 * 1024) return socket.destroy();
          if (!line.includes("\n")) return;
          socket.off("data", read);
          socket.pause();
          socket.setTimeout(14000);
          void dispatch(line, peer)
            .then((result) =>
              socket.end(JSON.stringify({ ...result, version: 1 })),
            )
            .catch(() => socket.destroy());
        };
        socket.on("data", read);
        socket.resume();
      })
      .catch(() => socket.destroy());
  });
  server.maxConnections = 16;
  server.on("error", (err) => {
    issue = err.message;
  });
  try {
    fs.mkdirSync(base, { mode: 0o700, recursive: true });
    const stat = fs.lstatSync(base);
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid!() ||
      stat.mode & 0o077
    )
      throw Error("Invalid MCP socket directory");
    if (fs.existsSync(socketPath) && fs.lstatSync(socketPath).isSocket())
      fs.unlinkSync(socketPath);
    server.listen(socketPath);
  } catch (err) {
    issue = String(err);
  }
  function settings(action: McpAction): McpSettings {
    if (action.type === "enable") {
      guard.enabled = action.enabled === true;
      save();
    }
    if (
      action.type === "allow" ||
      action.type === "block" ||
      action.type === "forget"
    ) {
      const item = guard.agents.find((a) => a.key === action.key);
      if (item) {
        if (action.type === "forget")
          guard.agents = guard.agents.filter((a) => a !== item);
        else item.allowed = action.type === "allow";
        save();
      }
    }
    sweep();
    const rows = clients.map((name) => {
      const found = installed(name, home);
      try {
        const op =
          (action.type === "register" || action.type === "remove") &&
          (action.client === name ||
            (action.client === "all" &&
              action.type === "register" &&
              found &&
              registration(
                configPath(name, home),
                binary,
                socketPath,
                "read",
              ) === "absent"))
            ? action.type
            : "read";
        return {
          name,
          installed: found,
          state: registration(configPath(name, home), binary, socketPath, op),
        };
      } catch (e) {
        return {
          name,
          installed: found,
          state: "conflict" as const,
          error: (e as NodeJS.ErrnoException).code || "Configuration error",
        };
      }
    });
    return {
      ...guard,
      clients: rows,
      issue:
        issue || (!fs.existsSync(binary) ? "Bridge unavailable" : undefined),
    };
  }
  server.on("close", () => {
    clearInterval(timer);
    for (const j of ops?.jobs.values() ?? []) ops?.cancel(j);
    if (backend) for (const k of backend.links.keys()) backend.close(k);
  });
  return { settings, socketPath, server, jobs };
}
