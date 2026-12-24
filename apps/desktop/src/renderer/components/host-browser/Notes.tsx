import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslation } from 'react-i18next';
import {
  agentsMayEditNotes,
  MAX_NOTES_LENGTH,
  notesTextBefore,
  type NotesAuthor,
  type NotesInput,
  type NotesRecord,
} from '@shared';
import { getFormatLocale } from '../../i18n';
import { cn } from '../../lib/cn';
import { changedHunks, diffLines } from '../../lib/line-diff';
import { useAppStore } from '../../store/appStore';
import { normalizeErrorMessage } from '../../store/utils/errors-and-prompts';
import { Button, Textarea, ToggleSwitch } from '../../ui';
import { ChevronDown, ChevronRight, History, Pencil } from '../../ui/icons';
import { shortNameOf } from '../teams/team-format';
import { SectionCard } from './SectionCard';

interface NotesProps {
  /** 어느 메모인가(호스트 id, 볼트와 그룹 경로). 부모는 이것을 key 로도 준다. */
  id: string;
  notes: NotesRecord | null | undefined;
  /** 팀 볼트면 나 — 다른 사람이 고친 것은 그 사람 이름으로 보인다. 개인 볼트의 사람은 늘 나다. */
  teamUserId?: string | null;
  readOnly: boolean;
  onSave: (input: NotesInput) => Promise<void>;
}

/** 쓰다 만 글. 다른 탭이나 다른 호스트를 보고 와도 이어서 쓴다. */
const drafts = new Map<string, string>();

const MARKDOWN_CLASSNAME =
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

const DIFF_LINE_CLASSNAMES = {
  ' ': 'text-[var(--text-soft)]',
  '+': 'bg-[color-mix(in_srgb,var(--success-text)_12%,transparent_88%)] text-[var(--success-text)]',
  '-': 'bg-[color-mix(in_srgb,var(--danger-text)_12%,transparent_88%)] text-[var(--danger-text)]',
};

/** 고친 때 — "오늘 오전 10:12", "어제 오후 9:40", 그 전이면 "12월 20일 오후 8:14". */
function formatEditTime(iso: string, now = new Date()): string {
  const time = new Date(iso);
  const locale = getFormatLocale();
  const clock = { hour: 'numeric', minute: '2-digit' } as const;
  const dayOf = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((dayOf(time) - dayOf(now)) / 86_400_000);
  if (days === 0 || days === -1) {
    const day = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(days, 'day');
    return `${day} ${new Intl.DateTimeFormat(locale, clock).format(time)}`;
  }
  return new Intl.DateTimeFormat(locale, {
    ...(time.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
    ...clock,
  }).format(time);
}

/** 호스트나 그룹의 메모 — 보기·수정·이력과 에이전트 수정 허용. */
export function Notes({ id, notes, teamUserId, readOnly, onSave }: NotesProps) {
  const { t: translate } = useTranslation();
  const openExternalUrl = useAppStore((state) => state.openExternalUrl);
  const [draft, setDraft] = useState<string | null>(drafts.get(id) ?? null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [openedChange, setOpenedChange] = useState<number | null>(0);
  const [error, setError] = useState<string | null>(null);

  const text = notes?.text ?? '';
  const history = notes?.history ?? [];
  const nameOf = (by: NotesAuthor) =>
    by.agent ??
    (teamUserId !== undefined && by.userId !== teamUserId && by.email
      ? shortNameOf(by.email)
      : translate('teamsPanel.members.you'));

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
        title={translate('notes.history')}
        action={
          <Button size="sm" variant="secondary" onClick={() => setHistoryOpen(false)}>
            {translate('common.close')}
          </Button>
        }
      >
        {history.map((change, index) => {
          const opened = openedChange === index;
          const Chevron = opened ? ChevronDown : ChevronRight;
          const before = opened && notes ? notesTextBefore(notes, index) : '';
          const after = opened && notes && index > 0 ? notesTextBefore(notes, index - 1) : text;
          return (
            <div key={change.time} className="border-t border-[var(--border)] py-[0.55rem]">
              <button
                type="button"
                aria-expanded={opened}
                className="flex w-full items-center justify-between text-left text-[0.82rem]"
                onClick={() => setOpenedChange(opened ? null : index)}
              >
                <span className="min-w-0 truncate font-semibold text-[var(--text)]">
                  {nameOf(change)}
                  <span className="ml-[0.45rem] font-normal text-[var(--text-soft)]">
                    {formatEditTime(change.time)}
                  </span>
                </span>
                <Chevron className="h-4 w-4 shrink-0 text-[var(--text-soft)]" aria-hidden />
              </button>
              {opened ? (
                <>
                  <div className="my-[0.55rem] divide-y divide-[var(--border)] overflow-hidden rounded-[8px] border border-[var(--border)] py-[0.35rem] font-mono text-[0.73rem] leading-[1.7]">
                    {changedHunks(diffLines(before, after)).map((hunk, hunkIndex) => (
                      <div key={hunkIndex}>
                        {hunk.map((line, lineIndex) => (
                          <div
                            key={lineIndex}
                            className={cn(
                              'whitespace-pre-wrap px-[0.65rem] [overflow-wrap:anywhere]',
                              DIFF_LINE_CLASSNAMES[line.mark],
                            )}
                          >
                            {`${line.mark} ${line.text}`}
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                  {readOnly ? null : (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void save({ text: before }, () => setHistoryOpen(false))}
                    >
                      {translate('notes.restore')}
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
            <span className="min-w-0 truncate">{`${nameOf(latest)} · ${formatEditTime(latest.time)}`}</span>
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-[0.3rem] font-semibold text-[var(--accent-strong)] hover:underline"
              onClick={() => {
                setOpenedChange(0);
                setHistoryOpen(true);
              }}
            >
              <History className="h-3.5 w-3.5" aria-hidden />
              {translate('notes.history')}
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
