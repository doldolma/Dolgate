/*
 * 계정 하나의 동기화 — 이 기기의 볼트 묶음을 서버와 맞춘다. 팀 목록을 따라 팀을 여닫고, 팀 열쇠는 메모리에만 든다. 데스크톱과 폰은
 * 로그인과 화면에 알리기만 붙인다.
 */
import { base64ToBytes, bytesToBase64 } from "../base64";
import { isTeamCryptoError, unwrapTeamDek } from "../team-crypto";
import type { TeamSummary } from "../team-api-types";
import type { SyncHttpRequest, SyncHttpResponse } from "./http";
import type { TeamActivityItem, TeamActivityQuery, TeamReplayStatus } from "./log-lines";
import type { LoggedVault } from "./log-sync";
import { PERSONAL_VAULT_ID } from "./scope";
import { VaultSync, type RefusedRecord, type SyncStop, type SyncTiming, type VaultLink } from "./sync";
import type { VaultLogs } from "./vault-logs";
import type { VaultSet } from "./vault-set";

/** needs-rejoin 은 이 기기의 열쇠로 열 수 없다(초대 링크로 다시 들어와야 한다), outdated 는 이 앱이 낡았다. */
export type TeamSyncState = "ready" | "needs-rejoin" | "outdated" | "error";

export interface TeamSyncStatus {
  state: TeamSyncState;
  errorMessage: string | null;
}

/** 로그인하고 볼트를 연 동안의 것. */
export interface SyncSession {
  serverUrl: string;
  /** 개인 볼트의 열쇠와 그 세대. */
  keyBase64: string;
  epoch: number | null;
  send(request: SyncHttpRequest): Promise<SyncHttpResponse>;
}

export interface AccountSyncOptions {
  vaults: VaultSet;
  logs: VaultLogs;
  /** 이 기기에서 팀을 쓰는가. 바뀌면 다시 시작한다. */
  teamsEnabled(): boolean;
  /** 열쇠를 아직 받지 못한 팀에 마저 들어간다(기억해 둔 초대 링크로). 팀 열쇠를 돌려주고, 없으면 null. */
  finishJoin?(teamId: string): Promise<string | null>;
  /** 팀을 이 기기에서 지우기 직전 — 그 팀의 호스트를 아직 안다. */
  onTeamRemoved?(teamId: string, hostIds: ReadonlySet<string>): void;
  /** 팀 목록이나 팀의 상태가 바뀌었다. */
  onTeamsChanged?(): void;
  /** 다 맞췄다. 서버가 받지 않은 개인 기록이 있으면 그것을 알리는 글이 problem 이다. */
  onIdle?(problem: string | null): void;
  /** 개인 볼트를 맞추지 못했다. 스스로 다시 한다. */
  onError?(message: string, error: unknown): void;
  /** 멈췄다 — 다시 로그인하거나, 볼트를 다시 열거나, 앱을 올려야 한다. */
  onStopped?(reason: SyncStop): void;
  /** 로그를 맞추지 못했다. 저절로 다시 하므로 화면에 알리지 않는다. */
  onLogError?(error: unknown): void;
  /** 사용자에게 보일 글. */
  text: {
    failed(error: unknown): string;
    refused(records: readonly RefusedRecord[]): string;
  };
  timing?: Partial<SyncTiming>;
}

interface Running {
  session: SyncSession;
  sync: VaultSync;
  teamKeys: Map<string, { wrapped: string | null; keyBase64: string }>;
}

/** 로그를 모아 올리려고 기다리는 시간 — 접속의 시작 줄에는 곧 녹화가 붙는다. */
const LOG_GATHER_MS = 1_000;

export class AccountSync {
  private running: Running | null = null;
  private readonly statuses = new Map<string, TeamSyncStatus>();
  private logTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: AccountSyncOptions) {
    options.vaults.onChange(({ from }) => from === "device" && this.running?.sync.push());
    options.logs.onChange((_vaultId, part) => part === "own" && options.logs.hasQueued && this.pushLogsSoon());
  }

  private pushLogsSoon(): void {
    this.logTimer ??= setTimeout(() => {
      this.logTimer = null;
      this.running?.sync.push();
    }, LOG_GATHER_MS);
  }

  get session(): SyncSession | null {
    return this.running?.session ?? null;
  }

  start(session: SyncSession): void {
    this.stop();
    const { vaults, timing } = this.options;
    const teamKeys: Running["teamKeys"] = new Map();
    const running: Running = {
      session,
      teamKeys,
      sync: new VaultSync({
        send: session.send,
        serverKey: session.serverUrl,
        epoch: session.epoch,
        links: () => this.links(running),
        applyTeams: this.options.teamsEnabled() ? (teams) => this.applyTeams(running, teams) : null,
        onIdle: () => this.settle(running),
        onError: (error, link) => {
          const message = this.options.text.failed(error);
          if (link?.teamId) {
            this.setStatus(link.teamId, "error", message);
          } else {
            this.options.onError?.(message, error);
          }
        },
        onTeamStopped: (teamId, reason) => this.setStatus(teamId, reason === "outdated" ? "outdated" : "needs-rejoin"),
        onStopped: (reason) => {
          this.stop();
          this.options.onStopped?.(reason);
        },
        onLogError: this.options.onLogError,
        timing,
      }),
    };
    this.running = running;
    vaults.listScopes().forEach(({ vault }) => vault.dropExpiredHistory());
    running.sync.start();
  }

  /** 멈추고 팀 열쇠를 버린다. 볼트는 그대로다. */
  stop(): void {
    this.running?.sync.stop();
    this.running = null;
    this.statuses.clear();
  }

  /** 모두 받아 보고 기다린다. */
  refresh(): Promise<void> {
    this.running?.sync.refresh();
    return this.settled();
  }

  /** 할 일을 다 하거나, 이번 판이 실패하거나, 멈추면 풀린다. */
  settled(): Promise<void> {
    return this.running?.sync.settled() ?? Promise.resolve();
  }

  /** 서버가 받지 않아 이 기기에만 있는 것. */
  refused(): RefusedRecord[] {
    return this.running?.sync.refused() ?? [];
  }

  teamStatuses(): Record<string, TeamSyncStatus> {
    return Object.fromEntries(this.statuses);
  }

  /** 열린 볼트의 열쇠. 닫혀 있으면 null. */
  keyOf(vaultId: string): string | null {
    const { running } = this;
    return (vaultId === PERSONAL_VAULT_ID ? running?.session.keyBase64 : running?.teamKeys.get(vaultId)?.keyBase64) ?? null;
  }

  // ── 로그 ─────────────────────────────────────────────────────────────────

  /** 볼트의 로그. 새 줄까지 받아 보고 준다. 볼트가 닫혀 있으면 null. */
  async readLog(vaultId: string, query: TeamActivityQuery): Promise<TeamActivityItem[] | null> {
    const link = this.loggedVault(vaultId);
    return link && this.running!.sync.readLog(link, query);
  }

  /** 그 녹화들이 서버에 있는가. 볼트가 닫혀 있으면 null. */
  async replayStatuses(vaultId: string, recordingIds: readonly string[]): Promise<TeamReplayStatus[] | null> {
    const link = this.loggedVault(vaultId);
    return link && this.running!.sync.replayStatuses(link, recordingIds);
  }

  /** 앱을 끄거나 로그아웃하기 직전 — 남은 줄을 ms 안에 올려 본다. 못 올린 것은 다음에 간다. */
  async flushLogs(ms: number): Promise<void> {
    const { logs } = this.options;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const overdue = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
    // 하던 판은 도중에 끊길 수 있다 — 그다음 판까지 본다.
    for (let round = 0; round < 2 && logs.hasQueued && this.running; round += 1) {
      this.running.sync.push();
      await Promise.race([this.running.sync.logsSettled(), overdue]);
    }
    clearTimeout(timer);
  }

  private loggedVault(vaultId: string): LoggedVault | null {
    const { running } = this;
    const link = running && this.links(running).find(({ teamId, mine }) => (teamId ?? PERSONAL_VAULT_ID) === vaultId && !mine);
    return link?.log ? (link as LoggedVault) : null;
  }

  /** 팀을 이 기기에서 지운다. */
  removeTeam(teamId: string): void {
    const { vaults } = this.options;
    const hosts = vaults.getTeam(teamId)?.vault.list("hosts");
    if (!hosts) {
      return;
    }
    this.options.onTeamRemoved?.(teamId, new Set(hosts.map(({ id }) => String(id))));
    this.running?.teamKeys.delete(teamId);
    this.statuses.delete(teamId);
    vaults.removeTeam(teamId);
    this.options.logs.forget(teamId);
    this.options.onTeamsChanged?.();
  }

  // ── 안쪽 ─────────────────────────────────────────────────────────────────

  /** 다 맞췄다 — 서버가 받지 않은 것만 알린다. 그 종류를 모르는 옛 서버인 것(200)은 사용자가 할 일이 없다. */
  private settle({ sync, teamKeys }: Running): void {
    const refused = sync.refused().filter(({ status }) => status !== 200);
    const problemOf = (teamId: string | null) => {
      const records = refused.filter(({ link }) => link.teamId === teamId);
      return records.length > 0 ? this.options.text.refused(records) : null;
    };
    for (const teamId of teamKeys.keys()) {
      const problem = problemOf(teamId);
      if (problem) {
        this.setStatus(teamId, "error", problem);
      } else if (this.statuses.get(teamId)?.state === "error") {
        this.setStatus(teamId, "ready");
      }
    }
    this.options.onIdle?.(problemOf(null));
  }

  private links({ session, teamKeys }: Running): VaultLink[] {
    const { vaults, logs } = this.options;
    const { keyBase64, epoch } = session;
    // 세대가 없는 옛 볼트의 열쇠는 서버도 알 수 있어, 그것으로 잠근 로그는 서버가 받지 않는다.
    const personal = { vault: vaults.personal.vault, keyBase64, teamId: null, log: epoch === null ? null : logs.link(PERSONAL_VAULT_ID) };
    const teams = [...teamKeys].flatMap(([teamId, { keyBase64 }]) => {
      const team = vaults.getTeam(teamId);
      return team
        ? [
            { vault: team.vault, keyBase64, teamId, log: logs.link(teamId) },
            { vault: team.mine, keyBase64: session.keyBase64, teamId, mine: true },
          ]
        : [];
    });
    return [personal, ...teams];
  }

  /** 빠진 팀은 지우고, 있는 팀은 연다. */
  private async applyTeams(running: Running, teams: TeamSummary[]): Promise<void> {
    if (this.running !== running) {
      return;
    }
    const { vaults, logs } = this.options;
    const listed = new Set(teams.map(({ id }) => id));
    vaults.listTeams().forEach(({ id }) => listed.has(id) || this.removeTeam(id));
    logs.keepOnly(new Set([PERSONAL_VAULT_ID, ...listed]));
    if (teams.filter((team) => vaults.putTeam(team)).length > 0) {
      this.options.onTeamsChanged?.();
    }
    // 한 팀을 열지 못해도 다른 팀은 연다.
    let failed: unknown = null;
    for (const team of teams) {
      const keyBase64 = await this.openTeam(running, team).catch((error) => {
        failed = error;
        return undefined;
      });
      if (this.running !== running) {
        return;
      }
      if (keyBase64 === null) {
        running.teamKeys.delete(team.id);
        this.setStatus(team.id, "needs-rejoin");
      } else if (keyBase64 === undefined) {
        this.setStatus(team.id, "error", this.options.text.failed(failed));
      } else if (running.teamKeys.get(team.id)?.keyBase64 !== keyBase64) {
        running.teamKeys.set(team.id, { wrapped: team.wrappedTeamDek, keyBase64 });
        this.setStatus(team.id, "ready");
      }
    }
    if (failed) {
      throw failed;
    }
  }

  private async openTeam({ session, teamKeys }: Running, { id, wrappedTeamDek }: TeamSummary): Promise<string | null> {
    const known = teamKeys.get(id);
    if (known && known.wrapped === wrappedTeamDek) {
      return known.keyBase64;
    }
    if (!wrappedTeamDek) {
      return (await this.options.finishJoin?.(id)) ?? null;
    }
    try {
      return bytesToBase64(unwrapTeamDek(wrappedTeamDek, base64ToBytes(session.keyBase64), id));
    } catch (error) {
      if (isTeamCryptoError(error)) {
        return null;
      }
      throw error;
    }
  }

  private setStatus(teamId: string, state: TeamSyncState, errorMessage: string | null = null): void {
    const known = this.statuses.get(teamId);
    if (known?.state !== state || known.errorMessage !== errorMessage) {
      this.statuses.set(teamId, { state, errorMessage });
      this.options.onTeamsChanged?.();
    }
  }
}
