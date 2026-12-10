import {
  normalizeServerUrl,
  toTeamSummary,
  type RawTeamSummary,
  type TeamSummary,
} from '@dolssh/shared-core';
import {
  buildClientIdentificationHeaders,
  fetchWithOptions,
  toApiError,
} from './mobile';

/*
 * 팀 볼트 API(services/sync-api 의 http/teams.go) 가운데 동기화 루프 밖에서 폰이 부르는 것 — 내 팀 목록. 팀 칸·내 칸 받기와
 * 올리기, 감시, 팀 기록 올리기는 동기화 루프(store/mobile-sync.ts)가 같은 요청 길로 한다. 요청 머리와 오류는 개인 동기화
 * (lib/mobile.ts)와 같다 — 실패는 ApiError(상태·code)로 던진다.
 */

/** 내 팀 목록 — 이름·역할·내 개인 DEK 로 감싼 팀 키. */
export async function fetchTeams(
  serverUrl: string,
  accessToken: string,
): Promise<TeamSummary[]> {
  const response = await fetchWithOptions(
    new URL('/teams', normalizeServerUrl(serverUrl)).toString(),
    {
      headers: {
        authorization: `Bearer ${accessToken}`,
        ...(await buildClientIdentificationHeaders()),
      },
    },
  );
  if (!response.ok) {
    throw await toApiError(response);
  }
  const body = (await response.json()) as { teams?: RawTeamSummary[] } | null;
  return (body?.teams ?? []).map(toTeamSummary);
}
