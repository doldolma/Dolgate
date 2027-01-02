import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { ThreadEvent, ThreadItem } from "@openai/codex-sdk";

import type {
  AiChatMessage,
  AiChatRequest,
  AiChatResult,
  AiTestResult,
  AiToolEvent,
} from "../../shared/ai";
import { mergeTextAttachments } from "../../shared/ai";
import type { ProviderAdapter, ProviderChatOptions, ProviderConfig } from "./provider";
import { AiRequestError, normalizeAiError } from "./provider-errors";
import { codexAuthStatus, getCodexAppServer, resolveCodexHome, spawnCodex } from "./codex-app-server";
import { CODEX_AUTO_MODEL, normalizeCodexModel } from "./codex-models";
import { t } from '../i18n';
import { logMessage } from "../activity-log-message";

// codex 프로세스 env 에서 bearer 토큰을 읽게 할 변수 이름(mcp_servers.<name>.bearer_token_env_var).
const MCP_TOKEN_ENV = "DOLGATE_MCP_TOKEN";
// run_in_terminal 승인 대기(사용자 응답) 동안 MCP 호출이 타임아웃되지 않도록 넉넉히.
const MCP_TOOL_TIMEOUT_SEC = 1200;

// AiService 가 채팅마다 등록해 주는 dolssh 도구 MCP 엔드포인트.
export interface CodexMcpEndpoint {
  url: string;
  token: string;
}

// Codex(ChatGPT 계정) 어댑터. API 키 대신 CODEX_HOME 의 로그인 세션을 쓰고,
// 요청마다 새 thread 에 대화 히스토리를 평탄화해 넣는다(stateless — dolssh 가 매 턴
// 전체 히스토리를 재전송하는 구조와 맞춤). dolssh 도구는 function calling 대신
// localhost MCP 서버(codex-mcp-server.ts)로 노출되어 codex 가 직접 호출한다.
export class CodexAdapter implements ProviderAdapter {
  readonly id = "codex" as const;
  private readonly model: string;

  constructor(
    config: ProviderConfig,
    private readonly mcp?: CodexMcpEndpoint,
  ) {
    this.model = normalizeCodexModel(config.model);
  }

  async testConnection(): Promise<AiTestResult> {
    try {
      const status = await codexAuthStatus(getCodexAppServer());
      if (!status.authenticated) {
        return {
          ok: false,
          reason: "auth",
          message: t('codex.loginRequired'),
        };
      }
      const detail = [status.email, status.planType].filter(Boolean).join(" · ");
      return {
        ok: true,
        message: t('codex.signedIn', { detail: detail ? ` — ${detail}` : "" }),
      };
    } catch (error) {
      const normalized = normalizeAiError(error);
      return { ok: false, reason: normalized.reason, message: normalized.message };
    }
  }

  async chat(request: AiChatRequest, opts: ProviderChatOptions): Promise<AiChatResult> {
    const model = normalizeCodexModel(request.model || this.model);
    const { prompt, imagePaths, cleanup } = await buildCodexInput(request.messages, {
      hasRemoteTools: Boolean(this.mcp),
    });
    try {
      const args = [
        // "auto" 는 model 을 생략해 codex 가 권장 기본 모델을 고르게 한다(model/list 의 isDefault).
        ...(model && model !== CODEX_AUTO_MODEL ? ["--model", model] : []),
        // 원격(SSH) 세션 어시스턴트 컨텍스트 — codex 의 로컬 도구는 읽기전용으로 묶고
        // 승인 프롬프트 없이(대화형 아님) 돌린다. 작업 디렉토리는 CODEX_HOME 으로 고정.
        "--sandbox",
        "read-only",
        "-c",
        'approval_policy="never"',
        "--skip-git-repo-check",
        "--cd",
        resolveCodexHome(),
        ...imagePaths.flatMap((imagePath) => ["--image", imagePath]),
      ];
      const env: Record<string, string> = {};
      if (this.mcp) {
        env[MCP_TOKEN_ENV] = this.mcp.token;
        // dolssh 도구 MCP 서버 연결(채팅마다 1회용 토큰). 키는 `codex mcp add --url
        // --bearer-token-env-var` 가 config.toml 에 쓰는 이름과 동일하게 맞춘다.
        for (const setting of [
          `url="${this.mcp.url}"`,
          `bearer_token_env_var="${MCP_TOKEN_ENV}"`,
          `tool_timeout_sec=${MCP_TOOL_TIMEOUT_SEC}`,
          // codex 는 MCP 도구 호출마다 승인을 요구하고, 비대화형(exec)에선
          // "user cancelled MCP tool call" 로 자동 취소된다. dolssh 도구는
          // 자체 승인 게이트(변경 명령 → 승인 카드)가 있으므로 codex 쪽은
          // 자동 승인("approve")으로 둔다 — 승인 관문은 dolssh 하나로 단일화.
          'default_tools_approval_mode="approve"',
        ]) {
          args.push("-c", `mcp_servers.dolgate.${setting}`);
        }
      }
      const events = runCodex(args, prompt, env, opts.signal);

      let streamedText = "";
      // 최종 답변 = 마지막 agent_message 항목. 도구 호출 앞의 예고 문장(별도 항목)은
      // 델타로만 흘려보내고 최종 텍스트에서 제외한다 — 렌더러가 그런 중간 텍스트를
      // "작업 내역"(generationTrace)으로 접는 기존 프로바이더 동작과 맞춤(중복 방지).
      let lastAgentMessage = "";
      let usage: AiChatResult["usage"];
      let failure: string | null = null;
      // agent_message/reasoning 은 item.updated 마다 전체 텍스트가 다시 오므로 항목별 직전 길이와의 diff 를 델타로 방출.
      const emittedLengths = new Map<string, number>();
      // reasoning 항목 사이 문단 구분용 — 새 항목의 첫 청크 앞에만 빈 줄을 붙인다.
      let thinkingEmitted = false;

      try {
        for await (const event of events) {
          if (isItemEvent(event)) {
            const item = event.item;
            if (item.type === "agent_message") {
              const delta = itemTextGrowth(emittedLengths, item);
              if (delta) {
                streamedText += delta;
                opts.onDelta({ kind: "text", text: delta });
              }
              if (event.type === "item.completed") {
                lastAgentMessage = item.text;
              }
            } else if (item.type === "reasoning") {
              // 추론 요약을 실시간 thinking 델타로 흘린다 — codex 는 추론이 길어(수십 초)
              // 이걸 버리면 도구 호출 전까지 패널이 멈춘 것처럼 보인다.
              const isNewItem = !emittedLengths.has(item.id);
              const delta = itemTextGrowth(emittedLengths, item);
              if (delta) {
                opts.onDelta({
                  kind: "thinking",
                  text: isNewItem && thinkingEmitted ? `\n\n${delta}` : delta,
                });
                thinkingEmitted = true;
              }
            } else if (item.type === "web_search" || item.type === "command_execution") {
              // codex 내장 활동은 dolgate MCP 브리지를 안 거쳐 침묵하므로 여기서 도구 칩으로 올린다.
              // (dolssh 도구는 MCP invoke 시점에 AiService 가 칩을 올리므로 mcp_tool_call 은 제외.)
              // command_execution 의 item.updated 는 출력 청크마다 와서 건너뛴다(칩 내용 불변).
              if (event.type !== "item.updated" || item.type === "web_search") {
                opts.onToolEvent?.(builtinToolEvent(item, event.type));
              }
            }
            if (event.type === "item.completed") {
              logCodexItem(item);
            }
          } else if (event.type === "turn.completed") {
            usage = {
              inputTokens: event.usage.input_tokens,
              outputTokens: event.usage.output_tokens,
            };
          } else if (event.type === "turn.failed") {
            failure = event.error.message;
          } else if (event.type === "error") {
            failure = event.message;
          }
        }
      } catch (error) {
        throw mapCodexFailure(failure ?? errorMessage(error));
      }

      if (failure) {
        throw mapCodexFailure(failure);
      }
      return { text: lastAgentMessage || streamedText, finishReason: "stop", usage };
    } finally {
      await cleanup();
    }
  }
}

/**
 * codex 에 한 번 묻고 이벤트를 받는다. SDK 로 부르면 물을 때마다 대화 전체가 codex 의 파일과 데이터베이스에 저장된다 — 앱은 늘 대화를 통째로
 * 보내므로 다시 쓸 일이 없다. 저장하지 않는 옵션(--ephemeral)이 SDK 에는 없어 직접 띄운다.
 */
async function* runCodex(
  args: string[],
  prompt: string,
  env: Record<string, string>,
  signal: AbortSignal,
): AsyncGenerator<ThreadEvent> {
  const child = await spawnCodex(["exec", "--json", "--ephemeral", ...args], { env, signal });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const closed = new Promise<string>((resolve, reject) => {
    child.on("error", reject);
    child.once("close", (code, killedBy) => resolve(killedBy ? `signal ${killedBy}` : `code ${code}`));
  });
  closed.catch(() => undefined); // 아래에서 기다리기 전에 실패할 수 있다.
  child.stdin.on("error", () => undefined); // 먼저 죽은 codex 에 쓰면 난다. 까닭은 아래에서 알린다.
  child.stdin.end(prompt);
  try {
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      yield JSON.parse(line) as ThreadEvent;
    }
    const end = await closed;
    if (end !== "code 0") {
      throw new Error(`Codex Exec exited with ${end}: ${stderr}`);
    }
  } finally {
    child.kill();
  }
}

type ItemEvent = Extract<ThreadEvent, { type: "item.started" | "item.updated" | "item.completed" }>;

function isItemEvent(event: ThreadEvent): event is ItemEvent {
  return (
    event.type === "item.started" ||
    event.type === "item.updated" ||
    event.type === "item.completed"
  );
}

// item.updated 는 항목의 전체 텍스트를 다시 보내므로, 직전 방출 길이 이후의 증가분만 돌려준다.
function itemTextGrowth(emitted: Map<string, number>, item: { id: string; text: string }): string {
  const previous = emitted.get(item.id) ?? 0;
  if (item.text.length <= previous) {
    return "";
  }
  emitted.set(item.id, item.text.length);
  return item.text.slice(previous);
}

// codex 내장 도구(web_search·로컬 command_execution) 활동을 UI 도구 칩 이벤트로 변환한다.
function builtinToolEvent(
  item: Extract<ThreadItem, { type: "web_search" | "command_execution" }>,
  eventType: ItemEvent["type"],
): AiToolEvent {
  if (item.type === "web_search") {
    return {
      id: item.id,
      name: "web_search",
      status: eventType === "item.completed" ? "done" : "running",
      label: t('codex.webSearch', { query: item.query || "…" }),
    };
  }
  const failed = item.status === "failed" || (item.exit_code !== undefined && item.exit_code !== 0);
  return {
    id: item.id,
    name: "command_execution",
    status: eventType !== "item.completed" ? "running" : failed ? "error" : "done",
    label: t('codex.localRun', { command: item.command }),
  };
}

// codex 쪽 도구 활동을 main 로그로 남긴다 — 문제(도구 실패·의도치 않은 로컬 실행)를
// 패널 밖에서도 추적할 수 있게. 최종 텍스트/usage 외 항목은 여기서만 관찰된다.
function logCodexItem(item: ThreadItem): void {
  if (process.env.VITEST) {
    return;
  }
  if (item.type === "mcp_tool_call") {
    if (item.status === "failed") {
      console.error("[ai][codex] MCP tool failed", {
        tool: item.tool,
        error: item.error?.message ?? "unknown",
      });
    }
    return;
  }
  if (item.type === "command_execution") {
    // 프롬프트로 억제해 둔 로컬 실행이 일어났다는 신호 — read-only 샌드박스라 무해하지만 추적한다.
    console.error("[ai][codex] local command executed", {
      command: item.command,
      exitCode: item.exit_code ?? null,
      status: item.status,
    });
    return;
  }
  if (item.type === "error") {
    console.error("[ai][codex] stream item error", { message: item.message });
  }
}

// codex 실패 메시지를 정규화 가능한 에러로. 로그인 만료가 제일 흔한 케이스라 별도 안내.
function mapCodexFailure(message: string): Error {
  const normalized = normalizeCodexFailureMessage(message);
  if (/not supported when using Codex with a ChatGPT account|model metadata|unknown model/i.test(normalized)) {
    return new AiRequestError(
      "model-not-found",
      t('codex.unsupportedModel'),
    );
  }
  if (/unauthorized|401|not\s*logged\s*in|login|auth/i.test(normalized)) {
    return new AiRequestError(
      "auth",
      t('codex.authExpired'),
    );
  }
  return new Error(normalized);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeCodexFailureMessage(message: string): string {
  const extracted = extractCodexJsonMessage(message);
  const stripped = extracted
    .replace(/Codex Exec exited with (?:code \d+|signal [^:]+):/gi, "")
    .replace(/Reading prompt from stdin\.\.\./gi, "")
    .trim();
  return stripped || t('codex.requestFailed');
}

function extractCodexJsonMessage(message: string): string {
  const lines = message.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of [...lines].reverse()) {
    if (!line.startsWith("{") || !line.endsWith("}")) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as {
        message?: unknown;
        error?: { message?: unknown };
        item?: { message?: unknown };
      };
      const candidate = parsed.error?.message ?? parsed.message ?? parsed.item?.message;
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate;
      }
    } catch {
      // Keep scanning older lines.
    }
  }
  return message;
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

interface CodexInput {
  prompt: string;
  imagePaths: string[];
  cleanup: () => Promise<void>;
}

interface BuildCodexInputOptions {
  // dolgate MCP 도구(원격 호스트 도구)가 연결되어 있는지 — 마지막 지시문이 달라진다.
  hasRemoteTools?: boolean;
}

// 대화 히스토리를 단일 프롬프트로 평탄화하고, 이미지 첨부는 임시 파일로 내려 local_image 로 넘긴다.
// role:"tool" 턴(다른 프로바이더에서 넘어온 히스토리)은 도구 결과 텍스트만 보존한다.
export async function buildCodexInput(
  messages: AiChatMessage[],
  options: BuildCodexInputOptions = {},
): Promise<CodexInput> {
  const sections: string[] = [];
  const imagePaths: string[] = [];
  let tempDir: string | null = null;

  const ensureTempDir = async (): Promise<string> => {
    if (!tempDir) {
      tempDir = path.join(os.tmpdir(), `dolgate-codex-${randomUUID()}`);
      await mkdir(tempDir, { recursive: true });
    }
    return tempDir;
  };

  for (const message of messages) {
    if (message.role === "system") {
      sections.push(`## System\n${message.content}`);
      continue;
    }
    if (message.role === "tool") {
      const results = (message.toolResults ?? [])
        .map((result) => result.content)
        .filter(Boolean)
        .join("\n");
      if (results) {
        sections.push(`## Tool output\n${results}`);
      }
      continue;
    }
    const label = message.role === "user" ? "## User" : "## Assistant";
    const text = mergeTextAttachments(message.content, message.attachments);
    for (const attachment of message.attachments ?? []) {
      if (attachment.kind !== "image") {
        continue;
      }
      const extension = IMAGE_EXTENSIONS[attachment.mediaType] ?? "png";
      const filePath = path.join(await ensureTempDir(), `${randomUUID()}.${extension}`);
      await writeFile(filePath, Buffer.from(attachment.dataBase64, "base64"));
      imagePaths.push(filePath);
    }
    if (text) {
      sections.push(`${label}\n${text}`);
    } else if (message.role === "user" && (message.attachments?.length ?? 0) > 0) {
      sections.push(`${label}\n(attached image)`);
    }
  }

  sections.push(
    options.hasRemoteTools
      ? "## Instructions\nReply to the last user message above, in the same language the user used. " +
          "You are assisting with a REMOTE terminal session. The connected remote host is reachable ONLY " +
          "through the dolgate MCP tools (inspect_command, run_in_terminal, read_terminal_output, …) — " +
          "use them to inspect or act on the host, then answer directly with a clear summary. " +
          "Do NOT run local shell commands or read local files on this machine; they target the wrong computer."
      : "## Instructions\nReply to the last user message above, in the same language the user used. " +
          "Answer directly in text. Do not run local commands, read local files, or modify anything — " +
          "you are assisting with a remote terminal session, so suggest commands for the user to run instead.",
  );

  return {
    prompt: sections.join("\n\n"),
    imagePaths,
    cleanup: async () => {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}
