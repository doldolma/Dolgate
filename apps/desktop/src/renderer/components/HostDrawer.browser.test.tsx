import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { HostRecord, SecretMetadataRecord } from '@shared';
import { HostDrawer, type HostDrawerHandle } from './HostDrawer';

const editHost: HostRecord = {
  id: 'host-1',
  kind: 'ssh',
  label: 'App Server',
  hostname: 'app.example.com',
  port: 22,
  username: 'ubuntu',
  authType: 'password',
  privateKeyPath: null,
  secretRef: null,
  groupName: 'Servers',
  tags: ['app'],
  terminalThemeId: null,
  createdAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z'
};

function renderDrawer(options?: {
  mode?: 'create' | 'edit';
  open?: boolean;
  onClose?: () => void;
  host?: HostRecord | null;
  keychainEntries?: SecretMetadataRecord[];
  /** RDP 는 서버가 계정 데이터 수준을 저장할 수 있을 때만 만들 수 있다. 기본은 지원하는 서버. */
  handleRef?: { current: HostDrawerHandle | null };
}) {
  const onClose = options?.onClose ?? vi.fn();
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  const onConnect = vi.fn().mockResolvedValue(undefined);

  return {
    onClose,
    onSubmit,
    onConnect,
    ...render(
      <HostDrawer
        ref={options?.handleRef}
        open={options?.open ?? true}
        mode={options?.mode ?? 'edit'}
        host={options?.host ?? (options?.mode === 'create' ? null : editHost)}
        keychainEntries={options?.keychainEntries ?? []}
        groupOptions={[
          { value: null, label: 'Ungrouped' },
          { value: 'Servers', label: 'Servers' }
        ]}
        onClose={onClose}
        onSubmit={onSubmit}
        onConnect={onConnect}
        onEditExistingSecret={vi.fn()}
      />
    )
  };
}

// SSH·Serial·RDP 각각 따로 있던 입구를 New Host 하나로 합치고, 종류는 폼 맨 위 셀렉터로
// 고른다. 폼 자체는 원래도 한 컴포넌트가 세 종류를 다 그렸으므로, 여기서 보장할 건
// "셀렉터가 실제로 폼 본문을 바꾸는가"와 "적어 둔 라벨이 살아남는가"다.
describe('HostDrawer create-mode host kind selector', () => {
  it('defaults to SSH and swaps the form body when another kind is picked', async () => {
    renderDrawer({ mode: 'create' });

    expect(screen.getByRole('button', { name: 'SSH' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.queryByText('통신 속도(baud)')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Serial' }));

    await waitFor(() => {
      expect(screen.getByText('통신 속도(baud)')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Serial' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: 'SSH' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );

    fireEvent.click(screen.getByRole('button', { name: 'RDP' }));

    await waitFor(() => {
      expect(screen.getByText('도메인')).toBeInTheDocument();
    });
    expect(screen.queryByText('통신 속도(baud)')).not.toBeInTheDocument();
  });

  // 한 번 놓친 실수: 선택된 칸을 --surface-elevated 로 칠했는데 트랙의 --surface-strong 과
  // 사실상 같은 색이라(라이트 255,255,255 vs 250,252,255) 눌러도 아무 표시가 없었다.
  // 선택은 명도가 아니라 강조색 틴트로 구분돼야 한다.
  it('paints the selected segment with the accent selection tint, not a same-tone surface', () => {
    renderDrawer({ mode: 'create' });

    const ssh = screen.getByRole('button', { name: 'SSH' });
    const serial = screen.getByRole('button', { name: 'Serial' });

    expect(ssh.className).toContain('bg-[var(--selection-tint)]');
    expect(ssh.className).toContain('border-[var(--selection-border)]');
    expect(serial.className).not.toContain('bg-[var(--selection-tint)]');

    fireEvent.click(serial);

    expect(screen.getByRole('button', { name: 'Serial' }).className).toContain(
      'bg-[var(--selection-tint)]',
    );
    expect(screen.getByRole('button', { name: 'SSH' }).className).not.toContain(
      'bg-[var(--selection-tint)]',
    );
  });

  it('keeps a label already typed in the header when the kind changes', async () => {
    renderDrawer({ mode: 'create' });

    const labelInput = screen.getByLabelText('Label');
    fireEvent.change(labelInput, { target: { value: 'Lab board' } });

    fireEvent.click(screen.getByRole('button', { name: 'Serial' }));

    await waitFor(() => {
      expect(screen.getByText('통신 속도(baud)')).toBeInTheDocument();
    });
    expect(screen.getByLabelText('Label')).toHaveValue('Lab board');
  });

  it('shows the kind badge for the selected kind', async () => {
    renderDrawer({ mode: 'create' });

    expect(screen.getByText('S')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'RDP' }));

    await waitFor(() => {
      // 저장 뒤 getHostBadgeLabel 이 내는 값과 같아야 뱃지가 바뀌지 않는다.
      expect(screen.getByText('RDP', { selector: 'span' })).toBeInTheDocument();
    });
  });

  it('does not offer the selector in edit mode', () => {
    renderDrawer({ mode: 'edit' });

    expect(screen.queryByRole('button', { name: 'Serial' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'RDP' })).not.toBeInTheDocument();
  });
});

describe('HostDrawer close behavior', () => {
  it('does not close on outside clicks in edit mode (stays open)', () => {
    const { onClose } = renderDrawer({ mode: 'edit' });

    fireEvent.mouseDown(document.body);
    fireEvent.contextMenu(document.body);

    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not close when clicking inside the edit drawer header or form', () => {
    const { onClose } = renderDrawer({ mode: 'edit' });

    fireEvent.mouseDown(screen.getByLabelText('Label'));
    fireEvent.mouseDown(screen.getByLabelText('호스트 이름'));

    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not close from outside clicks in create mode', () => {
    const { onClose } = renderDrawer({ mode: 'create' });

    fireEvent.mouseDown(document.body);

    expect(onClose).not.toHaveBeenCalled();
  });

  it('still closes from the explicit close button', () => {
    const { onClose } = renderDrawer({ mode: 'edit' });

    fireEvent.click(screen.getByRole('button', { name: 'Close host editor' }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders a fixed footer for create mode', () => {
    renderDrawer({ mode: 'create' });

    expect(screen.getByTestId('drawer-scroll-body')).toBeInTheDocument();
    expect(screen.getByTestId('drawer-footer')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create Host' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
  });

  it('renders only the save action in the fixed footer for edit mode', () => {
    renderDrawer({ mode: 'edit' });

    expect(screen.getByRole('button', { name: '저장' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
  });

  it('submits create mode from the footer action', async () => {
    const { onSubmit } = renderDrawer({ mode: 'create' });

    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'New host' } });
    fireEvent.change(screen.getByLabelText('호스트 이름'), { target: { value: 'new.example.com' } });
    fireEvent.change(screen.getByLabelText('사용자 이름'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Host' }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'ssh',
        label: 'New host',
        hostname: 'new.example.com',
        username: '',
      }),
      // 아무것도 입력하지 않았으니 자격증명 인자가 아예 없다. 예전에는 값이 전부 undefined 인
      // 껍데기를 보냈다 — 생성이 저장과 같은 함수를 쓰게 되면서 저장 쪽 규칙(빈 자격증명은
      // 만들지 않는다)을 따른다.
      undefined,
    );
  });

  it('saves from the footer action without connecting', async () => {
    const { onSubmit, onConnect } = renderDrawer({ mode: 'edit' });

    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Prod SSH' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ label: 'Prod SSH' });
    expect(onConnect).not.toHaveBeenCalled();
  });

  it('shows save status text in the footer after an explicit save', async () => {
    const { onSubmit } = renderDrawer({ mode: 'edit' });

    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Prod API' } });
    fireEvent.click(screen.getByRole('button', { name: '저장' }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(within(screen.getByTestId('drawer-footer')).getByText('저장됨')).toBeInTheDocument(),
    );
  });
});

describe('HostDrawer 저장 실패', () => {
  // 글이 뜨자마자 지워지거나(편집) 아예 뜨지 않아서(만들기) 저장된 줄 알았다.
  it.each([
    ['edit', '저장'],
    ['create', 'Create Host'],
  ] as const)('%s: 저장하지 못하면 알리고, 고칠 때까지 남긴다', async (mode, save) => {
    const { onSubmit, onClose } = renderDrawer({ mode });
    onSubmit.mockRejectedValue(new Error('EACCES'));
    fireEvent.change(screen.getByLabelText('호스트 이름'), { target: { value: 'moved.example.com' } });
    fireEvent.change(screen.getByLabelText('사용자 이름'), { target: { value: 'ubuntu' } });
    fireEvent.click(screen.getByRole('button', { name: save }));

    expect(await screen.findByRole('alert')).toHaveTextContent('변경 사항을 저장하지 못했습니다');
    await waitFor(() => expect(screen.getByRole('button', { name: save })).toBeEnabled());
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('호스트 이름'), { target: { value: 'again.example.com' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('HostDrawer 종류', () => {
  it('네 종류 모두 고를 수 있다', () => {
    renderDrawer({ mode: 'create' });

    for (const label of ['SSH', 'Serial', 'RDP', 'VNC']) {
      expect(screen.getByRole('button', { name: label })).toBeEnabled();
    }
  });
});

// 편집 중에 다른 호스트를 고르면 상위가 이 값을 보고 "저장 안 된 변경" 을 물어볼지 정한다.
// 열자마자 dirty 로 보이면 아무것도 건드리지 않았는데 매번 확인 창이 뜬다.
describe('HostDrawer 편집 상태 보고', () => {
  it('열린 직후에는 저장할 변경이 없다고 답한다', async () => {
    const handleRef = { current: null as HostDrawerHandle | null };
    renderDrawer({ handleRef });

    await waitFor(() => expect(handleRef.current).not.toBeNull());
    await waitFor(() => expect(handleRef.current?.isDirty()).toBe(false));
  });

  it('값을 바꾸면 변경이 있다고 답한다', async () => {
    const handleRef = { current: null as HostDrawerHandle | null };
    renderDrawer({ handleRef });

    await waitFor(() => expect(handleRef.current?.isDirty()).toBe(false));
    fireEvent.change(screen.getByLabelText('호스트 이름'), {
      target: { value: 'moved.example.com' },
    });

    expect(handleRef.current?.isDirty()).toBe(true);
  });
});

// New Host 를 눌러 두고 다른 데를 클릭할 때마다 확인 창이 뜨면, 그 창은 곧 아무도 읽지 않는
// 창이 된다. 손대지 않은 새 폼은 버릴 것이 없다.
describe('HostDrawer 생성 모드의 변경 판정', () => {
  it('아무것도 입력하지 않은 새 호스트 폼은 버릴 것이 없다고 답한다', async () => {
    const handleRef = { current: null as HostDrawerHandle | null };
    renderDrawer({ mode: 'create', handleRef });

    await waitFor(() => expect(handleRef.current).not.toBeNull());
    await waitFor(() => expect(handleRef.current?.isDirty()).toBe(false));
  });

  it('한 글자라도 입력하면 버릴 것이 있다고 답한다', async () => {
    const handleRef = { current: null as HostDrawerHandle | null };
    renderDrawer({ mode: 'create', handleRef });

    await waitFor(() => expect(handleRef.current?.isDirty()).toBe(false));
    fireEvent.change(screen.getByLabelText('호스트 이름'), {
      target: { value: 'new.example.com' },
    });

    expect(handleRef.current?.isDirty()).toBe(true);
  });
});
