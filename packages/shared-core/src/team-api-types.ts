import type { SyncRecord } from "./api";
import { normalizeTeamRole, type TeamRole } from "./team-roles";

/*
 * 팀 동기화 API 의 응답 모양(services/sync-api 의 http/teams.go). 데스크톱과 모바일이 같은 것으로 읽는다.
 */

/** 팀 목록의 한 줄(GET /teams). */
export interface TeamSummary {
  id: string;
  name: string;
  role: TeamRole;
  /** 내 개인 DEK 로 감싼 팀 키. 링크로 들어와 아직 올리지 않았으면 null. */
  wrappedTeamDek: string | null;
  dataFloor: number;
  memberCount: number;
  createdAt: string;
}

/** 서버가 보내는 팀 목록 한 줄 그대로. 옛 서버에는 빠진 칸이 있다. */
export interface RawTeamSummary {
  id: string;
  name: string;
  role: string;
  wrappedTeamDek?: string | null;
  dataFloor?: number;
  memberCount?: number;
  createdAt?: string;
}

/** 목록에서 빠진 팀은 기기에서 삭제되므로 응답 전체를 먼저 검사한다. */
export function parseTeamList(body: unknown): TeamSummary[] {
  const rows = (body as { teams?: unknown } | null)?.teams;
  if (!Array.isArray(rows)) throw new Error("Invalid team list");
  const ids = new Set<string>();
  return rows.map((row: RawTeamSummary) => {
    if (!row || typeof row.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(row.id) ||
        ids.has(row.id) || typeof row.name !== "string" ||
        !row.name.trim() || typeof row.role !== "string" || !row.role.trim() ||
        (row.wrappedTeamDek != null && typeof row.wrappedTeamDek !== "string")) {
      throw new Error("Invalid team summary");
    }
    ids.add(row.id);
    return toTeamSummary(row);
  });
}

export function toTeamSummary(raw: RawTeamSummary): TeamSummary {
  return {
    id: raw.id,
    name: raw.name,
    role: normalizeTeamRole(raw.role),
    // 사본을 아직 안 올린 멤버는 빈 문자열로 온다.
    wrappedTeamDek: raw.wrappedTeamDek ? raw.wrappedTeamDek : null,
    dataFloor: typeof raw.dataFloor === "number" ? raw.dataFloor : 0,
    memberCount: typeof raw.memberCount === "number" ? raw.memberCount : 0,
    createdAt: raw.createdAt ?? "",
  };
}

/** 종류 → 레코드. 개인 /sync 와 같은 모양이다. */
export type TeamSyncPayload = Record<string, SyncRecord[]>;

/** 팀 감시(GET /teams/:id/sync/watch)가 주는 리비전 — 레코드·팀 정보(이름·역할·키)·내 개인 칸. */
export interface TeamWatchRevisions {
  revision: number;
  infoRevision: number;
  privateRevision: number;
}

export type TeamWatchResult =
  | { changed: false }
  | { changed: true; etag: string | null; revisions: TeamWatchRevisions };

/**
 * 합친 감시(POST /sync/watch/all)가 주는 팀 하나의 지금 값. gone 은 멤버가 아니게 됐거나 팀이 지워진 것(팀 감시의 404),
 * outdated 는 이 앱 버전이 그 팀 데이터 수준을 못 다루는 것(팀 감시의 426)이다.
 */
export interface WatchAllTeamState {
  etag: string | null;
  revisions: TeamWatchRevisions;
  gone: boolean;
  outdated: boolean;
}

/** 합친 감시의 결과. changed 가 아니면 대기 시간 동안 아무것도 바뀌지 않았다(304). */
export type WatchAllResult =
  | { changed: false }
  | {
      changed: true;
      personalEtag: string | null;
      teams: Record<string, WatchAllTeamState>;
    };
