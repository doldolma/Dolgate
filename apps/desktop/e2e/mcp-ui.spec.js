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
const { startFakeVncServer } = require("./fake-vnc-server");

/**
 * MCP 화면을 **앱을 띄워** 확인한다. MCP 는 macOS·Linux·Windows 에서 켜지지만 이 시험은 맥 개발 빌드에서만 돈다 —
 * Linux 화면은 렌더러만 Linux 로 보이게 해서 본다(진짜 Linux 의 식별·소켓은 여기서 보지 않는다).
 *
 * 바깥 에이전트는 진짜 브리지(.tmp/mcp/dolgate-mcp)를 이 테스트 프로세스가 띄워 흉내 낸다. 브리지의 부모가 서명된
 * node 라 Dolgate 에는 "처음 보는 프로그램" 으로 보인다. SSH 는 브리지 테스트용 서버(사용자 test, 비밀번호 fixture,
 * 명령을 그대로 돌려준다)를 쓴다 원격 화면은 진짜 vnc-core 와 시험용 VNC 서버(fake-vnc-server.js)로 본다.
 *
 * 스모크(test:desktop:smoke)는 패키지 앱을 띄우므로 이 파일을 건너뛴다. 앱은 스모크 패키징이 남긴 .vite/build 를 쓴다:
 *   node scripts/build-mcp.cjs && npm run ensure:smoke-package && npx playwright test e2e/mcp-ui.spec.js
 *
 * DOLGATE_MCP_SCREENS_DIR 를 주면 요청 창과 탭을 라이트·다크로 찍어 둔다.
 */
const desktopRoot = path.resolve(__dirname, "..");
const bridge = path.join(desktopRoot, ".tmp", "mcp", "dolgate-mcp");
const sshCoreDir = path.resolve(desktopRoot, "../../services/ssh-core");
const vncCoreBuilt = ["release", "debug"].some((profile) =>
  fs.existsSync(path.resolve(desktopRoot, "../../services/vnc-core/target", profile, "vnc-core")),
);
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
  return { app, page, socket };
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
      const [text, picture] = reply.result.content;
      return { ...JSON.parse(text.text), ...(picture ? { picture } : {}) };
    },
    /** 명령을 돌려 끝난 결과를 받는다. 오래 걸리면 "진행 중" 이 먼저 오므로, 에이전트가 하는 대로 다시 묻는다. */
    async run(hostId, command) {
      const requestId = randomUUID();
      let reply = await this.tool("run_command", { hostId, requestId, command });
      while (reply.retryAfterMs) {
        await new Promise((resolve) => setTimeout(resolve, reply.retryAfterMs));
        reply = await this.tool("get_operation", { requestId });
      }
      return reply;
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

/** 사람에게 묻는 작은 창(요청 창)이 뜨기를 기다린다. act 가 그 창을 부른다. */
async function askedBy(app, act) {
  const [request] = await Promise.all([app.waitForEvent("window"), act()]);
  await request.waitForLoadState("domcontentloaded");
  return request;
}

/** 홈의 MCP 화면을 연다. 터미널 탭을 보고 있었으면 홈으로 돌아온다. */
async function openMcp(page) {
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await page.getByRole("button", { name: /^MCP/ }).first().click();
  await expect(page.getByText("MCP 서버", { exact: true })).toBeVisible();
}

/** "에이전트 허용" 카드(화면을 감싼 section 이 아니라 안쪽 것). 옆의 "에이전트 연결" 카드에도 같은 이름이 나온다. */
function agentsCard(page) {
  return page
    .locator("section")
    .filter({
      has: page.getByRole("heading", { name: "에이전트 허용", exact: true }),
    })
    .last();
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

  test("처음 보는 에이전트를 요청 창에서 허용하면, 명령은 앱의 접속 화면으로 붙어 실행되고 활동에 남는다", async () => {
    test.setTimeout(240_000);
    const server = await startFixtureServer();
    const { app, page, socket } = await boot({
      knownHosts: [trustedFixture(server)],
    });
    const hostId = await createFixtureHost(page, server.port, "mcp-fixture");
    const askHostId = await createFixtureHost(page, server.port, "mcp-ask");
    const agent = startAgent(socket);
    await agent.init();

    const request = await askedBy(app, async () => {
      expect((await agent.tool("get_status")).reason).toBe("approval_required");
    });
    await expect(
      request.getByRole("heading", { name: "외부 에이전트 접근 요청" }),
    ).toBeVisible();
    await expect(
      request.getByText(/이\(가\) Dolgate를 쓰려고 합니다\./),
    ).toBeVisible();
    await shot(request, "approval-light");
    await request.getByRole("button", { name: "허용", exact: true }).click();
    await expect.poll(() => app.windows().length).toBe(1);
    expect((await agent.tool("get_status")).ready).toBe(true);

    // 저장된 비밀번호가 없다. 사람이 접속할 때와 같은 화면이 새 탭으로 열려 묻는다.
    const call = agent.run(hostId, "uname -a");
    const login = page.getByRole("dialog", {
      name: "mcp-fixture 인증 정보를 다시 확인해 주세요.",
    });
    // 창은 뜬 직후에 칸을 처음 값으로 되돌린다. 계정이 채워진 뒤에 넣어야 지워지지 않는다.
    await expect(login.getByLabel("Username")).toHaveValue("test", {
      timeout: 30_000,
    });
    await shot(page, "connect-light");
    await login.getByLabel("Password").fill("fixture");
    await login.getByRole("button", { name: "다시 시도", exact: true }).click();
    // 테스트 서버는 받은 exec 줄을 그대로 돌려준다(ssh-core 가 sh -lc 로 감싸고, 나중에 찾아 멈출 표식을 단다).
    const echoed = /dolgate-run-[0-9a-f]{24}\s+sh -lc \S*uname -a/;
    expect(await call).toMatchObject({
      state: "succeeded",
      exitCode: 0,
      stdout: expect.stringMatching(echoed),
    });

    // 끝난 작업은 한 줄로 접혀 있고, 누르면 출력이 나온다.
    await openMcp(page);
    await page.getByRole("tab", { name: "활동" }).click();
    const row = page.getByRole("button", { name: /\$ uname -a/ });
    await expect(row).toContainText("완료");
    await row.click();
    await expect(
      page.locator("pre").filter({ hasText: echoed }),
    ).toBeVisible();
    await expect(page.getByText("종료 코드 0")).toBeVisible();
    await shot(page, "activity-light");

    // 매번 확인으로 정한 호스트는 연결할 때마다 요청 창이 묻는다.
    await page.getByRole("tab", { name: "호스트 권한" }).click();
    await page
      .getByRole("radiogroup", { name: "mcp-ask" })
      .getByRole("radio", { name: "매번 확인" })
      .click();
    let waiting;
    const confirm = await askedBy(app, async () => {
      waiting = agent.run(askHostId, "hostname").catch(() => undefined);
    });
    await expect(confirm.getByText("mcp-ask에 연결할까요?")).toBeVisible();
    await shot(confirm, "confirm-light");
    await expect(page.getByRole("tab", { name: /확인 대기 1/ })).toBeVisible();
    await shot(page, "hosts-light");

    // 진행 중인 작업이 있으면 MCP 를 끌 때 몇 개인지 보여 주고, 확인한 뒤에만 끈다. 묻던 창도 거둔다.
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
    const off = page.getByRole("button", { name: "끄기", exact: true });
    await off.click();
    await expect.poll(async () => (await confirms()).length).toBe(1);
    expect((await confirms())[0]).toContain("진행 중인 작업 1개");
    await expect(page.getByText("켜짐", { exact: true })).toBeVisible();
    await page.evaluate(() => {
      window.__mcpConfirm = true;
    });
    await off.click();
    await expect(page.getByText("꺼짐", { exact: true })).toBeVisible();
    await expect.poll(() => app.windows().length).toBe(1);
    await waiting;
    expect((await agent.tool("get_status")).reason).toBe("mcp_disabled");
  });

  test("에이전트가 원격 화면을 보고 조작하고, 끊기면 다시 붙어 이어 가고, 사용자가 누르면 멈춘다", async () => {
    test.skip(!vncCoreBuilt, "vnc-core 를 먼저 빌드한다: npm run prepare:vnc-core:dev");
    test.setTimeout(120_000);
    const server = await startFakeVncServer();
    trackCleanup(server.close);
    const { app, page, socket } = await boot();
    const hostId = await page.evaluate(
      async (port) =>
        (
          await window.dolssh.hosts.create({
            kind: "vnc",
            label: "mcp-screen",
            hostname: "127.0.0.1",
            port,
            groupName: null,
            tags: [],
          })
        ).id,
      server.port,
    );
    const agent = startAgent(socket);
    await agent.init();
    const request = await askedBy(app, () => agent.tool("get_status"));
    await request.getByRole("button", { name: "허용", exact: true }).click();
    await expect
      .poll(async () => (await agent.tool("get_status")).ready)
      .toBe(true);

    // 그림이 오고, 탭은 생기지만 보던 화면은 그대로다.
    const tab = page.getByRole("button", { name: "mcp-screen 세션으로 이동" });
    const opened = await agent.tool("desktop_connect", { hostId });
    expect(opened).toMatchObject({
      state: "succeeded",
      kind: "vnc",
      openedBy: "agent",
      image: { width: 640, height: 400 },
      picture: { type: "image", mimeType: "image/png" },
    });
    await expect(tab).toBeVisible();
    await expect(
      page.getByRole("button", { name: "New Host", exact: true }),
    ).toBeVisible();

    const { sessionId } = opened;
    expect(
      await agent.tool("desktop_execute_actions", {
        sessionId,
        frameId: opened.image.frameId,
        actions: [
          { type: "click", x: 120, y: 60 },
          { type: "type_text", text: "Hi 한글!" },
          { type: "key_press", key: "ENTER" },
          { type: "wait_for_screen_change" },
        ],
      }),
    ).toMatchObject({ state: "succeeded", completed: 4, changed: true });
    expect(server.heard.clicks).toEqual([[1, 120, 60]]);
    expect(server.typed()).toBe("Hi 한글!\n");

    // 서버가 끊으면 바로 알려 주고, 탭은 저절로 다시 붙는다. 다시 연결하면 그 탭을 이어 쓴다.
    server.drop();
    await expect
      .poll(async () => (await agent.tool("desktop_screenshot", { sessionId })).reason)
      .toBe("session_closed");
    const again = await agent.tool("desktop_connect", { hostId });
    expect(again).toMatchObject({ state: "succeeded", openedBy: "agent" });
    expect(again.sessionId).not.toBe(sessionId);
    expect(server.connections()).toBe(2);
    await expect(tab).toHaveCount(1);

    // 사용자가 그 화면을 누르면 멈추고, 그 뒤로는 사용자의 탭이라 에이전트가 떠나도 남는다.
    const busy = agent.tool("desktop_execute_actions", {
      sessionId: again.sessionId,
      actions: [{ type: "wait", ms: 25_000 }],
    });
    await tab.click();
    await page.locator("canvas").first().click();
    expect(await busy).toMatchObject({ state: "failed", reason: "user_takeover" });
    expect(server.heard.clicks).toHaveLength(2);
    expect(
      await agent.tool("desktop_execute_actions", {
        sessionId: again.sessionId,
        actions: [{ type: "key_press", key: "ENTER" }],
      }),
    ).toMatchObject({ state: "failed", reason: "user_active" });
    await agent.tool("desktop_disconnect", { sessionId: again.sessionId });
    await expect(tab).toBeVisible();

    // 기록에는 무엇을 눌렀는지와 글자 수만 남는다.
    await openMcp(page);
    await page.getByRole("tab", { name: "활동" }).click();
    await expect(
      page.getByText("화면 조작 · 클릭 · 글자 6자 · ENTER · 변경 대기"),
    ).toBeVisible();
    expect(await page.locator("body").innerText()).not.toContain("한글!");
  });

  test("에이전트 허용 목록은 지난 기록을 상태별로 보이고, 자리를 옮긴 Claude 보조 프로그램은 다시 묻는다", async () => {
    test.setTimeout(180_000);
    const old = new Date(Date.now() - 3_600_000).toISOString();
    const { app, page, socket } = await boot({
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
    await openMcp(page);
    const agents = agentsCard(page);
    const listed = (name) =>
      agents.locator("summary").filter({ hasText: name });
    // 지난 실행의 허용 대기는 요청 창으로 다시 묻지 않는다. 목록과 탭의 배지로만 보인다.
    await expect(page.getByRole("tab", { name: /허용 대기 1/ })).toBeVisible();
    await expect(
      agents.getByText("/Applications/Example.app/Contents/MacOS/Example"),
    ).toBeVisible();
    await expect(listed("Codex")).toContainText("자동 허용");
    await expect(listed("Claude Code")).toContainText("차단됨");
    expect(app.windows()).toHaveLength(1);
    await shot(page, "agents-light");

    // 다른 위치로 옮긴 Claude 보조 프로그램(서명은 유효하다)으로 브리지를 띄운다 — 자동 허용되지 않고 허용을 묻는다.
    if (fs.existsSync(claudeHelper)) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "dolgate-disclaimer-"));
      trackCleanup(() => removeFixtureDir(dir));
      const copy = path.join(dir, "disclaimer");
      await fsp.copyFile(claudeHelper, copy);
      await fsp.chmod(copy, 0o755);
      const helper = startAgent(socket, [copy, "--pgroup", "--"]);
      await helper.init();
      const request = await askedBy(app, async () => {
        expect((await helper.tool("get_status")).reason).toBe(
          "approval_required",
        );
      });
      await expect(
        request.getByText(
          "Claude Desktop (확인되지 않은 위치)이(가) Dolgate를 쓰려고 합니다.",
        ),
      ).toBeVisible();
      // 서명 칸에는 Dolgate 의 내부 표시(/unrecognized-path)를 붙이지 않는다.
      await expect(
        request.getByText("Q6L2SF6YDW/disclaimer", { exact: true }),
      ).toBeVisible();
      await expect(
        request.getByText(/허용은 이 실행 파일에만 적용됩니다\./),
      ).toBeVisible();
      await expect(
        request.getByText(await fsp.realpath(copy)),
      ).toBeVisible();
      await shot(request, "approval-moved-light");

      // "나중에" 를 고르면 이번 실행 동안은 다시 묻지 않는다. 목록에서 정할 수 있다.
      await request.getByRole("button", { name: "나중에", exact: true }).click();
      await expect.poll(() => app.windows().length).toBe(1);
      expect((await helper.tool("get_status")).reason).toBe(
        "approval_required",
      );
      await page.waitForTimeout(500);
      expect(app.windows()).toHaveLength(1);
      await expect(page.getByRole("tab", { name: /허용 대기 2/ })).toBeVisible();
      await expect(agents.getByText(/확인되지 않은 위치/).first()).toBeVisible();
    }

    await page.getByRole("button", { name: /직접 설정/ }).click();
    await page.getByRole("button", { name: "TOML", exact: true }).click();
    await expect(page.getByText(/# BEGIN Dolgate managed MCP/)).toBeVisible();
    await shot(page, "setup-light", { fullPage: true });

    await setTheme(page, "dark");
    await openMcp(page);
    await expect(agents).toBeVisible();
    await shot(page, "agents-dark", { fullPage: true });
  });

  // 메인은 이 맥 그대로 두고 렌더러만 Linux 로 본다 — Linux 기록(경로 키)이 어떻게 보이는지, Linux 안내가 두
  // 테마에서 어떻게 보이는지 확인한다. 진짜 Linux 동작(식별·소켓)은 여기서 보지 않는다.
  test("Linux 화면: 프로그램마다 한 번 묻는다고 알리고, 서명 없이 실행 경로로 보인다", async () => {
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
    await openMcp(page);
    const agents = agentsCard(page);
    await expect(
      agents.getByText(
        "Linux에서는 서명을 확인할 수 없어, 프로그램마다 처음 연결할 때 한 번 승인합니다.",
      ),
    ).toBeVisible();
    // 경로 키는 이름으로 보이고, 서명 칸이 없다(내부 키 linux:… 도 보이지 않는다).
    for (const name of ["Claude Code", "Codex", "python3.12"]) {
      await expect(agents.getByText(name, { exact: true })).toBeVisible();
    }
    await expect(agents.getByText("서명", { exact: true })).toHaveCount(0);
    await expect(agents.getByText(/linux:/)).toHaveCount(0);
    await expect(
      agents.getByText("/home/me/.local/share/claude/versions/2.1.353"),
    ).toBeVisible();
    await shot(page, "linux-agents-light", { fullPage: true });

    // 다시 읽어도 렌더러는 Linux 다.
    await setTheme(page, "dark");
    await openMcp(page);
    await expect(agents.getByText(/^Linux에서는 서명을/)).toBeVisible();
    await shot(page, "linux-agents-dark", { fullPage: true });
  });
});
