import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RdpInputEvent, VncInputEvent } from "@shared";
import type { RemoteScreenEvent } from "../../remote-snapshot";
import { encodeRdp, encodeVnc, type DesktopAdapter, type WireInput } from "./adapter";
import { DesktopControl } from "./control";
import { CTRL, parseKey } from "./keys";

const A = parseKey("a")!.key;
let sent: WireInput[];
let time: number;
let tell: (event: RemoteScreenEvent) => void;
let rdp: DesktopAdapter;
let vnc: DesktopAdapter;
let control: DesktopControl;

const fake = (kind: "rdp" | "vnc") =>
  ({
    kind,
    encode: kind === "rdp" ? encodeRdp : encodeVnc,
    send: (_id: string, inputs: WireInput[]) => void sent.push(...inputs),
    subscribe: (listener: typeof tell) => {
      tell = listener;
      return () => undefined;
    },
  }) as unknown as DesktopAdapter;

beforeEach(() => {
  sent = [];
  time = 100_000;
  rdp = fake("rdp");
  vnc = fake("vnc");
  control = new DesktopControl({ rdp, vnc }, () => time);
});

const move = (x: number, y: number): RdpInputEvent => ({ kind: "mouseMove", x, y });
const button = (pressed: boolean): RdpInputEvent => ({ kind: "mouseButton", button: 0, pressed });
const key = (scancode: number, pressed: boolean): RdpInputEvent => ({ kind: "key", scancode, pressed });
const user = (...events: RdpInputEvent[]) => control.fromUser("s", events);

describe("에이전트가 없을 때", () => {
  it("사용자의 입력을 그대로 보낸다", () => {
    const events = [move(1, 2), button(true), button(false), key(0x1d, true), key(0x1e, true), key(0x1e, false), key(0x1d, false)];
    expect(user(...events)).toEqual(events);
    // 누른 적 없는 것을 떼는 것도 그대로 보낸다(예전 동작).
    expect(user(button(false))).toEqual([button(false)]);
  });
});

describe("에이전트가 조작하는 동안", () => {
  it("사용자가 움직이거나 보조 키만 누르면 계속한다", () => {
    const turn = control.begin(rdp, "s");
    expect(user(move(5, 6), key(0x1d, true), key(0x1d, false))).toEqual([]);
    expect(turn.signal.aborted).toBe(false);
    turn.end();
    expect(sent).toEqual([]);
  });

  it("사용자가 클릭하면 멈추고, 눌러 둔 것을 뗀 뒤 사용자의 자리에서 클릭한다", () => {
    const turn = control.begin(rdp, "s");
    turn.send([{ kind: "key", key: CTRL, pressed: true }, { kind: "button", button: 2, pressed: true, x: 900, y: 700 }]);
    expect(user(move(5, 6))).toEqual([]);
    expect(user(button(true))).toEqual([
      move(900, 700),
      { kind: "mouseButton", button: 2, pressed: false },
      key(0x1d, false),
      move(5, 6),
      button(true),
    ]);
    expect(turn.signal.reason).toMatchObject({ message: "user_takeover" });
    expect(() => turn.send([{ kind: "move", x: 1, y: 1 }])).toThrow("user_takeover");
    // 멈춘 쪽이 아직 정리하는 중이어도 사용자가 끄는 것은 바로 간다.
    expect(user(move(7, 8))).toEqual([move(7, 8)]);
    // 멈춘 쪽이 뒤늦게 끝내도 사용자의 클릭을 건드리지 않는다.
    sent = [];
    turn.end();
    expect(sent).toEqual([]);
    expect(user(button(false))).toEqual([button(false)]);
  });

  it("보조 키를 누르고 있다가 글자를 누르면 그 단축키가 간다", () => {
    const turn = control.begin(rdp, "s");
    expect(user(key(0x1d, true))).toEqual([]);
    expect(user(key(0x2e, true))).toEqual([key(0x1d, true), key(0x2e, true)]);
    expect(turn.signal.aborted).toBe(true);
    expect(user(key(0x2e, false), key(0x1d, false))).toEqual([key(0x2e, false), key(0x1d, false)]);
  });

  it("에이전트가 끝나면 사용자가 누르고 있던 보조 키와 잠금 상태를 보낸다", () => {
    const turn = control.begin(rdp, "s");
    const locks: RdpInputEvent = { kind: "locks", caps: true, num: true, scroll: false };
    expect(user(locks, key(0x1d, true))).toEqual([]);
    turn.end();
    expect(sent).toEqual([locks, key(0x1d, true)]);
    expect(user(key(0x1d, false))).toEqual([key(0x1d, false)]);
    // 한 번 보낸 것은 다음 차례에 또 보내지 않는다.
    time += 3000;
    control.begin(rdp, "s").end();
    expect(sent).toHaveLength(2);
  });

  it("사용자가 누르지 않은 것을 떼는 입력은 버린다 — 에이전트가 끌던 것이 놓이지 않는다", () => {
    const turn = control.begin(vnc, "s");
    turn.send([{ kind: "button", button: 0, pressed: true, x: 1, y: 1 }]);
    const release: VncInputEvent = { kind: "mouseButton", button: 0, pressed: false, x: 9, y: 9 };
    expect(control.fromUser("s", [release])).toEqual([]);
    sent = [];
    turn.end();
    expect(sent).toEqual([{ kind: "mouseButton", button: 0, pressed: false, x: 1, y: 1 }]);
  });

  it("끝나면 눌러 둔 것을 마지막 것부터 뗀다", () => {
    const turn = control.begin(vnc, "s");
    turn.send([
      { kind: "key", key: CTRL, pressed: true },
      { kind: "key", key: A, pressed: true },
      { kind: "key", key: A, pressed: false },
      { kind: "button", button: 0, pressed: true, x: 3, y: 4 },
    ]);
    sent = [];
    turn.end();
    expect(sent).toEqual([
      { kind: "mouseButton", button: 0, pressed: false, x: 3, y: 4 },
      { kind: "key", keysym: 0xffe3, keycode: 0x1d, pressed: false },
    ]);
  });
});

describe("차례", () => {
  it("에이전트가 옮긴 뒤 사용자가 움직이지 않고 클릭해도 사용자의 자리에 찍힌다", () => {
    user(move(5, 6));
    const turn = control.begin(rdp, "s");
    turn.send([{ kind: "move", x: 900, y: 700 }]);
    turn.end();
    expect(user(button(true))).toEqual([move(5, 6), button(true)]);
    expect(user(button(false), button(true))).toEqual([button(false), button(true)]);
  });

  it("사용자가 손을 뗀 지 3초가 지나야 시작한다", () => {
    user(button(true));
    time += 5000;
    expect(() => control.begin(rdp, "s")).toThrow("user_active");
    user(button(false));
    time += 2999;
    expect(() => control.begin(rdp, "s")).toThrow("user_active");
    time += 1;
    control.begin(rdp, "s").end();
  });

  it("움직이거나 보조 키만 누른 것은 쓰는 것으로 치지 않는다", () => {
    user(move(1, 1), key(0x1d, true), key(0x1d, false));
    // 보조 키를 떼는 것은 센다 — 단축키를 쓰던 중일 수 있다.
    time += 3000;
    control.begin(rdp, "s").end();
  });

  it("오래 안 쓰다가 보조 키를 누른 참이면 기다린다 — 빼앗으면 단축키가 그냥 글자가 된다", () => {
    time += 60_000;
    user(key(0x1d, true));
    expect(() => control.begin(rdp, "s")).toThrow("user_active");
    expect(user(key(0x2e, true))).toEqual([key(0x2e, true)]);
    expect(sent).toEqual([]);
  });

  it("에이전트가 연 화면을 사용자가 처음 조작하면 한 번 알린다", () => {
    const taken = vi.fn();
    control.onTaken = taken;
    control.openedByAgent("s");
    user(move(1, 1), key(0x1d, true), key(0x1d, false));
    expect(taken).not.toHaveBeenCalled();
    user(button(true), button(false), key(0x1e, true));
    expect(taken.mock.calls).toEqual([["s"]]);
    // 사용자가 연 화면이면 알릴 것이 없다.
    control.fromUser("mine", [button(true)]);
    expect(taken).toHaveBeenCalledOnce();
  });

  it("떼는 알림을 놓친 키는 시작할 때 뗀다", () => {
    user(key(0x1d, true), key(0x2e, true));
    time += 30_000;
    control.begin(rdp, "s");
    expect(sent).toEqual([key(0x1d, false), key(0x2e, false)]);
  });

  it("한 번에 하나만 조작한다", () => {
    const turn = control.begin(rdp, "s");
    expect(() => control.begin(rdp, "s")).toThrow("session_busy");
    control.begin(vnc, "other").end();
    turn.end();
    control.begin(rdp, "s").end();
  });
});

describe("창이 스스로 보내는 것(크기·클립보드)", () => {
  it("조작이 끝난 뒤 종류마다 마지막 것만 보낸다", () => {
    const [first, last, clipboard] = [vi.fn(), vi.fn(), vi.fn()];
    const turn = control.begin(rdp, "s");
    control.fromWindow("s", "resize", first);
    control.fromWindow("s", "clipboard", clipboard);
    control.fromWindow("s", "resize", last);
    expect(control.isUsers("s")).toBe(false);
    turn.end();
    expect(first).not.toHaveBeenCalled();
    expect(last).toHaveBeenCalledOnce();
    expect(clipboard).toHaveBeenCalledOnce();
    expect(control.isUsers("s")).toBe(true);
    control.begin(rdp, "s").end();
    expect(last).toHaveBeenCalledOnce();
  });

  it("에이전트가 연 화면에는 사용자가 조작할 때까지 보내지 않는다", async () => {
    const [fit, clipboard] = [vi.fn(), vi.fn()];
    control.openedByAgent("s");
    control.fromWindow("s", "resize", fit);
    control.fromWindow("s", "clipboard", clipboard);
    user(move(1, 1));
    control.begin(rdp, "s").end();
    expect(control.isAgentOwned("s")).toBe(true);
    expect(control.isUsers("s")).toBe(false);
    expect(fit).not.toHaveBeenCalled();

    user(button(true));
    // 클릭이 먼저 나간 다음이다.
    expect(fit).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(control.isAgentOwned("s")).toBe(false);
    expect(control.isUsers("s")).toBe(true);
    expect(fit).toHaveBeenCalledOnce();
    expect(clipboard).toHaveBeenCalledOnce();
  });

  it("모르는 세션은 예전처럼 바로 보낸다", () => {
    const fit = vi.fn();
    control.fromWindow("s", "resize", fit);
    expect(fit).toHaveBeenCalledOnce();
    expect(control.isUsers("s")).toBe(true);
  });

  it("끝났거나 붙지 못한 세션은 잊는다", () => {
    control.openedByAgent("s");
    tell({ type: "closed", sessionId: "s" });
    expect(control.isAgentOwned("s")).toBe(false);
    control.openedByAgent("s");
    control.forget("s");
    expect(control.agentOwned()).toEqual([]);
  });
});
