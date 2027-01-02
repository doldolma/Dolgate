import { mkdir, mkdtemp, readdir, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TermiusImportSelectionInput } from '@shared';
import {
  buildTermiusEntityKey,
  buildTermiusGroupAncestorPaths,
  buildTermiusHostPreviews,
  buildTermiusSharedSecretKey,
  collectSelectedTermiusGroupPaths,
  collectSelectedTermiusHosts,
  deriveElectronExecutableCandidate,
  resolveTermiusCredential,
  TermiusImportService,
  type TermiusExportBundle,
  type TermiusExportGroup,
  type TermiusExportHost,
  type TermiusSnapshot
} from './termius-import-service';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('node:child_process', async (importActual) => ({ ...(await importActual<typeof import('node:child_process')>()), spawn }));

const groups: TermiusExportGroup[] = [
  {
    id: 1,
    localId: 1,
    name: 'Team',
    path: 'Team'
  },
  {
    id: 2,
    localId: 2,
    name: 'Prod',
    path: 'Team/Prod'
  }
];

const hosts: TermiusExportHost[] = [
  {
    id: 11,
    localId: 11,
    name: 'App',
    address: 'app.example.com',
    groupPath: 'Team/Prod',
    sshConfig: {
      port: 22
    },
    identity: {
      localId: 100,
      username: 'ubuntu',
      password: 'secret'
    }
  },
  {
    id: 12,
    localId: 12,
    name: 'Worker',
    address: 'worker.example.com',
    groupPath: 'Team',
    sshConfig: {
      port: 2200
    },
    identity: {
      localId: 101,
      username: 'deploy',
      sshKey: {
        localId: 555,
        name: 'worker-key',
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
        passphrase: 'passphrase'
      }
    }
  }
];

function createSnapshot(): TermiusSnapshot {
  const bundle: TermiusExportBundle = {
    groups,
    hosts
  };

  return {
    bundle,
    hostsByKey: new Map(
      hosts.map((host) => [buildTermiusEntityKey(host.id, host.localId, `${host.name ?? ''}|${host.address ?? ''}|${host.groupPath ?? ''}`), host])
    )
  };
}

describe('Termius import helpers', () => {
  it('builds ancestor group paths in depth order', () => {
    expect(buildTermiusGroupAncestorPaths(' Team/Prod /Api ')).toEqual(['Team', 'Team/Prod', 'Team/Prod/Api']);
    expect(buildTermiusGroupAncestorPaths(null)).toEqual([]);
  });

  it('collects selected hosts from explicit host checks and selected group subtree', () => {
    const snapshot = createSnapshot();
    const input: TermiusImportSelectionInput = {
      snapshotId: 'snapshot-1',
      selectedGroupPaths: ['Team'],
      selectedHostKeys: []
    };

    expect(collectSelectedTermiusHosts(snapshot, input).map((host) => host.name)).toEqual(['App', 'Worker']);
  });

  it('includes ancestor groups for selected hosts when building import group paths', () => {
    const snapshot = createSnapshot();
    const input: TermiusImportSelectionInput = {
      snapshotId: 'snapshot-1',
      selectedGroupPaths: [],
      selectedHostKeys: [buildTermiusEntityKey(11, 11, 'App|app.example.com|Team/Prod')]
    };

    expect(collectSelectedTermiusGroupPaths(snapshot, input)).toEqual(['Team', 'Team/Prod']);
  });

  it('reuses identity ids for shared secret keys and falls back to descriptive labels', () => {
    expect(buildTermiusSharedSecretKey(hosts[0])).toBe('identity:local:100');
    expect(buildTermiusSharedSecretKey({
      name: 'Legacy',
      address: 'legacy.example.com',
      identity: {
        name: 'Ops',
        username: 'root',
        sshKey: {
          name: 'legacy-key'
        }
      }
    })).toBe('identity-fallback:Ops|root|legacy-key|Legacy|legacy.example.com');
  });

  it('gives each preview host the secret its import would make — one per shared identity', () => {
    const key = { localId: 300, username: 'deploy', sshKey: { privateKeyPem: '-----BEGIN PRIVATE KEY-----\nk\n-----END PRIVATE KEY-----' } };
    const previews = buildTermiusHostPreviews([
      { id: 1, localId: 1, name: 'web-1', address: 'web-1.example.com', sshConfig: { port: 22 }, identity: key },
      { id: 2, localId: 2, name: 'web-2', address: 'web-2.example.com', sshConfig: { port: 22 }, identity: key },
      { id: 3, localId: 3, name: 'own', address: 'own.example.com', sshConfig: { port: 22 }, identity: { username: 'root', password: 'pw' } },
      // 비밀값이 없는 호스트, 주소가 없어 빠질 호스트는 만들 비밀값이 없다.
      { id: 4, localId: 4, name: 'bare', address: 'bare.example.com', sshConfig: { port: 22 }, identity: { username: 'root' } },
      { id: 5, localId: 5, name: 'nowhere', address: null, sshConfig: { port: 22 }, identity: key }
    ]);
    const secretKeyOf = (name: string) => previews.find((preview) => preview.name === name)?.secretKey;

    expect(secretKeyOf('web-1')).toBe('identity:local:300');
    expect(secretKeyOf('web-2')).toBe('identity:local:300');
    expect(secretKeyOf('own')).toMatch(/^identity-fallback:|^host:/);
    expect(secretKeyOf('own')).not.toBe(secretKeyOf('web-1'));
    expect(secretKeyOf('bare')).toBeNull();
    expect(secretKeyOf('nowhere')).toBeNull();
  });

  it('prefers private keys over passwords and keeps passphrases only for key auth', () => {
    expect(resolveTermiusCredential(hosts[0])).toMatchObject({
      authType: 'password',
      hasCredential: true,
      secrets: {
        password: 'secret'
      }
    });

    expect(resolveTermiusCredential(hosts[1])).toMatchObject({
      authType: 'privateKey',
      hasCredential: true,
      secrets: {
        privateKeyPem: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
        passphrase: 'passphrase'
      }
    });
  });

  it('derives real Electron executables from npm wrapper paths for packaged builds', () => {
    const baseDir = path.resolve(path.sep, 'tmp', 'termius-exporter', 'node_modules', 'electron');

    expect(deriveElectronExecutableCandidate(path.join(baseDir, '..', '.bin', 'electron'), 'darwin')).toBe(
      path.join(baseDir, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
    );
    expect(deriveElectronExecutableCandidate(path.join(baseDir, 'cli.js'), 'win32')).toBe(path.join(baseDir, 'dist', 'electron.exe'));
  });
});

describe('Termius 자료를 읽느라 만든 임시 폴더', () => {
  // 도우미 노릇을 하는 프로그램. 사본을 결과 파일 옆에 두고 끝난다. 그 폴더는 다른 프로세스가 잠깐 더 잡고 있어, 윈도우에서는 그동안
  // 지울 수 없다 — 브라우저 엔진의 프로세스들이 그렇다.
  const helper = `
    const fs = require('node:fs'), path = require('node:path'), { spawn } = require('node:child_process');
    const out = process.argv[1], copy = path.join(path.dirname(out), 'profile');
    fs.mkdirSync(path.join(copy, 'IndexedDB'), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ groups: [], hosts: [{ id: 1, name: 'web', address: 'web.example.com' }] }));
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { cwd: copy, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  `;
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let temp: string;

  beforeEach(async () => {
    temp = await mkdtemp(path.join(os.tmpdir(), 'dolgate-termius-test-'));
    ['TEMP', 'TMP', 'TMPDIR'].forEach((name) => vi.stubEnv(name, temp));
    if (process.platform === 'linux') {
      // 리눅스에는 Termius 가져오기가 없지만, 폴더를 지우는 것은 맥과 같다.
      Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' });
    }
    const real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    spawn.mockImplementation((_command: string, args: string[], options: object) =>
      real.spawn(process.execPath, ['-e', helper, args[args.indexOf('--out') + 1]], options)
    );
  });

  afterEach(async () => {
    Object.defineProperty(process, 'platform', realPlatform);
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('도우미가 끝나면 사본까지 지운다. 파일이 잠깐 더 잡혀 있어도 그렇다', async () => {
    expect(await new TermiusImportService().probeLocal()).toMatchObject({ status: 'ready', hosts: [{ name: 'web' }] });
    expect(await readdir(temp)).toEqual([]);
  });

  it('전에 남은 것도 지운다. 지금 쓰고 있을 수 있는 것과 다른 프로그램의 것은 둔다', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    for (const [name, time] of [
      ['dolssh-termius-profile-8444-20261225-210702', twoHoursAgo],
      ['dolssh-termius-export-old', twoHoursAgo],
      ['dolssh-termius-export-now', new Date()],
      ['another-program', twoHoursAgo]
    ] as const) {
      await mkdir(path.join(temp, name, 'IndexedDB'), { recursive: true });
      await utimes(path.join(temp, name), time, time);
    }
    await new TermiusImportService().probeLocal();
    await vi.waitFor(async () => expect((await readdir(temp)).sort()).toEqual(['another-program', 'dolssh-termius-export-now']));
  });
});
