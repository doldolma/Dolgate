import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { McpRow } from "../../common/external-mcp";
import { McpTabs } from "./McpTabs";
import { showMcpView } from "./mcp-state";

const jobs = vi.hoisted(() => vi.fn());
const summary = vi.hoisted(() => vi.fn());
const changes = vi.hoisted(() => ({ listeners: new Set<() => void>() }));
vi.mock("../services/desktop/external-mcp", () => ({
  subscribeMcp: (fn: () => void) => {
    changes.listeners.add(fn);
    return () => changes.listeners.delete(fn);
  },
  mcpJobApi: () => jobs,
  readMcpSummary: summary,
}));

// 끝난 작업은 한 줄로 접혀 있다. 그 줄을 눌러 펼친다.
const expand = async (text: RegExp) =>
  fireEvent.click(
    await screen.findByRole("button", { name: text, expanded: false }),
  );

const notify = async () => {
  await act(async () => {
    for (const fn of changes.listeners) fn();
  });
};

function row(overrides: Partial<McpRow>): McpRow {
  return {
    id: "1",
    host: "h",
    label: "prod",
    name: "run_command",
    program: "team/codex",
    start: Date.now(),
    state: "running",
    done: false,
    connected: false,
    ...overrides,
  };
}

beforeEach(() => {
  showMcpView({ tab: "activity", host: "" });
  jobs.mockReset();
  summary.mockReset().mockResolvedValue(null);
  changes.listeners.clear();
});

it("groups commands and transfers by host and cancels only the selected operation", async () => {
  jobs.mockResolvedValue([
    row({ id: "1", command: "first", done: true, state: "succeeded" }),
    row({ id: "2", command: "second" }),
    row({ id: "3", name: "upload_file" }),
  ]);
  render(<McpTabs />);
  fireEvent.click(await screen.findByRole("button", { name: /^prod/ }));
  expect(await screen.findByText("$ first")).toBeTruthy();
  expect(screen.getByText("$ second")).toBeTruthy();
  expect(screen.getByText("업로드")).toBeTruthy();
  fireEvent.click(screen.getAllByRole("button", { name: "중지" })[1]);
  await waitFor(() =>
    expect(jobs).toHaveBeenCalledWith({ type: "stop", id: "2" }),
  );
});

// 원격 화면 조작은 무엇을 했는지 한 줄로 보인다. 친 글자는 몇 자인지만 있다.
it("sums up what an agent did on a remote screen", async () => {
  jobs.mockResolvedValue([
    row({
      name: "desktop_execute_actions",
      done: true,
      state: "succeeded",
      steps: [
        { type: "hotkey", keys: "WIN+R" },
        { type: "wait_for_screen_change" },
        { type: "type_text", chars: 7 },
        { type: "key_press", keys: "ENTER" },
        { type: "key_down", keys: "CTRL" },
        { type: "click" },
      ],
    }),
  ]);
  render(<McpTabs />);
  const steps = "WIN+R · 변경 대기 · 글자 7자 · ENTER · CTRL 누름 · 클릭";
  await expand(new RegExp("화면 조작 · " + steps.replace(/\+/g, "\\+")));
  expect(screen.getByText(steps)).toBeInTheDocument();
});

// 사람의 입력은 Dolgate 창(연결 탭·요청 창)이 받는다. 활동 화면은 무엇을 기다리는지만 보여 주고 입력칸을 두지 않는다.
it("shows what an operation waits for without asking for input here", async () => {
  jobs.mockResolvedValue([
    row({
      id: "file",
      host: "one",
      label: "server",
      name: "list_files",
      state: "waiting_auth",
      reason: "keyboard_interactive",
    }),
  ]);
  render(<McpTabs />);
  expect(await screen.findByText("인증 코드(OTP) 필요")).toBeInTheDocument();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(document.querySelector("input[type=password]")).toBeNull();
});

it("shows stdout, stderr and the exit code apart and keeps an opened output open across updates", async () => {
  const small = row({
    id: "small",
    command: "uname",
    done: true,
    state: "succeeded",
    exitCode: 0,
    outputBytes: 6,
    stdout: "Linux\n",
    stderr: "",
  });
  const big = row({
    id: "big",
    command: "cat big.log",
    done: true,
    state: "failed",
    reason: "nonzero_exit",
    exitCode: 2,
    outputBytes: 70000,
    truncated: true,
  });
  jobs.mockImplementation(async (action) =>
    action?.output?.includes("big")
      ? [small, { ...big, stdout: "head…tail", stderr: "boom" }]
      : [small, big],
  );
  render(<McpTabs />);
  await expand(/\$ uname/);
  await expand(/\$ cat big\.log/);
  // 작은 출력은 처음부터 펼친다.
  expect(await screen.findByText("Linux")).toBeInTheDocument();
  expect(screen.getByText("종료 코드 0")).toBeInTheDocument();
  expect(screen.getByText("종료 코드 2")).toBeInTheDocument();
  expect(screen.getByText("0이 아닌 종료 코드")).toBeInTheDocument();
  expect(screen.queryByText("head…tail")).toBeNull();

  const toggle = screen
    .getAllByRole("button", { expanded: false })
    .find((button) => button.textContent?.includes("결과"))!;
  fireEvent.click(toggle);
  expect(await screen.findByText("head…tail")).toBeInTheDocument();
  expect(screen.getByText("boom")).toBeInTheDocument();
  expect(
    screen.getByText("출력이 길어 앞뒤 일부만 남겼습니다."),
  ).toBeInTheDocument();
  expect(jobs).toHaveBeenCalledWith({
    type: "detail",
    id: "",
    output: ["big"],
    have: ["small"],
  });

  // 갱신이 와도(이미 받은 출력은 다시 묻지 않는다) 펼친 채로 남는다.
  jobs.mockClear();
  await notify();
  expect(jobs).toHaveBeenCalledWith({
    type: "detail",
    id: "",
    output: [],
    have: ["small", "big"],
  });
  expect(screen.getByText("head…tail")).toBeInTheDocument();
  expect(screen.getByText("head…tail").className).toContain("select-text");
});

it("keeps outputs after a control response and reports a failed control instead of throwing", async () => {
  const done = row({
    id: "done",
    command: "uptime",
    done: true,
    state: "succeeded",
    exitCode: 0,
    outputBytes: 3,
    stdout: "up\n",
  });
  const live = row({ id: "live", command: "sleep 9" });
  jobs.mockImplementation(async (action) => {
    if (action?.type === "stop") throw new Error("gone");
    return action?.type === "detail"
      ? [done, live]
      : [{ ...done, stdout: undefined }, live];
  });
  render(<McpTabs />);
  await expand(/\$ uptime/);
  expect(await screen.findByText("up")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "중지" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "요청을 처리하지 못했습니다. 다시 시도하세요.",
  );
  expect(screen.getByText("up")).toBeInTheDocument();
});

it("asks before disconnecting with the counts main reports, counting connected hosts only", async () => {
  jobs.mockResolvedValue([
    row({ id: "a", host: "h1", label: "web", connected: true }),
    row({ id: "b", host: "h2", label: "db", done: true, state: "succeeded" }),
  ]);
  summary.mockResolvedValue({
    enabled: true,
    running: 3,
    waiting: [],
    pending: [],
    connections: ["h1", "h3"],
    commands: { h1: 1, h3: 2 },
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<McpTabs />);
  fireEvent.click(await screen.findByRole("button", { name: "연결 모두 종료" }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(confirm.mock.calls[0][0]).toBe(
    "MCP 연결 2개를 모두 닫고 실행 중인 명령 3개를 중지할까요?",
  );
  expect(jobs).not.toHaveBeenCalledWith({ type: "closeAll" });

  fireEvent.click(screen.getByRole("button", { name: /^web · / }));
  const disconnect = await screen.findByRole("button", {
    name: "web 연결 종료",
  });
  // 가로를 다 채우지 않는다.
  expect(disconnect.parentElement?.className).toContain("flex");
  confirm.mockReturnValue(true);
  fireEvent.click(disconnect);
  await waitFor(() =>
    expect(jobs).toHaveBeenCalledWith({ type: "close", id: "h1" }),
  );
  expect(confirm.mock.calls[1][0]).toBe(
    "web 연결을 닫고 실행 중인 명령 1개를 중지할까요?",
  );
  // 끊어도 끝난 기록은 남으므로 보던 호스트에 그대로 있다.
  expect(screen.getByRole("button", { name: /^web · / })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // 열린 연결도 실행 중인 명령도 없으면 끊을 것이 없다.
  fireEvent.click(screen.getByRole("button", { name: /^db/ }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: /web 연결 종료/ })).toBeNull(),
  );
  confirm.mockRestore();
});

it("호스트 연결 상태를 기호가 아니라 말로 읽히고, 고른 거르기를 알린다", async () => {
  jobs.mockResolvedValue([
    row({ id: "a", host: "h1", label: "web", connected: true }),
    row({ id: "b", host: "h2", label: "db", done: true, state: "succeeded" }),
  ]);
  render(<McpTabs />);
  const web = await screen.findByRole("button", { name: /^web · 연결됨/ });
  expect(
    screen.getByRole("button", { name: /^db · 연결 안 됨/ }),
  ).toBeInTheDocument();
  expect(web.querySelector('[aria-hidden="true"]')?.textContent).toBe("●");
  const all = screen.getByRole("button", { name: "전체 2" });
  expect(all).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(web);
  expect(all).toHaveAttribute("aria-pressed", "false");
  expect(web).toHaveAttribute("aria-pressed", "true");
});

it("상태와 같은 말인 이유는 다시 적지 않는다", async () => {
  jobs.mockResolvedValue([
    row({
      id: "c",
      command: "sleep 9",
      done: true,
      state: "cancelled",
      reason: "cancelled",
    }),
    row({
      id: "u",
      command: "x",
      done: true,
      state: "unknown",
      reason: "unknown",
    }),
    row({
      id: "t",
      command: "y",
      done: true,
      state: "failed",
      reason: "timeout",
    }),
  ]);
  render(<McpTabs />);
  await expand(/\$ sleep 9/);
  await expand(/\$ x/);
  await expand(/\$ y/);
  expect(await screen.findAllByText("취소됨")).toHaveLength(1);
  expect(screen.getByText("결과 미확인")).toBeInTheDocument();
  expect(screen.queryByText("결과를 확인할 수 없음")).toBeNull();
  expect(screen.getByText("시간 초과")).toBeInTheDocument();
});

it("호스트로 걸러 보면 그 호스트에서 펼친 큰 출력만 묻는다(다른 호스트가 자리를 차지하지 않는다)", async () => {
  const others = Array.from({ length: 25 }, (_, i) =>
    row({
      id: "b" + i,
      host: "hb",
      label: "db",
      command: "echo " + i,
      done: true,
      state: "succeeded",
      outputBytes: 3,
    }),
  );
  const big = row({
    id: "big",
    host: "ha",
    label: "web",
    command: "cat log",
    done: true,
    state: "succeeded",
    outputBytes: 10_000,
  });
  jobs.mockImplementation(async (action) =>
    action?.output?.includes("big")
      ? [...others, { ...big, stdout: "LOG", stderr: "" }]
      : [...others, big],
  );
  showMcpView({ host: "ha" });
  render(<McpTabs />);
  await expand(/\$ cat log/);
  fireEvent.click(
    await screen.findByRole("button", { name: /결과/, expanded: false }),
  );
  expect(await screen.findByText("LOG")).toBeInTheDocument();
  expect(jobs).toHaveBeenLastCalledWith({
    type: "detail",
    id: "ha",
    output: ["big"],
    have: [],
  });
});

it("shows transfer progress with a percentage and the agent of each operation", async () => {
  jobs.mockResolvedValue([
    row({
      id: "u",
      name: "upload_file",
      bytes: 512,
      total: 2048,
      remotePath: "/srv/a.bin",
    }),
    row({
      id: "c",
      program: "Q6L2SF6YDW/com.anthropic.claude-code",
      command: "ls",
    }),
  ]);
  render(<McpTabs />);
  const bar = await screen.findByRole("progressbar", { name: "전송 진행률" });
  expect(bar.getAttribute("aria-valuenow")).toBe("25");
  expect(screen.getByText("25%")).toBeInTheDocument();
  expect(screen.getByText("/srv/a.bin").className).toContain("select-text");
  expect(screen.getByText("codex")).toBeInTheDocument();
  expect(screen.getByText("Claude Code")).toBeInTheDocument();
});

// 접은 줄의 에이전트 칸은 좁다. 배지를 두면 칸 끝에서 잘려, 주의 아이콘으로 표시하고 글자는 툴팁과 펼친 화면에 둔다.
it("확인되지 않은 위치는 접은 줄에서 잘리지 않게 아이콘으로 보이고, 펼치면 글자로 보인다", async () => {
  jobs.mockResolvedValue([
    row({
      id: "c",
      program: "win:OpenAI OpCo, LLC/codex/unrecognized-path/0f50a18a0f1070de",
      command: "uptime",
      done: true,
      state: "succeeded",
    }),
    row({
      id: "k",
      program: "win:OpenAI OpCo, LLC/codex",
      command: "date",
      done: true,
      state: "succeeded",
    }),
  ]);
  render(<McpTabs />);
  const line = await screen.findByRole("button", { name: /uptime.*Codex.*확인되지 않은 위치/ });
  expect(within(line).getByTitle("확인되지 않은 위치")).toBeInTheDocument();
  // 글자는 스크린 리더에만 읽힌다.
  expect(within(line).getByText("확인되지 않은 위치").className).toBe("sr-only");
  expect(within(line).getByText("Codex").className).toContain("truncate");
  fireEvent.click(line);
  const shown = screen
    .getAllByText("확인되지 않은 위치")
    .filter((element) => element.className !== "sr-only");
  expect(shown).toHaveLength(1);
  // 확인된 에이전트는 펼쳐도 다시 적지 않는다.
  await expand(/date/);
  expect(screen.getAllByText("Codex")).toHaveLength(3);
});

// 접은 줄만 칸에 맞추면 펼쳐 둔 줄의 에이전트와 시간이 이름 뒤에 붙어 왼쪽에 몰린다.
it("실패한 줄과 진행 중인 줄도 완료된 줄과 같은 칸을 쓴다(에이전트와 시간은 오른쪽 두 칸)", async () => {
  const start = new Date(2026, 11, 24, 0, 12).getTime();
  jobs.mockResolvedValue([
    row({ id: "ok", name: "delete_group", start, done: true, state: "succeeded" }),
    row({
      id: "bad",
      name: "snippet_save",
      start,
      done: true,
      state: "failed",
      reason: "invalid_arguments",
      message: "snippet.command must not be empty.",
    }),
    row({ id: "live", command: "sleep 60", start }),
  ]);
  render(<McpTabs />);
  await screen.findByText("snippet.command must not be empty.");
  // 이름이 칸보다 길면 잘리므로 전체 이름을 툴팁으로 둔다.
  const lines = screen.getAllByTitle("prod").map((name) => name.parentElement!);
  expect(lines.map((line) => line.children[0].textContent)).toEqual([
    "실행 중",
    "실패",
    "완료",
  ]);
  const columns = (line: Element) =>
    [...line.classList].filter((name) => name.startsWith("grid-cols-"));
  expect(columns(lines[0])).toHaveLength(1);
  for (const line of lines) {
    expect(columns(line)).toEqual(columns(lines[0]));
    expect(line.children).toHaveLength(5);
    expect(line.children[3].textContent).toBe("codex");
    expect(line.children[4].textContent).toContain("12:12");
  }
  // 이유와 중지 단추는 가운데(작업) 칸에 있다.
  expect(
    within(lines[1].children[2] as HTMLElement).getByText("잘못된 요청"),
  ).toBeInTheDocument();
  expect(
    within(lines[0].children[2] as HTMLElement).getByRole("button", {
      name: "중지",
    }),
  ).toBeInTheDocument();
});

// 작업 이름까지 고정폭이면 Windows 에서 한글이 거친 글꼴로 나온다.
it("접은 줄에서 명령과 경로만 고정폭 글꼴로 쓴다", async () => {
  const done = { done: true, state: "succeeded" };
  jobs.mockResolvedValue([
    row({ ...done, id: "c", command: "false", state: "failed", exitCode: 1 }),
    row({
      ...done,
      id: "d",
      name: "download_file",
      remotePath: "/srv/a.bin",
      total: 2048,
    }),
    row({ ...done, id: "s", name: "save_host", change: "create" }),
    row({ ...done, id: "p", name: "port_forward_start", subject: "db" }),
  ]);
  render(<McpTabs />);
  expect(await screen.findByText("$ false")).toHaveClass("font-mono");
  expect(screen.getByText("/srv/a.bin")).toHaveClass("font-mono");
  for (const [line, text] of [
    [/^실패/, "$ false · 종료 코드 1"],
    [/다운로드/, "/srv/a.bin 다운로드 · 2.0 KB"],
    [/호스트 저장/, "호스트 저장 · 새로 만듦"],
    [/포트포워딩/, "db 포트포워딩 시작"],
  ] as const) {
    const what = screen.getByRole("button", { name: line }).children[2];
    expect(what.textContent).toBe(text);
    expect(what).not.toHaveClass("font-mono");
  }
});

// 시계는 멈춰 두고 손으로만 흘린다. 저절로 흐르게 두면 느린 컴퓨터(CI)에서는 1초 타이머가 걸리기 전에 3초를 흘려보낸다.
it("updates the duration of a running operation every second", async () => {
  vi.useFakeTimers();
  try {
    jobs.mockResolvedValue([
      row({ id: "r", command: "sleep 60", start: Date.now() }),
    ]);
    render(<McpTabs />);
    // 목록이 오고 타이머가 걸릴 때까지.
    await act(async () => {});
    expect(screen.getByText("0.0초")).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText("3.0초")).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it("opens on the host a notification pointed at even before the list arrives", async () => {
  let resolve!: (rows: McpRow[]) => void;
  jobs.mockReturnValue(new Promise((done) => (resolve = done)));
  showMcpView({ host: "h2" });
  render(<McpTabs />);
  await act(async () => {
    resolve([
      row({ id: "a", host: "h1", label: "web", command: "a" }),
      row({
        id: "b",
        host: "h2",
        label: "db",
        command: "b",
        state: "waiting_auth",
      }),
    ]);
  });
  expect(await screen.findByText("$ b")).toBeInTheDocument();
  expect(screen.queryByText("$ a")).toBeNull();
});

// 앱의 저장 데이터를 다룬 작업(포트포워딩 규칙·스니펫 등)은 연결이 아니다 — 호스트 칩을 만들지 않고 전체에서 이름과 무엇을
// 했는지로 보인다.
it("shows saved-data operations in the full list without a host chip", async () => {
  jobs.mockResolvedValue([
    row({ id: "a", host: "h1", label: "web", connected: true }),
    row({
      id: "b",
      host: "",
      label: "web",
      name: "port_forward_start",
      subject: "db tunnel",
      done: true,
      state: "succeeded",
    }),
    row({
      id: "c",
      host: "",
      label: "deploy",
      name: "snippet_save",
      done: true,
      state: "succeeded",
    }),
  ]);
  render(<McpTabs />);
  expect(await screen.findByRole("button", { name: "전체 3" })).toBeInTheDocument();
  // 호스트 칩은 연결(h1) 하나뿐이다.
  expect(screen.getAllByRole("button", { name: /· 연결/ })).toHaveLength(1);
  expect(screen.getByText("db tunnel 포트포워딩 시작")).toBeInTheDocument();
  expect(screen.getByText("스니펫 저장")).toBeInTheDocument();
});

it("저장 데이터 작업은 새로 만들었는지 고쳤는지 보이고, 펼치면 바꾼 칸을 전·후로 보인다(비밀값은 값 없이)", async () => {
  jobs.mockResolvedValue([
    row({
      id: "c",
      host: "",
      label: "deploy",
      name: "snippet_save",
      done: true,
      state: "succeeded",
      change: "update",
      changes: [{ field: "command", before: "make deploy", after: "make all" }],
    }),
    row({
      id: "d",
      host: "",
      label: "db",
      name: "save_host",
      done: true,
      state: "succeeded",
      change: "create",
      changes: [
        { field: "hostname", after: "db.internal" },
        { field: "password", secret: true },
      ],
    }),
    row({
      id: "e",
      host: "",
      label: "old",
      name: "snippet_delete",
      done: true,
      state: "succeeded",
      change: "delete",
      changes: [{ field: "command", before: "uptime" }],
    }),
  ]);
  render(<McpTabs />);
  expect(await screen.findByText("스니펫 저장 · 고침")).toBeInTheDocument();
  expect(screen.getByText("호스트 저장 · 새로 만듦")).toBeInTheDocument();
  // 지우기는 작업 이름이 이미 말한다.
  expect(screen.getByText("스니펫 삭제")).toBeInTheDocument();

  await expand(/스니펫 저장 · 고침/);
  expect(screen.getByText("명령")).toBeInTheDocument();
  expect(screen.getByText("make deploy → make all")).toBeInTheDocument();
  await expand(/호스트 저장 · 새로 만듦/);
  expect(screen.getByText("호스트 이름")).toBeInTheDocument();
  expect(screen.getByText("db.internal")).toBeInTheDocument();
  expect(screen.getByText("비밀번호")).toBeInTheDocument();
  expect(screen.getByText("넣음")).toBeInTheDocument();
  await expand(/스니펫 삭제/);
  expect(screen.getByText("uptime")).toBeInTheDocument();
});

it("앱이 꺼져 끝을 모르는 지난 기록은 이유를 보이고 걸린 시간은 적지 않는다", async () => {
  jobs.mockResolvedValue([
    row({
      id: "p",
      command: "uptime",
      done: true,
      state: "unknown",
      reason: "interrupted",
      start: Date.now() - 60_000,
      end: Date.now() - 60_000,
      past: true,
    }),
  ]);
  render(<McpTabs />);
  await expand(/\$ uptime/);
  expect(screen.getByText("앱이 꺼져 끊김")).toBeInTheDocument();
  expect(screen.queryByText(/초$/)).toBeNull();
  // 지난 기록에는 출력이 없다 — 출력 단추를 두지 않는다.
  expect(screen.queryByRole("button", { name: /출력/ })).toBeNull();
});
