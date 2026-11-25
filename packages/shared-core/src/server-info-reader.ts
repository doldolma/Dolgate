// 서버 정보(/api/info) 읽기 — 데스크톱 메인과 폰이 같은 규칙을 쓴다. 요청을 보내는 일만 플랫폼마다 따로다.
//
// 동기화를 시작할 때(로그인·잠금 해제·앱을 다시 앞으로 가져옴) 새로 한 번 읽고(invalidate 뒤 read), 그 값을 다른 곳(팀 동기화·
// 팀 기록·녹화 올리기·AWS 세션)이 함께 쓴다 — 보낼 때마다 읽지 않는다. 같은 서버를 동시에 부르면 한 요청을 함께 기다린다. 못
// 읽으면(끊김·5xx·앞단 오류) 기억하지 않는다 — 다음에 부르면 다시 읽는다.

import type { ServerInfoResponse } from "./api";

/** 서버 정보를 읽은 결과. none 은 /api/info 가 아예 없는 옛 서버다(404·405·501). */
export type ServerInfoRead = { kind: "info"; info: Partial<ServerInfoResponse> } | { kind: "none" };

/** /api/info 가 없다는 답 — 이것만 '옛 서버'로 본다. 그 밖의 실패를 옛 서버로 보면 멀쩡한 기능을 끈다. */
export function isServerInfoMissing(status: number): boolean {
  return [404, 405, 501].includes(status);
}

export interface ServerInfoReaderOptions {
  /** 서버에서 읽는다. 404·405·501 이면 { kind: "none" } 을 주고, 그 밖의 실패는 던진다. */
  fetchInfo(serverUrl: string): Promise<ServerInfoRead>;
}

export interface ServerInfoReader {
  /** 기억한 것이 있으면 그것을, 없으면 읽는다. 같은 서버를 동시에 부르면 한 요청을 함께 기다린다. */
  read(serverUrl: string): Promise<ServerInfoRead>;
  /** 기억한 것을 준다(읽지 않는다). */
  peek(serverUrl: string): ServerInfoRead | null;
  /** 이 서버의 기억을 버린다 — 다음 read 가 다시 읽는다. 이미 보낸 읽기의 답도 기억하지 않는다. */
  invalidate(serverUrl: string): void;
  /** 모두 버린다. */
  clear(): void;
}

/**
 * 서버를 가리는 이름 — 출처(scheme·host·port)만 본다. /api/info 는 출처 바로 아래에서 읽으므로 주소의 끝 / 나 경로가
 * 달라도 같은 서버다. 그렇게 보지 않으면 같은 서버를 쓰는 곳끼리 기억을 함께 쓰지 못한다.
 */
function serverKey(serverUrl: string): string {
  try {
    return new URL(serverUrl).origin;
  } catch {
    return serverUrl;
  }
}

export function createServerInfoReader(options: ServerInfoReaderOptions): ServerInfoReader {
  const known = new Map<string, ServerInfoRead>();
  const flights = new Map<string, Promise<ServerInfoRead>>();
  // 버린 뒤에 도착한 옛 읽기의 답을 기억하지 않게 서버마다 세대를 센다.
  const versions = new Map<string, number>();
  const versionOf = (serverUrl: string) => versions.get(serverUrl) ?? 0;

  const rememberedOf = (serverUrl: string) => known.get(serverUrl) ?? null;

  return {
    read(serverUrlAsGiven) {
      const serverUrl = serverKey(serverUrlAsGiven);
      const remembered = rememberedOf(serverUrl);
      if (remembered) {
        return Promise.resolve(remembered);
      }
      const flying = flights.get(serverUrl);
      if (flying) {
        return flying;
      }
      const version = versionOf(serverUrl);
      const flight = Promise.resolve()
        .then(() => options.fetchInfo(serverUrlAsGiven))
        .then((read) => {
          if (versionOf(serverUrl) === version) {
            known.set(serverUrl, read);
          }
          return read;
        })
        .finally(() => {
          if (flights.get(serverUrl) === flight) {
            flights.delete(serverUrl);
          }
        });
      flights.set(serverUrl, flight);
      return flight;
    },
    peek(serverUrl) {
      return rememberedOf(serverKey(serverUrl));
    },
    invalidate(serverUrlAsGiven) {
      const serverUrl = serverKey(serverUrlAsGiven);
      versions.set(serverUrl, versionOf(serverUrl) + 1);
      known.delete(serverUrl);
      flights.delete(serverUrl);
    },
    clear() {
      for (const serverUrl of new Set([...known.keys(), ...flights.keys()])) {
        versions.set(serverUrl, versionOf(serverUrl) + 1);
      }
      known.clear();
      flights.clear();
    },
  };
}
