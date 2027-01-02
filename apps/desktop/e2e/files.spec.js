const { test, expect } = require("@playwright/test");
const { mkdir, readdir, readFile, realpath, rmdir, symlink, truncate, writeFile } = require("node:fs/promises");
const { addHost, startApp, startGate } = require("./app");
const { drainCleanups, mkdtemp, os, path, removeFixtureDir, startFakeSshd, trackCleanup } = require("./helpers");

/**
 * SFTP 화면. 왼쪽은 이 컴퓨터, 오른쪽은 시험 서버이고 둘 다 임시 폴더 하나씩이다.
 * 화면에 보이는 것만 믿지 않고, 두 폴더에 실제로 무엇이 있는지를 본다.
 */
test.describe("파일", () => {
  test.skip(process.platform === "win32", "시험 서버의 SFTP 는 윈도우에서 돌지 않는다");
  test.afterEach(drainCleanups);

  /** 두 폴더에 파일을 놓고 SFTP 화면을 연다. 값이 문자열이면 파일, 객체면 폴더다. */
  async function openSftp({ local = {}, remote = {} } = {}) {
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "dolgate-e2e-files-")));
    trackCleanup(() => removeFixtureDir(base));
    const folders = { local: path.join(base, "local"), remote: path.join(base, "remote") };
    await place(folders.local, local);
    await place(folders.remote, remote);
    const sshd = await startFakeSshd({ user: "test", password: "pw", root: folders.remote });
    const gate = await startGate(sshd.port);
    const { app, page } = await startApp();
    await app.evaluate(({ app: electron }, home) => electron.setPath("home", home), folders.local);
    await addHost(page, { label: "파일 서버", port: gate.port }, { password: "pw" });
    await page.getByRole("button", { name: "SFTP", exact: true }).click();
    await page.getByLabel("Visible hosts for right pane").locator('[data-host-card="true"]').filter({ hasText: "파일 서버" }).dblclick();
    await page.getByRole("button", { name: "저장 후 계속" }).click();
    await expect(page.getByLabel("SFTP browser right")).toBeVisible();
    return { page, gate, folders };
  }

  async function place(folder, entries) {
    await mkdir(folder, { recursive: true });
    for (const [name, content] of Object.entries(entries)) {
      const target = path.join(folder, name);
      await (typeof content === "string" ? writeFile(target, content) : place(target, content));
    }
  }

  /** place 와 같은 모양으로 읽는다. */
  async function contents(folder) {
    const found = {};
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const target = path.join(folder, entry.name);
      found[entry.name.normalize()] = entry.isDirectory() ? await contents(target) : await readFile(target, "utf8");
    }
    return found;
  }

  const row = (page, side, name) => page.getByLabel(`SFTP browser ${side}`).getByRole("row").filter({ has: page.getByRole("cell", { name, exact: true }) });

  async function select(page, side, names) {
    for (const [index, name] of names.entries()) {
      await row(page, side, name).click(index ? { modifiers: ["ControlOrMeta"] } : {});
    }
  }

  async function menu(page, side, name, item) {
    await row(page, side, name).click({ button: "right" });
    await page.getByRole("menu").getByRole("button", { name: item, exact: true }).click();
  }

  test("새 폴더, 이름 변경: 되면 닫히고, 겹치면 까닭을 알리고 남는다", async () => {
    const { page, folders } = await openSftp({ remote: { "가.txt": "1", "나.txt": "2" } });
    const right = page.getByLabel("SFTP browser right");
    const field = page.getByRole("textbox", { name: /예: uploads|새 이름/ });
    const taken = page.getByRole("alert").filter({ hasText: "같은 이름의 항목이 이미 있습니다." });

    await page.getByRole("button", { name: "새 폴더", exact: true }).last().click();
    await field.fill("가.txt");
    await field.press("Enter");
    await expect(taken).toBeVisible();
    await field.fill("새 자료");
    await expect(taken).toHaveCount(0);
    await field.press("Enter");
    await expect(field).toHaveCount(0);
    await expect(right.getByRole("cell", { name: "새 자료", exact: true })).toBeVisible();

    await menu(page, "right", "가.txt", "이름 변경");
    await field.fill("나.txt");
    await field.press("Enter");
    await expect(taken).toBeVisible();
    await field.fill("다.txt");
    await field.press("Enter");
    await expect(field).toHaveCount(0);
    await expect(right.getByRole("cell", { name: "다.txt", exact: true })).toBeVisible();
    expect(await contents(folders.remote)).toEqual({ "나.txt": "2", "다.txt": "1", "새 자료": {} });
  });

  test("링크가 든 폴더를 지워도 링크가 가리키는 쪽은 남는다", async () => {
    const { page, folders } = await openSftp({ remote: { 지울것: { "안.txt": "1" }, 남길것: { "밖.txt": "2" } } });
    await symlink(folders.remote + "/남길것", folders.remote + "/지울것/링크");
    await menu(page, "right", "지울것", "삭제");
    await page.getByRole("dialog", { name: /지울것/ }).getByRole("button", { name: "삭제", exact: true }).click();
    await expect(row(page, "right", "지울것")).toHaveCount(0);
    expect(await contents(folders.remote)).toEqual({ 남길것: { "밖.txt": "2" } });
  });

  test("올리고 받기: 빈 파일, 한글 이름, 폴더가 그대로 간다", async () => {
    const files = { "빈 파일.txt": "", "한글 이름.txt": "내용\n", 폴더: { 안쪽: { "깊은 파일.bin": "x".repeat(300_000) }, 빈폴더: {} } };
    const { page, folders } = await openSftp({ local: files, remote: { "서버에만.txt": "s" } });
    await select(page, "left", Object.keys(files));
    await page.getByRole("button", { name: "Transfer selection from left pane to right pane" }).click();
    await expect.poll(() => contents(folders.remote)).toEqual({ ...files, "서버에만.txt": "s" });
    await select(page, "right", ["서버에만.txt"]);
    await page.getByRole("button", { name: "Transfer selection from right pane to left pane" }).click();
    await expect.poll(() => contents(folders.local)).toEqual({ ...files, "서버에만.txt": "s" });
  });

  for (const [answer, expected] of [
    ["건너뛰기", { "같은.txt": "서버", "다른.txt": "새것" }],
    ["덮어쓰기", { "같은.txt": "여기", "다른.txt": "새것" }],
    ["이름 바꿔 저장", { "같은.txt": "서버", "같은 copy.txt": "여기", "다른.txt": "새것" }],
  ]) {
    test(`이름이 겹치면 묻는다: ${answer}`, async () => {
      const { page, folders } = await openSftp({ local: { "같은.txt": "여기", "다른.txt": "새것" }, remote: { "같은.txt": "서버" } });
      await select(page, "left", ["같은.txt", "다른.txt"]);
      await page.getByRole("button", { name: "Transfer selection from left pane to right pane" }).click();
      await page.getByRole("button", { name: answer, exact: true }).click();
      await expect.poll(() => contents(folders.remote)).toEqual(expected);
    });
  }

  test("받을 폴더가 그 사이 지워졌으면 전송하지 못한다고 알린다", async () => {
    const { page, folders } = await openSftp({ local: { "올릴 것.txt": "1" }, remote: { "받을 곳": {} } });
    await row(page, "right", "받을 곳").dblclick();
    await expect(row(page, "right", "받을 곳")).toHaveCount(0);
    await rmdir(path.join(folders.remote, "받을 곳"));
    await select(page, "left", ["올릴 것.txt"]);
    await page.getByRole("button", { name: "Transfer selection from left pane to right pane" }).click();
    await expect(page.getByText("폴더를 찾을 수 없습니다")).toBeVisible();
  });

  /** 오래 걸리는 전송을 시작한다. 자리만 잡은 파일이라 디스크는 쓰지 않는다. */
  async function startLongUpload({ page, folders }) {
    await truncate(path.join(folders.local, "큰 파일.bin"), 4_000_000_000);
    await select(page, "left", ["큰 파일.bin"]);
    await page.getByRole("button", { name: "Transfer selection from left pane to right pane" }).click();
    await expect.poll(() => readdir(folders.remote)).toHaveLength(1);
  }

  test("전송을 취소하면 서버에 남기는 것이 없다", async () => {
    const sftp = await openSftp({ local: { "큰 파일.bin": "" } });
    await startLongUpload(sftp);
    await sftp.page.getByRole("button", { name: "취소", exact: true }).click();
    await expect(sftp.page.getByText("취소됨")).toBeVisible();
    await expect.poll(() => readdir(sftp.folders.remote)).toEqual([]);
  });

  test("멈춘 전송도 바로 취소되고, 서버가 돌아오면 다시 올릴 수 있다", async () => {
    const sftp = await openSftp({ local: { "큰 파일.bin": "", "작은 파일.txt": "작다" } });
    await startLongUpload(sftp);
    sftp.gate.freeze();
    await sftp.page.getByRole("button", { name: "취소", exact: true }).click();
    await expect(sftp.page.getByText("취소됨")).toBeVisible();
    sftp.gate.open();
    // 끊긴 것을 알면 뒤에서 다시 붙는다.
    await sftp.page.getByRole("button", { name: "새로고침", exact: true }).last().click();
    await expect.poll(sftp.gate.connections).toBe(1);
    await select(sftp.page, "left", ["작은 파일.txt"]);
    await sftp.page.getByRole("button", { name: "Transfer selection from left pane to right pane" }).click();
    await expect.poll(() => contents(sftp.folders.remote)).toEqual({ "작은 파일.txt": "작다" });
  });
});
