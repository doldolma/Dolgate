import {
  createServerInfoReader,
  isServerInfoMissing,
  type ServerInfoRead,
  type ServerInfoReader,
  type ServerInfoResponse,
} from "@shared";

/**
 * 서버 정보 한 번 읽기의 상한. 여러 곳이 같은 읽기를 함께 기다리므로 한 곳의 취소로 끊지 않는다 — 대신 끝없이 붙들리지 않게
 * 시간으로 끊는다.
 */
const SERVER_INFO_TIMEOUT_MS = 20_000;

/** 메인이 서버 정보를 읽는다. 로그인 없이 읽는 공개 경로라 토큰을 싣지 않는다. */
export async function fetchDesktopServerInfo(serverUrl: string): Promise<ServerInfoRead> {
  const response = await fetch(new URL("/api/info", serverUrl), {
    signal: AbortSignal.timeout(SERVER_INFO_TIMEOUT_MS),
  });
  if (!response.ok) {
    // 본문은 건드리지 않는다(예전 개인 동기화와 같다) — 작은 오류 본문이라 남겨도 된다.
    if (isServerInfoMissing(response.status)) {
      return { kind: "none" };
    }
    throw new Error(`server info ${response.status}`);
  }
  return { kind: "info", info: (await response.json()) as Partial<ServerInfoResponse> };
}

/** 메인의 서버 정보 읽기 — 앱에 하나를 두고 개인 동기화·팀 동기화·팀 기록·로그인이 함께 쓴다. */
export function createDesktopServerInfoReader(): ServerInfoReader {
  return createServerInfoReader({ fetchInfo: fetchDesktopServerInfo });
}
