import type { HTMLAttributes, MouseEvent, PointerEvent, ReactNode } from 'react';
import { useEffect, useRef } from 'react';
import { cn } from '../lib/cn';
import { isComposingKey } from '../lib/composing-key';

interface DialogBackdropProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  children: ReactNode;
  className?: string;
  /** 배경을 눌러도 닫을지. 꺼도 Esc 로는 닫힌다. */
  dismissOnBackdrop?: boolean;
  /** 일하는 동안은 배경도 Esc 도 듣지 않는다. */
  dismissDisabled?: boolean;
  onDismiss?: () => void;
}

interface OpenDialog {
  backdrop: HTMLElement;
  dismiss: () => void;
}

/** 열린 창들(나중에 열린 것이 뒤). 겹쳐 열리면 Esc 는 맨 위 창 하나만 닫는다. */
const openDialogs: OpenDialog[] = [];

/** 가려진 탭에 남아 있는 창은 열린 것으로 치지 않는다. */
function isShown(element: HTMLElement): boolean {
  return element.checkVisibility?.({ visibilityProperty: true }) ?? true;
}

function handleDocumentKeyDown(event: KeyboardEvent) {
  // 창 안의 목록·말풍선·이름 고치기가 먼저 받은 Esc 는 그것만 닫는다.
  if (event.key !== 'Escape' || event.defaultPrevented || isComposingKey(event)) {
    return;
  }
  const top = [...openDialogs].reverse().find((dialog) => isShown(dialog.backdrop));
  if (!top) {
    return;
  }
  // 창 뒤의 화면(메뉴·찾기)까지 닫히지 않게 여기서 끝낸다.
  event.preventDefault();
  event.stopPropagation();
  top.dismiss();
}

function addOpenDialog(dialog: OpenDialog): () => void {
  if (openDialogs.length === 0) {
    document.addEventListener('keydown', handleDocumentKeyDown);
  }
  openDialogs.push(dialog);
  return () => {
    openDialogs.splice(openDialogs.indexOf(dialog), 1);
    if (openDialogs.length === 0) {
      document.removeEventListener('keydown', handleDocumentKeyDown);
    }
  };
}

export function DialogBackdrop({
  children,
  className,
  dismissOnBackdrop = true,
  dismissDisabled = false,
  onDismiss,
  ...props
}: DialogBackdropProps) {
  const pointerStartedOnBackdropRef = useRef(false);
  const backdropRef = useRef<HTMLDivElement>(null);
  const dismissRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    dismissRef.current = () => {
      if (!dismissDisabled) {
        onDismiss?.();
      }
    };
  });

  useEffect(() => {
    const backdrop = backdropRef.current;
    if (!backdrop) {
      return;
    }
    const removeOpenDialog = addOpenDialog({
      backdrop,
      dismiss: () => dismissRef.current(),
    });

    // 창에 스스로 커서를 잡는 필드가 없으면 창이 받는다. 뒤의 터미널에 커서가 남으면 친 글자와 Esc 가 그리로 간다.
    const previous = document.activeElement;
    if (!isShown(backdrop) || backdrop.contains(previous)) {
      return removeOpenDialog;
    }
    backdrop.focus({ preventScroll: true });
    return () => {
      removeOpenDialog();
      // 이어서 칠 수 있게 터미널과 원격 화면에는 커서를 돌려준다. 창을 연 단추에 돌려주면 그 말풍선이 다시 뜬다.
      const isFocusFree = !document.activeElement || document.activeElement === document.body;
      if (isFocusFree && previous instanceof HTMLElement && previous.matches('textarea, canvas')) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  function handlePointerDownCapture(event: PointerEvent<HTMLDivElement>) {
    pointerStartedOnBackdropRef.current = event.target === event.currentTarget;
  }

  function handleClick(event: MouseEvent<HTMLDivElement>) {
    if (!dismissOnBackdrop || dismissDisabled) {
      pointerStartedOnBackdropRef.current = false;
      return;
    }
    if (event.target !== event.currentTarget) {
      pointerStartedOnBackdropRef.current = false;
      return;
    }
    if (!pointerStartedOnBackdropRef.current) {
      pointerStartedOnBackdropRef.current = false;
      return;
    }
    pointerStartedOnBackdropRef.current = false;
    onDismiss?.();
  }

  return (
    <div
      ref={backdropRef}
      className={cn(
        'modal-backdrop fixed inset-0 z-[8] grid place-items-center bg-[rgba(12,20,32,0.32)] p-4 outline-none',
        className,
      )}
      role="presentation"
      tabIndex={-1}
      onPointerDownCapture={handlePointerDownCapture}
      onClick={handleClick}
      {...props}
    >
      {children}
    </div>
  );
}
