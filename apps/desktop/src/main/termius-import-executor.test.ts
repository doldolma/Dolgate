import { describe, expect, it, vi } from 'vitest';
import type { TermiusImportSelectionInput } from '@shared';
import type { TermiusExportBundle, TermiusExportHost, TermiusSnapshot } from './termius-import-service';
import { buildTermiusEntityKey } from './termius-import-service';
import { importTermiusSelection } from './termius-import-executor';
import { personalImportTarget } from './ipc/import-target';
import { vaultsWith } from './vaults.test-support';

function createSnapshot(hosts: TermiusExportHost[]): TermiusSnapshot {
  const bundle: TermiusExportBundle = {
    meta: {
      termiusDataDir: '/tmp/Termius',
    },
    groups: [],
    hosts,
  };

  return {
    bundle,
    hostsByKey: new Map(
      hosts.map((host) => [
        buildTermiusEntityKey(host.id, host.localId, `${host.name ?? ''}|${host.address ?? ''}|${host.groupPath ?? ''}`),
        host,
      ]),
    ),
  };
}

describe('importTermiusSelection', () => {
  it('imports identical SSH hosts even when one already exists locally', async () => {
    const vaults = vaultsWith();
    const { hosts } = vaults.personal;

    hosts.create('existing-host', {
      kind: 'ssh',
      label: 'Existing',
      groupName: null,
      tags: [],
      terminalThemeId: null,
      hostname: 'nas.example.com',
      port: 22,
      username: 'ubuntu',
      authType: 'password',
      privateKeyPath: null,
    });

    const snapshot = createSnapshot([
      {
        id: 11,
        localId: 11,
        name: 'Imported NAS',
        address: 'nas.example.com',
        sshConfig: {
          port: 22,
        },
        identity: {
          localId: 100,
          username: 'ubuntu',
          password: 'secret',
        },
      },
    ]);
    const input: TermiusImportSelectionInput = {
      snapshotId: 'snapshot-1',
      selectedGroupPaths: [],
      selectedHostKeys: [buildTermiusEntityKey(11, 11, 'Imported NAS|nas.example.com|')],
    };

    const result = await importTermiusSelection(snapshot, input, {
      target: personalImportTarget({ vaults, persistImportedSecret: async () => null }),
      activityLogs: { append: vi.fn() } as never,
    });

    const importedHosts = hosts
      .list()
      .filter(
        (host) =>
          host.kind === 'ssh' &&
          host.hostname === 'nas.example.com' &&
          host.port === 22 &&
          host.username === 'ubuntu',
      );

    expect(result.createdHostCount).toBe(1);
    expect(result.skippedHostCount).toBe(0);
    expect(result.warnings.some((warning) => warning.code === 'duplicate-host')).toBe(false);
    expect(importedHosts).toHaveLength(2);
  });
});
