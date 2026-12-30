import { randomUUID } from "node:crypto";
import {
  createTeamDek,
  createTeamInviteSecret,
  deriveTeamInviteJoinToken,
  formatTeamInviteLink,
  hashTeamInviteJoinToken,
  isTeamCryptoError,
  normalizeServerUrl,
  openTeamInviteBox,
  openTeamInviteSecret,
  parseTeamInviteLink,
  sealTeamInviteBox,
  sealTeamInviteSecret,
  unwrapTeamDek,
  wrapTeamDek,
  type TeamInvite,
  type TeamInviteCreated,
  type TeamInviteInfo,
  type TeamInvitePreview,
  type TeamAssignableRole,
  type TeamAvailability,
  type TeamInviteRole,
  type TeamListItem,
  type TeamMember,
  type TeamRole,
  type ServerInfoReader,
  type TeamVaultResetItem,
  type VaultSet,
} from "@shared";
import { isDeveloperModeOn } from "./developer-mode";
import { t } from "./i18n";
import type { SecretStore } from "./secret-store";
import type { SyncService } from "./sync-service";
import { captureTeamContext, isTeamApiError, TeamApi, type TeamRequestLease, type TeamSyncAuth } from "./team-api";

/*
 * 팀 관리 — 만들기·이름·삭제·소유권·멤버·나가기·초대 링크·참여. 화면(작업 4)은 IPC(ipc/teams.ts)로
 * 이것을 부른다.
 *
 * 서버가 바꾼 것은 동기화(sync-service.ts)가 다시 읽어 이 기기에 맞춘다. 내 목록에서 바로
 * 보여야 하는 것(만든 팀·나간 팀·이름·역할)은 서버에 반영되면 로컬 목록도 곧장 고친다 — 그 뒤 목록
 * 다시 읽기가 실패해도 화면이 어긋나지 않게.
 */

/** 초대 링크 기한(시간). 화면은 1시간·1일·7일·30일 중에서 고른다. */
export const DEFAULT_TEAM_INVITE_HOURS = 7 * 24;
export const MAX_TEAM_INVITE_HOURS = 30 * 24;
const HOUR_MS = 60 * 60 * 1000;

interface ManagementLease extends TeamRequestLease {
  personalDek: Uint8Array;
}

export interface TeamServiceOptions {
  auth: TeamSyncAuth;
  vaults: VaultSet;
  sync: Pick<SyncService, "applyDeveloperMode" | "bootstrap" | "noteTeamsChanged" | "removeTeam" | "teamStatuses">;
  /** 참여를 마치지 못한 초대 링크를 두는 곳(앱 비밀값). */
  secretStore: Pick<SecretStore, "load" | "save" | "remove">;
  serverInfo: ServerInfoReader;
  api?: TeamApi;
  /** 로그인한 동기화 서버. 볼트가 잠겨 있어도 읽힌다 — 초기화 확인 창이 서버의 팀 목록을 묻는 데 쓴다. */
  serverUrl?: () => string;
}

/** 참여를 마치지 못한 초대 링크의 자리. 앱이 꺼졌으면 다음에 켤 때 이것으로 마저 들어간다. */
function pendingJoinAccount(teamId: string): string {
  return `team-join:${teamId}`;
}

/** 이 링크로는 더 들어갈 수 없다 — 만료됐거나, 취소됐거나, 상자가 안 열린다. */
function isDeadLink(error: unknown): boolean {
  return isTeamCryptoError(error) || isTeamApiError(error, "team_invite_invalid");
}

/** 초기화 확인 창이 서버의 팀 목록을 기다리는 시간. 넘으면 이 기기 목록으로 알린다. */
const VAULT_RESET_TEAMS_TIMEOUT_MS = 5_000;

export class TeamService {
  private readonly auth: TeamSyncAuth;
  private readonly vaults: VaultSet;
  private readonly sync: TeamServiceOptions["sync"];
  private readonly api: TeamApi;

  constructor(private readonly options: TeamServiceOptions) {
    this.auth = options.auth;
    this.vaults = options.vaults;
    this.sync = options.sync;
    this.api = options.api ?? new TeamApi(options.auth);
  }

  /** 개발자 모드를 바꿨다 — 팀을 보이거나 감추고 화면·코어 설정을 다시 맞춘다. */
  applyDeveloperMode(): void {
    this.sync.applyDeveloperMode();
  }

  /**
   * 동기화 암호를 초기화하거나 탈퇴하면 빠질 팀들. 서버는 초기화·탈퇴할 때 그 사람을 모든 팀에서 빼고 혼자인 팀은 지운다 — 두
   * 확인 창이 그것을 알린다. 서버 목록을 먼저 본다: 멤버 수로 혼자인 팀을 가리고, 이 기기가 아직 모르는 팀(새 기기)도 알린다. 접근 토큰만
   * 쓰므로 볼트가 잠겨 있어도 된다. 못 읽으면 이 기기 목록이고, 혼자인지는 모른다(null).
   */
  async listForVaultReset(): Promise<TeamVaultResetItem[]> {
    const serverUrl = this.options.serverUrl?.();
    if (serverUrl && this.auth.getState().status === "authenticated") {
      try {
        const teams = await this.api.listTeams({
          serverUrl: normalizeServerUrl(serverUrl),
          accessToken: this.auth.getAccessToken(),
          vaultEpoch: null,
          signal: AbortSignal.timeout(VAULT_RESET_TEAMS_TIMEOUT_MS),
          isActive: () => true,
        });
        return teams
          .map((team) => ({ name: team.name, soleMember: team.memberCount <= 1 }))
          .sort((left, right) => left.name.localeCompare(right.name));
      } catch {
        // 서버에 못 닿았다(오프라인·옛 서버 등) — 이 기기가 아는 팀으로 알린다.
      }
    }
    return this.vaults
      .listTeams()
      .map(({ name }) => ({ name, soleMember: null }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  /** 이 기기의 팀 목록. 개발자 모드가 꺼져 있으면 비어 있다 — 팀 데이터는 그대로 두고 화면에 보이지 않게만 한다. */
  list(): TeamListItem[] {
    if (!isDeveloperModeOn()) {
      return [];
    }
    const statuses = this.sync.teamStatuses();
    return this.vaults
      .listTeams()
      .map(({ id, name, role }): TeamListItem => ({
        id,
        name,
        role,
        syncState: statuses[id]?.state ?? "idle",
        syncError: statuses[id]?.errorMessage ?? null,
      }))
      .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  }

  /** 이 계정으로 팀을 쓸 수 있는지(로그인·E2EE 볼트·서버). */
  async getAvailability(): Promise<TeamAvailability> {
    if (!isDeveloperModeOn()) {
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
    const read = await this.options.serverInfo.read(context.serverUrl).catch(() => null);
    // 못 읽었으면(끊김·5xx) 쓸 수 있는 것으로 둔다. 정보가 없는 옛 서버는 팀도 없다.
    return !read || (read.kind === "info" && read.info.capabilities?.teams?.enabled === true)
      ? { available: true }
      : { available: false, reason: "server-unsupported" };
  }

  async refresh(): Promise<TeamListItem[]> {
    await this.sync.bootstrap();
    return this.list();
  }

  /** 팀을 만든다. 팀 ID 와 팀 키를 이 기기에서 만들고, 내 사본만 서버에 올린다. */
  async create(name: string): Promise<TeamListItem> {
    const lease = this.requireLease();
    const teamName = requireName(name);
    // 소문자 표준 UUID — 서버는 이 모양만 받고, 사본의 AAD 에 이 문자열을 그대로 묶는다.
    const teamId = randomUUID();
    const wrappedTeamDek = wrapTeamDek(createTeamDek(), lease.personalDek, teamId);
    const created = await this.api.createTeam(lease, { id: teamId, name: teamName, wrappedTeamDek });
    this.vaults.putTeam({ id: teamId, name: created.name, role: "owner", wrappedTeamDek });
    this.sync.noteTeamsChanged();
    // 팀 키를 풀어 맞추기 시작한다. 실패해도 팀은 만들어졌다 — 동기화가 이어 간다.
    await this.sync.bootstrap();
    return this.require(teamId);
  }

  async rename(teamId: string, name: string): Promise<void> {
    const lease = this.requireLease();
    const teamName = requireName(name);
    await this.api.renameTeam(lease, teamId, teamName);
    this.patchInfo(teamId, { name: teamName });
  }

  async remove(teamId: string): Promise<void> {
    await this.api.deleteTeam(this.requireLease(), teamId);
    this.sync.removeTeam(teamId);
  }

  async transferOwnership(teamId: string, userId: string): Promise<void> {
    await this.api.transferOwnership(this.requireLease(), teamId, userId);
    // 옛 소유자는 관리자가 된다(서버와 같은 규칙).
    this.patchInfo(teamId, { role: "admin" });
  }

  async listMembers(teamId: string): Promise<TeamMember[]> {
    return this.api.listMembers(this.requireLease(), teamId);
  }

  async removeMember(teamId: string, userId: string): Promise<void> {
    await this.api.removeMember(this.requireLease(), teamId, userId);
  }

  /** 멤버의 역할을 바꾼다. 바뀐 사람의 기기는 팀 감시로 알고 팀 목록을 다시 읽는다. */
  async setMemberRole(teamId: string, userId: string, role: TeamAssignableRole): Promise<void> {
    await this.api.setMemberRole(this.requireLease(), teamId, userId, role);
  }

  async leave(teamId: string): Promise<void> {
    await this.api.leaveTeam(this.requireLease(), teamId);
    this.sync.removeTeam(teamId);
  }

  /**
   * 초대 링크를 만든다. 비밀값 S 로 팀 키를 상자에 봉해 올리고, 서버에는 참여 토큰의 해시만 둔다. S 는
   * 팀 키로 잠가(잠근 비밀값) 함께 올린다 — 서버는 못 열고, 멤버는 링크가 살아 있는 동안 목록에서 다시
   * 복사한다.
   */
  async createInvite(
    teamId: string,
    options?: { expiresInHours?: number; role?: TeamInviteRole },
  ): Promise<TeamInviteCreated> {
    const lease = this.requireLease();
    const hours = options?.expiresInHours ?? DEFAULT_TEAM_INVITE_HOURS;
    if (!Number.isInteger(hours) || hours < 1 || hours > MAX_TEAM_INVITE_HOURS) {
      throw new Error(t("teams.inviteHoursRange"));
    }
    const wrapped = this.vaults.getTeam(teamId)?.team.wrappedTeamDek;
    if (!wrapped) {
      throw new Error(t("teams.needsRejoin"));
    }
    const teamDek = unwrapTeamDek(wrapped, lease.personalDek, teamId);
    const secret = createTeamInviteSecret();
    const expiresAt = new Date(Date.now() + hours * HOUR_MS).toISOString();
    const { sealedSecret: _sealedSecret, ...invite } = await this.api.createInvite(lease, teamId, {
      inviteBox: sealTeamInviteBox({ secret, teamId, teamDek, expiresAt }),
      sealedSecret: sealTeamInviteSecret({ secret, teamId, teamDek }),
      joinTokenHash: hashTeamInviteJoinToken(deriveTeamInviteJoinToken(secret)),
      expiresAt,
      role: options?.role ?? "member",
    });
    const link = formatTeamInviteLink(lease.serverUrl, invite.code, secret);
    return { invite: { ...invite, link }, link };
  }

  /** 링크 목록. 살아 있는 링크는 잠근 비밀값을 팀 키로 열어 링크를 다시 만든다. */
  async listInvites(teamId: string): Promise<TeamInvite[]> {
    const lease = this.requireLease();
    const invites = await this.api.listInvites(lease, teamId);
    const teamDek = invites.some((invite) => invite.sealedSecret) ? this.teamDekOf(teamId, lease) : null;
    return invites.map(({ sealedSecret, ...invite }) => ({
      ...invite,
      link: sealedSecret && teamDek ? reopenInviteLink(lease.serverUrl, teamId, teamDek, invite.code, sealedSecret) : null,
    }));
  }

  async revokeInvite(teamId: string, code: string): Promise<void> {
    await this.api.revokeInvite(this.requireLease(), teamId, code);
  }

  private alreadyJoined(teamId: string, lease: ManagementLease): boolean {
    return this.sync.teamStatuses()[teamId]?.state !== "needs-rejoin" && this.teamDekOf(teamId, lease) !== null;
  }

  /** 참여 카드에 보일 것. 상자는 받지 않는다 — 상자는 참여할 때만 온다. */
  async getInviteInfo(link: string): Promise<TeamInviteInfo> {
    const lease = this.requireLease();
    const parsed = parseTeamInviteLink(link);
    if (normalizeServerUrl(parsed.serverUrl) !== normalizeServerUrl(lease.serverUrl)) {
      throw new Error(t("teams.inviteOtherServer"));
    }
    const info = await this.api.getInviteInfo(lease, parsed.code, deriveTeamInviteJoinToken(parsed.secret));
    return { ...info, alreadyJoined: this.alreadyJoined(info.teamId, lease) };
  }

  /**
   * 참여 카드에 띄울 것. 열 수 없는 링크면 그 까닭을 돌려준다 — 화면이 까닭마다 다른 모양을 보인다. 상자는
   * 받지 않는다.
   */
  async previewInvite(link: string): Promise<TeamInvitePreview> {
    let parsed: ReturnType<typeof parseTeamInviteLink>;
    try {
      parsed = parseTeamInviteLink(link);
    } catch (error) {
      return { status: isTeamCryptoError(error) && error.code === "unsupported-version" ? "update-required" : "invalid" };
    }
    const lease = this.requireLease();
    if (normalizeServerUrl(parsed.serverUrl) !== normalizeServerUrl(lease.serverUrl)) {
      return { status: "other-server", serverHost: serverHostOf(parsed.serverUrl) };
    }
    try {
      const info = await this.api.getInviteInfo(lease, parsed.code, deriveTeamInviteJoinToken(parsed.secret));
      return { status: "ok", ...info, alreadyJoined: this.alreadyJoined(info.teamId, lease) };
    } catch (error) {
      // 기한이 지났거나 취소됐거나 없는 링크 — 서버는 셋을 가리지 않는다(번호만 아는 사람에게 알리지 않으려고).
      if (isTeamApiError(error, "team_invite_invalid")) {
        return { status: "expired" };
      }
      throw error;
    }
  }

  /** 링크로 들어간다. 링크를 먼저 기억해 두므로, 도중에 앱이 꺼져도 다음에 켤 때 마저 들어간다. */
  async join(link: string): Promise<TeamListItem> {
    const lease = this.requireLease();
    const { teamId } = await this.getInviteInfo(link);
    await this.options.secretStore.save(pendingJoinAccount(teamId), link);
    await this.completeJoin(lease, teamId, link, Boolean(this.vaults.getTeam(teamId)?.team.wrappedTeamDek));
    await this.sync.bootstrap();
    return this.require(teamId);
  }

  /** 기억해 둔 링크로 마저 들어간다(동기화가 열쇠 없는 팀을 만났을 때). 팀 열쇠를 돌려주고, 들어갈 링크가 없으면 null. */
  async finishJoin(teamId: string): Promise<string | null> {
    const link = await this.options.secretStore.load(pendingJoinAccount(teamId));
    if (!link) {
      return null;
    }
    try {
      return await this.completeJoin(this.requireLease(), teamId, link, false);
    } catch (error) {
      if (isDeadLink(error)) {
        return null;
      }
      throw error;
    }
  }

  /** 팀이 이 기기에서 없어졌다. */
  async forgetJoin(teamId: string): Promise<void> {
    await this.options.secretStore.remove(pendingJoinAccount(teamId));
  }

  /** 링크의 상자에서 팀 열쇠를 꺼내 내 개인 열쇠로 감싸 올린다. 끝났거나 더 못 쓰는 링크면 지운다. */
  private async completeJoin(lease: ManagementLease, teamId: string, link: string, recover: boolean): Promise<string> {
    try {
      const { code, secret } = parseTeamInviteLink(link);
      const joined = await this.api.joinTeam(lease, code, deriveTeamInviteJoinToken(secret), recover);
      if (joined.teamId !== teamId) {
        throw new Error(t("teams.inviteOtherTeam"));
      }
      const { teamDek } = openTeamInviteBox({ secret, teamId, box: joined.inviteBox });
      await this.api.putTeamKey(lease, teamId, wrapTeamDek(teamDek, lease.personalDek, teamId));
      await this.forgetJoin(teamId);
      return Buffer.from(teamDek).toString("base64");
    } catch (error) {
      if (isDeadLink(error)) {
        await this.forgetJoin(teamId);
      }
      throw error;
    }
  }

  private requireLease(): ManagementLease {
    const context = captureTeamContext(this.auth);
    if (!context) {
      throw new Error(t("teams.needsUnlockedVault"));
    }
    return {
      serverUrl: context.serverUrl,
      accessToken: context.accessToken,
      vaultEpoch: context.vaultEpoch,
      personalDek: Buffer.from(context.vaultKeyBase64, "base64"),
      signal: new AbortController().signal,
      isActive: () => this.auth.isSyncContextCurrent(context),
    };
  }

  /** 이 기기의 팀 키. 사본이 없거나(다시 참여해야 함) 풀리지 않으면 null 이다. */
  private teamDekOf(teamId: string, lease: ManagementLease): Uint8Array | null {
    const wrapped = this.vaults.getTeam(teamId)?.team.wrappedTeamDek;
    if (!wrapped) {
      return null;
    }
    try {
      return unwrapTeamDek(wrapped, lease.personalDek, teamId);
    } catch {
      return null;
    }
  }

  private require(teamId: string): TeamListItem {
    const team = this.list().find((candidate) => candidate.id === teamId);
    if (!team) {
      throw new Error(t("teams.notOnDevice"));
    }
    return team;
  }

  private patchInfo(teamId: string, patch: { name?: string; role?: TeamRole }): void {
    const team = this.vaults.getTeam(teamId)?.team;
    if (team && this.vaults.putTeam({ ...team, ...patch })) {
      this.sync.noteTeamsChanged();
    }
  }
}

function requireName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error(t("teams.nameRequired"));
  }
  return trimmed;
}

/**
 * 잠근 비밀값으로 링크를 다시 만든다. 열리지 않으면(다른 팀 키·잘린 값·새 형식) null 이다 — 그 링크만 다시
 * 복사할 수 없을 뿐 목록은 그대로 보인다.
 */
function reopenInviteLink(
  serverUrl: string,
  teamId: string,
  teamDek: Uint8Array,
  code: string,
  sealed: string,
): string | null {
  try {
    return formatTeamInviteLink(serverUrl, code, openTeamInviteSecret({ sealed, teamId, teamDek }));
  } catch {
    return null;
  }
}

/** 링크에 든 서버 주소의 호스트(참여 카드가 "이 팀은 … 에 있습니다"로 보인다). */
function serverHostOf(serverUrl: string): string {
  try {
    return new URL(serverUrl).host;
  } catch {
    return serverUrl;
  }
}
