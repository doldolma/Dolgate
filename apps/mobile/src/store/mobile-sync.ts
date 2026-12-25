import {
  createSyncLoop,
  normalizeServerUrl,
  PERSONAL_VAULT,
  pullBeforeSave,
  SYNC_DATA_FLOOR_HEADER,
  type ServerInfoRead,
  type SyncHttpRequest,
  type SyncHttpResponse,
  type SyncLoop,
  type SyncLoopTiming,
  type SyncStop,
  type SyncVault,
  type SyncWakeReason,
} from '@dolssh/shared-core';
import { buildClientIdentificationHeaders } from '../lib/mobile';
import {
  createPersonalVaultSync,
  type PersonalApplyWrite,
  type PersonalSyncStoreState,
} from './personal-vault-sync';
import type { TeamSync, TeamSyncVault } from './team-sync';
import type {
  LoadedManagedSecretPayload,
  ManagedAwsProfilePayload,
  TailnetPayload,
} from '@dolssh/shared-core';

/*
 * 폰의 동기화 루프 하나 — 공통 동기화 루프(shared-core sync-loop)를 개인 볼트(personal-sync)와 팀(team-sync)에 붙인다.
 *
 * 루프는 로그인 + 볼트 풀림 + 비밀값 복원 끝 + 앱이 앞에 있을 때만 돈다. 그 문맥(계정·서버·볼트 키·세대)이 바뀌면 새로 띄운다.
 * 띄울 때 서버 정보를 한 번 읽고 시작한다(옛 서버에 모르는 종류를 첫 판부터 보내지 않게 — 데스크톱과 같다). 그 값은 팀 기록
 * 올리기도 함께 쓴다. 깨우기는 로컬 편집(그 볼트)·앞으로 옴이다 — 폰에는 네트워크가 돌아온 알림이 없어 끊긴 동안은 다시 하기
 * 간격(최대 60초)으로 다시 붙는다.
 */

/** 루프 하나의 문맥. 하나라도 바뀌면 루프를 새로 띄운다. */
export interface MobileSyncAccess {
  userId: string;
  serverUrl: string;
  accessToken: string;
  /** 개인 볼트 키(DEK, 옛 v1 이면 세션 키). */
  vaultKeyBase64: string;
  /** 개인 볼트 세대(v1 이면 null — 서버가 늘 통째로 답한다). */
  vaultEpoch: number | null;
}

export interface MobileSyncDeps {
  getState(): PersonalSyncStoreState;
  setState(patch: Partial<PersonalSyncStoreState>): void;
  teams: TeamSync;
  appVersion: string;
  /** 지금 맞출 수 있으면 그 문맥, 아니면 null(로그아웃·잠김·비밀값 복원 전·뒤에 있음). */
  access(): MobileSyncAccess | null;
  /** 토큰이 만료(401)됐다 — 갱신해 새 토큰을 준다. 서버가 거절하면 null, 연결이 안 되면 던진다. */
  refreshAccessToken(): Promise<string | null>;
  readServerInfo(serverUrl: string): Promise<ServerInfoRead>;
  /** 올릴 때 다는 데이터 수준(옛 앱이 모르는 호스트 종류가 있으면 올라간다). */
  dataFloor(): number;
  /** 이 서버에 올려도 되는 개인 볼트 종류인가(AWS 프로필을 모르는 옛 서버). */
  canPush(kind: string): boolean;
  saveSecrets(secretsByRef: Record<string, LoadedManagedSecretPayload>): Promise<void>;
  saveAwsProfiles(profiles: ManagedAwsProfilePayload[]): Promise<void>;
  saveTailnets(tailnets: TailnetPayload[]): Promise<void>;
  /** 받은 개인 볼트를 상태에 놓는다(목록·파생 메타데이터·위치를 한 번에). */
  commitPersonal(write: PersonalApplyWrite): void;
  /** 루프를 띄우며 읽은 서버 정보(못 읽었으면 null). */
  onServerInfo(read: ServerInfoRead | null): void;
  onSyncing(): void;
  onIdle(): void;
  onChanged(vault: SyncVault): void;
  onError(error: unknown, vault: SyncVault | null): void;
  onStopped(stop: SyncStop): void;
  /** 이 폰에서 팀을 쓰는가(개발자 모드). 거짓이면 팀을 묻지 않는다 — 판마다 다시 본다. 없으면 쓴다. */
  teamsEnabled?(): boolean;
  /** 시험용. */
  timing?: Partial<SyncLoopTiming>;
}

export interface MobileSync {
  /** 맞출 수 있으면 루프를 띄우고(이미 같은 문맥이면 그대로), 아니면 멈춘다. */
  ensure(): void;
  /** 루프를 멈춘다(뒤로 감·로그아웃·잠금). 담아 둔 것은 그대로다. */
  stop(): void;
  wake(reason: SyncWakeReason, vault?: SyncVault): void;
  /** 저장하기 전에 부른다 — 못 받은 것이 있으면 먼저 받는다(길어야 2초). 다 받은 상태거나 맞출 수 없으면 바로 풀린다. */
  pullFirst(): Promise<void>;
  /** 로컬에서 개인 볼트를 고쳤다. */
  pushPersonal(): void;
  /** 지금 판을 마칠 때까지(실패하면 다시 하기를 기다리기 전까지) 기다린다. 루프가 없으면 바로 풀린다. */
  settled(): Promise<void>;
  /** 지금 도는 루프가 있는가. */
  running(): boolean;
  /** 루프와 같은 길(토큰 붙이기·갱신)로 요청 하나 — 팀 기록 올리기가 쓴다. 루프가 없으면 던진다. */
  request(request: SyncHttpRequest): Promise<SyncHttpResponse>;
}

function contextKey(access: MobileSyncAccess): string {
  return [access.userId, normalizeServerUrl(access.serverUrl), access.vaultKeyBase64, access.vaultEpoch ?? ''].join('\u0000');
}

function isTeamVault(vault: SyncVault): vault is TeamSyncVault {
  return vault.kind !== 'personal';
}

export function createMobileSync(deps: MobileSyncDeps): MobileSync {
  let loop: SyncLoop | null = null;
  let loopKey: string | null = null;
  let loopServerUrl: string | null = null;
  let starting: Promise<void> = Promise.resolve();
  /** 요청이 쓸 토큰 — 루프가 갱신하면 바꾼다. */
  let accessToken = '';

  const send = async (serverUrl: string, request: SyncHttpRequest): Promise<SyncHttpResponse> => {
    const url = new URL(request.path, normalizeServerUrl(serverUrl)).toString();
    const once = async (token: string) => {
      const headers: Record<string, string> = {
        ...(await buildClientIdentificationHeaders()),
        ...request.headers,
        authorization: `Bearer ${token}`,
      };
      if (request.method === 'GET') {
        // 안드로이드 기본 HTTP 캐시(OkHttp)를 건너뛴다 — 옛 서버(v1.9.4 전, no-store 없음)에서 저장한 응답에 제 ETag 를
        // 붙여 304 를 받고, 그 옛 본문을 200 인 척 넘긴다.
        headers['Cache-Control'] = 'no-cache';
      }
      if (request.body !== undefined) {
        headers['content-type'] = 'application/json';
      }
      return fetch(url, {
        method: request.method,
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        signal: request.signal,
      });
    };
    let response = await once(accessToken);
    if (response.status === 401) {
      const refreshed = await deps.refreshAccessToken();
      if (!refreshed) {
        return { status: 401, etag: null, body: null };
      }
      accessToken = refreshed;
      response = await once(refreshed);
    }
    const text = response.status === 304 || response.status === 204 ? '' : await response.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: response.status, etag: response.headers.get('etag'), body };
  };

  const stop = () => {
    if (loop) {
      loop.stop();
      loop = null;
      loopKey = null;
      loopServerUrl = null;
      deps.teams.end();
    }
  };

  const create = (access: MobileSyncAccess): SyncLoop => {
    const owner = `${access.userId}@${normalizeServerUrl(access.serverUrl)}`;
    const personal = createPersonalVaultSync({
      getState: deps.getState,
      setState: deps.setState,
      owner,
      appVersion: deps.appVersion,
      vaultKeyBase64: access.vaultKeyBase64,
      canPush: deps.canPush,
      saveSecrets: deps.saveSecrets,
      saveAwsProfiles: deps.saveAwsProfiles,
      saveTailnets: deps.saveTailnets,
      commit: deps.commitPersonal,
    });
    const teams = deps.teams;
    return createSyncLoop({
      serverKey: normalizeServerUrl(access.serverUrl),
      timing: deps.timing,
      teamsEnabled: deps.teamsEnabled ? () => deps.teamsEnabled!() : undefined,
      send: request => send(access.serverUrl, request),
      personalEpoch: () => access.vaultEpoch,
      cursor: async vault => (isTeamVault(vault) ? teams.cursor(vault) : personal.cursor()),
      outbox: async vault => (isTeamVault(vault) ? teams.outbox(vault) : personal.outbox()),
      build: async (vault, kind, id) => (isTeamVault(vault) ? teams.build(vault, kind, id) : personal.build(kind, id)),
      markSent: async (vault, sent) => (isTeamVault(vault) ? teams.markSent(vault, sent) : personal.markSent(sent)),
      applyRemote: (vault, answer) => (isTeamVault(vault) ? teams.applyRemote(vault, answer) : personal.applyRemote(answer)),
      applyTeams: summaries => teams.applyTeams(summaries),
      pushHeaders: (vault): Record<string, string> =>
        vault.kind === 'personal' ? { [SYNC_DATA_FLOOR_HEADER]: String(deps.dataFloor()) } : {},
      onChanged: vault => deps.onChanged(vault),
      onIdle: () => deps.onIdle(),
      onError: (error, vault) => {
        if (vault && isTeamVault(vault)) {
          teams.noteError(vault, error);
          return;
        }
        deps.onError(error, vault);
      },
      onStopped: stopped => {
        if (stopped.reason === 'outdated' && isTeamVault(stopped.vault)) {
          teams.noteStopped(stopped.vault, stopped);
          return;
        }
        if (loop) {
          loop = null;
          loopKey = null;
          loopServerUrl = null;
          teams.end();
        }
        deps.onStopped(stopped);
      },
    });
  };

  const ensure = () => {
    const access = deps.access();
    if (!access) {
      stop();
      return;
    }
    const key = JSON.stringify([contextKey(access), deps.teamsEnabled?.() ?? true]);
    accessToken = access.accessToken;
    if (loop && loopKey === key) {
      return;
    }
    stop();
    const next = create(access);
    loop = next;
    loopKey = key;
    loopServerUrl = access.serverUrl;
    deps.onSyncing();
    const owner = `${access.userId}@${normalizeServerUrl(access.serverUrl)}`;
    const begin = (read: ServerInfoRead | null) => {
      if (loop !== next) {
        return;
      }
      deps.onServerInfo(read);
      deps.teams.begin({
        owner,
        appVersion: deps.appVersion,
        personalDekBase64: access.vaultKeyBase64,
        // 정보가 없는 옛 서버면 팀 기록을 보내 본다(모르면 404 가 온다).
        historySupported: read?.kind === 'info' ? Boolean(read.info.capabilities?.teams?.history) : true,
      });
      next.start();
    };
    starting = deps.readServerInfo(access.serverUrl).then(begin, () => begin(null));
  };

  return {
    ensure,
    stop,
    wake(reason, vault) {
      // 서 있지 않으면 띄울 수 있는지 먼저 본다 — 띄우던 순간 비밀값 복원 전이었으면 루프가 없어, 고친 것이 다음에 앞으로
      // 올 때까지 남는다. 새로 띄운 루프는 첫 판에 모든 볼트를 맞춘다.
      ensure();
      loop?.wake(reason, vault);
    },
    pullFirst() {
      ensure();
      return pullBeforeSave(loop, starting);
    },
    pushPersonal() {
      ensure();
      loop?.wake('localEdit', PERSONAL_VAULT);
    },
    async settled() {
      await starting;
      await loop?.settled();
    },
    running: () => loop !== null,
    request(request) {
      if (!loopServerUrl) {
        return Promise.reject(new Error('sync is not running'));
      }
      return send(loopServerUrl, request);
    },
  };
}
