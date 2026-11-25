import {
  createServerInfoReader,
  isServerInfoMissing,
  type ServerInfoReader,
  type ServerInfoResponse,
} from '@dolssh/shared-core';
import { ApiError, fetchServerInfo } from './mobile';

/** 폰이 서버 정보(/api/info)를 읽는 길 하나를 만든다 — 새로 읽으라 할 때까지 기억하고, 같은 서버를 동시에 부르면 한 요청을 함께 기다린다. */
export function createMobileServerInfoReader(): ServerInfoReader {
  return createServerInfoReader({
    fetchInfo: async serverUrl => {
      try {
        return { kind: 'info', info: await fetchServerInfo(serverUrl) };
      } catch (error) {
        // /api/info 가 아예 없는 옛 서버만 '정보 없음'이다. 그 밖의 실패는 던져 기억하지 않는다.
        if (error instanceof ApiError && isServerInfoMissing(error.status ?? 0)) {
          return { kind: 'none' };
        }
        throw error;
      }
    },
  });
}

/** 앱의 서버 정보 읽기 — 동기화를 시작할 때 새로 읽고(startSyncForSession), 동기화 루프·팀 기록·AWS 세션이 그 값을 함께 쓴다. */
export const serverInfoReader = createMobileServerInfoReader();

/**
 * 읽은 서버 정보. 못 읽었거나 /api/info 가 없는 옛 서버면 null 이다 — 예전 `fetchServerInfo(...).catch(() => null)` 과
 * 같은 값을 준다.
 */
export async function readServerInfoOrNull(
  serverUrl: string,
  reader: ServerInfoReader = serverInfoReader,
): Promise<ServerInfoResponse | null> {
  try {
    const read = await reader.read(serverUrl);
    return read.kind === 'info' ? (read.info as ServerInfoResponse) : null;
  } catch {
    return null;
  }
}

/**
 * 읽은 서버 정보. /api/info 가 없는 옛 서버면 ApiError(404)를, 못 읽으면 그 실패를 던진다 — 예전 `fetchServerInfo` 와
 * 같게 던진다.
 */
export async function readServerInfo(
  serverUrl: string,
  reader: ServerInfoReader = serverInfoReader,
): Promise<ServerInfoResponse> {
  const read = await reader.read(serverUrl);
  if (read.kind === 'none') {
    throw new ApiError('server info is missing', 404);
  }
  return read.info as ServerInfoResponse;
}
