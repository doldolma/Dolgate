import type { McpHostAccess } from "@shared";
export type McpClient =
  | "Claude Desktop"
  | "Claude Code"
  | "Codex / ChatGPT"
  | "Cursor"
  | "GitHub Copilot"
  | "Antigravity";
/** 수동 등록 화면에서 고를 수 있는 설정 형식. Command 는 복사만 한다(파일로 받지 않는다). */
export type McpConfigFormat = "JSON" | "TOML";
export type McpAction =
  | { type: "locate"; client: McpClient; path?: string }
  /**
   * clients: 클라이언트 등록 상태를 다시 읽는다(연결 설정 탭을 열 때·새로고침). 등록 상태를 읽으려면
   * PATH 를 뒤지고 ~/.claude.json 같은 큰 파일을 파싱해야 해서, 없으면 마지막으로 읽은 것을 돌려준다.
   */
  | { type: "read"; clients?: boolean }
  | { type: "reveal" }
  | { type: "enable"; enabled: boolean }
  | { type: "register" | "remove"; client: McpClient | "all" }
  | { type: "allow" | "block" | "forget"; key: string };
export interface McpSettings {
  enabled: boolean;
  online?: number;
  bridge?: { command: string; args: string[] };
  /** 서비스 전체 문제. 아는 것은 코드(bridge_unavailable·socket_unavailable), 모르는 것은 원문이다. */
  issue?: string;
  clients: {
    name: McpClient;
    connected?: boolean;
    installed: boolean;
    state: "absent" | "registered" | "repair" | "conflict";
    /** registered 인데 Dolgate 표시 없이 같은 항목이 들어 있다(직접 붙여 넣기·claude/codex mcp add). */
    manual?: boolean;
    /** 등록 실패 코드(permission_denied·invalid_config 등). */
    error?: string;
    /** 방금 "경로 선택" 으로 고른 파일이 이 에이전트의 실행 파일이 아니었다. */
    wrongFile?: boolean;
    /** 이 앱의 MCP 설정 파일 자리(홈 폴더는 ~). */
    configPath?: string;
  }[];
  agents: {
    key: string;
    allowed: boolean | null;
    path?: string;
    automatic?: boolean;
    /** 다른 사용자도 실행 파일이나 그 폴더를 고칠 수 있다(Linux 식별이 알린다). 승인 창이 경고한다. */
    writable?: boolean;
    connected?: boolean;
    seen: string;
  }[];
}

export type McpControl =
  | { type: "stop" | "close"; id: string }
  /**
   * id: 호스트(빈 값이면 전체). 출력은 그 호스트의 작업 것만 온다.
   * output: 펼쳤는데 아직 받지 못한 큰 출력. 최근 것부터 — 메인은 한 번에 몇 개까지만 준다.
   * have: 화면이 이미 가진 출력. 작은 출력은 묻지 않아도 오지만 여기 있는 것은 다시 보내지 않는다(끝난 명령의
   * 출력은 바뀌지 않는다). 없으면(예전 화면) 작은 출력은 매번 온다.
   */
  | { type: "detail"; id: string; output?: string[]; have?: string[] }
  | { type: "closeAll" | "clearFinished" };
/** 데이터 작업이 바꾼 칸 하나. 비밀값(비밀번호·키 등)은 값 없이 secret 만 둔다. */
export interface McpChange {
  field: string;
  before?: string | null;
  after?: string | null;
  secret?: boolean;
}

/**
 * 에이전트가 원격 화면에 한 조작 하나(종류와, 누른 키 또는 친 글자 수). 친 글자는 어디에도 남기지 않는다. 글자가 찍히는 키를
 * 눌렀으면 그것도 글자 수로만 남긴다.
 */
export interface McpDesktopStep {
  type: string;
  keys?: string;
  chars?: number;
}
/**
 * 에이전트가 연 원격 화면 탭에 생긴 일(메인 → 작업 창). close 는 에이전트가 끊은 것이라 탭을 치운다(세션은 메인이 끊는다).
 * taken 은 사용자가 조작하기 시작한 것이라 이제 사용자의 탭이다.
 */
export interface McpAgentScreenChange {
  type: "close" | "taken";
  sessionId: string;
  /** close: 세션이 끊겨 다시 붙는 중이면 탭의 세션 번호가 바뀌어 있어 호스트로 찾는다. */
  hostId?: string;
}

/**
 * MCP 작업 로그(분류 mcp, 종류 mcp-operation)의 metadata. 작업 하나가 로그 한 줄이고, 시작할 때 쓰고 끝나면 같은 줄을
 * 고친다. MCP 화면의 활동이 이 로그로 다시 켠 뒤에도 기록을 보인다. 명령 출력은 넣지 않는다(로그는 개인 기록 동기화·
 * 팀 기록으로도 올라간다) — 출력은 앱이 켜져 있는 동안만 활동에서 펼쳐 본다.
 */
export interface McpOperationLogMetadata {
  operationId: string;
  /** 도구(데이터 작업은 도구_동작, 예: port_forward_save). */
  tool: string;
  /** 에이전트(프로그램 키). */
  agent: string;
  /** 연결(호스트)의 표시 — 활동이 호스트별로 묶는다. 데이터 작업은 없다. */
  host?: string;
  hostId?: string;
  /** 호스트 이름 또는 데이터 작업의 대상 이름. */
  label: string;
  vaultId?: string;
  subject?: string;
  /** 줄이 열렸는지(running)·잘 끝났는지(closed)·실패했는지(error) — 동기화가 시작과 끝 줄을 가른다(세션 로그와 같다). */
  status: "running" | "closed" | "error";
  state: string;
  reason?: string;
  message?: string;
  displayMessage?: string;
  /** 명령(비밀값을 가린 것). */
  command?: string;
  exitCode?: number;
  remotePath?: string;
  bytes?: number;
  total?: number;
  startedAt: number;
  endedAt?: number;
  /** 데이터 작업이 무엇을 했는지 — 만듦·고침·지움과 그 칸들. */
  change?: "create" | "update" | "delete";
  changes?: McpChange[];
  /** 원격 화면에 한 조작들. */
  steps?: McpDesktopStep[];
}

/** 로그의 metadata 가 MCP 작업의 것인가(다른 버전이 쓴 이상한 값은 버린다). */
export function isOperationMetadata(value: unknown): value is McpOperationLogMetadata {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.operationId === "string" &&
    typeof v.tool === "string" &&
    typeof v.agent === "string" &&
    typeof v.label === "string" &&
    typeof v.state === "string" &&
    typeof v.startedAt === "number"
  );
}

export interface McpRow {
  start: number;
  end?: number;
  id: string;
  /** 어느 연결(호스트)의 작업인지. 앱의 저장 데이터를 다룬 작업은 빈 값이다. */
  host: string;
  label: string;
  program: string;
  name: string;
  state: string;
  reason?: string;
  command?: string;
  /** 실패 원문(에이전트가 받는 것과 같다). */
  message?: string;
  /** 화면용 번역 문구. 있으면 message 대신 보여 준다. */
  displayMessage?: string;
  remotePath?: string;
  /** 무엇에 대한 작업인지(포트포워딩 규칙 이름 등). 앱의 저장 데이터를 다룬 작업에 있다. */
  subject?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** 화면에 남긴 출력 크기(바이트). 끝난 명령에만 있다. 작으면 처음부터 펼쳐 보여 준다. */
  outputBytes?: number;
  /** 출력의 일부만 남았다(원격에서 잘렸거나 작업당 상한 64KiB 를 넘었다). */
  truncated?: boolean;
  /** 예전 메인이 stdout·stderr·종료 코드를 한 글로 합쳐 보내던 것. 새 메인은 보내지 않는다. */
  output?: string;
  done: boolean;
  bytes?: number;
  total?: number;
  connected: boolean;
  /** 데이터 작업이 무엇을 했는지(만듦·고침·지움)와 바꾼 칸. */
  change?: McpOperationLogMetadata["change"];
  changes?: McpChange[];
  steps?: McpDesktopStep[];
  /** 로그에서 읽은 지난 기록(앱을 다시 켜기 전) — 출력은 남아 있지 않다. */
  past?: boolean;
}
/**
 * 메인이 메인 창에 부탁하는 MCP 연결. 사람이 호스트를 눌렀을 때와 같은 연결을 뒤에서 열고, 붙으면 그 탭을 가린다.
 */
export interface McpConnectionRequest {
  requestId: string;
  hostId: string;
}
/** 연결 화면이 사람을 기다리는 이유(연결 탭의 상태에서 읽는다). */
export type McpConnectionWaiting =
  | "credentials_required"
  | "keyboard_interactive"
  | "host_key"
  | "certificate"
  | "tailnet_login"
  | "aws_sso"
  | "user_input";
/** 메인 창이 알리는 연결 탭의 상태. */
export interface McpConnectionState {
  requestId: string;
  waiting: McpConnectionWaiting | null;
}
/** 메인 창이 알리는 연결의 끝(붙은 것은 코어가 알린다). */
export interface McpConnectionEnded {
  requestId: string;
  /** failed: 실패 화면이 그 탭에 남았다. cancelled: 사용자가 탭을 닫았다. */
  outcome: "failed" | "cancelled";
  message?: string;
}

/** 요청 창(다른 앱 위에 뜨는 작은 창)이 묻는 것. 한 번에 하나씩 묻는다. */
export type McpRequestItem =
  | {
      kind: "approval";
      id: string;
      /** 프로그램 키. */
      key: string;
      path?: string;
      writable?: boolean;
    }
  | {
      kind: "sudo";
      id: string;
      /** 호스트 이름. */
      host: string;
      /** 에이전트(프로그램 키). */
      program: string;
      command: string;
      /** sudo 가 남긴 말. */
      message?: string;
      /** 방금 넣은 비밀번호가 틀렸다. */
      retry: boolean;
    }
  | {
      /** 매번 확인 — 에이전트가 이 호스트에 연결해도 되는지. */
      kind: "connect";
      id: string;
      /** 호스트 이름. */
      host: string;
      /** 에이전트(프로그램 키). */
      program: string;
    };
export type McpRequestAnswer =
  | { kind: "approval"; decision: "allow" | "block" | "later" }
  | { kind: "sudo"; password: string }
  | { kind: "connect"; decision: "allow" | "deny" };

/** 매번 확인 — 사용자의 답을 기다리는 연결(작은 요청 창과 MCP 화면의 호스트 권한에 같이 보인다). */
export interface McpConnectConfirm {
  id: string;
  hostId: string;
  /** 호스트 이름. */
  host: string;
  /** 에이전트(프로그램 키). */
  program: string;
  /** 묻기 시작한 시각(ISO). */
  since: string;
}

/**
 * MCP 호스트 권한 규칙을 정한다. access 가 null 이면 그 규칙을 지운다(위 그룹을 따름). 그룹은 볼트와 경로로 준다 — 기록
 * 없이 호스트 경로로만 있는 그룹도 메인이 id 를 정한다.
 */
export type McpHostRuleInput =
  | { target: "host"; hostId: string; access: McpHostAccess | null }
  | { target: "group"; vaultId: string; path: string; access: McpHostAccess | null };

/** 사용자가 손을 대야 하는 작업(비밀번호·OTP·호스트 키·SSO). */
export interface McpWaiting {
  id: string;
  host: string;
  label: string;
  reason: string;
}
/**
 * 배지·제목 표시줄용 요약. 설정 전체(클라이언트 등록 상태)와 달리 파일을 읽지 않아 변경 알림마다
 * 읽어도 된다. 끊기·끄기 확인에 쓰는 개수도 여기서 센다 — 창마다 보이는 줄이 달라도 같은 수가 나온다.
 */
export interface McpSummary {
  enabled: boolean;
  /** 사용자를 기다리지 않고 진행 중인 작업. */
  running: number;
  /** 사용자를 기다리는 작업. 먼저 온 것부터. */
  waiting: McpWaiting[];
  /** 승인을 기다리는 프로그램. */
  pending: { key: string }[];
  /** 매번 확인 — 사용자의 답을 기다리는 연결(메인의 IPC 가 붙인다). */
  confirming?: McpConnectConfirm[];
  /** 지금 붙어 있는 에이전트(프로그램) 수 — 요청을 보낸 뒤부터 그 브리지가 살아 있는 동안. 꺼져 있으면 0. */
  agents: number;
  /** 연결이 열려 있는 MCP SSH 호스트. */
  connections: string[];
  /** 끝나지 않은 명령 수(호스트별). */
  commands: Record<string, number>;
}
export interface McpSaveConfigResult {
  canceled: boolean;
  savedPath: string | null;
}

// Dolgate 가 넣은 TOML 항목을 알아보는 표시. 수동 등록용 설정에도 같이 넣어야 붙여 넣은 것을 Dolgate 가
// 자기 것으로 알아보고 복구·해제할 수 있다.
export const MCP_MANAGED_BEGIN = "# BEGIN Dolgate managed MCP";
export const MCP_MANAGED_END = "# END Dolgate managed MCP";

export function mcpTomlBlock(command: string, args: string[]) {
  return [
    MCP_MANAGED_BEGIN,
    "[mcp_servers.dolgate]",
    "command = " + JSON.stringify(command),
    "args = " + JSON.stringify(args),
    MCP_MANAGED_END,
  ].join("\n");
}

export function mcpConfigText(
  format: McpConfigFormat,
  bridge: { command: string; args: string[] },
) {
  return format === "JSON"
    ? JSON.stringify({ mcpServers: { dolgate: bridge } }, null, 2)
    : mcpTomlBlock(bridge.command, bridge.args);
}
