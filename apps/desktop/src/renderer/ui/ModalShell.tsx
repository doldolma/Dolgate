import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '../lib/cn';

type ModalSize = 'sm' | 'md' | 'lg' | 'xl';

interface ModalShellProps extends Omit<HTMLAttributes<HTMLDivElement>, 'onSubmit'> {
  children: ReactNode;
  size?: ModalSize;
  /**
   * 글자 필드에서 Enter 를 누르거나 창 안의 `type="submit"` 버튼을 눌렀을 때 하는 일. 그 버튼이 꺼져 있으면 Enter 도 듣지 않는다.
   *
   * 키를 직접 받지 않고 브라우저의 폼에 맡긴다 — 한글을 조합하던 Enter 로 두 번 불리는 일이 없다.
   */
  onSubmit?: () => void;
}

const sizeClasses: Record<ModalSize, string> = {
  sm: 'w-[min(32rem,calc(100vw-2rem))]',
  md: 'w-[min(35rem,calc(100vw-2rem))]',
  lg: 'w-[min(45rem,calc(100vw-2rem))]',
  xl: 'w-[min(60rem,calc(100vw-2rem))]',
};

export function ModalShell({
  children,
  className,
  size = 'md',
  onSubmit,
  ...props
}: ModalShellProps) {
  return (
    <div
      className={cn(
        'flex max-h-[calc(100vh-7rem)] flex-col overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--dialog-surface)] shadow-[var(--shadow-floating)]',
        sizeClasses[size],
        className,
      )}
      {...props}
    >
      {onSubmit ? (
        <form
          className="contents"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            // 창은 다른 폼(호스트 편집) 안에서도 열린다. 바깥 폼까지 저장되면 안 된다.
            event.stopPropagation();
            onSubmit();
          }}
        >
          {children}
        </form>
      ) : (
        children
      )}
    </div>
  );
}

export function ModalHeader({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'shrink-0 flex items-center justify-between gap-4 border-b border-[var(--border)] px-5 py-[0.9rem]',
        className,
      )}
      {...props}
    />
  );
}

export function ModalBody({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('min-h-0 flex-1 overflow-y-auto px-5 pb-[1.1rem] pt-[0.9rem]', className)} {...props} />;
}

export function ModalFooter({
  className,
  ...props
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'shrink-0 flex items-center justify-end gap-4 border-t border-[var(--border)] px-5 py-[0.9rem]',
        className,
      )}
      {...props}
    />
  );
}
