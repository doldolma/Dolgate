import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRemote } from "./fake-remote";
import { DesktopScreen, MARKS, toRemoteArea, toRemotePoint, type Frame } from "./screen";

let remote: FakeRemote;
let screen: DesktopScreen;
const toJpeg = vi.fn((_png: Uint8Array) => new Uint8Array([1, 2, 3]));
const never = new AbortController().signal;

beforeEach(() => {
  vi.useFakeTimers();
  remote = new FakeRemote();
  screen = new DesktopScreen(remote, "app-1", toJpeg);
  remote.subscribe((event) => screen.hear(event.type));
});
afterEach(() => {
  vi.useRealTimers();
  toJpeg.mockClear();
});

/** 약속이 끝날 때까지 시간을 흘린다. 걸린 시간도 준다. */
async function run<T>(promise: Promise<T>, limit = 60_000) {
  const start = performance.now();
  let out: { value?: T; error?: unknown } | undefined;
  promise.then((value) => (out = { value }), (error) => (out = { error }));
  while (!out && performance.now() - start < limit) await vi.advanceTimersByTimeAsync(1);
  if (!out) throw new Error("끝나지 않았다");
  if ("error" in out) throw out.error;
  return { value: out.value as T, ms: performance.now() - start };
}
const later = (ms: number, act: () => void) => void setTimeout(act, ms);

describe("그림", () => {
  it("번호와 크기를 붙이고, 작으면 PNG 크면 JPEG 로 준다", async () => {
    const { value: small } = await run(screen.shoot(never));
    expect(small).toMatchObject({
      screen: "full",
      desktop: { width: 1280, height: 800 },
      image: { frameId: "f1", width: 1280, height: 800 },
      picture: { mimeType: "image/png" },
    });
    expect(toJpeg).not.toHaveBeenCalled();
    remote.weight = 800 * 1024;
    const { value: large } = await run(screen.shoot(never));
    expect(large).toMatchObject({ image: { frameId: "f2" }, picture: { mimeType: "image/jpeg", data: "AQID" } });
  });

  it("부분만 떠도 화면 전체를 적어 둔다", async () => {
    const region = { x: 100, y: 50, width: 300, height: 200 };
    const { value } = await run(screen.shoot(never, { region }));
    expect(value).toMatchObject({ screen: "region", image: { width: 300, height: 200 } });
    const mark = screen.frame("f1").mark;
    remote.paint(800, 600);
    expect((await run(screen.changed(mark, { limitMs: 100 }, never))).value).toMatchObject({ changed: true });
  });

  it("아직 그려지지 않았으면 기다리고, 끝내 오지 않으면 그림 없이 알린다", async () => {
    remote.painted = false;
    later(700, () => {
      remote.painted = true;
      remote.paint();
    });
    expect((await run(screen.shoot(never))).value.screen).toBe("full");
    remote.painted = false;
    const { value, ms } = await run(screen.shoot(never));
    expect(value).toMatchObject({ screen: "blank", note: expect.stringContaining("all black") });
    expect(value.image ?? value.picture).toBeUndefined();
    expect(ms).toBeGreaterThan(4900);
    // 모니터가 꺼진 원격일 수 있다. 부를 때마다 다시 기다리지 않는다.
    const again = await run(screen.shoot(never));
    expect(again.value.screen).toBe("blank");
    expect(again.ms).toBeLessThan(50);
    remote.painted = true;
    expect((await run(screen.shoot(never))).value).toMatchObject({ screen: "full", image: { frameId: "f4" } });
    // 크기가 바뀌어 새로 그려지는 화면은 기다린다.
    remote.painted = false;
    remote.resize(1024, 768);
    later(700, () => {
      remote.painted = true;
      remote.paint();
    });
    expect((await run(screen.shoot(never))).value.screen).toBe("full");
  });

  it("견줄 화면을 주면 달라졌는지도 본다", async () => {
    await run(screen.mark(MARKS.start, never));
    expect((await run(screen.shoot(never, { since: MARKS.start }))).value.changed).toBe(false);
    remote.paint(0, 0, 1);
    expect((await run(screen.shoot(never, { since: MARKS.start }))).value.changed).toBe(true);
  });

  it("화면이 새로 만들어지면 옛 그림의 좌표를 받지 않는다", async () => {
    await run(screen.shoot(never));
    const frame = screen.frame("f1");
    remote.resize(1024, 768);
    // 알림만으로는 새 크기를 모른다. 확인하고 나서 거절한다.
    await expect(run(screen.confirm(frame, never))).rejects.toThrow("frame_outdated");
    await run(screen.shoot(never));
    await run(screen.confirm(screen.frame("f2"), never));
    // 폭은 그대로이고 높이만 바뀌어도 그렇다(작업 표시줄이 나타난 원격 창).
    remote.resize(1024, 700);
    await expect(run(screen.confirm(screen.frame("f2"), never))).rejects.toThrow("frame_outdated");
    await run(screen.shoot(never));
    // RDP 는 그래픽 방식을 바꿔 스스로 다시 붙을 수 있다. 크기가 같아도 새 화면이다.
    screen.frame("f3");
    screen.hear("connected");
    expect(() => screen.frame("f3")).toThrow("frame_outdated");
    expect(() => screen.frame("f99")).toThrow("frame_outdated");
  });

  it("그림을 만드는 사이에 크기가 바뀌었으면 그 그림의 좌표를 받지 않는다", async () => {
    await run(screen.shoot(never));
    const snapshot = remote.snapshot.bind(remote);
    // 그림은 늦게 온다. 그사이 바뀐 크기를 다른 물음이 먼저 안다.
    remote.snapshot = async (id, request) => {
      const answer = await snapshot(id, request);
      if (request.image) await new Promise((resolve) => setTimeout(resolve, 80));
      return answer;
    };
    const late = screen.shoot(never);
    remote.resize(1024, 768);
    await run(screen.mark(MARKS.start, never));
    expect((await run(late)).value.image?.frameId).toBe("f2");
    expect(() => screen.frame("f2")).toThrow("frame_outdated");
    await run(screen.shoot(never));
    await run(screen.confirm(screen.frame("f3"), never));
  });

  it("그림은 최근 32장까지 기억한다", async () => {
    for (let count = 0; count < 33; count++) await run(screen.shoot(never));
    expect(() => screen.frame("f1")).toThrow("frame_outdated");
    expect(new Set(Array.from({ length: 32 }, (_, index) => screen.frame(`f${index + 2}`).mark)).size).toBe(32);
  });

  it("세션이 끝났거나 코어가 못 하면 그 까닭으로 끝난다", async () => {
    remote.snapshot = () => Promise.reject(new Error("core did not answer"));
    await expect(run(screen.shoot(never))).rejects.toMatchObject({
      message: "screen_unavailable",
      detail: { message: "core did not answer" },
    });
    remote = new FakeRemote();
    screen = new DesktopScreen(remote, "app-1", toJpeg);
    remote.close();
    await expect(run(screen.shoot(never))).rejects.toThrow("session_closed");
  });
});

describe("좌표", () => {
  const frame = (area: Frame["area"], width: number, height: number): Frame => ({ id: "f1", area, width, height, mark: 0, generation: 0 });
  const whole = frame({ x: 0, y: 0, width: 1920, height: 1080 }, 1456, 819);

  it("줄인 그림의 점을 원격의 픽셀로 옮긴다", () => {
    expect(toRemotePoint(whole, 0, 0)).toEqual({ x: 0, y: 0 });
    expect(toRemotePoint(whole, 1455, 818)).toEqual({ x: 1919, y: 1079 });
    expect(toRemotePoint(whole, 728, 409)).toEqual({ x: 960, y: 540 });
    expect(toRemotePoint(whole, 1456, 0)).toBeNull();
    expect(toRemotePoint(whole, 0, -1)).toBeNull();
    // 원본 크기로 뜬 부분은 그 자리만큼 밀린다.
    expect(toRemotePoint(frame({ x: 100, y: 50, width: 300, height: 200 }, 300, 200), 10, 20)).toEqual({ x: 110, y: 70 });
  });

  it("사각형은 걸친 픽셀까지 담고 그림 밖은 자른다", () => {
    expect(toRemoteArea(whole, { x: 0, y: 0, width: 1456, height: 819 })).toEqual(whole.area);
    expect(toRemoteArea(whole, { x: 1400, y: 800, width: 500, height: 500 })).toEqual({ x: 1846, y: 1054, width: 74, height: 26 });
    expect(toRemoteArea(whole, { x: 1456, y: 0, width: 10, height: 10 })).toBeNull();
    expect(toRemoteArea(whole, { x: 0, y: 0, width: 0, height: 10 })).toBeNull();
    expect(toRemoteArea(whole, { x: -1, y: 0, width: 10, height: 10 })).toBeNull();
    expect(toRemoteArea(whole, { x: 0, y: -1, width: 10, height: 10 })).toBeNull();
  });
});

describe("바뀔 때까지", () => {
  beforeEach(() => run(screen.mark(MARKS.input, never)));

  it("바뀌고 잠잠해지면 끝난다", async () => {
    // 창은 여러 번에 나눠 그려진다. 다 그려지기 전에 끝나면 다음 글자가 사라진다.
    for (const ms of [600, 750, 900]) later(ms, () => remote.paint());
    const { value, ms } = await run(screen.changed(MARKS.input, { limitMs: 5000 }, never));
    expect(value).toEqual({ changed: true, stable: true });
    expect(ms).toBeGreaterThanOrEqual(1200);
    expect(ms).toBeLessThan(1350);
  });

  it("부르기 전에 이미 바뀌었으면 잠잠한지만 본다", async () => {
    remote.paint();
    const { ms } = await run(screen.changed(MARKS.input, { limitMs: 5000 }, never));
    expect(ms).toBeLessThan(330);
  });

  it("계속 바뀌면 2초까지만 더 본다", async () => {
    const video = setInterval(() => remote.paint(), 100);
    const { value, ms } = await run(screen.changed(MARKS.input, { limitMs: 30_000 }, never));
    clearInterval(video);
    expect(value).toEqual({ changed: true, stable: false });
    expect(ms).toBeLessThan(2300);
  });

  it("커서 깜박임만으로는 끝나지 않는다", async () => {
    const blink = setInterval(() => remote.paint(400, 400, 2), 500);
    expect((await run(screen.changed(MARKS.input, { limitMs: 3000 }, never))).value.changed).toBe(false);
    clearInterval(blink);
  });

  it("부분을 정하면 한 칸도 세고, 그 밖의 변화는 보지 않는다", async () => {
    const region = { x: 0, y: 0, width: 100, height: 100 };
    remote.paint(800, 600, 30);
    expect((await run(screen.changed(MARKS.input, { region, limitMs: 500 }, never))).value.changed).toBe(false);
    remote.paint(16, 16, 1);
    expect((await run(screen.changed(MARKS.input, { region, limitMs: 500 }, never))).value.changed).toBe(true);
  });

  it("그만두라고 하면 바로 멈춘다", async () => {
    const stop = new AbortController();
    later(300, () => stop.abort(new Error("stopped")));
    const start = performance.now();
    await expect(run(screen.changed(MARKS.input, { limitMs: 5000 }, stop.signal))).rejects.toThrow("stopped");
    expect(performance.now() - start).toBeLessThan(310);
    // 코어의 답을 기다리는 중이어도 그렇다.
    remote.latency = 10_000;
    const again = new AbortController();
    later(300, () => again.abort(new Error("stopped")));
    const began = performance.now();
    await expect(run(screen.shoot(again.signal))).rejects.toThrow("stopped");
    expect(performance.now() - began).toBeLessThan(310);
  });
});

describe("조용해질 때까지", () => {
  /** 입력을 보내고, 원격이 delay 뒤에 바꾸기 시작해 steps 번 이어 바꾼다. */
  const send = async (delay: number, steps = 1, every = 100) => {
    await run(screen.mark(MARKS.input, never));
    for (let step = 0; step < steps; step++) later(delay + step * every, () => remote.paint());
    return { since: MARKS.input, sentAt: performance.now() };
  };

  it("바뀌기 시작해서 조용해질 때까지 기다린다", async () => {
    const input = await send(80, 5);
    const { value, ms } = await run(screen.quiet({ limitMs: 5000 }, never, input));
    expect(value).toEqual({ stable: true, changed: true });
    expect(ms).toBeGreaterThan(480 + 290);
    expect(ms).toBeLessThan(480 + 450);
  });

  it("느린 네트워크에 맞춰 더 기다린다 — 바뀌기 전의 화면을 주지 않는다", async () => {
    for (let count = 0; count < 5; count++) await run(screen.quiet({ limitMs: 5000 }, never, await send(700)));
    // 입력이 700ms 뒤에야 보이는 원격이다. 0.4초만 기다리면 옛 화면이 나간다.
    expect((await run(screen.quiet({ limitMs: 5000 }, never, await send(900)))).value.changed).toBe(true);
  });

  it("빠른 원격에서 아무것도 안 바뀌면 오래 끌지 않는다", async () => {
    await run(screen.quiet({ limitMs: 5000 }, never, await send(50)));
    const input = await send(1e6);
    const { value, ms } = await run(screen.quiet({ limitMs: 5000 }, never, input));
    expect(value).toEqual({ stable: true, changed: false });
    expect(ms).toBeLessThan(480);
  });

  it("계속 바뀌면 시간이 다 됐을 때 그렇다고 알린다. 조용한 부분만 보면 바로 끝난다", async () => {
    const busy = setInterval(() => remote.paint(800, 0, 20), 100);
    const all = await run(screen.quiet({ limitMs: 3000 }, never));
    expect(all.value).toEqual({ stable: false, changed: true });
    const part = await run(screen.quiet({ limitMs: 3000, region: { x: 0, y: 400, width: 300, height: 300 } }, never));
    expect(part.value).toEqual({ stable: true, changed: false });
    expect(part.ms).toBeLessThan(400);
    clearInterval(busy);
  });

  it("조금씩 이어지는 변화도 쌓이면 센다", async () => {
    let at = 0;
    const typing = setInterval(() => remote.paint((at += 16), 0, 1), 60);
    later(2000, () => clearInterval(typing));
    const { ms } = await run(screen.quiet({ limitMs: 5000 }, never));
    expect(ms).toBeGreaterThan(2000);
  });

  it("크기가 바뀌는 중에는 새 그림이 올 때까지 조용하다고 하지 않는다", async () => {
    later(100, () => {
      remote.painted = false;
      remote.resize(1024, 768);
    });
    later(1200, () => {
      remote.painted = true;
      remote.paint();
    });
    const { value, ms } = await run(screen.quiet({ limitMs: 5000 }, never));
    expect(value).toEqual({ stable: true, changed: true });
    expect(ms).toBeGreaterThan(1500);
  });
});

describe("코어에 묻는 횟수", () => {
  it("많이 바빠도 자주 묻지 않는다", async () => {
    const busy = setInterval(() => remote.paint(), 8);
    await run(screen.quiet({ limitMs: 1000 }, never));
    clearInterval(busy);
    expect(remote.asked.length).toBeLessThan(22);
  });

  it("그려진 것이 없으면 드물게 묻고, 그려지면 바로 본다", async () => {
    await run(screen.mark(MARKS.input, never));
    remote.paint(400, 400, 1);
    await run(screen.changed(MARKS.input, { limitMs: 3000 }, never));
    expect(remote.asked.length).toBeLessThan(15);
    later(2020, () => remote.paint());
    const { ms } = await run(screen.changed(MARKS.input, { limitMs: 9000 }, never));
    // 다음에 물을 때(0.25초 뒤)까지 기다리지 않는다. 0.3초는 잠잠해지는 것을 보는 시간이다.
    expect(ms).toBeLessThan(2020 + 380);
    remote.painted = false;
    remote.asked.length = 0;
    await run(screen.painted(3000, never));
    expect(remote.asked.length).toBeLessThan(15);
  });
});
