/*
 * 볼트를 서버와 맞춘다 — 받고, 합치고, 올리고, 바뀌기를 기다린다. 개인·팀, 데스크톱·폰이 이 하나를 쓴다.
 *
 * - 오가는 것은 바뀐 기록뿐이다. 앱을 켠 뒤 처음 한 번만 통째로 받는다.
 * - 올린 뒤에는 늘 받는다. 볼트의 원본은 서버가 준 것만 된다 — 올린 답을 못 받았어도, 그 사이 다른 기기가 고쳤어도 같은 길이다.
 * - 바뀌었는지는 감시(GET /sync/watch) 하나로 안다. 서버가 주는 리비전을 받은 자리와 견줘 다른 볼트만 받는다.
 * - 로그는 기록을 다 맞춘 뒤에 이어서 맞춘다. 덧붙이기만 하는 것이라 새 줄만 오간다.
 * - 실패하면 기다렸다(길어야 1분) 처음부터 다시 한다. 로그인 만료, 열쇠가 바뀜, 앱이 낡음일 때만 멈춘다.
 *
 * 요청 보내기(로그인·토큰 갱신)는 플랫폼이 넘긴다. React Native 에서도 돌아야 하므로 Node·브라우저 전용 API 를 쓰지 않는다.
 */
import type { SyncRecord } from "../api";
import { parseTeamList, type TeamSummary } from "../team-api-types";
import { formatSyncRevisionEtag, parseSyncRevisionEtag, VAULT_EPOCH_HEADER } from "../vault";
import { SyncHttpError, SyncTimeoutError, type SyncHttpRequest, type SyncHttpResponse } from "./http";
import { isObject, type JsonObject } from "./json-merge";
import type { TeamActivityItem, TeamActivityQuery, TeamReplayStatus } from "./log-lines";
import { LogSync, type LoggedVault } from "./log-sync";
import { dataFloorHeaders } from "./older-apps";
import { halveBatches, pushBatchBytes, pushOrder, sentBytes, takeBatch } from "./push-batches";
import { openRecord, RecordCipherError } from "./record-cipher";
import { inSlices } from "./slices";
import { keyOf, markOf, type PendingRecord, type ReceivedRecord, type Vault, type VaultCursor } from "./vault";
import type { LogLink } from "./vault-logs";

/** 볼트 하나가 서버의 어디에 있고 무엇으로 잠기는가. */
export interface VaultLink {
  vault: Vault;
  keyBase64: string;
  /** 팀 볼트면 그 팀. 개인 볼트면 null. */
  teamId: string | null;
  /** 팀 안의 내 칸인가. 내 개인 열쇠로 잠그고 늘 통째로 받는다. */
  mine?: boolean;
  /** 이 볼트의 로그. 맞추지 않으면 없다. */
  log?: LogLink | null;
}

/** 멈춘 까닭. 셋 다 사용자가 무언가 해야 풀린다. */
export type SyncStop = "auth" | "keyChanged" | "outdated";

/** 그 팀만 멈춘 까닭 — 앱이 낡았거나, 팀 열쇠로 풀 수 없다. */
export type TeamStop = "outdated" | "unreadable";

/**
 * 서버가 받지 않은 고침 — 앞단의 본문 한도를 넘었거나(413), 잘못된 요청이라고 했거나(400), 받았다고 하고 담지 않았다(200, 그 종류를
 * 모르는 옛 서버다). 다시 고치면 다시 올려 본다.
 */
export interface RefusedRecord {
  link: VaultLink;
  kind: string;
  id: string;
  status: 413 | 400 | 200;
  bytes: number;
}

/** 너무 커서 올리지 못한 기록을 알릴 말의 재료 — 첫 기록의 이름과 크기, 그 밖의 수. 그런 기록이 없으면 null. */
export function describeTooLarge(records: readonly RefusedRecord[]): { name: string; size: string; others: number } | null {
  const [first, ...others] = records.filter(({ status }) => status === 413);
  if (!first) {
    return null;
  }
  const { link, kind, id, bytes } = first;
  const record = link.vault.get(kind, id);
  const name = [record?.label, record?.name].find((value) => typeof value === "string" && value.trim()) ?? id;
  const size = bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)}MB` : `${Math.ceil(bytes / 1024)}KB`;
  return { name: String(name), size, others: others.length };
}

export interface SyncTiming {
  /** 실패가 이어질 때 기다리는 시간. 마지막 값이 상한이다. */
  retryMs: readonly number[];
  /** 감시 하나의 상한. 서버가 붙잡는 시간(20~30초)에 여유를 더했다. */
  watchMs: number;
  /** 그 밖의 요청 하나의 상한. 실패가 이어지면 배로 늘린다 — 느린 연결로 큰 것을 받는 중일 수 있다. */
  requestMs: number;
  /** 감시가 이보다 빨리 끝나면 서버가 기다려 주지 않은 것이다. */
  quickMs: number;
  /** 감시를 모르는 옛 서버에서 받기 사이의 간격. */
  pollMs: number;
  /** 한 판에 로그를 맞추는 시간. 남은 것은 다음 판에 한다 — 오래 붙들면 다른 기기의 수정이 늦게 보인다. */
  logSliceMs: number;
  /** 늘 받아 두는 로그를 받는 간격. 로그는 감시가 알려 주지 않는다. */
  logPollMs: number;
}

export const SYNC_TIMING: SyncTiming = {
  retryMs: [1_000, 2_000, 5_000, 15_000, 30_000, 60_000],
  watchMs: 45_000,
  requestMs: 60_000,
  quickMs: 1_000,
  pollMs: 30_000,
  logSliceMs: 5_000,
  logPollMs: 60_000,
};

export interface VaultSyncOptions {
  /** 요청 하나. 토큰 붙이기와 갱신은 플랫폼이 한다. 갱신이 거절되면 401 을 돌려주고, 연결이 안 되면 던진다. */
  send(request: SyncHttpRequest): Promise<SyncHttpResponse>;
  /** 서버 주소 — 앞단이 받아 주는 본문 크기를 기억할 이름표다. */
  serverKey: string;
  /** 개인 볼트 열쇠의 세대. 세대가 없는 옛 볼트면 null. */
  epoch: number | null;
  /** 지금 맞출 볼트. 개인이 맨 앞이다. */
  links(): VaultLink[];
  /** 서버의 팀 목록을 적용한다 — 새 팀을 열고 빠진 팀을 지운다. 이 기기에서 팀을 쓰지 않으면 null. */
  applyTeams: ((teams: TeamSummary[]) => Promise<void>) | null;
  /** 할 일을 다 했다. 서버가 받지 않은 것은 refused() 에 남는다. */
  onIdle?(): void;
  /** 알릴 실패. 스스로 다시 한다. */
  onError?(error: unknown, link: VaultLink | null): void;
  onTeamStopped?(teamId: string, reason: TeamStop, error?: unknown): void;
  onStopped?(reason: SyncStop): void;
  /** 로그를 맞추지 못했다. 다음 판에 다시 하므로 사용자에게 알릴 것은 아니다. */
  onLogError?(error: unknown): void;
  timing?: Partial<SyncTiming>;
}

class StopError extends Error {
  constructor(readonly reason: SyncStop) {
    super(reason);
  }
}
/** 알릴 것 없이 쉬었다 다시 한다. */
class RetryError extends Error {}

interface WatchAnswer {
  revision?: unknown;
  teamsRevision?: unknown;
  teams?: Record<string, { revision?: unknown; privateRevision?: unknown } | undefined>;
  teamsState?: unknown;
}

/** 같은 고침을 이만큼 올리고 받아도 서버에 안 보이면 서버가 담지 않은 것이다. */
const PUSH_TRIES = 3;

export class VaultSync {
  private readonly timing: SyncTiming;
  private abort: AbortController | null = null;
  /** 받아 보아야 하는 볼트. all 이면 모두(팀 목록도). */
  private stale: { all: boolean; teams: boolean; vaults: Set<Vault> } = { all: true, teams: true, vaults: new Set() };
  /** 도는 사이 무언가 바뀌었다 — 기다리지 않고 한 번 더 돈다. */
  private woken = false;
  private interrupt: (() => void) | null = null;
  /** 모두 받아 보는 판이 도는 중인가. */
  private refreshing = false;
  private idle = false;
  private waiters: Array<() => void> = [];
  private failures = 0;
  private teamsRevision: unknown = null;
  /** 서버가 준 팀 쪽 표식. 모르면 빈 글 — 서버가 바로 답한다. */
  private teamsState = "";
  /** 마지막 감시가 알려 준 개인 리비전 — ETag 를 지우는 앞단 뒤의 옛 서버에서 받은 자리로 쓴다. */
  private watched: number | null = null;
  /** 멈춘 팀의 볼트 → 멈출 때의 열쇠. 열쇠가 바뀌면 다시 한다. */
  private readonly stopped = new Map<Vault, string>();
  /** 서버가 받지 않은 고침. 다시 고치거나 서버의 것이 바뀔 때까지 올리지 않는다. */
  private readonly notTaken = new Map<string, RefusedRecord & { version: string }>();
  private readonly logs: LogSync;
  private logWaiters: Array<() => void> = [];

  constructor(private readonly options: VaultSyncOptions) {
    this.timing = { ...SYNC_TIMING, ...options.timing };
    this.logs = new LogSync({
      serverKey: options.serverKey,
      epoch: options.epoch,
      pollMs: this.timing.logPollMs,
      send: (request) => this.send(request),
      failure: (status, link) => this.failure(status, link),
    });
  }

  start(): void {
    if (!this.abort) {
      this.abort = new AbortController();
      void this.run(this.abort.signal);
    }
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
    this.interrupt?.();
    this.release();
    this.releaseLogs();
  }

  /** 이 기기에서 고쳤다 — 기다리던 것을 끊고 올린다. */
  push(): void {
    this.woken = true;
    this.idle = false;
    this.interrupt?.();
  }

  /** 다시 연결됐거나 앱이 앞으로 왔다 — 모두 받아 본다. 이미 그러는 중이면 그것으로 된다: 그 뒤에 바뀐 것은 감시가 알려 준다. */
  refresh(): void {
    if (!this.refreshing) {
      this.stale.all = true;
      this.push();
    }
  }

  /** 할 일을 다 하거나, 이번 판이 실패하거나, 멈추면 풀린다. */
  settled(): Promise<void> {
    return !this.abort || this.idle ? Promise.resolve() : new Promise((resolve) => this.waiters.push(resolve));
  }

  /** 화면에 보일 로그. 새 줄까지 받아 보고 준다. */
  readLog(link: LoggedVault, query: TeamActivityQuery): Promise<TeamActivityItem[]> {
    return this.logs.read(link, query);
  }

  replayStatuses(link: LoggedVault, recordingIds: readonly string[]): Promise<TeamReplayStatus[]> {
    return this.logs.replayStatuses(link, recordingIds);
  }

  /** 서버가 받지 않아 이 기기에만 있는 것. */
  refused(): RefusedRecord[] {
    return [...this.notTaken.values()].filter(({ link, kind, id, version }) => versionOf(link.vault, kind, id) === version);
  }

  // ── 돌기 ─────────────────────────────────────────────────────────────────

  private async run(signal: AbortSignal): Promise<void> {
    /** 서버가 불렀는데 새로 받은 것이 없던 횟수. 늘수록 오래 쉰다 — 앞단이나 서버가 어긋난 것이다. */
    let spins = 0;
    while (!signal.aborted) {
      try {
        const before = this.position();
        this.woken = false;
        this.refreshing = this.stale.all;
        const failure = await this.pass(signal);
        this.refreshing = false;
        if (signal.aborted) return;
        if (!failure) {
          this.failures = 0;
          if (this.woken) continue;
          this.idle = true;
          this.options.onIdle?.();
        }
        this.release();
        await this.syncLogs(signal);
        if (failure) throw failure;
        if (this.woken) continue;
        const started = Date.now();
        await this.watch(signal);
        this.idle = false;
        const quick = !this.woken && Date.now() - started < this.timing.quickMs;
        spins = quick && this.position() === before ? spins + 1 : 0;
        if (spins > 0) await this.pause(this.delay(spins));
      } catch (error) {
        this.refreshing = false;
        if (signal.aborted) return;
        if (error instanceof StopError) {
          this.stop();
          this.options.onStopped?.(error.reason);
          return;
        }
        if (!(error instanceof RetryError)) this.options.onError?.(error, null);
        this.release();
        this.failures += 1;
        await this.pause(this.delay(this.failures));
        this.stale.all = true;
      }
    }
  }

  private release(): void {
    const waiters = this.waiters;
    this.waiters = [];
    waiters.forEach((resolve) => resolve());
  }

  private releaseLogs(): void {
    const waiters = this.logWaiters;
    this.logWaiters = [];
    waiters.forEach((resolve) => resolve());
  }

  private delay(times: number): number {
    const { retryMs } = this.timing;
    return retryMs[Math.min(times, retryMs.length) - 1];
  }

  /** 어디까지 받았나 — 새로 받은 것이 있는지 견줄 때 쓴다. */
  private position(): string {
    return JSON.stringify([this.teamsRevision, ...this.options.links().map(({ vault }) => vault.cursor)]);
  }

  /** 볼트를 한 번씩 맞춘다. 팀 하나의 실패는 다른 볼트를 막지 않는다 — 다 하고 나서 그 실패를 돌려준다. */
  private async pass(signal: AbortSignal): Promise<unknown> {
    const { all, teams, vaults } = this.stale;
    this.stale = { all: false, teams: false, vaults: new Set() };
    let failure: unknown = null;
    if (all || teams) {
      await this.refreshTeams().catch((error) => {
        if (error instanceof StopError) throw error;
        failure = error;
      });
    }
    for (const link of this.options.links()) {
      if (signal.aborted) return null;
      if (this.stopped.get(link.vault) === link.keyBase64) continue;
      try {
        if (all || vaults.has(link.vault) || !link.vault.complete) await this.pull(link, signal);
        await this.pushPending(link, signal);
      } catch (error) {
        if (link.teamId === null || error instanceof StopError) throw error;
        if (!(error instanceof RetryError)) this.options.onError?.(error, link);
        failure ??= new RetryError();
      }
    }
    return failure;
  }

  // ── 받기 ─────────────────────────────────────────────────────────────────

  private async refreshTeams(): Promise<void> {
    if (!this.options.applyTeams) return;
    const { status, body } = await this.send({ method: "GET", path: "/teams" });
    if (status === 404) return; // 팀을 모르는 옛 서버
    if (status !== 200) throw this.failure(status, null);
    await this.options.applyTeams(parseTeamList(body));
    this.teamsRevision = (body as { teamsRevision?: unknown }).teamsRevision ?? null;
  }

  private async pull(link: VaultLink, signal: AbortSignal): Promise<void> {
    const { vault } = link;
    const epoch = link.teamId === null ? this.options.epoch : null;
    const known = vault.complete && vault.cursor?.epoch === epoch ? vault.cursor.revision : null;
    const query = link.mine ? "" : `?since=${known ?? ""}${link.teamId === null ? `&epoch=${epoch ?? ""}` : ""}`;
    const response = await this.send({
      method: "GET",
      path: pathOf(link) + query,
      headers: known === null ? {} : { "If-None-Match": formatSyncRevisionEtag(known) },
    });
    if (response.status === 304 && known !== null) return;
    if (response.status !== 200) throw this.failure(response.status, link);
    const { records, full, revision } = this.readAnswer(response, link);
    const cursor: VaultCursor | null = revision === null ? null : { revision, epoch };
    const present = new Set(Object.entries(records).flatMap(([kind, list]) => list.map(({ id }) => keyOf(kind, id))));
    const opened = await this.open(link, records);
    if (!signal.aborted) vault.receive({ records: opened, full, cursor }, present);
  }

  /** 새 서버의 답(바뀐 것만)이거나, 옛 서버와 내 칸의 답(종류마다의 목록)이다. */
  private readAnswer({ body, etag }: SyncHttpResponse, link: VaultLink) {
    const answer = body as { revision?: unknown; full?: unknown; records?: unknown } | null;
    if (typeof answer?.revision === "number" && typeof answer.full === "boolean" && isObject(answer.records)) {
      return { records: listsOf(answer.records), full: answer.full, revision: answer.revision };
    }
    // 앞단이 200 으로 다른 것을 돌려준 것이다. 빈 볼트로 읽으면 안 된다.
    if (!isObject(body)) throw new SyncHttpError(200);
    const revision = parseSyncRevisionEtag(etag) ?? (link.teamId === null ? this.watched : null);
    return { records: listsOf(body), full: true, revision };
  }

  /** 새로 온 것만 푼다. 하나라도 풀 수 없으면 아무것도 놓지 않는다. */
  private async open({ vault, keyBase64, teamId, mine }: VaultLink, records: Record<string, SyncRecord[]>): Promise<ReceivedRecord[]> {
    const fresh = Object.entries(records).flatMap(([kind, list]) =>
      list.filter((record) => !vault.has(kind, record)).map((record) => ({ kind, record })),
    );
    try {
      return await inSlices(fresh, ({ kind, record }) => ({
        kind,
        id: record.id,
        at: record.updated_at,
        value: record.deleted_at ? null : (openRecord(record.encrypted_payload, keyBase64) as JsonObject),
        mark: markOf(record),
      }));
    } catch (error) {
      if (!(error instanceof RecordCipherError)) throw error;
      if (teamId === null || mine) throw new StopError("keyChanged");
      this.stopTeam(teamId, "unreadable", error);
      throw new RetryError();
    }
  }

  // ── 올리기 ────────────────────────────────────────────────────────────────

  private async pushPending(link: VaultLink, signal: AbortSignal): Promise<void> {
    const tries = new Map<string, number>();
    while (!signal.aborted) {
      const pending = link.vault.pending().filter(({ kind, id }) => {
        const version = versionOf(link.vault, kind, id);
        if (this.notTaken.get(keyIn(link, kind, id))?.version === version) return false;
        const tried = tries.get(version) ?? 0;
        tries.set(version, tried + 1);
        if (tried === PUSH_TRIES) this.notTaken.set(keyIn(link, kind, id), { link, kind, id, status: 200, bytes: 0, version });
        return tried < PUSH_TRIES;
      });
      if (pending.length === 0) return;
      await this.pushOnce(link, pending);
      if (!signal.aborted) await this.pull(link, signal);
    }
  }

  private async pushOnce(link: VaultLink, pending: readonly PendingRecord[]): Promise<void> {
    const { serverKey } = this.options;
    const items = await inSlices(pending, (item) => ({ ...item, sealed: link.vault.seal(item, link.keyBase64) }));
    link.vault.noteSending(items);
    let rest = pushOrder(
      items.map(({ kind, id, sealed: record }) => ({ kind, record, bytes: sentBytes(record), version: versionOf(link.vault, kind, id) })),
    );
    while (rest.length > 0) {
      const batch = takeBatch(rest, pushBatchBytes(serverKey));
      const body: Record<string, SyncRecord[]> = {};
      batch.forEach(({ kind, record }) => (body[kind] ??= []).push(record));
      const { status } = await this.send({ method: link.mine ? "PUT" : "POST", path: pathOf(link), headers: this.pushHeaders(link), body });
      if (status === 413 && batch.length > 1) {
        halveBatches(serverKey, batch);
        continue;
      }
      if (status === 413 || status === 400) {
        batch.forEach(({ kind, record: { id }, bytes, version }) =>
          this.notTaken.set(keyIn(link, kind, id), { link, kind, id, status, bytes, version }),
        );
      } else if (status < 200 || status >= 300) {
        throw this.failure(status, link);
      }
      rest = rest.slice(batch.length);
    }
  }

  private pushHeaders({ vault, teamId, mine }: VaultLink): Record<string, string> {
    const { epoch } = this.options;
    const isPersonalKey = teamId === null || mine;
    return {
      ...(isPersonalKey && epoch !== null ? { [VAULT_EPOCH_HEADER]: String(epoch) } : {}),
      ...(mine ? {} : dataFloorHeaders(vault, teamId !== null)),
    };
  }

  // ── 로그 ─────────────────────────────────────────────────────────────────

  /** 급하지 않은 것이라 잠깐씩만 한다. 남은 것과 하지 못한 것은 다음 판에 한다 — 길어야 감시 하나 뒤다. */
  private async syncLogs(signal: AbortSignal): Promise<void> {
    const until = Date.now() + this.timing.logSliceMs;
    const isOver = () => signal.aborted || this.woken || Date.now() > until;
    for (const link of this.options.links()) {
      if (!hasLog(link) || this.stopped.get(link.vault) === link.keyBase64 || isOver()) continue;
      try {
        await this.logs.sync(link, isOver);
      } catch (error) {
        if (error instanceof StopError) throw error;
        if (!signal.aborted) this.options.onLogError?.(error);
      }
    }
    this.releaseLogs();
  }

  /** 이번 판의 로그까지 맞추면 풀린다. */
  logsSettled(): Promise<void> {
    return this.abort ? new Promise((resolve) => this.logWaiters.push(resolve)) : Promise.resolve();
  }

  // ── 기다리기 ───────────────────────────────────────────────────────────────

  /** 서버가 바뀌었다고 하거나, 시간이 다 되거나, 깨울 때까지 기다린다. */
  private async watch(signal: AbortSignal): Promise<void> {
    const withTeams = this.options.applyTeams !== null;
    const { cursor } = this.options.links()[0].vault;
    const controller = new AbortController();
    this.interrupt = () => controller.abort();
    let response: SyncHttpResponse;
    try {
      response = await this.request(
        {
          method: "GET",
          path: withTeams ? `/sync/watch?teams=${encodeURIComponent(this.teamsState)}` : "/sync/watch",
          headers: cursor ? { "If-None-Match": formatSyncRevisionEtag(cursor.revision) } : {},
        },
        this.timing.watchMs,
        controller,
      );
    } catch (error) {
      // 답 없이 끝난 감시는 바뀐 것이 없는 것과 같다 — 연결이 조용히 죽었으면 다시 붙는다.
      if (this.woken || signal.aborted || error instanceof SyncTimeoutError) return;
      throw error;
    } finally {
      this.interrupt = null;
    }
    if (response.status === 304) return;
    if (response.status === 404) {
      await this.pause(this.timing.pollMs);
      this.stale.vaults.add(this.options.links()[0].vault);
      return;
    }
    if (response.status !== 200) throw this.failure(response.status, null);
    this.compare(response.body as WatchAnswer);
  }

  /** 서버의 리비전을 받은 자리와 견줘, 다른 볼트를 받게 한다. */
  private compare(answer: WatchAnswer): void {
    const knowsTeams = typeof answer.teamsState === "string";
    if (typeof answer.revision === "number") this.watched = answer.revision;
    for (const { vault, teamId, mine } of this.options.links()) {
      const team = teamId === null ? null : answer.teams?.[teamId];
      // 팀을 모르는 서버이거나 이 팀에서 빠졌다. 빠진 것은 팀 목록이 바뀌었다는 것으로 안다.
      if (teamId !== null && !team) continue;
      const revision = team ? (mine ? team.privateRevision : team.revision) : answer.revision;
      if (vault.cursor?.revision !== revision) this.stale.vaults.add(vault);
    }
    if (knowsTeams) {
      if (answer.teamsRevision !== this.teamsRevision) this.stale.teams = true;
      this.teamsState = answer.teamsState as string;
    }
  }

  // ── 요청 ──────────────────────────────────────────────────────────────────

  private send(request: SyncHttpRequest): Promise<SyncHttpResponse> {
    return this.request(request, this.timing.requestMs * Math.min(2 ** this.failures, 5), new AbortController());
  }

  private async request(request: SyncHttpRequest, limitMs: number, controller: AbortController): Promise<SyncHttpResponse> {
    const parent = this.abort?.signal;
    const cancel = () => controller.abort();
    parent?.addEventListener("abort", cancel);
    if (!parent || parent.aborted) cancel();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const overdue = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new SyncTimeoutError());
        cancel();
      }, limitMs);
    });
    try {
      return await Promise.race([this.options.send({ ...request, signal: controller.signal }), overdue]);
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", cancel);
    }
  }

  private failure(status: number, link: VaultLink | null): Error {
    const team = link?.teamId ?? null;
    if (status === 401) return new StopError("auth");
    if (status === 409 && (team === null || link?.mine)) return new StopError("keyChanged");
    if (status === 426) {
      if (team === null) return new StopError("outdated");
      this.stopTeam(team, "outdated");
      return new RetryError();
    }
    if (team !== null && (status === 403 || status === 404)) {
      // 팀에서 빠졌거나 역할이 바뀌었다 — 팀 목록이 알려 준다.
      this.stale.teams = true;
      return new RetryError();
    }
    return new SyncHttpError(status);
  }

  private stopTeam(teamId: string, reason: TeamStop, error?: unknown): void {
    this.options.links().forEach((link) => link.teamId === teamId && this.stopped.set(link.vault, link.keyBase64));
    this.options.onTeamStopped?.(teamId, reason, error);
  }

  /** 끊을 수 있는 기다림. */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.interrupt = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.interrupt = done;
      if (!this.abort) done();
    });
  }
}

/** 무엇을 무엇 위에 고친 것인가. 다시 고치거나 서버의 것이 바뀌면 달라진다. */
function versionOf(vault: Vault, kind: string, id: string): string {
  const record = vault.record(kind, id);
  return JSON.stringify([kind, id, record?.edit?.at, record?.at]);
}

function hasLog(link: VaultLink): link is LoggedVault {
  return Boolean(link.log);
}

function keyIn(link: VaultLink, kind: string, id: string): string {
  return `${pathOf(link)}\0${keyOf(kind, id)}`;
}

function pathOf({ teamId, mine }: VaultLink): string {
  return teamId === null ? "/sync" : `/teams/${encodeURIComponent(teamId)}/${mine ? "me" : "sync"}`;
}

/** 종류마다의 목록만 남긴다. */
function listsOf(body: Record<string, unknown>): Record<string, SyncRecord[]> {
  return Object.fromEntries(Object.entries(body).filter(([, list]) => Array.isArray(list))) as Record<string, SyncRecord[]>;
}
