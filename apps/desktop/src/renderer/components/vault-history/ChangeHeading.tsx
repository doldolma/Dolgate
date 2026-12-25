import { useTranslation } from 'react-i18next';
import { formatEditTime } from '../../lib/edit-time';
import { ChangeChip } from './ChangeChip';

interface ChangeHeadingProps {
  author: string;
  /** 어느 기기에서. 개인 볼트에만 있다. */
  device?: string;
  time: string;
  isRestore: boolean;
}

/** 이력 한 줄의 머리 — 누가 · 어느 기기에서, 언제, 복원한 것이면 그 표시. 좁으면 이름 쪽을 줄인다. */
export function ChangeHeading({ author, device, time, isRestore }: ChangeHeadingProps) {
  const { t: translate } = useTranslation();
  return (
    <span className="flex min-w-0 items-baseline gap-[0.45rem]">
      <span className="truncate font-semibold text-[var(--text)]">
        {author}
        {device ? <span className="font-normal text-[var(--text-soft)]"> · {device}</span> : null}
      </span>
      <span className="shrink-0 text-[var(--text-soft)]">{formatEditTime(time)}</span>
      {isRestore ? (
        <span className="shrink-0">
          <ChangeChip>{translate('vaultChanges.badge.restored')}</ChangeChip>
        </span>
      ) : null}
    </span>
  );
}
