const { test, expect } = require("@playwright/test");
const { generateKeyPairSync } = require("node:crypto");
const { writeFile } = require("node:fs/promises");
const { addHost, answerFileDialogs, editHost, goTo, hostCard, loadCredential, newHost, openSettings, startApp } = require("./app");
const { changeEveryField, readFields } = require("./fields");
const { drainCleanups, path } = require("./helpers");

/**
 * 고치고 저장하면 정말 바뀌는가. 화면의 모든 입력을 바꾸고, 앱을 껐다 켜서 그대로인지 본다.
 *
 * 무엇을 고칠지 적어 두지 않고 화면에 있는 것을 모두 고친다(fields.js). 새 필드를 만들고 저장을 빠뜨리면 여기서 걸린다.
 */
test.describe("고치고 저장하기", () => {
  test.afterEach(drainCleanups);

  const values = {
    Label: "고친 이름", 포트: "12022", "통신 속도(baud)": "9600", 그룹: "Production",
    "시작 명령": "cd /srv && ls", "환경변수 이름": "APP_ENV", "환경변수 값": "값 1 = \"2\"",
  };
  // credential 은 인증 정보로 저장되는 필드다. 저장하면 화면에는 다시 나오지 않아 저장된 것을 앱에 묻는다. 로그인 방식을
  // 바꾸는 시험은 따로 있다.
  const kinds = {
    SSH: { skip: ["인증 방식"], credential: { password: "비밀번호" } },
    // 이 컴퓨터에 꽂힌 장치에 따라 달라진다.
    Serial: { skip: ["전송 방식", "감지된 시리얼 포트"], credential: {} },
    RDP: { credential: { username: "사용자 이름", domain: "도메인", password: "비밀번호" } },
    VNC: { credential: { username: "계정 (선택)", password: "비밀번호" } },
  };

  for (const [kind, { skip = [], credential }] of Object.entries(kinds)) {
    test(`${kind}: 모든 필드를 바꿔 저장하면 다시 켜도 그대로다`, async () => {
      const app = await startApp();
      const editor = await newHost(app.page, kind);
      if (kind === "SSH") {
        await editor.getByRole("button", { name: "명령", exact: true }).click();
        await editor.getByRole("button", { name: "+ 변수 추가" }).click();
      }
      // 태그는 Enter 로 하나씩 들어가고 입력은 비워진다.
      await editor.getByRole("textbox", { name: "태그" }).fill("운영");
      await app.page.keyboard.press("Enter");
      const changed = await changeEveryField(editor, { values, skip: [...skip, "태그"] });
      await editor.getByRole("button", { name: "Create Host" }).click();
      await expect(hostCard(app.page, "고친 이름")).toBeVisible();

      const reopened = await editHost(await app.reopen(), "고친 이름");
      const saved = (await loadCredential(app.page, "고친 이름")) ?? {};
      for (const [key, name] of Object.entries(credential)) {
        expect(saved[key], name).toBe(changed[name]);
        delete changed[name];
      }
      expect(await readFields(reopened, Object.keys(changed))).toEqual(changed);
      await expect(reopened.getByRole("button", { name: "운영 태그 제거" })).toBeVisible();
    });
  }

  test("있는 호스트를 고쳐도 모든 필드가 그대로 남는다", async () => {
    const app = await startApp();
    await addHost(app.page, { label: "처음 이름", hostname: "old.example.test", port: 22 }, { password: "pw" });
    const editor = await editHost(app.page, "처음 이름");
    const changed = await changeEveryField(editor, { values, skip: ["인증 방식", "태그"] });
    await editor.getByRole("button", { name: "저장", exact: true }).click();
    await expect(hostCard(app.page, "고친 이름")).toBeVisible();
    expect(await readFields(await editHost(await app.reopen(), "고친 이름"), Object.keys(changed))).toEqual(changed);
    expect(await loadCredential(app.page, "고친 이름")).toMatchObject({ password: "pw" });
  });

  test("같이 쓰는 인증 정보를 한 호스트에서 바꾸면 그 호스트만 바뀐다", async () => {
    const app = await startApp();
    await addHost(app.page, { label: "바꿀 호스트" }, { password: "함께 쓰는 비밀번호" });
    const secretRef = await app.page.evaluate(async () => (await window.dolssh.hosts.list())[0].secretRef);
    await addHost(app.page, { label: "같이 쓰는 호스트", secretRef });
    const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
    const keyFile = path.join(app.dir, "id_ed25519");
    await writeFile(keyFile, pem);

    const editor = await editHost(app.page, "바꿀 호스트");
    await editor.getByRole("combobox", { name: "인증 방식" }).selectOption({ label: "개인키" });
    // 키를 넣지 않고 저장하면 까닭을 알린다.
    await editor.getByRole("button", { name: "저장", exact: true }).click();
    await expect(editor.getByRole("alert")).toBeVisible();
    await answerFileDialogs(app, { open: [keyFile] });
    await editor.getByRole("button", { name: "가져오기", exact: true }).click();
    await editor.getByRole("button", { name: "저장", exact: true }).click();
    await expect.poll(() => loadCredential(app.page, "바꿀 호스트")).toMatchObject({ privateKeyPem: pem });

    const page = await app.reopen();
    expect(await loadCredential(page, "바꿀 호스트")).toMatchObject({ privateKeyPem: pem });
    expect(await loadCredential(page, "같이 쓰는 호스트")).toMatchObject({ password: "함께 쓰는 비밀번호" });
    const methods = await page.evaluate(async () => Object.fromEntries((await window.dolssh.hosts.list()).map((host) => [host.label, host.authType])));
    expect(methods).toEqual({ "바꿀 호스트": "privateKey", "같이 쓰는 호스트": "password" });
  });

  test("설정의 모든 필드가 다시 켜도 그대로다", async () => {
    const app = await startApp();
    // 글꼴은 이 컴퓨터에 있는 것 가운데 고른다. 언어를 바꾸면 이름이 모두 바뀌므로 따로 본다.
    const tabs = { General: ["Font", "언어"], SFTP: [] };
    // 끄면 딸린 필드까지 함께 잠긴다. 딸린 것을 본 다음에 끈다.
    const switches = ["명령 완료 알림", "자동 재연결"];
    const changed = {};
    for (const [tab, skip] of Object.entries(tabs)) {
      changed[tab] = await changeEveryField(await openSettings(app.page, tab), { skip: [...skip, ...switches] });
    }
    let page = await app.reopen();
    for (const tab of Object.keys(tabs)) {
      expect(await readFields(await openSettings(page, tab), Object.keys(changed[tab])), tab).toEqual(changed[tab]);
    }
    const settings = await openSettings(page, "General");
    for (const name of switches) {
      await settings.getByRole("switch", { name, exact: true }).click();
    }
    page = await app.reopen();
    expect(await readFields(await openSettings(page, "General"), switches)).toEqual({ "명령 완료 알림": "false", "자동 재연결": "false" });
  });

  test("테마와 언어가 다시 켜도 그대로다", async () => {
    const app = await startApp();
    const settings = await openSettings(app.page, "General");
    await settings.getByRole("button", { name: /^Dark/ }).click();
    await settings.getByRole("button", { name: "Hacker Green" }).click();
    await settings.getByRole("combobox", { name: "언어" }).selectOption({ label: "English" });
    await expect(settings.getByRole("combobox", { name: "Language" })).toBeVisible();
    const page = await app.reopen();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect((await openSettings(page, "General")).getByRole("combobox", { name: "Language" })).toBeVisible();
    expect(await page.evaluate(() => window.dolssh.settings.get())).toMatchObject({ theme: "dark", language: "en", globalTerminalThemeId: "hacker-green" });
  });

  // 저장한 규칙을 다시 열어 본다. 창은 만들 때와 같다.
  const dialog = (page) => page.getByRole("dialog").filter({ visible: true }).last();

  for (const mode of ["Local", "Remote", "Dynamic"]) {
    test(`포트 포워딩 ${mode}: 모든 필드가 다시 켜도 그대로다`, async () => {
      const app = await startApp();
      await addHost(app.page, { label: "경유 서버" }, { password: "pw" });
      await (await goTo(app.page, "Port Forwarding")).getByRole("button", { name: "SSH 포워딩 추가" }).click();
      await dialog(app.page).getByRole("combobox", { name: "모드" }).selectOption({ label: mode });
      const changed = await changeEveryField(dialog(app.page), { skip: ["모드"], values: { "Bind 주소": "0.0.0.0", "대상 호스트": "db.internal" } });
      await dialog(app.page).getByRole("button", { name: "저장", exact: true }).click();
      await expect(dialog(app.page)).toHaveCount(0);
      const main = await goTo(await app.reopen(), "Port Forwarding");
      await main.getByRole("article").filter({ hasText: "이름 바꿈" }).getByRole("button", { name: "편집" }).click();
      expect(await readFields(dialog(app.page))).toEqual({ ...changed, 모드: mode });
    });
  }

  test("DNS Override 와 스니펫이 다시 켜도 그대로다", async () => {
    const app = await startApp();
    const openDns = async (page) => {
      const main = await goTo(page, "Port Forwarding");
      await main.getByRole("tab", { name: "DNS Override" }).click();
      return main;
    };
    await (await openDns(app.page)).getByRole("button", { name: "DNS Override 추가" }).click();
    await dialog(app.page).getByRole("combobox", { name: "Override 종류" }).selectOption({ label: "Static" });
    const dns = await changeEveryField(dialog(app.page), { skip: ["Override 종류"], values: { "호스트 이름": "db.example.test", "IP 주소": "10.1.2.3" } });
    await dialog(app.page).getByRole("button", { name: "저장", exact: true }).click();
    await expect(dialog(app.page)).toHaveCount(0);

    await (await openSettings(app.page, "Snippets")).getByRole("button", { name: "New Snippet" }).click();
    const snippet = await changeEveryField(dialog(app.page), { values: { "Snippet keyword": "rweb" } });
    await dialog(app.page).getByRole("button", { name: "추가", exact: true }).click();
    await expect(dialog(app.page)).toHaveCount(0);

    const page = await app.reopen();
    await (await openDns(page)).getByRole("article").filter({ hasText: "db.example.test" }).getByRole("button", { name: "편집" }).click();
    expect(await readFields(dialog(page))).toEqual({ ...dns, "Override 종류": "Static" });
    await page.keyboard.press("Escape");
    await (await openSettings(page, "Snippets")).getByRole("article").getByRole("button", { name: "편집" }).click();
    expect(await readFields(dialog(page))).toEqual(snippet);
  });

  test("그룹 이름을 바꾸면 안에 든 그룹과 호스트가 따라가고, 메모도 남는다", async () => {
    const app = await startApp();
    await app.page.evaluate(async () => {
      await window.dolssh.groups.create("회사", null);
      await window.dolssh.groups.create("서버", "회사");
    });
    await addHost(app.page, { label: "안쪽 호스트", groupName: "회사/서버" }, { password: "pw" });
    const group = (page, name) => page.getByRole("navigation", { name: "Group tree" }).getByRole("button", { name: new RegExp(`^${name}( |$)`) });
    await group(app.page, "회사").click();
    await app.page.getByRole("button", { name: "수정", exact: true }).click();
    await app.page.getByRole("textbox", { name: "Notes" }).fill("점검은 화요일");
    await app.page.getByRole("button", { name: "저장", exact: true }).click();

    await group(app.page, "회사").click({ button: "right" });
    await app.page.getByRole("menu").getByRole("button", { name: "이름 변경" }).click();
    await dialog(app.page).getByRole("textbox", { name: "Group name" }).fill("본사");
    await dialog(app.page).getByRole("button", { name: "Rename group" }).click();
    await expect(dialog(app.page)).toHaveCount(0);
    const page = await app.reopen();
    await expect(hostCard(page, "안쪽 호스트")).toContainText("본사 / 서버");
    await expect(group(page, "회사")).toHaveCount(0);
    await group(page, "본사").click();
    await expect(page.getByText("점검은 화요일")).toBeVisible();
  });
});
