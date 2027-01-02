import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { PassThrough, Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const appServerMocks = vi.hoisted(() => ({
  codexAuthStatus: vi.fn(),
  spawnCodex: vi.fn(),
}));

// electron 의존(app.getPath 등)을 피하기 위해 배관 모듈 전체를 목으로 대체한다.
vi.mock("./codex-app-server", () => ({
  resolveCodexHome: () => "/mock/codex-home",
  getCodexAppServer: () => ({}),
  codexAuthStatus: appServerMocks.codexAuthStatus,
  spawnCodex: appServerMocks.spawnCodex,
}));

import { CodexAdapter, buildCodexInput } from "./provider-codex";
import type { AiChatMessage } from "../../shared/ai";
import { AiRequestError } from "./provider-errors";

/** codex 가 이 이벤트들을 내고 끝난다. 받은 질문을 돌려준다. */
function codexAnswers(events: unknown[], end: { code: number; stderr: string } = { code: 0, stderr: "" }) {
  const asked = { prompt: "" };
  appServerMocks.spawnCodex.mockImplementation(async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: Readable.from(events.map((event) => `${JSON.stringify(event)}\n`)),
      stderr: Readable.from([end.stderr]),
      kill: vi.fn(),
    });
    child.stdin.on("data", (chunk: Buffer) => {
      asked.prompt += chunk.toString();
    });
    child.stdout.once("end", () => setImmediate(() => child.emit("close", end.code, null)));
    return child;
  });
  return asked;
}

/** codex 를 띄울 때 넘긴 것. */
const spawned = () => {
  const [args, options] = appServerMocks.spawnCodex.mock.calls[0] as [string[], { env: Record<string, string> }];
  return { args, env: options.env, after: (flag: string) => args[args.indexOf(flag) + 1] };
};

function makeAdapter(model = "gpt-5.5") {
  return new CodexAdapter({ providerId: "codex", model, apiKey: "" });
}

describe("CodexAdapter.chat", () => {
  beforeEach(() => {
    appServerMocks.spawnCodex.mockReset();
  });

  it("flattens history into a single prompt and emits streamed deltas", async () => {
    const asked = codexAnswers([
      { type: "thread.started", thread_id: "t1" },
      { type: "item.updated", item: { id: "m1", type: "agent_message", text: "안녕" } },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "안녕하세요" } },
      {
        type: "turn.completed",
        usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 },
      },
    ]);

    const deltas: string[] = [];
    const result = await makeAdapter().chat(
      {
        model: "gpt-5.5",
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "이전 질문" },
          { role: "assistant", content: "이전 답" },
          { role: "user", content: "지금 질문" },
        ],
      },
      {
        signal: new AbortController().signal,
        onDelta: (delta) => {
          if (delta.kind === "text") {
            deltas.push(delta.text);
          }
        },
      },
    );

    expect(deltas).toEqual(["안녕", "하세요"]);
    expect(result.text).toBe("안녕하세요");
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });

    // 읽기전용 샌드박스 + 승인 없음으로 묻고, codex 쪽에는 대화를 저장하지 않는다.
    const { args, after } = spawned();
    expect(args.slice(0, 3)).toEqual(["exec", "--json", "--ephemeral"]);
    expect(args).toContain('approval_policy="never"');
    expect(args).toContain("--skip-git-repo-check");
    expect(after("--sandbox")).toBe("read-only");
    expect(after("--cd")).toBe("/mock/codex-home");
    expect(after("--model")).toBe("gpt-5.5");
    // 프롬프트에 히스토리가 라벨과 함께 평탄화된다.
    expect(asked.prompt).toContain("## System\nbe brief");
    expect(asked.prompt).toContain("## User\n이전 질문");
    expect(asked.prompt).toContain("## Assistant\n이전 답");
    expect(asked.prompt).toContain("## User\n지금 질문");
  });

  it("returns only the LAST agent message as final text (pre-tool preamble stays delta-only)", async () => {
    codexAnswers([
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "확인하겠습니다." } },
      { type: "item.completed", item: { id: "tool", type: "mcp_tool_call", server: "dolgate", tool: "inspect_command", status: "completed" } },
      { type: "item.completed", item: { id: "m2", type: "agent_message", text: "DSM 7.3.2 입니다." } },
    ]);
    const deltas: string[] = [];
    const result = await makeAdapter().chat(
      { model: "gpt-5.5", messages: [{ role: "user", content: "os?" }] },
      {
        signal: new AbortController().signal,
        onDelta: (delta) => {
          if (delta.kind === "text") {
            deltas.push(delta.text);
          }
        },
      },
    );
    // 예고 문장은 스트리밍 델타로만 나가고(렌더러가 작업 내역으로 접음), 최종 텍스트는 마지막 메시지만.
    expect(deltas).toEqual(["확인하겠습니다.", "DSM 7.3.2 입니다."]);
    expect(result.text).toBe("DSM 7.3.2 입니다.");
  });

  it("streams reasoning as thinking deltas (item diff + paragraph break between items)", async () => {
    codexAnswers([
      { type: "item.started", item: { id: "r1", type: "reasoning", text: "" } },
      { type: "item.updated", item: { id: "r1", type: "reasoning", text: "**로그 확인**" } },
      { type: "item.completed", item: { id: "r1", type: "reasoning", text: "**로그 확인** 진행" } },
      { type: "item.completed", item: { id: "r2", type: "reasoning", text: "이제 답변 정리" } },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "답입니다" } },
    ]);
    const thinking: string[] = [];
    const texts: string[] = [];
    const result = await makeAdapter().chat(
      { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] },
      {
        signal: new AbortController().signal,
        onDelta: (delta) => {
          if (delta.kind === "thinking") {
            thinking.push(delta.text);
          } else if (delta.kind === "text") {
            texts.push(delta.text);
          }
        },
      },
    );
    // 같은 항목은 증가분만, 새 항목의 첫 청크에는 문단 구분이 붙는다.
    expect(thinking).toEqual(["**로그 확인**", " 진행", "\n\n이제 답변 정리"]);
    // 추론은 텍스트 델타/최종 답변에 섞이지 않는다.
    expect(texts).toEqual(["답입니다"]);
    expect(result.text).toBe("답입니다");
  });

  it("surfaces codex builtin activity (web_search, local command) as tool events", async () => {
    codexAnswers([
      { type: "item.started", item: { id: "w1", type: "web_search", query: "dsm 7.3 release" } },
      { type: "item.completed", item: { id: "w1", type: "web_search", query: "dsm 7.3 release" } },
      {
        type: "item.started",
        item: { id: "c1", type: "command_execution", command: "ls /x", aggregated_output: "", status: "in_progress" },
      },
      {
        // 출력 청크마다 오는 updated 는 칩 이벤트를 만들지 않는다.
        type: "item.updated",
        item: { id: "c1", type: "command_execution", command: "ls /x", aggregated_output: "no such file", status: "in_progress" },
      },
      {
        type: "item.completed",
        item: { id: "c1", type: "command_execution", command: "ls /x", aggregated_output: "no such file", exit_code: 1, status: "failed" },
      },
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "ok" } },
    ]);
    const tools: Array<{ id: string; name: string; status: string; label: string }> = [];
    await makeAdapter().chat(
      { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] },
      {
        signal: new AbortController().signal,
        onDelta: () => {},
        onToolEvent: (tool) => tools.push(tool),
      },
    );
    expect(tools).toEqual([
      { id: "w1", name: "web_search", status: "running", label: "🔍 웹 검색: dsm 7.3 release" },
      { id: "w1", name: "web_search", status: "done", label: "🔍 웹 검색: dsm 7.3 release" },
      { id: "c1", name: "command_execution", status: "running", label: "💻 로컬 실행: ls /x" },
      { id: "c1", name: "command_execution", status: "error", label: "💻 로컬 실행: ls /x" },
    ]);
  });

  it("injects the dolgate MCP server config and token env when a binding is provided", async () => {
    const asked = codexAnswers([
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "ok" } },
    ]);
    const adapter = new CodexAdapter(
      { providerId: "codex", model: "gpt-5.5", apiKey: "" },
      { url: "http://127.0.0.1:1234/mcp", token: "secret-token" },
    );
    await adapter.chat(
      { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] },
      { signal: new AbortController().signal, onDelta: () => {} },
    );

    const { args, env } = spawned();
    expect(env.DOLGATE_MCP_TOKEN).toBe("secret-token");
    expect(args.join(" ")).not.toContain("secret-token");
    expect(args).toEqual(
      expect.arrayContaining([
        'mcp_servers.dolgate.url="http://127.0.0.1:1234/mcp"',
        'mcp_servers.dolgate.bearer_token_env_var="DOLGATE_MCP_TOKEN"',
        "mcp_servers.dolgate.tool_timeout_sec=1200",
        // 비대화형에서 MCP 호출이 "user cancelled" 로 자동 취소되지 않도록 자동 승인
        // (승인 관문은 dolssh 의 run_in_terminal 게이트로 단일화).
        'mcp_servers.dolgate.default_tools_approval_mode="approve"',
      ]),
    );

    // 도구 연결 시 지시문이 "MCP 도구를 써라"로 바뀐다.
    expect(asked.prompt).toContain("dolgate MCP tools");
    expect(asked.prompt).toContain("run_in_terminal");
  });

  it("omits MCP config entirely without a binding (suggest-only instructions)", async () => {
    const asked = codexAnswers([]);
    await makeAdapter().chat(
      { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] },
      { signal: new AbortController().signal, onDelta: () => {} },
    );
    expect(spawned().args.join(" ")).not.toContain("mcp_servers");
    expect(spawned().env).toEqual({});
    expect(asked.prompt).toContain("suggest commands for the user to run instead");
  });

  it("omits the model for auto so codex picks its recommended default", async () => {
    codexAnswers([]);
    await makeAdapter("").chat(
      { model: "", messages: [{ role: "user", content: "hi" }] },
      { signal: new AbortController().signal, onDelta: () => {} },
    );
    expect(spawned().args).not.toContain("--model");
  });

  it("normalizes unsupported Codex models to auto (model omitted) before starting the thread", async () => {
    codexAnswers([]);
    await makeAdapter("Qwen-AgentWorld-35B-A3B").chat(
      { model: "", messages: [{ role: "user", content: "hi" }] },
      { signal: new AbortController().signal, onDelta: () => {} },
    );
    expect(spawned().args).not.toContain("--model");
  });

  it("passes explicitly selected models (gpt-5.6 family) through to the thread", async () => {
    codexAnswers([]);
    await makeAdapter("gpt-5.6-sol").chat(
      { model: "", messages: [{ role: "user", content: "hi" }] },
      { signal: new AbortController().signal, onDelta: () => {} },
    );
    expect(spawned().after("--model")).toBe("gpt-5.6-sol");
  });

  it("writes image attachments to temp files, passes them as --image, and cleans up", async () => {
    codexAnswers([
      { type: "item.completed", item: { id: "m1", type: "agent_message", text: "ok" } },
    ]);
    await makeAdapter().chat(
      {
        model: "gpt-5.5",
        messages: [
          {
            role: "user",
            content: "이거 봐줘",
            attachments: [{ kind: "image", mediaType: "image/png", dataBase64: "aGk=" }],
          },
        ],
      },
      { signal: new AbortController().signal, onDelta: () => {} },
    );

    const image = spawned().after("--image");
    expect(image).toMatch(/\.png$/);
    // chat 종료 후 임시 파일은 정리된다.
    expect(existsSync(image)).toBe(false);
  });

  it("maps auth-looking turn failures to an AiRequestError(auth)", async () => {
    codexAnswers([
      { type: "turn.failed", error: { message: "401 Unauthorized: please login" } },
    ]);
    await expect(
      makeAdapter().chat(
        { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] },
        { signal: new AbortController().signal, onDelta: () => {} },
      ),
    ).rejects.toMatchObject({ name: "AiRequestError", reason: "auth" });
  });

  it("maps exec auth stderr to an AiRequestError(auth)", async () => {
    codexAnswers([], {
      code: 1,
      stderr:
        "Reading prompt from stdin...\n" +
        "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header",
    });
    await expect(
      makeAdapter().chat(
        { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] },
        { signal: new AbortController().signal, onDelta: () => {} },
      ),
    ).rejects.toMatchObject({ name: "AiRequestError", reason: "auth" });
  });

  it("maps unsupported ChatGPT-account models to model-not-found", async () => {
    codexAnswers([], {
      code: 1,
      stderr:
        '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The ' +
        "'Qwen-AgentWorld-35B-A3B' model is not supported when using Codex with a ChatGPT account." +
        '"}}',
    });
    await expect(
      makeAdapter().chat(
        { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] },
        { signal: new AbortController().signal, onDelta: () => {} },
      ),
    ).rejects.toMatchObject({ name: "AiRequestError", reason: "model-not-found" });
  });

  it("throws plain errors for other stream failures", async () => {
    codexAnswers([{ type: "error", message: "boom" }]);
    await expect(
      makeAdapter().chat(
        { model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] },
        { signal: new AbortController().signal, onDelta: () => {} },
      ),
    ).rejects.toThrow("boom");
  });
});

describe("CodexAdapter.testConnection", () => {
  beforeEach(() => {
    appServerMocks.codexAuthStatus.mockReset();
  });

  it("reports ok with account details when authenticated", async () => {
    appServerMocks.codexAuthStatus.mockResolvedValue({
      authenticated: true,
      authMode: "chatgpt",
      email: "dev@example.com",
      planType: "pro",
    });
    const result = await makeAdapter().testConnection();
    expect(result.ok).toBe(true);
    expect(result.message).toContain("dev@example.com");
  });

  it("reports auth failure when not logged in", async () => {
    appServerMocks.codexAuthStatus.mockResolvedValue({
      authenticated: false,
      authMode: null,
      email: null,
      planType: null,
    });
    const result = await makeAdapter().testConnection();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("auth");
  });
});

describe("buildCodexInput", () => {
  it("keeps tool-turn output as plain text and appends the reply instructions", async () => {
    const messages: AiChatMessage[] = [
      { role: "user", content: "do it" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "x", argsJson: "{}" }] },
      { role: "tool", content: "", toolResults: [{ toolCallId: "c1", content: "tool says hi" }] },
      { role: "user", content: "follow up" },
    ];
    const { prompt, imagePaths, cleanup } = await buildCodexInput(messages);
    await cleanup();
    expect(imagePaths).toEqual([]);
    expect(prompt).toContain("## Tool output\ntool says hi");
    expect(prompt.trim().endsWith("suggest commands for the user to run instead.")).toBe(true);
  });

  it("throws nothing and returns AiRequestError type guard sanity", () => {
    // mapCodexFailure 는 내부 함수지만 AiRequestError 가 export 되어 있는지만 확인(회귀 가드).
    expect(new AiRequestError("auth", "x").reason).toBe("auth");
  });
});
