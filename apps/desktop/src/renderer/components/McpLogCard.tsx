import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { describeMcpAgent } from '../../common/mcp-name';
import { getFormatLocale } from '../i18n';
import { cn } from '../lib/cn';
import { isFailedMcpJob, mcpLogJobLine, mcpLogJobName, type McpLogJob } from '../lib/mcp-log-groups';
import { Badge, Card, CardMain } from '../ui';
import { ChevronDown } from '../ui/icons';

/** 묶음의 시각 — 다른 카드의 시각과 같은 모양이고, 같은 날이면 끝은 시각만 적는다. */
function formatPeriod(jobs: readonly McpLogJob[]): string {
  const format = new Intl.DateTimeFormat(getFormatLocale(), {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  const start = Math.min(...jobs.map((job) => job.start));
  const end = Math.max(...jobs.map((job) => job.end));
  return format.formatRange(start, end);
}

/** 일 하나 — 무엇을 했는지와 시각·결과·실패 이유. 누르면 기록 그대로를 보인다. */
function JobRow({ job }: { job: McpLogJob }) {
  const { t: translate } = useTranslation();
  const [open, setOpen] = useState(false);
  const { code, text } = mcpLogJobLine(job, translate);
  const { operation } = job;
  const failed = isFailedMcpJob(job);
  // 줄은 시작할 때(대기 중) 쓰고 끝나야 고친다 — 아직 끝나지 않은 일은 실행 중이다.
  const state = operation?.status === 'running' ? 'running' : operation?.state;
  const reason = operation?.reason;
  return (
    <div className="border-t border-[var(--border)]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn(
          'flex w-full items-baseline justify-between gap-4 px-1 py-[0.45rem] text-left text-[0.88rem] hover:bg-[color-mix(in_srgb,var(--surface-muted)_70%,transparent_30%)]',
          failed ? 'text-[var(--danger-text)]' : 'text-[var(--text)]',
        )}
      >
        <span className="min-w-0 truncate">
          {code ? <span className="font-mono">{code}</span> : null}
          {text}
        </span>
        <span className={cn('shrink-0 tabular-nums', !failed && 'text-[var(--text-soft)]')}>
          {[
            new Date(job.start).toLocaleTimeString(getFormatLocale()),
            state ? translate(`mcp.status.${state}`, { defaultValue: state }) : null,
            reason && reason !== state ? translate(`mcp.reason.${reason}`, { defaultValue: reason }) : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </button>
      {open ? (
        <pre className="mb-[0.55rem] mt-0 select-text overflow-x-auto whitespace-pre-wrap break-words rounded-[10px] bg-[color-mix(in_srgb,var(--surface-muted)_92%,transparent_8%)] px-3 py-3 text-[0.82rem] leading-[1.55]">
          {JSON.stringify(job.log.metadata, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}

/**
 * 에이전트가 한 호스트에서 이어서 한 일. 둘 이상이면 몇 개인지와 실패만 보이게 접어 두고 누르면 펼친다. 하나뿐이면 접을 것이
 * 없어 그대로 보인다.
 */
export function McpLogCard({
  jobs,
  open,
  shown,
  origin,
  onToggle,
}: {
  /** 최근 것부터. */
  jobs: readonly McpLogJob[];
  open: boolean;
  /** 펼쳤을 때 그릴 줄 수. */
  shown: number;
  /** 누가·어느 컴퓨터가 남겼는지. */
  origin: ReactNode;
  onToggle: () => void;
}) {
  const { t: translate } = useTranslation();
  const [latest] = jobs;
  const title = (
    <strong>{[describeMcpAgent(latest.agent).name, latest.host?.label].filter(Boolean).join(' · ')}</strong>
  );
  const period = <span>{formatPeriod(jobs)}</span>;
  const titleClassName = 'flex flex-wrap items-center gap-[0.7rem]';
  const metaClassName = 'mt-[0.4rem] flex flex-wrap gap-x-[0.9rem] gap-y-1 text-[0.9rem] text-[var(--text-soft)]';

  // 많이 한 것부터, 같으면 먼저 한 것부터.
  const counts = new Map<string, number>();
  for (const job of [...jobs].reverse()) {
    const name = mcpLogJobName(job, translate);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const failed = jobs.filter(isFailedMcpJob).length;

  return (
    <Card
      data-testid="logs-mcp-card"
      className="border-[color-mix(in_srgb,var(--accent-strong)_18%,var(--border)_82%)] bg-[color-mix(in_srgb,var(--accent-strong)_4%,var(--surface-elevated)_96%)]"
    >
      <CardMain>
        {jobs.length === 1 ? (
          <>
            <div className={titleClassName}>{title}</div>
            <div className={metaClassName}>{period}</div>
          </>
        ) : (
          <button type="button" aria-expanded={open} onClick={onToggle} className="block w-full text-left">
            <span className={titleClassName}>
              {title}
              <Badge tone="starting">{translate('logs.mcpJobs.count', { count: jobs.length })}</Badge>
              {failed ? <Badge tone="error">{translate('logs.mcpJobs.failed', { count: failed })}</Badge> : null}
              <span className="ml-auto inline-flex items-center gap-1 text-[0.9rem] text-[var(--text-soft)]">
                {translate(open ? 'logs.mcpJobs.collapse' : 'logs.mcpJobs.expand')}
                <ChevronDown className={cn('h-4 w-4', open && 'rotate-180')} aria-hidden />
              </span>
            </span>
            <span className={metaClassName}>
              {period}
              <span>
                {[...counts]
                  .sort((left, right) => right[1] - left[1])
                  .map(([name, count]) => `${name} ${count}`)
                  .join(' · ')}
              </span>
            </span>
          </button>
        )}
        {origin}
        {open || jobs.length === 1 ? (
          <div className="mt-[0.7rem]">
            {jobs.slice(0, shown).map((job) => (
              <JobRow key={job.log.id} job={job} />
            ))}
          </div>
        ) : null}
      </CardMain>
    </Card>
  );
}
