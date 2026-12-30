import {
  AccountSync,
  describeTooLarge,
  sendSyncRequest,
  type RefusedRecord,
  type SyncStop,
  type SyncTiming,
  type TeamSyncStatus,
} from '@dolssh/shared-core';
import { t } from '../i18n';
import { buildClientIdentificationHeaders } from '../lib/mobile';
import { logs, vaults } from './vaults';

/*
 * 폰의 동기화 — 맞출 수 있는 동안 코어의 동기화를 켜 둔다. 로그인하고, 볼트가 열리고, 키체인을 읽었고, 앱이 앞에 있을 때다. 뒤로 가면
 * 멈춘다(배터리 — iOS 는 어차피 앱을 멈춘다). 무엇을 어떻게 맞추는지는 코어(shared-core vault-core)에 있다.
 */

/** 맞출 계정과 열쇠. 하나라도 바뀌면 새로 켠다. */
export interface VaultAccess {
  userId: string;
  serverUrl: string;
  keyBase64: string;
  /** 개인 볼트 열쇠의 세대. 세대가 없는 옛 볼트면 null. */
  epoch: number | null;
}

export interface VaultSyncOptions {
  /** 지금 맞출 수 없으면 null. */
  access(): VaultAccess | null;
  token(): string;
  /** 새 토큰. 서버가 거절했으면 null, 닿지 못하면 던진다. */
  refreshToken(): Promise<string | null>;
  teamsEnabled(): boolean;
  onStarted(): void;
  /** 다 맞췄다. 서버가 받지 않은 것이 있으면 그것을 알리는 글이 problem 이다. */
  onIdle(problem: string | null): void;
  onError(message: string, error: unknown): void;
  onStopped(reason: SyncStop): void;
  /** 팀 목록이나 팀의 상태가 바뀌었다. */
  onTeamsChanged(statuses: Record<string, TeamSyncStatus>): void;
  onTeamRemoved(teamId: string, hostIds: ReadonlySet<string>): void;
  timing?: Partial<SyncTiming>;
}

export class MobileVaultSync {
  private readonly account: AccountSync;
  /** 켠 때의 계정·열쇠·팀을 쓰는지. */
  private context: string | null = null;

  constructor(private readonly options: VaultSyncOptions) {
    const { teamsEnabled, onIdle, onError, onTeamRemoved } = options;
    this.account = new AccountSync({
      vaults,
      logs,
      teamsEnabled,
      onIdle,
      onError,
      onTeamRemoved,
      onTeamsChanged: () => options.onTeamsChanged(this.account.teamStatuses()),
      onStopped: reason => {
        this.stop();
        options.onStopped(reason);
      },
      text: { failed: () => t('authFlow.syncFailed'), refused: refusedText },
      timing: options.timing,
    });
  }

  /** 맞출 수 있으면 켜 두고, 아니면 멈춘다. 켜져 있으면 true. */
  ensure(): boolean {
    const access = this.options.access();
    if (!access) {
      this.stop();
      return false;
    }
    const context = JSON.stringify([access, this.options.teamsEnabled()]);
    if (context !== this.context) {
      this.stop();
      this.context = context;
      this.options.onStarted();
      const { token, refreshToken } = this.options;
      const transport = { serverUrl: access.serverUrl, headers: buildClientIdentificationHeaders, token, refresh: refreshToken };
      this.account.start({ ...access, send: request => sendSyncRequest(transport, request) });
    }
    return true;
  }

  stop(): void {
    this.context = null;
    this.account.stop();
  }

  /** 모두 받아 보고, 이번 판이 끝날 때까지 기다린다. */
  async refresh(): Promise<void> {
    if (this.ensure()) {
      await this.account.refresh();
    }
  }

  /** 이 폰에서 팀을 지운다. */
  removeTeam(teamId: string): void {
    this.account.removeTeam(teamId);
  }

  /** 로그아웃하기 직전 — 남은 로그를 ms 안에 올려 본다. */
  flushLogs(ms: number): Promise<void> {
    return this.account.flushLogs(ms);
  }
}

/** 너무 큰 기록은 이름과 크기를 알린다. 사용자가 줄여야 올라간다. */
function refusedText(records: readonly RefusedRecord[]): string {
  const tooLarge = describeTooLarge(records);
  if (!tooLarge) {
    return t('authFlow.syncFailed');
  }
  const { name, size, others } = tooLarge;
  return others === 0 ? t('store.syncRecordTooLarge', { name, size }) : t('store.syncRecordsTooLarge', { name, size, count: others });
}
