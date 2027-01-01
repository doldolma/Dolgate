import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { editorStore } from '../store/editorStore';
import { RemoteFileEditorModal } from './RemoteFileEditorModal';

vi.mock('./CodeMirrorEditor', () => ({ default: () => <textarea aria-label="Editor" /> }));

const initial = editorStore.getState();

function openSudo(saveEditor = vi.fn()) {
  editorStore.setState({
    target: { endpointId: 'ep', remotePath: '/etc/app.conf', fileName: 'app.conf' },
    session: {
      endpointId: 'ep',
      remotePath: '/etc/app.conf',
      fileName: 'app.conf',
      content: 'a',
      originalContent: 'a',
      mode: 0o644,
      size: 1,
      mtime: '2026-01-01T00:00:00Z',
      isDirty: false,
    },
    sudoRequired: true,
    saveEditor,
  });
  render(<RemoteFileEditorModal />);
  return saveEditor;
}

describe('RemoteFileEditorModal', () => {
  afterEach(() => editorStore.setState(initial, true));

  // 암호가 틀려도 아무 말이 없어, 저장됐는지조차 알 수 없었다.
  it('says that the sudo password was wrong, and keeps asking for it', () => {
    openSudo();
    editorStore.setState({ error: 'Sorry, try again.\nsudo: 1 incorrect password attempt' });
    return waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('sudo 비밀번호가 맞지 않습니다.');
      expect(screen.getByPlaceholderText('sudo 비밀번호')).toBeInTheDocument();
    });
  });

  it('shows any other sudo failure as the server wrote it, and forgets it when the prompt is closed', async () => {
    openSudo();
    editorStore.setState({ error: 'ops is not in the sudoers file.' });
    expect(await screen.findByRole('alert')).toHaveTextContent('ops is not in the sudoers file.');

    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    expect(screen.queryByText('ops is not in the sudoers file.')).toBeNull();
  });

  it('closes with Esc, but not while the text is being edited', async () => {
    openSudo();
    fireEvent.keyDown(await screen.findByLabelText('Editor'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByPlaceholderText('sudo 비밀번호'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
