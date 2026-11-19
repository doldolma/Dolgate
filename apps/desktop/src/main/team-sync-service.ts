import { isDeepStrictEqual } from "node:util";
import {
  canEditTeamVault,
  collectGroupPaths,
  dedupeGroupPaths,
  deriveTeamInviteJoinToken,
  isKnownHostKind,
  isTeamCryptoError,
  materializeImplicitHostGroups,
  normalizeSavedWorkspaceRecord,
  normalizeServerUrl,
  openTeamInviteBox,
  parseTeamInviteLink,
  startSyncWatchLoop,
  SYNC_WATCH_CLIENT_TIMEOUT_MS,
  syncWatchBackoffMs,
  unwrapTeamDek,
  wrapTeamDek,
  type DnsOverrideRecord,
  type GroupRecord,
  type HostRecord,
  type KnownHostRecord,
  type ManagedAwsProfilePayload,
  type ManagedSecretPayload,
  type PortForwardRuleRecord,
  type SavedWorkspaceRecord,
  type SnippetRecord,
  type SyncPushEntry,
  type SyncRecord,
  type SyncWatchLoop,
  type SyncWatchLoopOptions,
  type SyncWatchOutcome,
  type TailnetPayload,
  type TeamAvailability,
} from "@shared";
import type { AuthSyncContext } from "./auth-service";
import { normalizeTailnetPayloadForStorage } from "./database";
import { t } from "./i18n";
import { decodeSecretFromStorage, encodeSecretForStorage } from "./secret-store";
import {
  getDesktopStateStorage,
  normalizeTeamHostPrefsRecord,
  normalizeTeamWorkspacePrefsRecord,
  TEAM_PRIVATE_SECRET_KINDS,
  type DesktopVaultData,
  type DesktopVaultSecure,
  type StoredEncryptedValue,
  type SyncDeletionRecord,
  type TeamHostPrefsRecord,
  type TeamMemberPrefsSnapshot,
  type TeamPrivateKind,
  type TeamPrivateSecretKind,
  type TeamPrivateSecretRecord,
  type TeamWorkspacePrefsRecord,
} from "./state-storage";
import { writeTimeAfter } from "./team-write-times";
import {
  collectRenamedGroupPaths,
  decodeEncryptedPayload,
  describeOversized,
  encodeEncryptedPayload,
  isPushableSyncRecord,
  rebaseSavedWorkspaceGroups,
  secretMetadataFromSyncedSecret,
  SyncRecordTooLargeError,
  syncRecordLabel,
  SyncVaultDekMismatchError,
} from "./sync-service";
import {
  isTeamApiError,
  TeamApi,
  TeamLeaseExpiredError,
  type TeamApiAuth,
  type TeamRequestLease,
  type TeamSummary,
  type TeamSyncPayload,
  type TeamWatchRevisions,
} from "./team-api";
import {
  stripAwsProfileKeys,
  stripHostMemberPrefs,
  stripTailnetAuthKey,
  stripWorkspaceMemberPrefs,
  TEAM_MEMBER_CREDENTIAL_NORMALIZERS,
} from "./team-member-prefs";
import { createTeamVaultScope } from "./team-vault-scope";
import type { TeamVaultScope, VaultScope, VaultSecretStore } from "./vault-catalog";
import { TeamVaultNotFoundError } from "./vault-root";

/*
 * 팀 볼트 동기화. 팀마다 따로 받고 올리며, 개인 동기화(sync-service.ts)와는 키·저장 자리·감시가 모두
 * 따로다. 개인 동기화의 코드는 건드리지 않고 같은 규칙(봉투 암호화·인증 리스·토큰 갱신)만 빌려 쓴다.
 *
 * - 팀 목록(GET /teams): 개인 pull 이 적용될 때마다 다시 읽는다. 팀 목록이 바뀌면 서버가 개인 리비전을
 *   올리므로 개인 감시가 깨어나 개인 pull 이 돈다. 팀 감시가 "팀 정보 바뀜"을 알릴 때도 읽는다.
 * - 팀 키: 각 팀의 사본을 내 개인 DEK 로 풀어 메모리에만 둔다. 안 풀리면 그 팀만 멈춘다.
 * - 팀마다 감시 루프 하나(메인에서 돈다). 레코드·팀 정보·내 개인 칸 가운데 바뀐 것만 다시 받는다.
 * - 올리기는 서버 사본보다 새 레코드만 보낸다. 통째로 올리면 암호문이 매번 달라져(IV) 서버가 모든
 *   레코드를 새로 쓴 것으로 보고, 팀원 모두를 깨우며 이전 판을 쌓는다.
 * - 받은 것은 그 사이 로컬에서 고친 것이 없을 때만 담는다. 고친 것이 있으면 그것부터 올리는 다음
 *   차례에 받는다 — 덮어 버리면 방금 고친 것이 사라진다.
 */

type DesktopStateStorage = ReturnType<typeof getDesktopStateStorage>;

/**
 * 팀 데이터 형식. 팀을 아는 앱은 모두 이 형식을 다룬다. 옛 앱이 모르는 것을 팀에 담게 되면 그때 2 를
 * 정의하고(서버 teamDataFloorMinimumVersions 와 함께) 그것이 있을 때 2 를 싣는다.
 */
export const TEAM_SYNC_DATA_FLOOR = 1;

/** 참여 중 링크(사본을 올리기 전에 끊기면 이것으로 마저 들어간다)를 두는 앱 비밀값 계정. */
export function pendingTeamJoinAccount(teamId: string): string {
  return `team-join:${teamId}`;
}

export type TeamSyncState = "ready" | "needs-rejoin" | "outdated" | "error";

export interface TeamSyncStatus {
  state: TeamSyncState;
  errorMessage: string | null;
}

export interface TeamSyncAuth extends TeamApiAuth {
  getState(): { status: string };
  getVaultStatus(): string;
  captureSyncContext(): AuthSyncContext;
  isSyncContextCurrent(context: AuthSyncContext): boolean;
}

/**
 * 팀을 쓸 수 있는 계정·볼트면 그 동기화 컨텍스트, 아니면 null. 팀은 E2EE(v2) 볼트가 열려 있어야
 * 한다 — 팀 키를 감쌀 개인 DEK 를 서버가 몰라야 하고, 그 DEK 의 세대를 서버에 알려야 한다.
 */
export function captureTeamContext(auth: TeamSyncAuth): AuthSyncContext | null {
  if (process.env.DOLSSH_E2E_DISABLE_SYNC === "1") {
    return null;
  }
  if (auth.getState().status !== "authenticated" || auth.getVaultStatus() !== "unlocked") {
    return null;
  }
  try {
    const context = auth.captureSyncContext();
    return context.vaultEpoch === null ? null : context;
  } catch {
    return null;
  }
}

export interface TeamSyncServiceOptions {
  auth: TeamSyncAuth;
  /** 참여 중 링크를 두는 곳(앱 비밀값). */
  secretStore: Pick<VaultSecretStore, "load" | "save" | "remove">;
  /** 팀 목록이나 팀 데이터가 바뀌었다 — 화면을 다시 읽히고, 코어에 tailnet 설정을 다시 알린다. */
  onChanged?: () => void;
  /**
   * 이 기기에서 팀을 지운다(빠짐·팀 삭제·로그아웃) — 팀 기록·녹화의 대기열과 캐시를 지우고, 그 팀 호스트의 열린 연결을
   * 닫는다. 팀 볼트를 지우기 **직전에** 부르고 그 팀 호스트의 id 를 함께 준다(지운 뒤에는 모른다).
   */
  onTeamForgotten?: (teamId: string, hostIds: ReadonlySet<string>) => void;
  api?: TeamApi;
  storage?: DesktopStateStorage;
  /** 시험용. */
  startWatchLoop?: (options: SyncWatchLoopOptions) => SyncWatchLoop;
  /** 시험용 — 실패한 맞추기를 다시 할 예약. */
  setTimer?: (callback: () => void, delayMs: number) => { cancel(): void };
}

interface TeamLease extends TeamRequestLease {
  personalKeyBase64: string;
}

interface SnapshotCursor {
  etag: string | null;
  /** 마지막으로 받은 서버 사본의 레코드별 시각(`kind\0id` → ms). 올릴 것을 가르는 기준이다. */
  baseline: Map<string, number> | null;
  /**
   * 서버와 마지막으로 맞췄을 때 이 기기의 모습(recordsSignature·privateSignature). 지금 모습이 이것과 같으면 올릴
   * 것이 없어서 pushDirty 가 서버에 묻지 않는다. 맞추다 실패했거나 그 사이 고쳤으면 옛 값이 남아 다음에 다시 간다.
   */
  settled: string | null;
}

interface WatchParts {
  records: boolean;
  info: boolean;
  private: boolean;
}

interface TeamRuntime {
  teamId: string;
  dekBase64: string;
  scope: Omit<TeamVaultScope, "id">;
  abort: AbortController;
  records: SnapshotCursor;
  private: SnapshotCursor;
  watch: {
    etag: string | null;
    seen: TeamWatchRevisions | null;
    // 받은 변경은 당기기에 성공한 뒤에야 "본 것"으로 적는다 — 실패하면 다음 대기가 바로 다시 알린다.
    pending: { etag: string | null; seen: TeamWatchRevisions; parts: WatchParts } | null;
  };
  loop: SyncWatchLoop | null;
  tail: Promise<unknown>;
  /** 줄에 서 있는(아직 시작 전) 올리기 차례. 시작하면 비운다 — 그 뒤의 변경은 새 차례를 연다. */
  queuedPush: Promise<void> | null;
  /**
   * 그것만으로 앞단(리버스 프록시) 본문 한도를 넘어 못 올린 레코드(`kind\0id`, 팀 레코드와 내 개인 칸). 그 시각
   * 그대로인 동안 다시 보내지 않고, 남아 있는 동안 받은 것을 적용하지 않는다 — 적용하면 서버 사본으로 갈아 끼워 잃는다.
   */
  oversized: Map<string, OversizedTeamRecord>;
  /**
   * 실패한 맞추기를 다시 할 예약과 이어진 실패 수. 끊긴 동안 고친 것은 감시가 깨우지 않는다 — 서버는 그대로라 다시 붙은
   * 감시도 '그대로'만 받는다. 그래서 실패하면 감시와 같은 간격(2·5·15·30초)으로 다시 올린다. 다 맞추면 지운다.
   */
  retry: { timer: { cancel(): void } | null; failures: number };
}

interface OversizedTeamRecord {
  updatedAt: string;
  bytes: number;
  label: string;
}

const RECORDS_AND_PRIVATE: WatchParts = { records: true, info: false, private: true };

function nowIso(): string {
  return new Date().toISOString();
}

function baselineKey(kind: string, id: string): string {
  return `${kind}\u0000${id}`;
}

/** 내 칸의 레코드 종류 — 서버에 이 이름 그대로 올라간다. */
const TEAM_PRIVATE_KINDS: readonly TeamPrivateKind[] = ["hostPrefs", "workspacePrefs", ...TEAM_PRIVATE_SECRET_KINDS];

function buildBaseline(payload: TeamSyncPayload): Map<string, number> {
  const baseline = new Map<string, number>();
  for (const [kind, records] of Object.entries(payload)) {
    for (const record of records ?? []) {
      baseline.set(baselineKey(kind, record.id), Date.parse(record.updated_at));
    }
  }
  return baseline;
}

/** 서버 사본보다 새 것만 모은다. 서버에 없거나 서버 것보다 나중에 고친 레코드다. */
class DeltaBuilder {
  readonly payload: TeamSyncPayload = {};
  count = 0;
  /** 너무 커서 지난번에 뺐고 그 시각 그대로라 이번에도 싣지 않은 것. */
  readonly held: OversizedTeamRecord[] = [];
  /** 실은 레코드의 시각과 이름(`kind\0id`) — 너무 커서 못 올렸을 때 적어 두고 알린다. */
  readonly added = new Map<string, { updatedAt: string; label: string }>();
  private dropped = 0;

  constructor(
    private readonly baseline: Map<string, number>,
    private readonly keyBase64: string,
    private readonly oversized?: Map<string, OversizedTeamRecord>,
  ) {}

  add(kind: string, id: string, updatedAt: string, value: unknown): void {
    const key = baselineKey(kind, id);
    const big = this.oversized?.get(key);
    if (big) {
      if (big.updatedAt === updatedAt) {
        this.held.push(big);
        return;
      }
      // 고쳤다 — 다시 골라 본다.
      this.oversized?.delete(key);
    }
    const known = this.baseline.get(key);
    if (known !== undefined && !(Date.parse(updatedAt) > known)) {
      return;
    }
    this.push(kind, {
      id,
      encrypted_payload: encodeEncryptedPayload(JSON.stringify(value), this.keyBase64),
      updated_at: updatedAt,
    });
    this.added.set(key, { updatedAt, label: syncRecordLabel(value, id) });
  }

  addDeletion(kind: string, id: string, deletedAt: string): void {
    this.push(kind, { id, encrypted_payload: "", updated_at: deletedAt, deleted_at: deletedAt });
  }

  private push(kind: string, record: SyncRecord): void {
    // 서버가 받지 않을 레코드는 싣지 않는다 — 하나 때문에 그 팀의 push 전체가 거절된다. 지움 기록이었다면 push 가
    // 끝난 뒤 대기열에서도 치워진다.
    if (!isPushableSyncRecord(record)) {
      if (this.dropped++ === 0) {
        console.warn("[team-sync] dropped records the server would reject", { kind });
      }
      return;
    }
    (this.payload[kind] ??= []).push(record);
    this.count += 1;
  }
}

function liveRecords(payload: TeamSyncPayload, kind: string): SyncRecord[] {
  return (payload[kind] ?? []).filter((record) => !record.deleted_at);
}

function defaultTimer(callback: () => void, delayMs: number): { cancel(): void } {
  const handle = setTimeout(callback, delayMs);
  handle.unref?.();
  return { cancel: () => clearTimeout(handle) };
}

function isStale(error: unknown): boolean {
  return (
    error instanceof TeamLeaseExpiredError ||
    error instanceof TeamVaultNotFoundError ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export class TeamSyncService {
  private readonly auth: TeamSyncAuth;
  private readonly secretStore: TeamSyncServiceOptions["secretStore"];
  private readonly api: TeamApi;
  private readonly storage: DesktopStateStorage;
  private readonly onChanged: () => void;
  private readonly onTeamForgotten: (teamId: string, hostIds: ReadonlySet<string>) => void;
  private readonly startWatchLoop: (options: SyncWatchLoopOptions) => SyncWatchLoop;
  private readonly setTimer: (callback: () => void, delayMs: number) => { cancel(): void };
  private readonly runtimes = new Map<string, TeamRuntime>();
  private readonly statuses = new Map<string, TeamSyncStatus>();
  private context: AuthSyncContext | null = null;
  private generation = 0;
  private abort = new AbortController();
  private watchInterrupt = new AbortController();
  private listTail: Promise<unknown> = Promise.resolve();
  private teamsSupport: { serverUrl: string; supported: boolean } | null = null;

  constructor(options: TeamSyncServiceOptions) {
    this.auth = options.auth;
    this.secretStore = options.secretStore;
    this.api = options.api ?? new TeamApi(options.auth);
    this.storage = options.storage ?? getDesktopStateStorage();
    this.onChanged = options.onChanged ?? (() => undefined);
    this.onTeamForgotten = options.onTeamForgotten ?? (() => undefined);
    this.startWatchLoop = options.startWatchLoop ?? startSyncWatchLoop;
    this.setTimer = options.setTimer ?? defaultTimer;
  }

  /** 팀마다의 상태. 잘 돌고 있는 팀은 "ready" 다. */
  listStatuses(): Record<string, TeamSyncStatus> {
    return Object.fromEntries(this.statuses);
  }

  /**
   * 이 계정으로 팀을 쓸 수 있는지. 화면이 팀 메뉴를 그릴지 정한다. 서버가 팀을 아는지는 서버마다 한 번 묻고
   * 기억한다(팀 목록 읽기와 같은 값). 감시·팀 키는 건드리지 않는다.
   */
  async getAvailability(): Promise<TeamAvailability> {
    if (this.auth.getState().status !== "authenticated") {
      return { available: false, reason: "signed-out" };
    }
    if (this.auth.getVaultStatus() !== "unlocked") {
      return { available: false, reason: "vault-locked" };
    }
    const context = captureTeamContext(this.auth);
    if (!context) {
      return { available: false, reason: "unsupported-vault" };
    }
    const lease: TeamRequestLease = {
      serverUrl: context.serverUrl,
      accessToken: context.accessToken,
      vaultEpoch: context.vaultEpoch,
      signal: this.abort.signal,
      isActive: () => this.auth.isSyncContextCurrent(context),
    };
    try {
      return (await this.isTeamsSupported(lease))
        ? { available: true }
        : { available: false, reason: "server-unsupported" };
    } catch {
      // 묻는 사이 계정·볼트가 바뀌었다(로그아웃·초기화 등). 바뀐 뒤의 화면 갱신이 다시 묻는다.
      return { available: false, reason: "signed-out" };
    }
  }

  /**
   * 팀 목록을 다시 읽어 이 기기의 팀 볼트를 맞춘다. 빠진 팀은 지우고, 새 팀은 키를 풀어 감시를 시작한다.
   * 볼트가 잠겼거나(팀 키를 풀 개인 DEK 가 없다) 로그인하지 않았으면 아무것도 하지 않는다.
   */
  refreshTeams(): Promise<void> {
    const lease = this.captureLease();
    if (!lease) {
      return Promise.resolve();
    }
    return this.serializeListWork(() => this.runRefreshTeams(lease));
  }

  /**
   * 로컬에서 팀 데이터·내 설정을 고쳤다. 팀마다 바뀐 것을 올린다. 줄에 선 차례가 이미 있으면 거기에
   * 붙는다. 돌려주는 Promise 는 그 차례들이 끝나면 풀린다(실패해도 던지지 않는다).
   *
   * 무엇을 고쳤든 불린다(개인 볼트를 고쳐도 queueSync 가 부른다). 그래서 서버와 마지막으로 맞춘 뒤 그대로인 팀은
   * 묻지 않고 지나간다 — 남이 고친 것은 감시가 받아 온다.
   */
  pushDirty(): Promise<void> {
    return Promise.all([...this.runtimes.values()].map((runtime) => this.pushTeam(runtime))).then(() => undefined);
  }

  /** 그 팀에 올릴 것이 있으면 올리는 차례를 연다. 줄에 선 차례가 이미 있으면 거기에 붙는다. */
  private pushTeam(runtime: TeamRuntime): Promise<void> | undefined {
    if (!runtime.queuedPush && !this.hasLocalChanges(runtime)) {
      return undefined;
    }
    if (!runtime.queuedPush) {
      runtime.queuedPush = this.syncTeam(runtime.teamId, RECORDS_AND_PRIVATE, () => {
        runtime.queuedPush = null;
      }).then(() => undefined);
    }
    return runtime.queuedPush;
  }

  /** 팀 목록이 바뀌었다고 알린다(팀 관리가 로컬 목록을 먼저 고쳤을 때). */
  notifyChanged(): void {
    this.onChanged();
  }

  /** 이 기기에서 그 팀을 지운다(나가기·팀 삭제를 마친 뒤). 서버 목록을 다시 읽기 전에도 바로 사라진다. */
  async forgetTeamLocally(teamId: string): Promise<void> {
    if (await this.forgetTeam(teamId)) {
      this.onChanged();
    }
  }

  /** 잠자기 복귀 — 진행 중인 대기를 끊는다. 루프는 바로 다시 붙는다. */
  interruptWatches(): void {
    this.watchInterrupt.abort();
    this.watchInterrupt = new AbortController();
  }

  /** 모든 감시를 멈추고 메모리의 팀 키를 버린다(로그아웃·계정 전환). 로컬 데이터는 그대로다. */
  stop(): void {
    this.generation += 1;
    this.abort.abort();
    this.abort = new AbortController();
    for (const runtime of this.runtimes.values()) {
      this.stopRuntime(runtime);
    }
    this.runtimes.clear();
    this.statuses.clear();
    this.context = null;
    this.teamsSupport = null;
    this.listTail = Promise.resolve();
  }

  /** 로그아웃 — 모든 팀의 로컬 데이터와 참여 중 링크를 지운다. 원본은 서버에 있다. */
  async purgeAll(): Promise<void> {
    this.stop();
    for (const teamId of this.storage.listTeamIds()) {
      this.removeTeamData(teamId);
      await this.secretStore.remove(pendingTeamJoinAccount(teamId)).catch(() => undefined);
    }
    this.onChanged();
  }

  /**
   * 팀 기록·녹화가 쓰는 그 팀의 키와 요청 권한. 그 팀이 열려 있지 않으면(키를 아직 못 풀었거나, 잠겼거나,
   * 로그아웃했거나, 빠졌다) null 이다. 권한은 그 팀이 멈추면 함께 끊긴다.
   */
  openTeamAccess(teamId: string): { lease: TeamRequestLease; teamKeyBase64: string } | null {
    const runtime = this.runtimes.get(teamId);
    if (!runtime) {
      return null;
    }
    const lease = this.captureLease();
    if (!lease || this.runtimes.get(teamId) !== runtime) {
      return null;
    }
    const teamLease = this.teamLease(lease, runtime);
    return {
      lease: {
        serverUrl: teamLease.serverUrl,
        accessToken: teamLease.accessToken,
        vaultEpoch: teamLease.vaultEpoch,
        signal: teamLease.signal,
        isActive: teamLease.isActive,
      },
      teamKeyBase64: runtime.dekBase64,
    };
  }

  /**
   * 링크로 팀에 들어간다. 링크를 먼저 기억해 두므로, 사본을 올리기 전에 앱이 꺼져도 다음 팀 목록
   * 읽기에서 마저 들어간다. 들어간 팀 ID 를 돌려준다.
   */
  joinWithLink(link: string): Promise<string> {
    const lease = this.captureLease();
    if (!lease) {
      return Promise.reject(new Error(t("teams.needsUnlockedVault")));
    }
    // 팀 목록 읽기와 줄을 세운다 — 참여 도중의 팀을 목록 읽기가 "빠진 팀"으로 지우지 않게.
    return this.serializeListWork(async () => {
      const parsed = parseTeamInviteLink(link);
      if (normalizeServerUrl(parsed.serverUrl) !== normalizeServerUrl(lease.serverUrl)) {
        throw new Error(t("teams.inviteOtherServer"));
      }
      const info = await this.api.getInviteInfo(lease, parsed.code, deriveTeamInviteJoinToken(parsed.secret));
      assertActive(lease);
      await this.secretStore.save(pendingTeamJoinAccount(info.teamId), link);
      this.storage.upsertTeamInfo(info.teamId, {
        name: info.teamName,
        // 링크의 역할로 미리 둔다 — 읽기 전용 링크면 처음부터 편집 길이 닫힌다. 팀 목록 읽기가 맞춘다.
        role: info.role,
        wrappedTeamDek: null,
        dataFloor: 0,
        updatedAt: nowIso(),
      });
      await this.completeJoin(lease, info.teamId, link);
      this.onChanged();
      return info.teamId;
    });
  }

  private serializeListWork<T>(work: () => Promise<T>): Promise<T> {
    const result = this.listTail.then(work);
    this.listTail = result.catch(() => undefined);
    return result;
  }

  private captureLease(): TeamLease | null {
    const context = captureTeamContext(this.auth);
    if (!context) {
      return null;
    }
    if (this.context && !this.auth.isSyncContextCurrent(this.context)) {
      // 계정·서버·볼트가 바뀌었다. 옛 키와 진행 중인 일을 버리고 새로 시작한다.
      this.stop();
    }
    this.context = context;
    const generation = this.generation;
    const signal = this.abort.signal;
    return {
      serverUrl: context.serverUrl,
      accessToken: context.accessToken,
      vaultEpoch: context.vaultEpoch,
      personalKeyBase64: context.vaultKeyBase64,
      signal,
      isActive: () =>
        generation === this.generation && !signal.aborted && this.auth.isSyncContextCurrent(context),
    };
  }

  private async runRefreshTeams(lease: TeamLease): Promise<void> {
    try {
      if (!(await this.isTeamsSupported(lease))) {
        return;
      }
      let teams: TeamSummary[];
      try {
        teams = await this.api.listTeams(lease);
      } catch (error) {
        if (isTeamApiError(error) && [404, 405, 501].includes(error.status)) {
          // 팀을 모르는 서버다(옛 자체 호스팅).
          this.teamsSupport = { serverUrl: lease.serverUrl, supported: false };
          return;
        }
        throw error;
      }
      let changed = false;
      const listed = new Set(teams.map((team) => team.id));
      for (const teamId of this.storage.listTeamIds()) {
        if (!listed.has(teamId)) {
          assertActive(lease);
          changed = (await this.forgetTeam(teamId)) || changed;
        }
      }
      for (const team of teams) {
        assertActive(lease);
        changed =
          this.storage.upsertTeamInfo(team.id, {
            name: team.name,
            role: team.role,
            wrappedTeamDek: team.wrappedTeamDek,
            dataFloor: team.dataFloor,
            updatedAt: nowIso(),
          }) || changed;
        try {
          await this.openTeam(lease, team);
        } catch (error) {
          if (isStale(error) || !lease.isActive()) {
            throw error;
          }
          // 한 팀이 실패해도 다른 팀은 연다.
          this.statuses.set(team.id, { state: "error", errorMessage: errorMessage(error) });
        }
      }
      if (changed) {
        this.onChanged();
      }
    } catch (error) {
      if (isStale(error) || !lease.isActive()) {
        return;
      }
      throw error;
    }
  }

  private async isTeamsSupported(lease: TeamRequestLease): Promise<boolean> {
    if (this.teamsSupport?.serverUrl !== lease.serverUrl) {
      let supported = true;
      try {
        const info = await this.api.getServerInfo(lease);
        // 정보를 못 읽으면(옛 서버의 /api/info 없음 등) 팀 목록을 한 번 물어보고 판정한다.
        supported = info ? info.capabilities?.teams?.enabled === true : true;
      } catch (error) {
        if (isStale(error)) {
          throw error;
        }
      }
      this.teamsSupport = { serverUrl: lease.serverUrl, supported };
    }
    return this.teamsSupport.supported;
  }

  /** 팀 키를 풀어 감시를 시작한다. 사본이 없으면 기억해 둔 링크로 마저 들어간다. */
  private async openTeam(lease: TeamLease, team: TeamSummary): Promise<void> {
    if (!team.wrappedTeamDek) {
      const link = await this.secretStore.load(pendingTeamJoinAccount(team.id));
      assertActive(lease);
      if (link) {
        await this.completeJoin(lease, team.id, link);
        return;
      }
      this.markBlocked(team.id, "needs-rejoin", null);
      return;
    }
    let teamDek: Uint8Array;
    try {
      teamDek = unwrapTeamDek(team.wrappedTeamDek, Buffer.from(lease.personalKeyBase64, "base64"), team.id);
    } catch (error) {
      if (!isTeamCryptoError(error)) {
        throw error;
      }
      // 초기화 전 DEK 로 감싼 사본 등. 그 팀만 멈추고 다른 팀과 개인 동기화는 그대로 간다.
      this.markBlocked(team.id, "needs-rejoin", error.message);
      return;
    }
    this.startRuntime(team.id, Buffer.from(teamDek).toString("base64"));
  }

  /** 링크의 상자에서 팀 키를 꺼내 내 개인 DEK 로 감싸 올린다. 끝나면 링크를 지운다. */
  private async completeJoin(lease: TeamLease, teamId: string, link: string): Promise<void> {
    try {
      const parsed = parseTeamInviteLink(link);
      const joined = await this.api.joinTeam(lease, parsed.code, deriveTeamInviteJoinToken(parsed.secret));
      if (joined.teamId !== teamId) {
        throw new Error(t("teams.inviteOtherTeam"));
      }
      const { teamDek } = openTeamInviteBox({ secret: parsed.secret, teamId, box: joined.inviteBox });
      const wrappedTeamDek = wrapTeamDek(teamDek, Buffer.from(lease.personalKeyBase64, "base64"), teamId);
      await this.api.putTeamKey(lease, teamId, wrappedTeamDek);
      assertActive(lease);
      await this.secretStore.remove(pendingTeamJoinAccount(teamId));
      const current = this.storage.getTeamState(teamId)?.info;
      this.storage.upsertTeamInfo(teamId, {
        name: joined.teamName,
        role: joined.role ?? current?.role ?? "member",
        wrappedTeamDek,
        dataFloor: current?.dataFloor ?? 0,
        updatedAt: nowIso(),
      });
      this.startRuntime(teamId, Buffer.from(teamDek).toString("base64"));
    } catch (error) {
      if (isStale(error) || !lease.isActive()) {
        throw error;
      }
      // 링크가 만료·취소됐거나 상자가 안 열린다 — 이 링크로는 더 못 들어간다. 새 링크로 들어와야 한다.
      if (isTeamCryptoError(error) || isTeamApiError(error, "team_invite_invalid")) {
        await this.secretStore.remove(pendingTeamJoinAccount(teamId)).catch(() => undefined);
        this.markBlocked(teamId, "needs-rejoin", error.message);
        return;
      }
      throw error;
    }
  }

  private startRuntime(teamId: string, dekBase64: string): void {
    const existing = this.runtimes.get(teamId);
    if (existing?.dekBase64 === dekBase64 && existing.loop) {
      return;
    }
    if (existing) {
      this.stopRuntime(existing);
    }
    const runtime: TeamRuntime = {
      teamId,
      dekBase64,
      scope: createTeamVaultScope(teamId),
      abort: new AbortController(),
      records: { etag: null, baseline: null, settled: null },
      private: { etag: null, baseline: null, settled: null },
      watch: { etag: null, seen: null, pending: null },
      loop: null,
      tail: Promise.resolve(),
      queuedPush: null,
      oversized: new Map(),
      retry: { timer: null, failures: 0 },
    };
    this.runtimes.set(teamId, runtime);
    this.statuses.set(teamId, { state: "ready", errorMessage: null });
    // 첫 대기는 바로 답한다(아는 값이 없다) — 그 응답으로 처음 당긴다.
    runtime.loop = this.startWatchLoop({
      watch: (signal) => this.watchTeam(runtime, signal),
      onChange: () => this.applyWatchChange(runtime),
    });
  }

  private stopRuntime(runtime: TeamRuntime): void {
    runtime.abort.abort();
    runtime.loop?.stop();
    runtime.loop = null;
    runtime.retry.timer?.cancel();
    runtime.retry.timer = null;
  }

  private markBlocked(teamId: string, state: Exclude<TeamSyncState, "ready">, message: string | null): void {
    const runtime = this.runtimes.get(teamId);
    if (runtime) {
      this.stopRuntime(runtime);
      this.runtimes.delete(teamId);
    }
    this.statuses.set(teamId, { state, errorMessage: message });
  }

  /** 팀에서 빠졌다(목록에서 사라짐·404). 이 기기의 그 팀 데이터와 링크를 지운다. 지웠으면 true. */
  private async forgetTeam(teamId: string): Promise<boolean> {
    const runtime = this.runtimes.get(teamId);
    if (runtime) {
      this.stopRuntime(runtime);
      this.runtimes.delete(teamId);
    }
    this.statuses.delete(teamId);
    await this.secretStore.remove(pendingTeamJoinAccount(teamId)).catch(() => undefined);
    return this.removeTeamData(teamId);
  }

  /** 팀 볼트를 이 기기에서 지운다. 지우기 직전에 알린다 — 그때는 아직 그 팀의 호스트를 안다. */
  private removeTeamData(teamId: string): boolean {
    const hostIds = this.storage.getTeamState(teamId)
      ? new Set(createTeamVaultScope(teamId).hosts.list().map((host) => host.id))
      : new Set<string>();
    this.onTeamForgotten(teamId, hostIds);
    return this.storage.removeTeam(teamId);
  }

  /** 그 팀만의 리스. 팀이 멈추면(빠짐·키 바뀜) 그 팀의 요청도 끊긴다. */
  private teamLease(lease: TeamLease, runtime: TeamRuntime, signal?: AbortSignal): TeamLease {
    return {
      ...lease,
      signal: AbortSignal.any([lease.signal, runtime.abort.signal, ...(signal ? [signal] : [])]),
      isActive: () =>
        lease.isActive() && !runtime.abort.signal.aborted && this.runtimes.get(runtime.teamId) === runtime,
    };
  }

  private async watchTeam(runtime: TeamRuntime, signal: AbortSignal): Promise<SyncWatchOutcome> {
    const lease = this.captureLease();
    if (!lease || this.runtimes.get(runtime.teamId) !== runtime) {
      // 잠겼거나 로그아웃했거나 이 팀이 멈췄다 — 또는 토큰 갱신이 끊김과 겹쳐 잠깐 로그인 상태가 아니다(offline-
      // authenticated). 루프를 내려놓으면 다음 팀 목록 읽기가 새로 시작한다 — 볼트를 다시 열 때의 개인 pull, 그리고
      // 인증이 로그인 상태로 돌아올 때(main 의 setOnAuthenticated).
      this.stopRuntime(runtime);
      if (this.runtimes.get(runtime.teamId) === runtime) {
        this.runtimes.delete(runtime.teamId);
      }
      return "unchanged";
    }
    const interrupt = this.watchInterrupt.signal;
    const teamLease = this.teamLease(
      lease,
      runtime,
      AbortSignal.any([signal, interrupt, AbortSignal.timeout(SYNC_WATCH_CLIENT_TIMEOUT_MS)]),
    );
    try {
      const result = await this.api.watch(teamLease, runtime.teamId, runtime.watch.etag, teamLease.signal);
      if (!result.changed) {
        // 서버에 닿았다 — 끊긴 동안 못 올린 것이 있으면 지금 올린다(다시 연결된 직후). 서버는 그대로라 감시는 깨지 않는다.
        this.retryPush(runtime);
        return "unchanged";
      }
      const seen = runtime.watch.seen;
      runtime.watch.pending = {
        etag: result.etag,
        seen: result.revisions,
        // 처음 받은 값이면 레코드와 개인 칸을 당긴다. 팀 정보는 방금 목록에서 읽었다.
        parts: seen
          ? {
              records: result.revisions.revision !== seen.revision,
              info: result.revisions.infoRevision !== seen.infoRevision,
              private: result.revisions.privateRevision !== seen.privateRevision,
            }
          : { ...RECORDS_AND_PRIVATE },
      };
      return "changed";
    } catch (error) {
      if (interrupt.aborted || isStale(error) || !teamLease.isActive()) {
        return "unchanged";
      }
      if (await this.settleTeamFailure(runtime.teamId, error)) {
        return "unchanged";
      }
      throw error;
    }
  }

  private async applyWatchChange(runtime: TeamRuntime): Promise<boolean> {
    const pending = runtime.watch.pending;
    if (!pending) {
      return true;
    }
    if (pending.parts.info) {
      await this.refreshTeams();
      if (this.runtimes.get(runtime.teamId) !== runtime) {
        // 키가 바뀌었거나 팀에서 빠졌다 — 새 루프(또는 없음)가 이어받는다.
        return true;
      }
    }
    if (pending.parts.records || pending.parts.private) {
      if (!(await this.syncTeam(runtime.teamId, pending.parts))) {
        return false;
      }
    }
    runtime.watch.etag = pending.etag;
    runtime.watch.seen = pending.seen;
    runtime.watch.pending = null;
    // 받은 것이 팀 정보나 한쪽(레코드·개인 칸)뿐이었으면 못 올린 다른 쪽이 남아 있을 수 있다.
    this.retryPush(runtime);
    return true;
  }

  /** 서버와 마지막으로 맞춘 뒤 이 기기에서 그 팀 볼트나 내 개인 칸이 바뀌었는지. 팀 볼트가 없으면 맞춰 본다. */
  private hasLocalChanges(runtime: TeamRuntime): boolean {
    const now = this.storage.teamSyncSignatures(runtime.teamId);
    return !now || now.records !== runtime.records.settled || now.private !== runtime.private.settled;
  }

  /** 팀 하나를 맞춘다 — 서버보다 새 로컬 레코드를 올리고 서버 사본을 받는다. 같은 팀끼리는 줄을 선다. */
  private syncTeam(teamId: string, parts: WatchParts, onStart?: () => void): Promise<boolean> {
    const runtime = this.runtimes.get(teamId);
    const lease = this.captureLease();
    if (!runtime || !lease) {
      onStart?.();
      return Promise.resolve(false);
    }
    const teamLease = this.teamLease(lease, runtime);
    const result = runtime.tail.then(() => {
      onStart?.();
      return this.runSyncTeam(teamLease, runtime, parts);
    });
    runtime.tail = result.catch(() => undefined);
    return result;
  }

  private async runSyncTeam(lease: TeamLease, runtime: TeamRuntime, parts: WatchParts): Promise<boolean> {
    try {
      assertActive(lease);
      let changed = false;
      let pruned = false;
      if (parts.records) {
        const result = await this.syncRecords(lease, runtime);
        changed = result.applied || changed;
        pruned = result.pruned;
      }
      if (parts.private || pruned) {
        changed = (await this.syncPrivate(lease, runtime)) || changed;
      }
      this.statuses.set(runtime.teamId, { state: "ready", errorMessage: null });
      // 다 올렸으면 다시 할 것이 없다. 한쪽만 받았거나 그 사이 고쳤으면 예약을 그대로 둔다.
      if (runtime.retry.failures > 0 && !this.hasLocalChanges(runtime)) {
        this.clearRetry(runtime);
      }
      if (changed) {
        this.onChanged();
      }
      return true;
    } catch (error) {
      if (isStale(error) || !lease.isActive()) {
        return false;
      }
      if (!(await this.settleTeamFailure(runtime.teamId, error))) {
        this.scheduleRetry(runtime, error);
      }
      return false;
    }
  }

  /**
   * 맞추기가 실패했다(팀에서 빠짐·앱이 낡음은 빼고 — 그 팀은 멈췄다). 감시와 같은 간격으로 다시 올린다. 다시 해도 같은
   * 실패 — 너무 커서 붙든 레코드, 옛 볼트 세대 — 는 다시 하지 않는다. 그것을 고치면 그 편집이, 볼트를 다시 열면 팀을 새로
   * 여는 것이 다시 부른다.
   */
  private scheduleRetry(runtime: TeamRuntime, error: unknown): void {
    runtime.retry.timer?.cancel();
    runtime.retry.timer = null;
    if (error instanceof SyncRecordTooLargeError || error instanceof SyncVaultDekMismatchError) {
      runtime.retry.failures = 0;
      return;
    }
    runtime.retry.failures += 1;
    runtime.retry.timer = this.setTimer(() => {
      runtime.retry.timer = null;
      this.retryPush(runtime);
    }, syncWatchBackoffMs(runtime.retry.failures));
  }

  private clearRetry(runtime: TeamRuntime): void {
    runtime.retry.timer?.cancel();
    runtime.retry = { timer: null, failures: 0 };
  }

  /**
   * 실패한 뒤로 아직 다 맞추지 못했으면 다시 올린다 — 예약한 때와, 감시가 서버에 닿았을 때. 올릴 것이 없으면(받기만
   * 실패했다) 예약을 지운다 — 받기는 감시가 다시 한다.
   */
  private retryPush(runtime: TeamRuntime): void {
    if (runtime.retry.failures === 0 || this.runtimes.get(runtime.teamId) !== runtime) {
      return;
    }
    if (!runtime.queuedPush && !this.hasLocalChanges(runtime)) {
      this.clearRetry(runtime);
      return;
    }
    void this.pushTeam(runtime);
  }

  /** 팀 하나의 실패. 팀에서 빠졌거나(404) 앱이 낡았으면(426) 그 팀을 멈추고 true. */
  private async settleTeamFailure(teamId: string, error: unknown): Promise<boolean> {
    if (isTeamApiError(error, "team_not_found")) {
      if (await this.forgetTeam(teamId)) {
        this.onChanged();
      }
      return true;
    }
    if (isTeamApiError(error, "team_client_outdated")) {
      this.markBlocked(teamId, "outdated", error.message);
      return true;
    }
    this.statuses.set(teamId, { state: "error", errorMessage: errorMessage(error) });
    return false;
  }

  private async syncRecords(lease: TeamLease, runtime: TeamRuntime): Promise<{ applied: boolean; pruned: boolean }> {
    const teamId = runtime.teamId;
    let remote = await this.api.getRecords(lease, teamId, runtime.records.baseline ? runtime.records.etag : null);
    const baseline = remote.payload ? buildBaseline(remote.payload) : (runtime.records.baseline ?? new Map());
    // 읽기 전용은 레코드를 올리지 않는다(서버도 거절한다) — 받기만 한다.
    const editable = this.canEditRecords(teamId);
    if (editable) {
      this.materializeImplicitGroups(runtime);
    }
    const before = this.storage.teamVaultFingerprint(teamId);
    // 올릴 것을 모으기 전의 모습이다. 모으는 사이에 고친 것은 여기에 없어서, 다음 pushDirty 가 그것을 올린다.
    const signature = this.storage.teamSyncSignatures(teamId)?.records ?? null;
    const delta = await this.buildRecordDelta(runtime, baseline, editable);
    if (delta.builder.count > 0 || delta.builder.held.length > 0) {
      let tooLarge: SyncPushEntry[] = [];
      if (editable && delta.builder.count > 0) {
        tooLarge = await this.api.pushRecords(lease, teamId, delta.builder.payload, TEAM_SYNC_DATA_FLOOR);
        assertActive(lease);
      }
      // 읽기 전용이면 이 기기에 남은 다른 모습(역할이 바뀌기 전에 고친 것 등)을 서버 것으로 되돌린다.
      runtime.scope.syncOutbox.clearMany(delta.deletions);
      // 너무 커서 못 올린 레코드가 남았으면 받은 것을 적용하지 않는다 — 서버 사본으로 갈아 끼우면 그것을 잃는다.
      this.throwIfOversized(runtime, delta.builder, tooLarge);
      remote = await this.api.getRecords(lease, teamId, null);
    }
    if (!remote.payload) {
      // 올릴 것도 없고 서버도 그대로다 — 맞춰진 상태다.
      runtime.records.settled = signature;
      return { applied: false, pruned: false };
    }
    assertActive(lease);
    if (this.storage.teamVaultFingerprint(teamId) !== before) {
      // 그 사이 로컬에서 고쳤다. 덮지 않고, 그것부터 올리는 다음 차례에 받는다.
      this.pushDirty();
      return { applied: false, pruned: false };
    }
    const rebased = this.applyRecords(runtime, remote.payload);
    const reupload = rebased && editable;
    runtime.records = {
      etag: remote.etag,
      baseline: buildBaseline(remote.payload),
      // 옮긴 워크스페이스는 아직 올리지 않았다 — 맞춰진 것으로 적지 않는다(읽기 전용은 올리지 않으니 맞춰진 것이다).
      settled: reupload ? null : (this.storage.teamSyncSignatures(teamId)?.records ?? null),
    };
    if (reupload) {
      // 그룹 이름이 바뀐 것을 따라 워크스페이스 경로를 옮겼다 — 되올린다.
      this.pushDirty();
    }
    return { applied: true, pruned: this.storage.pruneTeamMemberPrefs(teamId) };
  }

  /** 이 팀의 레코드를 고치고 올릴 수 있는지(멤버 이상). */
  private canEditRecords(teamId: string): boolean {
    const role = this.storage.getTeamState(teamId)?.info.role;
    return role ? canEditTeamVault(role) : false;
  }

  // 호스트만 있던 그룹 경로를 그룹 레코드로 만든다(개인 push 와 같다). 그래야 다른 기기가 그 그룹의
  // 이름을 바꿀 때 ID 로 따라간다.
  private materializeImplicitGroups(runtime: TeamRuntime): void {
    const groups = runtime.scope.groups.list();
    const materialized = materializeImplicitHostGroups(groups, runtime.scope.hosts.list());
    if (materialized.length !== groups.length) {
      runtime.scope.groups.replaceAll(materialized);
    }
  }

  private async buildRecordDelta(
    runtime: TeamRuntime,
    baseline: Map<string, number>,
    editable: boolean,
  ): Promise<{ builder: DeltaBuilder; deletions: SyncDeletionRecord[] }> {
    const { scope } = runtime;
    // 읽기 전용은 올리지 않으므로 너무 큰 것을 붙들 일도 없다(받은 것으로 되돌린다).
    const builder = new DeltaBuilder(baseline, runtime.dekBase64, editable ? runtime.oversized : undefined);
    await forEachTeamRecord(scope, (kind, id, updatedAt, value) => builder.add(kind, id, updatedAt, value));
    // 앱 설정(preferences)은 팀에 없다.
    const deletions = scope.syncOutbox.list().filter((entry) => entry.kind !== "preferences");
    for (const entry of deletions) {
      builder.addDeletion(entry.kind, entry.recordId, entry.deletedAt);
    }
    return { builder, deletions };
  }

  /**
   * 그것만으로 앞단 본문 한도를 넘어 못 올린 레코드를 적어 두고(그 시각 그대로인 동안 다시 보내지 않는다), 그런 것이
   * 남았으면 던진다 — 부른 쪽은 받은 것을 적용하지 않는다. 나머지는 이미 다 올렸다.
   */
  private throwIfOversized(runtime: TeamRuntime, builder: DeltaBuilder, tooLarge: SyncPushEntry[]): void {
    const left = [...builder.held];
    for (const entry of tooLarge) {
      const key = baselineKey(entry.kind, entry.record.id);
      const added = builder.added.get(key);
      if (!added) {
        continue;
      }
      const record = { updatedAt: added.updatedAt, bytes: entry.bytes, label: added.label };
      runtime.oversized.set(key, record);
      left.push(record);
    }
    if (left.length > 0) {
      throw new SyncRecordTooLargeError(describeOversized(left));
    }
  }

  /** 받은 팀 레코드로 그 팀 볼트를 갈아 끼운다. 그룹 이름 변경을 따라 워크스페이스를 옮겼으면 true. */
  private applyRecords(runtime: TeamRuntime, payload: TeamSyncPayload): boolean {
    const { teamId, dekBase64, scope } = runtime;
    const decode = <T>(kind: string) =>
      liveRecords(payload, kind).map((record) => decodeEncryptedPayload<T>(record.encrypted_payload, dekBase64));
    // 다른 볼트(개인·먼저 있는 팀)와 id 가 겹치는 레코드는 버린다. 개인이 이긴다(설계안 4절).
    const taken = this.storage.collectRecordIdsOutsideTeam(teamId);
    const free =
      <T extends { id: string }>(ids: Set<string>) =>
      (record: T) =>
        !ids.has(record.id);

    const received = decode<GroupRecord>("groups").filter(free(taken.groups));
    // 두 멤버가 받기 전에 같은 이름의 그룹을 만들면 같은 경로 레코드가 둘이다 — 정해진 규칙(dedupeGroupPaths)으로 하나만
    // 담고 나머지는 지움으로 올린다(개인 pull 과 같다). 읽기 전용이면 올리지 못하니 받은 그대로 둔다.
    const { groups, removedGroupIds: duplicateGroupIds } = this.canEditRecords(teamId)
      ? dedupeGroupPaths(received)
      : { groups: received, removedGroupIds: [] as string[] };
    // 이 빌드가 모르는 종류는 담지 않는다(개인 pull 과 같은 이유). 서버 사본은 그대로 남는다.
    const hosts = decode<HostRecord>("hosts")
      .filter((record) => isKnownHostKind(record?.kind))
      .filter(free(taken.hosts))
      .map(stripHostMemberPrefs);
    const knownHosts = decode<KnownHostRecord>("knownHosts").filter(free(taken.knownHosts));
    const portForwards = decode<PortForwardRuleRecord>("portForwards").filter(free(taken.portForwards));
    const dnsOverrides = decode<DnsOverrideRecord>("dnsOverrides").filter(free(taken.dnsOverrides));
    const snippets = decode<SnippetRecord>("snippets").filter(free(taken.snippets));
    const workspaces = decode<SavedWorkspaceRecord>("workspaces")
      .map(normalizeSavedWorkspaceRecord)
      .filter((record): record is SavedWorkspaceRecord => record !== null)
      .filter(free(taken.savedWorkspaces))
      .map(stripWorkspaceMemberPrefs);
    const tailnets = decode<TailnetPayload>("tailnets").filter(free(taken.tailnets));
    const awsProfiles = decode<ManagedAwsProfilePayload>("awsProfiles").filter(free(taken.awsProfiles));
    const secrets = decode<ManagedSecretPayload>("secrets").filter(
      (secret) => !taken.secretMetadata.has(secret.secretRef),
    );

    // 그룹 이름 변경을 따라 워크스페이스 경로를 옮긴다(개인 pull 과 같은 규칙).
    const renamed = collectRenamedGroupPaths(
      materializeImplicitHostGroups(scope.groups.list(), scope.hosts.list()),
      groups,
    );
    const savedWorkspaces =
      renamed.length > 0
        ? rebaseSavedWorkspaceGroups(workspaces, renamed, new Set(collectGroupPaths(groups, hosts)), nowIso())
        : workspaces;

    const stored = toStoredTeamRecords(
      { groups, hosts, knownHosts, portForwards, dnsOverrides, snippets, savedWorkspaces, tailnets, awsProfiles, secrets },
      this.storage.getTeamState(teamId)?.secure,
    );
    this.storage.replaceTeamVault(teamId, stored.records, stored.secure);
    // 뺀 레코드의 지움은 그 레코드의 시각보다 뒤로 적는다 — 시계 빠른 멤버가 만든 것이어도 서버가 받게(team-write-times).
    const removedAt = nowIso();
    for (const id of duplicateGroupIds) {
      const removed = received.find((record) => record.id === id);
      scope.syncOutbox.upsertDeletion("groups", id, writeTimeAfter(removedAt, removed?.updatedAt));
    }
    return savedWorkspaces.some((record, index) => record !== workspaces[index]) || duplicateGroupIds.length > 0;
  }

  /**
   * 되살린 레코드에 붙일 시각 — 지금, 그러나 마지막으로 받은 서버 사본의 그 레코드보다는 늦게. 서버와 올리기는 시각이
   * 더 늦은 쪽을 받으므로, 시계가 늦은 기기에서 되살리면 남이 지운 표시가 이겨 되살린 것이 조용히 사라진다.
   */
  writeTimeAfterServer(teamId: string, records: ReadonlyArray<{ kind: string; id: string }>): string {
    const baseline = this.runtimes.get(teamId)?.records.baseline;
    let latest = Date.now();
    for (const { kind, id } of records) {
      const known = baseline?.get(baselineKey(kind, id));
      if (known !== undefined && known >= latest) {
        latest = known + 1;
      }
    }
    return new Date(latest).toISOString();
  }

  /** 내 개인 칸을 맞춘다. 내 개인 DEK 로 잠그고 받는다 — 팀 키로는 안 열린다. 받은 것이 있으면 true. */
  private async syncPrivate(lease: TeamLease, runtime: TeamRuntime): Promise<boolean> {
    const teamId = runtime.teamId;
    const key = lease.personalKeyBase64;
    let remote = await this.api.getPrivate(lease, teamId, runtime.private.baseline ? runtime.private.etag : null);
    const baseline = remote.payload ? buildBaseline(remote.payload) : (runtime.private.baseline ?? new Map());
    const local = this.storage.readTeamMemberPrefs(teamId);
    if (!local) {
      throw new TeamVaultNotFoundError(teamId);
    }
    const before = JSON.stringify(memberPrefsToCompare(local));
    const deletions = this.storage.listTeamPrivateDeletions(teamId);
    const builder = new DeltaBuilder(baseline, key, runtime.oversized);
    for (const record of local.hostPrefs) builder.add("hostPrefs", record.id, record.updatedAt, record);
    for (const record of local.workspacePrefs) builder.add("workspacePrefs", record.id, record.updatedAt, record);
    // 내 자격 증명은 이 기기에서 잠근 것을 풀어 내 개인 DEK 로 다시 잠가 올린다(팀 키로는 안 열린다).
    for (const kind of TEAM_PRIVATE_SECRET_KINDS) {
      for (const record of local[kind]) {
        const credentials = readStoredCredentials(kind, record.value);
        if (credentials) {
          builder.add(kind, record.id, record.updatedAt, { id: record.id, updatedAt: record.updatedAt, credentials });
        }
      }
    }
    for (const entry of deletions) builder.addDeletion(entry.kind, entry.recordId, entry.deletedAt);
    if (builder.count > 0 || builder.held.length > 0) {
      let tooLarge: SyncPushEntry[] = [];
      if (builder.count > 0) {
        tooLarge = await this.api.putPrivate(lease, teamId, builder.payload);
        assertActive(lease);
      }
      if (tooLarge.length > 0 || builder.held.length > 0) {
        // 올린 지움은 치우고, 받은 것은 적용하지 않는다(팀 레코드와 같은 까닭).
        this.storage.settleTeamPrivatePush(teamId, deletions);
        this.throwIfOversized(runtime, builder, tooLarge);
      }
      remote = await this.api.getPrivate(lease, teamId, null);
    }
    assertActive(lease);
    this.storage.settleTeamPrivatePush(teamId, deletions);
    if (!remote.payload) {
      runtime.private.settled = this.storage.teamSyncSignatures(teamId)?.private ?? null;
      return false;
    }
    const current = this.storage.readTeamMemberPrefs(teamId);
    if (!current || JSON.stringify(memberPrefsToCompare(current)) !== before) {
      // 그 사이 내 설정을 고쳤다. 덮지 않고 다음 차례에 올린 뒤 받는다.
      this.pushDirty();
      return false;
    }
    const payload = remote.payload;
    const decode = <T>(kind: string, normalize: (value: unknown) => T | null) =>
      liveRecords(payload, kind)
        .map((record) => normalize(decodeEncryptedPayload<unknown>(record.encrypted_payload, key)))
        .filter((record): record is T => record !== null);
    const receiveCredentials = (kind: TeamPrivateSecretKind): TeamPrivateSecretRecord[] => {
      const lockedHere = new Map(current[kind].map((record) => [record.id, record]));
      return decode<RemoteCredentials>(kind, (value) => normalizeRemoteCredentials(kind, value)).map((record) => {
        // 같은 판이면 이 기기에서 잠근 값을 그대로 둔다 — 다시 잠그면 내용이 같아도 상태 파일이 바뀐다.
        const local = lockedHere.get(record.id);
        return local && local.updatedAt === record.updatedAt
          ? local
          : {
              id: record.id,
              updatedAt: record.updatedAt,
              value: encodeSecretForStorage(JSON.stringify(record.credentials)),
            };
      });
    };
    this.storage.replaceTeamMemberPrefs(
      teamId,
      {
        hostPrefs: decode<TeamHostPrefsRecord>("hostPrefs", normalizeTeamHostPrefsRecord),
        workspacePrefs: decode<TeamWorkspacePrefsRecord>("workspacePrefs", normalizeTeamWorkspacePrefsRecord),
        hostCredentials: receiveCredentials("hostCredentials"),
      },
      // 지운 칸은 이 기기에 남지 않는다 — 같은 칸을 다시 쓸 때 그 지움보다 뒤로 적도록 저장소가 기억한다.
      TEAM_PRIVATE_KINDS.flatMap((kind) =>
        (payload[kind] ?? [])
          .filter((record) => record.deleted_at)
          .map((record) => ({ kind, recordId: record.id, deletedAt: record.updated_at })),
      ),
    );
    runtime.private = {
      etag: remote.etag,
      baseline: buildBaseline(payload),
      settled: this.storage.teamSyncSignatures(teamId)?.private ?? null,
    };
    return true;
  }
}

/**
 * 팀 볼트의 레코드를 서버에 올리는 모양으로 하나씩 넘긴다(종류·id·시각·값). 사람마다 다른 값과 키(tailnet auth key·
 * AWS 정적 키)는 뺀다 — 키는 넣은 기기에만 둔다(team-member-prefs.ts). 올리기와 되살리기(지금 것과 견주기)가 함께 쓴다.
 */
export async function forEachTeamRecord(
  scope: Omit<VaultScope, "id">,
  visit: (kind: string, id: string, updatedAt: string, value: unknown) => void,
): Promise<void> {
  for (const record of scope.groups.list()) visit("groups", record.id, record.updatedAt, record);
  for (const record of scope.hosts.list().map(stripHostMemberPrefs)) visit("hosts", record.id, record.updatedAt, record);
  for (const record of scope.knownHosts.list()) visit("knownHosts", record.id, record.updatedAt, record);
  for (const record of scope.portForwards.list()) visit("portForwards", record.id, record.updatedAt, record);
  for (const record of scope.dnsOverrides.list()) visit("dnsOverrides", record.id, record.updatedAt, record);
  for (const record of scope.snippets.list()) visit("snippets", record.id, record.updatedAt, record);
  for (const record of scope.savedWorkspaces.list().map(stripWorkspaceMemberPrefs)) {
    visit("workspaces", record.id, record.updatedAt, record);
  }
  for (const record of scope.tailnets.listPayloads()) {
    visit("tailnets", record.id, record.updatedAt, stripTailnetAuthKey(record));
  }
  for (const record of scope.awsProfiles.listPayloads()) {
    visit("awsProfiles", record.id, record.updatedAt, stripAwsProfileKeys(record));
  }
  for (const entry of scope.secretMetadata.list()) {
    const raw = await scope.secrets.load(entry.secretRef);
    if (raw) {
      const secret = JSON.parse(raw) as ManagedSecretPayload;
      visit("secrets", entry.secretRef, secret.updatedAt, secret);
    }
  }
}

/** 팀 레코드 묶음 — 서버에 올리는 모양 그대로(키 없음). 받은 것과 되살린 것을 이 기기 모양으로 바꿀 때 쓴다. */
export interface TeamRecordSet {
  groups: GroupRecord[];
  hosts: HostRecord[];
  knownHosts: KnownHostRecord[];
  portForwards: PortForwardRuleRecord[];
  dnsOverrides: DnsOverrideRecord[];
  snippets: SnippetRecord[];
  savedWorkspaces: SavedWorkspaceRecord[];
  tailnets: TailnetPayload[];
  awsProfiles: ManagedAwsProfilePayload[];
  secrets: ManagedSecretPayload[];
}

/**
 * 팀 레코드를 이 기기의 팀 볼트 모양(레코드와 잠근 비밀값)으로 바꾼다. 로그인한 계정과 키는 사람 것이라 섞여 와도
 * 담지 않고(옛 앱), 이 기기에 넣어 둔 키(here — 내 것을 공유하며 채운 것 포함)만 얹는다.
 */
export function toStoredTeamRecords(
  set: TeamRecordSet,
  here: DesktopVaultSecure | undefined,
): { records: Omit<DesktopVaultData, "syncOutbox">; secure: DesktopVaultSecure } {
  return {
    records: {
      groups: set.groups,
      hosts: set.hosts,
      knownHosts: set.knownHosts,
      portForwards: set.portForwards,
      dnsOverrides: set.dnsOverrides,
      snippets: set.snippets,
      savedWorkspaces: set.savedWorkspaces,
      tailnets: set.tailnets.map(({ loginName: _theirs, authKey: _person, ...tailnet }) =>
        normalizeTailnetPayloadForStorage(tailnet),
      ),
      awsProfiles: set.awsProfiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        kind: profile.kind,
        updatedAt: profile.updatedAt,
      })),
      secretMetadata: set.secrets.map(secretMetadataFromSyncedSecret),
    },
    secure: {
      managedSecretsByRef: Object.fromEntries(
        set.secrets.map((secret) => [secret.secretRef, encodeSecretForStorage(JSON.stringify(secret))]),
      ),
      tailnetAuthKeysById: Object.fromEntries(
        set.tailnets.flatMap((tailnet) => {
          const key = here?.tailnetAuthKeysById[tailnet.id];
          return key ? [[tailnet.id, key]] : [];
        }),
      ),
      managedAwsProfilesById: Object.fromEntries(
        set.awsProfiles.map((profile) => [
          profile.id,
          lockReceivedAwsProfile(stripAwsProfileKeys(profile), here?.managedAwsProfilesById[profile.id]),
        ]),
      ),
    },
  };
}

/**
 * 받은 팀 AWS 프로필을 이 기기에 담을 값. 정적 프로필이면 이 기기에 있던 키를 얹는다 — 키는 팀에 올리지 않으니 받은
 * 것에는 없다. 얹은 결과가 이 기기 것과 같으면 잠가 둔 값을 그대로 쓴다(Windows 는 같은 내용도 잠글 때마다 결과가
 * 달라 상태 파일이 괜히 바뀐다).
 */
function lockReceivedAwsProfile(
  received: ManagedAwsProfilePayload,
  here: StoredEncryptedValue | undefined,
): StoredEncryptedValue {
  const local = here ? readLockedAwsProfile(here) : null;
  const next =
    received.kind === "static" && local?.kind === "static"
      ? { ...received, accessKeyId: local.accessKeyId, secretAccessKey: local.secretAccessKey }
      : received;
  return here && isDeepStrictEqual(local, next) ? here : encodeSecretForStorage(JSON.stringify(next));
}

/** 이 기기에 잠가 둔 프로필. 풀 수 없으면(깨진 값) 없는 것으로 본다 — 받기를 막을 이유는 없다. */
function readLockedAwsProfile(value: StoredEncryptedValue): ManagedAwsProfilePayload | null {
  try {
    const raw = decodeSecretFromStorage(value);
    return raw ? (JSON.parse(raw) as ManagedAwsProfilePayload) : null;
  } catch {
    return null;
  }
}

/** 받기 전에 그 사이 내 설정을 고쳤는지 볼 몫(이 기기의 테마는 빼고). */
function memberPrefsToCompare(prefs: TeamMemberPrefsSnapshot): unknown[] {
  return [prefs.hostPrefs, prefs.workspacePrefs, ...TEAM_PRIVATE_SECRET_KINDS.map((kind) => prefs[kind])];
}

/** 내 개인 칸에 올린 자격 증명 한 건(호스트·AWS 프로필). */
interface RemoteCredentials {
  id: string;
  updatedAt: string;
  credentials: object;
}

function normalizeRemoteCredentials(kind: TeamPrivateSecretKind, value: unknown): RemoteCredentials | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  const credentials = TEAM_MEMBER_CREDENTIAL_NORMALIZERS[kind](record.credentials);
  return typeof record.id === "string" && record.id && typeof record.updatedAt === "string" && credentials
    ? { id: record.id, updatedAt: record.updatedAt, credentials }
    : null;
}

/** 이 기기에서 safeStorage 로 잠근 자격 증명을 푼다. 못 풀면 null(올리지 않는다). */
function readStoredCredentials(kind: TeamPrivateSecretKind, value: StoredEncryptedValue): object | null {
  const json = decodeSecretFromStorage(value);
  if (!json) {
    return null;
  }
  try {
    return TEAM_MEMBER_CREDENTIAL_NORMALIZERS[kind](JSON.parse(json));
  } catch {
    return null;
  }
}

function assertActive(lease: TeamRequestLease): void {
  if (!lease.isActive()) {
    throw new TeamLeaseExpiredError();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
