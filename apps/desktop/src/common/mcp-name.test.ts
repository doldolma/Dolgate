import { describe, expect, it } from "vitest";
import { describeMcpAgent, mcpAgentClient, mcpRuntime } from "./mcp-name";

describe("MCP 프로그램 이름", () => {
  it("서명으로 알아본 프로그램은 제품 이름으로 부른다", () => {
    expect(describeMcpAgent("Q6L2SF6YDW/disclaimer")).toEqual({
      name: "Claude Desktop",
      known: true,
      unverified: false,
      signer: "Q6L2SF6YDW/disclaimer",
    });
    expect(describeMcpAgent("2DC432GLL2/codex").name).toBe("Codex");
    expect(describeMcpAgent("2DC432GLL2/com.openai.codex").name).toBe("Codex");
    expect(mcpAgentClient("Q6L2SF6YDW/disclaimer")).toBe("Claude Desktop");
    expect(mcpAgentClient("2DC432GLL2/com.openai.codex")).toBe(
      "Codex / ChatGPT",
    );
  });

  // 편집기는 브리지가 앱으로 알려 온다 — 어느 도우미였든 앱 이름으로 부르고, 그 앱의 연결 설정에 센다.
  it("편집기는 앱 이름으로 부르고 그 클라이언트로 센다", () => {
    expect(describeMcpAgent("UBF8T346G9/com.microsoft.VSCode")).toEqual({
      name: "VS Code",
      known: true,
      unverified: false,
      signer: "UBF8T346G9/com.microsoft.VSCode",
    });
    expect(
      describeMcpAgent("VDXQ22DGB9/com.todesktop.230313mzl4w4u92").name,
    ).toBe("Cursor");
    expect(describeMcpAgent("EQHXZ8M8AV/com.google.antigravity").name).toBe(
      "Antigravity",
    );
    expect(mcpAgentClient("UBF8T346G9/com.microsoft.VSCodeInsiders")).toBe(
      "GitHub Copilot",
    );
    expect(mcpAgentClient("VDXQ22DGB9/com.todesktop.230313mzl4w4u92")).toBe(
      "Cursor",
    );
    expect(mcpAgentClient("EQHXZ8M8AV/com.google.antigravity")).toBe(
      "Antigravity",
    );
    // 같은 회사의 다른 프로그램은 그 앱이 아니다.
    expect(describeMcpAgent("EQHXZ8M8AV/com.google.Chrome").known).toBe(false);
  });

  it("확인되지 않은 위치는 내부 이름 대신 제품 이름과 표시로 보이고, 서명에는 내부 표시를 붙이지 않는다", () => {
    for (const key of [
      "Q6L2SF6YDW/disclaimer/unrecognized-path",
      "Q6L2SF6YDW/disclaimer/unrecognized-path/0123456789abcdef",
    ]) {
      expect(describeMcpAgent(key)).toEqual({
        name: "Claude Desktop",
        known: true,
        unverified: true,
        signer: "Q6L2SF6YDW/disclaimer",
      });
      // 확인되지 않은 위치는 그 제품의 연결로 세지 않는다.
      expect(mcpAgentClient(key)).toBeUndefined();
    }
  });

  it("모르는 프로그램은 서명 ID 나 실행 파일 이름으로 부른다", () => {
    expect(describeMcpAgent("Example/app")).toEqual({
      name: "app",
      known: false,
      unverified: false,
      signer: "Example/app",
    });
    expect(describeMcpAgent("linux:/usr/local/bin/agent")).toEqual({
      name: "agent",
      known: false,
      unverified: false,
    });
    // macOS 에서 팀 서명이 없는 프로그램도 Linux 처럼 실행 파일 이름으로 부른다. Linux 의 알려진 설치 경로라도
    // 서명이 없으면 그 클라이언트로 세지 않는다(macOS 의 Claude Code·Codex 는 서명돼 있다).
    expect(
      describeMcpAgent("unsigned:/opt/homebrew/Cellar/node/*/bin/node"),
    ).toEqual({ name: "node", known: false, unverified: false });
    expect(
      mcpAgentClient("unsigned:/Users/u/.local/share/claude/versions/*"),
    ).toBeUndefined();
    expect(describeMcpAgent("win:ABCDEF/agent.exe").name).toBe("agent.exe");
    expect(describeMcpAgent("solo").name).toBe("solo");
  });
});

describe("Linux 프로그램 이름", () => {
  it.each([
    // Claude Desktop 은 MCP 서버를 disclaimer 를 거쳐 띄운다. 없으면 앱이 바로 띄운다.
    ["linux:/usr/lib/claude-desktop/resources/disclaimer", "Claude Desktop"],
    ["linux:/usr/lib/claude-desktop/claude-desktop", "Claude Desktop"],
    ["linux:/home/u/.local/share/claude/versions/*", "Claude Code"],
    [
      "linux:/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
      "Claude Code",
    ],
    [
      "linux:/home/u/.npm-global/lib/node_modules/@anthropic-ai/claude-code/node_modules/@anthropic-ai/claude-code-linux-arm64/claude",
      "Claude Code",
    ],
    [
      "linux:/home/u/.codex/packages/standalone/releases/*/bin/codex",
      "Codex / ChatGPT",
    ],
    [
      "linux:/home/u/.codex/packages/app-server-daemon/releases/*/bin/codex",
      "Codex / ChatGPT",
    ],
    [
      "linux:/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex",
      "Codex / ChatGPT",
    ],
  ])("%s 는 알려진 클라이언트로 부르고 그 연결로 센다", (key, client) => {
    expect(describeMcpAgent(key)).toEqual({
      name: client === "Codex / ChatGPT" ? "Codex" : client,
      known: true,
      unverified: false,
    });
    expect(mcpAgentClient(key)).toBe(client);
  });

  it("서명이 없으니 서명 칸을 주지 않고, 모르는 프로그램은 파일 이름으로 부른다", () => {
    for (const key of [
      "linux:/usr/bin/python3.12",
      // Claude Desktop 의 폴더가 아닌 곳에 있는 같은 이름의 파일.
      "linux:/tmp/disclaimer",
      // 버전 칸이 * 가 아니면(정확한 경로) 공식 설치 키가 아니다 — 이름만 파일 이름이다.
      "linux:/home/u/.local/share/claude/versions/2.1.353",
      "linux:/home/u/.codex/packages/standalone/releases/0.179.0-x/bin/codex",
    ]) {
      const agent = describeMcpAgent(key);
      expect(agent.signer).toBeUndefined();
      expect(agent.known).toBe(false);
      expect(agent.unverified).toBe(false);
      expect(mcpAgentClient(key)).toBeUndefined();
    }
    expect(describeMcpAgent("linux:/usr/bin/python3.12").name).toBe(
      "python3.12",
    );
    expect(
      describeMcpAgent("linux:/home/u/.local/share/claude/versions/2.1.353")
        .name,
    ).toBe("2.1.353");
  });
});

describe("범용 실행기", () => {
  it("파일 이름이 실행기 이름이거나 그 뒤에 판 숫자만 붙었으면 그 이름을 준다", () => {
    expect(mcpRuntime("/usr/local/bin/node")).toBe("node");
    expect(mcpRuntime("/usr/bin/nodejs")).toBe("nodejs");
    expect(mcpRuntime("/usr/bin/python3.12")).toBe("python");
    expect(mcpRuntime("/bin/bash")).toBe("bash");
    expect(mcpRuntime("/usr/bin/env")).toBe("env");
    expect(mcpRuntime("/bin/busybox")).toBe("busybox");
    expect(mcpRuntime("/opt/homebrew/bin/deno")).toBe("deno");
    expect(mcpRuntime("C:\\Program Files\\nodejs\\node.exe")).toBe("node");
    expect(mcpRuntime("/usr/bin/Perl5.36")).toBe("perl");
    expect(mcpRuntime("/usr/bin/python3")).toBe("python");
    expect(mcpRuntime("/usr/local/bin/node22")).toBe("node");
    expect(mcpRuntime("/usr/bin/ruby3.2")).toBe("ruby");
    expect(mcpRuntime("/usr/bin/php8.3")).toBe("php");
    expect(mcpRuntime("/usr/bin/sh")).toBe("sh");
  });

  it("앞부분만 같은 다른 프로그램은 실행기가 아니다", () => {
    for (const file of [
      "/usr/bin/shasum",
      "/usr/bin/shellcheck",
      "/usr/bin/envsubst",
      "/usr/bin/javac",
      "/usr/local/bin/bundle",
      "/usr/bin/fishy",
      "/usr/bin/node-gyp",
    ])
      expect(mcpRuntime(file)).toBeUndefined();
  });

  it("Claude Code·Codex 와 경로가 없는 기록은 실행기가 아니다", () => {
    for (const file of [
      "/home/u/.local/share/claude/versions/2.1.353",
      "/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
      "/home/u/.codex/packages/standalone/releases/0.179.0-x/bin/codex",
      "/Applications/Claude.app/Contents/Helpers/disclaimer",
      "/Applications/Codex.app/Contents/MacOS/Codex",
      undefined,
      "",
    ])
      expect(mcpRuntime(file)).toBeUndefined();
  });
});

describe("Windows 프로그램 이름", () => {
  it("게시자와 제품 ID 로 알아본 프로그램은 제품 이름으로 부르고, 서명 칸에는 'win:' 을 보이지 않는다", () => {
    expect(describeMcpAgent("win:Anthropic, PBC/com.anthropic.claude-code")).toEqual({
      name: "Claude Code",
      known: true,
      unverified: false,
      signer: "Anthropic, PBC/com.anthropic.claude-code",
    });
    expect(mcpAgentClient("win:Microsoft Corporation/com.microsoft.VSCode")).toBe(
      "GitHub Copilot",
    );
    expect(
      describeMcpAgent(
        "win:Anthropic, PBC/com.anthropic.claudefordesktop/unrecognized-path/abc123",
      ),
    ).toMatchObject({ name: "Claude Desktop", unverified: true });
  });

  it("모르는 서명은 실행 파일 이름, 서명 없는 것은 경로의 마지막 이름으로 부른다", () => {
    expect(describeMcpAgent("win:Some Corp/tool.exe")).toMatchObject({
      name: "tool.exe",
      known: false,
      signer: "Some Corp/tool.exe",
    });
    expect(describeMcpAgent("unsigned:C:\\Users\\me\\bin\\agent.exe")).toMatchObject({
      name: "agent.exe",
      known: false,
    });
  });

  it("Windows 의 셸과 실행기도 범용 실행기다", () => {
    expect(mcpRuntime("C:\\Windows\\System32\\cmd.exe")).toBe("cmd");
    expect(mcpRuntime("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe(
      "powershell",
    );
    expect(mcpRuntime("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe("pwsh");
    expect(mcpRuntime("C:\\Users\\me\\AppData\\Roaming\\nvm\\v22.11.0\\node.exe")).toBe("node");
    expect(mcpRuntime("C:\\Users\\me\\.local\\bin\\claude.exe")).toBeUndefined();
  });
});
