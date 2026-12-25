import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { ChangeAuthor, GroupRecord, SshHostRecord, VaultChangeSet } from '@shared';
import { appStore } from '../../store/appStore';
import { HostDetailPanel } from './HostDetailPanel';
import { Notes } from './Notes';
import type { HostBrowserModel } from './useHostBrowser';

const time = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).toISOString();

const ME = { userId: 'me', email: 'me@acme.dev' };
/** 메모를 고친 이력 한 묶음. */
const change = (by: ChangeAuthor, at: string, was: string, now: string): VaultChangeSet => ({
  set: at,
  time: at,
  by,
  items: [
    { kind: 'hosts', recordId: 'web', label: 'web', deleted: false, currentLabel: null, fields: [{ name: 'notes', was, now }] },
  ],
  isRestore: false,
  changedLater: false,
  restorable: true,
  restored: false,
});
const FIRST = '# 웹 서버\n- 포트: 8080';
const SECOND = `${FIRST}\n- 로그: \`/var/log/app\``;
const THIRD = SECOND.replace('8080', '9090');
/** 나 → Codex → 나 순서로 고친 메모. 사이에 포트만 고친 묶음도 있다. */
const edited = () => ({ text: THIRD });
const HISTORY = [
  change(ME, time(24, 10, 12), SECOND, THIRD),
  { ...change(ME, time(24, 9), '', ''), items: [{ ...change(ME, '', '', '').items[0], fields: [{ name: 'port', was: 22, now: 2222 }] }] },
  change({ agent: 'Codex' }, time(23, 21, 40), FIRST, SECOND),
  change(ME, time(20, 20, 14), '', FIRST),
];

const listRecordChanges = vi.hoisted(() => vi.fn());
vi.mock('../../services/desktop/vault-history', () => ({ listRecordChanges, listVaultChanges: vi.fn(), restoreVaultChange: vi.fn() }));
beforeEach(() => listRecordChanges.mockReset().mockResolvedValue(HISTORY));

let nextId = 0;
function renderNotes(props: Partial<ComponentProps<typeof Notes>> = {}) {
  const onSave = vi.fn(async () => undefined);
  const record = { vaultId: 'personal', kind: 'hosts' as const, id: 'web' };
  const all = { id: `notes-${++nextId}`, notes: edited(), record, readOnly: false, onSave, ...props };
  const view = render(<Notes {...all} />);
  return { ...view, onSave, id: all.id };
}
const button = (name: string) => screen.getByRole('button', { name });

function freezeToday() {
  vi.useFakeTimers({ now: new Date(2026, 11, 24, 11, 0), toFake: ['Date'] });
  onTestFinished(() => void vi.useRealTimers());
}

describe('Notes', () => {
  it('Markdown 으로 보이고, 마지막에 고친 사람과 때를 적는다', async () => {
    freezeToday();
    renderNotes();
    expect(screen.getByRole('heading', { name: '웹 서버' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['포트: 9090', '로그: /var/log/app']);
    // 오전·오후는 엔진마다 다르게 적는다(앱은 "오전", 테스트의 Node 는 "AM").
    expect(await screen.findByText(/^나 · 오늘 .*10:12$/)).toBeInTheDocument();
    expect(listRecordChanges).toHaveBeenCalledWith('personal', 'hosts', 'web');
  });

  it('수정해서 저장하면 글만 보내고, 취소하면 버린다', async () => {
    listRecordChanges.mockResolvedValue([]);
    const { onSave } = renderNotes({ notes: null });
    expect(screen.getByText('아직 메모가 없습니다.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'History' })).not.toBeInTheDocument();

    fireEvent.click(button('수정'));
    // 스위치는 누르는 즉시 저장된다 — 저장 단추가 보이는 동안에는 숨긴다.
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: '버릴 글' } });
    fireEvent.click(button('취소'));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

    fireEvent.click(button('수정'));
    expect(screen.getByRole('textbox', { name: 'Notes' })).toHaveValue('');
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: '첫 메모' } });
    fireEvent.click(button('저장'));
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ text: '첫 메모' });
  });

  it('쓰다 다른 곳을 보고 와도 이어서 쓴다', () => {
    const { id, unmount } = renderNotes();
    fireEvent.click(button('수정'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: '쓰다 만 글' } });
    unmount();
    const other = renderNotes();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    other.unmount();
    renderNotes({ id });
    expect(screen.getByRole('textbox', { name: 'Notes' })).toHaveValue('쓰다 만 글');
  });

  it('저장하지 못하면 쓰던 글을 그대로 두고 이유를 보이며, 너무 길면 저장을 막는다', async () => {
    renderNotes({
      onSave: vi.fn(async () => {
        throw new Error("Error invoking remote method 'hosts:save-notes': Error: 읽기 전용입니다.");
      }),
    });
    fireEvent.click(button('수정'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: '고친 글' } });
    fireEvent.click(button('저장'));
    expect(await screen.findByText('읽기 전용입니다.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Notes' })).toHaveValue('고친 글');

    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: '가'.repeat(10_001) } });
    expect(button('저장')).toBeDisabled();
    expect(screen.getByText('메모는 10,000자까지 저장할 수 있습니다. 지금 10,001자입니다.')).toBeInTheDocument();
  });

  it('이력은 누가 언제 무엇을 바꿨는지 보이고, 그 수정 전으로 되돌린다', async () => {
    freezeToday();
    const { onSave } = renderNotes();
    fireEvent.click(await screen.findByRole('button', { name: 'History' }));
    const rows = screen.getAllByRole('button', { expanded: false });
    expect(screen.getByRole('button', { expanded: true })).toHaveTextContent(/^나오늘 .*10:12$/);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(/^Codex어제 .*9:40$/);
    expect(rows[1]).toHaveTextContent(/^나12월 20일 .*8:14$/);
    // 맨 위(마지막 수정)는 펼쳐져 있다.
    expect(screen.getByText('- - 포트: 8080')).toBeInTheDocument();
    expect(screen.getByText('+ - 포트: 9090')).toBeInTheDocument();

    fireEvent.click(rows[0]);
    expect(screen.getByText('+ - 로그: `/var/log/app`')).toBeInTheDocument();
    expect(screen.queryByText('+ - 포트: 9090')).not.toBeInTheDocument();
    fireEvent.click(button('복원'));
    await waitFor(() => expect(screen.queryByRole('button', { name: '닫기' })).not.toBeInTheDocument());
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ text: '# 웹 서버\n- 포트: 8080', restore: true });
  });

  it('팀에서는 다른 사람이 고친 것을 그 사람 이름으로 적는다', async () => {
    listRecordChanges.mockResolvedValue([change({ userId: 'alice', email: 'alice@acme.dev' }, time(24, 10), '', '메모')]);
    const mine = renderNotes({ notes: { text: '메모' }, teamUserId: 'alice' });
    expect(await screen.findByText(/^나 · /)).toBeInTheDocument();
    mine.unmount();
    renderNotes({ notes: { text: '메모' }, teamUserId: 'me' });
    expect(await screen.findByText(/^alice · /)).toBeInTheDocument();
  });

  it('호스트의 경로로만 있는 그룹은 이력을 묻지 않는다', () => {
    renderNotes({ record: { vaultId: 'personal', kind: 'groups', id: null } });
    expect(listRecordChanges).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'History' })).not.toBeInTheDocument();
  });

  it('에이전트의 메모 수정 허용은 처음부터 켜져 있고 따로 저장한다. 읽기 전용이면 고치는 것을 모두 숨긴다', async () => {
    const toggle = () => screen.getByRole('switch', { name: /에이전트의 메모 수정 허용/ });
    const fresh = renderNotes({ notes: null });
    expect(toggle()).toBeChecked();
    fireEvent.click(toggle());
    expect(fresh.onSave).toHaveBeenCalledExactlyOnceWith({ agentEdit: false });
    fresh.unmount();

    const off = renderNotes({ notes: { ...edited(), agentEdit: false } });
    expect(toggle()).not.toBeChecked();
    fireEvent.click(toggle());
    expect(off.onSave).toHaveBeenCalledExactlyOnceWith({ agentEdit: true });
    off.unmount();

    renderNotes({ readOnly: true });
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '수정' })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'History' }));
    expect(screen.queryByRole('button', { name: '복원' })).not.toBeInTheDocument();
  });
});

describe('HostDetailPanel 의 메모', () => {
  const at = '2026-12-01T00:00:00.000Z';
  const host = (id: string, groupName: string) =>
    ({
      id,
      kind: 'ssh',
      label: id,
      hostname: `${id}.example.com`,
      port: 22,
      username: 'ops',
      authType: 'agent',
      groupName,
      tags: [],
      notes: { text: `${id} 메모` },
      createdAt: at,
      updatedAt: at,
    }) as SshHostRecord;
  const group = (path: string, text?: string): GroupRecord => ({
    id: path,
    name: path,
    path,
    parentPath: null,
    ...(text ? { notes: { text } } : {}),
    createdAt: at,
    updatedAt: at,
  });
  const before = appStore.getState();
  afterEach(() => appStore.setState(before, true));

  function renderPanel(model: Partial<HostBrowserModel>) {
    const hb = {
      hosts: [host('web', 'prod'), host('db', 'prod/db'), host('lab', 'lab')],
      groups: [group('prod', '운영 메모'), group('lab')],
      activityLogs: [],
      selectedHostId: null,
      favoriteHostIdSet: new Set(),
      keychainEntries: [],
      detailTab: 'notes',
      onDetailTabChange: vi.fn(),
      teamOfAsset: () => null,
      isReadOnlyVault: () => false,
      isReadOnlyAsset: () => false,
      ...model,
    } as unknown as HostBrowserModel;
    return render(<HostDetailPanel hb={hb} />);
  }

  it('호스트는 Notes 탭에서 그 호스트의 메모를 고친다', async () => {
    const saveHostNotes = vi.fn(async () => undefined);
    appStore.setState({ saveHostNotes });
    renderPanel({ selectedHostId: 'web' });
    expect(button('Notes')).toBeInTheDocument();
    expect(screen.getByText('web 메모')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: /에이전트의 메모 수정 허용/ }));
    expect(saveHostNotes).toHaveBeenCalledWith('web', { agentEdit: false });
  });

  it('그룹을 열면 그 그룹의 이름과 메모가 빠른 시작 위에 보이고, 아니면 전처럼 안내가 보인다', async () => {
    const saveGroupNotes = vi.fn(async () => undefined);
    appStore.setState({ saveGroupNotes });
    const opened = renderPanel({ currentGroupPath: 'prod' });
    expect(screen.getByRole('heading', { name: 'prod' }).parentElement).toHaveTextContent('prod호스트 2');
    expect(screen.getByText('운영 메모')).toBeInTheDocument();
    expect(screen.getByText('빠른 시작')).toBeInTheDocument();
    fireEvent.click(button('수정'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: '새 메모' } });
    fireEvent.click(button('저장'));
    await waitFor(() => expect(saveGroupNotes).toHaveBeenCalledWith('prod', { text: '새 메모' }, undefined));
    opened.unmount();

    renderPanel({ currentGroupPath: null });
    expect(screen.queryByText('Notes')).not.toBeInTheDocument();
    expect(screen.getByText('빠른 시작')).toBeInTheDocument();
  });

  it('팀 그룹의 메모는 그 팀 볼트의 것이다', () => {
    const saveGroupNotes = vi.fn(async () => undefined);
    appStore.setState({ saveGroupNotes });
    renderPanel({
      currentGroupPath: 'prod',
      currentVaultId: 'team-1',
      currentVault: { id: 'team-1', kind: 'team', groups: [group('prod', '팀 메모')] } as never,
    });
    expect(screen.getByText('팀 메모')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: /에이전트의 메모 수정 허용/ }));
    expect(saveGroupNotes).toHaveBeenCalledWith('prod', { agentEdit: false }, 'team-1');
  });
});
