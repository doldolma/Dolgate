import { BrowserWindow, app, shell } from "electron";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { localDeviceName } from "./local-device-name";
import type { ActivityLogRecord, ContainerActionLogMetadata, ContainerLifecycleLogMetadata, ContainerLifecycleTransport, ContainerWorkspaceKind, ControlSignalPayload, CoreEvent, CoreEventType, CoreRequest, CoreStreamFrame, DirectoryListing, FileEntry, HostContainerAction, HostContainerDetails, HostContainerListResult, HostContainerLogSearchResult, HostContainerLogsSnapshot, HostContainerRuntime, HostContainerStatsSample, HostKeyProbeResult, HostKeyTrustRespondInput, KeyboardInteractiveRespondInput, PortForwardMode, PortForwardRuntimeEvent, PortForwardRuntimeRecord, PortForwardTransport, ResolvedAuthorizedKeyInstallPayload, ResolvedAuthorizedKeyInstallResult, ResolvedAwsConnectPayload, ResolvedCertificateInspectPayload, ResolvedContainersConnectPayload, ResolvedCoreConnectPayload, ResolvedHostKeyProbePayload, ResolvedLocalConnectPayload, ResolvedPortForwardStartPayload, ResolvedPrivateKeyGeneratePayload, ResolvedPrivateKeyGenerateResult, ResolvedPrivateKeyInspectPayload, ResolvedPrivateKeyInspectResult, ResolvedSerialConnectPayload, ResolvedSerialControlPayload, ResolvedSerialControlResult, ResolvedSerialListPortsPayload, ResolvedSftpConnectPayload, ResolvedSsmPortForwardStartPayload, SerialPortSummary, SessionConnectionKind, SessionLifecycleLogMetadata, SessionShareControlSignal, SftpChmodInput, SftpChownInput, SftpDeleteInput, SftpEndpointSummary, SftpLifecycleLogMetadata, SftpListInput, SftpListPrincipalsInput, SftpMkdirInput, SftpPrincipal, SftpReadFileInput, SftpReadFileResult, SftpRenameInput, SftpWriteFileInput, SshCertificateInfo, TailnetConfig, TailnetPeer, TailnetSnapshot, TailnetState, TailnetStatus, TerminalTab, TransferFailedItem, TransferJob, TransferJobEvent, TransferStartInput } from "@shared";
import { MAX_HOST_STARTUP_COMMAND_LENGTH } from "@shared";
import { ipcChannels } from "../common/ipc-channels";
import {
  CoreFrameParser,
  encodeControlFrame,
  encodeStreamFrame,
} from "./core-framing";
import { resolveDesktopRepoRoot } from "./repo-root";
import { HostGoneError } from "./host-gone-error";
import { t } from "./i18n";
import { logMessage } from "./activity-log-message";

/**
 * 보조 채널 질의의 결과.
 *
 * 예전에는 stdout 문자열 하나였다. 그래서 **명령이 실패한 것과 찍을 것이 없던 것이 같은 값**
 * 으로 도착했고, 세션 패널이 실패를 "없습니다" 로 그렸다(19.03 호스트의 컨테이너 탭). 종료
 * 코드와 오류 문장을 함께 올려 호출부가 그 둘을 가른다.
 */
export interface CoreCompletionResult {
  stdout: string;
  /** 원격 명령의 종료 코드. 알아내지 못했으면 COMPLETION_EXIT_UNKNOWN. */
  exitCode: number;
  /** 그 명령이 낸 오류 문장(앞부분). **분류하지 않는다** — 화면은 원문 그대로 보여 준다. */
  stderr: string;
}

/** 종료 코드를 알아내지 못했다는 뜻. **모르는 것은 실패가 아니다.** */
export const COMPLETION_EXIT_UNKNOWN = -1;

const TERMINAL_COMPLETION_QUERY_TIMEOUT_MS = 10_000;

/**
 * 백그라운드 질의(세션 패널의 도커·호스트 지표 폴링)의 예산.
 *
 * 코어가 그 레인에 주는 시간(autocomplete.BackgroundCompletionTimeout, 30초)보다 넉넉해야
 * 한다 — 여기가 먼저 끊으면 코어의 결과(성공이든 실패든)를 받을 주체가 사라진다.
 */
const TERMINAL_COMPLETION_BACKGROUND_TIMEOUT_MS = 35_000;

/**
 * 사람에게 인증을 묻는 동안 요청에 주는 예산.
 *
 * 왜 필요한가: 요청·응답 한 번짜리 작업(호스트 키 프로브 등)도 도중에 대화형 인증을 물을 수 있다.
 * 점프 호스트가 OTP 를 요구하면 코어는 사람의 답을 기다리는데, 여기 예산은 기계 시간(기본 8초)이라
 * **핸드폰을 찾는 사이에 요청이 죽었다.** 그러면 화면에는 "연결 시간 초과" 가 뜨고, 코어는 아직
 * 기다리는 중이라 인증 카드는 남고, 뒤늦게 누른 "응답 보내기" 는 아무 일도 하지 않는다(받을 요청이
 * 이미 없다).
 *
 * 코어의 대기 한도(sshconn.HandshakeApprovalTimeout, 5분)보다 **길게** 잡는다. 그래야 사람이 끝내
 * 답하지 않은 경우를 코어가 판정해서 이유가 있는 실패로 올려 보낸다 — 여기서 먼저 끊으면 그
 * 요청이 왜 죽었는지 아무도 설명하지 못한다.
 */
const INTERACTIVE_AUTH_REQUEST_TIMEOUT_MS = 6 * 60_000;

/**
 * 사람이 답한 뒤 코어에 다시 주는 예산.
 *
 * 답을 받은 코어는 아직 할 일이 남아 있다(핸드셰이크 마무리, 점프 뒤 채널 열기, 키 읽기). 기본
 * 8초는 사람이 끼지 않는 프로브를 기준으로 잡은 값이라 여기에 그대로 쓰면 빠듯하다. 그래도 상한은
 * 둔다 — 답을 받은 뒤로는 기계 시간이고, 멈춘 것을 영원히 기다릴 이유가 없다.
 */
const POST_INTERACTIVE_AUTH_REQUEST_TIMEOUT_MS = 30_000;
// AI run_command 기본 타임아웃(모델이 지정 안 하면). Go 코어가 최대 120s 로 상한을 건다.
const AI_RUN_COMMAND_DEFAULT_TIMEOUT_MS = 15_000;

// AI run_in_terminal 캡처 출력에서 ANSI/OSC 이스케이프·CR 을 제거해 모델이 읽기 좋게 만든다.
function stripTerminalNoise(text: string): string {
  // 소스에 실제 제어문자를 넣지 않도록 ESC/LF 를 char code 로 만든다.
  const ESC = String.fromCharCode(27);
  const LF = String.fromCharCode(10);
  let out = "";
  for (let idx = 0; idx < text.length; idx += 1) {
    const ch = text[idx];
    if (ch === ESC) {
      const next = text[idx + 1];
      if (next === "]") {
        // OSC: BEL(7) 또는 ESC 까지 스킵
        idx += 2;
        while (idx < text.length && text.charCodeAt(idx) !== 7 && text[idx] !== ESC) idx += 1;
      } else if (next === "[") {
        // CSI: 최종 바이트(@-~ = 64..126) 까지 스킵
        idx += 2;
        while (idx < text.length) {
          const code = text.charCodeAt(idx);
          if (code >= 64 && code <= 126) break;
          idx += 1;
        }
      } else {
        idx += 1;
      }
      continue;
    }
    const code = text.charCodeAt(idx);
    if (code === 13) {
      out += LF;
      continue;
    }
    if (code < 32 && code !== 10 && code !== 9) continue;
    out += ch;
  }
  return out.trim();
}

// AWS SSM 자동완성 프로브 대기 상한. ssh-core의 autocompleteProbeTimeout(9s,
// services/ssh-core/internal/awssession/manager.go)이 prompt 대기 + snapshot
// probe를 하나의 deadline으로 묶으므로, 여기는 그보다 길어야 한다(릴레이 여유 +1s).
// 이보다 짧으면(과거 3.5s) 코어가 정상적으로 프로브 중인데 데스크톱이 먼저
// 포기해 응답이 버려지고, 그 동안 큐에 잡힌 입력 때문에 "연결됐는데 입력이
// 안 되는" 세션처럼 보인다.
const AWS_SSM_AUTOCOMPLETE_PROBE_TIMEOUT_MS = 10_000;
const AUTOCOMPLETE_PREPARE_TIMEOUT_MS = 3_500;

interface ActivityLogInput {
  level: "info" | "warn" | "error";
  category: "session" | "audit";
  // logMessage() 결과를 스프레드하면 message 와 함께 번역 키가 실린다 —
  // 화면은 키로 현재 언어에 맞춰 다시 그린다.
  message: string;
  messageKey?: string;
  messageParams?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
}

interface SessionLifecycleState {
  awsTransport?: TerminalTab['awsTransport'];
  hostId: string;
  hostLabel: string;
  title: string;
  connectionDetails: string | null;
  connectionKind: SessionConnectionKind;
  tmux: boolean;
  connectedAt: string | null;
  disconnectedAt: string | null;
  disconnectReason: string | null;
  status: "connected" | "closed" | "error" | null;
  recordingId: string | null;
  hasReplay: boolean;
  /** 렌더러가 세어 올린 명령 수. 셸 통합이 없는 세션은 끝까지 null 이다. */
  commandCount: number | null;
}

type CoreSessionConnectPayload = ResolvedCoreConnectPayload & {
  title: string;
  hostId: string;
  hostLabel: string;
  transport?: "ssh" | "warpgate" | "aws-ssm";
  connectionKind?: Extract<
    SessionConnectionKind,
    "ssh" | "mosh" | "aws-ssm" | "warpgate"
  >;
  connectionDetails?: string | null;
  startupCommand?: string;
  tmux?: boolean;
  /** 컨테이너 셸이면 그 컨테이너 id — 탭에 남겨 렌더러 리로드를 넘겨 준다. */
  containerId?: string;
};

interface AwsServerProxyStartPayload {
  hostId: string;
  label: string;
  profileName: string;
  region: string;
  instanceId: string;
  cols: number;
  rows: number;
  env?: Record<string, string>;
  unsetEnv?: string[];
  /** 원격 셸 종류. Windows 인스턴스는 "powershell" — 서버의 ssh-core 가 셸 통합 판단에 쓴다. */
  shellKind?: string;
}

interface AwsServerProxySessionRuntime {
  socket: WebSocket;
  finalized: boolean;
  errorEmitted: boolean;
}

interface PortForwardDefinition {
  ruleId: string;
  hostId: string;
  transport: PortForwardTransport;
  backendTransport: "ssh" | "aws-ssm";
  mode: PortForwardMode;
  bindAddress: string;
  bindPort: number;
}

interface CoreManagerShutdownOptions {
  finalizePortForwardsAsStopped?: boolean;
}

interface SftpPartialCleanupRecord {
  id: string;
  jobId: string;
  hostId: string;
  path: string;
  createdAt: string;
}

interface SftpLifecycleState {
  endpointId: string;
  hostId: string;
  hostLabel: string;
  title: string;
  startedAt: string;
  connectedAt: string | null;
  endedAt: string | null;
  status: SftpLifecycleLogMetadata["status"];
  endReason: string | null;
  uploadedCount: number;
  downloadedCount: number;
  remoteCopyCount: number;
  uploadedBytes: number;
  downloadedBytes: number;
  remoteCopyBytes: number;
  mkdirCount: number;
  renameCount: number;
  chmodCount: number;
  chownCount: number;
  deleteCount: number;
  errorCount: number;
  visitedPaths: Set<string>;
  lastPath: string | null;
}

interface ContainersEndpointRuntime {
  hostId: string;
  runtime: HostContainerRuntime | null;
  runtimeCommand: string | null;
  unsupportedReason: string | null;
}

interface ContainerLifecycleState {
  lifecycleId: string;
  scopeId: string;
  hostId: string;
  hostLabel: string;
  workspaceKind: ContainerWorkspaceKind;
  transport: ContainerLifecycleTransport;
  runtime: HostContainerRuntime | null;
  startedAt: string;
  connectedAt: string | null;
  endedAt: string | null;
  status: ContainerLifecycleLogMetadata["status"];
  refreshCount: number;
  errorCount: number;
  resourceCount: number | null;
  lastError: string | null;
  endReason: string | null;
}

export type SessionTransport =
  | "ssh"
  | "mosh"
  | "aws-ssm"
  | "aws-ssm-server-proxy"
  | "warpgate"
  | "local-shell"
  | "serial";

const AWS_SSM_CONTROL_SIGNAL_BY_BYTE: ReadonlyMap<
  number,
  SessionShareControlSignal
> = new Map<number, SessionShareControlSignal>([
  [0x03, "interrupt"],
  [0x1a, "suspend"],
  [0x1c, "quit"],
]);

const packagedUnixCorePathEntries = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];
// 모듈 상수로 두면 i18n 초기화 전에 평가되므로 호출 시점에 번역한다.
const shutdownSessionDisconnectReason = () => t("core.shutdownSession");
const shutdownSftpDisconnectReason = () => t("core.shutdownSftp");
const shutdownContainersDisconnectReason = () => t("core.shutdownContainers");
// connected 직후엔 셸이 아직 프롬프트(PS1)를 안 찍었을 수 있다. 이때 startup command를
// 보내면 커널 tty(cooked, echo on)와 readline(raw)이 입력을 두 번 echo 한다.
// 그래서 "출력이 잠잠해졌고 + 꼬리가 프롬프트처럼 보일 때"에만 보낸다.
// (rc 파일 sourcing처럼 출력이 잠깐 멈추는 구간에 속으면 안 되므로 단순 디바운스로는 부족하다.)
const STARTUP_COMMAND_FLUSH_QUIET_MS = 180;
// 프롬프트를 끝내 못 알아봐도(특이한 PS1 등) 이 시간이 지나면 보낸다.
// 이 시점이면 보통 프롬프트가 떠 있어 echo는 한 번만 난다.
const STARTUP_COMMAND_FLUSH_MAX_WAIT_MS = 2500;
// 프롬프트 판별을 위해 들여다보는 최근 출력 길이(바이트가 아니라 문자 기준).
const STARTUP_COMMAND_TAIL_MAX_LENGTH = 256;

interface StartupCommandFlushState {
  // 프롬프트 판별을 위해 모아 둔 최근 출력 꼬리(제어문자 포함, 길이 제한).
  tail: string;
  // 출력이 멈추면 발사되는 디바운스 타이머.
  quietTimer: ReturnType<typeof setTimeout> | null;
  // 프롬프트를 못 알아봐도 결국 보내기 위한 상한 타이머.
  maxWaitTimer: ReturnType<typeof setTimeout>;
}

// 출력 꼬리가 대화형 셸 프롬프트로 끝나는지 추정한다(완벽할 수는 없고 보수적으로 본다).
function looksLikeShellPrompt(tail: string): boolean {
  const stripped = tail
    // OSC(창 제목 설정 등) 제거: ESC ] ... (BEL | ESC \\)
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
    // CSI(색상 등) 제거: ESC [ ... final
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // 남은 단독 ESC 시퀀스 제거
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/[ \t\r]+$/g, "");
  // 흔한 프롬프트 종결자: $ # % > 그리고 oh-my-zsh/starship/powerline의 ❯ ➜
  return /[$#%>\u276f\u279c]$/.test(stripped);
}

type PathDelimiter = ":" | ";";

function getPathDelimiterForPlatform(platform: NodeJS.Platform): PathDelimiter {
  return platform === "win32" ? path.win32.delimiter : path.posix.delimiter;
}

function splitPathEntries(
  rawPath: string | undefined,
  delimiter: PathDelimiter = path.delimiter,
): string[] {
  return (rawPath ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function mergeUniquePathEntries(
  preferredEntries: string[],
  rawPath: string | undefined,
  options?: {
    delimiter?: PathDelimiter;
    caseInsensitive?: boolean;
  },
): string {
  const delimiter: PathDelimiter = options?.delimiter ?? path.delimiter;
  const caseInsensitive = options?.caseInsensitive ?? false;
  const entries: string[] = [];
  const seen = new Set<string>();

  const appendUnique = (entry: string) => {
    const normalized = entry.trim();
    const seenKey = caseInsensitive ? normalized.toLowerCase() : normalized;
    if (!normalized || seen.has(seenKey)) {
      return;
    }
    seen.add(seenKey);
    entries.push(normalized);
  };

  preferredEntries.forEach(appendUnique);
  splitPathEntries(rawPath, delimiter).forEach(appendUnique);
  return entries.join(delimiter);
}

function resolveAwsSsmControlSignal(
  payload: Uint8Array,
): SessionShareControlSignal | null {
  if (payload.length !== 1) {
    return null;
  }
  return AWS_SSM_CONTROL_SIGNAL_BY_BYTE.get(payload[0]) ?? null;
}

function lookupEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  options?: { caseInsensitive?: boolean },
): string | undefined {
  if (!options?.caseInsensitive) {
    return env[key];
  }

  const target = key.toLowerCase();
  for (const [candidate, value] of Object.entries(env)) {
    if (candidate.toLowerCase() === target) {
      return value;
    }
  }
  return undefined;
}

function resolveExistingEnvKey(
  env: NodeJS.ProcessEnv,
  key: string,
  options?: { caseInsensitive?: boolean },
): string | null {
  if (!options?.caseInsensitive) {
    return Object.prototype.hasOwnProperty.call(env, key) ? key : null;
  }

  const target = key.toLowerCase();
  for (const candidate of Object.keys(env)) {
    if (candidate.toLowerCase() === target) {
      return candidate;
    }
  }
  return null;
}

function buildPackagedWindowsCorePathEntries(env: NodeJS.ProcessEnv): {
  pathEntries: string[];
  cmdExecutablePath: string | null;
  windowsRoot: string | null;
} {
  const systemRoot =
    lookupEnvValue(env, "SystemRoot", { caseInsensitive: true }) ??
    lookupEnvValue(env, "windir", { caseInsensitive: true }) ??
    "C:\\Windows";
  const win32 = path.win32;
  const windowsRoot = systemRoot.trim() || "C:\\Windows";
  const cmdExecutablePath = win32.join(windowsRoot, "System32", "cmd.exe");
  const powerShell7PathEntries = buildWindowsPowerShell7PathEntries(env, win32);

  return {
    pathEntries: [
      win32.join(windowsRoot, "System32"),
      windowsRoot,
      win32.join(windowsRoot, "System32", "Wbem"),
      ...powerShell7PathEntries,
      win32.join(windowsRoot, "System32", "WindowsPowerShell", "v1.0"),
    ],
    cmdExecutablePath,
    windowsRoot,
  };
}

function buildWindowsPowerShell7PathEntries(
  env: NodeJS.ProcessEnv,
  win32: typeof path.win32,
): string[] {
  const roots = [
    lookupEnvValue(env, "ProgramFiles", { caseInsensitive: true }),
    lookupEnvValue(env, "ProgramW6432", { caseInsensitive: true }),
    lookupEnvValue(env, "ProgramFiles(x86)", { caseInsensitive: true }),
    "C:\\Program Files",
    "C:\\Program Files (x86)",
  ];
  const entries: string[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    const normalizedRoot = root?.trim();
    if (!normalizedRoot) {
      continue;
    }
    const candidate = win32.join(normalizedRoot, "PowerShell", "7");
    const seenKey = candidate.toLowerCase();
    if (seen.has(seenKey)) {
      continue;
    }
    seen.add(seenKey);
    entries.push(candidate);
  }

  return entries;
}

function assignEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
  options?: { caseInsensitive?: boolean; fallbackKey?: string },
): void {
  const existingKey =
    resolveExistingEnvKey(env, key, {
      caseInsensitive: options?.caseInsensitive,
    }) ??
    options?.fallbackKey ??
    key;
  env[existingKey] = value;

  if (options?.caseInsensitive) {
    const target = existingKey.toLowerCase();
    for (const candidate of Object.keys(env)) {
      if (candidate !== existingKey && candidate.toLowerCase() === target) {
        delete env[candidate];
      }
    }
  }
}

/**
 * 앱 데이터 밑의 tailnet 상태 경로. Electron app 이 없는 환경(단위 테스트)에서는 조용히
 * 비운다 — 값이 없으면 코어가 tailnet 명령만 거절하고 나머지는 그대로 동작한다.
 */
function resolveTailnetStateDir(): string | null {
  try {
    return path.join(app.getPath("userData"), "tailnet");
  } catch {
    return null;
  }
}

export function buildCoreChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: {
    platform?: NodeJS.Platform;
    isPackaged?: boolean;
    /**
     * tailnet 노드 상태를 둘 위치. 기본은 앱 데이터 디렉터리이고, 테스트는 Electron app
     * 객체 없이 이 함수를 부르므로 주입할 수 있게 열어 둔다.
     */
    tailnetStateDir?: string;
  },
): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform;
  const isPackaged = options?.isPackaged ?? app.isPackaged;
  const env = { ...baseEnv };

  // 주지 않으면 tsnet 이 os.UserConfigDir() 밑에 앱과 무관한 경로를 만들어, 사용자가 찾을
  // 수도 등록 해제로 지울 수도 없게 된다. 노드키가 들어가므로 기기 로컬 전용이고 동기화
  // 대상이 아니다. 개발/패키징 모두 필요하므로 아래 패키징 분기보다 앞에 둔다.
  if (!env.DOLGATE_TAILNET_STATE_DIR) {
    const tailnetStateDir = options?.tailnetStateDir ?? resolveTailnetStateDir();
    if (tailnetStateDir) {
      env.DOLGATE_TAILNET_STATE_DIR = tailnetStateDir;
    }
  }

  if (!isPackaged) {
    return env;
  }

  if (platform === "win32") {
    const { pathEntries, cmdExecutablePath, windowsRoot } =
      buildPackagedWindowsCorePathEntries(env);
    const delimiter = getPathDelimiterForPlatform(platform);
    const currentPathValue = lookupEnvValue(env, "PATH", {
      caseInsensitive: true,
    });
    assignEnvValue(
      env,
      "PATH",
      mergeUniquePathEntries(pathEntries, currentPathValue, {
        delimiter,
        caseInsensitive: true,
      }),
      {
        caseInsensitive: true,
        fallbackKey: "Path",
      },
    );
    if (windowsRoot) {
      assignEnvValue(
        env,
        "SystemRoot",
        lookupEnvValue(env, "SystemRoot", { caseInsensitive: true }) ??
          windowsRoot,
        {
          caseInsensitive: true,
          fallbackKey: "SystemRoot",
        },
      );
      assignEnvValue(
        env,
        "windir",
        lookupEnvValue(env, "windir", { caseInsensitive: true }) ?? windowsRoot,
        {
          caseInsensitive: true,
          fallbackKey: "windir",
        },
      );
    }
    if (
      !lookupEnvValue(env, "COMSPEC", { caseInsensitive: true }) &&
      cmdExecutablePath
    ) {
      assignEnvValue(env, "COMSPEC", cmdExecutablePath, {
        caseInsensitive: true,
        fallbackKey: "ComSpec",
      });
    }
    return env;
  }

  env.PATH = mergeUniquePathEntries(packagedUnixCorePathEntries, env.PATH, {
    delimiter: getPathDelimiterForPlatform(platform),
  });
  return env;
}

function resolveRepoRoot(): string {
  return resolveDesktopRepoRoot({
    appPath: app.getAppPath(),
    currentDir: __dirname,
  });
}

function resolveBundledCorePath(): string {
  const binaryName = process.platform === "win32" ? "ssh-core.exe" : "ssh-core";
  return path.join(process.resourcesPath, "bin", binaryName);
}

function resolveDevCoreBinaryPath(): string {
  const binaryName = process.platform === "win32" ? "ssh-core.exe" : "ssh-core";
  const repoRoot = resolveRepoRoot();
  return path.join(
    repoRoot,
    "apps",
    "desktop",
    "release",
    "resources",
    process.platform,
    "x64",
    "bin",
    binaryName,
  );
}

function resolveCoreLaunchConfig(): {
  command: string;
  args: string[];
  cwd: string;
} {
  if (app.isPackaged) {
    const bundledCorePath = resolveBundledCorePath();
    if (!existsSync(bundledCorePath)) {
      throw new Error(`Bundled ssh-core binary not found: ${bundledCorePath}`);
    }
    return {
      command: bundledCorePath,
      args: [],
      cwd: path.dirname(bundledCorePath),
    };
  }

  const repoRoot = resolveRepoRoot();
  const serviceDir = path.join(repoRoot, "services", "ssh-core");
  if (!existsSync(serviceDir)) {
    throw new Error(`SSH core directory not found: ${serviceDir}`);
  }

  if (process.platform === "win32") {
    const devCoreBinaryPath = resolveDevCoreBinaryPath();
    if (!existsSync(devCoreBinaryPath)) {
      throw new Error(
        `Local ssh-core dev binary not found: ${devCoreBinaryPath}`,
      );
    }
    return {
      command: devCoreBinaryPath,
      args: [],
      cwd: path.dirname(devCoreBinaryPath),
    };
  }

  return {
    command: "go",
    args: ["run", "./cmd/ssh-core"],
    cwd: serviceDir,
  };
}

interface PendingResponse<TPayload> {
  resolve: (payload: TPayload) => void;
  reject: (error: Error) => void;
  expectedTypes: Set<CoreEventType>;
  timeout: NodeJS.Timeout;
  /** 남은 예산을 다시 잡는다. 사람을 기다리는 구간에 쓴다(rearmForInteractiveAuth 참고). */
  rearm: (timeoutMs: number) => void;
  /**
   * 같은 requestId 로 여러 번 오는 진행 이벤트를 흘려보낸다. 설정 없으면 첫 매칭 이벤트에
   * 곧바로 resolve 하는 기존 동작 그대로다.
   */
  onProgress?: (payload: Record<string, unknown>) => void;
  /** 진행 이벤트 중 어느 것이 마지막인지. 설정 없으면 첫 이벤트가 곧 마지막이다. */
  isTerminal?: (payload: Record<string, unknown>) => boolean;
}

interface PendingAwsAutocompleteResponse {
  sessionId: string;
  resolve: () => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

interface PendingSessionReadyWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  suppressFailureEvent: boolean;
  settled: boolean;
}

function toTailnetPeers(value: unknown): TailnetPeer[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const peers = value
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    .map((entry) => ({
      hostName: optionalText(entry.hostName),
      dnsName: optionalText(entry.dnsName),
      ips: Array.isArray(entry.ips)
        ? entry.ips.filter((ip): ip is string => typeof ip === "string")
        : undefined,
      direct: entry.direct === true,
      relay: optionalText(entry.relay),
      routes: Array.isArray(entry.routes)
        ? entry.routes.filter((route): route is string => typeof route === "string")
        : undefined,
      rxBytes: typeof entry.rxBytes === "number" ? entry.rxBytes : undefined,
      txBytes: typeof entry.txBytes === "number" ? entry.txBytes : undefined,
    }));
  return peers.length > 0 ? peers : undefined;
}

/**
 * 코어가 끝을 알리며 붙인 오류를 화면 문장으로 옮긴다.
 *
 * 서버가 준 이유(`invalid key: …`)는 원문 그대로 둔다. 서버가 아무 답도 하지 않은 경우만 우리가 만든 문장이라
 * 여기서 번역한다(Go 의 tailnet.ErrAuthKeyUnanswered).
 */
function toTailnetErrorMessage(error: unknown): string | undefined {
  const message = optionalText(error);
  return message?.includes("did not answer the auth key check")
    ? t("tailnetIpc.authKeyUnanswered")
    : message;
}

function toTailnetStatus(payload: Record<string, unknown>): TailnetStatus {
  const state = String(payload.state ?? "starting");
  return {
    id: String(payload.id ?? ""),
    // 모르는 상태는 "시작 중"으로 본다. 코어에 새 상태가 생겼을 때 "정지"로 표시해
    // 사용자를 오도하는 것보다 낫다.
    state: (
      ["stopped", "needsAuth", "needsApproval", "starting", "running"] as const
    ).includes(state as TailnetState)
      ? (state as TailnetState)
      : "starting",
    loginName: optionalText(payload.loginName),
    tailnetName: optionalText(payload.tailnetName),
    nodeName: optionalText(payload.nodeName),
    nodeIp: optionalText(payload.nodeIp),
    // 판정은 코어가 한다. 여기서 다시 조합하지 않고 그 결과만 옮긴다.
    ready: payload.ready === true,
    // 등록·로그인이 끝났는지(ready 와 다른 질문이다), 그리고 동기화가 끊긴 채로 코어가 진행하기로
    // 했는지. 둘 다 코어의 판정이고 화면·관문은 결과만 읽는다.
    authorized: payload.authorized === true,
    identityInvalid: payload.identityInvalid === true,
    degraded: payload.degraded === true,
    online: payload.online === true,
    expired: payload.expired === true,
    // 백엔드가 스스로 보고하는 문제들. state 가 정상인데 통신이 안 될 때의 유일한 단서다.
    health: Array.isArray(payload.health)
      ? payload.health.filter((entry): entry is string => typeof entry === "string")
      : undefined,
    backendState: optionalText(payload.backendState),
    keyExpiry: optionalText(payload.keyExpiry),
    cancelled: payload.cancelled === true,
    // 진행 중인지도 코어가 판단한다. 화면이 상태로 추측하면 거짓 진행을 그린다.
    attempting: payload.attempting === true,
    // 링크를 받으려고 코어가 노드를 다시 세운 횟수와 거절 여부. 이것이 없으면 재시작이 화면에서
    // 보이지 않는다 — 재시작 전후의 상태가 완전히 같기 때문이다.
    restarts: typeof payload.restarts === "number" ? payload.restarts : undefined,
    restartRefused: payload.restartRefused === true,
    reRegistrations:
      typeof payload.reRegistrations === "number"
        ? payload.reRegistrations
        : undefined,
    // 로그인이 거부된 이유. 이것이 있으면 기다려서 풀리는 상태가 아니다.
    loginError: optionalText(payload.loginError),
    usesAuthKey: payload.usesAuthKey === true,
    backendError: optionalText(payload.backendError),
    peers: toTailnetPeers(payload.peers),
    authUrl:
      typeof payload.authUrl === "string" && payload.authUrl.length > 0
        ? payload.authUrl
        : undefined,
    error: toTailnetErrorMessage(payload.error),
  };
}

/** 빈 문자열은 "없음"이다 — 화면에 빈 줄을 만들지 않는다. */
function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isTransferEvent(type: CoreEventType): boolean {
  return (
    type === "sftpTransferProgress" ||
    type === "sftpTransferCompleted" ||
    type === "sftpTransferFailed" ||
    type === "sftpTransferCancelled"
  );
}

function toDirectoryListing(
  payload: Record<string, unknown>,
): DirectoryListing {
  return {
    path: String(payload.path ?? "/"),
    entries: Array.isArray(payload.entries)
      ? payload.entries.map((entry) => {
          const candidate = entry as Record<string, unknown>;
          return {
            name: String(candidate.name ?? ""),
            path: String(candidate.path ?? ""),
            isDirectory: Boolean(candidate.isDirectory),
            size: Number(candidate.size ?? 0),
            mtime: String(candidate.mtime ?? new Date(0).toISOString()),
            kind:
              candidate.kind === "folder" ||
              candidate.kind === "file" ||
              candidate.kind === "symlink" ||
              candidate.kind === "unknown"
                ? candidate.kind
                : "unknown",
            permissions: candidate.permissions
              ? String(candidate.permissions)
              : undefined,
            uid: typeof candidate.uid === "number" ? candidate.uid : undefined,
            gid: typeof candidate.gid === "number" ? candidate.gid : undefined,
            owner:
              typeof candidate.owner === "string" && candidate.owner
                ? candidate.owner
                : undefined,
            group:
              typeof candidate.group === "string" && candidate.group
                ? candidate.group
                : undefined,
          } satisfies FileEntry;
        })
      : [],
  };
}

function toSftpPrincipals(payload: Record<string, unknown>): SftpPrincipal[] {
  const principals = Array.isArray(payload.principals)
    ? payload.principals
    : [];
  return principals
    .map((principal) => {
      const candidate = principal as Record<string, unknown>;
      const kind = candidate.kind === "group" ? "group" : "user";
      const id = Number(candidate.id);
      return {
        kind,
        name: String(candidate.name ?? ""),
        id,
        displayName:
          typeof candidate.displayName === "string" && candidate.displayName
            ? candidate.displayName
            : undefined,
      } satisfies SftpPrincipal;
    })
    .filter((principal) => principal.name && Number.isFinite(principal.id));
}

function toSftpFileRead(payload: Record<string, unknown>): SftpReadFileResult {
  return {
    path: String(payload.path ?? ""),
    content: typeof payload.content === "string" ? payload.content : "",
    size: Number(payload.size ?? 0),
    mtime: typeof payload.mtime === "string" ? payload.mtime : "",
    mode: Number(payload.mode ?? 0),
  };
}

function normalizeSftpSudoStatus(value: string): SftpEndpointSummary["sudoStatus"] {
  return value === "probing" ||
    value === "root" ||
    value === "passwordless" ||
    value === "passwordRequired" ||
    value === "unavailable"
    ? value
    : "unknown";
}

function toTransferJobEvent(
  existing: TransferJob | undefined,
  event: CoreEvent<Record<string, unknown>>,
): TransferJobEvent {
  const payload = event.payload;
  const now = new Date().toISOString();
  const terminalStatus =
    event.type === "sftpTransferCompleted"
      ? "completed"
      : event.type === "sftpTransferFailed"
        ? "failed"
        : event.type === "sftpTransferCancelled"
          ? "cancelled"
          : null;
  const payloadStatus =
    payload.status === "paused" || payload.status === "running"
      ? payload.status
      : undefined;
  const nextStatus =
    terminalStatus ??
    (existing?.status === "cancelling" ? "cancelling" : payloadStatus ?? "running");
  const payloadMessage =
    typeof payload.message === "string" ? payload.message : undefined;
  const detailMessage =
    typeof payload.detailMessage === "string"
      ? payload.detailMessage
      : payloadMessage;
  const errorCode = normalizeTransferErrorCode(payload.errorCode);
  const errorOperation =
    typeof payload.errorOperation === "string"
      ? payload.errorOperation
      : undefined;
  const errorPath =
    typeof payload.errorPath === "string" ? payload.errorPath : undefined;
  const errorItemName =
    typeof payload.errorItemName === "string"
      ? payload.errorItemName
      : undefined;
  const failedItems = Array.isArray(payload.failedItems)
    ? payload.failedItems
        .map((item) => normalizeTransferFailedItem(item))
        .filter((item): item is TransferFailedItem => Boolean(item))
    : existing?.failedItems;

  return {
    job: {
      id: event.jobId ?? existing?.id ?? "",
      sourceLabel: existing?.sourceLabel ?? "Unknown",
      targetLabel: existing?.targetLabel ?? "Unknown",
      itemCount: existing?.itemCount ?? 0,
      bytesTotal: Number(payload.bytesTotal ?? existing?.bytesTotal ?? 0),
      bytesCompleted: Number(
        payload.bytesCompleted ?? existing?.bytesCompleted ?? 0,
      ),
      speedBytesPerSecond:
        typeof payload.speedBytesPerSecond === "number"
          ? payload.speedBytesPerSecond
          : existing?.speedBytesPerSecond,
      etaSeconds:
        typeof payload.etaSeconds === "number"
          ? payload.etaSeconds
          : existing?.etaSeconds,
      status: nextStatus,
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
      activeItemName: payload.activeItemName
        ? String(payload.activeItemName)
        : existing?.activeItemName,
      errorMessage:
        event.type === "sftpTransferFailed"
          ? getTransferFailureSummary({
              errorCode,
              errorOperation,
              fallbackMessage: payloadMessage ?? existing?.errorMessage,
            })
          : payloadMessage
            ? payloadMessage
            : existing?.errorMessage,
      errorCode: errorCode ?? existing?.errorCode,
      errorOperation: errorOperation ?? existing?.errorOperation,
      errorPath: errorPath ?? existing?.errorPath,
      errorItemName: errorItemName ?? existing?.errorItemName,
      detailMessage: detailMessage ?? existing?.detailMessage,
      completedItemCount:
        typeof payload.completedItemCount === "number"
          ? payload.completedItemCount
          : existing?.completedItemCount,
      failedItemCount:
        typeof payload.failedItemCount === "number"
          ? payload.failedItemCount
          : existing?.failedItemCount,
      failedItems,
      request: existing?.request,
    },
  };
}

function normalizeTransferFailedItem(value: unknown): TransferFailedItem | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  const item = record.item;
  if (!item || typeof item !== "object") {
    return null;
  }
  const itemRecord = item as Record<string, unknown>;
  if (typeof itemRecord.name !== "string" || typeof itemRecord.path !== "string") {
    return null;
  }
  return {
    item: {
      name: itemRecord.name,
      path: itemRecord.path,
      isDirectory: Boolean(itemRecord.isDirectory),
      size: typeof itemRecord.size === "number" ? itemRecord.size : 0,
    },
    errorMessage:
      typeof record.errorMessage === "string"
        ? record.errorMessage
        : t("core.transferFailed"),
    errorCode: normalizeTransferErrorCode(record.errorCode),
    errorOperation:
      typeof record.errorOperation === "string"
        ? record.errorOperation
        : undefined,
    errorPath:
      typeof record.errorPath === "string" ? record.errorPath : undefined,
  };
}

function normalizeTransferErrorCode(
  value: unknown,
): TransferJob["errorCode"] | undefined {
  switch (value) {
    case "permission_denied":
    case "not_found":
    case "operation_unsupported":
    case "connection_lost":
    case "unknown":
      return value;
    default:
      return undefined;
  }
}

function getTransferFailureSummary(input: {
  errorCode?: TransferJob["errorCode"];
  errorOperation?: string;
  fallbackMessage?: string | null;
}): string {
  if (input.errorCode === "permission_denied") {
    if (input.errorOperation?.startsWith("source")) {
      return t("core.noReadPermission");
    }
    if (
      input.errorOperation?.includes("remove") ||
      input.errorOperation?.includes("overwrite")
    ) {
      return t("core.noOverwritePermission");
    }
    if (input.errorOperation?.startsWith("target")) {
      return t("core.noWritePermission");
    }
    return t("core.noTransferPermission");
  }
  if (input.errorCode === "connection_lost") {
    return t("core.transferConnectionLost");
  }

  return input.fallbackMessage ?? t("core.transferFailed");
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/**
 * 코어가 오류에 실은 점프 깊이(대상에서 거꾸로 센 홉 수 — 그 점프 홉에서 실패했다). 없으면 0.
 * 응답을 기다리던 요청(SFTP 접속 등)이 받는 Error 에 붙여 둔다 — 문구를 뜯지 않고 어느 홉인지 안다.
 */
export function jumpDepthOfCoreError(error: unknown): number {
  const depth = (error as { jumpDepth?: unknown } | null)?.jumpDepth;
  return typeof depth === "number" && Number.isInteger(depth) && depth > 0 ? depth : 0;
}

function withJumpDepth(error: Error, jumpDepth: unknown): Error {
  if (typeof jumpDepth === "number" && Number.isInteger(jumpDepth) && jumpDepth > 0) {
    Object.assign(error, { jumpDepth });
  }
  return error;
}

/**
 * 코어가 오류에 실은 원인 코드. errorCode 는 SFTP 파일 작업(목록 등)의 원인(전송의 errorCode 와 같은 값: not_found,
 * permission_denied …), failure 는 네트워크 원인(refused, timeout, reset …)이다. 없으면 undefined —
 * MCP 가 경로가 섞인 문구를 뒤지지 않고 원인을 안다.
 */
export function coreErrorCodesOf(error: unknown): { errorCode?: string; failure?: string } {
  const value = error as { coreErrorCode?: unknown; coreFailure?: unknown } | null;
  return {
    errorCode: typeof value?.coreErrorCode === "string" ? value.coreErrorCode : undefined,
    failure: typeof value?.coreFailure === "string" ? value.coreFailure : undefined,
  };
}

/** 코어의 답이 제때 오지 않아 기다리기를 그만둔 것. 코어는 아직 그 일을 하는 중일 수 있다. */
class CoreResponseTimeoutError extends Error {
  constructor(requestType: string) {
    super(`Timed out waiting for SSH core response: ${requestType}`);
    this.name = "CoreResponseTimeoutError";
  }
}

export function withCoreErrorCodes(error: Error, payload: Record<string, unknown>): Error {
  if (typeof payload.errorCode === "string" && payload.errorCode) {
    Object.assign(error, { coreErrorCode: payload.errorCode });
  }
  if (typeof payload.failure === "string" && payload.failure) {
    Object.assign(error, { coreFailure: payload.failure });
  }
  return error;
}

/** MCP 전송이 실패했을 때 코어가 준 그대로의 원인(화면용 요약·번역 전). */
export interface CoreTransferFailure {
  /** 코어 코드 그대로다. 화면의 TransferJob.errorCode 는 아는 다섯 개만 남기지만 이것은 새 코드(no_space 등)도 갖는다. */
  code?: string;
  /** source_* 는 보내는 쪽, target_* 는 받는 쪽 단계다. */
  operation?: string;
  path?: string;
  /** 원문(번역 전). */
  message?: string;
}

function toCoreTransferFailure(payload: Record<string, unknown>): CoreTransferFailure {
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const first = Array.isArray(payload.failedItems)
    ? (payload.failedItems[0] as Record<string, unknown> | undefined)
    : undefined;
  return {
    code: text(payload.errorCode) ?? text(first?.errorCode),
    operation: text(payload.errorOperation) ?? text(first?.errorOperation),
    path: text(payload.errorPath) ?? text(first?.errorPath),
    message: text(payload.detailMessage) ?? text(first?.errorMessage) ?? text(payload.message),
  };
}

/**
 * run_command(AI 조회 도구·MCP)의 결과. stdout/stderr 는 코어가 스트림마다 담는 앞부분(SSH 256KiB, 로컬 64KiB)이다.
 *
 * *Truncated·*Tail·*Bytes 는 새 코어가 **그 스트림이 상한을 넘었을 때만** 싣는다. *Tail 은 그 스트림의 마지막
 * 부분(SSH 64KiB) — 가리기 전 원문이라 그대로 내보내면 안 된다. *Bytes 는 그 스트림의 실제 전체 바이트 수다. 옛
 * 코어와 끝부분을 담지 않는 경로(로컬 셸)는 싣지 않는다 — 그때는 truncated 만 있다.
 */
/** MCP 가 부탁한 연결이 붙었다·끊겼다·실패했다(CoreManager.mcpSessionListeners). */
export interface McpSessionEvent {
  type: "connected" | "closed" | "error";
  requestId: string;
  sessionId: string;
  message?: string;
  /** 오류의 네트워크 원인 코드(코어가 errno 로 판정 — refused, timeout …). */
  failure?: string;
  /** 오류가 몇 번째 점프 호스트에서 났는지(1부터). 대상이면 없다. */
  jumpDepth?: number;
}

export interface CoreRunCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** 어느 한 스트림이라도 코어 상한에서 잘렸다(예전부터의 값). */
  truncated: boolean;
  stdoutTruncated?: boolean;
  stdoutTail?: string;
  stdoutBytes?: number;
  stderrTruncated?: boolean;
  stderrTail?: string;
  stderrBytes?: number;
}

function isCoreByteCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 로컬 터미널 접속 줄에는 그 컴퓨터의 호스트명을 싣는다 — 로컬 터미널은 어느 기기에서나 같은 호스트(local-terminal)라, 개인
 * 기록 동기화로 여러 기기의 줄이 합쳐지면 이것으로 가른다("Local Terminal (호스트명)").
 */
function withLocalTerminalHostname(record: ActivityLogRecord): ActivityLogRecord {
  const metadata = record.metadata as Record<string, unknown> | null;
  if (record.kind !== "session-lifecycle" || metadata?.hostId !== "local-terminal" || metadata.localHostname) {
    return record;
  }
  return { ...record, metadata: { ...metadata, localHostname: localDeviceName() } };
}

export class CoreManager {
  constructor(
    private readonly appendLog?: (entry: ActivityLogInput) => void,
    private readonly upsertLogRecord?: (record: ActivityLogRecord) => void,
    private readonly buildChildEnv: () => Promise<NodeJS.ProcessEnv> = async () =>
      buildCoreChildEnv(process.env),
  ) {}

  // Go SSH 코어는 앱 전체에서 하나만 띄우고, 여러 SSH/SFTP 작업을 그 안에서 관리한다.
  private process: ChildProcessWithoutNullStreams | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private isShuttingDown = false;
  private readonly windows = new Set<BrowserWindow>();
  private readonly windowsByWebContentsId = new Map<number, BrowserWindow>();
  private readonly sessionOwnerStorage = new AsyncLocalStorage<number>();
  private readonly sessionOwnerById = new Map<string, number>();
  /**
   * 임시 컨테이너 터널의 주인. **회수를 렌더러에 맡기지 않는다** — 탭 닫기만 처리하면 창을
   * 닫거나 렌더러가 죽었을 때 터널이 남는다(세션·SFTP·컨테이너 구독이 이미 소유자 방식인 이유).
   *
   * 주인은 둘이다: 창(그 창이 닫히면 회수)과 세션(그 세션이 끝나면 회수). 세션은 없을 수 있다 —
   * 호스트 컨테이너 화면에서 연 터널은 창에만 매인다.
   */
  private readonly containerTunnelOwners = new Map<
    string,
    { ownerWebContentsId: number | null; sessionId: string | null }
  >();
  private readonly tabs = new Map<string, TerminalTab>();
  /** 이미 열어 준 tailnet 인증 링크. 연결을 여러 번 시도하면 같은 URL 이 반복해서 온다. */
  private readonly openedTailnetAuthUrls = new Set<string>();
  /**
   * 코어가 뜰 때 밀어 넣을 tailnet 설정을 가져오는 함수.
   *
   * 코어는 설정을 알아야 노드를 만들 수 있는데, 연결 경로는 tailnetId 만 들고 온다. 이것이
   * 없으면 설정 화면에서 미리 연결 테스트를 한 tailnet 만 쓸 수 있고 앱을 다시 켜면 그것도
   * 잊는다 — 호스트 연결이 "is not configured" 로 실패한다.
   *
   * 콜백으로 받는 이유: CoreManager 는 데이터베이스를 모르고, 코어는 이 프로세스보다 짧게
   * 살면서 다시 뜰 수 있다(크래시·재시작). 그때마다 최신 설정을 다시 읽어야 한다.
   */
  private tailnetConfigProvider: (() => TailnetConfig[]) | null = null;
  private readonly sftpEndpoints = new Map<string, SftpEndpointSummary>();
  /**
   * 서버가 알려 준 SFTP 홈. 알려 주지 않은 끝점은 없다 — 화면은 그때도 "/" 에서 시작하지만(요약의 path),
   * 그 "/" 를 홈이라고 말하지는 않는다(MCP 의 sftpHome). 홈이 진짜 "/" 인 서버와 구분해야 한다.
   */
  private readonly sftpHomes = new Map<string, string>();
  private readonly sftpEndpointOwnerById = new Map<string, number>();
  private readonly sftpLifecycleByEndpointId = new Map<
    string,
    SftpLifecycleState
  >();
  private readonly sftpPartialCleanupRecords = new Map<
    string,
    SftpPartialCleanupRecord
  >();
  private sftpPartialCleanupLoaded = false;
  private readonly containerEndpoints = new Map<
    string,
    ContainersEndpointRuntime
  >();
  private readonly containerSubscriberIdsByEndpoint = new Map<
    string,
    Set<number>
  >();
  private readonly pendingContainerInteractiveEventByEndpoint = new Map<
    string,
    CoreEvent<Record<string, unknown>>
  >();
  private readonly containerLifecycleByScopeId = new Map<
    string,
    ContainerLifecycleState
  >();
  private readonly containerNamesByEndpointId = new Map<
    string,
    Map<string, string>
  >();
  private readonly transferJobs = new Map<string, TransferJob>();
  private readonly transferOwnerById = new Map<string, number>();
  private readonly portForwardDefinitions = new Map<
    string,
    PortForwardDefinition
  >();
  private readonly portForwardRuntimes = new Map<
    string,
    PortForwardRuntimeRecord
  >();
  /**
   * 앱이 닫는 연결의 까닭(팀에서 빠짐 등) — 세션·SFTP·컨테이너 끝점·포워딩 규칙 id 마다. 닫힘 이벤트에
   * `closedNotice` 로 실어 화면이 그 자리에 보이게 하고, 기록의 끊긴 까닭으로도 쓴다.
   */
  private readonly closeNotices = new Map<string, string>();
  /**
   * 붙는 중인 SFTP·컨테이너 끝점 — 코어가 '붙었다'고 답하기 전이라 위의 끝점 표에 아직 없다. 팀에서 빠지면 이것도 끊어야
   * 한다(`closeHostConnections`). 끊었으면 notice 에 까닭을 둔다 — 붙는 요청은 그 까닭으로 끝나고, 늦게 '붙었다'가 와도
   * 적지 않고 끊는다.
   */
  private readonly connectingEndpoints = new Map<
    string,
    { kind: "sftp" | "containers"; hostId: string; notice: string | null }
  >();
  /**
   * 그 호스트가 아직 볼트에 있는지(메인이 단다). 다이얼 직전에 묻는다 — IPC 는 처음에 호스트를 찾고 시작하지만, AWS·키체인을
   * 기다리는 사이 팀에서 빠지면 그 연결은 아직 어디에도 적히지 않아 닫기가 닿지 않는다. 모든 연결이 지나는 마지막 자리다.
   */
  private hostPresent: ((hostId: string) => boolean) | null = null;
  /** 팀에서 빠져 닫은 호스트의 까닭 — 그 뒤 다이얼을 막을 때 같은 문구로 말한다. */
  private readonly goneHostNotices = new Map<string, string>();
  /** 끝점(포트포워딩 규칙 등)이 지금 사람의 답을 기다리는 물음. 그 끝점의 다음 이벤트가 오면 지운다. */
  private readonly endpointPrompts = new Map<string, "keyboard_interactive" | "host_key">();
  private readonly pendingResponses = new Map<
    string,
    PendingResponse<Record<string, unknown>>
  >();
  private readonly desiredResizeBySession = new Map<
    string,
    { cols: number; rows: number }
  >();
  private readonly sentResizeBySession = new Map<
    string,
    { cols: number; rows: number }
  >();
  private readonly awsServerProxySessions = new Map<
    string,
    AwsServerProxySessionRuntime
  >();
  private readonly pendingAwsAutocompleteResponses = new Map<
    string,
    PendingAwsAutocompleteResponse
  >();
  private readonly pendingSessionReadyWaiters = new Map<
    string,
    PendingSessionReadyWaiter
  >();
  private readonly suppressedSessionCloseEvents = new Set<string>();
  private readonly suppressedSessionCloseEventTimers = new Map<
    string,
    NodeJS.Timeout
  >();
  private readonly sessionTransportById = new Map<string, SessionTransport>();
  // tmux control mode 로 연결한 control 세션 id 집합. control 세션은 transport 가 "ssh"
  // 라 일반 SSH 와 구분이 안 되므로 connect 시점(payload.tmux)에 기록한다. 세션 녹화
  // 제외 판정(isTmuxSession)에 쓴다(pane 가상 세션은 "tmux:" 프리픽스로 따로 판정).
  private readonly tmuxControlSessionIds = new Set<string>();
  private readonly pendingStartupCommandsBySessionId = new Map<string, string>();
  // connected 후 프롬프트가 떴다고 판단되면 startup command를 flush 하기 위한 상태.
  private readonly startupCommandFlushStateBySessionId = new Map<
    string,
    StartupCommandFlushState
  >();
  private readonly sessionLifecycleById = new Map<
    string,
    SessionLifecycleState
  >();
  private onTerminalEvent?: (
    event: CoreEvent<Record<string, unknown>>,
  ) => void | Promise<void>;
  private onTerminalStream?: (
    sessionId: string,
    chunk: Uint8Array,
  ) => void | Promise<void>;
  // AI run_in_terminal 출력 캡처(sessionId당 1개). broadcastStream 이 활성 캡처에 청크를 쌓는다.
  private readonly terminalCaptures = new Map<
    string,
    { chunks: Uint8Array[]; bytes: number; maxBytes: number; lastAt: number; truncated: boolean }
  >();
  private onPortForwardEvent?: (
    event: PortForwardRuntimeEvent,
  ) => void | Promise<void>;
  private issueSsmPortForwardToken?: (
    payload: ResolvedSsmPortForwardStartPayload,
  ) => Promise<
    { sessionId: string; streamUrl: string; tokenValue: string } | undefined
  >;
  // 바이너리 frame은 청크 경계를 보장하지 않으므로 별도 parser가 필요하다.
  private readonly parser = new CoreFrameParser();

  private getSftpPartialCleanupPath(): string {
    const userDataPath =
      typeof app?.getPath === "function"
        ? app.getPath("userData")
        : path.join(process.cwd(), ".tmp", "dolgate-sftp-cleanup");
    return path.join(userDataPath, "sftp-partial-cleanup.json");
  }

  private ensureSftpPartialCleanupLoaded(): void {
    if (this.sftpPartialCleanupLoaded) {
      return;
    }
    this.sftpPartialCleanupLoaded = true;
    const filePath = this.getSftpPartialCleanupPath();
    if (!existsSync(filePath)) {
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      if (!Array.isArray(raw)) {
        return;
      }
      for (const item of raw) {
        if (!item || typeof item !== "object") {
          continue;
        }
        const record = item as Record<string, unknown>;
        if (
          typeof record.id !== "string" ||
          typeof record.jobId !== "string" ||
          typeof record.hostId !== "string" ||
          typeof record.path !== "string" ||
          typeof record.createdAt !== "string"
        ) {
          continue;
        }
        this.sftpPartialCleanupRecords.set(record.id, {
          id: record.id,
          jobId: record.jobId,
          hostId: record.hostId,
          path: record.path,
          createdAt: record.createdAt,
        });
      }
    } catch {
      this.sftpPartialCleanupRecords.clear();
    }
  }

  private persistSftpPartialCleanupRecords(): void {
    this.ensureSftpPartialCleanupLoaded();
    const filePath = this.getSftpPartialCleanupPath();
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      JSON.stringify(Array.from(this.sftpPartialCleanupRecords.values()), null, 2),
    );
  }

  private recordSftpPartialPath(jobId: string, partialPath: string): void {
    if (!jobId || !partialPath) {
      return;
    }
    const job = this.transferJobs.get(jobId);
    const target = job?.request?.target;
    if (target?.kind === "local" && this.privateTransfers.has(jobId)) {
      // Remember only private partials reported by Core, never the final path.
      const id = "local:" + jobId;
      this.ensureSftpPartialCleanupLoaded();
      this.sftpPartialCleanupRecords.set(id, {
        id, jobId, hostId: "", path: partialPath, createdAt: new Date().toISOString(),
      });
      this.persistSftpPartialCleanupRecords();
      return;
    }
    if (!target || target.kind !== "remote") return;
    const endpoint = this.sftpEndpoints.get(target.endpointId);
    if (!endpoint) {
      return;
    }
    this.ensureSftpPartialCleanupLoaded();
    const id = `${endpoint.hostId}:${partialPath}`;
    this.sftpPartialCleanupRecords.set(id, {
      id,
      jobId,
      hostId: endpoint.hostId,
      path: partialPath,
      createdAt: new Date().toISOString(),
    });
    this.persistSftpPartialCleanupRecords();
  }

  /** 전송이 끝나면 적어 둔 임시 파일을 잊는다. 끊겨서 치우지 못한 것(left)은 남겨 두고 그 호스트에 다음에 붙을 때 지운다. */
  private clearSftpPartialRecordsForJob(jobId: string, left?: unknown): void {
    this.ensureSftpPartialCleanupLoaded();
    let changed = false;
    for (const [id, record] of this.sftpPartialCleanupRecords) {
      if (record.jobId !== jobId || record.path === left) {
        continue;
      }
      this.sftpPartialCleanupRecords.delete(id);
      changed = true;
    }
    if (changed) {
      this.persistSftpPartialCleanupRecords();
    }
  }

  private async cleanupSftpPartialRecordsForHost(
    hostId: string,
    endpointId: string,
  ): Promise<void> {
    this.ensureSftpPartialCleanupLoaded();
    const isOver = (jobId: string) => {
      const status = this.transferJobs.get(jobId)?.status;
      return !status || status === "completed" || status === "failed" || status === "cancelled";
    };
    const records = Array.from(this.sftpPartialCleanupRecords.values()).filter(
      (record) => record.hostId === hostId && isOver(record.jobId),
    );
    if (records.length === 0) {
      return;
    }
    for (const record of records) {
      try {
        await this.requestSftpDelete({ endpointId, paths: [record.path] });
      } catch (error) {
        // 이미 없으면 치울 것도 없다. 그 밖에는 적어 두고 다음에 붙을 때 다시 해 본다.
        if (coreErrorCodesOf(error).errorCode !== "not_found") {
          this.log({
            level: "warn",
            category: "session",
            ...logMessage("core.partialCleanupFailed"),
            metadata: {
              endpointId,
              hostId,
              message: error instanceof Error ? error.message : "unknown error",
            },
          });
          continue;
        }
      }
      this.sftpPartialCleanupRecords.delete(record.id);
    }
    this.persistSftpPartialCleanupRecords();
  }

  setTerminalEventHandler(
    handler:
      | ((event: CoreEvent<Record<string, unknown>>) => void | Promise<void>)
      | undefined,
  ): void {
    this.onTerminalEvent = handler;
  }

  setTerminalStreamHandler(
    handler:
      | ((sessionId: string, chunk: Uint8Array) => void | Promise<void>)
      | undefined,
  ): void {
    this.onTerminalStream = handler;
  }

  /**
   * 그 끝점이 지금 사람의 답(OTP 등 키보드 인증, 호스트 키 확인)을 기다리는지. MCP 가 포트포워딩을 켜는 동안 에이전트에게
   * 무엇을 기다리는지 알린다 — 물음 자체는 창이 띄운다.
   */
  endpointPrompt(endpointId: string): "keyboard_interactive" | "host_key" | undefined {
    return this.endpointPrompts.get(endpointId);
  }

  private noteEndpointPrompt(event: CoreEvent<Record<string, unknown>>): void {
    const endpointId = event.endpointId;
    if (!endpointId) {
      return;
    }
    if (event.type === "keyboardInteractiveChallenge") {
      this.endpointPrompts.set(endpointId, "keyboard_interactive");
    } else if (event.type === "hostKeyTrustChallenge") {
      this.endpointPrompts.set(endpointId, "host_key");
    } else {
      this.endpointPrompts.delete(endpointId);
    }
  }

  setPortForwardEventHandler(
    handler:
      | ((event: PortForwardRuntimeEvent) => void | Promise<void>)
      | undefined,
  ): void {
    this.onPortForwardEvent = handler;
  }

  setSsmPortForwardTokenIssuer(
    issuer:
      | ((
          payload: ResolvedSsmPortForwardStartPayload,
        ) => Promise<
          { sessionId: string; streamUrl: string; tokenValue: string } | undefined
        >)
      | undefined,
  ): void {
    this.issueSsmPortForwardToken = issuer;
  }

  registerWindow(window: BrowserWindow): void {
    const ownerWebContentsId = window.webContents.id;
    this.windows.add(window);
    this.windowsByWebContentsId.set(ownerWebContentsId, window);
    window.on("closed", () => {
      this.windows.delete(window);
      this.windowsByWebContentsId.delete(ownerWebContentsId);
      this.disconnectSessionsOwnedBy(ownerWebContentsId);
      this.releaseRendererResources(ownerWebContentsId);
    });
  }

  /**
   * 그 창의 화면이 쥐고 있던 것(SFTP 연결·전송, 컨테이너 구독, 임시 터널)을 놓는다. 화면 프로세스만 죽어 같은 창을
   * 다시 불러올 때도 부른다(renderer-recovery.ts) — 새 화면은 이것들을 모른다. 터미널 세션은 놓지 않는다: 새 화면이
   * 부트스트랩에서 이 창의 탭으로 되찾는다(listTabs).
   */
  releaseRendererResources(ownerWebContentsId: number): void {
    void this.disconnectSftpResourcesOwnedBy(ownerWebContentsId);
    void this.releaseContainerSubscriptionsOwnedBy(ownerWebContentsId);
    void this.stopContainerTunnelsOwnedBy(ownerWebContentsId);
  }

  runWithSessionOwner<T>(
    ownerWebContentsId: number,
    action: () => Promise<T>,
  ): Promise<T> {
    return this.sessionOwnerStorage.run(ownerWebContentsId, action);
  }

  registerSftpEndpointOwner(
    endpointId: string,
    ownerWebContentsId: number,
  ): void {
    const existingOwner = this.sftpEndpointOwnerById.get(endpointId);
    if (
      existingOwner !== undefined &&
      existingOwner !== ownerWebContentsId
    ) {
      throw new Error(t("core.sftpOwnedByOtherWindow"));
    }
    this.sftpEndpointOwnerById.set(endpointId, ownerWebContentsId);
  }

  releaseSftpEndpointOwner(
    endpointId: string,
    ownerWebContentsId?: number,
  ): void {
    const existingOwner = this.sftpEndpointOwnerById.get(endpointId);
    if (
      ownerWebContentsId === undefined ||
      existingOwner === ownerWebContentsId
    ) {
      this.sftpEndpointOwnerById.delete(endpointId);
    }
  }

  assertSftpEndpointOwner(
    endpointId: string,
    ownerWebContentsId: number,
  ): void {
    if (this.sftpEndpointOwnerById.get(endpointId) !== ownerWebContentsId) {
      throw new Error(t("core.sftpNotInThisWindow"));
    }
  }

  assertSftpTransferOwner(
    jobId: string,
    ownerWebContentsId: number,
  ): void {
    if (this.transferOwnerById.get(jobId) !== ownerWebContentsId) {
      throw new Error(t("core.transferNotInThisWindow"));
    }
  }

  sendSftpConnectionProgressToOwner(
    endpointId: string,
    payload: unknown,
  ): boolean {
    return this.sendToSftpEndpointOwner(
      endpointId,
      ipcChannels.sftp.connectionProgress,
      payload,
    );
  }

  registerContainerSubscriber(
    endpointId: string,
    ownerWebContentsId: number,
  ): void {
    const subscribers =
      this.containerSubscriberIdsByEndpoint.get(endpointId) ?? new Set<number>();
    subscribers.add(ownerWebContentsId);
    this.containerSubscriberIdsByEndpoint.set(endpointId, subscribers);
  }

  releaseContainerSubscriber(
    endpointId: string,
    ownerWebContentsId: number,
  ): { released: boolean; remainingSubscribers: number } {
    const subscribers = this.containerSubscriberIdsByEndpoint.get(endpointId);
    if (!subscribers) {
      return { released: false, remainingSubscribers: 0 };
    }
    const wasInteractiveOwner =
      subscribers.values().next().value === ownerWebContentsId;
    const released = subscribers.delete(ownerWebContentsId);
    if (released && wasInteractiveOwner && subscribers.size > 0) {
      const pendingEvent =
        this.pendingContainerInteractiveEventByEndpoint.get(endpointId);
      if (pendingEvent) {
        this.sendToContainerSubscribers(
          endpointId,
          ipcChannels.ssh.event,
          pendingEvent,
          true,
        );
      }
    }
    if (subscribers.size === 0) {
      this.pendingContainerInteractiveEventByEndpoint.delete(endpointId);
    }
    return {
      released,
      remainingSubscribers: subscribers.size,
    };
  }

  assertContainerSubscriber(
    endpointId: string,
    ownerWebContentsId: number,
  ): void {
    if (
      !this.containerSubscriberIdsByEndpoint
        .get(endpointId)
        ?.has(ownerWebContentsId)
    ) {
      throw new Error(t("core.containerTabNotInThisWindow"));
    }
  }

  sendContainersConnectionProgressToSubscribers(
    endpointId: string,
    payload: unknown,
  ): boolean {
    return this.sendToContainerSubscribers(
      endpointId,
      ipcChannels.containers.connectionProgress,
      payload,
    );
  }

  /**
   * MCP 가 메인 창에 부탁해 연 연결. 연결 과정(탭·인증·호스트 키·tailnet)은 사람이 연 것과 똑같고, 붙으면 MCP 가
   * 가져가 화면에서 가린다. 연결을 부탁할 때 이 요청 번호를 실어 두면(runWithMcpRequest) 그 사이 만들어진 세션이
   * 어느 요청의 것인지 여기 남는다.
   */
  private readonly mcpRequestStorage = new AsyncLocalStorage<string>();
  private readonly mcpRequestBySession = new Map<string, string>();
  /** 화면에서 가린 세션(MCP 가 쓰는 연결). 탭 목록과 창 전달에서 빠진다. 녹화·연결 기록은 그대로다. */
  private readonly hiddenSessions = new Set<string>();
  /** MCP 가 부탁한 연결이 붙었다·끊겼다. MCP 가 듣는다. 붙음에는 그 연결을 가져갔는지 돌려준다. */
  readonly mcpSessionListeners = new Set<(event: McpSessionEvent) => boolean | void>();
  /** 세션 출력을 따로 받는 곳(MCP 가 mosh·SSM 셸 터미널에 친 명령의 결과를 읽는다). */
  private readonly outputTaps = new Map<string, Set<(chunk: Uint8Array) => void>>();
  runWithMcpRequest<T>(requestId: string | undefined, action: () => Promise<T>): Promise<T> {
    return requestId ? this.mcpRequestStorage.run(requestId, action) : action();
  }
  /** 이 세션을 화면에서 가린다(이미 붙은 MCP 연결). */
  hideSession(sessionId: string): void {
    if (this.tabs.has(sessionId)) this.hiddenSessions.add(sessionId);
  }
  isSessionHidden(sessionId: string): boolean {
    return this.hiddenSessions.has(sessionId);
  }
  /** 세션의 출력을 받는다. 돌려준 함수로 그만 받는다. */
  tapSessionOutput(sessionId: string, listener: (chunk: Uint8Array) => void): () => void {
    let taps = this.outputTaps.get(sessionId);
    if (!taps) {
      taps = new Set();
      this.outputTaps.set(sessionId, taps);
    }
    taps.add(listener);
    return () => {
      const current = this.outputTaps.get(sessionId);
      current?.delete(listener);
      if (current && !current.size) this.outputTaps.delete(sessionId);
    };
  }
  /** 세션의 연결 위에서 연 SFTP 끝점(sftpAttach). 세션이 닫히면 코어가 함께 닫는다. */
  private readonly attachedSftpEndpoints = new Set<string>();
  /** 끝점의 일(물음 등)을 따로 받는 곳 — MCP 가 따로 연 SFTP 가 사람의 입력을 묻는지 본다. */
  private readonly endpointWatchers = new Map<
    string,
    Set<(event: CoreEvent<Record<string, unknown>>) => void>
  >();
  /** 끝점의 일을 받는다. 돌려준 함수로 그만 받는다. */
  watchEndpointEvents(
    endpointId: string,
    listener: (event: CoreEvent<Record<string, unknown>>) => void,
  ): () => void {
    let watchers = this.endpointWatchers.get(endpointId);
    if (!watchers) {
      watchers = new Set();
      this.endpointWatchers.set(endpointId, watchers);
    }
    watchers.add(listener);
    return () => {
      const current = this.endpointWatchers.get(endpointId);
      current?.delete(listener);
      if (current && !current.size) this.endpointWatchers.delete(endpointId);
    };
  }
  /** 연결된 세션의 상태(MCP 가 그 연결을 계속 써도 되는지 본다). */
  sessionStatus(sessionId: string): TerminalTab["status"] | undefined {
    return this.tabs.get(sessionId)?.status;
  }
  private forgetMcpSession(sessionId: string): void {
    this.mcpRequestBySession.delete(sessionId);
    this.hiddenSessions.delete(sessionId);
    this.outputTaps.delete(sessionId);
  }
  listTabs(ownerWebContentsId?: number): TerminalTab[] {
    const tabs = Array.from(this.tabs.values()).filter(tab => !this.hiddenSessions.has(tab.sessionId));
    if (ownerWebContentsId === undefined) {
      return tabs;
    }
    return tabs.filter(
      (tab) => this.resolveSessionOwnerId(tab.sessionId) === ownerWebContentsId,
    );
  }

  listPortForwardRuntimes(): PortForwardRuntimeRecord[] {
    return Array.from(this.portForwardRuntimes.values()).sort((a, b) =>
      a.ruleId.localeCompare(b.ruleId),
    );
  }

  getSessionLifecycleState(
    sessionId: string,
  ): SessionLifecycleState | null {
    const lifecycle = this.sessionLifecycleById.get(sessionId);
    return lifecycle ? { ...lifecycle } : null;
  }

  attachSessionRecording(sessionId: string, recordingId: string): void {
    const lifecycle = this.sessionLifecycleById.get(sessionId);
    if (!lifecycle) {
      return;
    }
    lifecycle.recordingId = recordingId;
    lifecycle.hasReplay = true;
    this.sessionLifecycleById.set(sessionId, lifecycle);

    if (!lifecycle.connectedAt) {
      return;
    }

    const metadata: SessionLifecycleLogMetadata = {
      sessionId,
      hostId: lifecycle.hostId,
      hostLabel: lifecycle.hostLabel,
      title: lifecycle.title,
      connectionDetails: lifecycle.connectionDetails,
      connectionKind: lifecycle.connectionKind,
      awsTransport: lifecycle.awsTransport,
      tmux: lifecycle.tmux,
      connectedAt: lifecycle.connectedAt,
      disconnectedAt: lifecycle.disconnectedAt,
      durationMs: lifecycle.connectedAt && lifecycle.disconnectedAt
        ? Math.max(
            0,
            new Date(lifecycle.disconnectedAt).getTime() -
              new Date(lifecycle.connectedAt).getTime(),
          )
        : null,
      status: lifecycle.status ?? "connected",
      disconnectReason: lifecycle.disconnectReason,
      recordingId: lifecycle.recordingId,
      hasReplay: lifecycle.hasReplay,
      commandCount: lifecycle.commandCount,
    };

    this.upsertLog({
      id: this.getSessionLifecycleLogId(sessionId),
      level: metadata.status === "error" ? "error" : "info",
      category: "session",
      kind: "session-lifecycle",
      ...logMessage("core.sessionLog", {
        kind: this.getConnectionKindLabel(lifecycle.connectionKind, lifecycle.tmux),
      }),
      metadata: metadata as unknown as Record<string, unknown>,
      createdAt: lifecycle.connectedAt,
      updatedAt: new Date().toISOString(),
    });
  }

  setPortForwardRuntime(
    runtime: PortForwardRuntimeRecord,
  ): PortForwardRuntimeRecord {
    this.portForwardRuntimes.set(runtime.ruleId, runtime);
    this.broadcastPortForwardEvent({ runtime });
    void this.onPortForwardEvent?.({ runtime });
    return runtime;
  }

  async shutdown(options: CoreManagerShutdownOptions = {}): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.finalizeActiveSessionsOnShutdown();
    this.finalizeActiveSftpLifecyclesOnShutdown();
    this.finalizeActiveContainerLifecyclesOnShutdown();

    if (options.finalizePortForwardsAsStopped) {
      await this.finalizeActivePortForwardsAsStopped();
    }

    if (!this.process) {
      this.clearRuntimeState();
      return;
    }

    const currentProcess = this.process;
    this.isShuttingDown = true;
    this.shutdownPromise = new Promise((resolve) => {
      const finish = () => {
        this.clearRuntimeState();
        this.process = null;
        this.isShuttingDown = false;
        this.shutdownPromise = null;
        resolve();
      };

      const timeout = setTimeout(() => {
        if (currentProcess.exitCode === null && !currentProcess.killed) {
          currentProcess.kill("SIGKILL");
        }
      }, 1500);

      currentProcess.once("exit", () => {
        clearTimeout(timeout);
        finish();
      });

      currentProcess.stdin.end();
      if (currentProcess.exitCode === null && !currentProcess.killed) {
        currentProcess.kill("SIGTERM");
      }
    });

    return this.shutdownPromise;
  }

  private finalizeActiveSessionsOnShutdown(): void {
    for (const [sessionId, lifecycle] of this.sessionLifecycleById) {
      if (!lifecycle.connectedAt || lifecycle.disconnectedAt) {
        continue;
      }

      this.finalizeSessionLifecycle(
        sessionId,
        "closed",
        shutdownSessionDisconnectReason(),
      );
    }
  }

  private finalizeActiveSftpLifecyclesOnShutdown(): void {
    for (const [endpointId, lifecycle] of this.sftpLifecycleByEndpointId) {
      if (lifecycle.endedAt) {
        continue;
      }
      this.finalizeSftpLifecycle(
        endpointId,
        "closed",
        shutdownSftpDisconnectReason(),
      );
    }
  }

  private finalizeActiveContainerLifecyclesOnShutdown(): void {
    for (const lifecycle of this.containerLifecycleByScopeId.values()) {
      if (lifecycle.endedAt) {
        continue;
      }
      this.finalizeContainerLifecycle(
        lifecycle.scopeId,
        lifecycle.lifecycleId,
        "closed",
        shutdownContainersDisconnectReason(),
      );
    }
  }

  private async finalizeActivePortForwardsAsStopped(): Promise<void> {
    const activeRuntimes = this.listPortForwardRuntimes().filter(
      (runtime) =>
        runtime.status === "starting" || runtime.status === "running",
    );
    if (activeRuntimes.length === 0) {
      return;
    }

    const finalizedAt = new Date().toISOString();
    for (const runtime of activeRuntimes) {
      const stoppedRuntime: PortForwardRuntimeRecord = {
        ...runtime,
        status: "stopped",
        updatedAt: finalizedAt,
        message: undefined,
      };
      this.portForwardRuntimes.set(runtime.ruleId, stoppedRuntime);
      const event: PortForwardRuntimeEvent = { runtime: stoppedRuntime };
      this.broadcastPortForwardEvent(event);
      await this.onPortForwardEvent?.(event);
    }
  }

  async start(): Promise<void> {
    // 이미 실행 중이면 중복 spawn을 막고 기존 프로세스를 재사용한다.
    if (this.process) {
      return;
    }

    const launchConfig = resolveCoreLaunchConfig();
    const childEnv = await this.buildChildEnv();

    this.process = spawn(launchConfig.command, launchConfig.args, {
      cwd: launchConfig.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
      windowsHide: true,
    });

    // 코어가 죽은 뒤 그 죽음(exit)을 처리하기 전에 쓰면 EPIPE 가 난다 — 그 사이 stdin 은 아직 쓸 수 있는 것으로 보여
    // writableCoreStdin 이 못 막는다. 받지 않으면 잡히지 않은 예외가 되어 Electron 기본 알림 창이 메인을 멈춘다(코어가 죽은
    // 직후 RDP 통로 정리가 쓰다가 실제로 멈췄다). 정리는 아래 exit 처리기가 한다 — 여기서는 남기기만 한다.
    this.process.stdin.on("error", (error: NodeJS.ErrnoException) => {
      console.warn(`[ssh-core] input stream failed (${error.code ?? error.message}); the core is gone`);
    });

    // tailnet 설정은 다른 어떤 요청보다 먼저 보낸다. 코어가 설정을 모르면 tailnet 을 지정한
    // 호스트 연결이 노드를 만들 수 없다. 같은 stdin 파이프라 순서가 곧 보장이고, 코어가 다시
    // 떠도(크래시·재시작) 여기를 다시 지나므로 매번 최신 설정으로 복구된다.
    this.pushTailnetConfigs();

    // stdout은 control + raw stream이 섞인 framed binary 채널이다.
    this.process.stdout.on("data", (chunk: Buffer) => {
      this.consumeStdout(chunk);
    });

    // 코어의 stderr 는 콘솔로 남긴다. rdp-core 와 같은 형태다([rdp-core] ↔ [ssh-core]).
    //
    // 여기서 세션 error 이벤트를 만들지 않는 이유: 이 출력에는 sessionId 가 없고, 그런 이벤트는
    // 받는 곳이 없다. 렌더러·이벤트 브리지·녹화·공유가 전부 `if (!event.sessionId) return` 으로
    // 시작한다. 즉 예전 코드의 error 브로드캐스트는 조용히 버려지는 일이었고, 그래서 코어가
    // 남기는 진단이 어디에서도 보이지 않았다.
    //
    // 코어가 실제로 죽는 경우는 아래 "exit" 핸들러가 세션마다 code·signal 을 담아 closed 로
    // 알린다 — 사용자에게 닿는 경로는 그쪽이다.
    //
    // 읽지 않으면 파이프 버퍼가 차서 코어가 쓰기에서 멈춘다.
    this.process.stderr.setEncoding("utf8");
    this.process.stderr.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim()) {
          console.error(`[ssh-core] ${line}`);
        }
      }
    });

    this.process.on("exit", (code, signal) => {
      const message = `SSH core exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
      if (!this.isShuttingDown) {
        for (const sessionId of this.tabs.keys()) {
          this.broadcastTerminalEvent({
            type: "closed",
            sessionId,
            payload: {
              message,
            },
          });
        }
        for (const [jobId, existing] of this.transferJobs.entries()) {
          this.broadcastTransferEvent({
            job: {
              ...existing,
              status: "failed",
              updatedAt: new Date().toISOString(),
              errorMessage: message,
            },
          });
        }
        for (const runtime of this.portForwardRuntimes.values()) {
          this.broadcastPortForwardEvent({
            runtime: {
              ...runtime,
              status: "error",
              updatedAt: new Date().toISOString(),
              message,
            },
          });
        }
        this.broadcastTerminalEvent({
          type: "status",
          payload: {
            status: "stopped",
            message,
          },
        });
      }
      this.rejectAllPending(message);
      this.rejectAllPendingSessionReady(message);
      this.clearRuntimeState();
      this.process = null;
      this.isShuttingDown = false;
    });
  }

  private async startCoreSession(
    payload: CoreSessionConnectPayload,
    options: {
      awaitReady?: boolean;
      suppressReadyFailureEvent?: boolean;
    } = {},
  ): Promise<{ sessionId: string; ready?: Promise<void> }> {
    this.assertHostStillPresent(payload.hostId);
    await this.start();
    // 세션 ID는 Electron 쪽에서 먼저 발급해서 탭과 SSH 세션을 동일한 식별자로 묶는다.
    const sessionId = randomUUID();
    this.assignCurrentSessionOwner(sessionId);
    const startupCommand = this.normalizeStartupCommand(payload.startupCommand);
    if (startupCommand) {
      this.pendingStartupCommandsBySessionId.set(sessionId, startupCommand);
    }
    // mosh는 SSH 호스트의 옵션이라 transport는 "ssh"로 오지만, useMosh면 mosh로 표기해
    // 라우팅(autocomplete 차단 등)·라벨·하단 상태바가 mosh 경로를 타게 한다.
    const transport: SessionTransport = payload.useMosh
      ? "mosh"
      : payload.transport ?? "ssh";
    this.sessionTransportById.set(sessionId, transport);
    if (payload.tmux === true) {
      // control 세션(tmux -CC). 세션 녹화 제외 판정에 쓴다(transport 는 "ssh"라 구분 불가).
      this.tmuxControlSessionIds.add(sessionId);
    }
    this.sessionLifecycleById.set(sessionId, {
      hostId: payload.hostId,
      hostLabel: payload.hostLabel,
      title: payload.title,
      connectionDetails:
        payload.connectionDetails ??
        `${payload.host} · ${payload.port} · ${payload.username}`,
      tmux: payload.tmux === true,
      awsTransport: payload.connectionKind === 'aws-ssm' ? (transport === 'ssh' ? 'ssh-over-ssm' : 'ssm-shell') : undefined,
      connectionKind:
        payload.connectionKind ??
        (payload.useMosh
          ? "mosh"
          : payload.transport === "warpgate"
            ? "warpgate"
            : payload.transport === "aws-ssm"
              ? "aws-ssm"
              : "ssh"),
      connectedAt: null,
      disconnectedAt: null,
      disconnectReason: null,
      status: null,
      recordingId: null,
      hasReplay: false,
      // 셸 통합이 붙기 전까지는 셀 수 없다 — 0 이 아니라 모름이다.
      commandCount: null,
    });
    this.tabs.set(sessionId, {
      id: sessionId,
      stableId: sessionId,
      title: payload.title,
      source: "host",
      sessionProtocol: payload.useMosh ? 'mosh' : transport === 'aws-ssm' ? 'ssm-shell' : 'ssh',
      awsTransport: payload.connectionKind === 'aws-ssm' ? (transport === 'ssh' ? 'ssh-over-ssm' : 'ssm-shell') : undefined,
      hostId: payload.hostId,
      sessionId,
      status: "connecting",
      lastEventAt: new Date().toISOString(),
      // 컨테이너 셸 표식은 여기(주 프로세스 탭)에 있어야 렌더러 리로드를 넘긴다. 렌더러
      // 메모리에만 두면 bootstrap 이 listTabs() 로 탭을 통째로 갈아치울 때 사라진다.
      ...(payload.containerId ? { containerId: payload.containerId } : {}),
    });
    const ready = options.awaitReady
      ? new Promise<void>((resolve, reject) => {
          this.pendingSessionReadyWaiters.set(sessionId, {
            resolve,
            reject,
            suppressFailureEvent: options.suppressReadyFailureEvent === true,
            settled: false,
          });
        })
      : undefined;
    const {
      startupCommand: _startupCommand,
      tmux: useTmux,
      connectionKind: _connectionKind,
      connectionDetails: _connectionDetails,
      ...corePayload
    } = payload;
    this.sendControl<ResolvedCoreConnectPayload>({
      id: randomUUID(),
      type: useTmux ? "tmuxConnect" : "connect",
      sessionId,
      payload: corePayload,
    });
    return { sessionId, ready };
  }

  async connect(payload: CoreSessionConnectPayload): Promise<{ sessionId: string }> {
    const { sessionId } = await this.startCoreSession(payload);
    return { sessionId };
  }

  async connectAndAwaitReady(
    payload: CoreSessionConnectPayload,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string }> {
    const { sessionId, ready } = await this.startCoreSession(payload, {
      awaitReady: true,
      suppressReadyFailureEvent: true,
    });
    const abort = () => {
      this.pendingSessionReadyWaiters.get(sessionId)?.reject(new Error("cancelled"));
      this.pendingSessionReadyWaiters.delete(sessionId);
      this.disconnect(sessionId);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      await ready;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    this.replayConnectedEventSoon(sessionId);
    return { sessionId };
  }

  private replayConnectedEventSoon(sessionId: string): void {
    const timer = setTimeout(() => {
      if (!this.tabs.has(sessionId)) {
        return;
      }
      const event = {
        type: "connected" as const,
        sessionId,
        payload: { status: "connected" },
      };
      // MCP 가 가져가 가린 세션이어도 다시 알림은 그 창에 한 번 보낸다 — 다 붙은 뒤에 세션 번호를 받는 탭(SSM 을
      // 거치는 EC2 SSH 등)은 첫 알림을 놓친다. 붙은 것을 알아야 그 탭이 스스로 숨는다.
      if (this.hiddenSessions.has(sessionId)) {
        this.sendToSessionOwner(sessionId, ipcChannels.ssh.event, event);
        return;
      }
      this.handleControlEvent(event);
    }, 25);
    timer.unref?.();
  }

  beginContainerLifecycle(input: {
    scopeId: string;
    hostId: string;
    hostLabel: string;
    workspaceKind: ContainerWorkspaceKind;
    transport: ContainerLifecycleTransport;
  }): { lifecycleId: string } {
    const current = this.containerLifecycleByScopeId.get(input.scopeId);
    if (current && !current.endedAt) {
      current.hostId = input.hostId;
      current.hostLabel = input.hostLabel;
      current.workspaceKind = input.workspaceKind;
      current.transport = input.transport;
      this.containerLifecycleByScopeId.set(input.scopeId, current);
      this.upsertContainerLifecycleLog(current);
      return { lifecycleId: current.lifecycleId };
    }

    const lifecycle: ContainerLifecycleState = {
      lifecycleId: randomUUID(),
      scopeId: input.scopeId,
      hostId: input.hostId,
      hostLabel: input.hostLabel,
      workspaceKind: input.workspaceKind,
      transport: input.transport,
      runtime: null,
      startedAt: new Date().toISOString(),
      connectedAt: null,
      endedAt: null,
      status: "connecting",
      refreshCount: 0,
      errorCount: 0,
      resourceCount: null,
      lastError: null,
      endReason: null,
    };
    this.containerLifecycleByScopeId.set(input.scopeId, lifecycle);
    this.upsertContainerLifecycleLog(lifecycle);
    return { lifecycleId: lifecycle.lifecycleId };
  }

  noteContainerLifecycleLoadStarted(
    scopeId: string,
    lifecycleId: string,
  ): void {
    const lifecycle = this.getActiveContainerLifecycle(scopeId, lifecycleId);
    if (!lifecycle) {
      return;
    }
    if (lifecycle.status === "connected") {
      lifecycle.refreshCount += 1;
      this.containerLifecycleByScopeId.set(scopeId, lifecycle);
      this.upsertContainerLifecycleLog(lifecycle);
    }
  }

  markContainerLifecycleConnected(input: {
    scopeId: string;
    lifecycleId: string;
    runtime?: HostContainerRuntime | null;
    resourceCount?: number | null;
  }): void {
    const lifecycle = this.getActiveContainerLifecycle(
      input.scopeId,
      input.lifecycleId,
    );
    if (!lifecycle) {
      return;
    }
    lifecycle.status = "connected";
    lifecycle.connectedAt ??= new Date().toISOString();
    lifecycle.runtime = input.runtime ?? lifecycle.runtime;
    lifecycle.resourceCount = input.resourceCount ?? lifecycle.resourceCount;
    lifecycle.lastError = null;
    lifecycle.endReason = null;
    this.containerLifecycleByScopeId.set(input.scopeId, lifecycle);
    this.upsertContainerLifecycleLog(lifecycle);
  }

  markContainerLifecycleUnsupported(input: {
    scopeId: string;
    lifecycleId: string;
    reason: string;
  }): void {
    this.finalizeContainerLifecycle(
      input.scopeId,
      input.lifecycleId,
      "unsupported",
      input.reason,
    );
  }

  reportContainerLifecycleError(input: {
    lifecycleId: string;
    message: string;
  }): void {
    const matched = Array.from(this.containerLifecycleByScopeId.values()).find(
      (lifecycle) => lifecycle.lifecycleId === input.lifecycleId,
    );
    if (!matched || matched.endedAt) {
      return;
    }
    if (matched.status === "connected") {
      matched.errorCount += 1;
      matched.lastError = input.message;
      this.containerLifecycleByScopeId.set(matched.scopeId, matched);
      this.upsertContainerLifecycleLog(matched);
      return;
    }
    this.finalizeContainerLifecycle(
      matched.scopeId,
      matched.lifecycleId,
      "error",
      input.message,
    );
  }

  finalizeContainerLifecycleForScope(
    scopeId: string,
    lifecycleId?: string,
    reason: string | null = null,
  ): void {
    const lifecycle = this.containerLifecycleByScopeId.get(scopeId);
    if (!lifecycle || lifecycle.endedAt) {
      return;
    }
    if (lifecycleId && lifecycle.lifecycleId !== lifecycleId) {
      return;
    }
    this.finalizeContainerLifecycle(
      scopeId,
      lifecycle.lifecycleId,
      "closed",
      reason,
    );
  }

  failContainerLifecycleForScope(scopeId: string, reason: string): void {
    const lifecycle = this.containerLifecycleByScopeId.get(scopeId);
    if (!lifecycle || lifecycle.endedAt) {
      return;
    }
    this.finalizeContainerLifecycle(
      scopeId,
      lifecycle.lifecycleId,
      "error",
      reason,
    );
  }

  getContainerLifecycleId(scopeId: string): string | null {
    const lifecycle = this.containerLifecycleByScopeId.get(scopeId);
    return lifecycle && !lifecycle.endedAt ? lifecycle.lifecycleId : null;
  }

  async containersConnect(
    payload: ResolvedContainersConnectPayload & {
      endpointId: string;
      hostId: string;
    },
  ): Promise<{
    runtime: HostContainerRuntime | null;
    runtimeCommand: string | null;
    unsupportedReason: string | null;
  }> {
    this.assertHostStillPresent(payload.hostId);
    await this.start();
    const { endpointId, hostId, ...connectPayload } = payload;
    const connecting = { kind: "containers" as const, hostId, notice: null as string | null };
    this.connectingEndpoints.set(endpointId, connecting);
    let response: Record<string, unknown>;
    try {
      response = await this.requestResponse<Record<string, unknown>>(
        {
          id: randomUUID(),
          type: "containersConnect",
          endpointId,
          payload: connectPayload,
        },
        ["containersConnected"],
        { timeoutMs: 120000 },
      );
    } catch (error) {
      // 팀에서 빠져 끊었다 — 코어가 낸 취소 문구 대신 그 까닭으로 끝낸다.
      throw connecting.notice ? new HostGoneError(connecting.notice) : error;
    } finally {
      if (this.connectingEndpoints.get(endpointId) === connecting) {
        this.connectingEndpoints.delete(endpointId);
      }
    }
    if (connecting.notice) {
      // 끊기보다 코어가 먼저 붙었다 — 적지 않고 끊는다(끊김을 기다리지 않는다 — 까닭은 이미 정해졌다).
      void this.containersDisconnect(endpointId).catch(() => undefined);
      throw new HostGoneError(connecting.notice);
    }
    const runtime =
      response.runtime === "docker" || response.runtime === "podman"
        ? (response.runtime as HostContainerRuntime)
        : null;
    const unsupportedReason =
      typeof response.unsupportedReason === "string"
        ? response.unsupportedReason
        : null;
    const runtimeCommand =
      typeof response.runtimeCommand === "string" &&
      response.runtimeCommand.trim()
        ? response.runtimeCommand
        : null;
    this.containerEndpoints.set(endpointId, {
      hostId,
      runtime,
      runtimeCommand,
      unsupportedReason,
    });
    const subscribers = this.containerSubscriberIdsByEndpoint.get(endpointId);
    if (subscribers && subscribers.size === 0) {
      await this.containersDisconnect(endpointId).catch(() => undefined);
      throw new Error(t("core.containerWindowsClosed"));
    }
    return { runtime, runtimeCommand, unsupportedReason };
  }

  async containersDisconnect(endpointId: string): Promise<void> {
    this.containerEndpoints.delete(endpointId);
    this.containerNamesByEndpointId.delete(endpointId);
    if (!this.process) {
      this.closeNotices.delete(endpointId);
      return;
    }
    await this.start();
    await this.requestResponse(
      {
        id: randomUUID(),
        type: "containersDisconnect",
        endpointId,
        payload: {},
      },
      ["containersDisconnected"],
    );
  }

  async containersList(endpointId: string): Promise<HostContainerListResult> {
    await this.start();
    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "containersList",
        endpointId,
        payload: {},
      },
      ["containersListed"],
      { timeoutMs: 25000 },
    );
    const runtime =
      response.runtime === "docker" || response.runtime === "podman"
        ? (response.runtime as HostContainerRuntime)
        : null;
    const containers = Array.isArray(response.containers)
      ? response.containers.map((item) => {
          const candidate = item as Record<string, unknown>;
          return {
            id: String(candidate.id ?? ""),
            name: String(candidate.name ?? ""),
            runtime:
              candidate.runtime === "docker" || candidate.runtime === "podman"
                ? (candidate.runtime as HostContainerRuntime)
                : "docker",
            image: String(candidate.image ?? ""),
            status: String(candidate.status ?? ""),
            createdAt: String(candidate.createdAt ?? ""),
            ports: String(candidate.ports ?? ""),
          };
        })
      : [];
    this.containerNamesByEndpointId.set(
      endpointId,
      new Map(
        containers.map((container) => [
          container.id,
          container.name.trim() || container.id,
        ]),
      ),
    );
    return {
      hostId: this.containerEndpoints.get(endpointId)?.hostId ?? "",
      runtime,
      containers,
    };
  }

  async containersInspect(
    endpointId: string,
    containerId: string,
  ): Promise<HostContainerDetails> {
    await this.start();
    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "containersInspect",
        endpointId,
        payload: { containerId },
      },
      ["containersInspected"],
      { timeoutMs: 25000 },
    );
    return {
      id: String(response.id ?? ""),
      name: String(response.name ?? ""),
      runtime:
        response.runtime === "docker" || response.runtime === "podman"
          ? (response.runtime as HostContainerRuntime)
          : "docker",
      image: String(response.image ?? ""),
      status: String(response.status ?? ""),
      createdAt: String(response.createdAt ?? ""),
      command: String(response.command ?? ""),
      entrypoint: String(response.entrypoint ?? ""),
      mounts: Array.isArray(response.mounts)
        ? response.mounts.map((mount) => {
            const candidate = mount as Record<string, unknown>;
            return {
              type: String(candidate.type ?? ""),
              source: String(candidate.source ?? ""),
              destination: String(candidate.destination ?? ""),
              mode: String(candidate.mode ?? ""),
              readOnly: Boolean(candidate.readOnly),
            };
          })
        : [],
      networks: Array.isArray(response.networks)
        ? response.networks.map((network) => {
            const candidate = network as Record<string, unknown>;
            return {
              name: String(candidate.name ?? ""),
              ipAddress: String(candidate.ipAddress ?? ""),
              aliases: Array.isArray(candidate.aliases)
                ? candidate.aliases.map((alias) => String(alias))
                : [],
            };
          })
        : [],
      ports: Array.isArray(response.ports)
        ? response.ports.map((port) => {
            const candidate = port as Record<string, unknown>;
            return {
              containerPort: Number(candidate.containerPort ?? 0),
              protocol: String(candidate.protocol ?? ""),
              publishedBindings: Array.isArray(candidate.publishedBindings)
                ? candidate.publishedBindings.map((binding) => {
                    const bindingRecord = binding as Record<string, unknown>;
                    const hostPort =
                      typeof bindingRecord.hostPort === "number" &&
                      Number.isFinite(bindingRecord.hostPort)
                        ? bindingRecord.hostPort
                        : null;
                    return {
                      hostIp:
                        bindingRecord.hostIp == null
                          ? null
                          : String(bindingRecord.hostIp),
                      hostPort,
                    };
                  })
                : [],
            };
          })
        : [],
      environment: Array.isArray(response.environment)
        ? response.environment.map((entry) => {
            const candidate = entry as Record<string, unknown>;
            return {
              key: String(candidate.key ?? ""),
              value: String(candidate.value ?? ""),
            };
          })
        : [],
      labels: Array.isArray(response.labels)
        ? response.labels.map((entry) => {
            const candidate = entry as Record<string, unknown>;
            return {
              key: String(candidate.key ?? ""),
              value: String(candidate.value ?? ""),
            };
          })
        : [],
    };
  }

  async containersLogs(
    endpointId: string,
    containerId: string,
    tail: number,
    followCursor?: string | null,
    startTime?: string | null,
    endTime?: string | null,
  ): Promise<HostContainerLogsSnapshot> {
    await this.start();
    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "containersLogs",
        endpointId,
        payload: {
          containerId,
          tail,
          followCursor: followCursor ?? null,
          startTime: startTime ?? null,
          endTime: endTime ?? null,
        },
      },
      ["containersLogs"],
      { timeoutMs: 25000 },
    );
    if (!Array.isArray(response.lines)) {
      throw new Error("Invalid containersLogs response: lines must be string[]");
    }
    if (response.lines.some((line) => typeof line !== "string")) {
      throw new Error("Invalid containersLogs response: lines must be string[]");
    }
    if (
      response.cursor != null &&
      typeof response.cursor !== "string"
    ) {
      throw new Error("Invalid containersLogs response: cursor must be string");
    }
    return {
      hostId: this.containerEndpoints.get(endpointId)?.hostId ?? "",
      runtime:
        response.runtime === "docker" || response.runtime === "podman"
          ? (response.runtime as HostContainerRuntime)
          : "docker",
      containerId: String(response.containerId ?? containerId),
      lines: response.lines,
      cursor:
        typeof response.cursor === "string" && response.cursor.trim()
          ? response.cursor
          : null,
    };
  }

  async containersStart(endpointId: string, containerId: string): Promise<void> {
    await this.runContainerAction(endpointId, "containersStart", containerId);
  }

  async containersStop(endpointId: string, containerId: string): Promise<void> {
    await this.runContainerAction(endpointId, "containersStop", containerId);
  }

  async containersRestart(endpointId: string, containerId: string): Promise<void> {
    await this.runContainerAction(endpointId, "containersRestart", containerId);
  }

  async containersRemove(endpointId: string, containerId: string): Promise<void> {
    await this.runContainerAction(endpointId, "containersRemove", containerId);
  }

  private async runContainerAction(
    endpointId: string,
    type: "containersStart" | "containersStop" | "containersRestart" | "containersRemove",
    containerId: string,
  ): Promise<void> {
    const action = this.resolveContainerAction(type);
    const actionId = randomUUID();
    const startedAt = new Date().toISOString();
    try {
      await this.start();
      await this.requestResponse<Record<string, unknown>>(
        {
          id: randomUUID(),
          type,
          endpointId,
          payload: { containerId },
        },
        ["containersActionCompleted"],
        { timeoutMs: 25000 },
      );
      this.recordContainerActionLog({
        actionId,
        endpointId,
        containerId,
        action,
        startedAt,
        status: "success",
        errorMessage: null,
      });
    } catch (error) {
      this.recordContainerActionLog({
        actionId,
        endpointId,
        containerId,
        action,
        startedAt,
        status: "error",
        errorMessage: toErrorMessage(error),
      });
      throw error;
    }
  }

  async containersStats(
    endpointId: string,
    containerId: string,
  ): Promise<HostContainerStatsSample> {
    await this.start();
    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "containersStats",
        endpointId,
        payload: { containerId },
      },
      ["containersStats"],
      { timeoutMs: 25000 },
    );
    return {
      hostId: this.containerEndpoints.get(endpointId)?.hostId ?? "",
      containerId: String(response.containerId ?? containerId),
      runtime:
        response.runtime === "docker" || response.runtime === "podman"
          ? (response.runtime as HostContainerRuntime)
          : "docker",
      recordedAt: String(response.recordedAt ?? new Date().toISOString()),
      cpuPercent: Number(response.cpuPercent ?? 0),
      memoryUsedBytes: Number(response.memoryUsedBytes ?? 0),
      memoryLimitBytes: Number(response.memoryLimitBytes ?? 0),
      memoryPercent: Number(response.memoryPercent ?? 0),
      networkRxBytes: Number(response.networkRxBytes ?? 0),
      networkTxBytes: Number(response.networkTxBytes ?? 0),
      blockReadBytes: Number(response.blockReadBytes ?? 0),
      blockWriteBytes: Number(response.blockWriteBytes ?? 0),
    };
  }

  async containersSearchLogs(
    endpointId: string,
    containerId: string,
    tail: number,
    query: string,
    startTime?: string | null,
    endTime?: string | null,
  ): Promise<HostContainerLogSearchResult> {
    await this.start();
    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "containersSearchLogs",
        endpointId,
        payload: {
          containerId,
          tail,
          query,
          startTime: startTime ?? null,
          endTime: endTime ?? null,
        },
      },
      ["containersLogsSearched"],
      { timeoutMs: 25000 },
    );
    if (!Array.isArray(response.lines) || response.lines.some((line) => typeof line !== "string")) {
      throw new Error("Invalid containersSearchLogs response: lines must be string[]");
    }
    return {
      hostId: this.containerEndpoints.get(endpointId)?.hostId ?? "",
      containerId: String(response.containerId ?? containerId),
      runtime:
        response.runtime === "docker" || response.runtime === "podman"
          ? (response.runtime as HostContainerRuntime)
          : "docker",
      query: String(response.query ?? query),
      lines: response.lines,
      matchCount: Number(response.matchCount ?? response.lines.length),
    };
  }

  getContainersEndpointRuntime(
    endpointId: string,
  ): ContainersEndpointRuntime | null {
    return this.containerEndpoints.get(endpointId) ?? null;
  }

  async connectAwsSession(payload: {
    profileName: string;
    region: string;
    instanceId: string;
    cols: number;
    rows: number;
    title: string;
    hostId: string;
    hostLabel: string;
    env?: Record<string, string>;
    unsetEnv?: string[];
    startupCommand?: string;
    ssmSession?: {
      sessionId: string;
      streamUrl: string;
      tokenValue: string;
      // 계정 설정에서 세션 암호화를 켜 두면 여기에 데이터 키 자료가 실려 온다. 코어는 AWS
      // 자격증명이 없어 직접 만들 수 없다(ssmdatachannel/doc.go).
      kmsKeyId?: string;
      kmsCipherTextBlobBase64?: string;
      kmsPlainTextKeyBase64?: string;
    };
    connectionKind?: "aws-ssm" | "aws-ecs-exec";
    connectionDetails?: string;
    /** 원격 셸 종류. Windows 인스턴스는 "powershell" — 코어가 셸 통합 시도 여부를 여기서 정한다. */
    shellKind?: string;
  }): Promise<{ sessionId: string }> {
    this.assertHostStillPresent(payload.hostId);
    await this.start();
    const sessionId = randomUUID();
    this.assignCurrentSessionOwner(sessionId);
    const startupCommand = this.normalizeStartupCommand(payload.startupCommand);
    if (startupCommand) {
      this.pendingStartupCommandsBySessionId.set(sessionId, startupCommand);
    }
    this.sessionTransportById.set(sessionId, "aws-ssm");
    this.sessionLifecycleById.set(sessionId, {
      hostId: payload.hostId,
      hostLabel: payload.hostLabel,
      title: payload.title,
      connectionDetails:
        payload.connectionDetails ??
        `${payload.profileName} · ${payload.region} · ${payload.instanceId}`,
      connectionKind: payload.connectionKind ?? "aws-ssm",
      awsTransport: 'ssm-shell',
      tmux: false,
      connectedAt: null,
      disconnectedAt: null,
      disconnectReason: null,
      status: null,
      recordingId: null,
      hasReplay: false,
      // 셸 통합이 붙기 전까지는 셀 수 없다 — 0 이 아니라 모름이다.
      commandCount: null,
    });
    const tab: TerminalTab = {
      sessionProtocol: 'ssm-shell',
      awsTransport: 'ssm-shell',
      id: sessionId,
      stableId: sessionId,
      title: payload.title,
      source: "host",
      hostId: payload.hostId,
      sessionId,
      status: "connecting",
      lastEventAt: new Date().toISOString(),
    };
    this.tabs.set(sessionId, tab);

    const resolvedPayload: ResolvedAwsConnectPayload = {
      profileName: payload.profileName,
      region: payload.region,
      instanceId: payload.instanceId,
      cols: payload.cols,
      rows: payload.rows,
      env: payload.env,
      unsetEnv: payload.unsetEnv,
      streamUrl: payload.ssmSession?.streamUrl,
      tokenValue: payload.ssmSession?.tokenValue,
      ssmSessionId: payload.ssmSession?.sessionId,
      kmsKeyId: payload.ssmSession?.kmsKeyId,
      kmsCipherTextBlobBase64: payload.ssmSession?.kmsCipherTextBlobBase64,
      kmsPlainTextKeyBase64: payload.ssmSession?.kmsPlainTextKeyBase64,
      shellKind: payload.shellKind,
    };
    this.sendControl<ResolvedAwsConnectPayload>({
      id: randomUUID(),
      type: "awsConnect",
      sessionId,
      payload: resolvedPayload,
    });

    return { sessionId };
  }

  async connectAwsServerProxySession(payload: {
    serverUrl: string;
    accessToken: string;
    profileName: string;
    region: string;
    instanceId: string;
    cols: number;
    rows: number;
    title: string;
    hostId: string;
    hostLabel: string;
    env?: Record<string, string>;
    unsetEnv?: string[];
    startupCommand?: string;
    /** 원격 셸 종류. Windows 인스턴스는 "powershell" — 서버의 ssh-core 가 셸 통합 판단에 쓴다. */
    shellKind?: string;
  }): Promise<{ sessionId: string }> {
    this.assertHostStillPresent(payload.hostId);
    const sessionId = randomUUID();
    const ownerWebContentsId = this.sessionOwnerStorage.getStore();
    // 소켓이 열린 뒤에는 부탁한 요청을 알 수 없다 — 지금 잡아 둔다.
    const mcpRequest = this.mcpRequestStorage.getStore();
    const startupCommand = this.normalizeStartupCommand(payload.startupCommand);
    if (startupCommand) {
      this.pendingStartupCommandsBySessionId.set(sessionId, startupCommand);
    }
    const wsUrl = this.buildAwsServerProxyUrl(payload.serverUrl, payload.accessToken);
    const socket = new WebSocket(wsUrl);

    return new Promise<{ sessionId: string }>((resolve, reject) => {
      let settled = false;
      const openTimeout = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        this.clearPendingStartupCommand(sessionId);
        try {
          socket.close();
        } catch {
          // ignore close failures during startup timeout
        }
        reject(new Error(t("core.ssmProxyTimeout")));
      }, 8_000);

      socket.onopen = () => {
        if (settled) {
          return;
        }
        if (
          ownerWebContentsId !== undefined &&
          !this.windowsByWebContentsId.has(ownerWebContentsId)
        ) {
          settled = true;
          clearTimeout(openTimeout);
          this.clearPendingStartupCommand(sessionId);
          socket.close();
          reject(new Error(t("core.requestWindowClosed")));
          return;
        }
        settled = true;
        clearTimeout(openTimeout);

        this.assignSessionOwner(sessionId, ownerWebContentsId);
        this.tagMcpSession(sessionId, mcpRequest);

        this.sessionTransportById.set(sessionId, "aws-ssm-server-proxy");
        this.sessionLifecycleById.set(sessionId, {
          hostId: payload.hostId,
          hostLabel: payload.hostLabel,
          title: payload.title,
          connectionDetails: `${payload.profileName} · ${payload.region} · ${payload.instanceId}`,
          connectionKind: "aws-ssm",
          awsTransport: 'ssm-shell',
          tmux: false,
          connectedAt: null,
          disconnectedAt: null,
          disconnectReason: null,
          status: null,
          recordingId: null,
          hasReplay: false,
          // 셸 통합이 붙기 전까지는 셀 수 없다 — 0 이 아니라 모름이다.
          commandCount: null,
        });
        this.tabs.set(sessionId, {
          sessionProtocol: 'ssm-shell',
          awsTransport: 'ssm-shell',
          id: sessionId,
          stableId: sessionId,
          title: payload.title,
          source: "host",
          hostId: payload.hostId,
          sessionId,
          status: "connecting",
          lastEventAt: new Date().toISOString(),
        });
        this.awsServerProxySessions.set(sessionId, {
          socket,
          finalized: false,
          errorEmitted: false,
        });

        this.sendAwsServerProxyMessage(sessionId, {
          type: "start",
          payload: {
            hostId: payload.hostId,
            label: payload.hostLabel,
            profileName: "",
            region: payload.region,
            instanceId: payload.instanceId,
            cols: payload.cols,
            rows: payload.rows,
            env: payload.env,
            unsetEnv: payload.unsetEnv,
            shellKind: payload.shellKind,
          } satisfies AwsServerProxyStartPayload,
        });
        resolve({ sessionId });
      };

      socket.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(openTimeout);
          this.clearPendingStartupCommand(sessionId);
          reject(new Error(t("core.ssmProxyConnectFailed")));
          return;
        }
        this.emitAwsServerProxyEvent(
          sessionId,
          "error",
          t("core.ssmProxyConnectFailed"),
        );
      };

      socket.onmessage = (event) => {
        this.handleAwsServerProxyMessage(sessionId, event.data);
      };

      socket.onclose = () => {
        if (!settled) {
          settled = true;
          clearTimeout(openTimeout);
          this.clearPendingStartupCommand(sessionId);
          reject(new Error(t("core.ssmProxyClosed")));
          return;
        }
        this.handleAwsServerProxySocketClosed(sessionId);
      };
    });
  }

  private buildAwsServerProxyUrl(serverUrl: string, accessToken: string): string {
    const url = new URL("/api/aws-sessions/ws", serverUrl);
    url.searchParams.set("access_token", accessToken);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
  }

  private sendAwsServerProxyMessage(
    sessionId: string,
    message: Record<string, unknown>,
  ): boolean {
    const runtime = this.awsServerProxySessions.get(sessionId);
    if (!runtime || runtime.finalized || runtime.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    runtime.socket.send(JSON.stringify(message));
    return true;
  }

  private handleAwsServerProxyMessage(sessionId: string, rawData: unknown): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(String(rawData)) as Record<string, unknown>;
    } catch {
      this.emitAwsServerProxyEvent(
        sessionId,
        "error",
        t("core.ssmProxyParseFailed"),
      );
      return;
    }

    const type = typeof message.type === "string" ? message.type : "";
    if (type === "ready") {
      this.emitAwsServerProxyEvent(sessionId, "connected", "");
      return;
    }

    // 서버 프록시 SSM 세션의 keepalive RTT — 직결 세션과 동일한 latency 이벤트로
    // 흘려보내 탭 지연 인디케이터를 갱신한다.
    if (type === "latency") {
      const payload =
        message.payload && typeof message.payload === "object"
          ? (message.payload as Record<string, unknown>)
          : {};
      this.handleControlEvent({ type: "latency", sessionId, payload });
      return;
    }

    if (type === "output") {
      const dataBase64 = typeof message.dataBase64 === "string" ? message.dataBase64 : "";
      if (!dataBase64) {
        return;
      }
      try {
        this.broadcastStream(
          {
            type: "data",
            sessionId,
          },
          Uint8Array.from(Buffer.from(dataBase64, "base64")),
        );
      } catch {
        this.emitAwsServerProxyEvent(
          sessionId,
          "error",
          t("core.ssmProxyOutputParseFailed"),
        );
      }
      return;
    }

    if (
      type === "autocompleteCapability" ||
      type === "autocompleteSnapshot" ||
      type === "autocompleteShellState"
    ) {
      const requestId =
        typeof message.requestId === "string" ? message.requestId : undefined;
      const payload =
        message.payload && typeof message.payload === "object"
          ? (message.payload as Record<string, unknown>)
          : {};
      const eventType =
        type === "autocompleteCapability"
          ? "terminalAutocompleteCapability"
          : type === "autocompleteSnapshot"
            ? "terminalAutocompleteSnapshot"
            : "terminalAutocompleteShellState";
      this.handleControlEvent({
        type: eventType,
        requestId,
        sessionId,
        payload,
      });
      if (type === "autocompleteCapability" && requestId) {
        const pending = this.pendingAwsAutocompleteResponses.get(requestId);
        if (pending) {
          clearTimeout(pending.timeout);
          this.pendingAwsAutocompleteResponses.delete(requestId);
          pending.resolve();
        }
      }
      return;
    }

    if (type === "error") {
      const runtime = this.awsServerProxySessions.get(sessionId);
      if (runtime) {
        runtime.errorEmitted = true;
      }
      this.emitAwsServerProxyEvent(
        sessionId,
        "error",
        typeof message.message === "string"
          ? message.message
          : t("core.ssmProxyError"),
      );
      return;
    }

    if (type === "exit") {
      const runtime = this.awsServerProxySessions.get(sessionId);
      if (runtime) {
        runtime.finalized = true;
        this.awsServerProxySessions.delete(sessionId);
      }
      this.emitAwsServerProxyEvent(
        sessionId,
        "closed",
        typeof message.message === "string" ? message.message : t("core.ssmSessionClosed"),
      );
    }
  }

  private handleAwsServerProxySocketClosed(sessionId: string): void {
    const runtime = this.awsServerProxySessions.get(sessionId);
    if (!runtime || runtime.finalized) {
      return;
    }
    runtime.finalized = true;
    this.awsServerProxySessions.delete(sessionId);
    this.rejectPendingAwsAutocomplete(sessionId);

    if (runtime.errorEmitted) {
      return;
    }
    // 의도치 않은 웹소켓 단절(의도적 종료는 finalized 가드로 위에서 걸러짐).
    this.emitAwsServerProxyEvent(
      sessionId,
      "closed",
      t("core.ssmProxyClosed"),
      "transport",
    );
  }

  private closeAwsServerProxySession(sessionId: string, message: string): void {
    const runtime = this.awsServerProxySessions.get(sessionId);
    if (runtime && !runtime.finalized) {
      this.sendAwsServerProxyMessage(sessionId, { type: "close" });
      runtime.finalized = true;
      try {
        runtime.socket.close();
      } catch {
        // ignore close failures
      }
    }
    this.awsServerProxySessions.delete(sessionId);
    this.rejectPendingAwsAutocomplete(sessionId);
    this.emitAwsServerProxyEvent(sessionId, "closed", message, "client");
  }

  private rejectPendingAwsAutocomplete(sessionId: string): void {
    for (const [requestId, pending] of this.pendingAwsAutocompleteResponses) {
      if (pending.sessionId !== sessionId) {
        continue;
      }
      clearTimeout(pending.timeout);
      pending.reject(new Error("AWS SSM server proxy session closed"));
      this.pendingAwsAutocompleteResponses.delete(requestId);
    }
  }

  // reason은 ssh 경로의 ClosedPayload.Reason과 같은 재연결 판별 구분자다.
  // 프록시 이벤트는 여기서 직접 만들므로 클라이언트가 아는 종료 유형("client",
  // "transport")을 명시해, 렌더러가 사용자 닫기를 드롭으로 오인해 자동
  // 재연결하지 않게 한다.
  private emitAwsServerProxyEvent(
    sessionId: string,
    type: Extract<CoreEventType, "connected" | "error" | "closed">,
    message: string,
    reason?: "client" | "transport",
  ): void {
    this.handleControlEvent({
      type,
      sessionId,
      payload: reason ? { message, reason } : { message },
    });
  }

  async connectLocalSession(payload: {
    cols: number;
    rows: number;
    title: string;
    shellKind?: string;
    executable?: string;
    args?: string[];
    env?: Record<string, string>;
    unsetEnv?: string[];
    workingDirectory?: string | null;
    lifecycle?: {
      hostId: string;
      hostLabel: string;
      connectionDetails?: string | null;
      connectionKind: Extract<
        SessionConnectionKind,
        "local" | "aws-ecs-exec"
      >;
    };
  }): Promise<{ sessionId: string }> {
    await this.start();
    const sessionId = randomUUID();
    this.assignCurrentSessionOwner(sessionId);
    this.sessionTransportById.set(sessionId, "local-shell");
    if (payload.lifecycle) {
      this.sessionLifecycleById.set(sessionId, {
        hostId: payload.lifecycle.hostId,
        hostLabel: payload.lifecycle.hostLabel,
        title: payload.title,
        connectionDetails: payload.lifecycle.connectionDetails ?? null,
        connectionKind: payload.lifecycle.connectionKind,
        tmux: false,
        connectedAt: null,
        disconnectedAt: null,
        disconnectReason: null,
        status: null,
        recordingId: null,
        hasReplay: false,
        // 셸 통합이 붙기 전까지는 셀 수 없다 — 0 이 아니라 모름이다.
        commandCount: null,
      });
    }
    this.tabs.set(sessionId, {
      id: sessionId,
      stableId: sessionId,
      title: payload.title,
      source: "local",
      hostId: null,
      shellKind: payload.shellKind?.trim() || undefined,
      sessionId,
      status: "connecting",
      lastEventAt: new Date().toISOString(),
    });
    this.sendControl<ResolvedLocalConnectPayload>({
      id: randomUUID(),
      type: "localConnect",
      sessionId,
      payload: {
        cols: payload.cols,
        rows: payload.rows,
        title: payload.title,
        shellKind: payload.shellKind?.trim() || undefined,
        executable: payload.executable?.trim() || undefined,
        args: payload.args?.filter((value) => value.trim().length > 0),
        env: payload.env,
        unsetEnv: payload.unsetEnv,
        workingDirectory: payload.workingDirectory?.trim() || undefined,
      },
    });
    return { sessionId };
  }

  async connectSerialSession(
    payload: ResolvedSerialConnectPayload & {
      title: string;
      hostId: string;
      hostLabel: string;
    },
  ): Promise<{ sessionId: string }> {
    await this.start();
    const sessionId = randomUUID();
    this.assignCurrentSessionOwner(sessionId);
    this.sessionTransportById.set(sessionId, "serial");
    const targetDescription =
      payload.transport === "local"
        ? payload.devicePath ?? "Local serial port"
        : `${payload.transport} · ${payload.host ?? ""}:${payload.port ?? ""}`.replace(/:$/, "");
    this.sessionLifecycleById.set(sessionId, {
      hostId: payload.hostId,
      hostLabel: payload.hostLabel,
      title: payload.title,
      connectionDetails: targetDescription,
      connectionKind: "serial",
      tmux: false,
      connectedAt: null,
      disconnectedAt: null,
      disconnectReason: null,
      status: null,
      recordingId: null,
      hasReplay: false,
      // 셸 통합이 붙기 전까지는 셀 수 없다 — 0 이 아니라 모름이다.
      commandCount: null,
    });
    this.tabs.set(sessionId, {
      id: sessionId,
      stableId: sessionId,
      title: payload.title,
      source: "host",
      hostId: payload.hostId,
      sessionId,
      status: "connecting",
      lastEventAt: new Date().toISOString(),
    });
    this.sendControl<ResolvedSerialConnectPayload>({
      id: randomUUID(),
      type: "serialConnect",
      sessionId,
      payload,
    });
    return { sessionId };
  }

  async listSerialPorts(): Promise<SerialPortSummary[]> {
    await this.start();
    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "serialListPorts",
        payload: {} satisfies ResolvedSerialListPortsPayload,
      },
      ["serialPortsListed"],
    );
    if (!Array.isArray(response.ports)) {
      return [];
    }
    return response.ports.flatMap((entry) => {
      if (!entry || typeof entry !== "object") {
        return [];
      }
      const candidate = entry as Record<string, unknown>;
      const pathValue = typeof candidate.path === "string" ? candidate.path : "";
      if (!pathValue) {
        return [];
      }
      return [{
        path: pathValue,
        displayName:
          typeof candidate.displayName === "string" && candidate.displayName.trim()
            ? candidate.displayName
            : pathValue,
        manufacturer:
          typeof candidate.manufacturer === "string"
            ? candidate.manufacturer
            : null,
      }];
    });
  }

  async controlSerialSession(
    sessionId: string,
    payload: ResolvedSerialControlPayload,
  ): Promise<ResolvedSerialControlResult> {
    await this.start();
    const tab = this.tabs.get(sessionId);
    if (!tab) {
      throw new Error("Serial session not found");
    }
    if (this.sessionTransportById.get(sessionId) !== "serial") {
      throw new Error(t("core.serialOnly"));
    }

    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "serialControl",
        sessionId,
        payload,
      },
      ["serialControlCompleted"],
    );

    return {
      action:
        response.action === "break" ||
        response.action === "set-dtr" ||
        response.action === "set-rts"
          ? response.action
          : payload.action,
      enabled:
        typeof response.enabled === "boolean" ? response.enabled : payload.enabled,
    };
  }

  async probeHostKey(
    payload: ResolvedHostKeyProbePayload,
  ): Promise<HostKeyProbeResult> {
    await this.start();
    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "probeHostKey",
        payload,
      },
      ["hostKeyProbed"],
    );
    return {
      hostId: "",
      hostLabel: "",
      host: payload.host,
      port: payload.port,
      algorithm: String(response.algorithm ?? ""),
      publicKeyBase64: String(response.publicKeyBase64 ?? ""),
      fingerprintSha256: String(response.fingerprintSha256 ?? ""),
      status: "untrusted",
      existing: null,
    };
  }

  async inspectCertificate(
    certificateText: string,
  ): Promise<SshCertificateInfo> {
    await this.start();
    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "inspectCertificate",
        payload: {
          certificateText,
        } satisfies ResolvedCertificateInspectPayload,
      },
      ["certificateInspected"],
    );
    return {
      status:
        response.status === "expired" ||
        response.status === "not_yet_valid" ||
        response.status === "invalid"
          ? response.status
          : "valid",
      validAfter:
        typeof response.validAfter === "string" ? response.validAfter : null,
      validBefore:
        typeof response.validBefore === "string" ? response.validBefore : null,
      principals: Array.isArray(response.principals)
        ? response.principals.filter((value): value is string => typeof value === "string")
        : [],
      keyId: typeof response.keyId === "string" ? response.keyId : null,
      serial: typeof response.serial === "string" ? response.serial : null,
    };
  }

  async inspectPrivateKey(
    privateKeyPem: string,
    passphrase?: string,
  ): Promise<ResolvedPrivateKeyInspectResult> {
    await this.start();
    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "inspectPrivateKey",
        payload: {
          privateKeyPem,
          passphrase: passphrase || undefined,
        } satisfies ResolvedPrivateKeyInspectPayload,
      },
      ["privateKeyInspected"],
    );
    return {
      algorithm: String(response.algorithm ?? ""),
      publicKey: String(response.publicKey ?? ""),
      fingerprintSha256: String(response.fingerprintSha256 ?? ""),
    };
  }

  async generatePrivateKey(
    payload: ResolvedPrivateKeyGeneratePayload,
  ): Promise<ResolvedPrivateKeyGenerateResult> {
    await this.start();
    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "generatePrivateKey",
        payload,
      },
      ["privateKeyGenerated"],
    );
    return {
      algorithm: String(response.algorithm ?? ""),
      privateKeyPem: String(response.privateKeyPem ?? ""),
      publicKey: String(response.publicKey ?? ""),
      fingerprintSha256: String(response.fingerprintSha256 ?? ""),
      privateKeyEncrypted: response.privateKeyEncrypted === true,
      keyCurve:
        typeof response.keyCurve === "string" ? response.keyCurve : undefined,
      keyBits:
        typeof response.keyBits === "number" ? response.keyBits : undefined,
      privateKeyCipher:
        typeof response.privateKeyCipher === "string"
          ? response.privateKeyCipher
          : undefined,
      privateKeyKdfRounds:
        typeof response.privateKeyKdfRounds === "number"
          ? response.privateKeyKdfRounds
          : undefined,
    };
  }

  /**
   * correlationId 는 코어가 인증을 물을 때 그 물음에 달아 올릴 값이다.
   *
   * 세션 자리에 싣는 이유가 둘이다. 화면이 그것으로 설치 대화상자를 찾아 입력창을 띄우고,
   * 코어의 프레임 라우터가 같은 값으로 줄을 갈라서 사람을 기다리는 설치가 다른 요청을 막지 않는다.
   */
  async installAuthorizedKey(
    payload: ResolvedAuthorizedKeyInstallPayload,
    correlationId?: string,
  ): Promise<ResolvedAuthorizedKeyInstallResult> {
    await this.start();
    const response = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "installAuthorizedKey",
        sessionId: correlationId,
        payload,
      },
      ["authorizedKeyInstalled"],
      { timeoutMs: 30_000 },
    );
    return {
      status:
        response.status === "already-present" ? "already-present" : "installed",
    };
  }

  async startPortForward(
    payload: ResolvedPortForwardStartPayload & {
      ruleId: string;
      hostId: string;
      transport?: PortForwardTransport;
    },
  ): Promise<PortForwardRuntimeRecord> {
    this.assertHostStillPresent(payload.hostId);
    await this.start();
    const baseRuntime: PortForwardRuntimeRecord = {
      ruleId: payload.ruleId,
      hostId: payload.hostId,
      transport: payload.transport ?? "ssh",
      mode: payload.mode,
      method: "ssh-native",
      bindAddress: payload.bindAddress,
      bindPort: payload.bindPort,
      status: "starting",
      updatedAt: new Date().toISOString(),
    };
    this.portForwardDefinitions.set(payload.ruleId, {
      ruleId: payload.ruleId,
      hostId: payload.hostId,
      transport: payload.transport ?? "ssh",
      backendTransport: "ssh",
      mode: payload.mode,
      bindAddress: payload.bindAddress,
      bindPort: payload.bindPort,
    });
    this.portForwardRuntimes.set(payload.ruleId, baseRuntime);
    this.broadcastPortForwardEvent({ runtime: baseRuntime });
    void this.onPortForwardEvent?.({ runtime: baseRuntime });
    try {
      const response = await this.requestResponse<Record<string, unknown>>(
        {
          id: randomUUID(),
          type: "portForwardStart",
          endpointId: payload.ruleId,
          payload,
        },
        ["portForwardStarted"],
      );

      const runtime = this.buildForwardRuntime(
        payload.ruleId,
        response,
        "running",
      );
      this.portForwardRuntimes.set(payload.ruleId, runtime);
      this.broadcastPortForwardEvent({ runtime });
      return runtime;
    } finally {
      if (payload.sourceEndpointId) {
        this.containerEndpoints.delete(payload.sourceEndpointId);
      }
    }
  }

  async startSsmPortForward(
    payload: ResolvedSsmPortForwardStartPayload & {
      ruleId: string;
      hostId: string;
      transport?: PortForwardTransport;
    },
  ): Promise<PortForwardRuntimeRecord> {
    this.assertHostStillPresent(payload.hostId);
    await this.start();
    const baseRuntime: PortForwardRuntimeRecord = {
      ruleId: payload.ruleId,
      hostId: payload.hostId,
      transport: payload.transport ?? "aws-ssm",
      mode: "local",
      method: "ssm-remote-host",
      bindAddress: payload.bindAddress,
      bindPort: payload.bindPort,
      status: "starting",
      updatedAt: new Date().toISOString(),
    };
    this.portForwardDefinitions.set(payload.ruleId, {
      ruleId: payload.ruleId,
      hostId: payload.hostId,
      transport: payload.transport ?? "aws-ssm",
      backendTransport: "aws-ssm",
      mode: "local",
      bindAddress: payload.bindAddress,
      bindPort: payload.bindPort,
    });
    this.portForwardRuntimes.set(payload.ruleId, baseRuntime);
    this.broadcastPortForwardEvent({ runtime: baseRuntime });
    void this.onPortForwardEvent?.({ runtime: baseRuntime });

    const response = await this.sendSsmPortForwardStart(payload.ruleId, payload);

    const runtime = this.buildForwardRuntime(
      payload.ruleId,
      response,
      "running",
    );
    this.portForwardRuntimes.set(payload.ruleId, runtime);
    this.broadcastPortForwardEvent({ runtime });
    return runtime;
  }

  // Obtain an SSM data-channel token so ssh-core can open the WebSocket
  // itself. The issuer declines only in e2e-fake mode, where ssh-core
  // substitutes a fake runner instead of a real session.
  private async sendSsmPortForwardStart(
    ruleId: string,
    payload: ResolvedSsmPortForwardStartPayload,
  ): Promise<Record<string, unknown>> {
    const ssmSession = await this.issueSsmPortForwardToken?.(payload);
    const framePayload: ResolvedSsmPortForwardStartPayload = ssmSession
      ? {
          ...payload,
          streamUrl: ssmSession.streamUrl,
          tokenValue: ssmSession.tokenValue,
          ssmSessionId: ssmSession.sessionId,
        }
      : payload;

    return this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "ssmPortForwardStart",
        endpointId: ruleId,
        payload: framePayload,
      },
      ["portForwardStarted"],
    );
  }

  // Endpoint-scoped SSM tunnels (AWS SFTP, containers, container shells) share
  // the Go ssm-forward runtime with startSsmPortForward but skip the eager
  // definition/runtime registration and broadcasts. Asynchronous Go port-forward
  // events still flow through the common event routing, same as ECS tunnels.
  async startSsmTunnel(
    payload: ResolvedSsmPortForwardStartPayload & { ruleId: string },
  ): Promise<{ bindAddress: string; bindPort: number }> {
    await this.start();
    const response = await this.sendSsmPortForwardStart(payload.ruleId, payload);
    const bindAddress =
      typeof response.bindAddress === "string" && response.bindAddress
        ? response.bindAddress
        : payload.bindAddress;
    const bindPort =
      typeof response.bindPort === "number" && response.bindPort > 0
        ? response.bindPort
        : payload.bindPort;
    return { bindAddress, bindPort };
  }

  async stopSsmTunnel(ruleId: string): Promise<void> {
    // 종료 중이면 코어가 이미 이 터널을 접었다. 여기서 요청을 보내려 하면 닫힌 stdin 에 쓴다.
    if (!this.writableCoreStdin()) {
      return;
    }
    await this.requestResponse(
      {
        id: randomUUID(),
        type: "ssmPortForwardStop",
        endpointId: ruleId,
        payload: {},
      },
      ["portForwardStopped"],
    );
  }

  async stopPortForward(ruleId: string): Promise<void> {
    // 앱이 멈추는 까닭은 이번 멈춤에만 쓴다 — 실패해도 남기지 않는다(같은 규칙의 다음 멈춤에 묻어나지 않게).
    const notice = this.closeNotices.get(ruleId);
    try {
      await this.stopPortForwardWith(ruleId, notice);
    } finally {
      this.closeNotices.delete(ruleId);
    }
  }

  private async stopPortForwardWith(ruleId: string, notice: string | undefined): Promise<void> {
    if (!this.process) {
      this.portForwardDefinitions.delete(ruleId);
      this.portForwardRuntimes.delete(ruleId);
      return;
    }
    await this.start();
    const definition = this.portForwardDefinitions.get(ruleId);
    await this.requestResponse(
      {
        id: randomUUID(),
        type:
          definition?.backendTransport === "aws-ssm"
            ? "ssmPortForwardStop"
            : "portForwardStop",
        endpointId: ruleId,
        payload: {},
      },
      ["portForwardStopped"],
    );
    this.portForwardDefinitions.delete(ruleId);
    const runtime = this.portForwardRuntimes.get(ruleId);
    if (runtime) {
      this.portForwardRuntimes.set(ruleId, {
        ...runtime,
        status: "stopped",
        updatedAt: new Date().toISOString(),
        message: notice,
      });
      this.broadcastPortForwardEvent({
        runtime: this.portForwardRuntimes.get(ruleId)!,
      });
    }
  }

  async sftpConnect(
    payload: ResolvedSftpConnectPayload & {
      endpointId: string;
      title: string;
      hostId: string;
    },
  ): Promise<SftpEndpointSummary> {
    this.assertHostStillPresent(payload.hostId);
    this.assignCurrentSftpEndpointOwner(payload.endpointId);
    await this.start();
    const { endpointId, ...connectPayload } = payload;
    this.startSftpLifecycle(payload);
    const connecting = { kind: "sftp" as const, hostId: payload.hostId, notice: null as string | null };
    this.connectingEndpoints.set(endpointId, connecting);
    try {
      const requestId = randomUUID();
      const response = await this.requestResponse<{
        path: string;
        sudoStatus?: string;
        /** 옛 코어는 보내지 않는다 — 그때는 예전처럼 path 를 홈으로 본다. */
        homeResolved?: boolean;
      }>(
        {
          id: requestId,
          type: "sftpConnect",
          endpointId,
          payload: connectPayload,
        },
        ["sftpConnected"],
      );
      if (connecting.notice) {
        // 붙는 사이 팀에서 빠졌다. 끊기보다 코어가 먼저 붙었다 — 적지 않고 끊는다.
        void this.cancelConnectingEndpoint("sftp", endpointId);
        throw new HostGoneError(connecting.notice);
      }

      const summary: SftpEndpointSummary = {
        id: endpointId,
        kind: "remote",
        hostId: payload.hostId,
        title: payload.title,
        path: String(response.path ?? "/"),
        connectedAt: new Date().toISOString(),
        sudoStatus:
          typeof response.sudoStatus === "string"
            ? normalizeSftpSudoStatus(response.sudoStatus)
            : "unknown",
      };
      this.sftpEndpoints.set(endpointId, summary);
      if (response.homeResolved !== false && typeof response.path === "string" && response.path) {
        this.sftpHomes.set(endpointId, response.path);
      }
      this.markSftpLifecycleConnected(summary);
      void this.cleanupSftpPartialRecordsForHost(payload.hostId, endpointId);
      return summary;
    } catch (error) {
      if (connecting.notice) {
        // 팀에서 빠져 앱이 끊었다 — 실패가 아니라 닫힘이고, 코어의 취소 문구 대신 그 까닭으로 끝낸다.
        this.finalizeSftpLifecycle(endpointId, "closed", connecting.notice);
        throw new HostGoneError(connecting.notice);
      }
      if (error instanceof CoreResponseTimeoutError) {
        // 기다리기를 그만둔 것뿐이라 코어는 아직 붙는 중이다. 끊지 않으면 뒤늦게 붙은 연결이 앱이 꺼질 때까지 남는다.
        void this.cancelConnectingEndpoint("sftp", endpointId);
      }
      this.finalizeSftpLifecycle(endpointId, "error", toErrorMessage(error));
      throw error;
    } finally {
      if (this.connectingEndpoints.get(endpointId) === connecting) {
        this.connectingEndpoints.delete(endpointId);
      }
    }
  }

  /**
   * 붙는 중인 끝점을 코어에서 끊는다 — 코어는 붙는 중 작업과 그 물음을 함께 접는다(`starting.Cancel`). 아직 적히지 않은
   * 끝점이라 `sftpDisconnect` 를 쓰지 않는다(그것은 적힌 끝점만 끊는다).
   */
  private async cancelConnectingEndpoint(
    kind: "sftp" | "containers",
    endpointId: string,
  ): Promise<void> {
    if (kind === "containers") {
      await this.containersDisconnect(endpointId).catch(() => undefined);
      return;
    }
    try {
      await this.requestResponse(
        {
          id: randomUUID(),
          type: "sftpDisconnect",
          endpointId,
          payload: {},
        },
        ["sftpDisconnected"],
      );
    } catch {
      // 코어가 이미 내려갔으면 붙는 요청도 함께 끝났다.
    } finally {
      this.closeNotices.delete(endpointId);
    }
  }

  /**
   * 열린 SSH 세션의 연결 위에 SFTP 를 연다. 새로 로그인하지 않는다 — 접속할 때마다 OTP 를 묻는 호스트도 다시 묻지
   * 않는다(MCP 파일 작업·터미널 끌어다 놓기). 그 세션이 닫히면 코어가 이 SFTP 도 닫는다. 새 연결이 아니라서 SFTP
   * 연결 기록을 따로 남기지 않는다. SSH 연결이 없는 세션(mosh·SSM 셸 등)이면 실패한다 — 부른 쪽이 따로 연결한다.
   */
  async sftpAttach(input: {
    sessionId: string;
    endpointId: string;
    title: string;
  }): Promise<SftpEndpointSummary> {
    const tab = this.tabs.get(input.sessionId);
    if (!tab || tab.status !== "connected" || !tab.hostId) {
      throw new Error(t("core.sftpAttachUnavailable"));
    }
    this.assignCurrentSftpEndpointOwner(input.endpointId);
    await this.start();
    const response = await this.requestResponse<{
      path: string;
      sudoStatus?: string;
      homeResolved?: boolean;
    }>(
      {
        id: randomUUID(),
        type: "sftpAttach",
        endpointId: input.endpointId,
        payload: { sessionId: input.sessionId },
      },
      ["sftpConnected"],
    );
    const summary: SftpEndpointSummary = {
      id: input.endpointId,
      kind: "remote",
      hostId: tab.hostId,
      title: input.title,
      path: String(response.path ?? "/"),
      connectedAt: new Date().toISOString(),
      sudoStatus:
        typeof response.sudoStatus === "string"
          ? normalizeSftpSudoStatus(response.sudoStatus)
          : "unknown",
    };
    this.sftpEndpoints.set(input.endpointId, summary);
    this.attachedSftpEndpoints.add(input.endpointId);
    if (response.homeResolved !== false && typeof response.path === "string" && response.path) {
      this.sftpHomes.set(input.endpointId, response.path);
    }
    return summary;
  }

  /** 서버가 알려 준 SFTP 홈. 알려 주지 않았으면(코어가 "/" 로 시작했으면) 없다. */
  sftpHome(endpointId: string): string | undefined {
    return this.sftpHomes.get(endpointId);
  }

  /** 이 SFTP 끝점이 붙어 있는지(연결에 성공했고 아직 닫지 않았다). */
  isSftpEndpointOpen(endpointId: string): boolean {
    return this.sftpEndpoints.has(endpointId);
  }

  async sftpDisconnect(endpointId: string): Promise<void> {
    if (this.connectingEndpoints.get(endpointId)?.kind === "sftp") {
      await this.cancelConnectingEndpoint("sftp", endpointId);
    }
    if (!this.sftpEndpoints.has(endpointId)) {
      return;
    }
    await this.start();
    try {
      await this.requestResponse(
        {
          id: randomUUID(),
          type: "sftpDisconnect",
          endpointId,
          payload: {},
        },
        ["sftpDisconnected"],
      );
      this.sftpEndpoints.delete(endpointId);
      this.sftpHomes.delete(endpointId);
      this.finalizeSftpLifecycle(endpointId, "closed", this.closeNotices.get(endpointId) ?? null);
      this.sftpEndpointOwnerById.delete(endpointId);
    } catch (error) {
      this.finalizeSftpLifecycle(endpointId, "error", toErrorMessage(error));
      throw error;
    } finally {
      this.closeNotices.delete(endpointId);
    }
  }

  async sftpList(input: SftpListInput): Promise<DirectoryListing> {
    await this.start();
    try {
      const response = await this.requestResponse(
        {
          id: randomUUID(),
          type: "sftpList",
          endpointId: input.endpointId,
          payload: {
            path: input.path,
          },
        },
        ["sftpListed"],
      );

      const listing = toDirectoryListing(response);
      const endpoint = this.sftpEndpoints.get(input.endpointId);
      if (endpoint) {
        this.sftpEndpoints.set(input.endpointId, {
          ...endpoint,
          path: listing.path,
        });
      }
      this.recordSftpLifecycleVisit(input.endpointId, listing.path);
      return listing;
    } catch (error) {
      this.recordSftpLifecycleError(input.endpointId, error, input.path);
      throw error;
    }
  }

  async sftpMkdir(input: SftpMkdirInput): Promise<void> {
    await this.start();
    try {
      await this.requestResponse(
        {
          id: randomUUID(),
          type: "sftpMkdir",
          endpointId: input.endpointId,
          payload: input,
        },
        ["sftpAck"],
      );
      this.incrementSftpLifecycle(
        input.endpointId,
        { mkdirCount: 1 },
        { path: path.posix.join(input.path, input.name) },
      );
    } catch (error) {
      this.recordSftpLifecycleError(input.endpointId, error, input.path);
      throw error;
    }
  }

  async sftpRename(input: SftpRenameInput): Promise<void> {
    await this.start();
    try {
      await this.requestResponse(
        {
          id: randomUUID(),
          type: "sftpRename",
          endpointId: input.endpointId,
          payload: input,
        },
        ["sftpAck"],
      );
      this.incrementSftpLifecycle(
        input.endpointId,
        { renameCount: 1 },
        { path: input.path },
      );
    } catch (error) {
      this.recordSftpLifecycleError(input.endpointId, error, input.path);
      throw error;
    }
  }

  async sftpChmod(input: SftpChmodInput): Promise<void> {
    await this.start();
    try {
      await this.requestResponse(
        {
          id: randomUUID(),
          type: "sftpChmod",
          endpointId: input.endpointId,
          payload: input,
        },
        ["sftpAck"],
      );
      this.incrementSftpLifecycle(
        input.endpointId,
        { chmodCount: 1 },
        { path: input.path },
      );
    } catch (error) {
      this.recordSftpLifecycleError(input.endpointId, error, input.path);
      throw error;
    }
  }

  async sftpChown(input: SftpChownInput): Promise<void> {
    await this.start();
    try {
      await this.requestResponse(
        {
          id: randomUUID(),
          type: "sftpChown",
          endpointId: input.endpointId,
          payload: input,
        },
        ["sftpAck"],
      );
      this.incrementSftpLifecycle(
        input.endpointId,
        { chownCount: 1 },
        { path: input.path },
      );
    } catch (error) {
      this.recordSftpLifecycleError(input.endpointId, error, input.path);
      throw error;
    }
  }

  async sftpListPrincipals(
    input: SftpListPrincipalsInput,
  ): Promise<SftpPrincipal[]> {
    await this.start();
    const response = await this.requestResponse(
      {
        id: randomUUID(),
        type: "sftpListPrincipals",
        endpointId: input.endpointId,
        payload: input,
      },
      ["sftpPrincipalsListed"],
    );
    return toSftpPrincipals(response);
  }

  private async requestSftpDelete(input: SftpDeleteInput): Promise<void> {
    await this.start();
    await this.requestResponse(
      {
        id: randomUUID(),
        type: "sftpDelete",
        endpointId: input.endpointId,
        payload: input,
      },
      ["sftpAck"],
    );
  }

  async sftpDelete(input: SftpDeleteInput): Promise<void> {
    try {
      await this.requestSftpDelete(input);
      this.incrementSftpLifecycle(
        input.endpointId,
        { deleteCount: input.paths.length },
        { path: input.paths[0] ?? null },
      );
    } catch (error) {
      this.recordSftpLifecycleError(
        input.endpointId,
        error,
        input.paths[0] ?? null,
      );
      throw error;
    }
  }

  async sftpReadFile(input: SftpReadFileInput): Promise<SftpReadFileResult> {
    await this.start();
    try {
      const response = await this.requestResponse(
        {
          id: randomUUID(),
          type: "sftpReadFile",
          endpointId: input.endpointId,
          payload: { path: input.path },
        },
        ["sftpFileRead"],
        { timeoutMs: 30000 },
      );
      return toSftpFileRead(response);
    } catch (error) {
      this.recordSftpLifecycleError(input.endpointId, error, input.path);
      throw error;
    }
  }

  async sftpWriteFile(input: SftpWriteFileInput): Promise<void> {
    await this.start();
    try {
      await this.requestResponse(
        {
          id: randomUUID(),
          type: "sftpWriteFile",
          endpointId: input.endpointId,
          payload: input,
        },
        ["sftpAck"],
        { timeoutMs: 30000 },
      );
    } catch (error) {
      this.recordSftpLifecycleError(input.endpointId, error, input.path);
      throw error;
    }
  }

  private readonly privateTransfers = new Set<string>();
  private readonly privateTransferFailures = new Map<string, CoreTransferFailure>();
  readPrivateTransfer(id: string) {
    return this.privateTransfers.has(id) ? this.transferJobs.get(id) : undefined;
  }
  /** MCP 전송이 실패한 원인. 화면용 요약(errorMessage)이 아니라 코어가 준 코드·단계·원문 그대로다. */
  privateTransferFailure(id: string): CoreTransferFailure | undefined {
    return this.privateTransfers.has(id) ? this.privateTransferFailures.get(id) : undefined;
  }
  releasePrivateTransfer(id: string) {
    if (this.privateTransfers.delete(id)) {
      this.transferJobs.delete(id);
    }
    this.privateTransferFailures.delete(id);
  }
  async startSftpTransfer(input: TransferStartInput, exclusive = false, signal?: AbortSignal): Promise<TransferJob> {
    await this.start();
    signal?.throwIfAborted();
    const jobId = randomUUID();
    const now = new Date().toISOString();
    const job: TransferJob = {
      id: jobId,
      sourceLabel: this.describeTransferEndpoint(input.source),
      targetLabel: this.describeTransferEndpoint(input.target),
      itemCount: input.items.length,
      bytesTotal: input.items.reduce((sum, item) => sum + item.size, 0),
      bytesCompleted: 0,
      status: "queued",
      startedAt: now,
      updatedAt: now,
      request: input,
    };
    if (exclusive) this.privateTransfers.add(jobId);
    else this.assignCurrentTransferOwner(jobId);
    this.transferJobs.set(jobId, job);
    this.broadcastTransferEvent({ job });
    this.sendControl({
      id: randomUUID(),
      type: "sftpTransferStart",
      jobId,
      payload: exclusive ? { ...input, conflictResolution: "exclusive" } : input,
    });
    return job;
  }

  async cancelSftpTransfer(jobId: string): Promise<void> {
    const existing = this.transferJobs.get(jobId);
    if (!existing) {
      return;
    }
    await this.start();
    if (
      existing.status !== "completed" &&
      existing.status !== "failed" &&
      existing.status !== "cancelled"
    ) {
      const nextJob: TransferJob = {
        ...existing,
        status: "cancelling",
        etaSeconds: null,
        updatedAt: new Date().toISOString(),
      };
      this.transferJobs.set(jobId, nextJob);
      this.broadcastTransferEvent({ job: nextJob });
    }
    this.sendControl({
      id: randomUUID(),
      type: "sftpTransferCancel",
      jobId,
      payload: {},
    });
  }

  async pauseSftpTransfer(jobId: string): Promise<void> {
    const existing = this.transferJobs.get(jobId);
    if (!existing || existing.status !== "running") {
      return;
    }
    await this.start();
    const nextJob: TransferJob = {
      ...existing,
      status: "paused",
      etaSeconds: null,
      updatedAt: new Date().toISOString(),
    };
    this.transferJobs.set(jobId, nextJob);
    this.broadcastTransferEvent({ job: nextJob });
    this.sendControl({
      id: randomUUID(),
      type: "sftpTransferPause",
      jobId,
      payload: {},
    });
  }

  async resumeSftpTransfer(jobId: string): Promise<void> {
    const existing = this.transferJobs.get(jobId);
    if (!existing || existing.status !== "paused") {
      return;
    }
    await this.start();
    const nextJob: TransferJob = {
      ...existing,
      status: "running",
      updatedAt: new Date().toISOString(),
    };
    this.transferJobs.set(jobId, nextJob);
    this.broadcastTransferEvent({ job: nextJob });
    this.sendControl({
      id: randomUUID(),
      type: "sftpTransferResume",
      jobId,
      payload: {},
    });
  }

  // tmux pane sessionId(tmux:<controlSessionId>:<paneNum>)의 부모 control 세션 탭이
  // connected 인지 판정한다. pane 은 tabs 에 자기 항목이 없다.
  // sessionId 가 tmux 관련(control 세션 또는 pane 가상 세션)인지. 세션 녹화 제외 등에 쓴다.
  isTmuxSession(sessionId: string | undefined | null): boolean {
    if (!sessionId) {
      return false;
    }
    return (
      sessionId.startsWith("tmux:") || this.tmuxControlSessionIds.has(sessionId)
    );
  }

  private isTmuxControlConnected(paneSessionId: string): boolean {
    const controlSessionId = paneSessionId.slice(
      "tmux:".length,
      paneSessionId.lastIndexOf(":"),
    );
    const controlTab = this.tabs.get(controlSessionId);
    return !!controlTab && controlTab.status === "connected";
  }

  write(sessionId: string, data: string): void {
    // tmux control 세션 id 자체로 들어온 raw 입력은 버린다. control 세션은 -CC 채널이라
    // 터미널 입력을 받지 않으며(입력은 pane 으로 send-keys), 흡수 직전 control 터미널/
    // 자동완성이 보낸 stray write 를 코어로 보내면 "not a tmux pane session" 에러로
    // control 세션이 죽어 모든 pane 입력이 막힌다(freeze 근본 원인). 경계에서 차단.
    if (this.tmuxControlSessionIds.has(sessionId)) {
      return;
    }
    // tmux control mode pane(tmux:<controlSessionId>:<paneNum>)은 tabs에 자기 항목이
    // 없고, 연결 상태는 부모 control 세션 탭으로 판정한다.
    if (sessionId.startsWith("tmux:")) {
      const connected = this.isTmuxControlConnected(sessionId);
      if (!connected) {
        return;
      }
      this.sendStream({ type: "write", sessionId }, Buffer.from(data, "utf8"));
      return;
    }
    const tab = this.tabs.get(sessionId);
    // 아직 연결이 성립되지 않은 탭의 입력은 코어로 보내지 않아 "session not found" 오류를 막는다.
    if (!tab || tab.status !== "connected") {
      return;
    }
    const transport = this.sessionTransportById.get(sessionId);
    if (transport === "aws-ssm" || transport === "aws-ssm-server-proxy") {
      const controlSignal = resolveAwsSsmControlSignal(
        Buffer.from(data, "utf8"),
      );
      if (controlSignal) {
        this.sendControlSignal(sessionId, controlSignal);
        return;
      }
    }
    if (transport === "aws-ssm-server-proxy") {
      this.sendAwsServerProxyMessage(sessionId, {
        type: "input",
        dataBase64: Buffer.from(data, "utf8").toString("base64"),
      });
      return;
    }
    this.sendStream(
      {
        type: "write",
        sessionId,
      },
      Buffer.from(data, "utf8"),
    );
  }

  async prepareAutocomplete(sessionId: string): Promise<void> {
    await this.start();
    if (this.sessionTransportById.get(sessionId) === "aws-ssm-server-proxy") {
      return this.requestAwsServerProxyAutocomplete(sessionId, "autocompletePrepare");
    }
    await this.requestResponse(
      {
        id: randomUUID(),
        type: "terminalAutocompletePrepare",
        sessionId,
        payload: {},
      },
      ["terminalAutocompleteCapability"],
      { timeoutMs: this.autocompleteProbeTimeoutMs(sessionId) },
    );
  }

  // 직결 AWS SSM 세션도 ssh-core의 8초 프로브 예산을 그대로 타므로 SSM 계열만
  // 길게 기다린다. SSH/local은 ~2초 안에 응답하므로 짧은 상한을 유지해
  // 실패 시 입력 큐가 오래 잡혀 있지 않게 한다.
  private autocompleteProbeTimeoutMs(sessionId: string): number {
    return this.sessionTransportById.get(sessionId) === "aws-ssm"
      ? AWS_SSM_AUTOCOMPLETE_PROBE_TIMEOUT_MS
      : AUTOCOMPLETE_PREPARE_TIMEOUT_MS;
  }

  // autocomplete와 무관하게 셸 통합(OSC 7 cwd / OSC 133)만 설치한다(probe 없음).
  // 터미널 드롭 업로드의 cwd 인식이 autocomplete 설정에 휘둘리지 않도록 쓴다.
  async installShellIntegration(sessionId: string): Promise<void> {
    await this.start();
    if (this.sessionTransportById.get(sessionId) === "aws-ssm-server-proxy") {
      // server-proxy 세션은 코어 stdin 밖이라 기존 prepare 경로로 위임(probe 포함).
      try {
        await this.requestAwsServerProxyAutocomplete(
          sessionId,
          "autocompletePrepare",
        );
      } catch {
        // best-effort
      }
      return;
    }
    this.sendControl({
      id: randomUUID(),
      type: "terminalShellIntegrationInstall",
      sessionId,
      payload: {},
    });
  }

  // 서브셸(중첩 ssh·sudo su·docker exec) 진입 후 렌더러가 감지하면 호출된다. 코어가
  // 현재 포그라운드 셸의 프롬프트 안착을 기다렸다 OSC 133/7 훅을 다시 주입한다.
  // ssh/local 세션에만 효과가 있고 그 외 타입은 코어에서 no-op이다.
  // shell 은 렌더러가 실행된 명령에서 알아낸 셸 이름이다(모르면 undefined). 알면 코어가 그 셸
  // 전용 스크립트 한 줄만 보낸다 — fish 에 POSIX 겸용을 보내면 문법 오류가 화면에 뜬다.
  async reinjectShellIntegration(sessionId: string, shell?: string): Promise<void> {
    await this.start();
    this.sendControl({
      id: randomUUID(),
      type: "terminalShellIntegrationReinject",
      sessionId,
      payload: { shell: shell?.trim() || undefined },
    });
  }

  async refreshAutocomplete(sessionId: string): Promise<void> {
    await this.start();
    if (this.sessionTransportById.get(sessionId) === "aws-ssm-server-proxy") {
      return this.requestAwsServerProxyAutocomplete(sessionId, "autocompleteRefresh");
    }
    await this.requestResponse(
      {
        id: randomUUID(),
        type: "terminalAutocompleteRefresh",
        sessionId,
        payload: {},
      },
      ["terminalAutocompleteCapability"],
      { timeoutMs: this.autocompleteProbeTimeoutMs(sessionId) },
    );
  }

  async stopAutocomplete(sessionId: string): Promise<void> {
    if (this.sessionTransportById.get(sessionId) === "aws-ssm-server-proxy") {
      this.sendAwsServerProxyMessage(sessionId, { type: "autocompleteStop" });
      return;
    }
    if (!this.process) {
      return;
    }
    await this.requestResponse(
      {
        id: randomUUID(),
        type: "terminalAutocompleteStop",
        sessionId,
        payload: {},
      },
      ["terminalAutocompleteCapability"],
      { timeoutMs: 1500 },
    );
  }

  async queryCompletion(
    sessionId: string,
    command: string,
    options?: { background?: boolean; elevate?: boolean },
  ): Promise<CoreCompletionResult> {
    await this.start();
    // 동적 완성은 보조 채널이 있는 전송에서만 지원한다(SSH/local). SSM 계열은 단일 PTY라 미지원이며,
    // 호출되더라도 원격을 건드리지 않고 빈 결과로 조용히 degrade한다.
    // tmux control mode pane(가상 세션)은 transport 맵에 없지만, control 세션의 SSH client
    // 보조 exec 채널로 완성 명령을 돌릴 수 있으므로 허용한다(generator/path 완성). 없으면
    // 기본(스냅샷) 완성만 되고 동적 완성이 통째로 빠졌다.
    const transport = this.sessionTransportById.get(sessionId);
    const isTmuxPane =
      sessionId.startsWith("tmux:") && this.isTmuxControlConnected(sessionId);
    if (transport !== "ssh" && transport !== "local-shell" && !isTmuxPane) {
      return { stdout: "", exitCode: COMPLETION_EXIT_UNKNOWN, stderr: "" };
    }
    const background = options?.background ?? false;
    const response = await this.requestResponse<{
      stdout?: string;
      truncated?: boolean;
      failed?: boolean;
      exitCode?: number;
      stderr?: string;
    }>(
      {
        id: randomUUID(),
        type: "terminalCompletionQuery",
        sessionId,
        // background 는 "사람이 이 결과를 기다리지 않는다"는 뜻이다(세션 패널의 도커·호스트 지표
        // 폴링). 코어가 그런 질의를 두 번째 보조 채널에 태워, 몇 초씩 걸리는 폴링 뒤에
        // 자동완성이 줄 서지 않게 하고, 타임아웃 예산도 더 크게 잡는다.
        payload: { command, background, elevate: options?.elevate ?? false },
      },
      ["terminalCompletionResult"],
      {
        timeoutMs: background
          ? TERMINAL_COMPLETION_BACKGROUND_TIMEOUT_MS
          : TERMINAL_COMPLETION_QUERY_TIMEOUT_MS,
      },
    );
    // 왕복이 아예 실패한 것과 명령이 아무것도 안 찍은 것은 다르다. 둘 다 빈 문자열로 돌려주던
    // 탓에, 시간이 초과된 `docker ps` 가 "컨테이너 없음" 으로 그려졌다(그리고 실패가 아니니
    // 물러나지도 않았다). 실패는 실패로 던지고 무엇으로 볼지는 호출부가 정한다.
    if (response.failed) {
      throw new Error(
        `보조 채널에서 명령을 끝내지 못했습니다(sessionId=${sessionId}).`,
      );
    }
    return {
      stdout: typeof response.stdout === "string" ? response.stdout : "",
      // 코어가 상태를 못 실은 경로(옛 코어·폴백)는 "모름" 으로 둔다 — 성공으로도 실패로도
      // 접지 않는다.
      exitCode:
        typeof response.exitCode === "number"
          ? response.exitCode
          : COMPLETION_EXIT_UNKNOWN,
      stderr: typeof response.stderr === "string" ? response.stderr : "",
    };
  }

  /**
   * 이 기계의 자원을 코어가 직접 읽어 온다(로컬 세션 전용).
   *
   * 로컬 터미널의 "호스트" 는 앱이 도는 바로 그 기계라, 원격처럼 셸에 물어볼 것이 없다.
   * Windows 에는 애초에 그 POSIX 스크립트를 돌릴 셸이 없어 자원 섹션이 통째로 비어 있었다.
   *
   * `supported: false` 는 실패가 아니라 답이다 — 이 플랫폼(유닉스)이나 이 세션 유형에서는
   * 네이티브로 읽지 않는다는 뜻이고, 호출부는 셸 경로로 돌아가면 된다.
   */
  async collectHostMetrics(
    sessionId: string,
    options?: { processLimit?: number; system?: boolean },
  ): Promise<{ supported: boolean; sample: unknown | null }> {
    await this.start();
    if (this.sessionTransportById.get(sessionId) !== "local-shell") {
      return { supported: false, sample: null };
    }
    const response = await this.requestResponse<{
      supported?: boolean;
      sample?: unknown;
      error?: string;
    }>(
      {
        id: randomUUID(),
        type: "hostMetricsQuery",
        sessionId,
        payload: {
          processLimit: options?.processLimit ?? 0,
          system: options?.system ?? false,
        },
      },
      ["hostMetricsResult"],
      { timeoutMs: TERMINAL_COMPLETION_BACKGROUND_TIMEOUT_MS },
    );
    if (response.error) {
      throw new Error(response.error);
    }
    if (!response.supported || response.sample == null) {
      return { supported: false, sample: null };
    }
    return { supported: true, sample: response.sample };
  }

  // AI 어시스턴트의 run_command 도구용. 세션의 기존 ssh.Client에 별도 exec 채널을 열어(사용자 PTY와 분리)
  // 명령을 실행하고 stdout/stderr/exit 를 돌려준다. exec 자체가 불가한 세션/상황이면 throw(도구가 잡아
  // 모델에 isError 로 전달). Go 코어가 최종 capability 게이트(비-SSH 세션은 error 페이로드로 응답).
  async runCommand(
    sessionId: string,
    command: string,
    // sudo 면 코어가 명령 전체를 root 로 돌린다(MCP). 비밀번호가 필요하면 그 세션이 비밀번호로 붙었을 때
    // 그 비밀번호를 한 번 되물린다 — 원격의 명령줄에는 남지 않는다. sudoPassword 는 사용자가 방금 친 sudo
    // 비밀번호다(접속 비밀번호 대신 넣고, 받아들여지면 그 연결 동안 기억한다).
    // onOutput 을 주면 코어가 실행 중에도 출력을 조금씩 보낸다(MCP). 조각은 바이트 그대로다(글자가 조각 사이에서
    // 갈릴 수 있다). skipped 는 그 조각 앞에서 코어가 너무 많아 보내지 않은 바이트 수다. 결과는 예전 그대로다.
    options?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      sudo?: boolean;
      sudoPassword?: string;
      onOutput?: (stream: 0 | 1, data: Buffer, skipped: number) => void;
    },
  ): Promise<CoreRunCommandResult> {
    await this.start();
    options?.signal?.throwIfAborted();
    const id = randomUUID();
    const cancel = () => { if (this.writableCoreStdin()) this.sendControl({ id, type: "cancelRunCommand", payload: {}, sessionId }); };
    options?.signal?.addEventListener("abort", cancel, {once:true});
    const commandTimeoutMs = options?.timeoutMs ?? AI_RUN_COMMAND_DEFAULT_TIMEOUT_MS;
    const response = await this.requestResponse<{
      stdout?: string;
      stderr?: string;
      exitCode?: number;
      truncated?: boolean;
      error?: string;
      stdoutTruncated?: boolean;
      stdoutTail?: string;
      stdoutBytes?: number;
      stderrTruncated?: boolean;
      stderrTail?: string;
      stderrBytes?: number;
      stopped?: boolean;
    }>(
      {
        id,
        type: "runCommand",
        sessionId,
        payload: {
          command,
          timeoutMs: commandTimeoutMs,
          ...(options?.sudo ? { sudo: true } : {}),
          ...(options?.sudo && options.sudoPassword ? { sudoPassword: options.sudoPassword } : {}),
          ...(options?.onOutput ? { stream: true } : {}),
        },
      },
      options?.onOutput ? ["runCommandOutput", "runCommandResult"] : ["runCommandResult"],
      {
        timeoutMs: commandTimeoutMs + 5_000,
        ...(options?.onOutput
          ? {
              // 출력 조각은 stream 이 있다. 결과에는 없다 — 결과가 와야 끝이다.
              onProgress: (payload: Record<string, unknown>) => {
                if (typeof payload.stream !== "string" || typeof payload.data !== "string") return;
                options.onOutput?.(
                  payload.stream === "stderr" ? 1 : 0,
                  Buffer.from(payload.data, "base64"),
                  typeof payload.skipped === "number" && payload.skipped > 0 ? payload.skipped : 0,
                );
              },
              isTerminal: (payload: Record<string, unknown>) => typeof payload.stream !== "string",
            }
          : {}),
      },
    ).finally(() => options?.signal?.removeEventListener("abort", cancel));
    if (typeof response.error === "string" && response.error.length > 0) {
      // sudo 가 명령을 시작하지 못했을 때는 sudo 가 남긴 말(stderr)이 원인이다 — 오류에 함께 싣는다. stopped 는 취소·시간
      // 초과로 그만둔 명령이 원격에서 멈춘 것을 코어가 확인했다는 뜻이다.
      throw Object.assign(new Error(response.error), {
        stderr: typeof response.stderr === "string" ? response.stderr : "",
        stopped: response.stopped === true,
      });
    }
    const result: CoreRunCommandResult = {
      stdout: typeof response.stdout === "string" ? response.stdout : "",
      stderr: typeof response.stderr === "string" ? response.stderr : "",
      exitCode: typeof response.exitCode === "number" ? response.exitCode : -1,
      truncated: response.truncated === true,
    };
    // 새 코어는 상한을 넘은 스트림에만 표시·끝부분·전체 길이를 싣는다. 모양이 맞는 값만 옮긴다.
    if (response.stdoutTruncated === true) {
      result.stdoutTruncated = true;
      if (typeof response.stdoutTail === "string") result.stdoutTail = response.stdoutTail;
      if (isCoreByteCount(response.stdoutBytes)) result.stdoutBytes = response.stdoutBytes;
    }
    if (response.stderrTruncated === true) {
      result.stderrTruncated = true;
      if (typeof response.stderrTail === "string") result.stderrTail = response.stderrTail;
      if (isCoreByteCount(response.stderrBytes)) result.stderrBytes = response.stderrBytes;
    }
    return result;
  }

  getSessionTransport(sessionId: string): SessionTransport | undefined {
    return this.sessionTransportById.get(sessionId);
  }

  // AI run_in_terminal: 사용자의 활성 PTY 에 명령+Enter 를 입력하고, 나온 출력을 캡처해 돌려준다.
  // quietMs 동안 새 출력이 없거나 · maxMs 초과 · 크기 상한 도달 중 먼저 오는 것에서 멈춘다.
  // 스트리밍/장기 실행(docker logs -f 등)은 maxMs 로 잘려 running:true 로 반환(모델이 무한 대기 안 함).
  async runInTerminalCapture(
    sessionId: string,
    command: string,
    opts?: { quietMs?: number; maxMs?: number; maxBytes?: number },
  ): Promise<{ output: string; running: boolean }> {
    await this.start();
    const quietMs = opts?.quietMs ?? 800;
    const maxMs = opts?.maxMs ?? 12_000;
    const maxBytes = opts?.maxBytes ?? 200_000;
    const capture = {
      chunks: [] as Uint8Array[],
      bytes: 0,
      maxBytes,
      lastAt: Date.now(),
      truncated: false,
    };
    this.terminalCaptures.set(sessionId, capture);
    const startedAt = Date.now();
    try {
      this.writeBinary(sessionId, new TextEncoder().encode(`${command}\r`));
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          const now = Date.now();
          const quiet = capture.bytes > 0 && now - capture.lastAt >= quietMs;
          if (quiet || now - startedAt >= maxMs || capture.truncated) {
            clearInterval(timer);
            resolve();
          }
        }, 150);
      });
    } finally {
      this.terminalCaptures.delete(sessionId);
    }
    const running = capture.truncated || Date.now() - startedAt >= maxMs;
    const raw = Buffer.concat(capture.chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
    return { output: stripTerminalNoise(raw), running };
  }

  private requestAwsServerProxyAutocomplete(
    sessionId: string,
    type: "autocompletePrepare" | "autocompleteRefresh",
  ): Promise<void> {
    const requestId = randomUUID();
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingAwsAutocompleteResponses.delete(requestId);
        reject(new Error("Timed out waiting for AWS SSM autocomplete probe"));
      }, AWS_SSM_AUTOCOMPLETE_PROBE_TIMEOUT_MS);
      this.pendingAwsAutocompleteResponses.set(requestId, {
        sessionId,
        resolve,
        reject,
        timeout,
      });
      if (!this.sendAwsServerProxyMessage(sessionId, { type, requestId })) {
        clearTimeout(timeout);
        this.pendingAwsAutocompleteResponses.delete(requestId);
        reject(new Error("AWS SSM server proxy session is unavailable"));
      }
    });
  }

  writeBinary(sessionId: string, data: Uint8Array): void {
    // tmux pane 은 부모 control 세션 탭으로 연결 상태를 판정한다(write 와 동일).
    if (sessionId.startsWith("tmux:")) {
      if (!this.isTmuxControlConnected(sessionId)) {
        return;
      }
      this.sendStream({ type: "write", sessionId }, data);
      return;
    }
    const tab = this.tabs.get(sessionId);
    // 마우스 보고 등 raw 입력도 연결 완료 이후에만 전달한다.
    if (!tab || tab.status !== "connected") {
      return;
    }
    const transport = this.sessionTransportById.get(sessionId);
    if (transport === "aws-ssm" || transport === "aws-ssm-server-proxy") {
      const controlSignal = resolveAwsSsmControlSignal(data);
      if (controlSignal) {
        this.sendControlSignal(sessionId, controlSignal);
        return;
      }
    }
    if (transport === "aws-ssm-server-proxy") {
      this.sendAwsServerProxyMessage(sessionId, {
        type: "input",
        dataBase64: Buffer.from(data).toString("base64"),
      });
      return;
    }
    this.sendStream(
      {
        type: "write",
        sessionId,
      },
      data,
    );
  }

  sendControlSignal(
    sessionId: string,
    signal: SessionShareControlSignal,
  ): void {
    const tab = this.tabs.get(sessionId);
    if (!tab || tab.status !== "connected") {
      return;
    }
    const transport = this.sessionTransportById.get(sessionId);
    if (transport === "aws-ssm-server-proxy") {
      this.sendAwsServerProxyMessage(sessionId, {
        type: "controlSignal",
        signal,
      });
      return;
    }
    if (transport !== "aws-ssm") {
      return;
    }

    this.sendControl<ControlSignalPayload>({
      id: randomUUID(),
      type: "controlSignal",
      sessionId,
      payload: {
        signal,
      },
    });
  }

  /**
   * 출력 흐름 제어를 코어에 전한다. 렌더러가 세션 출력을 구독하면
   * start, 처리한 만큼 ack(0 이면 "아직 처리 중"), 구독을 끊으면 stop 이 온다. 코어는 화면이 처리하지
   * 못한 출력이 1MB 를 넘으면 그 세션의 읽기를 멈춰, 출력하던 프로그램이 기다리게 한다.
   *
   * tmux 창(`tmux:…`)은 모든 창이 채널 하나라 읽기를 멈출 수 없어, 코어가 그 창만 tmux 에게 멈추라고
   * 말한다. tmux 제어 세션 자체에는 출력이 없고, Dolgate 서버를 거치는 AWS 세션은 출력이 코어를 거치지
   * 않아 보내지 않는다(다른 종류는 코어가 거른다). 코어가 없으면 조용히 버린다 — 이 신호를 기다리는
   * 쪽은 없고, 코어가 다시 뜨면 세션도 새로 열린다.
   */
  flowStart(sessionId: string): void {
    // 가린 세션(MCP 가 쓰는 연결)의 출력은 창에 가지 않는다 — 창의 답을 기다리게 하면 출력이 멈춘다.
    if (this.hiddenSessions.has(sessionId)) return;
    this.sendFlowControl("flowStart", sessionId, {});
  }

  flowAck(sessionId: string, bytes: number): void {
    this.sendFlowControl("flowAck", sessionId, { bytes });
  }

  flowStop(sessionId: string): void {
    this.sendFlowControl("flowStop", sessionId, {});
  }

  /** 구독한 창이 숨었다(hidden)·다시 보인다. 숨은 동안 코어는 렌더러의 답이 뜸해도 멈춘 채 기다린다. */
  flowVisibility(sessionId: string, hidden: boolean): void {
    this.sendFlowControl("flowVisibility", sessionId, { hidden });
  }

  private sendFlowControl(
    type: "flowStart" | "flowAck" | "flowStop" | "flowVisibility",
    sessionId: string,
    payload: Record<string, unknown>,
  ): void {
    if (this.tmuxControlSessionIds.has(sessionId) || this.awsServerProxySessions.has(sessionId)) {
      return;
    }
    if (!this.writableCoreStdin()) {
      return;
    }
    this.sendControl({ id: randomUUID(), type, sessionId, payload });
  }

  resize(sessionId: string, cols: number, rows: number): void {
    if (sessionId.startsWith("tmux:")) {
      if (!this.isTmuxControlConnected(sessionId)) {
        return;
      }
    } else {
      const tab = this.tabs.get(sessionId);
      if (!tab) {
        return;
      }
    }
    // 숨겨진 패널이나 과도한 observer 발화로 들어온 무효/중복 resize는 main에서 한 번 더 걸러준다.
    if (cols <= 0 || rows <= 0) {
      return;
    }
    const nextSize = { cols, rows };
    const desiredSize = this.desiredResizeBySession.get(sessionId);
    if (desiredSize?.cols === cols && desiredSize.rows === rows) {
      this.flushResizeIfReady(sessionId);
      return;
    }
    this.desiredResizeBySession.set(sessionId, nextSize);
    this.flushResizeIfReady(sessionId);
  }

  private flushResizeIfReady(sessionId: string): void {
    if (sessionId.startsWith("tmux:")) {
      if (!this.isTmuxControlConnected(sessionId)) {
        return;
      }
    } else {
      const tab = this.tabs.get(sessionId);
      if (!tab || tab.status !== "connected") {
        return;
      }
    }

    const desiredSize = this.desiredResizeBySession.get(sessionId);
    if (!desiredSize) {
      return;
    }

    const sentSize = this.sentResizeBySession.get(sessionId);
    if (
      sentSize?.cols === desiredSize.cols &&
      sentSize.rows === desiredSize.rows
    ) {
      return;
    }

    this.sentResizeBySession.set(sessionId, desiredSize);
    if (this.sessionTransportById.get(sessionId) === "aws-ssm-server-proxy") {
      this.sendAwsServerProxyMessage(sessionId, {
        type: "resize",
        cols: desiredSize.cols,
        rows: desiredSize.rows,
      });
      return;
    }
    this.sendControl({
      id: randomUUID(),
      type: "resize",
      sessionId,
      payload: desiredSize,
    });
  }

  // 윈도우를 닫으면(Cmd+W; 앱은 유지) 모든 터미널 세션을 끊어 재오픈 시 깨끗하게 시작한다.
  // 어중간하게 복원돼 tmux 윈도우 이름/세션 목록 같은 메타데이터만 비는 상태를 방지한다.
  // (포트포워딩·SFTP·컨테이너 등 비-터미널 리소스는 별도 맵이라 건드리지 않는다.)
  // 가린 세션(MCP 가 쓰는 연결)은 창에 보이지 않으니 남긴다 — 앱을 끝내면 함께 닫힌다.
  disconnectAllSessions(): void {
    for (const sessionId of Array.from(this.tabs.keys())) {
      if (!this.hiddenSessions.has(sessionId)) this.disconnect(sessionId);
    }
  }

  /**
   * 이 호스트들의 연결을 모두 닫는다 — 터미널(탭)·SFTP·컨테이너·포워딩. 팀에서 빠지면 그 팀 호스트의 것을
   * 닫는다(팀 볼트를 지우기 전에 부른다). notice 는 화면이 그 자리에 보일 까닭이자 기록의 끊긴 까닭이다.
   * 닫기를 건 연결 수를 돌려준다.
   */
  closeHostConnections(hostIds: ReadonlySet<string>, notice: string): number {
    for (const hostId of hostIds) {
      this.goneHostNotices.set(hostId, notice);
    }
    let closed = 0;
    for (const [sessionId, tab] of Array.from(this.tabs)) {
      if (tab.hostId && hostIds.has(tab.hostId)) {
        this.closeNotices.set(sessionId, notice);
        this.disconnect(sessionId);
        closed += 1;
      }
    }
    for (const [endpointId, endpoint] of Array.from(this.sftpEndpoints)) {
      if (hostIds.has(endpoint.hostId)) {
        this.closeNotices.set(endpointId, notice);
        void this.sftpDisconnect(endpointId).catch(() => undefined);
        closed += 1;
      }
    }
    for (const [endpointId, endpoint] of Array.from(this.containerEndpoints)) {
      if (hostIds.has(endpoint.hostId)) {
        this.closeNotices.set(endpointId, notice);
        void this.containersDisconnect(endpointId).catch(() => undefined);
        closed += 1;
      }
    }
    // 붙는 중인 SFTP·컨테이너 — 위의 표에는 '붙었다' 뒤에야 오른다. 그대로 두면 호스트 키 물음에 답하거나 느린 서버가 답한
    // 뒤 빠진 팀 호스트에 붙는다. 코어에 끊기를 보내면 붙는 중 작업과 물음까지 접힌다.
    for (const [endpointId, connecting] of Array.from(this.connectingEndpoints)) {
      if (hostIds.has(connecting.hostId) && !connecting.notice) {
        connecting.notice = notice;
        this.closeNotices.set(endpointId, notice);
        void this.cancelConnectingEndpoint(connecting.kind, endpointId);
        closed += 1;
      }
    }
    for (const runtime of this.listPortForwardRuntimes()) {
      if (hostIds.has(runtime.hostId) && (runtime.status === "starting" || runtime.status === "running")) {
        this.closeNotices.set(runtime.ruleId, notice);
        void this.stopPortForward(runtime.ruleId).catch(() => undefined);
        closed += 1;
      }
    }
    return closed;
  }

  /** 다이얼 직전 확인에 쓸 '호스트가 볼트에 있는가'를 단다(메인이 볼트 목록으로). */
  setHostPresence(isPresent: (hostId: string) => boolean): void {
    this.hostPresent = isPresent;
  }

  /**
   * 다이얼 직전 — 그 호스트가 볼트에서 사라졌으면 붙지 않는다. 팀에서 빠져 닫은 호스트면 그 까닭으로, 아니면(지움)
   * IPC 와 같은 'Host not found' 로 멈춘다. 호스트가 없는 연결(로컬 셸·시리얼)은 보지 않는다.
   */
  private assertHostStillPresent(hostId: string | null | undefined): void {
    if (!hostId || !this.hostPresent || this.hostPresent(hostId)) {
      return;
    }
    throw new HostGoneError(this.goneHostNotices.get(hostId) ?? "Host not found");
  }

  /**
   * 앱이 닫는 연결의 닫힘 이벤트에 그 까닭을 싣는다. 까닭이 없으면 그대로다. 붙는 중에 끊은 끝점은 끊김과 붙는 요청의 오류가
   * 순서 없이 오므로, 그 요청이 끝날 때까지 끝점에 남긴 까닭도 본다.
   */
  private withCloseNotice(
    event: CoreEvent<Record<string, unknown>>,
    id: string | undefined,
  ): CoreEvent<Record<string, unknown>> {
    const notice = id
      ? (this.closeNotices.get(id) ?? this.connectingEndpoints.get(id)?.notice ?? undefined)
      : undefined;
    return notice ? { ...event, payload: { ...event.payload, message: notice, closedNotice: notice } } : event;
  }

  /** 임시 컨테이너 터널의 주인을 기록한다. 시작한 IPC 가 부른다. */
  registerContainerTunnelOwner(
    ruleId: string,
    owner: { ownerWebContentsId?: number | null; sessionId?: string | null },
  ): void {
    this.containerTunnelOwners.set(ruleId, {
      ownerWebContentsId: owner.ownerWebContentsId ?? null,
      sessionId: owner.sessionId ?? null,
    });
  }

  /**
   * 그 규칙이 임시 컨테이너 터널로 등록돼 있는지, 주인이 누구인지 돌려준다. 없으면 null.
   *
   * 정지 IPC 가 이걸 먼저 본다 — `stopPortForward` 는 **모든 포워딩의 공용 정지 함수**라,
   * 확인 없이 부르면 저장해 둔 SSH 규칙이 컨테이너 통로를 통해 꺼질 수 있다.
   */
  getContainerTunnelOwner(
    ruleId: string,
  ): { ownerWebContentsId: number | null; sessionId: string | null } | null {
    return this.containerTunnelOwners.get(ruleId) ?? null;
  }

  /** 정지시킨 뒤(또는 남의 손으로 끝난 뒤) 기록을 지운다. */
  releaseContainerTunnelOwner(ruleId: string): void {
    this.containerTunnelOwners.delete(ruleId);
  }

  /** 창이 닫혔다 — 그 창이 연 임시 터널을 전부 정지시킨다. */
  async stopContainerTunnelsOwnedBy(ownerWebContentsId: number): Promise<void> {
    await this.stopContainerTunnelsWhere(
      (owner) => owner.ownerWebContentsId === ownerWebContentsId,
    );
  }

  /** 세션이 끝났다 — 그 세션이 연 임시 터널을 전부 정지시킨다. */
  async stopContainerTunnelsForSession(sessionId: string): Promise<void> {
    await this.stopContainerTunnelsWhere((owner) => owner.sessionId === sessionId);
  }

  private async stopContainerTunnelsWhere(
    matches: (owner: { ownerWebContentsId: number | null; sessionId: string | null }) => boolean,
  ): Promise<void> {
    const ruleIds = Array.from(this.containerTunnelOwners)
      .filter(([, owner]) => matches(owner))
      .map(([ruleId]) => ruleId);
    for (const ruleId of ruleIds) {
      this.containerTunnelOwners.delete(ruleId);
      await this.stopPortForward(ruleId).catch(() => undefined);
    }
  }

  disconnectSessionsOwnedBy(ownerWebContentsId: number): void {
    for (const [sessionId, ownerId] of Array.from(this.sessionOwnerById)) {
      // 가린 세션(MCP 가 쓰는 연결)은 창의 것이 아니다 — 창을 닫아도 에이전트의 일은 이어진다.
      if (ownerId === ownerWebContentsId && !this.hiddenSessions.has(sessionId)) {
        this.disconnect(sessionId);
      }
    }
  }

  private async disconnectSftpResourcesOwnedBy(
    ownerWebContentsId: number,
  ): Promise<void> {
    const activeTransferJobIds = Array.from(this.transferOwnerById)
      .filter(([, ownerId]) => ownerId === ownerWebContentsId)
      .map(([jobId]) => jobId)
      .filter((jobId) => {
        const status = this.transferJobs.get(jobId)?.status;
        return (
          status !== undefined &&
          status !== "completed" &&
          status !== "failed" &&
          status !== "cancelled"
        );
      });
    for (const jobId of activeTransferJobIds) {
      await this.cancelSftpTransfer(jobId).catch(() => undefined);
    }
    for (const [jobId, ownerId] of Array.from(this.transferOwnerById)) {
      if (ownerId !== ownerWebContentsId) {
        continue;
      }
      const status = this.transferJobs.get(jobId)?.status;
      if (
        status === "completed" ||
        status === "failed" ||
        status === "cancelled"
      ) {
        this.transferOwnerById.delete(jobId);
      }
    }

    const endpointIds = Array.from(this.sftpEndpointOwnerById)
      .filter(([, ownerId]) => ownerId === ownerWebContentsId)
      .map(([endpointId]) => endpointId);
    for (const endpointId of endpointIds) {
      try {
        await this.sftpDisconnect(endpointId);
      } catch {
        // The owning window is already gone; shutdown cleanup is best-effort.
      } finally {
        this.releaseSftpEndpointOwner(endpointId, ownerWebContentsId);
      }
    }
  }

  private async releaseContainerSubscriptionsOwnedBy(
    ownerWebContentsId: number,
  ): Promise<void> {
    const endpointIds = Array.from(this.containerSubscriberIdsByEndpoint)
      .filter(([, subscribers]) => subscribers.has(ownerWebContentsId))
      .map(([endpointId]) => endpointId);
    for (const endpointId of endpointIds) {
      const { remainingSubscribers } = this.releaseContainerSubscriber(
        endpointId,
        ownerWebContentsId,
      );
      if (remainingSubscribers > 0) {
        continue;
      }
      if (this.getContainersEndpointRuntime(endpointId)) {
        try {
          await this.containersDisconnect(endpointId);
        } catch (error) {
          this.broadcastTerminalEvent({
            type: "containersError",
            endpointId,
            payload: { message: toErrorMessage(error) },
          });
        }
      }
      const lifecycleId = this.getContainerLifecycleId(endpointId);
      if (lifecycleId) {
        this.finalizeContainerLifecycleForScope(
          endpointId,
          lifecycleId,
          t("core.containerWindowsClosed"),
        );
      }
    }
  }

  disconnect(sessionId: string): void {
    this.desiredResizeBySession.delete(sessionId);
    this.sentResizeBySession.delete(sessionId);
    const tab = this.tabs.get(sessionId);
    if (!tab) {
      return;
    }
    if (this.sessionTransportById.get(sessionId) === "aws-ssm-server-proxy") {
      this.closeAwsServerProxySession(sessionId, "client requested disconnect");
      return;
    }
    // 코어에 실제 세션 핸들이 없을 수 있는 connecting/error 탭은 로컬에서 바로 닫아준다.
    if (!this.process || tab.status !== "connected") {
      this.sessionTransportById.delete(sessionId);
      this.tmuxControlSessionIds.delete(sessionId);
      this.tabs.delete(sessionId);
      // 앱이 닫는 것이면(팀에서 빠짐 등) 그 까닭을 싣는다. 코어가 뒤에 보내는 닫힘에도 실어야 하므로 아직 지우지 않는다.
      const notice = this.closeNotices.get(sessionId);
      this.broadcastTerminalEvent({
        type: "closed",
        sessionId,
        payload: notice
          ? { message: notice, closedNotice: notice }
          : { message: "client requested disconnect" },
      });
      this.sessionOwnerById.delete(sessionId);
      // **로컬 정리만 하면 붙는 중인 연결이 그대로 살아남는다.**
      //
      // 이 분기는 아직 connected 가 아닌 모든 탭이 탄다 — 다단 점프·OTP 대기·tailnet 경유는
      // 연결이 수 초에서 수 분이라 그 사이에 탭을 닫는 것은 흔한 일이다. 그때 코어에 알리지
      // 않으면 dial 이 계속 진행되고, 성공한 뒤에는 이 탭이 없으므로 `connected` 를 아무도
      // 처리하지 않아(handleEvent 의 existing 검사) 그 세션이 프로세스가 끝날 때까지 남는다.
      //
      // 코어의 종료 경로는 붙는 중인 작업을 먼저 끊고(CancelInFlight·CancelChallenges), 모르는
      // 세션 id 는 조용히 무시한다 — 이미 닫힌 탭에 보내도 안전하다.
      if (this.process) {
        this.sendControl({
          id: randomUUID(),
          type: "disconnect",
          sessionId,
          payload: {},
        });
      }
      return;
    }
    this.sendControl({
      id: randomUUID(),
      type: "disconnect",
      sessionId,
      payload: {},
    });
  }

  // tmux control mode 명령들. sessionId 는 pane 가상 세션 id
  // ("tmux:<controlSessionId>:<paneNum>")이며, control 채널 stdin 으로 명령을 보낸다.
  // 부모 control 세션이 아직 connected 가 아니면(또는 닫혔으면) 조용히 무시한다.
  tmuxSplitPane(sessionId: string, direction: "h" | "v"): void {
    if (!this.isTmuxControlConnected(sessionId)) {
      return;
    }
    this.sendControl<{ direction: string }>({
      id: randomUUID(),
      type: "tmuxSplitPane",
      sessionId,
      payload: { direction },
    });
  }

  tmuxNewWindow(sessionId: string): void {
    if (!this.isTmuxControlConnected(sessionId)) {
      return;
    }
    this.sendControl({
      id: randomUUID(),
      type: "tmuxNewWindow",
      sessionId,
      payload: {},
    });
  }

  tmuxSelectWindow(sessionId: string, windowId: string): void {
    if (!this.isTmuxControlConnected(sessionId)) {
      return;
    }
    this.sendControl<{ windowId: string }>({
      id: randomUUID(),
      type: "tmuxSelectWindow",
      sessionId,
      payload: { windowId },
    });
  }

  tmuxSelectPane(sessionId: string): void {
    if (!this.isTmuxControlConnected(sessionId)) {
      return;
    }
    this.sendControl({
      id: randomUUID(),
      type: "tmuxSelectPane",
      sessionId,
      payload: {},
    });
  }

  // tmuxCommand 는 렌더러 키맵이 만든 tmux 명령을 control 채널로 그대로 보낸다(단축키 확장용).
  tmuxCommand(sessionId: string, command: string): void {
    if (!this.isTmuxControlConnected(sessionId)) {
      return;
    }
    this.sendControl({
      id: randomUUID(),
      type: "tmuxCommand",
      sessionId,
      payload: { command },
    });
  }

  tmuxKillPane(sessionId: string): void {
    if (!this.isTmuxControlConnected(sessionId)) {
      return;
    }
    this.sendControl({
      id: randomUUID(),
      type: "tmuxKillPane",
      sessionId,
      payload: {},
    });
  }

  tmuxKillWindow(sessionId: string, windowId: string): void {
    if (!this.isTmuxControlConnected(sessionId)) {
      return;
    }
    this.sendControl<{ windowId: string }>({
      id: randomUUID(),
      type: "tmuxKillWindow",
      sessionId,
      payload: { windowId },
    });
  }

  /**
   * tmux 세션 목록을 즉시 다시 읽는다.
   *
   * **control 세션이 아니어도 보낸다.** 여기서 control 연결만 확인하고 끊으면(다른 tmux 명령들이
   * 그렇게 한다) attach 전 감지 상태에서는 아무 일도 일어나지 않는다 — 목록이 접속 시 스냅샷에
   * 멈춰 있는데 새로고침이 조용히 무시되던 자리가 그것이다. 어느 통로로 읽을지는 Go runtime 이
   * sessionId 로 판단한다(control 채널 / 보조 exec).
   */
  tmuxRefreshSessions(sessionId: string): void {
    const sshTabConnected = this.tabs.get(sessionId)?.status === "connected";
    if (!this.isTmuxControlConnected(sessionId) && !sshTabConnected) {
      return;
    }
    this.sendControl({
      id: randomUUID(),
      type: "tmuxRefreshSessions",
      sessionId,
      payload: {},
    });
  }

  tmuxKillSession(sessionId: string, sessionName: string): void {
    // control 세션(pane id)이면 control 채널로, 감지 하단바의 연결된 SSH 세션이면 보조
    // exec 채널로 kill 한다(Go runtime 이 sessionId 종류로 라우팅). 둘 다 아니면 무시.
    const sshTabConnected =
      this.tabs.get(sessionId)?.status === "connected";
    if (!this.isTmuxControlConnected(sessionId) && !sshTabConnected) {
      return;
    }
    this.sendControl<{ sessionName: string }>({
      id: randomUUID(),
      type: "tmuxKillSession",
      sessionId,
      payload: { sessionName },
    });
  }

  tmuxRenameWindow(sessionId: string, windowId: string, name: string): void {
    if (!this.isTmuxControlConnected(sessionId)) {
      return;
    }
    this.sendControl<{ windowId: string; name: string }>({
      id: randomUUID(),
      type: "tmuxRenameWindow",
      sessionId,
      payload: { windowId, name },
    });
  }

  tmuxDetach(sessionId: string): void {
    if (!this.isTmuxControlConnected(sessionId)) {
      return;
    }
    this.sendControl({
      id: randomUUID(),
      type: "tmuxDetach",
      sessionId,
      payload: {},
    });
  }

  /**
   * 연결 도중 올라온 호스트 키 신뢰 질의에 답한다.
   *
   * 상관 ID 를 싣지 않는다 — 코어가 대기표를 하나만 두고 챌린지 ID 로 찾기 때문이다(그래야 어느
   * 서비스의 연결인지 고르는 분기가 생기지 않는다).
   */
  async respondHostKeyTrust(input: HostKeyTrustRespondInput): Promise<void> {
    await this.start();
    this.sendControl({
      id: randomUUID(),
      type: "hostKeyTrustRespond",
      payload: {
        challengeId: input.challengeId,
        trust: input.trust,
      },
    });
  }

  async respondKeyboardInteractive(
    input: KeyboardInteractiveRespondInput,
  ): Promise<void> {
    const hasSessionId =
      typeof input.sessionId === "string" && input.sessionId.length > 0;
    const hasEndpointId =
      typeof input.endpointId === "string" && input.endpointId.length > 0;
    if (hasSessionId === hasEndpointId) {
      throw new Error(
        "keyboard-interactive response requires exactly one sessionId or endpointId",
      );
    }
    await this.start();
    this.sendControl({
      id: randomUUID(),
      type: "keyboardInteractiveRespond",
      sessionId: hasSessionId ? input.sessionId : undefined,
      endpointId: hasEndpointId ? input.endpointId : undefined,
      payload: {
        challengeId: input.challengeId,
        responses: input.responses,
        // 이 표시를 빠뜨리면 코어가 채울 칸을 몰라서, 화면이 비워 둔 그 칸이 **빈 비밀번호로**
        // 서버에 나간다. keyboard-interactive 는 방식당 한 번만 시도되므로 그 자리에서 인증이
        // 끝난다("no supported methods remain") — 실기기에서 그렇게 깨졌다.
        storedPasswordIndexes: input.storedPasswordIndexes,
        // 닫힘을 함께 실어 보낸다. 코어는 이것을 받아야 기다리던 곳을 끊는다.
        cancelled: input.cancelled,
      },
    });
  }

  private consumeStdout(chunk: Buffer): void {
    for (const frame of this.parser.push(chunk)) {
      if (frame.kind === "control") {
        this.handleControlEvent(frame.metadata);
        continue;
      }
      this.broadcastStream(frame.metadata, frame.payload);
    }
  }

  private resolvePendingSessionReady(
    event: CoreEvent<Record<string, unknown>>,
  ): boolean {
    if (!event.sessionId) {
      return false;
    }
    if (
      event.type === "closed" &&
      this.consumeSuppressedSessionCloseEvent(event.sessionId)
    ) {
      return true;
    }
    const pending = this.pendingSessionReadyWaiters.get(event.sessionId);
    if (!pending || pending.settled) {
      return false;
    }

    if (event.type === "connected") {
      pending.settled = true;
      this.pendingSessionReadyWaiters.delete(event.sessionId);
      pending.resolve();
      return false;
    }

    if (event.type !== "error" && event.type !== "closed") {
      return false;
    }

    pending.settled = true;
    this.pendingSessionReadyWaiters.delete(event.sessionId);
    const fallbackMessage =
      event.type === "closed"
        ? "SSH session closed before it was ready."
        : "SSH session failed before it was ready.";
    const message =
      typeof event.payload.message === "string" && event.payload.message.trim()
        ? event.payload.message
        : fallbackMessage;
    if (pending.suppressFailureEvent) {
      if (event.type !== "closed") {
        this.suppressNextSessionCloseEvent(event.sessionId);
      }
      this.clearSpeculativeSession(event.sessionId);
    }
    pending.reject(new Error(message));
    return pending.suppressFailureEvent;
  }

  private suppressNextSessionCloseEvent(sessionId: string): void {
    const currentTimer = this.suppressedSessionCloseEventTimers.get(sessionId);
    if (currentTimer) {
      clearTimeout(currentTimer);
    }
    this.suppressedSessionCloseEvents.add(sessionId);
    const timer = setTimeout(() => {
      this.suppressedSessionCloseEvents.delete(sessionId);
      this.suppressedSessionCloseEventTimers.delete(sessionId);
    }, 30_000);
    timer.unref?.();
    this.suppressedSessionCloseEventTimers.set(sessionId, timer);
  }

  private consumeSuppressedSessionCloseEvent(sessionId: string): boolean {
    if (!this.suppressedSessionCloseEvents.delete(sessionId)) {
      return false;
    }
    const timer = this.suppressedSessionCloseEventTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.suppressedSessionCloseEventTimers.delete(sessionId);
    }
    return true;
  }

  private clearSpeculativeSession(sessionId: string): void {
    this.clearPendingStartupCommand(sessionId);
    this.sessionTransportById.delete(sessionId);
    this.tmuxControlSessionIds.delete(sessionId);
    this.forgetMcpSession(sessionId);
    this.tabs.delete(sessionId);
    this.desiredResizeBySession.delete(sessionId);
    this.sentResizeBySession.delete(sessionId);
    this.sessionLifecycleById.delete(sessionId);
    this.forgetSessionOwner(sessionId);
  }

  /**
   * 세션이 끝났다. 소유 기록을 지우고, **그 세션에 매인 임시 터널도 함께 회수한다.**
   * 세션이 사라지는 길(탭 닫기·원격 종료·투기적 세션 정리)이 전부 여기로 모이게 한다 —
   * 한 군데라도 빠지면 터널이 남는다.
   */
  private forgetSessionOwner(sessionId: string): void {
    this.sessionOwnerById.delete(sessionId);
    void this.stopContainerTunnelsForSession(sessionId);
  }

  private handleControlEvent(event: CoreEvent<Record<string, unknown>>): void {
    this.noteEndpointPrompt(event);
    this.resolvePendingResponse(event);
    this.openTailnetAuthUrlIfNeeded(event);
    this.broadcastTailnetStatus(event);
    if (this.resolvePendingSessionReady(event)) {
      return;
    }

    if (isTransferEvent(event.type)) {
      const existing = event.jobId
        ? this.transferJobs.get(event.jobId)
        : undefined;
      const next = toTransferJobEvent(existing, event);
      this.transferJobs.set(next.job.id, next.job);
      if (event.type === "sftpTransferFailed" && this.privateTransfers.has(next.job.id)) {
        this.privateTransferFailures.set(next.job.id, toCoreTransferFailure(event.payload));
      }
      if (
        event.jobId &&
        typeof event.payload.partialPath === "string" &&
        event.payload.partialPath
      ) {
        this.recordSftpPartialPath(event.jobId, event.payload.partialPath);
      }
      this.broadcastTransferEvent(next);
      if (
        next.job.status === "completed" ||
        next.job.status === "failed" ||
        next.job.status === "cancelled"
      ) {
        this.transferJobs.set(next.job.id, next.job);
        if (!this.privateTransfers.has(next.job.id)) this.recordSftpTransferLifecycle(next.job);
        this.clearSftpPartialRecordsForJob(next.job.id, event.payload.partialPath);
        const ownerWebContentsId = this.transferOwnerById.get(next.job.id);
        if (
          ownerWebContentsId !== undefined &&
          !this.windowsByWebContentsId.has(ownerWebContentsId)
        ) {
          this.transferOwnerById.delete(next.job.id);
        }
      }
      return;
    }

    if (
      event.type === "portForwardStarted" ||
      event.type === "portForwardStopped" ||
      event.type === "portForwardError"
    ) {
      const ruleId = event.endpointId ?? "";
      const status =
        event.type === "portForwardStarted"
          ? "running"
          : event.type === "portForwardStopped"
            ? "stopped"
            : "error";
      const built = this.buildForwardRuntime(ruleId, event.payload, status);
      const notice = status === "stopped" ? this.closeNotices.get(ruleId) : undefined;
      const runtime = notice ? { ...built, message: notice } : built;
      if (status === "stopped") {
        this.portForwardDefinitions.delete(ruleId);
      }
      this.portForwardRuntimes.set(ruleId, runtime);
      this.broadcastPortForwardEvent({ runtime });
      void this.onPortForwardEvent?.({ runtime });
      return;
    }

    if (event.endpointId) {
      if (event.type === "sftpSudoStatus") {
        const endpoint = this.sftpEndpoints.get(event.endpointId);
        if (endpoint) {
          const status = normalizeSftpSudoStatus(
            String(event.payload.status ?? "unknown"),
          );
          this.sftpEndpoints.set(event.endpointId, {
            ...endpoint,
            sudoStatus: status,
          });
        }
        this.broadcastTerminalEvent(event);
        return;
      }
      if (
        event.type === "containersConnected" ||
        event.type === "containersDisconnected" ||
        event.type === "containersError"
      ) {
        if (
          event.type === "containersDisconnected" ||
          event.type === "containersError"
        ) {
          this.containerEndpoints.delete(event.endpointId);
          this.containerNamesByEndpointId.delete(event.endpointId);
          const lifecycleId = this.getContainerLifecycleId(event.endpointId);
          // 붙는 중에 팀에서 빠져 끊은 것 — 붙는 요청의 오류도 실패가 아니라 그 까닭의 닫힘이다.
          const abortNotice = this.connectingEndpoints.get(event.endpointId)?.notice ?? null;
          if (lifecycleId) {
            if (event.type === "containersError" && abortNotice) {
              this.finalizeContainerLifecycleForScope(event.endpointId, lifecycleId, abortNotice);
            } else if (event.type === "containersError") {
              this.failContainerLifecycleForScope(
                event.endpointId,
                String(
                  event.payload.message ?? t("core.containersConnectionError"),
                ),
              );
            } else {
              const notice = this.closeNotices.get(event.endpointId);
              this.finalizeContainerLifecycleForScope(
                event.endpointId,
                lifecycleId,
                notice ?? (typeof event.payload.message === "string" ? event.payload.message : null),
              );
            }
          }
        }
        this.broadcastTerminalEvent(
          event.type === "containersConnected" ? event : this.withCloseNotice(event, event.endpointId),
        );
        if (event.type !== "containersConnected") {
          this.closeNotices.delete(event.endpointId);
        }
        return;
      }
      if (
        event.type === "containersListed" ||
        event.type === "containersInspected" ||
        event.type === "containersLogs"
      ) {
        return;
      }
      // 세션의 연결 위에서 연 SFTP 는 그 세션이 닫히면 코어가 함께 닫는다 — 따로 닫는 사람이 없으니 여기서 치운다.
      if (
        event.type === "sftpDisconnected" &&
        this.attachedSftpEndpoints.delete(event.endpointId)
      ) {
        this.sftpEndpoints.delete(event.endpointId);
        this.sftpHomes.delete(event.endpointId);
        this.sftpEndpointOwnerById.delete(event.endpointId);
      }
      this.broadcastTerminalEvent(
        event.type === "sftpDisconnected" || event.type === "sftpError"
          ? this.withCloseNotice(event, event.endpointId)
          : event,
      );
      return;
    }

    if (event.sessionId) {
      const existing = this.tabs.get(event.sessionId);
      // 앱이 까닭과 함께 이미 닫은 붙는 중 세션이다(팀에서 빠짐 — `disconnect` 가 그 까닭으로 '닫힘'을 먼저 보냈다). 코어는 붙는 중
      // 연결을 접으며 취소 오류를 뒤늦게 보내고 '닫힘'은 보내지 않는다 — 그 오류를 넘기면 화면의 까닭이 '연결을 그만뒀습니다'로
      // 덮인다. 넘기지 않고, 남겨 둔 까닭도 여기서 지운다.
      if (!existing && event.type === "error" && this.closeNotices.has(event.sessionId)) {
        this.closeNotices.delete(event.sessionId);
        return;
      }
      const transport = this.sessionTransportById.get(event.sessionId) ?? "ssh";
      const isAwsSession =
        transport === "aws-ssm" || transport === "aws-ssm-server-proxy";
      const isWarpgateSession = transport === "warpgate";
      const isLocalSession = transport === "local-shell";
      const sessionLifecycle = this.sessionLifecycleById.get(event.sessionId);
      const resolvedLocalShellKind =
        isLocalSession && typeof event.payload.shellKind === "string"
          ? event.payload.shellKind
          : null;
      if (!existing && event.type === "closed") {
        this.sessionTransportById.delete(event.sessionId);
        this.tmuxControlSessionIds.delete(event.sessionId);
        this.sessionLifecycleById.delete(event.sessionId);
      }
      if (existing) {
        if (event.type === "closed") {
          const closing = this.withCloseNotice(event, event.sessionId);
          this.closeNotices.delete(event.sessionId);
          this.clearPendingStartupCommand(event.sessionId);
          this.sessionTransportById.delete(event.sessionId);
          this.tmuxControlSessionIds.delete(event.sessionId);
          this.tabs.delete(event.sessionId);
          this.desiredResizeBySession.delete(event.sessionId);
          this.sentResizeBySession.delete(event.sessionId);
          if (!sessionLifecycle) {
            this.log({
              level: "info",
              category: "session",
              message: isLocalSession
                ? t("core.localSessionClosed")
                : isAwsSession
                  ? t("core.ssmSessionClosed")
                  : isWarpgateSession
                    ? t("core.warpgateSessionClosed")
                    : t("core.sshSessionClosed"),
              metadata: {
                sessionId: event.sessionId,
                message: closing.payload.message ?? null,
              },
            });
          } else if (!sessionLifecycle.disconnectedAt) {
            this.finalizeSessionLifecycle(
              event.sessionId,
              "closed",
              typeof closing.payload.message === "string"
                ? closing.payload.message
                : null,
            );
          }
          this.sessionLifecycleById.delete(event.sessionId);
          this.broadcastTerminalEvent(closing);
          this.forgetSessionOwner(event.sessionId);
          return;
        }
        // 코어 이벤트를 탭 상태로 축약해 renderer가 바로 표시할 수 있게 한다.
        const nextStatus =
          event.type === "connected"
            ? "connected"
            : event.type === "error"
              ? "error"
              : existing.status;
        this.tabs.set(event.sessionId, {
          ...existing,
          status: nextStatus,
          shellKind: resolvedLocalShellKind ?? existing.shellKind,
          errorMessage:
            event.type === "error"
              ? String(event.payload.message ?? "SSH error")
              : existing.errorMessage,
          lastEventAt: new Date().toISOString(),
        });
        if (event.type === "connected") {
          this.flushResizeIfReady(event.sessionId);
          this.armStartupCommandFlush(event.sessionId);
          if (!sessionLifecycle) {
            this.log({
              level: "info",
              category: "session",
              message: isLocalSession
                ? t("core.localSessionConnected")
                : isAwsSession
                  ? t("core.ssmSessionConnected")
                  : isWarpgateSession
                    ? t("core.warpgateSessionConnected")
                    : t("core.sshSessionConnected"),
              metadata: {
                sessionId: event.sessionId,
                hostId: existing.hostId,
                title: existing.title,
                transport,
                shellKind: resolvedLocalShellKind,
              },
            });
          } else {
            this.markSessionConnected(event.sessionId);
          }
        }
        if (event.type === "error") {
          this.clearPendingStartupCommand(event.sessionId);
          if (!sessionLifecycle) {
            this.log({
              level: "error",
              category: "session",
              message: isLocalSession
                ? t("core.localSessionError")
                : isAwsSession
                  ? t("core.ssmSessionError")
                  : isWarpgateSession
                    ? t("core.warpgateSessionError")
                    : t("core.sshSessionError"),
              metadata: {
                sessionId: event.sessionId,
                message: event.payload.message ?? null,
                transport,
              },
            });
          } else if (sessionLifecycle.connectedAt) {
            // 연결 성공 후 오류: lifecycle을 error로 마감(local 포함).
            this.finalizeSessionLifecycle(
              event.sessionId,
              "error",
              typeof event.payload.message === "string"
                ? event.payload.message
                : null,
            );
          } else if (sessionLifecycle.status !== "error") {
            if (sessionLifecycle.connectionKind === "local") {
              // 로컬 터미널의 연결 전 실패: replay/연결 lifecycle 대상이 아니라 generic 에러 로그만.
              this.log({
                level: "error",
                category: "session",
                ...logMessage("core.sessionErrorLog", {
                  kind: this.getConnectionKindLabel(
                    sessionLifecycle.connectionKind,
                    sessionLifecycle.tmux,
                  ),
                }),
                metadata: {
                  sessionId: event.sessionId,
                  hostId: sessionLifecycle.hostId,
                  hostLabel: sessionLifecycle.hostLabel,
                  title: sessionLifecycle.title,
                  connectionKind: sessionLifecycle.connectionKind,
                  tmux: sessionLifecycle.tmux,
                  message: event.payload.message ?? null,
                },
              });
              sessionLifecycle.status = "error";
              this.sessionLifecycleById.set(event.sessionId, sessionLifecycle);
            } else {
              // host 세션(ssh/ssm/warpgate/ecs-exec/serial)의 연결 전 실패: hostId 포함
              // lifecycle error 로그로 남겨 최근 로그/Logs 에 표시한다.
              this.finalizeSessionLifecycle(
                event.sessionId,
                "error",
                typeof event.payload.message === "string"
                  ? event.payload.message
                  : null,
              );
            }
          }
        }
      }
      if (event.type === "closed") {
        this.broadcastTerminalEvent(this.withCloseNotice(event, event.sessionId));
        this.closeNotices.delete(event.sessionId);
        this.forgetSessionOwner(event.sessionId);
      } else {
        this.broadcastTerminalEvent(event);
      }
      return;
    }

    if (event.type === "status" || event.type === "error") {
      this.broadcastTerminalEvent(event);
    }
  }

  private normalizeStartupCommand(value?: string): string | null {
    if (typeof value !== "string" || value.length > MAX_HOST_STARTUP_COMMAND_LENGTH) {
      return null;
    }
    const normalized = value.replace(/\r\n?/g, "\n").replace(/\n+$/g, "");
    return normalized.trim() ? normalized : null;
  }

  // connected 시점엔 셸이 아직 프롬프트를 안 찍었을 수 있어 바로 보내지 않는다.
  // 프롬프트가 떴다고 판단될 때까지 기다리되, 끝내 못 알아봐도 상한 시간엔 보낸다.
  private armStartupCommandFlush(sessionId: string): void {
    if (!this.pendingStartupCommandsBySessionId.has(sessionId)) {
      return;
    }
    // connected가 중복으로 와도 한 번만 무장한다.
    if (this.startupCommandFlushStateBySessionId.has(sessionId)) {
      return;
    }
    this.startupCommandFlushStateBySessionId.set(sessionId, {
      tail: "",
      quietTimer: null,
      maxWaitTimer: setTimeout(() => {
        this.flushStartupCommand(sessionId);
      }, STARTUP_COMMAND_FLUSH_MAX_WAIT_MS),
    });
  }

  // 무장된 세션의 출력을 모아, 출력이 잠시 멈췄을 때 꼬리가 프롬프트처럼 보이면 전송한다.
  // rc 파일 sourcing 같은 중간 공백에는 프롬프트가 아니므로 발사하지 않고 더 기다린다.
  private noteOutputForStartupCommand(
    sessionId: string,
    payload: Uint8Array,
  ): void {
    const state = this.startupCommandFlushStateBySessionId.get(sessionId);
    if (!state) {
      return;
    }
    state.tail = (state.tail + Buffer.from(payload).toString("utf8")).slice(
      -STARTUP_COMMAND_TAIL_MAX_LENGTH,
    );
    // 셸 통합 init이 적용된 통합 프롬프트(OSC 133;A)가 보이면 즉시 flush한다.
    // 이렇게 하면 startup command가 init 뒤에 들어가, init 주입으로 프롬프트가
    // 한 번 더 그려지는(=셸이 2개로 보이는) 현상이 사라진다.
    if (state.tail.includes("]133;A")) {
      this.flushStartupCommand(sessionId);
      return;
    }
    if (state.quietTimer) {
      clearTimeout(state.quietTimer);
    }
    state.quietTimer = setTimeout(() => {
      state.quietTimer = null;
      if (looksLikeShellPrompt(state.tail)) {
        this.flushStartupCommand(sessionId);
      }
    }, STARTUP_COMMAND_FLUSH_QUIET_MS);
  }

  private flushStartupCommand(sessionId: string): void {
    const command = this.pendingStartupCommandsBySessionId.get(sessionId);
    this.clearPendingStartupCommand(sessionId);
    if (!command) {
      return;
    }
    try {
      this.write(sessionId, `${command}\r`);
    } catch {
      this.log({
        level: "warn",
        category: "session",
        ...logMessage("core.startupCommandFailed"),
        metadata: {
          sessionId,
        },
      });
    }
  }

  // startup command 관련 보류 상태(명령/타이머)를 한 번에 정리한다.
  private clearPendingStartupCommand(sessionId: string): void {
    const state = this.startupCommandFlushStateBySessionId.get(sessionId);
    if (state) {
      if (state.quietTimer) {
        clearTimeout(state.quietTimer);
      }
      clearTimeout(state.maxWaitTimer);
      this.startupCommandFlushStateBySessionId.delete(sessionId);
    }
    this.pendingStartupCommandsBySessionId.delete(sessionId);
  }

  /**
   * tailnet 노드를 올려 running 까지 가는지 확인한다.
   *
   * 응답이 하나가 아니라 진행 상태가 여러 번 온다. 브라우저 로그인이면 사용자가 브라우저를
   * 열고 인증하는 구간이 있어서, 그동안 무엇을 기다리는지(로그인인지 관리자 승인인지)
   * 보여줘야 하기 때문이다. onStatus 로 중간 상태를 흘리고 running 에서 완료된다.
   */
  async testTailnet(
    config: TailnetConfig,
    onStatus: (status: TailnetStatus) => void,
    options?: { timeoutMs?: number },
  ): Promise<TailnetStatus> {
    await this.start();

    // 사람이 브라우저에서 로그인하는 시간을 포함한다. 코어에도 같은 값을 넘겨 양쪽 한도가
    // 어긋나지 않게 하고, 여기 타이머는 코어가 먼저 끝내도록 조금 더 길게 잡는다.
    const coreTimeoutMs = options?.timeoutMs ?? 3 * 60 * 1000;

    const payload = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "tailnetTest",
        payload: {
          // config 를 통째로 넘긴다. 필드를 다시 나열하면 새 필드가 생길 때마다 여기를 고쳐야
          // 하고, 안 고쳐도 타입 오류가 나지 않는다 — 노드 이름이 그렇게 유실됐다. 코어는 이
          // config 로 저장된 설정을 덮어쓰므로 한 필드만 빠져도 그 값이 지워진다.
          config,
          timeoutMs: coreTimeoutMs,
        },
      },
      ["tailnetStatus"],
      {
        timeoutMs: coreTimeoutMs + 15_000,
        onProgress: (progress) => onStatus(toTailnetStatus(progress)),
        // 어느 이벤트가 마지막인지도 코어의 판정(ready)을 따른다.
        //
        // state 로 가르면 안 된다 — 코어는 폴링마다 상태를 흘려보내고, 그중에 "running 이지만
        // 아직 준비 안 됨"(컨트롤 플레인과 동기화 전, 만료 확인 전)이 섞여 있다. 그것을 종료로
        // 보면 요청이 준비되기 전에 끝나서, 관문은 실패로 받고 화면은 잠시 뒤 전부 정상으로
        // 보이는 상태가 된다.
        //
        // 취소도 종료다. 그것까지 running 만 보면 취소를 눌러도 요청이 한도까지 매달린다.
        isTerminal: (progress) => {
          const status = toTailnetStatus(progress);
          // 오류도 종료다. 코어가 이유를 담아 끝을 알리는 경우(먼저 시작된 시도에 합류했는데
          // 그것이 붙지 못하고 끝난 경우 등)에 이것이 없으면 요청이 한도까지 매달린다.
          //
          // degraded 도 종료다 — 코어가 "동기화는 끊겼지만 진행한다" 고 결정한 것이라, 그 뒤로는
          // 아무 이벤트도 오지 않는다. 이것을 빼면 통과한 요청이 한도까지 매달린다.
          return (
            status.ready === true ||
            status.degraded === true ||
            status.cancelled === true ||
            (typeof status.error === "string" && status.error.length > 0)
          );
        },
      },
    );

    return toTailnetStatus(payload);
  }

  /**
   * 노드 등록을 해제한다 — 컨트롤 플레인에서 노드를 지우고 로컬 상태까지 삭제한다.
   * tailnet 설정 자체는 남으므로 다시 연결하면 최초 등록과 같은 흐름을 탄다.
   */
  async forgetTailnet(id: string): Promise<void> {
    await this.start();
    const payload = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "tailnetForget",
        payload: { id },
      },
      ["tailnetForgot"],
      { timeoutMs: 30_000 },
    );

    // 코어는 실패해도 이벤트를 보내고 사유를 담는다 — 등록 해제는 여러 단계라 일부만 실패할
    // 수 있고, 그 경우에도 어디까지 됐는지 알려야 한다.
    const message = payload.error;
    if (typeof message === "string" && message.length > 0) {
      throw new Error(message);
    }
  }

  /**
   * 노드를 지금 내린다. 로그아웃이 아니라서 등록과 노드키는 남는다 — 다시 연결하면
   * 재인증 없이 올라온다.
   */
  async disconnectTailnet(id: string): Promise<void> {
    await this.start();
    await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "tailnetDisconnect",
        payload: { id },
      },
      ["tailnetStatus"],
      { timeoutMs: 30_000 },
    );
  }

  /**
   * 진행 중인 연결 시도를 접는다.
   *
   * 시도를 걸어 둔 요청은 취소로 인해 마지막 상태를 받고 끝난다. 여기서는 취소가 접수됐다는
   * 것만 확인하면 된다.
   */
  async cancelTailnet(id: string): Promise<void> {
    await this.start();
    await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "tailnetCancel",
        payload: { id },
      },
      ["tailnetStatus"],
      { timeoutMs: 30_000 },
    );
  }

  /**
   * tailnet 설정 제공자를 등록한다. 등록 시점에 코어가 이미 떠 있으면 곧바로 한 번 밀어 넣는다.
   */
  setTailnetConfigProvider(provider: () => TailnetConfig[]): void {
    this.tailnetConfigProvider = provider;
    if (this.process) {
      this.pushTailnetConfigs();
    }
  }

  /**
   * 코어에 tailnet 설정 전체를 밀어 넣는다. 설정이 바뀌면(추가·수정·삭제) 다시 부른다.
   *
   * 응답을 기다리지 않는다. 같은 stdin 파이프에 순서대로 쓰이므로, 이 뒤에 보내는 연결 요청은
   * 코어에서 반드시 이 설정을 본 뒤에 처리된다 — 그 순서가 필요한 보장의 전부다.
   *
   * 코어가 안 떠 있으면 아무것도 하지 않는다. 다음 start() 가 어차피 밀어 넣는다.
   */
  pushTailnetConfigs(): void {
    if (!this.process || !this.tailnetConfigProvider) {
      return;
    }
    try {
      this.sendControl({
        id: randomUUID(),
        type: "tailnetConfigure",
        payload: { configs: this.tailnetConfigProvider() },
      });
    } catch (error) {
      // 설정을 못 밀어 넣어도 나머지 기능은 그대로 동작해야 한다. tailnet 호스트 연결만
      // 실패하고, 그 실패는 연결 시점에 사용자에게 보인다.
      this.appendLog?.({
        level: "warn",
        category: "session",
        message: "tailnet 설정을 코어에 전달하지 못했습니다.",
        metadata: { error: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  /**
   * tailnet 인증 링크가 오면 브라우저를 연다.
   *
   * 여는 곳을 여기 하나로 모은 이유: 링크가 필요한 순간이 설정 화면일 수도, 호스트 연결 중일
   * 수도 있다. 화면마다 열게 하면 둘 다 떠 있을 때 같은 링크로 브라우저가 두 번 열리고,
   * 설정 화면이 닫혀 있으면 아무도 열지 않는다.
   */
  private openTailnetAuthUrlIfNeeded(
    event: CoreEvent<Record<string, unknown>>,
  ): void {
    if (event.type !== "tailnetStatus") {
      return;
    }
    const authUrl = event.payload.authUrl;
    if (typeof authUrl !== "string" || authUrl.length === 0) {
      return;
    }
    if (this.openedTailnetAuthUrls.has(authUrl)) {
      return;
    }
    this.openedTailnetAuthUrls.add(authUrl);
    void shell.openExternal(authUrl).catch(() => {
      // 못 열었으면 다시 열 수 있도록 기록을 지운다.
      this.openedTailnetAuthUrls.delete(authUrl);
    });
  }

  /**
   * tailnet 상태를 모든 창에 흘려보낸다.
   *
   * 이것이 없으면 화면은 **자기가 시작한 시도**의 진행만 볼 수 있다(그 경로는 testTailnet 의
   * onStatus 콜백뿐이었다). 그래서 코어가 스스로 하는 일 — 만료 자동 복구, 취소로 끝난 시도의
   * 마지막 상태 — 은 화면에 전달되지 않았다. 취소를 눌러도 코어는 제대로 접는데 화면은 낡은
   * 상태를 계속 그려서, 사용자에게는 취소가 먹통인 것으로 보였다.
   *
   * 여기 한 곳에서 브로드캐스트한다. 요청에 딸린 진행 상황도 같은 이벤트라 함께 나가므로,
   * 화면은 누가 시작한 일이든 같은 방식으로 최신 상태를 받는다.
   */
  private broadcastTailnetStatus(
    event: CoreEvent<Record<string, unknown>>,
  ): void {
    if (event.type !== "tailnetStatus") {
      return;
    }
    const status = toTailnetStatus(event.payload);
    for (const window of this.windows) {
      if (!window.isDestroyed()) {
        window.webContents.send(ipcChannels.tailnet.status, status);
      }
    }
  }

  /** 지금 살아 있는 노드들의 상태. 없는 tailnet 은 결과에 들어 있지 않다. */
  async snapshotTailnets(): Promise<TailnetSnapshot> {
    await this.start();
    const payload = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "tailnetSnapshot",
        payload: {},
      },
      ["tailnetSnapshot"],
      { timeoutMs: 30_000 },
    );

    const statuses = payload.statuses;
    return {
      statuses: Array.isArray(statuses)
        ? statuses.map((entry) =>
            toTailnetStatus((entry ?? {}) as Record<string, unknown>),
          )
        : [],
      localNodeName: optionalText(payload.localNodeName),
    };
  }

  /**
   * tailnet 안의 한 곳으로 이어 줄 로컬 포워드를 연다. 붙을 주소(`127.0.0.1:<port>`)를 돌려준다.
   *
   * RDP 코어는 Rust 라서 tailnet 을 직접 쓸 수 없다. 이 주소로 평범한 TCP 를 열면 ssh-core 가
   * tailnet 으로 이어 준다.
   *
   * 같은 id 로 다시 열면 코어가 앞의 포워드를 닫는다 — 재연결이 그렇게 돈다.
   */
  async openTailnetForward(input: {
    id: string;
    tailnetId: string;
    tailnetName?: string | null;
    host: string;
    port: number;
  }): Promise<string> {
    await this.start();
    const payload = await this.requestResponse<Record<string, unknown>>(
      {
        id: randomUUID(),
        type: "tailnetForwardOpen",
        payload: {
          id: input.id,
          tailnetId: input.tailnetId,
          tailnetName: input.tailnetName ?? "",
          host: input.host,
          port: input.port,
        },
      },
      ["tailnetForwardOpened"],
      { timeoutMs: 30_000 },
    );
    const address = optionalText(payload.address);
    if (!address) {
      throw new Error("tailnet forward did not return an address");
    }
    return address;
  }

  /**
   * 포워드를 닫는다. 없는 id 여도 오류가 아니다.
   *
   * 세션이 끝나면 반드시 불러야 한다 — 남기면 tailnet 으로 이어지는 리스너가 계속 살아 있다.
   * 응답을 기다리지 않는다(정리 경로에서 불리므로 실패해도 진행을 막을 이유가 없다).
   */
  closeTailnetForward(id: string): void {
    try {
      this.sendControl({
        id: randomUUID(),
        type: "tailnetForwardClose",
        payload: { id },
      });
    } catch {
      // 코어가 안 떠 있으면 포워드도 없다. 정리 경로에서 불리므로 던지지 않는다.
    }
  }

  private requestResponse<TPayload extends Record<string, unknown>>(
    request: CoreRequest<unknown>,
    expectedTypes: CoreEventType[],
    options?: {
      timeoutMs?: number;
      onProgress?: (payload: Record<string, unknown>) => void;
      isTerminal?: (payload: Record<string, unknown>) => boolean;
    },
  ): Promise<TPayload> {
    if (!this.process) {
      throw new Error("SSH core process is not running");
    }

    return new Promise<TPayload>((resolve, reject) => {
      const timeoutMs = options?.timeoutMs ?? 8000;
      const armTimeout = (ms: number): NodeJS.Timeout =>
        setTimeout(() => {
          this.pendingResponses.delete(request.id);
          reject(new CoreResponseTimeoutError(request.type));
        }, ms);

      this.pendingResponses.set(request.id, {
        resolve: (payload) => resolve(payload as TPayload),
        reject,
        expectedTypes: new Set(expectedTypes),
        timeout: armTimeout(timeoutMs),
        // 예산을 다시 잡는다. 이미 걸린 타이머를 지우고 새로 거는 것이 핵심이다 — 남은 시간을
        // 늘리는 방법이 없으므로 새 한도로 다시 시작한다.
        rearm: (ms: number) => {
          const entry = this.pendingResponses.get(request.id);
          if (!entry) {
            return;
          }
          clearTimeout(entry.timeout);
          entry.timeout = armTimeout(ms);
        },
        onProgress: options?.onProgress,
        isTerminal: options?.isTerminal,
      });

      this.sendControl(request);
    });
  }

  private resolvePendingResponse(
    event: CoreEvent<Record<string, unknown>>,
  ): void {
    if (!event.requestId) {
      return;
    }
    const pending = this.pendingResponses.get(event.requestId);
    if (!pending) {
      return;
    }

    if (
      event.type === "error" ||
      event.type === "sftpError" ||
      event.type === "portForwardError" ||
      event.type === "containersError"
    ) {
      clearTimeout(pending.timeout);
      this.pendingResponses.delete(event.requestId);
      pending.reject(
        withCoreErrorCodes(
          withJumpDepth(
            new Error(String(event.payload.message ?? "SSH core error")),
            event.payload.jumpDepth,
          ),
          event.payload,
        ),
      );
      return;
    }

    // 코어가 사람에게 물었다 — 이 요청의 예산을 사람 시간으로 바꾼다.
    //
    // 이 두 이벤트는 어떤 요청의 expectedTypes 에도 없으므로 아래 검사에서 걸러진다. 예산만
    // 갈아 주고 해석은 렌더러에 맡긴다(판정을 두 곳에 두지 않는다).
    if (
      event.type === "keyboardInteractiveChallenge" ||
      event.type === "hostKeyTrustChallenge"
    ) {
      pending.rearm(INTERACTIVE_AUTH_REQUEST_TIMEOUT_MS);
      return;
    }
    if (event.type === "keyboardInteractiveResolved") {
      pending.rearm(POST_INTERACTIVE_AUTH_REQUEST_TIMEOUT_MS);
      return;
    }

    if (!pending.expectedTypes.has(event.type)) {
      return;
    }

    pending.onProgress?.(event.payload);
    // 진행 이벤트가 여러 번 오는 요청은 종료 조건을 만족할 때까지 pending 을 유지한다.
    if (pending.isTerminal && !pending.isTerminal(event.payload)) {
      return;
    }

    clearTimeout(pending.timeout);
    this.pendingResponses.delete(event.requestId);
    pending.resolve(event.payload);
  }

  private rejectAllPending(message: string): void {
    for (const [requestId, pending] of this.pendingResponses.entries()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error(message));
      this.pendingResponses.delete(requestId);
    }
  }

  private rejectAllPendingSessionReady(message: string): void {
    for (const [sessionId, pending] of this.pendingSessionReadyWaiters) {
      pending.settled = true;
      pending.reject(new Error(message));
      this.pendingSessionReadyWaiters.delete(sessionId);
    }
  }

  private describeTransferEndpoint(
    endpoint: TransferStartInput["source"],
  ): string {
    if (endpoint.kind === "local") {
      return "Local";
    }
    return this.sftpEndpoints.get(endpoint.endpointId)?.title ?? "Remote";
  }

  private clearRuntimeState(): void {
    for (const runtime of this.awsServerProxySessions.values()) {
      runtime.finalized = true;
      try {
        runtime.socket.close();
      } catch {
        // ignore close failures while clearing runtime state
      }
    }
    this.awsServerProxySessions.clear();
    for (const pending of this.pendingAwsAutocompleteResponses.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("SSH core process stopped"));
    }
    this.pendingAwsAutocompleteResponses.clear();
    this.rejectAllPendingSessionReady("SSH core process stopped");
    this.mcpRequestBySession.clear();
    this.hiddenSessions.clear();
    this.outputTaps.clear();
    this.tabs.clear();
    this.sftpEndpoints.clear();
    this.attachedSftpEndpoints.clear();
    this.endpointWatchers.clear();
    this.sftpHomes.clear();
    this.sftpEndpointOwnerById.clear();
    this.sftpLifecycleByEndpointId.clear();
    this.containerEndpoints.clear();
    this.containerSubscriberIdsByEndpoint.clear();
    this.pendingContainerInteractiveEventByEndpoint.clear();
    this.containerLifecycleByScopeId.clear();
    this.containerNamesByEndpointId.clear();
    this.transferJobs.clear();
    this.privateTransferFailures.clear();
    this.transferOwnerById.clear();
    this.portForwardDefinitions.clear();
    this.portForwardRuntimes.clear();
    this.desiredResizeBySession.clear();
    this.sentResizeBySession.clear();
    for (const timer of this.suppressedSessionCloseEventTimers.values()) {
      clearTimeout(timer);
    }
    this.suppressedSessionCloseEventTimers.clear();
    this.suppressedSessionCloseEvents.clear();
    this.sessionTransportById.clear();
    for (const state of this.startupCommandFlushStateBySessionId.values()) {
      if (state.quietTimer) {
        clearTimeout(state.quietTimer);
      }
      clearTimeout(state.maxWaitTimer);
    }
    this.startupCommandFlushStateBySessionId.clear();
    this.pendingStartupCommandsBySessionId.clear();
    this.sessionLifecycleById.clear();
    this.sessionOwnerById.clear();
  }

  private buildForwardRuntime(
    ruleId: string,
    payload: Record<string, unknown>,
    status: PortForwardRuntimeRecord["status"],
  ): PortForwardRuntimeRecord {
    const fallback = this.portForwardDefinitions.get(ruleId);
    const transport =
      payload.transport === "aws-ssm" || payload.transport === "ssh"
        ? (fallback?.transport ?? (payload.transport as PortForwardTransport))
        : (fallback?.transport ?? "ssh");
    return {
      ruleId,
      hostId: fallback?.hostId ?? "",
      transport,
      mode:
        payload.mode === "remote" ||
        payload.mode === "dynamic" ||
        payload.mode === "local"
          ? (payload.mode as PortForwardMode)
          : (fallback?.mode ?? "local"),
      method:
        payload.method === "ssh-native" ||
        payload.method === "ssh-session-proxy" ||
        payload.method === "ssm-remote-host"
          ? payload.method
          : this.portForwardRuntimes.get(ruleId)?.method ??
            (fallback?.backendTransport === "aws-ssm"
              ? "ssm-remote-host"
              : "ssh-native"),
      bindAddress: String(
        payload.bindAddress ?? fallback?.bindAddress ?? "127.0.0.1",
      ),
      bindPort: Number(payload.bindPort ?? fallback?.bindPort ?? 0),
      status,
      message: payload.message ? String(payload.message) : undefined,
      updatedAt: new Date().toISOString(),
      startedAt:
        status === "running"
          ? new Date().toISOString()
          : this.portForwardRuntimes.get(ruleId)?.startedAt,
    };
  }

  /**
   * 지금 코어에 프레임을 보낼 수 있는지.
   *
   * `this.process` 만 보면 안 된다 — 종료는 stdin 을 먼저 닫고 exit 이벤트까지 기다리므로(shutdown
   * 참고) 그 사이에는 프로세스 참조가 남아 있는데 쓰기는 실패한다. 그 창에서 들어온 정리 요청이
   * ERR_STREAM_WRITE_AFTER_END 로 터졌다 — RDP 세션을 켠 채 앱을 끄면 세션 종료 이벤트가 SSM 터널
   * 정리를 부르고, 그 오류가 메인 프로세스의 예외 창으로 올라왔다(실기기).
   */
  private writableCoreStdin(): NodeJS.WritableStream | null {
    const stdin = this.process?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed) {
      return null;
    }
    return stdin;
  }

  private sendControl<TPayload>(request: CoreRequest<TPayload>): void {
    const stdin = this.writableCoreStdin();
    if (!stdin) {
      // 문구를 바꾸지 않는다 — 정리 경로들이 이 오류를 "코어가 없다" 로 읽고 조용히 넘긴다.
      throw new Error("SSH core process is not running");
    }
    stdin.write(encodeControlFrame(request));
  }

  private sendStream(metadata: CoreStreamFrame, payload: Uint8Array): void {
    const stdin = this.writableCoreStdin();
    if (!stdin) {
      throw new Error("SSH core process is not running");
    }
    stdin.write(encodeStreamFrame(metadata, payload));
  }

  private broadcastTerminalEvent(
    event: CoreEvent<Record<string, unknown>>,
  ): void {
    // 가린 세션(MCP 가 쓰는 연결)의 일은 창에 보내지 않는다 — 녹화·기록·공유(onTerminalEvent)는 그대로 받는다.
    if (event.sessionId && this.hiddenSessions.has(event.sessionId)) {
      this.noteMcpSessionEvent(event);
      void this.onTerminalEvent?.(event);
      return;
    }
    if (event.endpointId) {
      for (const watcher of [...(this.endpointWatchers.get(event.endpointId) ?? [])]) {
        try {
          watcher(event);
        } catch {
          // 받는 쪽의 실패가 전달을 멈추지 않게 한다.
        }
      }
    }
    this.deliverTerminalEvent(event);
    // 창이 먼저 받는다 — MCP 연결이 붙었다는 것도 탭이 알아야 그 탭을 가린다.
    this.noteMcpSessionEvent(event);
  }

  /**
   * MCP 가 부탁한 연결이 붙었다·끊겼다·실패했다고 MCP 에 알린다. 붙은 연결은 MCP 가 가져갔을 때만 이 뒤로 화면에서
   * 가린다(탭 목록·창 전달에서 뺀다). 끊긴 연결의 표시는 지운다.
   */
  private noteMcpSessionEvent(event: CoreEvent<Record<string, unknown>>): void {
    const sessionId = event.sessionId;
    if (!sessionId || (event.type !== "connected" && event.type !== "closed" && event.type !== "error")) {
      return;
    }
    const requestId = this.mcpRequestBySession.get(sessionId);
    if (!requestId) {
      return;
    }
    const message = typeof event.payload?.message === "string" ? event.payload.message : undefined;
    const failure = typeof event.payload?.failure === "string" && event.payload.failure ? event.payload.failure : undefined;
    const jumpDepth = jumpDepthOfCoreError(event.payload);
    let taken = false;
    for (const listener of [...this.mcpSessionListeners]) {
      try {
        const note: McpSessionEvent = { type: event.type, requestId, sessionId, message };
        if (failure) note.failure = failure;
        if (jumpDepth) note.jumpDepth = jumpDepth;
        if (listener(note) === true) taken = true;
      } catch {
        // MCP 쪽 실패가 연결 처리를 멈추지 않게 한다.
      }
    }
    if (event.type !== "connected") {
      this.forgetMcpSession(sessionId);
      return;
    }
    if (this.hiddenSessions.has(sessionId)) {
      return;
    }
    if (!taken) {
      // 아무도 가져가지 않았다(부탁한 쪽이 그사이 그만뒀다·그 창이 다시 읽혔다). MCP 표시를 떼고 보통 탭처럼 닫는다 —
      // 가리지 않으니 창이 닫힌 것을 본다(남은 탭이 붙은 채로 보이지 않는다).
      this.forgetMcpSession(sessionId);
      this.disconnect(sessionId);
      return;
    }
    this.hiddenSessions.add(sessionId);
    // 창이 출력을 받지 않으니 창의 답을 기다리는 흐름 제어도 끝낸다.
    this.flowStop(sessionId);
  }

  private deliverTerminalEvent(
    event: CoreEvent<Record<string, unknown>>,
  ): void {
    if (
      event.endpointId &&
      this.sendToSftpEndpointOwner(
        event.endpointId,
        ipcChannels.ssh.event,
        event,
      )
    ) {
      void this.onTerminalEvent?.(event);
      return;
    }
    if (
      event.endpointId &&
      this.containerSubscriberIdsByEndpoint.has(event.endpointId)
    ) {
      const isInteractiveChallenge =
        event.type === "keyboardInteractiveChallenge";
      const isInteractiveResolution =
        event.type === "keyboardInteractiveResolved";
      if (isInteractiveChallenge) {
        this.pendingContainerInteractiveEventByEndpoint.set(
          event.endpointId,
          event,
        );
      }
      if (
        this.sendToContainerSubscribers(
          event.endpointId,
          ipcChannels.ssh.event,
          event,
          isInteractiveChallenge || isInteractiveResolution,
        )
      ) {
        if (
          isInteractiveResolution ||
          event.type === "containersConnected" ||
          event.type === "containersDisconnected" ||
          event.type === "containersError"
        ) {
          this.pendingContainerInteractiveEventByEndpoint.delete(
            event.endpointId,
          );
        }
        void this.onTerminalEvent?.(event);
        return;
      }
    }
    if (
      event.sessionId &&
      this.sendToSessionOwner(event.sessionId, ipcChannels.ssh.event, event)
    ) {
      void this.onTerminalEvent?.(event);
      return;
    }
    for (const window of this.windows) {
      if (!window.isDestroyed()) {
        window.webContents.send(ipcChannels.ssh.event, event);
      }
    }
    void this.onTerminalEvent?.(event);
  }

  private broadcastTransferEvent(event: TransferJobEvent): void {
    if (this.privateTransfers.has(event.job.id)) return;
    const ownerWebContentsId = this.transferOwnerById.get(event.job.id);
    if (
      ownerWebContentsId !== undefined &&
      this.sendToWindowOwner(
        ownerWebContentsId,
        ipcChannels.sftp.transferEvent,
        event,
      )
    ) {
      return;
    }
    for (const window of this.windows) {
      if (!window.isDestroyed()) {
        window.webContents.send(ipcChannels.sftp.transferEvent, event);
      }
    }
  }

  private broadcastPortForwardEvent(event: PortForwardRuntimeEvent): void {
    for (const window of this.windows) {
      if (!window.isDestroyed()) {
        window.webContents.send(ipcChannels.portForwards.event, event);
      }
    }
  }

  private broadcastStream(
    metadata: CoreStreamFrame,
    payload: Uint8Array,
  ): void {
    if (metadata.type !== "data") {
      return;
    }
    // 출력이 들어올 때마다 프롬프트가 떴는지 보고 그때 startup command를 보낸다.
    this.noteOutputForStartupCommand(metadata.sessionId, payload);
    // 터미널 데이터는 별도 채널로 보내 renderer store를 거치지 않고 xterm으로 직결한다.
    const streamPayload = {
      sessionId: metadata.sessionId,
      chunk: new Uint8Array(payload),
    };
    // 가린 세션(MCP 가 쓰는 연결)의 출력은 창에 보내지 않는다. 녹화·공유(onTerminalStream)는 그대로 받는다.
    if (
      !this.hiddenSessions.has(metadata.sessionId) &&
      !this.sendToSessionOwner(metadata.sessionId, ipcChannels.ssh.data, streamPayload)
    ) {
      for (const window of this.windows) {
        if (!window.isDestroyed()) {
          window.webContents.send(ipcChannels.ssh.data, streamPayload);
        }
      }
    }
    void this.onTerminalStream?.(metadata.sessionId, new Uint8Array(payload));
    const taps = this.outputTaps.get(metadata.sessionId);
    if (taps) {
      for (const tap of [...taps]) {
        try {
          tap(new Uint8Array(payload));
        } catch {
          // 받는 쪽의 실패가 출력 전달을 멈추지 않게 한다.
        }
      }
    }
    // AI run_in_terminal 출력 캡처가 활성이면 청크를 쌓는다(상한까지).
    const capture = this.terminalCaptures.get(metadata.sessionId);
    if (capture) {
      capture.lastAt = Date.now();
      if (capture.bytes < capture.maxBytes) {
        capture.chunks.push(new Uint8Array(payload));
        capture.bytes += payload.length;
      } else {
        capture.truncated = true;
      }
    }
  }

  private assignCurrentSessionOwner(sessionId: string): void {
    this.assignSessionOwner(sessionId, this.sessionOwnerStorage.getStore());
    this.tagMcpSession(sessionId, this.mcpRequestStorage.getStore());
  }

  /** MCP 가 부탁한 연결이면 그 요청 번호를 붙인다. 세션을 만드는 모든 길이 이것을 부른다. */
  private tagMcpSession(sessionId: string, mcpRequest: string | undefined): void {
    if (mcpRequest) this.mcpRequestBySession.set(sessionId, mcpRequest);
  }

  private assignCurrentSftpEndpointOwner(endpointId: string): void {
    const ownerWebContentsId =
      this.sessionOwnerStorage.getStore() ??
      this.sftpEndpointOwnerById.get(endpointId);
    if (ownerWebContentsId === undefined) {
      return;
    }
    if (!this.windowsByWebContentsId.has(ownerWebContentsId)) {
      throw new Error(t("core.requestWindowClosed"));
    }
    this.registerSftpEndpointOwner(endpointId, ownerWebContentsId);
  }

  private assignCurrentTransferOwner(jobId: string): void {
    const ownerWebContentsId = this.sessionOwnerStorage.getStore();
    if (ownerWebContentsId === undefined) {
      return;
    }
    if (!this.windowsByWebContentsId.has(ownerWebContentsId)) {
      throw new Error(t("core.transferWindowClosed"));
    }
    this.transferOwnerById.set(jobId, ownerWebContentsId);
  }

  private assignSessionOwner(
    sessionId: string,
    ownerWebContentsId: number | undefined,
  ): void {
    if (ownerWebContentsId !== undefined) {
      this.sessionOwnerById.set(sessionId, ownerWebContentsId);
    }
  }

  private resolveSessionOwnerId(sessionId: string): number | undefined {
    const directOwner = this.sessionOwnerById.get(sessionId);
    if (directOwner !== undefined) {
      return directOwner;
    }
    if (!sessionId.startsWith("tmux:")) {
      return undefined;
    }
    const controlSessionId = sessionId.slice(
      "tmux:".length,
      sessionId.lastIndexOf(":"),
    );
    return this.sessionOwnerById.get(controlSessionId);
  }

  private sendToSessionOwner(
    sessionId: string,
    channel: string,
    payload: unknown,
  ): boolean {
    const ownerWebContentsId = this.resolveSessionOwnerId(sessionId);
    if (ownerWebContentsId === undefined) {
      return false;
    }
    return this.sendToWindowOwner(ownerWebContentsId, channel, payload);
  }

  private sendToSftpEndpointOwner(
    endpointId: string,
    channel: string,
    payload: unknown,
  ): boolean {
    const ownerWebContentsId = this.sftpEndpointOwnerById.get(endpointId);
    if (ownerWebContentsId === undefined) {
      return false;
    }
    return this.sendToWindowOwner(ownerWebContentsId, channel, payload);
  }

  private sendToContainerSubscribers(
    endpointId: string,
    channel: string,
    payload: unknown,
    firstSubscriberOnly = false,
  ): boolean {
    const subscribers = this.containerSubscriberIdsByEndpoint.get(endpointId);
    if (!subscribers) {
      return false;
    }
    const ownerIds = firstSubscriberOnly
      ? Array.from(subscribers).slice(0, 1)
      : Array.from(subscribers);
    for (const ownerWebContentsId of ownerIds) {
      this.sendToWindowOwner(ownerWebContentsId, channel, payload);
    }
    return true;
  }

  private sendToWindowOwner(
    ownerWebContentsId: number,
    channel: string,
    payload: unknown,
  ): boolean {
    const window = this.windowsByWebContentsId.get(ownerWebContentsId);
    if (window && !window.isDestroyed()) {
      window.webContents.send(channel, payload);
    }
    return true;
  }

  private startSftpLifecycle(
    payload: ResolvedSftpConnectPayload & {
      endpointId: string;
      title: string;
      hostId: string;
    },
  ): void {
    const startedAt = new Date().toISOString();
    const lifecycle: SftpLifecycleState = {
      endpointId: payload.endpointId,
      hostId: payload.hostId,
      hostLabel: payload.title,
      title: payload.title,
      startedAt,
      connectedAt: null,
      endedAt: null,
      status: "connecting",
      endReason: null,
      uploadedCount: 0,
      downloadedCount: 0,
      remoteCopyCount: 0,
      uploadedBytes: 0,
      downloadedBytes: 0,
      remoteCopyBytes: 0,
      mkdirCount: 0,
      renameCount: 0,
      chmodCount: 0,
      chownCount: 0,
      deleteCount: 0,
      errorCount: 0,
      visitedPaths: new Set<string>(),
      lastPath: null,
    };
    this.sftpLifecycleByEndpointId.set(payload.endpointId, lifecycle);
    this.upsertSftpLifecycleLog(lifecycle);
  }

  private markSftpLifecycleConnected(summary: SftpEndpointSummary): void {
    const lifecycle = this.sftpLifecycleByEndpointId.get(summary.id);
    if (!lifecycle) {
      return;
    }
    lifecycle.connectedAt = summary.connectedAt;
    lifecycle.status = "connected";
    lifecycle.lastPath = summary.path;
    lifecycle.visitedPaths.add(summary.path);
    this.sftpLifecycleByEndpointId.set(summary.id, lifecycle);
    this.upsertSftpLifecycleLog(lifecycle);
  }

  private finalizeSftpLifecycle(
    endpointId: string,
    status: "closed" | "error",
    endReason: string | null,
  ): void {
    const lifecycle = this.sftpLifecycleByEndpointId.get(endpointId);
    if (!lifecycle || lifecycle.endedAt) {
      return;
    }
    lifecycle.endedAt = new Date().toISOString();
    lifecycle.status = status;
    lifecycle.endReason = endReason;
    this.sftpLifecycleByEndpointId.set(endpointId, lifecycle);
    this.upsertSftpLifecycleLog(lifecycle);
  }

  private recordSftpLifecycleVisit(endpointId: string, pathValue: string): void {
    const lifecycle = this.sftpLifecycleByEndpointId.get(endpointId);
    if (!lifecycle) {
      return;
    }
    lifecycle.lastPath = pathValue;
    lifecycle.visitedPaths.add(pathValue);
    this.sftpLifecycleByEndpointId.set(endpointId, lifecycle);
    this.upsertSftpLifecycleLog(lifecycle);
  }

  private incrementSftpLifecycle(
    endpointId: string,
    updates: Partial<
      Pick<
        SftpLifecycleState,
        | "uploadedCount"
        | "downloadedCount"
        | "remoteCopyCount"
        | "uploadedBytes"
        | "downloadedBytes"
        | "remoteCopyBytes"
        | "mkdirCount"
        | "renameCount"
        | "chmodCount"
        | "chownCount"
        | "deleteCount"
        | "errorCount"
      >
    >,
    options: { path?: string | null; endReason?: string | null } = {},
  ): void {
    const lifecycle = this.sftpLifecycleByEndpointId.get(endpointId);
    if (!lifecycle) {
      return;
    }
    lifecycle.uploadedCount += updates.uploadedCount ?? 0;
    lifecycle.downloadedCount += updates.downloadedCount ?? 0;
    lifecycle.remoteCopyCount += updates.remoteCopyCount ?? 0;
    lifecycle.uploadedBytes += updates.uploadedBytes ?? 0;
    lifecycle.downloadedBytes += updates.downloadedBytes ?? 0;
    lifecycle.remoteCopyBytes += updates.remoteCopyBytes ?? 0;
    lifecycle.mkdirCount += updates.mkdirCount ?? 0;
    lifecycle.renameCount += updates.renameCount ?? 0;
    lifecycle.chmodCount += updates.chmodCount ?? 0;
    lifecycle.chownCount += updates.chownCount ?? 0;
    lifecycle.deleteCount += updates.deleteCount ?? 0;
    lifecycle.errorCount += updates.errorCount ?? 0;
    if (options.path) {
      lifecycle.lastPath = options.path;
      lifecycle.visitedPaths.add(options.path);
    }
    if (options.endReason) {
      lifecycle.endReason = options.endReason;
    }
    this.sftpLifecycleByEndpointId.set(endpointId, lifecycle);
    this.upsertSftpLifecycleLog(lifecycle);
  }

  private recordSftpLifecycleError(
    endpointId: string,
    error: unknown,
    pathValue?: string | null,
  ): void {
    this.incrementSftpLifecycle(
      endpointId,
      { errorCount: 1 },
      { endReason: toErrorMessage(error), path: pathValue },
    );
  }

  private recordSftpTransferLifecycle(job: TransferJob): void {
    const request = job.request;
    if (!request) {
      return;
    }
    const sourceEndpointId =
      request.source.kind === "remote" ? request.source.endpointId : null;
    const targetEndpointId =
      request.target.kind === "remote" ? request.target.endpointId : null;
    const remoteEndpointIds = Array.from(
      new Set([sourceEndpointId, targetEndpointId].filter(Boolean) as string[]),
    );
    if (remoteEndpointIds.length === 0) {
      return;
    }

    if (job.status === "failed") {
      for (const endpointId of remoteEndpointIds) {
        this.incrementSftpLifecycle(
          endpointId,
          { errorCount: 1 },
          {
            endReason:
              job.errorMessage ?? job.detailMessage ?? t("core.transferFailed"),
          },
        );
      }
      return;
    }

    if (job.status !== "completed") {
      return;
    }

    const itemCount = job.completedItemCount ?? job.itemCount;
    const bytes = Math.max(0, job.bytesCompleted || job.bytesTotal);
    if (sourceEndpointId && targetEndpointId) {
      if (sourceEndpointId === targetEndpointId) {
        this.incrementSftpLifecycle(sourceEndpointId, {
          remoteCopyCount: itemCount,
          remoteCopyBytes: bytes,
        });
        return;
      }
      this.incrementSftpLifecycle(sourceEndpointId, {
        downloadedCount: itemCount,
        downloadedBytes: bytes,
      });
      this.incrementSftpLifecycle(targetEndpointId, {
        uploadedCount: itemCount,
        uploadedBytes: bytes,
      });
      return;
    }

    if (sourceEndpointId) {
      this.incrementSftpLifecycle(sourceEndpointId, {
        downloadedCount: itemCount,
        downloadedBytes: bytes,
      });
    }
    if (targetEndpointId) {
      this.incrementSftpLifecycle(targetEndpointId, {
        uploadedCount: itemCount,
        uploadedBytes: bytes,
      });
    }
  }

  private upsertSftpLifecycleLog(lifecycle: SftpLifecycleState): void {
    const metadata = this.buildSftpLifecycleMetadata(lifecycle);
    this.upsertLog({
      id: this.getSftpLifecycleLogId(lifecycle.endpointId),
      level:
        metadata.status === "error" || metadata.errorCount > 0
          ? "error"
          : "info",
      category: "session",
      kind: "sftp-lifecycle",
      ...logMessage("core.sftpSession"),
      metadata: metadata as unknown as Record<string, unknown>,
      createdAt: lifecycle.startedAt,
      updatedAt: lifecycle.endedAt ?? new Date().toISOString(),
    });
  }

  private buildSftpLifecycleMetadata(
    lifecycle: SftpLifecycleState,
  ): SftpLifecycleLogMetadata {
    const durationStart = lifecycle.connectedAt ?? lifecycle.startedAt;
    const durationMs = lifecycle.endedAt
      ? Math.max(
          0,
          new Date(lifecycle.endedAt).getTime() -
            new Date(durationStart).getTime(),
        )
      : null;
    return {
      endpointId: lifecycle.endpointId,
      hostId: lifecycle.hostId,
      hostLabel: lifecycle.hostLabel,
      title: lifecycle.title,
      startedAt: lifecycle.startedAt,
      connectedAt: lifecycle.connectedAt,
      endedAt: lifecycle.endedAt,
      durationMs,
      status: lifecycle.status,
      endReason: lifecycle.endReason,
      uploadedCount: lifecycle.uploadedCount,
      downloadedCount: lifecycle.downloadedCount,
      remoteCopyCount: lifecycle.remoteCopyCount,
      uploadedBytes: lifecycle.uploadedBytes,
      downloadedBytes: lifecycle.downloadedBytes,
      remoteCopyBytes: lifecycle.remoteCopyBytes,
      mkdirCount: lifecycle.mkdirCount,
      renameCount: lifecycle.renameCount,
      chmodCount: lifecycle.chmodCount,
      chownCount: lifecycle.chownCount,
      deleteCount: lifecycle.deleteCount,
      errorCount: lifecycle.errorCount,
      visitedPathCount: lifecycle.visitedPaths.size,
      lastPath: lifecycle.lastPath,
    };
  }

  private log(entry: ActivityLogInput): void {
    this.appendLog?.(entry);
  }

  private upsertLog(record: ActivityLogRecord): void {
    this.upsertLogRecord?.(withLocalTerminalHostname(record));
  }

  private getActiveContainerLifecycle(
    scopeId: string,
    lifecycleId: string,
  ): ContainerLifecycleState | null {
    const lifecycle = this.containerLifecycleByScopeId.get(scopeId);
    if (
      !lifecycle ||
      lifecycle.lifecycleId !== lifecycleId ||
      lifecycle.endedAt
    ) {
      return null;
    }
    return lifecycle;
  }

  private finalizeContainerLifecycle(
    scopeId: string,
    lifecycleId: string,
    status: "closed" | "error" | "unsupported",
    reason: string | null,
  ): void {
    const lifecycle = this.getActiveContainerLifecycle(scopeId, lifecycleId);
    if (!lifecycle) {
      return;
    }
    lifecycle.status = status;
    lifecycle.endedAt = new Date().toISOString();
    lifecycle.endReason = reason;
    if (status === "error") {
      lifecycle.errorCount += 1;
      lifecycle.lastError = reason;
    }
    this.containerLifecycleByScopeId.set(scopeId, lifecycle);
    this.upsertContainerLifecycleLog(lifecycle);
  }

  private upsertContainerLifecycleLog(
    lifecycle: ContainerLifecycleState,
  ): void {
    const durationMs = lifecycle.endedAt
      ? Math.max(
          0,
          new Date(lifecycle.endedAt).getTime() -
            new Date(lifecycle.startedAt).getTime(),
        )
      : null;
    const metadata: ContainerLifecycleLogMetadata = {
      lifecycleId: lifecycle.lifecycleId,
      hostId: lifecycle.hostId,
      hostLabel: lifecycle.hostLabel,
      workspaceKind: lifecycle.workspaceKind,
      transport: lifecycle.transport,
      runtime: lifecycle.runtime,
      startedAt: lifecycle.startedAt,
      connectedAt: lifecycle.connectedAt,
      endedAt: lifecycle.endedAt,
      durationMs,
      status: lifecycle.status,
      refreshCount: lifecycle.refreshCount,
      errorCount: lifecycle.errorCount,
      resourceCount: lifecycle.resourceCount,
      lastError: lifecycle.lastError,
      endReason: lifecycle.endReason,
    };
    this.upsertLog({
      id: `container:${lifecycle.lifecycleId}`,
      level:
        lifecycle.status === "error"
          ? "error"
          : lifecycle.status === "unsupported"
            ? "warn"
            : "info",
      category: "session",
      kind: "container-lifecycle",
      ...(lifecycle.workspaceKind === "ecs-cluster"
        ? logMessage("core.ecsContainersBrowse")
        : logMessage("core.containersConnect")),
      metadata: metadata as unknown as Record<string, unknown>,
      createdAt: lifecycle.startedAt,
      updatedAt: lifecycle.endedAt ?? new Date().toISOString(),
    });
  }

  private resolveContainerAction(
    type:
      | "containersStart"
      | "containersStop"
      | "containersRestart"
      | "containersRemove",
  ): HostContainerAction {
    if (type === "containersStart") {
      return "start";
    }
    if (type === "containersStop") {
      return "stop";
    }
    if (type === "containersRestart") {
      return "restart";
    }
    return "remove";
  }

  private recordContainerActionLog(input: {
    actionId: string;
    endpointId: string;
    containerId: string;
    action: HostContainerAction;
    startedAt: string;
    status: ContainerActionLogMetadata["status"];
    errorMessage: string | null;
  }): void {
    const lifecycle = this.containerLifecycleByScopeId.get(input.endpointId);
    const endpoint = this.containerEndpoints.get(input.endpointId);
    const completedAt = new Date().toISOString();
    const metadata: ContainerActionLogMetadata = {
      actionId: input.actionId,
      hostId: lifecycle?.hostId ?? endpoint?.hostId ?? "",
      hostLabel: lifecycle?.hostLabel ?? endpoint?.hostId ?? "Unknown host",
      containerId: input.containerId,
      containerName:
        this.containerNamesByEndpointId
          .get(input.endpointId)
          ?.get(input.containerId) ?? null,
      runtime: endpoint?.runtime ?? lifecycle?.runtime ?? null,
      action: input.action,
      status: input.status,
      startedAt: input.startedAt,
      completedAt,
      durationMs: Math.max(
        0,
        new Date(completedAt).getTime() - new Date(input.startedAt).getTime(),
      ),
      errorMessage: input.errorMessage,
    };
    const actionLabel =
      input.action === "start"
        ? t("core.action.start")
        : input.action === "stop"
          ? t("core.action.stop")
          : input.action === "restart"
            ? t("core.action.restart")
            : t("core.action.remove");
    this.upsertLog({
      id: `container-action:${input.actionId}`,
      level:
        input.status === "error"
          ? "error"
          : input.action === "remove"
            ? "warn"
            : "info",
      category: "audit",
      kind: "container-action",
      ...logMessage("core.containerActionLog", { action: actionLabel }),
      metadata: metadata as unknown as Record<string, unknown>,
      createdAt: input.startedAt,
      updatedAt: completedAt,
    });
  }

  /**
   * 렌더러가 센 명령 수를 받아 둔다. 명령이 시작될 때마다 오므로 **끝나는 순간을 잡을 필요가
   * 없다** — 세션이 어떻게 닫히든 마지막 값이 이미 여기 있다.
   *
   * 여기서는 값만 들고 있는다. 로그에 실리는 것은 그 다음에 세션 기록이 다시 쓰일 때이고,
   * 보통은 세션이 닫히는 순간이다. 유지시간은 닫힐 때에만 계산되므로 살아 있는 줄에는
   * 없는 것이 맞다.
   */
  setSessionCommandCount(sessionId: string, count: number): void {
    const lifecycle = this.sessionLifecycleById.get(sessionId);
    if (!lifecycle || !Number.isFinite(count) || count < 0) {
      return;
    }
    if (lifecycle.commandCount === count) {
      return;
    }
    lifecycle.commandCount = count;
    this.sessionLifecycleById.set(sessionId, lifecycle);
  }

  private getSessionLifecycleLogId(sessionId: string): string {
    return `session:${sessionId}`;
  }

  private getSftpLifecycleLogId(endpointId: string): string {
    return `sftp:${endpointId}`;
  }

  private getConnectionKindLabel(kind: SessionConnectionKind, tmux = false): string {
    let label: string;
    if (kind === "local") {
      label = "Local";
    } else if (kind === "aws-ssm") {
      label = "AWS SSM";
    } else if (kind === "aws-ecs-exec") {
      label = "AWS ECS Exec";
    } else if (kind === "serial") {
      label = "Serial";
    } else if (kind === "warpgate") {
      label = "Warpgate";
    } else if (kind === "mosh") {
      label = "Mosh";
    } else if (kind === "rdp") {
      // 원격 화면은 각자 매니저가 로그를 쓰지만(rdp-manager·vnc-manager), 표에서 종류를 읽는 곳은
      // 여기 하나다. 빠뜨리면 VNC 세션이 로그에 "SSH" 로 남는다.
      label = "RDP";
    } else if (kind === "vnc") {
      label = "VNC";
    } else {
      label = "SSH";
    }
    return tmux ? `${label} (tmux)` : label;
  }

  private markSessionConnected(sessionId: string): void {
    const lifecycle = this.sessionLifecycleById.get(sessionId);
    if (!lifecycle || lifecycle.connectedAt) {
      return;
    }
    const connectedAt = new Date().toISOString();
    lifecycle.connectedAt = connectedAt;
    lifecycle.status = "connected";
    lifecycle.disconnectedAt = null;
    lifecycle.disconnectReason = null;
    this.sessionLifecycleById.set(sessionId, lifecycle);

    const metadata: SessionLifecycleLogMetadata = {
      sessionId,
      hostId: lifecycle.hostId,
      hostLabel: lifecycle.hostLabel,
      title: lifecycle.title,
      connectionDetails: lifecycle.connectionDetails,
      connectionKind: lifecycle.connectionKind,
      awsTransport: lifecycle.awsTransport,
      tmux: lifecycle.tmux,
      connectedAt,
      disconnectedAt: null,
      durationMs: null,
      status: "connected",
      disconnectReason: null,
      recordingId: lifecycle.recordingId,
      hasReplay: lifecycle.hasReplay,
    };
    this.upsertLog({
      id: this.getSessionLifecycleLogId(sessionId),
      level: "info",
      category: "session",
      kind: "session-lifecycle",
      ...logMessage("core.sessionLog", {
        kind: this.getConnectionKindLabel(lifecycle.connectionKind, lifecycle.tmux),
      }),
      metadata: metadata as unknown as Record<string, unknown>,
      createdAt: connectedAt,
      updatedAt: connectedAt,
    });
  }

  private finalizeSessionLifecycle(
    sessionId: string,
    status: "closed" | "error",
    disconnectReason: string | null,
  ): void {
    const lifecycle = this.sessionLifecycleById.get(sessionId);
    if (!lifecycle) {
      return;
    }
    if (lifecycle.disconnectedAt) {
      return;
    }
    // 로컬 터미널은 연결 전 실패를 lifecycle 로그로 남기지 않는다(generic 로그로만 처리).
    if (lifecycle.connectionKind === "local" && !lifecycle.connectedAt) {
      return;
    }
    const disconnectedAt = new Date().toISOString();
    // 연결 전 실패(connectedAt 없음)도 기록한다. 기준 시각은 실패 시각, duration은 null.
    const referenceAt = lifecycle.connectedAt ?? disconnectedAt;
    const durationMs = lifecycle.connectedAt
      ? Math.max(
          0,
          new Date(disconnectedAt).getTime() -
            new Date(lifecycle.connectedAt).getTime(),
        )
      : null;
    lifecycle.disconnectedAt = disconnectedAt;
    lifecycle.disconnectReason = disconnectReason;
    lifecycle.status = status;
    this.sessionLifecycleById.set(sessionId, lifecycle);

    const metadata: SessionLifecycleLogMetadata = {
      sessionId,
      hostId: lifecycle.hostId,
      hostLabel: lifecycle.hostLabel,
      title: lifecycle.title,
      connectionDetails: lifecycle.connectionDetails,
      connectionKind: lifecycle.connectionKind,
      tmux: lifecycle.tmux,
      connectedAt: referenceAt,
      disconnectedAt,
      durationMs,
      status,
      commandCount: lifecycle.commandCount,
      disconnectReason,
      recordingId: lifecycle.recordingId,
      hasReplay: lifecycle.hasReplay,
    };
    this.upsertLog({
      id: this.getSessionLifecycleLogId(sessionId),
      level: status === "error" ? "error" : "info",
      category: "session",
      kind: "session-lifecycle",
      ...logMessage("core.sessionLog", {
        kind: this.getConnectionKindLabel(lifecycle.connectionKind, lifecycle.tmux),
      }),
      metadata: metadata as unknown as Record<string, unknown>,
      createdAt: referenceAt,
      updatedAt: disconnectedAt,
    });
  }
}
