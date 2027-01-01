import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let mockedHomeDirectory = '/Users/tester';
const processPlatformDescriptor = Object.getOwnPropertyDescriptor(
  process,
  'platform',
);

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => (name === 'home' ? mockedHomeDirectory : os.tmpdir()))
  }
}));

import { LocalFileService } from './file-service';

describe('LocalFileService', () => {
  let tempDir: string;
  const service = new LocalFileService();

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dolssh-file-service-'));
  });

  afterEach(async () => {
    if (processPlatformDescriptor) {
      Object.defineProperty(process, 'platform', processPlatformDescriptor);
    }
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('lists entries with folders first and file metadata attached', async () => {
    await fs.mkdir(path.join(tempDir, 'folder'));
    await fs.writeFile(path.join(tempDir, 'zeta.txt'), 'zeta');
    await fs.writeFile(path.join(tempDir, 'alpha.txt'), 'alpha');

    const listing = await service.list(tempDir);

    expect(listing.path).toBe(tempDir);
    expect(listing.entries.map((entry) => entry.name)).toEqual(['folder', 'alpha.txt', 'zeta.txt']);
    expect(listing.entries[0]).toMatchObject({
      name: 'folder',
      isDirectory: true,
      kind: 'folder',
      size: 0
    });
    expect(listing.entries[1]).toMatchObject({
      name: 'alpha.txt',
      isDirectory: false,
      kind: 'file',
      size: 5
    });
    expect(listing.entries[1]?.permissions).toHaveLength(9);
    expect(listing.warnings).toBeUndefined();
  });

  // fs.rename 은 있던 파일을 덮어쓴다. 맥과 윈도우의 디스크는 대소문자를 가리지 않아 'B.TXT' 도 b.txt 를 지웠다.
  it('refuses to rename over another file but allows changing only the case', async () => {
    const write = (name: string, text: string) => fs.writeFile(path.join(tempDir, name), text);
    const read = (name: string) => fs.readFile(path.join(tempDir, name), 'utf8');
    await write('a.txt', 'A');
    await write('b.txt', 'B');
    const ignoresCase = await read('B.TXT').then(() => true, () => false);

    for (const taken of ignoresCase ? ['b.txt', 'B.TXT'] : ['b.txt']) {
      await expect(service.rename(path.join(tempDir, 'a.txt'), taken)).rejects.toThrow('같은 이름의 항목이 이미 있습니다.');
    }
    expect(await read('a.txt')).toBe('A');
    expect(await read('b.txt')).toBe('B');

    await service.rename(path.join(tempDir, 'a.txt'), 'A.txt');
    expect((await fs.readdir(tempDir)).sort()).toEqual(['A.txt', 'b.txt']);
  });

  // Node 는 만들어 버리지만 탐색기로는 열지도 지우지도 못한다.
  it('refuses names that Windows cannot use', async () => {
    const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value });
    await fs.writeFile(path.join(tempDir, 'a.txt'), 'A');

    setPlatform('win32');
    for (const name of ['v1.', 'CON', 'nul.txt', 'a:b', 'what?', '..\\moved.txt', 'docs/a.txt']) {
      await expect(service.mkdir(tempDir, name), name).rejects.toThrow('Windows에서 쓸 수 없는 이름입니다.');
      await expect(service.rename(path.join(tempDir, 'a.txt'), name), name).rejects.toThrow('Windows에서 쓸 수 없는 이름입니다.');
    }
    for (const name of ['v1.2', '.config', 'console', 'com']) {
      await service.mkdir(tempDir, name);
    }
    expect((await fs.readdir(tempDir)).sort()).toEqual(['.config', 'a.txt', 'com', 'console', 'v1.2']);
  });

  it('supports home lookup, mkdir, rename, parent lookup, and delete', async () => {
    mockedHomeDirectory = '/Users/smoke';

    expect(await service.getHomeDirectory()).toBe('/Users/smoke');
    expect(await service.getDownloadsDirectory()).toBe(os.tmpdir());
    expect(await service.getParentPath(path.join(tempDir, 'nested', 'child'))).toBe(path.join(tempDir, 'nested'));

    await service.mkdir(tempDir, 'created');
    await fs.writeFile(path.join(tempDir, 'created', 'before.txt'), 'payload');

    await service.rename(path.join(tempDir, 'created', 'before.txt'), 'after.txt');
    await expect(fs.readFile(path.join(tempDir, 'created', 'after.txt'), 'utf8')).resolves.toBe('payload');

    await service.chmod(path.join(tempDir, 'created', 'after.txt'), 0o640);
    await expect(fs.stat(path.join(tempDir, 'created', 'after.txt'))).resolves.toMatchObject({
      mode: expect.any(Number)
    });
    const stats = await fs.stat(path.join(tempDir, 'created', 'after.txt'));
    if (process.platform === 'win32') {
      expect(stats.mode & 0o222).toBeGreaterThan(0);
    } else {
      expect(stats.mode & 0o777).toBe(0o640);
    }

    // UI 는 한 디렉터리 목록 안에서만 선택하므로 delete 에는 형제 항목들이 넘어온다. 부모와
    // 자식을 같이 넘기면 delete 가 자식을 걸러내므로(병렬 삭제 경합 방지) 파일 unlink 경로가
    // 검증되지 않는다 — 실제 선택 형태 그대로 형제로 지운다.
    await service.mkdir(path.join(tempDir, 'created'), 'sibling');
    await service.delete([
      path.join(tempDir, 'created', 'after.txt'),
      path.join(tempDir, 'created', 'sibling')
    ]);

    await expect(fs.access(path.join(tempDir, 'created', 'after.txt'))).rejects.toThrow();
    await expect(fs.access(path.join(tempDir, 'created', 'sibling'))).rejects.toThrow();

    await service.delete([path.join(tempDir, 'created')]);

    await expect(fs.access(path.join(tempDir, 'created'))).rejects.toThrow();
  });

  it('lists a single posix root on non-Windows platforms', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });

    await expect(service.listRoots()).resolves.toEqual([
      { label: '/', path: '/' },
    ]);
  });

  it('lists accessible drive roots on Windows platforms', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.spyOn(fs, 'access').mockImplementation(async (targetPath: Parameters<typeof fs.access>[0]) => {
      const normalizedPath = String(targetPath);
      if (normalizedPath === 'C:\\' || normalizedPath === 'D:\\') {
        return;
      }
      const error = new Error(`ENOENT: ${normalizedPath}`) as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    });

    await expect(service.listRoots()).resolves.toEqual([
      { label: 'C:', path: 'C:\\' },
      { label: 'D:', path: 'D:\\' },
    ]);
  });
});
