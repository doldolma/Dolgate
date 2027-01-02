const { test, expect } = require("@playwright/test");
const { chmod, readFile } = require("node:fs/promises");
const { addHost, editHost, hostCard, loadCredential, newHost, startApp } = require("./app");
const { everything } = require("./everything");
const { drainCleanups, path, trackCleanup } = require("./helpers");

/**
 * 저장한 것이 정말 남는가를 앱을 껐다 켜서 본다.
 *
 * 비밀번호는 OS 보안 저장소로 잠근 뒤에 파일에 적는다. 잠그는 동안은 아직 파일에 없으므로, 바로 꺼도 마치고 꺼지는지와
 * "저장됨" 이라고 나온 뒤에는 어떻게 꺼져도 남는지를 함께 본다.
 */
test.describe("저장", () => {
  test.afterEach(drainCleanups);

  const draft = { kind: "ssh", hostname: "db.example.test", port: 22, username: "ubuntu", authType: "password", groupName: null, tags: [], terminalThemeId: null };

  test("화면에서 만든 호스트와 비밀번호가 다시 켜도 있다", async () => {
    const app = await startApp();
    const editor = await newHost(app.page);
    await editor.getByRole("textbox", { name: "Label" }).fill("웹 서버");
    await editor.getByRole("textbox", { name: "호스트 이름" }).fill("web.example.test");
    await editor.getByRole("textbox", { name: "사용자 이름" }).fill("ubuntu");
    await editor.getByRole("textbox", { name: "비밀번호", exact: true }).fill("비밀 번호 1!");
    await editor.getByRole("button", { name: "Create Host" }).click();
    await expect(hostCard(app.page, "웹 서버")).toBeVisible();
    const page = await app.reopen();
    await expect(hostCard(page, "웹 서버")).toBeVisible();
    expect(await loadCredential(page, "웹 서버")).toMatchObject({ password: "비밀 번호 1!" });
  });

  test("저장하자마자 꺼도 남는다", async () => {
    const app = await startApp();
    // 답을 기다리지 않고 바로 끈다.
    await app.page.evaluate(([host, secrets]) => void window.dolssh.hosts.create(host, secrets), [{ ...draft, label: "끄기 직전" }, { password: "pw-1" }]);
    const page = await app.reopen();
    await expect(hostCard(page, "끄기 직전")).toBeVisible();
    expect(await loadCredential(page, "끄기 직전")).toMatchObject({ password: "pw-1" });
  });

  /**
   * 윈도우의 Electron 은 비밀번호를 잠그는 열쇠를 처음 켠 지 10초쯤 뒤에, 또는 정상으로 끌 때 파일에 적는다. 그 전에 강제로 꺼지면
   * 비밀번호를 잃는 것은 그대로 두기로 했다. 그래서 한 번 껐다 켠 앱에서 본다.
   */
  test("저장됐다는 답을 받은 뒤에는 강제로 꺼져도 남는다", async () => {
    const app = await startApp();
    await app.reopen();
    await app.page.evaluate(([host, secrets]) => window.dolssh.hosts.create(host, secrets), [{ ...draft, label: "강제 종료" }, { password: "pw-2" }]);
    await app.kill();
    const page = await app.open();
    await expect(hostCard(page, "강제 종료")).toBeVisible();
    expect(await loadCredential(page, "강제 종료")).toMatchObject({ password: "pw-2" });
  });

  test("파일에 적지 못하면 그 자리에서 알리고, 입력한 것을 두어 다시 저장할 수 있다", async () => {
    test.skip(process.platform === "win32" || process.getuid() === 0, "폴더 권한으로 쓰기를 막는다");
    const app = await startApp();
    await addHost(app.page, { label: "고칠 호스트" }, { password: "pw-3" });
    const vaults = path.join(app.dir, "storage", "vaults");
    trackCleanup(() => chmod(vaults, 0o755));
    await chmod(vaults, 0o555);
    const failed = (editor) => editor.getByRole("alert").filter({ hasText: "변경 사항을 저장하지 못했습니다" });
    const creating = await newHost(app.page);
    await creating.getByRole("textbox", { name: "Label" }).fill("못 적는 동안");
    await creating.getByRole("textbox", { name: "호스트 이름" }).fill("new.example.test");
    await creating.getByRole("textbox", { name: "사용자 이름" }).fill("ubuntu");
    await creating.getByRole("button", { name: "Create Host" }).click();
    await expect(failed(creating)).toBeVisible();
    await creating.getByRole("button", { name: "Close host editor" }).click();

    const editor = await editHost(app.page, "고칠 호스트");
    const hostname = editor.getByRole("textbox", { name: "호스트 이름" });
    const save = editor.getByRole("button", { name: "저장", exact: true });
    await hostname.fill("moved.example.test");
    await save.click();
    await expect(failed(editor)).toBeVisible();
    await expect(save).toBeEnabled();
    await expect(failed(editor)).toBeVisible();
    await expect(hostname).toHaveValue("moved.example.test");
    await chmod(vaults, 0o755);
    await save.click();
    await expect(editor).toHaveCount(0);
    const page = await app.reopen();
    await expect((await editHost(page, "고칠 호스트")).getByRole("textbox", { name: "호스트 이름" })).toHaveValue("moved.example.test");
    expect(await loadCredential(page, "고칠 호스트")).toMatchObject({ password: "pw-3" });
  });

  /**
   * 업데이트한 사용자의 데이터다. fixtures/data-1.10.2 는 그 형식으로 저장해 둔 것이고(everything.js 가 만든 시험 값, 열쇠는 잠그지
   * 않았다), 형식이 바뀌어 읽지 못하거나 필드를 놓치면 여기서 걸린다. 새 형식으로 다시 만들어 맞추지 말 것.
   */
  test("1.10.2 가 저장한 데이터를 그대로 연다", async () => {
    const storage = path.join(__dirname, "fixtures", "data-1.10.2");
    const { settings, ...records } = JSON.parse(await readFile(path.join(storage, "expected.json"), "utf8"));
    const same = async (page) => {
      expect(await everything(page)).toEqual(records);
      expect(await page.evaluate(() => window.dolssh.settings.get())).toMatchObject(settings);
    };
    const app = await startApp({ storage });
    await same(app.page);
    await same(await app.reopen());
  });
});
