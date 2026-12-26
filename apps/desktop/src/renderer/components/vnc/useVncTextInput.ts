import { useCallback, useEffect, useRef } from 'react';

/**
 * 이 컴퓨터의 입력기(한글 등)로 친 글자를 받는다.
 *
 * 캔버스는 글을 받는 요소가 아니라서 그대로 두면 입력기가 켜지지 않는다 — 맥은 자모가 따로 오고, 윈도우는 한/영 키를 눌러도
 * 영문만 온다. EditContext 를 붙이면 캔버스가 포커스를 쥔 채로 입력기를 쓴다.
 *
 * 조합 중인 글자도 바뀔 때마다 알린다(지울 글자 수와 넣을 글). 다 된 뒤에만 보내면 지금 치고 있는 글자가 어디에도 보이지
 * 않는다. 폰의 원격 키보드와 같은 방식이다.
 */

// TypeScript 의 DOM 타입에 아직 없다. 쓰는 것만 적는다.
interface TextUpdateEvent extends Event {
  text: string;
  updateRangeStart: number;
  updateRangeEnd: number;
}

interface EditContext extends EventTarget {
  readonly text: string;
  updateText(start: number, end: number, text: string): void;
  updateSelection(start: number, end: number): void;
  updateControlBounds(bounds: DOMRect): void;
  updateSelectionBounds(bounds: DOMRect): void;
}

type EditableCanvas = HTMLCanvasElement & { editContext?: EditContext | null };

export function useVncTextInput(
  surfaceRef: React.RefObject<HTMLCanvasElement | null>,
  enabled: boolean,
  onText: (deleted: number, inserted: string) => void,
): {
  /** 잠깐 끄거나 다시 켠다. */
  setTextInput: (on: boolean) => void;
} {
  const contextRef = useRef<EditContext | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  useEffect(() => {
    const surface = surfaceRef.current as EditableCanvas | null;
    const Context = (window as { EditContext?: new () => EditContext }).EditContext;
    if (!enabled || !surface || !Context) {
      return;
    }

    const context = new Context();
    // 입력기가 보는 글. 여기서 무엇이 바뀌었는지로 원격에 보낼 것을 정한다.
    let text = '';
    let composing = false;

    // 친 글을 쌓아 두지 않는다. 조합이 이어지는 중이면 다음 기회에 비운다.
    const clear = () => {
      if (!composing && text !== '') {
        text = '';
        context.updateText(0, context.text.length, '');
        context.updateSelection(0, 0);
      }
    };

    context.addEventListener('compositionstart', () => {
      composing = true;
    });
    context.addEventListener('compositionend', () => {
      composing = false;
      window.setTimeout(clear, 0);
    });
    context.addEventListener('textupdate', (event) => {
      const update = event as TextUpdateEvent;
      const before = [...text.slice(update.updateRangeStart, update.updateRangeEnd)];
      const after = [...update.text];
      text =
        text.slice(0, update.updateRangeStart) +
        update.text +
        text.slice(update.updateRangeEnd);
      // 조합이 끝날 때는 같은 글자가 한 번 더 온다. 앞에서부터 같은 만큼은 건드리지 않는다.
      let same = 0;
      while (same < before.length && same < after.length && before[same] === after[same]) {
        same += 1;
      }
      if (same < before.length || same < after.length) {
        onTextRef.current(before.length - same, after.slice(same).join(''));
      }
      window.setTimeout(clear, 0);
    });

    // 한자 같은 후보 창이 뜰 자리. 원격의 커서가 어디인지는 모르므로 마지막으로 누른 곳으로 알린다.
    const place = (x: number, y: number) => {
      context.updateControlBounds(surface.getBoundingClientRect());
      context.updateSelectionBounds(new DOMRect(x, y, 1, 20));
    };
    const onPointerDown = (event: PointerEvent) => place(event.clientX, event.clientY);
    const bounds = surface.getBoundingClientRect();
    place(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
    surface.addEventListener('pointerdown', onPointerDown);

    contextRef.current = context;
    surface.editContext = context;
    return () => {
      contextRef.current = null;
      surface.editContext = null;
      surface.removeEventListener('pointerdown', onPointerDown);
    };
  }, [enabled, surfaceRef]);

  return {
    setTextInput: useCallback(
      (on: boolean) => {
        const surface = surfaceRef.current as EditableCanvas | null;
        if (surface && contextRef.current) {
          surface.editContext = on ? contextRef.current : null;
        }
      },
      [surfaceRef],
    ),
  };
}
