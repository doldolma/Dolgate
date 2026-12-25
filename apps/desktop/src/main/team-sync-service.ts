import { isDeepStrictEqual } from "node:util";
import {
  contestedRecords,
  canEditTeamVault,
  collectGroupPaths,
  dedupeGroupPaths,
  deriveTeamInviteJoinToken,
  isChangedKind,
  isKnownHostKind,
  isTeamCryptoError,
  materializeImplicitHostGroups,
  mergeRemoteRecords,
  normalizeSavedWorkspaceRecord,
  normalizeServerUrl,
  openTeamInviteBox,
  parseTeamInviteLink,
  SYNC_DATA_FLOOR_HEADER,
  SyncStopError,
  unwrapTeamDek,
  wrapTeamDek,
  type ChangedKind,
  type ChangeLog,
  type ManagedAwsProfilePayload,
  type ManagedSecretPayload,
  type DnsOverrideRecord,
  type GroupRecord,
  type HostRecord,
  type KnownHostRecord,
  type PortForwardRuleRecord,
  type SavedWorkspaceRecord,
  type ServerInfoRead,
  type ServerInfoReader,
  type SnippetRecord,
  type SyncCursor,
  type SyncOutboxEntry,
  type SyncRecord,
  type SyncRemoteAnswer,
  type SyncStop,
  type TailnetPayload,
  type TeamAvailability,
  deriveSyncOutbox,
  nextServerAt,
  recordSentAt,
} from "@shared";
import type { AuthSyncContext } from "./auth-service";
import { normalizeTailnetPayloadForStorage, SyncOutboxRepository } from "./database";
import { forgetMcpHostRules } from "./mcp-host-rules";
import { isDeveloperModeOn } from "./developer-mode";
import { t } from "./i18n";
import { decodeSecretFromStorage, encodeSecretForStorage } from "./secret-store";
import { createDesktopServerInfoReader } from "./server-info";
import {
  getDesktopStateStorage,
  normalizeTeamHostPrefsRecord,
  normalizeTeamWorkspacePrefsRecord,
  TEAM_PRIVATE_SECRET_KINDS,
  VAULT_FIELD_OF_KIND,
  type DesktopVaultData,
  type DesktopVaultSecure,
  type StoredEncryptedValue,
  type SyncDeletionRecord,
  type TeamMemberPrefsSnapshot,
  type TeamPrivateDeletionRecord,
  type TeamPrivateKind,
  type TeamPrivateSecretKind,
} from "./state-storage";
import {
  collectRenamedGroupPaths,
  decodeEncryptedPayload,
  encodeEncryptedPayload,
  liftSavedWorkspacesFromRemovedGroups,
  rebaseSavedWorkspaceGroups,
  secretMetadataFromSyncedSecret,
  SyncVaultDecodeError,
  type TeamSyncVault,
  type TeamVaultSyncPorts,
} from "./sync-service";
import {
  isTeamApiError,
  TeamApi,
  TeamLeaseExpiredError,
  type TeamApiAuth,
  type TeamRequestLease,
  type TeamSummary,
} from "./team-api";
import {
  stripAwsProfileKeys,
  stripHostMemberPrefs,
  stripTailnetAuthKey,
  stripWorkspaceMemberPrefs,
  TEAM_MEMBER_CREDENTIAL_NORMALIZERS,
} from "./team-member-prefs";
import { createTeamVaultScope } from "./team-vault-scope";
import {
  changeLogCandidate,
  deleteMergedGroups,
  reconcileReceived,
  storedChangeLog,
  sweepExpiredChanges,
  type ReceivedRecord,
} from "./vault-history-sync";
import type { TeamVaultScope, VaultScope, VaultSecretStore } from "./vault-catalog";
import { TeamVaultNotFoundError, vaultRootOf } from "./vault-root";

/*
 * 팀 볼트. 앱의 동기화 루프(개인 동기화 SyncService 가 맡는다)가 팀 목록과 팀마다 팀 칸·내 칸을 맞출 때 여기를 부른다.
 *
 * - 팀 목록(GET /teams)을 적용한다: 빠진 팀은 이 기기에서 지우고(그 팀 연결을 닫는다), 새 팀은 키를 풀어 연다. 사본이 없으면
 *   기억해 둔 링크로 마저 들어간다. 팀 키는 메모리에만 둔다.
 * - 팀 칸은 팀 키로, 내 칸은 내 개인 DEK 로 잠근다. 올릴 것은 '서버에 있는 시각' 표로 센다(sync-service deriveSyncOutbox).
 * - 받은 것은 레코드마다 나중 시각이 이긴 것만 지금 사본에 얹는다(개인 동기화와 같다). 읽기 전용이면 서버 것을 그대로 따른다.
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

/** 루프를 부르는 쪽(개인 동기화) — 팀 관리 뒤 팀 목록을 다시 읽고, 로컬 편집을 올린다. */
export interface TeamSyncLoopControl {
  pushDirty(): Promise<unknown>;
  refreshTeams(): Promise<void>;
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
  /** 서버 정보(/api/info) 읽기 — 앱에서는 개인 동기화·팀 기록·로그인과 하나를 함께 쓴다. 없으면 제 것을 둔다. */
  serverInfo?: ServerInfoReader;
  storage?: DesktopStateStorage;
  /** 이 기기에서 팀을 쓰는가(개발자 모드). 없으면 상태의 설정을 읽는다. */
  teamsEnabled?: () => boolean;
}

interface OpenTeam {
  teamId: string;
  dekBase64: string;
  scope: Omit<TeamVaultScope, "id">;
}

/** 올릴 수 있는 레코드 하나 — 서버에 올리는 모양 그대로의 값(암호화 전). */
interface TeamCandidate {
  kind: string;
  id: string;
  updatedAt: string;
  value: unknown;
}

/** 내 칸의 레코드 종류 — 서버에 이 이름 그대로 올라간다. */
const TEAM_PRIVATE_KINDS: readonly TeamPrivateKind[] = ["hostPrefs", "workspacePrefs", ...TEAM_PRIVATE_SECRET_KINDS];

/** 팀 볼트의 레코드 칸. */
const VAULT_FIELDS = [
  "groups",
  "hosts",
  "knownHosts",
  "portForwards",
  "dnsOverrides",
  "snippets",
  "savedWorkspaces",
  "tailnets",
  "awsProfiles",
  "secretMetadata",
] as const;

function nowIso(): string {
  return new Date().toISOString();
}

/** 레코드 종류의 칸. 이 빌드가 모르는 종류면 없다. */
function fieldOf(kind: string): (typeof VAULT_FIELDS)[number] | undefined {
  return isChangedKind(kind) ? VAULT_FIELD_OF_KIND[kind] : undefined;
}

function recordKey(kind: string, id: string): string {
  return `${kind}\0${id}`;
}

function vaultKey(vault: TeamSyncVault): string {
  return `${vault.kind}:${vault.teamId}`;
}

function isStale(error: unknown): boolean {
  return (
    error instanceof TeamLeaseExpiredError ||
    error instanceof TeamVaultNotFoundError ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export class TeamSyncService implements TeamVaultSyncPorts {
  private readonly auth: TeamSyncAuth;
  private readonly secretStore: TeamSyncServiceOptions["secretStore"];
  private readonly api: TeamApi;
  private readonly storage: DesktopStateStorage;
  private readonly onChanged: () => void;
  private readonly onTeamForgotten: (teamId: string, hostIds: ReadonlySet<string>) => void;
  private readonly serverInfo: ServerInfoReader;
  private readonly teamsEnabled: () => boolean;
  private readonly open = new Map<string, OpenTeam>();
  private readonly statuses = new Map<string, TeamSyncStatus>();
  // 링크로 들어가 서버 목록에 아직 안 보인 팀 — 그 사이 읽은 목록이 이 팀을 '빠진 팀'으로 지우지 않게 한다.
  private readonly joining = new Set<string>();
  // outbox() 가 센 레코드 — 바로 이어지는 build() 가 그 값을 올린다(seq 와 올린 값이 같은 판이다).
  private readonly counted = new Map<string, Map<string, TeamCandidate>>();
  private loop: TeamSyncLoopControl | null = null;
  // 루프가 연 계정·볼트 — 팀 키를 풀고 내 칸을 잠그는 개인 DEK 가 여기 있다.
  private context: AuthSyncContext | null = null;
  private abort = new AbortController();

  constructor(options: TeamSyncServiceOptions) {
    this.auth = options.auth;
    this.secretStore = options.secretStore;
    this.api = options.api ?? new TeamApi(options.auth);
    this.serverInfo = options.serverInfo ?? createDesktopServerInfoReader();
    this.storage = options.storage ?? getDesktopStateStorage();
    this.onChanged = options.onChanged ?? (() => undefined);
    this.onTeamForgotten = options.onTeamForgotten ?? (() => undefined);
    this.teamsEnabled = options.teamsEnabled ?? isDeveloperModeOn;
  }

  /**
   * 개발자 모드를 바꿨다. 끄면 연 팀의 키와 상태를 버린다 — 로컬 팀 데이터는 그대로 두고 보이지 않게만 한다(팀 볼트
   * 출처가 빈 목록을 준다). 켜든 끄든 화면·코어 설정을 다시 맞추고, 루프를 깨워 팀 목록을 새로 따르게 한다.
   */
  applyDeveloperMode(on: boolean): void {
    if (!on) {
      this.noteLoopStopped();
    }
    this.onChanged();
    void this.refreshTeams().catch(() => undefined);
  }

  /** 루프를 부르는 쪽을 붙인다(main). */
  setLoop(loop: TeamSyncLoopControl | null): void {
    this.loop = loop;
  }

  /** 팀마다의 상태. 잘 돌고 있는 팀은 "ready" 다. */
  listStatuses(): Record<string, TeamSyncStatus> {
    return Object.fromEntries(this.statuses);
  }

  /** 이 계정으로 팀을 쓸 수 있는지. 화면이 팀 메뉴를 그릴지 정한다. */
  async getAvailability(): Promise<TeamAvailability> {
    if (!this.teamsEnabled()) {
      return { available: false, reason: "developer-mode-off" };
    }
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
    let read: ServerInfoRead;
    try {
      read = await this.serverInfo.read(context.serverUrl);
    } catch {
      // 못 읽었다(끊김·5xx). 팀 목록이 판정한다 — 쓸 수 있는 것으로 둔다.
      return { available: true };
    }
    // 정보가 없으면(/api/info 가 없는 옛 서버) 팀도 없다.
    return read.kind === "info" && read.info.capabilities?.teams?.enabled === true
      ? { available: true }
      : { available: false, reason: "server-unsupported" };
  }

  /** 팀 목록과 모든 볼트를 한 번 맞추고 기다린다(팀 관리 뒤). */
  refreshTeams(): Promise<void> {
    return this.loop?.refreshTeams() ?? Promise.resolve();
  }

  /** 로컬에서 팀 데이터·내 설정을 고쳤다 — 올린다. */
  pushDirty(): Promise<void> {
    return this.loop ? this.loop.pushDirty().then(() => undefined) : Promise.resolve();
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

  /** 메모리의 팀 키를 버린다(로그아웃·계정 전환). 로컬 데이터는 그대로다. */
  stop(): void {
    this.noteLoopStopped();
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
    const team = this.open.get(teamId);
    const context = captureTeamContext(this.auth);
    if (!team || !context) {
      return null;
    }
    const signal = this.abort.signal;
    return {
      lease: {
        serverUrl: context.serverUrl,
        accessToken: context.accessToken,
        vaultEpoch: context.vaultEpoch,
        signal,
        isActive: () => !signal.aborted && this.open.get(teamId) === team && this.auth.isSyncContextCurrent(context),
      },
      teamKeyBase64: team.dekBase64,
    };
  }

  /**
   * 링크로 팀에 들어간다. 링크를 먼저 기억해 두므로, 사본을 올리기 전에 앱이 꺼져도 다음 팀 목록 읽기에서 마저 들어간다. 들어간
   * 뒤 팀 목록을 다시 읽어 그 팀을 받는다. 들어간 팀 ID 를 돌려준다.
   */
  async joinWithLink(link: string): Promise<string> {
    const context = captureTeamContext(this.auth);
    if (!context) {
      throw new Error(t("teams.needsUnlockedVault"));
    }
    const lease = this.leaseFor(context);
    const parsed = parseTeamInviteLink(link);
    if (normalizeServerUrl(parsed.serverUrl) !== normalizeServerUrl(lease.serverUrl)) {
      throw new Error(t("teams.inviteOtherServer"));
    }
    const info = await this.api.getInviteInfo(lease, parsed.code, deriveTeamInviteJoinToken(parsed.secret));
    assertActive(lease);
    this.joining.add(info.teamId);
    try {
      await this.secretStore.save(pendingTeamJoinAccount(info.teamId), link);
      assertActive(lease);
      const recover = Boolean(this.storage.getTeamState(info.teamId)?.info.wrappedTeamDek);
      await this.completeJoin(lease, context, info.teamId, link, recover, true);
    } catch (error) {
      this.joining.delete(info.teamId);
      throw error;
    }
    this.onChanged();
    await this.refreshTeams();
    return info.teamId;
  }

  // ── 루프 포트 ─────────────────────────────────────────────────────────────

  cursor(vault: TeamSyncVault): SyncCursor | null {
    return this.storage.getSyncPosition(vault).cursor;
  }

  async outbox(vault: TeamSyncVault): Promise<SyncOutboxEntry[]> {
    if (vault.kind === "teamMine") {
      const prefs = this.storage.readTeamMemberPrefs(vault.teamId);
      if (!prefs || !this.open.has(vault.teamId)) {
        return [];
      }
      const candidates = memberCandidates(prefs);
      this.counted.set(vaultKey(vault), new Map(candidates.map((candidate) => [recordKey(candidate.kind, candidate.id), candidate])));
      return deriveSyncOutbox(candidates, this.storage.listTeamPrivateDeletions(vault.teamId), this.storage.getSyncPosition(vault).serverAt);
    }
    const team = this.open.get(vault.teamId);
    if (!team) {
      return [];
    }
    if (this.canEdit(vault.teamId)) {
      // 호스트만 있던 그룹 경로를 그룹 레코드로 만든다(개인과 같다) — 다른 기기가 그 그룹 이름을 바꿀 때 ID 로 따라간다.
      const groups = team.scope.groups.list();
      const materialized = materializeImplicitHostGroups(groups, team.scope.hosts.list());
      if (materialized.length !== groups.length) {
        team.scope.groups.replaceAll(materialized);
      }
      sweepExpiredChanges(vaultRootOf(vault.teamId));
    }
    const candidates = await this.collectCandidates(team);
    this.counted.set(vaultKey(vault), new Map(candidates.map((candidate) => [recordKey(candidate.kind, candidate.id), candidate])));
    // 앱 설정(preferences)은 팀에 없다.
    const deletions = team.scope.syncOutbox.list().filter((entry) => entry.kind !== "preferences");
    return deriveSyncOutbox(candidates, deletions, this.storage.getSyncPosition(vault).serverAt);
  }

  async build(vault: TeamSyncVault, kind: string, id: string): Promise<SyncRecord | null> {
    const key = vault.kind === "team" ? this.open.get(vault.teamId)?.dekBase64 : this.context?.vaultKeyBase64;
    let candidate = this.counted.get(vaultKey(vault))?.get(recordKey(kind, id));
    if (!candidate) {
      await this.outbox(vault);
      candidate = this.counted.get(vaultKey(vault))?.get(recordKey(kind, id));
    }
    if (!key || !candidate) {
      return null;
    }
    return {
      id,
      encrypted_payload: encodeEncryptedPayload(JSON.stringify(candidate.value), key),
      updated_at: candidate.updatedAt,
    };
  }

  async markSent(vault: TeamSyncVault, sent: SyncOutboxEntry[]): Promise<void> {
    if (!this.storage.getTeamState(vault.teamId)) {
      return;
    }
    this.storage.updateSyncPosition(vault, (position) => recordSentAt(position.serverAt, sent));
    const deletions = sent.flatMap((entry) =>
      entry.op === "delete" ? [{ kind: entry.kind, recordId: entry.id, deletedAt: entry.deletedAt }] : [],
    );
    if (deletions.length > 0) {
      if (vault.kind === "team") {
        this.open.get(vault.teamId)?.scope.syncOutbox.clearMany(deletions as SyncDeletionRecord[]);
      } else {
        this.storage.settleTeamPrivatePush(vault.teamId, deletions as TeamPrivateDeletionRecord[]);
      }
    }
    this.markReady(vault.teamId);
  }

  async applyRemote(vault: TeamSyncVault, answer: SyncRemoteAnswer, writable: boolean): Promise<boolean> {
    const changed = vault.kind === "team" ? await this.applyTeamRecords(vault, answer, writable) : this.applyMine(vault, answer);
    this.markReady(vault.teamId);
    return changed;
  }

  /** 팀 목록을 적용한다 — 빠진 팀은 지우고, 새 팀은 키를 풀어 연다. 열 수 있는 팀의 ID 를 돌려준다. */
  async applyTeams(teams: TeamSummary[], context: AuthSyncContext): Promise<string[]> {
    if (this.context && this.context !== context) {
      this.noteLoopStopped();
    }
    this.context = context;
    const lease = this.leaseFor(context);
    let changed = false;
    const listed = new Set(teams.map((team) => team.id));
    for (const teamId of this.storage.listTeamIds()) {
      assertActive(lease);
      if (!listed.has(teamId) && !this.joining.has(teamId)) {
        changed = (await this.forgetTeam(teamId, lease)) || changed;
      }
    }
    for (const team of teams) {
      this.joining.delete(team.id);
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
        changed = (await this.openTeam(lease, context, team)) || changed;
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
    return [...this.open.keys()].filter((teamId) => listed.has(teamId) || this.joining.has(teamId));
  }

  openVaults(): TeamSyncVault[] {
    return [...this.open.keys()].flatMap((teamId): TeamSyncVault[] => [
      { kind: "team", teamId },
      { kind: "teamMine", teamId },
    ]);
  }

  pushHeaders(vault: TeamSyncVault): Record<string, string> {
    return vault.kind === "team" ? { [SYNC_DATA_FLOOR_HEADER]: String(TEAM_SYNC_DATA_FLOOR) } : {};
  }

  noteChanged(_vault: TeamSyncVault): void {
    this.onChanged();
  }

  noteStopped(vault: TeamSyncVault, stop: SyncStop): void {
    if (stop.reason !== "outdated") {
      return;
    }
    if (this.statuses.get(vault.teamId)?.state !== "needs-rejoin") {
      this.statuses.set(vault.teamId, { state: "outdated", errorMessage: null });
    }
    this.onChanged();
  }

  noteError(vault: TeamSyncVault, error: unknown): void {
    this.statuses.set(vault.teamId, { state: "error", errorMessage: errorMessage(error) || t("sync.fetchFailed") });
  }

  noteLoopStopped(): void {
    this.joining.clear();
    this.abort.abort();
    this.abort = new AbortController();
    this.open.clear();
    this.statuses.clear();
    this.counted.clear();
    this.context = null;
  }

  // ── 팀 열기·잊기 ───────────────────────────────────────────────────────────

  private leaseFor(context: AuthSyncContext): TeamRequestLease {
    const signal = this.abort.signal;
    return {
      serverUrl: context.serverUrl,
      accessToken: context.accessToken,
      vaultEpoch: context.vaultEpoch,
      signal,
      isActive: () => !signal.aborted && this.auth.isSyncContextCurrent(context),
    };
  }

  /** 팀 키를 푼다. 사본이 없으면 기억해 둔 링크로 마저 들어간다. 새로 열었으면 true. */
  private async openTeam(lease: TeamRequestLease, context: AuthSyncContext, team: TeamSummary): Promise<boolean> {
    if (!team.wrappedTeamDek) {
      const link = await this.secretStore.load(pendingTeamJoinAccount(team.id));
      assertActive(lease);
      if (link) {
        await this.completeJoin(lease, context, team.id, link);
        return true;
      }
      return this.markBlocked(team.id, "needs-rejoin", null);
    }
    let teamDek: Uint8Array;
    try {
      teamDek = unwrapTeamDek(team.wrappedTeamDek, Buffer.from(context.vaultKeyBase64, "base64"), team.id);
    } catch (error) {
      if (!isTeamCryptoError(error)) {
        throw error;
      }
      // 초기화 전 DEK 로 감싼 사본 등. 그 팀만 멈추고 다른 팀과 개인 동기화는 그대로 간다.
      return this.markBlocked(team.id, "needs-rejoin", error.message);
    }
    return this.openWithKey(team.id, Buffer.from(teamDek).toString("base64"));
  }

  private openWithKey(teamId: string, dekBase64: string): boolean {
    if (this.open.get(teamId)?.dekBase64 === dekBase64) {
      return false;
    }
    this.open.set(teamId, { teamId, dekBase64, scope: createTeamVaultScope(teamId) });
    this.statuses.set(teamId, { state: "ready", errorMessage: null });
    return true;
  }

  /** 링크의 상자에서 팀 키를 꺼내 내 개인 DEK 로 감싸 올린다. 끝나면 링크를 지운다. */
  private async completeJoin(lease: TeamRequestLease, context: AuthSyncContext, teamId: string, link: string, recover = false, interactive = false): Promise<void> {
    try {
      const parsed = parseTeamInviteLink(link);
      const joined = await this.api.joinTeam(lease, parsed.code, deriveTeamInviteJoinToken(parsed.secret), recover);
      assertActive(lease);
      if (joined.teamId !== teamId) {
        throw new Error(t("teams.inviteOtherTeam"));
      }
      const { teamDek } = openTeamInviteBox({ secret: parsed.secret, teamId, box: joined.inviteBox });
      const wrappedTeamDek = wrapTeamDek(teamDek, Buffer.from(context.vaultKeyBase64, "base64"), teamId);
      await this.api.putTeamKey(lease, teamId, wrappedTeamDek);
      assertActive(lease);
      await this.secretStore.remove(pendingTeamJoinAccount(teamId));
      assertActive(lease);
      const current = this.storage.getTeamState(teamId)?.info;
      this.storage.upsertTeamInfo(teamId, {
        name: joined.teamName,
        role: joined.role ?? current?.role ?? "member",
        wrappedTeamDek,
        dataFloor: current?.dataFloor ?? 0,
        updatedAt: nowIso(),
      });
      this.openWithKey(teamId, Buffer.from(teamDek).toString("base64"));
    } catch (error) {
      if (isStale(error) || !lease.isActive()) {
        throw error;
      }
      // 링크가 만료·취소됐거나 상자가 안 열린다 — 이 링크로는 더 못 들어간다. 새 링크로 들어와야 한다.
      if (isTeamCryptoError(error) || isTeamApiError(error, "team_invite_invalid")) {
        await this.secretStore.remove(pendingTeamJoinAccount(teamId)).catch(() => undefined);
        if (interactive) throw error;
        this.markBlocked(teamId, "needs-rejoin", error.message);
        return;
      }
      throw error;
    }
  }

  /** 그 팀을 닫는다(키가 없음·앱이 낡음). 상태가 바뀌었으면 true. */
  private markBlocked(teamId: string, state: Exclude<TeamSyncState, "ready">, message: string | null): boolean {
    const wasOpen = this.open.delete(teamId);
    const before = this.statuses.get(teamId);
    this.statuses.set(teamId, { state, errorMessage: message });
    return wasOpen || before?.state !== state;
  }

  private markReady(teamId: string): void {
    if (this.open.has(teamId) && this.statuses.get(teamId)?.state !== "ready") {
      this.statuses.set(teamId, { state: "ready", errorMessage: null });
    }
  }

  /** 팀에서 빠졌다(목록에서 사라짐). 이 기기의 그 팀 데이터와 링크를 지운다. 지웠으면 true. */
  private async forgetTeam(teamId: string, lease?: TeamRequestLease): Promise<boolean> {
    this.open.delete(teamId);
    this.statuses.delete(teamId);
    this.counted.delete(vaultKey({ kind: "team", teamId }));
    this.counted.delete(vaultKey({ kind: "teamMine", teamId }));
    await this.secretStore.remove(pendingTeamJoinAccount(teamId)).catch(() => undefined);
    if (lease) assertActive(lease);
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

  /** 올릴 수 있는 팀 레코드와 이력 — 서버에 올리는 모양 그대로. */
  private async collectCandidates(team: OpenTeam): Promise<TeamCandidate[]> {
    const logs = this.storage.getTeamState(team.teamId)?.data.changes ?? [];
    const candidates: TeamCandidate[] = logs.map(changeLogCandidate);
    await forEachTeamRecord(team.scope, (kind, id, updatedAt, value) => candidates.push({ kind, id, updatedAt, value }));
    return candidates;
  }

  /** 이 팀의 레코드를 고치고 올릴 수 있는지(멤버 이상). */
  private canEdit(teamId: string): boolean {
    const role = this.storage.getTeamState(teamId)?.info.role;
    return role ? canEditTeamVault(role) : false;
  }

  // ── 받은 것 적용 ───────────────────────────────────────────────────────────

  /**
   * 받은 팀 레코드를 적용한다 — 레코드마다 나중 시각이 이긴 것만 지금 사본에 얹는다(한 번의 쓰기에서, 그 순간의 로컬 시각을 다시
   * 보고). 읽기 전용이면 서버 것을 그대로 따른다. 다른 볼트(개인·먼저 있는 팀)와 id 가 겹치는 레코드는 담지 않는다(개인이
   * 이긴다). 로컬이 바뀌었으면 true.
   */
  private async applyTeamRecords(vault: TeamSyncVault, answer: SyncRemoteAnswer, writable: boolean): Promise<boolean> {
    const team = this.open.get(vault.teamId);
    if (!team) {
      return false;
    }
    const candidates = await this.collectCandidates(team);
    const local = new Map(candidates.map((candidate) => [recordKey(candidate.kind, candidate.id), candidate]));
    const deletions = team.scope.syncOutbox.list().filter((entry) => entry.kind !== "preferences");
    const position = this.storage.getSyncPosition(vault);
    const outbox = deriveSyncOutbox(candidates, deletions, position.serverAt);
    const merge = mergeRemoteRecords({
      remote: answer.records,
      full: answer.full,
      outbox,
      writable,
      localTime: (kind, id) => local.get(recordKey(kind, id))?.updatedAt ?? null,
      localRecords: () => candidates.map(({ kind, id }) => ({ kind, id })),
    });
    let taken: Array<{ kind: string; record: SyncRecord; value: unknown }>;
    let contested: Array<{ kind: string; record: SyncRecord; value: unknown }>;
    try {
      taken = merge.take.map(({ kind, record }) => ({
        kind,
        record,
        value: record.deleted_at ? null : decodeEncryptedPayload<unknown>(record.encrypted_payload, team.dekBase64),
      }));
      contested = (writable ? contestedRecords(answer.records, outbox, merge) : []).map(({ kind, record }) => ({
        kind,
        record,
        value: decodeEncryptedPayload<unknown>(record.encrypted_payload, team.dekBase64),
      }));
    } catch (error) {
      if (error instanceof SyncVaultDecodeError) {
        // 팀 키로 풀리지 않는다 — 이 팀만 멈춘다(다시 들어오면 새 사본으로 연다).
        this.markBlocked(vault.teamId, "needs-rejoin", error.message);
        throw new SyncStopError({ reason: "outdated", vault });
      }
      throw error;
    }
    const nextPosition = { cursor: answer.cursor, serverAt: nextServerAt(position.serverAt, answer) };
    const revived = merge.drop.flatMap((entry) =>
      entry.op === "delete" ? [{ kind: entry.kind, recordId: entry.id, deletedAt: entry.deletedAt } as SyncDeletionRecord] : [],
    );
    if (taken.length === 0 && contested.length === 0 && merge.remove.length === 0 && revived.length === 0) {
      this.storage.updateSyncPosition(vault, (draft) => {
        draft.cursor = nextPosition.cursor;
        draft.serverAt = nextPosition.serverAt;
      });
      return false;
    }
    const outside = this.storage.collectRecordIdsOutsideVault(vault.teamId);
    const editable = this.canEdit(vault.teamId);
    let applied = 0;
    let duplicateGroups: GroupRecord[] = [];
    this.storage.patchTeamVault(
      vault.teamId,
      ({ data, secure }, deviceId) => {
        // 읽기 전용이면 합친 것을 올리지 못하니 받은 그대로 둔다.
        applied = patchTeamRecords(data, secure, taken, merge.remove, outside, editable ? { deviceId, contested } : null);
        // 두 멤버가 받기 전에 같은 이름의 그룹을 만들면 같은 경로 레코드가 둘이다 — 정해진 규칙(dedupeGroupPaths)으로 하나만
        // 남기고 나머지는 지움으로 올린다(개인과 같다). 읽기 전용이면 올리지 못하니 받은 그대로 둔다.
        if (editable && applied > 0) {
          const deduped = dedupeGroupPaths(data.groups);
          const removed = new Set(deduped.removedGroupIds);
          duplicateGroups = data.groups.filter((group) => removed.has(group.id));
          data.groups = deduped.groups;
        }
      },
      { position: nextPosition, clearDeletions: revived },
    );
    deleteMergedGroups(vault.teamId, team.scope.syncOutbox, duplicateGroups);
    // 팀 레코드에서 사라진 호스트·워크스페이스의 내 값을 지운다 — 내 칸에 지움이 생기면 올린다.
    if (this.storage.pruneTeamMemberPrefs(vault.teamId)) {
      void this.pushDirty();
    }
    // 지워진 팀 호스트·그룹에 정해 둔 내 MCP 호스트 권한도 지운다(개인 설정이라 개인 볼트의 지움으로 올라간다).
    const gone = (kind: string) => [
      ...taken.filter((entry) => entry.kind === kind && entry.value === null).map((entry) => entry.record.id),
      ...merge.remove.filter((entry) => entry.kind === kind).map((entry) => entry.id),
    ];
    forgetMcpHostRules(this.storage, new SyncOutboxRepository(), "host", gone("hosts"));
    forgetMcpHostRules(this.storage, new SyncOutboxRepository(), "group", [...gone("groups"), ...duplicateGroups.map((group) => group.id)]);
    return applied > 0 || merge.remove.length > 0;
  }

  /** 받은 내 칸을 적용한다 — 기다림 없이 한 번에(읽기·견주기·쓰기 사이에 로컬 편집이 끼지 않는다). 로컬이 바뀌었으면 true. */
  private applyMine(vault: TeamSyncVault, answer: SyncRemoteAnswer): boolean {
    const key = this.context?.vaultKeyBase64;
    const prefs = this.storage.readTeamMemberPrefs(vault.teamId);
    if (!key || !prefs) {
      return false;
    }
    const remote: Record<string, SyncRecord[]> = {};
    for (const kind of TEAM_PRIVATE_KINDS) {
      remote[kind] = answer.records[kind] ?? [];
    }
    const candidates = memberCandidates(prefs);
    const local = new Map(candidates.map((candidate) => [recordKey(candidate.kind, candidate.id), candidate]));
    const position = this.storage.getSyncPosition(vault);
    const merge = mergeRemoteRecords({
      remote,
      full: answer.full,
      outbox: deriveSyncOutbox(candidates, this.storage.listTeamPrivateDeletions(vault.teamId), position.serverAt),
      writable: true,
      localTime: (kind, id) => local.get(recordKey(kind, id))?.updatedAt ?? null,
      localRecords: () => candidates.map(({ kind, id }) => ({ kind, id })),
    });
    const nextPosition = { cursor: answer.cursor, serverAt: nextServerAt(position.serverAt, { records: remote, full: answer.full }) };
    const revived = merge.drop.flatMap((entry) =>
      entry.op === "delete"
        ? [{ kind: entry.kind as TeamPrivateKind, recordId: entry.id, deletedAt: entry.deletedAt }]
        : [],
    );
    if (merge.take.length === 0 && revived.length === 0) {
      this.storage.updateSyncPosition(vault, (draft) => {
        draft.cursor = nextPosition.cursor;
        draft.serverAt = nextPosition.serverAt;
      });
      return false;
    }
    const next = {
      hostPrefs: new Map(prefs.hostPrefs.map((record) => [record.id, record])),
      workspacePrefs: new Map(prefs.workspacePrefs.map((record) => [record.id, record])),
      hostCredentials: new Map(prefs.hostCredentials.map((record) => [record.id, record])),
    };
    for (const { kind, record } of merge.take) {
      let value: unknown;
      try {
        value = record.deleted_at ? null : decodeEncryptedPayload<unknown>(record.encrypted_payload, key);
      } catch (error) {
        if (error instanceof SyncVaultDecodeError) {
          throw new SyncStopError({ reason: "keyChanged" });
        }
        throw error;
      }
      if (kind === "hostPrefs") {
        const prefsRecord = value === null ? null : normalizeTeamHostPrefsRecord(value);
        if (prefsRecord) {
          next.hostPrefs.set(record.id, prefsRecord);
        } else {
          next.hostPrefs.delete(record.id);
        }
      } else if (kind === "workspacePrefs") {
        const prefsRecord = value === null ? null : normalizeTeamWorkspacePrefsRecord(value);
        if (prefsRecord) {
          next.workspacePrefs.set(record.id, prefsRecord);
        } else {
          next.workspacePrefs.delete(record.id);
        }
      } else if (kind === "hostCredentials") {
        const credentials = value === null ? null : normalizeRemoteCredentials(kind, value);
        if (credentials) {
          next.hostCredentials.set(record.id, {
            id: credentials.id,
            updatedAt: credentials.updatedAt,
            value: encodeSecretForStorage(JSON.stringify(credentials.credentials)),
          });
        } else {
          next.hostCredentials.delete(record.id);
        }
      }
    }
    // 지운 칸은 이 기기에 남지 않는다 — 같은 칸을 다시 쓸 때 그 지움보다 뒤로 적도록 저장소가 기억한다.
    const tombstones = TEAM_PRIVATE_KINDS.flatMap((kind) =>
      (remote[kind] ?? [])
        .filter((record) => record.deleted_at)
        .map((record) => ({ kind, recordId: record.id, deletedAt: record.updated_at })),
    );
    this.storage.replaceTeamMemberPrefs(
      vault.teamId,
      {
        hostPrefs: [...next.hostPrefs.values()],
        workspacePrefs: [...next.workspacePrefs.values()],
        hostCredentials: [...next.hostCredentials.values()],
      },
      tombstones,
      { position: nextPosition, clearDeletions: revived },
    );
    return merge.take.length > 0;
  }
}

/**
 * 이긴 팀 레코드를 팀 볼트 사본에 얹는다(patchTeamVault 의 한 쓰기 안에서). 그 순간의 로컬 시각보다 새로울 때만 얹는다 — 받는
 * 사이 이 기기에서 고쳤으면 그것을 둔다. 사람마다 다른 값과 키(tailnet auth key·AWS 정적 키)는 담지 않고, 이 기기에 넣어 둔 키는
 * 그대로 둔다(team-member-prefs.ts). 고칠 수 있는 팀이면(reconcile) 개인과 같이 이력과 합친다. 바뀐 수를 돌려준다.
 */
function patchTeamRecords(
  data: DesktopVaultData,
  secure: DesktopVaultSecure,
  taken: ReadonlyArray<{ kind: string; record: SyncRecord; value: unknown }>,
  remove: ReadonlyArray<{ kind: string; id: string }>,
  outside: Record<ChangedKind, ReadonlySet<string>>,
  reconcile: { deviceId: string; contested: ReadonlyArray<{ kind: string; record: SyncRecord; value: unknown }> } | null,
): number {
  const previousGroups = materializeImplicitHostGroups(data.groups, data.hosts);
  // 받기 전의 그룹 레코드(호스트만으로 있던 경로를 채운 것 말고) — 사라진 그룹을 가른다.
  const previousGroupRecords = data.groups;
  const fields = new Map<string, Map<string, { updatedAt: string }>>();
  for (const field of VAULT_FIELDS) {
    const records = data[field] as unknown as ReadonlyArray<{ id?: string; secretRef?: string | null; updatedAt: string }>;
    fields.set(field, new Map(records.map((record) => [(field === "secretMetadata" ? record.secretRef : record.id) ?? "", record])));
  }
  const changes = new Map(data.changes.map((log) => [log.id, log]));
  const received: ReceivedRecord[] = [];
  const logs: ChangeLog[] = [];
  /** 이 기기의 내용 — 이력과 견줄 때 쓴다. */
  const contentOf = (kind: string, id: string): object | null => {
    if (kind === "awsProfiles") {
      const profile = readLockedAwsProfile(secure.managedAwsProfilesById[id]);
      return profile && stripAwsProfileKeys(profile);
    }
    if (kind === "secrets") {
      const raw = secure.managedSecretsByRef[id] ? decodeSecretFromStorage(secure.managedSecretsByRef[id]) : null;
      return raw ? (JSON.parse(raw) as object) : null;
    }
    const field = fieldOf(kind);
    return (field && fields.get(field)?.get(id)) ?? null;
  };
  let applied = 0;
  const drop = (field: string, id: string) => {
    fields.get(field)?.delete(id);
    if (field === "secretMetadata") {
      delete secure.managedSecretsByRef[id];
    } else if (field === "awsProfiles") {
      delete secure.managedAwsProfilesById[id];
    } else if (field === "tailnets") {
      delete secure.tailnetAuthKeysById[id];
    }
  };
  for (const { kind, record, value } of taken) {
    if (kind === "changes") {
      const here = changes.get(record.id)?.updatedAt;
      if (here !== undefined && !(Date.parse(record.updated_at) > Date.parse(here))) {
        continue;
      }
      applied += 1;
      if (value === null) {
        changes.delete(record.id);
      } else {
        changes.set(record.id, storedChangeLog(value));
        logs.push(value as ChangeLog);
      }
      continue;
    }
    const field = fieldOf(kind);
    const records = field ? fields.get(field) : undefined;
    if (!field || !records) {
      // 이 빌드가 모르는 종류 — 담지 않는다.
      continue;
    }
    const id = record.id;
    const local = records.get(id)?.updatedAt;
    if (local !== undefined && !(Date.parse(record.updated_at) > Date.parse(local))) {
      continue;
    }
    const before = isChangedKind(kind) ? contentOf(kind, id) : null;
    if (value === null) {
      if (records.has(id)) {
        drop(field, id);
        applied += 1;
        if (isChangedKind(kind)) {
          received.push({ kind, id, time: record.updated_at, before, after: null });
        }
      }
      continue;
    }
    // 다른 볼트(개인·먼저 있는 팀)와 id 가 겹치면 담지 않는다 — 개인이 이긴다.
    if (outside[kind as ChangedKind].has(id)) {
      continue;
    }
    applied += 1;
    switch (kind) {
      case "hosts": {
        // 이 빌드가 모르는 종류는 담지 않는다(개인과 같은 이유) — 로컬에서 숨길 뿐 서버 사본은 그대로 남는다.
        const host = value as HostRecord;
        if (isKnownHostKind(host?.kind)) {
          records.set(id, stripHostMemberPrefs(host));
        } else {
          drop(field, id);
        }
        break;
      }
      case "workspaces": {
        const workspace = normalizeSavedWorkspaceRecord(value as SavedWorkspaceRecord);
        if (workspace) {
          records.set(id, stripWorkspaceMemberPrefs(workspace));
        } else {
          drop(field, id);
        }
        break;
      }
      case "tailnets": {
        const { loginName: _theirs, authKey: _person, ...tailnet } = value as TailnetPayload;
        records.set(id, normalizeTailnetPayloadForStorage(tailnet as TailnetPayload));
        break;
      }
      case "awsProfiles": {
        const profile = stripAwsProfileKeys(value as ManagedAwsProfilePayload);
        records.set(id, { id, name: profile.name, kind: profile.kind, updatedAt: profile.updatedAt } as never);
        secure.managedAwsProfilesById[id] = lockReceivedAwsProfile(profile, secure.managedAwsProfilesById[id]);
        break;
      }
      case "secrets": {
        const secret = value as ManagedSecretPayload;
        records.set(id, secretMetadataFromSyncedSecret(secret));
        secure.managedSecretsByRef[id] = encodeSecretForStorage(JSON.stringify(secret));
        break;
      }
      default:
        records.set(id, value as { updatedAt: string });
    }
    const after = contentOf(kind, id);
    if (after && isChangedKind(kind)) {
      received.push({ kind, id, time: record.updated_at, before, after });
    }
  }
  for (const { kind, record, value } of reconcile?.contested ?? []) {
    // 받는 사이 이 기기에서 지웠으면 둔다.
    const before = contentOf(kind, record.id);
    if (before && isChangedKind(kind)) {
      const after = kind === "hosts" ? stripHostMemberPrefs(value as HostRecord) : (value as object);
      received.push({ kind, id: record.id, time: record.updated_at, before, after });
    }
  }
  for (const { kind, id } of remove) {
    if (kind === "changes") {
      changes.delete(id);
    }
    const field = fieldOf(kind);
    if (field && fields.get(field)?.has(id)) {
      drop(field, id);
    }
  }
  for (const field of VAULT_FIELDS) {
    (data as unknown as Record<string, unknown>)[field] = [...(fields.get(field)?.values() ?? [])];
  }
  data.changes = [...changes.values()];
  if (reconcile && reconcileReceived(data, reconcile.deviceId, { records: received, logs })) {
    applied += 1;
  }
  // 그룹 이름 변경을 따라 워크스페이스 경로를 옮기고, 사라진 그룹에 남은 것은 위로 올린다(개인과 같은 규칙).
  const renamed = collectRenamedGroupPaths(previousGroups, data.groups);
  const survivingGroupPaths = new Set(collectGroupPaths(data.groups, data.hosts));
  const workspaceTime = nowIso();
  if (renamed.length > 0) {
    data.savedWorkspaces = rebaseSavedWorkspaceGroups(data.savedWorkspaces, renamed, survivingGroupPaths, workspaceTime);
  }
  data.savedWorkspaces = liftSavedWorkspacesFromRemovedGroups(
    data.savedWorkspaces,
    previousGroupRecords,
    data.groups,
    survivingGroupPaths,
    workspaceTime,
  );
  return applied;
}

/** 내 칸의 올릴 수 있는 레코드 — 내 설정과, 이 기기에서 잠근 것을 풀어 낸 내 자격 증명. */
function memberCandidates(prefs: TeamMemberPrefsSnapshot): TeamCandidate[] {
  const candidates: TeamCandidate[] = [];
  for (const record of prefs.hostPrefs) {
    candidates.push({ kind: "hostPrefs", id: record.id, updatedAt: record.updatedAt, value: record });
  }
  for (const record of prefs.workspacePrefs) {
    candidates.push({ kind: "workspacePrefs", id: record.id, updatedAt: record.updatedAt, value: record });
  }
  // 내 자격 증명은 이 기기에서 잠근 것을 풀어 내 개인 DEK 로 다시 잠가 올린다(팀 키로는 안 열린다).
  for (const kind of TEAM_PRIVATE_SECRET_KINDS) {
    for (const record of prefs[kind]) {
      const credentials = readStoredCredentials(kind, record.value);
      if (credentials) {
        candidates.push({
          kind,
          id: record.id,
          updatedAt: record.updatedAt,
          value: { id: record.id, updatedAt: record.updatedAt, credentials },
        });
      }
    }
  }
  return candidates;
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
function readLockedAwsProfile(value: StoredEncryptedValue | undefined): ManagedAwsProfilePayload | null {
  if (!value) {
    return null;
  }
  try {
    const raw = decodeSecretFromStorage(value);
    return raw ? (JSON.parse(raw) as ManagedAwsProfilePayload) : null;
  } catch {
    return null;
  }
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
