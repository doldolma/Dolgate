import { useTranslation } from 'react-i18next';
import type { VaultRestoreOverwrite } from '@shared';
import { Button, NoticeCard } from '../../ui';
import { RotateCcw, TriangleAlert } from '../../ui/icons';
import { getFormatLocale } from '../../i18n';
import { TeamDialogError, TeamDialogFrame } from '../teams/TeamDialogFrame';
import { useDialogAction } from '../teams/useDialogAction';
import { formatChangeAuthor, formatChangeItemLabel } from './change-format';

interface RestoreConfirmDialogProps {
  subject: string;
  overwrites: VaultRestoreOverwrite[];
  /** 팀 볼트면 나. */
  teamUserId?: string | null;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

/** 그 뒤에 바뀐 것을 덮을 때만 뜬다 — 누가 언제 바꿨는지 보이고 덮을지 묻는다. */
export function RestoreConfirmDialog({ subject, overwrites, teamUserId, onConfirm, onClose }: RestoreConfirmDialogProps) {
  const { t: translate } = useTranslation();
  const { busy, error, run } = useDialogAction('vaultChanges.result.failed');
  return (
    <TeamDialogFrame
      section="Restore"
      title={translate('vaultChanges.confirm.title', { what: subject })}
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            {translate('common.cancel')}
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void run(onConfirm)}>
            <RotateCcw className="h-4 w-4" aria-hidden />
            {translate('vaultChanges.confirm.overwrite')}
          </Button>
        </>
      }
    >
      <NoticeCard tone="warning">
        <span className="flex items-start gap-2">
          <TriangleAlert className="mt-[0.3rem] h-4 w-4 shrink-0 text-[var(--warning-text)]" aria-hidden />
          <span className="grid gap-1">
            <span>{translate('vaultChanges.confirm.lead')}</span>
            {overwrites.map((overwrite) => {
              const name = formatChangeItemLabel(overwrite, translate);
              const by = overwrite.by && formatChangeAuthor(overwrite.by, teamUserId, translate);
              const someoneElse = by && by !== translate('teamsPanel.members.you');
              return (
                <span key={`${overwrite.kind}:${overwrite.recordId}`} className="text-[var(--text-soft)]">
                  {overwrite.at
                    ? translate(someoneElse ? 'vaultChanges.confirm.changedBy' : 'vaultChanges.confirm.changedAgain', {
                        name,
                        by,
                        when: new Date(overwrite.at).toLocaleString(getFormatLocale()),
                      })
                    : translate('vaultChanges.confirm.recreated', { name })}
                </span>
              );
            })}
          </span>
        </span>
      </NoticeCard>
      <TeamDialogError message={error} />
    </TeamDialogFrame>
  );
}
