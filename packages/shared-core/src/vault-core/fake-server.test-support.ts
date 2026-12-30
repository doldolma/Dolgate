import type { SyncRecord } from "../api";
import type { TeamRole } from "../team-roles";
import type { SyncHttpRequest, SyncHttpResponse } from "./http";

/*
 * 볼트 시험용 가짜 서버 — services/sync-api 의 동기화 규칙을 메모리에서 따른다.
 *
 * - 볼트마다 리비전, 레코드마다 바뀐 리비전(지운 표시도 남긴다), 나중 시각이 이김(같은 시각이면 내용이 다를 때만 들어온 쪽).
 * - GET /sync·GET /teams/:id/sync 는 since 를 주면 그 뒤에 바뀐 것만, 아니면 통째. 개인은 볼트 세대가 다르면 통째.
 * - 감시(GET /sync/watch)는 ?teams= 를 주면 개인·팀 목록·팀마다 팀 칸·내 칸을 함께 기다린다.
 * - "이 판을 보고 고쳤다"(base_updated_at)가 있으면 지금 줄의 시각과 견줘 다르면 쓰지 않는다. 옛 서버(lastWriteWins)는 모르고 지나친다.
 * - 옛 서버(old): since·teams 를 모르고 /teams 가 없다. 감시 없는 서버(noWatch): /sync/watch 가 404. 초까지만 돌려주는 서버
 *   (secondsOnly, 1.9.5 까지): 저장은 밀리초로 하고 답의 시각은 초에서 자른다.
 * - 로그(/me/history, /teams/:id 의 events·replays)는 덧붙이기만 하고 번호를 빈틈없이 매긴다. 같은 이름표는 한 번만 받는다. 감시를 깨우지
 *   않는다. 로그를 모르는 서버(noLogs)는 404.
 * - 앞단 흉내: ETag 지우기(stripEtag), 본문 한도(bodyLimit → 413).
 */

interface Stored {
  kind: string;
  record: SyncRecord;
  change: number;
}

export interface ServerLogLine {
  seq: number;
  id: string;
  source: "app" | "server";
  authorUserId: string;
  authorEmail: string;
  createdAt: string;
  receivedAt: string;
  payload: string;
}

export interface ServerReplay {
  recordingId: string;
  state: string;
  authorEmail: string;
  segmentCount: number;
  viewable: boolean;
}

/** 볼트 하나의 로그와 녹화 목록. */
export class ServerLog {
  lines: ServerLogLine[] = [];
  readonly replays = new Map<string, ServerReplay>();
  private last = 0;

  append(userId: string, events: ReadonlyArray<{ id: string; createdAt: string; payload: string }>, source: "app" | "server" = "app"): number {
    const known = new Set(this.lines.map(({ id }) => id));
    const fresh = events.filter(({ id }) => !known.has(id));
    for (const { id, createdAt, payload } of fresh) {
      this.last += 1;
      this.lines.push({ seq: this.last, id, source, authorUserId: userId, authorEmail: `${userId}@example.com`, createdAt, receivedAt: new Date().toISOString(), payload });
    }
    return fresh.length;
  }

  page(before: number, after: number, limit: number): ServerLogLine[] {
    return after > 0
      ? this.lines.filter(({ seq }) => seq > after).slice(0, limit)
      : [...this.lines].reverse().filter(({ seq }) => before === 0 || seq < before).slice(0, limit);
  }
}

interface ServerUser {
  log: ServerLog;
  id: string;
  revision: number;
  teamsRevision: number;
  epoch: number;
  records: Map<string, Stored>;
}

interface ServerMember {
  role: TeamRole;
  wrappedKey: string | null;
  privateRevision: number;
  private: Map<string, Stored>;
}

interface ServerTeam {
  log: ServerLog;
  id: string;
  name: string;
  revision: number;
  records: Map<string, Stored>;
  members: Map<string, ServerMember>;
  outdated: boolean;
}

export interface FakeServerOptions {
  old?: boolean;
  /** "이 판을 보고 고쳤다"를 모르는 서버(1.10.1 까지). */
  lastWriteWins?: boolean;
  noWatch?: boolean;
  secondsOnly?: boolean;
  stripEtag?: boolean;
  /** 앞단이 If-None-Match 를 떼어 낸다 — 서버는 앱이 무엇을 아는지 모른다. */
  dropIfNoneMatch?: boolean;
  bodyLimit?: number;
  holdMs?: number;
  noLogs?: boolean;
}

export interface FakeServerRequestLog {
  user: string;
  method: string;
  path: string;
  status: number;
  /** 받기 답이면 통째였는지와 레코드 수. */
  full?: boolean;
  records?: number;
  /** 감시(GET /sync/watch)면 팀까지 기다려 달라고 했는지(?teams=). */
  watchTeams?: boolean;
}

function json(status: number, body: unknown, etag: string | null = null): SyncHttpResponse {
  return { status, etag, body };
}

function etagOf(revision: number): string {
  return `"${revision}"`;
}

function sameEtag(known: string | undefined, revision: number): boolean {
  return (known ?? "").replace(/^W\//, "") === etagOf(revision);
}

/** 나중 시각이 이긴다. 같은 시각이면 내용이 다를 때만 들어온 쪽(서버의 upsertSyncRecordsTx 와 같다). 썼으면 true. */
function writeRecord(store: Map<string, Stored>, kind: string, { base_updated_at: base, ...incoming }: SyncRecord, change: number, conditional = false): boolean {
  const key = `${kind}\0${incoming.id}`;
  const current = store.get(key);
  if (conditional && base !== undefined && current && Date.parse(current.record.updated_at) !== Date.parse(base)) {
    return false;
  }
  if (current) {
    const currentMs = Date.parse(current.record.updated_at);
    const incomingMs = Date.parse(incoming.updated_at);
    if (currentMs > incomingMs) {
      return false;
    }
    if (
      currentMs === incomingMs &&
      current.record.encrypted_payload === incoming.encrypted_payload &&
      (current.record.deleted_at ?? null) === (incoming.deleted_at ?? null)
    ) {
      return false;
    }
  }
  store.set(key, { kind, record: { ...incoming, deleted_at: incoming.deleted_at ?? null }, change });
  return true;
}

function byKind(stored: Iterable<Stored>, secondsOnly = false): Record<string, SyncRecord[]> {
  const cut = (at: string) => (secondsOnly ? `${new Date(at).toISOString().slice(0, 19)}Z` : at);
  const payload: Record<string, SyncRecord[]> = {};
  for (const { kind, record } of stored) {
    (payload[kind] ??= []).push({
      ...record,
      updated_at: cut(record.updated_at),
      deleted_at: record.deleted_at ? cut(record.deleted_at) : record.deleted_at,
    });
  }
  return payload;
}

export class FakeSyncServer {
  readonly users = new Map<string, ServerUser>();
  readonly teams = new Map<string, ServerTeam>();
  readonly log: FakeServerRequestLog[] = [];
  /** 이 사용자의 요청은 모두 401(로그인 만료). */
  readonly revoked = new Set<string>();
  /** 이 id 의 레코드가 든 올리기는 400 — 앱이 모르는 서버 쪽 규칙으로 거절되는 경우를 흉내 낸다. */
  readonly refuse = new Set<string>();
  /** 올리기가 쓰기 전에 기다린다 — 올리는 사이 끼어들기를 시험한다. */
  beforeWrite: (() => Promise<void>) | null = null;
  private waiters = new Set<() => void>();
  private nextTeam = 1;

  constructor(readonly options: FakeServerOptions = {}) {}

  addUser(id: string): ServerUser {
    const user: ServerUser = { id, revision: 0, teamsRevision: 0, epoch: 1, records: new Map(), log: new ServerLog() };
    this.users.set(id, user);
    return user;
  }

  /** 무언가 바뀌었다 — 감시를 깨운다. */
  notify(): void {
    const waiters = this.waiters;
    this.waiters = new Set();
    for (const wake of waiters) {
      wake();
    }
  }

  // ── 팀 관리(앱의 일반 API 호출 자리) ─────────────────────────────────────────

  createTeam(ownerId: string, name: string): string {
    const id = `00000000-0000-4000-8000-${String(this.nextTeam++).padStart(12, "0")}`;
    this.teams.set(id, {
      id,
      name,
      revision: 0,
      records: new Map(),
      members: new Map([[ownerId, { role: "owner", wrappedKey: "key", privateRevision: 0, private: new Map() }]]),
      outdated: false,
      log: new ServerLog(),
    });
    this.touchTeams([ownerId]);
    return id;
  }

  addMember(teamId: string, userId: string, role: TeamRole = "member", withKey = true): void {
    const team = this.teams.get(teamId)!;
    team.members.set(userId, { role, wrappedKey: withKey ? "key" : null, privateRevision: 0, private: new Map() });
    this.touchTeams([...team.members.keys()]);
  }

  removeMember(teamId: string, userId: string): void {
    const team = this.teams.get(teamId)!;
    team.members.delete(userId);
    this.touchTeams([...team.members.keys(), userId]);
  }

  setRole(teamId: string, userId: string, role: TeamRole): void {
    this.teams.get(teamId)!.members.get(userId)!.role = role;
    this.touchTeams([userId]);
  }

  /** 이름만 바꾼다. touch 가 false 면 팀 목록 리비전을 올리지 않는다(올리기를 놓친 서버 흉내). */
  rename(teamId: string, name: string, touch = true): void {
    const team = this.teams.get(teamId)!;
    team.name = name;
    if (touch) {
      this.touchTeams([...team.members.keys()]);
    }
  }

  /** 다른 기기에서 동기화 암호를 초기화했다 — 세대가 오르고 레코드가 사라지며 모든 팀에서 빠진다. */
  resetVault(userId: string): void {
    const user = this.users.get(userId)!;
    user.epoch += 1;
    user.revision += 1;
    user.records.clear();
    // 번호는 이어진다.
    user.log.lines = [];
    user.log.replays.clear();
    const mates = new Set<string>([userId]);
    for (const team of this.teams.values()) {
      if (team.members.delete(userId)) {
        for (const member of team.members.keys()) {
          mates.add(member);
        }
      }
    }
    this.touchTeams([...mates]);
  }

  /** 다른 기기가 개인 볼트에 쓴 것(앱 밖에서). */
  writePersonal(userId: string, kind: string, record: SyncRecord): void {
    const user = this.users.get(userId)!;
    if (writeRecord(user.records, kind, record, user.revision + 1)) {
      user.revision += 1;
      this.notify();
    }
  }

  personal(userId: string, kind: string, id: string): SyncRecord | undefined {
    return this.users.get(userId)!.records.get(`${kind}\0${id}`)?.record;
  }

  /** 다른 멤버가 팀 칸에 쓴 것(앱 밖에서). */
  writeTeam(teamId: string, kind: string, record: SyncRecord): void {
    const team = this.teams.get(teamId)!;
    if (writeRecord(team.records, kind, record, team.revision + 1)) {
      team.revision += 1;
      this.notify();
    }
  }

  /** 내 다른 기기가 내 칸에 쓴 것(앱 밖에서). */
  writeMine(teamId: string, userId: string, kind: string, record: SyncRecord): void {
    const member = this.teams.get(teamId)!.members.get(userId)!;
    if (writeRecord(member.private, kind, record, member.privateRevision + 1)) {
      member.privateRevision += 1;
      this.notify();
    }
  }

  /** 그 멤버의 팀 키 사본을 바꾼다(실제로 감싼 키를 넣는 시험용). null 이면 사본이 없다. */
  setWrappedKey(teamId: string, userId: string, wrappedKey: string | null): void {
    this.teams.get(teamId)!.members.get(userId)!.wrappedKey = wrappedKey;
    this.touchTeams([userId]);
  }

  teamRecord(teamId: string, kind: string, id: string): SyncRecord | undefined {
    return this.teams.get(teamId)!.records.get(`${kind}\0${id}`)?.record;
  }

  mineRecord(teamId: string, userId: string, kind: string, id: string): SyncRecord | undefined {
    return this.teams.get(teamId)!.members.get(userId)?.private.get(`${kind}\0${id}`)?.record;
  }

  private touchTeams(userIds: string[]): void {
    for (const userId of new Set(userIds)) {
      const user = this.users.get(userId);
      if (user) {
        user.teamsRevision += 1;
      }
    }
    this.notify();
  }

  // ── 요청 ─────────────────────────────────────────────────────────────────────

  async handle(userId: string, sent: SyncHttpRequest, signal = sent.signal): Promise<SyncHttpResponse> {
    const request = { ...sent, signal };
    const effective =
      this.options.dropIfNoneMatch && request.headers
        ? { ...request, headers: Object.fromEntries(Object.entries(request.headers).filter(([name]) => name !== "If-None-Match")) }
        : request;
    const response = await this.route(userId, effective);
    const url = new URL(request.path, "http://fake");
    const body = response.body as { full?: unknown; records?: Record<string, unknown[]> } | null;
    const pulled = request.method === "GET" && response.status === 200 && url.pathname !== "/sync/watch" && url.pathname !== "/teams";
    this.log.push({
      user: userId,
      method: request.method,
      path: url.pathname,
      status: response.status,
      ...(url.pathname === "/sync/watch" ? { watchTeams: url.searchParams.has("teams") } : {}),
      ...(pulled
        ? {
            full: typeof body?.full === "boolean" ? body.full : true,
            records: Object.values((typeof body?.full === "boolean" ? body.records : body) ?? {}).reduce<number>(
              (total, list) => total + (Array.isArray(list) ? list.length : 0),
              0,
            ),
          }
        : {}),
    });
    if (this.options.stripEtag) {
      return { ...response, etag: null };
    }
    return response;
  }

  private async route(userId: string, request: SyncHttpRequest): Promise<SyncHttpResponse> {
    if (this.revoked.has(userId)) {
      return json(401, { error: "로그인이 필요합니다." });
    }
    const user = this.users.get(userId)!;
    const url = new URL(request.path, "http://fake");
    const path = url.pathname;
    const known = request.headers?.["If-None-Match"];
    const bodyTooLarge =
      this.options.bodyLimit !== undefined &&
      request.body !== undefined &&
      JSON.stringify(request.body).length > this.options.bodyLimit;

    if (path === "/sync" && request.method === "GET") {
      if (sameEtag(known, user.revision)) {
        return json(304, null, etagOf(user.revision));
      }
      if (!this.options.old && url.searchParams.has("since")) {
        const since = Number(url.searchParams.get("since") || Number.NaN);
        const epoch = Number(url.searchParams.get("epoch") || Number.NaN);
        const full = !Number.isFinite(since) || since > user.revision || epoch !== user.epoch;
        const records = full ? [...user.records.values()] : [...user.records.values()].filter((entry) => entry.change > since);
        return json(200, { revision: user.revision, full, records: byKind(records, this.options.secondsOnly) }, etagOf(user.revision));
      }
      return json(200, byKind(user.records.values(), this.options.secondsOnly), etagOf(user.revision));
    }
    if (path === "/sync" && request.method === "POST") {
      // 세대 헤더가 없으면 세대 없는 옛 볼트(v1)의 올리기다 — 서버의 v1 길처럼 받는다.
      const epochHeader = request.headers?.["X-Dolgate-Vault-Epoch"];
      if (epochHeader !== undefined && Number(epochHeader) !== user.epoch) {
        return json(409, { code: "vault_dek_mismatch" });
      }
      if (bodyTooLarge) {
        return json(413, { error: "too large" });
      }
      return this.write(request.body, user.records, () => user.revision + 1, () => (user.revision += 1), () => user.revision);
    }
    if (path === "/sync/watch") {
      if (this.options.noWatch) {
        return json(404, { error: "not found" });
      }
      return this.watch(user, url, request);
    }
    if (path === "/teams" && request.method === "GET") {
      if (this.options.old) {
        return json(404, { error: "not found" });
      }
      const teams = [...this.teams.values()]
        .filter((team) => team.members.has(userId))
        .map((team) => {
          const member = team.members.get(userId)!;
          return {
            id: team.id,
            name: team.name,
            role: member.role,
            wrappedTeamDek: member.wrappedKey ?? "",
            dataFloor: 0,
            memberCount: team.members.size,
            createdAt: "",
          };
        });
      return json(200, { teams, teamsRevision: user.teamsRevision });
    }
    const logMatch = /^\/(?:me\/history|teams\/([^/]+))\/(events|replays)$/.exec(path);
    if (logMatch && !this.options.noLogs) {
      const team = logMatch[1] ? this.teams.get(decodeURIComponent(logMatch[1])) : null;
      if (logMatch[1] && !team?.members.has(userId)) {
        return json(404, { code: "team_not_found" });
      }
      return this.logAnswer(team?.log ?? user.log, user, team === null, logMatch[2], url, request, bodyTooLarge);
    }
    const teamMatch = /^\/teams\/([^/]+)\/(sync|me)$/.exec(path);
    if (teamMatch && !this.options.old) {
      const team = this.teams.get(decodeURIComponent(teamMatch[1]));
      const member = team?.members.get(userId);
      if (!team || !member) {
        return json(404, { code: "team_not_found" });
      }
      if (team.outdated) {
        return json(426, { code: "team_client_outdated" });
      }
      if (teamMatch[2] === "sync" && request.method === "GET") {
        if (sameEtag(known, team.revision)) {
          return json(304, null, etagOf(team.revision));
        }
        if (url.searchParams.has("since")) {
          const since = Number(url.searchParams.get("since") || Number.NaN);
          const full = !Number.isFinite(since) || since > team.revision;
          const records = full ? [...team.records.values()] : [...team.records.values()].filter((entry) => entry.change > since);
          return json(200, { revision: team.revision, full, records: byKind(records) }, etagOf(team.revision));
        }
        return json(200, byKind(team.records.values()), etagOf(team.revision));
      }
      if (teamMatch[2] === "sync" && request.method === "POST") {
        if (member.role === "viewer") {
          return json(403, { code: "team_read_only" });
        }
        if (bodyTooLarge) {
          return json(413, { error: "too large" });
        }
        return this.write(request.body, team.records, () => team.revision + 1, () => (team.revision += 1), () => team.revision);
      }
      if (teamMatch[2] === "me" && request.method === "GET") {
        if (sameEtag(known, member.privateRevision)) {
          return json(304, null, etagOf(member.privateRevision));
        }
        return json(200, byKind(member.private.values()), etagOf(member.privateRevision));
      }
      if (teamMatch[2] === "me" && request.method === "PUT") {
        if (Number(request.headers?.["X-Dolgate-Vault-Epoch"]) !== user.epoch) {
          return json(409, { code: "vault_dek_mismatch" });
        }
        if (bodyTooLarge) {
          return json(413, { error: "too large" });
        }
        return this.write(
          request.body,
          member.private,
          () => member.privateRevision + 1,
          () => (member.privateRevision += 1),
          () => member.privateRevision,
        );
      }
    }
    return json(404, { error: "not found" });
  }

  private logAnswer(
    log: ServerLog,
    user: ServerUser,
    isPersonal: boolean,
    list: string,
    url: URL,
    request: SyncHttpRequest,
    bodyTooLarge: boolean,
  ): SyncHttpResponse {
    if (list === "replays") {
      const ids = (url.searchParams.get("ids") ?? "").split(",");
      return ids.length > 200 ? json(400, {}) : json(200, { replays: ids.flatMap((id) => log.replays.get(id) ?? []) });
    }
    if (request.method === "GET") {
      const numberOf = (name: string) => Number(url.searchParams.get(name) ?? 0);
      return json(200, { events: log.page(numberOf("before"), numberOf("after"), Math.min(numberOf("limit") || 100, 200)) });
    }
    if (isPersonal && Number(request.headers?.["X-Dolgate-Vault-Epoch"]) !== user.epoch) {
      return json(409, { code: "vault_dek_mismatch" });
    }
    if (bodyTooLarge) {
      return json(413, { error: "too large" });
    }
    const { events } = request.body as { events: Array<{ id: string; createdAt: string; payload: string }> };
    if (events.length === 0 || events.length > 100 || events.some(({ id, payload }) => this.refuse.has(id) || payload.length > 16 * 1024)) {
      return json(400, { error: "잘못된 요청입니다." });
    }
    return json(200, { accepted: log.append(user.id, events) });
  }

  private async write(
    body: unknown,
    store: Map<string, Stored>,
    next: () => number,
    bump: () => number,
    current: () => number,
  ): Promise<SyncHttpResponse> {
    const payload = body as Record<string, SyncRecord[]>;
    for (const records of Object.values(payload)) {
      for (const record of records) {
        if (!Number.isFinite(Date.parse(record.updated_at)) || this.refuse.has(record.id)) {
          return json(400, { error: "잘못된 요청입니다." });
        }
      }
    }
    if (this.beforeWrite) {
      await this.beforeWrite();
    }
    const change = next();
    let written = 0;
    for (const [kind, records] of Object.entries(payload)) {
      for (const record of records) {
        if (writeRecord(store, kind, record, change, !this.options.old && !this.options.lastWriteWins)) {
          written += 1;
        }
      }
    }
    if (written > 0) {
      bump();
      this.notify();
    }
    return json(202, { revision: current() });
  }

  private watchState(user: ServerUser): { teams: Record<string, { revision: number; privateRevision: number }>; token: string } {
    const teams: Record<string, { revision: number; privateRevision: number }> = {};
    const parts = [String(user.teamsRevision)];
    for (const team of [...this.teams.values()].sort((a, b) => a.id.localeCompare(b.id))) {
      const member = team.members.get(user.id);
      if (member) {
        teams[team.id] = { revision: team.revision, privateRevision: member.privateRevision };
        parts.push(`${team.id}:${team.revision}:${member.privateRevision}`);
      }
    }
    return { teams, token: parts.join("|") };
  }

  private async watch(user: ServerUser, url: URL, request: SyncHttpRequest): Promise<SyncHttpResponse> {
    const withTeams = !this.options.old && url.searchParams.has("teams");
    const knownTeams = url.searchParams.get("teams") ?? "";
    const known = request.headers?.["If-None-Match"];
    const deadline = Date.now() + (this.options.holdMs ?? 200);
    for (;;) {
      const current = this.watchState(user);
      if (!sameEtag(known, user.revision) || (withTeams && knownTeams !== current.token)) {
        const body = withTeams
          ? { revision: user.revision, teamsRevision: user.teamsRevision, teams: current.teams, teamsState: current.token }
          : { revision: user.revision };
        return json(200, body, etagOf(user.revision));
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return json(304, null, etagOf(user.revision));
      }
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          request.signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          reject(new DOMException("aborted", "AbortError"));
        };
        const timer = setTimeout(done, remaining);
        this.waiters.add(done);
        request.signal?.addEventListener("abort", onAbort);
      });
    }
  }
}

/**
 * 앱 코드의 fetch 를 가짜 서버로 잇는다 — 데스크톱 동기화(SyncService)를 실제 루프째 돌리는 시험용. /api/info 는 감시·AWS
 * 프로필·E2EE 를 아는 서버로 답한다(info 로 바꿀 수 있고, null 이면 404 — 옛 서버). onRequest 로 보낸 요청을 볼 수 있다.
 */
export function fetchViaFakeServer(
  server: FakeSyncServer,
  userId: string,
  onRequest?: (request: { path: string; method: string; headers: Headers; body: unknown }) => void,
  info: Record<string, unknown> | null = {
    capabilities: { sync: { awsProfiles: true, watch: true }, vault: { e2ee: true } },
  },
): (input: URL | string, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET") as SyncHttpRequest["method"];
    const headers = new Headers(init?.headers ?? {});
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    onRequest?.({ path: url.pathname, method, headers, body });
    if (url.pathname === "/api/info") {
      return info === null
        ? new Response("not found", { status: 404 })
        : new Response(JSON.stringify(info), { status: 200, headers: { "content-type": "application/json" } });
    }
    // 가짜 서버는 루프가 쓰는 표기로 헤더를 읽는다 — fetch 의 Headers 는 소문자로 바꿔 둔다.
    const forwarded: Record<string, string> = {};
    for (const name of ["If-None-Match", "X-Dolgate-Vault-Epoch"]) {
      const value = headers.get(name);
      if (value !== null) {
        forwarded[name] = value;
      }
    }
    const answer = await server.handle(userId, {
      method,
      path: `${url.pathname}${url.search}`,
      headers: forwarded,
      body,
      signal: init?.signal ?? undefined,
    });
    return new Response(answer.status === 304 ? null : JSON.stringify(answer.body), {
      status: answer.status,
      headers: answer.etag ? { etag: answer.etag } : {},
    });
  };
}
