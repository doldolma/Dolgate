import type { McpClient } from "./external-mcp";

// 서명으로 알아보는 프로그램. 키는 "팀 ID/서명 ID" 다. 여기 있는 것은 브리지가 실행 경로까지 확인했을 때
// 자동으로 허용된다(main/external-mcp/service.ts). 화면·승인 창·알림이 모두 이 이름을 쓴다.
const KNOWN_AGENTS: Record<string, { name: string; client: McpClient }> = {
  // Claude Desktop 은 MCP 서버를 이 보조 프로그램을 거쳐 띄운다.
  "Q6L2SF6YDW/disclaimer": { name: "Claude Desktop", client: "Claude Desktop" },
  "Q6L2SF6YDW/com.anthropic.claudefordesktop": {
    name: "Claude Desktop",
    client: "Claude Desktop",
  },
  "Q6L2SF6YDW/com.anthropic.claude-code": {
    name: "Claude Code",
    client: "Claude Code",
  },
  "2DC432GLL2/codex": { name: "Codex", client: "Codex / ChatGPT" },
  // ChatGPT 앱. 로컬 MCP 를 쓰는 것은 그 안의 Codex 뿐이라 Codex 로 부른다.
  "2DC432GLL2/com.openai.codex": { name: "Codex", client: "Codex / ChatGPT" },
  // 편집기는 앱 묶음 안의 도우미·에이전트 서버가 MCP 서버를 띄운다. 브리지가 그 회사 서명과 앱 묶음 위치를
  // 확인하면 어느 도우미였든 앱의 ID 로 알린다(cmd/dolgate-mcp/identify.go 의 editors).
  "UBF8T346G9/com.microsoft.VSCode": {
    name: "VS Code",
    client: "GitHub Copilot",
  },
  "UBF8T346G9/com.microsoft.VSCodeInsiders": {
    name: "VS Code Insiders",
    client: "GitHub Copilot",
  },
  "VDXQ22DGB9/com.todesktop.230313mzl4w4u92": {
    name: "Cursor",
    client: "Cursor",
  },
  "EQHXZ8M8AV/com.google.antigravity": {
    name: "Antigravity",
    client: "Antigravity",
  },
  // Windows 는 서명한 게시자("win:<게시자>")와 제품 ID 다. 브리지가 그 게시자의 서명과 설치 폴더를 확인하면 제품 ID
  // 로 알린다(cmd/dolgate-mcp/identify_win.go 의 windowsProducts).
  ...Object.fromEntries(
    [
      ["Anthropic, PBC", "com.anthropic.claudefordesktop", "Claude Desktop", "Claude Desktop"],
      ["Anthropic, PBC", "com.anthropic.claude-code", "Claude Code", "Claude Code"],
      ["OpenAI", "codex", "Codex", "Codex / ChatGPT"],
      ["OpenAI, L.L.C.", "codex", "Codex", "Codex / ChatGPT"],
      ["OpenAI OpCo, LLC", "codex", "Codex", "Codex / ChatGPT"],
      ["Microsoft Corporation", "com.microsoft.VSCode", "VS Code", "GitHub Copilot"],
      ["Microsoft Corporation", "com.microsoft.VSCodeInsiders", "VS Code Insiders", "GitHub Copilot"],
      ["Anysphere, Inc.", "com.todesktop.230313mzl4w4u92", "Cursor", "Cursor"],
      ["Google LLC", "com.google.antigravity", "Antigravity", "Antigravity"],
    ].map(([publisher, id, name, client]) => [
      `win:${publisher}/${id}`,
      { name, client: client as McpClient },
    ]),
  ),
};

export const KNOWN_MCP_AGENT_KEYS: readonly string[] =
  Object.keys(KNOWN_AGENTS);

/**
 * Linux 키의 앞머리. Linux 에는 코드 서명이 없어 브리지를 띄운 실행 파일의 경로로 프로그램을 가른다
 * (`linux:<경로>`, 알려진 설치는 버전 칸이 `*`). 자동 허용은 없고 프로그램마다 한 번 묻는다.
 */
export const MCP_LINUX_PREFIX = "linux:";
/**
 * macOS 에서 팀 서명이 없는 프로그램(서명 없음·간이 서명, /bin/zsh 같은 Apple 기본 프로그램)의 키 앞머리.
 * Linux 처럼 실행 파일 경로로 가른다(`unsigned:<경로>`, Homebrew·nvm 설치는 버전 칸이 `*`). 자동 허용은 없고
 * 프로그램마다 한 번 묻는다.
 */
export const MCP_UNSIGNED_PREFIX = "unsigned:";

/** 서명 없이 실행 파일 경로로 가르는 키(Linux·macOS 의 서명 없는 프로그램)의 경로. 서명으로 가르는 키면 없다. */
export function mcpAgentPath(key: string) {
  for (const prefix of [MCP_LINUX_PREFIX, MCP_UNSIGNED_PREFIX])
    if (key.startsWith(prefix)) return key.slice(prefix.length);
  return undefined;
}

// Linux 에서 경로(키)로 알아보는 프로그램. 이름만 붙인다 — 같은 사용자 권한이면 그 자리에 다른 파일을 둘 수
// 있어 자동으로 허용하지 않는다.
const LINUX_AGENTS: Array<{
  pattern: RegExp;
  name: string;
  client: McpClient;
}> = [
  // 공식 패키지(deb): /usr/lib/claude-desktop. macOS 처럼 MCP 서버를 disclaimer 를 거쳐 띄우고, 그것이 없으면
  // 앱이 바로 띄운다.
  {
    pattern: /\/claude-desktop\/(?:resources\/disclaimer|claude-desktop)$/,
    name: "Claude Desktop",
    client: "Claude Desktop",
  },
  // 공식 설치: ~/.local/share/claude/versions/<버전>(파일 이름이 버전이다).
  {
    pattern: /\/claude\/versions\/\*$/,
    name: "Claude Code",
    client: "Claude Code",
  },
  // npm: …/node_modules/@anthropic-ai/claude-code/bin/claude.exe 와 그 안의 플랫폼 패키지.
  {
    pattern: /\/node_modules\/@anthropic-ai\/claude-code\//,
    name: "Claude Code",
    client: "Claude Code",
  },
  // 공식 설치와 관리형 데몬: $CODEX_HOME/packages/<종류>/releases/<버전>/bin/codex.
  {
    pattern:
      /\/packages\/(?:standalone|app-server-daemon)\/releases\/\*\/bin\/codex$/,
    name: "Codex",
    client: "Codex / ChatGPT",
  },
  // npm: …/node_modules/@openai/codex/node_modules/@openai/codex-linux-*/vendor/*/bin/codex.
  {
    pattern: /\/node_modules\/@openai\/codex\//,
    name: "Codex",
    client: "Codex / ChatGPT",
  },
];

function linuxAgent(key: string) {
  if (!key.startsWith(MCP_LINUX_PREFIX)) return undefined;
  const where = key.slice(MCP_LINUX_PREFIX.length);
  return LINUX_AGENTS.find((agent) => agent.pattern.test(where));
}

/**
 * 서명은 알아봤지만 그 제품의 설치 위치가 아닌 곳에서 실행됐다. 자동 허용하지 않는다. 뒤에 실행 파일 경로의
 * 해시가 붙어(`…/unrecognized-path/<해시>`) 허용은 그 실행 파일 하나에만 적용된다. 해시 없는 키는 예전 기록이다.
 */
export const MCP_UNRECOGNIZED_SUFFIX = "/unrecognized-path";
const UNRECOGNIZED = /^(.+)\/unrecognized-path(?:\/[0-9a-f]+)?$/;

export interface McpAgentName {
  name: string;
  /**
   * Dolgate 가 아는 AI 프로그램(Claude Desktop·Claude Code·Codex)이다 — 서명으로, Linux 는 설치 경로로 알아봤다.
   * 화면은 이것으로 아이콘을 가른다. 확인되지 않은 위치에서 실행된 것도 이름은 안다(unverified 가 함께 붙는다).
   */
  known: boolean;
  /** 확인되지 않은 위치에서 실행됐다. 이름 옆에 그렇다고 적는다. */
  unverified: boolean;
  /**
   * 서명("팀 ID/서명 ID"). 확인되지 않은 위치를 가리키는 Dolgate 의 내부 표시는 뺐다. 서명 없이 경로로 가르는
   * 키(Linux·macOS 의 서명 없는 프로그램)는 없다.
   */
  signer?: string;
}

export function describeMcpAgent(key: string): McpAgentName {
  const where = mcpAgentPath(key);
  if (where !== undefined) {
    const linux = linuxAgent(key);
    const name = linux?.name ?? where.split(/[\\/]/).filter(Boolean).pop();
    return { name: name || key, known: !!linux, unverified: false };
  }
  const match = UNRECOGNIZED.exec(key);
  const signer = match ? match[1] : key;
  const unverified = !!match;
  const known = KNOWN_AGENTS[signer];
  // Windows 서명의 "win:" 는 macOS 팀 ID 와 가르려는 표시라 보이지 않는다.
  const shown = signer.replace(/^win:/, "");
  if (known)
    return { name: known.name, known: true, unverified, signer: shown };
  // "팀/서명 ID" 면 서명 ID 를, 그 밖의 키(실행 경로 등)는 마지막 이름을 쓴다.
  const parts = signer.split("/");
  const name =
    parts.length === 2 && !signer.includes(":")
      ? parts[1]
      : signer.split(/[\\/]/).filter(Boolean).pop();
  return { name: name || key, known: false, unverified, signer: shown };
}

/** 연결 설정 화면의 어느 클라이언트인가. 확인된 위치에서 온 것만 센다(Linux 는 알려진 설치 경로). */
export function mcpAgentClient(key: string): McpClient | undefined {
  return KNOWN_AGENTS[key]?.client ?? linuxAgent(key)?.client;
}

// 다른 프로그램(스크립트)을 돌리는 범용 실행기. 이것을 허용하면 이 실행기로 도는 모든 스크립트가 들어온다.
const RUNTIMES = new Set([
  "node",
  "nodejs",
  "bun",
  "deno",
  "python",
  "perl",
  "ruby",
  "php",
  "java",
  "sh",
  "bash",
  "dash",
  "zsh",
  "fish",
  "ksh",
  "env",
  "busybox",
  // Windows 의 셸·실행기.
  "cmd",
  "powershell",
  "pwsh",
  "py",
  "cscript",
  "wscript",
]);

/**
 * 실행 파일이 범용 실행기면 그 이름(node, python 등)을 준다. 파일 이름에 판이 붙어 보이므로(python3.12,
 * perl5.36, node22) 실행기 이름 뒤에 판 숫자만 더 있는 것까지 실행기로 본다. shasum·envsubst 처럼 앞부분만
 * 같은 다른 프로그램은 실행기가 아니다.
 */
export function mcpRuntime(executable: string | undefined) {
  const file = executable
    ?.split(/[\\/]/)
    .pop()
    ?.toLowerCase()
    .replace(/\.exe$/, "");
  const name = file?.match(/^([a-z]+?)(?:[-_]?\d+(?:\.\d+)*)?$/)?.[1];
  return name && RUNTIMES.has(name) ? name : undefined;
}
