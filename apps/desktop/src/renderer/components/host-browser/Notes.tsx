import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';
import { agentsMayEditNotes, MAX_NOTES_LENGTH, type NotesInput, type NotesRecord } from '@shared';
import { useRecordChanges } from '../../controllers/useRecordChanges';
import { getFormatLocale } from '../../i18n';
import { cn } from '../../lib/cn';
import { formatEditTime } from '../../lib/edit-time';
import { useAppStore } from '../../store/appStore';
import { normalizeErrorMessage } from '../../store/utils/errors-and-prompts';
import { Button, Textarea, ToggleSwitch } from '../../ui';
import { ChevronDown, ChevronRight, History, Pencil } from '../../ui/icons';
import { shortNameOf } from '../teams/team-format';
import { formatChangeAuthor } from '../vault-history/change-format';
import { ChangeHeading } from '../vault-history/ChangeHeading';
import { NotesDiff } from '../vault-history/NotesDiff';
import { SectionCard } from './SectionCard';

interface NotesProps {
  /** 어느 메모인가(호스트 id, 볼트와 그룹 경로). 부모는 이것을 key 로도 준다. */
  id: string;
  notes: NotesRecord | null | undefined;
  /** 이 메모가 든 레코드 — 이력을 볼트에서 읽는다. 그룹이 호스트의 경로로만 있으면 id 가 null 이다. */
  record: { vaultId: string; kind: 'hosts' | 'groups'; id: string | null };
  /** 팀 볼트면 나 — 다른 사람이 고친 것은 그 사람 이름으로 보인다. 개인 볼트의 사람은 늘 나다. */
  teamUserId?: string | null;
  readOnly: boolean;
  onSave: (input: NotesInput) => Promise<void>;
}

/** 쓰다 만 글. 다른 탭이나 다른 호스트를 보고 와도 이어서 쓴다. */
const drafts = new Map<string, string>();

// 긴 글은 이 안에서 스크롤한다 — 아래의 History 와 스위치가 늘 보인다. 좌우로 넓힌 것은 목록의 세 자리 번호가 잘리지 않게 한 것이다.
const MARKDOWN_CLASSNAME =
  '-mx-[0.6rem] max-h-[max(14rem,calc(100vh-24rem))] overflow-y-auto px-[0.6rem] ' +
  'break-words text-[0.84rem] leading-[1.6] text-[var(--text)] [&>:first-child]:mt-0 ' +
  '[&_p]:my-0 [&_p]:whitespace-pre-line [&_p+p]:mt-[0.6rem] [&_ul+p]:mt-[0.6rem] [&_ol+p]:mt-[0.6rem] ' +
  '[&_h1]:mb-[0.25rem] [&_h1]:mt-[0.85rem] [&_h1]:text-[0.94rem] [&_h1]:font-bold ' +
  '[&_h2]:mb-[0.25rem] [&_h2]:mt-[0.85rem] [&_h2]:text-[0.88rem] [&_h2]:font-bold ' +
  '[&_h3]:mb-[0.25rem] [&_h3]:mt-[0.85rem] [&_h3]:font-bold ' +
  '[&_ul]:my-0 [&_ul]:list-disc [&_ul]:pl-[1.1rem] [&_ol]:my-0 [&_ol]:list-decimal [&_ol]:pl-[1.3rem] ' +
  '[&_a]:text-[var(--accent-strong)] [&_a]:underline ' +
  '[&_code]:rounded-[5px] [&_code]:bg-[color-mix(in_srgb,var(--surface-muted)_92%,transparent_8%)] [&_code]:px-[0.3rem] [&_code]:py-[0.05rem] [&_code]:font-mono [&_code]:text-[0.76rem] ' +
  '[&_pre]:my-[0.4rem] [&_pre]:overflow-x-auto [&_pre]:rounded-[8px] [&_pre]:border [&_pre]:border-[var(--border)] [&_pre]:p-[0.55rem] [&_pre_code]:bg-transparent [&_pre_code]:p-0 ' +
  '[&_table]:my-[0.4rem] [&_table]:block [&_table]:overflow-x-auto [&_td]:border [&_td]:border-[var(--border)] [&_td]:px-[0.4rem] [&_th]:border [&_th]:border-[var(--border)] [&_th]:px-[0.4rem]';

/** 호스트나 그룹의 메모 — 보기·수정·이력과 에이전트 수정 허용. */
export function Notes({ id, notes, record, teamUserId, readOnly, onSave }: NotesProps) {
  const { t: translate } = useTranslation();
  const openExternalUrl = useAppStore((state) => state.openExternalUrl);
  const [draft, setDraft] = useState<string | null>(drafts.get(id) ?? null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [openedChange, setOpenedChange] = useState<number | null>(0);
  const [error, setError] = useState<string | null>(null);

  const text = notes?.text ?? '';
  const sets = useRecordChanges(record.vaultId, record.kind, record.id);
  // 글이 바뀐 것만 — 에이전트 수정 허용을 켜고 끈 것은 호스트의 History 에 보인다.
  const history = (sets ?? []).flatMap((set) => {
    const field = set.items.flatMap((item) => item.fields).find(({ name }) => name === 'notes');
    if (typeof field?.was !== 'string' || typeof field.now !== 'string') {
      return [];
    }
    const author = formatChangeAuthor(set.by, teamUserId, translate);
    return [
      {
        set: set.set,
        time: set.time,
        author: author === set.by.email ? shortNameOf(author) : author,
        device: set.by.device,
        isRestore: set.isRestore,
        before: field.was,
        after: field.now,
      },
    ];
  });

  const save = async (input: NotesInput, done?: () => void) => {
    setError(null);
    try {
      await onSave(input);
      done?.();
    } catch (cause) {
      setError(normalizeErrorMessage(cause, translate('notes.saveFailed')));
    }
  };
  const stopEditing = () => {
    drafts.delete(id);
    setDraft(null);
  };
  const failure = error ? (
    <p role="alert" className="m-0 mt-[0.55rem] text-[0.78rem] text-[var(--danger-text)]">
      {error}
    </p>
  ) : null;

  if (historyOpen && draft === null) {
    return (
      <SectionCard
        title="History"
        action={
          <Button size="sm" variant="secondary" onClick={() => setHistoryOpen(false)}>
            {translate('common.close')}
          </Button>
        }
      >
        {history.map((change, index) => {
          const opened = openedChange === index;
          const Chevron = opened ? ChevronDown : ChevronRight;
          return (
            <div key={change.set} className="border-t border-[var(--border)] py-[0.55rem]">
              <button
                type="button"
                aria-expanded={opened}
                className="flex w-full items-center justify-between text-left text-[0.82rem]"
                onClick={() => setOpenedChange(opened ? null : index)}
              >
                <ChangeHeading
                  author={change.author}
                  device={change.device}
                  time={change.time}
                  isRestore={change.isRestore}
                />
                <Chevron className="h-4 w-4 shrink-0 text-[var(--text-soft)]" aria-hidden />
              </button>
              {opened ? (
                <>
                  <NotesDiff before={change.before} after={change.after} className="my-[0.55rem]" />
                  {readOnly ? null : (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void save({ text: change.before, restore: true }, () => setHistoryOpen(false))}
                    >
                      {translate('vaultChanges.restore')}
                    </Button>
                  )}
                </>
              ) : null}
            </div>
          );
        })}
        {failure}
      </SectionCard>
    );
  }

  const tooLong = draft !== null && draft.length > MAX_NOTES_LENGTH;
  const latest = history[0];
  return (
    <>
      <SectionCard
        title="Notes"
        action={
          draft !== null ? (
            <span className="flex gap-[0.4rem]">
              <Button size="sm" variant="secondary" onClick={stopEditing}>
                {translate('common.cancel')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={tooLong}
                onClick={() => void save({ text: draft }, stopEditing)}
              >
                {translate('common.save')}
              </Button>
            </span>
          ) : readOnly ? null : (
            <Button size="sm" variant="secondary" onClick={() => setDraft(text)}>
              <Pencil className="h-3.5 w-3.5" aria-hidden />
              {translate('notes.edit')}
            </Button>
          )
        }
      >
        {draft !== null ? (
          <Textarea
            aria-label="Notes"
            // 수정을 눌렀을 때만 — 쓰다 만 글로 돌아온 것이면 목록의 초점을 뺏지 않는다.
            autoFocus={!drafts.has(id)}
            value={draft}
            className="h-[285px] resize-none font-mono text-[0.78rem] leading-[1.6]"
            onChange={(event) => {
              drafts.set(id, event.target.value);
              setDraft(event.target.value);
            }}
          />
        ) : text ? (
          <div className={MARKDOWN_CLASSNAME}>
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                a: ({ href, children }) => (
                  <a
                    href={href}
                    onClick={(event) => {
                      event.preventDefault();
                      if (href) {
                        void openExternalUrl(href);
                      }
                    }}
                  >
                    {children}
                  </a>
                ),
              }}
            >
              {text}
            </ReactMarkdown>
          </div>
        ) : (
          <p className="m-0 py-[0.35rem] text-[0.82rem] text-[var(--text-soft)]">{translate('notes.empty')}</p>
        )}
        {tooLong ? (
          <p role="alert" className="m-0 mt-[0.55rem] text-[0.78rem] text-[var(--danger-text)]">
            {translate('notes.tooLong', {
              max: MAX_NOTES_LENGTH.toLocaleString(getFormatLocale()),
              length: draft.length.toLocaleString(getFormatLocale()),
            })}
          </p>
        ) : null}
        {failure}
        {draft === null && latest ? (
          <div className="mt-[0.8rem] flex items-center justify-between gap-2 border-t border-[var(--border)] pt-[0.55rem] text-[0.76rem] text-[var(--text-soft)]">
            <span className="min-w-0 truncate">{`${latest.author} · ${formatEditTime(latest.time)}`}</span>
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-[0.3rem] font-semibold text-[var(--accent-strong)] hover:underline"
              onClick={() => {
                setOpenedChange(0);
                setHistoryOpen(true);
              }}
            >
              <History className="h-3.5 w-3.5" aria-hidden />
              History
            </button>
          </div>
        ) : null}
        {draft === null && !readOnly ? (
          <div className="-mb-[0.35rem] mt-[0.55rem] border-t border-[var(--border)] pt-[0.3rem]">
            <ToggleSwitch
              checked={agentsMayEditNotes(notes)}
              label={translate('notes.agentEdit')}
              description={translate('notes.agentEditHint')}
              onClick={() => void save({ agentEdit: !agentsMayEditNotes(notes) })}
            />
          </div>
        ) : null}
      </SectionCard>
    </>
  );
}
