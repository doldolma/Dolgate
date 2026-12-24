import type { ReactNode } from 'react';

/** 상세 패널의 카드 하나 — 제목과 오른쪽 동작. */
export function SectionCard({
  title,
  action,
  children,
}: {
  title: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-elevated)] px-[0.9rem] py-[0.7rem]">
      <div className="mb-[0.4rem] flex items-center justify-between gap-3">
        <h3 className="text-[0.9rem] font-bold text-[var(--text)]">{title}</h3>
        {action}
      </div>
      {children}
    </div>
  );
}
