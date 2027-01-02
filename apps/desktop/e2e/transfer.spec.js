const { test, expect } = require("@playwright/test");
const { mkdir, readdir, readFile, writeFile } = require("node:fs/promises");
const { answerFileDialogs, hostCard, startApp } = require("./app");
const { everything, makeEverything } = require("./everything");
const { drainCleanups, mkdtemp, os, path, removeFixtureDir, trackCleanup } = require("./helpers");

/** 내보낸 파일을 아무것도 없는 다른 앱에서 가져와, 연결에 필요한 것이 그대로 옮겨졌는지 본다. */
test.describe("내보내기와 가져오기", () => {
  test.afterEach(drainCleanups);

  const passphrase = "내보내기 암호 1";

  /** 모두 골라 내보낸다. */
  async function exportAll(from, file) {
    await answerFileDialogs(from, { save: file });
    const cards = from.page.getByTestId("host-browser-content").locator('[data-host-card="true"]');
    for (let index = 0; index < (await cards.count()); index += 1) {
      await cards.nth(index).click(index ? { modifiers: ["ControlOrMeta"] } : {});
    }
    await from.page.getByTestId("host-browser-content").getByRole("button", { name: /작업대/ }).first().click({ modifiers: ["ControlOrMeta"] });
    await cards.first().click({ button: "right" });
    await from.page.getByRole("button", { name: /^내보내기/ }).last().click();
    const dialog = from.page.getByRole("dialog", { name: "선택한 항목 내보내기" });
    await dialog.getByRole("textbox", { name: "암호", exact: true }).fill(passphrase);
    await dialog.getByRole("textbox", { name: "암호 확인" }).fill(passphrase);
    await dialog.getByRole("button", { name: "내보내기", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  }

  /** 파일을 골라 암호를 넣고 내용을 확인하는 데까지 간다. */
  async function openFile(into, file, password) {
    await answerFileDialogs(into, { open: [file] });
    await into.page.getByRole("button", { name: "Open import menu" }).click();
    await into.page.getByRole("menuitem", { name: "Import Dolgate" }).click();
    const dialog = into.page.getByRole("dialog", { name: "Dolgate 파일 가져오기" });
    await dialog.getByRole("button", { name: "파일 선택" }).click();
    await dialog.getByRole("textbox", { name: "내보내기 암호" }).fill(password);
    await dialog.getByRole("button", { name: "내용 확인" }).click();
    return dialog;
  }

  test("모두 내보내 다른 앱에서 가져오면 그대로다", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dolgate-e2e-export-"));
    trackCleanup(() => removeFixtureDir(dir));
    const file = path.join(dir, "내보낸 것.dolgate");
    const from = await startApp();
    await makeEverything(from.page);
    await from.page.reload();
    await expect(hostCard(from.page, "한글 서버")).toBeVisible();
    const before = await everything(from.page);
    await exportAll(from, file);
    // 비밀번호가 파일에 그대로 보이면 안 된다.
    expect(await readFile(file, "utf8")).not.toMatch(/rdp-1|vnc-1|한글 서버|srv\.example/);

    const into = await startApp();
    const dialog = await openFile(into, file, passphrase);
    await dialog.getByRole("button", { name: "가져오기", exact: true }).click();
    await expect(hostCard(into.page, "한글 서버")).toBeVisible();
    expect(await everything(into.page)).toEqual(before);
  });

  test("암호가 틀리거나 파일이 상했으면 까닭을 알리고 아무것도 넣지 않는다", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dolgate-e2e-export-"));
    trackCleanup(() => removeFixtureDir(dir));
    const file = path.join(dir, "하나.dolgate");
    const from = await startApp();
    await from.page.evaluate(() => window.dolssh.hosts.create({ kind: "ssh", label: "하나", hostname: "10.0.0.1", port: 22, username: "u", authType: "password", groupName: null, tags: [] }, { password: "pw" }));
    await answerFileDialogs(from, { save: file });
    await from.page.evaluate(async (password) => window.dolssh.hostTransfer.exportSelection({ hostIds: (await window.dolssh.hosts.list()).map((host) => host.id), format: "dolgate", password }), passphrase);
    const into = await startApp();
    const dialog = await openFile(into, file, "틀린 암호");
    const refused = dialog.getByText("암호가 올바르지 않거나 파일이 손상되었습니다.");
    await expect(refused).toBeVisible();
    await dialog.getByRole("textbox", { name: "내보내기 암호" }).fill(passphrase);
    await dialog.getByRole("button", { name: "내용 확인" }).click();
    await expect(dialog.getByText("가져올 준비가 됐습니다")).toBeVisible();

    const raw = await readFile(file);
    raw[raw.length - 20] ^= 1;
    await writeFile(file, raw);
    await dialog.getByRole("button", { name: "Dolgate 가져오기 닫기" }).click();
    await openFile(into, file, passphrase);
    await expect(refused).toBeVisible();
    expect(await into.page.evaluate(() => window.dolssh.hosts.list())).toEqual([]);
  });

  /** 도우미가 Termius 자료를 복사해 자기 userData 로 읽는다. 윈도우에서는 그 사본이 임시 폴더에 늘 남던 적이 있다. */
  test("Termius 에서 읽고 나면 그 자료의 사본을 남기지 않는다", async () => {
    test.skip(process.platform === "linux", "Termius 가져오기는 맥과 윈도우에만 있다");
    const dir = await mkdtemp(path.join(os.tmpdir(), "dolgate-e2e-termius-"));
    trackCleanup(() => removeFixtureDir(dir));
    // 가짜 Termius. 도우미가 부르는 것만 있고 자료는 비어 있다.
    const fake = { "data/Preferences": "{}", "libtermius/index.js": "exports.crypto = {};", "keytar/index.js": "exports.getPassword = async () => null;" };
    for (const [name, text] of Object.entries(fake)) {
      await mkdir(path.join(dir, path.dirname(name)), { recursive: true });
      await writeFile(path.join(dir, name), text);
    }
    const app = await startApp({
      env: {
        TEMP: dir, TMP: dir, TMPDIR: dir, TERMIUS_EXECUTABLE_PATH: process.execPath,
        TERMIUS_DATA_DIR: path.join(dir, "data"), TERMIUS_LIB_PATH: path.join(dir, "libtermius"), TERMIUS_KEYTAR_PATH: path.join(dir, "keytar"),
      },
    });
    await app.page.getByRole("button", { name: "Open import menu" }).click();
    await app.page.getByRole("menuitem", { name: "Import from Termius" }).click();
    // 도우미가 끝까지 돌아야 나오는 글이다.
    await expect(app.page.getByText("가져올 그룹이나 호스트를 찾지 못했습니다")).toBeVisible({ timeout: 30_000 });
    expect((await readdir(dir)).filter((name) => name.startsWith("dolssh-termius-"))).toEqual([]);
  });
});
