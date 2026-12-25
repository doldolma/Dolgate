import { useTranslation } from 'react-i18next';
import type { VaultChangedField } from '@shared';
import { cn } from '../../lib/cn';
import { ArrowRight } from '../../ui/icons';
import { formatFieldValues } from './change-format';

/** 바뀐 필드의 이전 값 → 새 값. 비밀번호·환경 변수처럼 보이지 않는 값이면 바뀌었다는 것만 말한다. */
export function ChangedFieldValue({ field, className }: { field: VaultChangedField; className?: string }) {
  const { t: translate } = useTranslation();
  const values = formatFieldValues(field, translate);
  if (!values) {
    return <span className={cn('text-[var(--text-soft)]', className)}>{translate('vaultChanges.edited')}</span>;
  }
  return (
    <span className={cn('min-w-0 text-[var(--text)] [overflow-wrap:anywhere]', className)} title={`${values.was} → ${values.now}`}>
      <span className="text-[var(--text-soft)]">{values.was}</span>
      <ArrowRight
        className="relative -top-[0.09rem] mx-[0.35rem] inline h-[0.75rem] w-[0.75rem] text-[var(--text-soft)]"
        aria-label="→"
      />
      <span className="font-medium">{values.now}</span>
    </span>
  );
}
