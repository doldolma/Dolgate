const { test, expect } = require("@playwright/test");
const { execFile, spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { promisify } = require("node:util");
const { addHost, editHost, freePort, goTo, hostCard, loadCredential, startApp, startGate } = require("./app");
const { drainCleanups, killAndWait, mkdtemp, os, path, removeFixtureDir, trackCleanup } = require("./helpers");

/**
 * 같은 계정으로 로그인한 앱 둘이 서로 맞춰지는가. 서버는 이 저장소의 것(services/sync-api)을 빌드해 이 컴퓨터에 띄운다.
 *
 * 앱 코드만으로 여러 기기를 흉내 내는 시험은 src/main/team-sync.e2e.test.ts 에 있다. 여기서는 화면까지 본다.
 */
test.describe("동기화", () => {
  test.afterEach(drainCleanups);

  let binary;
  test.beforeAll(async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dolgate-e2e-server-"));
    binary = path.join(dir, process.platform === "win32" ? "sync-api.exe" : "sync-api");
    await promisify(execFile)("go", ["build", "-ldflags", "-X main.listenHost=127.0.0.1", "-o", binary, "./cmd/api"], {
      cwd: path.resolve(__dirname, "../../../services/sync-api"),
    });
  });
  test.afterAll(() => removeFixtureDir(path.dirname(binary)));

  /** 서버를 띄우고 계정을 하나 만든다. device() 는 그 계정으로 로그인한 앱을 켠다. 앱마다 서버와의 사이에 문이 있다. */
  async function startServer() {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dolgate-e2e-sync-"));
    trackCleanup(() => removeFixtureDir(dir));
    const port = await freePort();
    const server = spawn(binary, [], {
      cwd: dir,
      env: { ...process.env, PORT: String(port), DATABASE_URL: `file:${path.join(dir, "sync.db")}`, AUTH_SIGNING_PRIVATE_KEY_PATH: path.join(dir, "signing.pem") },
      stdio: "ignore",
    });
    trackCleanup(() => killAndWait(server));
    const login = { email: "sync@example.test", password: randomBytes(12).toString("hex") };
    const passphrase = randomBytes(12).toString("hex");
    const call = async (pathname, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Dolgate-Client": "desktop", "X-Dolgate-Client-Version": "1.10.2" },
        body: JSON.stringify(body),
      });
      expect(response.ok, pathname).toBe(true);
      return response.json();
    };
    await expect.poll(() => fetch(`http://127.0.0.1:${port}/healthz`).then((response) => response.ok, () => false), { timeout: 30_000 }).toBe(true);
    await call("/auth/signup", login);
    return async function device() {
      const { tokens } = await call("/auth/login", login);
      const gate = await startGate(port);
      const opened = await startApp({ settings: { serverUrlOverride: `http://127.0.0.1:${gate.port}` }, account: { refreshToken: tokens.refreshToken, passphrase } });
      return Object.assign(opened, { gate });
    };
  }

  async function rename(page, label, next) {
    const editor = await editHost(page, label);
    await editor.getByRole("textbox", { name: "Label" }).fill(next);
    await editor.getByRole("button", { name: "저장", exact: true }).click();
    await expect(hostCard(page, next)).toBeVisible();
  }

  async function deleteHost(page, label) {
    await hostCard(page, label).click({ button: "right" });
    await page.getByRole("button", { name: "삭제", exact: true }).last().click();
    await page.getByRole("dialog").getByRole("button", { name: "삭제", exact: true }).click();
    await expect(hostCard(page, label)).toHaveCount(0);
  }

  test("한쪽에서 만들고 고치고 지운 것이 다른 쪽에도 그대로 된다", async () => {
    const device = await startServer();
    const mine = await device();
    await addHost(mine.page, { label: "함께 보는 서버" }, { password: "pw-1" });
    const other = await device();
    await expect(hostCard(other.page, "함께 보는 서버")).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => loadCredential(other.page, "함께 보는 서버")).toMatchObject({ password: "pw-1" });

    await rename(other.page, "함께 보는 서버", "이름 바꾼 서버");
    await expect(hostCard(mine.page, "이름 바꾼 서버")).toBeVisible({ timeout: 20_000 });

    await deleteHost(mine.page, "이름 바꾼 서버");
    await expect(hostCard(other.page, "이름 바꾼 서버")).toHaveCount(0, { timeout: 20_000 });
  });

  test("끊긴 동안 서로 다른 것을 고치면 이어진 뒤 둘 다 남고, 다시 켜도 그대로다", async () => {
    const device = await startServer();
    const mine = await device();
    await addHost(mine.page, { label: "하나" }, { password: "pw-1" });
    await addHost(mine.page, { label: "둘" }, { password: "pw-2" });
    const other = await device();
    await expect(hostCard(other.page, "둘")).toBeVisible({ timeout: 20_000 });

    other.gate.refuse();
    await rename(other.page, "하나", "끊긴 쪽에서 고침");
    await addHost(other.page, { label: "끊긴 쪽에서 만듦" }, { password: "pw-3" });
    await rename(mine.page, "둘", "이어진 쪽에서 고침");
    other.gate.open();
    for (const { page } of [mine, other]) {
      for (const label of ["끊긴 쪽에서 고침", "끊긴 쪽에서 만듦", "이어진 쪽에서 고침"]) {
        await expect(hostCard(page, label)).toBeVisible({ timeout: 40_000 });
      }
    }
    await expect.poll(() => loadCredential(mine.page, "끊긴 쪽에서 만듦")).toMatchObject({ password: "pw-3" });
    for (const opened of [mine, other]) {
      const page = await opened.reopen();
      await expect(hostCard(page, "끊긴 쪽에서 만듦")).toBeVisible();
      expect(await page.evaluate(() => window.dolssh.hosts.list().then((hosts) => hosts.map((host) => host.label).sort()))).toEqual(
        ["끊긴 쪽에서 고침", "끊긴 쪽에서 만듦", "이어진 쪽에서 고침"].sort(),
      );
    }
  });

  test("지운 것을 다른 쪽의 변경 이력에서 복원하면 두 쪽에 모두 돌아온다", async () => {
    const device = await startServer();
    const mine = await device();
    await addHost(mine.page, { label: "지웠다 살릴 서버" }, { password: "pw-1" });
    const other = await device();
    await expect(hostCard(other.page, "지웠다 살릴 서버")).toBeVisible({ timeout: 20_000 });
    await deleteHost(mine.page, "지웠다 살릴 서버");
    await expect(hostCard(other.page, "지웠다 살릴 서버")).toHaveCount(0, { timeout: 20_000 });

    const logs = await goTo(other.page, "Logs");
    await logs.getByRole("tab", { name: "Changes" }).click();
    // 호스트를 복원하면 그 호스트가 쓰던 비밀번호도 함께 돌아온다.
    await logs.getByRole("article").filter({ hasText: "호스트를 삭제했습니다" }).getByRole("button", { name: "복원", exact: true }).click();
    await expect(hostCard(mine.page, "지웠다 살릴 서버")).toBeVisible({ timeout: 20_000 });
    await other.page.getByRole("button", { name: "Hosts", exact: true }).click();
    await expect(hostCard(other.page, "지웠다 살릴 서버")).toBeVisible();
    for (const { page } of [mine, other]) {
      await expect.poll(() => loadCredential(page, "지웠다 살릴 서버"), { timeout: 20_000 }).toMatchObject({ password: "pw-1" });
    }
  });
});
