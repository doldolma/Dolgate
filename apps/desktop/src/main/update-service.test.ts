import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsRepository } from './settings-repository';

const updaterMocks = vi.hoisted(() => {
  const listeners = new Map<string, (payload?: unknown) => void>();
  const autoUpdater = {
    app: { baseCachePath: '' },
    autoDownload: false,
    autoInstallOnAppQuit: true,
    allowPrerelease: true,
    allowDowngrade: true,
    setFeedURL: vi.fn(),
    on: vi.fn((event: string, listener: (payload?: unknown) => void) => {
      listeners.set(event, listener);
    }),
    checkForUpdates: vi.fn().mockResolvedValue(undefined),
    downloadUpdate: vi.fn().mockResolvedValue(undefined),
    quitAndInstall: vi.fn(),
  };
  return { autoUpdater, listeners };
});

const electronMocks = vi.hoisted(() => ({
  app: {
    isPackaged: false,
    getVersion: () => '1.0.0',
    getPath: () => '/tmp/dolgate-test',
  },
}));

vi.mock('electron', () => ({
  app: electronMocks.app,
  BrowserWindow: class BrowserWindow {},
}));

vi.mock('electron-updater', () => ({
  autoUpdater: updaterMocks.autoUpdater,
}));

import { UpdateService } from './update-service';

let caches: string;
beforeEach(() => {
  caches = mkdtempSync(path.join(os.tmpdir(), 'dolgate-update-'));
  updaterMocks.autoUpdater.app.baseCachePath = caches;
});
afterEach(() => {
  rmSync(caches, { recursive: true, force: true });
});

describe('UpdateService automatic downloads', () => {
  beforeEach(() => {
    updaterMocks.listeners.clear();
    updaterMocks.autoUpdater.autoDownload = false;
    updaterMocks.autoUpdater.autoInstallOnAppQuit = true;
    updaterMocks.autoUpdater.allowPrerelease = true;
    updaterMocks.autoUpdater.allowDowngrade = true;
    vi.clearAllMocks();
  });

  it('downloads in the background but waits for explicit restart before installation', () => {
    const settings = {
      get: vi.fn(() => ({ dismissedUpdateVersion: null })),
      update: vi.fn(),
    } as unknown as SettingsRepository;

    const service = new UpdateService(settings);

    expect(updaterMocks.autoUpdater.autoDownload).toBe(true);
    expect(updaterMocks.autoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(updaterMocks.autoUpdater.allowPrerelease).toBe(false);
    expect(updaterMocks.autoUpdater.allowDowngrade).toBe(false);

    updaterMocks.listeners.get('update-available')?.({
      version: '1.1.0',
      releaseName: 'Dolgate 1.1.0',
      releaseNotes: null,
      releaseDate: '2026-07-17T00:00:00.000Z',
    });
    expect(service.getState()).toMatchObject({
      status: 'available',
      release: { version: '1.1.0' },
    });

    updaterMocks.listeners.get('update-downloaded')?.({
      version: '1.1.0',
      releaseName: 'Dolgate 1.1.0',
      releaseNotes: null,
      releaseDate: '2026-07-17T00:00:00.000Z',
    });
    expect(service.getState()).toMatchObject({
      status: 'downloaded',
      release: { version: '1.1.0' },
    });
    expect(updaterMocks.autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });
});

// macOS 는 창을 닫아도 프로세스가 살아 있어 부팅 시 1회 예약한 초기 확인이 다시 돌지
// 않는다(Cmd+Q 로 완전히 종료해야 재실행됨). 창을 다시 열 때의 재확인 경로를 고정한다.
describe('UpdateService.checkIfStale', () => {
  const createService = () => {
    const settings = {
      get: vi.fn(() => ({ dismissedUpdateVersion: null })),
      update: vi.fn(),
    } as unknown as SettingsRepository;
    return new UpdateService(settings);
  };

  beforeEach(() => {
    updaterMocks.listeners.clear();
    vi.clearAllMocks();
    electronMocks.app.isPackaged = true;
  });

  afterEach(() => {
    electronMocks.app.isPackaged = false;
  });

  it('checks when no check has run yet', () => {
    const service = createService();

    service.checkIfStale();

    expect(updaterMocks.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('skips while the last check is still fresh', () => {
    const service = createService();
    updaterMocks.listeners.get('update-not-available')?.();
    vi.clearAllMocks();

    service.checkIfStale();

    expect(updaterMocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('checks again once the last check is older than the cooldown', () => {
    const service = createService();
    updaterMocks.listeners.get('update-not-available')?.();
    vi.clearAllMocks();

    service.checkIfStale(0);

    expect(updaterMocks.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('자료 폴더를 따로 준 앱은 업데이트를 확인하지 않는다', () => {
    vi.stubEnv('DOLSSH_USER_DATA_DIR', caches);
    const service = createService();
    vi.unstubAllEnvs();

    service.checkIfStale();

    expect(updaterMocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('stays disabled when the app is not packaged', () => {
    electronMocks.app.isPackaged = false;
    const service = createService();

    service.checkIfStale();

    expect(updaterMocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });
});

describe('받은 설치 파일 정리', () => {
  const { platform } = process;
  const put = (name: string) => {
    mkdirSync(path.dirname(path.join(caches, name)), { recursive: true });
    writeFileSync(path.join(caches, name), '');
  };
  const has = (name: string) => existsSync(path.join(caches, name));
  /** 이 운영체제에서 켠 앱. 폴더 이름은 켤 때 정해진다. */
  const startOn = async (name: NodeJS.Platform) => {
    Object.defineProperty(process, 'platform', { value: name });
    vi.resetModules();
    const module = await import('./update-service');
    new module.UpdateService({ get: () => ({}) } as unknown as SettingsRepository);
    return module.updaterCacheDirName;
  };

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
  });

  it.each([
    ['win32', 'installer.exe'],
    ['darwin', 'update.zip'],
    ['linux', 'current.blockmap'],
  ] as const)('최신이면 설치를 마친 파일과 옛 이름의 폴더를 지우고, 다음 업데이트와 견줄 것은 남긴다(%s)', async (name, kept) => {
    const own = await startOn(name);
    put(`${own}/${kept}`);
    put(`${own}/pending/Dolgate-1.0.0.exe`);
    put('dolssh-updater/pending/dolssh-0.9.0.exe');
    put('dolgate-updater/pending/Dolgate-0.9.9.exe');
    updaterMocks.listeners.get('update-not-available')?.();
    await vi.waitFor(() => {
      expect(has(`${own}/pending`)).toBe(false);
      expect(has('dolssh-updater')).toBe(false);
      expect(has('dolgate-updater')).toBe(name !== 'win32');
    });
    expect(has(`${own}/${kept}`)).toBe(true);
  });

  it('받아만 두고 아직 설치하지 않은 것은 남긴다', async () => {
    const own = await startOn(platform);
    put(`${own}/pending/Dolgate-1.1.0.exe`);
    updaterMocks.listeners.get('update-available')?.({ version: '1.1.0' });
    updaterMocks.listeners.get('update-downloaded')?.({ version: '1.1.0' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(has(`${own}/pending/Dolgate-1.1.0.exe`)).toBe(true);
  });

  it('윈도우에서는 설치 프로그램이 자기 사본을 두는 폴더를 쓴다', async () => {
    const root = path.resolve(__dirname, '../..');
    const own = await startOn('win32');
    const { name } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string };
    // electron-builder 는 패키지 이름에서 파일 이름에 못 쓰는 글자를 빼고 -updater 를 붙인다.
    expect(own).toBe(`${name.replace('/', '')}-updater`);
    expect(readFileSync(path.join(root, 'build/installer.nsh'), 'utf8')).toContain(`"$LOCALAPPDATA\\${own}"`);
  });
});
