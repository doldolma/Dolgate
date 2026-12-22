import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  base64ToBytes,
  boundTeamEventBody,
  createServerInfoReader,
  createTeamEventOutbox,
  isTeamCryptoError,
  openTeamEventBody,
  sealTeamEventBody,
  TEAM_HISTORY_FORMAT_VERSION,
  type ActivityLogRecord,
  type ServerInfoReader,
  type ServerInfoResponse,
  type TeamActivityBody,
  type TeamActivityItem,
  type TeamActivityQuery,
  type TeamEventOutbox,
  type TeamEventOutboxEntry,
  type TeamEventSendOutcome,
  type TeamMemberChange,
  type TeamReplayStatus,
} from "@shared";
import { t } from "./i18n";
import { isTeamApiError, type RawTeamEvent, type TeamApi, type TeamRequestLease } from "./team-api";
import type { VaultCatalog } from "./vault-catalog";
import { PERSONAL_VAULT_ID } from "./vault-root";

/*
 * 팀 기록 — 팀 볼트의 활동을 이 기기의 기록과 함께 팀 서버에도 남긴다.
 *
 * 모든 기록은 기록 저장소의 두 입구(append·upsert)로 들어온다. 그 뒤에 붙어 기록의 볼트를 보고(기록이 가리키는
 * 호스트·규칙·DNS·비밀값의 볼트, 또는 기록에 실린 vaultId), 팀 볼트 것이면 대기열에 넣는다. 로컬 기록은 그대로다.
 *
 * - 수명 줄(접속·SFTP·포트 포워딩·컨테이너)은 시작과 끝 두 번만 올린다. 서버는 고치기를 받지 않으므로, 화면이 같은
 *   record.id 의 줄을 한 줄로 합친다. 시작을 바로 올려 두면 앱이 죽어도 붙었던 사실은 남는다.
 * - 대기열은 이 계정의 기록 자리에 파일로 둔다 — 앱을 껐다 켜도 남는다. 평문 본문을 두고 보낼 때 팀 키로 잠근다
 *   (로컬 기록도 평문이다). 팀 키가 아직 없으면(팀을 열기 전) 기다린다.
 * - 기록 ID 는 정해진 값이다(수명 줄은 그 줄 ID 와 시작·끝에서 뽑는다). 응답을 못 받아 다시 보내도 서버에는 한 줄만 남는다.
 */

/** 이 쓰임의 기록은 올리지 않는다 — 내 기기·내 칸의 일이다. */
const PERSONAL_MESSAGE_KEYS = new Set(["teams.myCredentialsSaved", "teams.myCredentialsCleared"]);

// mcp-operation: MCP 작업 한 줄(받을 때 running, 끝나면 closed·error) — 끝 줄도 따로 올라가야 결과가 보인다.
const LIFECYCLE_KINDS = new Set(["session-lifecycle", "sftp-lifecycle", "port-forward-lifecycle", "container-lifecycle", "mcp-operation"]);
const START_STATUSES = new Set(["connected", "running"]);
const END_STATUSES = new Set(["closed", "error", "unsupported"]);

/** 팀마다 대기열 상한. 오래 오프라인이면 오래된 것부터 버린다(대기열은 파일이라 폰보다 넉넉하다). */
const MAX_QUEUED_PER_TEAM = 10_000;
/** 서버 정보를 읽는 길이 따로 없을 때(시험) 한 번 읽기의 상한. */
const SERVER_INFO_TIMEOUT_MS = 20_000;
const OUTBOX_FILE = "events-outbox.json";
const OUTBOX_VERSION = 1;

export type TeamHistoryLimits = NonNullable<NonNullable<ServerInfoResponse["capabilities"]["teams"]>["history"]>;

export interface TeamAccess {
  lease: TeamRequestLease;
  teamKeyBase64: string;
}

type OutboxEntry = TeamEventOutboxEntry;

interface OutboxFile {
  version: number;
  teams: Record<string, OutboxEntry[]>;
}

export interface TeamHistoryServiceOptions {
  api: Pick<TeamApi, "getServerInfo" | "appendTeamEvents" | "listTeamEvents" | "listTeamReplays">;
  /** 그 팀이 열려 있으면 키와 요청 권한. 아니면 null(팀 동기화의 openTeamAccess). */
  openTeamAccess(teamId: string): TeamAccess | null;
  /**
   * 서버 정보(/api/info) 읽기 — 앱에서는 개인 동기화·팀 동기화·로그인과 하나를 함께 쓴다(서버의 기록·녹화 한도를 본다).
   * 없으면 api.getServerInfo 로 읽는다(시험).
   */
  serverInfo?: ServerInfoReader;
  /** 시험용. */
  setTimer?: (callback: () => void, delayMs: number) => { cancel(): void };
}

/** 기록 메타데이터가 가리키는 팀 볼트를 찾는다. 개인 볼트 것이거나 볼트를 알 수 없으면 null 이다. */
export type TeamLogResolver = (metadata: Record<string, unknown> | null) => string | null;

type LogVaults = Pick<
  VaultCatalog,
  "getScope" | "scopeOfHost" | "scopeOfPortForward" | "scopeOfDnsOverride" | "scopeOfSnippet" | "scopeOfSecret"
>;

/**
 * 기록의 볼트. 기록에 실린 볼트(vaultId — 호스트 없는 그룹 일 등, 복사의 대상·원본)가 먼저고, 없으면 기록이 가리키는
 * 레코드의 볼트다. 지운 레코드는 카탈로그에 없으므로, 지우는 곳은 지우기 전에 vaultId 를 기록에 싣는다.
 */
export function resolveLogTeamId(vaults: LogVaults, metadata: Record<string, unknown> | null): string | null {
  if (!metadata) {
    return null;
  }
  const team = (vaultId: string | null | undefined): string | null =>
    vaultId && vaultId !== PERSONAL_VAULT_ID && vaults.getScope(vaultId) ? vaultId : null;
  for (const key of ["vaultId", "targetVaultId", "sourceVaultId"]) {
    const value = metadata[key];
    const found = typeof value === "string" ? team(value) : null;
    if (found) {
      return found;
    }
  }
  const lookups: Array<[string, (id: string) => { id: string }]> = [
    ["hostId", (id) => vaults.scopeOfHost(id)],
    ["ruleId", (id) => vaults.scopeOfPortForward(id)],
    ["portForwardRuleId", (id) => vaults.scopeOfPortForward(id)],
    ["dnsOverrideId", (id) => vaults.scopeOfDnsOverride(id)],
    ["snippetId", (id) => vaults.scopeOfSnippet(id)],
    ["secretRef", (id) => vaults.scopeOfSecret(id)],
  ];
  for (const [key, scopeOf] of lookups) {
    const value = metadata[key];
    if (typeof value === "string" && value) {
      const found = team(scopeOf(value).id);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

/** 정해진 키에서 표준 UUID(v4 모양)를 뽑는다. 서버는 표준형 UUID 만 기록 ID 로 받는다. */
export function deriveTeamEventId(key: string): string {
  const bytes = createHash("sha256").update(key, "utf8").digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 수명 줄에 실린 녹화 ID. 없으면 null. */
function recordingIdOf(record: ActivityLogRecord): string | null {
  const recordingId = (record.metadata as { recordingId?: unknown } | null)?.recordingId;
  return typeof recordingId === "string" && recordingId ? recordingId : null;
}

/** 수명 줄이면 시작·끝·버림, 아니면 null(한 줄 그대로). */
function lifecyclePhase(record: ActivityLogRecord): "start" | "end" | "ignore" | null {
  if (!record.kind || !LIFECYCLE_KINDS.has(record.kind)) {
    return null;
  }
  const status = (record.metadata as { status?: unknown } | null)?.status;
  if (typeof status === "string" && START_STATUSES.has(status)) {
    return "start";
  }
  if (typeof status === "string" && END_STATUSES.has(status)) {
    return "end";
  }
  return "ignore";
}

function defaultTimer(callback: () => void, delayMs: number): { cancel(): void } {
  const handle = setTimeout(callback, delayMs);
  handle.unref?.();
  return { cancel: () => clearTimeout(handle) };
}

export class TeamHistoryService {
  private directoryPath: string | null = null;
  // 연결이 열린 동안은 화면에서 팀을 숨겨도 종료 기록의 소속을 유지한다.
  private readonly activeTeams = new Map<string, string>();
  /** 최근 기록의 중복 방지용 ID. */
  private readonly queuedIds = new Set<string>();
  /**
   * 이번 실행에서 넣은 수명 줄(처음 ID) → 그 기록의 가장 나중 줄 ID 와 거기 실은 녹화 ID. 이미 나간 줄은 고칠 수 없어서, 녹화가
   * 나중에 붙으면 같은 기록의 줄을 새 ID 로 하나 더 넣는다.
   */
  private readonly lifecycleLines = new Map<string, { eventId: string; recordingId: string | null }>();
  /** 올리기 대기열 — 폰과 같은 공용 대기열이다. 저장은 이 계정 자리의 파일, 보내기는 팀 API. */
  private readonly events: TeamEventOutbox;
  private readonly serverInfo: ServerInfoReader;
  private resolveTeamId: TeamLogResolver = () => null;

  constructor(private readonly options: TeamHistoryServiceOptions) {
    this.events = createTeamEventOutbox({
      send: (teamId, batch) => this.sendEvents(teamId, batch),
      save: (teams) => this.writeOutbox(teams),
      batchCommits: true,
      limits: { perTeam: MAX_QUEUED_PER_TEAM },
      setTimer: options.setTimer ?? defaultTimer,
    });
    this.serverInfo =
      options.serverInfo ??
      createServerInfoReader({
        fetchInfo: async (serverUrl) => {
          const info = await options.api.getServerInfo({
            serverUrl,
            accessToken: "",
            vaultEpoch: null,
            signal: AbortSignal.timeout(SERVER_INFO_TIMEOUT_MS),
            isActive: () => true,
          });
          return info ? { kind: "info", info } : { kind: "none" };
        },
      });
  }

  /** 기록의 볼트를 찾는 길. 볼트 카탈로그를 만드는 IPC 쪽이 넣는다(resolveLogTeamId). */
  setTeamResolver(resolver: TeamLogResolver): void {
    this.resolveTeamId = resolver;
  }

  /** 이 계정의 기록 자리를 연다. 남아 있던 대기열을 읽고 보내기를 깨운다. */
  activate(scopeDirectoryPath: string): void {
    const directoryPath = path.join(scopeDirectoryPath, "team-history");
    if (this.directoryPath === directoryPath) {
      return;
    }
    if (this.directoryPath) this.events.persist();
    this.directoryPath = directoryPath;
    this.queuedIds.clear();
    this.activeTeams.clear();
    this.lifecycleLines.clear();
    this.events.reset();
    this.events.restore(this.readOutbox().teams);
    for (const entries of Object.values(this.events.teams())) {
      for (const entry of entries) {
        this.remember(entry.eventId);
      }
    }
    this.events.schedule();
  }

  deactivate(): void {
    if (this.directoryPath) this.events.persist();
    this.directoryPath = null;
    // 다음 계정은 다른 서버·앞단일 수 있다 — 대기열은 줄인 묶음 크기까지 잊는다.
    this.events.reset();
    this.queuedIds.clear();
    this.activeTeams.clear();
    this.lifecycleLines.clear();
  }

  /** 계정을 지운다 — 이 계정의 팀 기록 폴더(대기열·녹화 올리기 상태·팀 녹화 캐시)를 지우고 닫는다. */
  purgeLocalData(): void {
    const directoryPath = this.directoryPath;
    this.deactivate();
    if (directoryPath) {
      rmSync(directoryPath, { recursive: true, force: true });
    }
  }

  /** 기록 자리 안의 팀 기록 폴더(녹화 올리기 상태·팀 녹화 캐시도 여기 둔다). 열려 있지 않으면 null. */
  get stateDirectoryPath(): string | null {
    return this.directoryPath;
  }

  private remember(eventId: string): void {
    this.queuedIds.add(eventId);
    while (this.queuedIds.size > MAX_QUEUED_PER_TEAM) {
      const oldest = this.queuedIds.values().next().value!;
      this.queuedIds.delete(oldest);
      this.lifecycleLines.delete(oldest);
    }
  }

  /** 로컬 기록 하나가 쓰였다. 팀 볼트 것이면 대기열에 넣는다. */
  mirror(record: ActivityLogRecord): void {
    if (!this.directoryPath) {
      return;
    }
    if (record.messageKey && PERSONAL_MESSAGE_KEYS.has(record.messageKey)) {
      return;
    }
    const phase = lifecyclePhase(record);
    if (phase === "ignore") {
      return;
    }
    // Commands have separate activity rows for start and finish, linked by operationId.
    const meta = record.metadata as Record<string, unknown> | null;
    const operation = typeof meta?.operationId === "string" && (meta.operationPhase === "start" || meta.operationPhase === "end");
    const key = operation ? "op:" + meta!.operationId : record.id;
    const boundary = operation ? meta!.operationPhase : phase;
    const teamId = (boundary ? this.activeTeams.get(key) : undefined) ?? this.resolveTeamId(meta);
    if (!teamId) {
      return;
    }
    if (boundary === "start") this.activeTeams.set(key, teamId);
    if (boundary === "end") this.activeTeams.delete(key);
    const eventId = phase
      ? deriveTeamEventId(`${record.id}|${phase}`)
      : CANONICAL_UUID.test(record.id)
        ? record.id
        : deriveTeamEventId(record.id);
    const body = boundTeamEventBody({ v: TEAM_HISTORY_FORMAT_VERSION, ...(phase ? { phase } : {}), record });
    const createdAt = record.updatedAt ?? record.createdAt;
    const recordingId = recordingIdOf(record);
    if (this.queuedIds.has(eventId)) {
      const line = this.lifecycleLines.get(eventId);
      // 아직 보내지 않았으면 새 내용으로 바꾼다 — 접속 시작 줄에는 곧이어 녹화 ID 가 붙는다(진행 중인 접속의 Replay).
      if (this.events.replace(teamId, line?.eventId ?? eventId, { body, createdAt })) {
        if (line) {
          line.recordingId = recordingId;
        }
        this.events.persist();
        return;
      }
      // 이미 나갔거나 나가는 중이라 고칠 수 없다(서버는 같은 ID 를 다시 받지 않는다). 녹화가 새로 붙었을 때만 같은 기록의
      // 줄을 하나 더 보낸다 — 읽는 쪽은 같은 기록의 나중 줄을 쓴다. 다른 고침(시각 등)으로는 다시 보내지 않는다.
      if (!phase || !recordingId || line?.recordingId === recordingId) {
        return;
      }
      const nextId = deriveTeamEventId(`${record.id}|${phase}|${recordingId}`);
      this.lifecycleLines.set(eventId, { eventId: nextId, recordingId });
      this.remember(nextId);
      this.events.enqueue(teamId, { eventId: nextId, createdAt, body });
      this.events.commit();
      return;
    }
    this.remember(eventId);
    if (phase) {
      this.lifecycleLines.set(eventId, { eventId, recordingId });
    }
    this.events.enqueue(teamId, { eventId, createdAt, body });
    this.events.commit();
  }

  /** 팀 목록이 바뀌었다(팀이 열렸을 수 있다) — 기다리던 것을 보내 본다. */
  kick(): void {
    this.events.kick();
  }

  /** 그 팀을 이 기기에서 지웠다 — 그 팀의 대기열을 버린다. */
  forgetTeam(teamId: string): void {
    for (const [id, team] of this.activeTeams) {
      if (team === teamId) this.activeTeams.delete(id);
    }
    this.events.forgetTeam(teamId);
  }

  /** 앱을 끌 때 — 남은 것을 timeoutMs 안에 보내 본다. 못 보낸 것은 다음 실행 때 간다. */
  async flushBeforeQuit(timeoutMs: number): Promise<void> {
    await this.events.flushWithin(timeoutMs);
  }

  /** 서버의 팀 기록·녹화 한도. 기록·녹화를 모르는 서버면 null 이다. */
  async getHistoryLimits(lease: TeamRequestLease): Promise<TeamHistoryLimits | null> {
    // 못 읽으면 던진다 — 보내기가 늦췄다 다시 해 본다. '모르는 서버'로 보면 그동안 쌓인 팀 기록을 버린다.
    const read = await this.serverInfo.read(lease.serverUrl);
    return read.kind === "info" ? (read.info.capabilities?.teams?.history ?? null) : null;
  }

  /** 화면의 팀 기록(서버에 그대로 묻는다 — 화면이 보이는 동안 새 줄만 묻는다). 앱 활동은 팀 키로 풀어 준다. */
  async listActivity(teamId: string, query: TeamActivityQuery = {}): Promise<TeamActivityItem[]> {
    return this.fetchActivity(this.requireAccess(teamId), teamId, query);
  }

  private async fetchActivity(access: TeamAccess, teamId: string, query: TeamActivityQuery): Promise<TeamActivityItem[]> {
    const key = base64ToBytes(access.teamKeyBase64);
    const events = await this.options.api.listTeamEvents(access.lease, teamId, {
      before: query.before,
      after: query.after,
      limit: query.limit,
    });
    return events.map((event) => toActivityItem(event, key, teamId));
  }

  /** 그 녹화들이 서버에 있는지(기록 화면의 Replay 단추). */
  async getReplayStatuses(teamId: string, recordingIds: string[]): Promise<TeamReplayStatus[]> {
    const ids = [...new Set(recordingIds)].filter((id) => CANONICAL_UUID.test(id));
    if (ids.length === 0) {
      return [];
    }
    return this.fetchReplayStatuses(this.requireAccess(teamId), teamId, ids);
  }

  private async fetchReplayStatuses(access: TeamAccess, teamId: string, ids: string[]): Promise<TeamReplayStatus[]> {
    const statuses: TeamReplayStatus[] = [];
    for (let start = 0; start < ids.length; start += 200) {
      const replays = await this.options.api.listTeamReplays(access.lease, teamId, { ids: ids.slice(start, start + 200) });
      for (const replay of replays) {
        statuses.push({
          recordingId: replay.recordingId,
          state: replay.state,
          authorEmail: replay.authorEmail,
          segmentCount: replay.segmentCount,
          viewable: replay.viewable === true,
        });
      }
    }
    return statuses;
  }

  private requireAccess(teamId: string): TeamAccess {
    const access = this.options.openTeamAccess(teamId);
    if (!access) {
      throw new Error(t("teams.notOnDevice"));
    }
    return access;
  }

  /** 대기열을 팀마다 보낸다. 이미 보내는 중이면 끝난 뒤 한 번 더 돈다. */
  flush(): Promise<void> {
    return this.events.flush();
  }

  /** 묶음 하나를 그 팀에 보낸다 — 공용 대기열이 부른다. 끊김·5xx 는 던진다(대기열이 늦췄다 다시 보낸다). */
  private async sendEvents(teamId: string, batch: readonly OutboxEntry[]): Promise<TeamEventSendOutcome> {
    const access = this.options.openTeamAccess(teamId);
    if (!access) {
      // 팀을 아직 열지 못했다(잠김·로그아웃·키를 푸는 중). 팀 목록이 바뀌면 kick 이 깨운다.
      return "not-open";
    }
    if (!(await this.getHistoryLimits(access.lease))) {
      // 팀 기록을 모르는 서버 — 쌓아 두지 않는다.
      return "unsupported";
    }
    const key = base64ToBytes(access.teamKeyBase64);
    try {
      await this.options.api.appendTeamEvents(
        access.lease,
        teamId,
        batch.map((entry) => ({
          id: entry.eventId,
          createdAt: entry.createdAt,
          payload: sealTeamEventBody(key, teamId, entry.eventId, entry.body),
        })),
      );
      return "sent";
    } catch (error) {
      if (isTeamApiError(error, "team_not_found")) {
        // 팀에서 빠졌다. 팀 동기화가 곧 로컬 팀을 지운다.
        return "gone";
      }
      if (isTeamApiError(error) && error.status === 413) {
        // 앞단(또는 서버)의 본문 한도를 넘었다 — 대기열이 묶음을 줄이거나 그 줄을 버린다.
        return "too-large";
      }
      if (isTeamApiError(error) && error.status === 400) {
        // 서버가 이 묶음을 받을 수 없다고 답했다(형식 오류).
        return "rejected";
      }
      throw error;
    }
  }

  private outboxPath(): string | null {
    return this.directoryPath ? path.join(this.directoryPath, OUTBOX_FILE) : null;
  }

  private readOutbox(): OutboxFile {
    const filePath = this.outboxPath();
    if (!filePath || !existsSync(filePath)) {
      return { version: OUTBOX_VERSION, teams: {} };
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<OutboxFile>;
      if (parsed.version !== OUTBOX_VERSION || typeof parsed.teams !== "object" || !parsed.teams) {
        return { version: OUTBOX_VERSION, teams: {} };
      }
      return { version: OUTBOX_VERSION, teams: parsed.teams };
    } catch {
      return { version: OUTBOX_VERSION, teams: {} };
    }
  }

  private writeOutbox(teams: Readonly<Record<string, readonly OutboxEntry[]>>): void {
    const filePath = this.outboxPath();
    if (!filePath) {
      return;
    }
    try {
      if (!Object.values(teams).some((entries) => entries.length > 0)) {
        rmSync(filePath, { force: true });
        return;
      }
      mkdirSync(path.dirname(filePath), { recursive: true });
      const temporaryPath = `${filePath}.tmp`;
      writeFileSync(temporaryPath, JSON.stringify({ version: OUTBOX_VERSION, teams }), "utf8");
      renameSync(temporaryPath, filePath);
    } catch (error) {
      // 디스크가 막혀도 로컬 기록 쓰기는 이어간다. 메모리의 대기열은 그대로 보낸다.
      console.warn("[team-history] could not save the team activity queue", error);
    }
  }
}

function toActivityItem(event: RawTeamEvent, key: Uint8Array, teamId: string): TeamActivityItem {
  const item: TeamActivityItem = {
    seq: event.seq,
    id: event.id,
    source: event.source,
    authorUserId: event.authorUserId,
    authorEmail: event.authorEmail,
    createdAt: event.createdAt,
    receivedAt: event.receivedAt,
    activity: null,
    memberChange: null,
    unreadable: null,
  };
  if (event.source === "server") {
    try {
      item.memberChange = JSON.parse(event.payload) as TeamMemberChange;
    } catch {
      item.unreadable = "broken";
    }
    return item;
  }
  try {
    item.activity = openTeamEventBody<TeamActivityBody>(key, teamId, event.id, event.payload);
  } catch (error) {
    item.unreadable = isTeamCryptoError(error) && error.code === "unsupported-version" ? "unsupported-version" : "broken";
  }
  return item;
}
