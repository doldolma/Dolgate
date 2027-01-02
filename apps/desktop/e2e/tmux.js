const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { connect } = require("./app");
const { getSessionTerminalState, mkdtemp, os, path, removeFixtureDir, startFakeSshd, trackCleanup } = require("./helpers");

/** tmux·vi·htop 이 이 컴퓨터에 있어야 돈다. GitHub 에서는 설치하고 돌린다(test.yml 의 desktop app test). */
const missingTools = ["tmux", "vi", "htop"].filter((tool) => spawnSync("which", [tool]).status !== 0);

// 복원 바이트를 화면으로 바꾸는 하네스 — 코어 쪽 tmux 시험과 같은 것을 쓴다(같은 xterm.js).
const RENDER_SCREEN = path.resolve(__dirname, "../../../services/ssh-core/internal/tmuxsession/testdata/render-screen.cjs");

/**
 * 진짜 셸과 tmux 를 주는 시험 서버. 홈과 tmux 소켓이 임시 폴더라 이 컴퓨터의 tmux 에는 닿지 않는다.
 *
 * run 은 그 서버에서 명령을 돌리고 출력을 돌려준다 — SSH 로 들어간 셸과 같은 환경이다(testfixture/real_session.go).
 */
async function startTmuxServer() {
  const root = await mkdtemp(path.join(os.tmpdir(), "dolgate-e2e-tmux-"));
  trackCleanup(() => removeFixtureDir(root));
  const sshd = await startFakeSshd({ user: "test", password: "pw", root });
  const env = { HOME: root, TMUX_TMPDIR: root, USER: "test", SHELL: "/bin/bash", PS1: "$ ", PATH: process.env.PATH, LANG: "C.UTF-8", TERM: "xterm-256color" };
  const run = (command) => {
    const result = spawnSync("/bin/bash", ["-c", command], { cwd: root, env, encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(`명령 실패(${result.status}): ${command}\n${result.stdout}\n${result.stderr}`);
    }
    return result.stdout;
  };
  trackCleanup(() => run("tmux kill-server 2>/dev/null; true"));
  return { sshd, run };
}

/** 호스트에 붙어 세션 패널의 tmux 목록을 연다. */
async function openTmuxPanel(page, label) {
  await connect(page, label, "$ ");
  await page.getByRole("button", { name: "세션 패널" }).click();
  await page.getByRole("button", { name: "tmux", exact: true }).click();
}

/** 세션의 pane 들. 창 안 차례는 tmux 가 주는 차례(왼쪽부터). */
function listPanes(server, session) {
  return server
    .run(`tmux list-panes -s -t ${session} -F '#{window_index} #{pane_id} #{pane_current_command}'`)
    .trim()
    .split("\n")
    .map((line) => /^(\d+) %(\d+) (.*)$/.exec(line))
    .map(([, window, number, command]) => ({ window: Number(window), id: `%${number}`, number, command }));
}

/** pane 의 렌더러 세션 id(tmux:<control>:<번호>). 바이트를 받은 pane 만 나타난다. */
async function paneSessionId(page, pane) {
  const handle = await page.waitForFunction(
    (number) => Object.keys(window.__dolsshE2E.getTerminalOutputs()).find((key) => key.startsWith("tmux:") && key.endsWith(`:${number}`)) ?? null,
    pane.number,
    { timeout: 30_000 },
  );
  return handle.jsonValue();
}

/** 오른쪽 공백을 지우고 끝의 빈 줄을 버린다 — capture-pane 과 xterm 덤프를 같은 잣대로 놓는다. */
function normalizeRows(rows) {
  const trimmed = rows.map((row) => row.replace(/\s+$/, ""));
  while (trimmed.length > 0 && trimmed[trimmed.length - 1] === "") {
    trimmed.pop();
  }
  return trimmed;
}

/** 앱의 pane 화면. 렌더러가 내놓은 xterm 직렬화를 같은 크기의 xterm 에 재생해 얻는다 — 사용자가 실제로 보는 것이다. */
async function appScreen(page, sessionId) {
  const state = await getSessionTerminalState(page, sessionId);
  if (typeof state?.snapshot !== "string") {
    return null;
  }
  const file = path.join(os.tmpdir(), `dolgate-e2e-snapshot-${process.pid}.bin`);
  writeFileSync(file, state.snapshot);
  const result = spawnSync(process.execPath, [RENDER_SCREEN, file, String(state.cols), String(state.rows)], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`render-screen 실패: ${result.stderr}`);
  }
  return { size: `${state.cols}x${state.rows}`, rows: normalizeRows(JSON.parse(result.stdout).rows), snapshot: state.snapshot };
}

/** tmux 가 들고 있는 그 pane 의 화면. */
function tmuxScreen(server, pane) {
  return {
    size: server.run(`tmux display -p -t ${pane.id} '#{pane_width}x#{pane_height}'`).trim(),
    rows: normalizeRows(server.run(`tmux capture-pane -p -t ${pane.id}`).split("\n")),
  };
}

module.exports = { appScreen, listPanes, missingTools, openTmuxPanel, paneSessionId, startTmuxServer, tmuxScreen };
