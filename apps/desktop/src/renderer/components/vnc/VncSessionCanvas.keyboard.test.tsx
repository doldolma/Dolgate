import { act, createEvent, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VncConnectedPayload, VncInputEvent, VncSessionEvent } from "@shared";

let emit: ((event: VncSessionEvent) => void) | null = null;
const sendVncInput = vi.fn();
const setRdpKeyboardCapture = vi.fn();

vi.mock("../../services/desktop/vnc", () => ({
  subscribeVncEvents: (listener: (event: VncSessionEvent) => void) => {
    emit = listener;
    return () => {};
  },
  sendVncInput: (sessionId: string, events: VncInputEvent[]) => sendVncInput(sessionId, events),
  syncVncClipboard: () => {},
  requestVncDesktopSize: () => {},
  subscribeVncCursor: () => () => {},
  refreshVncScreen: () => {},
  subscribeVncFrames: () => () => {},
}));

vi.mock("../../services/desktop/rdp", () => ({
  setRdpKeyboardCapture: (active: boolean) => setRdpKeyboardCapture(active),
}));

// 그리는 것은 이 테스트의 관심이 아니다(WebGL 도 2D 도 jsdom 에 없다).
vi.mock("../rdp/frame-surface", () => ({
  createFrameSurface: () => null,
}));

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never;

const { VncSessionCanvas } = await import("./VncSessionCanvas");
const { isRdpKeyboardCaptureFocused } = await import("../../lib/rdp-keyboard-focus");

const CONNECTED: VncConnectedPayload = { desktopWidth: 1280, desktopHeight: 800, name: "desk" };

function renderCanvas(
  props: { viewOnly?: boolean; active?: boolean; connected?: VncConnectedPayload | null } = {},
) {
  const rendered = render(<VncSessionCanvas sessionId="vnc-1" connected={CONNECTED} {...props} />);
  const canvas = rendered.container.querySelector("canvas") as HTMLCanvasElement;
  return { ...rendered, canvas };
}

/** 원격으로 나간 키를 순서대로. 예: ["↓ffeb", "↑ffeb"] */
function sentKeys(): string[] {
  return sendVncInput.mock.calls
    .flatMap(([, events]) => events as VncInputEvent[])
    .flatMap((event) =>
      event.kind === "key" ? [`${event.pressed ? "↓" : "↑"}${event.keysym.toString(16)}`] : [],
    );
}

beforeEach(() => {
  sendVncInput.mockClear();
  setRdpKeyboardCapture.mockClear();
});

afterEach(() => {
  delete document.documentElement.dataset.platform;
});

// 비켜 주지 않으면 원격 창을 닫으려고 누른 Ctrl+W 가 이 탭을 닫는다.
describe("VncSessionCanvas 앱 단축키", () => {
  it("포커스가 있는 동안 비켜 준다", () => {
    const { canvas } = renderCanvas({ active: false });
    expect(setRdpKeyboardCapture).not.toHaveBeenCalled();

    act(() => canvas.focus());
    expect(setRdpKeyboardCapture.mock.calls).toEqual([[true]]);
    expect(isRdpKeyboardCaptureFocused()).toBe(true);

    act(() => canvas.blur());
    expect(setRdpKeyboardCapture.mock.calls).toEqual([[true], [false]]);
    expect(isRdpKeyboardCaptureFocused()).toBe(false);
  });

  it("보기 전용이면 그대로 둔다 — 원격이 키를 받지 않는다", () => {
    const { canvas } = renderCanvas({ viewOnly: true });

    act(() => canvas.focus());

    expect(setRdpKeyboardCapture).not.toHaveBeenCalled();
    expect(isRdpKeyboardCaptureFocused()).toBe(false);
  });

  it("포커스를 쥔 채로 끊기면 되돌리고, 다시 붙으면 다시 비켜 준다", () => {
    const { canvas } = renderCanvas();
    act(() => canvas.focus());
    setRdpKeyboardCapture.mockClear();

    act(() => emit!({ type: "closed", sessionId: "vnc-1" }));
    expect(setRdpKeyboardCapture.mock.calls).toEqual([[false]]);
    expect(isRdpKeyboardCaptureFocused()).toBe(false);

    act(() => emit!({ type: "connected", sessionId: "vnc-1", payload: CONNECTED }));
    expect(setRdpKeyboardCapture.mock.calls).toEqual([[false], [true]]);
    expect(isRdpKeyboardCaptureFocused()).toBe(true);
  });

  it("포커스를 쥔 채로 사라져도 되돌린다", () => {
    const { canvas, unmount } = renderCanvas();
    act(() => canvas.focus());
    setRdpKeyboardCapture.mockClear();

    unmount();

    expect(setRdpKeyboardCapture.mock.calls).toEqual([[false]]);
  });

  // 남겨 두면 원격이 Shift 를 계속 눌린 것으로 보고 그 뒤 입력이 전부 대문자가 된다.
  it("포커스를 잃을 때 눌러 둔 키를 떼어 준다", () => {
    const { canvas } = renderCanvas();
    fireEvent.keyDown(canvas, { key: "Shift", code: "ShiftLeft", shiftKey: true });
    fireEvent.keyDown(canvas, { key: "A", code: "KeyA", shiftKey: true });

    act(() => canvas.blur());

    expect(sentKeys()).toEqual(["↓ffe1", "↓41", "↑41", "↑ffe1"]);
  });

  // 막으면 맥의 메뉴까지 가지 못해 Cmd+W 가 아무 일도 하지 않는다.
  it("보기 전용에서는 키를 막지도 않는다", () => {
    const { canvas } = renderCanvas({ viewOnly: true });
    expect(fireEvent.keyDown(canvas, { key: "w", code: "KeyW", metaKey: true })).toBe(true);
    expect(sentKeys()).toEqual([]);
  });

  it("맥의 종료·숨기기 같은 키는 보내지도 막지도 않는다", () => {
    document.documentElement.dataset.platform = "darwin";
    const { canvas } = renderCanvas();
    expect(fireEvent.keyDown(canvas, { key: "q", code: "KeyQ", metaKey: true })).toBe(true);
    expect(sentKeys()).toEqual([]);
    expect(fireEvent.keyDown(canvas, { key: "w", code: "KeyW", metaKey: true })).toBe(false);
  });
});

// 화면을 한 번 눌러야 키가 들어갔다. 그 전에는 Ctrl+W 가 이 탭을 닫았다.
describe("VncSessionCanvas 포커스", () => {
  it("탭을 열면 화면이 포커스를 가져온다", () => {
    const { canvas } = renderCanvas();
    expect(document.activeElement).toBe(canvas);
    expect(setRdpKeyboardCapture.mock.calls).toEqual([[true]]);
  });

  it("다른 탭에서 돌아오면 다시 가져온다", () => {
    const { canvas, rerender } = renderCanvas();
    rerender(<VncSessionCanvas sessionId="vnc-1" connected={CONNECTED} visible={false} active={false} />);
    act(() => canvas.blur());

    rerender(<VncSessionCanvas sessionId="vnc-1" connected={CONNECTED} visible active />);

    expect(document.activeElement).toBe(canvas);
  });

  it("뒤늦게 붙어도 가져오지만, 다른 곳에 글을 쓰고 있으면 뺏지 않는다", () => {
    const { canvas } = renderCanvas({ connected: null });
    act(() => canvas.blur());
    act(() => emit!({ type: "connected", sessionId: "vnc-1", payload: CONNECTED }));
    expect(document.activeElement).toBe(canvas);

    act(() => emit!({ type: "closed", sessionId: "vnc-1" }));
    const input = document.body.appendChild(document.createElement("input"));
    act(() => input.focus());
    act(() => emit!({ type: "connected", sessionId: "vnc-1", payload: CONNECTED }));
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it("보고 있지 않은 화면은 가져오지 않는다", () => {
    const { canvas } = renderCanvas({ active: false });
    expect(document.activeElement).not.toBe(canvas);
  });
});

// 맥은 Cmd 를 누르고 있는 동안 다른 키를 떼도 keyup 을 주지 않는다. 원격에는 그 키가 눌린 채로 남았다.
describe("VncSessionCanvas 맥의 Cmd 조합", () => {
  const cmdDown = { key: "Meta", code: "MetaLeft", metaKey: true };
  const cmdUp = { key: "Meta", code: "MetaLeft", metaKey: false };

  it("Cmd 와 함께 누른 키는 누르자마자 떼어 준다", () => {
    document.documentElement.dataset.platform = "darwin";
    const { canvas } = renderCanvas();

    fireEvent.keyDown(canvas, cmdDown);
    fireEvent.keyDown(canvas, { key: "c", code: "KeyC", metaKey: true });
    fireEvent.keyUp(canvas, cmdUp);

    expect(sentKeys()).toEqual(["↓ffeb", "↓63", "↑63", "↑ffeb"]);
  });

  it("Cmd 와 함께 누른 Shift 는 뗄 때까지 눌린 채로 둔다 — 조합 키는 keyup 이 온다", () => {
    document.documentElement.dataset.platform = "darwin";
    const { canvas } = renderCanvas();

    fireEvent.keyDown(canvas, cmdDown);
    fireEvent.keyDown(canvas, { key: "Shift", code: "ShiftLeft", metaKey: true, shiftKey: true });
    fireEvent.keyDown(canvas, { key: "z", code: "KeyZ", metaKey: true, shiftKey: true });
    fireEvent.keyUp(canvas, { key: "Shift", code: "ShiftLeft", metaKey: true });
    fireEvent.keyUp(canvas, cmdUp);

    // 맥은 Cmd 와 함께 누르면 z 를 주지만, 누른 것은 Cmd+Shift+Z 다.
    expect(sentKeys()).toEqual(["↓ffeb", "↓ffe1", "↓5a", "↑5a", "↑ffe1", "↑ffeb"]);
  });

  it("Cmd 없이 누른 키와 다른 OS 는 뗄 때 떼어 준다", () => {
    document.documentElement.dataset.platform = "darwin";
    const { canvas } = renderCanvas();
    fireEvent.keyDown(canvas, { key: "c", code: "KeyC", ctrlKey: true });
    expect(sentKeys()).toEqual(["↓63"]);
    fireEvent.keyUp(canvas, { key: "c", code: "KeyC", ctrlKey: true });
    expect(sentKeys()).toEqual(["↓63", "↑63"]);

    sendVncInput.mockClear();
    document.documentElement.dataset.platform = "linux";
    fireEvent.keyDown(canvas, { key: "c", code: "KeyC", metaKey: true });
    expect(sentKeys()).toEqual(["↓63"]);
  });

  // 맥은 켤 때 눌림만, 끌 때 뗌만 준다. 그대로 보내면 원격은 한 번 길게 누른 것으로 보고 켜진 채로 남는다.
  it("CapsLock 은 켤 때도 끌 때도 눌렀다 뗀다", () => {
    document.documentElement.dataset.platform = "darwin";
    const { canvas } = renderCanvas();

    fireEvent.keyDown(canvas, { key: "CapsLock", code: "CapsLock", modifierCapsLock: true });
    expect(sentKeys()).toEqual(["↓ffe5", "↑ffe5"]);
    fireEvent.keyUp(canvas, { key: "CapsLock", code: "CapsLock", modifierCapsLock: false });
    expect(sentKeys()).toEqual(["↓ffe5", "↑ffe5", "↓ffe5", "↑ffe5"]);

    // CapsLock 으로 한/영을 바꾸는 맥은 잠금 상태가 그대로인 채로 키만 올 수 있다.
    sendVncInput.mockClear();
    fireEvent.keyDown(canvas, { key: "CapsLock", code: "CapsLock", modifierCapsLock: false });
    expect(sentKeys()).toEqual([]);
  });
});

/** jsdom 에는 EditContext 가 없다. 입력기가 하는 일만 흉내 낸다. */
class FakeEditContext extends EventTarget {
  static last: FakeEditContext;
  text = "";
  constructor() {
    super();
    FakeEditContext.last = this;
  }
  updateText(start: number, end: number, text: string) {
    this.text = this.text.slice(0, start) + text + this.text.slice(end);
  }
  updateSelection() {}
  updateControlBounds() {}
  updateSelectionBounds() {}

  /** 입력기가 `start`~`end` 를 `text` 로 바꿨다. */
  type(text: string, start: number, end = start) {
    this.updateText(start, end, text);
    this.dispatchEvent(
      Object.assign(new Event("textupdate"), { text, updateRangeStart: start, updateRangeEnd: end }),
    );
  }
}

// 맥은 자모가 따로 가고 윈도우는 한글이 아예 안 쳐졌다.
describe("VncSessionCanvas 한글", () => {
  type EditableCanvas = HTMLCanvasElement & { editContext?: unknown };

  beforeEach(() => {
    vi.stubGlobal("EditContext", FakeEditContext);
    vi.stubGlobal("DOMRect", class {});
  });
  afterEach(() => vi.unstubAllGlobals());

  const hangul = (character: string) =>
    (0x01000000 + character.codePointAt(0)!).toString(16);
  const typed = (character: string) => [`↓${hangul(character)}`, `↑${hangul(character)}`];
  const BACKSPACE = ["↓ff08", "↑ff08"];

  it("조합하는 글자를 바뀔 때마다 지우고 다시 친다", () => {
    renderCanvas();
    const ime = FakeEditContext.last;
    ime.dispatchEvent(new Event("compositionstart"));
    ime.type("ㅎ", 0);
    ime.type("하", 0, 1);
    ime.type("한", 0, 1);
    // 조합이 끝날 때 같은 글자가 한 번 더 온다.
    ime.type("한", 0, 1);
    ime.dispatchEvent(new Event("compositionend"));

    expect(sentKeys()).toEqual([
      ...typed("ㅎ"),
      ...BACKSPACE,
      ...typed("하"),
      ...BACKSPACE,
      ...typed("한"),
    ]);
  });

  it("받침이 다음 글자로 넘어가도 맞게 고친다", () => {
    renderCanvas();
    const ime = FakeEditContext.last;
    ime.type("한", 0);
    sendVncInput.mockClear();

    ime.type("하나", 0, 1);

    expect(sentKeys()).toEqual([...BACKSPACE, ...typed("하"), ...typed("나")]);
  });

  it("친 글을 쌓아 두지 않는다", () => {
    vi.useFakeTimers();
    renderCanvas();
    const ime = FakeEditContext.last;
    ime.dispatchEvent(new Event("compositionstart"));
    ime.type("가", 0);
    vi.runAllTimers();
    expect(ime.text).toBe("가");
    ime.dispatchEvent(new Event("compositionend"));
    vi.runAllTimers();
    expect(ime.text).toBe("");
    vi.useRealTimers();
  });

  it("보기 전용이거나 끊기면 입력기를 붙이지 않는다", () => {
    const viewOnly = renderCanvas({ viewOnly: true });
    expect((viewOnly.canvas as EditableCanvas).editContext ?? null).toBeNull();
    viewOnly.unmount();

    const { canvas } = renderCanvas();
    expect((canvas as EditableCanvas).editContext).toBe(FakeEditContext.last);
    act(() => emit!({ type: "closed", sessionId: "vnc-1" }));
    expect((canvas as EditableCanvas).editContext).toBeNull();
  });

  // 두 번 보내면 Ctrl+⌫ 가 두 단어를 지운다.
  it("맥이 조합하던 중에 누른 키를 두 번 줘도 한 번만 보낸다", () => {
    document.documentElement.dataset.platform = "darwin";
    const { canvas } = renderCanvas();
    const press = { key: "Backspace", code: "Backspace", ctrlKey: true };
    const down = (keyCode: number, timeStamp: number) => {
      const event = createEvent.keyDown(canvas, { ...press, keyCode });
      Object.defineProperty(event, "timeStamp", { value: timeStamp });
      fireEvent(canvas, event);
    };
    const up = () => fireEvent.keyUp(canvas, press);

    // 입력기가 받은 것과 진짜 키. 한 번 누른 것이라 시각이 같다.
    down(229, 1000);
    up();
    down(8, 1000);
    up();
    expect(sentKeys()).toEqual(BACKSPACE);

    // 다시 누르면 다시 간다.
    down(8, 1200);
    up();
    expect(sentKeys()).toEqual([...BACKSPACE, ...BACKSPACE]);
  });

  // Option+E 를 맥의 입력기가 악센트로 조합하면 원격에 Alt+E 가 아니라 ´ 가 간다.
  it("맥에서 왼쪽 Option 을 누르고 있는 동안에는 입력기를 끈다", () => {
    document.documentElement.dataset.platform = "darwin";
    const { canvas } = renderCanvas();
    fireEvent.keyDown(canvas, { key: "Alt", code: "AltLeft", altKey: true });
    expect((canvas as EditableCanvas).editContext).toBeNull();
    fireEvent.keyDown(canvas, { key: "Dead", code: "KeyE", altKey: true });
    fireEvent.keyUp(canvas, { key: "Alt", code: "AltLeft" });
    expect((canvas as EditableCanvas).editContext).toBe(FakeEditContext.last);
    expect(sentKeys()).toEqual(["↓ffe9", "↓65", "↑ffe9"]);
  });
});

describe("VncSessionCanvas 마우스", () => {
  function renderSized() {
    const rendered = renderCanvas();
    Object.assign(rendered.canvas, { width: 1280, height: 800, setPointerCapture: vi.fn() });
    rendered.canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 640, height: 400 }) as DOMRect;
    return rendered;
  }
  const buttons = () =>
    sendVncInput.mock.calls
      .flatMap(([, events]) => events as VncInputEvent[])
      .filter((event) => event.kind === "mouseButton");

  // 끌다가 화면 밖으로 나가는 순간 버튼이 떨어져 창 옮기기와 글자 선택이 끊겼다.
  it("누르면 포인터를 잡고, 밖은 가장자리로 본다", () => {
    const { canvas } = renderSized();
    fireEvent.pointerDown(canvas);
    expect(canvas.setPointerCapture).toHaveBeenCalled();

    fireEvent.mouseDown(canvas, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.mouseUp(canvas, { button: 0, clientX: 900, clientY: 100 });
    expect(buttons()).toEqual([
      { kind: "mouseButton", button: 0, pressed: true, x: 200, y: 200 },
      { kind: "mouseButton", button: 0, pressed: false, x: 1279, y: 200 },
    ]);
  });

  it("포인터를 잃으면 눌러 둔 버튼만 뗀다", () => {
    const { canvas } = renderSized();
    fireEvent.mouseLeave(canvas);
    expect(buttons()).toEqual([]);

    fireEvent.mouseDown(canvas, { button: 3, clientX: 100, clientY: 100 });
    fireEvent.mouseMove(canvas, { clientX: 150, clientY: 100 });
    fireEvent.lostPointerCapture(canvas);
    fireEvent.lostPointerCapture(canvas);
    // 누른 자리가 아니라 마지막에 있던 자리에서 뗀다. 누른 자리에서 떼면 끌던 것이 제자리로 돌아간다.
    expect(buttons()).toEqual([
      { kind: "mouseButton", button: 3, pressed: true, x: 200, y: 200 },
      { kind: "mouseButton", button: 3, pressed: false, x: 300, y: 200 },
    ]);
  });
});
