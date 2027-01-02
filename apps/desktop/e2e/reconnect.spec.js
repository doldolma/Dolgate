const { test, expect } = require("@playwright/test");
const net = require("node:net");
const { addHost, connect, freePort, goTo, hostCard, sessionOutputs, startApp, startGate } = require("./app");
const { drainCleanups, mkdtemp, os, path, removeFixtureDir, startFakeSshd, trackCleanup } = require("./helpers");

/** 연결이 끊겼을 때. 서버는 그대로 두고 앱과 서버 사이의 문(startGate)만 여닫는다. */
test.describe("끊김", () => {
  test.afterEach(drainCleanups);

  /** 문 뒤에 있는 서버. shell 이면 진짜 셸을 준다. */
  async function startServer({ shell = false, relay = false } = {}) {
    let root;
    if (shell) {
      root = await mkdtemp(path.join(os.tmpdir(), "dolgate-e2e-home-"));
      trackCleanup(() => removeFixtureDir(root));
    }
    const sshd = await startFakeSshd({ user: "test", password: "pw", root, relay });
    return startGate(sshd.port);
  }

  test("뒤에 있던 탭은 다시 붙어도 앞으로 나오지 않고, 치던 글은 보던 탭에 들어간다", async () => {
    test.skip(process.platform === "win32", "시험 서버의 셸은 bash 다");
    const [front, back] = [await startServer({ shell: true }), await startServer({ shell: true })];
    const { page } = await startApp();
    await addHost(page, { label: "보던 탭", port: front.port }, { password: "pw" });
    await addHost(page, { label: "뒤 탭", port: back.port }, { password: "pw" });
    await connect(page, "보던 탭", "$ ");
    await connect(page, "뒤 탭", "$ ");
    await page.getByRole("button", { name: "보던 탭 세션으로 이동" }).click();

    await page.keyboard.type("echo one-");
    back.cut();
    await expect.poll(async () => (await sessionOutputs(page))[2], { timeout: 15_000 }).toContain("$ ");
    await page.keyboard.type("$((40+2))\n");
    await expect.poll(async () => (await sessionOutputs(page))[0]).toContain("one-42");
    expect((await sessionOutputs(page)).slice(1).join()).not.toContain("42");
  });

  test("포트 포워딩은 끊겨도 저절로 다시 붙는다", async () => {
    const echo = net.createServer((socket) => socket.on("error", () => undefined).pipe(socket));
    await new Promise((resolve) => echo.listen(0, "127.0.0.1", resolve));
    trackCleanup(() => new Promise((resolve) => echo.close(resolve)));
    const gate = await startServer({ relay: true });
    const { page } = await startApp();
    await addHost(page, { label: "경유 서버", port: gate.port }, { password: "pw" });
    await connect(page, "경유 서버", "READY");
    const port = await freePort();
    await page.evaluate(async ([bindPort, targetPort]) => {
      const [host] = await window.dolssh.hosts.list();
      await window.dolssh.portForwards.create({
        label: "되돌려 주는 서버", hostId: host.id, transport: "ssh", mode: "local", bindAddress: "127.0.0.1", bindPort, targetHost: "127.0.0.1", targetPort,
      });
    }, [port, echo.address().port]);
    await page.reload();
    const rule = (await goTo(page, "Port Forwarding")).getByRole("article").filter({ hasText: "되돌려 주는 서버" });
    await rule.getByRole("button", { name: "시작" }).click();
    await expect(rule).toContainText("Running");
    await expect.poll(() => roundTrip(port)).toBe("ping");
    gate.cut();
    await expect.poll(() => roundTrip(port), { timeout: 15_000 }).toBe("ping");
  });

  /** 포트에 보낸 말이 그대로 돌아오는가. */
  function roundTrip(port) {
    return new Promise((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.write("ping"));
      socket.setTimeout(1_000, () => socket.destroy());
      socket.on("data", (data) => resolve(String(data)) || socket.destroy());
      socket.on("error", () => undefined);
      socket.on("close", () => resolve(""));
    });
  }

  test("답이 없는 서버는 기다리다 실패로 알리고, 닫으면 연결도 놓는다", async () => {
    const gate = await startServer();
    gate.freeze();
    const { page } = await startApp();
    await addHost(page, { label: "말 없는 서버", port: gate.port }, { password: "pw" });
    await hostCard(page, "말 없는 서버").dblclick();
    await expect.poll(gate.connections).toBe(1);
    await expect(page.getByRole("alertdialog")).toBeVisible({ timeout: 20_000 });
    await expect.poll(gate.connections).toBe(0);
  });
});
