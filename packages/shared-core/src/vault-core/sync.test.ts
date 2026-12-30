import { afterEach, describe, expect, it, vi } from "vitest";
import { formatSyncRevisionEtag } from "../vault";
import { serverContent, TEAM_KEY, TEST_KEY, TestDevice, wrappedFor, type TestDeviceOptions } from "./device.test-support";
import { FakeSyncServer, type FakeServerOptions } from "./fake-server.test-support";
import { resetPushBatches } from "./push-batches";
import { sealRecord } from "./record-cipher";
import { describeTooLarge, type RefusedRecord, type SyncStop } from "./sync";
import { Vault } from "./vault";

const OTHER_KEY = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA=";
const opened: TestDevice[] = [];

function setup(server: FakeServerOptions = {}, options: TestDeviceOptions = {}) {
  const fake = new FakeSyncServer({ holdMs: 60_000, ...server });
  fake.addUser("나");
  const device = (name: string, more: TestDeviceOptions = {}) => {
    const made = new TestDevice(fake, { name, ...options, ...more });
    opened.push(made);
    return made;
  };
  return { server: fake, device };
}

afterEach(() => {
  opened.splice(0).forEach((device) => device.stop());
  resetPushBatches();
});

const until = (check: () => boolean) => vi.waitFor(() => expect(check()).toBe(true), { timeout: 3_000, interval: 2 });
const label = (device: TestDevice, id: string, vault = device.vault) => vault.get("snippets", id)?.label;
const pulls = (server: FakeSyncServer) => server.log.filter(({ method, path }) => method === "GET" && path === "/sync");
const pushes = (server: FakeSyncServer) => server.log.filter(({ method, path }) => method === "POST" && path === "/sync");
const snippet = (id: string, text: string, at = new Date().toISOString(), key = TEST_KEY) => ({
  id,
  encrypted_payload: sealRecord({ id, label: text, updatedAt: at }, key),
  updated_at: at,
});

describe("동기화 — 받고 올린다", () => {
  it("한 기기에서 고친 것이 켜져 있는 다른 기기에 바로 보인다", async () => {
    const { device } = setup();
    const [a, b] = [device("가"), device("나")];
    await Promise.all([a.start(), b.start()]);
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await until(() => label(b, "s1") === "하나");
    b.vault.put("snippets", "s1", null);
    await until(() => a.vault.get("snippets", "s1") === null);
    await until(() => a.vault.pending().length + b.vault.pending().length === 0);
  });

  it("켠 뒤 처음 한 번만 통째로 받고, 그 뒤에는 바뀐 것만 받는다", async () => {
    const { server, device } = setup();
    const [a, b] = [device("가"), device("나")];
    for (let index = 0; index < 20; index += 1) a.vault.put("snippets", `s${index}`, { id: `s${index}`, label: "처음" });
    await a.syncOnce();
    b.start();
    await b.account.settled();
    server.log.length = 0;
    a.start();
    a.vault.put("snippets", "s3", { id: "s3", label: "고침" });
    await until(() => label(b, "s3") === "고침");
    expect(pulls(server).map(({ full }) => full)).not.toContain(true);
    expect(pulls(server).reduce((total, { records }) => total + (records ?? 0), 0)).toBeLessThanOrEqual(4);
  });

  it("켜면서 새로 받기를 불러도 서버에는 한 번만 묻는다. 다 맞춘 뒤에 부르면 다시 묻는다", async () => {
    const { server, device } = setup();
    const a = device("가");
    a.start();
    await a.account.refresh();
    expect(pulls(server)).toHaveLength(1);
    await a.account.refresh();
    expect(pulls(server)).toHaveLength(2);
  });

  it("앱을 다시 켜면 한 번은 통째로 받는다 — 같은 암호문은 다시 풀지 않는다", async () => {
    const { server, device } = setup();
    const a = device("가");
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    a.vault.put("snippets", "s2", { id: "s2", label: "둘" });
    await a.syncOnce();
    a.restart();
    server.log.length = 0;
    const receive = vi.spyOn(a.vault, "receive");
    await a.syncOnce();
    expect(pulls(server)[0]).toMatchObject({ full: true, records: 2 });
    expect(receive.mock.calls[0][0].records).toEqual([]);
    expect([label(a, "s1"), label(a, "s2")]).toEqual(["하나", "둘"]);
  });

  it("올라가는 것은 바뀐 기록뿐이다", async () => {
    const { server, device } = setup();
    const a = device("가");
    for (let index = 0; index < 10; index += 1) a.vault.put("snippets", `s${index}`, { id: `s${index}`, label: "처음" });
    await a.syncOnce();
    a.requests.length = 0;
    a.vault.put("snippets", "s3", { id: "s3", label: "고침" });
    a.vault.put("snippets", "s4", null);
    await a.syncOnce();
    const sent = a.requests.filter(({ method }) => method === "POST").flatMap(({ body }) => Object.entries(body as Record<string, unknown[]>));
    expect(Object.fromEntries(sent.map(([kind, records]) => [kind, records.length]))).toEqual({ snippets: 2, changes: 2 });
    expect(pushes(server)).toHaveLength(2);
  });

  it("고친 것이 없으면 아무것도 올리지 않고, 가만히 있으면 요청이 멈춘다", async () => {
    const { server, device } = setup();
    const a = device("가");
    await a.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.log.filter(({ path }) => path !== "/sync/watch")).toHaveLength(1);
    expect(a.requests.filter(({ path }) => path.startsWith("/sync/watch")).length).toBe(1);
  });

  it("끊긴 채 고치고 지운 것은 다시 이어지면 올라간다", async () => {
    const { server, device } = setup();
    const [a, b] = [device("가"), device("나")];
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    a.vault.put("snippets", "s2", { id: "s2", label: "둘" });
    await a.syncOnce();
    a.intercept = () => Promise.reject(new Error("offline"));
    a.start();
    a.vault.put("snippets", "s1", { id: "s1", label: "고침" });
    a.vault.put("snippets", "s2", null);
    await until(() => a.errors.length >= 2);
    a.intercept = null;
    await until(() => a.vault.pending().length === 0);
    await b.syncOnce();
    expect(b.content(["snippets"])).toEqual({ snippets: { s1: { id: "s1", label: "고침" } } });
    expect(serverContent(server, "나", ["snippets"])).toEqual(b.content(["snippets"]));
  });
});

describe("동기화 — 돌고 쉬기", () => {
  const promptly = <T>(work: Promise<T>): Promise<T | "늦음"> => Promise.race([work, new Promise<"늦음">((resolve) => setTimeout(resolve, 500, "늦음"))]);

  it("다 맞췄거나 멈췄으면 바로 풀리고, 고친 것이 있으면 올릴 때까지 기다린다", async () => {
    const { server, device } = setup();
    const a = device("가");
    await a.start();
    expect(await promptly(a.account.settled())).toBeUndefined();
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    expect(await promptly(a.account.settled())).toBeUndefined();
    expect(serverContent(server, "나", ["snippets"])).toEqual({ snippets: { s1: { id: "s1", label: "하나" } } });
    a.stop();
    expect(await promptly(a.account.settled())).toBeUndefined();
  });

  it("올리는 사이 고친 것도 이어서 올린다", async () => {
    const { device } = setup();
    const a = device("가");
    a.intercept = async (request, send) => {
      const answer = await send();
      if (request.method === "GET" && a.vault.get("snippets", "s1") && !a.vault.get("snippets", "s2")) {
        a.vault.put("snippets", "s2", { id: "s2", label: "그 사이" });
      }
      return answer;
    };
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.start();
    await until(() => a.vault.get("snippets", "s2") !== null && a.vault.pending().length === 0);
  });

  it("실패가 이어지면 점점 오래 쉬고, 한 번 되면 다시 처음처럼 짧게 쉰다", async () => {
    const { device } = setup({}, { timing: { retryMs: [1, 60_000] } });
    const a = device("가");
    let failures = 0;
    a.intercept = async (request, send) => {
      if (request.method === "POST" && failures > 0) {
        failures -= 1;
        throw new Error("끊김");
      }
      return send();
    };
    for (const text of ["하나", "둘", "셋"]) {
      failures = 1;
      a.vault.put("snippets", "s1", { id: "s1", label: text });
      await a.start();
      await until(() => a.vault.pending().length === 0);
    }
    failures = 2;
    a.vault.put("snippets", "s1", { id: "s1", label: "넷" });
    await until(() => failures === 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(a.vault.pending()).not.toEqual([]);
    // 오래 쉬는 중이라도 고치거나 앱이 앞으로 오면 바로 다시 한다.
    void a.account.refresh();
    await until(() => a.vault.pending().length === 0);
  });

  it("잇따라 고치는 것은 서버가 재촉한 것이 아니다 — 쉬지 않고 바로 올린다", async () => {
    const { device } = setup({}, { timing: { retryMs: [60_000], quickMs: 1_000 } });
    const a = device("가");
    await a.start();
    for (const text of ["하나", "둘", "셋"]) {
      a.vault.put("snippets", "s1", { id: "s1", label: text });
      await until(() => a.vault.pending().length === 0);
      expect(await promptly(a.account.settled())).toBeUndefined();
    }
  });

  it("오래 가만히 있다가도 고친 것은 바로 올리고, 다른 기기의 것은 바로 받는다", async () => {
    const { server, device } = setup({ holdMs: 40 }, { timing: { retryMs: [60_000], quickMs: 30 } });
    const a = device("가");
    const watches = () => server.log.filter(({ path }) => path === "/sync/watch").length;
    await a.start();
    for (const text of ["하나", "둘", "셋"]) {
      const before = watches();
      await until(() => watches() >= before + 3);
      a.vault.put("snippets", "s1", { id: "s1", label: text });
      await until(() => a.vault.pending().length === 0);
      server.writePersonal("나", "snippets", snippet("s2", text));
      await until(() => label(a, "s2") === text);
    }
  });

  it("맞추지 못했으면 기다리던 쪽을 풀어 준다 — 새로 고침이 끝없이 돌지 않는다", async () => {
    const { device } = setup({}, { timing: { retryMs: [60_000] } });
    const a = device("가");
    a.intercept = () => Promise.reject(new TypeError("끊김"));
    expect(await promptly(a.start())).toBeUndefined();
    expect(await promptly(a.account.refresh())).toBeUndefined();
    expect(a.errors.length).toBeGreaterThanOrEqual(2);
  });

  it("서버가 재촉했고 정말 바뀐 것이 있었으면 쉬지 않는다", async () => {
    const { device } = setup({}, { timing: { retryMs: [60_000], quickMs: 1_000 } });
    const [a, b] = [device("가"), device("나")];
    await Promise.all([a.start(), b.start()]);
    for (const text of ["하나", "둘", "셋"]) {
      a.vault.put("snippets", "s1", { id: "s1", label: text });
      await until(() => label(b, "s1") === text);
    }
  });

  it("두 번 켜도 하나만 돈다. 껐다 켜면 다시 돈다", async () => {
    const { device } = setup();
    const a = device("가");
    const watches = () => a.requests.filter(({ path }) => path.startsWith("/sync/watch")).length;
    void a.start();
    await a.start();
    await until(() => watches() === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(watches()).toBe(1);
    a.stop();
    a.stop();
    await a.start();
    await until(() => watches() === 2);
  });
});

describe("동기화 — 너무 큰 것을 알릴 말", () => {
  const refused = (id: string, bytes: number, record: object | null, status: RefusedRecord["status"] = 413): RefusedRecord => {
    const vault = new Vault();
    if (record) vault.put("snippets", id, { id, ...record });
    return { link: { vault, keyBase64: TEST_KEY, teamId: null }, kind: "snippets", id, status, bytes };
  };

  it("첫 기록의 이름과 크기, 그 밖의 수를 준다. 이름이 없으면 id 다", () => {
    expect(describeTooLarge([])).toBeNull();
    expect(describeTooLarge([refused("s1", 10, { label: "가" }, 400)])).toBeNull();
    expect(describeTooLarge([refused("s0", 10, { label: "잘못된 것" }, 400), refused("s1", 1024 * 1024, { label: "큰 것" }), refused("s2", 10, null)])).toEqual({
      name: "큰 것",
      size: "1.0MB",
      others: 1,
    });
    expect(describeTooLarge([refused("s1", 1024 * 1024 * 2.5, { name: "이름" })])).toEqual({ name: "이름", size: "2.5MB", others: 0 });
    expect(describeTooLarge([refused("s1", 1024 * 1024 - 1, { label: "  ", name: "이름" })])).toMatchObject({ name: "이름", size: "1024KB" });
    expect(describeTooLarge([refused("s1", 1025, { label: 7 })])).toMatchObject({ name: "s1", size: "2KB" });
    expect(describeTooLarge([refused("s1", 1024, null)])).toMatchObject({ name: "s1", size: "1KB" });
  });
});

describe("동기화 — 두 기기가 거의 동시에 고친다", () => {
  const race = async (options: FakeServerOptions) => {
    const { server, device } = setup(options);
    const [a, b] = [device("가"), device("나")];
    a.vault.put("hosts", "h1", { id: "h1", kind: "ssh", label: "가", port: 22 });
    await a.syncOnce();
    await b.syncOnce();
    a.vault.put("hosts", "h1", { ...a.vault.get("hosts", "h1"), label: "고침" });
    b.vault.put("hosts", "h1", { ...b.vault.get("hosts", "h1"), port: 2222 });
    // 둘 다 받은 뒤에 올린다.
    let waiting = 0;
    let open = () => {};
    const both = new Promise<void>((resolve) => (open = resolve));
    server.beforeWrite = async () => {
      waiting += 1;
      if (waiting === 2) open();
      await both;
    };
    await Promise.all([a.syncOnce(), b.syncOnce()]);
    server.beforeWrite = null;
    await a.syncOnce();
    await b.syncOnce();
    return { a: a.vault.get("hosts", "h1"), b: b.vault.get("hosts", "h1") };
  };

  it("새 서버면 둘 다 남는다", async () => {
    const { a, b } = await race({});
    expect(a).toEqual(b);
    expect(a).toMatchObject({ label: "고침", port: 2222 });
  });

  it("옛 서버면 나중 것이 남는다 — 두 기기의 값은 같다", async () => {
    const { a, b } = await race({ lastWriteWins: true });
    expect(a).toEqual(b);
  });
});

describe("동기화 — 답을 못 받는다", () => {
  it.each([
    ["보내기 전에 끊겼다", false],
    ["서버에는 들어갔는데 답이 끊겼다", true],
  ])("%s — 한 번만 반영된다", async (_name, delivered) => {
    const { server, device } = setup();
    const [a, b] = [device("가"), device("나")];
    await a.syncOnce();
    let cut = true;
    a.intercept = async (request, send) => {
      if (request.method !== "POST" || !cut) return send();
      cut = false;
      if (delivered) await send();
      throw new Error("끊김");
    };
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.syncOnce();
    expect(a.vault.pending()).toEqual([]);
    expect(pushes(server)).toHaveLength(1);
    await b.syncOnce();
    expect(label(b, "s1")).toBe("하나");
  });

  it("답이 오지 않는 요청은 끊고 다시 한다", async () => {
    const { device } = setup({}, { timing: { requestMs: 20 } });
    const a = device("가");
    let hang = true;
    a.intercept = (_request, send) => (hang ? ((hang = false), new Promise(() => undefined)) : send());
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.syncOnce();
    expect(a.errors[0]).toMatchObject({ name: "SyncTimeoutError" });
    expect(a.vault.pending()).toEqual([]);
  });

  it("올리는 사이 처음 값으로 되돌린 것도 올라간다", async () => {
    const { server, device } = setup();
    const a = device("가");
    a.vault.put("snippets", "s1", { id: "s1", label: "처음" });
    await a.syncOnce();
    let reverted = false;
    a.intercept = async (request, send) => {
      const answer = await send();
      if (request.method === "POST" && !reverted) {
        reverted = true;
        a.vault.put("snippets", "s1", { id: "s1", label: "처음" });
      }
      return answer;
    };
    a.vault.put("snippets", "s1", { id: "s1", label: "고침" });
    await a.syncOnce();
    expect(label(a, "s1")).toBe("처음");
    expect(serverContent(server, "나", ["snippets"])).toEqual({ snippets: { s1: { id: "s1", label: "처음" } } });
  });

  it("늘 답이 끊겨도 올린 것을 끝없이 다시 올리지 않는다", async () => {
    const { server, device } = setup();
    const a = device("가");
    await a.syncOnce();
    a.intercept = async (request, send) => {
      const answer = await send();
      if (request.method === "POST") throw new Error("끊김");
      return answer;
    };
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.syncOnce();
    expect(pushes(server)).toHaveLength(1);
    expect(a.vault.pending()).toEqual([]);
  });
});

describe("동기화 — 서버와 앞단이 저마다 다르다", () => {
  const both = async (server: FakeServerOptions, options: TestDeviceOptions = {}) => {
    const { device } = setup(server, options);
    const [a, b] = [device("가"), device("나")];
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    a.vault.put("snippets", "s2", { id: "s2", label: "둘" });
    await a.syncOnce();
    await b.syncOnce();
    a.vault.put("snippets", "s1", { id: "s1", label: "고침" });
    b.vault.put("snippets", "s2", null);
    await a.syncOnce();
    await b.syncOnce();
    await a.syncOnce();
    expect(a.content(["snippets"])).toEqual({ snippets: { s1: { id: "s1", label: "고침" } } });
    expect(b.content(["snippets"])).toEqual(a.content(["snippets"]));
    expect([...a.vault.pending(), ...b.vault.pending()]).toEqual([]);
    return { a, b };
  };

  it.each<[string, FakeServerOptions]>([
    ["새 서버", {}],
    ["1.10.1 까지의 서버", { lastWriteWins: true }],
    ["바뀐 것만 주기와 팀을 모르는 옛 서버", { old: true }],
    ["초까지만 돌려주는 서버", { old: true, secondsOnly: true }],
    ["ETag 를 지우는 앞단", { stripEtag: true }],
    ["If-None-Match 를 떼는 앞단", { dropIfNoneMatch: true }],
    ["ETag 를 지우는 앞단 뒤의 옛 서버", { old: true, stripEtag: true }],
  ])("%s", async (_name, options) => {
    await both(options);
  });

  it("감시를 모르는 서버면 잠시 뒤 다시 받는다", async () => {
    const { server, device } = setup({ old: true, noWatch: true });
    const [a, b] = [device("가"), device("나")];
    await b.start();
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.syncOnce();
    await until(() => label(b, "s1") === "하나");
    expect(b.errors).toEqual([]);
    server.log.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(pulls(server).length).toBeLessThan(12);
  });

  it.each<[string, FakeServerOptions]>([
    ["새 서버", {}],
    ["1.10.1 까지의 서버", { lastWriteWins: true }],
    ["바뀐 것만 주기와 팀을 모르는 옛 서버", { old: true }],
    ["ETag 를 지우는 앞단", { stripEtag: true }],
    ["ETag 를 지우는 앞단 뒤의 옛 서버", { old: true, stripEtag: true }],
  ])("%s에서도 가만히 있으면 감시 말고는 묻지 않는다", async (_name, options) => {
    const { server, device } = setup(options, { teams: true });
    const a = device("가");
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.start();
    const others = () => server.log.splice(0).flatMap(({ method, path }) => (path === "/sync/watch" ? [] : [`${method} ${path}`]));
    await new Promise((resolve) => setTimeout(resolve, 60));
    others();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(others()).toEqual([]);
    // 다른 기기가 고치면 그 볼트만 받는다.
    server.writePersonal("나", "snippets", snippet("s2", "둘"));
    await until(() => label(a, "s2") === "둘");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(others()).toEqual(["GET /sync"]);
  });

  it("답 없이 끝난 감시는 바뀐 것이 없는 것이다. 연결이 끊겼으면 알리고 모두 다시 받아 본다", async () => {
    const { server, device } = setup({}, { timing: { watchMs: 20 } });
    const a = device("가");
    await a.start();
    server.log.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(a.errors).toEqual([]);
    expect(pulls(server)).toEqual([]);
    let cut = true;
    a.intercept = (request, send) => {
      if (!cut || !request.path.startsWith("/sync/watch")) return send();
      cut = false;
      return Promise.reject(new TypeError("끊김"));
    };
    await until(() => a.errors.length === 1 && pulls(server).length > 0);
  });

  it("감시가 늘 바로 바뀌었다고 답하면 점점 뜸하게 묻는다", async () => {
    const { device } = setup({}, { timing: { retryMs: [20, 40, 80, 160] } });
    const a = device("가");
    a.intercept = async (request, send) =>
      request.path.startsWith("/sync/watch") ? { status: 200, etag: null, body: { revision: 999 } } : send();
    a.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(a.requests.filter(({ path }) => path.startsWith("/sync/watch")).length).toBeLessThan(8);
  });

  it("받았다고 하고 담지 않는 옛 서버면 몇 번 해 보고 그 기록만 남긴다. 다시 고치면 다시 해 본다", async () => {
    const { server, device } = setup();
    const a = device("가");
    a.intercept = async (request, send) => {
      const answer = await send();
      return request.method === "GET" && request.path.startsWith("/sync?")
        ? { ...answer, status: 200, body: { revision: 0, full: true, records: {} } }
        : answer;
    };
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.start();
    expect(a.idles).toBe(1);
    expect(a.account.refused()).toMatchObject([{ status: 200, id: "s1" }]);
    // 사용자가 할 수 있는 일이 없으므로 알리지 않는다.
    expect(a.problem).toBeNull();
    expect(label(a, "s1")).toBe("하나");
    const count = pushes(server).length;
    await a.account.refresh();
    expect(pushes(server)).toHaveLength(count);
    a.vault.put("snippets", "s1", { id: "s1", label: "둘" });
    await until(() => pushes(server).length > count);
  });

  it("올리는 사이 다시 고친 것은 앞의 것이 거절돼도 올린다", async () => {
    const { server, device } = setup();
    const a = device("가");
    a.intercept = async (request, send) => {
      if (request.method !== "POST" || label(a, "s1") !== "앞") return send();
      a.vault.put("snippets", "s1", { id: "s1", label: "뒤" });
      return { status: 400, etag: null, body: null };
    };
    a.vault.put("snippets", "s1", { id: "s1", label: "앞" });
    await a.start();
    await until(() => a.vault.pending().length === 0);
    expect((serverContent(server, "나", ["snippets"]).snippets as Record<string, object>).s1).toEqual({ id: "s1", label: "뒤" });
  });

  it("200 으로 엉뚱한 것이 와도 빈 볼트로 읽지 않는다", async () => {
    const { device } = setup();
    const a = device("가");
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.syncOnce();
    a.restart();
    let bad = 2;
    a.intercept = async (request, send) => {
      if (request.path.startsWith("/sync?") && bad > 0) {
        bad -= 1;
        return { status: 200, etag: null, body: [null, []][bad] };
      }
      return send();
    };
    await a.syncOnce();
    expect(a.errors).toHaveLength(2);
    expect(a.vault.record("snippets", "s1")?.at).not.toBeNull();
    expect(a.vault.pending()).toEqual([]);
  });
});

describe("동기화 — 올릴 수 없는 것", () => {
  it("큰 볼트는 앞단이 받아 주는 크기로 나눠 올린다", async () => {
    const { server, device } = setup({ bodyLimit: 4_000 });
    const [a, b] = [device("가"), device("나")];
    for (let index = 0; index < 60; index += 1) a.vault.put("snippets", `s${index}`, { id: `s${index}`, label: "글".repeat(50) });
    await a.syncOnce();
    expect(a.vault.pending()).toEqual([]);
    expect(pushes(server).some(({ status }) => status === 413)).toBe(true);
    await b.syncOnce();
    expect(b.vault.list("snippets")).toHaveLength(60);
  });

  it("기록 하나가 너무 크면 그것만 남기고 나머지를 올린다. 고치면 다시 올린다", async () => {
    const { server, device } = setup({ bodyLimit: 2_000 });
    const a = device("가");
    // 이력이 없는 종류로 본다 — 이력에는 고치기 전의 큰 값이 남는다.
    a.vault.put("workspacePrefs", "큰것", { id: "큰것", label: "글".repeat(2_000) });
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.syncOnce();
    expect(a.vault.pending().map(({ id }) => id)).toEqual(["큰것"]);
    expect(Object.keys(serverContent(server, "나", ["snippets"]).snippets as object)).toEqual(["s1"]);
    await a.start();
    expect(a.account.refused()).toMatchObject([{ status: 413, kind: "workspacePrefs", id: "큰것" }]);
    const count = pushes(server).length;
    await a.account.refresh();
    a.vault.put("workspacePrefs", "큰것", { id: "큰것", label: "줄임" });
    await until(() => a.vault.pending().length === 0);
    expect(pushes(server).length).toBeGreaterThan(count);
  });

  it("서버가 잘못된 요청이라고 하면 잃지 않고 들고 있는다", async () => {
    const { server, device } = setup();
    const a = device("가");
    server.refuse.add("s1");
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.start();
    await a.account.refresh();
    expect(a.account.refused()).toMatchObject([{ status: 400, id: "s1" }]);
    expect(pushes(server)).toHaveLength(1);
    expect(label(a, "s1")).toBe("하나");
    server.refuse.clear();
    a.stop();
    a.restart();
    await a.syncOnce();
    expect(a.vault.pending()).toEqual([]);
  });
});

describe("동기화 — 멈춘다", () => {
  it("로그인이 만료되면 멈춘다", async () => {
    const { server, device } = setup();
    const a = device("가");
    server.revoked.add("나");
    await a.start();
    expect(a.stops).toEqual(["auth"]);
  });

  it("다른 기기가 동기화 암호를 바꿨으면 멈춘다 — 올리기로도, 풀 수 없는 기록으로도 안다", async () => {
    const { server, device } = setup();
    const [a, b] = [device("가"), device("나")];
    await a.syncOnce();
    await b.syncOnce();
    server.resetVault("나");
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.start();
    expect(a.stops).toEqual(["keyChanged"]);
    server.writePersonal("나", "snippets", snippet("s9", "새 열쇠", undefined, OTHER_KEY));
    b.start();
    await until(() => b.stops.length > 0);
    expect(b.stops).toEqual(["keyChanged"]);
    expect(b.vault.get("snippets", "s9")).toBeNull();
  });

  it("새 암호로 열면 이 기기에 있던 것을 다시 올린다", async () => {
    const { server, device } = setup();
    const [a, b] = [device("가"), device("나")];
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.syncOnce();
    await b.syncOnce();
    b.vault.put("snippets", "s2", { id: "s2", label: "안 올린 것" });
    server.resetVault("나");
    for (const each of [a, b]) {
      each.epoch = 2;
      each.key = OTHER_KEY;
    }
    await a.syncOnce();
    await b.syncOnce();
    await a.syncOnce();
    expect(serverContent(server, "나", ["snippets"], OTHER_KEY)).toEqual({
      snippets: { s1: { id: "s1", label: "하나" }, s2: { id: "s2", label: "안 올린 것" } },
    });
    expect(a.content(["snippets"])).toEqual(b.content(["snippets"]));
  });

  it("끄면 하던 것을 멈추고, 늦게 온 답을 놓지 않는다", async () => {
    const { server, device } = setup();
    const a = device("가");
    server.writePersonal("나", "snippets", snippet("s1", "하나"));
    let answer = () => {};
    a.intercept = async (_request, send) => {
      const response = await send();
      await new Promise<void>((resolve) => (answer = resolve));
      return response;
    };
    const settled = a.start();
    await until(() => a.requests.length === 1);
    a.stop();
    await settled;
    answer();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(a.vault.get("snippets", "s1")).toBeNull();
  });
});

describe("동기화 — 팀", () => {
  const team = async (role: "member" | "viewer" = "member") => {
    const made = setup({}, { teams: true });
    const { server } = made;
    server.addUser("동료");
    const teamId = server.createTeam("동료", "팀");
    server.addMember(teamId, "나", role);
    ["나", "동료"].forEach((user) => server.setWrappedKey(teamId, user, wrappedFor(teamId)));
    const [me, phone, mate] = [made.device("내 맥"), made.device("내 폰"), made.device("동료 맥", { user: "동료" })];
    return { ...made, server, teamId, me, phone, mate };
  };

  it("팀 칸은 팀원에게, 내 칸은 내 다른 기기에만 간다", async () => {
    const { teamId, me, phone, mate } = await team();
    await Promise.all([me, phone, mate].map((each) => each.start()));
    me.team(teamId).vault.put("hosts", "h1", { id: "h1", kind: "ssh", label: "팀 호스트" });
    me.team(teamId).mine.put("hostPrefs", "h1", { id: "h1", favorite: true });
    await until(() => mate.team(teamId).vault.get("hosts", "h1") !== null);
    await until(() => phone.team(teamId).mine.get("hostPrefs", "h1")?.favorite === true);
    expect(mate.team(teamId).mine.list("hostPrefs")).toEqual([]);
    expect(me.vault.list("hosts")).toEqual([]);
  });

  it("역할이 바뀌면 안 올린 것을 버리고 서버 것을 보인다", async () => {
    const { server, teamId, me, mate } = await team();
    mate.start();
    await mate.account.settled();
    mate.team(teamId).vault.put("snippets", "s1", { id: "s1", label: "팀 것" });
    await mate.account.settled();
    await me.syncOnce();
    const { vault } = me.team(teamId);
    vault.put("snippets", "s1", { id: "s1", label: "내가 고침" });
    server.setRole(teamId, "나", "viewer");
    await me.syncOnce();
    expect(label(me, "s1", vault)).toBe("팀 것");
    expect(vault.pending()).toEqual([]);
  });

  it("팀에서 빠지면 그 팀만 사라지고 개인은 계속 맞춘다", async () => {
    const { server, teamId, me } = await team();
    await me.start();
    expect(me.vaults.listTeams()).toHaveLength(1);
    server.removeMember(teamId, "나");
    await until(() => me.vaults.listTeams().length === 0);
    me.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await until(() => me.vault.pending().length === 0);
  });

  it("팀 목록을 받지 못하는 동안에도 개인 볼트와 이미 연 팀은 맞춘다", async () => {
    const { teamId, me } = await team();
    await me.start();
    me.intercept = (request, send) => (request.path === "/teams" ? Promise.resolve({ status: 503, etag: null, body: null }) : send());
    me.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    me.team(teamId).vault.put("snippets", "s2", { id: "s2", label: "둘" });
    await me.account.refresh();
    await until(() => me.vault.pending().length + me.team(teamId).vault.pending().length === 0);
    // 팀 목록을 못 받은 것은 알린다.
    await until(() => me.errors.length > 0);
  });

  it("앱이 낡아 다룰 수 없는 팀은 그 팀만 멈춘다", async () => {
    const { server, teamId, me } = await team();
    server.teams.get(teamId)!.outdated = true;
    me.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await me.start();
    await until(() => me.vault.pending().length === 0);
    expect(me.account.teamStatuses()[teamId].state).toBe("outdated");
    expect(me.vault.pending()).toEqual([]);
    expect(me.stops).toEqual([]);
  });

  it("팀 열쇠로 풀 수 없으면 그 팀만 멈춘다", async () => {
    const { server, teamId, me } = await team();
    server.writeTeam(teamId, "snippets", snippet("s1", "다른 열쇠", undefined, OTHER_KEY));
    await me.start();
    expect(me.account.teamStatuses()[teamId].state).toBe("needs-rejoin");
    expect(me.stops).toEqual([]);
  });

  it("팀을 쓰지 않는 기기는 팀을 묻지 않는다", async () => {
    const { server, device } = await team();
    const plain = device("옛 폰", { teams: false });
    server.log.length = 0;
    await plain.syncOnce();
    expect(server.log.some(({ path, watchTeams }) => path === "/teams" || watchTeams)).toBe(false);
  });
});

describe("동기화 — 무엇을 묻는가", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const start = async () => {
    const made = setup({}, { teams: true });
    const { server } = made;
    server.addUser("동료");
    const teamId = server.createTeam("동료", "팀");
    server.addMember(teamId, "나", "member");
    server.setWrappedKey(teamId, "나", wrappedFor(teamId));
    const me = made.device("내 맥");
    await me.start();
    /** 그 일이 있은 뒤 감시 말고 물은 것. 더 묻지 않는지도 잠깐 본다. */
    const askedAfter = async (act: () => void, done: () => boolean): Promise<string[]> => {
      await pause(20);
      server.log.length = 0;
      act();
      await until(done);
      await me.account.settled();
      await pause(30);
      return server.log.filter(({ path }) => path !== "/sync/watch").map(({ method, path }) => `${method} ${path}`);
    };
    return { ...made, teamId, me, askedAfter };
  };

  it("서버에서 바뀐 볼트만 받는다", async () => {
    const { server, teamId, me, askedAfter } = await start();
    const { vault, mine } = me.team(teamId);
    expect(await askedAfter(() => server.writePersonal("나", "snippets", snippet("s1", "하나")), () => label(me, "s1") === "하나")).toEqual(["GET /sync"]);
    expect(
      await askedAfter(() => server.writeTeam(teamId, "snippets", snippet("s2", "둘", undefined, TEAM_KEY)), () => label(me, "s2", vault) === "둘"),
    ).toEqual([`GET /teams/${teamId}/sync`]);
    expect(await askedAfter(() => server.writeMine(teamId, "나", "hostPrefs", snippet("h1", "셋")), () => mine.get("hostPrefs", "h1") !== null)).toEqual([
      `GET /teams/${teamId}/me`,
    ]);
    expect(await askedAfter(() => server.rename(teamId, "새 이름"), () => me.vaults.listTeams()[0].name === "새 이름")).toEqual(["GET /teams"]);
  });

  it("이 기기에서 고친 볼트만 올리고 받는다", async () => {
    const { teamId, me, askedAfter } = await start();
    const { vault, mine } = me.team(teamId);
    const put = (target: Vault) => () => target.put("preferences", "p1", { id: "p1" });
    expect(await askedAfter(put(me.vault), () => me.vault.pending().length === 0)).toEqual(["POST /sync", "GET /sync"]);
    expect(await askedAfter(put(vault), () => vault.pending().length === 0)).toEqual([`POST /teams/${teamId}/sync`, `GET /teams/${teamId}/sync`]);
    expect(await askedAfter(put(mine), () => mine.pending().length === 0)).toEqual([`PUT /teams/${teamId}/me`, `GET /teams/${teamId}/me`]);
  });

  it("가만히 있으면 감시 하나만 걸려 있다. 어디까지 아는지 함께 준다", async () => {
    const { server, me } = await start();
    await pause(150);
    const watches = me.requests.filter(({ path }) => path.startsWith("/sync/watch"));
    expect(watches).toHaveLength(2);
    expect(watches[0].path).toBe("/sync/watch?teams=");
    expect(watches[1].path).not.toBe("/sync/watch?teams=");
    expect(watches[1].headers).toEqual({ "If-None-Match": formatSyncRevisionEtag(server.users.get("나")!.revision) });
  });

  it("바뀐 것이 없으면 서버가 본문 없이 답한다", async () => {
    const { server, me } = await start();
    server.log.length = 0;
    await me.account.refresh();
    expect(server.log.filter(({ path, status }) => path.endsWith("/sync") && status !== 304)).toEqual([]);
  });

  it("팀을 모르는 옛 서버면 개인만 맞춘다", async () => {
    const { device } = setup({ old: true }, { teams: true });
    const a = device("가");
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    await a.start();
    expect(a.vault.pending()).toEqual([]);
    expect([a.errors, a.stops, a.vaults.listTeams()]).toEqual([[], [], []]);
  });

  it.each([403, 404])("팀이 %i 로 거절하면 팀 목록을 다시 묻고, 개인은 계속 맞춘다", async (status) => {
    const { server, teamId, me } = await start();
    let refused = 0;
    const states: string[] = [];
    me.intercept = (request, send) => {
      states.push(me.account.teamStatuses()[teamId].state);
      if (request.path !== `/teams/${teamId}/sync` || request.method !== "POST" || refused > 0) return send();
      refused += 1;
      return Promise.resolve({ status, etag: null, body: null });
    };
    server.log.length = 0;
    me.team(teamId).vault.put("snippets", "s1", { id: "s1", label: "팀 것" });
    me.vault.put("snippets", "s2", { id: "s2", label: "내 것" });
    await until(() => refused === 1 && me.team(teamId).vault.pending().length === 0 && me.vault.pending().length === 0);
    expect(server.log.some(({ path }) => path === "/teams")).toBe(true);
    // 역할이 바뀌었거나 빠졌을 뿐이라 실패로 알리지 않는다.
    expect(new Set(states)).toEqual(new Set(["ready"]));
    expect([me.errors, me.stops]).toEqual([[], []]);
  });

  it("팀의 내 칸을 풀 수 없으면 개인 열쇠가 바뀐 것이다", async () => {
    const { server, teamId, me } = await start();
    server.writeMine(teamId, "나", "hostPrefs", snippet("h1", "다른 열쇠", undefined, OTHER_KEY));
    await until(() => me.stops.length > 0);
    expect(me.stops).toEqual(["keyChanged"]);
  });

  it("멈춘 팀은 열쇠가 바뀔 때까지 다시 묻지 않는다", async () => {
    const { server, teamId, me } = await start();
    server.writeTeam(teamId, "snippets", snippet("s1", "다른 열쇠", undefined, OTHER_KEY));
    await until(() => me.account.teamStatuses()[teamId].state === "needs-rejoin");
    server.log.length = 0;
    me.vault.put("snippets", "s2", { id: "s2", label: "내 것" });
    await until(() => me.vault.pending().length === 0);
    await me.account.refresh();
    expect(server.log.filter(({ path }) => path.startsWith(`/teams/${teamId}`))).toEqual([]);
  });

  it.each<[string, number, RegExp, SyncStop]>([
    ["개인 볼트를 다루기에 앱이 낡았다", 426, /^\/sync\?/, "outdated"],
    ["팀의 내 칸은 개인 열쇠로 잠근다 — 그 열쇠가 바뀌었다", 409, /\/me$/, "keyChanged"],
    ["팀 목록을 묻다가 로그인이 만료됐다", 401, /^\/teams$/, "auth"],
    ["감시하다가 로그인이 만료됐다", 401, /^\/sync\/watch/, "auth"],
  ])("%s — 모두 멈춘다", async (_name, status, path, reason) => {
    const { me } = await start();
    me.stop();
    me.intercept = (request, send) => (path.test(request.path) ? Promise.resolve({ status, etag: null, body: null }) : send());
    void me.start();
    await until(() => me.stops.length > 0);
    expect(me.stops).toEqual([reason]);
    const count = me.requests.length;
    me.vault.put("snippets", "s1", { id: "s1" });
    await pause(30);
    expect(me.requests).toHaveLength(count);
  });

  it.each<[string, RegExp]>([
    ["올리기", /^\/sync$/],
    ["받기", /^\/sync\?/],
    ["팀 목록", /^\/teams$/],
    ["감시", /^\/sync\/watch/],
  ])("%s가 서버의 일시 실패로 안 되면 알리고 다시 한다", async (_name, path) => {
    const { device } = setup({}, { teams: true });
    const a = device("가");
    let broken = true;
    a.intercept = (request, send) => {
      if (!broken || !path.test(request.path)) return send();
      broken = false;
      return Promise.resolve({ status: 503, etag: null, body: null });
    };
    a.vault.put("snippets", "s1", { id: "s1", label: "하나" });
    void a.start();
    await until(() => a.errors.length === 1 && a.vault.pending().length === 0);
    expect(a.errors[0]).toMatchObject({ name: "SyncHttpError", status: 503 });
    expect(a.stops).toEqual([]);
  });

  it("끄거나 너무 오래 걸리면 하던 요청을 끊는다", async () => {
    const { me } = await start();
    await until(() => me.requests.at(-1)!.path.startsWith("/sync/watch"));
    const watching = me.requests.at(-1)!;
    expect(watching.signal!.aborted).toBe(false);
    me.stop();
    expect(watching.signal!.aborted).toBe(true);

    const { device } = setup({}, { timing: { requestMs: 20 } });
    const slow = device("느린 기기");
    slow.intercept = (_request, send) => (slow.requests.length === 1 ? new Promise(() => undefined) : send());
    void slow.start();
    await until(() => slow.errors.length === 1);
    expect(slow.requests[0].signal!.aborted).toBe(true);
  });
});

describe("동기화 — 옛 데스크톱을 막는 수준", () => {
  it.each([
    ["ssh", undefined],
    ["rdp", "1"],
    ["telnet", "1"],
  ])("%s 호스트가 있으면 %s", async (kind, want) => {
    const { device } = setup();
    const a = device("가");
    a.vault.put("hosts", "h1", { id: "h1", kind, label: "가" });
    await a.syncOnce();
    const push = a.requests.find(({ method }) => method === "POST");
    expect(push?.headers?.["X-Dolgate-Sync-Data-Floor"]).toBe(want);
    expect(push?.headers?.["X-Dolgate-Vault-Epoch"]).toBe("1");
  });
});
