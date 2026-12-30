/*
 * 볼트의 로그 한 줄 — 누가 언제 무엇을 했나. 덧붙이기만 하는 기록이라 고치거나 합칠 것이 없다. 접속처럼 이어지는 일은 시작과 끝을 따로
 * 올리고, 보는 쪽이 같은 일(record.id)을 한 줄로 합친다.
 *
 * 이름표(id)는 그 일에서 뽑는다. 답을 못 받아 다시 보내도, 예전 것을 처음부터 다시 올려도 서버에는 한 번만 남는다. 이름표와 본문은 이미
 * 나간 앱과 같은 규칙이라 바꿀 수 없다.
 */
import type { ActivityLogRecord } from "../models";
import { base64ToBytes } from "../base64";
import { isTeamCryptoError } from "../team-crypto";
import { openTeamEventBody, sealedTeamEventLength, sealTeamEventBody, type TeamActivityBody } from "../team-history-crypto";
import { idFrom, isUuid } from "./ids";
import { sentBytes, utf8ByteLength } from "./push-batches";

/** 올릴 줄 하나(잠그기 전). */
export interface LogLine {
  id: string;
  createdAt: string;
  body: TeamActivityBody;
}

/** 서버가 남긴 멤버 변화(평문). 이메일은 그때의 것이다. */
export interface TeamMemberChange {
  type: "member_joined" | "member_left" | "member_removed" | "owner_changed" | "role_changed" | (string & {});
  userId: string;
  email?: string;
  byUserId?: string;
  byEmail?: string;
  /** member_left 의 까닭(vault_reset·account_deleted)이나, 소유자가 저절로 바뀐 까닭(successor). */
  reason?: string;
  /** 들어온 사람의 역할(member_joined)이나 바뀐 역할(role_changed). */
  role?: string;
}

/** 받은 줄 하나. 앱에서 한 일이면 activity, 멤버 변화면 memberChange 가 있다. */
export interface TeamActivityItem {
  /** 서버가 볼트마다 매기는 번호. 빈틈없이 커진다. */
  seq: number;
  id: string;
  source: "app" | "server";
  authorUserId: string;
  authorEmail: string;
  createdAt: string;
  receivedAt: string;
  activity: TeamActivityBody | null;
  memberChange: TeamMemberChange | null;
  /** 풀지 못한 줄 — 더 새 형식이면(업데이트하면 보인다) unsupported-version, 아니면 broken. */
  unreadable: "unsupported-version" | "broken" | null;
}

/** 볼 줄 — after 를 주면 그 뒤를 오래된 것부터, 아니면 before 앞을 최신부터. */
export interface TeamActivityQuery {
  before?: number;
  after?: number;
  limit?: number;
}

/**
 * 서버에 있는 녹화의 상태. live 는 아직 받는 중(열면 그때까지 재생), cut 은 끝을 알리지 못하고 끊김, truncated 는 한 개 최대를 넘어
 * 앞부분만, deleted 는 녹화 한도로 지워짐.
 */
export type TeamReplayState = "live" | "ended" | "cut" | "truncated" | "deleted";

/** 서버에 있는 녹화 하나 — 기록 화면의 Replay 단추가 본다. */
export interface TeamReplayStatus {
  recordingId: string;
  state: TeamReplayState;
  authorEmail: string;
  /** 서버에 온 구간 수. 0 이면 아직 볼 것이 없다(녹화한 쪽 앱이 첫 구간을 보내는 중). */
  segmentCount: number;
  /** 내가 받아 볼 수 있는지 — 관리자 이상이거나 내가 녹화한 것. 아니면 서버가 내주지 않는다. */
  viewable: boolean;
}

/** 서버가 받는 줄 하나의 상한은 잠근 것으로 16KB 다. 잠그기 전으로는 이만큼이다. */
const MAX_BODY_BYTES = 11 * 1024;

/** 시작과 끝이 있는 일. */
const LASTING_KINDS = new Set(["session-lifecycle", "sftp-lifecycle", "port-forward-lifecycle", "container-lifecycle", "mcp-operation"]);
const START_STATUSES = new Set(["connected", "running"]);
const END_STATUSES = new Set(["closed", "error", "unsupported"]);

/** 이어지는 일의 어디인가 — 시작이나 끝. 한 번에 끝나는 일이면 null, 아직 남길 때가 아니면(붙는 중) undefined. */
export function phaseOf({ kind, metadata }: ActivityLogRecord): "start" | "end" | null | undefined {
  if (!kind || !LASTING_KINDS.has(kind)) {
    return null;
  }
  const status = String(metadata?.status);
  return START_STATUSES.has(status) ? "start" : END_STATUSES.has(status) ? "end" : undefined;
}

/** 그 일의 녹화. 없으면 null. */
export function recordingOf({ metadata }: ActivityLogRecord): string | null {
  const recordingId = metadata?.recordingId;
  return typeof recordingId === "string" && recordingId ? recordingId : null;
}

/** 줄의 이름표. 이어지는 일은 시작과 끝이 다르고, 올린 뒤에 녹화가 붙어 다시 올리는 줄은 또 다르다. */
export function lineId({ id }: ActivityLogRecord, phase: "start" | "end" | null, recordingId: string | null = null): string {
  if (!phase) {
    return isUuid(id) ? id : idFrom(id);
  }
  return idFrom([id, phase, ...(recordingId ? [recordingId] : [])].join("|"));
}

/** 서버가 받는 크기로 줄인다 — 긴 글(오류 문구 등)은 앞부분만 남긴다. */
export function fitBody(body: TeamActivityBody): TeamActivityBody {
  if (utf8ByteLength(JSON.stringify(body)) <= MAX_BODY_BYTES) {
    return body;
  }
  const cut = (text: string, length: number) => (text.length > length ? `${text.slice(0, length)}…` : text);
  const metadata = Object.fromEntries(
    Object.entries(body.record.metadata ?? {}).flatMap(([name, value]) =>
      typeof value === "object" && value !== null ? [] : [[name, typeof value === "string" ? cut(value, 300) : value]],
    ),
  );
  return { ...body, record: { ...body.record, message: cut(body.record.message, 500), metadata, messageParams: null } };
}

/** 올릴 때의 크기(바이트) — 잠그면 글자 수가 정해져 있어 잠그지 않고 센다. */
export function lineBytes({ id, createdAt, body }: LogLine): number {
  return sentBytes({ id, createdAt, payload: "" }) + sealedTeamEventLength(body);
}

/** 줄을 잠근다. 이름표가 함께 묶여, 다른 줄의 것과 바꿔 끼우면 풀리지 않는다. */
export function sealLine({ id, createdAt, body }: LogLine, keyBase64: string, owner: string): { id: string; createdAt: string; payload: string } {
  return { id, createdAt, payload: sealTeamEventBody(base64ToBytes(keyBase64), owner, id, body) };
}

/** 서버의 줄. 앱의 줄이면 payload 는 잠근 것, 서버가 남긴 줄(멤버 변화)이면 평문 JSON 이다. */
export type ServerLine = Omit<TeamActivityItem, "activity" | "memberChange" | "unreadable"> & { payload: string };

/** 서버의 줄을 푼다. 하나를 풀지 못해도 다른 줄은 보인다. */
export function openLine({ payload, ...line }: ServerLine, keyBase64: string, owner: string): TeamActivityItem {
  const item: TeamActivityItem = { ...line, activity: null, memberChange: null, unreadable: null };
  try {
    if (line.source === "server") {
      return { ...item, memberChange: JSON.parse(payload) as TeamMemberChange };
    }
    const activity = openTeamEventBody<TeamActivityBody>(base64ToBytes(keyBase64), owner, line.id, payload);
    return typeof activity.record?.id === "string" ? { ...item, activity } : { ...item, unreadable: "broken" };
  } catch (error) {
    const isNewer = isTeamCryptoError(error) && error.code === "unsupported-version";
    return { ...item, unreadable: isNewer ? "unsupported-version" : "broken" };
  }
}
