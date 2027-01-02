import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import type { AiSettings } from "@shared";
import type {
  CodexAuthStatus,
  CodexLoginStart,
  CodexModel,
  CodexRateWindow,
  CodexUsage,
} from "../../shared/ai";
import { t } from '../i18n';
import { ensureCodex, findCodex, needsCodexDownload } from "./codex-runtime";

// Codex(ChatGPT 계정) 연동의 main 프로세스 배관.
// - 인증: `codex app-server` 자식 프로세스와 stdio JSON-RPC 로 통신(login/status/logout).
//   토큰 저장·갱신은 codex 가 CODEX_HOME/auth.json 에 알아서 한다(우리는 시크릿을 만지지 않음).
// - CODEX_HOME 은 userData/codex 로 앱 격리(사용자의 ~/.codex 와 분리 — 여기 로그인/로그아웃이
//   codex CLI 에 영향을 주지 않는다).
// - 채팅(provider-codex.ts)도 같은 바이너리·CODEX_HOME 을 쓴다.

type JsonRpcResponse = { id: number; result?: unknown; error?: { code: number; message: string } };
type JsonRpcNotification = { method: string; params?: unknown };

type LoginStartResponse =
  | { type: "chatgpt"; loginId: string; authUrl: string }
  | { type: string };

type AccountReadResponse = {
  account: null | { type: string; email?: unknown; planType?: unknown };
  requiresOpenaiAuth?: boolean;
};

type RateWindowResponse = {
  usedPercent?: unknown;
  windowDurationMins?: unknown;
  resetsAt?: unknown;
};
type RateLimitsResponse = {
  rateLimits?: {
    planType?: unknown;
    primary?: RateWindowResponse | null;
    secondary?: RateWindowResponse | null;
  } | null;
};

type ModelListResponse = {
  data?: Array<{
    id?: unknown;
    model?: unknown;
    displayName?: unknown;
    description?: unknown;
    hidden?: unknown;
    isDefault?: unknown;
  }> | null;
};

// codex 실행 파일. 패키지 앱은 ensureCodex 로 마련한 뒤에 부른다. 개발 중에 플랫폼 패키지가 없으면 PATH 의 codex 를 쓴다.
export function resolveCodexBin(): string {
  return findCodex()?.binaryPath ?? (process.platform === "win32" ? "codex.exe" : "codex");
}

function pathEnvKey(env: Record<string, string>): string {
  if (process.platform !== "win32") {
    return "PATH";
  }
  return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "Path";
}

function prependPathDirs(env: Record<string, string>, pathDirs: string[]): void {
  if (pathDirs.length === 0) {
    return;
  }
  const key = pathEnvKey(env);
  const existingEntries = (env[key] ?? "")
    .split(path.delimiter)
    .filter((entry) => entry && !pathDirs.includes(entry));
  env[key] = [...pathDirs, ...existingEntries].join(path.delimiter);
}

export function resolveCodexHome(): string {
  const home = path.join(app.getPath("userData"), "codex");
  mkdirSync(home, { recursive: true });
  return home;
}

/** 로그인한 적이 있는가 — codex 가 로그인 정보를 이 파일에 두고 로그아웃하면 지운다. */
export function hasCodexLogin(): boolean {
  return existsSync(path.join(resolveCodexHome(), "auth.json"));
}

/** 이미 Codex 를 쓰던 사람은 물어볼 때 기다리지 않게 앱을 켤 때 받아 둔다. 실패해도 조용히 넘어간다 — 쓸 때 다시 받는다. */
export async function downloadCodexAhead(ai: AiSettings | undefined): Promise<void> {
  if (ai?.enabled && ai.providerId === "codex" && hasCodexLogin()) {
    await ensureCodex().catch(() => undefined);
  }
}

// codex 프로세스(app-server·exec 공용)에 넘길 환경. SDK 의 env 옵션은 process.env 를
// 상속하지 않으므로 반드시 스프레드해서 만든다.
export function codexEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  env.CODEX_HOME = resolveCodexHome();
  const installation = findCodex();
  if (installation) {
    env.CODEX_MANAGED_BY_NPM = "1";
    env.CODEX_MANAGED_PACKAGE_ROOT = installation.packageRoot;
  }
  prependPathDirs(env, installation?.pathDirs ?? []);
  return env;
}

/**
 * 예전 버전이 남긴 것을 지운다 — 물을 때마다 쌓인 대화 기록과, 앱이 쓰지 않는 플러그인 자료다. 이제는 둘 다 생기지 않는다(대화는
 * provider-codex.ts 의 --ephemeral, 플러그인은 아래 spawnCodex).
 */
async function removeFormerData(): Promise<void> {
  const home = resolveCodexHome();
  const names = await readdir(home);
  const former = ["plugins", ".tmp", path.join("cache", "remote_plugin_catalog")];
  // 대화는 sessions 와 데이터베이스에 들어 있다. 데이터베이스는 codex 가 다시 만드니 sessions 가 있을 때만 지운다.
  if (names.includes("sessions")) {
    former.push(...names.filter((name) => /^(state|thread_history|turn_metadata)_\d/.test(name)), "sessions");
  }
  for (const name of former) {
    await rm(path.join(home, name), { recursive: true, force: true });
  }
}

let formerDataRemoved: Promise<void> | null = null;

/** codex 를 띄운다. 플러그인은 끈다 — 켜 두면 띄우자마자 앱이 쓰지 않는 파일을 5천 개 넘게 받는다. */
export async function spawnCodex(
  args: string[],
  options: { env?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<ChildProcessWithoutNullStreams> {
  // 떠 있는 codex 가 쓰는 것을 지우지 않게, 앱을 켜고 처음 띄우기 전에 한 번만 한다.
  formerDataRemoved ??= removeFormerData().catch((error: unknown) =>
    console.warn("[codex] could not remove old data", error),
  );
  await formerDataRemoved;
  return spawn(resolveCodexBin(), [...args, "-c", "features.plugins=false"], {
    env: { ...codexEnv(), ...options.env },
    signal: options.signal,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

// `codex app-server` JSON-RPC 클라이언트. 첫 요청 때 lazy spawn 하고 재사용한다.
// 프로세스가 죽으면 pending 을 전부 reject 하고 다음 요청에서 재기동한다.
export class CodexAppServerClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (reason: Error) => void }
  >();
  private initPromise: Promise<void> | null = null;

  constructor(
    private readonly spawnProcess: () => Promise<ChildProcessWithoutNullStreams> = () =>
      spawnCodex(["app-server"]),
  ) {
    super();
  }

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    await this.start();
    return this.send<T>(method, params);
  }

  stop(): void {
    this.child?.kill();
    this.child = null;
    this.initPromise = null;
  }

  private start(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.startInner().catch((error) => {
        // 기동 실패(바이너리 없음 등)를 캐시하지 않는다 — 다음 요청에서 재시도.
        this.initPromise = null;
        throw error;
      });
    }
    return this.initPromise;
  }

  private async startInner(): Promise<void> {
    await ensureCodex();
    const child = await this.spawnProcess();
    this.child = child;

    child.once("error", (error) => {
      this.failAll(error instanceof Error ? error : new Error(String(error)));
    });
    // 서버가 죽은 뒤 그 죽음(exit)을 처리하기 전에 쓰면 EPIPE 가 난다 — 받지 않으면 잡히지 않은 예외가 되어 Electron 기본 알림
    // 창이 메인을 멈춘다(코어에서 실제로 겪음). 기다리던 요청은 exit 처리기가 실패로 끝낸다.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      console.warn(`[codex] input stream failed (${error.code ?? error.message}); the app server is gone`);
    });
    child.once("exit", (code, signal) => {
      this.failAll(new Error(t('codexServer.exited', { code: code ?? signal ?? "unknown" })));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.emit("stderr", chunk.toString("utf8"));
    });

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => this.handleLine(line));

    await this.send("initialize", {
      clientInfo: { name: "dolgate", title: "Dolgate", version: app.getVersion() },
      capabilities: { experimentalApi: true },
    });
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
    this.child = null;
    this.initPromise = null;
    this.emit("exit", error);
  }

  private send<T>(method: string, params?: unknown): Promise<T> {
    const child = this.child;
    if (!child) {
      return Promise.reject(new Error(t('codexServer.notRunning')));
    }
    const id = this.nextId++;
    const payload = params === undefined ? { method, id } : { method, id, params };
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    });
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return promise;
  }

  private handleLine(line: string): void {
    if (!line.trim()) {
      return;
    }
    let message: JsonRpcResponse | JsonRpcNotification;
    try {
      message = JSON.parse(line) as JsonRpcResponse | JsonRpcNotification;
    } catch {
      this.emit("stderr", t('codexServer.nonJson', { line }));
      return;
    }
    if ("id" in message) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(message.error.message));
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    this.emit("notification", message);
  }
}

// 인증 편의 메서드 — 렌더러가 authUrl 을 외부 브라우저로 열고 status 폴링으로 완료를 감지한다.
export async function codexLoginStart(client: CodexAppServerClient): Promise<CodexLoginStart> {
  const response = await client.request<LoginStartResponse>("account/login/start", { type: "chatgpt" });
  if (response.type !== "chatgpt" || !("authUrl" in response)) {
    throw new Error(t('codexServer.noLoginUrl'));
  }
  return { loginId: response.loginId, authUrl: response.authUrl };
}

export async function codexAuthStatus(client: CodexAppServerClient): Promise<CodexAuthStatus> {
  // 로그인한 적이 없으면 물어볼 것도 없다. 설정에서 Codex 를 골라 보기만 한 사람이 내려받게 하지 않는다.
  if (needsCodexDownload() && !hasCodexLogin()) {
    return { authenticated: false, authMode: null, email: null, planType: null };
  }
  const response = await client.request<AccountReadResponse>("account/read", { refreshToken: true });
  const account = response.account;
  return {
    authenticated: Boolean(account),
    authMode: account?.type ?? null,
    email: account && typeof account.email === "string" ? account.email : null,
    planType: account && typeof account.planType === "string" ? account.planType : null,
  };
}

export async function codexLogout(client: CodexAppServerClient): Promise<void> {
  await client.request("account/logout");
}

function toRateWindow(raw: RateWindowResponse | null | undefined): CodexRateWindow | null {
  if (!raw || typeof raw.usedPercent !== "number" || typeof raw.windowDurationMins !== "number") {
    return null;
  }
  return {
    usedPercent: raw.usedPercent,
    windowMinutes: raw.windowDurationMins,
    resetsAt: typeof raw.resetsAt === "number" ? raw.resetsAt : null,
  };
}

// 플랜 사용량(rate limit 창) 조회. 미인증/미지원이면 window 들이 null 인 요약을 돌려준다(throw 안 함).
export async function codexUsage(client: CodexAppServerClient): Promise<CodexUsage> {
  const response = await client.request<RateLimitsResponse>("account/rateLimits/read");
  const limits = response.rateLimits ?? null;
  return {
    planType: limits && typeof limits.planType === "string" ? limits.planType : null,
    primary: toRateWindow(limits?.primary),
    secondary: toRateWindow(limits?.secondary),
  };
}

// 사용 가능한 모델 목록(model/list) — 설정의 모델 select 용. 계정/플랜·바이너리 버전에 따라
// 달라지므로 정적 목록 대신 이걸 신뢰한다. 숨김 모델은 제외하고 서버 순서를 유지한다.
export async function codexListModels(client: CodexAppServerClient): Promise<CodexModel[]> {
  const response = await client.request<ModelListResponse>("model/list", {});
  const items = Array.isArray(response.data) ? response.data : [];
  const models: CodexModel[] = [];
  for (const item of items) {
    const model = typeof item.model === "string" ? item.model.trim() : "";
    const fallbackId = typeof item.id === "string" ? item.id.trim() : "";
    const id = model || fallbackId;
    if (!id || item.hidden === true) {
      continue;
    }
    models.push({
      id,
      displayName:
        typeof item.displayName === "string" && item.displayName.trim()
          ? item.displayName.trim()
          : id,
      description:
        typeof item.description === "string" && item.description.trim()
          ? item.description.trim()
          : null,
      isDefault: item.isDefault === true,
    });
  }
  return models;
}

// 앱 전역 공유 인스턴스(첫 사용 때 spawn). 앱 종료 시 정리.
let sharedClient: CodexAppServerClient | null = null;

export function getCodexAppServer(): CodexAppServerClient {
  if (!sharedClient) {
    sharedClient = new CodexAppServerClient();
    app.once("will-quit", () => {
      sharedClient?.stop();
      sharedClient = null;
    });
  }
  return sharedClient;
}
