import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { VncConnectedPayload, VncInputEvent, VncSessionEvent } from '@shared';

import { isMac } from '../../lib/app-shortcut';
import { cn } from '../../lib/cn';
import { rdpKeyboardCaptureAttributes } from '../../lib/rdp-keyboard-focus';
import { RemoteKeyboard, staysOnThisComputer } from '../../lib/remote-keyboard';
import { createWheelAccumulator, takeWheelNotches } from '../../lib/wheel';
import {
  clearVncCapabilities,
  setVncCapabilities,
} from '../../lib/vnc-capability-registry';
import { subscribeVncEvents, sendVncInput } from '../../services/desktop/vnc';
import { useRdpKeyboardCapture } from '../rdp/useRdpKeyboardCapture';
import { useRemoteScreenFocus } from '../rdp/useRemoteScreenFocus';
import { useVncCanvas } from './useVncCanvas';
import { useVncAutoResize } from './useVncAutoResize';
import { useVncClipboard } from './useVncClipboard';
import { useVncCursor } from './useVncCursor';
import { useVncTextInput } from './useVncTextInput';
import {
  BACKSPACE,
  LEFT_CONTROL,
  vncKeyFor,
  vncKeyForCharacter,
  type VncKey,
} from './vnc-key';

interface VncSessionCanvasProps {
  sessionId: string;
  /**
   * 이 pane 이 화면에 보이는지. 숨은 pane 은 언마운트되지 않고 CSS 로 가려지므로(터미널이
   * 스크롤백을 유지하는 방식과 같다) 프레임은 계속 들어온다.
   */
  visible?: boolean;
  /** 지금 보고 있는 화면인지. 그렇게 되는 순간 포커스를 가져온다. 나눈 화면이면 그중 하나만 참이다. */
  active?: boolean;
  /** 이미 붙은 세션에 뒤늦게 붙는 경우를 위해 외부에서 받을 수 있게 둔다. */
  connected?: VncConnectedPayload | null;
  /** 화면만 보고 입력은 보내지 않는다. 운영 중인 콘솔을 실수로 클릭하는 것을 막는 용도다. */
  viewOnly?: boolean;
}

/** 눌렀다 뗀다. */
const tap = (key: VncKey): VncInputEvent[] => [
  { ...key, pressed: true },
  { ...key, pressed: false },
];

/** 원격 데스크톱 좌표로 환산한다. 캔버스는 비율을 유지한 채 축소돼 있을 수 있다. */
function toDesktopPoint(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) {
    return null;
  }
  const x = ((clientX - rect.left) / rect.width) * canvas.width;
  const y = ((clientY - rect.top) / rect.height) * canvas.height;
  // 경계를 넘는 값을 보내면 서버가 화면 밖 좌표로 본다. 가장자리로 물린다.
  return {
    x: Math.max(0, Math.min(canvas.width - 1, Math.round(x))),
    y: Math.max(0, Math.min(canvas.height - 1, Math.round(y))),
  };
}

export function VncSessionCanvas({
  sessionId,
  visible = true,
  active = true,
  connected,
  viewOnly = false,
}: VncSessionCanvasProps) {
  const { t: translate } = useTranslation();
  const [desktop, setDesktop] = useState<VncConnectedPayload | null>(connected ?? null);
  const [error, setError] = useState<string | null>(null);
  /**
   * 클립보드가 깎여 나갔다는 알림. 잠깐 띄우고 사라진다.
   *
   * 서버가 UTF-8 확장을 지원하지 않으면 한글이 `?` 가 되는데, 그것을 말해 주지 않으면 사용자는
   * 원격의 `?` 만 보고 이유를 알 수 없다(탭 hover 에도 같은 사실이 있지만 복사하는 순간에는 안
   * 보인다). 세션을 막지 않도록 배너로 띄우고 스스로 사라지게 한다.
   */
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);

  // 다시 붙으면 세션이 바뀐다. 앞 세션의 화면을 들고 있으면, 아직 붙지 않은 세션에 창 크기를 보내고 만다.
  useEffect(() => {
    setDesktop(connected ?? null);
  }, [connected, sessionId]);

  useEffect(() => {
    return subscribeVncEvents((event: VncSessionEvent) => {
      if (event.sessionId !== sessionId) {
        return;
      }
      if (event.type === 'connected') {
        setError(null);
        setDesktop(event.payload);
      } else if (event.type === 'resized') {
        // VM 콘솔은 부팅 중에 해상도가 여러 번 바뀐다(BIOS → 부트로더 → OS).
        setDesktop((current) =>
          current
            ? {
                ...current,
                desktopWidth: event.desktopWidth,
                desktopHeight: event.desktopHeight,
              }
            : current,
        );
      } else if (event.type === 'capabilities') {
        // 협상 결과는 화면에 직접 쓰지 않고 레지스트리에만 남긴다 — 읽는 곳은 탭 hover 하나이고,
        // state 로 들고 있으면 확장 하나가 켜질 때마다 캔버스가 다시 그려진다.
        setVncCapabilities(sessionId, event.payload);
      } else if (event.type === 'clipboardLossy') {
        setClipboardNotice(
          translate('vnc.clipboardLossy', { count: event.replaced }),
        );
      } else if (event.type === 'error') {
        setError(event.message);
      } else if (event.type === 'closed') {
        setDesktop(null);
        clearVncCapabilities(sessionId);
      }
    });
  }, [sessionId, translate]);

  // 알림은 스스로 사라진다. 닫기 버튼을 두면 그것을 누르는 일이 하나 더 늘고, 이 알림은 조치를
  // 요구하지 않는다(서버가 못 하는 것이라 사용자가 할 수 있는 일이 없다).
  useEffect(() => {
    if (!clipboardNotice) {
      return;
    }
    const timer = window.setTimeout(() => setClipboardNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [clipboardNotice]);

  const { canvasRef } = useVncCanvas(
    sessionId,
    desktop?.desktopWidth ?? null,
    desktop?.desktopHeight ?? null,
    visible,
  );

  // pane 크기에 맞춰 원격 화면 크기를 따라가게 한다. 서버가 못 하면 코어가 조용히 버린다.
  const containerRef = useRef<HTMLDivElement | null>(null);
  useVncAutoResize(sessionId, containerRef, visible && Boolean(desktop));

  // 로컬 클립보드를 미리 올려 둔다. view-only 여도 올린다 — 보기 전용은 **우리 입력**을 막는
  // 것이고, 원격에서 우리 클립보드를 붙여넣는 것은 원격 사용자의 일이다.
  useVncClipboard(sessionId, canvasRef, visible && Boolean(desktop));

  // 원격 커서 모양을 캔버스의 CSS 커서로 붙인다. 코어가 커서 의사 인코딩을 선언했으므로 서버는
  // 커서를 화면에 그려 주지 않는다 — 이게 없으면 포인터가 어디 있는지 보이지 않는다.
  // view-only 여도 붙인다: 모양은 보는 것이고, 막는 것은 입력이다.
  useVncCursor(sessionId, canvasRef, visible && Boolean(desktop));

  // 입력을 보낼 수 있는 상태인지. 숨은 pane 과 view-only 는 보내지 않는다.
  const inputEnabled = visible && !viewOnly && Boolean(desktop);
  const inputEnabledRef = useRef(inputEnabled);
  inputEnabledRef.current = inputEnabled;

  // 원격이 키를 받는 동안에는 우리 앱 단축키(Ctrl+W·Ctrl+Tab 등)를 비켜 준다(RDP 와 같은 규칙). 안 그러면 원격 창이 아니라
  // 이 탭이 닫힌다. 보기 전용이거나 끊긴 화면에서는 원격이 받지 않으므로 단축키를 그대로 둔다.
  const keyboardCapture = useRdpKeyboardCapture(inputEnabled);
  useRemoteScreenFocus(canvasRef, active && visible, Boolean(desktop) && !error);

  const send = (events: VncInputEvent[]) => {
    if (!inputEnabledRef.current || events.length === 0) {
      return;
    }
    sendVncInput(sessionId, events);
  };

  // 원격에 눌러 둔 키와 버튼. 화면을 떠날 때 이것만 뗀다.
  const keyboardRef = useRef(new RemoteKeyboard<VncKey>(LEFT_CONTROL));
  const pressedButtonsRef = useRef(new Set<number>());
  // 마지막으로 보낸 포인터 자리. 포인터를 잃으면 여기서 버튼을 뗀다.
  const pointerRef = useRef({ x: 0, y: 0 });
  // 맥에서 원격에 마지막으로 알린 CapsLock. 붙을 때는 꺼진 것으로 본다.
  const capsLockRef = useRef(false);
  // 조합하던 중에 누른 단축키(아래 onKeyDown).
  const composingPressRef = useRef<KeyboardEvent | null>(null);

  const { setTextInput } = useVncTextInput(canvasRef, inputEnabled, (deleted, inserted) => {
    send([
      ...Array.from({ length: deleted }, () => tap(BACKSPACE)).flat(),
      ...[...inserted].flatMap((character) => {
        const key = vncKeyForCharacter(character);
        return key ? tap(key) : [];
      }),
    ]);
  });

  /** 맥의 CapsLock 은 켤 때 눌림만, 끌 때 뗌만 온다. 켜고 끈 것이 바뀌었을 때마다 원격에서 한 번 눌렀다 뗀다. */
  const sendCapsLock = (event: React.KeyboardEvent, key: VncKey) => {
    const on = event.getModifierState('CapsLock');
    if (on !== capsLockRef.current) {
      capsLockRef.current = on;
      send(tap(key));
    }
  };

  const releaseButtons = useCallback(() => {
    const buttons = [...pressedButtonsRef.current];
    pressedButtonsRef.current.clear();
    if (buttons.length > 0) {
      sendVncInput(
        sessionId,
        buttons.map((button) => ({
          kind: 'mouseButton',
          button,
          pressed: false,
          ...pointerRef.current,
        })),
      );
    }
  }, [sessionId]);

  const releaseAll = useCallback(() => {
    releaseButtons();
    const keys = keyboardRef.current.releaseAll();
    if (keys.length > 0) {
      sendVncInput(sessionId, keys);
    }
    setTextInput(true);
  }, [releaseButtons, sessionId, setTextInput]);

  // 끊기거나 숨을 때 누른 것을 남기지 않는다.
  useEffect(() => {
    if (!inputEnabled) {
      return;
    }
    capsLockRef.current = false;
    return releaseAll;
  }, [inputEnabled, releaseAll]);

  // 소수 노치를 모아 둔다. RFB 의 휠은 버튼 누름이라 "몇 칸" 만 의미가 있고, 브라우저가 주는
  // deltaY 는 소수다 — 그대로 보내면 코어가 정수를 기대하다 **묶음 전체를 버린다**(실제로 스크롤이
  // 하나도 전달되지 않았다).
  const wheelRef = useRef(createWheelAccumulator());

  const pointerFrom = (event: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return null;
    }
    return toDesktopPoint(canvas, event.clientX, event.clientY);
  };

  return (
    // absolute inset-0 이어야 한다(TerminalSessionPane·RdpSessionCanvas 와 같은 이유). 단독 탭에서는
    // 감싸는 슬롯에 크기 지정이 없어 h-full 이 auto 로 풀리고, 그 상태로 크기를 관찰하면 되먹임이
    // 생긴다.
    //
    // 숨은 pane 은 display:none 이어야 한다. absolute inset-0 인 채로 남겨두면 다른 탭을 골라도
    // 이 pane 이 그 위를 덮는다.
    <div
      ref={containerRef}
      className={cn(
        'absolute inset-0 items-center justify-center overflow-hidden bg-black',
        visible ? 'flex' : 'hidden',
      )}
    >
      {/* 오류 문구는 여기서 그리지 않는다. VncConnectionOverlay 가 같은 pane 을 덮으면서 같은
          내용을 제목·본문·재시도 버튼으로 보여주는데, 이 문구는 그 dialog **뒤에** 깔려서
          가려진 채 양옆으로만 삐져나왔다(실제로 그렇게 보였다). error 상태는 아래 캔버스를
          감추는 데 계속 쓴다. */}

      {clipboardNotice ? (
        <div
          data-testid="vnc-clipboard-notice"
          className="pointer-events-none absolute left-1/2 top-3 z-10 -translate-x-1/2 rounded-[8px] bg-[rgba(0,0,0,0.78)] px-3 py-2 text-[0.85rem] text-white shadow-[var(--shadow-floating)]"
        >
          {clipboardNotice}
        </div>
      ) : null}

      {/* 원격 해상도가 창보다 클 수 있어 비율을 유지한 채 맞춘다. tabIndex 가 있어야 키 이벤트가
          캔버스로 온다. 오류 중에는 캔버스를 내리되 언마운트하지 않는다 — ref 가 끊기면 다시
          붙었을 때 그릴 곳이 사라진다. */}
      <canvas
        ref={canvasRef}
        tabIndex={0}
        // 렌더러 안의 단축키(Ctrl+T 등)는 이 표시를 보고 비켜 준다.
        {...(inputEnabled ? rdpKeyboardCaptureAttributes : {})}
        className={cn(
          'max-h-full max-w-full object-contain outline-none',
          error && 'hidden',
        )}
        onMouseMove={(event) => {
          const point = pointerFrom(event);
          if (point) {
            pointerRef.current = point;
            send([{ kind: 'mouseMove', ...point }]);
          }
        }}
        onPointerDown={(event) => {
          // 누르고 있는 동안 포인터를 잡는다. 안 잡으면 끌다가 화면 밖으로 나가는 순간 끊긴다.
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // 못 잡아도 클릭은 된다.
          }
        }}
        onMouseDown={(event) => {
          // 캔버스가 포커스를 받아야 키 이벤트가 온다.
          event.currentTarget.focus();
          const point = pointerFrom(event);
          if (point && inputEnabled) {
            pointerRef.current = point;
            pressedButtonsRef.current.add(event.button);
            send([{ kind: 'mouseButton', button: event.button, pressed: true, ...point }]);
          }
        }}
        onMouseUp={(event) => {
          const point = pointerFrom(event);
          if (point) {
            pressedButtonsRef.current.delete(event.button);
            send([{ kind: 'mouseButton', button: event.button, pressed: false, ...point }]);
          }
        }}
        // 포인터를 잃으면 눌린 버튼을 떼어 준다. 남겨 두면 원격이 계속 드래그 중으로 본다.
        onMouseLeave={releaseButtons}
        onLostPointerCapture={releaseButtons}
        onContextMenu={(event) => {
          // 오른쪽 클릭은 원격으로 보낸다. 로컬 메뉴가 뜨면 원격 메뉴를 쓸 수 없다.
          event.preventDefault();
        }}
        onWheel={(event) => {
          const point = pointerFrom(event);
          if (!point) {
            return;
          }
          event.preventDefault();
          const notches = takeWheelNotches(wheelRef.current, event);
          const events: VncInputEvent[] = [];
          // 노치 하나가 버튼 한 번이다. 여러 칸이면 그만큼 반복해서 보낸다.
          for (let step = 0; step < Math.abs(notches.vertical); step += 1) {
            // 화면 좌표계는 아래가 양수, 휠 버튼은 위가 4번이다 — 부호를 뒤집는다.
            events.push({
              kind: 'wheel',
              vertical: true,
              delta: notches.vertical > 0 ? -1 : 1,
              x: point.x,
              y: point.y,
            });
          }
          for (let step = 0; step < Math.abs(notches.horizontal); step += 1) {
            events.push({
              kind: 'wheel',
              vertical: false,
              delta: notches.horizontal > 0 ? 1 : -1,
              x: point.x,
              y: point.y,
            });
          }
          send(events);
        }}
        onKeyDown={(event) => {
          if (!inputEnabled || staysOnThisComputer(event)) {
            return;
          }
          const key = vncKeyFor(event.nativeEvent, keyboardRef.current.isHeld('AltRight'));
          if (!key) {
            // 입력기가 조합할 글자이거나 우리가 모르는 키다. 기본 동작을 막지 않는다.
            return;
          }
          // 원격이 키를 받으므로 브라우저 기본 동작(탭 이동·검색 등)은 막는다.
          event.preventDefault();
          // 맥은 조합하던 중에 누른 방향키·Enter·지우기를 두 번 준다. 입력기가 받은 것(229)과 뒤이은 진짜 키인데, 한 번 누른
          // 것이라 시각이 같다. 둘 다 보내면 Ctrl+⌫ 가 두 단어를 지운다.
          const composed = composingPressRef.current;
          composingPressRef.current = event.keyCode === 229 ? event.nativeEvent : null;
          if (composed?.code === event.code && composed.timeStamp === event.nativeEvent.timeStamp) {
            return;
          }
          if (isMac() && event.code === 'CapsLock') {
            sendCapsLock(event, key);
            return;
          }
          if (isMac() && event.code === 'AltLeft') {
            // Option+E 같은 키는 맥의 입력기가 악센트로 조합한다. 원격에서는 Alt+E 여야 하므로 누르고 있는 동안 입력기를 끈다.
            setTextInput(false);
          }
          send(keyboardRef.current.press(event, key));
        }}
        onKeyUp={(event) => {
          if (!inputEnabled) {
            return;
          }
          event.preventDefault();
          if (isMac() && event.code === 'CapsLock') {
            const key = vncKeyFor(event.nativeEvent, false);
            if (key) {
              sendCapsLock(event, key);
            }
            return;
          }
          if (isMac() && event.code === 'AltLeft') {
            setTextInput(true);
          }
          send(keyboardRef.current.release(event));
        }}
        onFocus={keyboardCapture.onFocus}
        onBlur={() => {
          keyboardCapture.onBlur();
          // 눌려 있던 키를 떼어 준다. 안 그러면 원격이 Shift 를 계속 눌린 것으로 보고 그 뒤 입력이
          // 전부 대문자가 된다.
          releaseAll();
        }}
      />
    </div>
  );
}
