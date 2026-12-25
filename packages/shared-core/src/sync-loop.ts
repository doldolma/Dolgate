// 동기화 루프 — 감지 → 받기 → 올리기의 되풀이 하나. 데스크톱·폰, 개인·팀 볼트가 함께 쓴다.
//
// 볼트(개인, 팀마다 팀 칸·내 칸)마다 기억하는 것은 커서(받은 리비전)와 대기열(못 올린 로컬 변경)뿐이다. 한 볼트를 맞추는 일은
// 커서 뒤에 바뀐 것 받기 → 적용(커서와 함께 저장) → 대기열 올리기다. 감시로 다 받은 상태면 받기를 건너뛰고 바로 올린다. 감지는
// 감시(GET /sync/watch?teams=) 하나다 — 서버가 주는 리비전을 커서와 견줘 다른 볼트만 맞춘다. 팀 목록 리비전이 다르면 팀 목록
// (GET /teams)을 다시 읽는다.
//
// 저장도 같은 차례다(pull, 저장, push). 레코드는 통째로 올리고 나중에 쓴 쪽이 이기므로, 못 받은 것이 있는 채로 옛 내용 위에 저장하면
// 다른 기기가 고친 것이 사라진다. 그래서 저장하는 곳은 먼저 pullBeforeSave 를 기다린다.
//
// 실패는 기다렸다(최대 1분) 처음부터 다시 — 모든 볼트와 팀 목록을 한 번 맞춘다. 멈추는 것은 로그인 만료·볼트 키 바뀜·앱이 낡음
// 뿐이고, 팀에서 빠지면 팀 목록에서 사라진 것으로 안다. 옛 서버는 since·teams 값을 모르고 통째·개인만 답한다 — 같은 길로 받는다.
//
// 저장·암호·요청(인증)은 플랫폼이 넘긴다. React Native 에서도 돌아야 하므로 Node·브라우저 전용 API 를 쓰지 않는다.

import type { SyncRecord } from "./api";
import { isPushableSyncRecord, type SyncOutboxEntry } from "./sync-loop-merge";
import { pushSyncRecordsInBatches, type SyncPushEntry } from "./sync-push-batches";
import { parseTeamList, type RawTeamSummary, type TeamSummary } from "./team-api-types";
import { canEditTeamVault } from "./team-roles";
import { formatSyncRevisionEtag, parseSyncRevisionEtag } from "./vault";

export type SyncVault = { kind: "personal" } | { kind: "team"; teamId: string } | { kind: "teamMine"; teamId: string };

export const PERSONAL_VAULT: SyncVault = { kind: "personal" };

export function syncVaultKey(vault: SyncVault): string {
  return vault.kind === "personal" ? "personal" : `${vault.kind}:${vault.teamId}`;
}

/** 마지막으로 적용한 서버 리비전. 개인 볼트는 그 리비전을 받은 볼트 세대도 든다 — 세대가 바뀌면 이어 받을 수 없다. */
export interface SyncCursor {
  revision: number;
  epoch: number | null;
}

/** 받은 것 하나 — 적용할 레코드와, 적용한 뒤 저장할 커서. */
export interface SyncRemoteAnswer {
  records: Record<string, SyncRecord[]>;
  /** 통째 답(처음, 옛 서버, 서버가 바뀐 것만 줄 수 없을 때) — 답에 없는 로컬 레코드는 서버에 없는 것이다. */
  full: boolean;
  cursor: SyncCursor | null;
}

export interface SyncHttpRequest {
  method: "GET" | "POST" | "PUT";
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}

export interface SyncHttpResponse {
  status: number;
  etag: string | null;
  body: unknown;
}

/** 루프가 멈춘 까닭. 로그인 만료·볼트 키 바뀜은 루프 전체가, 앱이 낡음은 그 볼트만(감시가 막히면 전체가) 멈춘다. */
export type SyncStop =
  | { reason: "auth" }
  | { reason: "keyChanged" }
  | { reason: "outdated"; vault: SyncVault };

/** 플랫폼이 던지면 루프가 멈춘다 — 예: 받은 레코드를 지금 볼트 키로 풀 수 없다(다른 기기에서 동기화 암호를 바꿈). */
export class SyncStopError extends Error {
  constructor(readonly stop: SyncStop) {
    super(`sync stopped: ${stop.reason}`);
    this.name = "SyncStopError";
  }
}

/** 서버가 레코드를 받지 않았다(400·403) — 그 묶음은 버리고 서버 것을 따른다. */
export class SyncRejectedError extends Error {
  constructor(
    readonly vault: SyncVault,
    readonly status: number,
    readonly records: Array<{ kind: string; id: string }>,
  ) {
    super(`sync push rejected: ${status}`);
    this.name = "SyncRejectedError";
  }
}

/** 레코드 하나가 앞단 본문 한도를 넘어 올릴 수 없다 — 대기열에서 빼고 알린다(내용을 바꾸면 다시 올린다). */
export class SyncTooLargeError extends Error {
  constructor(
    readonly vault: SyncVault,
    readonly records: Array<{ kind: string; id: string; bytes: number }>,
  ) {
    super("sync record too large");
    this.name = "SyncTooLargeError";
  }
}

/** 일시 실패(연결·5xx·429 등) — 기다렸다 다시 한다. */
export class SyncHttpError extends Error {
  constructor(readonly status: number) {
    super(`sync request failed: ${status}`);
    this.name = "SyncHttpError";
  }
}

/** 요청의 답이 제때 오지 않아 끊었다 — 일시 실패와 같다. 글은 비워 둔다: 화면은 저마다의 '동기화하지 못했다' 문구를 쓴다. */
export class SyncTimeoutError extends Error {
  constructor() {
    super("");
    this.name = "SyncTimeoutError";
  }
}

class TeamGoneError extends Error {}
class RetryTeamsError extends Error {}
class OutdatedError extends Error {}

export interface SyncLoopPorts {
  /** 요청 하나. 토큰 붙이기·갱신과 앱 이름·버전 헤더는 플랫폼이 한다(갱신에 실패하면 401 을 돌려준다). 연결이 안 되면 던진다. */
  send(request: SyncHttpRequest): Promise<SyncHttpResponse>;
  /** 지금 연 개인 볼트 키의 세대. 세대가 없는 옛 볼트면 null — 그때 서버는 늘 통째로 답한다(바뀌지 않았으면 304). */
  personalEpoch(): number | null;
  cursor(vault: SyncVault): Promise<SyncCursor | null>;
  outbox(vault: SyncVault): Promise<SyncOutboxEntry[]>;
  /** 올릴 레코드(암호문)를 로컬 값으로 만든다. 로컬에 없으면 null — 그 줄은 버린다. */
  build(vault: SyncVault, kind: string, id: string): Promise<SyncRecord | null>;
  /** 서버가 받은 줄을 대기열에서 뺀다(removeSentSyncOutbox — 그 사이 다시 고친 줄은 남는다). */
  markSent(vault: SyncVault, sent: SyncOutboxEntry[]): Promise<void>;
  /**
   * 받은 것을 적용하고 커서를 함께 저장한다 — mergeRemoteRecords 로 정해 한 번에. 로컬이 바뀌었으면 true. 지금 볼트 키로 풀 수
   * 없으면 SyncStopError({reason: "keyChanged"}) 를 던진다.
   */
  applyRemote(vault: SyncVault, answer: SyncRemoteAnswer, writable: boolean): Promise<boolean>;
  /** 팀 목록을 적용한다(저장, 팀 키 풀기, 빠진 팀의 로컬 데이터 지우기). 키를 풀어 열 수 있는 팀의 ID 를 돌려준다. */
  applyTeams(teams: TeamSummary[]): Promise<string[]>;
  /** 올릴 때 덧붙일 헤더(데이터 수준 등). */
  pushHeaders?(vault: SyncVault): Record<string, string>;
  /** 받은 것으로 그 볼트의 로컬이 바뀌었다. */
  onChanged?(vault: SyncVault): void;
  /** 한 번 맞추기를 마쳤고 남은 일이 없다(화면의 '맞춤' 표시·마지막 성공 시각). */
  onIdle?(): void;
  onStopped?(stop: SyncStop): void;
  /** 알릴 실패(거절·너무 큼·일시 실패) — 기록·안내용. 루프는 스스로 이어 간다. */
  onError?(error: unknown, vault: SyncVault | null): void;
}

export interface SyncLoopTiming {
  /** 실패가 이어질 때 기다리는 시간(마지막 값이 상한). */
  retryMs: readonly number[];
  /** 감시 요청 하나의 상한 — 서버 대기(20~30초)에 여유를 더했다. 넘으면 연결이 조용히 죽은 것으로 보고 다시 붙는다. */
  watchTimeoutMs: number;
  /** 받기·올리기·팀 목록 요청 하나의 상한. 넘으면 끊고 다시 한다 — 답이 오지 않는 요청 하나가 동기화를 통째로 세우지 않게. */
  requestTimeoutMs: number;
  /** 감시가 이보다 빨리, 바뀐 것 없이 끝나면 서버가 기다려 주지 않는 것이다 — 다음 감시를 늦춘다. */
  quickAnswerMs: number;
  /** 감시를 모르는 아주 옛 서버(404)에서 받기 사이 간격. */
  noWatchPollMs: number;
  /**
   * '바뀜'이라고 해서 돌았는데 새로 받은 것이 없을 때, 또 돌기 전에 쉬는 시간. 서버(또는 앞단)가 어긋난 것이다(감시가 늘 '바뀜',
   * 올린 것을 받기가 돌려주지 않음). 새로 받은 것이 있으면 쉬지 않는다 — 다른 기기가 연달아 고치는 동안 받기를 늦추면 그동안 옛
   * 내용을 들고 있게 되고, 그 위에 저장한 것이 남의 수정을 덮는다.
   */
  noProgressMs: number;
}

export const SYNC_LOOP_TIMING: SyncLoopTiming = {
  retryMs: [1_000, 2_000, 5_000, 15_000, 30_000, 60_000],
  watchTimeoutMs: 45_000,
  requestTimeoutMs: 60_000,
  quickAnswerMs: 1_000,
  noWatchPollMs: 30_000,
  noProgressMs: 1_000,
};

export interface SyncLoopOptions extends SyncLoopPorts {
  /** 줄인 올리기 묶음 크기를 기억할 열쇠 — 서버 주소. */
  serverKey: string;
  timing?: Partial<SyncLoopTiming>;
  /**
   * 이 기기에서 팀을 쓰는가(개발자 모드). 거짓이면 팀을 모르는 옛 서버를 대하듯 한다 — 팀 목록을 읽지 않고, 감시는 개인 것만
   * 기다리며, 로컬 팀 데이터는 지우지 않고 맞추지도 않는다. 판마다 다시 보므로 바뀐 뒤 깨우면(wake) 바로 따른다. 없으면 쓴다.
   */
  teamsEnabled?: () => boolean;
}

export type SyncWakeReason = "localEdit" | "reconnect" | "foreground";

export interface SyncLoop {
  start(): void;
  stop(): void;
  /** 로컬 편집(그 볼트만) · 다시 연결 · 앞으로 옴(전부). 기다리던 감시·재시도를 끊고 바로 맞춘다. */
  wake(reason: SyncWakeReason, vault?: SyncVault): void;
  /** 할 일을 다 하고 감시를 기다리기 시작하면(또는 멈추면) 풀린다. 판이 실패하면 다시 하기를 기다리기 전에 풀린다. */
  settled(): Promise<void>;
  /** 못 받은 것이 있으면 받을 때까지 기다린다. 다 받은 상태거나 멈춰 있으면 바로, 연결이 안 되면 그 판이 실패하는 대로 풀린다. */
  catchUp(): Promise<void>;
}

/** 요청 상한을 늘릴 때의 끝(처음 상한의 배수) — 1분이 5분까지 간다. */
const REQUEST_LIMIT_GROWTH = 5;

/** 저장하기 전에 못 받은 것을 기다리는 상한 — 답이 없는 서버 때문에 저장이 멈추지 않게 한다. */
const PULL_BEFORE_SAVE_MS = 2_000;

/**
 * 저장하기 전에 부른다(pull, 저장, push). 기록은 통째로 올리므로 옛 내용 위에 저장하면 다른 기기가 고친 것을 덮는다 — 못 받은
 * 것이 있으면 먼저 받는다. 길어야 2초 기다리고, 그 뒤나 받지 못했을 때는 그대로 저장하게 둔다(이어지면 올라간다). starting 은
 * 막 띄운 루프가 돌기 시작하기까지다.
 */
export async function pullBeforeSave(loop: SyncLoop | null, starting: Promise<unknown>): Promise<void> {
  if (!loop) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, PULL_BEFORE_SAVE_MS);
  });
  await Promise.race([starting.then(() => loop.catchUp()).catch(() => undefined), limit]);
  clearTimeout(timer);
}

interface OpenTeam {
  writable: boolean;
}

interface WatchAnswer {
  revision?: unknown;
  teamsRevision?: unknown;
  teams?: Record<string, { revision?: unknown; privateRevision?: unknown } | undefined>;
  teamsState?: unknown;
}

function isOk(status: number): boolean {
  return status >= 200 && status < 300;
}

function errorCode(body: unknown): string | null {
  const code = (body as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

function vaultPath(vault: SyncVault): string {
  if (vault.kind === "personal") {
    return "/sync";
  }
  const team = `/teams/${encodeURIComponent(vault.teamId)}`;
  return vault.kind === "team" ? `${team}/sync` : `${team}/me`;
}

/** 통째 답(종류 → 레코드)에서 레코드 배열만 남긴다. */
function snapshotRecords(body: unknown): Record<string, SyncRecord[]> {
  const records: Record<string, SyncRecord[]> = {};
  for (const [kind, value] of Object.entries((body ?? {}) as Record<string, unknown>)) {
    if (Array.isArray(value)) {
      records[kind] = value as SyncRecord[];
    }
  }
  return records;
}

function isChangesAnswer(body: unknown): body is { revision: number; full: boolean; records: Record<string, SyncRecord[]> } {
  const candidate = body as { revision?: unknown; full?: unknown; records?: unknown } | null;
  return (
    typeof candidate?.revision === "number" &&
    typeof candidate.full === "boolean" &&
    typeof candidate.records === "object" &&
    candidate.records !== null
  );
}

export function createSyncLoop(options: SyncLoopOptions): SyncLoop {
  const timing: SyncLoopTiming = { ...SYNC_LOOP_TIMING, ...options.timing };
  const teamsEnabled = options.teamsEnabled ?? (() => true);
  let running = false;
  let generation = 0;
  let runAbort: AbortController | null = null;

  let openTeams = new Map<string, OpenTeam>();
  let teamsRevision: number | null = null;
  /** 서버가 준 팀 쪽 표 — 다 맞춘 뒤에만 바꾼다. 모르면 빈 값(서버가 바로 답한다). */
  let teamsState = "";
  let nextTeamsState: string | null = null;
  /** 마지막 감시 답의 개인 리비전 — ETag 를 지우는 앞단 뒤의 옛 서버에서 통째 답의 커서로 쓴다(그보다 옛것일 수는 없다). */
  let watchRevision: number | null = null;
  const outdated = new Set<string>();
  /** 다음 받기를 통째로 할 볼트 — 쓸 수 있던 팀에서 읽기 전용이 되면 서버 것으로 되돌린다. */
  const forceFull = new Set<string>();

  let dirtyAll = true;
  let dirtyTeams = false;
  const dirtyVaults = new Map<string, SyncVault>();
  /** 로컬 편집으로만 깨운 볼트 — 올릴 것이 없었으면 받지 않는다(남의 변경은 감시가 알린다). */
  const editOnly = new Set<string>();
  /** 지금 기다림(감시·재시도)을 끊는다. wake·stop 이 부른다. */
  let interrupt: (() => void) | null = null;
  let settledWaiters: Array<() => void> = [];
  let isSettled = false;
  /** 못 받은 것이 있거나 최신인지 모른다 — 막 띄웠음, 끊김, 다시 연결·앞으로 옴, 감시가 '바뀜'이라고 답함, 감시하지 않고 쉼. */
  let behind = true;
  /** 이 기기가 깨웠다(로컬 편집·다시 연결·앞으로 옴·저장 전 받기) — 다음 판은 쉬지 않고 돈다. */
  let nudged = false;
  /** 이번 판에서 새로 받은 것이 있다(볼트의 새 리비전, 바뀐 팀 목록). */
  let advanced = false;
  /** 이번 판에서 올리고 받았는데도 올릴 것이 남았다. */
  let leftover = false;
  /** 지금 모든 볼트를 맞추는 판이 도는 중이다. */
  let coveringAll = false;
  /**
   * 상한을 넘긴 요청(방법·주소)마다 두 배로 늘려 둔 상한 — 죽은 연결이 아니라 느린 연결로 큰 것을 받는 중이었으면 다음에는 끝난다.
   * 그 요청이 처음 상한 안에 끝나면 지운다. 요청마다 따로 둔다 — 함께 두면 작은 요청이 끝날 때마다 되돌아가 큰 것을 끝내 못 받는다.
   */
  const requestLimits = new Map<string, number>();

  function hasDirty(): boolean {
    return dirtyAll || dirtyTeams || dirtyVaults.size > 0;
  }

  function markVault(vault: SyncVault): void {
    dirtyVaults.set(syncVaultKey(vault), vault);
    editOnly.delete(syncVaultKey(vault));
  }

  function settled(): Promise<void> {
    if (!running || (isSettled && !hasDirty())) {
      return Promise.resolve();
    }
    return new Promise((resolve) => settledWaiters.push(resolve));
  }

  /** 기다리는 쪽을 깨운다. 판이 실패했을 때도 부른다 — 다시 하기를 기다리는 동안 부른 쪽이 지금 상태(오류)를 보게. */
  function releaseWaiters(): void {
    const waiters = settledWaiters;
    settledWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  function releaseSettled(): void {
    isSettled = true;
    releaseWaiters();
  }

  function writable(vault: SyncVault): boolean {
    return vault.kind !== "team" || (openTeams.get(vault.teamId)?.writable ?? false);
  }

  function isOpen(vault: SyncVault): boolean {
    return vault.kind === "personal" || (teamsEnabled() && openTeams.has(vault.teamId));
  }

  function allVaults(): SyncVault[] {
    const vaults: SyncVault[] = [PERSONAL_VAULT];
    for (const teamId of openTeams.keys()) {
      vaults.push({ kind: "team", teamId }, { kind: "teamMine", teamId });
    }
    return vaults;
  }

  /** 끊을 수 있는 기다림. */
  function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (interrupt === done) {
          interrupt = null;
        }
        resolve();
      };
      const timer = setTimeout(done, ms);
      interrupt = done;
    });
  }

  function classify(response: SyncHttpResponse, vault: SyncVault | null): Error {
    const { status } = response;
    if (status === 401) {
      return new SyncStopError({ reason: "auth" });
    }
    if (status === 409 && vault?.kind !== "team") {
      return new SyncStopError({ reason: "keyChanged" });
    }
    if (status === 404 && vault && vault.kind !== "personal") {
      return new TeamGoneError();
    }
    if (status === 426) {
      return vault ? new OutdatedError() : new SyncStopError({ reason: "outdated", vault: PERSONAL_VAULT });
    }
    return new SyncHttpError(status);
  }

  async function send(request: SyncHttpRequest): Promise<SyncHttpResponse> {
    const controller = new AbortController();
    const parent = runAbort?.signal;
    const onParentAbort = () => controller.abort();
    parent?.addEventListener("abort", onParentAbort);
    if (parent?.aborted) {
      controller.abort();
    }
    const place = `${request.method} ${request.path.split("?")[0]}`;
    const limitMs = requestLimits.get(place) ?? timing.requestTimeoutMs;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const overdue = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        requestLimits.set(place, Math.min(limitMs * 2, timing.requestTimeoutMs * REQUEST_LIMIT_GROWTH));
        reject(new SyncTimeoutError());
        controller.abort();
      }, limitMs);
    });
    try {
      const response = await Promise.race([options.send({ ...request, signal: controller.signal }), overdue]);
      if (Date.now() - started < timing.requestTimeoutMs) {
        requestLimits.delete(place);
      }
      return response;
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    }
  }

  /** 팀 목록을 읽어 연다. coversAll 이면 이번 판이 모든 볼트를 돌므로 새로 연 팀을 따로 적지 않는다(같은 판에서 두 번 묻지 않게). */
  async function refreshTeams(alive: () => boolean, coversAll: boolean): Promise<void> {
    if (!teamsEnabled()) {
      // 이 기기는 팀을 끄고 있다(개발자 모드 꺼짐) — 팀을 모르는 옛 서버와 같게, 묻지 않는다.
      openTeams = new Map();
      teamsRevision = null;
      return;
    }
    const response = await send({ method: "GET", path: "/teams" });
    if (!alive() || !teamsEnabled()) return;
    if (response.status === 404) {
      // 팀을 모르는 옛 서버. 로컬 팀 데이터는 그대로 두고 맞추지 않는다.
      openTeams = new Map();
      teamsRevision = null;
      return;
    }
    if (!isOk(response.status)) {
      throw classify(response, null);
    }
    const body = response.body as { teams?: RawTeamSummary[]; teamsRevision?: unknown };
    const teams = parseTeamList(body);
    const opened = new Set(await options.applyTeams(teams));
    if (!alive() || !teamsEnabled()) return;
    const next = new Map<string, OpenTeam>();
    for (const team of teams) {
      if (!opened.has(team.id)) {
        continue;
      }
      const open: OpenTeam = { writable: canEditTeamVault(team.role) };
      const before = openTeams.get(team.id);
      if (!before) {
        advanced = true;
        if (!coversAll) {
          markVault({ kind: "team", teamId: team.id });
          markVault({ kind: "teamMine", teamId: team.id });
        }
      } else if (before.writable && !open.writable) {
        forceFull.add(syncVaultKey({ kind: "team", teamId: team.id }));
        if (!coversAll) {
          markVault({ kind: "team", teamId: team.id });
        }
      }
      next.set(team.id, open);
    }
    openTeams = next;
    const revision = typeof body.teamsRevision === "number" ? body.teamsRevision : null;
    if (revision !== teamsRevision) {
      advanced = true;
    }
    teamsRevision = revision;
  }

  async function sendBatch(vault: SyncVault, batch: Record<string, SyncRecord[]>): Promise<"sent" | "too-large"> {
    const headers: Record<string, string> = { ...options.pushHeaders?.(vault) };
    const epoch = options.personalEpoch();
    if (vault.kind !== "team" && epoch !== null) {
      headers["X-Dolgate-Vault-Epoch"] = String(epoch);
    }
    const response = await send({
      method: vault.kind === "teamMine" ? "PUT" : "POST",
      path: vaultPath(vault),
      headers,
      body: batch,
    });
    if (isOk(response.status)) {
      return "sent";
    }
    if (response.status === 413) {
      return "too-large";
    }
    if (response.status === 403 && vault.kind === "team") {
      // 목록을 받은 뒤 권한이 바뀌었을 수 있다. 다음 판에 권한을 확인하기 전에는 전송 완료로 처리하지 않는다.
      throw classify(response, vault);
    }
    if (response.status === 400 || response.status === 403) {
      const records = Object.entries(batch).flatMap(([kind, list]) => list.map((record) => ({ kind, id: record.id })));
      options.onError?.(new SyncRejectedError(vault, response.status, records), vault);
      return "sent";
    }
    throw classify(response, vault);
  }

  /** 대기열을 올린다. 서버에 보낸 묶음이 있으면 true. */
  async function push(vault: SyncVault, alive: () => boolean): Promise<boolean> {
    const entries = await options.outbox(vault);
    if (entries.length === 0 || !alive() || !isOpen(vault)) {
      return false;
    }
    if (!writable(vault)) {
      await options.markSent(vault, entries);
      return false;
    }
    const payload: Record<string, SyncRecord[]> = {};
    const byKey = new Map<string, SyncOutboxEntry>();
    // 로컬에 없어 만들 수 없는 줄과, 서버가 받지 않을 모양의 줄(옛 빌드가 남긴 것) — 보내지 않고 대기열에서 뺀다.
    const skipped: SyncOutboxEntry[] = [];
    let malformed = 0;
    for (const entry of entries) {
      const record: SyncRecord | null =
        entry.op === "delete"
          ? { id: entry.id, encrypted_payload: "", updated_at: entry.deletedAt, deleted_at: entry.deletedAt }
          : await options.build(vault, entry.kind, entry.id);
      if (!record || !isPushableSyncRecord(record)) {
        malformed += record ? 1 : 0;
        skipped.push(entry);
        continue;
      }
      (payload[entry.kind] ??= []).push(record);
      byKey.set(`${entry.kind}\0${entry.id}`, entry);
    }
    if (!alive()) {
      return false;
    }
    if (malformed > 0) {
      console.warn("[sync] dropped records the server would reject", { count: malformed });
    }
    if (skipped.length > 0) {
      await options.markSent(vault, skipped);
    }
    if (byKey.size === 0) {
      return false;
    }
    const entriesOf = (sent: SyncPushEntry[]) =>
      sent.flatMap((item) => byKey.get(`${item.kind}\0${item.record.id}`) ?? []);
    const result = await pushSyncRecordsInBatches(payload, {
      serverKey: options.serverKey,
      send: (batch) => sendBatch(vault, batch),
      onSent: async (sent) => {
        if (alive()) {
          await options.markSent(vault, entriesOf(sent));
        }
      },
    });
    if (result.tooLarge.length > 0 && alive()) {
      await options.markSent(vault, entriesOf(result.tooLarge));
      options.onError?.(
        new SyncTooLargeError(
          vault,
          result.tooLarge.map((item) => ({ kind: item.kind, id: item.record.id, bytes: item.bytes })),
        ),
        vault,
      );
    }
    return result.batches > 0;
  }

  async function pull(vault: SyncVault, alive: () => boolean): Promise<void> {
    const key = syncVaultKey(vault);
    const cursor = await options.cursor(vault);
    const epoch = vault.kind === "personal" ? options.personalEpoch() : null;
    const usable = cursor !== null && cursor.epoch === epoch && !forceFull.has(key);
    const headers: Record<string, string> = {};
    if (usable) {
      headers["If-None-Match"] = formatSyncRevisionEtag(cursor.revision);
    }
    const since = usable ? String(cursor.revision) : "";
    const path =
      vault.kind === "personal"
        ? `/sync?since=${since}&epoch=${epoch ?? ""}`
        : vault.kind === "team"
          ? `${vaultPath(vault)}?since=${since}`
          : vaultPath(vault);
    if (!alive() || !isOpen(vault)) return;
    const response = await send({ method: "GET", path, headers });
    if (response.status === 304) {
      if (!usable) throw new SyncHttpError(304);
      return;
    }
    if (!isOk(response.status)) {
      throw classify(response, vault);
    }
    let answer: SyncRemoteAnswer;
    if (isChangesAnswer(response.body)) {
      answer = {
        records: response.body.records,
        full: response.body.full,
        cursor: { revision: response.body.revision, epoch },
      };
    } else {
      const revision = parseSyncRevisionEtag(response.etag) ?? (vault.kind === "personal" ? watchRevision : null);
      answer = {
        records: snapshotRecords(response.body),
        full: true,
        cursor: revision === null ? null : { revision, epoch },
      };
    }
    if (!alive() || !isOpen(vault)) return;
    if (forceFull.has(key) && !answer.full) throw new Error("Expected a full team snapshot");
    const changed = await options.applyRemote(vault, answer, writable(vault));
    forceFull.delete(key);
    if (answer.cursor?.revision !== cursor?.revision) {
      advanced = true;
    }
    if (changed) {
      options.onChanged?.(vault);
    }
  }

  async function pass(alive: () => boolean): Promise<void> {
    const all = dirtyAll;
    const teams = dirtyTeams || all;
    const vaults = all ? null : [...dirtyVaults.values()];
    const onlyEdited = all ? new Set<string>() : new Set(editOnly);
    const stateAfter = nextTeamsState;
    const pullFirst = behind;
    dirtyAll = false;
    dirtyTeams = false;
    dirtyVaults.clear();
    editOnly.clear();
    nextTeamsState = null;

    let listFailure: { error: unknown } | undefined;
    let retry = false;
    if (teams) {
      try {
        await refreshTeams(alive, all);
      } catch (error) {
        if (error instanceof SyncStopError) throw error;
        listFailure = { error };
      }
    }

    for (const vault of vaults ?? allVaults()) {
      if (!alive()) {
        return;
      }
      if ((listFailure && vault.kind !== "personal") || !isOpen(vault) || outdated.has(syncVaultKey(vault))) {
        continue;
      }
      try {
        if (!writable(vault) && (await options.outbox(vault)).length > 0) {
          // 재시작 중 강등된 경우에도 서버 원본을 받기 전까지 미전송 변경을 보존한다.
          forceFull.add(syncVaultKey(vault));
        }
        const fresh = (await options.cursor(vault)) === null || forceFull.has(syncVaultKey(vault));
        const received = pullFirst || fresh;
        if (received) {
          // 못 받은 것이 있거나 처음 맞추는 볼트는 받기부터 — 서버와 같은 로컬 레코드를 다시 올리지 않고, 서버가 더 새로운 것은 받는다.
          await pull(vault, alive);
        }
        const pushed = await push(vault, alive);
        // 올렸으면 받는다(내 올리기가 되돌아온 것으로 커서를 잇는다). 처음 맞출 때는 방금 받은 통째를 또 받지 않는다.
        if (pushed ? !fresh : !received && !onlyEdited.has(syncVaultKey(vault))) {
          await pull(vault, alive);
        }
        // 받은 통째 답에서 서버에 없던 로컬 레코드가 올릴 것이 됐는데 이 판에서 못 올렸다 — 다음 판에 올린다.
        if (alive() && (await options.outbox(vault)).length > 0) {
          leftover = true;
          markVault(vault);
        }
      } catch (error) {
        if (error instanceof TeamGoneError) {
          // 팀에서 빠졌거나 팀이 지워졌다 — 팀 목록이 알려 준다(빠진 팀의 로컬 데이터는 applyTeams 가 지운다).
          dirtyTeams = true;
          advanced = true;
          continue;
        }
        if (error instanceof OutdatedError) {
          outdated.add(syncVaultKey(vault));
          options.onStopped?.({ reason: "outdated", vault });
          continue;
        }
        if (error instanceof SyncStopError && error.stop.reason === "outdated" && vault.kind !== "personal") {
          openTeams.delete(vault.teamId);
          options.onStopped?.(error.stop);
          continue;
        }
        if (error instanceof SyncStopError || vault.kind === "personal") throw error;
        options.onError?.(error, vault);
        retry = true;
      }
    }
    if (listFailure) throw listFailure.error;
    if (retry) throw new RetryTeamsError();
    if (stateAfter !== null) {
      teamsState = stateAfter;
    }
  }

  /** 감시 답을 커서와 견줘 맞출 볼트를 적는다. 다른 것이 있으면 true. */
  async function compare(answer: WatchAnswer): Promise<boolean> {
    let changed = false;
    if (typeof answer.revision === "number") {
      watchRevision = answer.revision;
      const personal = await options.cursor(PERSONAL_VAULT);
      if (personal?.revision !== answer.revision || personal.epoch !== options.personalEpoch()) {
        markVault(PERSONAL_VAULT);
        changed = true;
      }
    }
    if (typeof answer.teamsState !== "string") {
      return changed;
    }
    if (answer.teamsRevision !== teamsRevision) {
      dirtyTeams = true;
      changed = true;
    }
    for (const teamId of openTeams.keys()) {
      const state = answer.teams?.[teamId];
      if (!state) {
        dirtyTeams = true;
        changed = true;
        continue;
      }
      const team: SyncVault = { kind: "team", teamId };
      const mine: SyncVault = { kind: "teamMine", teamId };
      if (!outdated.has(syncVaultKey(team)) && (await options.cursor(team))?.revision !== state.revision) {
        markVault(team);
        changed = true;
      }
      if (!outdated.has(syncVaultKey(mine)) && (await options.cursor(mine))?.revision !== state.privateRevision) {
        markVault(mine);
        changed = true;
      }
    }
    if (changed) {
      nextTeamsState = answer.teamsState;
    } else {
      teamsState = answer.teamsState;
    }
    return changed;
  }

  /** 감시 한 번. 바뀐 것이 있으면 "changed", 없거나 시간이 다 됐으면 "unchanged", 깨웠으면 "woken". */
  async function watchOnce(): Promise<"changed" | "unchanged" | "woken"> {
    const personal = await options.cursor(PERSONAL_VAULT);
    const headers: Record<string, string> = {};
    if (personal && personal.epoch === options.personalEpoch()) {
      headers["If-None-Match"] = formatSyncRevisionEtag(personal.revision);
    }
    const controller = new AbortController();
    const parent = runAbort?.signal;
    const onParentAbort = () => controller.abort();
    parent?.addEventListener("abort", onParentAbort);
    let woken = false;
    const timer = setTimeout(() => controller.abort(), timing.watchTimeoutMs);
    const wake = () => {
      woken = true;
      controller.abort();
    };
    interrupt = wake;
    let response: SyncHttpResponse;
    try {
      response = await options.send({
        method: "GET",
        // teams 칸을 주지 않으면 서버는 개인 것만 기다리고 팀 쪽은 답에 싣지 않는다(팀을 끈 기기).
        path: teamsEnabled() ? `/sync/watch?teams=${encodeURIComponent(teamsState)}` : "/sync/watch",
        headers,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        return woken ? "woken" : "unchanged";
      }
      throw error;
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
      if (interrupt === wake) {
        interrupt = null;
      }
    }
    if (woken) {
      return "woken";
    }
    if (response.status === 304) {
      return "unchanged";
    }
    if (response.status === 404) {
      // 감시를 모르는 아주 옛 서버 — 잠시 뒤 개인 볼트를 받는다(예전 30초 폴링).
      behind = true;
      await pause(timing.noWatchPollMs);
      markVault(PERSONAL_VAULT);
      return "changed";
    }
    if (!isOk(response.status)) {
      throw classify(response, null);
    }
    return (await compare(response.body as WatchAnswer)) ? "changed" : "unchanged";
  }

  async function run(gen: number): Promise<void> {
    const alive = () => running && gen === generation;
    let failures = 0;
    let quickAnswers = 0;
    /** 다음 판을 서버가 불렀다 — 감시가 '바뀜'이라고 했거나, 앞 판에 올리고도 남은 것이 있다. */
    let called = false;
    /** 서버가 불러 돈 앞 판이 헛돌았다(새로 받은 것이 없거나 올릴 것이 그대로다). 또 부르면 먼저 쉰다(noProgressMs). */
    let stuck = false;
    const stopWith = (stop: SyncStop) => {
      running = false;
      generation += 1;
      runAbort?.abort();
      options.onStopped?.(stop);
      releaseSettled();
    };
    while (alive()) {
      try {
        if (hasDirty()) {
          isSettled = false;
          if (stuck && !nudged) {
            // 쉬는 동안 기다리던 쪽(settled)을 풀어 준다 — 판이 실패할 때와 같다(지금 동기화가 끝없이 기다리지 않게).
            releaseWaiters();
            await pause(timing.noProgressMs);
            if (!alive()) {
              break;
            }
          }
          const byServer = called && !nudged;
          nudged = false;
          advanced = false;
          leftover = false;
          coveringAll = dirtyAll;
          await pass(alive);
          if (!alive()) {
            break;
          }
          coveringAll = false;
          failures = 0;
          // 도는 사이 다시 깨웠으면(전부 다시) 아직 최신이 아니다.
          behind = dirtyAll;
          stuck = byServer && (leftover || !advanced);
          called = leftover;
          if (!hasDirty() && alive()) {
            options.onIdle?.();
          }
          continue;
        }
        releaseSettled();
        const started = Date.now();
        const outcome = await watchOnce();
        if (outcome === "changed") {
          behind = true;
          called = true;
        }
        if (outcome !== "changed" || Date.now() - started >= timing.quickAnswerMs) {
          // 감시가 기다렸거나 이 기기가 깨웠다 — 되풀이가 아니다.
          stuck = false;
        }
        if (outcome !== "unchanged") {
          quickAnswers = 0;
          continue;
        }
        if (Date.now() - started < timing.quickAnswerMs) {
          // 서버(또는 앞단)가 기다려 주지 않는다 — 다음 감시를 늦춘다.
          const delay = timing.retryMs[Math.min(quickAnswers, timing.retryMs.length - 1)];
          quickAnswers += 1;
          behind = true;
          await pause(Math.min(delay, timing.noWatchPollMs));
          behind = dirtyAll;
        } else {
          quickAnswers = 0;
        }
      } catch (error) {
        if (!alive()) {
          break;
        }
        if (error instanceof SyncStopError) {
          stopWith(error.stop);
          return;
        }
        if (!(error instanceof RetryTeamsError)) options.onError?.(error, null);
        const delay = timing.retryMs[Math.min(failures, timing.retryMs.length - 1)];
        failures += 1;
        // 실패한 판 뒤에는 아래에서 쉰다 — 또 쉬지 않는다.
        coveringAll = false;
        called = false;
        stuck = false;
        behind = true;
        isSettled = false;
        releaseWaiters();
        await pause(delay);
        dirtyAll = true;
        teamsState = "";
        nextTeamsState = null;
      }
    }
    // 멈춘 쪽(stop, stopWith)이 기다리던 쪽을 이미 풀었다. 여기서 또 풀면, 멈추고 바로 다시 띄웠을 때 새 루프가 아직 다 맞추지
    // 않았는데 끝난 것으로 알린다.
  }

  return {
    start() {
      if (running) {
        return;
      }
      openTeams.clear();
      running = true;
      generation += 1;
      runAbort = new AbortController();
      dirtyAll = true;
      teamsState = "";
      nextTeamsState = null;
      outdated.clear();
      isSettled = false;
      behind = true;
      nudged = false;
      coveringAll = false;
      void run(generation);
    },
    stop() {
      if (!running) {
        return;
      }
      running = false;
      generation += 1;
      runAbort?.abort();
      interrupt?.();
      releaseSettled();
    },
    wake(reason, vault) {
      if (!running) {
        return;
      }
      if (reason === "localEdit" && vault) {
        const key = syncVaultKey(vault);
        if (!dirtyVaults.has(key)) {
          dirtyVaults.set(key, vault);
          editOnly.add(key);
        }
      } else if (reason !== "foreground" || !coveringAll) {
        // 앞으로 왔을 때 이미 모두 맞추는 중이면 그 판으로 된다 — 그 뒤에 바뀐 것은 감시가 바로 알린다. 다시 연결(팀 관리 뒤에도
        // 쓴다)은 그 판이 묻기 전의 일일 수 있어 늘 다시 맞춘다.
        dirtyAll = true;
        behind = true;
      }
      nudged = true;
      isSettled = false;
      interrupt?.();
    },
    settled,
    catchUp() {
      if (!running || !behind) {
        return Promise.resolve();
      }
      if (interrupt) {
        // 다시 하기를 기다리는 중이다 — 지금 받아 본다. 판이 도는 중이면 그것이 끝나기를 기다린다.
        dirtyAll = true;
        nudged = true;
        isSettled = false;
        interrupt();
      }
      return settled();
    },
  };
}
