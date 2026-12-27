// 두 프로토콜(RDP·VNC)의 차이를 여기서 끝낸다. 위의 실행기는 어느 쪽인지 몰라도 된다.

import type { RdpInputEvent, VncInputEvent } from "@shared";
import { keysymForCharacter } from "@shared";
import type { RdpManager } from "../../rdp-manager";
import type { RemoteScreenEvent, Snapshot, SnapshotRequest } from "../../remote-snapshot";
import type { VncManager } from "../../vnc-manager";
import { ENTER, TAB, type DesktopKey } from "./keys";

export type DesktopKind = "rdp" | "vnc";
export type WheelDirection = "up" | "down" | "left" | "right";

/** 원격으로 보낼 입력. 좌표는 원격 화면의 픽셀이다. */
export type DesktopInput =
  | { kind: "move"; x: number; y: number }
  /** 0 왼쪽, 1 가운데, 2 오른쪽. */
  | { kind: "button"; button: number; pressed: boolean; x: number; y: number }
  /** 한 칸. */
  | { kind: "wheel"; direction: WheelDirection; x: number; y: number }
  | { kind: "key"; key: DesktopKey; pressed: boolean }
  /** 글자 하나. 원격 자판과 한/영 상태를 타지 않는다. */
  | { kind: "character"; character: string };

/** 코어에 보내는 입력(프로토콜마다 다르다). */
export type WireInput = RdpInputEvent | VncInputEvent;

export interface DesktopAdapter {
  readonly kind: DesktopKind;
  /** 이 호스트에 붙어 있는 세션들(사용자가 연 것도 든다). 먼저 붙은 것부터다. */
  sessionsOf(hostId: string): string[];
  /** 붙어 있는 세션의 호스트. 끊겼으면 undefined. */
  hostOf(sessionId: string): string | undefined;
  size(sessionId: string): { width: number; height: number } | null;
  encode(inputs: DesktopInput[]): WireInput[];
  send(sessionId: string, inputs: WireInput[]): void;
  snapshot(sessionId: string, request: SnapshotRequest): Promise<Snapshot>;
  /** 원격 클립보드에 글을 싣는다(이 컴퓨터의 클립보드는 건드리지 않는다). */
  setClipboard(sessionId: string, text: string): void;
  disconnect(sessionId: string): void;
  subscribe(listener: (event: RemoteScreenEvent) => void): () => void;
}

const vertical = (direction: WheelDirection) => direction === "up" || direction === "down";
/** 두 프로토콜 모두 위와 오른쪽이 양수다. */
const sign = (direction: WheelDirection) => (direction === "up" || direction === "right" ? 1 : -1);

const press = <T>(input: (pressed: boolean) => T) => [input(true), input(false)];

export function encodeRdp(inputs: DesktopInput[]): RdpInputEvent[] {
  const key = ({ scancode }: DesktopKey) => (pressed: boolean): RdpInputEvent => ({ kind: "key", scancode, pressed });
  return inputs.flatMap((input): RdpInputEvent[] => {
    // RDP 의 버튼과 휠에는 좌표가 없다. 늘 자리를 먼저 보낸다.
    const move = (at: { x: number; y: number }): RdpInputEvent => ({ kind: "mouseMove", x: at.x, y: at.y });
    switch (input.kind) {
      case "move":
        return [move(input)];
      case "button":
        return [move(input), { kind: "mouseButton", button: input.button, pressed: input.pressed }];
      case "wheel":
        return [
          move(input),
          // 휠 한 칸은 120 이다.
          { kind: "wheel", vertical: vertical(input.direction), delta: 120 * sign(input.direction) },
        ];
      case "key":
        return [key(input.key)(input.pressed)];
      case "character": {
        const { character } = input;
        // 키를 기다리는 프로그램은 글자로 온 줄바꿈을 Enter 로 보지 않는다.
        if (character === "\n") return press(key(ENTER));
        if (character === "\t") return press(key(TAB));
        return press((pressed) => ({ kind: "unicode", character, pressed }));
      }
    }
  });
}

export function encodeVnc(inputs: DesktopInput[]): VncInputEvent[] {
  const key = ({ keysym, vncKeycode }: DesktopKey) => (pressed: boolean): VncInputEvent => ({
    kind: "key",
    keysym,
    keycode: vncKeycode,
    pressed,
  });
  return inputs.flatMap((input): VncInputEvent[] => {
    switch (input.kind) {
      case "move":
        return [{ kind: "mouseMove", x: input.x, y: input.y }];
      case "button":
        return [{ kind: "mouseButton", button: input.button, pressed: input.pressed, x: input.x, y: input.y }];
      case "wheel":
        return [
          { kind: "mouseMove", x: input.x, y: input.y },
          { kind: "wheel", vertical: vertical(input.direction), delta: sign(input.direction), x: input.x, y: input.y },
        ];
      case "key":
        return [key(input.key)(input.pressed)];
      case "character": {
        const { character } = input;
        if (character === "\n") return press(key(ENTER));
        if (character === "\t") return press(key(TAB));
        const keysym = keysymForCharacter(character);
        // 스캔코드를 함께 실으면 그쪽을 앞세우는 서버가 자기 자판의 다른 글자로 바꾼다.
        return keysym === null ? [] : press((pressed) => ({ kind: "key", keysym, keycode: 0, pressed }));
      }
    }
  });
}

type Manager = RdpManager | VncManager;

function adapter(
  kind: DesktopKind,
  manager: Manager,
  encode: (inputs: DesktopInput[]) => WireInput[],
): DesktopAdapter {
  return {
    kind,
    sessionsOf: (hostId) => manager.connectedSessionsOf(hostId),
    hostOf: (sessionId) => manager.hostOf(sessionId),
    size(sessionId) {
      const connected = manager.describeSession(sessionId);
      return connected && { width: connected.desktopWidth, height: connected.desktopHeight };
    },
    encode,
    // encode 와 send 는 같은 프로토콜의 것이라 여기서만 넘겨짚는다.
    send: (sessionId, inputs) => manager.sendInput(sessionId, inputs as never),
    snapshot: (sessionId, request) => manager.snapshot(sessionId, request),
    setClipboard: (sessionId, text) => manager.sendClipboardText(sessionId, text),
    disconnect: (sessionId) => manager.disconnect(sessionId),
    subscribe(listener) {
      manager.screenListeners.add(listener);
      return () => void manager.screenListeners.delete(listener);
    },
  };
}

export const rdpAdapter = (manager: RdpManager) => adapter("rdp", manager, encodeRdp);
export const vncAdapter = (manager: VncManager) => adapter("vnc", manager, encodeVnc);
