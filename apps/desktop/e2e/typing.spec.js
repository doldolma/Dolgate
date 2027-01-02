const { test, expect } = require("@playwright/test");
const { addHost, goTo, hostCard, loadCredential, newHost, openSettings, startApp } = require("./app");
const { drainCleanups } = require("./helpers");

/**
 * 사람이 치는 대로 들어가는가 — 한 글자씩 치기, Enter 와 Esc, 한글 조합, 겹치는 이름.
 *
 * 값을 한 번에 넣으면(fill) 잡히지 않는 것들이다. 치는 도중의 값이 고쳐지거나 저장되던 적이 있고, 한글을 조합하다 누른 Enter 가
 * 두 번 먹던 적이 있다.
 */
test.describe("입력", () => {
  test.afterEach(drainCleanups);

  const dialog = (page) => page.getByRole("dialog").filter({ visible: true }).last();

  /** 있던 것을 지우고 한 글자씩 친다. */
  async function retype(page, input, text) {
    await input.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.type(text, { delay: 20 });
  }

  /** 한글을 조합하다가 그대로 Enter 를 누른다. 맥은 조합을 끝내는 Enter(229)와 진짜 Enter 를 잇따라 보낸다. */
  async function enterWhileComposing(page, syllable, steps) {
    const cdp = await page.context().newCDPSession(page);
    for (const text of steps) {
      await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    }
    const enter = (type, windowsVirtualKeyCode, text) =>
      cdp.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode, ...(text && { text, unmodifiedText: text }) });
    await Promise.all([
      enter("rawKeyDown", 229),
      cdp.send("Input.insertText", { text: syllable }),
      enter("keyUp", 229),
      ...(process.platform === "darwin" ? [enter("keyDown", 13, "\r"), enter("keyUp", 13)] : []),
    ]);
    if (process.platform !== "darwin") {
      await page.keyboard.press("Enter");
    }
    await cdp.detach();
  }

  test("숫자를 한 글자씩 쳐도 친 값이 들어간다", async () => {
    const app = await startApp();
    const settings = await openSettings(app.page, "General");
    const scrollback = settings.getByRole("spinbutton", { name: "Scrollback" });
    const saved = () => app.page.evaluate(async () => (await window.dolssh.settings.get()).terminalScrollbackLines);
    const before = await saved();
    await retype(app.page, scrollback, "20000");
    // 2000 을 지나는 동안 적용되면 열려 있는 터미널의 지난 출력이 잘린다.
    expect(await saved()).toBe(before);
    await app.page.keyboard.press("Enter");
    await expect.poll(saved).toBe(20000);
    await expect(scrollback).toHaveValue("20000");

    await app.page.getByRole("button", { name: "Hosts", exact: true }).click();
    for (const [kind, port] of [["SSH", "2222"], ["RDP", "5000"], ["VNC", "5901"]]) {
      const editor = await newHost(app.page, kind);
      const input = editor.getByRole("spinbutton", { name: "포트" });
      await retype(app.page, input, port);
      await app.page.keyboard.press("Tab");
      await expect(input, kind).toHaveValue(port);
      await editor.getByRole("button", { name: "Close host editor" }).click();
      const discard = dialog(app.page).getByRole("button", { name: /버리|닫기|취소하고/ });
      if (await discard.first().isVisible().catch(() => false)) {
        await discard.first().click();
      }
    }
  });

  test("비밀번호의 앞뒤 빈칸을 그대로 둔다", async () => {
    const app = await startApp();
    const editor = await newHost(app.page);
    await editor.getByRole("textbox", { name: "Label" }).fill("빈칸");
    await editor.getByRole("textbox", { name: "호스트 이름" }).fill("h.example.test");
    await editor.getByRole("textbox", { name: "사용자 이름" }).fill("u");
    await editor.getByRole("textbox", { name: "비밀번호", exact: true }).click();
    await app.page.keyboard.type(" 앞 뒤 ");
    await editor.getByRole("button", { name: "Create Host" }).click();
    await expect(hostCard(app.page, "빈칸")).toBeVisible();
    expect(await loadCredential(app.page, "빈칸")).toMatchObject({ password: " 앞 뒤 " });
  });

  test("새 그룹: Enter 로 만들고, 겹치면 까닭을 알리고, Esc 로 닫는다", async () => {
    const app = await startApp();
    const { page } = app;
    const groups = () => page.evaluate(async () => (await window.dolssh.groups.list()).map((group) => group.name));
    const open = () => page.getByRole("button", { name: "New Group", exact: true }).click();
    await open();
    await page.keyboard.type("개발");
    await page.keyboard.press("Enter");
    await expect(dialog(page)).toHaveCount(0);
    await open();
    await page.keyboard.type("개발");
    await page.keyboard.press("Enter");
    await expect(dialog(page).getByText("같은 이름의 그룹이 이미 있습니다.")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await open();
    await enterWhileComposing(page, "한글", ["ㅎ", "하", "한", "한그", "한글"]);
    await expect(dialog(page)).toHaveCount(0);
    expect((await groups()).filter((name) => name !== "Production").sort()).toEqual(["개발", "한글"]);
  });

  test("태그: 한글을 조합하다 Enter 를 눌러도 하나만 생긴다", async () => {
    const app = await startApp();
    const editor = await newHost(app.page);
    await editor.getByRole("textbox", { name: "태그" }).click();
    await enterWhileComposing(app.page, "운영", ["ㅇ", "우", "운", "운여", "운영"]);
    await expect(editor.getByRole("button", { name: /태그 제거$/ })).toHaveCount(1);
    await expect(editor.getByRole("button", { name: "운영 태그 제거" })).toBeVisible();
    await expect(editor.getByRole("textbox", { name: "태그" })).toHaveValue("");
  });

  test("지우기 확인 창은 Enter 로 지우지 않는다", async () => {
    const app = await startApp();
    const { page } = app;
    await addHost(page, { label: "지울 호스트" }, { password: "pw" });
    const ask = async () => {
      await hostCard(page, "지울 호스트").click({ button: "right" });
      await page.getByRole("menu").getByRole("button", { name: "삭제" }).click();
      await expect(dialog(page)).toBeVisible();
    };
    await ask();
    await page.keyboard.press("Enter");
    await expect(hostCard(page, "지울 호스트")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await ask();
    await dialog(page).getByRole("button", { name: "삭제", exact: true }).click();
    await expect(hostCard(page, "지울 호스트")).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.dolssh.keychain.list())).toEqual([]);
  });

  test("호스트 찾기: 한글 자판인 채로 쳐도 찾는다", async () => {
    const app = await startApp();
    await addHost(app.page, { label: "box" }, { password: "pw" });
    await addHost(app.page, { label: "다른 서버" }, { password: "pw" });
    await app.page.getByRole("textbox", { name: "Search hosts and Workspaces" }).fill("ㅠㅐㅌ");
    await expect(hostCard(app.page, "box")).toBeVisible();
    await expect(hostCard(app.page, "다른 서버")).toHaveCount(0);
  });
});
