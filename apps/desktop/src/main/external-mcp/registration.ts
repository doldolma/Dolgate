import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import type { McpClient, McpSettings } from "../../common/external-mcp";

export const clients: McpClient[] = [
  "Claude Desktop",
  "Claude Code",
  "Codex / ChatGPT",
];
const begin = "# BEGIN Dolgate managed MCP";
const end = "# END Dolgate managed MCP";
export function configPath(name: McpClient, home: string) {
  if (name === "Claude Desktop")
    return path.join(
      home,
      "Library/Application Support/Claude/claude_desktop_config.json",
    );
  if (name === "Claude Code")
    return process.env.CLAUDE_CONFIG_DIR
      ? path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json")
      : path.join(home, ".claude.json");
  return path.join(
    process.env.CODEX_HOME || path.join(home, ".codex"),
    "config.toml",
  );
}
export function matchesClient(name: McpClient, file: string) {
  const base = path.basename(file);
  try {
    if (!path.isAbsolute(file)) return false;
    if (base.endsWith(".app"))
      return (
        (name === "Claude Desktop"
          ? base === "Claude.app"
          : name === "Codex / ChatGPT" &&
            ["Codex.app", "ChatGPT.app"].includes(base)) &&
        fs.statSync(path.join(file, "Contents", "Info.plist")).isFile()
      );
    if (
      name === "Claude Desktop" ||
      base !== (name === "Claude Code" ? "claude" : "codex")
    )
      return false;
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
export function installed(name: McpClient, home: string) {
  const bins =
    name === "Claude Code"
      ? ["claude"]
      : name === "Codex / ChatGPT"
        ? ["codex"]
        : [];
  const apps =
    name === "Claude Desktop"
      ? ["Claude"]
      : name === "Codex / ChatGPT"
        ? ["ChatGPT", "Codex"]
        : [];
  return (
    apps.some((app) =>
      ["/Applications", path.join(home, "Applications")].some((dir) =>
        matchesClient(name, path.join(dir, app + ".app")),
      ),
    ) ||
    bins.some((bin) =>
      [
        ...(process.env.PATH?.split(":") ?? []),
        path.join(home, ".local/bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
      ].some((dir) => dir && matchesClient(name, path.join(dir, bin))),
    )
  );
}
export function atomic(file: string, data: string, previous?: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    if (previous !== undefined) {
      if (
        fs.lstatSync(file).isSymbolicLink() ||
        fs.readFileSync(file, "utf8") !== previous
      )
        throw Error("Configuration changed");
      fs.writeFileSync(tmp + ".bak", previous, { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp + ".bak", file + ".dolgate.bak");
    }
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(tmp + ".bak", { force: true });
  }
}
type State = McpSettings["clients"][number]["state"];
export function registration(
  file: string,
  command: string,
  socket: string,
  action: "read" | "register" | "remove",
): State {
  const toml = file.endsWith(".toml");
  const exists = fs.existsSync(file);
  const original = exists ? fs.readFileSync(file, "utf8") : undefined;
  const text = original ?? (toml ? "" : "{}");
  const read = (s: string) => (toml ? parse(s) : JSON.parse(s));
  const doc = read(text);
  const key = toml ? "mcp_servers" : "mcpServers";
  if (!doc || typeof doc !== "object" || Array.isArray(doc))
    throw Error("Invalid configuration");
  const entries = doc[key] ?? {};
  if (typeof entries !== "object" || Array.isArray(entries))
    throw Error("Invalid MCP configuration");
  const entry = entries.dolgate;
  const expected = { command, args: ["--socket", socket] };
  const block = (cmd: string, addr: string) =>
    [
      begin,
      "[mcp_servers.dolgate]",
      "command = " + JSON.stringify(cmd),
      "args = " + JSON.stringify(["--socket", addr]),
      end,
    ].join("\n");
  const managed =
    entry &&
    typeof entry.command === "string" &&
    path.basename(entry.command) === "dolgate-mcp" &&
    entry.args?.[0] === "--socket" &&
    typeof entry.args[1] === "string" &&
    entry.args[1] === socket &&
    isDeepStrictEqual(
      { ...entry },
      {
        command: entry.command,
        args: ["--socket", socket],
      },
    );
  const old = managed ? block(entry.command, socket) : "";
  if (entry !== undefined && (!managed || (toml && !text.includes(old))))
    return "conflict";
  const state = !entry
    ? "absent"
    : entry.command === command
      ? "registered"
      : "repair";
  if (
    action === "read" ||
    (action === "register" && state === "registered") ||
    (action === "remove" && !entry)
  )
    return state;
  if (action === "register" && !fs.existsSync(command))
    throw Error("Bridge unavailable");
  if (action === "remove") delete entries.dolgate;
  else entries.dolgate = expected;
  doc[key] = entries;
  let next: string;
  if (toml) {
    const replacement = action === "remove" ? "" : block(command, socket);
    next = entry
      ? text.replace(old, () => replacement)
      : text + (text.endsWith("\n") ? "" : "\n") + replacement + "\n";
    if (action === "remove" && !Object.keys(entries).length && !read(next)[key])
      delete doc[key];
  } else {
    if (action === "remove" && !Object.keys(entries).length) delete doc[key];
    next = JSON.stringify(doc, null, 2) + "\n";
  }
  if (!isDeepStrictEqual(structuredClone(read(next)), structuredClone(doc)))
    throw Error("Configuration mismatch");
  atomic(file, next, original);
  return action === "remove" ? "absent" : "registered";
}
