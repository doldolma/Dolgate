/**
 * AWS 호스트의 파일은 Dolgate 서버를 거쳐 조각으로 오간다. 옮긴 결과가 원본과 같은지, 취소하면 무엇이 남는지를 본다. 서버와 기기의
 * 파일은 메모리에 있는 가짜다.
 */
import { Buffer } from 'buffer';
import type { FileEntry } from '@dolssh/shared-core';
import {
  startChunkedTransfer,
  type ChunkedFiles,
} from '../src/lib/aws-sftp-transfer';
import {
  SftpTransferCancelledError,
  type SftpTransferRequest,
} from '../src/lib/sftp-transfer';

const mockLocal = new Map<string, Buffer>();
const mockLocalFolders = new Set<string>();

const mockDevice = {
  createLocalFolder: async (path: string) => {
    mockLocalFolders.add(path);
  },
  writeLocalChunk: async (path: string, offset: number, base64: string) => {
    const before = mockLocal.get(path) ?? Buffer.alloc(0);
    if (before.length !== offset) {
      throw new Error(`${path}: ${offset} 이 아니라 ${before.length} 에 이어야 한다`);
    }
    mockLocal.set(path, Buffer.concat([before, Buffer.from(base64, 'base64')]));
  },
  readLocalChunk: async (path: string, offset: number, length: number) => {
    const chunk = Buffer.from(
      mockLocal.get(path)!.subarray(offset, offset + length),
    );
    return { base64: chunk.toString('base64'), bytesRead: chunk.length };
  },
};
jest.mock('../src/lib/mobile-file-transfer', () => ({
  createLocalFolder: (path: string) => mockDevice.createLocalFolder(path),
  writeLocalChunk: (path: string, offset: number, base64: string) =>
    mockDevice.writeLocalChunk(path, offset, base64),
  readLocalChunk: (path: string, offset: number, length: number) =>
    mockDevice.readLocalChunk(path, offset, length),
}));

const CHUNK = 256 * 1024;

/** 폴더는 null 이다. */
function server(files: Record<string, Buffer | null>) {
  const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
  const remote: ChunkedFiles = {
    listDirectory: async path => ({
      path,
      entries: Object.keys(files)
        .filter(name => parentOf(name) === path)
        .map(
          (name): FileEntry => ({
            name: name.slice(name.lastIndexOf('/') + 1),
            path: name,
            isDirectory: files[name] === null,
            size: files[name]?.length ?? 0,
            mtime: '',
            kind: files[name] === null ? 'folder' : 'file',
          }),
        ),
    }),
    readFileChunk: async (path, offset, length) => {
      const content = files[path]!;
      const chunk = content.subarray(offset, offset + length);
      return {
        bytes: new Uint8Array(chunk).buffer,
        bytesRead: chunk.length,
        eof: offset + length > content.length,
      };
    },
    writeFileChunk: async (path, offset, data) => {
      const before = offset === 0 ? Buffer.alloc(0) : files[path]!;
      files[path] = Buffer.concat([before.subarray(0, offset), Buffer.from(data)]);
    },
    mkdir: async path => {
      files[path] = null;
    },
    delete: async path => {
      if (Object.keys(files).some(name => name.startsWith(`${path}/`))) {
        throw new Error(`${path} is not empty`);
      }
      delete files[path];
    },
  };
  return { files, remote };
}

function start(remote: ChunkedFiles, request: SftpTransferRequest) {
  const progress: number[] = [];
  const transfer = startChunkedTransfer(remote, request, {
    onProgress: bytes => progress.push(bytes),
    onPartialFile: () => undefined,
  });
  return { ...transfer, progress };
}

const contents: [string, Buffer][] = [
  ['empty', Buffer.alloc(0)],
  ['small', Buffer.from('내용')],
  ['exactly two chunks', Buffer.alloc(CHUNK * 2, 'ab')],
  ['a bit over', Buffer.alloc(CHUNK * 2 + 3, 'xyz')],
];

beforeEach(() => {
  mockLocal.clear();
  mockLocalFolders.clear();
});

describe.each(contents)('a file that is %s', (_name, content) => {
  it('arrives as it was, over a longer file of the same name', async () => {
    const { files, remote } = server({
      '/home/a': Buffer.alloc(CHUNK * 3, 'old'),
    });
    mockLocal.set('/tmp/up', content);
    const { done, progress } = start(remote, {
      kind: 'upload',
      localPath: '/tmp/up',
      remotePath: '/home/a',
    });
    expect(await done).toBe(content.length);
    expect(files['/home/a']!.equals(content)).toBe(true);
    expect(progress[progress.length - 1]).toBe(content.length);

    await start(remote, {
      kind: 'copy',
      sourcePath: '/home/a',
      targetPath: '/home/a copy',
      isDirectory: false,
    }).done;
    expect(files['/home/a copy']!.equals(content)).toBe(true);

    await start(remote, {
      kind: 'download',
      remotePath: '/home/a copy',
      localPath: '/tmp/down',
      isDirectory: false,
    }).done;
    expect(mockLocal.get('/tmp/down')!.equals(content)).toBe(true);
  });
});

const project = () => ({
  '/home/src': null,
  '/home/src/main.go': Buffer.from('package main'),
  '/home/src/deep': null,
  '/home/src/deep/.gitkeep': Buffer.alloc(0),
  '/home/src/빈 폴더': null,
});

it('keeps the shape of a folder', async () => {
  const { files, remote } = server(project());
  await start(remote, {
    kind: 'copy',
    sourcePath: '/home/src',
    targetPath: '/home/src copy',
    isDirectory: true,
  }).done;
  for (const [path, content] of Object.entries(project())) {
    expect(files[path.replace('/home/src', '/home/src copy')]).toEqual(content);
  }

  await start(remote, {
    kind: 'download',
    remotePath: '/home/src',
    localPath: '/tmp/src',
    isDirectory: true,
  }).done;
  expect([...mockLocalFolders].sort()).toEqual([
    '/tmp/src',
    '/tmp/src/deep',
    '/tmp/src/빈 폴더',
  ]);
  expect([...mockLocal.keys()].sort()).toEqual([
    '/tmp/src/deep/.gitkeep',
    '/tmp/src/main.go',
  ]);
});

it('does not copy a folder into itself', async () => {
  const { files, remote } = server(project());
  const { done, cleaned } = start(remote, {
    kind: 'copy',
    sourcePath: '/home/src',
    targetPath: '/home/src/src',
    isDirectory: true,
  });
  await expect(done).rejects.toThrow('폴더를 자기 자신 안에 복사할 수 없습니다.');
  expect(await cleaned).toBe(false);
  expect(Object.keys(files)).toEqual(Object.keys(project()));
});

describe('cancelling', () => {
  // 서버가 멈춰 답이 없을 때가 취소가 가장 필요한 때다. 먼저 지우면 늦게 닿은 쓰기가 파일을 다시 만든다.
  it('stops at once even though the server never answers, and cleans up once the write on its way has ended', async () => {
    const { files, remote } = server({});
    let answer = () => {};
    const write = remote.writeFileChunk;
    remote.writeFileChunk = async (path, offset, data) => {
      if (offset > 0) {
        await new Promise<void>(resolve => {
          answer = resolve;
        });
      }
      await write(path, offset, data);
    };
    const deleted = jest.fn(remote.delete);
    remote.delete = deleted;
    mockLocal.set('/tmp/up', Buffer.alloc(CHUNK * 4, 1));
    const { done, cancel, cleaned } = start(remote, {
      kind: 'upload',
      localPath: '/tmp/up',
      remotePath: '/home/new.bin',
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    cancel();
    await expect(done).rejects.toBeInstanceOf(SftpTransferCancelledError);
    expect(deleted).not.toHaveBeenCalled();

    answer();
    expect(await cleaned).toBe(true);
    expect(files).toEqual({});
  });

  it('leaves a file that was there before', async () => {
    const { files, remote } = server({ '/home/mine': Buffer.from('mine') });
    remote.writeFileChunk = () => new Promise<void>(() => undefined);
    mockLocal.set('/tmp/up', Buffer.from('new'));
    const { done, cancel, cleaned } = start(remote, {
      kind: 'upload',
      localPath: '/tmp/up',
      remotePath: '/home/mine',
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    cancel();
    await expect(done).rejects.toBeInstanceOf(SftpTransferCancelledError);
    expect(await cleaned).toBe(false);
    expect(files['/home/mine']!.toString()).toBe('mine');
  });

  it('removes the folder it was copying into', async () => {
    const { files, remote } = server(project());
    const read = remote.readFileChunk;
    let reads = 0;
    remote.readFileChunk = (path, offset, length) => {
      reads += 1;
      return reads > 1
        ? new Promise<never>(() => undefined)
        : read(path, offset, length);
    };
    const { done, cancel, cleaned } = start(remote, {
      kind: 'copy',
      sourcePath: '/home/src',
      targetPath: '/home/src copy',
      isDirectory: true,
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(Object.keys(files)).toContain('/home/src copy/main.go');
    cancel();
    await expect(done).rejects.toBeInstanceOf(SftpTransferCancelledError);
    expect(await cleaned).toBe(true);
    expect(Object.keys(files)).toEqual(Object.keys(project()));
  });
});
