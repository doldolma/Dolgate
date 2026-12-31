import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { VaultChangeItem, VaultChangeSet } from '@shared';

const mocks = vi.hoisted(() => ({ listRecordChanges: vi.fn(), listVaultChanges: vi.fn(), restoreVaultChange: vi.fn() }));
vi.mock('../../services/desktop/vault-history', () => mocks);

import { appStore } from '../../store/appStore';
import { RecordHistory } from './RecordHistory';

// 호스트 상세의 History 탭 — 그 호스트가 언제 누구에 의해 어떻게 바뀌었는지 보이고, 그 호스트의 것만 복원한다.

const web = (fields: VaultChangeItem['fields']): VaultChangeItem => ({
  kind: 'hosts',
  recordId: 'web',
  label: 'web-01',
  deleted: false,
  currentLabel: null,
  fields,
});
const set = (id: string, items: VaultChangeItem[], extra: Partial<VaultChangeSet> = {}): VaultChangeSet => ({
  set: id,
  time: '2026-12-21T05:31:00.000Z',
  by: { userId: 'me', email: 'me@acme.dev' },
  isRestore: false,
  items,
  changedLater: false,
  restorable: true,
  restored: false,
  ...extra,
});
const SETS = [
  set('ports', [web([{ name: 'port', was: 22, now: 2222 }, { name: 'username', was: 'ubuntu', now: 'deploy' }])]),
  set('password', [{ ...web([{ name: 'secret' }]), kind: 'secrets', recordId: 'secret:web', label: 'web-01' }], {
    by: { userId: 'sora', email: 'sora@acme.dev' },
  }),
  set('notes', [web([{ name: 'notes', was: '', now: '메모' }])], { by: { agent: 'Claude Code' }, restored: true }),
];
const restored = { status: 'restored', restored: [], dependencies: [], skipped: [] };

function renderHistory(props: Partial<ComponentProps<typeof RecordHistory>> = {}) {
  return render(
    <RecordHistory vaultId="team-1" kind="hosts" record={{ id: 'web', label: 'web-01' }} teamUserId="me" readOnly={false} {...props} />,
  );
}

const before = appStore.getState();
beforeEach(() => {
  // 다른 해의 것이면 연도까지 보인다 — 오늘을 정해 두지 않으면 해가 바뀔 때 깨진다.
  vi.useFakeTimers({ now: new Date(2026, 11, 24), toFake: ['Date'] });
  mocks.listRecordChanges.mockResolvedValue(SETS);
  mocks.restoreVaultChange.mockResolvedValue(restored);
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  appStore.setState(before, true);
});

describe('RecordHistory', () => {
  it('누가 언제 어떤 필드를 무엇에서 무엇으로 바꿨는지 보인다', async () => {
    renderHistory();
    const [ports, password, notes] = await screen.findAllByTestId('record-change');
    expect(mocks.listRecordChanges).toHaveBeenCalledWith('team-1', 'hosts', 'web');
    expect(ports).toHaveTextContent(/^나12월 21일 .+복원Port222222Usernameubuntudeploy$/);
    // 비밀번호는 바뀌었다는 것만. 팀에서는 다른 사람의 이름이 보인다.
    expect(password).toHaveTextContent(/^sora12월 21일 .+복원Credential수정됨$/);
    expect(notes).toHaveTextContent(/^Claude Code12월 21일 .+복원됨Notes/);
    expect(within(notes).queryByRole('button', { name: '복원' })).toBeNull();
  });

  it('복원한 줄에는 칩이 붙고, 되살리기만 한 줄에는 복원 단추가 없다', async () => {
    mocks.listRecordChanges.mockResolvedValue([
      set('undo', [web([{ name: 'port', was: 2222, now: 22 }])], { isRestore: true, by: { device: 'office-pc' } }),
      set('revival', [web([])], { isRestore: true, restorable: false, by: { userId: 'sora', email: 'sora@acme.dev' } }),
    ]);
    renderHistory();
    const [undo, revival] = await screen.findAllByTestId('record-change');
    expect(undo).toHaveTextContent(/^나 · office-pc12월 21일 .+복원복원Port222222$/);
    expect(within(undo).getByRole('button', { name: '복원' })).toBeInTheDocument();
    expect(revival).toHaveTextContent(/^sora12월 21일 .+복원Name복원됨$/);
    expect(within(revival).queryByRole('button')).toBeNull();
  });

  it('메모는 바뀐 줄과 그 앞뒤 한 줄만 보인다', async () => {
    const lines = Array.from({ length: 200 }, (_, index) => `${index + 1}번 줄`);
    const text = lines.join('\n');
    mocks.listRecordChanges.mockResolvedValue([
      set('edit', [web([{ name: 'notes', was: text, now: text.replace('100번 줄', '100번 줄, 고침') }, { name: 'port', was: 22, now: 2222 }])]),
    ]);
    renderHistory();
    expect(await screen.findByTestId('record-change')).toHaveTextContent(
      /^나12월 21일 .+복원Notes 99번 줄- 100번 줄\+ 100번 줄, 고침 101번 줄Port222222$/,
    );
  });

  it('이 호스트의 것만 복원하고, 받은 것이 바뀌면 이력을 다시 읽는다', async () => {
    renderHistory();
    const [ports] = await screen.findAllByTestId('record-change');
    fireEvent.click(within(ports).getByRole('button', { name: '복원' }));
    await waitFor(() =>
      expect(mocks.restoreVaultChange).toHaveBeenCalledWith(
        'team-1',
        { set: 'ports', record: { kind: 'hosts', id: 'web' } },
        { overwrite: false },
      ),
    );
    expect(mocks.listRecordChanges).toHaveBeenCalledTimes(1);
    appStore.setState({ hosts: [] });
    await waitFor(() => expect(mocks.listRecordChanges).toHaveBeenCalledTimes(2));
  });

  it('그 뒤에 바뀐 것을 덮게 되면 묻고, 덮겠다고 하면 덮는다', async () => {
    mocks.restoreVaultChange.mockResolvedValueOnce({
      status: 'needs-confirm',
      overwrites: [{ kind: 'hosts', recordId: 'web', label: 'web-01', by: { agent: 'Codex' }, at: '2026-12-22T00:00:00.000Z' }],
    });
    renderHistory();
    fireEvent.click(within((await screen.findAllByTestId('record-change'))[0]).getByRole('button', { name: '복원' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('web-01 호스트 복원')).toBeInTheDocument();
    expect(within(dialog).getByText(/^web-01 — Codex 님이 .+에 다시 변경했습니다$/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '덮어쓰고 복원' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.restoreVaultChange).toHaveBeenLastCalledWith('team-1', expect.anything(), { overwrite: true });
  });

  it('복원하지 못한 까닭을 그 자리에 보인다', async () => {
    mocks.restoreVaultChange.mockResolvedValueOnce({
      ...restored,
      skipped: [{ kind: 'hosts', recordId: 'web', label: 'web-01', reason: 'other-vault' }],
    });
    renderHistory();
    fireEvent.click(within((await screen.findAllByTestId('record-change'))[0]).getByRole('button', { name: '복원' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('건너뛴 것: web-01 — 다른 볼트에 같은 것이 있습니다.');
  });

  it('읽기 전용이면 보기만 하고, 이력이 없으면 그렇다고 말한다', async () => {
    const view = renderHistory({ readOnly: true });
    await screen.findAllByTestId('record-change');
    expect(screen.queryByRole('button', { name: '복원' })).toBeNull();
    view.unmount();
    mocks.listRecordChanges.mockResolvedValue([]);
    renderHistory();
    expect(await screen.findByText('아직 이력이 없습니다. 수정하면 여기에 남습니다.')).toBeInTheDocument();
  });
});
