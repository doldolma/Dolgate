import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityLogRecord, SessionLifecycleLogMetadata, TeamActivityItem, TeamReplayStatus } from '@shared';

const mocks = vi.hoisted(() => ({
  listTeamActivity: vi.fn(),
  getTeamReplayStatuses: vi.fn(),
}));
vi.mock('../services/desktop/team-history', () => mocks);

import { LogsPanel } from './LogsPanel';
import { appStore } from '../store/appStore';
import { createEmptyVaultIndex } from '../store/utils';

const TEAMS = [{ id: 'team-1', name: 'Platform' }];

function sessionLog(sessionId: string, overrides: Partial<SessionLifecycleLogMetadata> = {}): ActivityLogRecord {
  const metadata: SessionLifecycleLogMetadata = {
    sessionId,
    hostId: 'team-host',
    hostLabel: `web-${sessionId}`,
    title: 'Web',
    connectionKind: 'ssh',
    connectedAt: '2026-10-21T01:00:00.000Z',
    status: 'connected',
    recordingId: `rec-${sessionId}`,
    hasReplay: true,
    ...overrides,
  };
  return {
    id: `session:${sessionId}`,
    level: 'info',
    category: 'session',
    kind: 'session-lifecycle',
    message: '세션',
    metadata: metadata as unknown as Record<string, unknown>,
    createdAt: metadata.connectedAt,
  };
}

function activityItem(seq: number, record: ActivityLogRecord, phase?: 'start' | 'end', author = 'b@example.com'): TeamActivityItem {
  return {
    seq,
    id: `event-${seq}`,
    source: 'app',
    authorUserId: 'user-b',
    authorEmail: author,
    createdAt: record.createdAt,
    receivedAt: record.createdAt,
    activity: { v: 1, ...(phase ? { phase } : {}), record },
    memberChange: null,
    unreadable: null,
  };
}

/** 폰이 남긴 줄 — 본문에 client: "mobile"(녹화 없음). */
function mobileItem(seq: number, record: ActivityLogRecord, phase: 'start' | 'end', author = 'b@example.com'): TeamActivityItem {
  const item = activityItem(seq, record, phase, author);
  return { ...item, activity: { ...item.activity!, client: 'mobile' } };
}

function serverItem(seq: number, createdAt: string, overrides: Partial<TeamActivityItem>): TeamActivityItem {
  return {
    seq,
    id: `event-${seq}`,
    source: 'server',
    authorUserId: 'user-a',
    authorEmail: 'a@example.com',
    createdAt,
    receivedAt: createdAt,
    activity: null,
    memberChange: null,
    unreadable: null,
    ...overrides,
  };
}

function status(recordingId: string, state: TeamReplayStatus['state'], segmentCount = 3): TeamReplayStatus {
  return { recordingId, state, authorEmail: 'b@example.com', segmentCount, viewable: true };
}

function renderPanel(onOpenReplay = vi.fn().mockResolvedValue(undefined)) {
  render(
    <LogsPanel
      logs={[sessionLog('mine', { hostLabel: 'my-laptop', status: 'closed' })]}
      onClear={vi.fn().mockResolvedValue(undefined)}
      onOpenReplay={onOpenReplay}
      teams={TEAMS}
    />,
  );
  return onOpenReplay;
}

function chooseTeam() {
  fireEvent.change(screen.getByRole('combobox', { name: 'Vault' }), { target: { value: 'team-1' } });
}

describe('LogsPanel — team history', () => {
  beforeEach(() => {
    mocks.listTeamActivity.mockReset().mockResolvedValue([]);
    mocks.getTeamReplayStatuses.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps this device’s logs under Personal and offers Vault only when there are teams', () => {
    const { unmount } = render(
      <LogsPanel logs={[sessionLog('mine', { hostLabel: 'my-laptop' })]} onClear={vi.fn()} onOpenReplay={vi.fn()} />,
    );
    expect(screen.queryByRole('combobox', { name: 'Vault' })).not.toBeInTheDocument();
    unmount();

    renderPanel();
    const vault = screen.getByRole('combobox', { name: 'Vault' });
    expect(within(vault).getAllByRole('option').map((option) => option.textContent)).toEqual(['Personal', 'Platform']);
    expect(screen.getByText('my-laptop')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear logs' })).toBeInTheDocument();
    expect(mocks.listTeamActivity).not.toHaveBeenCalled();
  });

  it('shows the team’s history newest first with who did it, one row per session', async () => {
    const started = sessionLog('s1');
    const ended = sessionLog('s1', { status: 'closed', disconnectedAt: '2026-10-21T01:10:00.000Z', durationMs: 600_000 });
    mocks.listTeamActivity.mockResolvedValue([
      activityItem(3, ended, 'end'),
      serverItem(2, '2026-10-21T00:30:00.000Z', {
        memberChange: { type: 'member_joined', userId: 'user-c', email: 'c@example.com' },
      }),
      activityItem(1, started, 'start'),
    ]);
    renderPanel();
    chooseTeam();

    expect(await screen.findByText('web-s1')).toBeInTheDocument();
    expect(mocks.listTeamActivity).toHaveBeenCalledWith('team-1', { limit: 100 });
    const cards = screen.getAllByTestId('logs-lifecycle-card');
    expect(cards).toHaveLength(1);
    expect(within(cards[0]!).getByText('Closed')).toBeInTheDocument();
    expect(within(cards[0]!).getByText('b@example.com')).toBeInTheDocument();
    expect(screen.getByText('c@example.com 님이 팀에 들어왔습니다')).toBeInTheDocument();
    expect(screen.queryByText('my-laptop')).not.toBeInTheDocument();
    // 팀 기록은 서버의 것이라 지우지 않는다.
    expect(screen.queryByRole('button', { name: 'Clear logs' })).not.toBeInTheDocument();
    // 세션(01:00)이 멤버 참여(00:30)보다 위다.
    const text = document.body.textContent ?? '';
    expect(text.indexOf('web-s1')).toBeLessThan(text.indexOf('c@example.com 님이'));
  });

  // 팀 표시는 볼트가 섞이는 이 기기 기록(Personal)의 것이다 — 그 팀의 기록에는 모두 그 팀 것이라 달지 않는다.
  it('marks the team host only in this device log, not in that team’s own history', async () => {
    appStore.setState({ vaultIndex: { ...createEmptyVaultIndex(), teamIdByHostId: { 'team-host': 'team-1' } } });
    try {
      mocks.listTeamActivity.mockResolvedValue([activityItem(1, sessionLog('s1'), 'start')]);
      renderPanel();
      const mine = screen.getByText('my-laptop').closest('article')!;
      expect(mine.querySelector('[data-team-tag]')).toHaveTextContent('Platform');

      chooseTeam();
      const teamCard = (await screen.findByText('web-s1')).closest('article')!;
      expect(teamCard.querySelector('[data-team-tag]')).toBeNull();
    } finally {
      appStore.setState(appStore.getInitialState(), true);
    }
  });

  it('opens a team recording that has arrived, even while the session is on, and says why when it cannot', async () => {
    mocks.listTeamActivity.mockResolvedValue([
      activityItem(3, sessionLog('live'), 'start'),
      activityItem(2, sessionLog('gone', { status: 'closed', connectedAt: '2026-10-21T00:50:00.000Z' }), 'end'),
      activityItem(1, sessionLog('later', { status: 'closed', connectedAt: '2026-10-21T00:40:00.000Z' }), 'end'),
    ]);
    mocks.getTeamReplayStatuses.mockResolvedValue([status('rec-live', 'live'), status('rec-gone', 'deleted', 0)]);
    const onOpenReplay = renderPanel();
    chooseTeam();

    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Replay/ })).toHaveLength(3));
    expect(mocks.getTeamReplayStatuses).toHaveBeenCalledWith('team-1', ['rec-live', 'rec-gone', 'rec-later']);
    const enabled = screen.getByRole('button', { name: 'Replay' });
    fireEvent.click(enabled);
    expect(onOpenReplay).toHaveBeenCalledWith('rec-live', 'team-1');

    const deleted = screen.getByRole('button', { name: 'Replay — 팀 녹화 한도로 지워졌습니다' });
    expect(deleted).toBeDisabled();
    // 하우스 단추의 꺼짐(0.7)은 켜진 Replay 와 거의 같아 보인다 — 호스트 상세와 같은 0.5 로 흐리다.
    expect(deleted).toHaveClass('disabled:opacity-50');
    expect(deleted).not.toHaveClass('disabled:opacity-70');
    fireEvent.mouseEnter(deleted.parentElement!);
    expect(screen.getByRole('tooltip')).toHaveTextContent('팀 녹화 한도로 지워졌습니다');
    fireEvent.mouseLeave(deleted.parentElement!);
    const pending = screen.getByRole('button', { name: /^Replay — 아직 올라오는 중입니다/ });
    expect(pending).toBeDisabled();
  });

  // 녹화는 관리자 이상과 녹화한 사람만 받는다(7-1) — 서버가 내주지 않으니 열지 말고 까닭을 말한다.
  // 작업 8-5b — 폰이 남긴 줄은 작성자 뒤에 'Mobile'. 폰은 녹화하지 않아 Replay 가 없고, 까닭은 Mobile 의 툴팁이다.
  it('marks a row a phone left with Mobile after the author, says on hover why it has no Replay, and finds it by "mobile"', async () => {
    const phone = sessionLog('p1', {
      hostLabel: 'web-phone',
      status: 'closed',
      disconnectedAt: '2026-10-21T01:05:00.000Z',
      durationMs: 300_000,
      recordingId: null,
      hasReplay: false,
    });
    const desk = sessionLog('d1', { hostLabel: 'web-desk', status: 'closed', disconnectedAt: '2026-10-21T01:10:00.000Z' });
    mocks.listTeamActivity.mockResolvedValue([mobileItem(2, phone, 'end'), activityItem(1, desk, 'end', 'c@example.com')]);
    mocks.getTeamReplayStatuses.mockResolvedValue([status('rec-d1', 'ended')]);
    renderPanel();
    chooseTeam();

    const phoneCard = (await screen.findByText('web-phone')).closest('[data-testid="logs-lifecycle-card"]') as HTMLElement;
    const deskCard = screen.getByText('web-desk').closest('[data-testid="logs-lifecycle-card"]') as HTMLElement;
    expect(within(phoneCard).getByText('b@example.com')).toBeInTheDocument();
    expect(within(phoneCard).getByText('Mobile')).toBeInTheDocument();
    // 카드의 작성자 줄에는 폰 아이콘이 함께 선다.
    expect(phoneCard.querySelector('svg.lucide-smartphone')).not.toBeNull();
    expect(within(deskCard).queryByText('Mobile')).toBeNull();
    // 폰의 줄에는 Replay 가 없다. 데스크톱의 줄은 그대로 연다.
    expect(within(phoneCard).queryByRole('button', { name: /Replay/ })).toBeNull();
    expect(await within(deskCard).findByRole('button', { name: 'Replay' })).toBeEnabled();
    fireEvent.mouseEnter(within(phoneCard).getByText('Mobile').parentElement!);
    expect(screen.getByRole('tooltip')).toHaveTextContent('모바일 접속은 녹화하지 않습니다');

    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'mobile' } });
    expect(screen.getByText('web-phone')).toBeInTheDocument();
    expect(screen.queryByText('web-desk')).toBeNull();
  });

  it("doesn't open a team recording you may not view, and says why", async () => {
    mocks.listTeamActivity.mockResolvedValue([activityItem(1, sessionLog('theirs', { status: 'closed' }), 'end')]);
    mocks.getTeamReplayStatuses.mockResolvedValue([{ ...status('rec-theirs', 'ended'), viewable: false }]);
    const onOpenReplay = renderPanel();
    chooseTeam();

    const forbidden = await screen.findByRole('button', { name: 'Replay — 녹화는 관리자와 녹화한 사람만 볼 수 있습니다' });
    expect(forbidden).toBeDisabled();
    expect(forbidden).toHaveClass('disabled:opacity-50');
    fireEvent.click(forbidden);
    expect(onOpenReplay).not.toHaveBeenCalled();
    fireEvent.mouseEnter(forbidden.parentElement!);
    expect(screen.getByRole('tooltip')).toHaveTextContent('녹화는 관리자와 녹화한 사람만 볼 수 있습니다');
  });

  it('says who changed whose role, and the role someone joined as', async () => {
    mocks.listTeamActivity.mockResolvedValue([
      serverItem(3, '2026-10-21T02:00:00.000Z', {
        memberChange: { type: 'role_changed', userId: 'user-c', email: 'c@example.com', byEmail: 'a@example.com', role: 'admin' },
      }),
      serverItem(2, '2026-10-21T01:00:00.000Z', {
        memberChange: { type: 'member_joined', userId: 'user-d', email: 'd@example.com', role: 'viewer' },
      }),
      serverItem(1, '2026-10-21T00:00:00.000Z', {
        memberChange: { type: 'member_joined', userId: 'user-e', email: 'e@example.com', role: 'member' },
      }),
    ]);
    renderPanel();
    chooseTeam();

    expect(await screen.findByText('a@example.com 님이 c@example.com 님의 역할을 Admin 로 바꿨습니다')).toBeInTheDocument();
    expect(screen.getByText('d@example.com 님이 Viewer 로 팀에 들어왔습니다')).toBeInTheDocument();
    // Member 로 들어온 것은 역할 전과 같은 문구다.
    expect(screen.getByText('e@example.com 님이 팀에 들어왔습니다')).toBeInTheDocument();
  });

  // 홈은 다른 탭을 보는 동안에도 붙어 있다 — 그동안 새 줄을 묻지 않고, 다시 보이면 바로 받는다.
  it('does not take new rows while the home is behind another tab, and takes them as soon as it is shown', async () => {
    // 30초 받기 타이머만 센다(시험 도구의 타이머는 그대로 둔다).
    const intervals: Array<() => void> = [];
    const realSetInterval = window.setInterval.bind(window);
    vi.spyOn(window, 'setInterval').mockImplementation(((callback: () => void, delay?: number) => {
      if (delay === 30_000) {
        intervals.push(callback);
        return 9000 + intervals.length;
      }
      return realSetInterval(callback, delay);
    }) as never);
    mocks.listTeamActivity.mockResolvedValueOnce([
      activityItem(200, sessionLog('p200', { status: 'closed', connectedAt: '2026-10-21T01:00:00.000Z' }), 'end'),
    ]);
    const panel = (active: boolean) => (
      <LogsPanel logs={[]} onClear={vi.fn().mockResolvedValue(undefined)} onOpenReplay={vi.fn()} teams={TEAMS} active={active} />
    );
    const view = render(panel(false));
    chooseTeam();
    expect(await screen.findByText('web-p200')).toBeInTheDocument();
    expect(intervals).toHaveLength(0);

    mocks.listTeamActivity.mockResolvedValueOnce([
      activityItem(201, sessionLog('fresh', { status: 'closed', connectedAt: '2026-10-21T02:00:00.000Z' }), 'end'),
    ]);
    view.rerender(panel(true));
    expect(await screen.findByText('web-fresh')).toBeInTheDocument();
    expect(mocks.listTeamActivity).toHaveBeenLastCalledWith('team-1', { after: 200, limit: 100 });
  });

  it('takes new rows every 30 seconds and older ones once scrolled to the end', async () => {
    const intervals: Array<() => void> = [];
    vi.spyOn(window, 'setInterval').mockImplementation(((callback: () => void) => {
      intervals.push(callback);
      return intervals.length;
    }) as never);
    let observed: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
          observed = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const firstPage = Array.from({ length: 100 }, (_value, index) =>
      activityItem(200 - index, sessionLog(`p${200 - index}`, { status: 'closed', connectedAt: new Date(Date.UTC(2026, 9, 21, 0, 0, 200 - index)).toISOString() }), 'end'),
    );
    mocks.listTeamActivity.mockResolvedValueOnce(firstPage);
    renderPanel();
    chooseTeam();
    expect(await screen.findByText('web-p200')).toBeInTheDocument();

    mocks.listTeamActivity.mockResolvedValueOnce([
      activityItem(201, sessionLog('fresh', { status: 'closed', connectedAt: '2026-10-21T02:00:00.000Z' }), 'end'),
    ]);
    await act(async () => {
      intervals[0]!();
    });
    expect(await screen.findByText('web-fresh')).toBeInTheDocument();
    expect(mocks.listTeamActivity).toHaveBeenLastCalledWith('team-1', { after: 200, limit: 100 });

    mocks.listTeamActivity.mockResolvedValueOnce([
      activityItem(50, sessionLog('old', { status: 'closed', connectedAt: '2026-10-20T00:00:00.000Z' }), 'end'),
    ]);
    // 새 줄이 들어오면 끝 자리를 지키는 것도 새로 만든다. 그 일이 끝난 뒤의 것에 알린다.
    await act(async () => undefined);
    await act(async () => {
      observed?.([{ isIntersecting: true }]);
    });
    expect(await screen.findByText('web-old')).toBeInTheDocument();
    expect(mocks.listTeamActivity).toHaveBeenLastCalledWith('team-1', { before: 101, limit: 100 });
  });

  // 빠진 사람의 앱은 열린 연결을 닫지만 그 끝을 팀에 올릴 수 없다 — 시작만 있는 줄은 그때 끝난 것으로 보인다.
  it('ends a session left open by someone who then left the team, at the time they left', async () => {
    const started = sessionLog('s1', { connectedAt: '2026-10-21T01:00:00.000Z' });
    const stillOpen = { ...sessionLog('s2', { connectedAt: '2026-10-21T03:00:00.000Z' }), createdAt: '2026-10-21T03:00:00.000Z' };
    mocks.listTeamActivity.mockResolvedValue([
      { ...activityItem(4, stillOpen, 'start'), authorUserId: 'user-d', authorEmail: 'd@example.com' },
      serverItem(3, '2026-10-21T01:30:00.000Z', {
        memberChange: { type: 'member_removed', userId: 'user-b', email: 'b@example.com', byUserId: 'user-a', byEmail: 'a@example.com' },
      }),
      activityItem(2, started, 'start'),
    ]);
    renderPanel();
    chooseTeam();

    const leftCard = (await screen.findByText('web-s1')).closest('article') as HTMLElement;
    expect(within(leftCard).getByText('Closed')).toBeInTheDocument();
    expect(within(leftCard).getByText('팀에서 빠져 연결이 끝났습니다.')).toBeInTheDocument();
    expect(within(leftCard).getByText('30분 0초')).toBeInTheDocument();
    // 아직 팀에 있는 사람의 열린 접속은 그대로다.
    const openCard = screen.getByText('web-s2').closest('article') as HTMLElement;
    expect(within(openCard).getByText('Connected')).toBeInTheDocument();
    expect(within(openCard).queryByText('팀에서 빠져 연결이 끝났습니다.')).not.toBeInTheDocument();
  });

  it('folds what an agent did in a row by who it worked for, one line per operation', async () => {
    const operation = (id: string, minute: number, status: 'running' | 'closed'): ActivityLogRecord => ({
      id: `mcp-${id}`,
      level: 'info',
      category: 'mcp',
      kind: 'mcp-operation',
      message: 'Claude Code · 명령 · web · 완료',
      metadata: {
        operationId: id,
        tool: 'run_command',
        agent: 'Q6L2SF6YDW/com.anthropic.claude-code',
        hostId: 'team-host',
        label: 'web',
        command: `echo ${id}`,
        status,
        state: status === 'closed' ? 'succeeded' : 'queued',
        startedAt: Date.parse('2026-10-21T01:00:00.000Z') + minute * 60_000,
      },
      createdAt: new Date(Date.parse('2026-10-21T01:00:00.000Z') + minute * 60_000).toISOString(),
    });
    mocks.listTeamActivity.mockResolvedValue([
      activityItem(5, operation('b2', 3, 'closed'), 'end'),
      activityItem(4, operation('b2', 3, 'running'), 'start'),
      activityItem(3, operation('a1', 2, 'closed'), 'end', 'a@example.com'),
      activityItem(2, operation('b1', 1, 'closed'), 'end'),
      activityItem(1, operation('b1', 1, 'running'), 'start'),
    ]);
    renderPanel();
    chooseTeam();
    const cards = await screen.findAllByTestId('logs-mcp-card');
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveTextContent('b@example.com');
    expect(cards[0]).toHaveTextContent('작업 2개');
    fireEvent.click(within(cards[0]).getByRole('button', { expanded: false }));
    expect(within(cards[0]).getAllByText(/^\$ echo/).map((line) => line.textContent)).toEqual(['$ echo b2', '$ echo b1']);
    expect(cards[1]).toHaveTextContent('a@example.com');
    expect(cards[1]).toHaveTextContent('$ echo a1');
  });

  it('asks for an update on rows written by a newer app', async () => {
    mocks.listTeamActivity.mockResolvedValue([serverItem(1, '2026-10-21T00:30:00.000Z', { source: 'app', unreadable: 'unsupported-version' })]);
    renderPanel();
    chooseTeam();
    expect(await screen.findByText('앱을 업데이트하면 볼 수 있습니다.')).toBeInTheDocument();
  });
});
