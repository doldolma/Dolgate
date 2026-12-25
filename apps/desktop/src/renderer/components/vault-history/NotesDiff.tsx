import { useMemo } from 'react';
import { cn } from '../../lib/cn';
import { changedHunks, diffLines } from '../../lib/line-diff';

const LINE_CLASSNAMES = {
  ' ': 'text-[var(--text-soft)]',
  '+': 'bg-[color-mix(in_srgb,var(--success-text)_12%,transparent_88%)] text-[var(--success-text)]',
  '-': 'bg-[color-mix(in_srgb,var(--danger-text)_12%,transparent_88%)] text-[var(--danger-text)]',
};

/** 메모에서 바뀐 줄만 보인다. 메모는 1만 자까지라, 많이 바뀌었으면 이 상자 안에서 스크롤한다. */
export function NotesDiff({ before, after, className }: { before: string; after: string; className?: string }) {
  const hunks = useMemo(() => changedHunks(diffLines(before, after)), [before, after]);
  return (
    <div
      className={cn(
        'max-h-[15rem] divide-y divide-[var(--border)] overflow-y-auto rounded-[8px] border border-[var(--border)] py-[0.35rem] font-mono text-[0.73rem] leading-[1.7]',
        className,
      )}
    >
      {hunks.map((hunk, hunkIndex) => (
        <div key={hunkIndex}>
          {hunk.map((line, lineIndex) => (
            <div
              key={lineIndex}
              className={cn('whitespace-pre-wrap px-[0.65rem] [overflow-wrap:anywhere]', LINE_CLASSNAMES[line.mark])}
            >
              {`${line.mark} ${line.text}`}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
