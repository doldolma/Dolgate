import {
  AccountSync,
  describeTooLarge,
  PERSONAL_VAULT_ID,
  runAll,
  sendSyncRequest,
  SyncHttpError,
  SyncTimeoutError,
  type RefusedRecord,
  type ServerInfoReader,
  type SyncStatus,
  type SyncStop,
  type SyncTiming,
  type TeamActivityItem,
  type TeamActivityQuery,
  type TeamReplayStatus,
  type VaultLogs,
  type VaultSet,
} from "@shared";
import type { AuthService, AuthSyncContext } from "./auth-service";
import { isDeveloperModeOn } from "./developer-mode";
import { t } from "./i18n";
import { getDesktopStateStorage } from "./state-storage";
import { captureTeamContext, type ReplayLimits, type TeamAccess } from "./team-api";

export interface SyncServiceOptions {
  auth: AuthService;
  vaults: VaultSet;
  logs: VaultLogs;
  /** 서버 정보(/api/info) 읽기. 로그인과 하나를 함께 쓴다. */
  serverInfo: ServerInfoReader;
  /** 기억해 둔 초대 링크로 팀에 마저 들어간다. */
  finishJoin(teamId: string): Promise<string | null>;
  /** 팀을 이 기기에서 지우기 직전 — 그 팀의 호스트를 아직 안다. */
  onTeamRemoved(teamId: string, hostIds: ReadonlySet<string>): void;
  /** 팀 목록이나 팀의 상태가 바뀌었다. */
  onTeamsChanged(): void;
  /** 한 판을 다 맞췄다. */
  onIdle(): void;
  /** 시험용. */
  timing?: Partial<SyncTiming>;
}

/**
 * 데스크톱의 동기화 — 로그인과 볼트 잠금을 따라 켜고 끄고, 요청에 토큰을 붙이고, 상태를 화면에 알린다. 무엇을 어떻게 맞추는지는 코어
 * (shared-core vault-core)에 있다.
 */
export class SyncService {
  private readonly account: AccountSync;
  private readonly storage = getDesktopStateStorage();
  private status: Pick<SyncStatus, "status" | "errorMessage" | "lastDataChangeAt"> = { status: "idle", errorMessage: null };
  private context: AuthSyncContext | null = null;
  /** 멈추면 끊긴다 — 이 계정으로 하던 녹화 올리기와 보기가 함께 멈춘다. */
  private abort = new AbortController();

  constructor(private readonly options: SyncServiceOptions) {
    const { vaults, logs } = options;
    this.account = new AccountSync({
      vaults,
      logs,
      teamsEnabled: isDeveloperModeOn,
      finishJoin: options.finishJoin,
      onTeamRemoved: options.onTeamRemoved,
      onTeamsChanged: options.onTeamsChanged,
      onIdle: (problem) => {
        this.storage.updateLastSuccessfulSyncAt(new Date().toISOString());
        this.patch(problem ? { status: "error", errorMessage: problem } : { status: "ready", errorMessage: null });
        options.onIdle();
      },
      onError: (message) => this.patch({ status: "error", errorMessage: message }),
      onStopped: (reason) => void this.handleStop(reason),
      onLogError: (error) => console.warn("[sync] could not sync the logs; trying again later", error),
      text: { failed: failureText, refused: (records) => refusedText(records) },
      timing: options.timing,
    });
    vaults.onChange(({ from }) => from === "server" && this.patch({ lastDataChangeAt: new Date().toISOString() }));
  }

  getState(): SyncStatus {
    const { auth, vaults } = this.options;
    return {
      ...this.status,
      lastSuccessfulSyncAt: this.storage.read(({ sync }) => sync.lastSuccessfulSyncAt),
      pendingPush: auth.getState().status !== "local-only" && vaults.hasPending(),
    };
  }

  /** 맞추기를 켜거나 깨우고, 다 맞출 때까지 기다린다. 로그인·잠금 해제·창이 앞으로 올 때 부른다. */
  async bootstrap(): Promise<SyncStatus> {
    if (this.ensureStarted()) {
      await this.account.refresh();
    }
    return this.getState();
  }

  /** 잠자기·화면 잠금에서 돌아왔다 — 기다리던 것을 끊고 모두 받아 본다. */
  wake(): void {
    void this.account.refresh();
  }

  /** 멈춘다. 볼트는 그대로다. */
  pause(errorMessage: string | null = null): void {
    this.stop();
    this.patch({ status: "paused", errorMessage });
  }

  /**
   * 볼트를 모두 비운다 — 로그아웃했거나 다른 계정으로 들어왔다. 파일이 막혀 저장하지 못해도 메모리에서는 모두 비우고 이어 간다. 남은
   * 파일에는 앞 계정이 주인으로 적혀 있어, 다음에 켤 때 지운다.
   */
  purge(): void {
    this.stop();
    const { vaults } = this.options;
    try {
      runAll([
        ...vaults.listTeams().map(({ id }) => () => this.account.removeTeam(id)),
        () => vaults.clear(),
        // 상태 파일은 고칠 때마다 직전 것을 사본으로 남긴다. 옛 앱의 볼트가 그 사본에도 남지 않게 먼저 지운다.
        () => this.storage.dropFormerVaults(),
        () => this.storage.updateSyncDataOwner({ userId: null, serverUrl: null }),
        () => this.storage.updateLastSuccessfulSyncAt(null),
      ]);
    } catch (error) {
      console.warn("[sync] could not save while emptying the vaults", error);
    }
    this.status = { status: "idle", errorMessage: null };
  }

  // ── 팀 ───────────────────────────────────────────────────────────────────

  teamStatuses(): ReturnType<AccountSync["teamStatuses"]> {
    return this.account.teamStatuses();
  }

  /** 팀을 이 기기에서 지운다(나가기·팀 삭제를 마친 뒤). 서버 목록을 다시 읽기 전에도 바로 사라진다. */
  removeTeam(teamId: string): void {
    this.account.removeTeam(teamId);
  }

  /** 팀 관리가 이 기기의 팀 목록을 먼저 고쳤다. */
  noteTeamsChanged(): void {
    this.options.onTeamsChanged();
  }

  /** 개발자 모드를 바꿨다 — 팀을 보이거나 감추고, 새로 맞춘다. */
  applyDeveloperMode(): void {
    this.stop();
    this.options.onTeamsChanged();
    void this.bootstrap();
  }

  // ── 로그와 녹화 ────────────────────────────────────────────────────────────

  /** 볼트의 로그. 새 줄까지 받아 보고 준다. */
  readLog(vaultId: string, query: TeamActivityQuery = {}): Promise<TeamActivityItem[]> {
    return this.ask(() => this.account.readLog(vaultId, query));
  }

  /** 그 녹화들이 서버에 있는가. */
  replayStatuses(vaultId: string, recordingIds: readonly string[]): Promise<TeamReplayStatus[]> {
    return this.ask(() => this.account.replayStatuses(vaultId, recordingIds));
  }

  private async ask<T>(read: () => Promise<T | null>): Promise<T> {
    const answer = await read().catch((error: unknown) => {
      throw new Error(failureText(error));
    });
    if (answer === null) {
      throw new Error(t("teams.notOnDevice"));
    }
    return answer;
  }

  /** 앱을 끌 때 — 남은 로그를 ms 안에 올려 본다. */
  flushLogs(ms: number): Promise<void> {
    return this.account.flushLogs(ms);
  }

  /** 녹화를 올리고 볼 때 쓰는 그 볼트의 열쇠와 요청 권한. 볼트가 닫혀 있으면 null 이고, 멈추면 권한도 끊긴다. */
  openVaultAccess(vaultId: string): TeamAccess | null {
    const teamKeyBase64 = this.account.keyOf(vaultId);
    const context = captureTeamContext(this.options.auth);
    if (!teamKeyBase64 || !context) {
      return null;
    }
    const { signal } = this.abort;
    const isActive = () =>
      !signal.aborted && this.account.keyOf(vaultId) === teamKeyBase64 && this.options.auth.isSyncContextCurrent(context);
    const { serverUrl, accessToken, vaultEpoch } = context;
    return { lease: { serverUrl, accessToken, vaultEpoch, signal, isActive }, teamKeyBase64 };
  }

  /** 서버가 이 볼트의 녹화를 얼마나 두는가. 로그와 녹화를 모르는 서버면 null. 서버에 닿지 못하면 던진다. */
  async replayLimits(vaultId: string): Promise<ReplayLimits | null> {
    const { auth, serverInfo } = this.options;
    const read = await serverInfo.read(auth.getServerUrl());
    const capabilities = read.kind === "info" ? read.info.capabilities : undefined;
    const { history } = capabilities ?? {};
    return vaultId === PERSONAL_VAULT_ID ? (history?.enabled ? history : null) : (capabilities?.teams?.history ?? null);
  }

  // ── 켜고 끄기 ─────────────────────────────────────────────────────────────

  /** 맞출 수 있으면 켜 둔다. 계정이나 볼트 열쇠가 바뀌었으면 새로 켠다. */
  private ensureStarted(): boolean {
    const { auth } = this.options;
    if (process.env.DOLSSH_E2E_DISABLE_SYNC === "1") {
      this.patch({ status: "ready", errorMessage: null });
      return false;
    }
    const { status } = auth.getState();
    if (status === "offline-authenticated") {
      this.pause(t("sync.pausedOffline"));
      return false;
    }
    if (status !== "authenticated") {
      this.stop();
      return false;
    }
    if (!auth.isVaultReadyForSync()) {
      this.pause(t("sync.pausedNeedsVault"));
      return false;
    }
    if (this.context && auth.isSyncContextCurrent(this.context)) {
      return true;
    }
    this.stop();
    const context = auth.captureSyncContext();
    this.context = context;
    this.abort = new AbortController();
    this.patch({ status: "syncing", errorMessage: null });
    this.account.start({
      serverUrl: context.serverUrl,
      keyBase64: context.vaultKeyBase64,
      epoch: context.vaultEpoch,
      send: (request) =>
        sendSyncRequest(
          {
            serverUrl: context.serverUrl,
            headers: () => auth.getClientIdentificationHeaders(),
            token: () => auth.getAccessToken(),
            refresh: () => this.refreshToken(),
          },
          request,
        ),
    });
    void this.readServerInfo(context);
    return true;
  }

  private stop(): void {
    this.context = null;
    this.abort.abort();
    this.account.stop();
  }

  private async handleStop(reason: SyncStop): Promise<void> {
    const { auth } = this.options;
    const { context } = this;
    this.stop();
    if (reason === "outdated") {
      this.patch({ status: "error", errorMessage: t("sync.clientOutdated") });
      return;
    }
    this.patch({ status: "paused", errorMessage: null });
    if (reason === "auth") {
      if (auth.getState().status === "authenticated") {
        await auth.forceUnauthenticated(t("auth.sessionExpired"));
      }
      return;
    }
    // 세션을 갱신해 최신 볼트 세대로 다시 판정한다 — 다른 기기에서 바꿨으면 잠금(새 암호)으로 간다. 그래도 이 열쇠가 맞으면 열쇠가 아니라
    // 데이터가 깨진 것이다.
    await auth.handleVaultDekRejected();
    const keyIsCurrent = context !== null && auth.getVaultStatus() === "unlocked" && auth.isSyncContextCurrent(context);
    this.pause(t(keyIsCurrent ? "sync.decryptCorrupt" : "sync.vaultKeyChanged"));
  }

  /** 토큰을 새로 받는다. 서버에 닿지 못해 오프라인으로 넘어갔으면 다음에 다시 한다. */
  private async refreshToken(): Promise<string | null> {
    const { auth } = this.options;
    const { status } = await auth.refreshSession();
    if (status === "offline-authenticated") {
      throw new SyncHttpError(401);
    }
    return status === "authenticated" ? auth.getAccessToken() : null;
  }

  /** 이 서버가 무엇을 아는지 새로 읽는다 — 서버를 올렸을 수 있다. 못 읽으면 앞서 안 것을 그대로 둔다. */
  private async readServerInfo(context: AuthSyncContext): Promise<void> {
    const { auth, serverInfo } = this.options;
    serverInfo.invalidate(context.serverUrl);
    const read = await serverInfo.read(context.serverUrl).catch(() => null);
    if (read && this.context === context) {
      const capabilities = read.kind === "info" ? read.info.capabilities : undefined;
      auth.noteServerVaultSupport(capabilities?.vault?.e2ee === true);
      auth.noteServerWebauthnSupport(capabilities?.auth?.webauthn === true);
    }
  }

  private patch(patch: Partial<typeof this.status>): void {
    this.status = { ...this.status, ...patch };
  }
}

/** 연결이 끊긴 것과 서버의 일시 실패는 늘 같은 글이다. 저절로 다시 한다. */
function failureText(error: unknown): string {
  const expected = error instanceof SyncHttpError || error instanceof SyncTimeoutError || error instanceof TypeError;
  if (!expected) {
    console.warn("[sync] failed", error);
  }
  return t("sync.fetchFailed");
}

/** 너무 큰 기록은 이름과 크기를 알린다. 사용자가 줄여야 올라간다. */
function refusedText(records: readonly RefusedRecord[]): string {
  const tooLarge = describeTooLarge(records);
  if (!tooLarge) {
    return t("sync.uploadFailed");
  }
  const { name, size, others } = tooLarge;
  return others === 0 ? t("sync.recordTooLarge", { name, size }) : t("sync.recordsTooLarge", { name, size, count: others });
}
