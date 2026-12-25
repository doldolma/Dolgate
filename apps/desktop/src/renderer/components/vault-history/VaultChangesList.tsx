import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { VaultChangeItem, VaultChangeSet, VaultRestoreOutcome, VaultRestoreOverwrite, VaultRestoreSkipped } from '@shared';
import { Badge, Button, Card, CardMain, EmptyState, NoticeCard, Tooltip } from '../../ui';
import { Check, ChevronDown, ChevronRight, RotateCcw, TriangleAlert } from '../../ui/icons';
import { getFormatLocale } from '../../i18n';
import { getKeyboardLayoutSearchQueries } from '../../lib/keyboard-layout-search';
import { useRecordChanges } from '../../controllers/useRecordChanges';
import { useVaultChanges } from '../../controllers/useVaultChanges';
import { restoreVaultChange } from '../../services/desktop/vault-history';
import { normalizeErrorMessage } from '../../store/utils/errors-and-prompts';
import { AuthorLine } from '../teams/AuthorLine';
import { ChangeChip } from './ChangeChip';
import { ChangedFieldValue } from './ChangedFieldValue';
import {
  RECORD_KIND_ICONS,
  formatChangeAuthor,
  formatChangeItemLabel,
  formatChangeSubject,
  formatChangeTitle,
  formatFieldName,
} from './change-format';
import { NotesDiff } from './NotesDiff';
import { RestoreConfirmDialog } from './RestoreConfirmDialog';

type Translate = (key: string, params?: Record<string, unknown>) => string;
type RestoredOutcome = Extract<VaultRestoreOutcome, { status: 'restored' }>;

/** 카드 한 장에 보이는 항목 수 — 나머지는 "외 n개". */
const SHOWN_ITEMS = 8;
/** 결과 줄에 늘어놓는 이름 수. */
const SHOWN_NAMES = 5;
/** 바뀐 필드까지 보이는 묶음의 항목 수 — 그룹 이름을 바꾸면 안의 호스트마다 같은 것이 되풀이된다. */
const DETAILED_ITEMS = 3;

function formatTimestamp(value: string): string {
  return new Date(value).toLocaleString(getFormatLocale());
}

function joinNames(names: readonly string[], translate: Translate): string {
  const shown = names.slice(0, SHOWN_NAMES).join(', ');
  return names.length > SHOWN_NAMES ? `${shown} ${translate('vaultChanges.more', { count: names.length - SHOWN_NAMES })}` : shown;
}

type Notice = { kind: 'restored'; outcome: RestoredOutcome } | { kind: 'error'; message: string };

interface VaultChangesListProps {
  vaultId: string;
  /** 팀 볼트면 나 — 다른 팀원이 바꾼 것은 그 사람으로 보인다. */
  teamUserId?: string | null;
  /** 읽기 전용 멤버면 보기만 한다. */
  readOnly: boolean;
  search: string;
}

/**
 * 기록 화면의 Changes — 볼트에서 한 번에 저장한 변경을 기록 카드와 같은 모양으로 보이고 복원한다. 개인·팀 볼트가 같다.
 * 묻지 않고 복원해 결과를 한 줄로 알리고, 그 뒤에 바뀐 것을 덮을 때만 묻는다(복원도 이력에 남아 되돌릴 수 있다).
 */
export function VaultChangesList({ vaultId, teamUserId, readOnly, search }: VaultChangesListProps) {
  const { t: translate, i18n } = useTranslation();
  const changes = useVaultChanges(vaultId);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirm, setConfirm] = useState<{ set: VaultChangeSet; overwrites: VaultRestoreOverwrite[] } | null>(null);

  // 볼트를 바꾸면 앞 볼트의 결과 줄과 창은 지운다.
  useEffect(() => {
    setNotice(null);
    setConfirm(null);
  }, [vaultId]);

  const titles = useMemo(
    () => new Map(changes.sets.map((set) => [set.set, formatChangeTitle(set, translate, i18n.language)])),
    [changes.sets, i18n.language, translate],
  );
  const searchQueries = useMemo(
    () => getKeyboardLayoutSearchQueries(search).map((query) => query.toLocaleLowerCase()),
    [search],
  );
  const visibleSets = useMemo(() => {
    if (searchQueries.length === 0) {
      return changes.sets;
    }
    return changes.sets.filter((set) => {
      const haystack = [
        titles.get(set.set),
        formatChangeAuthor(set.by, teamUserId, translate),
        set.by.device,
        ...set.items.flatMap((item) => [item.label, item.currentLabel]),
      ]
        .filter((part): part is string => Boolean(part))
        .join(' ')
        .toLocaleLowerCase();
      return searchQueries.some((query) => haystack.includes(query));
    });
  }, [changes.sets, searchQueries, teamUserId, titles, translate]);

  const finish = (outcome: RestoredOutcome) => {
    setConfirm(null);
    setNotice({ kind: 'restored', outcome });
    changes.reload();
  };

  const restore = async (set: VaultChangeSet) => {
    setBusyKey(set.set);
    setNotice(null);
    try {
      const outcome = await restoreVaultChange(vaultId, { set: set.set });
      if (outcome.status === 'needs-confirm') {
        setConfirm({ set, overwrites: outcome.overwrites });
        return;
      }
      finish(outcome);
    } catch (failure) {
      setNotice({ kind: 'error', message: normalizeErrorMessage(failure, translate('vaultChanges.result.failed')) });
    } finally {
      setBusyKey(null);
    }
  };

  // 목록 끝까지 내려오면 더 받는다 — Activity 와 같다.
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const { hasMore, loadMore } = changes;
  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (!hasMore || !sentinel || typeof IntersectionObserver === 'undefined') {
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        loadMore();
      }
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loadMore, visibleSets.length]);

  // 기록 화면의 목록 틀(PanelSection) 안에 그대로 놓인다 — 카드 사이 간격도 그 틀의 것이다.
  return (
    <>
      {notice?.kind === 'restored' ? <RestoreResult outcome={notice.outcome} translate={translate} /> : null}
      {notice?.kind === 'error' ? (
        <NoticeCard tone="danger" role="alert">
          {notice.message}
        </NoticeCard>
      ) : null}
      {changes.error && changes.sets.length === 0 ? (
        <EmptyState title={translate('vaultChanges.loadFailed')} description={changes.error} />
      ) : changes.loading && changes.sets.length === 0 ? (
        <EmptyState title={translate('vaultChanges.loading')} />
      ) : visibleSets.length === 0 ? (
        <EmptyState
          title={translate(changes.sets.length === 0 ? 'vaultChanges.emptyTitle' : 'logs.empty.title')}
          description={changes.sets.length === 0 ? translate('vaultChanges.emptyDescription') : undefined}
        />
      ) : (
        visibleSets.map((set) => (
          <VaultChangeCard
            key={set.set}
            vaultId={vaultId}
            set={set}
            title={titles.get(set.set) ?? ''}
            author={formatChangeAuthor(set.by, teamUserId, translate)}
            busy={busyKey !== null}
            onRestore={readOnly ? null : () => void restore(set)}
            translate={translate}
          />
        ))
      )}
      {hasMore && visibleSets.length > 0 ? (
        <div ref={loadMoreRef} className="py-3 text-center text-[0.85rem] text-[var(--text-soft)]">
          {changes.loading ? translate('vaultChanges.loading') : null}
        </div>
      ) : null}
      {confirm ? (
        <RestoreConfirmDialog
          subject={formatChangeSubject(confirm.set.items, translate, i18n.language)}
          overwrites={confirm.overwrites}
          teamUserId={teamUserId}
          onConfirm={async () => {
            const outcome = await restoreVaultChange(vaultId, { set: confirm.set.set }, { overwrite: true });
            if (outcome.status === 'restored') {
              finish(outcome);
            }
          }}
          onClose={() => setConfirm(null)}
        />
      ) : null}
    </>
  );
}

interface VaultChangeCardProps {
  vaultId: string;
  set: VaultChangeSet;
  title: string;
  author: string;
  busy: boolean;
  /** 고칠 수 없는 볼트면 null — 단추가 없다. */
  onRestore: (() => void) | null;
  translate: Translate;
}

/** 묶음 하나 — 기록 카드와 같은 틀(제목·칩 / 시각 / 누가 / 무엇) · 오른쪽에 복원. */
function VaultChangeCard({ vaultId, set, title, author, busy, onRestore, translate }: VaultChangeCardProps) {
  const [openNotes, setOpenNotes] = useState<string | null>(null);
  const openItem = set.items.find((item) => item.recordId === openNotes);
  const hasDeleted = set.items.some((item) => item.deleted);
  const hasEdited = !set.isRestore && set.items.some((item) => !item.deleted);
  const shown = set.items.slice(0, SHOWN_ITEMS);
  const rest = set.items.length - shown.length;
  return (
    <Card data-testid="vault-change-card">
      <CardMain>
        <div className="flex flex-wrap items-center gap-[0.7rem]">
          <strong>{title}</strong>
          {hasDeleted ? <Badge tone="starting">{translate('vaultChanges.badge.deleted')}</Badge> : null}
          {hasEdited ? <Badge tone="neutral">{translate('vaultChanges.badge.edited')}</Badge> : null}
          {set.isRestore ? <Badge tone="neutral">{translate('vaultChanges.badge.restored')}</Badge> : null}
          {set.changedLater && !set.restored ? (
            <Tooltip label={translate('vaultChanges.changedLaterHint')}>
              <ChangeChip>{translate('vaultChanges.changedLater')}</ChangeChip>
            </Tooltip>
          ) : null}
        </div>
        <div className="mt-[0.4rem] flex flex-wrap gap-[0.9rem] text-[0.9rem] text-[var(--text-soft)]">
          <span>{formatTimestamp(set.time)}</span>
        </div>
        <AuthorLine email={author} device={set.by.device} />
        <div className="mt-[0.55rem] flex flex-wrap items-center gap-x-[0.55rem] gap-y-[0.3rem] text-[0.88rem] text-[var(--text)]">
          {shown.map((item, index) => {
            const Icon = RECORD_KIND_ICONS[item.kind];
            return (
              <span key={`${item.kind}:${item.recordId}`} className="inline-flex items-center gap-[0.55rem]">
                {index > 0 ? (
                  <span aria-hidden="true" className="text-[var(--text-soft)]">
                    ·
                  </span>
                ) : null}
                <span className="inline-flex items-center gap-[0.3rem]">
                  <Icon className="h-[0.9rem] w-[0.9rem] shrink-0 text-[var(--text-soft)]" aria-hidden />
                  {formatChangeItemLabel(item, translate)}
                  {item.currentLabel ? (
                    <span className="text-[0.8rem] text-[var(--text-soft)]">
                      ({translate('vaultChanges.nowLabel', { name: item.currentLabel })})
                    </span>
                  ) : null}
                </span>
                {set.items.length <= DETAILED_ITEMS ? (
                  <ItemFields
                    item={item}
                    notesOpen={item === openItem}
                    onToggleNotes={() => setOpenNotes(item === openItem ? null : item.recordId)}
                    translate={translate}
                  />
                ) : null}
              </span>
            );
          })}
          {rest > 0 ? (
            <span className="text-[var(--text-soft)]">{translate('vaultChanges.more', { count: rest })}</span>
          ) : null}
        </div>
        {openItem ? <NotesChange vaultId={vaultId} set={set.set} item={openItem} translate={translate} /> : null}
      </CardMain>
      {set.restored ? (
        <Tooltip label={translate('vaultChanges.restoredHint')}>
          <span className="flex shrink-0 items-center gap-1.5 text-[0.85rem] text-[var(--text-soft)]">
            <Check className="h-4 w-4 text-[var(--success-text)]" aria-hidden />
            {translate('vaultChanges.restored')}
          </span>
        </Tooltip>
      ) : onRestore && set.restorable ? (
        <Button variant="secondary" size="sm" className="shrink-0" disabled={busy} onClick={onRestore}>
          <RotateCcw className="h-4 w-4" aria-hidden />
          {translate('vaultChanges.restore')}
        </Button>
      ) : null}
    </Card>
  );
}

/** 항목 옆에 바뀐 필드를 늘어놓는다. 비밀번호는 항목 자체가 바뀐 것이라 따로 보이지 않는다. */
function ItemFields({
  item,
  notesOpen,
  onToggleNotes,
  translate,
}: {
  item: VaultChangeItem;
  notesOpen: boolean;
  onToggleNotes: () => void;
  translate: Translate;
}) {
  const Chevron = notesOpen ? ChevronDown : ChevronRight;
  return item.kind === 'secrets'
    ? null
    : item.fields.map((field) => (
        <span key={field.name} className="inline-flex min-w-0 items-baseline gap-[0.35rem] text-[var(--text-soft)]">
          <span className="shrink-0">{formatFieldName(field.name, translate)}</span>
          {field.name === 'notes' ? (
            <button
              type="button"
              aria-expanded={notesOpen}
              className="inline-flex shrink-0 items-center gap-[0.15rem] font-semibold text-[var(--accent-strong)] hover:underline"
              onClick={onToggleNotes}
            >
              {translate('vaultChanges.edited')}
              <Chevron className="h-3.5 w-3.5" aria-hidden />
            </button>
          ) : (
            <ChangedFieldValue field={field} className="max-w-[24rem] truncate" />
          )}
        </span>
      ));
}

/** 메모에서 바뀐 줄. 글은 목록에 싣지 않으므로(1만 자까지) 펼칠 때 그 레코드의 이력에서 읽는다. */
function NotesChange({
  vaultId,
  set,
  item,
  translate,
}: {
  vaultId: string;
  set: string;
  item: VaultChangeItem;
  translate: Translate;
}) {
  const sets = useRecordChanges(vaultId, item.kind, item.recordId);
  if (!sets) {
    return null;
  }
  const notes = sets
    .find((entry) => entry.set === set)
    ?.items.flatMap((entry) => entry.fields)
    .find((field) => field.name === 'notes');
  return typeof notes?.was === 'string' && typeof notes.now === 'string' ? (
    <NotesDiff before={notes.was} after={notes.now} className="mt-[0.55rem] max-w-[46rem]" />
  ) : (
    <p className="m-0 mt-[0.55rem] text-[0.85rem] text-[var(--text-soft)]">{translate('vaultChanges.loadFailed')}</p>
  );
}

/** 복원 결과 한 줄 — 무엇이 돌아왔고 함께 돌아온 것, 건너뛴 것과 그 까닭. */
function RestoreResult({ outcome, translate }: { outcome: RestoredOutcome; translate: Translate }) {
  const names = (records: ReadonlyArray<Pick<VaultChangeItem, 'kind' | 'label'>>) =>
    joinNames(
      records.map((record) => formatChangeItemLabel(record, translate)),
      translate,
    );
  const skippedFor = (reason: VaultRestoreSkipped['reason']) => outcome.skipped.filter((record) => record.reason === reason);
  const otherVault = skippedFor('other-vault');
  const unreadable = skippedFor('unreadable');
  // 첫 줄은 고른 묶음에서 돌아온 것, 다음 줄은 그것 때문에 함께 돌아온 것이다.
  const count = outcome.restored.length;
  return (
    <>
      {count > 0 || outcome.skipped.length === 0 ? (
        <NoticeCard tone="info" role="status">
          <span className="flex items-start gap-2">
            <Check className="mt-[0.3rem] h-4 w-4 shrink-0 text-[var(--success-text)]" aria-hidden />
            <span className="grid gap-0.5">
              <span>
                {count > 0
                  ? translate('vaultChanges.result.restored', { count, names: names(outcome.restored) })
                  : translate('vaultChanges.result.nothing')}
              </span>
              {outcome.dependencies.length > 0 ? (
                <span>{translate('vaultChanges.result.dependencies', { names: names(outcome.dependencies) })}</span>
              ) : null}
            </span>
          </span>
        </NoticeCard>
      ) : null}
      {outcome.skipped.length > 0 ? (
        <NoticeCard tone="warning" role="status">
          <span className="flex items-start gap-2">
            <TriangleAlert className="mt-[0.3rem] h-4 w-4 shrink-0 text-[var(--warning-text)]" aria-hidden />
            <span className="grid gap-0.5">
              {otherVault.length > 0 ? (
                <span>{translate('vaultChanges.result.skippedOtherVault', { names: names(otherVault) })}</span>
              ) : null}
              {unreadable.length > 0 ? (
                <span>{translate('vaultChanges.result.skippedUnreadable', { names: names(unreadable) })}</span>
              ) : null}
            </span>
          </span>
        </NoticeCard>
      ) : null}
    </>
  );
}
