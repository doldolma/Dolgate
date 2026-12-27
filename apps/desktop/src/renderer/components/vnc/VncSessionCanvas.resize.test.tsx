import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { VncSessionEvent } from "@shared";

const listeners = new Set<(event: VncSessionEvent) => void>();
const requests: string[] = [];

vi.mock("../../services/desktop/vnc", () => ({
  subscribeVncEvents: (listener: (event: VncSessionEvent) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  sendVncInput: () => {},
  syncVncClipboard: () => {},
  requestVncDesktopSize: (sessionId: string, width: number, height: number) =>
    requests.push(`${sessionId} ${width}x${height}`),
  subscribeVncCursor: () => () => {},
  subscribeVncFrames: () => () => {},
}));

vi.mock("../../services/desktop/rdp", () => ({ setRdpKeyboardCapture: () => {} }));

vi.mock("./useVncCanvas", () => ({
  useVncCanvas: () => ({ canvasRef: { current: null } }),
}));

const { VncSessionCanvas } = await import("./VncSessionCanvas");

beforeEach(() => {
  requests.length = 0;
  vi.useFakeTimers();
  // 브라우저처럼 보기 시작하면 지금 크기를 바로 알린다.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() {
        this.callback([{ contentRect: { width: 1280, height: 800 } } as ResizeObserverEntry], this as never);
      }
      disconnect() {}
      unobserve() {}
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const emit = (event: unknown) => act(() => listeners.forEach((listener) => listener(event as VncSessionEvent)));
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

// 서버가 꺼졌다 켜져 저절로 다시 붙은 화면이 창 크기에 맞춰지지 않았다. 끊김은 닫힘으로도, 오류로도 온다.
it.each([{ type: "closed" }, { type: "error", message: "connection reset" }])(
  "다시 붙은 뒤에 창 크기를 다시 보낸다($type)",
  (ended) => {
    const { rerender } = render(<VncSessionCanvas sessionId="s1" />);
    emit({ type: "connected", sessionId: "s1", payload: { desktopWidth: 1024, desktopHeight: 768 } });
    wait(500);
    expect(requests).toEqual(["s1 1280x800"]);

    emit({ ...ended, sessionId: "s1" });
    rerender(<VncSessionCanvas sessionId="s2" />);
    // 아직 붙지 않은 세션에는 보내지 않는다 — 코어가 버리고, 그 뒤로 다시 오지 않는다.
    wait(5_000);
    expect(requests).toHaveLength(1);

    emit({ type: "connected", sessionId: "s2", payload: { desktopWidth: 1024, desktopHeight: 768 } });
    wait(500);
    expect(requests).toEqual(["s1 1280x800", "s2 1280x800"]);
  },
);
