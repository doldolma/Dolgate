const { test, expect } = require("@playwright/test");
const { addHost, startApp } = require("./app");
const { drainCleanups } = require("./helpers");
const { appScreen, listPanes, missingTools, openTmuxPanel, paneSessionId, startTmuxServer, tmuxScreen } = require("./tmux");

/**
 * 진짜 tmux 에 붙어, 앱이 그린 화면이 tmux 가 들고 있는 화면과 같은지 본다.
 *
 * 코어 쪽 시험(services/ssh-core/internal/tmuxsession)은 우리가 만든 복원 바이트가 맞는지까지만 본다. 실기기에서 깨진 것은 그
 * 다음이었다 — 그 바이트를 받는 xterm 의 칸 수가 tmux 와 어긋나 줄이 감기고 밀렸다. 그것은 앱을 띄워야만 잡힌다.
 */
test.describe("tmux", () => {
  test.skip(missingTools.length > 0, `이 컴퓨터에 없는 것: ${missingTools.join(", ")}`);
  test.afterEach(drainCleanups);

  /** 서버에 세션을 만들어 두고(setup) 앱을 켜 세션 패널의 tmux 목록까지 연다. */
  async function openApp(setup = []) {
    const server = await startTmuxServer();
    server.run(setup.join(" && ") || "true");
    const { app, page } = await startApp();
    // 나눈 pane 이 둘 다 넉넉히 넓도록 창을 키운다.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1600, 1000));
    await addHost(page, { label: "tmux 서버", port: server.sshd.port }, { password: "pw" });
    await openTmuxPanel(page, "tmux 서버");
    return { server, page };
  }

  const windowTab = (page, name) => page.getByRole("tab", { name: new RegExp(`^${name}`) });

  async function switchTo(tab) {
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
  }

  /**
   * pane 의 화면이 tmux 와 같아지는가. marker 가 화면에 있어야 한다 — 둘 다 비어서 같은 것은 통과가 아니다.
   *
   * 한 번에 견주지 않고 같아질 때까지 다시 본다. 크기를 알리면 원격 앱이 화면을 다시 그리는데, 그 재그리기가 두 화면을 읽는
   * 사이에 끼면 서로 다른 순간을 본 것일 뿐이다. 끝내 같아지지 않으면 그것이 사용자가 보는 깨진 화면이다.
   */
  async function expectSameScreen({ page, server }, pane, marker) {
    const sessionId = await paneSessionId(page, pane);
    let shown;
    await expect(async () => {
      shown = await appScreen(page, sessionId);
      const { size, rows } = tmuxScreen(server, pane);
      expect(rows.join("\n")).toContain(marker);
      expect({ size: shown?.size, rows: shown?.rows }).toEqual({ size, rows });
    }).toPass({ timeout: 30_000, intervals: [500] });
    return shown;
  }

  /**
   * 셸 pane 은 화면 전체를 견주지 않는다. 크기를 알리면 bash 가 프롬프트를 다시 그리는데, capture-pane 에는 스크롤백이 없고 xterm
   * 에는 있어 내용이 같아도 한 줄 밀려 보인다. 대신 칸 수가 tmux 와 같은지, 내용이 왔는지, 다시 붙으며 셸에 무언가 친 흔적이
   * 없는지를 본다.
   */
  async function expectShellRestored({ page, server }, pane, marker) {
    const sessionId = await paneSessionId(page, pane);
    await expect.poll(() => page.evaluate((id) => window.__dolsshE2E.getTerminalOutputs()[id], sessionId), { timeout: 30_000 }).toContain(marker);
    await expect(async () => {
      expect((await appScreen(page, sessionId))?.size).toBe(tmuxScreen(server, pane).size);
    }).toPass({ timeout: 10_000 });
    const screen = (await appScreen(page, sessionId)).rows.join("\n");
    for (const trace of ["eval ", "show-buffer", "delete-buffer", "dolgate-init", "load-buffer"]) {
      expect(screen).not.toContain(trace);
    }
  }

  test("세션을 만들고, 이름을 바꾸고, 이미 있는 이름이면 알린다", async () => {
    const { server, page } = await openApp(["tmux new-session -d -s taken"]);
    const sessions = () => server.run("tmux list-sessions -F '#{session_name}'").trim().split("\n").sort();
    const name = page.getByRole("textbox", { name: "새 세션 이름" });
    const tab = (session) => page.getByRole("button", { name: `tmux 서버-${session}`, exact: true });

    await name.fill("work");
    await name.press("Enter");
    await expect.poll(sessions).toEqual(["taken", "work"]);
    await expect(tab("work")).toBeVisible();

    // Ctrl-B $ 는 tmux 의 세션 이름 바꾸기다.
    await page.keyboard.press("Control+b");
    await page.keyboard.press("$");
    const rename = page.getByRole("textbox", { name: "세션 이름" });
    await rename.fill("build");
    await rename.press("Enter");
    await expect.poll(sessions).toEqual(["build", "taken"]);
    await expect(tab("build")).toBeVisible();

    await page.getByRole("button", { name: "tmux", exact: true }).click();
    await name.fill("taken");
    await name.press("Enter");
    await expect(page.getByRole("alert").getByText("같은 이름의 tmux 세션이 이미 있습니다: taken")).toBeVisible();
    expect(sessions()).toEqual(["build", "taken"]);
  });

  /**
   * 대체 화면에 들어가 표식을 그리는 앱(htop·vi 대신). 폭을 꽉 채우는 `=` 줄이 핵심이다 — xterm 이 한 칸이라도 좁으면 그 줄이
   * 감기거나 잘린다. 맨 아랫줄에는 표식을 두지 않는다. 붙은 직후 pane 이 커질 때 tmux 는 새 높이로 그린 출력을 높이보다 먼저
   * 보낼 수 있어, 그 줄의 자리는 정해지지 않는다.
   */
  const fullScreenApp = [
    "draw() {",
    "  local cols=$(tput cols) rows=$(tput lines)",
    "  printf '\\033[?1049h\\033[?1000h\\033[?1006h\\033[2J\\033[H'",
    "  printf '\\033[2;3HE2E-ROW2\\033[4;5HE2E-ROW4\\033[6;1HE2E-ROW6'",
    "  printf '\\033[10;1H'; printf '%*s' \"$cols\" '' | tr ' ' '='",
    "  printf '\\033[12;1HE2E-BELOW-FULL-ROW %sx%s\\033[8;11H' \"$cols\" \"$rows\"",
    "}",
    "trap draw WINCH",
    "draw",
    "while :; do read -t 1 -r _ || true; done",
  ].join("\n");

  test("두 창을 오가도 전환한 창의 화면이 tmux 와 같다", async () => {
    // 창 1 이 활성이라, 창 0 이 전환해서야 처음 보이는 창이다 — 그쪽이 깨졌었다.
    const opened = await openApp([
      `tmux new-session -d -s two -x 200 -y 50 -n win0 "echo ${Buffer.from(fullScreenApp).toString("base64")} | base64 -d | bash"`,
      "tmux split-window -h -t two:0",
      "tmux send-keys -t two:0.1 'echo E2E-RIGHT-MARK' Enter",
      "tmux new-window -t two -n win1",
      "tmux send-keys -t two:1 'echo E2E-WIN1-MARK' Enter",
      "for i in $(seq 1 40); do [ \"$(tmux display -p -t two:0.0 '#{alternate_on}')\" = 1 ] && break; sleep 0.25; done",
    ]);
    const { page, server } = opened;
    await page.getByRole("button", { name: /two/ }).first().click();
    await expect(windowTab(page, "1:win1")).toHaveAttribute("aria-selected", "true", { timeout: 30_000 });
    const panes = listPanes(server, "two");
    const [full, right] = panes.filter((pane) => pane.window === 0);
    const shell = panes.find((pane) => pane.window === 1);

    await expectShellRestored(opened, shell, "E2E-WIN1-MARK");
    for (let round = 0; round < 2; round += 1) {
      await switchTo(windowTab(page, "0:win0"));
      const shown = await expectSameScreen(opened, full, "E2E-BELOW-FULL-ROW");
      expect(shown.snapshot, "대체 화면을 잃었다").toContain("[?1049h");
      await expectShellRestored(opened, right, "E2E-RIGHT-MARK");
      await switchTo(windowTab(page, "1:win1"));
      await expectShellRestored(opened, shell, "E2E-WIN1-MARK");
    }
  });

  /** 진짜 vi 와 htop 을 나란히 띄운다. vi 는 스스로 다시 그리지 않아, 어긋난 칸 수에 그려지면 깨진 채 남는다. */
  const viBesideHtop = (session) => [
    `tmux new-session -d -s ${session} -x 200 -y 50 -n vi vi`,
    "sleep 1",
    `tmux send-keys -t ${session}:0.0 i`,
    `tmux send-keys -t ${session}:0.0 'E2E-VI-AAAA-1' Enter 'E2E-VI-BBBB-2' Enter 'E2E-VI-CCCC-3' Enter 'E2E-VI-DDDD-4'`,
    `tmux split-window -h -t ${session}:0 htop`,
    "sleep 1",
  ];

  test("다른 창으로 열렸다가 vi 창으로 전환해도 화면이 tmux 와 같다", async () => {
    const opened = await openApp([...viBesideHtop("editor"), "tmux new-window -t editor -n shell"]);
    const { page, server } = opened;
    await page.getByRole("button", { name: /editor/ }).first().click();
    await expect(windowTab(page, "1:shell")).toHaveAttribute("aria-selected", "true", { timeout: 30_000 });
    const [vi, htop] = listPanes(server, "editor").filter((pane) => pane.window === 0);

    await switchTo(windowTab(page, "0:vi"));
    await expectSameScreen(opened, vi, "E2E-VI-AAAA-1");
    const htopSession = await paneSessionId(page, htop);
    await expect(async () => {
      const shown = await appScreen(page, htopSession);
      expect(shown.size).toBe(tmuxScreen(server, htop).size);
      expect(shown.snapshot, "htop 이 대체 화면을 잃었다").toContain("[?1049h");
    }).toPass({ timeout: 10_000 });
  });

  /**
   * 넓힐 때 깨졌었다. 새 폭으로 다시 그린 출력이 아직 좁은 xterm 에 먼저 닿으면 줄이 감겨 화면이 밀리고, 뒤늦게 넓혀도 돌아오지
   * 않는다. 줄이기만 해서는 드러나지 않으므로 줄였다 늘렸다를 섞는다.
   */
  test("pane 폭을 줄였다 늘렸다 해도 vi 화면이 tmux 와 같다", async () => {
    test.setTimeout(120_000);
    const opened = await openApp(viBesideHtop("resize"));
    const { page, server } = opened;
    await page.getByRole("button", { name: /resize/ }).first().click();
    await expect(windowTab(page, "0:vi")).toHaveAttribute("aria-selected", "true", { timeout: 30_000 });
    const [vi] = listPanes(server, "resize");
    await expectSameScreen(opened, vi, "E2E-VI-AAAA-1");
    const sessionId = await paneSessionId(page, vi);
    for (const width of [70, 50, 44, 52, 72, 92, 60, 90]) {
      server.run(`tmux resize-pane -t ${vi.id} -x ${width}`);
      await page.waitForTimeout(50);
      // 칸 수가 곧바로 따라와야 한다. 늦으면 그 사이 온 재그리기가 옛 칸 수에서 감긴다.
      expect((await appScreen(page, sessionId)).size, `폭을 ${width} 로 바꾼 직후`).toBe(tmuxScreen(server, vi).size);
      await expectSameScreen(opened, vi, "E2E-VI-AAAA-1");
    }
  });
});
