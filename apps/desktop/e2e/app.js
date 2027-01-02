const { expect } = require("@playwright/test");
const { cp, mkdir, writeFile } = require("node:fs/promises");
const net = require("node:net");
const {
  createFakeAuthSessionJson,
  launchDesktop,
  mkdtemp,
  os,
  path,
  removeFixtureDir,
  trackCleanup,
  writeDesktopState,
} = require("./helpers");

const READY_TIMEOUT = 30_000;

/** 시험용 앱 하나. 데이터 폴더를 들고 있어 껐다 켤 수 있다 — 저장한 것이 정말 남았는지는 다시 켜 봐야 안다. */
class TestApp {
  constructor(dir, { env, account }) {
    this.dir = dir;
    this.env = env;
    this.account = account;
    this.app = null;
    this.page = null;
  }

  async open() {
    this.app = await launchDesktop({
      DOLSSH_USER_DATA_DIR: this.dir,
      ...(this.account ? {} : { DOLSSH_E2E_AUTH_SESSION_JSON: createFakeAuthSessionJson(), DOLSSH_E2E_DISABLE_SYNC: "1" }),
      DOLSSH_E2E_CAPTURE_TERMINAL: "1",
      // 이 컴퓨터의 Claude Code·Codex 설정을 읽지 않게 한다.
      CLAUDE_CONFIG_DIR: path.join(this.dir, "claude"),
      CODEX_HOME: path.join(this.dir, "codex"),
      ...this.env,
    });
    this.page = await this.app.firstWindow();
    // 없는 것을 기다리느라 시험 시간을 다 쓰지 않는다.
    this.page.setDefaultTimeout(10_000);
    const home = this.page.getByRole("button", { name: "New Host", exact: true });
    if (this.account) {
      const locked = this.page.getByRole("textbox", { name: "동기화 암호", exact: true });
      await expect(home.or(locked)).toBeVisible({ timeout: READY_TIMEOUT });
      if (await locked.isVisible()) {
        await this.unlock(locked);
      }
    }
    await expect(home).toBeVisible({ timeout: READY_TIMEOUT });
    return this.page;
  }

  /** 동기화 암호를 처음 정하거나(두 번 적는다), 정해 둔 암호로 연다. */
  async unlock(field) {
    await field.fill(this.account.passphrase);
    const again = this.page.getByRole("textbox", { name: "동기화 암호 확인" });
    if (await again.isVisible()) {
      await again.fill(this.account.passphrase);
    }
    await this.page.getByRole("button", { name: /^(동기화 시작|잠금 해제)$/ }).click();
  }

  /** 사용자가 끄듯이 끈다. 저장이 남아 있으면 마치고 꺼진다. */
  async quit() {
    const gone = new Promise((resolve) => this.app.process().once("exit", resolve));
    await this.app.evaluate(({ app }) => app.quit()).catch(() => undefined);
    await gone;
    this.app = null;
  }

  /** 강제로 끈다 — 정전이나 강제 종료처럼 아무것도 마치지 못한다. */
  async kill() {
    const gone = new Promise((resolve) => this.app.process().once("exit", resolve));
    // 윈도우에서 process() 는 앱이 아니라 앱을 띄운 cmd.exe 다.
    process.kill(await this.app.evaluate(() => process.pid), "SIGKILL");
    await gone;
    this.app = null;
  }

  async reopen() {
    if (this.app) {
      await this.quit();
    }
    return this.open();
  }
}

/**
 * 빈 앱을 켠다. settings 는 상태 파일의 설정에 얹고, env 는 켤 때마다 준다.
 *
 * 로그인한 상태로 켜지고 동기화는 꺼 둔다. 서버 주소는 아무도 듣지 않는 곳이다 — 시험이 운영 서버로 나가지 않는다.
 * 시험 서버의 account({ refreshToken, passphrase })를 주면 그 계정으로 정말 동기화한다. storage 는 저장해 둔 데이터 폴더다.
 */
async function startApp({ settings = {}, env = {}, state = {}, account, storage } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dolgate-e2e-"));
  const allSettings = { language: "ko", serverUrlOverride: "http://127.0.0.1:9", ...settings };
  if (storage) {
    await cp(storage, path.join(dir, "storage"), { recursive: true });
  } else if (account) {
    await mkdir(path.join(dir, "storage"));
    await writeFile(path.join(dir, "storage", "state.json"), JSON.stringify({
      settings: allSettings,
      auth: { status: "authenticated" },
      secure: { refreshToken: { encrypted: false, value: Buffer.from(account.refreshToken).toString("base64") } },
    }));
  } else {
    await writeDesktopState(dir, { hosts: [], knownHosts: [], ...state, settings: allSettings });
  }
  const opened = new TestApp(dir, { env, account });
  trackCleanup(async () => {
    await opened.app?.close();
    await removeFixtureDir(dir);
  });
  await opened.open();
  return opened;
}

/** 열려 있는 호스트 편집창. */
const hostEditor = (page) => page.getByRole("complementary").filter({ has: page.getByRole("button", { name: "Close host editor" }) }).last();

/** 새 호스트 창을 연다. */
async function newHost(page, kind = "SSH") {
  await page.getByRole("button", { name: "New Host", exact: true }).click();
  const editor = hostEditor(page);
  await editor.getByRole("button", { name: kind, exact: true }).click();
  return editor;
}

/** 있는 호스트의 편집창을 연다. */
async function editHost(page, label) {
  await hostCard(page, label).click();
  await page.getByRole("button", { name: "Edit Host", exact: true }).click();
  return hostEditor(page);
}

/** 사이드바에서 그 화면으로 간다. 다른 화면에 있었으면 홈을 거친다. */
async function goTo(page, section) {
  const home = page.getByRole("button", { name: "Hosts", exact: true });
  if (await home.isVisible()) {
    await home.click();
  }
  await page.getByRole("button", { name: section, exact: true }).click();
  return page.getByRole("main");
}

async function openSettings(page, tab) {
  const settings = await goTo(page, "Settings");
  await settings.getByRole("tab", { name: tab, exact: true }).click();
  return settings;
}

/** 저장된 인증 정보. 화면에는 비밀번호가 다시 나오지 않으므로 앱에 묻는다. */
function loadCredential(page, label) {
  return page.evaluate(async (wanted) => {
    const host = (await window.dolssh.hosts.list()).find((candidate) => candidate.label === wanted);
    return host?.secretRef ? window.dolssh.keychain.load(host.secretRef) : null;
  }, label);
}

/** OS 의 파일 창이 이것을 고른 것처럼 답하게 한다. 파일 창 자체는 시험하지 않는다. */
async function answerFileDialogs(app, { open = [], save = "" }) {
  await app.app.evaluate(({ dialog }, answer) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: answer.open });
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: answer.save });
  }, { open, save });
}

/** 화면을 거치지 않고 호스트를 만든다. 호스트를 만드는 화면이 시험 대상이 아닐 때 쓴다. */
async function addHost(page, draft, secrets) {
  await page.evaluate(
    ([host, secret]) => window.dolssh.hosts.create(host, secret),
    [
      {
        kind: "ssh", hostname: "127.0.0.1", port: 9, username: "test", authType: "password",
        groupName: null, tags: [], terminalThemeId: null, ...draft,
      },
      secrets,
    ],
  );
  await page.reload();
  await expect(hostCard(page, draft.label)).toBeVisible({ timeout: READY_TIMEOUT });
}

/** 홈의 호스트 카드. SFTP 화면에도 같은 카드가 있다(가려져 있어도 문서에는 있다). */
function hostCard(page, label) {
  return page.getByTestId("host-browser-content").locator('[data-host-card="true"]').filter({ hasText: label });
}

/** 홈에서 호스트를 더블클릭해 붙는다. 처음 보는 서버면 키를 저장한다. 그 탭에 ready 가 찍힐 때까지 기다린다. */
async function connect(page, label, ready) {
  await page.getByRole("button", { name: "Home", exact: true }).click();
  const before = (await sessionOutputs(page)).length;
  await hostCard(page, label).dblclick();
  const trust = page.getByRole("dialog", { name: "새 호스트 키를 확인해 주세요." }).getByRole("button", { name: "저장 후 계속" });
  await expect(async () => {
    if (await trust.isVisible()) {
      await trust.click();
    }
    expect((await sessionOutputs(page))[before]).toContain(ready);
  }).toPass({ timeout: READY_TIMEOUT });
}

/** 세션마다 지금까지 받은 글. 붙은 차례대로이고, 다시 붙으면 새 세션이 된다. */
const sessionOutputs = (page) => page.evaluate(() => Object.values(window.__dolsshE2E.getTerminalOutputs()));

/** 지금 아무도 쓰지 않는 포트. */
function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/**
 * 앱과 서버 사이의 문. 서버는 그대로 둔 채 연결만 끊거나(cut), 더 받지 않거나(refuse), 받은 것을 버려 서로 답이 없게
 * (freeze) 할 수 있다. open 이면 다시 흐른다. 포트는 내내 같다.
 */
async function startGate(port, host = "127.0.0.1") {
  const pairs = new Set();
  let mode = "open";
  const server = net.createServer((client) => {
    gate.accepted += 1;
    if (mode === "refuse") {
      client.destroy();
      return;
    }
    const upstream = net.connect(port, host);
    const pair = { client, upstream };
    pairs.add(pair);
    const end = () => {
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      from.on("error", end);
      from.on("close", end);
      from.on("data", (data) => {
        if (mode !== "freeze" && !to.write(data)) {
          from.pause();
          to.once("drain", () => from.resume());
        }
      });
      from.on("end", () => mode === "freeze" || to.end());
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const gate = {
    host: "127.0.0.1",
    port: server.address().port,
    /** 지금까지 받은 연결 수와 지금 살아 있는 연결 수. */
    accepted: 0,
    connections: () => pairs.size,
    cut() {
      for (const { client, upstream } of pairs) {
        client.destroy();
        upstream.destroy();
      }
    },
    refuse() {
      mode = "refuse";
      gate.cut();
    },
    freeze() {
      mode = "freeze";
    },
    open() {
      if (mode === "freeze") {
        gate.cut();
      }
      mode = "open";
    },
  };
  trackCleanup(async () => {
    gate.cut();
    await new Promise((resolve) => server.close(resolve));
  });
  return gate;
}

module.exports = { addHost, answerFileDialogs, connect, editHost, freePort, goTo, hostCard, loadCredential, newHost, openSettings, sessionOutputs, startApp, startGate };
