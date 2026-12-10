import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopApi, TermiusImportHostPreview, TermiusProbeResult } from '@shared';
import { TermiusImportDialog } from './TermiusImportDialog';

function previewHost(key: string, secretKey: string | null): TermiusImportHostPreview {
  return {
    key,
    name: key,
    address: `${key}.internal`,
    groupPath: 'team',
    port: 22,
    username: 'deploy',
    hasPassword: false,
    hasPrivateKey: secretKey !== null,
    identityName: secretKey ? 'deploy-key' : null,
    secretKey
  };
}

// web-1·web-2 는 같은 Termius ID 의 키를 쓰고, misc 는 가져올 비밀값이 없다.
const probe: TermiusProbeResult = {
  status: 'ready',
  snapshotId: 'termius-1',
  message: null,
  meta: null,
  groups: [{ path: 'team', name: 'team', parentPath: null, hostCount: 3 }],
  hosts: [previewHost('web-1', 'identity:deploy'), previewHost('web-2', 'identity:deploy'), previewHost('misc', null)]
};

function installMockApi() {
  const api = {
    termius: {
      probeLocal: vi.fn().mockResolvedValue(probe),
      importSelection: vi.fn().mockResolvedValue({
        createdGroupCount: 1,
        createdHostCount: 3,
        createdSecretCount: 1,
        skippedHostCount: 0,
        warnings: []
      }),
      discardSnapshot: vi.fn().mockResolvedValue(undefined)
    }
  };
  Object.defineProperty(window, 'dolssh', { configurable: true, value: api as unknown as DesktopApi });
  return api;
}

// 가져오기는 개인으로만 한다(팀에는 가져온 뒤 공유) — 2026-11-25 사용자 결정. Vault 칸도, 팀으로 보낼 때의 공유 스위치도 없다.
describe('Termius import dialog — 개인으로만', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('has no Vault field or sharing switch, and sends nothing about vaults', async () => {
    const api = installMockApi();
    const onClose = vi.fn();
    render(<TermiusImportDialog open onClose={onClose} onImported={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Select all visible' }));

    expect(screen.queryByRole('button', { name: 'Vault' })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.termius.importSelection).toHaveBeenCalledWith({
      snapshotId: 'termius-1',
      selectedGroupPaths: ['team'],
      selectedHostKeys: ['web-1', 'web-2', 'misc']
    });
  });
});
