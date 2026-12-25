import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChangedKind, VaultChangedField, VaultChangeSet, VaultRestoreOverwrite } from '@shared';
import { useRecordChanges } from '../../controllers/useRecordChanges';
import { cn } from '../../lib/cn';
import { restoreVaultChange } from '../../services/desktop/vault-history';
import { normalizeErrorMessage } from '../../store/utils/errors-and-prompts';
import { SectionCard } from '../host-browser/SectionCard';
import { shortNameOf } from '../teams/team-format';
import { ChangedFieldValue } from './ChangedFieldValue';
import { ChangeHeading } from './ChangeHeading';
import { formatChangeAuthor, formatChangeItemLabel, formatFieldName } from './change-format';
import { NotesDiff } from './NotesDiff';
import { RestoreConfirmDialog } from './RestoreConfirmDialog';

interface RecordHistoryProps {
  vaultId: string;
  kind: ChangedKind;
  record: { id: string; label: string };
  /** 팀 볼트면 나 — 다른 팀원이 바꾼 것은 그 사람 이름으로 보인다. */
  teamUserId?: string | null;
  readOnly: boolean;
}

/** 레코드 하나의 이력 — 누가 언제 무엇을 무엇으로 바꿨는지. 볼트 전체의 것은 기록 화면의 Changes 에 있다. */
export function RecordHistory({ vaultId, kind, record, teamUserId, readOnly }: RecordHistoryProps) {
  const { t: translate } = useTranslation();
  const sets = useRecordChanges(vaultId, kind, record.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ set: string; overwrites: VaultRestoreOverwrite[] } | null>(null);

  const restore = async (set: string, overwrite: boolean) => {
    const outcome = await restoreVaultChange(vaultId, { set, record: { kind, id: record.id } }, { overwrite });
    if (outcome.status === 'needs-confirm') {
      setConfirm({ set, overwrites: outcome.overwrites });
      return;
    }
    setConfirm(null);
    if (outcome.skipped.length > 0) {
      const names = outcome.skipped.map((skipped) => formatChangeItemLabel(skipped, translate)).join(', ');
      setError(
        translate(
          outcome.skipped[0].reason === 'other-vault'
            ? 'vaultChanges.result.skippedOtherVault'
            : 'vaultChanges.result.skippedUnreadable',
          { names },
        ),
      );
    }
  };
  const start = async (set: string) => {
    setBusy(true);
    setError(null);
    try {
      await restore(set, false);
    } catch (cause) {
      setError(normalizeErrorMessage(cause, translate('vaultChanges.result.failed')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SectionCard title="History">
      {sets?.length === 0 ? (
        <p className="m-0 py-[0.35rem] text-[0.82rem] text-[var(--text-soft)]">{translate('vaultChanges.recordEmpty')}</p>
      ) : null}
      {error ? (
        <p role="alert" className="m-0 mb-[0.55rem] text-[0.78rem] text-[var(--danger-text)]">
          {error}
        </p>
      ) : null}
      {(sets ?? []).map((set, index, all) => {
        const author = formatChangeAuthor(set.by, teamUserId, translate);
        return (
          <div
            key={set.set}
            data-testid="record-change"
            className={cn('border-t border-[var(--border)] py-[0.6rem]', index === all.length - 1 && 'pb-[0.15rem]')}
          >
            <div className="flex items-baseline justify-between gap-3 text-[0.82rem]">
              <ChangeHeading
                author={author === set.by.email ? shortNameOf(author) : author}
                device={set.by.device}
                time={set.time}
                isRestore={set.isRestore}
              />
              {set.restored ? (
                <span className="shrink-0 text-[0.76rem] text-[var(--text-soft)]">{translate('vaultChanges.restored')}</span>
              ) : readOnly || !set.restorable ? null : (
                <button
                  type="button"
                  className="shrink-0 text-[0.76rem] font-semibold text-[var(--accent-strong)] hover:underline disabled:opacity-60"
                  disabled={busy}
                  onClick={() => void start(set.set)}
                >
                  {translate('vaultChanges.restore')}
                </button>
              )}
            </div>
            <div className="mt-[0.35rem] grid gap-[0.2rem] text-[0.8rem]">
              <ChangedRows set={set} />
            </div>
          </div>
        );
      })}
      {confirm ? (
        <RestoreConfirmDialog
          subject={translate('vaultChanges.one', { name: record.label, kind: translate(`vaultChanges.kind.${kind}`) })}
          overwrites={confirm.overwrites}
          teamUserId={teamUserId}
          onConfirm={() => restore(confirm.set, true)}
          onClose={() => setConfirm(null)}
        />
      ) : null}
    </SectionCard>
  );
}

/** 묶음에서 바뀐 필드 — 한 줄에 하나씩. 메모는 바뀐 줄을 보이고, 지웠거나 되살린 것은 그렇다고만 말한다. */
function ChangedRows({ set }: { set: VaultChangeSet }) {
  const { t: translate } = useTranslation();
  return set.items.flatMap((item) => {
    const revived = set.isRestore && item.fields.length === 0;
    const whole = item.deleted || revived;
    return (whole ? [{ name: item.kind === 'secrets' ? 'secret' : 'label' }] : item.fields).map((field: VaultChangedField) => {
      const key = `${item.recordId}:${field.name}`;
      const name = <span className="shrink-0 text-[var(--text-soft)]">{formatFieldName(field.name, translate)}</span>;
      if (field.name === 'notes' && typeof field.was === 'string' && typeof field.now === 'string') {
        return (
          <div key={key} className="min-w-0">
            {name}
            <NotesDiff before={field.was} after={field.now} className="mb-[0.1rem] mt-[0.35rem]" />
          </div>
        );
      }
      return (
        <div key={key} className="flex items-baseline justify-between gap-4">
          {name}
          {whole ? (
            <span className="text-right text-[var(--text-soft)]">
              {translate(revived ? 'vaultChanges.restored' : 'vaultChanges.deleted')}
            </span>
          ) : (
            <ChangedFieldValue field={field} className="text-right" />
          )}
        </div>
      );
    });
  });
}
