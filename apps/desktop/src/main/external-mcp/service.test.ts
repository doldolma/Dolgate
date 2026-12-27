import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { spawn, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import {
  clientEntry,
  configPath,
  installed,
  matchesClient,
  registration,
  registrationError,
} from "./registration";
import {
  clipOutput,
  createMcpService,
  mcpSocketDirectory,
  mcpSocketPaths,
  mcpPipePath,
  migrateAgents,
  status,
  negotiate,
} from "./service";
import type { DesktopBackend } from "./backend";
import { Fault, type Job } from "./operations";
import {
  MCP_MANAGED_BEGIN,
  MCP_MANAGED_END,
  mcpTomlBlock,
} from "../../common/external-mcp";

// 이 파일의 시험은 따로 정하지 않으면 macOS 동작(서명 키·자동 허용)을 본다 — CI(ubuntu)에서도 같게.
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
// Windows 에서 돌리는 중인가. 유닉스 소켓을 열 수 없어, 소켓으로 주고받는 시험은 Windows 의 named pipe 로 돈다.
const onWindows = process.platform === "win32";
// 브리지 대신 세우는 스크립트(start 가 쓴다)를 Windows 는 바로 실행하지 못한다 — node 로 돌린다.
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: (command: string, args: string[], options: SpawnOptions) =>
      process.platform === "win32" && /[\\/]dolgate-mcp$/.test(command)
        ? real.spawn(process.execPath, [command, ...args], options)
        : real.spawn(command, args, options),
  };
});
function onPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, "platform", {
    ...realPlatform,
    value: platform,
  });
}
beforeEach(() => onPlatform("darwin"));
afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  vi.restoreAllMocks();
});
const hashOf = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

describe("External MCP", () => {
  const peer = { id: "codex", team: "2DC432GLL2", productPath: true };
  const allowed = { enabled: true, agents: [] };
  it("only trusts the signed Claude helper at the verified product path and honors blocks", () => {
    const helper = { team: "Q6L2SF6YDW", id: "disclaimer", productPath: true };
    const auth = { status: "local-only" } as const;
    expect(status(auth, allowed, helper).ready).toBe(true);
    for (const other of [
      { ...helper, productPath: false },
      { ...helper, team: "other" },
    ])
      expect(status(auth, allowed, other).reason).toBe("approval_required");
    expect(
      status(
        auth,
        {
          enabled: true,
          agents: [{ key: "Q6L2SF6YDW/disclaimer", allowed: false, seen: "" }],
        },
        helper,
      ).reason,
    ).toBe("access_denied");
  });
  // 편집기는 브리지가 그 회사 서명과 앱 묶음 위치를 확인해 앱으로 알려 온다(identify.go 의 editors). 그때만
  // 묻지 않고 허용한다 — 같은 서명 ID 를 다른 곳에서 띄운 것은 그 실행 파일마다 묻는다.
  it("allows the editors' agents only when the bridge found them in their app", () => {
    const auth = { status: "local-only" } as const;
    for (const editor of [
      { team: "UBF8T346G9", id: "com.microsoft.VSCode" },
      { team: "UBF8T346G9", id: "com.microsoft.VSCodeInsiders" },
      { team: "VDXQ22DGB9", id: "com.todesktop.230313mzl4w4u92" },
      { team: "EQHXZ8M8AV", id: "com.google.antigravity" },
    ]) {
      expect(status(auth, allowed, { ...editor, productPath: true }).ready).toBe(
        true,
      );
      expect(
        status(auth, allowed, { ...editor, productPath: false }).reason,
      ).toBe("approval_required");
    }
    // 같은 회사의 다른 프로그램(도우미가 앱 밖에서 돌았다·다른 앱)은 묻는다.
    for (const other of [
      { team: "UBF8T346G9", id: "com.microsoft.VSCode.helper" },
      { team: "EQHXZ8M8AV", id: "com.google.Chrome" },
    ])
      expect(
        status(auth, allowed, { ...other, productPath: true }).reason,
      ).toBe("approval_required");
  });
  it("hides account state from unknown and disabled clients", () => {
    for (const value of [
      status({ status: "authenticated" }, allowed),
      status({ status: "authenticated" }, { enabled: false, agents: [] }, peer),
    ])
      expect(value).toMatchObject({
        authenticated: null,
        vaultUnlocked: null,
        ready: false,
      });
  });
  it("checks local, locked and blocked states", () => {
    expect(status({ status: "local-only" }, allowed, peer).ready).toBe(true);
    expect(
      status(
        { status: "authenticated", vault: { status: "locked" } },
        allowed,
        peer,
      ).reason,
    ).toBe("vault_locked");
    expect(
      status(
        { status: "authenticated" },
        {
          enabled: true,
          agents: [{ key: "2DC432GLL2/codex", allowed: false, seen: "" }],
        },
        peer,
      ).reason,
    ).toBe("access_denied");
  });
  // Cursor·GitHub Copilot·Antigravity 도 자기 설정 파일에 등록한다. Copilot 은 전송 방식과 쓸 도구를 함께 적고,
  // 앱이 덧붙이는 값(Antigravity 의 disabled:false)이 있어도 Dolgate 의 등록이다.
  it("registers in the Cursor, GitHub Copilot and Antigravity settings files", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-"));
    const saved = process.env.COPILOT_HOME;
    try {
      delete process.env.COPILOT_HOME;
      const bin = path.join(root, "dolgate-mcp");
      fs.writeFileSync(bin, "");
      expect(configPath("Cursor", root)).toBe(
        path.join(root, ".cursor", "mcp.json"),
      );
      expect(configPath("GitHub Copilot", root)).toBe(
        path.join(root, ".copilot", "mcp-config.json"),
      );
      process.env.COPILOT_HOME = path.join(root, "copilot-home");
      expect(configPath("GitHub Copilot", root)).toBe(
        path.join(root, "copilot-home", "mcp-config.json"),
      );
      delete process.env.COPILOT_HOME;
      // Antigravity: 새 자리가 기본이고, 예전 판(1.x)의 파일만 있으면 그것을 쓴다.
      const current = path.join(root, ".gemini", "config", "mcp_config.json");
      const legacy = path.join(root, ".gemini", "antigravity", "mcp_config.json");
      expect(configPath("Antigravity", root)).toBe(current);
      fs.mkdirSync(path.dirname(legacy), { recursive: true });
      // 예전 판은 이 파일을 빈 채(0바이트)로 만들어 둔다 — 빈 설정으로 읽고 등록한다.
      fs.writeFileSync(legacy, "");
      expect(configPath("Antigravity", root)).toBe(legacy);
      expect(registration(legacy, bin, "sock", "read")).toBe("absent");
      expect(registration(legacy, bin, "sock", "register")).toBe("registered");
      expect(JSON.parse(fs.readFileSync(legacy, "utf8"))).toEqual({
        mcpServers: { dolgate: { command: bin, args: ["--socket", "sock"] } },
      });
      fs.mkdirSync(path.dirname(current), { recursive: true });
      fs.writeFileSync(current, "{}");
      expect(configPath("Antigravity", root)).toBe(current);

      // Copilot 은 type·tools 를 함께 쓴다.
      const copilot = configPath("GitHub Copilot", root);
      const shape = clientEntry("GitHub Copilot");
      expect(registration(copilot, bin, "sock", "register", [], shape)).toBe(
        "registered",
      );
      expect(JSON.parse(fs.readFileSync(copilot, "utf8"))).toEqual({
        mcpServers: {
          dolgate: {
            type: "stdio",
            command: bin,
            args: ["--socket", "sock"],
            tools: ["*"],
          },
        },
      });
      expect(registration(copilot, bin, "sock", "read", [], shape)).toBe(
        "registered",
      );
      expect(registration(copilot, bin, "sock", "remove", [], shape)).toBe(
        "absent",
      );

      // Antigravity 가 덧붙인 disabled:false 는 그대로 둔 채 Dolgate 의 등록으로 본다(사용자가 쓴 것으로 보고 손대지
      // 않는다).
      fs.writeFileSync(
        current,
        JSON.stringify({
          mcpServers: {
            dolgate: {
              command: bin,
              args: ["--socket", "sock"],
              disabled: false,
            },
          },
        }),
      );
      expect(registration(current, bin, "sock", "read")).toBe("manual");
      // Cursor 는 Claude 와 같은 모양이다.
      const cursor = configPath("Cursor", root);
      expect(registration(cursor, bin, "sock", "register")).toBe("registered");
      expect(JSON.parse(fs.readFileSync(cursor, "utf8"))).toEqual({
        mcpServers: { dolgate: { command: bin, args: ["--socket", "sock"] } },
      });
    } finally {
      if (saved === undefined) delete process.env.COPILOT_HOME;
      else process.env.COPILOT_HOME = saved;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // 설치 감지: macOS 앱 묶음과 실행기 이름으로 알아본다(이 컴퓨터의 /Applications 에 무엇이 있든 같게, 임시
  // 폴더의 것만 본다). Antigravity 는 실행기를 자기 폴더에 둔다.
  it("finds the editors' apps and command-line tools", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-"));
    const savedPath = process.env.PATH;
    try {
      process.env.PATH = "";
      const app = (name: string) => {
        const dir = path.join(root, "Applications", name, "Contents");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "Info.plist"), "");
        return path.join(root, "Applications", name);
      };
      const tool = (file: string) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
        return file;
      };
      const cursor = app("Cursor.app");
      const code = app("Visual Studio Code.app");
      const insiders = app("Visual Studio Code - Insiders.app");
      const antigravity = app("Antigravity.app");
      expect(matchesClient("Cursor", cursor)).toBe(true);
      expect(matchesClient("GitHub Copilot", code)).toBe(true);
      expect(matchesClient("GitHub Copilot", insiders)).toBe(true);
      expect(matchesClient("Antigravity", antigravity)).toBe(true);
      // 다른 앱을 고르면 그 클라이언트가 아니다.
      expect(matchesClient("Antigravity", cursor)).toBe(false);
      expect(matchesClient("Cursor", code)).toBe(false);
      for (const [name, bin] of [
        ["Cursor", "cursor-agent"],
        ["GitHub Copilot", "copilot"],
        ["Antigravity", "agy"],
      ] as const)
        expect(matchesClient(name, tool(path.join(root, "bin", bin)))).toBe(
          true,
        );
      expect(
        matchesClient("Cursor", tool(path.join(root, "bin", "copilot"))),
      ).toBe(false);
      // Antigravity 의 실행기 폴더는 PATH 에 없어도 본다.
      tool(path.join(root, ".antigravity", "antigravity", "bin", "agy"));
      expect(installed("Antigravity", root)).toBe(true);
      // 사용자 Applications 의 앱도 본다.
      expect(installed("Cursor", root)).toBe(true);
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // 설정 파일을 닷파일 저장소에 두고 링크로 거는 사람이 많다. 링크 자리에 새 파일을 두거나(링크가 끊긴다) 매번 '설정이
  // 바뀜' 으로 실패하지 않고, 링크가 가리키는 파일에 쓴다.
  it("registers through a symlinked config file and keeps the link", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-"));
    try {
      const real = path.join(root, "dotfiles", "config.toml");
      const link = path.join(root, "config.toml");
      const bin = path.join(root, "dolgate-mcp");
      fs.mkdirSync(path.dirname(real));
      fs.writeFileSync(real, 'model = "test"\n');
      fs.symlinkSync(real, link);
      fs.writeFileSync(bin, "");
      expect(registration(link, bin, "socket", "register")).toBe("registered");
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(real, "utf8")).toContain("dolgate-mcp");
      expect(registration(link, bin, "socket", "remove")).toBe("absent");
      expect(fs.readFileSync(real, "utf8").trim()).toBe('model = "test"');
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it.each(["config.toml", "config.json"])(
    "registers, repairs and removes only its own entry in %s",
    (name) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-"));
      try {
        const file = path.join(root, name),
          bin = path.join(root, "dolgate-mcp");
        const initial = name.endsWith("toml")
          ? '# note\nmodel = "test"\n'
          : '{"custom":"ok"}';
        fs.writeFileSync(file, initial);
        fs.writeFileSync(bin, "");
        expect(registration(file, bin, "socket", "register")).toBe(
          "registered",
        );
        expect(registration(file, bin, "other", "remove")).toBe("conflict");
        const moved = path.join(root, "new", "dolgate-mcp");
        fs.mkdirSync(path.dirname(moved));
        fs.renameSync(bin, moved);
        expect(registration(file, moved, "socket", "read")).toBe("repair");
        expect(registration(file, moved, "socket", "register")).toBe(
          "registered",
        );
        expect(registration(file, moved, "socket", "remove")).toBe("absent");
        const final = fs.readFileSync(file, "utf8");
        if (name.endsWith("toml")) expect(final.trim()).toBe(initial.trim());
        else expect(JSON.parse(final)).toEqual(JSON.parse(initial));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

it("negotiates overlap and rejects mismatched products", () => {
  expect(negotiate(1, 3)).toBe(1);
  expect(negotiate(2, 3)).toBeNull();
  expect(
    status(
      { status: "local-only" },
      {
        enabled: true,
        agents: [{ key: "2DC432GLL2/codex", allowed: true, seen: "" }],
      },
      { team: "2DC432GLL2", id: "codex", productPath: false },
    ).reason,
  ).toBe("approval_required");
});

describe("기록 옮기기", () => {
  it("승인 대기를 지우지 않고, 자동 표시는 그때 자동으로 만들던 기록에만 붙인다", () => {
    const seen = "2026-12-01T00:00:00.000Z";
    const agents = migrateAgents([
      { key: "Q6L2SF6YDW/disclaimer", allowed: null, seen },
      {
        key: "Q6L2SF6YDW/disclaimer/unrecognized-path",
        allowed: true,
        path: "/tmp/copy/disclaimer",
        seen,
      },
      { key: "2DC432GLL2/codex", allowed: true, seen },
      { key: "Example/app", allowed: true, seen },
      { key: "Q6L2SF6YDW/com.anthropic.claude-code", allowed: false, seen },
      {
        key: "2DC432GLL2/com.openai.codex",
        allowed: true,
        automatic: false,
        seen,
      },
    ]);
    expect(agents.map((a) => [a.key, a.allowed, a.automatic])).toEqual([
      ["Q6L2SF6YDW/disclaimer", null, false],
      [
        "Q6L2SF6YDW/disclaimer/unrecognized-path/" +
          hashOf("/tmp/copy/disclaimer"),
        true,
        false,
      ],
      ["2DC432GLL2/codex", true, true],
      ["Example/app", true, false],
      ["Q6L2SF6YDW/com.anthropic.claude-code", false, false],
      ["2DC432GLL2/com.openai.codex", true, false],
    ]);
  });

  it("서명마다 하나이던 확인되지 않은 위치의 기록은 그 실행 파일의 기록으로 옮기고, 경로 없는 것은 버린다", () => {
    const seen = "2026-12-01T00:00:00.000Z";
    const where = "/Applications/Claude 2.app/Contents/Helpers/disclaimer";
    const agents = migrateAgents([
      {
        key: "Q6L2SF6YDW/disclaimer/unrecognized-path",
        allowed: true,
        path: where,
        seen,
      },
      // 경로를 모르는 기록은 지금 키(경로 해시로 끝난다)와 다시는 맞지 않는다. 대기는 제목 표시줄 수에
      // 영영 남고, 허용·차단은 아무 데도 적용되지 않으니 버린다.
      { key: "Q6L2SF6YDW/disclaimer/unrecognized-path", allowed: null, seen },
      { key: "Q6L2SF6YDW/disclaimer/unrecognized-path", allowed: true, seen },
      { key: "2DC432GLL2/codex/unrecognized-path", allowed: false, seen },
    ]);
    expect(agents.map((a) => [a.key, a.allowed])).toEqual([
      ["Q6L2SF6YDW/disclaimer/unrecognized-path/" + hashOf(where), true],
    ]);
  });

  it("Linux 키는 실행 파일 이름이 unrecognized-path 여도 옮기거나 버리지 않는다", () => {
    const seen = "2026-12-01T00:00:00.000Z";
    const where = "/home/u/bin/unrecognized-path";
    const agents = migrateAgents([
      { key: "linux:" + where, allowed: false, path: where, seen },
      { key: "linux:/opt/x/unrecognized-path", allowed: null, seen },
    ]);
    expect(agents.map((a) => [a.key, a.allowed])).toEqual([
      ["linux:" + where, false],
      ["linux:/opt/x/unrecognized-path", null],
    ]);
    // 옮기지 않았으니 차단이 그대로 그 프로그램에 적용된다.
    onPlatform("linux");
    expect(
      status(
        { status: "local-only" },
        { enabled: true, agents },
        { team: "linux", id: where, path: where },
      ).reason,
    ).toBe("access_denied");
  });

  it("macOS 의 서명 없는 프로그램 키도 실행 파일 이름이 unrecognized-path 여도 옮기거나 버리지 않는다", () => {
    const seen = "2026-12-01T00:00:00.000Z";
    const where = "/Users/u/bin/unrecognized-path";
    const agents = migrateAgents([
      { key: "unsigned:" + where, allowed: false, path: where, seen },
      { key: "unsigned:/opt/x/unrecognized-path", allowed: null, seen },
    ]);
    expect(agents.map((a) => [a.key, a.allowed])).toEqual([
      ["unsigned:" + where, false],
      ["unsigned:/opt/x/unrecognized-path", null],
    ]);
    expect(
      status(
        { status: "local-only" },
        { enabled: true, agents },
        { team: "unsigned", id: where, path: where },
      ).reason,
    ).toBe("access_denied");
  });

  it("경로 없는 옛 대기 기록은 다시 읽으면 대기 목록에서도 사라진다", () => {
    if (onWindows) onPlatform("win32");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-migrate-"));
    try {
      fs.writeFileSync(
        path.join(dir, "external-mcp.json"),
        JSON.stringify({
          enabled: true,
          agents: [
            {
              key: "Q6L2SF6YDW/disclaimer/unrecognized-path",
              allowed: null,
              seen: "2026-12-01T00:00:00.000Z",
            },
          ],
        }),
      );
      const service = createMcpService(
        dir,
        path.join(dir, "dolgate-mcp"),
        false,
        () => ({ status: "local-only" }) as never,
        dir,
      );
      try {
        expect(service.pending()).toEqual([]);
      } finally {
        service.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("남아 있는 승인 대기는 확인된 위치에서 와도 자동으로 허용하지 않는다", () => {
    const helper = { team: "Q6L2SF6YDW", id: "disclaimer", productPath: true };
    expect(
      status(
        { status: "local-only" },
        {
          enabled: true,
          agents: [{ key: "Q6L2SF6YDW/disclaimer", allowed: null, seen: "" }],
        },
        helper,
      ).reason,
    ).toBe("approval_required");
  });
});

describe("상태 안내", () => {
  const codex = { team: "2DC432GLL2", id: "codex", productPath: true };
  const record = (allowed: boolean | null) => ({
    enabled: true,
    agents: [{ key: "Example/app", allowed, seen: "" }],
  });
  const example = { team: "Example", id: "app" };
  it.each([
    [
      "mcp_disabled",
      status({ status: "local-only" }, { enabled: false, agents: [] }, codex),
      /turn it on in Dolgate's MCP menu/,
    ],
    [
      "unverified_client",
      status({ status: "local-only" }, { enabled: true, agents: [] }),
      /Restart the MCP client/,
    ],
    [
      "approval_required",
      status({ status: "local-only" }, record(null), example),
      /MCP menu > Agents/,
    ],
    [
      "access_denied",
      status({ status: "local-only" }, record(false), example),
      /MCP menu > Agents/,
    ],
    [
      "app_starting",
      status({ status: "loading" } as never, record(true), example),
      /still starting/,
    ],
    [
      "login_required",
      status({ status: "unauthenticated" } as never, record(true), example),
      /sign in to Dolgate/,
    ],
    [
      "vault_locked",
      status(
        { status: "authenticated", vault: { status: "locked" } } as never,
        record(true),
        example,
      ),
      /unlock it in Dolgate/,
    ],
  ])("%s 에는 Dolgate 가 할 일을 붙인다", (reason, state, step) => {
    expect(state.reason).toBe(reason);
    expect(state.nextStep).toMatch(step);
  });

  it("준비됐으면 붙이지 않는다", () => {
    const state = status({ status: "local-only" }, record(true), example);
    expect(state.ready).toBe(true);
    expect(state.nextStep).toBeUndefined();
    expect(JSON.parse(JSON.stringify(state))).not.toHaveProperty("nextStep");
  });

  it("기록이 가득 차 물을 기록이 없으면 기록을 지우라고 알린다", () => {
    const full = {
      enabled: true,
      agents: Array.from({ length: 100 }, (_, i) => ({
        key: "linux:/opt/app" + i,
        allowed: i % 2 === 0,
        seen: "",
      })),
    };
    const state = status({ status: "local-only" }, full, example);
    expect(state.reason).toBe("approval_required");
    expect(state.nextStep).toMatch(/forget apps .* MCP menu > Agents/);
    // 기록이 있는(대기 중인) 프로그램은 평소 안내다.
    full.agents[1] = { key: "Example/app", allowed: null as never, seen: "" };
    expect(status({ status: "local-only" }, full, example).nextStep).toMatch(
      /waiting for the user's approval/,
    );
  });
});

describe("Linux 키와 승인", () => {
  const claude = {
    team: "linux",
    id: "/home/u/.local/share/claude/versions/*",
    path: "/home/u/.local/share/claude/versions/2.1.353",
    productPath: true,
  };
  const auth = { status: "local-only" } as const;
  it("경로 키로 가르고, 알려진 설치라도(productPath 가 와도) 자동으로 허용하지 않는다", () => {
    onPlatform("linux");
    const state = status(auth, { enabled: true, agents: [] }, claude);
    expect(state.reason).toBe("approval_required");
    expect(
      status(
        auth,
        {
          enabled: true,
          agents: [
            {
              key: "linux:/home/u/.local/share/claude/versions/*",
              allowed: true,
              seen: "",
            },
          ],
        },
        claude,
      ).ready,
    ).toBe(true);
  });

  it("Linux 에서는 서명 키가 와도 자동으로 허용하지 않는다", () => {
    onPlatform("linux");
    expect(
      status(
        auth,
        { enabled: true, agents: [] },
        { team: "2DC432GLL2", id: "codex", productPath: true },
      ).reason,
    ).toBe("approval_required");
    onPlatform("darwin");
    expect(
      status(
        auth,
        { enabled: true, agents: [] },
        { team: "2DC432GLL2", id: "codex", productPath: true },
      ).ready,
    ).toBe(true);
    // macOS 에서도 Linux 모양의 식별은 자동 허용하지 않는다.
    expect(status(auth, { enabled: true, agents: [] }, claude).reason).toBe(
      "approval_required",
    );
  });
});

// Windows 는 named pipe 로 붙고, 서명한 게시자와 설치 폴더로 알아본 알려진 제품만 자동 허용한다. 여기서는 어느 OS 에서나
// 규칙을 본다 — 파이프로 주고받는 것은 이 파일을 Windows 에서 돌릴 때 "서비스" 시험이 본다.
describe("Windows", () => {
  const auth = { status: "local-only" } as const;
  const home = "C:\\Users\\me";
  // Windows 경로(역슬래시)로 묻는 것을 이 컴퓨터의 임시 폴더에서 답한다(macOS·Linux 에서도 돌게).
  function windowsDisk() {
    onPlatform("win32");
    const disk = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-win-"));
    const saved = process.env;
    const local = path.win32.join(disk, "Local");
    const roaming = path.win32.join(disk, "Roaming");
    process.env = { PATH: "", LOCALAPPDATA: local, APPDATA: roaming, ProgramFiles: path.win32.join(disk, "Programs") };
    const real = (file: fs.PathLike) => String(file).replaceAll("\\", path.sep);
    const { existsSync, statSync, readdirSync } = fs;
    vi.spyOn(fs, "existsSync").mockImplementation((file) => existsSync(real(file)));
    vi.spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike) => statSync(real(file))) as typeof fs.statSync);
    vi.spyOn(fs, "readdirSync").mockImplementation(((file: fs.PathLike) => readdirSync(real(file))) as typeof fs.readdirSync);
    return {
      home: path.win32.join(disk, "me"),
      local,
      roaming,
      folder: (...parts: string[]) => fs.mkdirSync(real(path.win32.join(...parts)), { recursive: true }),
      file(...parts: string[]) {
        const file = path.win32.join(...parts);
        fs.mkdirSync(path.dirname(real(file)), { recursive: true });
        fs.writeFileSync(real(file), "");
        return file;
      },
      close() {
        vi.restoreAllMocks();
        process.env = saved;
        fs.rmSync(disk, { recursive: true, force: true });
      },
    };
  }
  const claudePackage = "Claude_pzs8sxrjxfjjc";
  const codexPackage = "OpenAI.Codex_2p2nqsd0c76g0";

  it("파이프 이름을 사용자와 userData 로 가른다", () => {
    const dir = home + "\\AppData\\Roaming\\Dolgate";
    expect(mcpPipePath(dir, "me")).toBe(
      "\\\\.\\pipe\\dolgate-me-" + hashOf(dir) + "-mcp",
    );
    expect(mcpPipePath(dir, "홍 길동")).toBe(
      "\\\\.\\pipe\\dolgate-____-" + hashOf(dir) + "-mcp",
    );
    expect(mcpPipePath(dir, "")).toContain("dolgate-user-");
    expect(mcpPipePath(dir + "2", "me")).not.toBe(mcpPipePath(dir, "me"));
  });

  it("서명한 게시자와 설치 폴더가 맞는 알려진 제품만 자동으로 허용한다", () => {
    onPlatform("win32");
    const guard = { enabled: true, agents: [] };
    const claudeCode = {
      team: "win:Anthropic, PBC",
      id: "com.anthropic.claude-code",
      productPath: true,
    };
    expect(status(auth, guard, claudeCode).ready).toBe(true);
    // 같은 서명의 파일을 다른 곳에서 띄웠다 — 그 파일만 따로 묻는다.
    expect(
      status(auth, guard, {
        ...claudeCode,
        productPath: false,
        path: "C:\\Users\\me\\Downloads\\claude.exe",
      }).reason,
    ).toBe("approval_required");
    // 모르는 게시자, 서명 없는 프로그램은 묻는다.
    expect(
      status(auth, guard, { team: "win:Someone", id: "tool.exe", productPath: false }).reason,
    ).toBe("approval_required");
    expect(
      status(auth, guard, {
        team: "unsigned",
        id: "C:\\Users\\me\\AppData\\Roaming\\nvm\\*\\node.exe",
      }).reason,
    ).toBe("approval_required");
    // Linux 에서는 같은 것이 와도 자동으로 허용하지 않는다.
    onPlatform("linux");
    expect(status(auth, guard, claudeCode).reason).toBe("approval_required");
  });

  it("설정 파일 자리: Claude Desktop 은 %APPDATA%\\Claude, 나머지는 홈 아래다", () => {
    onPlatform("win32");
    const saved = { ...process.env };
    try {
      for (const name of ["APPDATA", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME"])
        delete process.env[name];
      expect(configPath("Claude Desktop", home)).toBe(
        home + "\\AppData\\Roaming\\Claude\\claude_desktop_config.json",
      );
      process.env.APPDATA = "D:\\Roaming";
      expect(configPath("Claude Desktop", home)).toBe(
        "D:\\Roaming\\Claude\\claude_desktop_config.json",
      );
      expect(configPath("Claude Code", home)).toBe(home + "\\.claude.json");
      expect(configPath("Codex / ChatGPT", home)).toBe(
        home + "\\.codex\\config.toml",
      );
      expect(configPath("Cursor", home)).toBe(home + "\\.cursor\\mcp.json");
      expect(configPath("GitHub Copilot", home)).toBe(
        home + "\\.copilot\\mcp-config.json",
      );
    } finally {
      process.env = saved;
    }
  });

  it("설치를 실행 파일 이름(claude.exe)과 npm 실행기(claude.cmd)로 알아본다", () => {
    onPlatform("win32");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-win-"));
    try {
      for (const file of ["Claude.exe", "claude.cmd", "Cursor.exe", "other.exe"])
        fs.writeFileSync(path.join(root, file), "");
      expect(matchesClient("Claude Desktop", path.join(root, "Claude.exe"))).toBe(true);
      expect(matchesClient("Claude Code", path.join(root, "claude.cmd"))).toBe(true);
      expect(matchesClient("Cursor", path.join(root, "Cursor.exe"))).toBe(true);
      expect(matchesClient("Cursor", path.join(root, "other.exe"))).toBe(false);
      expect(matchesClient("Antigravity", path.join(root, "Antigravity.exe"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("Microsoft Store 방식으로 설치된 Claude Desktop·Codex 를 별칭 폴더로 감지한다(지운 뒤에도 남는 Packages 폴더는 아니다)", () => {
    const disk = windowsDisk();
    try {
      for (const name of [claudePackage, codexPackage]) disk.folder(disk.local, "Packages", name);
      expect(installed("Claude Desktop", disk.home)).toBe(false);
      expect(installed("Codex / ChatGPT", disk.home)).toBe(false);
      disk.folder(disk.local, "Microsoft", "WindowsApps", claudePackage);
      expect(installed("Claude Desktop", disk.home)).toBe(true);
      expect(installed("Codex / ChatGPT", disk.home)).toBe(false);
      disk.folder(disk.local, "Microsoft", "WindowsApps", codexPackage);
      expect(installed("Codex / ChatGPT", disk.home)).toBe(true);
      // Claude Desktop 만 있고 아직 Claude Code 를 내려받지 않았다.
      expect(installed("Claude Code", disk.home)).toBe(false);
    } finally {
      disk.close();
    }
  });

  it.each([
    ["%APPDATA% 의 것", ["Roaming", "Claude", "claude-code", "2.1.355", "3a052a0fad0a"]],
    ["해시 폴더가 없던 것", ["Roaming", "Claude", "claude-code", "2.1.100"]],
    [
      "패키지 전용 폴더의 것",
      ["Local", "Packages", claudePackage, "LocalCache", "Roaming", "Claude", "claude-code", "2.1.355", "3a052a0fad0a"],
    ],
  ])("Claude Desktop 이 내려받은 Claude Code 를 감지한다: %s", (_name, parts) => {
    const disk = windowsDisk();
    try {
      disk.folder(disk.local, "..", ...parts);
      expect(installed("Claude Code", disk.home)).toBe(false);
      disk.file(disk.local, "..", ...parts, "claude.exe");
      expect(installed("Claude Code", disk.home)).toBe(true);
      expect(installed("Claude Desktop", disk.home)).toBe(false);
    } finally {
      disk.close();
    }
  });

  it("Claude Desktop 이 전용 폴더의 설정을 읽는 PC 에서는 그 파일에 등록한다", () => {
    const disk = windowsDisk();
    try {
      const shared = disk.file(disk.roaming, "Claude", "claude_desktop_config.json");
      expect(configPath("Claude Desktop", disk.home)).toBe(shared);
      const packaged = disk.file(
        disk.local, "Packages", claudePackage, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json",
      );
      expect(configPath("Claude Desktop", disk.home)).toBe(packaged);
    } finally {
      disk.close();
    }
  });

  it("이제 아는 위치의 확인되지 않은 기록은 그 제품의 기록으로 합치고, 차단은 풀지 않는다", () => {
    const seen = "2026-12-23T00:00:00.000Z";
    const claude = "win:Anthropic, PBC/com.anthropic.claudefordesktop";
    const codex = "win:OpenAI OpCo, LLC/codex";
    const codexApp = (version: string) =>
      `C:\\Program Files\\WindowsApps\\OpenAI.Codex_${version}_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe`;
    const at = (signer: string, where: string, allowed: boolean | null) => ({
      key: signer + "/unrecognized-path/" + hashOf(where),
      path: where,
      allowed,
      automatic: false,
      seen,
    });
    const downloads = "C:\\Users\\me\\Downloads\\claude.exe";
    const agents = migrateAgents([
      // 앱이 업데이트될 때마다 따로 물었다 — 한 판을 차단했다.
      at(codex, codexApp("26.1215.4371.0"), false),
      at(codex, codexApp("26.1218.5643.0"), true),
      at(codex, "C:\\Users\\me\\AppData\\Local\\OpenAI\\Codex\\bin\\9e1da79431da526b\\codex.exe", null),
      { key: codex, path: "C:\\Users\\me\\.codex\\x\\codex.exe", allowed: true, automatic: true, seen },
      // 1.10.0 은 Claude Desktop 에 든 Claude Code 를 Claude Desktop 으로 불렀다.
      at(claude, "C:\\Users\\me\\AppData\\Roaming\\Claude\\claude-code\\2.1.355\\3a052a0fad0a\\claude.exe", true),
      at(claude, "C:\\Program Files\\WindowsApps\\Claude_19.56994.1.0_x64__pzs8sxrjxfjjc\\app\\claude.exe", null),
      // 여전히 모르는 위치는 그대로 그 파일의 기록이다.
      at(claude, downloads, false),
    ]);
    expect(agents.map((a) => [a.key, a.allowed, a.automatic])).toEqual([
      [codex, false, false],
      [claude + "/unrecognized-path/" + hashOf(downloads), false, false],
      ["win:Anthropic, PBC/com.anthropic.claude-code", true, false],
      [claude, null, false],
    ]);
    onPlatform("win32");
    const guard = { enabled: true, agents };
    const from = (id: string, publisher: string) =>
      status(auth, guard, { team: "win:" + publisher, id, productPath: true });
    expect(from("codex", "OpenAI OpCo, LLC").reason).toBe("access_denied");
    expect(from("com.anthropic.claude-code", "Anthropic, PBC").ready).toBe(true);
    expect(from("com.anthropic.claudefordesktop", "Anthropic, PBC").reason).toBe("approval_required");
  });
});

// 유닉스 소켓을 두는 폴더. Windows 에는 없다(named pipe).
describe.skipIf(onWindows)("소켓 폴더", () => {
  const uid = process.getuid?.() ?? 0;
  const runtime = "/run/user/" + uid;
  const dir = "/home/u/.config/Dolgate";
  const tmp = "/tmp/dolgate-" + uid + "-" + hashOf(dir);
  function fake(stat: Partial<fs.Stats> | Error) {
    const lstat = fs.lstatSync;
    vi.spyOn(fs, "lstatSync").mockImplementation(((
      file: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (String(file) !== runtime)
        return (lstat as (...args: unknown[]) => unknown)(file, ...rest);
      if (stat instanceof Error) throw stat;
      return {
        isDirectory: () => true,
        isSymbolicLink: () => false,
        uid,
        mode: 0o40700,
        ...stat,
      };
    }) as typeof fs.lstatSync);
  }
  it("Linux 는 내 것이고 0700 인 진짜 /run/user/<uid> 안에 둔다", () => {
    onPlatform("linux");
    fake({});
    expect(mcpSocketDirectory(dir)).toBe(runtime + "/dolgate-" + hashOf(dir));
  });

  it.each([
    [
      "심볼릭 링크",
      { isDirectory: () => false, isSymbolicLink: () => true } as never,
    ],
    ["다른 사용자 소유", { uid: uid + 1 }],
    ["그룹 권한", { mode: 0o40750 }],
    ["기타 권한", { mode: 0o40701 }],
    ["폴더가 아님", { isDirectory: () => false } as never],
    ["없음", Object.assign(new Error("ENOENT"), { code: "ENOENT" })],
  ])("/run/user/<uid> 가 %s 이면 /tmp 로 간다", (_name, stat) => {
    onPlatform("linux");
    fake(stat as Partial<fs.Stats> | Error);
    expect(mcpSocketDirectory(dir)).toBe(tmp);
  });

  it("실행마다 고를 수 있는 자리를 다 안다(Linux 는 두 곳, macOS 는 /tmp 하나)", () => {
    onPlatform("linux");
    expect(mcpSocketPaths(dir)).toEqual([
      runtime + "/dolgate-" + hashOf(dir) + "/mcp.sock",
      tmp + "/mcp.sock",
    ]);
    onPlatform("darwin");
    expect(mcpSocketPaths(dir)).toEqual([tmp + "/mcp.sock"]);
  });

  it("macOS 는 늘 /tmp 다(XDG_RUNTIME_DIR 를 보지 않는다)", () => {
    process.env.XDG_RUNTIME_DIR = runtime;
    try {
      fake({});
      expect(mcpSocketDirectory(dir)).toBe(tmp);
    } finally {
      delete process.env.XDG_RUNTIME_DIR;
    }
  });

  it("닫으면 빈 소켓 폴더를 지우고, 남이 둔 것이 있으면 두고 간다", () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sock-"));
    try {
      const open = () =>
        createMcpService(
          data,
          path.join(data, "dolgate-mcp"),
          false,
          () => ({ status: "local-only" }) as never,
          data,
        );
      let service = open();
      const folder = path.dirname(service.socketPath);
      expect(fs.existsSync(service.socketPath)).toBe(true);
      service.close();
      expect(fs.existsSync(folder)).toBe(false);
      service = open();
      fs.writeFileSync(path.join(folder, "other"), "");
      service.close();
      expect(fs.readdirSync(folder)).toEqual(["other"]);
      fs.rmSync(folder, { recursive: true, force: true });
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
});

describe("MCP 파이프를 여는 두 번째 앱", () => {
  it.runIf(onWindows)("살아 있는 앱의 파이프는 그대로 두고 두 번째 앱이 문제를 알리며, 앱이 끝나면 다시 연다", async () => {
    onPlatform("win32");
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-pipe-"));
    const open = () =>
      createMcpService(data, path.join(data, "dolgate-mcp"), false, () => ({ status: "local-only" }) as never, data);
    const issue = (service: ReturnType<typeof open>) => service.settings({ type: "read" }).issue;
    fs.writeFileSync(path.join(data, "dolgate-mcp"), "");
    const first = open();
    try {
      await once(first.server, "listening");
      const second = open();
      await vi.waitFor(() => expect(issue(second)).toBe("socket_unavailable"));
      second.close();
      expect(issue(first)).toBeUndefined();
      const probe = net.connect(first.socketPath);
      await once(probe, "connect");
      probe.destroy();
      first.close();
      await once(first.server, "close");
      const third = open();
      await once(third.server, "listening");
      expect(issue(third)).toBeUndefined();
      third.close();
    } finally {
      first.close();
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
});

describe.skipIf(onWindows)("MCP 소켓을 여는 두 번째 앱", () => {
  // 켜 둔 앱이 있는데 한 번 더 실행되면(리눅스에서 아이콘을 다시 누르거나 dolgate:// 링크) 그 실행이 켜 둔 앱의 소켓을
  // 지우면 에이전트가 앱에 붙지 못한다. 살아 있는 소켓은 두고, 답이 없는(지난 실행이 남긴) 소켓만 바꾼다.
  it("살아 있는 앱의 소켓은 지우지 않고, 남은 소켓만 바꾼다", async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sock-"));
    const open = () =>
      createMcpService(
        data,
        path.join(data, "dolgate-mcp"),
        false,
        () => ({ status: "local-only" }) as never,
        data,
      );
    const reachable = (socketPath: string) =>
      new Promise<boolean>((resolve) => {
        const probe = net.connect(socketPath);
        probe.once("connect", () => {
          probe.destroy();
          resolve(true);
        });
        probe.once("error", () => resolve(false));
      });
    try {
      const first = open();
      const socketPath = first.socketPath;
      const second = open();
      await new Promise((resolve) => setTimeout(resolve, 100));
      second.close();
      expect(fs.existsSync(socketPath)).toBe(true);
      expect(await reachable(socketPath)).toBe(true);
      first.close();

      // 지난 실행이 남긴 소켓 파일(듣는 곳이 없다)은 바꾼다.
      fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
      const stale = spawn(process.execPath, [
        "-e",
        `require("net").createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, "SIGKILL"))`,
      ]);
      await new Promise((resolve) => stale.once("exit", resolve));
      expect(fs.existsSync(socketPath)).toBe(true);
      expect(await reachable(socketPath)).toBe(false);
      const third = open();
      await vi.waitFor(async () => expect(await reachable(socketPath)).toBe(true));
      third.close();
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
});

describe("Linux 등록", () => {
  let home: string;
  const env = { ...process.env };
  beforeEach(() => {
    onPlatform("linux");
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-home-"));
    // 이 컴퓨터에 깔린 claude·codex 를 보지 않게 한다.
    process.env.PATH = path.join(home, "empty-path");
    delete process.env.CODEX_HOME;
    delete process.env.CLAUDE_CONFIG_DIR;
    // GitHub 의 ubuntu 는 이 값을 정해 둔다.
    delete process.env.XDG_CONFIG_HOME;
    // /usr/local/bin 은 이 컴퓨터(또는 CI)의 진짜 폴더다 — 거기 있는 것은 없다고 본다.
    const access = fs.accessSync;
    vi.spyOn(fs, "accessSync").mockImplementation((file, mode) => {
      if (String(file).startsWith(path.join("/usr/local/bin/")))
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return access(file, mode);
    });
  });
  afterEach(() => {
    process.env = { ...env };
    fs.rmSync(home, { recursive: true, force: true });
  });
  function executable(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
  }

  it("설정 파일 자리: Claude Desktop 은 ~/.config/Claude, 나머지는 홈 아래다", () => {
    const desktop = "Claude/claude_desktop_config.json";
    expect(configPath("Claude Desktop", home)).toBe(
      path.join(home, ".config", desktop),
    );
    process.env.XDG_CONFIG_HOME = path.join(home, "xdg");
    expect(configPath("Claude Desktop", home)).toBe(
      path.join(home, "xdg", desktop),
    );
    expect(configPath("Claude Code", home)).toBe(
      path.join(home, ".claude.json"),
    );
    expect(configPath("Codex / ChatGPT", home)).toBe(
      path.join(home, ".codex", "config.toml"),
    );
    process.env.CODEX_HOME = path.join(home, "codex-home");
    expect(configPath("Codex / ChatGPT", home)).toBe(
      path.join(home, "codex-home", "config.toml"),
    );
    // macOS 는 XDG_CONFIG_HOME 을 보지 않는다.
    onPlatform("darwin");
    expect(configPath("Claude Desktop", home)).toBe(
      path.join(home, "Library/Application Support", desktop),
    );
  });

  it("Claude Desktop 은 공식 패키지의 실행 이름(claude-desktop)으로 알아본다", () => {
    expect(installed("Claude Desktop", home)).toBe(false);
    // Claude Code 의 claude 는 Claude Desktop 이 아니다.
    executable(path.join(home, "bin/claude"));
    process.env.PATH = path.join(home, "bin");
    expect(installed("Claude Desktop", home)).toBe(false);
    executable(path.join(home, "bin/claude-desktop"));
    expect(installed("Claude Desktop", home)).toBe(true);
    // 직접 고를 때는 설치 폴더의 실행 파일도 받는다.
    const app = path.join(home, "usr/lib/claude-desktop/claude-desktop");
    executable(app);
    expect(matchesClient("Claude Desktop", app)).toBe(true);
    expect(matchesClient("Claude Code", app)).toBe(false);
  });

  it("아무것도 없으면 감지하지 않는다", () => {
    expect(installed("Claude Code", home)).toBe(false);
    expect(installed("Codex / ChatGPT", home)).toBe(false);
    // 비어 있는 버전 폴더는 설치가 아니다.
    fs.mkdirSync(path.join(home, ".local/share/claude/versions"), {
      recursive: true,
    });
    expect(installed("Claude Code", home)).toBe(false);
  });

  it.each([
    [".local/bin/claude", "Claude Code"],
    [".local/share/claude/versions/2.1.353", "Claude Code"],
    [".npm-global/bin/claude", "Claude Code"],
    [".nvm/versions/node/v26.15.1/bin/claude", "Claude Code"],
    [".local/bin/codex", "Codex / ChatGPT"],
    [".codex/packages/standalone/current/bin/codex", "Codex / ChatGPT"],
    [".npm-global/bin/codex", "Codex / ChatGPT"],
    [".nvm/versions/node/v24.15.0/bin/codex", "Codex / ChatGPT"],
  ] as const)("PATH 밖의 %s 도 감지한다", (relative, client) => {
    executable(path.join(home, relative));
    expect(installed(client, home)).toBe(true);
    const other = client === "Claude Code" ? "Codex / ChatGPT" : "Claude Code";
    expect(installed(other, home)).toBe(false);
  });

  it("root 로 깐 npm 위치(/usr/local/bin)도 본다", () => {
    const access = fs.accessSync;
    const stat = fs.statSync;
    const codex = path.join("/usr/local/bin/codex");
    vi.mocked(fs.accessSync).mockImplementation((file, mode) => {
      if (String(file) === codex) return;
      return access(file, mode);
    });
    vi.spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike) =>
      String(file) === codex
        ? ({ isFile: () => true } as fs.Stats)
        : stat(file)) as typeof fs.statSync);
    expect(installed("Codex / ChatGPT", home)).toBe(true);
  });

  it("CODEX_HOME 을 따르고 PATH 에 있는 것도 감지한다", () => {
    process.env.CODEX_HOME = path.join(home, "elsewhere");
    executable(
      path.join(home, "elsewhere/packages/standalone/current/bin/codex"),
    );
    expect(installed("Codex / ChatGPT", home)).toBe(true);
    executable(path.join(home, "bin/claude"));
    process.env.PATH = path.join(home, "bin");
    expect(installed("Claude Code", home)).toBe(true);
  });
});

describe("등록 상태", () => {
  const bin = "/Applications/Dolgate.app/Contents/Resources/bin/dolgate-mcp";
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-reg-"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("claude mcp add 로 넣은 같은 항목은 수동 등록으로 보고 고치거나 지우지 않는다", () => {
    const file = path.join(root, ".claude.json");
    const text = JSON.stringify({
      mcpServers: {
        dolgate: {
          type: "stdio",
          command: bin,
          args: ["--socket", "sock"],
          env: {},
        },
      },
    });
    fs.writeFileSync(file, text);
    expect(registration(file, bin, "sock", "read")).toBe("manual");
    expect(registration(file, bin, "sock", "remove")).toBe("manual");
    expect(registration(file, bin, "sock", "register")).toBe("manual");
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    // 다른 실행 파일이나 다른 값이 붙어 있으면 남의 항목이다.
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          dolgate: {
            command: bin,
            args: ["--socket", "sock"],
            env: { A: "1" },
          },
        },
      }),
    );
    expect(registration(file, bin, "sock", "read")).toBe("conflict");
  });

  it("표시 없는 TOML 은 수동 등록, 수동 등록 화면의 TOML(표시 포함)은 Dolgate 것으로 본다", () => {
    const file = path.join(root, "config.toml");
    const plain = `model = "x"\n[mcp_servers.dolgate]\ncommand = ${JSON.stringify(bin)}\nargs = ["--socket", "sock"]\n`;
    fs.writeFileSync(file, plain);
    expect(registration(file, bin, "sock", "read")).toBe("manual");
    fs.writeFileSync(
      file,
      `model = "x"\n# BEGIN Dolgate managed MCP\n[mcp_servers.dolgate]\ncommand = ${JSON.stringify(bin)}\nargs = ["--socket","sock"]\n# END Dolgate managed MCP\n`,
    );
    expect(registration(file, bin, "sock", "read")).toBe("registered");
  });

  // 메모장이나 PowerShell 5.1(Out-File -Encoding utf8)로 저장한 파일은 BOM 으로 시작한다.
  it.each([
    ["config.toml", '\uFEFFmodel = "x"\r\n'],
    [".claude.json", '\uFEFF{\r\n  "theme": "dark"\r\n}\r\n'],
  ])("%s: BOM 으로 시작하는 설정에도 등록하고 해제한다", (name, text) => {
    const file = path.join(root, name);
    const realBin = path.join(root, "dolgate-mcp");
    fs.writeFileSync(realBin, "");
    fs.writeFileSync(file, text);
    expect(registration(file, realBin, "sock", "read")).toBe("absent");
    expect(registration(file, realBin, "sock", "register")).toBe("registered");
    expect(registration(file, realBin, "sock", "read")).toBe("registered");
    expect(registration(file, realBin, "sock", "remove")).toBe("absent");
    // 다른 설정은 그대로다. JSON 은 클라이언트도 BOM 을 오류로 볼 수 있어 떼고 쓴다.
    if (name.endsWith(".toml")) expect(fs.readFileSync(file, "utf8")).toBe(text);
    else expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ theme: "dark" });
  });

  // Linux 는 실행마다 /run/user/<uid> 상태에 따라 소켓 폴더가 바뀔 수 있다. 다른 실행의 자리를 가리키는 Dolgate
  // 항목은 낡았을 뿐이다.
  const runtimeSock = "/run/user/1000/dolgate-0123456789abcdef/mcp.sock";
  const tmpSock = "/tmp/dolgate-1000-0123456789abcdef/mcp.sock";
  it.each(["config.toml", ".claude.json"])(
    "%s: 다른 실행의 소켓 자리를 가리키는 Dolgate 항목은 경로 오류로 보고 고쳐 쓴다",
    (name) => {
      const file = path.join(root, name);
      const realBin = path.join(root, "dolgate-mcp");
      fs.writeFileSync(realBin, "");
      expect(registration(file, realBin, runtimeSock, "register")).toBe(
        "registered",
      );
      const before = fs.readFileSync(file, "utf8");
      // 이 Dolgate 의 다른 자리로 알려 주지 않으면 남의 항목이다.
      expect(registration(file, realBin, tmpSock, "read")).toBe("conflict");
      expect(registration(file, realBin, tmpSock, "register")).toBe("conflict");
      expect(registration(file, realBin, tmpSock, "read", [runtimeSock])).toBe(
        "repair",
      );
      expect(fs.readFileSync(file, "utf8")).toBe(before);
      expect(
        registration(file, realBin, tmpSock, "register", [runtimeSock]),
      ).toBe("registered");
      const after = fs.readFileSync(file, "utf8");
      expect(after).toContain(tmpSock);
      expect(after).not.toContain(runtimeSock);
      if (name.endsWith(".toml"))
        expect(after).toBe(mcpTomlBlock(realBin, ["--socket", tmpSock]) + "\n");
      // 되돌아가도 같다.
      expect(registration(file, realBin, runtimeSock, "read", [tmpSock])).toBe(
        "repair",
      );
      expect(
        registration(file, realBin, runtimeSock, "register", [tmpSock]),
      ).toBe("registered");
      expect(fs.readFileSync(file, "utf8")).toBe(before);
    },
  );

  it("follow 는 같은 브리지로 다른 실행의 자리를 가리키는 Dolgate 항목만 고친다", () => {
    const realBin = path.join(root, "dolgate-mcp");
    fs.writeFileSync(realBin, "");
    const file = path.join(root, ".claude.json");
    const write = (entry: Record<string, unknown>) =>
      fs.writeFileSync(
        file,
        JSON.stringify({ mcpServers: { dolgate: entry } }),
      );
    // 같은 브리지, 옛 자리 → 고친다.
    write({ command: realBin, args: ["--socket", runtimeSock] });
    expect(registration(file, realBin, tmpSock, "follow", [runtimeSock])).toBe(
      "registered",
    );
    expect(
      JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.dolgate,
    ).toEqual({ command: realBin, args: ["--socket", tmpSock] });
    // 이미 맞으면 쓰지 않는다.
    const now = fs.readFileSync(file, "utf8");
    expect(registration(file, realBin, tmpSock, "follow", [runtimeSock])).toBe(
      "registered",
    );
    expect(fs.readFileSync(file, "utf8")).toBe(now);
    // 다른 브리지(다른 설치)의 항목, 사용자가 넣은 항목(claude mcp add), 남의 자리는 그대로 둔다.
    for (const entry of [
      {
        command: path.join(root, "old", "dolgate-mcp"),
        args: ["--socket", runtimeSock],
      },
      {
        type: "stdio",
        command: realBin,
        args: ["--socket", runtimeSock],
        env: {},
      },
      { command: realBin, args: ["--socket", "/tmp/elsewhere.sock"] },
    ]) {
      write(entry);
      const text = fs.readFileSync(file, "utf8");
      registration(file, realBin, tmpSock, "follow", [runtimeSock]);
      expect(fs.readFileSync(file, "utf8")).toBe(text);
    }
    // 사용자가 넣은 낡은 항목은 Dolgate 가 고치지 않는다 — 연결 설정에 설정 충돌로 보인다.
    write({
      type: "stdio",
      command: realBin,
      args: ["--socket", runtimeSock],
      env: {},
    });
    expect(registration(file, realBin, tmpSock, "read", [runtimeSock])).toBe(
      "conflict",
    );
  });

  describe("Codex 가 고친 config.toml", () => {
    const sock = "/run/user/1000/dolgate-0123456789abcdef/mcp.sock";
    let file: string;
    let realBin: string;
    let block: string;
    beforeEach(() => {
      file = path.join(root, "config.toml");
      realBin = path.join(root, "dolgate-mcp");
      fs.writeFileSync(realBin, "");
      block = mcpTomlBlock(realBin, ["--socket", sock]);
    });

    it("새 표가 표시 줄 안에 들어가 END 가 밀려나도 Dolgate 항목으로 보고 해제·복구한다", () => {
      // codex mcp add other2 는 파일 끝 주석(END) 앞에 새 표를 넣는다(codex-cli 0.178·0.179).
      const user = "notifications = false\n";
      const codexEdited =
        user +
        block.replace(MCP_MANAGED_END, "") +
        '\n[mcp_servers.other2]\ncommand = "/bin/true"\n' +
        MCP_MANAGED_END +
        "\n";
      fs.writeFileSync(file, codexEdited);
      expect(registration(file, realBin, sock, "read")).toBe("registered");
      // 해제: 블록과 밀려난 END 를 지우고 Codex 가 넣은 표는 둔다.
      expect(registration(file, realBin, sock, "remove")).toBe("absent");
      expect(fs.readFileSync(file, "utf8")).toBe(
        user + '\n[mcp_servers.other2]\ncommand = "/bin/true"\n',
      );
      // 다시 Codex 가 고친 상태에서 소켓이 옮겨 가면 블록만 바꾸고 밀려난 END 는 지운다.
      fs.writeFileSync(file, codexEdited);
      const next = "/tmp/dolgate-1000-0123456789abcdef/mcp.sock";
      expect(registration(file, realBin, next, "register", [sock])).toBe(
        "registered",
      );
      expect(fs.readFileSync(file, "utf8")).toBe(
        user +
          mcpTomlBlock(realBin, ["--socket", next]) +
          '\n\n[mcp_servers.other2]\ncommand = "/bin/true"\n',
      );
    });

    it("파일 처음의 블록을 지우면 남는 빈 줄도 지운다", () => {
      fs.writeFileSync(
        file,
        block.replace(MCP_MANAGED_END, "") +
          '\n[mcp_servers.other2]\ncommand = "/bin/true"\n' +
          MCP_MANAGED_END +
          "\n",
      );
      expect(registration(file, realBin, sock, "remove")).toBe("absent");
      expect(fs.readFileSync(file, "utf8")).toBe(
        '[mcp_servers.other2]\ncommand = "/bin/true"\n',
      );
    });

    it("Codex 가 값의 모양을 바꿔도(쉼표 뒤 공백) 표시 줄 안이면 Dolgate 항목이다", () => {
      fs.writeFileSync(
        file,
        block.replace('["--socket",', '["--socket", ') + "\n",
      );
      expect(registration(file, realBin, sock, "read")).toBe("registered");
      expect(registration(file, realBin, sock, "remove")).toBe("absent");
      expect(fs.readFileSync(file, "utf8")).toBe("");
    });

    it("codex mcp remove dolgate 가 남긴 END 는 다시 등록할 때 지운다", () => {
      const left = "[tui]\nnotifications = false\n" + MCP_MANAGED_END + "\n";
      fs.writeFileSync(file, left);
      expect(registration(file, realBin, sock, "read")).toBe("absent");
      expect(registration(file, realBin, sock, "register")).toBe("registered");
      const text = fs.readFileSync(file, "utf8");
      expect(text).toBe("[tui]\nnotifications = false\n" + block + "\n");
      expect(text.split(MCP_MANAGED_BEGIN)).toHaveLength(2);
      expect(text.split(MCP_MANAGED_END)).toHaveLength(2);
    });

    it("빈 파일·없는 파일에는 빈 줄 없이 쓰고, 등록·해제를 거듭해도 빈 줄이 늘지 않는다", () => {
      expect(registration(file, realBin, sock, "register")).toBe("registered");
      expect(fs.readFileSync(file, "utf8")).toBe(block + "\n");
      expect(registration(file, realBin, sock, "remove")).toBe("absent");
      expect(fs.readFileSync(file, "utf8")).toBe("");
      expect(registration(file, realBin, sock, "register")).toBe("registered");
      expect(fs.readFileSync(file, "utf8")).toBe(block + "\n");
      for (const initial of [
        "notifications = false\n",
        "notifications = false\n\n",
        "[tui]\nnotifications = false",
      ]) {
        fs.writeFileSync(file, initial);
        const settled = initial.endsWith("\n") ? initial : initial + "\n";
        for (let round = 0; round < 3; round++) {
          expect(registration(file, realBin, sock, "register")).toBe(
            "registered",
          );
          expect(fs.readFileSync(file, "utf8")).toBe(settled + block + "\n");
          expect(registration(file, realBin, sock, "remove")).toBe("absent");
          expect(fs.readFileSync(file, "utf8")).toBe(settled);
        }
      }
    });

    it("표시 줄이 없는 dolgate 표는 표시가 남아 있어도 사용자 것이다", () => {
      // BEGIN 이 남았는데 그 아래가 다른 표면 Dolgate 블록이 아니다.
      fs.writeFileSync(
        file,
        MCP_MANAGED_BEGIN +
          '\n[mcp_servers.other]\ncommand = "/bin/true"\n\n[mcp_servers.dolgate]\ncommand = ' +
          JSON.stringify(realBin) +
          '\nargs = ["--socket", "' +
          sock +
          '"]\n',
      );
      expect(registration(file, realBin, sock, "read")).toBe("manual");
      const text = fs.readFileSync(file, "utf8");
      expect(registration(file, realBin, sock, "remove")).toBe("manual");
      expect(fs.readFileSync(file, "utf8")).toBe(text);
    });
  });

  it("실패를 화면이 번역할 코드로 바꾼다", () => {
    const denied = Object.assign(new Error("EACCES"), { code: "EACCES" });
    expect(registrationError(denied)).toBe("permission_denied");
    expect(registrationError(new SyntaxError("Unexpected token"))).toBe(
      "invalid_config",
    );
    expect(registrationError(new Error("Configuration changed"))).toBe(
      "config_changed",
    );
    expect(registrationError(new Error("Bridge unavailable"))).toBe(
      "bridge_unavailable",
    );
    expect(registrationError(new Error("???"))).toBe("unknown");
    const toml = path.join(root, "broken.toml");
    fs.writeFileSync(toml, "a = ");
    let error: unknown;
    try {
      registration(toml, bin, "sock", "read");
    } catch (e) {
      error = e;
    }
    expect(registrationError(error)).toBe("invalid_config");
  });
});

describe("출력 줄이기", () => {
  it("작업당 64KiB 를 넘으면 앞뒤를 남기고 stderr 는 16KiB 이상 지킨다", () => {
    const small = clipOutput("ok\n", "warn\n");
    expect(small).toEqual({
      stdout: "ok\n",
      stderr: "warn\n",
      bytes: 8,
      truncated: false,
    });
    const out = "A".repeat(10) + "x".repeat(100 * 1024) + "END";
    const clip = clipOutput(out, "e".repeat(30 * 1024));
    expect(clip.truncated).toBe(true);
    expect(clip.bytes).toBeLessThanOrEqual(64 * 1024 + 16);
    expect(clip.stdout.startsWith("AAAAAAAAAA")).toBe(true);
    expect(clip.stdout.endsWith("END")).toBe(true);
    expect(Buffer.byteLength(clip.stderr)).toBeGreaterThanOrEqual(16 * 1024);
    // 원격이 이미 잘랐다고 했으면 그대로 알린다.
    expect(clipOutput("a", "", true).truncated).toBe(true);
  });
});

describe("서비스", () => {
  let dir: string;
  let service: ReturnType<typeof createMcpService> | undefined;
  const env = { ...process.env };
  // Linux 모양의 식별(경로 키·ppid)을 보는 시험. 보는 규칙은 OS 를 가리지 않아 Windows 에서는 named pipe 로 그대로 돈다.
  const asLinux = () => {
    if (!onWindows) onPlatform("linux");
  };
  beforeEach(() => {
    if (onWindows) onPlatform("win32");
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-svc-"));
    // 등록 상태를 읽거나 등록할 때 사용자 설정을 건드리지 않게 한다(Windows 는 Claude Desktop 설정이 %APPDATA% 에 있다).
    process.env.CLAUDE_CONFIG_DIR = path.join(dir, "claude");
    process.env.CODEX_HOME = path.join(dir, "codex");
    process.env.COPILOT_HOME = path.join(dir, "copilot");
    process.env.APPDATA = path.join(dir, "Roaming");
    process.env.LOCALAPPDATA = path.join(dir, "Local");
    delete process.env.XDG_CONFIG_HOME;
  });
  afterEach(() => {
    service?.close();
    service = undefined;
    process.env = { ...env };
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function peerScript(peer: Record<string, unknown>) {
    process.env.FAKE_MCP_PEER = JSON.stringify({ pid: process.pid, ...peer });
  }
  function start(
    saved: unknown,
    run: (j: Job) => Promise<Record<string, unknown>> = async () => ({
      stdout: "ok\n",
      stderr: "",
      exitCode: 0,
      truncated: false,
    }),
  ) {
    const bin = path.join(dir, "dolgate-mcp");
    fs.writeFileSync(
      bin,
      onWindows
        ? "const { FAKE_MCP_FAIL: fail, FAKE_MCP_PEER: peer } = process.env;\n" +
            'if (fail) { process.stderr.write(fail + "\\n"); process.exitCode = 1; } else process.stdout.write(peer);\n'
        : '#!/bin/sh\nif [ -n "$FAKE_MCP_FAIL" ]; then printf "%s\\n" "$FAKE_MCP_FAIL" >&2; exit 1; fi\nprintf "%s" "$FAKE_MCP_PEER"\n',
      {
        mode: 0o755,
      },
    );
    if (saved !== undefined)
      fs.writeFileSync(
        path.join(dir, "external-mcp.json"),
        JSON.stringify(saved),
      );
    const links = new Map<string, { id?: string }>();
    const passwords = new Map();
    const waiting = (j: Job) =>
      j.state === "connecting" ? "credentials_required" : undefined;
    const backend = {
      links,
      passwords,
      passwordKey: (j: Job) => j.stamp,
      passwordRequest: (j: Job) =>
        waiting(j) ? passwords.get(j.stamp) : undefined,
      prompt: () => undefined,
      waiting,
      close: (key: string) => links.delete(key),
      closeAll: () => links.clear(),
      connections: () => [...links].filter(([, link]) => link.id).map(([stamp]) => stamp),
      conversationEnded: vi.fn(),
      sweep: () => undefined,
      account: () => "https://sync.example.test",
      hosts: () => ({ items: [], nextCursor: null }),
      // 읽기는 DesktopBackend.read 를 거친다 — 테스트가 hosts 를 바꿔 끼우면 그것을 쓴다.
      read(this: { hosts: (a: unknown, scope: string) => unknown }, name: string, a: unknown, scope: string) {
        if (name === "list_hosts") return this.hosts(a, scope);
        throw new Fault("tool_unavailable");
      },
      vaultOpen: () => true,
      describe: (id: string) => ({
        label: "host-" + id,
        vaultId: "personal",
        stamp: "stamp-" + id,
      }),
      run,
      audit: () => undefined,
    } as unknown as DesktopBackend;
    let auth: unknown = { status: "local-only" };
    service = createMcpService(
      dir,
      bin,
      false,
      () => auth as never,
      dir,
      backend,
    );
    return { service, links, backend, setAuth: (next: unknown) => (auth = next) };
  }
  // 브리지처럼 한 연결로 여러 요청을 보낸다. extra 는 요청마다 덧붙일 값(Linux 브리지의 ppid 등)이다.
  async function connect(
    socketPath: string,
    extra: Record<string, unknown> = {},
  ) {
    const socket = net.connect(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.setEncoding("utf8");
    let buffer = "";
    const waiters: Array<(line: string) => void> = [];
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        waiters.shift()?.(line);
      }
    });
    // 확인하지 못한 프로그램에는 연결을 이어 두지 않는다 — 줄바꿈 없이 답하고 닫는다.
    socket.on("end", () => {
      if (buffer) waiters.shift()?.(buffer);
      buffer = "";
    });
    const owner = randomUUID();
    return {
      send(name: string, args?: Record<string, unknown>) {
        const reply = new Promise<Record<string, unknown>>((resolve) =>
          waiters.push((line) => resolve(JSON.parse(line))),
        );
        socket.write(
          JSON.stringify({
            version: 1,
            keepAlive: true,
            name,
            owner,
            arguments: args,
            ...extra,
          }) + "\n",
        );
        return reply;
      },
      close: () => socket.destroy(),
    };
  }

  it("최근 200개 작업과 작업당 64KiB 출력만 메모리에 두고 stdout·stderr·종료 코드를 따로 준다", async () => {
    peerScript({
      team: "2DC432GLL2",
      id: "codex",
      productPath: true,
      path: "/Applications/Codex.app",
    });
    let n = 0;
    const { service } = start({ enabled: true, agents: [] }, async () => {
      n++;
      return n === 1
        ? {
            stdout: "x".repeat(100 * 1024),
            stderr: "e".repeat(30 * 1024),
            exitCode: 3,
            truncated: false,
          }
        : {
            stdout: "ok " + n + "\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
    });
    const client = await connect(service.socketPath);
    try {
      const first = await client.send("run_command", {
        hostId: "a",
        requestId: "r0",
        command: "cat big",
      });
      expect(first.exitCode).toBe(3);
      // 에이전트가 받는 결과는 줄이지 않는다.
      expect(String(first.stdout).length).toBe(100 * 1024);
      let rows = service.jobs({ type: "detail", id: "" });
      const big = rows.find((row) => row.id === first.operationId)!;
      expect(big).toMatchObject({
        exitCode: 3,
        truncated: true,
        state: "failed",
      });
      expect(big.stdout).toBeUndefined();
      expect(big.outputBytes).toBeLessThanOrEqual(64 * 1024 + 16);
      rows = service.jobs({
        type: "detail",
        id: "",
        output: [String(first.operationId)],
      });
      const opened = rows.find((row) => row.id === first.operationId)!;
      expect(Buffer.byteLength(opened.stderr!)).toBeGreaterThanOrEqual(
        16 * 1024,
      );
      expect(
        Buffer.byteLength(opened.stdout! + opened.stderr!),
      ).toBeLessThanOrEqual(64 * 1024 + 16);
      expect(opened.output).toBeUndefined();

      for (let i = 1; i <= 205; i++)
        await client.send("run_command", {
          hostId: "a",
          requestId: "r" + i,
          command: "echo " + i,
        });
      rows = service.jobs({ type: "detail", id: "stamp-a" });
      expect(rows).toHaveLength(200);
      expect(rows[0].command).toBe("echo 6");
      // 다시 읽어도 밀려난 작업이 되돌아오지 않는다(작업 표는 끝난 작업을 15분 동안 들고 있다).
      for (let i = 0; i < 3; i++) {
        const again = service.jobs({ type: "detail", id: "stamp-a" });
        expect(again.map((row) => row.command)).toEqual(
          rows.map((row) => row.command),
        );
      }
      // 작은 출력은 묻지 않아도 함께 온다.
      expect(rows.at(-1)).toMatchObject({
        stdout: "ok 206\n",
        stderr: "",
        exitCode: 0,
      });
    } finally {
      client.close();
    }
  });

  it("요약은 인증 대기·실행 중·승인 대기·열린 연결·호스트별 명령을 센다", async () => {
    peerScript({ team: "2DC432GLL2", id: "codex", productPath: true });
    let release!: () => void;
    const { service, links } = start(
      {
        enabled: true,
        agents: [
          { key: "Example/app", allowed: null, seen: new Date().toISOString() },
        ],
      },
      async (j) => {
        j.state = "connecting";
        await new Promise<void>((resolve) => (release = resolve));
        j.state = "running";
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    );
    links.set("stamp-a", { id: "session-1" });
    links.set("stamp-b", {});
    const client = await connect(service.socketPath);
    try {
      const reply = client.send("run_command", {
        hostId: "a",
        requestId: "w",
        command: "id",
      });
      await vi.waitFor(() => expect(service.summary().waiting).toHaveLength(1));
      expect(service.summary()).toEqual({
        enabled: true,
        running: 0,
        waiting: [
          {
            id: expect.any(String),
            host: "stamp-a",
            label: "host-a",
            reason: "credentials_required",
          },
        ],
        pending: [{ key: "Example/app" }],
        // 요청을 보낸 codex 의 브리지(이 시험에서는 이 프로세스)가 살아 있다.
        agents: 1,
        connections: ["stamp-a"],
        commands: { "stamp-a": 1 },
      });
      release();
      await reply;
      expect(service.summary()).toMatchObject({
        waiting: [],
        running: 0,
        commands: {},
      });
    } finally {
      client.close();
    }
  });

  it("붙어 있는 에이전트를 프로그램마다 한 번 세고, 브리지가 끝나면 몇 초 안에 알린다", async () => {
    // 브리지 대신 잠깐 사는 프로세스 둘 — 같은 프로그램의 창 두 개다.
    const bridge = () =>
      spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    const bridges = [bridge(), bridge()];
    const { service, backend } = start({
      enabled: true,
      agents: [
        {
          key: "2DC432GLL2/codex",
          allowed: true,
          seen: new Date().toISOString(),
        },
      ],
    });
    const changed = vi.fn();
    service.listeners.add(changed);
    const clients: Awaited<ReturnType<typeof connect>>[] = [];
    try {
      expect(service.summary().agents).toBe(0);
      for (const bridge of bridges) {
        peerScript({ team: "2DC432GLL2", id: "codex", productPath: true, pid: bridge.pid });
        const client = await connect(service.socketPath);
        clients.push(client);
        await client.send("list_hosts", {});
      }
      expect(service.summary().agents).toBe(1);
      expect(changed).toHaveBeenCalled();
      // 창 하나를 닫아도 그 프로그램은 아직 붙어 있다. 닫힌 창의 대화만 끝난 것으로 알린다(보던 원격 화면을 놓는다).
      expect(backend.conversationEnded).not.toHaveBeenCalled();
      bridges[0].kill();
      await once(bridges[0], "exit");
      expect(service.summary().agents).toBe(1);
      expect(backend.conversationEnded).toHaveBeenCalledOnce();
      changed.mockClear();
      bridges[1].kill();
      await once(bridges[1], "exit");
      await vi.waitFor(() => expect(changed).toHaveBeenCalled(), {
        timeout: 5000,
      });
      expect(service.summary().agents).toBe(0);
      const ended = vi.mocked(backend.conversationEnded).mock.calls.flat();
      expect(new Set(ended).size).toBe(2);
      // MCP 가 꺼져 있으면 0 이다.
      peerScript({ team: "2DC432GLL2", id: "codex", productPath: true });
      await clients[0].send("get_status", {}).catch(() => undefined);
      service.settings({ type: "enable", enabled: false });
      expect(service.summary().agents).toBe(0);
    } finally {
      for (const client of clients) client.close();
      for (const bridge of bridges) bridge.kill();
    }
  });

  it("지난 실행의 승인 대기는 다시 요청할 때 새로 본 것으로 남기고, 경로가 번갈아 와도 파일을 매번 쓰지 않는다", async () => {
    const file = path.join(dir, "external-mcp.json");
    const old = new Date(Date.now() - 3600_000).toISOString();
    const { service } = start({
      enabled: true,
      agents: [
        {
          key: "2DC432GLL2/codex",
          allowed: null,
          automatic: false,
          path: "/A/codex",
          seen: old,
        },
      ],
    });
    const notified = vi.fn();
    service.listeners.add(notified);
    expect(Date.parse(service.pending()[0].seen)).toBeLessThan(
      service.startedAt,
    );
    const inodes: bigint[] = [];
    for (const where of ["/A/codex", "/B/codex", "/A/codex", "/B/codex"]) {
      peerScript({
        team: "2DC432GLL2",
        id: "codex",
        productPath: true,
        path: where,
      });
      const client = await connect(service.socketPath);
      const reply = await client.send("get_status");
      client.close();
      expect(reply.reason).toBe("approval_required");
      inodes.push(fs.statSync(file, { bigint: true }).ino);
    }
    // 첫 요청(이번 실행에서 처음)과 처음 보는 경로 B 에서만 썼다.
    expect(new Set(inodes).size).toBe(2);
    expect(inodes[2]).toBe(inodes[1]);
    expect(inodes[3]).toBe(inodes[1]);
    const record = JSON.parse(fs.readFileSync(file, "utf8")).agents[0];
    expect(record.allowed).toBeNull();
    expect(Date.parse(record.seen)).toBeGreaterThanOrEqual(service.startedAt);
    await vi.waitFor(() => expect(notified).toHaveBeenCalled());
  });

  it("확인되지 않은 위치는 실행 파일마다 따로 묻고, 허용한 기록의 경로를 다른 곳의 요청이 덮어쓰지 않는다", async () => {
    const { service } = start({ enabled: true, agents: [] });
    const ask = async (where: string) => {
      peerScript({
        team: "Q6L2SF6YDW",
        id: "disclaimer",
        productPath: false,
        path: where,
      });
      const client = await connect(service.socketPath);
      try {
        return (await client.send("get_status")).reason;
      } finally {
        client.close();
      }
    };
    const approved = "/Applications/Claude 2.app/Contents/Helpers/disclaimer";
    expect(await ask(approved)).toBe("approval_required");
    const [record] = service.pending();
    expect(record.key).toMatch(
      /^Q6L2SF6YDW\/disclaimer\/unrecognized-path\/[0-9a-f]{16}$/,
    );
    service.settings({ type: "allow", key: record.key });
    expect(await ask(approved)).toBeNull();
    // 같은 서명이라도 다른 곳에 복사해 띄운 것은 다시 묻는다.
    expect(await ask("/tmp/copy/disclaimer")).toBe("approval_required");
    const agents = service.settings({ type: "read" }).agents;
    expect(agents).toHaveLength(2);
    expect(agents.find((a) => a.key === record.key)).toMatchObject({
      allowed: true,
      path: approved,
    });
  });

  // 에이전트를 막거나 MCP 를 끄거나 잠그면 에이전트는 결과를 못 가져간다. 화면의 기록은 그것과 다르다 — 지우지 않는다.
  it("에이전트를 막거나 MCP 를 꺼도 화면의 기록은 남는다", async () => {
    peerScript({ team: "2DC432GLL2", id: "codex", productPath: true });
    const { service } = start({ enabled: true, agents: [] });
    const client = await connect(service.socketPath);
    try {
      await client.send("run_command", {
        hostId: "a",
        requestId: "r1",
        command: "echo 1",
      });
      const commands = () => service.jobs().map((row) => row.command);
      expect(commands()).toEqual(["echo 1"]);
      service.settings({ type: "enable", enabled: false });
      expect(commands()).toEqual(["echo 1"]);
      service.settings({ type: "enable", enabled: true });
      expect(commands()).toEqual(["echo 1"]);
      const [agent] = service.settings({ type: "read" }).agents;
      service.settings({ type: "block", key: agent.key });
      expect(commands()).toEqual(["echo 1"]);
    } finally {
      client.close();
    }
  });

  it("볼트를 잠그거나 MCP 를 끄거나 앱을 닫으면 에이전트의 연결을 모두 닫는다", async () => {
    const { service, links, setAuth } = start({ enabled: true, agents: [] });
    const connect = () => links.set("stamp-a", { id: "session-1" });
    connect();
    service.settings({ type: "read" });
    expect(links.size).toBe(1);
    setAuth({ status: "authenticated", vault: { status: "locked" } });
    service.settings({ type: "read" });
    expect(links.size).toBe(0);
    setAuth({ status: "local-only" });
    connect();
    service.settings({ type: "enable", enabled: false });
    expect(links.size).toBe(0);
    service.settings({ type: "enable", enabled: true });
    connect();
    service.close();
    await vi.waitFor(() => expect(links.size).toBe(0));
  });

  it("연결을 끊으면 실행 중인 명령만 멈추고 끝난 기록은 남긴다", async () => {
    peerScript({ team: "2DC432GLL2", id: "codex", productPath: true });
    let release!: () => void;
    let n = 0;
    const { service, links } = start(
      { enabled: true, agents: [] },
      async () => {
        if (++n === 2)
          await new Promise<void>((resolve) => (release = resolve));
        return { stdout: "ok\n", stderr: "", exitCode: 0, truncated: false };
      },
    );
    links.set("stamp-a", { id: "session-1" });
    links.set("stamp-b", { id: "session-2" });
    const client = await connect(service.socketPath);
    try {
      await client.send("run_command", {
        hostId: "a",
        requestId: "r1",
        command: "echo 1",
      });
      expect(service.jobs().map((row) => row.connected)).toEqual([true]);
      const live = client.send("run_command", {
        hostId: "a",
        requestId: "r2",
        command: "sleep 9",
      });
      await vi.waitFor(() =>
        expect(service.summary().commands).toEqual({ "stamp-a": 1 }),
      );
      const rows = service.jobs({ type: "close", id: "stamp-a" });
      expect([...links.keys()]).toEqual(["stamp-b"]);
      // 닫은 것은 답에서부터 끊긴 것으로 보인다.
      expect(rows.map((row) => [row.command, row.state, row.connected])).toEqual([
        ["echo 1", "succeeded", false],
        ["sleep 9", "cancelling", false],
      ]);
      release();
      await live;
      links.set("stamp-a", { id: "session-3" });
      expect(service.jobs().map((row) => row.connected)).toEqual([true, true]);
      const all = service.jobs({ type: "closeAll" });
      expect(links.size).toBe(0);
      expect(all.map((row) => [row.command, row.connected])).toEqual([["echo 1", false], ["sleep 9", false]]);
      // 지우기는 "종료 기록 정리" 가 한다.
      expect(service.jobs({ type: "clearFinished" })).toEqual([]);
    } finally {
      client.close();
    }
  });

  it("앱을 다시 켜기 전의 기록(로그)도 오래된 것부터 앞에 보이고, 정리하면 숨는다(로그에는 남는다)", () => {
    const { service: started, backend, links } = start({ enabled: true, agents: [] });
    service = started;
    links.set("stamp-a", { id: "session-1" });
    const entries = [
      {
        operationId: "old-2",
        tool: "snippet_save",
        agent: "codex",
        label: "deploy",
        vaultId: "personal",
        status: "closed",
        state: "succeeded",
        startedAt: 2000,
        endedAt: 2100,
        change: "update",
        changes: [{ field: "command", before: "a", after: "b" }],
      },
      {
        operationId: "old-1",
        tool: "run_command",
        agent: "claude",
        host: "stamp-a",
        hostId: "a",
        label: "host-a",
        vaultId: "personal",
        status: "running",
        state: "queued",
        command: "uptime",
        startedAt: 1000,
      },
      // 지금 그 호스트가 다른 볼트에 있다 — 지금 기록과 같이 보이지 않는다.
      {
        operationId: "moved",
        tool: "run_command",
        agent: "claude",
        host: "stamp-b",
        hostId: "b",
        label: "host-b",
        vaultId: "team-1",
        status: "closed",
        state: "succeeded",
        startedAt: 1500,
        endedAt: 1600,
      },
    ];
    Object.assign(backend, { pastOperations: () => entries });
    const rows = service.jobs({ type: "detail", id: "" });
    expect(rows.map((row) => [row.id, row.state, row.reason, row.past])).toEqual([
      // 끝을 적기 전에 앱이 꺼졌다 — 결과를 모른다.
      ["old-1", "unknown", "interrupted", true],
      ["old-2", "succeeded", undefined, true],
    ]);
    expect(rows[0]).toMatchObject({ name: "run_command", host: "stamp-a", label: "host-a", command: "uptime", done: true, connected: true });
    expect(rows[1].connected).toBe(false);
    expect(rows[0].stdout).toBeUndefined();
    expect(rows[1]).toMatchObject({
      name: "snippet_save",
      host: "",
      change: "update",
      changes: [{ field: "command", before: "a", after: "b" }],
    });
    expect(service.jobs({ type: "clearFinished" })).toEqual([]);
    // 정리한 때는 계정마다 기억한다(다시 켜도 숨는다).
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "external-mcp.json"), "utf8"));
    expect(Object.values(saved.cleared)).toEqual([expect.any(Number)]);
    // 정리한 뒤의 기록은 보인다.
    entries.push({ ...entries[1], operationId: "later", startedAt: Date.now() + 1000, status: "closed", state: "succeeded" });
    expect(service.jobs().map((row) => row.id)).toEqual(["later"]);
  });

  it("조회에도 처리 시간을 싣고, 틀린 인자는 어느 것이 왜 틀렸는지 알린다", async () => {
    peerScript({ team: "2DC432GLL2", id: "codex", productPath: true });
    const { service } = start({ enabled: true, agents: [] });
    const client = await connect(service.socketPath);
    try {
      expect(await client.send("get_status")).toMatchObject({ ready: true, durationMs: expect.any(Number) });
      const listed = await client.send("list_hosts", {});
      expect(listed).toMatchObject({ items: [], durationMs: expect.any(Number) });
      expect(listed.durationMs).toBeLessThan(1000);
      expect(await client.send("list_hosts", { query: "nas" })).toMatchObject({
        reason: "invalid_arguments",
        field: "query",
        message: expect.stringContaining("which takes search, group, tag, limit, cursor"),
      });
    } finally {
      client.close();
    }
  });

  it("DOLGATE_MCP_LOG 를 켰을 때만 단계별 시간을 남기고, 도구 이름과 숫자만 적는다", async () => {
    peerScript({ team: "2DC432GLL2", id: "codex", productPath: true });
    const printed = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const lines = () => printed.mock.calls.map((call) => call.join(" ")).filter((line) => line.startsWith("[mcp]"));
    const talk = async () => {
      const { service } = start({ enabled: true, agents: [] }, async (j: Job) =>
        j.name === "run_command"
          ? { stdout: "secret-output\n", stderr: "", exitCode: 0 }
          : { results: [{ type: "hotkey", ok: true, ms: 31, note: "secret-note" }, { type: "wait", ok: true, ms: 5 }] },
      );
      const client = await connect(service.socketPath);
      try {
        await client.send("list_hosts", { search: "secret-search" });
        await client.send("run_command", { hostId: "secret-host", requestId: randomUUID(), command: "secret-command" });
        await client.send("desktop_execute_actions", {
          sessionId: "secret",
          requestId: randomUUID(),
          actions: [{ type: "type_text", text: "secret-text" }],
        });
        await client.send("secret tool", { password: "secret-password" });
      } finally {
        client.close();
        service.close();
      }
    };
    await talk();
    expect(lines()).toEqual([]);
    vi.stubEnv("DOLGATE_MCP_LOG", "1");
    try {
      await talk();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(lines()).toEqual([
      // 연결마다 한 번, 붙은 프로그램을 확인한 시간이 첫 요청에 붙는다.
      expect.stringMatching(/^\[mcp\] list_hosts identify=\d+ms handle=\d+ms reply=\d+$/),
      expect.stringMatching(
        /^\[mcp\] run_command handle=\d+ms state=succeeded operation=\d+ms waited=0ms reply=\d+$/,
      ),
      expect.stringMatching(
        /^\[mcp\] desktop_execute_actions handle=\d+ms state=succeeded operation=\d+ms waited=0ms steps=hotkey:31,wait:5 reply=\d+$/,
      ),
      expect.stringMatching(/^\[mcp\] unknown handle=\d+ms reply=\d+$/),
    ]);
  });

  it("호스트 권한으로 받지 않은 명령은 실행하지 않았으니 활동에 출력 칸이 없다", async () => {
    peerScript({ team: "2DC432GLL2", id: "codex", productPath: true });
    const { service: started, backend } = start({ enabled: true, agents: [] });
    service = started;
    Object.assign(backend, {
      admit: () => {
        throw new Fault("host_blocked");
      },
    });
    const client = await connect(service.socketPath);
    try {
      expect(
        await client.send("run_command", { hostId: "a", requestId: "r1", command: "uptime" }),
      ).toMatchObject({ state: "failed", reason: "host_blocked" });
      const [row] = service.jobs({ type: "detail", id: "" });
      expect(row).toMatchObject({ command: "uptime", state: "failed", reason: "host_blocked" });
      expect(row.outputBytes).toBeUndefined();
    } finally {
      client.close();
    }
  });

  it("출력은 보고 있는 호스트의 것만, 화면이 아직 갖지 않은 것만 보낸다", async () => {
    peerScript({ team: "2DC432GLL2", id: "codex", productPath: true });
    const { service } = start({ enabled: true, agents: [] }, async (j) => ({
      stdout: j.args.command === "big" ? "x".repeat(10_000) : "ok\n",
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const client = await connect(service.socketPath);
    try {
      const small: string[] = [];
      for (let i = 0; i < 25; i++)
        small.push(
          String(
            (
              await client.send("run_command", {
                hostId: "b",
                requestId: "b" + i,
                command: "echo " + i,
              })
            ).operationId,
          ),
        );
      const big = String(
        (
          await client.send("run_command", {
            hostId: "a",
            requestId: "big",
            command: "big",
          })
        ).operationId,
      );
      // 다른 호스트의 요청이 앞자리를 차지해도 고른 호스트의 큰 출력이 온다.
      let rows = service.jobs({
        type: "detail",
        id: "stamp-a",
        output: [...small, big],
      });
      expect(rows.find((row) => row.id === big)?.stdout).toHaveLength(10_000);
      expect(
        rows.filter(
          (row) => row.host === "stamp-b" && row.stdout !== undefined,
        ),
      ).toEqual([]);
      // 화면이 가진 작은 출력은 다시 보내지 않는다.
      rows = service.jobs({
        type: "detail",
        id: "stamp-b",
        have: small.slice(0, 20),
      });
      expect(
        rows.filter((row) => row.stdout !== undefined).map((row) => row.id),
      ).toEqual(small.slice(20));
    } finally {
      client.close();
    }
  });

  it("등록을 바꾸면 다른 창도 다시 읽게 알린다", async () => {
    const { service } = start({ enabled: true, agents: [] });
    const notified = vi.fn();
    service.listeners.add(notified);
    service.settings({ type: "read" });
    await Promise.resolve();
    expect(notified).not.toHaveBeenCalled();
    service.settings({ type: "locate", client: "Codex / ChatGPT" });
    await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(1));
  });

  it("고른 파일이 그 에이전트의 것이 아니면 알리고, 맞는 것을 고르거나 다시 읽으면 거둔다", () => {
    const { service } = start({ enabled: true, agents: [] });
    // 이 컴퓨터에 깔린 Cursor 를 보지 않게 한다.
    const stat = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike) => {
      if (String(file).startsWith(dir)) return stat(file);
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }) as typeof fs.statSync);
    const cursor = (action: Parameters<typeof service.settings>[0]) => {
      const { installed, wrongFile } = service
        .settings(action)
        .clients.find((c) => c.name === "Cursor")!;
      return { installed, wrongFile };
    };
    const file = (name: string) => {
      const where = path.join(dir, name);
      fs.writeFileSync(where, "", { mode: 0o755 });
      return where;
    };
    const pick = (where?: string) =>
      cursor({ type: "locate", client: "Cursor", path: where });
    const none = { installed: false, wrongFile: undefined };
    const wrong = { installed: false, wrongFile: true };
    expect(cursor({ type: "read", clients: true })).toEqual(none);
    expect(pick(file("other.exe"))).toEqual(wrong);
    // 변경 알림으로 다시 그려도 남고, 다른 에이전트 줄에는 뜨지 않는다.
    expect(cursor({ type: "read" })).toEqual(wrong);
    expect(
      service.settings({ type: "read" }).clients.filter((c) => c.wrongFile),
    ).toHaveLength(1);
    expect(cursor({ type: "read", clients: true })).toEqual(none);
    // 고르지 않고 닫았으면 알릴 것이 없다.
    pick(file("other.exe"));
    expect(pick()).toEqual(none);
    expect(pick(file(onWindows ? "Cursor.exe" : "cursor"))).toEqual({
      installed: true,
      wrongFile: undefined,
    });
  });

  it.skipIf(onWindows)("Linux: 경로 키로 묻고 경로·쓰기 가능 여부를 남기며, 허용하면 버전이 바뀌어도 같은 키로 통과한다", async () => {
    onPlatform("linux");
    const versions = "/home/u/.local/share/claude/versions/";
    const claude = (version: string, writable?: boolean) =>
      peerScript({
        team: "linux",
        id: versions + "*",
        path: versions + version,
        productPath: false,
        writable,
      });
    claude("2.1.352", true);
    const { service } = start({ enabled: true, agents: [] });
    // /run/user/<uid> 가 없는 곳(이 맥)에서는 /tmp 다.
    expect(service.socketPath).toBe(mcpSocketDirectory(dir) + "/mcp.sock");
    const ask = async () => {
      const client = await connect(service.socketPath);
      try {
        return await client.send("get_status");
      } finally {
        client.close();
      }
    };
    expect(await ask()).toMatchObject({
      reason: "approval_required",
      nextStep: expect.stringContaining("Dolgate's MCP menu > Agents"),
    });
    const [record] = service.pending();
    expect(record).toMatchObject({
      key: "linux:" + versions + "*",
      path: versions + "2.1.352",
      writable: true,
      automatic: false,
      allowed: null,
    });
    service.settings({ type: "allow", key: record.key });
    claude("2.1.353");
    expect(await ask()).toMatchObject({ ready: true, reason: null });
    const agents = service.settings({ type: "read" }).agents;
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      key: "linux:" + versions + "*",
      path: versions + "2.1.353",
      allowed: true,
    });
    // 다른 사용자가 고칠 수 없게 됐으면 표시도 내린다.
    expect(agents[0].writable).toBeUndefined();
    // 연결 목록은 macOS·Windows 와 같다.
    expect(
      service
        .settings({ type: "read", clients: true })
        .clients.map((c) => c.name),
    ).toEqual([
      "Claude Desktop",
      "Claude Code",
      "Codex / ChatGPT",
      "Cursor",
      "GitHub Copilot",
      "Antigravity",
    ]);
  });

  it("Linux: 허용한 뒤에 다른 사용자도 고칠 수 있게 되면 다시 묻고, 차단은 그대로 둔다", async () => {
    asLinux();
    const seen = "2026-12-01T00:00:00.000Z";
    const agent = "/home/u/bin/agent";
    const blocked = "/home/u/bin/blocked";
    const as = (where: string, writable?: boolean) =>
      peerScript({ team: "linux", id: where, path: where, writable });
    const { service } = start({
      enabled: true,
      agents: [
        { key: "linux:" + agent, allowed: true, path: agent, seen },
        { key: "linux:" + blocked, allowed: false, path: blocked, seen },
      ],
    });
    const ask = async () => {
      const client = await connect(service.socketPath);
      try {
        return await client.send("get_status");
      } finally {
        client.close();
      }
    };
    as(agent);
    expect(await ask()).toMatchObject({ ready: true });
    // 그 사이에 폴더가 다른 사용자에게 열렸다 — 승인 창이 경고와 함께 다시 묻는다.
    as(agent, true);
    expect(await ask()).toMatchObject({ reason: "approval_required" });
    expect(service.pending()).toEqual([
      expect.objectContaining({
        key: "linux:" + agent,
        allowed: null,
        writable: true,
      }),
    ]);
    // 경고를 보고 허용했으면 같은 상태로는 다시 묻지 않는다.
    service.settings({ type: "allow", key: "linux:" + agent });
    expect(await ask()).toMatchObject({ ready: true });
    expect(await ask()).toMatchObject({ ready: true });
    as(blocked, true);
    expect(await ask()).toMatchObject({ reason: "access_denied" });
    expect(
      service
        .settings({ type: "read" })
        .agents.map((a) => [a.key, a.allowed, a.writable]),
    ).toEqual([
      ["linux:" + agent, true, true],
      ["linux:" + blocked, false, true],
    ]);
  });

  it("macOS: 서명 없는 프로그램은 경로 키로 묻고, 허용하면 Homebrew 판이 바뀌어도 통과하며, 다른 사용자도 고칠 수 있게 되면 다시 묻는다", async () => {
    const cellar = "/opt/homebrew/Cellar/node/";
    const node = (version: string, writable?: boolean) =>
      peerScript({
        team: "unsigned",
        id: cellar + "*/bin/node",
        path: cellar + version + "/bin/node",
        productPath: false,
        writable,
      });
    node("22.3.0");
    const { service } = start({ enabled: true, agents: [] });
    const ask = async () => {
      const client = await connect(service.socketPath);
      try {
        return await client.send("get_status");
      } finally {
        client.close();
      }
    };
    expect(await ask()).toMatchObject({ reason: "approval_required" });
    const [record] = service.pending();
    expect(record).toMatchObject({
      key: "unsigned:" + cellar + "*/bin/node",
      path: cellar + "22.3.0/bin/node",
      automatic: false,
      allowed: null,
    });
    expect(record.writable).toBeUndefined();
    service.settings({ type: "allow", key: record.key });
    node("22.4.0");
    expect(await ask()).toMatchObject({ ready: true, reason: null });
    // 그 사이에 다른 사용자도 고칠 수 있게 됐다 — 승인 창이 경고와 함께 다시 묻는다.
    node("22.4.0", true);
    expect(await ask()).toMatchObject({ reason: "approval_required" });
    expect(service.pending()).toEqual([
      expect.objectContaining({
        key: record.key,
        path: cellar + "22.4.0/bin/node",
        allowed: null,
        writable: true,
      }),
    ]);
  });

  // Windows 의 서명 없는 프로그램은 C:\… 경로로 온다. 그 모양도 확인한 식별로 받는다(경로가 키다).
  it("Windows 경로로 온 서명 없는 프로그램을 경로 키로 받는다", async () => {
    const where = "C:\\Users\\me\\AppData\\Roaming\\nvm\\*\\node.exe";
    peerScript({
      team: "unsigned",
      id: where,
      path: "C:\\Users\\me\\AppData\\Roaming\\nvm\\v22.11.0\\node.exe",
    });
    const { service } = start({ enabled: true, agents: [] });
    const client = await connect(service.socketPath);
    try {
      expect(await client.send("get_status")).toMatchObject({
        reason: "approval_required",
      });
    } finally {
      client.close();
    }
    expect(service.pending()).toEqual([
      expect.objectContaining({ key: "unsigned:" + where }),
    ]);
  });

  it("macOS 기록은 쓰기 가능 여부가 와도 다시 묻지 않는다", async () => {
    peerScript({ team: "Example", id: "app", writable: true });
    const { service } = start({
      enabled: true,
      agents: [
        {
          key: "Example/app",
          allowed: true,
          seen: "2026-12-01T00:00:00.000Z",
        },
      ],
    });
    const client = await connect(service.socketPath);
    try {
      expect(await client.send("get_status")).toMatchObject({ ready: true });
    } finally {
      client.close();
    }
    expect(service.pending()).toEqual([]);
  });

  it("식별 결과의 모양이 틀리면 확인하지 못한 것으로 본다", async () => {
    asLinux();
    const { service } = start({ enabled: true, agents: [] });
    for (const peer of [
      { team: "linux", id: "relative/path" },
      { team: "linux", id: "" },
      { team: "unsigned", id: "relative/path" },
      { team: "", id: "/usr/bin/x" },
    ]) {
      peerScript(peer);
      const client = await connect(service.socketPath);
      try {
        expect(await client.send("get_status")).toMatchObject({
          reason: "unverified_client",
          nextStep: expect.stringContaining("Restart the MCP client"),
        });
      } finally {
        client.close();
      }
    }
    expect(service.settings({ type: "read" }).agents).toEqual([]);
  });

  it("작업 중에 접근이 바뀌어 거절되면 상태를 다시 보라고 알린다", async () => {
    peerScript({ team: "2DC432GLL2", id: "codex", productPath: true });
    const { service, backend } = start({ enabled: true, agents: [] });
    backend.hosts = () => {
      throw new Fault("access_denied");
    };
    const client = await connect(service.socketPath);
    try {
      expect(await client.send("list_hosts", {})).toMatchObject({
        reason: "access_denied",
        nextStep: expect.stringContaining("Call get_status"),
      });
    } finally {
      client.close();
    }
  });

  it("작업 결과가 접근 거절이어도 같은 안내를 붙인다", async () => {
    peerScript({ team: "2DC432GLL2", id: "codex", productPath: true });
    const { service } = start({ enabled: true, agents: [] }, async () => {
      throw new Fault("access_denied");
    });
    const client = await connect(service.socketPath);
    try {
      expect(
        await client.send("run_command", {
          hostId: "a",
          requestId: "denied",
          command: "id",
        }),
      ).toMatchObject({
        state: "failed",
        reason: "access_denied",
        nextStep: expect.stringContaining("Call get_status"),
      });
    } finally {
      client.close();
    }
  });

  it("클라이언트 등록은 처음과 다시 읽으라고 할 때만 읽는다", () => {
    const { service } = start({ enabled: true, agents: [] });
    const claude = (state = service.settings({ type: "read" })) =>
      state.clients.find((c) => c.name === "Claude Code")!.state;
    expect(claude()).toBe("absent");
    fs.mkdirSync(path.join(dir, "claude"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "claude", ".claude.json"),
      JSON.stringify({
        mcpServers: {
          dolgate: {
            command: path.join(dir, "dolgate-mcp"),
            args: ["--socket", service.socketPath],
          },
        },
      }),
    );
    expect(claude()).toBe("absent");
    expect(claude(service.settings({ type: "read", clients: true }))).toBe(
      "registered",
    );
    expect(service.settings({ type: "read" }).issue).toBeUndefined();
  });

  it("모두 등록은 경로가 낡은 Dolgate 항목(경로 오류)도 고친다", () => {
    const { service } = start({ enabled: true, agents: [] });
    const file = path.join(dir, "claude", ".claude.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          dolgate: {
            command: path.join(dir, "old", "dolgate-mcp"),
            args: ["--socket", service.socketPath],
          },
        },
      }),
    );
    const claude = (state: ReturnType<typeof service.settings>) =>
      state.clients.find((c) => c.name === "Claude Code")!.state;
    expect(claude(service.settings({ type: "read", clients: true }))).toBe(
      "repair",
    );
    expect(claude(service.settings({ type: "register", client: "all" }))).toBe(
      "registered",
    );
    expect(
      JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.dolgate,
    ).toEqual({
      command: path.join(dir, "dolgate-mcp"),
      args: ["--socket", service.socketPath],
    });
  });

  it.skipIf(onWindows)("Linux: 소켓 자리가 지난 실행과 다르면 Dolgate 가 넣은 등록만 새 자리로 고치고 알린다", async () => {
    onPlatform("linux");
    const bin = path.join(dir, "dolgate-mcp");
    const current = mcpSocketDirectory(dir) + "/mcp.sock";
    // 지난 실행의 자리(이 맥·CI 의 /run/user 상태에 따라 /run/user 나 /tmp).
    const previous = mcpSocketPaths(dir).find((place) => place !== current)!;
    const claudeFile = path.join(dir, "claude", ".claude.json");
    const codexFile = path.join(dir, "codex", "config.toml");
    fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
    fs.mkdirSync(path.dirname(codexFile), { recursive: true });
    fs.writeFileSync(
      claudeFile,
      JSON.stringify({
        projects: { "/a": {} },
        mcpServers: {
          dolgate: { command: bin, args: ["--socket", previous] },
        },
      }),
    );
    // 사용자가 직접 넣은 항목(표시 없음)은 Dolgate 가 고치지 않는다.
    const manual = `[mcp_servers.dolgate]\ncommand = ${JSON.stringify(bin)}\nargs = ["--socket", ${JSON.stringify(previous)}]\n`;
    fs.writeFileSync(codexFile, manual);
    const { service } = start({ enabled: true, agents: [] });
    const notified = vi.fn();
    service.listeners.add(notified);
    expect(service.socketPath).toBe(current);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(JSON.parse(fs.readFileSync(claudeFile, "utf8"))).toEqual({
      projects: { "/a": {} },
      mcpServers: { dolgate: { command: bin, args: ["--socket", current] } },
    });
    expect(fs.existsSync(claudeFile + ".dolgate.bak")).toBe(true);
    expect(fs.readFileSync(codexFile, "utf8")).toBe(manual);
    expect(notified).toHaveBeenCalled();
    const rows = service.settings({ type: "read" }).clients;
    expect(rows.map((row) => [row.name, row.state])).toEqual([
      ["Claude Desktop", "absent"],
      ["Claude Code", "registered"],
      ["Codex / ChatGPT", "conflict"],
      ["Cursor", "absent"],
      ["GitHub Copilot", "absent"],
      ["Antigravity", "absent"],
    ]);
  });

  it("Linux: 요청에 적힌 부모가 식별한 부모와 다르면(클라이언트가 그 사이 끝남) 확인하지 못한 것으로 보고 기록하지 않는다", async () => {
    asLinux();
    const where = "/home/u/bin/agent";
    peerScript({ team: "linux", id: where, path: where, ppid: 4242 });
    const { service } = start({ enabled: true, agents: [] });
    const ask = async (extra: Record<string, unknown>) => {
      const client = await connect(service.socketPath, extra);
      try {
        return await client.send("get_status");
      } finally {
        client.close();
      }
    };
    // 식별은 브리지가 넘어간 subreaper 를 봤다 — 브리지는 다른 부모가 띄웠다.
    for (const extra of [{ ppid: 77 }, {}, { ppid: "4242" }])
      expect(await ask(extra)).toMatchObject({
        reason: "unverified_client",
        nextStep: expect.stringContaining("Restart the MCP client"),
      });
    expect(service.settings({ type: "read" }).agents).toEqual([]);
    expect(await ask({ ppid: 4242 })).toMatchObject({
      reason: "approval_required",
    });
    expect(service.pending()).toEqual([
      expect.objectContaining({ key: "linux:" + where }),
    ]);
  });

  it("식별 도우미가 거절한 이유를 unverified_client 안내에 붙인다(경로·여러 줄은 싣지 않는다)", async () => {
    asLinux();
    const { service } = start({ enabled: true, agents: [] });
    const ask = async () => {
      const client = await connect(service.socketPath);
      try {
        return await client.send("get_status");
      } finally {
        client.close();
      }
    };
    process.env.FAKE_MCP_FAIL =
      "bridge parent is a service manager (its client exited)";
    expect(await ask()).toMatchObject({
      reason: "unverified_client",
      nextStep: expect.stringMatching(
        /Restart the MCP client and try again\. Reason: bridge parent is a service manager \(its client exited\)\.$/,
      ),
    });
    process.env.FAKE_MCP_FAIL = "parent exe unreadable: /home/u/secret path";
    const withPath = await ask();
    expect(withPath.reason).toBe("unverified_client");
    expect(withPath.nextStep).not.toContain("Reason:");
    expect(service.settings({ type: "read" }).agents).toEqual([]);
  });

  it("요청의 부모가 다르면 그 이유(클라이언트가 끝남)를 안내에 붙인다", async () => {
    asLinux();
    peerScript({
      team: "linux",
      id: "/home/u/bin/agent",
      path: "/home/u/bin/agent",
      ppid: 4242,
    });
    const { service } = start({ enabled: true, agents: [] });
    const client = await connect(service.socketPath, { ppid: 77 });
    try {
      expect(await client.send("get_status")).toMatchObject({
        reason: "unverified_client",
        nextStep: expect.stringContaining(
          "Reason: the program that started this MCP server exited.",
        ),
      });
    } finally {
      client.close();
    }
  });

  it("부모를 알리지 않는 식별(macOS)은 요청의 ppid 를 보지 않는다", async () => {
    peerScript({ team: "2DC432GLL2", id: "codex", productPath: true });
    const { service } = start({ enabled: true, agents: [] });
    const client = await connect(service.socketPath, { ppid: 1 });
    try {
      expect(await client.send("get_status")).toMatchObject({ ready: true });
    } finally {
      client.close();
    }
  });

  it("기록이 100개로 가득 차면 가장 오래 보지 못한 승인 대기를 비우고 새 프로그램을 묻는다", async () => {
    asLinux();
    const at = (minute: number) =>
      new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();
    // 앞 50개는 허용·차단, 뒤 50개는 대기. 대기 중 app99 를 가장 오래 보지 못했다.
    const agents = Array.from({ length: 100 }, (_, i) => ({
      key: "linux:/opt/old/app" + i,
      path: "/opt/old/app" + i,
      allowed: i < 50 ? i % 2 === 0 : null,
      seen: at(100 - i),
    }));
    const { service } = start({ enabled: true, agents });
    const versions = "/home/u/.local/share/claude/versions/";
    peerScript({ team: "linux", id: versions + "*", path: versions + "2.1.9" });
    const client = await connect(service.socketPath);
    try {
      expect(await client.send("get_status")).toMatchObject({
        reason: "approval_required",
        nextStep: expect.stringContaining("waiting for the user's approval"),
      });
    } finally {
      client.close();
    }
    const keys = service.settings({ type: "read" }).agents.map((a) => a.key);
    expect(keys).toHaveLength(100);
    expect(keys).toContain("linux:" + versions + "*");
    expect(keys).not.toContain("linux:/opt/old/app99");
    expect(keys).toContain("linux:/opt/old/app0");
    expect(service.pending().map((a) => a.key)).toContain(
      "linux:" + versions + "*",
    );
  });

  it("허용·차단만으로 100개가 차 있으면 기록하지 않고 기록을 지우라고 알린다", async () => {
    asLinux();
    const agents = Array.from({ length: 100 }, (_, i) => ({
      key: "linux:/opt/old/app" + i,
      path: "/opt/old/app" + i,
      allowed: i % 2 === 0,
      seen: "2026-12-01T00:00:00.000Z",
    }));
    const { service } = start({ enabled: true, agents });
    const where = "/home/u/bin/new";
    peerScript({ team: "linux", id: where, path: where });
    const ask = async () => {
      const client = await connect(service.socketPath);
      try {
        return await client.send("get_status");
      } finally {
        client.close();
      }
    };
    expect(await ask()).toMatchObject({
      reason: "approval_required",
      nextStep: expect.stringMatching(/forget apps .* MCP menu > Agents/),
    });
    expect(service.settings({ type: "read" }).agents).toHaveLength(100);
    expect(service.pending()).toEqual([]);
    // 하나를 지우면 다음 요청부터 묻는다.
    service.settings({ type: "forget", key: "linux:/opt/old/app7" });
    expect(await ask()).toMatchObject({
      reason: "approval_required",
      nextStep: expect.stringContaining("waiting for the user's approval"),
    });
    expect(service.pending().map((a) => a.key)).toEqual(["linux:" + where]);
  });
});
