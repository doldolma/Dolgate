import type { ReactNode } from 'react';
import { Badge } from '../../ui';

/** 이력 줄에 붙는 작은 칩("복원", "이후 다시 변경됨") — 팀 탭의 역할 칩과 같은 크기다(기본 Badge 는 글줄보다 높다). */
export function ChangeChip({ children }: { children: ReactNode }) {
  return (
    <Badge tone="neutral" className="min-h-0 px-[0.45rem] py-0 text-[0.7rem] font-medium leading-[1.15rem]">
      {children}
    </Badge>
  );
}
