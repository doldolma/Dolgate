import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WireInput } from "./adapter";
import { checkActions, perform, summarize, timeoutOf, type Batch, type DesktopAction } from "./actions";
import { DesktopControl } from "./control";
import { FakeRemote } from "./fake-remote";
import { DesktopScreen } from "./screen";

let remote: FakeRemote;
let control: DesktopControl;
let screen: DesktopScreen;
let cancel: AbortController;

function setUp(kind: "rdp" | "vnc") {
  remote = new FakeRemote(kind);
  control = new DesktopControl({ rdp: remote, vnc: remote });
  screen = new DesktopScreen(remote, "app-1", (png) => png);
  remote.subscribe((event) => screen.hear(event.type));
  cancel = new AbortController();
}
beforeEach(() => {
  vi.useFakeTimers();
  setUp("vnc");
});
afterEach(() => vi.useRealTimers());

async function run<T>(promise: Promise<T>) {
  let out: { value?: T; error?: unknown } | undefined;
  promise.then((value) => (out = { value }), (error) => (out = { error }));
  for (let step = 0; !out && step < 200_000; step++) await vi.advanceTimersByTimeAsync(1);
  if (!out) throw new Error("끝나지 않았다");
  if ("error" in out) throw out.error;
  return out.value as T;
}
const act = (actions: DesktopAction[], options: Partial<Batch> = {}) =>
  run(perform({ adapter: remote, control, screen, actions, signal: cancel.signal, ...options }));
const shoot = async () => (await run(screen.shoot(cancel.signal))).image!.frameId;
const keys = () => remote.sent.filter((input) => input.kind === "key").map((input: any) => `${input.pressed ? "+" : "-"}${(input.keysym ?? input.scancode).toString(16)}`);
const later = (ms: number, step: () => void) => void setTimeout(step, ms);

describe("검사", () => {
  const wrong = (actions: unknown, frameId?: string) => {
    try {
      checkActions(actions, frameId);
    } catch (error) {
      return (error as { detail?: { message?: string } }).detail?.message;
    }
    return undefined;
  };

  it("틀린 조작이 하나라도 있으면 무엇이 왜 틀렸는지 알린다", () => {
    for (const [action, message] of [
      [{ type: "tap" }, "must have a type"],
      [{ type: "click", x: 1 }, "(click) needs y"],
      [{ type: "click", x: 1, y: -1 }, "(click) y must be a pixel"],
      [{ type: "click", x: 1, y: 1, button: "back" }, "left, middle or right"],
      [{ type: "click", x: 1, y: 1, clicks: 2 }, "does not take clicks. It takes x, y, button"],
      [{ type: "scroll", x: 1, y: 1, direction: "down", amount: 51 }, "from 1 to 50"],
      [{ type: "type_text", text: "" }, "non-empty"],
      [{ type: "type_text", text: "가".repeat(4001) }, "at most 4000"],
      [{ type: "key_press", key: "ENTR" }, '"ENTR", which is not a key name'],
      [{ type: "key_press", key: "가" }, "use type_text"],
      [{ type: "hotkey", keys: [] }, "1 to 6 key names"],
      [{ type: "hotkey", keys: ["CTRL", "WHAT"] }, '"WHAT"'],
      [{ type: "wait", ms: 30_001 }, "0 to 30000"],
      [{ type: "wait_for_screen_change", timeout_ms: 5 }, "does not take timeout_ms. It takes region, timeoutMs"],
      [{ type: "wait_for_screen_change", region: { x: 0, y: 0, width: 0, height: 1 } }, "{x, y, width, height}"],
      [null, "must have a type"],
    ] as const)
      expect(wrong([action], "f1")).toContain(message);
    expect(wrong([])).toContain("1 to 50");
    expect(wrong(Array(51).fill({ type: "wait", ms: 1 }))).toContain("1 to 50");
    expect(wrong([{ type: "wait", ms: 1 }, { type: "wait" }])).toContain("actions[1] (wait) needs ms");
  });

  it("좌표나 부분을 쓰면 어느 그림인지 있어야 한다", () => {
    const click = [{ type: "click", x: 1, y: 1 }];
    expect(() => checkActions(click, undefined)).toThrow("frame_required");
    expect(() => checkActions([{ type: "wait_for_screen_stable", region: { x: 0, y: 0, width: 5, height: 5 } }], undefined)).toThrow("frame_required");
    expect(wrong(click, "f1")).toBeUndefined();
    expect(wrong([{ type: "type_text", text: "ls" }, { type: "key_press", key: "enter" }])).toBeUndefined();
  });

  it("에이전트가 기다리라고 한 시간은 제한에 더한다", () => {
    expect(timeoutOf([{ type: "wait", ms: 2000 }, { type: "wait_for_screen_change", timeoutMs: 30_000 }])).toBe(42_000);
    expect(timeoutOf([{ type: "wait_for_screen_change" }, { type: "wait_for_screen_stable" }])).toBe(20_000);
    expect(timeoutOf([{ type: "type_text", text: "a\n" }, { type: "key_press", key: "TAB" }])).toBe(12_000);
    // 나눠 치는 긴 글은 부분마다 기다린다. 짧으면 다 치기 전에 끊기고, 에이전트가 처음부터 다시 친다.
    expect(timeoutOf([{ type: "type_text", text: "a".repeat(1500) }])).toBe(86_000);
    expect(timeoutOf([{ type: "wait_for_screen_change", timeoutMs: 120_000 }])).toBe(120_000);
    expect(timeoutOf([{ type: "wait", ms: 2000 }], 3000)).toBe(3000);
  });
});

it("기록에는 친 글자가 남지 않는다", () => {
  expect(
    summarize([
      { type: "hotkey", keys: ["win", "r"] },
      { type: "type_text", text: "비밀번호 1!" },
      { type: "key_press", key: "Enter" },
      { type: "key_press", key: "p" },
      { type: "key_down", key: " " },
      { type: "hotkey", keys: ["SHIFT", "p"] },
      { type: "hotkey", keys: ["CTRL", "SHIFT", "p"] },
      { type: "wait_for_screen_change" },
    ]),
  ).toEqual([
    { type: "hotkey", keys: "WIN+R" },
    { type: "type_text", chars: 7 },
    { type: "key_press", keys: "ENTER" },
    { type: "key_press", chars: 1 },
    { type: "key_down", chars: 1 },
    { type: "hotkey", chars: 1 },
    { type: "hotkey", keys: "CTRL+SHIFT+P" },
    { type: "wait_for_screen_change" },
  ]);
});

describe("실행", () => {
  it("실행 창을 열고 글자를 치고 Enter 까지 한 번에 한다", async () => {
    // 창은 단축키를 받고 200ms 뒤에 그려지기 시작하지만, 다 그려진 350ms 뒤에야 글자를 받는다. 프로그램은 Enter 를 받고 600ms
    // 뒤에 뜬다.
    let open = false;
    const lost: string[] = [];
    remote.onInput = (inputs) => {
      for (const input of inputs as any[]) {
        if (input.keysym === 0x72 && input.pressed && !open) {
          later(200, () => remote.paint(0, 600));
          later(350, () => ((open = true), remote.paint(0, 600)));
        }
        else if (input.keysym === 0xff0d && input.pressed) later(600, () => remote.paint(200, 200, 40));
        else if (input.pressed && input.keysym < 0x80 && !open) lost.push(String.fromCharCode(input.keysym));
      }
    };
    const { body, picture, failure } = await act([
      { type: "hotkey", keys: ["WIN", "R"] },
      { type: "wait_for_screen_change", timeoutMs: 2000 },
      { type: "type_text", text: "notepad" },
      { type: "key_press", key: "ENTER" },
    ]);
    expect(failure).toBeUndefined();
    expect(lost).toEqual([]);
    expect(body).toMatchObject({ completed: 4, changed: true, stable: true, screen: "full", image: { frameId: "f1" } });
    expect(body.results).toMatchObject([
      { type: "hotkey", ok: true }, { type: "wait_for_screen_change", ok: true }, { type: "type_text", ok: true }, { type: "key_press", ok: true },
    ]);
    expect(picture).toMatchObject({ mimeType: "image/png" });
  });

  /** 마지막 글자(또는 붙여넣기)와 Enter 사이. */
  const watchGap = (paint: () => void = () => undefined) => {
    const at = { text: 0, enter: 0 };
    remote.onInput = (inputs) => {
      for (const input of inputs as any[]) if (input.pressed) at[input.keysym === 0xff0d || input.scancode === 0x1c ? "enter" : "text"] = performance.now();
      paint();
    };
    return () => at.enter - at.text;
  };
  const between = (gap: number, low: number, high: number) => {
    expect(gap).toBeGreaterThanOrEqual(low);
    expect(gap).toBeLessThan(high);
  };

  it("글자에 이은 Enter 는 조금 띄워 누르고, 화면이 바뀌고 있어도 더 기다리지 않는다", async () => {
    // 시작 메뉴는 글자를 찾아본 뒤에야 Enter 를 받는다. 더 기다리면 그사이 늦게 뜬 창이 글자 없이 Enter 만 받는다.
    const gap = watchGap(() => [50, 200, 350, 500, 650].forEach((ms) => later(ms, () => remote.paint())));
    await act([{ type: "type_text", text: "notepad" }, { type: "key_press", key: "ENTER" }]);
    between(gap(), 250, 300);
    await act([{ type: "type_text", text: "notepad\n" }]);
    between(gap(), 250, 300);
    // 에이전트가 기다렸으면 또 띄우지 않는다.
    await act([{ type: "type_text", text: "d" }, { type: "wait", ms: 10 }, { type: "key_press", key: "RETURN" }]);
    expect(gap()).toBeLessThan(100);
  });

  it("느린 원격이면 글자가 화면에 나타날 만큼 띄운다", async () => {
    for (const [delay, low, high] of [[400, 480, 600], [900, 650, 700]]) {
      setUp("vnc");
      const gap = watchGap(() => later(delay, () => remote.paint()));
      await act([{ type: "key_press", key: "TAB" }]);
      await act([{ type: "type_text", text: "notepad\n" }]);
      between(gap(), low, high);
    }
  });

  it("늦게 나타난 글자를 Enter 가 바꾼 것으로 보지 않는다", async () => {
    remote.onInput = (inputs) => void ((inputs as any[]).some((input) => input.keysym === 0x64) && later(150, () => remote.paint()));
    const { body, failure } = await act([
      { type: "type_text", text: "notepad" }, { type: "key_press", key: "ENTER" },
      { type: "wait_for_screen_change", timeoutMs: 1000 }, { type: "type_text", text: "z" },
    ]);
    expect(failure?.message).toBe("wait_timeout");
    expect(body).toMatchObject({ completed: 2, failedIndex: 2 });
    expect((remote.sent as any[]).some((input) => input.keysym === 0x7a)).toBe(false);
  });

  it("앞의 대기가 조용한 것을 봤으면 다시 기다리지 않는다", async () => {
    remote.onInput = () => later(100, () => remote.paint());
    const { body } = await act([
      { type: "key_press", key: "F5" }, { type: "wait_for_screen_change" }, { type: "wait_for_screen_stable" },
    ]);
    expect((body.results as Array<{ ms: number }>)[2].ms).toBe(0);
    expect(body).toMatchObject({ completed: 3, stable: true });
    // 그사이 무언가 했으면 다시 본다.
    const again = await act([
      { type: "key_press", key: "F5" }, { type: "wait_for_screen_change" }, { type: "wait", ms: 10 }, { type: "wait_for_screen_stable" },
    ]);
    expect((again.body.results as Array<{ ms: number }>)[3].ms).toBeGreaterThan(200);
    // 기다린 뒤에 한 입력도 화면에 나타날 때까지 본다.
    const last = await act([{ type: "wait_for_screen_stable" }, { type: "key_press", key: "F5" }]);
    expect(last.body).toMatchObject({ changed: true, stable: true });
  });

  it.each([[1000, 1000], [undefined, 5000]])("화면이 바뀌기를 정한 만큼만 기다린다(%s)", async (timeoutMs, limit) => {
    const { body, failure } = await act([{ type: "wait_for_screen_change", ...(timeoutMs ? { timeoutMs } : {}) }]);
    expect(failure?.message).toBe("wait_timeout");
    between((body.results as Array<{ ms: number }>)[0].ms, limit, limit + 60);
  });

  it("실패한 뒤 화면까지 못 떠도 먼저 난 실패를 알린다", async () => {
    const snapshot = remote.snapshot.bind(remote);
    remote.snapshot = (id, request) => (request.image ? Promise.reject(new Error("core did not answer")) : snapshot(id, request));
    const { body, picture, failure } = await act([{ type: "wait_for_screen_change", timeoutMs: 300 }]);
    expect(failure?.message).toBe("wait_timeout");
    expect(body).toMatchObject({ completed: 0, failedIndex: 0 });
    expect(picture).toBeUndefined();
  });

  it("다 해 놓고 화면을 못 떴으면 성공이라고 하지 않는다", async () => {
    const snapshot = remote.snapshot.bind(remote);
    remote.snapshot = (id, request) => (request.image ? Promise.reject(new Error("core did not answer")) : snapshot(id, request));
    await expect(act([{ type: "key_press", key: "a" }])).rejects.toThrow("screen_unavailable");
  });

  it("부분이 조용한 것만 봤으면 화면 전체는 따로 기다린다", async () => {
    const frameId = await shoot();
    const busy = setInterval(() => remote.paint(800, 0, 20), 100);
    later(1500, () => clearInterval(busy));
    const { body } = await act([
      { type: "wait_for_screen_stable", region: { x: 0, y: 400, width: 300, height: 300 } }, { type: "wait_for_screen_stable" },
    ], { frameId });
    const [part, whole] = body.results as Array<{ ms: number }>;
    expect(part.ms).toBeLessThan(500);
    expect(whole.ms).toBeGreaterThan(900);
  });

  it("기다린 화면이 안 오면 뒤의 조작을 하지 않고 지금 화면을 준다", async () => {
    const { body, picture, failure } = await act([
      { type: "key_press", key: "F5" },
      { type: "wait_for_screen_change", timeoutMs: 1000 },
      { type: "type_text", text: "rm" },
    ]);
    expect(failure?.message).toBe("wait_timeout");
    expect(body).toMatchObject({ completed: 1, failedIndex: 1, changed: false, screen: "full" });
    expect((body.results as unknown[]).length).toBe(2);
    expect(picture).toBeDefined();
    expect(keys()).toEqual(["+ffc2", "-ffc2"]);
  });

  it("줄여서 보여 준 그림의 좌표를 원격의 픽셀로 옮긴다", async () => {
    remote.resize(1920, 1080);
    const frameId = await shoot();
    await act([{ type: "click", x: 728, y: 409 }, { type: "drag", x: 0, y: 0, toX: 1455, toY: 818 }], { frameId });
    expect(remote.sent.slice(0, 3)).toEqual([
      { kind: "mouseMove", x: 960, y: 540 },
      { kind: "mouseButton", button: 0, pressed: true, x: 960, y: 540 },
      { kind: "mouseButton", button: 0, pressed: false, x: 960, y: 540 },
    ]);
    const drag = remote.sent.slice(3) as any[];
    expect(drag[0]).toEqual({ kind: "mouseMove", x: 0, y: 0 });
    expect(drag.filter((input) => input.kind === "mouseMove").length).toBe(11);
    expect(drag.at(-1)).toEqual({ kind: "mouseButton", button: 0, pressed: false, x: 1919, y: 1079 });
  });

  it("그림 밖이거나 옛 그림이면 아무것도 보내지 않고 새 화면을 준다", async () => {
    const frameId = await shoot();
    const outside = await act([{ type: "key_press", key: "a" }, { type: "click", x: 1280, y: 0 }], { frameId });
    expect(outside.failure).toMatchObject({ message: "invalid_arguments", detail: { message: expect.stringContaining("1280x800") } });
    remote.resize(1024, 768);
    const old = await act([{ type: "key_press", key: "a" }, { type: "click", x: 5, y: 5 }], { frameId });
    expect(old.failure?.message).toBe("frame_outdated");
    expect(old.body).toMatchObject({ completed: 0, screen: "full", desktop: { width: 1024, height: 768 } });
    expect(old.body.failedIndex).toBeUndefined();
    expect(remote.sent).toEqual([]);
  });

  it("도중에 크기가 바뀌면 좌표를 쓰는 조작 앞에서 멈춘다", async () => {
    const frameId = await shoot();
    remote.onInput = () => remote.resize(1024, 768);
    // 좌표를 쓰지 않는 조작은 그대로 한다.
    const { body, failure } = await act(
      [{ type: "key_press", key: "F11" }, { type: "key_press", key: "F5" }, { type: "click", x: 5, y: 5 }], { frameId },
    );
    expect(failure?.message).toBe("frame_outdated");
    expect(body).toMatchObject({ completed: 2, failedIndex: 2 });
    expect(remote.sent.some((input) => input.kind === "mouseButton")).toBe(false);
  });

  it("맨 앞의 대기는 에이전트가 본 그림에서 바뀌었는지 본다", async () => {
    const frameId = await shoot();
    // 에이전트가 생각하는 사이에 이미 바뀌었다.
    remote.paint();
    const seen = await act([{ type: "wait_for_screen_change", timeoutMs: 1000 }], { frameId });
    expect(seen.failure).toBeUndefined();
    const { failure } = await act([{ type: "wait_for_screen_change", timeoutMs: 1000 }]);
    expect(failure?.message).toBe("wait_timeout");
  });

  it("부분만 기다리면 다른 곳이 계속 바뀌어도 끝난다", async () => {
    const frameId = await shoot();
    const busy = setInterval(() => remote.paint(800, 0, 20), 100);
    const start = performance.now();
    const region = { x: 0, y: 400, width: 300, height: 300 };
    const { body } = await act([{ type: "key_press", key: "TAB" }, { type: "wait_for_screen_stable", region }], { frameId });
    expect(body).toMatchObject({ completed: 2, stable: true });
    // 마지막이 기다리기면 전체 화면을 한 번 더 기다리지 않는다.
    expect(performance.now() - start).toBeLessThan(2000);

    remote.onInput = () => later(300, () => remote.paint(0, 400, 5));
    const again = performance.now();
    const next = await act([{ type: "key_press", key: "TAB" }, { type: "wait_for_screen_change", region }], { frameId });
    clearInterval(busy);
    expect(next.body).toMatchObject({ completed: 2, stable: true, changed: true });
    expect(performance.now() - again).toBeLessThan(2000);
  });

  it("화면을 돌려주지 말라고 하면 달라졌는지만 알린다", async () => {
    remote.onInput = () => remote.paint(0, 0, 1);
    const { body, picture } = await act([{ type: "key_press", key: "SPACE" }], { returnScreenshot: false, waitForStable: false });
    expect(body).toMatchObject({ completed: 1, changed: true, screen: "none" });
    expect(body.stable).toBeUndefined();
    expect(picture).toBeUndefined();
  });

  it("시간이 다 되면 거기서 멈춘다", async () => {
    const { body, failure } = await act([{ type: "wait", ms: 5000 }, { type: "key_press", key: "a" }], { timeoutMs: 1000 });
    expect(failure?.message).toBe("timeout");
    expect(body).toMatchObject({ completed: 0, failedIndex: 0, screen: "full" });
    expect(remote.sent).toEqual([]);
  });

  it("세션이 끝나면 화면 없이 그렇다고 알린다", async () => {
    later(500, () => remote.close());
    const { body, picture, failure } = await act([{ type: "wait_for_screen_change", timeoutMs: 5000 }]);
    expect(failure?.message).toBe("session_closed");
    expect(body.screen).toBeUndefined();
    expect(picture).toBeUndefined();
  });
});

describe("눌린 키", () => {
  const hold: DesktopAction[] = [{ type: "key_down", key: "CTRL" }, { type: "wait", ms: 5000 }, { type: "key_up", key: "CTRL" }];

  it("취소하면 바로 멈추고 뗀다", async () => {
    later(300, () => cancel.abort(new Error("cancelled")));
    const began = performance.now();
    await expect(act(hold)).rejects.toThrow("cancelled");
    expect(performance.now() - began).toBeLessThan(320);
    expect(keys()).toEqual(["+ffe3", "-ffe3"]);
  });

  it("사용자가 끼어들면 먼저 떼고, 사용자의 클릭을 보낸 뒤 지금 화면을 준다", async () => {
    later(300, () => remote.send("app-1", control.fromUser("app-1", [{ kind: "mouseButton", button: 0, pressed: true, x: 7, y: 8 }])));
    const { body, picture, failure } = await act(hold);
    expect(failure?.message).toBe("user_takeover");
    expect(body).toMatchObject({ completed: 1, failedIndex: 1 });
    expect(picture).toBeDefined();
    expect(remote.sent.map((input) => input.kind)).toEqual(["key", "key", "mouseButton"]);
    const again = await act([{ type: "key_press", key: "a" }]);
    expect(again.failure?.message).toBe("user_active");
    expect(again.body).toMatchObject({ completed: 0, screen: "full" });
  });

  it("끝까지 누르고 있던 것도 다음 호출로 넘어가지 않는다", async () => {
    await act([{ type: "key_down", key: "ALT" }, { type: "key_press", key: "TAB" }]);
    expect(keys()).toEqual(["+ffe9", "+ff09", "-ff09", "-ffe9"]);
  });
});

describe("키", () => {
  it("VNC 에는 keysym 을, RDP 에는 스캔코드를 보낸다", async () => {
    await act([{ type: "hotkey", keys: ["CTRL", "C"] }, { type: "key_press", key: "PAGE_DOWN" }]);
    expect(keys()).toEqual(["+ffe3", "+63", "-63", "-ffe3", "+ff56", "-ff56"]);
    setUp("rdp");
    await act([{ type: "hotkey", keys: ["CTRL", "C"] }, { type: "key_press", key: "HANGUL" }]);
    expect(keys()).toEqual(["+1d", "+2e", "-2e", "-1d", "+e038", "-e038"]);
  });

  it("Shift 를 눌러야 나오는 기호면 Shift 를 끼워 넣는다", async () => {
    await act([{ type: "hotkey", keys: ["CTRL", "+"] }, { type: "key_press", key: "?" }, { type: "hotkey", keys: ["CTRL", "SHIFT", "s"] }]);
    expect(keys()).toEqual([
      "+ffe3", "+ffe1", "+2b", "-2b", "-ffe1", "-ffe3",
      "+ffe1", "+3f", "-3f", "-ffe1",
      "+ffe3", "+ffe1", "+53", "-53", "-ffe1", "-ffe3",
    ]);
  });

  it("Shift 를 누르고 있을 때만 대문자가 된다", async () => {
    const held = (key: string): DesktopAction[] => [{ type: "key_down", key }, { type: "key_press", key: "a" }, { type: "key_up", key }];
    await act(held("SHIFT"));
    expect(keys()).toEqual(["+ffe1", "+41", "-41", "-ffe1"]);
    remote.sent.length = 0;
    await act(held("CTRL"));
    expect(keys()).toEqual(["+ffe3", "+61", "-61", "-ffe3"]);
  });

  it("휠은 자리를 먼저 보내고 한 칸씩 굴린다", async () => {
    const frameId = await shoot();
    await act([{ type: "scroll", x: 10, y: 20, direction: "down", amount: 2 }], { frameId });
    expect((remote.sent as any[]).filter((input) => input.kind === "wheel")).toEqual(Array(2).fill({ kind: "wheel", vertical: true, delta: -1, x: 10, y: 20 }));
    setUp("rdp");
    await act([{ type: "scroll", x: 10, y: 20, direction: "right", amount: 1 }], { frameId: await shoot() });
    expect(remote.sent.slice(-2)).toEqual([{ kind: "mouseMove", x: 10, y: 20 }, { kind: "wheel", vertical: false, delta: 120 }]);
  });
});

describe("글자", () => {
  const typed = (inputs: WireInput[]) =>
    (inputs as any[])
      .filter((input) => input.pressed)
      .map((input) => input.character ?? (input.keysym === 0xff0d || input.scancode === 0x1c ? "⏎" : input.keysym === 0xff09 || input.scancode === 0x0f ? "⇥" : String.fromCodePoint(input.keysym > 0xffffff ? input.keysym - 0x01000000 : input.keysym)))
      .join("");

  it("VNC 는 50자씩, 줄바꿈과 탭은 키로 보낸다", async () => {
    const parts: number[] = [];
    remote.onInput = (inputs) => void parts.push(inputs.length / 2);
    const text = "가나😀\t1!\r\n" + "x".repeat(100);
    await act([{ type: "type_text", text }]);
    expect(typed(remote.sent)).toBe("가나😀⇥1!⏎" + "x".repeat(100));
    expect(parts).toEqual([50, 50, 7]);
    // 스캔코드를 실으면 원격 자판의 글자로 바뀐다. 글자에는 싣지 않는다.
    expect((remote.sent as any[]).filter((input) => input.keysym === 0x78).every((input) => input.keycode === 0)).toBe(true);
  });

  it("RDP 는 40자까지 치고, 더 길면 원격 클립보드로 붙여넣는다", async () => {
    setUp("rdp");
    await act([{ type: "type_text", text: "한글 ok\n" }]);
    expect(typed(remote.sent)).toBe("한글 ok⏎");
    expect(remote.pasted).toEqual([]);

    remote.sent.length = 0;
    const text = "줄 하나\n" + "가".repeat(60);
    const { body } = await act([{ type: "type_text", text }]);
    expect(remote.pasted).toEqual([text.replace("\n", "\r\n")]);
    expect(keys()).toEqual(["+1d", "+2f", "-2f", "-1d"]);
    expect(body.results).toMatchObject([{ type: "type_text", ok: true, pasted: true }]);

    // 끝의 줄바꿈은 붙여넣지 않고 누른다. 터미널은 줄바꿈이 든 글을 붙여넣으면 묻거나 실행하지 않는다.
    remote.sent.length = remote.pasted.length = 0;
    await act([{ type: "type_text", text: "나".repeat(50) + "\n" }]);
    expect(remote.pasted).toEqual(["나".repeat(50)]);
    expect(keys()).toEqual(["+1d", "+2f", "-2f", "-1d", "+1c", "-1c"]);
  });

  it("붙여넣은 글이 나타난 뒤에야 다음 글을 클립보드에 싣는다", async () => {
    setUp("rdp");
    const set: number[] = [];
    const shown: number[] = [];
    vi.spyOn(remote, "setClipboard").mockImplementation(() => void set.push(performance.now()));
    remote.onInput = (inputs) => {
      if ((inputs as any[]).some((input) => input.scancode === 0x2f && input.pressed)) later(700, () => (shown.push(performance.now()), remote.paint()));
    };
    const long = { type: "type_text", text: "가".repeat(60) + "\n" };
    await act([long, long], { waitForStable: false });
    expect(set).toHaveLength(2);
    expect(set[1]).toBeGreaterThan(shown[0]);
    // 끝에서 기다리지 말라고 해도, 다음 호출이 덮지 않게 다 가져가기를 기다린다.
    await act([long], { waitForStable: false });
    expect(set[2]).toBeGreaterThan(shown[1]);
    expect(performance.now()).toBeGreaterThan(shown[2]);
  });

  it("원격 클립보드를 쓸 수 없는 RDP 면(호스트 설정, 서버 정책) 나눠 치고 확인하라고 알린다", async () => {
    setUp("rdp");
    remote.clipboard = false;
    const parts: number[] = [];
    const at: number[] = [];
    remote.onInput = (inputs) => {
      parts.push(inputs.length / 2);
      at.push(performance.now());
      later(400, () => remote.paint());
    };
    const { body } = await act([{ type: "type_text", text: "a".repeat(90) }]);
    expect(parts).toEqual([40, 40, 10]);
    // 앞의 것이 화면에 나타난 뒤에 이어 친다. 몰아 보내면 바쁜 윈도우가 글자를 뒤섞는다.
    expect(Math.min(at[1] - at[0], at[2] - at[1])).toBeGreaterThan(400);
    expect(remote.pasted).toEqual([]);
    expect((body.results as any[])[0].note).toContain("check on the screen");
  });
});
