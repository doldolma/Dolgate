import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamRole, VaultChangedField, VaultChangeItem, VaultChangeSet, VaultRestoreOutcome } from '@shared';

const mocks = vi.hoisted(() => ({
  listTeamActivity: vi.fn(),
  getTeamReplayStatuses: vi.fn(),
  listVaultChanges: vi.fn(),
  listRecordChanges: vi.fn(),
  restoreVaultChange: vi.fn(),
}));
vi.mock('../services/desktop/team-history', () => mocks);
vi.mock('../services/desktop/vault-history', () => mocks);

import { LogsPanel } from './LogsPanel';

// 기록 화면의 Changes(바뀐 것·복원) — 개인 볼트와 팀 볼트가 같다. 읽기 전용 멤버는 보기만 한다.

function item(
  kind: VaultChangeItem['kind'],
  label: string,
  deleted = true,
  currentLabel: string | null = null,
  fields: VaultChangedField[] = [],
): VaultChangeItem {
  return { kind, recordId: `${kind}-${label}`, label, deleted, currentLabel, fields };
}

function change(set: string, items: VaultChangeItem[], overrides: Partial<VaultChangeSet> = {}): VaultChangeSet {
  return {
    set,
    time: '2026-10-26T08:24:20.000Z',
    by: { userId: 'user-sora', email: 'sora@example.com' },
    isRestore: false,
    items,
    changedLater: false,
    restorable: true,
    restored: false,
    ...overrides,
  };
}

const DELETED = change('deleted', [item('hosts', 'web-1'), item('hosts', 'web-2')]);
const RENAMED = change('renamed', [item('hosts', 'bastion', false, 'bastion-old', [{ name: 'port', was: 22, now: 2222 }, { name: 'env' }])], {
  by: { userId: 'user-hyunwoo', email: 'hyunwoo@example.com' },
  changedLater: true,
});
const BACK = change('back', [item('snippets', 'deploy', false)], { by: { agent: 'Codex' }, restored: true });

function renderPanel(role: TeamRole = 'member') {
  render(
    <LogsPanel
      logs={[]}
      onClear={vi.fn().mockResolvedValue(undefined)}
      onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      teams={[{ id: 'team-1', name: 'Platform', role }]}
      currentUserId="user-me"
    />,
  );
  fireEvent.change(screen.getByDisplayValue('Personal'), { target: { value: 'team-1' } });
}

async function openChanges() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Changes' }));
  return screen.findAllByTestId('vault-change-card');
}

function restored(overrides: Partial<Extract<VaultRestoreOutcome, { status: 'restored' }>> = {}): VaultRestoreOutcome {
  return {
    status: 'restored',
    restored: [
      { kind: 'hosts', recordId: 'hosts-web-1', label: 'web-1' },
      { kind: 'hosts', recordId: 'hosts-web-2', label: 'web-2' },
    ],
    dependencies: [],
    skipped: [],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.listTeamActivity.mockResolvedValue([]);
  mocks.getTeamReplayStatuses.mockResolvedValue([]);
  mocks.listVaultChanges.mockResolvedValue({ sets: [DELETED, RENAMED, BACK], nextBefore: null });
  mocks.restoreVaultChange.mockResolvedValue(restored());
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('LogsPanel changes', () => {
  it('shows the same Changes tab in the personal vault and in a team vault', async () => {
    render(
      <LogsPanel logs={[]} onClear={vi.fn().mockResolvedValue(undefined)} onOpenReplay={vi.fn().mockResolvedValue(undefined)} />,
    );
    expect(screen.getByRole('button', { name: 'Clear logs' })).toBeInTheDocument();
    const cards = await openChanges();
    expect(mocks.listVaultChanges).toHaveBeenCalledWith('personal', undefined);
    // 개인 볼트에서 사람은 늘 나다. 기록을 비우는 단추는 바뀐 것과 상관없어 숨긴다.
    expect(within(cards[0]).getByText('나')).toBeInTheDocument();
    expect(within(cards[2]).getByText('Codex')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear logs' })).toBeNull();
    fireEvent.click(within(cards[0]).getByRole('button', { name: '복원' }));
    await waitFor(() => expect(mocks.restoreVaultChange).toHaveBeenCalledWith('personal', { set: 'deleted' }));
  });

  it('says on which of my devices a change was made, and finds it by that name', async () => {
    mocks.listVaultChanges.mockResolvedValue({
      sets: [
        change('pc', [item('hosts', 'web')], { by: { userId: 'user-me', email: 'me@example.com', device: 'office-pc' } }),
        change('phone', [item('hosts', 'db')], { by: { userId: 'user-me', email: 'me@example.com', device: 'Mobile' } }),
      ],
      nextBefore: null,
    });
    render(<LogsPanel logs={[]} onClear={vi.fn()} onOpenReplay={vi.fn()} />);
    const [pc, phone] = await openChanges();
    expect(pc).toHaveTextContent('나· office-pc');
    expect(phone).toHaveTextContent('나· Mobile');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'office' } });
    expect(screen.getAllByTestId('vault-change-card')).toHaveLength(1);
  });

  it('says who restored what, and offers no restore where there is nothing to undo', async () => {
    const revival = change('revival', [item('hosts', 'legacy-ftp', false)], { isRestore: true, restorable: false });
    const undo = change('undo', [item('hosts', 'web', false, null, [{ name: 'port', was: 2222, now: 22 }])], { isRestore: true });
    mocks.listVaultChanges.mockResolvedValue({ sets: [revival, undo], nextBefore: null });
    renderPanel();
    const [first, second] = await openChanges();
    expect(within(first).getByText('legacy-ftp 호스트를 복원했습니다.')).toBeInTheDocument();
    expect(within(first).getByText('sora@example.com')).toBeInTheDocument();
    expect(within(first).getByText('복원')).toBeInTheDocument();
    expect(within(first).queryByText('수정')).toBeNull();
    expect(within(first).queryByRole('button', { name: '복원' })).toBeNull();
    expect(within(second).getByText('web 호스트를 복원했습니다.')).toBeInTheDocument();
    expect(within(second).getByRole('button', { name: '복원' })).toBeInTheDocument();
  });

  it('opens a note edit in place, reading its text from the history of that record', async () => {
    const notes = (was?: string, now?: string) => item('hosts', 'web', false, null, [was === undefined ? { name: 'notes' } : { name: 'notes', was, now }]);
    mocks.listVaultChanges.mockResolvedValue({ sets: [change('edit', [notes()]), change('first', [notes()])], nextBefore: null });
    mocks.listRecordChanges.mockResolvedValue([change('edit', [notes('a\nb\nc\nd', 'a\nb\nc\nD')]), change('first', [notes('', 'a\nb\nc\nd')])]);
    renderPanel('viewer');
    const [card] = await openChanges();
    const toggle = within(card).getByRole('button', { name: '수정됨' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(mocks.listRecordChanges).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    expect(await within(card).findByText('+ D')).toBeInTheDocument();
    expect(mocks.listRecordChanges).toHaveBeenCalledWith('team-1', 'hosts', 'hosts-web');
    expect(within(card).getByText('- d')).toBeInTheDocument();
    expect(within(card).queryByText('b')).toBeNull();
    fireEvent.click(toggle);
    expect(within(card).queryByText('+ D')).toBeNull();

    mocks.listRecordChanges.mockResolvedValue([]);
    fireEvent.click(toggle);
    expect(await within(card).findByText('변경 이력을 불러오지 못했습니다')).toBeInTheDocument();
  });

  it('lets a read-only member see changes but not restore them', async () => {
    renderPanel('viewer');
    const cards = await openChanges();
    expect(cards).toHaveLength(3);
    expect(screen.queryByRole('button', { name: '복원' })).toBeNull();
  });

  it('lists each push as a log card with what it did, without category and level', async () => {
    renderPanel();
    const cards = await openChanges();
    expect(mocks.listVaultChanges).toHaveBeenCalledWith('team-1', undefined);
    expect(screen.queryByText('Category')).toBeNull();
    expect(screen.queryByText('Level')).toBeNull();
    expect(screen.getByPlaceholderText('Name, member')).toBeInTheDocument();

    expect(cards).toHaveLength(3);
    const [deleted, renamed, back] = cards;
    expect(within(deleted).getByText('호스트 2개를 삭제했습니다.')).toBeInTheDocument();
    expect(within(deleted).getByText('삭제')).toBeInTheDocument();
    expect(within(deleted).getByText('sora@example.com')).toBeInTheDocument();
    expect(within(deleted).getByText('web-1')).toBeInTheDocument();
    expect(within(deleted).getByRole('button', { name: '복원' })).toBeEnabled();

    expect(within(renamed).getByText('bastion 호스트를 수정했습니다.')).toBeInTheDocument();
    expect(within(renamed).getByText('(지금 bastion-old)')).toBeInTheDocument();
    expect(within(renamed).getByText('이후 다시 변경됨')).toBeInTheDocument();
    // 무엇이 바뀌었는지도 함께 보인다 — 환경 변수처럼 값을 보이지 않는 것은 바뀌었다고만.
    expect(within(renamed).getByText('Port').parentElement).toHaveTextContent('Port222222');
    expect(within(renamed).getByText('환경 변수').parentElement).toHaveTextContent('환경 변수수정됨');

    // 이미 지금과 같은 묶음은 단추 대신 "복원됨".
    expect(within(back).getByText('복원됨')).toBeInTheDocument();
    expect(within(back).queryByRole('button', { name: '복원' })).toBeNull();
  });

  it('restores without asking, says what came back with it and reloads the list', async () => {
    mocks.restoreVaultChange.mockResolvedValue(
      restored({ dependencies: [{ kind: 'secrets', recordId: 'secret:db', label: 'legacy-db' }] }),
    );
    renderPanel();
    const [deleted] = await openChanges();
    fireEvent.click(within(deleted).getByRole('button', { name: '복원' }));

    expect(await screen.findByText('2개를 복원했습니다 — web-1, web-2')).toBeInTheDocument();
    expect(screen.getByText('함께 복원한 것: legacy-db 비밀번호')).toBeInTheDocument();
    expect(mocks.restoreVaultChange).toHaveBeenCalledTimes(1);
    expect(mocks.restoreVaultChange).toHaveBeenCalledWith('team-1', { set: 'deleted' });
    await waitFor(() => expect(mocks.listVaultChanges).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks only when the restore would overwrite a later change, and overwrites on confirm', async () => {
    mocks.restoreVaultChange.mockResolvedValueOnce({
      status: 'needs-confirm',
      overwrites: [
        { kind: 'hosts', recordId: 'hosts-bastion', label: 'bastion', by: { userId: 'jiwoo', email: 'jiwoo@example.com' }, at: '2026-10-26T09:00:00.000Z' },
        { kind: 'hosts', recordId: 'hosts-mine', label: 'mine', by: { userId: 'user-me' }, at: '2026-10-26T09:00:00.000Z' },
        { kind: 'hosts', recordId: 'hosts-web', label: 'web', by: null, at: null },
      ],
    });
    renderPanel();
    const [, renamed] = await openChanges();
    fireEvent.click(within(renamed).getByRole('button', { name: '복원' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('bastion 호스트 복원')).toBeInTheDocument();
    expect(within(dialog).getByText('복원하면 그 뒤의 변경을 덮어씁니다.')).toBeInTheDocument();
    expect(within(dialog).getByText(/bastion — jiwoo@example\.com 님이 .+에 다시 변경했습니다/)).toBeInTheDocument();
    expect(within(dialog).getByText(/^mine — .+에 다시 변경했습니다$/)).toBeInTheDocument();
    expect(within(dialog).getByText('web — 그 뒤에 다시 만들어졌습니다')).toBeInTheDocument();
    expect(screen.queryByText(/를 복원했습니다/)).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: '덮어쓰고 복원' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.restoreVaultChange).toHaveBeenLastCalledWith(
      'team-1',
      { set: 'renamed' },
      { overwrite: true },
    );
    expect(await screen.findByText('2개를 복원했습니다 — web-1, web-2')).toBeInTheDocument();
  });

  it('leaves everything as it was when the overwrite question is cancelled', async () => {
    mocks.restoreVaultChange.mockResolvedValueOnce({
      status: 'needs-confirm',
      overwrites: [{ kind: 'hosts', recordId: 'hosts-bastion', label: 'bastion', by: null, at: null }],
    });
    renderPanel();
    const [, renamed] = await openChanges();
    fireEvent.click(within(renamed).getByRole('button', { name: '복원' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '취소' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.restoreVaultChange).toHaveBeenCalledTimes(1);
    expect(mocks.listVaultChanges).toHaveBeenCalledTimes(1);
  });

  it('says what was skipped and why, and shows a failure in place', async () => {
    mocks.restoreVaultChange.mockResolvedValueOnce(
      restored({
        restored: [{ kind: 'groups', recordId: 'g', label: 'Staging' }],
        skipped: [
          { kind: 'hosts', recordId: 'stg-api', label: 'stg-api', reason: 'other-vault' },
          { kind: 'hosts', recordId: 'odd', label: null, reason: 'unreadable' },
        ],
      }),
    );
    renderPanel();
    const [deleted] = await openChanges();
    fireEvent.click(within(deleted).getByRole('button', { name: '복원' }));
    expect(await screen.findByText('1개를 복원했습니다 — Staging')).toBeInTheDocument();
    expect(screen.getByText('건너뛴 것: stg-api — 다른 볼트에 같은 것이 있습니다.')).toBeInTheDocument();
    expect(screen.getByText('건너뛴 것: (열 수 없음) — 이 앱이 열 수 없습니다.')).toBeInTheDocument();

    mocks.restoreVaultChange.mockRejectedValueOnce(new Error('읽기 전용 팀입니다.'));
    fireEvent.click(within(screen.getAllByTestId('vault-change-card')[0]).getByRole('button', { name: '복원' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('읽기 전용 팀입니다.');
  });

  it('finds pushes by names and member, and says when there is nothing to restore', async () => {
    renderPanel();
    await openChanges();
    fireEvent.change(screen.getByPlaceholderText('Name, member'), { target: { value: 'hyunwoo' } });
    expect(screen.getAllByTestId('vault-change-card')).toHaveLength(1);
    fireEvent.change(screen.getByPlaceholderText('Name, member'), { target: { value: 'bastion-old' } });
    expect(screen.getAllByTestId('vault-change-card')).toHaveLength(1);
    fireEvent.change(screen.getByPlaceholderText('Name, member'), { target: { value: 'web-2' } });
    expect(within(screen.getByTestId('vault-change-card')).getByText('호스트 2개를 삭제했습니다.')).toBeInTheDocument();
  });

  it('says there is nothing to restore when the team vault has no changes', async () => {
    mocks.listVaultChanges.mockResolvedValue({ sets: [], nextBefore: null });
    renderPanel();
    fireEvent.click(await screen.findByRole('tab', { name: 'Changes' }));
    expect(await screen.findByText('복원할 것이 없습니다')).toBeInTheDocument();
  });
});
