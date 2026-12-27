import { shownCommand, type DesktopBackend } from "./backend";
import {
  Operations,
  hash,
  isDesktopTool,
  readTools,
  validate,
  Fault,
  type Job,
} from "./operations";
import { redactSecrets } from "../ai/redact";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { AuthState } from "@shared";
import type {
  McpAction,
  McpControl,
  McpOperationLogMetadata,
  McpRow,
  McpSettings,
  McpSummary,
} from "../../common/external-mcp";
import {
  KNOWN_MCP_AGENT_KEYS,
  MCP_LINUX_PREFIX,
  MCP_UNSIGNED_PREFIX,
  MCP_UNRECOGNIZED_SUFFIX,
  mcpAgentClient,
  mcpAgentPath,
} from "../../common/mcp-name";
import {
  atomic,
  clientEntry,
  clients,
  configPath,
  installed,
  matchesClient,
  registration,
  registrationError,
} from "./registration";

// 브리지가 그 제품의 설치 위치까지 확인했을 때 자동으로 허용하는 서명.
const known = new Set(KNOWN_MCP_AGENT_KEYS);
// `automatic` 이 생기기 전에 자동으로 허용하던 키. 이때는 Claude Desktop 보조 프로그램이 없어서, 그 기록의
// 허용은 사용자가 직접 한 것이다.
const legacyAutomatic = new Set([
  "Q6L2SF6YDW/com.anthropic.claudefordesktop",
  "Q6L2SF6YDW/com.anthropic.claude-code",
  "2DC432GLL2/codex",
  "2DC432GLL2/com.openai.codex",
]);
// 활동 화면이 기억하는 작업 수와 작업당 출력. 앱이 떠 있는 동안 메모리에만 둔다.
const HISTORY_LIMIT = 200;
const OUTPUT_LIMIT = 64 * 1024;
const since = (start: number) => Math.round(performance.now() - start);
// 이보다 작은 출력은 화면이 묻지 않아도 같이 보낸다(처음부터 펼쳐 보여 준다).
const INLINE_OUTPUT = 2048;
// 한 번에 보내는 큰 출력 수. 펼친 것이 많아도 한 응답이 수 MB 가 되지 않게 한다.
const OUTPUT_BATCH = 20;
/**
 * 브리지를 띄운 프로그램(브리지의 --identify 가 알려 준다). macOS 는 서명(팀 ID·서명 ID), Windows 는 서명한
 * 게시자(team 이 "win:<게시자>")와 제품 ID(모르는 프로그램은 실행 파일 이름)다. Linux 는 team 이 "linux" 이고 id 가
 * 실행 파일 경로다(알려진 설치는 버전 칸이 *). macOS·Windows 에서 서명이 없는 프로그램은 team 이 "unsigned" 이고
 * Linux 처럼 id 가 경로다.
 */
type Peer = {
  team: string;
  id: string;
  productPath?: boolean;
  path?: string;
  pid?: number;
  /** 식별이 확인한 브리지의 부모(Linux). 브리지가 요청에 적은 부모(ppid)와 같아야 한다 — sameParent. */
  ppid?: number;
  /** 다른 사용자도 실행 파일이나 그 폴더를 고칠 수 있다(경로로 가르는 프로그램). */
  writable?: boolean;
};
// 서명이 없어 경로로 가르는 식별의 team 과 그 키의 앞머리. Linux 는 코드 서명이 없고, macOS 는 팀 서명이 없는
// 프로그램(서명 없음·간이 서명·Apple 기본 프로그램)이 그렇다. id 가 실행 파일 경로다(버전 칸은 브리지가 * 로).
const PATH_TEAMS = new Map([
  ["linux", MCP_LINUX_PREFIX],
  ["unsigned", MCP_UNSIGNED_PREFIX],
]);
type Clip = {
  stdout: string;
  stderr: string;
  bytes: number;
  truncated: boolean;
};
export function negotiate(min: number, max: number) {
  return Number.isInteger(min) && Number.isInteger(max) && min <= 1 && max >= 1
    ? 1
    : null;
}
// 확인되지 않은 위치는 실행 파일마다 따로 묻는다. 한 곳을 허용했다고, 같은 서명의 프로그램을 다른 곳에 복사해
// 띄운 것까지 묻지 않고 들이면 안 된다.
function unrecognizedKey(signer: string, where?: string) {
  return (
    signer +
    MCP_UNRECOGNIZED_SUFFIX +
    (where
      ? "/" + createHash("sha256").update(where).digest("hex").slice(0, 16)
      : "")
  );
}
// Approval for an unrecognized installation must be explicit even when
// another installation with the same signing identity was auto-detected.
function agentKey(peer: Peer) {
  // 서명이 없으면 경로가 곧 프로그램이다(버전 칸은 브리지가 * 로 바꿔 준다).
  const prefix = PATH_TEAMS.get(peer.team);
  if (prefix) return prefix + peer.id;
  const key = peer.team + "/" + peer.id;
  return known.has(key) && peer.productPath !== true
    ? unrecognizedKey(key, peer.path)
    : key;
}
/**
 * 묻지 않고 허용하는가. 서명과 설치 위치를 둘 다 확인하는 macOS·Windows 에서, 알려진 제품만이다. 서명이 없으면
 * (Linux, macOS·Windows 의 서명 없는 프로그램) 같은 사용자 권한으로 그 경로에 다른 파일을 둘 수 있다 — 브리지가
 * 무엇을 알려 와도 프로그램마다 한 번 묻는다.
 */
function automatic(peer: Peer, key: string) {
  return (
    (process.platform === "darwin" || process.platform === "win32") &&
    !PATH_TEAMS.has(peer.team) &&
    peer.productPath === true &&
    known.has(key)
  );
}
// 실행 파일의 전체 경로(/…, Windows 는 C:\… 나 \\…).
const absoluteExecutable = (where: string) =>
  where.startsWith("/") || /^[A-Za-z]:\\/.test(where) || where.startsWith("\\\\");
// 브리지의 --identify 출력. 모양이 다르면 확인하지 못한 것으로 본다(unverified_client).
function toPeer(value: unknown): Peer | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (
    typeof v.team !== "string" ||
    !v.team ||
    typeof v.id !== "string" ||
    !v.id ||
    (PATH_TEAMS.has(v.team) && !absoluteExecutable(v.id))
  )
    return undefined;
  return {
    team: v.team,
    id: v.id,
    productPath: v.productPath === true,
    path: typeof v.path === "string" && v.path ? v.path : undefined,
    pid: typeof v.pid === "number" ? v.pid : undefined,
    ppid:
      typeof v.ppid === "number" && Number.isInteger(v.ppid) && v.ppid > 0
        ? v.ppid
        : undefined,
    writable: v.writable === true ? true : undefined,
  };
}
/**
 * 요청을 보낸 브리지가 식별한 부모가 띄운 그대로인가(Linux). 클라이언트가 요청을 보내고 곧바로 끝나면 브리지는
 * 가장 가까운 subreaper(데스크톱은 systemd --user)로 넘어가, 식별이 그 프로그램을 브리지를 띄운 쪽으로 본다 —
 * 그 요청을 다른 프로그램의 것으로 기록하고 그 허용으로 들이게 된다. 브리지는 시작할 때의 부모를 요청마다
 * 적는다(ppid). 식별이 부모를 알리지 않는 macOS 는 보지 않는다.
 */
function sameParent(peer: Peer | undefined, request: { ppid?: unknown }) {
  return peer?.ppid === undefined || request.ppid === peer.ppid;
}
/**
 * 상태 이유마다 에이전트가 할 일. Dolgate 가 정한다 — 브리지는 자기 실패(앱에 닿지 못함 등)에만 붙인다.
 * 에이전트가 읽으므로 영어로 둔다.
 */
const STATUS_STEPS: Record<string, string> = {
  mcp_disabled:
    "MCP is turned off in Dolgate. Ask the user to turn it on in Dolgate's MCP menu.",
  unverified_client:
    "Dolgate could not verify which program started this MCP server, so it refused the request. Restart the MCP client and try again.",
  approval_required:
    "This app is waiting for the user's approval. Dolgate shows the user a window asking to allow it: ask the user to allow it there, then try again. If the user chose Later, they can allow it in Dolgate's MCP menu > Agents.",
  access_denied:
    "The user blocked this app. Only the user can allow it again, in Dolgate's MCP menu > Agents.",
  app_starting:
    "Dolgate is still starting. Wait a few seconds, then try again.",
  login_required:
    "Dolgate is signed out. Ask the user to sign in to Dolgate, then try again.",
  vault_locked:
    "Dolgate's vault is locked. Ask the user to unlock it in Dolgate, then try again.",
};
// 실행 중에 접근이 바뀌어(차단·로그아웃·잠금·계정이나 호스트가 바뀜) 작업이 거절됐을 때.
const ACCESS_CHANGED =
  "Dolgate refused this request because this app's access, the signed-in account, the vault or the host changed. Call get_status to see what is needed, then list_hosts for current hostIds.";
// 기억하는 프로그램 수. 경로로 가르는 프로그램(Linux·macOS 의 서명 없는 것)은 실행 파일 경로마다 기록이 생긴다.
const AGENT_LIMIT = 100;
// 붙은 에이전트가 아직 살아 있는지 보는 간격(사이드바 숫자가 늦어도 이만큼만 늦는다).
const BRIDGE_CHECK_MS = 3000;
// 기록이 허용·차단한 것만으로 가득 차 승인을 물을 기록을 만들지 못했을 때(approval_required).
const AGENTS_FULL =
  "Dolgate keeps no more than 100 apps and has no room to ask about this one. Ask the user to forget apps they no longer use in Dolgate's MCP menu > Agents, then try again.";
type Guard = {
  enabled: boolean;
  agents: McpSettings["agents"];
  /**
   * 계정마다 활동의 "종료 기록 정리" 를 누른 때(ms). 그 전에 끝난 지난 기록(로그)은 활동에 보이지 않는다(로그에는
   * 남는다). 기록이 계정마다 따로라 이것도 계정마다다.
   */
  cleared?: Record<string, number>;
};
function isUnlocked(auth: AuthState) {
  return (
    auth.status === "local-only" ||
    (["authenticated", "offline-authenticated"].includes(auth.status) &&
      (!auth.vault || ["unlocked", "legacy"].includes(auth.vault.status)))
  );
}
export function status(
  auth: AuthState,
  guard: Guard,
  peer?: Peer,
  refused?: string,
) {
  const key = peer ? agentKey(peer) : "";
  // 기록이 있으면 그 결정을 따른다 — 승인 대기(null)도 대기다. 기록이 없을 때만 확인된 위치의 알려진
  // 프로그램을 자동으로 허용한다.
  const record = guard.agents.find((a) => a.key === key);
  const allowed =
    !!peer?.team && (record ? record.allowed === true : automatic(peer, key));
  const local = auth.status === "local-only";
  const authenticated = ["authenticated", "offline-authenticated"].includes(
    auth.status,
  );
  const unlocked = isUnlocked(auth);
  const visible = guard.enabled && allowed;
  const reason = !guard.enabled
    ? "mcp_disabled"
    : !allowed
      ? !peer?.team
        ? "unverified_client"
        : record?.allowed === false
          ? "access_denied"
          : "approval_required"
      : // 켠 뒤 몇 초 동안은 로그인되어 있는지 아직 모른다. 브리지가 잠시 뒤 다시 보낸다(wake.go).
        auth.status === "loading"
        ? "app_starting"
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
    nextStep:
      reason === "approval_required" &&
      !record &&
      guard.agents.length >= AGENT_LIMIT
        ? AGENTS_FULL
        : reason === "unverified_client" && refused
          ? `${STATUS_STEPS[reason]} Reason: ${refused}.`
          : reason
            ? STATUS_STEPS[reason]
            : undefined,
    supportedTools: [
      "get_status",
      "list_hosts",
      "get_host",
      "list_files",
      "upload_file",
      "download_file",
      "run_command",
      "get_operation",
      "cancel_operation",
      "list_port_forwards",
      "port_forward",
      "save_host",
      "delete_host",
      "list_credentials",
      "list_groups",
      "save_group",
      "delete_group",
      "save_notes",
      "list_snippets",
      "snippet",
      "desktop_connect",
      "desktop_disconnect",
      "desktop_list_sessions",
      "desktop_get_info",
      "desktop_screenshot",
      "desktop_execute_actions",
      "desktop_wait",
    ],
  };
}
/**
 * 브리지가 뒤늦게 알게 된 Windows 설치 위치(cmd/dolgate-mcp/identify_win.go 의 windowsProducts)와 그 제품. 1.10.0 은 여기서
 * 실행된 것을 "확인되지 않은 위치" 로 물었고, 그 기록의 키는 이제 오지 않는다.
 */
const WINDOWS_PLACES: Array<[RegExp, string]> = [
  [/\\windowsapps\\claude_/i, "com.anthropic.claudefordesktop"],
  [/\\claude\\claude-code\\/i, "com.anthropic.claude-code"],
  [/\\windowsapps\\openai\.codex_/i, "codex"],
  [/\\openai\\codex\\bin\\/i, "codex"],
];
/** 확인되지 않은 위치의 기록인데 지금은 브리지가 아는 위치면, 그 제품의 키. */
function recognizedKey(agent: McpSettings["agents"][number]) {
  const [team, , mark] = agent.key.split("/");
  if (!team.startsWith("win:") || "/" + mark !== MCP_UNRECOGNIZED_SUFFIX)
    return undefined;
  const id = WINDOWS_PLACES.find(([place]) => place.test(agent.path ?? ""))?.[1];
  const key = team + "/" + id;
  return known.has(key) ? key : undefined;
}
/**
 * 기록 옮기기. 자동 허용 표시(automatic)가 없던 기록은 그때 자동으로 만들던 키의 허용만 자동이고, 나머지는
 * 사용자가 직접 정한 것이다. 승인 대기는 지우지 않는다 — 지우면 다음 접속에서 바로 자동 허용된다.
 * 확인되지 않은 위치의 기록이 서명마다 하나이던 때의 것은 그 기록의 실행 파일 것으로 옮긴다. 경로가 없는
 * 그런 기록은 버린다 — 지금 키는 실행 파일 경로의 해시로 끝나 다시는 맞지 않는다(대기는 제목 표시줄 수에
 * 영영 남고, 허용·차단은 아무 데도 적용되지 않는다). 경로로 가르는 키(Linux·macOS 의 서명 없는 프로그램)는
 * 서명이 아니라 실행 파일 경로라 옮기지 않는다 — 파일 이름이 마침 unrecognized-path 여도 그 프로그램의 기록이다.
 * 이제 아는 위치의 기록(recognizedKey)은 그 제품의 기록으로 합친다 — 그러지 않으면 차단해 둔 프로그램이 자동으로
 * 허용된다. 판마다 따로 묻던 것이 하나가 되므로, 하나라도 차단했으면 차단, 아니면 허용한 것을 남긴다.
 */
export function migrateAgents(agents: McpSettings["agents"]) {
  const byKey = new Map<string, McpSettings["agents"][number]>();
  const recognized: McpSettings["agents"] = [];
  for (const a of agents) {
    if (a.automatic === undefined)
      a.automatic = a.allowed === true && legacyAutomatic.has(a.key);
    if (
      mcpAgentPath(a.key) === undefined &&
      a.key.endsWith(MCP_UNRECOGNIZED_SUFFIX)
    ) {
      if (!a.path) continue;
      a.key = unrecognizedKey(
        a.key.slice(0, -MCP_UNRECOGNIZED_SUFFIX.length),
        a.path,
      );
    }
    const key = recognizedKey(a);
    if (key) recognized.push({ ...a, key });
    // 같은 키가 둘이면 나중 것(파일 뒤쪽이 최근에 고친 것이다)을 남긴다.
    else byKey.set(a.key, a);
  }
  const weight = (a?: McpSettings["agents"][number]) =>
    !a ? -1 : a.allowed === false ? 2 : a.allowed ? 1 : 0;
  for (const a of recognized)
    if (weight(a) > weight(byKey.get(a.key))) byKey.set(a.key, a);
  return [...byKey.values()];
}
function byteLength(text: string) {
  return Buffer.byteLength(text);
}
// 앞 1/4 과 끝 3/4 을 남긴다. 명령 출력은 끝(오류·요약)이 더 중요하다.
function clipText(text: string, budget: number) {
  const bytes = Buffer.from(text);
  if (bytes.length <= budget) return text;
  const head = Math.floor(budget / 4);
  return (
    bytes.subarray(0, head).toString() +
    "\n…\n" +
    bytes.subarray(bytes.length - (budget - head)).toString()
  );
}
/** 작업당 출력을 64KiB 로 줄인다. stderr 는 stdout 이 커도 최소 16KiB 를 남긴다. */
export function clipOutput(stdout = "", stderr = "", truncated = false): Clip {
  const outBytes = byteLength(stdout);
  const errBytes = byteLength(stderr);
  if (outBytes + errBytes <= OUTPUT_LIMIT)
    return { stdout, stderr, bytes: outBytes + errBytes, truncated };
  const errBudget = Math.min(
    errBytes,
    Math.max(16 * 1024, OUTPUT_LIMIT - outBytes),
  );
  const out = clipText(stdout, OUTPUT_LIMIT - errBudget);
  const err = clipText(stderr, errBudget);
  return {
    stdout: out,
    stderr: err,
    bytes: byteLength(out) + byteLength(err),
    truncated: true,
  };
}
/**
 * 식별 도우미가 거절한 이유(stderr 첫 줄, 영어). 에이전트에게 unverified_client 와 함께 알린다 — 사용자가
 * 왜 거절됐는지(클라이언트가 먼저 끝남, 다른 사용자 등) 알 수 있게. 경로나 줄바꿈은 싣지 않는다.
 */
function refusal(text: string) {
  const line = text.split("\n", 1)[0].trim();
  return /^[ -~]{1,160}$/.test(line) && !line.includes("/") ? line : undefined;
}

function identify(
  binary: string,
  socket: net.Socket,
  packaged: boolean,
): Promise<{ peer?: Peer; reason?: string }> {
  const windows = process.platform === "win32";
  // 소켓을 자식의 fd 3 으로 넘기면 macOS 의 libuv(posix_spawn)가 그 fd 를 블로킹으로 바꾼다. 파일 설명을 같이
  // 쓰는 이쪽 소켓도 블로킹이 되어, 큰 응답(명령 출력)을 쓰는 동안 브리지가 읽지 않으면 메인 전체가 멈춘다.
  // 자식이 끝나면 되돌린다 — 자식은 이 fd 로 읽고 쓰지 않는다(상대 확인만 한다). Windows 는 파이프 핸들을 복제해
  // 넘겨 이쪽은 그대로다.
  const restore = () => {
    if (windows) return;
    (
      socket as unknown as {
        _handle?: { setBlocking?: (blocking: boolean) => void };
      }
    )._handle?.setBlocking?.(false);
  };
  return new Promise((resolve) => {
    const child = spawn(binary, ["--identify", packaged ? "packaged" : "dev"], {
      // Windows 에서 Go 로 만든 도우미가 받을 수 있는 핸들은 표준 입출력뿐이라 파이프를 표준 입력으로 넘긴다.
      stdio: windows
        ? [socket, "pipe", "pipe"]
        : ["ignore", "pipe", "pipe", socket],
      // Windows 는 서명을 확인하며 실행 파일 전체를 읽는다(수백 MB 인 앱도 있다).
      timeout: windows ? IDENTIFY_TIMEOUT_WINDOWS_MS : 3000,
    });
    let out = "";
    let err = "";
    child.stdout?.on("data", (b) => (out += b));
    child.stderr?.on("data", (b) => {
      if (err.length < 1024) err += b;
    });
    child.on("error", () => {
      restore();
      resolve({});
    });
    child.on("close", (code) => {
      restore();
      try {
        resolve(
          code === 0
            ? { peer: toPeer(JSON.parse(out)) }
            : { reason: refusal(err) },
        );
      } catch {
        resolve({});
      }
    });
  });
}
// Windows 의 식별 도우미 시간 제한과, 연결을 받고 첫 요청까지 기다리는 시간.
const IDENTIFY_TIMEOUT_WINDOWS_MS = 10000;
const FIRST_REQUEST_MS = process.platform === "win32" ? 12000 : 4500;
/**
 * Windows 의 named pipe. 소켓 폴더처럼 사용자와 userData(sha256 앞 16자)로 이름을 가른다 — 같은 컴퓨터의 다른
 * 사용자·다른 userData 실행과 겹치지 않게. 파이프에는 폴더 권한이 없어, 브리지가 파이프를 연 쪽이 같은 사용자인지와
 * 설치된 Dolgate 인지를 본다(cmd/dolgate-mcp 의 verifyServer).
 */
export function mcpPipePath(dir: string, user?: string) {
  let who = user;
  if (who === undefined)
    try {
      who = os.userInfo().username;
    } catch {
      who = "";
    }
  const name = createHash("sha256").update(dir).digest("hex").slice(0, 16);
  return (
    "\\\\.\\pipe\\dolgate-" +
    (who.replace(/[^A-Za-z0-9._-]/g, "_") || "user") +
    "-" +
    name +
    "-mcp"
  );
}
// 소켓 폴더 자리. userData 마다 이름(sha256 앞 16자)이 다르다.
function socketFolders(dir: string) {
  const uid = process.getuid!();
  const name = createHash("sha256").update(dir).digest("hex").slice(0, 16);
  return {
    uid,
    runtime: "/run/user/" + uid,
    inRuntime: "/run/user/" + uid + "/dolgate-" + name,
    tmp: "/tmp/dolgate-" + uid + "-" + name,
  };
}
/**
 * 소켓을 둘 폴더. Linux 는 /run/user/<uid> 가 진짜 폴더(심볼릭 링크 아님)이고 그 사용자 것이며 그룹·기타
 * 권한이 없으면 그 안에 둔다 — /tmp 는 배포판에 따라 오래된 파일을 지워(systemd-tmpfiles) 오래 켜 둔 앱의
 * 소켓이 사라질 수 있다. 그 밖에는 macOS 와 같은 /tmp 다. XDG_RUNTIME_DIR 로 정하지 않는다 — 어디서 띄웠느냐에
 * 따라 값이 있다 없다 하면 이미 등록한 --socket 경로가 낡는다.
 */
export function mcpSocketDirectory(dir: string) {
  const { uid, runtime, inRuntime, tmp } = socketFolders(dir);
  if (process.platform === "linux") {
    try {
      const stat = fs.lstatSync(runtime);
      if (stat.isDirectory() && stat.uid === uid && !(stat.mode & 0o077))
        return inRuntime;
    } catch {
      /* 없으면 /tmp */
    }
  }
  return tmp;
}
/**
 * 이 userData 의 소켓이 놓일 수 있는 자리 전부. Linux 는 /run/user/<uid> 상태가 실행마다 달라(로그인 세션 없이
 * 띄움, 권한을 바꿈 등) 두 자리를 오갈 수 있다 — 다른 자리를 가리키는 Dolgate 등록은 낡은 것이다.
 */
export function mcpSocketPaths(dir: string) {
  const { inRuntime, tmp } = socketFolders(dir);
  return (process.platform === "linux" ? [inRuntime, tmp] : [tmp]).map(
    (folder) => folder + "/mcp.sock",
  );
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
  // 이 실행이 시작된 때. 그 전에 본 승인 대기는 팝업 없이 배지로만 알린다(ipc/external-mcp.ts).
  const startedAt = Date.now();
  let guard: Guard = { enabled: false, agents: [] };
  if (fs.existsSync(file)) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(saved.agents))
        guard = {
          enabled: saved.enabled === true,
          agents: migrateAgents(saved.agents),
          ...(saved.cleared && typeof saved.cleared === "object" && !Array.isArray(saved.cleared)
            ? {
                cleared: Object.fromEntries(
                  Object.entries(saved.cleared as Record<string, unknown>).filter(
                    (entry): entry is [string, number] => typeof entry[1] === "number",
                  ),
                ),
              }
            : {}),
        };
    } catch {
      /* fail closed */
    }
  }
  const bridges = new Map<number, string>();
  // 대화(브리지 하나가 대화 하나다)와 그 브리지. 브리지가 끝나면 대화도 끝난 것이다.
  const conversations = new Map<string, number>();
  function connected() {
    for (const pid of bridges.keys())
      try {
        process.kill(pid, 0);
      } catch {
        bridges.delete(pid);
      }
    for (const [conversation, pid] of conversations)
      if (!bridges.has(pid)) {
        conversations.delete(conversation);
        backend?.conversationEnded(conversation);
      }
    return new Set(bridges.values());
  }
  // 붙은 에이전트 수(사이드바 숫자). 에이전트를 꺼도 Dolgate 에 알려 오는 것이 없어서, 브리지가 있는 동안만
  // 몇 초마다 살아 있는지 보고 수가 바뀌면 화면에 알린다.
  let lastOnline = 0;
  let watching: NodeJS.Timeout | undefined;
  function followBridges() {
    const online = connected().size;
    if (online !== lastOnline) {
      lastOnline = online;
      for (const notify of listeners) notify();
    }
    if (bridges.size && !watching) {
      watching = setInterval(followBridges, BRIDGE_CHECK_MS);
      watching.unref?.();
    } else if (!bridges.size && watching) {
      clearInterval(watching);
      watching = undefined;
    }
  }
  const locations = new Map<string, string>();
  // 같은 서명의 설치가 둘이면(예: /Applications 와 ~/Applications) 요청마다 경로가 번갈아 온다. 이번 실행에서
  // 이미 본 경로면 기록 파일을 다시 쓰지 않는다.
  const seenPaths = new Map<string, Set<string>>();
  const save = () => {
    atomic(file, JSON.stringify(guard));
    queueMicrotask(() => {
      for (const notify of listeners) notify();
    });
  };
  const pending = () =>
    guard.enabled ? guard.agents.filter((a) => a.allowed === null) : [];
  // Windows 는 폴더 없이 named pipe 다.
  const windows = process.platform === "win32";
  const base = windows ? "" : mcpSocketDirectory(dir);
  const socketPath = windows ? mcpPipePath(dir) : base + "/mcp.sock";
  // 다른 실행에서 이 userData 의 소켓이 있던 자리(Linux). 그곳을 가리키는 Dolgate 등록은 낡은 것이다.
  const moved = windows
    ? []
    : mcpSocketPaths(dir).filter((place) => place !== socketPath);
  // 소켓 폴더를 이 실행이 확인하고 썼다. 닫을 때 비었으면 지운다(남의 폴더는 건드리지 않는다).
  let ownsBase = false;
  let issue: string | undefined;
  const ops =
    backend && new Operations(path.join(dir, "mcp-requests.json"), backend);
  const account = () =>
    hash(backend?.account(), auth().session?.user.id ?? auth().status);
  // 활동 화면의 작업. 작업 표(ops.jobs)는 끝나고 15분이 지나면 비우므로 따로 최근 200개를 기억한다.
  const history = new Map<string, Job>();
  // 200개를 넘어 밀려난 작업. 작업 표(ops.jobs)는 끝난 작업을 15분 동안 들고 있어, 기억하지 않으면 다음 읽기에
  // 목록 끝으로 되돌아와 순서가 섞이고 더 최근 작업이 대신 밀려난다.
  const dropped = new Set<string>();
  const clips = new WeakMap<Job, Clip>();
  const clipOf = (j: Job) => {
    let clip = clips.get(j);
    if (!clip) {
      const r = j.result;
      clip = clipOutput(
        typeof r?.stdout === "string" ? r.stdout : "",
        typeof r?.stderr === "string" ? r.stderr : "",
        r?.truncated === true,
      );
      clips.set(j, clip);
    }
    return clip;
  };
  function remember() {
    if (!ops) return;
    for (const j of ops.jobs.values())
      if (!history.has(j.operationId) && !dropped.has(j.operationId))
        history.set(j.operationId, j);
    // 사람이 정리한 기록만 지운다. 숨김(에이전트가 결과를 못 가져가게 한 것)은 화면의 기록과 다르다 — 보일지는 읽을
    // 때 정한다(shown).
    for (const [id, j] of history) if (j.end && j.closed) history.delete(id);
    let extra = history.size - HISTORY_LIMIT;
    for (const [id, j] of history) {
      if (extra <= 0) break;
      if (j.end) {
        history.delete(id);
        dropped.add(id);
        extra--;
      }
    }
    // 작업 표가 놓은 것은 더 기억할 필요가 없다.
    for (const id of dropped) if (!ops.jobs.has(id)) dropped.delete(id);
    // 작업 표에서 빠진 것은 결과의 출력을 줄여 둔다. 표에 있는 동안은 에이전트가 같은 결과를 다시 받을 수
    // 있어 건드리지 않는다.
    for (const j of history.values())
      if (j.end && j.result && !ops.jobs.has(j.operationId)) {
        const clip = clipOf(j);
        if (j.result.stdout !== clip.stdout || j.result.stderr !== clip.stderr)
          j.result = {
            ...j.result,
            stdout: clip.stdout,
            stderr: clip.stderr,
            truncated: clip.truncated,
          };
      }
  }
  // 화면에 보일 기록: 지금 계정이 한 일이고, 그 호스트가 같은 볼트에 아직 있다. 읽을 때마다 정한다 — 에이전트를
  // 차단하거나 MCP 를 끄거나 잠가도 기록은 남는다(그동안 안 보일 뿐이다). 에이전트가 결과를 못 가져가게 하는 것
  // (작업의 hidden)과는 다르다.
  function shown(j: Job) {
    try {
      return (
        j.caller.account === account() &&
        (j.data
          ? backend?.vaultOpen(j.vaultId) === true
          : backend?.describe(j.hostId).vaultId === j.vaultId)
      );
    } catch {
      return false;
    }
  }
  // 지난 기록(로그)도 같은 기준으로 보인다 — 로그는 이미 계정별이라 볼트만 본다.
  function pastShown(entry: McpOperationLogMetadata) {
    try {
      if (!backend) return false;
      if (!entry.hostId) return backend.vaultOpen(entry.vaultId);
      return backend.describe(entry.hostId).vaultId === entry.vaultId;
    } catch {
      return false;
    }
  }
  const sweep = () => {
    remember();
    ops?.sweep();
    if (backend && (!guard.enabled || !isUnlocked(auth()))) backend.closeAll();
    backend?.sweep();
  };
  let previous = "";
  const listeners = new Set<() => void>();
  let lastConnections = "";
  const timer = setInterval(() => {
    if (bridges.size || lastConnections) {
      const next = [...connected()].sort().join(",");
      if (next !== lastConnections) {
        lastConnections = next;
        for (const notify of listeners) notify();
      }
    }
    if (!ops?.jobs.size && !backend?.connections().length && !backend?.links.size && !previous) return;
    for (const j of ops?.jobs.values() ?? []) if (!j.end) ops?.noteWaiting(j);
    sweep();
    const linked = new Set(backend?.connections());
    const next = ops?.jobs.size
      ? JSON.stringify(
          [...ops.jobs.values()].map((j) => [
            j.operationId,
            j.state,
            j.reason,
            j.bytesCompleted,
            j.hidden,
            j.closed,
            backend?.waiting(j),
            linked.has(j.stamp),
          ]),
        )
      : "";
    if (next !== previous) {
      previous = next;
      for (const notify of listeners) notify();
    }
  }, 350);
  timer.unref();
  function jobs(action?: McpControl): McpRow[] {
    if (!ops || !backend) return [];
    sweep();
    const detail = action?.type === "detail" ? action : undefined;
    // 출력은 화면이 보고 있는 호스트의 것만 싣는다.
    const shows = (j: Job) => !!detail && (!detail.id || detail.id === j.stamp);
    const ids = (list: unknown) =>
      Array.isArray(list)
        ? list.filter((id): id is string => typeof id === "string")
        : [];
    // 펼친 큰 출력은 보고 있는 호스트의 것만 세어 한 번에 OUTPUT_BATCH 개까지 보낸다. 다른 호스트의 요청이
    // 앞자리를 차지하면 고른 호스트의 출력이 끝내 오지 않는다.
    const wanted = new Set(
      ids(detail?.output)
        .filter((id) => {
          const j = history.get(id);
          return !!j && shows(j);
        })
        .slice(0, OUTPUT_BATCH),
    );
    // 화면이 이미 가진 출력은 다시 보내지 않는다 — 전송 중에는 0.35초마다 다시 읽는다.
    const have = new Set(ids(detail?.have));
    const linked = new Set(backend.connections());
    const busy = new Set(
      [...ops.jobs.values()]
        .filter((x) => x.name === "run_command" && !x.end)
        .map((x) => x.stamp),
    );
    const target = action?.type === "close" ? action.id : undefined;
    for (const j of history.values()) {
      if (j.closed || !shown(j)) continue;
      if (action?.type === "stop" && action.id === j.operationId) ops.cancel(j);
      // 연결 끊기는 끝나지 않은 명령만 멈춘다. 끝난 기록은 남긴다(지우기는 "종료 기록 정리" 가 한다).
      if (
        j.name === "run_command" &&
        (action?.type === "closeAll" || j.stamp === target)
      )
        ops.cancel(j);
      if (
        action?.type === "clearFinished" &&
        j.end &&
        !backend.links.has(j.stamp) &&
        !linked.has(j.stamp) &&
        !busy.has(j.stamp)
      )
        j.closed = true;
    }
    // 지난 기록(로그)도 활동에서 치운다 — 로그 화면에는 남는다.
    if (action?.type === "clearFinished") {
      guard.cleared = { ...guard.cleared, [account()]: Date.now() };
      save();
    }
    // 명령을 멈춘 뒤에 닫는다.
    if (action?.type === "closeAll") backend.closeAll();
    if (target) backend.close(target);
    if (action?.type === "closeAll" || target)
      for (const stamp of linked) if (action?.type === "closeAll" || stamp === target) linked.delete(stamp);
    const rows: McpRow[] = [];
    for (const j of history.values()) {
      if (j.closed || !shown(j)) continue;
      const ssh = j.name === "run_command";
      const r = j.result;
      if (j.data) {
        // 앱의 저장 데이터를 다룬 작업. 호스트 연결과 상관없어 호스트 묶음(host)에 넣지 않는다.
        const waiting = j.end ? undefined : backend.waiting(j);
        rows.push({
          start: j.start,
          end: j.end,
          id: j.operationId,
          host: "",
          label: j.label,
          name: j.args.action ? `${j.name}_${j.args.action}` : j.name,
          subject: j.subject,
          state: waiting ? "waiting_auth" : j.state,
          reason: waiting ?? j.reason,
          program: j.caller.program,
          message: typeof r?.message === "string" ? r.message : undefined,
          done: !!j.end,
          connected: false,
          change: j.change,
          changes: j.changes,
        });
        continue;
      }
      const waiting = j.end ? undefined : backend.waiting(j);
      // 끝난 명령의 출력. 화면에 아직 없는 작은 것과 화면이 펼친 것만 보낸다 — 매번 전부 보내면 전송 중
      // (0.35초마다 갱신) 수 MB 가 오간다.
      // 호스트 권한으로 받지 않은 명령은 실행하지 않았다 — 출력 칸을 두지 않는다.
      const clip = ssh && j.end && r && !j.refused ? clipOf(j) : undefined;
      const output =
        clip &&
        shows(j) &&
        (wanted.has(j.operationId) ||
          (clip.bytes <= INLINE_OUTPUT && !have.has(j.operationId)));
      rows.push({
        start: j.start,
        end: j.end,
        id: j.operationId,
        host: j.stamp,
        label: j.label,
        name: j.name,
        state: waiting ? "waiting_auth" : j.state,
        reason: waiting ?? j.reason,
        program: j.caller.program,
        remotePath:
          ssh || isDesktopTool(j.name)
            ? undefined
            : redactSecrets(j.args.remotePath || String(r?.sftpHome || "")),
        steps: j.steps,
        message: typeof r?.message === "string" ? r.message : undefined,
        displayMessage:
          typeof r?.displayMessage === "string" ? r.displayMessage : undefined,
        command: ssh ? redactSecrets(shownCommand(j.args)) : undefined,
        exitCode:
          ssh && typeof r?.exitCode === "number" ? r.exitCode : undefined,
        outputBytes: clip?.bytes,
        truncated: clip?.truncated,
        stdout: output ? clip.stdout : undefined,
        stderr: output ? clip.stderr : undefined,
        done: !!j.end,
        bytes: j.bytesCompleted,
        total: j.bytesTotal,
        connected: linked.has(j.stamp),
      });
    }
    // 앱을 다시 켜기 전의 기록 — 로그(분류 mcp)에 남은 작업. 이번 실행의 작업은 위에서 보였다. 출력은 남아 있지 않다.
    // 목록은 오래된 것부터라 지난 기록을 앞에 둔다. 모두 합쳐 최근 HISTORY_LIMIT 개까지.
    const live = new Set([...history.keys(), ...dropped]);
    const clearedAt = guard.cleared?.[account()];
    const past = (backend.pastOperations?.() ?? [])
      .filter(
        (entry) =>
          !live.has(entry.operationId) &&
          !(clearedAt && (entry.endedAt ?? entry.startedAt) <= clearedAt) &&
          pastShown(entry),
      )
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, Math.max(0, HISTORY_LIMIT - rows.length))
      .reverse()
      .map((entry): McpRow => {
        // 끝을 적기 전에 앱이 꺼졌다 — 결과를 모른다.
        const open = entry.status === "running" || (!entry.status && entry.endedAt === undefined);
        return {
          start: entry.startedAt,
          end: entry.endedAt ?? entry.startedAt,
          id: entry.operationId,
          host: entry.host ?? "",
          label: entry.label,
          name: entry.tool,
          subject: entry.subject,
          state: open ? "unknown" : entry.state,
          reason: open ? "interrupted" : entry.reason,
          program: entry.agent,
          message: entry.message,
          displayMessage: entry.displayMessage,
          command: entry.command,
          exitCode: entry.exitCode,
          remotePath: entry.remotePath,
          bytes: entry.bytes,
          total: entry.total,
          done: true,
          connected: !!entry.host && linked.has(entry.host),
          change: entry.change,
          changes: entry.changes,
          steps: entry.steps,
          past: true,
        };
      });
    rows.unshift(...past);
    return rows;
  }
  function summary(): McpSummary {
    const result: McpSummary = {
      enabled: guard.enabled,
      running: 0,
      waiting: [],
      pending: pending().map((a) => ({ key: a.key })),
      agents: guard.enabled ? connected().size : 0,
      connections: [],
      commands: {},
    };
    if (!ops || !backend) return result;
    sweep();
    for (const j of ops.jobs.values()) {
      if (j.hidden || j.closed || j.end) continue;
      const reason = backend.waiting(j);
      if (reason)
        result.waiting.push({
          id: j.operationId,
          host: j.stamp,
          label: j.label,
          reason,
        });
      else result.running++;
      if (j.name === "run_command")
        result.commands[j.stamp] = (result.commands[j.stamp] ?? 0) + 1;
    }
    result.connections = backend.connections();
    return result;
  }
  async function dispatch(line: string, peer?: Peer, refused?: string) {
    const start = performance.now();
    try {
      const req = JSON.parse(line);
      if (
        !negotiate(req.minVersion ?? req.version, req.maxVersion ?? req.version)
      )
        return { reason: "protocol_mismatch" };
      if (peer?.pid && peer.team && guard.enabled) {
        bridges.set(peer.pid, agentKey(peer));
        followBridges();
      }
      const state = status(auth(), guard, peer, refused);
      if (!state.ready || !peer) return state;
      if (req.name === "get_status") return { ...state, durationMs: since(start) };
      if (!backend || !ops) return { reason: "tool_unavailable" };
      if (
        typeof req.owner !== "string" ||
        !/^[-a-f0-9]{36}$/i.test(req.owner) ||
        typeof req.name !== "string"
      )
        return { reason: "invalid_arguments" };
      const scope = account();
      if (peer.pid) conversations.set(hash(scope, agentKey(peer), req.owner), peer.pid);
      const caller = {
        program: agentKey(peer),
        owner: req.owner,
        account: scope,
        valid: () => status(auth(), guard, peer).ready && account() === scope,
      };
      // 읽기는 바로 답한다(요청 기록이 없다).
      if (Object.hasOwn(readTools, req.name)) {
        validate(req.name, req.arguments);
        const result = backend.read(
          req.name,
          req.arguments,
          hash(scope, caller.program, caller.owner),
        );
        // 요청을 받아 답을 만들기까지 Dolgate 가 쓴 시간 — 클라이언트가 잰 전체와 견줘 어디서 느린지 가른다.
        return { ...result, durationMs: since(start) };
      }
      return accessStep(await ops.call(caller, req.name, req.arguments));
    } catch (e) {
      if (!(e instanceof Fault)) return { reason: "request_failed" };
      return accessStep({ ...e.detail, reason: e.message });
    }
  }
  // 상태 확인은 통과했는데 작업하는 동안 접근이 바뀌어 거절됐다(작업 결과의 이유이거나 던진 것). 상태의
  // access_denied(차단)와 할 일이 다르다.
  function accessStep(reply: Record<string, unknown>) {
    return reply.reason === "access_denied" && reply.nextStep === undefined
      ? { ...reply, nextStep: ACCESS_CHANGED }
      : reply;
  }
  // 요청이 올 때마다 그 프로그램의 기록을 남긴다. 파일은 새 프로그램·새 경로이거나, 마지막으로 쓴 지 1분이
  // 지났거나, 이번 실행에서 처음 볼 때만 쓴다(처음 볼 때 써야 지난 실행의 승인 대기가 다시 팝업으로 뜬다).
  function note(peer: Peer) {
    const key = agentKey(peer);
    const agent = guard.agents.find((a) => a.key === key);
    const paths =
      seenPaths.get(key) ?? new Set(agent?.path ? [agent.path] : []);
    const fresh = !!peer.path && !paths.has(peer.path);
    if (peer.path && paths.size < 8) paths.add(peer.path);
    seenPaths.set(key, paths);
    const seen = agent ? Date.parse(agent.seen) : NaN;
    const recent = Date.now() - seen <= 60000 && seen >= startedAt;
    // 다른 사용자가 고칠 수 있는지가 바뀌었으면 바로 남긴다 — 승인 창이 이 값으로 경고한다.
    const writable = peer.writable === true;
    const changed = !!agent && (agent.writable === true) !== writable;
    // 허용한 뒤에 다른 사용자도 고칠 수 있게 됐으면(경로로 가르는 프로그램) 다시 묻는다. 경고는 승인 창에만
    // 있어, 허용을 그대로 두면 그 사용자가 바꿔 넣은 프로그램이 묻지 않고 들어온다. 차단과 대기는 그대로 둔다.
    const reask =
      PATH_TEAMS.has(peer.team) &&
      agent?.allowed === true &&
      writable &&
      agent.writable !== true;
    if (agent && !fresh && !changed && recent) return;
    if (!agent && guard.agents.length >= AGENT_LIMIT) {
      // 가득 찼으면 가장 오래 보지 못한 승인 대기를 비운다 — 그 프로그램은 다시 요청하면 다시 묻는다. 허용·차단은
      // 사용자가 정한 것이라 두고, 그것만으로 찼으면 기록하지 않는다(상태 안내가 기록을 지우라고 알린다).
      const stale = guard.agents
        .filter((a) => a.allowed === null)
        .sort(
          (a, b) => (Date.parse(a.seen) || 0) - (Date.parse(b.seen) || 0),
        )[0];
      if (!stale) return;
      guard.agents = guard.agents.filter((a) => a !== stale);
    }
    const auto = automatic(peer, key);
    guard.agents = [
      ...guard.agents.filter((a) => a.key !== key),
      {
        key,
        path: peer.path ?? agent?.path,
        automatic: agent ? agent.automatic === true : auto,
        allowed: reask ? null : agent ? agent.allowed : auto ? true : null,
        ...(writable ? { writable } : {}),
        seen: new Date().toISOString(),
      },
    ];
    save();
  }
  // DOLGATE_MCP_LOG 를 켜고 앱을 띄우면 요청마다 단계별 시간을 메인 프로세스의 콘솔에 남긴다(느린 도구를 찾을 때). 도구
  // 이름과 숫자만 적는다 — 인자·호스트·명령·결과는 적지 않는다.
  const timingLog = !!process.env.DOLGATE_MCP_LOG;
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ pauseOnConnect: true }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setTimeout(FIRST_REQUEST_MS, () => socket.destroy());
    const opened = performance.now();
    void identify(binary, socket, packaged)
      .then(({ peer, reason }) => {
        if (socket.destroyed) return;
        // 새 연결마다 한 번, 붙은 프로그램을 확인하는 데 든 시간(첫 요청이 기다린다).
        let identified: number | undefined = since(opened);
        let line = "";
        socket.setEncoding("utf8");
        const read = (chunk: string) => {
          line += chunk;
          if (line.length > 1024 * 1024) return socket.destroy();
          if (!line.includes("\n")) return;
          const message = line;
          line = "";
          let persistent = false;
          let tool: unknown;
          let who: Peer | undefined;
          let refused = reason;
          try {
            const request = JSON.parse(message);
            persistent = request.keepAlive === true;
            tool = request.name;
            who = sameParent(peer, request) ? peer : undefined;
            if (peer && !who)
              refused = "the program that started this MCP server exited";
          } catch {
            return socket.destroy();
          }
          socket.pause();
          socket.setTimeout(14000);
          void (async () => {
            if (who?.team && guard.enabled) note(who);
            const asked = performance.now();
            const result: Record<string, unknown> = await dispatch(message, who, refused);
            const handled = since(asked);
            if (socket.destroyed) return;
            const reply = JSON.stringify({ ...result, version: 1 });
            if (timingLog) {
              // 원격 화면의 조작마다 걸린 시간.
              const steps = result.results as Array<{ type: string; ms: number }> | undefined;
              const parts = [
                ...(identified === undefined ? [] : [`identify=${identified}ms`]),
                `handle=${handled}ms`,
                ...(result.operationId
                  ? [`state=${result.state}`, `operation=${result.durationMs}ms`, `waited=${result.waitedMs ?? 0}ms`]
                  : []),
                ...(steps?.length ? [`steps=${steps.map(({ type, ms }) => `${type}:${ms}`).join(",")}`] : []),
                `reply=${reply.length}`,
              ];
              console.log(`[mcp] ${/^[a-z_]{1,40}$/.test(String(tool)) ? tool : "unknown"} ${parts.join(" ")}`);
            }
            identified = undefined;
            if (!persistent || !who?.team) {
              socket.end(reply);
              return;
            }
            socket.write(reply + "\n", () => {
              socket.setTimeout(60000);
              socket.resume();
            });
          })().catch(() => socket.destroy());
        };
        socket.on("data", read);
        socket.resume();
      })
      .catch(() => socket.destroy());
  });
  function close() {
    clearTimeout(follow);
    clearInterval(watching);
    for (const socket of sockets) socket.destroy();
    // 닫으면 Node 가 소켓 파일을 지운다. 빈 폴더도 지운다 — 남겨 두면 실행(테스트)마다 /tmp 에 쌓인다.
    server.close();
    if (ownsBase)
      try {
        fs.rmdirSync(base);
      } catch {
        /* 다른 것이 남아 있거나 이미 없다 */
      }
  }
  let replaced = false;
  server.on("error", (error: NodeJS.ErrnoException) => {
    // 소켓 파일이 이미 있다. 살아 있는 앱의 것이면 건드리지 않는다 — 지우면 그 앱에 에이전트가 붙지 못한다. 답이
    // 없으면 지난 실행이 남긴 것이라 지우고 다시 연다(한 번만).
    if (error.code === "EADDRINUSE" && !replaced) {
      replaced = true;
      const probe = net.connect(socketPath);
      probe.once("connect", () => {
        probe.destroy();
        issue = "socket_unavailable";
      });
      probe.once("error", () => {
        try {
          if (fs.lstatSync(socketPath).isSocket()) fs.unlinkSync(socketPath);
          server.listen(socketPath);
        } catch {
          issue = "socket_unavailable";
        }
      });
      return;
    }
    issue = "socket_unavailable";
  });
  try {
    if (!windows) {
      fs.mkdirSync(base, { mode: 0o700, recursive: true });
      const stat = fs.lstatSync(base);
      if (
        !stat.isDirectory() ||
        stat.uid !== process.getuid!() ||
        stat.mode & 0o077
      )
        throw Error("Invalid MCP socket directory");
      ownsBase = true;
    }
    server.listen(socketPath);
  } catch {
    issue = "socket_unavailable";
  }
  // 클라이언트 등록 상태. PATH 를 뒤지고 설정 파일을 파싱하므로 연결 설정 탭을 열 때·새로고침·등록할 때만
  // 다시 읽는다. 변경 알림(전송 중 0.35초마다)마다 읽으면 메인이 멈칫한다.
  let clientRows:
    | Omit<McpSettings["clients"][number], "connected">[]
    | undefined;
  // 화면에 보일 설정 파일 자리 — 홈 폴더는 ~ 로 줄인다.
  const shownPath = (file: string) =>
    file.startsWith(home + path.sep) ? "~" + file.slice(home.length) : file;
  function readClients(action: McpAction) {
    return clients.map((name) => {
      const picked =
        action.type === "locate" && action.client === name && action.path;
      if (picked) locations.set(name, picked);
      const candidate = locations.get(name);
      const found =
        installed(name, home) ||
        !!(candidate && matchesClient(name, candidate));
      const row = {
        name,
        installed: found,
        // 고른 파일이 이 에이전트의 것이 아니다. 알리지 않으면 "감지 안 됨" 그대로라 왜 안 되는지 모른다.
        ...(picked && !found ? { wrongFile: true } : {}),
      };
      try {
        const file = configPath(name, home);
        const all = action.type === "register" && action.client === "all";
        const shape = clientEntry(name);
        const now = all
          ? registration(file, binary, socketPath, "read", moved, shape)
          : undefined;
        const op =
          (action.type === "register" || action.type === "remove") &&
          (action.client === name ||
            // 모두 등록: 감지된 것 중 등록이 없는 것과, Dolgate 항목인데 경로가 낡은 것(경로 오류).
            (all && (now === "repair" || (now === "absent" && found))))
            ? action.type
            : "read";
        const state = registration(file, binary, socketPath, op, moved, shape);
        return state === "manual"
          ? {
              ...row,
              state: "registered" as const,
              manual: true,
              configPath: shownPath(file),
            }
          : { ...row, state, configPath: shownPath(file) };
      } catch (e) {
        return {
          ...row,
          state: "conflict" as const,
          error: registrationError(e),
        };
      }
    });
  }
  // 소켓 자리가 지난 실행과 다르면(Linux) Dolgate 가 넣은 등록이 옛 자리를 가리켜, 클라이언트는 Dolgate 가 떠
  // 있어도 붙지 못한다(브리지는 "Open Dolgate" 라고 안내한다). 같은 브리지로 옛 자리를 가리키는 그 항목만 새
  // 자리로 고친다 — 사용자가 넣은 항목과 다른 브리지의 항목은 연결 설정에 경로 오류·설정 충돌로 남는다.
  // 시작을 늦추지 않게 다음 차례에 한 번 한다.
  const follow = setTimeout(() => {
    if (issue || !moved.length) return;
    let changed = false;
    for (const name of clients)
      try {
        const file = configPath(name, home);
        const shape = clientEntry(name);
        if (
          registration(file, binary, socketPath, "read", moved, shape) ===
            "repair" &&
          registration(file, binary, socketPath, "follow", moved, shape) ===
            "registered"
        )
          changed = true;
      } catch {
        /* 연결 설정을 열면 그 오류를 보여 준다 */
      }
    if (!changed) return;
    clientRows = undefined;
    for (const notify of listeners) notify();
  });
  follow.unref?.();
  function settings(action: McpAction): McpSettings {
    if (action.type === "enable") {
      guard.enabled = action.enabled === true;
      if (!guard.enabled) {
        bridges.clear();
        conversations.clear();
      }
      save();
      followBridges();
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
        else {
          item.allowed = action.type === "allow";
          item.automatic = false;
        }
        save();
      }
    }
    sweep();
    const online = connected();
    const registering =
      action.type === "register" ||
      action.type === "remove" ||
      action.type === "locate";
    if (
      !clientRows ||
      registering ||
      (action.type === "read" && action.clients === true)
    )
      clientRows = readClients(action);
    // 등록을 바꾸면 다른 창도 새 상태를 읽게 알린다. 경로 선택은 대화상자를 기다리는 동안 화면이 다른 것을
    // 읽어 갔을 수 있다.
    if (registering)
      queueMicrotask(() => {
        for (const notify of listeners) notify();
      });
    return {
      ...guard,
      agents: guard.agents.map((a) => ({ ...a, connected: online.has(a.key) })),
      bridge: { command: binary, args: ["--socket", socketPath] },
      online: online.size,
      clients: clientRows.map((row) => ({
        ...row,
        connected: [...online].some((key) => mcpAgentClient(key) === row.name),
      })),
      issue:
        issue || (!fs.existsSync(binary) ? "bridge_unavailable" : undefined),
    };
  }
  server.maxConnections = 64;
  server.on("close", () => {
    clearInterval(timer);
    for (const j of ops?.jobs.values() ?? []) ops?.cancel(j);
    backend?.closeAll();
  });
  return {
    pending,
    settings,
    summary,
    /** 켜져 있는가. pending() 은 꺼져 있으면 비어 보이므로 둘을 가르려면 이것을 본다. */
    isEnabled: () => guard.enabled,
    socketPath,
    server,
    jobs,
    listeners,
    close,
    startedAt,
  };
}
