import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActivityLogRecord, TeamActivityItem } from '@shared';
import { useTeamsRecentActivity } from './useTeamsRecentActivity';
import { TEAM_ACTIVITY_PAGE_SIZE, TEAM_ACTIVITY_POLL_MS } from './useTeamActivity';
import { noteWindowVisible } from './usePageVisible';
import { getTeamReplayStatuses, listTeamActivity } from '../services/desktop/team-history';

vi.mock('../services/desktop/team-history', () => ({
  listTeamActivity: vi.fn(),
  getTeamReplayStatuses: vi.fn(),
}));

function sessionItem(seq: number, recordingId: string): TeamActivityItem {
  const record = {
    id: `rec-${seq}`,
    kind: 'session-lifecycle',
    level: 'info',
    category: 'session',
    message: 'SSH 세션',
    metadata: { hostId: 'h-team', status: 'closed', recordingId, hasReplay: true },
    createdAt: '2026-10-24T09:00:00.000Z',
  } as unknown as ActivityLogRecord;
  return {
    seq,
    id: `event-${seq}`,
    source: 'app',
    authorUserId: 'u-alice',
    authorEmail: 'alice@acme.dev',
    createdAt: record.createdAt,
    receivedAt: record.createdAt,
    activity: { v: 1, phase: 'end', record },
    memberChange: null,
    unreadable: null,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('useTeamsRecentActivity', () => {
  it('reads each team with the recordings it shows, and asks nothing without teams', async () => {
    vi.mocked(listTeamActivity).mockResolvedValue([sessionItem(1, 'r-1')]);
    vi.mocked(getTeamReplayStatuses).mockResolvedValue([
      { recordingId: 'r-1', state: 'ended', authorEmail: 'alice@acme.dev', segmentCount: 2, viewable: true },
    ]);

    const { result, rerender } = renderHook(({ ids }) => useTeamsRecentActivity(ids), {
      initialProps: { ids: ['team-1'] as string[] },
    });

    await waitFor(() => expect(result.current.teams).toEqual([{ teamId: 'team-1', items: [sessionItem(1, 'r-1')] }]));
    expect(getTeamReplayStatuses).toHaveBeenCalledWith('team-1', ['r-1']);
    expect(result.current.replayStatuses.get('r-1')?.segmentCount).toBe(2);

    vi.mocked(listTeamActivity).mockClear();
    rerender({ ids: [] });
    expect(result.current.teams).toEqual([]);
    expect(listTeamActivity).not.toHaveBeenCalled();
  });

  // 홈은 다른 탭(터미널 등)을 보는 동안에도 붙어 있다 — 그동안 서버에 묻지 않고, 다시 보이면 바로 받는다.
  it('asks nothing while it is not seen, and asks right away once it is', async () => {
    vi.mocked(listTeamActivity).mockResolvedValue([sessionItem(1, 'r-1')]);
    vi.mocked(getTeamReplayStatuses).mockResolvedValue([]);

    const { result, rerender } = renderHook(({ live }) => useTeamsRecentActivity(['team-1'], { live }), {
      initialProps: { live: false },
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(listTeamActivity).not.toHaveBeenCalled();

    rerender({ live: true });
    await waitFor(() => expect(result.current.teams[0]?.items).toHaveLength(1));
    expect(listTeamActivity).toHaveBeenCalledTimes(1);
  });

  it('stops asking while the window is hidden and asks again as soon as it shows', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(listTeamActivity).mockResolvedValue([sessionItem(1, 'r-1')]);
    vi.mocked(getTeamReplayStatuses).mockResolvedValue([]);
    const setPageVisibility = (state: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    };

    const { result } = renderHook(() => useTeamsRecentActivity(['team-1']));
    await waitFor(() => expect(result.current.teams[0]?.items).toHaveLength(1));
    try {
      setPageVisibility('hidden');
      await act(async () => {
        vi.advanceTimersByTime(TEAM_ACTIVITY_POLL_MS * 2);
      });
      expect(listTeamActivity).toHaveBeenCalledTimes(1);
      // 숨은 동안에도 보던 것은 그대로다.
      expect(result.current.teams[0]?.items).toHaveLength(1);

      setPageVisibility('visible');
      await waitFor(() => expect(listTeamActivity).toHaveBeenCalledTimes(2));
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState;
    }
  });

  // 메인 창은 내려도 페이지가 '보임'이다 — 메인이 알려 준 창 상태로 쉰다.
  it('stops asking while the window is minimized and asks again as soon as it is restored', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(listTeamActivity).mockResolvedValue([sessionItem(1, 'r-1')]);
    vi.mocked(getTeamReplayStatuses).mockResolvedValue([]);

    const { result } = renderHook(() => useTeamsRecentActivity(['team-1']));
    await waitFor(() => expect(result.current.teams[0]?.items).toHaveLength(1));
    try {
      act(() => noteWindowVisible(false));
      await act(async () => {
        vi.advanceTimersByTime(TEAM_ACTIVITY_POLL_MS * 2);
      });
      expect(listTeamActivity).toHaveBeenCalledTimes(1);
      expect(result.current.teams[0]?.items).toHaveLength(1);

      act(() => noteWindowVisible(true));
      await waitFor(() => expect(listTeamActivity).toHaveBeenCalledTimes(2));
    } finally {
      act(() => noteWindowVisible(true));
    }
  });

  // 보이는 동안 30초마다 맨 위 한 쪽을 통째로 받으면 하루 수십 MB 다 — 처음 한 쪽 뒤로는 새 줄만 묻는다.
  it('after the first page asks only for lines after the newest and puts them in front', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(listTeamActivity)
      .mockResolvedValueOnce([sessionItem(1, 'r-1')])
      .mockResolvedValueOnce([sessionItem(2, 'r-2')]);
    vi.mocked(getTeamReplayStatuses).mockResolvedValue([]);

    const { result } = renderHook(() => useTeamsRecentActivity(['team-1']));
    await waitFor(() => expect(result.current.teams[0]?.items).toHaveLength(1));
    await act(async () => {
      vi.advanceTimersByTime(TEAM_ACTIVITY_POLL_MS);
    });

    await waitFor(() => expect(result.current.teams[0]?.items.map((item) => item.seq)).toEqual([2, 1]));
    expect(listTeamActivity).toHaveBeenNthCalledWith(1, 'team-1', { limit: TEAM_ACTIVITY_PAGE_SIZE });
    expect(listTeamActivity).toHaveBeenNthCalledWith(2, 'team-1', { after: 1, limit: TEAM_ACTIVITY_PAGE_SIZE });
  });

  it('takes the top page again when a full page piled up while it was not looking', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const piled = Array.from({ length: TEAM_ACTIVITY_PAGE_SIZE }, (_, index) => sessionItem(2 + index, `r-${2 + index}`));
    const top = [...piled].reverse();
    vi.mocked(listTeamActivity)
      .mockResolvedValueOnce([sessionItem(1, 'r-1')])
      .mockResolvedValueOnce(piled)
      .mockResolvedValueOnce(top);
    vi.mocked(getTeamReplayStatuses).mockResolvedValue([]);

    const { result } = renderHook(() => useTeamsRecentActivity(['team-1']));
    await waitFor(() => expect(result.current.teams[0]?.items).toHaveLength(1));
    await act(async () => {
      vi.advanceTimersByTime(TEAM_ACTIVITY_POLL_MS);
    });

    await waitFor(() => expect(result.current.teams[0]?.items[0]?.seq).toBe(TEAM_ACTIVITY_PAGE_SIZE + 1));
    expect(listTeamActivity).toHaveBeenNthCalledWith(3, 'team-1', { limit: TEAM_ACTIVITY_PAGE_SIZE });
  });

  // 끝난 녹화의 상태는 기록에 새 줄이 생길 때(역할이 바뀜·오래된 녹화가 지워짐)만 바뀐다.
  it('asks replay statuses again only when new lines came or a recording is still live', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(listTeamActivity)
      .mockResolvedValueOnce([sessionItem(2, 'r-2'), sessionItem(1, 'r-1')])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([sessionItem(3, 'r-3')]);
    vi.mocked(getTeamReplayStatuses).mockResolvedValue([
      { recordingId: 'r-1', state: 'ended', authorEmail: 'alice@acme.dev', segmentCount: 2, viewable: true },
      { recordingId: 'r-2', state: 'live', authorEmail: 'alice@acme.dev', segmentCount: 1, viewable: true },
    ]);

    const { result } = renderHook(() => useTeamsRecentActivity(['team-1']));
    await waitFor(() => expect(result.current.replayStatuses.get('r-2')?.state).toBe('live'));
    expect(getTeamReplayStatuses).toHaveBeenLastCalledWith('team-1', ['r-2', 'r-1']);

    await act(async () => {
      vi.advanceTimersByTime(TEAM_ACTIVITY_POLL_MS);
    });
    await waitFor(() => expect(getTeamReplayStatuses).toHaveBeenCalledTimes(2));
    // 새 줄이 없으니 진행 중인 녹화만 다시 묻는다.
    expect(getTeamReplayStatuses).toHaveBeenLastCalledWith('team-1', ['r-2']);

    await act(async () => {
      vi.advanceTimersByTime(TEAM_ACTIVITY_POLL_MS);
    });
    await waitFor(() => expect(getTeamReplayStatuses).toHaveBeenCalledTimes(3));
    // 새 줄이 왔다 — 끝난 녹화까지 모두 다시 묻는다.
    expect(getTeamReplayStatuses).toHaveBeenLastCalledWith('team-1', ['r-3', 'r-2', 'r-1']);
  });

  // 잠깐 끊겼다고 목록이 비면, 보던 다른 멤버의 접속이 30초마다 사라졌다 나타난다.
  it('keeps what it has when a later read fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(listTeamActivity)
      .mockResolvedValueOnce([sessionItem(1, 'r-1')])
      .mockRejectedValueOnce(new Error('offline'));
    vi.mocked(getTeamReplayStatuses).mockResolvedValue([]);

    const { result } = renderHook(() => useTeamsRecentActivity(['team-1']));
    await waitFor(() => expect(result.current.teams[0]?.items).toHaveLength(1));

    await act(async () => {
      vi.advanceTimersByTime(TEAM_ACTIVITY_POLL_MS);
    });
    await waitFor(() => expect(listTeamActivity).toHaveBeenCalledTimes(2));
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.teams[0]?.items).toHaveLength(1);
  });
});
