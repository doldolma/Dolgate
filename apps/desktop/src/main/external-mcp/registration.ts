import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parse, TomlError } from "smol-toml";
import {
  MCP_MANAGED_BEGIN,
  MCP_MANAGED_END,
  mcpTomlBlock,
  type McpClient,
  type McpSettings,
} from "../../common/external-mcp";

export const clients: McpClient[] = [
  "Claude Desktop",
  "Claude Code",
  "Codex / ChatGPT",
  "Cursor",
  "GitHub Copilot",
  "Antigravity",
];
/**
 * 설치를 알아보는 것: macOS 앱 묶음 이름과 실행기 이름, Windows 의 실행 파일 이름(소문자). GitHub Copilot 은 VS Code
 * 의 Copilot 과 Copilot CLI 가 같은 설정 파일을 읽어서 둘 중 하나가 있으면 된다.
 */
const programs: Record<
  McpClient,
  { apps: string[]; bins: string[]; exes: string[] }
> = {
  "Claude Desktop": {
    apps: ["Claude.app"],
    // Linux 공식 패키지(deb)의 실행 이름. macOS 는 앱 묶음, Windows 는 claude.exe 로 알아본다.
    bins: ["claude-desktop"],
    exes: ["claude.exe"],
  },
  "Claude Code": { apps: [], bins: ["claude"], exes: ["claude.exe"] },
  "Codex / ChatGPT": {
    apps: ["Codex.app", "ChatGPT.app"],
    bins: ["codex"],
    exes: ["codex.exe"],
  },
  Cursor: {
    apps: ["Cursor.app"],
    bins: ["cursor-agent", "cursor"],
    exes: ["cursor.exe"],
  },
  "GitHub Copilot": {
    apps: ["Visual Studio Code.app", "Visual Studio Code - Insiders.app"],
    bins: ["copilot", "code", "code-insiders"],
    exes: ["code.exe", "code - insiders.exe", "copilot.exe"],
  },
  Antigravity: {
    apps: ["Antigravity.app"],
    bins: ["agy", "antigravity"],
    exes: ["antigravity.exe"],
  },
};
// 경로 규칙. Windows 는 path.win32 — 실행 중인 OS 의 path 와 같고, 시험에서 Windows 로 놓고 볼 수 있다.
const paths = () => (process.platform === "win32" ? path.win32 : path);
const codexHome = (home: string) =>
  process.env.CODEX_HOME || paths().join(home, ".codex");
const localAppData = (home: string) =>
  process.env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
const roamingAppData = (home: string) =>
  process.env.APPDATA || path.win32.join(home, "AppData", "Roaming");
/**
 * Windows 의 MSIX(Microsoft Store 방식) 앱의 패키지 이름. 실행 파일은 C:\Program Files\WindowsApps 아래 판마다 다른 폴더에
 * 있고 그 목록은 볼 수 없다 — 설치된 동안에만 있는 사용자별 별칭 폴더(%LOCALAPPDATA%\Microsoft\WindowsApps\<이름>)로
 * 알아본다. %LOCALAPPDATA%\Packages\<이름> 은 앱을 지워도 남는다.
 */
const windowsPackages: Partial<Record<McpClient, string>> = {
  "Claude Desktop": "Claude_pzs8sxrjxfjjc",
  "Codex / ChatGPT": "OpenAI.Codex_2p2nqsd0c76g0",
};
/**
 * Windows 의 Claude Desktop 이 설정과 내려받은 Claude Code 를 두는 폴더. MSIX 앱이 %APPDATA% 에 새로 만드는 파일은
 * Windows 가 패키지 전용 폴더로 돌리고, 앱은 그쪽을 먼저 읽는다(없으면 %APPDATA%). 예전 설치판에서 옮겨 온 PC 는
 * %APPDATA% 의 파일을 계속 쓴다.
 */
function claudeDesktopFolders(home: string) {
  const p = path.win32;
  return [
    p.join(
      localAppData(home),
      "Packages",
      windowsPackages["Claude Desktop"]!,
      "LocalCache",
      "Roaming",
      "Claude",
    ),
    p.join(roamingAppData(home), "Claude"),
  ];
}
// Claude Code 는 사용자 범위 등록(맨 위 mcpServers)을 ~/.claude.json 에, Codex 는 $CODEX_HOME/config.toml 에
// 둔다. Cursor 는 ~/.cursor/mcp.json, GitHub Copilot(VS Code·Copilot CLI)은 $COPILOT_HOME/mcp-config.json,
// Antigravity 는 ~/.gemini/config/mcp_config.json 이다. macOS·Linux·Windows 가 같다(Windows 의 ~ 는 %USERPROFILE%).
// Claude Desktop 만 OS 마다 다르다 — 자기 앱 데이터 폴더에 둔다(Windows 는 claudeDesktopFolders, Linux 는
// $XDG_CONFIG_HOME/Claude, 보통 ~/.config/Claude).
export function configPath(name: McpClient, home: string) {
  const p = paths();
  if (name === "Claude Desktop") {
    const file = "claude_desktop_config.json";
    if (process.platform === "win32") {
      const [packaged, shared] = claudeDesktopFolders(home).map((dir) =>
        p.join(dir, file),
      );
      return fs.existsSync(packaged) ? packaged : shared;
    }
    const appData =
      process.platform === "linux"
        ? process.env.XDG_CONFIG_HOME || p.join(home, ".config")
        : p.join(home, "Library/Application Support");
    return p.join(appData, "Claude", file);
  }
  if (name === "Claude Code")
    return process.env.CLAUDE_CONFIG_DIR
      ? p.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json")
      : p.join(home, ".claude.json");
  if (name === "Cursor") return p.join(home, ".cursor", "mcp.json");
  if (name === "GitHub Copilot")
    return p.join(
      process.env.COPILOT_HOME || p.join(home, ".copilot"),
      "mcp-config.json",
    );
  if (name === "Antigravity") {
    // 예전 Antigravity(1.x)는 ~/.gemini/antigravity 에 둔다 — 새 자리에 파일이 없고 옛 자리에만 있으면 그것을 쓴다.
    const current = p.join(home, ".gemini", "config", "mcp_config.json");
    const legacy = p.join(home, ".gemini", "antigravity", "mcp_config.json");
    return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
  }
  return p.join(codexHome(home), "config.toml");
}
/**
 * 이 클라이언트의 Dolgate 항목에 command·args 말고 더 넣는 값. Copilot 의 설정 파일은 전송 방식과 쓸 도구를 적는다
 * (`copilot mcp add` 가 넣는 모양).
 */
export function clientEntry(name: McpClient): Record<string, unknown> {
  return name === "GitHub Copilot" ? { type: "stdio", tools: ["*"] } : {};
}
export function matchesClient(name: McpClient, file: string) {
  const p = paths();
  const base = p.basename(file);
  try {
    if (!p.isAbsolute(file)) return false;
    if (process.platform === "win32") {
      // 실행 파일 이름(claude.exe)이나, PATH 의 실행기(npm 의 claude.cmd 등 — 확장자를 뺀 이름이 실행기 이름).
      const lower = base.toLowerCase();
      const stem = lower.replace(/\.(?:exe|cmd|bat|com|ps1)$/, "");
      if (!programs[name].exes.includes(lower) && !programs[name].bins.includes(stem))
        return false;
      return fs.statSync(file).isFile();
    }
    if (base.endsWith(".app"))
      return (
        programs[name].apps.includes(base) &&
        fs.statSync(path.join(file, "Contents", "Info.plist")).isFile()
      );
    if (!programs[name].bins.includes(base)) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
// 폴더 안 항목의 경로(폴더가 없으면 빈 목록).
function children(dir: string) {
  try {
    return fs.readdirSync(dir).map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}
/**
 * Linux 에서 PATH 밖까지 볼 곳. 메뉴에서 띄운 앱의 PATH 에는 ~/.local/bin 이 없을 수 있다(로그인 셸의
 * ~/.profile 에서만 더한다). 흔한 npm 위치(사용자 prefix, nvm)도 본다.
 */
function linuxBinDirs(home: string) {
  return [
    path.join(home, ".local/bin"),
    "/usr/local/bin",
    path.join(home, ".npm-global/bin"),
    ...children(path.join(home, ".nvm/versions/node")).map((dir) =>
      path.join(dir, "bin"),
    ),
  ];
}
/**
 * Windows 에서 PATH 밖까지 볼 곳: 각 앱이 사용자별로 설치되는 자리와 npm 전역 설치(%APPDATA%\npm). MSIX 로 설치되는
 * 앱은 windowsPackages 로 본다.
 */
function windowsInstalls(name: McpClient, home: string) {
  const p = path.win32;
  const local = localAppData(home);
  const roaming = roamingAppData(home);
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const npm = (bin: string) => p.join(roaming, "npm", bin + ".cmd");
  switch (name) {
    case "Claude Desktop":
      return [p.join(local, "AnthropicClaude", "claude.exe")];
    case "Claude Code":
      return [
        p.join(home, ".local", "bin", "claude.exe"),
        npm("claude"),
        // Claude Desktop 이 Code 탭에 쓰려고 내려받은 것: claude-code\<버전>\<해시>\claude.exe(예전에는 해시 폴더가 없다).
        ...claudeDesktopFolders(home)
          .flatMap((dir) => children(p.join(dir, "claude-code")))
          .flatMap((version) => [version, ...children(version)])
          .map((dir) => p.join(dir, "claude.exe")),
      ];
    case "Codex / ChatGPT":
      return [npm("codex")];
    case "Cursor":
      return [p.join(local, "Programs", "cursor", "Cursor.exe")];
    case "GitHub Copilot":
      return [
        p.join(local, "Programs", "Microsoft VS Code", "Code.exe"),
        p.join(programFiles, "Microsoft VS Code", "Code.exe"),
        p.join(local, "Programs", "Microsoft VS Code Insiders", "Code - Insiders.exe"),
        npm("copilot"),
      ];
    case "Antigravity":
      return [p.join(local, "Programs", "Antigravity", "Antigravity.exe")];
  }
}
export function installed(name: McpClient, home: string) {
  if (process.platform === "win32") {
    const p = path.win32;
    const extensions = (process.env.PATHEXT || ".EXE;.CMD;.BAT")
      .toLowerCase()
      .split(";")
      .filter(Boolean);
    const dirs = (process.env.PATH ?? "").split(";").filter(Boolean);
    const packaged = windowsPackages[name];
    return (
      (!!packaged &&
        fs.existsSync(
          p.join(localAppData(home), "Microsoft", "WindowsApps", packaged),
        )) ||
      windowsInstalls(name, home).some((file) => matchesClient(name, file)) ||
      programs[name].bins.some((bin) =>
        dirs.some((dir) =>
          extensions.some((ext) => matchesClient(name, p.join(dir, bin + ext))),
        ),
      )
    );
  }
  const linux = process.platform === "linux";
  const { bins } = programs[name];
  const apps = linux ? [] : programs[name].apps;
  return (
    apps.some((app) =>
      ["/Applications", path.join(home, "Applications")].some((dir) =>
        matchesClient(name, path.join(dir, app)),
      ),
    ) ||
    bins.some((bin) =>
      [
        ...(process.env.PATH?.split(":") ?? []),
        ...(linux
          ? linuxBinDirs(home)
          : [
              path.join(home, ".local/bin"),
              "/opt/homebrew/bin",
              "/usr/local/bin",
            ]),
        // Antigravity 는 실행기를 자기 폴더에 두고 셸 설정으로 PATH 에 더한다(앱에서 띄우면 PATH 에 없을 수 있다).
        ...(name === "Antigravity"
          ? [path.join(home, ".antigravity", "antigravity", "bin")]
          : []),
      ].some((dir) => dir && matchesClient(name, path.join(dir, bin))),
    ) ||
    // 공식 설치는 실행기가 PATH 에 없어도 설치 폴더가 있다.
    (linux &&
      (name === "Claude Code"
        ? children(path.join(home, ".local/share/claude/versions")).length > 0
        : name === "Codex / ChatGPT" &&
          matchesClient(
            name,
            path.join(codexHome(home), "packages/standalone/current/bin/codex"),
          )))
  );
}
export function atomic(path_: string, data: string, previous?: string) {
  // 설정 파일이 링크면(닷파일을 링크로 관리한다) 링크가 가리키는 실제 파일에 쓴다 — 링크 자리에 새 파일을 두면 링크가
  // 끊긴다. 아직 없는 파일은 그 자리에 만든다.
  let file = path_;
  try {
    file = fs.realpathSync(path_);
  } catch {
    // 없다.
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    if (previous !== undefined) {
      if (fs.readFileSync(file, "utf8") !== previous)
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

/** 등록 실패를 화면이 번역할 코드로 바꾼다. 화면은 코드마다 고치는 방법을 함께 보여 준다. */
export function registrationError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return "permission_denied";
  if (code === "EROFS") return "read_only";
  if (code === "ENOSPC") return "no_space";
  const message = error instanceof Error ? error.message : "";
  if (
    error instanceof SyntaxError ||
    error instanceof TomlError ||
    /^Invalid (MCP )?configuration$/.test(message)
  )
    return "invalid_config";
  if (message === "Configuration changed") return "config_changed";
  if (message === "Configuration mismatch") return "config_mismatch";
  if (message === "Bridge unavailable") return "bridge_unavailable";
  return "unknown";
}
/**
 * manual: Dolgate 표시 없이 같은 항목이 들어 있다(직접 붙여 넣기·`claude mcp add`·`codex mcp add`). 그대로
 * 동작하지만 사용자가 쓴 줄이라 Dolgate 가 고치거나 지우지 않는다.
 */
export type RegistrationState = State | "manual";

// 다른 도구가 같은 등록에 덧붙이는 값(`claude mcp add` 는 type·env 를 넣는다). 이것만 다르면 같은 등록이다.
function harmless(key: string, value: unknown) {
  return (
    (key === "type" && value === "stdio") ||
    (key === "enabled" && value === true) ||
    // Antigravity 는 켜 둔 서버에 disabled:false 를, Copilot 은 모든 도구를 쓰라고 tools:["*"] 를 적는다.
    (key === "disabled" && value === false) ||
    (key === "tools" && isDeepStrictEqual(value, ["*"])) ||
    (key === "env" &&
      !!value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === 0)
  );
}

// 브리지 항목(dolgate-mcp --socket <경로>)이 가리키는 소켓. 다른 모양이면 undefined.
function bridgeSocket(entry: unknown) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry))
    return undefined;
  const { command, args } = entry as { command?: unknown; args?: unknown };
  return typeof command === "string" &&
    /^dolgate-mcp(?:\.exe)?$/i.test(command.split(/[\\/]/).pop() ?? "") &&
    Array.isArray(args) &&
    args.length === 2 &&
    args[0] === "--socket" &&
    typeof args[1] === "string"
    ? args[1]
    : undefined;
}

// 줄마다 줄바꿈까지 담아 나눈다(마지막 줄은 줄바꿈이 없을 수 있다).
function splitLines(text: string) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}
const isMarker = (line: string) =>
  line.trim() === MCP_MANAGED_BEGIN || line.trim() === MCP_MANAGED_END;

/**
 * Dolgate 가 넣은 TOML 블록의 줄 범위 [from, to). BEGIN 표시 바로 아래의 [mcp_servers.dolgate] 표와, 그 값 줄
 * 바로 뒤의 END 표시까지다. Codex(`codex mcp add`)는 파일 끝 주석 앞에 새 표를 넣어 END 를 다른 표 뒤로 밀어내기도
 * 한다 — END 가 없어도 BEGIN 과 그 아래 표로 알아본다.
 */
function managedLines(lines: string[]) {
  const header = lines.findIndex(
    (line) => line.trim() === "[mcp_servers.dolgate]",
  );
  let from = header - 1;
  while (from >= 0 && !lines[from].trim()) from--;
  if (header < 0 || from < 0 || lines[from].trim() !== MCP_MANAGED_BEGIN)
    return undefined;
  // 표는 다음 표 머리([…]·[[…]]) 앞에서 끝난다. 마지막 값 줄까지가 표이고, 그 뒤의 빈 줄·주석은 다음 표의 것이다.
  let last = header;
  for (
    let i = header + 1;
    i < lines.length && !lines[i].trimStart().startsWith("[");
    i++
  )
    if (lines[i].trim() && !lines[i].trimStart().startsWith("#")) last = i;
  let end = last + 1;
  while (end < lines.length && !lines[end].trim()) end++;
  return {
    from,
    to:
      end < lines.length && lines[end].trim() === MCP_MANAGED_END
        ? end + 1
        : last + 1,
  };
}

/**
 * Dolgate 블록을 block 으로 바꾼 TOML(빈 block 이면 지우기만, 블록이 없으면 끝에 붙인다). 밀려나 홀로 남은 표시
 * 줄도 지운다 — 남겨 두면 등록·해제를 거듭할수록 쌓인다. 지운 자리 앞이 파일 처음이나 빈 줄이면 뒤의 빈 줄 하나도
 * 지운다 — 등록·해제를 거듭해도 빈 줄이 늘지 않게.
 */
function rewriteToml(text: string, block: string) {
  const lines = splitLines(text);
  const span = managedLines(lines);
  const keep = (part: string[]) => part.filter((line) => !isMarker(line));
  const head = keep(span ? lines.slice(0, span.from) : lines);
  let tail = keep(span ? lines.slice(span.to) : []);
  if (!block) {
    if (
      (!head.length || !head[head.length - 1].trim()) &&
      tail.length &&
      !tail[0].trim()
    )
      tail = tail.slice(1);
    return head.join("") + tail.join("");
  }
  const before = head.join("");
  if (span) return before + block + "\n" + tail.join("");
  return (
    (before && !before.endsWith("\n") ? before + "\n" : before) + block + "\n"
  );
}

/**
 * action — read: 상태만 읽는다. register·remove: 등록하거나 지운다. follow: 같은 브리지로 다른 소켓 자리(moved)를
 * 가리키는 Dolgate 항목만 지금 소켓으로 고친다(그 밖에는 읽기만).
 * moved: 이 Dolgate 의 소켓이 다른 실행에서 있던 자리. Linux 는 실행할 때 /run/user/<uid> 를 쓸 수 있느냐에 따라
 * 소켓 폴더가 달라질 수 있다 — 그 자리를 가리키는 항목도 Dolgate 의 것이고 낡았을 뿐이라 고쳐 쓴다(repair).
 */
export function registration(
  file: string,
  command: string,
  socket: string,
  action: "read" | "register" | "remove" | "follow",
  moved: readonly string[] = [],
  shape: Record<string, unknown> = {},
): RegistrationState {
  const toml = file.endsWith(".toml");
  const exists = fs.existsSync(file);
  const original = exists ? fs.readFileSync(file, "utf8") : undefined;
  // 빈 파일은 빈 설정이다 — 앱이 미리 만들어 두기만 한 파일이 있다(Antigravity 1.x 의 mcp_config.json 은 0바이트로
  // 생긴다).
  const text = original?.trim() ? original : toml ? "" : "{}";
  // 메모장이나 PowerShell 5.1 로 저장한 파일은 앞에 BOM 이 붙는다. JSON.parse 는 그것을 오류로 본다.
  const read = (s: string) =>
    toml ? parse(s) : JSON.parse(s.replace(/^\uFEFF/, ""));
  const doc = read(text);
  const key = toml ? "mcp_servers" : "mcpServers";
  if (!doc || typeof doc !== "object" || Array.isArray(doc))
    throw Error("Invalid configuration");
  const entries = doc[key] ?? {};
  if (typeof entries !== "object" || Array.isArray(entries))
    throw Error("Invalid MCP configuration");
  const entry = entries.dolgate;
  const args = ["--socket", socket];
  // 클라이언트가 더 받는 값(clientEntry)은 그 자리에 함께 쓴다 — type 은 앞, 나머지는 뒤.
  const { type, ...rest } = shape;
  const expected = {
    ...(type === undefined ? {} : { type }),
    command,
    args,
    ...rest,
  };
  const ownField = (name: string, value: unknown) =>
    name === "command" ||
    name === "args" ||
    (Object.hasOwn(shape, name) && isDeepStrictEqual(value, shape[name]));
  const target = bridgeSocket(entry);
  const ours = target === socket || (!!target && moved.includes(target));
  // Dolgate 가 넣은 모양 그대로다(다른 값이 붙지 않았고, TOML 은 표시 줄 안에 있다).
  const managed =
    ours &&
    Object.entries(entry).every(([name, value]) => ownField(name, value)) &&
    (!toml || !!managedLines(splitLines(text)));
  if (entry !== undefined && !managed)
    return target === socket &&
      entry.command === command &&
      Object.entries(entry).every(
        ([name, value]) => ownField(name, value) || harmless(name, value),
      )
      ? "manual"
      : "conflict";
  const state = !entry
    ? "absent"
    : entry.command === command && target === socket
      ? "registered"
      : "repair";
  if (
    action === "read" ||
    (action === "follow" &&
      (state !== "repair" || entry.command !== command)) ||
    (action === "register" && state === "registered") ||
    (action === "remove" && !entry)
  )
    return state;
  if (action !== "remove" && !fs.existsSync(command))
    throw Error("Bridge unavailable");
  if (action === "remove") delete entries.dolgate;
  else entries.dolgate = expected;
  doc[key] = entries;
  let next: string;
  if (toml) {
    next = rewriteToml(
      text,
      action === "remove" ? "" : mcpTomlBlock(command, args),
    );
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
