import { Buffer } from 'buffer';
import type { DirectoryListing, FileEntry } from '@dolssh/shared-core';
import { t } from '../i18n';
import {
  createLocalFolder,
  readLocalChunk,
  writeLocalChunk,
} from './mobile-file-transfer';
import {
  deleteRemoteEntryRecursive,
  joinRemotePath,
  parentRemotePath,
  remoteBasename,
} from './remote-files';
import {
  SftpTransferCancelledError,
  type SftpTransfer,
  type SftpTransferListener,
  type SftpTransferRequest,
} from './sftp-transfer';

const CHUNK_BYTES = 256 * 1024;

/** 파일을 조각으로만 주고받을 수 있는 서버. */
export interface ChunkedFiles {
  listDirectory: (path: string) => Promise<DirectoryListing>;
  readFileChunk: (
    path: string,
    offset: number,
    length: number,
  ) => Promise<{ bytes: ArrayBuffer; bytesRead: number; eof: boolean }>;
  /** 처음(offset 0) 조각이 파일을 만들고, 있던 파일이면 비운다. */
  writeFileChunk: (
    path: string,
    offset: number,
    data: ArrayBuffer,
  ) => Promise<void>;
  mkdir: (path: string) => Promise<void>;
  delete: (path: string) => Promise<void>;
}

/**
 * AWS 호스트의 전송. 이 호스트의 파일은 Dolgate 서버를 거쳐 조각으로만 오가서 엔진을 쓸 수 없다. 앱이 조각을 나르는 길은 여기 하나뿐이다.
 */
export function startChunkedTransfer(
  server: ChunkedFiles,
  request: SftpTransferRequest,
  listener: SftpTransferListener,
): SftpTransfer {
  const { files, cancel, settled } = cancellable(server);
  // 올리던 이름이 전부터 있었는지. 있었으면 취소해도 지우지 않는다 — 우리가 만든 파일이 아니다.
  let createdOnServer: Pick<FileEntry, 'path' | 'isDirectory'> | null = null;

  const run = async (): Promise<number> => {
    switch (request.kind) {
      case 'upload': {
        const folder = await files.listDirectory(
          parentRemotePath(request.remotePath),
        );
        const name = remoteBasename(request.remotePath);
        if (!folder.entries.some(entry => entry.name === name)) {
          createdOnServer = { path: request.remotePath, isDirectory: false };
        }
        return upload(files, request.localPath, request.remotePath, listener);
      }
      case 'download':
        return download(
          files,
          { path: request.remotePath, isDirectory: request.isDirectory },
          request.localPath,
          listener.onProgress,
        );
      case 'copy':
        if (request.targetPath.startsWith(`${request.sourcePath}/`)) {
          throw new Error(t('store.copyIntoItself'));
        }
        createdOnServer = {
          path: request.targetPath,
          isDirectory: request.isDirectory,
        };
        return copy(
          files,
          { path: request.sourcePath, isDirectory: request.isDirectory },
          request.targetPath,
          listener.onProgress,
        );
    }
  };

  const done = run();
  return {
    done,
    cancel,
    cleaned: done.then(
      () => false,
      async error => {
        if (
          !(error instanceof SftpTransferCancelledError) ||
          !createdOnServer
        ) {
          return false;
        }
        // 가던 쓰기가 끝나기 전에 지우면 늦게 닿은 쓰기가 파일을 다시 만든다.
        await settled();
        return deleteRemoteEntryRecursive(server, createdOnServer).then(
          () => true,
          () => false,
        );
      },
    ),
  };
}

/**
 * 취소하면 서버의 답을 기다리지 않고 바로 빠져나오는 연결. 취소가 가장 필요한 때가 서버가 멈춰 답이 없을 때다.
 */
function cancellable(server: ChunkedFiles): {
  files: ChunkedFiles;
  cancel: () => void;
  /** 서버로 보내던 쓰기가 끝나면 풀린다. */
  settled: () => Promise<void>;
} {
  let cancelled = false;
  let interrupt = () => {};
  // 전송은 한 번에 하나씩 묻는다. 그 물음 하나만 붙들어 둔다 — 전송 내내 사는 약속 하나와 겨루게 하면(Promise.race) 받은
  // 조각이 끝날 때까지 모두 메모리에 남는다.
  const orCancelled = <T>(ask: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      interrupt = () => reject(new SftpTransferCancelledError());
      if (cancelled) {
        interrupt();
        return;
      }
      ask().then(resolve, reject);
    });
  let writing: Promise<void> = Promise.resolve();
  const write = (send: () => Promise<void>) =>
    orCancelled(() => {
      const sent = send();
      writing = sent.catch(() => undefined);
      return sent;
    });
  return {
    cancel: () => {
      cancelled = true;
      interrupt();
    },
    settled: () => writing,
    files: {
      listDirectory: path => orCancelled(() => server.listDirectory(path)),
      readFileChunk: (path, offset, length) =>
        orCancelled(() => server.readFileChunk(path, offset, length)),
      writeFileChunk: (path, offset, data) =>
        write(() => server.writeFileChunk(path, offset, data)),
      mkdir: path => write(() => server.mkdir(path)),
      delete: path => write(() => server.delete(path)),
    },
  };
}

/** 조각을 끝까지 나른다. 빈 파일도 한 번은 쓴다 — 첫 쓰기가 파일을 만들고, 있던 파일이면 비운다. */
async function pump(
  read: (offset: number) => Promise<{ bytes: Buffer; last: boolean }>,
  write: (offset: number, bytes: Buffer) => Promise<void>,
  onProgress: (bytesTransferred: number) => void,
): Promise<number> {
  let offset = 0;
  for (;;) {
    const { bytes, last } = await read(offset);
    if (bytes.byteLength > 0 || offset === 0) {
      await write(offset, bytes);
      offset += bytes.byteLength;
      onProgress(offset);
    }
    if (last || bytes.byteLength === 0) {
      return offset;
    }
  }
}

const readFrom =
  (files: ChunkedFiles, path: string) => async (offset: number) => {
    const chunk = await files.readFileChunk(path, offset, CHUNK_BYTES);
    const bytes = Buffer.from(new Uint8Array(chunk.bytes));
    return { bytes, last: chunk.eof || bytes.byteLength < CHUNK_BYTES };
  };

const writeTo =
  (files: ChunkedFiles, path: string) => (offset: number, bytes: Buffer) =>
    files.writeFileChunk(
      path,
      offset,
      bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer,
    );

function upload(
  files: ChunkedFiles,
  localPath: string,
  remotePath: string,
  listener: SftpTransferListener,
): Promise<number> {
  return pump(
    async offset => {
      const chunk = await readLocalChunk(localPath, offset, CHUNK_BYTES);
      return {
        bytes: Buffer.from(chunk.base64, 'base64'),
        last: chunk.bytesRead < CHUNK_BYTES,
      };
    },
    writeTo(files, remotePath),
    listener.onProgress,
  );
}

async function download(
  files: ChunkedFiles,
  entry: Pick<FileEntry, 'path' | 'isDirectory'>,
  localPath: string,
  onProgress: (bytesTransferred: number) => void,
): Promise<number> {
  if (!entry.isDirectory) {
    return pump(
      readFrom(files, entry.path),
      (offset, bytes) =>
        writeLocalChunk(localPath, offset, bytes.toString('base64')),
      onProgress,
    );
  }
  await createLocalFolder(localPath);
  return eachChild(files, entry.path, onProgress, (child, onChildProgress) =>
    download(files, child, `${localPath}/${child.name}`, onChildProgress),
  );
}

async function copy(
  files: ChunkedFiles,
  entry: Pick<FileEntry, 'path' | 'isDirectory'>,
  targetPath: string,
  onProgress: (bytesTransferred: number) => void,
): Promise<number> {
  if (!entry.isDirectory) {
    return pump(
      readFrom(files, entry.path),
      writeTo(files, targetPath),
      onProgress,
    );
  }
  await files.mkdir(targetPath);
  return eachChild(files, entry.path, onProgress, (child, onChildProgress) =>
    copy(files, child, joinRemotePath(targetPath, child.name), onChildProgress),
  );
}

async function eachChild(
  files: ChunkedFiles,
  folder: string,
  onProgress: (bytesTransferred: number) => void,
  move: (
    child: FileEntry,
    onChildProgress: (bytesTransferred: number) => void,
  ) => Promise<number>,
): Promise<number> {
  const listing = await files.listDirectory(folder);
  let total = 0;
  for (const child of listing.entries) {
    total += await move(child, bytes => onProgress(total + bytes));
    onProgress(total);
  }
  return total;
}
