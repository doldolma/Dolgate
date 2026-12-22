const { test, expect } = require("@playwright/test");
const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const {
  createFakeAuthSessionJson,
  drainCleanups,
  killAndWait,
  launchDesktop,
  mkdtemp,
  os,
  path,
  removeFixtureDir,
  trackCleanup,
  writeDesktopState,
} = require("./helpers");

/**
 * MCP 화면을 **앱을 띄워** 확인한다. MCP 는 macOS·Linux 에서 켜지지만 이 시험은 맥 개발 빌드에서만 돈다 —
 * Linux 화면은 렌더러만 Linux 로 보이게 해서 본다(진짜 Linux 의 식별·소켓은 여기서 보지 않는다).
 *
 * 바깥 에이전트는 진짜 브리지(.tmp/mcp/dolgate-mcp)를 이 테스트 프로세스가 띄워 흉내 낸다. 브리지의 부모가 서명된
 * node 라 Dolgate 에는 "처음 보는 프로그램" 으로 보인다. SSH 는 브리지 테스트용 서버(사용자 test, 비밀번호 fixture,
 * 명령을 그대로 돌려준다)를 쓴다.
 *
 * 승인 창은 네이티브라 찍을 수 없다 — 메인의 dialog.showMessageBox 를 바꿔 끼워 무엇을 물었는지 남기고 답한다.
 * 알림도 같은 방식으로 "보냈다" 와 "OS 가 보여 줬다(show 이벤트)·실패했다" 를 따로 남긴다.
 *
 * DOLGATE_MCP_SCREENS_DIR 를 주면 탭과 제목 표시줄 표시를 라이트·다크로 찍어 둔다.
 */
const desktopRoot = path.resolve(__dirname, "..");
const bridge = path.join(desktopRoot, ".tmp", "mcp", "dolgate-mcp");
const sshCoreDir = path.resolve(desktopRoot, "../../services/ssh-core");
const screens = process.env.DOLGATE_MCP_SCREENS_DIR;
const claudeHelper = "/Applications/Claude.app/Contents/Helpers/disclaimer";

async function shot(page, name, options = {}) {
  if (!screens) return;
  await fsp.mkdir(screens, { recursive: true });
  await page.screenshot({
    path: path.join(screens, name + ".png"),
    animations: "disabled",
    ...options,
  });
}

/** 브리지 테스트용 SSH·SFTP 서버. 첫 줄에 "포트 호스트키 루트" 를 찍는다. stdin 을 닫으면 끝난다. */
async function startFixtureServer() {
  const child = spawn("go", ["run", "./cmd/dolgate-mcp/testdata"], {
    cwd: sshCoreDir,
    stdio: ["pipe", "pipe", "pipe"],
  });
  trackCleanup(async () => {
    child.stdin.end();
    await killAndWait(child);
  });
  const line = await new Promise((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(
      () => reject(new Error("fixture server did not start: " + buffered)),
      120_000,
    );
    child.stdout.on("data", (chunk) => {
      buffered += String(chunk);
      if (buffered.includes("\n")) {
        clearTimeout(timer);
        resolve(buffered.split("\n")[0]);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`fixture server exited (${code}): ${buffered}`));
    });
  });
  const [port, hostKey, root] = line.trim().split(" ");
  return { port: Number(port), hostKey, root };
}

/**
 * 테스트 서버의 호스트 키를 미리 신뢰해 둔다. 키를 따로 물어보면(probe) 그 서버는 인증 없이 끊긴 연결에서
 * 멈춰 버린다(testdata/server.go 는 핸드셰이크 오류에 panic 한다).
 */
function trustedFixture(server) {
  const now = new Date().toISOString();
  return {
    id: "known-mcp-fixture",
    host: "127.0.0.1",
    port: server.port,
    algorithm: "ssh-ed25519",
    publicKeyBase64: server.hostKey,
    fingerprintSha256:
      "SHA256:" +
      createHash("sha256")
        .update(Buffer.from(server.hostKey, "base64"))
        .digest("base64")
        .replace(/=+$/, ""),
    createdAt: now,
    lastSeenAt: now,
    updatedAt: now,
  };
}

async function boot({
  theme = "light",
  language = "ko",
  agents = [],
  knownHosts = [],
} = {}) {
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "dolgate-mcp-ui-"));
  await writeDesktopState(userDataDir, { hosts: [], knownHosts });
  const file = path.join(userDataDir, "storage", "state.json");
  const state = JSON.parse(await fsp.readFile(file, "utf8"));
  Object.assign(state.settings, { theme, language });
  await fsp.writeFile(file, JSON.stringify(state));
  await fsp.writeFile(
    path.join(userDataDir, "external-mcp.json"),
    JSON.stringify({ enabled: true, agents }),
  );
  const app = await launchDesktop({
    DOLSSH_USER_DATA_DIR: userDataDir,
    DOLSSH_E2E_AUTH_SESSION_JSON: createFakeAuthSessionJson(),
    DOLSSH_E2E_DISABLE_SYNC: "1",
    // 연결 설정 탭이 이 컴퓨터의 Claude Code·Codex 설정을 읽지 않게 한다.
    CLAUDE_CONFIG_DIR: path.join(userDataDir, "claude"),
    CODEX_HOME: path.join(userDataDir, "codex"),
  });
  trackCleanup(async () => {
    await app.close();
    await removeFixtureDir(userDataDir);
  });
  // 네이티브 창·알림을 바꿔 끼운다. focused: 창이 앞에 있다고 볼지(null 이면 실제 값).
  await app.evaluate(({ dialog, Notification, BrowserWindow }) => {
    const record = { dialogs: [], notices: [], response: 0, focused: null };
    globalThis.__mcpE2E = record;
    dialog.showMessageBox = async (...args) => {
      const options = args.length > 1 ? args[1] : args[0];
      record.dialogs.push({
        message: options.message,
        detail: options.detail,
        buttons: options.buttons,
      });
      return { response: record.response, checkboxChecked: false };
    };
    const focused = BrowserWindow.getFocusedWindow;
    BrowserWindow.getFocusedWindow = () =>
      record.focused === null
        ? focused.call(BrowserWindow)
        : record.focused
          ? BrowserWindow.getAllWindows()[0]
          : null;
    const show = Notification.prototype.show;
    Notification.prototype.show = function () {
      const notice = {
        title: this.title,
        body: this.body,
        shown: false,
        failed: null,
      };
      record.notices.push(notice);
      this.on("show", () => {
        notice.shown = true;
      });
      this.on("failed", (_event, error) => {
        notice.failed = String(error);
      });
      return show.call(this);
    };
  });
  const page = await app.firstWindow();
  await expect(
    page.getByRole("button", { name: "New Host", exact: true }),
  ).toBeVisible({
    timeout: 30_000,
  });
  // 소켓 경로는 앱에 묻는다 — OS 마다 다르다(Linux 는 /run/user/<uid> 를 쓸 수 있다).
  const mcp = await page.evaluate(() =>
    window.dolssh.settings.mcp({ type: "read" }),
  );
  const socket = mcp.bridge.args[1];
  const record = () => app.evaluate(() => globalThis.__mcpE2E);
  const configure = (values) =>
    app.evaluate(
      (_electron, next) => Object.assign(globalThis.__mcpE2E, next),
      values,
    );
  // 승인 창은 창이 앞으로 올 때 묻는다 — 그 이벤트를 다시 일으킨다.
  const focus = () =>
    app.evaluate(({ app: electronApp, BrowserWindow }) =>
      electronApp.emit(
        "browser-window-focus",
        {},
        BrowserWindow.getAllWindows()[0],
      ),
    );
  return { app, page, socket, record, configure, focus };
}

/**
 * 렌더러만 Linux 로 보이게 한다(메인은 그대로). 렌더러가 OS 를 navigator 로 가르므로 그 값을 바꾸고 다시
 * 읽는다 — 다음 문서부터 적용되고, 테마를 바꿔 다시 읽어도 남는다.
 */
async function pretendLinux(app, page) {
  await app.context().addInitScript(() => {
    const define = (name, value) =>
      Object.defineProperty(Navigator.prototype, name, {
        configurable: true,
        get: () => value,
      });
    define("platform", "Linux x86_64");
    define(
      "userAgent",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome Safari/537.36",
    );
    define("userAgentData", { platform: "Linux", brands: [], mobile: false });
  });
  await page.reload();
  await expect(
    page.getByRole("button", { name: "New Host", exact: true }),
  ).toBeVisible({ timeout: 30_000 });
}

/** 에이전트 흉내. launcher 를 주면 그 프로그램이 브리지를 띄운다(예: Claude 의 disclaimer). */
function startAgent(socket, launcher = []) {
  const [command, ...args] = [...launcher, bridge, "--socket", socket];
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
  trackCleanup(() => killAndWait(child));
  const waiting = new Map();
  let buffered = "";
  let next = 0;
  child.stdout.on("data", (chunk) => {
    buffered += String(chunk);
    let index;
    while ((index = buffered.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffered.slice(0, index));
      buffered = buffered.slice(index + 1);
      if (message.id !== undefined && waiting.has(message.id)) {
        waiting.get(message.id)(message);
        waiting.delete(message.id);
      }
    }
  });
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = ++next;
      waiting.set(id, resolve);
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  return {
    async init() {
      await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "dolgate-e2e", version: "1" },
      });
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }) + "\n",
      );
    },
    async tool(name, args = {}) {
      const reply = await request("tools/call", { name, arguments: args });
      return JSON.parse(reply.result.content[0].text);
    },
  };
}

async function createFixtureHost(page, port, label) {
  return page.evaluate(
    async ([fixturePort, hostLabel]) => {
      // 비밀번호는 저장하지 않는다 — MCP 가 접속할 때 Dolgate 화면에서 묻는다.
      const record = await window.dolssh.hosts.create({
        kind: "ssh",
        label: hostLabel,
        hostname: "127.0.0.1",
        port: fixturePort,
        username: "test",
        authType: "password",
        groupName: null,
        tags: [],
        terminalThemeId: null,
      });
      return record.id;
    },
    [port, label],
  );
}

/** 처음 보는 프로그램(이 테스트의 node)을 승인 창에서 허용한다. */
async function approveAgent(socket, configure, record) {
  await configure({ focused: true, response: 2 });
  const agent = startAgent(socket);
  await agent.init();
  expect((await agent.tool("get_status")).reason).toBe("approval_required");
  await expect
    .poll(async () => (await record()).dialogs.length)
    .toBeGreaterThan(0);
  await expect
    .poll(async () => (await agent.tool("get_status")).ready)
    .toBe(true);
  await configure({ focused: null, response: 0 });
  return agent;
}

/** 제목 표시줄의 새 탭(+)에서 로컬 터미널을 연다. */
async function openTerminal(page) {
  await page.getByRole("button", { name: "새 탭", exact: true }).click();
  await page.getByRole("option", { name: /^로컬 터미널/ }).click();
  await expect(
    page.getByRole("button", { name: /세션 종료$/ }).first(),
  ).toBeVisible();
}

/** 제목 표시줄(창 위 띠)만 찍는다. */
async function titleBar(page, name) {
  const width = await page.evaluate(() => window.innerWidth);
  await shot(page, name, { clip: { x: 0, y: 0, width, height: 46 } });
}

/** 설정에 테마를 쓰고 창을 다시 읽는다(화면은 시작할 때 설정을 읽는다). */
async function setTheme(page, theme) {
  await page.evaluate(
    (next) => window.dolssh.settings.update({ theme: next }),
    theme,
  );
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme, {
    timeout: 30_000,
  });
}

test.describe("MCP 화면", () => {
  // 패키지 앱은 자기 서명된 브리지만 믿으므로 개발 브리지(.tmp/mcp)로 흉내 낼 수 없다.
  test.skip(
    process.platform !== "darwin" ||
      process.env.DOLSSH_E2E_USE_PACKAGED_APP === "1" ||
      !fs.existsSync(bridge),
    "MCP 브리지는 맥 개발 빌드에서만",
  );
  test.afterEach(drainCleanups);

  test("비밀번호를 기다리면 터미널에서도 제목 표시줄에 뜨고, 누르면 그 호스트의 활동에서 입력받는다", async () => {
    test.setTimeout(240_000);
    const server = await startFixtureServer();
    const { app, page, socket, record, configure } = await boot({
      knownHosts: [trustedFixture(server)],
    });
    const hostId = await createFixtureHost(page, server.port, "mcp-fixture");
    const agent = await approveAgent(socket, configure, record);

    await openTerminal(page);
    const call = agent.tool("run_command", {
      hostId,
      requestId: randomUUID(),
      command: "uname -a",
    });
    const chip = page.getByRole("button", { name: "MCP 확인 필요 1건" });
    await expect(chip).toBeVisible({ timeout: 30_000 });
    // 툴팁은 브라우저 기본(title)이다 — 앱 툴팁은 창 맨 위에서 잘린다.
    await expect(chip).toHaveAttribute("title", "MCP 확인 필요 1건");
    // 터미널 탭을 보는 중이다.
    await expect(
      page.getByRole("button", { name: "Terminal 세션 종료" }),
    ).toBeVisible();
    await titleBar(page, "titlebar-chip-light");
    await shot(page, "terminal-with-chip-light");
    // 앞에 창이 있으니 OS 알림은 보내지 않았다.
    expect((await record()).notices).toEqual([]);

    await chip.click();
    const password = page.getByLabel(/이번 연결에만 사용할 비밀번호/);
    await expect(password).toBeVisible();
    // 그 작업의 입력칸으로 커서가 간다.
    await expect(password).toBeFocused();
    await expect(
      page
        .locator("button[aria-pressed=true]")
        .filter({ hasText: "mcp-fixture" }),
    ).toBeVisible();
    await shot(page, "activity-waiting-light");
    await password.fill("fixture");
    await page.getByRole("button", { name: "연결", exact: true }).click();
    console.log(
      "[mcp-e2e] first run_command reply",
      JSON.stringify(await call),
    );
    await expect(page.getByText("$ uname -a")).toBeVisible({ timeout: 30_000 });
    // 테스트 서버는 받은 exec 줄을 그대로 돌려준다(ssh-core 가 sh -lc 로 감싼다).
    await expect(
      page.locator("pre").filter({ hasText: "sh -lc 'uname -a'" }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(chip).toBeHidden();
    await expect(page.getByText("종료 코드 0")).toBeVisible();
    await shot(page, "activity-light");

    // 다크 테마에서 같은 흐름. 다른 호스트는 연결을 새로 열어 비밀번호를 다시 묻는다.
    await setTheme(page, "dark");
    const second = await createFixtureHost(page, server.port, "mcp-fixture-2");
    await openTerminal(page);
    // 전체화면이면 제목 표시줄이 숨는다(macOS 는 다시 부를 수도 없다) — 창이 앞에 있어도 OS 알림을 보낸다.
    // 진짜 전체화면은 새 데스크톱 공간을 만들어 띄운 화면을 흔들므로 그 값만 바꿔 끼운다.
    await configure({ focused: true });
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].isFullScreen = () => true;
    });
    void agent.tool("run_command", {
      hostId: second,
      requestId: randomUUID(),
      command: "hostname",
    });
    await expect(chip).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => (await record()).notices.map((notice) => notice.body))
      .toContain("mcp-fixture-2: 비밀번호 필요. Dolgate에서 확인하세요.");
    console.log(
      "[mcp-e2e] fullscreen auth notification",
      JSON.stringify((await record()).notices),
    );
    await app.evaluate(({ BrowserWindow }) => {
      delete BrowserWindow.getAllWindows()[0].isFullScreen;
    });
    await configure({ focused: null });
    await titleBar(page, "titlebar-chip-dark");
    // 키보드 초점이 다크 제목 표시줄에서도 보인다(브라우저 기본 테두리).
    await page.keyboard.press("Shift");
    await chip.focus();
    await titleBar(page, "titlebar-chip-focus-dark");

    // MCP 를 끄면 진행 중인 작업 수를 보여 주고 확인한 뒤에만 끈다.
    await chip.click();
    await shot(page, "activity-waiting-dark");
    // Electron 은 window.confirm 을 스스로 띄워 Playwright 가 답할 수 없다 — 바꿔 끼워 묻는 말과 답을 정한다.
    await page.evaluate(() => {
      window.__mcpConfirms = [];
      window.__mcpConfirm = false;
      window.confirm = (message) => {
        window.__mcpConfirms.push(String(message));
        return window.__mcpConfirm;
      };
    });
    const confirms = () => page.evaluate(() => window.__mcpConfirms);
    const toggle = page.getByRole("switch", { name: /MCP/ });
    await toggle.click();
    await expect.poll(async () => (await confirms()).length).toBe(1);
    expect((await confirms())[0]).toContain("진행 중인 작업 1개");
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await page.evaluate(() => {
      window.__mcpConfirm = true;
    });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(chip).toBeHidden();
  });

  test("에이전트·연결 설정 탭과 지난 실행의 승인 대기, Claude 보조 프로그램 사본의 승인 요청", async () => {
    test.setTimeout(180_000);
    const old = new Date(Date.now() - 3_600_000).toISOString();
    const { page, socket, record, configure, focus } = await boot({
      agents: [
        {
          key: "2DC432GLL2/codex",
          allowed: true,
          automatic: true,
          path: "/opt/homebrew/bin/codex",
          seen: old,
        },
        {
          key: "Q6L2SF6YDW/com.anthropic.claude-code",
          allowed: false,
          automatic: false,
          path: "/Users/me/.local/bin/claude",
          seen: old,
        },
        {
          key: "Example/app",
          allowed: null,
          automatic: false,
          path: "/Applications/Example.app/Contents/MacOS/Example",
          seen: old,
        },
      ],
    });
    // 지난 실행의 승인 대기는 팝업 없이 배지·제목 표시줄로만 알린다.
    const chip = page.getByRole("button", { name: "MCP 확인 필요 1건" });
    await expect(chip).toBeVisible({ timeout: 30_000 });
    expect((await record()).dialogs).toEqual([]);
    await chip.click();
    await expect(
      page.getByRole("tab", {
        name: "에이전트 (승인 대기 1건)",
        selected: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByText("/Applications/Example.app/Contents/MacOS/Example"),
    ).toBeVisible();
    await shot(page, "agents-light", { fullPage: true });

    // 다른 위치로 옮긴 Claude 보조 프로그램(서명은 유효하다)으로 브리지를 띄운다 — 자동 허용되지 않고 승인을 묻는다.
    if (fs.existsSync(claudeHelper)) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "dolgate-disclaimer-"));
      trackCleanup(() => removeFixtureDir(dir));
      const copy = path.join(dir, "disclaimer");
      await fsp.copyFile(claudeHelper, copy);
      await fsp.chmod(copy, 0o755);
      // 창이 앞에 없는 것으로 두어 알림 경로를 탄다.
      await configure({ focused: false, response: 0 });
      const helper = startAgent(socket, [copy, "--pgroup", "--"]);
      await helper.init();
      const status = await helper.tool("get_status");
      expect(status.reason).toBe("approval_required");
      await expect
        .poll(async () => (await record()).notices.length)
        .toBeGreaterThan(0);
      // OS 가 보여 줬는지(show) 실패했는지(failed)는 따로 남긴다 — 알림 권한이 없으면 실패한다.
      await expect
        .poll(
          async () => {
            const [notice] = (await record()).notices;
            return notice.shown || notice.failed !== null;
          },
          { timeout: 10_000 },
        )
        .toBe(true)
        .catch(() => undefined);
      const notices = (await record()).notices;
      console.log("[mcp-e2e] approval notification", JSON.stringify(notices));
      expect(notices[0].body).toBe(
        "Claude Desktop (확인되지 않은 위치)의 접근 요청을 Dolgate에서 확인하세요.",
      );
      // 앞으로 가져오면 승인 창으로 묻는다. "나중에" 를 고르면 이번 실행 동안은 다시 묻지 않는다.
      await configure({ focused: true, response: 0 });
      await focus();
      await expect
        .poll(async () => (await record()).dialogs.length)
        .toBeGreaterThan(0);
      const dialog = (await record()).dialogs[0];
      expect(dialog.message).toBe(
        "Claude Desktop (확인되지 않은 위치)이(가) Dolgate를 쓰려고 합니다.",
      );
      // 서명 칸에는 Dolgate 의 내부 표시(/unrecognized-path)를 붙이지 않는다.
      expect(dialog.detail).toContain("서명: Q6L2SF6YDW/disclaimer\n");
      expect(dialog.detail).not.toContain("unrecognized-path");
      expect(dialog.detail).toContain("허용은 이 실행 파일에만 적용됩니다.");
      expect(dialog.detail).toContain(
        "실행 파일: " + (await fsp.realpath(copy)),
      );
      expect(dialog.buttons).toEqual(["나중에", "차단", "허용"]);
      await expect(
        page.getByRole("button", { name: "MCP 확인 필요 2건" }),
      ).toBeVisible();
      await expect(page.getByText("확인되지 않은 위치").first()).toBeVisible();
      // "나중에" 뒤에는 다시 요청해도 이번 실행 동안 묻지 않는다.
      expect((await helper.tool("get_status")).reason).toBe(
        "approval_required",
      );
      await focus();
      await page.waitForTimeout(500);
      expect((await record()).dialogs).toHaveLength(1);
      test.info().annotations.push({
        type: "notification",
        description: JSON.stringify(notices),
      });
    }

    await page.getByRole("tab", { name: "연결 설정" }).click();
    await expect(page.getByText("지원 기능")).toBeVisible();
    await page.getByRole("button", { name: "TOML" }).click();
    await expect(page.getByText(/# BEGIN Dolgate managed MCP/)).toBeVisible();
    await shot(page, "setup-light", { fullPage: true });

    await setTheme(page, "dark");
    // 다시 읽으면 홈으로 돌아간다. 사이드바 MCP 배지도 확인이 필요한 수를 센다.
    await page.getByRole("button", { name: /^MCP \(확인 필요 \d\)$/ }).click();
    await page.getByRole("tab", { name: "연결 설정" }).click();
    await expect(page.getByText("지원 기능")).toBeVisible();
    await shot(page, "setup-dark", { fullPage: true });
    await page.getByRole("tab", { name: /^에이전트/ }).click();
    await shot(page, "agents-dark", { fullPage: true });
    await page.getByRole("tab", { name: "활동" }).click();
    await shot(page, "activity-empty-dark");
  });

  // 메인은 이 맥 그대로 두고 렌더러만 Linux 로 본다 — Linux 기록(경로 키)이 어떻게 보이는지, 실험적 표시와
  // Linux 안내가 두 테마에서 어떻게 보이는지 확인한다. 진짜 Linux 동작(식별·소켓)은 여기서 보지 않는다.
  test("Linux 화면: 제목 옆 실험적 표시, 에이전트 탭의 Linux 안내와 서명 칸 없는 경로 기록", async () => {
    test.setTimeout(120_000);
    const old = new Date(Date.now() - 3_600_000).toISOString();
    const { app, page } = await boot({
      agents: [
        {
          key: "linux:/home/me/.local/share/claude/versions/*",
          allowed: null,
          automatic: false,
          path: "/home/me/.local/share/claude/versions/2.1.353",
          seen: old,
        },
        {
          key: "linux:/home/me/.codex/packages/standalone/releases/*/bin/codex",
          allowed: true,
          automatic: false,
          path: "/home/me/.codex/packages/standalone/releases/0.179.0-x86_64-unknown-linux-musl/bin/codex",
          seen: old,
        },
        {
          key: "linux:/usr/bin/python3.12",
          allowed: false,
          automatic: false,
          path: "/usr/bin/python3.12",
          seen: old,
        },
      ],
    });
    await pretendLinux(app, page);
    const chip = page.getByRole("button", { name: "MCP 확인 필요 1건" });
    await expect(chip).toBeVisible({ timeout: 30_000 });
    await chip.click();
    await expect(
      page.getByRole("tab", {
        name: "에이전트 (승인 대기 1건)",
        selected: true,
      }),
    ).toBeVisible();
    const header = page.getByRole("heading", { name: "MCP", exact: true });
    await expect(header).toBeVisible();
    await expect(page.getByText("실험적", { exact: true })).toBeVisible();
    await expect(
      page.getByText(
        "Linux에서는 서명을 확인할 수 없어, 프로그램마다 처음 연결할 때 한 번 승인합니다.",
      ),
    ).toBeVisible();
    // 경로 키는 이름으로 보이고, 서명 칸이 없다(내부 키 linux:… 도 보이지 않는다).
    await expect(page.getByText("Claude Code", { exact: true })).toBeVisible();
    await expect(page.getByText("Codex", { exact: true })).toBeVisible();
    await expect(page.getByText("python3.12", { exact: true })).toBeVisible();
    await expect(page.getByText("서명", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/^linux:/)).toHaveCount(0);
    await expect(
      page.getByText("/home/me/.local/share/claude/versions/2.1.353"),
    ).toBeVisible();
    await shot(page, "linux-agents-light", { fullPage: true });
    const headerBox = async () => {
      const box = await header.boundingBox();
      return {
        x: 0,
        y: Math.max(0, box.y - 16),
        width: Math.min(900, await page.evaluate(() => window.innerWidth)),
        height: box.height + 32,
      };
    };
    await shot(page, "linux-header-light", { clip: await headerBox() });

    await setTheme(page, "dark");
    // 다시 읽어도 렌더러는 Linux 다. 승인 대기로 다시 간다.
    await page.getByRole("button", { name: "MCP 확인 필요 1건" }).click();
    await expect(page.getByText("실험적", { exact: true })).toBeVisible();
    await expect(page.getByText(/^Linux에서는 서명을/)).toBeVisible();
    await shot(page, "linux-agents-dark", { fullPage: true });
    await shot(page, "linux-header-dark", { clip: await headerBox() });
  });
});
