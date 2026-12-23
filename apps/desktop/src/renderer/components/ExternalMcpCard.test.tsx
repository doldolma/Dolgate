import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpSettings } from "../../common/external-mcp";
import { ExternalMcpCard } from "./ExternalMcpCard";
import { showMcpView } from "./mcp-state";

const api = vi.hoisted(() => ({
  settings: vi.fn(),
  jobs: vi.fn(),
  summary: vi.fn(),
  save: vi.fn(),
  subscribe: vi.fn(),
}));
vi.mock("../services/desktop/external-mcp", () => ({
  mcpSettings: api.settings,
  mcpJobApi: () => api.jobs,
  readMcpSummary: api.summary,
  saveMcpConfig: api.save,
  subscribeMcp: api.subscribe,
  answerMcpPrompt: vi.fn(),
  readMcpHostRules: async () => [],
  setMcpHostRule: vi.fn(),
  answerMcpConfirm: vi.fn(),
}));
// 렌더러가 보는 OS. 따로 정하지 않으면 macOS 다(jsdom 은 시험을 돌린 OS 를 따라가 CI 에서 달라진다).
const platform = vi.hoisted(() => ({ value: "darwin" }));
vi.mock("../store/utils/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/utils/settings")>()),
  detectRendererPlatform: () => platform.value,
}));

const seen = "2026-12-20T10:00:00.000Z";
function state(overrides: Partial<McpSettings> = {}): McpSettings {
  return {
    enabled: true,
    online: 0,
    bridge: {
      command: "/Applications/Dolgate.app/Contents/Resources/bin/dolgate-mcp",
      args: ["--socket", "/tmp/dolgate-501-abc/mcp.sock"],
    },
    clients: [],
    agents: [],
    ...overrides,
  };
}

// 에이전트 허용 카드(제목이 든 카드).
const accessCard = async () =>
  (await screen.findByRole("heading", { name: "에이전트 허용" })).closest("section")!;
// 접힌 줄(<details>)을 연다.
const openRow = (element: HTMLElement) =>
  act(() => {
    (element.closest("details") as HTMLDetailsElement).open = true;
  });

beforeEach(() => {
  platform.value = "darwin";
  showMcpView({ tab: "activity", host: "" });
  api.settings.mockReset();
  api.jobs.mockReset().mockResolvedValue([]);
  api.summary.mockReset().mockResolvedValue(null);
  api.save.mockReset();
  api.subscribe.mockReset().mockReturnValue(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("에이전트 탭", () => {
  it("허용 대기를 맨 위에 두고 서명과 실행 파일을 허용 버튼 옆에 펼쳐 보인다", async () => {
    api.settings.mockResolvedValue(
      state({
        agents: [
          {
            key: "Q6L2SF6YDW/disclaimer",
            allowed: true,
            automatic: true,
            seen,
          },
          { key: "Example/app", allowed: null, path: "/opt/example/app", seen },
          {
            key: "Q6L2SF6YDW/disclaimer/unrecognized-path",
            allowed: null,
            path: "/tmp/copy/disclaimer",
            seen,
          },
        ],
      }),
    );
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    const rows = within(await accessCard()).getAllByText(
      /^(허용 대기|자동 허용)$/,
    );
    expect(rows.map((row) => row.textContent)).toEqual([
      "허용 대기",
      "허용 대기",
      "자동 허용",
    ]);
    // 확인되지 않은 위치는 이름 옆에 적고, 내부 이름(disclaimer)을 이름으로 쓰지 않는다. 서명 칸에도
    // Dolgate 의 내부 표시(/unrecognized-path)를 붙이지 않는다.
    expect(screen.getByText("확인되지 않은 위치")).toBeInTheDocument();
    expect(screen.queryByText("disclaimer", { exact: true })).toBeNull();
    expect(screen.getAllByText("Q6L2SF6YDW/disclaimer")).toHaveLength(2);
    expect(screen.queryByText(/unrecognized-path/)).toBeNull();
    // 허용 대기는 접힌 자세히 보기 없이 바로 보인다.
    for (const text of [
      "Example/app",
      "/opt/example/app",
      "/tmp/copy/disclaimer",
    ]) {
      expect(screen.getByText(text)).toBeVisible();
      expect(screen.getByText(text).closest("details")).toBeNull();
    }
    // 에이전트 연결 탭이 허용 대기를 배지로 알린다.
    expect(
      screen.getByRole("tab", { name: /에이전트 연결\s*허용 대기 2/ }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: "허용" })[0]);
    expect(api.settings).toHaveBeenCalledWith({
      type: "allow",
      key: expect.stringMatching(
        /^(Example\/app|Q6L2SF6YDW\/disclaimer\/unrecognized-path)$/,
      ),
    });
  });

  it("연결된 에이전트는 이름 옆에 표시하고, 펼치면 쓰는 호스트를 보인다", async () => {
    api.settings.mockResolvedValue(
      state({
        agents: [
          {
            key: "2DC432GLL2/codex",
            allowed: true,
            automatic: true,
            connected: true,
            seen,
          },
          { key: "Example/app", allowed: false, seen },
        ],
      }),
    );
    api.jobs.mockResolvedValue([
      {
        id: "1",
        host: "h",
        label: "prod",
        name: "run_command",
        program: "2DC432GLL2/codex",
        state: "running",
        start: Date.now(),
        done: false,
        connected: true,
      },
    ]);
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    const access = await accessCard();
    const codex = within(access).getByText("Codex");
    expect(within(access).getByLabelText("연결됨")).toBeInTheDocument();
    openRow(codex);
    const row = codex.closest("details")!;
    expect(await within(row).findByText("prod")).toBeVisible();
    expect(within(row).getByText("사용 중")).toBeVisible();
    expect(within(access).getByText("차단됨")).toBeInTheDocument();
  });
});

describe("Linux 에이전트 탭", () => {
  const claude = {
    key: "linux:/home/u/.local/share/claude/versions/*",
    allowed: null,
    path: "/home/u/.local/share/claude/versions/2.1.353",
    seen,
  };
  it("서명을 확인할 수 없어 프로그램마다 한 번 승인한다고 알리고, 서명 칸 없이 실행 파일을 보인다", async () => {
    platform.value = "linux";
    api.settings.mockResolvedValue(state({ agents: [claude] }));
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    expect(
      await screen.findByText(
        "Linux에서는 서명을 확인할 수 없어, 프로그램마다 처음 연결할 때 한 번 승인합니다.",
      ),
    ).toBeVisible();
    const history = await accessCard();
    expect(within(history).getByText("Claude Code")).toBeInTheDocument();
    expect(within(history).queryByText("서명")).toBeNull();
    expect(within(history).queryByText(/^linux:/)).toBeNull();
    expect(within(history).getByText("실행 파일")).toBeInTheDocument();
    expect(within(history).getByText(claude.path)).toBeVisible();
  });

  it("허용 버튼 옆에 승인 창과 같은 주의를 적는다(범용 실행기, 다른 사용자가 고칠 수 있는 실행 파일)", async () => {
    platform.value = "linux";
    api.settings.mockResolvedValue(
      state({
        agents: [
          {
            key: "linux:/usr/bin/python3.12",
            allowed: null,
            path: "/usr/bin/python3.12",
            seen,
          },
          {
            key: "linux:/tmp/x/claude",
            allowed: false,
            path: "/tmp/x/claude",
            writable: true,
            seen,
          },
          {
            key: "linux:/usr/bin/node",
            allowed: true,
            path: "/usr/bin/node",
            writable: true,
            seen,
          },
          { ...claude, allowed: null },
        ],
      }),
    );
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    expect(
      await screen.findByText(
        /python3\.12은\(는\) 다른 스크립트를 실행하는 범용 실행기/,
      ),
    ).toBeVisible();
    const writable = screen.getByText(
      /다른 사용자도 이 실행 파일이나 그 폴더를 고칠 수 있습니다/,
    );
    openRow(writable);
    expect(writable).toBeVisible();
    // 이미 허용한 것에는 다시 적지 않는다.
    expect(screen.queryByText(/node은\(는\)/)).toBeNull();
    expect(screen.getAllByText(/^주의:/)).toHaveLength(2);
    // 이름 앞 아이콘: 아는 AI 프로그램(Claude Code)만 로봇, 나머지는 창 모양이다.
    const history = await accessCard();
    const icon = (name: string) =>
      within(history)
        .getByText(name)
        .parentElement!.querySelector("[data-agent-icon]")
        ?.getAttribute("data-agent-icon");
    expect(icon("Claude Code")).toBe("known");
    expect(icon("python3.12")).toBe("program");
    expect(icon("node")).toBe("program");
  });

  it("macOS 에는 그 안내가 없다", async () => {
    api.settings.mockResolvedValue(
      state({ agents: [{ key: "Example/app", allowed: null, seen }] }),
    );
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    await accessCard();
    expect(screen.queryByText(/Linux에서는/)).toBeNull();
    expect(screen.getByText("서명")).toBeInTheDocument();
  });
});

describe("켜고 끄기", () => {
  it("진행 중인 작업이 있으면 개수를 보이고 확인한 뒤에만 끈다", async () => {
    api.settings.mockResolvedValue(state());
    api.summary.mockResolvedValue({
      enabled: true,
      running: 2,
      waiting: [
        { id: "w", host: "h", label: "prod", reason: "credentials_required" },
      ],
      pending: [],
      connections: ["h"],
      commands: { h: 2 },
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<ExternalMcpCard />);
    fireEvent.click(await screen.findByRole("button", { name: "끄기" }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0][0]).toContain("3개");
    expect(api.settings).not.toHaveBeenCalledWith({
      type: "enable",
      enabled: false,
    });

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "끄기" }));
    await waitFor(() =>
      expect(api.settings).toHaveBeenCalledWith({
        type: "enable",
        enabled: false,
      }),
    );
  });

  it("작업이 없으면 묻지 않고 끈다", async () => {
    api.settings.mockResolvedValue(state());
    api.summary.mockResolvedValue({
      enabled: true,
      running: 0,
      waiting: [],
      pending: [],
      connections: [],
      commands: {},
    });
    const confirm = vi.spyOn(window, "confirm");
    render(<ExternalMcpCard />);
    fireEvent.click(await screen.findByRole("button", { name: "끄기" }));
    await waitFor(() =>
      expect(api.settings).toHaveBeenCalledWith({
        type: "enable",
        enabled: false,
      }),
    );
    expect(confirm).not.toHaveBeenCalled();
  });

  it("홈이 숨어 있는 동안에는 변경 알림을 받지 않는다", async () => {
    api.settings.mockResolvedValue(state());
    const { rerender } = render(<ExternalMcpCard active={false} />);
    await act(async () => {});
    expect(api.subscribe).not.toHaveBeenCalled();
    rerender(<ExternalMcpCard active />);
    await waitFor(() => expect(api.subscribe).toHaveBeenCalled());
  });

  it("서비스 문제는 코드 대신 번역 문구로 보인다", async () => {
    api.settings.mockResolvedValue(state({ issue: "bridge_unavailable" }));
    render(<ExternalMcpCard />);
    expect(
      await screen.findByText(
        "MCP 브리지 실행 파일을 찾을 수 없습니다. Dolgate를 다시 설치하세요.",
      ),
    ).toBeInTheDocument();
  });
});

describe("연결 설정 탭", () => {
  it("등록 상태는 에이전트 연결 카드가 처음 그려질 때와 새로고침할 때만 다시 읽는다", async () => {
    const listeners = new Set<() => void>();
    api.subscribe.mockImplementation((fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    });
    api.settings.mockResolvedValue(state());
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    await waitFor(() =>
      expect(api.settings).toHaveBeenCalledWith({
        type: "read",
        clients: true,
      }),
    );
    api.settings.mockClear();
    // 변경 알림에는 등록 상태까지 다시 읽지 않는다.
    await act(async () => {
      for (const fn of listeners) fn();
    });
    expect(api.settings).toHaveBeenCalledWith({ type: "read" });
    expect(api.settings).not.toHaveBeenCalledWith({
      type: "read",
      clients: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "새로고침" }));
    expect(api.settings).toHaveBeenCalledWith({ type: "read", clients: true });
  });

  it("등록 상태별 안내를 보인다", async () => {
    api.settings.mockResolvedValue(
      state({
        clients: [
          {
            name: "Claude Desktop",
            installed: true,
            state: "registered",
            manual: true,
          },
          {
            name: "Claude Code",
            installed: true,
            state: "conflict",
            error: "invalid_config",
          },
          { name: "Codex / ChatGPT", installed: true, state: "conflict" },
        ],
      }),
    );
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    expect(await screen.findByText("등록됨(수동)")).toBeInTheDocument();
    // 등록 실패는 충돌이 아니라 오류로, 같은 이름의 남의 항목만 충돌로 적는다.
    expect(screen.getByText("오류")).toBeInTheDocument();
    expect(screen.getByText("설정 충돌")).toBeInTheDocument();
    expect(
      screen.getByText(
        "직접 넣은 항목이라 Dolgate가 바꾸지 않습니다. 해제하려면 설정 파일에서 지우세요.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "설정 파일 형식이 올바르지 않습니다. JSON·TOML 오류를 고친 뒤 새로고침하세요.",
      ),
    ).toBeInTheDocument();
    // 수동 등록·충돌에는 Dolgate 가 누를 버튼을 주지 않는다.
    expect(screen.queryByRole("button", { name: "해제" })).toBeNull();
    expect(screen.queryByRole("button", { name: "등록" })).toBeNull();
  });

  it("경로 선택을 기다리는 동안 나간 읽기가 먼저 돌아와도 경로 선택의 결과를 보인다", async () => {
    const before = state({
      clients: [{ name: "Codex / ChatGPT", installed: false, state: "absent" }],
    });
    const after = state({
      clients: [{ name: "Codex / ChatGPT", installed: true, state: "absent" }],
    });
    let pick!: (value: McpSettings) => void;
    api.settings.mockImplementation((action: { type: string }) =>
      action.type === "locate"
        ? new Promise((resolve) => (pick = resolve))
        : Promise.resolve(before),
    );
    const listeners = new Set<() => void>();
    api.subscribe.mockImplementation((fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    });
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    fireEvent.click(await screen.findByRole("button", { name: "경로 선택" }));
    // 대화상자를 기다리는 동안 변경 알림이 와 읽기가 나가고 먼저 돌아온다(경로 선택 전 상태).
    await act(async () => {
      for (const fn of listeners) fn();
    });
    await act(async () => pick(after));
    expect(await screen.findByText("감지됨")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "경로 선택" })).toBeNull();
  });

  it("고른 파일이 그 에이전트의 것이 아니면 그 줄에 알리고, 다시 고를 수 있게 한다", async () => {
    const client = { name: "Claude Desktop", installed: false, state: "absent" } as const;
    api.settings.mockImplementation(async (action: { type: string }) =>
      state({ clients: [action.type === "locate" ? { ...client, wrongFile: true } : client] }),
    );
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    const pick = await screen.findByRole("button", { name: "경로 선택" });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(pick);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "고른 파일이 이 에이전트의 실행 파일이 아닙니다. 다시 고르거나 아래 직접 설정을 쓰세요.",
    );
    expect(screen.getByText("감지 안 됨")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "경로 선택" })).toBeInTheDocument();
  });

  it.each([
    [
      "darwin",
      "/Applications/Dol gate.app/dolgate-mcp",
      "/tmp/dolgate-501-abc/mcp.sock",
      "'/Applications/Dol gate.app/dolgate-mcp' '--socket' '/tmp/dolgate-501-abc/mcp.sock'",
    ],
    // Windows 의 cmd 는 작은따옴표를 따옴표로 보지 않는다.
    [
      "win32",
      "C:\\Users\\홍 길동\\@dolssh\\dolgate-mcp.exe",
      "\\\\.\\pipe\\dolgate-____-abc-mcp",
      '"C:\\Users\\홍 길동\\@dolssh\\dolgate-mcp.exe" --socket \\\\.\\pipe\\dolgate-____-abc-mcp',
    ],
  ])("명령줄은 그 OS 의 셸에 그대로 붙여 넣을 수 있는 따옴표로 감싼다(%s)", async (os, command, socket, line) => {
    platform.value = os;
    api.settings.mockResolvedValue(state({ bridge: { command, args: ["--socket", socket] } }));
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    fireEvent.click(await screen.findByRole("button", { name: /직접 설정/ }));
    fireEvent.click(await screen.findByRole("button", { name: "명령줄" }));
    expect(screen.getByText(/--socket/).textContent).toBe(line);
  });

  it("수동 TOML 에 Dolgate 표시를 넣고, 복사됨을 알리고, 저장은 메인의 저장 창으로 한다", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    api.settings.mockResolvedValue(state());
    api.save.mockResolvedValue({
      canceled: false,
      savedPath: "/Users/me/dolgate-mcp.toml",
    });
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    fireEvent.click(await screen.findByRole("button", { name: /직접 설정/ }));
    fireEvent.click(await screen.findByRole("button", { name: "TOML" }));
    const preview = screen.getByText(/\[mcp_servers\.dolgate\]/);
    expect(preview.textContent).toContain("# BEGIN Dolgate managed MCP");
    expect(preview.textContent).toContain("# END Dolgate managed MCP");
    expect(preview.className).toContain("select-text");

    fireEvent.click(screen.getByRole("button", { name: "복사" }));
    expect(
      await screen.findByRole("button", { name: "복사됨" }),
    ).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(preview.textContent);

    fireEvent.click(screen.getByRole("button", { name: "파일로 저장" }));
    expect(api.save).toHaveBeenCalledWith("TOML");
    expect(
      await screen.findByText("저장했습니다: /Users/me/dolgate-mcp.toml"),
    ).toBeInTheDocument();
    // data: 주소로 내려받지 않는다.
    expect(document.querySelector('a[href^="data:"]')).toBeNull();
  });

  it("Linux 에서는 Claude Desktop·ChatGPT 를 말하지 않고, 등록은 같은 클라이언트 이름으로 한다", async () => {
    platform.value = "linux";
    api.settings.mockResolvedValue(
      state({
        clients: [
          { name: "Claude Code", installed: true, state: "absent" },
          { name: "Codex / ChatGPT", installed: true, state: "absent" },
        ],
      }),
    );
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    expect(await screen.findByText("Codex", { exact: true })).toBeVisible();
    expect(screen.getByText("등록 후 새 대화를 시작하세요.")).toBeVisible();
    expect(screen.queryByText(/Claude Desktop/)).toBeNull();
    expect(screen.queryByText(/ChatGPT/)).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "등록" })[1]);
    expect(api.settings).toHaveBeenCalledWith({
      type: "register",
      client: "Codex / ChatGPT",
    });
  });

  it("macOS 에서는 Codex / ChatGPT 를 그대로 말한다", async () => {
    api.settings.mockResolvedValue(
      state({
        clients: [
          { name: "Codex / ChatGPT", installed: true, state: "absent" },
        ],
      }),
    );
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    expect(await screen.findByText("Codex / ChatGPT")).toBeVisible();
    expect(screen.getByText("등록 후 새 대화를 시작하세요.")).toBeVisible();
  });
});

describe("탭", () => {
  it("에이전트 연결 탭에 등록과 에이전트 허용을 나란히 두고, 탭을 눌러 호스트 권한·활동으로 바꾼다", async () => {
    api.settings.mockResolvedValue(state());
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard vaults={[{ id: "personal", name: "개인", groups: [], hosts: [] }]} />);
    expect(await screen.findByRole("heading", { name: "에이전트 연결" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "에이전트 허용" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "에이전트 연결" })).toHaveAttribute("aria-selected", "true");

    fireEvent.click(screen.getByRole("tab", { name: "호스트 권한" }));
    expect(await screen.findByRole("heading", { name: "호스트 권한" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "에이전트 허용" })).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "활동" }));
    expect(await screen.findByRole("heading", { name: "활동" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "호스트 권한" })).toBeNull();
  });

  it("에이전트 연결·에이전트 허용 제목 옆의 ⓘ 가 무엇을 하는 칸인지 알려 준다", async () => {
    api.settings.mockResolvedValue(state());
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard vaults={[{ id: "personal", name: "개인", groups: [], hosts: [] }]} />);
    fireEvent.click(await screen.findByRole("button", { name: "에이전트 연결 설명" }));
    const setup = screen.getByRole("tooltip");
    expect(setup).toHaveTextContent("설정 파일에 Dolgate MCP를 등록합니다");
    expect(setup).toHaveTextContent("새 대화를 시작하면");
    expect(setup).toHaveTextContent("아래 직접 설정을 복사해 넣습니다");
    fireEvent.click(screen.getByRole("button", { name: "에이전트 연결 설명" }));

    fireEvent.click(screen.getByRole("button", { name: "에이전트 허용 설명" }));
    const access = screen.getByRole("tooltip");
    expect(access).toHaveTextContent("연결한 에이전트와 허용 상태");
    expect(access).toHaveTextContent("처음 연결한 에이전트는 허용해야 씁니다");
    expect(access).toHaveTextContent("호스트 권한 안에서만 씁니다");
  });

  it("연결 확인을 기다리는 것은 호스트 권한 탭에 배지로 알린다", async () => {
    api.settings.mockResolvedValue(state());
    api.summary.mockResolvedValue({
      enabled: true,
      running: 0,
      waiting: [],
      pending: [],
      agents: 0,
      connections: [],
      commands: {},
      confirming: [
        { id: "c1", hostId: "h", host: "prod", program: "claude", since: seen },
      ],
    });
    showMcpView({ tab: "setup" });
    render(<ExternalMcpCard />);
    expect(
      await screen.findByRole("tab", { name: /호스트 권한\s*확인 대기 1/ }),
    ).toBeInTheDocument();
  });
});

