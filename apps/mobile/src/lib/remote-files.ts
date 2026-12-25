import type { DirectoryListing, FileEntry } from '@dolssh/shared-core';

// 서버의 경로와 파일을 다루는 작은 도구들. 서버는 언제나 '/' 를 쓴다.

export function joinRemotePath(parent: string, name: string): string {
  const cleanName = name.trim().replace(/^\/+/, '');
  if (!cleanName) {
    return parent || '.';
  }
  if (!parent || parent === '.') {
    return cleanName;
  }
  if (parent === '/') {
    return `/${cleanName}`;
  }
  return `${parent.replace(/\/+$/, '')}/${cleanName}`;
}

export function parentRemotePath(path: string): string {
  const normalized = path.replace(/\/+$/, '');
  const slashIndex = normalized.lastIndexOf('/');
  if (slashIndex <= 0) {
    return normalized.startsWith('/') ? '/' : '.';
  }
  return normalized.slice(0, slashIndex);
}

export function remoteBasename(path: string): string {
  const normalized = path.replace(/\/+$/, '');
  const slashIndex = normalized.lastIndexOf('/');
  return slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
}

/** 폴더면 그 안의 것까지 지운다. 서버의 지우기는 빈 폴더만 받는다. */
export async function deleteRemoteEntryRecursive(
  connection: {
    listDirectory: (path: string) => Promise<DirectoryListing>;
    delete: (path: string) => Promise<void>;
  },
  entry: Pick<FileEntry, 'path' | 'isDirectory'>,
): Promise<void> {
  if (entry.isDirectory) {
    const listing = await connection.listDirectory(entry.path);
    for (const child of listing.entries) {
      await deleteRemoteEntryRecursive(connection, child);
    }
  }
  await connection.delete(entry.path);
}
