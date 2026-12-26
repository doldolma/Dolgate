import { act, fireEvent, render } from "@testing-library/react";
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

function renderCanvas(props: { viewOnly?: boolean; connected?: VncConnectedPayload | null } = {}) {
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
    const { canvas } = renderCanvas();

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

  it("포커스를 잃을 때 눌려 있던 조합 키도 여전히 떼어 준다", () => {
    const { canvas } = renderCanvas();
    act(() => canvas.focus());

    act(() => canvas.blur());

    expect(sentKeys()).toEqual(expect.arrayContaining(["↑ffe1", "↑ffe3", "↑ffeb"]));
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

    expect(sentKeys()).toEqual(["↓ffeb", "↓ffe1", "↓7a", "↑7a", "↑ffe1", "↑ffeb"]);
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
});
