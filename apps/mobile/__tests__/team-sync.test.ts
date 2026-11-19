import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { act } from 'react-test-renderer';
import { gcm } from '@noble/ciphers/aes.js';
import { randomBytes } from '@noble/ciphers/utils.js';
import type {
  AuthSession,
  SyncPayloadV2,
  SyncRecord,
  SyncWatchLoopOptions,
} from '@dolssh/shared-core';
import {
  computeVaultDekVerifier,
  createVaultKdfDescriptor,
  normalizeTeamHostCredentials,
  normalizeTeamHostPrefsRecord,
  openTeamEventBody,
  wrapTeamDek,
  wrapVaultDek,
} from '@dolssh/shared-core';
import { fromByteArray, toByteArray } from 'base64-js';
import { Buffer } from 'buffer';
import {
  buildEmptySyncPayload,
  createDefaultMobileSettings,
  createDefaultSyncStatus,
  createUnauthenticatedState,
  decodeSyncRecords,
} from '../src/lib/mobile';
import * as mobileLib from '../src/lib/mobile';
import * as textCompare from '../src/lib/text-compare';
import {
  createTeamVaultStore,
  TEAM_VAULTS_INDEX_KEY,
} from '../src/store/team-vault-storage';
import { watchAllChanges } from '../src/lib/team-api';
import {
  createTeamSync,
  decodeTeamRecords,
  openTeamRecords,
  type PersonalVaultRecords,
  type TakenRecordIds,
  type TeamSync,
  type TeamSyncAccess,
  type TeamSyncStoreState,
} from '../src/store/team-sync';
import {
  registerSftpRuntimeForTests,
  resetMobileStoreRuntimeForTests,
  useMobileAppStore,
} from '../src/store/useMobileAppStore';

// 폰의 팀 받기(작업 8-2). 서버는 실제 규약대로 흉내 낸다 — 팀 목록, 팀마다 레코드·내 개인 칸·감시(조건부 GET 과
// 리비전 셋), 빠진 사람에게 404(team_not_found), 낡은 앱에게 426(team_client_outdated).

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => null),
  removeItem: jest.fn(async () => null),
  clear: jest.fn(async () => null),
}));

// Keychain 을 진짜처럼 흉내 낸다 — service 별 저장소.
const mockKeychainStore = new Map<string, string>();

jest.mock('react-native-keychain', () => ({
  ACCESSIBLE: {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  },
  getGenericPassword: jest.fn(async (options?: { service?: string }) => {
    const value = mockKeychainStore.get(options?.service ?? 'default');
    return value ? { username: 'dolgate', password: value } : false;
  }),
  setGenericPassword: jest.fn(
    async (_user: string, value: string, options?: { service?: string }) => {
      mockKeychainStore.set(options?.service ?? 'default', value);
      return true;
    },
  ),
  resetGenericPassword: jest.fn(async (options?: { service?: string }) => {
    mockKeychainStore.delete(options?.service ?? 'default');
    return true;
  }),
}));

const TEAM_SECRETS_SERVICE = 'dolgate.mobile.team-secrets';
const SERVER_URL = 'https://sync.example.com';
const UPDATED_AT = '2026-10-27T00:00:00.000Z';
const PERSONAL_DEK = randomBytes(32);
const PERSONAL_DEK_BASE64 = fromByteArray(PERSONAL_DEK);

function json(body: unknown, status = 200, etag?: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'etag' ? (etag ?? null) : null,
    },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

/** 클라이언트가 쓰는 봉투로 잠근 레코드 한 건. */
function sealed<T>(
  id: string,
  value: T,
  keyBase64: string,
  updatedAt = UPDATED_AT,
): SyncRecord {
  const iv = randomBytes(12);
  const box = gcm(toByteArray(keyBase64), iv).encrypt(
    Buffer.from(JSON.stringify(value), 'utf8'),
  );
  return {
    id,
    encrypted_payload: JSON.stringify({
      v: 1,
      iv: fromByteArray(iv),
      tag: fromByteArray(box.slice(box.length - 16)),
      ciphertext: fromByteArray(box.slice(0, box.length - 16)),
    }),
    updated_at: updatedAt,
  };
}

function sshHost(
  id: string,
  label: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    kind: 'ssh',
    label,
    hostname: `${label}.internal`,
    port: 22,
    username: 'ops',
    authType: 'password',
    groupName: null,
    tags: [],
    createdAt: UPDATED_AT,
    updatedAt: UPDATED_AT,
    ...extra,
  };
}

interface FakeTeam {
  id: string;
  name: string;
  role: string;
  wrappedTeamDek: string | null;
  dekBase64: string;
  records: Record<string, SyncRecord[]>;
  private: Record<string, SyncRecord[]>;
  revision: number;
  infoRevision: number;
  privateRevision: number;
  /** false 면 그 팀 경로가 404(team_not_found)다 — 빠진 사람. */
  member: boolean;
  /** true 면 그 팀 경로가 426(team_client_outdated)이다. */
  outdated: boolean;
}

function newTeam(
  id: string,
  name: string,
  options?: { wrapWith?: Uint8Array | null },
): FakeTeam {
  const dek = randomBytes(32);
  const wrapWith =
    options?.wrapWith === undefined ? PERSONAL_DEK : options.wrapWith;
  return {
    id,
    name,
    role: 'member',
    wrappedTeamDek: wrapWith ? wrapTeamDek(dek, wrapWith, id) : null,
    dekBase64: fromByteArray(dek),
    records: {},
    private: {},
    revision: 1,
    infoRevision: 1,
    privateRevision: 1,
    member: true,
    outdated: false,
  };
}

class FakeTeamServer {
  teamsEnabled = true;
  /** false 면 /api/info 가 팀 기록을 모른다(옛 자체 호스팅). */
  historyEnabled = true;
  /** 팀 기록에 올라온 줄 — 팀마다, 같은 id 는 한 번만(실제 서버처럼). */
  events = new Map<
    string,
    Array<{ id: string; createdAt: string; payload: string }>
  >();
  /** true 면 팀 기록 올리기가 네트워크에서 끊긴다(오프라인). */
  eventsOffline = false;
  /** true 면 팀 기록 올리기가 400 이다(서버가 받을 수 없는 묶음). */
  rejectEvents = false;
  /** 서버 앞 프록시의 본문 한도(바이트) — 넘는 팀 기록 올리기는 프록시가 code 없는 HTML 413 을 준다. */
  eventsBodyLimit: number | null = null;
  teams: FakeTeam[] = [];
  requests: string[] = [];
  /** 이 토큰이면 401 이다(만료). */
  expiredToken: string | null = null;
  /** 있으면 팀 레코드(/sync) 응답을 이것이 풀릴 때까지 붙든다. */
  holdRecords: Promise<void> | null = null;
  /** 개인 /sync 에 올라온 것. */
  pushedPersonal: SyncPayloadV2[] = [];
  /** true 면 개인 /sync 와 토큰 갱신이 401 이다(세션 만료). */
  personalExpired = false;
  /** true 면 바뀐 것이 없는 감시를 실제 서버처럼 붙들고 있다(끊길 때까지). */
  holdWatch = false;
  /** true 면 /api/info 가 변경 대기(GET /sync/watch)를 안다고 한다. */
  watchEnabled = false;
  /** true 면 /api/info 가 합친 감시(POST /sync/watch/all)도 안다고 한다. */
  watchAllEnabled = false;
  /** true 면 앞단이 합친 감시를 막는다(405 HTML) — 서버는 안다고 하는데. */
  blockWatchAll = false;
  /** 끊긴(abort) 합친 감시 수. */
  watchAllAborts = 0;
  /** 있으면 다음 합친 감시 하나를 이 상태로 답한다(한 번만). */
  watchAllStatusOnce: number | null = null;
  /** 앞으로 이만큼의 개인 당기기(GET /sync)를 503 으로 답한다(앞단 일시 장애). */
  pullFailures = 0;
  /** 개인 동기화의 지금 리비전(ETag) — 합친 감시가 견준다. */
  personalEtag = '"1"';
  /** 붙들고 있는 합친 감시 — wakeWatchAll 이 지금 값으로 답한다. */
  heldWatchAll: Array<{
    known: { personal: string; teams: Record<string, string> };
    resolve: (response: Response) => void;
  }> = [];
  /** 붙들고 있는 감시 — 끊겼는지(aborted)까지. */
  heldWatches: Array<{ path: string; aborted: boolean }> = [];
  /** true 면 내 개인 칸 올리기(PUT /me)가 네트워크에서 끊긴다(오프라인). */
  privateOffline = false;
  /** true 면 내 개인 칸 올리기(PUT /me)를 볼트 세대 거절(409)로 답한다 — 다른 기기가 볼트를 초기화한 뒤의 옛 DEK. */
  rejectPrivateEpoch = false;
  /** 있으면 내 개인 칸 올리기(PUT /me)를 이것이 풀릴 때까지 붙든다(받은 뒤 답하기 전). */
  holdPrivatePush: Promise<void> | null = null;
  /** 내 개인 칸에 올라온 것 — 팀·내용·세대 헤더. */
  pushedPrivate: Array<{
    teamId: string;
    payload: Record<string, SyncRecord[]>;
    epoch: string | undefined;
  }> = [];

  private hold(path: string, signal?: AbortSignal | null): Promise<Response> {
    const held = { path, aborted: false };
    this.heldWatches.push(held);
    return new Promise<Response>((_resolve, reject) => {
      const abort = () => {
        held.aborted = true;
        reject(new Error('aborted'));
      };
      if (signal?.aborted) {
        abort();
      } else {
        signal?.addEventListener('abort', abort);
      }
    });
  }

  /** 합친 감시가 답할 지금 값 — 물은 팀마다. */
  watchAllState(known: { teams: Record<string, string> }) {
    const teams: Record<string, Record<string, unknown>> = {};
    for (const teamId of Object.keys(known.teams)) {
      const team = this.teams.find(item => item.id === teamId);
      if (!team || !team.member) {
        teams[teamId] = { gone: true };
      } else if (team.outdated) {
        teams[teamId] = { outdated: true };
      } else {
        teams[teamId] = {
          etag: `"${team.revision}.${team.infoRevision}.${team.privateRevision}"`,
          revision: team.revision,
          infoRevision: team.infoRevision,
          privateRevision: team.privateRevision,
        };
      }
    }
    return { personal: { etag: this.personalEtag }, teams };
  }

  watchAllDiffers(
    known: { personal: string; teams: Record<string, string> },
    current: ReturnType<FakeTeamServer['watchAllState']>,
  ): boolean {
    if (known.personal !== current.personal.etag) {
      return true;
    }
    return Object.entries(known.teams).some(([teamId, etag]) => {
      const team = current.teams[teamId];
      return Boolean(team?.gone || team?.outdated) || team?.etag !== etag;
    });
  }

  /** 무언가 바뀐 뒤 — 붙들고 있던 합친 감시 가운데 값이 달라진 것을 지금 값으로 깨운다(실제 서버의 알림처럼). */
  wakeWatchAll(): void {
    const still: FakeTeamServer['heldWatchAll'] = [];
    for (const held of this.heldWatchAll) {
      const current = this.watchAllState(held.known);
      if (this.watchAllDiffers(held.known, current)) {
        held.resolve(json(current, 200));
      } else {
        still.push(held);
      }
    }
    this.heldWatchAll = still;
  }

  team(id: string): FakeTeam {
    const team = this.teams.find(item => item.id === id);
    if (!team) {
      throw new Error(`no team ${id}`);
    }
    return team;
  }

  async handle(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = init?.method ?? 'GET';
    this.requests.push(`${method} ${path}`);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (path === '/api/info') {
      return json({
        serverVersion: 'test',
        capabilities: {
          sync: {
            awsProfiles: true,
            ...(this.watchEnabled || this.watchAllEnabled
              ? { watch: true }
              : {}),
            ...(this.watchAllEnabled ? { watchAll: true } : {}),
          },
          sessions: { awsSsm: true },
          vault: { e2ee: true },
          ...(this.teamsEnabled
            ? {
                teams: {
                  enabled: true,
                  ...(this.historyEnabled
                    ? {
                        history: {
                          replayMaxCount: 100,
                          replayMaxBytes: 1 << 30,
                          replayMaxBytesPerRecording: 1 << 28,
                          segmentMaxBytes: 1 << 20,
                        },
                      }
                    : {}),
                },
              }
            : {}),
        },
      });
    }
    if (path === '/sync/watch/all' && method === 'POST') {
      if (!this.watchAllEnabled) {
        return json({ error: 'not found' }, 404);
      }
      if (this.blockWatchAll) {
        return json('<html><body>405 Not Allowed</body></html>', 405);
      }
      if (this.watchAllStatusOnce !== null) {
        const status = this.watchAllStatusOnce;
        this.watchAllStatusOnce = null;
        return json({ error: '만료', code: 'auth_expired' }, status);
      }
      const known = JSON.parse(String(init?.body)) as {
        personal: string;
        teams: Record<string, string>;
      };
      const current = this.watchAllState(known);
      if (this.watchAllDiffers(known, current)) {
        return json(current, 200);
      }
      if (!this.holdWatch) {
        return json(null, 304);
      }
      return new Promise<Response>((resolve, reject) => {
        const held = { known, resolve };
        this.heldWatchAll.push(held);
        const abort = () => {
          this.heldWatchAll = this.heldWatchAll.filter(item => item !== held);
          this.watchAllAborts += 1;
          reject(new Error('aborted'));
        };
        if (init?.signal?.aborted) {
          abort();
        } else {
          init?.signal?.addEventListener('abort', abort);
        }
      });
    }
    if (path === '/sync') {
      if (this.personalExpired) {
        return json(
          { error: '세션이 만료되었습니다.', code: 'auth_expired' },
          401,
        );
      }
      if (method !== 'POST' && this.pullFailures > 0) {
        this.pullFailures -= 1;
        return json('<html><body>503 Service Unavailable</body></html>', 503);
      }
      if (method === 'POST') {
        this.pushedPersonal.push(
          JSON.parse(String(init?.body)) as SyncPayloadV2,
        );
        return json({ revision: 2 }, 202);
      }
      return json(buildEmptySyncPayload(), 200, this.personalEtag);
    }
    if (path === '/auth/logout') {
      return json({}, 200);
    }
    if (path === '/sync/watch') {
      // 개인 감시 — 이 시험들은 팀만 본다. 끊길 때까지 붙든다.
      return this.hold(path, init?.signal);
    }
    if (path === '/auth/refresh') {
      return json(
        { error: '세션이 만료되었습니다.', code: 'auth_expired' },
        401,
      );
    }
    if (path === '/auth/vault/reset' && method === 'POST') {
      return json({ epoch: 2 });
    }
    const token = headers.authorization?.replace(/^Bearer /, '') ?? '';
    if (this.expiredToken && token === this.expiredToken) {
      return json({ error: '만료', code: 'auth_expired' }, 401);
    }
    if (path === '/teams') {
      return json({
        teams: this.teams
          .filter(team => team.member)
          .map(team => ({
            id: team.id,
            name: team.name,
            role: team.role,
            wrappedTeamDek: team.wrappedTeamDek ?? '',
            dataFloor: 0,
            memberCount: 2,
            createdAt: UPDATED_AT,
          })),
      });
    }
    const match = path.match(
      /^\/teams\/([^/]+)\/(sync|me|sync\/watch|events)$/,
    );
    if (!match) {
      throw new Error(`unexpected fetch: ${method} ${path}`);
    }
    const team = this.teams.find(
      item => item.id === decodeURIComponent(match[1]),
    );
    if (!team || !team.member) {
      return json(
        { error: '팀을 찾을 수 없습니다.', code: 'team_not_found' },
        404,
      );
    }
    if (team.outdated) {
      return json(
        { error: '앱을 업데이트해 주세요.', code: 'team_client_outdated' },
        426,
      );
    }
    const ifNoneMatch = headers['If-None-Match'];
    if (match[2] === 'events' && method === 'POST') {
      if (this.eventsOffline) {
        throw new TypeError('Network request failed');
      }
      if (
        this.eventsBodyLimit !== null &&
        new TextEncoder().encode(String(init?.body)).length >
          this.eventsBodyLimit
      ) {
        return new Response(
          '<html><head><title>413 Request Entity Too Large</title></head><body>nginx</body></html>',
          { status: 413, headers: { 'content-type': 'text/html' } },
        );
      }
      const body = JSON.parse(String(init?.body)) as {
        events: Array<{ id: string; createdAt: string; payload: string }>;
      };
      const canonical =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      if (
        this.rejectEvents ||
        body.events.length === 0 ||
        body.events.length > 100 ||
        body.events.some(
          event =>
            !canonical.test(event.id) ||
            Number.isNaN(Date.parse(event.createdAt)) ||
            !event.payload,
        )
      ) {
        return json({ error: '잘못된 요청입니다.' }, 400);
      }
      const kept = this.events.get(team.id) ?? [];
      let accepted = 0;
      for (const event of body.events) {
        if (!kept.some(item => item.id === event.id)) {
          kept.push(event);
          accepted += 1;
        }
      }
      this.events.set(team.id, kept);
      return json({ accepted });
    }
    if (match[2] === 'sync') {
      if (this.holdRecords) {
        await this.holdRecords;
      }
      const etag = `"${team.revision}"`;
      return ifNoneMatch === etag
        ? json(null, 304, etag)
        : json(team.records, 200, etag);
    }
    if (match[2] === 'me' && method === 'PUT') {
      if (this.privateOffline) {
        throw new TypeError('Network request failed');
      }
      if (this.rejectPrivateEpoch) {
        return json({ error: 'epoch', code: 'vault_dek_mismatch' }, 409);
      }
      const payload = JSON.parse(String(init?.body)) as Record<
        string,
        SyncRecord[]
      >;
      this.pushedPrivate.push({
        teamId: team.id,
        payload,
        epoch: headers['X-Dolgate-Vault-Epoch'],
      });
      // 실제 서버처럼 레코드마다 나중 것만 받는다(updated_at).
      for (const [kind, records] of Object.entries(payload)) {
        const kept = [...(team.private[kind] ?? [])];
        for (const record of records) {
          const at = kept.findIndex(item => item.id === record.id);
          if (at < 0) {
            kept.push(record);
          } else if (
            Date.parse(kept[at].updated_at) <= Date.parse(record.updated_at)
          ) {
            kept[at] = record;
          }
        }
        team.private[kind] = kept;
      }
      team.privateRevision += 1;
      if (this.holdPrivatePush) {
        await this.holdPrivatePush;
      }
      return json({ revision: team.privateRevision }, 202);
    }
    if (match[2] === 'me') {
      const etag = `"${team.privateRevision}"`;
      return ifNoneMatch === etag
        ? json(null, 304, etag)
        : json(team.private, 200, etag);
    }
    const etag = `"${team.revision}.${team.infoRevision}.${team.privateRevision}"`;
    if (this.holdWatch && ifNoneMatch === etag) {
      return this.hold(path, init?.signal);
    }
    return ifNoneMatch === etag
      ? json(null, 304, etag)
      : json(
          {
            revision: team.revision,
            infoRevision: team.infoRevision,
            privateRevision: team.privateRevision,
          },
          200,
          etag,
        );
  }
}

let server: FakeTeamServer;
const fetchMock = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>(
  (input, init) => server.handle(input, init),
);

/** 데스크톱이 올린 것 같은 팀 하나 — 호스트·그룹·호스트 키·비밀값·AWS·tailnet·스니펫과 내 개인 칸. */
function acmeTeam(): FakeTeam {
  const team = newTeam('team-acme', 'Acme Infra');
  const key = team.dekBase64;
  team.records = {
    hosts: [
      // 옛 앱이 레코드에 남긴 사람마다 다른 값(별표·agent forwarding)은 받을 때 뺀다.
      sealed(
        'acme-app',
        sshHost('acme-app', 'app', {
          secretRef: 'acme-secret',
          jumpHostIds: ['acme-bastion'],
          favorite: true,
          agentForwarding: true,
        }),
        key,
      ),
      sealed('acme-bastion', sshHost('acme-bastion', 'bastion'), key),
    ],
    groups: [
      sealed(
        'acme-group',
        {
          id: 'acme-group',
          name: 'prod',
          path: 'prod',
          parentPath: null,
          createdAt: UPDATED_AT,
          updatedAt: UPDATED_AT,
        },
        key,
      ),
    ],
    knownHosts: [
      sealed(
        'acme-known',
        {
          id: 'acme-known',
          host: 'app.internal',
          port: 22,
          algorithm: 'ssh-ed25519',
          publicKeyBase64: 'TEAM-KEY',
          fingerprintSha256: 'SHA256:team',
          createdAt: UPDATED_AT,
          lastSeenAt: UPDATED_AT,
          updatedAt: UPDATED_AT,
        },
        key,
      ),
    ],
    secrets: [
      sealed(
        'acme-secret',
        {
          secretRef: 'acme-secret',
          label: 'app',
          password: 'team-pw',
          updatedAt: UPDATED_AT,
        },
        key,
      ),
    ],
    awsProfiles: [
      // 사람의 키가 섞여 왔어도 담지 않는다.
      sealed(
        'acme-aws',
        {
          id: 'acme-aws',
          name: 'acme',
          kind: 'static',
          region: 'ap-northeast-2',
          accessKeyId: 'AKIA-LEAK',
          secretAccessKey: 'leak',
          updatedAt: UPDATED_AT,
        },
        key,
      ),
    ],
    tailnets: [
      sealed(
        'acme-tailnet',
        {
          id: 'acme-tailnet',
          label: 'acme',
          authKey: 'tskey-leak',
          loginName: 'someone@acme',
          createdAt: UPDATED_AT,
          updatedAt: UPDATED_AT,
        },
        key,
      ),
    ],
    snippets: [
      sealed(
        'acme-snippet',
        {
          id: 'acme-snippet',
          label: 'deploy',
          command: './deploy.sh',
          createdAt: UPDATED_AT,
          updatedAt: UPDATED_AT,
        },
        key,
      ),
    ],
    // 모바일이 모르는 종류는 그대로 둔다(담지 않을 뿐).
    portForwards: [sealed('acme-forward', { id: 'acme-forward' }, key)],
  };
  team.private = {
    hostPrefs: [
      sealed(
        'acme-app',
        {
          id: 'acme-app',
          favorite: true,
          agentForwarding: true,
          rdpCertificateFingerprint: null,
          knownHosts: [],
          updatedAt: UPDATED_AT,
        },
        PERSONAL_DEK_BASE64,
      ),
    ],
    hostCredentials: [
      sealed(
        'acme-bastion',
        {
          id: 'acme-bastion',
          updatedAt: UPDATED_AT,
          credentials: { username: 'me', password: 'my-pw' },
        },
        PERSONAL_DEK_BASE64,
      ),
    ],
  };
  return team;
}

function emptyPersonal(): PersonalVaultRecords {
  return {
    hosts: [],
    groups: [],
    knownHosts: [],
    awsProfiles: [],
    tailnets: [],
    snippets: [],
    secretsByRef: {},
  };
}

function harness(options?: {
  foreground?: boolean;
  personal?: Partial<PersonalVaultRecords>;
  onTeamForgotten?: (teamId: string, hostIds: ReadonlySet<string>) => void;
  onTeamsChanged?: () => void;
  /** 합친 감시를 쓰는가(스토어가 정하는 것). */
  combined?: boolean;
}) {
  const state: TeamSyncStoreState = {
    ...emptyPersonal(),
    ...options?.personal,
    teamVaults: [],
    teamSecrets: {},
  };
  let access: TeamSyncAccess | null = {
    serverUrl: SERVER_URL,
    accessToken: 'access-token',
    personalDekBase64: PERSONAL_DEK_BASE64,
    vaultEpoch: 7,
    generation: 1,
  };
  const loops: SyncWatchLoopOptions[] = [];
  /** 루프마다 돌려준 손잡이 — 멈췄는지 본다. */
  const loopHandles: Array<{ stop: jest.Mock; retryNow: jest.Mock }> = [];
  let combined = options?.combined ?? false;
  /** 못 올린 내 개인 칸을 다시 올릴 예약 — 시험이 fireTimers 로 깨운다. */
  const timers: Array<{
    callback: () => void;
    delayMs: number;
    cancelled: boolean;
    fired: boolean;
  }> = [];
  const pendingTimers = () =>
    timers.filter(entry => !entry.cancelled && !entry.fired);
  let foreground = options?.foreground ?? true;
  const refreshAccessToken = jest.fn(async () => 'fresh-token');
  const sync = createTeamSync({
    readAccess: () => (access ? { ...access } : null),
    refreshAccessToken,
    getState: () => state,
    setState: patch => Object.assign(state, patch),
    isForeground: () => foreground,
    onTeamForgotten: options?.onTeamForgotten,
    onTeamsChanged: options?.onTeamsChanged,
    usesCombinedWatch: () => combined,
    startLoop: loopOptions => {
      loops.push(loopOptions);
      const handle = { stop: jest.fn(), retryNow: jest.fn() };
      loopHandles.push(handle);
      return handle;
    },
    setTimer: (callback, delayMs) => {
      const entry = { callback, delayMs, cancelled: false, fired: false };
      timers.push(entry);
      return {
        cancel: () => {
          entry.cancelled = true;
        },
      };
    },
  });
  return {
    state,
    sync,
    loops,
    loopHandles,
    setCombined(next: boolean) {
      combined = next;
    },
    timers,
    pendingTimers,
    /** 걸려 있는 예약을 깨운다 — 그것이 연 올리기는 기다리지 않는다. */
    fireTimers() {
      for (const entry of pendingTimers()) {
        entry.fired = true;
        entry.callback();
      }
    },
    setForeground(next: boolean) {
      foreground = next;
    },
    refreshAccessToken,
    setAccess(next: TeamSyncAccess | null) {
      access = next;
    },
    access: () => access,
  };
}

/** 감시 한 바퀴 — 기다렸다 바뀌었으면 당긴다(루프가 하는 것과 같다). */
async function watchOnce(loop: SyncWatchLoopOptions): Promise<string> {
  const outcome = await loop.watch(new AbortController().signal);
  if (outcome === 'changed') {
    await loop.onChange();
  }
  return outcome;
}

function storedTeamSecrets(): Record<string, unknown> {
  const raw = mockKeychainStore.get(TEAM_SECRETS_SERVICE);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

describe('team sync', () => {
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    server = new FakeTeamServer();
    mockKeychainStore.clear();
    fetchMock.mockClear();
  });

  it('팀 목록을 받아 팀마다 레코드와 내 개인 칸을 풀어 따로 담는다', async () => {
    server.teams = [acmeTeam()];
    const { state, sync } = harness();

    await sync.refresh();

    expect(state.teamVaults).toHaveLength(1);
    const vault = state.teamVaults[0];
    expect(vault).toMatchObject({
      id: 'team-acme',
      name: 'Acme Infra',
      role: 'member',
      state: 'ready',
    });
    expect(vault.hosts.map(host => host.id)).toEqual([
      'acme-app',
      'acme-bastion',
    ]);
    // 레코드에 남은 사람마다 다른 값은 뺐다.
    expect(vault.hosts[0]).toMatchObject({
      favorite: null,
      agentForwarding: null,
    });
    expect(vault.groups.map(group => group.id)).toEqual(['acme-group']);
    expect(vault.knownHosts.map(record => record.publicKeyBase64)).toEqual([
      'TEAM-KEY',
    ]);
    // 사람의 키는 담지 않는다.
    expect(vault.awsProfiles[0]).toMatchObject({
      id: 'acme-aws',
      accessKeyId: '',
      secretAccessKey: '',
    });
    expect(vault.tailnets[0]).not.toHaveProperty('authKey');
    expect(vault.tailnets[0]).not.toHaveProperty('loginName');
    expect(vault.snippets.map(snippet => snippet.id)).toEqual(['acme-snippet']);
    // 내 개인 칸.
    expect(vault.hostPrefs).toEqual([
      expect.objectContaining({
        id: 'acme-app',
        favorite: true,
        agentForwarding: true,
      }),
    ]);
    expect(state.teamSecrets['team-acme']).toEqual({
      secretsByRef: {
        'acme-secret': expect.objectContaining({ password: 'team-pw' }),
      },
      hostCredentials: {
        'acme-bastion': { username: 'me', password: 'my-pw' },
      },
    });
    // 비밀값은 키체인에, 개인 칸은 그대로다.
    expect(storedTeamSecrets()).toEqual(state.teamSecrets);
    expect(state.hosts).toEqual([]);
    expect(state.secretsByRef).toEqual({});
  });

  it('팀 키 사본이 없거나 안 풀리면 그 팀만 다시 들어와야 함이다', async () => {
    const noCopy = newTeam('team-no-copy', 'No copy', { wrapWith: null });
    const oldDek = newTeam('team-old-dek', 'Old DEK', {
      wrapWith: randomBytes(32),
    });
    const fine = acmeTeam();
    server.teams = [noCopy, oldDek, fine];
    const { state, sync } = harness();

    await sync.refresh();

    expect(state.teamVaults.map(vault => [vault.id, vault.state])).toEqual([
      ['team-no-copy', 'needs-rejoin'],
      ['team-old-dek', 'needs-rejoin'],
      ['team-acme', 'ready'],
    ]);
    expect(state.teamVaults[2].hosts).toHaveLength(2);
    expect(server.requests).not.toContain('GET /teams/team-no-copy/sync');
    expect(server.requests).not.toContain('GET /teams/team-old-dek/sync');
  });

  it('다른 볼트와 id 가 겹치는 팀 레코드는 버린다 — 개인이 이긴다', async () => {
    server.teams = [acmeTeam()];
    const { state, sync } = harness({
      personal: {
        hosts: [sshHost('acme-bastion', 'mine') as never],
        secretsByRef: {
          'acme-secret': {
            secretRef: 'acme-secret',
            label: 'mine',
            password: 'mine',
            updatedAt: UPDATED_AT,
          } as never,
        },
      },
    });

    await sync.refresh();

    expect(state.teamVaults[0].hosts.map(host => host.id)).toEqual([
      'acme-app',
    ]);
    expect(state.teamSecrets['team-acme']?.secretsByRef).toEqual({});
  });

  it('먼저 받은 팀이 가진 id 는 다른 팀에서 버린다', async () => {
    const first = acmeTeam();
    const second = newTeam('team-second', 'Second');
    second.records = {
      hosts: [
        sealed('acme-app', sshHost('acme-app', 'copycat'), second.dekBase64),
      ],
    };
    server.teams = [first, second];
    const { state, sync } = harness();

    await sync.refresh();

    expect(state.teamVaults[0].hosts.map(host => host.id)).toContain(
      'acme-app',
    );
    expect(state.teamVaults[1].hosts).toEqual([]);
  });

  it('감시는 바뀐 몫만 다시 받는다', async () => {
    const team = acmeTeam();
    server.teams = [team];
    const { state, sync, loops } = harness();
    await sync.refresh();
    expect(loops).toHaveLength(1);

    // 첫 감시는 바로 답한다(아는 리비전이 없다) — 다시 물어도 바뀐 것이 없다(304).
    expect(await watchOnce(loops[0])).toBe('changed');
    expect(await watchOnce(loops[0])).toBe('unchanged');

    server.requests = [];
    team.records.snippets = [
      sealed(
        'acme-snippet-2',
        {
          id: 'acme-snippet-2',
          label: 'uptime',
          command: 'uptime',
          createdAt: UPDATED_AT,
          updatedAt: UPDATED_AT,
        },
        team.dekBase64,
      ),
    ];
    team.revision += 1;
    expect(await watchOnce(loops[0])).toBe('changed');
    expect(server.requests).toEqual([
      'GET /teams/team-acme/sync/watch',
      'GET /teams/team-acme/sync',
    ]);
    expect(state.teamVaults[0].snippets.map(snippet => snippet.id)).toEqual([
      'acme-snippet-2',
    ]);

    server.requests = [];
    team.private.hostPrefs = [];
    team.privateRevision += 1;
    await watchOnce(loops[0]);
    expect(server.requests).toEqual([
      'GET /teams/team-acme/sync/watch',
      'GET /teams/team-acme/me',
    ]);
    expect(state.teamVaults[0].hostPrefs).toEqual([]);

    server.requests = [];
    team.name = 'Acme Platform';
    team.infoRevision += 1;
    await watchOnce(loops[0]);
    expect(server.requests).toEqual(
      expect.arrayContaining(['GET /teams/team-acme/sync/watch', 'GET /teams']),
    );
    expect(server.requests).not.toContain('GET /teams/team-acme/sync');
    expect(state.teamVaults[0].name).toBe('Acme Platform');
  });

  it('팀에서 빠지면(감시가 404) 그 팀 것을 모두 지운다', async () => {
    const team = acmeTeam();
    server.teams = [team, newTeam('team-other', 'Other')];
    const { state, sync, loops } = harness();
    await sync.refresh();
    expect(Object.keys(storedTeamSecrets())).toEqual([
      'team-acme',
      'team-other',
    ]);

    team.member = false;
    await watchOnce(loops[0]);

    expect(state.teamVaults.map(vault => vault.id)).toEqual(['team-other']);
    expect(state.teamSecrets).not.toHaveProperty('team-acme');
    await Promise.resolve();
    expect(Object.keys(storedTeamSecrets())).toEqual(['team-other']);
  });

  it('팀 목록에서 사라진 팀도 지운다', async () => {
    const team = acmeTeam();
    server.teams = [team];
    const { state, sync } = harness();
    await sync.refresh();

    team.member = false;
    await sync.refresh();

    expect(state.teamVaults).toEqual([]);
    expect(state.teamSecrets).toEqual({});
  });

  it('426 이면 그 팀만 업데이트 필요로 두고 담아 둔 것은 그대로다', async () => {
    const team = acmeTeam();
    server.teams = [team];
    const { state, sync, loops } = harness();
    await sync.refresh();

    team.outdated = true;
    team.revision += 1;
    await watchOnce(loops[0]);

    expect(state.teamVaults[0]).toMatchObject({ state: 'outdated' });
    expect(state.teamVaults[0].hosts).toHaveLength(2);
  });

  it('401 이면 토큰을 갱신해 다시 부른다', async () => {
    server.teams = [acmeTeam()];
    server.expiredToken = 'access-token';
    const { state, sync, refreshAccessToken } = harness();

    await sync.refresh();

    expect(refreshAccessToken).toHaveBeenCalled();
    expect(state.teamVaults[0].hosts).toHaveLength(2);
  });

  it('받는 사이 볼트 세대가 바뀌면(잠금·초기화) 그 결과를 버린다', async () => {
    server.teams = [acmeTeam()];
    let release: () => void = () => undefined;
    server.holdRecords = new Promise(resolve => {
      release = resolve;
    });
    const { state, sync, setAccess, access } = harness();

    const refreshing = sync.refresh();
    await new Promise(resolve => setTimeout(resolve, 0));
    const current = access();
    setAccess(current ? { ...current, generation: 2 } : null);
    release();
    await refreshing;

    expect(state.teamVaults[0]?.hosts ?? []).toEqual([]);
    expect(state.teamSecrets['team-acme']?.secretsByRef ?? {}).toEqual({});
  });

  it('잠겼거나 로그아웃했으면 받지 않는다', async () => {
    server.teams = [acmeTeam()];
    const { state, sync, setAccess } = harness();
    setAccess(null);

    await sync.refresh();

    expect(server.requests).toEqual([]);
    expect(state.teamVaults).toEqual([]);
  });

  it('팀을 모르는 서버면 팀 목록을 묻지 않는다', async () => {
    server.teamsEnabled = false;
    server.teams = [acmeTeam()];
    const { state, sync } = harness();

    await sync.refresh();

    expect(server.requests).toEqual(['GET /api/info']);
    expect(state.teamVaults).toEqual([]);
  });

  it('앱이 뒤에 있으면 받기만 하고 감시는 시작하지 않는다', async () => {
    server.teams = [acmeTeam()];
    const { state, sync, loops } = harness({ foreground: false });

    await sync.refresh();

    expect(state.teamVaults[0].hosts).toHaveLength(2);
    expect(loops).toEqual([]);
  });

  it('모두 지우면 담아 둔 것과 키체인을 비운다', async () => {
    server.teams = [acmeTeam()];
    const { state, sync } = harness();
    await sync.refresh();

    await sync.purge();

    expect(state.teamVaults).toEqual([]);
    expect(state.teamSecrets).toEqual({});
    expect(mockKeychainStore.has(TEAM_SECRETS_SERVICE)).toBe(false);
  });

  it('다시 켤 때 키체인의 팀 비밀값을 읽어 온다 — 모르는 팀 것은 버린다', async () => {
    server.teams = [acmeTeam()];
    const first = harness();
    await first.sync.refresh();
    const persistedVaults = first.state.teamVaults;
    mockKeychainStore.set(
      TEAM_SECRETS_SERVICE,
      JSON.stringify({
        ...storedTeamSecrets(),
        'team-gone': {
          secretsByRef: { x: { secretRef: 'x' } },
          hostCredentials: {},
        },
      }),
    );

    const restarted = harness();
    restarted.state.teamVaults = persistedVaults;
    await restarted.sync.restoreSecrets();

    expect(Object.keys(restarted.state.teamSecrets)).toEqual(['team-acme']);
    expect(
      restarted.state.teamSecrets['team-acme']?.secretsByRef['acme-secret']
        ?.password,
    ).toBe('team-pw');
  });
});

// ─── 스토어 배관 ──────────────────────────────────────────────────────────────

// ── 합친 감시 ─────────────────────────────────────────────────
// 폰이 개인 감시 하나와 팀마다 감시 하나를 롱폴링으로 붙잡아 서버당 연결 한도(iOS 4·6, 안드로이드 5)를 다 차지했다 —
// 팀이 4~6개만 돼도 올리기·받기·토큰 갱신이 수십 초씩 줄을 섰다. 서버가 합친 감시를 알면 개인 감시 루프 하나가 개인과
// 열린 팀들을 한 요청으로 기다리고, 팀 받기는 감시 루프를 켜지 않는다.

/** 합친 감시 한 바퀴 — 스토어가 하는 것과 같다(실제 클라이언트로 묻고, 답을 담고, 바뀐 팀만 받는다). 개인은 늘 같다고 한다. */
async function combinedRound(sync: TeamSync): Promise<'changed' | 'unchanged'> {
  const result = await watchAllChanges(
    SERVER_URL,
    'access-token',
    { personal: server.personalEtag, teams: sync.combinedWatchKnown() },
    new AbortController().signal,
  );
  if (!result.changed) {
    sync.noteCombinedWatchUnchanged();
    return 'unchanged';
  }
  if (!sync.noteCombinedWatch(result.teams)) {
    return 'unchanged';
  }
  await sync.applyCombinedWatchChanges();
  return 'changed';
}

function teamWatchEtag(team: FakeTeam): string {
  return `"${team.revision}.${team.infoRevision}.${team.privateRevision}"`;
}

describe('team sync — 합친 감시', () => {
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    server = new FakeTeamServer();
    server.watchAllEnabled = true;
    mockKeychainStore.clear();
    fetchMock.mockClear();
  });

  async function settle() {
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  it('합친 감시를 쓰면 팀마다 감시 루프를 켜지 않고, 안 쓰게 되면 그때 켜며, 다시 쓰면 멈춘다', async () => {
    server.teams = [acmeTeam(), newTeam('team-other', 'Other')];
    const { sync, loops, loopHandles, setCombined, setAccess, access } =
      harness({ combined: true });

    await sync.refresh();
    expect(loops).toHaveLength(0);
    // 실을 값 — 열린 팀마다, 아직 감시 값을 모르면 null.
    expect(sync.combinedWatchKnown()).toEqual({
      'team-acme': null,
      'team-other': null,
    });

    setCombined(false);
    sync.combinedWatchChanged();
    expect(loops).toHaveLength(2);

    setCombined(true);
    sync.combinedWatchChanged();
    expect(loopHandles.map(handle => handle.stop.mock.calls.length)).toEqual([
      1, 1,
    ]);
    // 다시 받아도 켜지 않는다.
    await sync.refresh();
    expect(loops).toHaveLength(2);

    // 볼트 세대가 바뀌면(잠금·초기화) 옛 세대의 팀은 싣지 않는다.
    setAccess({ ...access()!, generation: 2 });
    expect(sync.combinedWatchKnown()).toEqual({});
  });

  it('합친 감시의 답으로 바뀐 팀의 바뀐 몫만 받는다 — 값이 같은 팀은 묻지 않는다', async () => {
    const acme = acmeTeam();
    const other = newTeam('team-other', 'Other');
    server.teams = [acme, other];
    const { state, sync } = harness({ combined: true });
    await sync.refresh();

    // 첫 대기는 바로 답한다(아는 값이 없다) — 다시 물으면 그대로(304).
    expect(await combinedRound(sync)).toBe('changed');
    expect(await combinedRound(sync)).toBe('unchanged');
    expect(sync.combinedWatchKnown()).toEqual({
      'team-acme': teamWatchEtag(acme),
      'team-other': teamWatchEtag(other),
    });

    server.requests = [];
    acme.records.snippets = [
      sealed(
        'acme-snippet-2',
        {
          id: 'acme-snippet-2',
          label: 'uptime',
          command: 'uptime',
          createdAt: UPDATED_AT,
          updatedAt: UPDATED_AT,
        },
        acme.dekBase64,
      ),
    ];
    acme.revision += 1;
    expect(await combinedRound(sync)).toBe('changed');
    expect(server.requests).toEqual([
      'POST /sync/watch/all',
      'GET /teams/team-acme/sync',
    ]);
    expect(state.teamVaults[0].snippets.map(snippet => snippet.id)).toEqual([
      'acme-snippet-2',
    ]);

    server.requests = [];
    other.private.hostPrefs = [];
    other.privateRevision += 1;
    expect(await combinedRound(sync)).toBe('changed');
    expect(server.requests).toEqual([
      'POST /sync/watch/all',
      'GET /teams/team-other/me',
    ]);

    server.requests = [];
    acme.name = 'Acme Platform';
    acme.infoRevision += 1;
    expect(await combinedRound(sync)).toBe('changed');
    expect(server.requests).toEqual(
      expect.arrayContaining(['POST /sync/watch/all', 'GET /teams']),
    );
    expect(server.requests).not.toContain('GET /teams/team-acme/sync');
    expect(server.requests).not.toContain('GET /teams/team-other/sync');
    expect(state.teamVaults[0].name).toBe('Acme Platform');
    expect(await combinedRound(sync)).toBe('unchanged');

    // 개인만 바뀐 답 — 팀 값은 아는 그대로라 적을 것이 없다.
    server.requests = [];
    const personalOnly = await watchAllChanges(
      SERVER_URL,
      'access-token',
      { personal: '"0"', teams: sync.combinedWatchKnown() },
      new AbortController().signal,
    );
    expect(personalOnly.changed).toBe(true);
    expect(
      sync.noteCombinedWatch(personalOnly.changed ? personalOnly.teams : {}),
    ).toBe(false);
    expect(await sync.applyCombinedWatchChanges()).toBe(true);
    expect(server.requests).toEqual(['POST /sync/watch/all']);
  });

  it('빠진 팀(gone)은 지우고, 낡은 앱(outdated)이면 그 팀만 멈춘다 — 담아 둔 것은 그대로고 다음 대기에서 뺀다', async () => {
    const acme = acmeTeam();
    const other = newTeam('team-other', 'Other');
    other.records = {
      snippets: [
        sealed(
          'other-snippet',
          {
            id: 'other-snippet',
            label: 'df',
            command: 'df -h',
            createdAt: UPDATED_AT,
            updatedAt: UPDATED_AT,
          },
          other.dekBase64,
        ),
      ],
    };
    server.teams = [acme, other];
    const forgotten: string[] = [];
    const { state, sync } = harness({
      combined: true,
      onTeamForgotten: teamId => forgotten.push(teamId),
    });
    await sync.refresh();
    await combinedRound(sync);
    await settle();
    expect(Object.keys(storedTeamSecrets())).toEqual([
      'team-acme',
      'team-other',
    ]);

    server.requests = [];
    acme.member = false;
    other.outdated = true;
    expect(await combinedRound(sync)).toBe('changed');

    // 빠진 팀은 지우기 직전 그 팀 호스트의 연결을 닫게 한다(팀 감시의 404 와 같다).
    expect(forgotten).toEqual(['team-acme']);
    expect(state.teamVaults.map(vault => [vault.id, vault.state])).toEqual([
      ['team-other', 'outdated'],
    ]);
    expect(state.teamVaults[0].snippets.map(snippet => snippet.id)).toEqual([
      'other-snippet',
    ]);
    expect(state.teamSecrets).not.toHaveProperty('team-acme');
    await settle();
    expect(Object.keys(storedTeamSecrets())).toEqual(['team-other']);
    expect(sync.combinedWatchKnown()).toEqual({});
    // 서버에 묻는 것은 감시뿐이다 — 받을 것이 없다.
    expect(server.requests).toEqual(['POST /sync/watch/all']);
  });

  it('열린 팀이 바뀌면 알린다 — 받는 중에 생긴 것은 다 받은 뒤 한 번만, 그대로면 알리지 않는다', async () => {
    server.teams = [acmeTeam(), newTeam('team-other', 'Other')];
    const seen: string[][] = [];
    const h = harness({
      combined: true,
      onTeamsChanged: () =>
        seen.push(Object.keys(h.sync.combinedWatchKnown()).sort()),
    });

    await h.sync.refresh();
    expect(seen).toEqual([['team-acme', 'team-other']]);

    await h.sync.refresh();
    expect(seen).toHaveLength(1);

    server.teams.push(newTeam('team-third', 'Third'));
    await h.sync.refresh();
    expect(seen.slice(1)).toEqual([['team-acme', 'team-other', 'team-third']]);

    server.team('team-other').member = false;
    await h.sync.refresh();
    expect(seen.slice(2)).toEqual([['team-acme', 'team-third']]);
  });

  it('합친 감시가 그대로(304)면 서버에 닿은 것이다 — 못 올린 내 칸을 예약을 기다리지 않고 바로 올린다', async () => {
    server.teams = [acmeTeam()];
    const { state, sync, pendingTimers } = harness({ combined: true });
    await sync.refresh();
    await combinedRound(sync);
    server.privateOffline = true;
    sync.updateHostPrefs('team-acme', 'acme-app', prefs => ({
      ...prefs,
      favorite: null,
    }));
    await settle();
    expect(pendingTimers()).toHaveLength(1);
    expect(state.teamVaults[0].privateOutbox).toHaveLength(1);

    server.privateOffline = false;
    expect(await combinedRound(sync)).toBe('unchanged');
    await settle();

    expect(state.teamVaults[0].privateOutbox).toEqual([]);
    expect(server.pushedPrivate.at(-1)).toMatchObject({ teamId: 'team-acme' });
    expect(pendingTimers()).toEqual([]);
  });
});

function v2Session(dek: Uint8Array): AuthSession {
  const kdf = createVaultKdfDescriptor();
  return {
    user: { id: 'user-1', email: 'member@example.com' },
    tokens: {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresInSeconds: 900,
    },
    vaultBootstrap: {
      version: 2,
      wrappedDekBase64: wrapVaultDek(dek, randomBytes(32)),
      epoch: 1,
      dekVerifierBase64: computeVaultDekVerifier(dek),
      kdf,
    },
    offlineLease: {
      token: 'offline-token',
      issuedAt: '2026-10-27T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      verificationPublicKeyPem: 'public-key',
    },
    syncServerTime: '2026-10-27T00:00:00.000Z',
  } as AuthSession;
}

/**
 * 서버 기다리기(enterServerWait) 모양 — 앱을 켤 때 서버가 세션을 확인해 주지 못했고 오프라인으로 쓸 기간도 끝났다. 로그인
 * 화면을 띄우되, 서버가 돌아오면 다시 붙으려고 계정의 것(팀 것까지)을 남겨 둔다. 화면에서 서버 주소를 바꿀 수 있는 것은
 * 로그인 화면뿐이라(로그아웃한 뒤면 이미 비었다) 앞 계정의 팀 것이 남은 채 서버를 바꾸는 길이 이것이다.
 */
function enterServerWaitShape(): void {
  useMobileAppStore.setState({
    auth: {
      ...createUnauthenticatedState(),
      errorMessage: '다시 로그인이 필요합니다.',
    },
  });
}

function bootUnlocked(options?: { keepRuntime?: boolean }): void {
  if (!options?.keepRuntime) {
    resetMobileStoreRuntimeForTests();
  }
  const session = v2Session(PERSONAL_DEK);
  const bootstrap = session.vaultBootstrap as {
    wrappedDekBase64: string;
    kdf: ReturnType<typeof createVaultKdfDescriptor>;
  };
  useMobileAppStore.setState({
    hydrated: true,
    bootstrapping: false,
    authGateResolved: true,
    secureStateReady: true,
    auth: {
      status: 'authenticated',
      session,
      offline: null,
      errorMessage: null,
    },
    vault: {
      status: 'unlocked',
      dekBase64: PERSONAL_DEK_BASE64,
      wrappedDekBase64: bootstrap.wrappedDekBase64,
      kdf: bootstrap.kdf,
      epoch: 1,
      wrapRevision: 0,
      dekVerifierBase64: computeVaultDekVerifier(PERSONAL_DEK),
    },
    settings: { ...createDefaultMobileSettings(), serverUrl: SERVER_URL },
    syncStatus: createDefaultSyncStatus(),
    groups: [],
    hosts: [],
    awsProfiles: [],
    tailnets: [],
    snippets: [],
    knownHosts: [],
    secretMetadata: [],
    secretsByRef: {},
    teamVaults: [],
    teamSecrets: {},
    syncOutbox: [],
    syncOutboxFailure: null,
    sessions: [],
    sftpSessions: [],
    sftpTransfers: [],
    activeSessionTabId: null,
    activeConnectionTab: null,
  });
}

/** 개인 당기기 뒤에 도는 팀 받기는 기다려 주지 않는다(void) — 담길 때까지 한 박자씩 돌려 본다. */
/** 가짜 앱 저장소(AsyncStorage)에 지금 남은 것 — 키마다 마지막으로 쓴 값(지웠으면 없음). */
function storedNow(): Map<string, string> {
  const setItem = AsyncStorage.setItem as jest.Mock;
  const removeItem = AsyncStorage.removeItem as jest.Mock;
  const ops = [
    ...setItem.mock.calls.map((call, index) => ({
      order: setItem.mock.invocationCallOrder[index] ?? 0,
      key: call[0] as string,
      value: call[1] as string | null,
    })),
    ...removeItem.mock.calls.map((call, index) => ({
      order: removeItem.mock.invocationCallOrder[index] ?? 0,
      key: call[0] as string,
      value: null,
    })),
  ].sort((left, right) => left.order - right.order);
  const stored = new Map<string, string>();
  for (const op of ops) {
    if (op.value === null) {
      stored.delete(op.key);
    } else {
      stored.set(op.key, op.value);
    }
  }
  return stored;
}

async function settleUntil(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 50 && !predicate(); index += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
}

// ── 내 개인 칸 쓰기(작업 8-4) ─────────────────────────────────────────────────
// 폰에서 생긴 내 것(별표·신뢰한 호스트 키·RDP 인증서·내 자격 증명)을 내 개인 칸에 올린다. 데스크톱이 받는 모양
// (shared-core 정규화)으로 풀려야 한다 — 다르면 데스크톱이 내 설정을 잃는다.

// 큰 팀: 서버는 받을 때마다 팀 전체를 준다. 고친 것이 하나여도 전부 다시 풀면 호스트 5,000·비밀값
// 5,000 팀에서 폰이 고칠 때마다 30초 넘게 멈췄다. 같은 암호문은 앞서 푼 값을 쓰고, 처음 받기처럼 많으면 나눠 푼다.
describe('team sync — 큰 팀 받기(앞서 푼 것 다시 쓰기)', () => {
  const originalFetch = globalThis.fetch;
  /** 진짜 풀기 — 아래 시험이 가짜로 감싸기 전에 잡아 둔다. */
  const realOpenSyncRecord = mobileLib.openSyncRecord;

  beforeAll(() => {
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    server = new FakeTeamServer();
    mockKeychainStore.clear();
    fetchMock.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** 팀 키로 푼 레코드 id — 부른 순서대로(내 개인 칸은 내 키라 빠진다). */
  function openedIds(
    open: jest.SpyInstance,
    team: { dekBase64: string },
  ): string[] {
    return open.mock.calls
      .filter(([, key]) => key === team.dekBase64)
      .map(([record]) => (record as SyncRecord).id);
  }

  function noneTaken(): TakenRecordIds {
    return {
      hosts: new Set(),
      groups: new Set(),
      knownHosts: new Set(),
      awsProfiles: new Set(),
      tailnets: new Set(),
      snippets: new Set(),
      secrets: new Set(),
    };
  }

  it('고친 레코드만 다시 풀고 나머지는 앞서 푼 값을 쓴다 — 결과는 처음부터 다 푼 것과 같다', async () => {
    const team = acmeTeam();
    server.teams = [team];
    const open = jest.spyOn(mobileLib, 'openSyncRecord');
    const { state, sync, loops } = harness();

    await sync.refresh();
    // 처음엔 모바일이 담는 종류를 모두 푼다. 모르는 종류(portForwards)는 풀지 않는다.
    expect(openedIds(open, team).sort()).toEqual(
      [
        'acme-app',
        'acme-aws',
        'acme-bastion',
        'acme-group',
        'acme-known',
        'acme-secret',
        'acme-snippet',
        'acme-tailnet',
      ].sort(),
    );

    open.mockClear();
    team.records.hosts = [
      team.records.hosts[0],
      sealed(
        'acme-bastion',
        sshHost('acme-bastion', 'bastion-2'),
        team.dekBase64,
      ),
    ];
    team.revision += 1;
    expect(await watchOnce(loops[0])).toBe('changed');

    expect(openedIds(open, team)).toEqual(['acme-bastion']);
    expect(state.teamVaults[0].hosts.map(host => host.label)).toEqual([
      'app',
      'bastion-2',
    ]);
    const fresh = decodeTeamRecords(team.records, team.dekBase64, noneTaken());
    expect(state.teamVaults[0]).toMatchObject(fresh.records);
    expect(state.teamSecrets['team-acme']?.secretsByRef).toEqual(
      fresh.secretsByRef,
    );

    // 다음 고침에서는 방금 새로 푼 것도 기억에서 나온다 — 고친 것만 푼다.
    open.mockClear();
    team.records.secrets = [
      sealed(
        'acme-secret',
        {
          secretRef: 'acme-secret',
          label: 'app',
          password: 'team-pw-2',
          updatedAt: UPDATED_AT,
        },
        team.dekBase64,
      ),
    ];
    team.revision += 1;
    await watchOnce(loops[0]);
    expect(openedIds(open, team)).toEqual(['acme-secret']);
    expect(state.teamSecrets['team-acme']?.secretsByRef).toEqual({
      'acme-secret': expect.objectContaining({ password: 'team-pw-2' }),
    });
  });

  it('지운 레코드는 기억에서도 빠진다 — 같은 암호문으로 다시 와도 새로 푼다', async () => {
    const team = acmeTeam();
    server.teams = [team];
    const open = jest.spyOn(mobileLib, 'openSyncRecord');
    const { state, sync, loops } = harness();
    await sync.refresh();
    const [app, bastion] = team.records.hosts;

    open.mockClear();
    team.records.hosts = [
      app,
      { ...bastion, deleted_at: '2026-10-28T00:00:00.000Z' },
    ];
    team.revision += 1;
    await watchOnce(loops[0]);
    expect(openedIds(open, team)).toEqual([]);
    expect(state.teamVaults[0].hosts.map(host => host.id)).toEqual([
      'acme-app',
    ]);

    open.mockClear();
    team.records.hosts = [app, bastion];
    team.revision += 1;
    await watchOnce(loops[0]);
    expect(openedIds(open, team)).toEqual(['acme-bastion']);
    expect(state.teamVaults[0].hosts.map(host => host.id)).toEqual([
      'acme-app',
      'acme-bastion',
    ]);
  });

  it('볼트 세대가 바뀌면(잠금·풀림·초기화) 기억을 버리고 모두 다시 푼다', async () => {
    const team = acmeTeam();
    server.teams = [team];
    const open = jest.spyOn(mobileLib, 'openSyncRecord');
    const { state, sync, setAccess, access } = harness();
    await sync.refresh();
    const firstPull = openedIds(open, team).length;
    expect(firstPull).toBe(8);

    open.mockClear();
    const current = access();
    setAccess(current ? { ...current, generation: 2 } : null);
    await sync.refresh();

    expect(openedIds(open, team)).toHaveLength(firstPull);
    expect(state.teamVaults[0].hosts).toHaveLength(2);
  });

  it('풀 것이 많으면 나눠 풀며 사이사이 양보한다 — 앞서 푼 것은 풀지도 양보하지도 않는다', async () => {
    const team = acmeTeam();
    let clock = 0;
    const open = jest
      .spyOn(mobileLib, 'openSyncRecord')
      .mockImplementation(((record: SyncRecord, key: string) => {
        clock += 20;
        return realOpenSyncRecord(record, key);
      }) as typeof mobileLib.openSyncRecord);
    const pausedAfter: number[] = [];
    const pause = jest.fn(async () => {
      pausedAfter.push(open.mock.calls.length);
    });
    const options = { sliceMs: 50, now: () => clock, pause };

    const memo = await openTeamRecords(
      team.records,
      team.dekBase64,
      null,
      options,
    );
    // 풀기 하나에 20ms — 50ms 를 넘긴 셋째(60ms)·여섯째(120ms) 뒤에 양보한다.
    expect(pausedAfter).toEqual([3, 6]);
    expect(memo?.size).toBe(8);

    open.mockClear();
    pause.mockClear();
    const again = await openTeamRecords(
      team.records,
      team.dekBase64,
      memo,
      options,
    );
    expect(open).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
    expect([...(again ?? [])]).toEqual([...(memo ?? [])]);
  });

  it('양보한 사이 그만둘 때가 되면 멈추고 아무것도 돌려주지 않는다', async () => {
    const team = acmeTeam();
    let clock = 0;
    const open = jest
      .spyOn(mobileLib, 'openSyncRecord')
      .mockImplementation(((record: SyncRecord, key: string) => {
        clock += 20;
        return realOpenSyncRecord(record, key);
      }) as typeof mobileLib.openSyncRecord);

    const memo = await openTeamRecords(team.records, team.dekBase64, null, {
      sliceMs: 50,
      now: () => clock,
      pause: async () => undefined,
      alive: () => false,
    });

    expect(memo).toBeNull();
    expect(open).toHaveBeenCalledTimes(3);
  });

  it('처음 받기를 푸는 사이 잠기면 거기서 멈추고 담지 않는다', async () => {
    server.teams = [acmeTeam()];
    const { state, sync, setAccess } = harness();
    const open = jest
      .spyOn(mobileLib, 'openSyncRecord')
      .mockImplementation(((record: SyncRecord, key: string) => {
        // 풀기 하나에 60ms — 하나마다 양보한다. 둘째를 푸는 사이 잠긴다.
        const until = Date.now() + 60;
        while (Date.now() < until) {
          // 폰의 느린 풀기를 흉내 낸다.
        }
        if (open.mock.calls.length === 2) {
          setAccess(null);
        }
        return realOpenSyncRecord(record, key);
      }) as typeof mobileLib.openSyncRecord);

    await sync.refresh();

    expect(open).toHaveBeenCalledTimes(2);
    expect(state.teamVaults[0]?.hosts ?? []).toEqual([]);
    expect(state.teamSecrets['team-acme']?.secretsByRef ?? {}).toEqual({});
  });

  it('팀 호스트는 이름순(같으면 id 순)이고, 한 번 만든 collator 로 비교한다', async () => {
    const team = newTeam('team-sort', 'Sort');
    const labels = ['b', 'A', 'a10', 'a2', '가', 'B', 'a2'];
    team.records = {
      hosts: labels.map((label, index) =>
        sealed(
          `h-${labels.length - index}`,
          sshHost(`h-${labels.length - index}`, label),
          team.dekBase64,
        ),
      ),
    };
    server.teams = [team];
    const compare = jest.spyOn(textCompare, 'compareText');
    const { state, sync } = harness();

    await sync.refresh();

    const expected = labels
      .map((label, index) => ({ id: `h-${labels.length - index}`, label }))
      .sort(
        (left, right) =>
          left.label.localeCompare(right.label) ||
          left.id.localeCompare(right.id),
      )
      .map(host => host.id);
    expect(state.teamVaults[0].hosts.map(host => host.id)).toEqual(expected);
    expect(
      compare.mock.calls.some(
        ([left, right]) => labels.includes(left) && labels.includes(right),
      ),
    ).toBe(true);
  });
});

describe('team sync — 내 개인 칸 쓰기', () => {
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    server = new FakeTeamServer();
    mockKeychainStore.clear();
    fetchMock.mockClear();
    server.teams = [acmeTeam()];
  });

  /** 올라온 내 개인 칸 레코드를 데스크톱처럼 푼다(내 개인 DEK → shared-core 정규화). */
  function pushedPrefs(index = 0) {
    return decodeSyncRecords<unknown>(
      server.pushedPrivate[index]?.payload.hostPrefs ?? [],
      PERSONAL_DEK_BASE64,
    ).map(normalizeTeamHostPrefsRecord);
  }

  function pushedCredentials(index = 0) {
    return decodeSyncRecords<{
      id: string;
      updatedAt: string;
      credentials: unknown;
    }>(
      server.pushedPrivate[index]?.payload.hostCredentials ?? [],
      PERSONAL_DEK_BASE64,
    ).map(record => ({
      id: record.id,
      updatedAt: record.updatedAt,
      credentials: normalizeTeamHostCredentials(record.credentials),
    }));
  }

  async function settle() {
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  it('내 설정을 고치면 폰에 먼저 반영하고, 그 레코드만 내 개인 DEK 로 잠가 세대 헤더와 함께 올린다', async () => {
    const { state, sync } = harness();
    await sync.refresh();

    sync.updateHostPrefs('team-acme', 'acme-bastion', prefs => ({
      ...prefs,
      favorite: true,
    }));
    // 화면은 바로 바뀐다.
    const vault = () => state.teamVaults[0];
    expect(
      vault().hostPrefs.find(prefs => prefs.id === 'acme-bastion')?.favorite,
    ).toBe(true);

    await settle();
    expect(server.pushedPrivate).toHaveLength(1);
    expect(server.pushedPrivate[0]).toMatchObject({
      teamId: 'team-acme',
      epoch: '7',
    });
    expect(Object.keys(server.pushedPrivate[0].payload)).toEqual(['hostPrefs']);
    expect(pushedPrefs()).toEqual([
      expect.objectContaining({ id: 'acme-bastion', favorite: true }),
    ]);
    expect(vault().privateOutbox).toEqual([]);
    // 다른 호스트의 내 설정(받아 둔 것)은 그대로다.
    expect(
      vault().hostPrefs.find(prefs => prefs.id === 'acme-app'),
    ).toMatchObject({ favorite: true, agentForwarding: true });
  });

  it('못 올리면 남겨 두고, 받기가 그것을 덮지 않으며, 다음 받기 때 올린다', async () => {
    const { state, sync, loops } = harness();
    await sync.refresh();
    // 첫 감시 한 바퀴 — 아는 리비전을 맞춘다.
    await watchOnce(loops[0]);
    server.privateOffline = true;

    sync.updateHostPrefs('team-acme', 'acme-app', prefs => ({
      ...prefs,
      favorite: null,
    }));
    await settle();
    const vault = () => state.teamVaults[0];
    expect(vault().privateOutbox).toEqual([
      expect.objectContaining({ kind: 'hostPrefs', id: 'acme-app' }),
    ]);

    // 다른 기기가 내 개인 칸을 바꿔 리비전이 올랐다 — 감시가 받아도(서버에는 아직 별표가 있다) 못 올린 내 변경은
    // 그대로다.
    server.team('team-acme').privateRevision += 1;
    const privatePulls = () =>
      server.requests.filter(line => line === 'GET /teams/team-acme/me').length;
    const before = privatePulls();
    await watchOnce(loops[0]);
    expect(privatePulls()).toBe(before + 1);
    expect(
      vault().hostPrefs.find(prefs => prefs.id === 'acme-app')?.favorite,
    ).toBeNull();
    expect(vault().privateOutbox).toHaveLength(1);

    // 다시 온라인 — 개인 동기화가 끝나면 부르는 refresh 가 올린다(감시는 내 변경으로 깨지 않는다).
    server.privateOffline = false;
    await sync.refresh();
    expect(vault().privateOutbox).toEqual([]);
    expect(pushedPrefs(server.pushedPrivate.length - 1)).toEqual([
      expect.objectContaining({ id: 'acme-app', favorite: null }),
    ]);
  });

  const privatePuts = () =>
    server.requests.filter(line => line === 'PUT /teams/team-acme/me').length;

  // 오프라인에서 누른 별표가 네트워크가 돌아와도 120초 안에 안 올라갔다 — 앱을 앞으로 가져와야
  // 올라갔다. 실패한 올리기를 다시 할 예약이 없었고, 다시 붙은 감시는 서버가 그대로라 '그대로'만 받았다.
  it('오프라인에서 고친 내 설정은 감시와 같은 간격으로 다시 올리다가, 다시 닿으면 다른 부름 없이 올라간다', async () => {
    const { state, sync, loops, pendingTimers, fireTimers } = harness();
    await sync.refresh();
    await watchOnce(loops[0]);
    server.privateOffline = true;

    sync.updateHostPrefs('team-acme', 'acme-app', prefs => ({
      ...prefs,
      favorite: null,
    }));
    await settle();
    expect(privatePuts()).toBe(1);

    // 끊긴 동안은 예약 하나에 올리기 하나다. 물러서는 간격은 감시와 같다(2·5·15·30초, ±20%).
    const delays: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(pendingTimers()).toHaveLength(1);
      delays.push(pendingTimers()[0].delayMs);
      fireTimers();
      await settle();
      expect(privatePuts()).toBe(attempt + 2);
    }
    [2_000, 5_000, 15_000, 30_000, 30_000].forEach((base, index) => {
      expect(delays[index]).toBeGreaterThanOrEqual(base * 0.8);
      expect(delays[index]).toBeLessThanOrEqual(base * 1.2);
    });
    expect(state.teamVaults[0].privateOutbox).toHaveLength(1);

    // 다시 닿는다 — 다른 부름 없이 다음 예약이 올리고, 예약은 끝난다.
    server.privateOffline = false;
    fireTimers();
    await settle();
    expect(state.teamVaults[0].privateOutbox).toEqual([]);
    expect(pushedPrefs(server.pushedPrivate.length - 1)).toEqual([
      expect.objectContaining({ id: 'acme-app', favorite: null }),
    ]);
    expect(pendingTimers()).toEqual([]);
  });

  it('감시가 서버에 다시 닿으면(그대로) 예약을 기다리지 않고 바로 올린다', async () => {
    const { state, sync, loops, pendingTimers } = harness();
    await sync.refresh();
    await watchOnce(loops[0]);
    server.privateOffline = true;
    sync.updateHostPrefs('team-acme', 'acme-app', prefs => ({
      ...prefs,
      favorite: null,
    }));
    await settle();
    expect(pendingTimers()).toHaveLength(1);

    server.privateOffline = false;
    expect(await watchOnce(loops[0])).toBe('unchanged');
    await settle();

    expect(state.teamVaults[0].privateOutbox).toEqual([]);
    expect(pushedPrefs(server.pushedPrivate.length - 1)).toEqual([
      expect.objectContaining({ id: 'acme-app', favorite: null }),
    ]);
    expect(pendingTimers()).toEqual([]);

    // 맞춘 뒤로는 감시가 닿아도 다시 올리지 않는다.
    const puts = privatePuts();
    await watchOnce(loops[0]);
    await settle();
    expect(privatePuts()).toBe(puts);
  });

  it('볼트 세대 거절은 저절로 다시 하지 않는다 — 감시가 닿아도 그대로고, 다음 받기 때 올린다', async () => {
    const { state, sync, loops, pendingTimers, fireTimers } = harness();
    await sync.refresh();
    await watchOnce(loops[0]);
    // 오프라인에서 고쳐 예약이 걸렸다가, 다시 닿았더니 다른 기기가 볼트를 초기화해 세대 거절이다.
    server.privateOffline = true;
    sync.updateHostPrefs('team-acme', 'acme-app', prefs => ({
      ...prefs,
      favorite: null,
    }));
    await settle();
    expect(pendingTimers()).toHaveLength(1);
    server.privateOffline = false;
    server.rejectPrivateEpoch = true;
    fireTimers();
    await settle();
    expect(privatePuts()).toBe(2);
    expect(pendingTimers()).toEqual([]);

    expect(await watchOnce(loops[0])).toBe('unchanged');
    await settle();
    expect(privatePuts()).toBe(2);
    expect(state.teamVaults[0].privateOutbox).toHaveLength(1);

    // 볼트를 다시 열면(개인 동기화가 끝나 refresh) 올린다.
    server.rejectPrivateEpoch = false;
    await sync.refresh();
    expect(state.teamVaults[0].privateOutbox).toEqual([]);
  });

  it('뒤로 가면 예약을 지우고, 앞으로 오면 개인 동기화가 끝날 때 올린다', async () => {
    const { state, sync, loops, pendingTimers, timers, setForeground } =
      harness();
    await sync.refresh();
    await watchOnce(loops[0]);
    server.privateOffline = true;
    sync.updateHostPrefs('team-acme', 'acme-app', prefs => ({
      ...prefs,
      favorite: null,
    }));
    await settle();
    expect(pendingTimers()).toHaveLength(1);
    const pending = pendingTimers()[0];

    // 뒤로 간다 — 감시와 함께 예약도 멈춘다. 지운 예약이 늦게 불려도 올리지 않는다.
    setForeground(false);
    sync.stop();
    expect(pendingTimers()).toEqual([]);
    server.privateOffline = false;
    pending.callback();
    await settle();
    expect(privatePuts()).toBe(1);

    // 앞으로 온다 — 개인 동기화가 끝나면 부르는 refresh 가 올린다.
    setForeground(true);
    await sync.refresh();
    expect(state.teamVaults[0].privateOutbox).toEqual([]);
    expect(privatePuts()).toBe(2);
    expect(timers.filter(entry => !entry.cancelled && !entry.fired)).toEqual(
      [],
    );
  });

  it('팀에서 빠지면 그 팀의 예약을 지운다', async () => {
    const { state, sync, loops, pendingTimers } = harness();
    await sync.refresh();
    await watchOnce(loops[0]);
    server.privateOffline = true;
    sync.updateHostPrefs('team-acme', 'acme-app', prefs => ({
      ...prefs,
      favorite: null,
    }));
    await settle();
    expect(pendingTimers()).toHaveLength(1);

    server.team('team-acme').member = false;
    await watchOnce(loops[0]);
    expect(state.teamVaults).toEqual([]);
    expect(pendingTimers()).toEqual([]);
  });

  it('올리는 사이 다시 고친 것은 줄에 남았다가 다음에 올라간다 — 줄에는 레코드마다 하나다', async () => {
    const { state, sync } = harness();
    await sync.refresh();
    let release = () => {};
    server.holdPrivatePush = new Promise<void>(resolve => {
      release = resolve;
    });

    sync.updateHostPrefs('team-acme', 'acme-bastion', prefs => ({
      ...prefs,
      favorite: true,
    }));
    await settle();
    expect(server.pushedPrivate).toHaveLength(1);
    // 첫 올리기가 답을 기다리는 사이 같은 호스트를 다시 고친다.
    sync.updateHostPrefs('team-acme', 'acme-bastion', prefs => ({
      ...prefs,
      favorite: null,
    }));
    const vault = () => state.teamVaults[0];
    expect(vault().privateOutbox).toEqual([
      expect.objectContaining({ kind: 'hostPrefs', id: 'acme-bastion' }),
    ]);

    server.holdPrivatePush = null;
    release();
    await settle();
    expect(server.pushedPrivate).toHaveLength(2);
    expect(pushedPrefs(1)).toEqual([
      expect.objectContaining({ id: 'acme-bastion', favorite: null }),
    ]);
    expect(vault().privateOutbox).toEqual([]);
  });

  it('못 올린 내 자격 증명도 받기가 덮지 않는다', async () => {
    server.team('team-acme').private.hostCredentials = [
      sealed(
        'acme-bastion',
        {
          id: 'acme-bastion',
          updatedAt: UPDATED_AT,
          credentials: { username: 'me', password: 'old-pw' },
        },
        PERSONAL_DEK_BASE64,
        UPDATED_AT,
      ),
    ];
    const { state, sync, loops } = harness();
    await sync.refresh();
    await watchOnce(loops[0]);
    server.privateOffline = true;

    await sync.updateHostCredentials('team-acme', 'acme-bastion', current => ({
      ...current,
      password: 'new-pw',
    }));
    await settle();
    // 다른 기기가 내 개인 칸을 바꿔 감시가 다시 받아도(서버에는 아직 옛 비밀번호다) 못 올린 것은 그대로다.
    server.team('team-acme').privateRevision += 1;
    await watchOnce(loops[0]);
    const mine = () =>
      state.teamSecrets['team-acme'].hostCredentials['acme-bastion'];
    expect(mine()).toEqual({ username: 'me', password: 'new-pw' });

    server.privateOffline = false;
    await sync.refresh();
    expect(pushedCredentials(server.pushedPrivate.length - 1)).toEqual([
      expect.objectContaining({
        id: 'acme-bastion',
        credentials: { username: 'me', password: 'new-pw' },
      }),
    ]);
    expect(mine()).toEqual({ username: 'me', password: 'new-pw' });
  });

  it('내 자격 증명은 키체인에 두고 {id·updatedAt·credentials} 로 올린다 — 시각은 마지막으로 받은 것보다 뒤다', async () => {
    const future = '2099-01-01T00:00:00.000Z';
    server.team('team-acme').private.hostCredentials = [
      sealed(
        'acme-bastion',
        {
          id: 'acme-bastion',
          updatedAt: future,
          credentials: { username: 'me', password: 'my-pw' },
        },
        PERSONAL_DEK_BASE64,
        future,
      ),
    ];
    const { state, sync } = harness();
    await sync.refresh();
    expect(state.teamVaults[0].credentialsUpdatedAt).toEqual({
      'acme-bastion': future,
    });

    await sync.updateHostCredentials('team-acme', 'acme-bastion', current => ({
      ...current,
      password: 'new-pw',
    }));
    await settle();

    expect(
      state.teamSecrets['team-acme'].hostCredentials['acme-bastion'],
    ).toEqual({ username: 'me', password: 'new-pw' });
    expect(
      (storedTeamSecrets()['team-acme'] as { hostCredentials: unknown })
        .hostCredentials,
    ).toEqual({ 'acme-bastion': { username: 'me', password: 'new-pw' } });
    const [pushed] = pushedCredentials();
    expect(pushed).toEqual({
      id: 'acme-bastion',
      updatedAt: expect.any(String),
      credentials: { username: 'me', password: 'new-pw' },
    });
    expect(Date.parse(pushed.updatedAt)).toBeGreaterThan(Date.parse(future));
    expect(server.pushedPrivate[0].payload.hostCredentials[0].updated_at).toBe(
      pushed.updatedAt,
    );
  });

  // 시계 빠른 내 다른 기기(데스크톱)가 지운 내 칸은 폰에 남지 않는다. 예전에는 그것을 폰에서 다시 두면 '지금'으로 올라가
  // 서버가 옛것으로 보고 받지 않았고, 다음 받기에서 폰에서도 사라졌다.
  describe('시계 빠른 내 다른 기기가 지운 것을 폰에서 다시 둘 때', () => {
    const DELETED_AT = '2099-01-01T00:00:00.000Z';
    const AFTER = '2099-01-01T00:00:00.001Z';
    const tombstone = (id: string): SyncRecord => ({
      id,
      encrypted_payload: '',
      updated_at: DELETED_AT,
      deleted_at: DELETED_AT,
    });
    const serverRow = (kind: 'hostPrefs' | 'hostCredentials', id: string) =>
      server.team('team-acme').private[kind]?.find(record => record.id === id);

    it('내 자격 증명은 그 지움보다 뒤로 올라가, 다음 받기 뒤에도 서버와 폰에 남는다', async () => {
      server.team('team-acme').private.hostCredentials = [
        tombstone('acme-bastion'),
      ];
      const { state, sync, loops } = harness();
      await sync.refresh();
      await watchOnce(loops[0]);
      expect(state.teamVaults[0].privateDeletedAt).toEqual({
        'hostCredentials:acme-bastion': DELETED_AT,
      });

      await sync.updateHostCredentials(
        'team-acme',
        'acme-bastion',
        current => ({
          ...current,
          username: 'me',
          password: 'set-on-phone',
        }),
      );
      await settle();

      expect(pushedCredentials()).toEqual([
        {
          id: 'acme-bastion',
          updatedAt: AFTER,
          credentials: { username: 'me', password: 'set-on-phone' },
        },
      ]);
      expect(serverRow('hostCredentials', 'acme-bastion')).toMatchObject({
        updated_at: AFTER,
      });
      expect(
        serverRow('hostCredentials', 'acme-bastion')?.deleted_at,
      ).toBeFalsy();
      // 내 다른 기기가 무엇이든 바꿔 다시 받아도 폰에 남는다. 받은 지움도 서버를 따라 비워진다.
      server.team('team-acme').privateRevision += 1;
      await watchOnce(loops[0]);
      await settle();
      expect(
        state.teamSecrets['team-acme'].hostCredentials['acme-bastion'],
      ).toEqual({ username: 'me', password: 'set-on-phone' });
      expect(state.teamVaults[0].privateDeletedAt).toEqual({});
    });

    it('내 설정(별표)도 그 지움보다 뒤로 올라간다', async () => {
      const team = server.team('team-acme');
      team.private.hostPrefs = [
        ...(team.private.hostPrefs ?? []).filter(
          record => record.id !== 'acme-bastion',
        ),
        tombstone('acme-bastion'),
      ];
      const { sync, loops } = harness();
      await sync.refresh();
      await watchOnce(loops[0]);

      sync.updateHostPrefs('team-acme', 'acme-bastion', prefs => ({
        ...prefs,
        favorite: true,
      }));
      await settle();

      expect(pushedPrefs()).toEqual([
        expect.objectContaining({
          id: 'acme-bastion',
          favorite: true,
          updatedAt: AFTER,
        }),
      ]);
      expect(serverRow('hostPrefs', 'acme-bastion')).toMatchObject({
        updated_at: AFTER,
      });
      expect(serverRow('hostPrefs', 'acme-bastion')?.deleted_at).toBeFalsy();
    });

    it('받은 지움은 팀 칸에 남아, 다시 켠 뒤 받기 전에 다시 둬도 그 뒤로 적는다', async () => {
      server.team('team-acme').private.hostCredentials = [
        tombstone('acme-bastion'),
      ];
      const before = harness();
      await before.sync.refresh();
      expect(before.state.teamVaults[0].privateDeletedAt).toEqual({
        'hostCredentials:acme-bastion': DELETED_AT,
      });

      // 다시 켬 — 앱 저장소에서 읽은 팀 칸만 있고, 팀은 아직 열지도 받지도 않았다.
      const { state, sync } = harness();
      state.teamVaults = JSON.parse(JSON.stringify(before.state.teamVaults));
      await sync.updateHostCredentials(
        'team-acme',
        'acme-bastion',
        current => ({
          ...current,
          username: 'me',
          password: 'after-restart',
        }),
      );
      expect(state.teamVaults[0].privateOutbox).toEqual([
        { kind: 'hostCredentials', id: 'acme-bastion', updatedAt: AFTER },
      ]);

      await sync.refresh();
      await settle();
      expect(serverRow('hostCredentials', 'acme-bastion')).toMatchObject({
        updated_at: AFTER,
      });
      expect(
        serverRow('hostCredentials', 'acme-bastion')?.deleted_at,
      ).toBeFalsy();
    });
  });

  it('올리다 팀에서 빠졌으면(404) 그 팀을 지운다', async () => {
    const { state, sync } = harness();
    await sync.refresh();
    server.team('team-acme').member = false;

    sync.updateHostPrefs('team-acme', 'acme-app', prefs => ({
      ...prefs,
      favorite: null,
    }));
    await settle();
    expect(state.teamVaults).toEqual([]);
    expect(state.teamSecrets).toEqual({});
  });

  it('받기 전(팀을 아직 안 열었을 때)의 변경은 남았다가 팀을 열 때 올라간다', async () => {
    const { state, sync } = harness();
    await sync.refresh();
    sync.resetRuntime();

    sync.updateHostPrefs('team-acme', 'acme-app', prefs => ({
      ...prefs,
      favorite: null,
    }));
    await settle();
    expect(server.pushedPrivate).toHaveLength(0);
    expect(state.teamVaults[0].privateOutbox).toHaveLength(1);

    await sync.refresh();
    expect(server.pushedPrivate).toHaveLength(1);
    expect(state.teamVaults[0].privateOutbox).toEqual([]);
  });
});

// ── 이 기기의 팀 AWS 키(작업 8-4b) ──────────────────────────────────────────────
// 팀 정적 프로필의 키는 기기마다 넣는다(데스크톱과 같다). 키체인의 팀 비밀값 칸에만 두고 어디로도 올리지 않는다.

describe('team sync — 이 기기의 팀 AWS 키', () => {
  const originalFetch = globalThis.fetch;
  const MINE = { accessKeyId: 'AKIAMINE', secretAccessKey: 'mine-secret' };
  const DEV = { accessKeyId: 'AKIADEV', secretAccessKey: 'dev-secret' };

  beforeAll(() => {
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    server = new FakeTeamServer();
    mockKeychainStore.clear();
    fetchMock.mockClear();
    server.teams = [acmeTeam()];
  });

  it('키는 키체인의 팀 칸에만 두고 서버에는 아무것도 보내지 않는다', async () => {
    const { state, sync } = harness();
    await sync.refresh();
    const before = server.requests.length;

    await sync.setAwsKey('team-acme', 'acme-aws', MINE);

    expect(state.teamSecrets['team-acme'].awsKeys).toEqual({
      'acme-aws': MINE,
    });
    expect(
      (storedTeamSecrets()['team-acme'] as { awsKeys: unknown }).awsKeys,
    ).toEqual({ 'acme-aws': MINE });
    // 팀 레코드에는 여전히 키가 없고, 내 개인 칸 올릴 줄에도 안 들어간다.
    expect(state.teamVaults[0].awsProfiles[0]).toMatchObject({
      accessKeyId: '',
      secretAccessKey: '',
    });
    expect(state.teamVaults[0].privateOutbox ?? []).toEqual([]);
    expect(server.requests.slice(before)).toEqual([]);
  });

  it('팀이 정적 프로필을 지우면 그 키도 지우고, 남은 프로필의 키는 둔다', async () => {
    const team = server.team('team-acme');
    team.records.awsProfiles = [
      ...(team.records.awsProfiles ?? []),
      sealed(
        'acme-aws-dev',
        {
          id: 'acme-aws-dev',
          name: 'acme-dev',
          kind: 'static',
          region: 'us-east-1',
          accessKeyId: '',
          secretAccessKey: '',
          updatedAt: UPDATED_AT,
        },
        team.dekBase64,
      ),
    ];
    const { state, sync, loops } = harness();
    await sync.refresh();
    await watchOnce(loops[0]);
    await sync.setAwsKey('team-acme', 'acme-aws', MINE);
    await sync.setAwsKey('team-acme', 'acme-aws-dev', DEV);

    team.records.awsProfiles = (team.records.awsProfiles ?? []).filter(
      record => record.id !== 'acme-aws',
    );
    team.revision += 1;
    await watchOnce(loops[0]);

    expect(state.teamVaults[0].awsProfiles.map(profile => profile.id)).toEqual([
      'acme-aws-dev',
    ]);
    expect(state.teamSecrets['team-acme'].awsKeys).toEqual({
      'acme-aws-dev': DEV,
    });
    expect(
      (storedTeamSecrets()['team-acme'] as { awsKeys: unknown }).awsKeys,
    ).toEqual({ 'acme-aws-dev': DEV });
  });

  it('팀에서 빠지면 그 팀의 키도 지운다', async () => {
    const { state, sync } = harness();
    await sync.refresh();
    await sync.setAwsKey('team-acme', 'acme-aws', MINE);

    server.team('team-acme').member = false;
    await sync.refresh();

    expect(state.teamSecrets).toEqual({});
    expect(storedTeamSecrets()).toEqual({});
    // 창이 열려 있던 사이 빠졌어도 없는 팀에는 키를 두지 않는다.
    await sync.setAwsKey('team-acme', 'acme-aws', MINE);
    expect(state.teamSecrets).toEqual({});
  });

  it('다시 켤 때 키체인의 키를 그대로 되살린다', async () => {
    const { state, sync } = harness();
    await sync.refresh();
    await sync.setAwsKey('team-acme', 'acme-aws', MINE);

    // 앱을 다시 켠 것처럼 — 팀 칸은 앱 저장소에서, 비밀값은 키체인에서 온다.
    state.teamSecrets = {};
    await sync.restoreSecrets();
    expect(state.teamSecrets['team-acme'].awsKeys).toEqual({
      'acme-aws': MINE,
    });
  });
});

// ── 팀 기록 올리기(작업 8-5) ──────────────────────────────────────────────────
// 폰의 접속 줄을 그 팀 키로 잠가 올린다. 데스크톱은 같은 키로 푼다(shared-core openTeamEventBody).

describe('team sync — 팀 기록 올리기', () => {
  const originalFetch = globalThis.fetch;
  const EVENT_ID = '3f0c8a52-6a1e-4c7b-9d0e-2b6a1f9c4e7d';
  const body = {
    v: 1,
    phase: 'start' as const,
    client: 'mobile' as const,
    record: {
      id: 'session:one',
      level: 'info' as const,
      category: 'session' as const,
      kind: 'session-lifecycle' as const,
      message: 'SSH 세션',
      messageKey: 'core.sessionLog',
      messageParams: { kind: 'SSH' },
      metadata: { hostId: 'acme-app', status: 'connected' },
      createdAt: UPDATED_AT,
      updatedAt: UPDATED_AT,
    },
  };
  const draft = { id: EVENT_ID, createdAt: UPDATED_AT, body };

  beforeAll(() => {
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    server = new FakeTeamServer();
    mockKeychainStore.clear();
    fetchMock.mockClear();
    server.teams = [acmeTeam()];
  });

  it('그 팀 키로 잠가 올리고, 데스크톱이 같은 키로 풀면 같은 줄이다', async () => {
    const { sync } = harness();
    await sync.refresh();

    await expect(sync.sendTeamEvents('team-acme', [draft])).resolves.toBe(
      'sent',
    );
    // 답을 못 받아 다시 보내도 서버에는 한 줄이다.
    await expect(sync.sendTeamEvents('team-acme', [draft])).resolves.toBe(
      'sent',
    );

    const events = server.events.get('team-acme') ?? [];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: EVENT_ID, createdAt: UPDATED_AT });
    expect(events[0]?.payload).not.toContain('SSH');
    const team = server.team('team-acme');
    expect(
      openTeamEventBody(
        toByteArray(team.dekBase64),
        team.id,
        EVENT_ID,
        events[0]!.payload,
      ),
    ).toEqual(body);
  });

  it('팀을 아직 열지 않았거나 잠겼으면 not-open 이고 아무것도 보내지 않는다', async () => {
    const { sync, setAccess } = harness();
    await expect(sync.sendTeamEvents('team-acme', [draft])).resolves.toBe(
      'not-open',
    );

    await sync.refresh();
    setAccess(null);
    await expect(sync.sendTeamEvents('team-acme', [draft])).resolves.toBe(
      'not-open',
    );
    expect(server.events.size).toBe(0);
  });

  it('팀에서 빠졌으면(404) gone 이고, 그 팀을 지우기 직전 그 팀 호스트를 알린다', async () => {
    const onTeamForgotten = jest.fn();
    const { state, sync } = harness({ onTeamForgotten });
    await sync.refresh();
    server.team('team-acme').member = false;

    await expect(sync.sendTeamEvents('team-acme', [draft])).resolves.toBe(
      'gone',
    );

    expect(state.teamVaults).toEqual([]);
    expect(onTeamForgotten).toHaveBeenCalledTimes(1);
    expect(onTeamForgotten).toHaveBeenCalledWith(
      'team-acme',
      new Set(['acme-app', 'acme-bastion']),
    );
  });

  it('서버가 받을 수 없다고 하면(400) rejected, 팀 기록을 모르는 서버면 unsupported, 오프라인이면 던진다', async () => {
    const { sync } = harness();
    await sync.refresh();

    server.rejectEvents = true;
    await expect(sync.sendTeamEvents('team-acme', [draft])).resolves.toBe(
      'rejected',
    );
    server.rejectEvents = false;

    server.eventsOffline = true;
    await expect(sync.sendTeamEvents('team-acme', [draft])).rejects.toThrow(
      'Network request failed',
    );
    server.eventsOffline = false;

    const old = harness();
    server.historyEnabled = false;
    await old.sync.refresh();
    await expect(old.sync.sendTeamEvents('team-acme', [draft])).resolves.toBe(
      'unsupported',
    );
    expect(server.events.size).toBe(0);
  });

  // 서버 앞 프록시의 본문 한도(nginx 기본 1MB)를 넘으면 프록시가 code 없는 HTML 413 을 준다. 예전에는 그것을 '잠깐의
  // 실패'로 던져 팀 기록이 같은 묶음을 끝없이 다시 보냈다 — too-large 로 알려 묶음을 줄이게 한다.
  it('본문이 앞단 한도를 넘으면(code 없는 413) too-large 이고, 줄인 묶음은 간다', async () => {
    const { sync } = harness();
    await sync.refresh();

    server.eventsBodyLimit = 1024;
    const long = {
      ...draft,
      body: {
        ...body,
        record: { ...body.record, message: 'x'.repeat(4000) },
      },
    };
    await expect(sync.sendTeamEvents('team-acme', [long])).resolves.toBe(
      'too-large',
    );
    expect(server.events.size).toBe(0);
    await expect(sync.sendTeamEvents('team-acme', [draft])).resolves.toBe(
      'sent',
    );
    expect(server.events.get('team-acme')).toHaveLength(1);
  });

  it('팀 목록에서 사라져도, 모두 지워도(볼트 초기화) 그 팀 호스트를 알린다', async () => {
    const onTeamForgotten = jest.fn();
    const { sync } = harness({ onTeamForgotten });
    server.teams = [acmeTeam(), newTeam('team-empty', 'Empty')];
    await sync.refresh();

    server.team('team-acme').member = false;
    await sync.refresh();
    expect(onTeamForgotten).toHaveBeenCalledWith(
      'team-acme',
      new Set(['acme-app', 'acme-bastion']),
    );

    server.team('team-acme').member = true;
    await sync.refresh();
    onTeamForgotten.mockClear();
    await sync.purge();
    // 호스트가 없는 팀은 닫을 것이 없다.
    expect(onTeamForgotten.mock.calls).toEqual([
      ['team-acme', new Set(['acme-app', 'acme-bastion'])],
    ]);
  });
});

describe('team sync — 스토어 배관', () => {
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    resetMobileStoreRuntimeForTests();
  });

  beforeEach(() => {
    server = new FakeTeamServer();
    mockKeychainStore.clear();
    fetchMock.mockClear();
  });

  it('개인 당기기가 끝나면 팀을 받고, 개인 올리기에는 팀 것이 섞이지 않는다', async () => {
    server.teams = [acmeTeam()];
    bootUnlocked();

    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(
      () => useMobileAppStore.getState().teamVaults[0]?.hosts.length === 2,
    );
    expect(useMobileAppStore.getState().teamVaults[0]?.hosts).toHaveLength(2);

    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        label: 'mine',
        hostname: 'mine.example.com',
        port: 22,
        username: 'me',
        authType: 'password',
        groupName: null,
        credentials: { password: 'mine-pw' },
      });
    });
    await settleUntil(() => server.pushedPersonal.length > 0);

    const pushed = server.pushedPersonal.flatMap(payload => [
      ...payload.hosts.map(record => record.id),
      ...payload.secrets.map(record => record.id),
      ...payload.knownHosts.map(record => record.id),
    ]);
    expect(pushed.length).toBeGreaterThan(0);
    expect(pushed.some(id => id.startsWith('acme-'))).toBe(false);
  });

  it('팀 호스트 별표는 내 개인 칸으로 지금 볼트 세대와 함께 올라가고, 개인 올리기에는 섞이지 않는다', async () => {
    server.teams = [acmeTeam()];
    bootUnlocked();
    act(() => {
      useMobileAppStore.setState(state => ({
        vault: { ...state.vault, epoch: 3 },
      }));
    });
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(
      () => useMobileAppStore.getState().teamVaults[0]?.hosts.length === 2,
    );

    await act(async () => {
      await useMobileAppStore.getState().toggleHostFavorite('acme-bastion');
    });
    await settleUntil(() => server.pushedPrivate.length > 0);
    expect(server.pushedPrivate).toEqual([
      expect.objectContaining({ teamId: 'team-acme', epoch: '3' }),
    ]);
    expect(
      server.pushedPersonal.flatMap(payload =>
        payload.hosts.map(record => record.id),
      ),
    ).not.toContain('acme-bastion');
  });

  // 앱 상태는 한 키에 한 값으로 쓴다. 팀 칸까지 넣으면 큰 팀에서 2MB 를 넘어 안드로이드가 다시 켤 때 못 읽었다.
  // 팀 칸은 팀마다 따로 남긴다(store/team-vault-storage.ts).
  it('팀 칸은 앱 상태 값에 넣지 않고 팀마다 따로 남긴다 — 비밀값은 어디에도 남기지 않는다', async () => {
    server.teams = [acmeTeam()];
    bootUnlocked();
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(
      () => useMobileAppStore.getState().teamVaults[0]?.state === 'ready',
    );
    await settleUntil(() => storedNow().has(TEAM_VAULTS_INDEX_KEY));

    const persisted = useMobileAppStore.persist
      .getOptions()
      .partialize?.(useMobileAppStore.getState()) as Record<string, unknown>;
    expect(persisted).not.toHaveProperty('teamVaults');
    expect(persisted).not.toHaveProperty('teamSecrets');

    const stored = storedNow();
    const reread = await createTeamVaultStore({
      getItem: async key => stored.get(key) ?? null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    }).load();
    expect(reread).toEqual(useMobileAppStore.getState().teamVaults);
    const teamValues = [...stored]
      .filter(([key]) => key.startsWith('dolgate-mobile-team-vault'))
      .map(([, value]) => value)
      .join('\n');
    expect(teamValues).toContain('acme-bastion');
    expect(teamValues).not.toContain('team-pw');
    expect(teamValues).not.toContain('my-pw');
  });

  it('로그아웃하면 팀 것도 지운다', async () => {
    server.teams = [acmeTeam()];
    bootUnlocked();
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(() => mockKeychainStore.has(TEAM_SECRETS_SERVICE));

    await act(async () => {
      await useMobileAppStore.getState().logout();
    });

    expect(useMobileAppStore.getState().teamVaults).toEqual([]);
    expect(useMobileAppStore.getState().teamSecrets).toEqual({});
    expect(mockKeychainStore.has(TEAM_SECRETS_SERVICE)).toBe(false);
  });

  // 서버 주소를 바꾸면 옛 서버에서는 로그아웃한 것과 같다. 예전에는 서버 기다리기가 남겨 둔 팀 것을 그대로
  // 두어, 다른 계정으로 다시 로그인한 홈에 앞 계정의 팀 호스트가 보이고 앞 계정의 팀 비밀값이 앱에 남았다.
  it('서버 기다리기(로그인 화면)에서 서버 주소를 바꾸면 남겨 둔 팀 것도 지운다 — 팀 칸·팀 비밀값·키체인·팀마다 나눠 둔 칸', async () => {
    server.teams = [acmeTeam()];
    bootUnlocked();
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(
      () =>
        mockKeychainStore.has(TEAM_SECRETS_SERVICE) &&
        storedNow().has(TEAM_VAULTS_INDEX_KEY),
    );
    expect(useMobileAppStore.getState().teamVaults).toHaveLength(1);
    expect(Object.keys(useMobileAppStore.getState().teamSecrets)).toEqual([
      'team-acme',
    ]);
    expect(mockKeychainStore.has(TEAM_SECRETS_SERVICE)).toBe(true);
    expect(storedNow().has(TEAM_VAULTS_INDEX_KEY)).toBe(true);
    act(() => {
      useMobileAppStore.setState({
        teamAwsKeyRejections: { 'acme-aws': true },
      });
      enterServerWaitShape();
    });

    await act(async () => {
      await useMobileAppStore
        .getState()
        .updateSettings({ serverUrl: 'https://other.example.com' });
    });

    const state = useMobileAppStore.getState();
    expect(state.settings.serverUrl).toBe('https://other.example.com');
    expect(state.auth.status).toBe('unauthenticated');
    expect(state.teamVaults).toEqual([]);
    expect(state.teamSecrets).toEqual({});
    expect(state.teamAwsKeyRejections).toEqual({});
    expect(mockKeychainStore.has(TEAM_SECRETS_SERVICE)).toBe(false);
    const teamVaultKeys = () =>
      [...storedNow().keys()].filter(key =>
        key.startsWith('dolgate-mobile-team-vault:'),
      );
    await settleUntil(() => teamVaultKeys().length === 0);
    expect(teamVaultKeys()).toEqual([]);
    const stored = storedNow();
    const reread = await createTeamVaultStore({
      getItem: async key => stored.get(key) ?? null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    }).load();
    expect(reread).toEqual([]);
  });

  it('볼트를 초기화하면 팀 것도 지운다', async () => {
    server.teams = [acmeTeam()];
    bootUnlocked();
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(() => mockKeychainStore.has(TEAM_SECRETS_SERVICE));

    await act(async () => {
      await useMobileAppStore.getState().resetVault();
    });

    expect(useMobileAppStore.getState().vault.status).toBe('setup-required');
    expect(useMobileAppStore.getState().teamVaults).toEqual([]);
    expect(useMobileAppStore.getState().teamSecrets).toEqual({});
    expect(mockKeychainStore.has(TEAM_SECRETS_SERVICE)).toBe(false);
  });

  it('세션이 만료되면 팀 것도 지운다', async () => {
    server.teams = [acmeTeam()];
    bootUnlocked();
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(() => mockKeychainStore.has(TEAM_SECRETS_SERVICE));

    server.personalExpired = true;
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(() => !mockKeychainStore.has(TEAM_SECRETS_SERVICE));

    expect(useMobileAppStore.getState().auth.status).not.toBe('authenticated');
    expect(useMobileAppStore.getState().teamVaults).toEqual([]);
    expect(useMobileAppStore.getState().teamSecrets).toEqual({});
    expect(mockKeychainStore.has(TEAM_SECRETS_SERVICE)).toBe(false);
  });

  it('다시 켤 때 남겨 둔 팀 칸에 키체인의 팀 비밀값을 채운다', async () => {
    server.teams = [acmeTeam()];
    bootUnlocked();
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(() => mockKeychainStore.has(TEAM_SECRETS_SERVICE));
    const persistedVaults = useMobileAppStore.getState().teamVaults;

    // 앱을 다시 켠다 — 앱 저장소의 팀 칸은 남고, 비밀값은 키체인에만 있다.
    bootUnlocked();
    useMobileAppStore.setState({
      teamVaults: persistedVaults,
      secureStateReady: false,
    });
    await act(async () => {
      useMobileAppStore.getState().ensureSecureStateRestored();
    });
    await settleUntil(() =>
      Boolean(useMobileAppStore.getState().teamSecrets['team-acme']),
    );

    expect(
      useMobileAppStore.getState().teamSecrets['team-acme']?.secretsByRef[
        'acme-secret'
      ]?.password,
    ).toBe('team-pw');
  });

  it('앱이 뒤로 가면 팀 감시를 멈춘다', async () => {
    server.teams = [acmeTeam()];
    server.holdWatch = true;
    // RN 시험 환경의 AppState 는 흉내라 앞에 있다고 하지 않는다 — 이 시험만 앞에 있게 한다.
    const appState = AppState as unknown as { currentState: unknown };
    const currentState = appState.currentState;
    appState.currentState = 'active';
    const appStateSpy = jest.spyOn(AppState, 'addEventListener');
    try {
      bootUnlocked();
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      const teamWatch = '/teams/team-acme/sync/watch';
      await settleUntil(() =>
        server.heldWatches.some(held => held.path === teamWatch),
      );
      expect(server.heldWatches.some(held => held.path === teamWatch)).toBe(
        true,
      );

      const onAppStateChange = appStateSpy.mock.calls.find(
        ([event]) => event === 'change',
      )?.[1] as ((state: string) => void) | undefined;
      expect(onAppStateChange).toBeDefined();
      await act(async () => {
        onAppStateChange?.('background');
      });
      await settleUntil(() =>
        server.heldWatches
          .filter(held => held.path === teamWatch)
          .every(held => held.aborted),
      );

      expect(
        server.heldWatches
          .filter(held => held.path === teamWatch)
          .every(held => held.aborted),
      ).toBe(true);
    } finally {
      appState.currentState = currentState;
      appStateSpy.mockRestore();
      resetMobileStoreRuntimeForTests();
    }
  });

  // ── 합친 감시 ──
  /**
   * RN 시험 환경의 AppState 는 흉내라 앞에 있다고 하지 않는다 — 이 시험 동안만 앞에 있게 하고, 앞뒤 바꾸기를 넘겨준다.
   * 끝나면 스토어가 돌리던 것(감시 루프)을 내려놓는다.
   */
  async function inForeground(
    body: (
      moveTo: (next: 'active' | 'background') => Promise<void>,
    ) => Promise<void>,
  ): Promise<void> {
    const appState = AppState as unknown as { currentState: unknown };
    const currentState = appState.currentState;
    appState.currentState = 'active';
    const appStateSpy = jest.spyOn(AppState, 'addEventListener');
    try {
      await body(async next => {
        const listener = appStateSpy.mock.calls.find(
          ([event]) => event === 'change',
        )?.[1] as ((state: string) => void) | undefined;
        expect(listener).toBeDefined();
        appState.currentState = next;
        await act(async () => {
          listener?.(next);
        });
      });
    } finally {
      appState.currentState = currentState;
      appStateSpy.mockRestore();
      resetMobileStoreRuntimeForTests();
    }
  }

  const teamWatchRequests = () =>
    server.requests.filter(line =>
      /^GET \/teams\/[^/]+\/sync\/watch$/.test(line),
    );
  const watchAllRequests = () =>
    server.requests.filter(line => line === 'POST /sync/watch/all').length;
  /** 합친 감시 하나가 서버에서 기다리고, 그 팀 값이 이것이다. */
  const heldWith = (teams: Record<string, string>) =>
    server.heldWatchAll.length === 1 &&
    JSON.stringify(server.heldWatchAll[0].known.teams) ===
      JSON.stringify(teams);

  it('서버가 합친 감시를 알면 개인과 팀을 한 요청으로 기다린다 — 팀마다 감시는 없고, 바뀐 쪽만 받으며, 뒤로 가면 끊는다', async () => {
    const acme = acmeTeam();
    server.teams = [acme];
    server.watchAllEnabled = true;
    server.holdWatch = true;
    await inForeground(async moveTo => {
      bootUnlocked();
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      await settleUntil(() => heldWith({ 'team-acme': teamWatchEtag(acme) }));
      expect(heldWith({ 'team-acme': teamWatchEtag(acme) })).toBe(true);
      expect(server.heldWatchAll[0].known.personal).toBe('"1"');
      expect(server.requests).not.toContain('GET /sync/watch');
      expect(teamWatchRequests()).toEqual([]);

      // 팀이 바뀌면 그 팀만 받는다 — 개인은 당기지 않는다.
      server.requests = [];
      acme.records.snippets = [
        sealed(
          'acme-snippet-2',
          {
            id: 'acme-snippet-2',
            label: 'uptime',
            command: 'uptime',
            createdAt: UPDATED_AT,
            updatedAt: UPDATED_AT,
          },
          acme.dekBase64,
        ),
      ];
      acme.revision += 1;
      server.wakeWatchAll();
      await settleUntil(() => heldWith({ 'team-acme': teamWatchEtag(acme) }));
      expect(
        useMobileAppStore
          .getState()
          .teamVaults[0]?.snippets.map(snippet => snippet.id),
      ).toEqual(['acme-snippet-2']);
      expect(server.requests).toEqual([
        'GET /teams/team-acme/sync',
        'POST /sync/watch/all',
      ]);

      // 개인이 바뀌면 개인 동기화를 한다 — 팀 레코드는 받지 않는다.
      server.requests = [];
      server.personalEtag = '"2"';
      server.wakeWatchAll();
      await settleUntil(
        () =>
          server.requests.includes('GET /sync') &&
          server.heldWatchAll[0]?.known.personal === '"2"',
      );
      expect(server.heldWatchAll[0]?.known.personal).toBe('"2"');
      expect(server.requests).not.toContain('GET /teams/team-acme/sync');
      expect(teamWatchRequests()).toEqual([]);

      await moveTo('background');
      await settleUntil(() => server.heldWatchAll.length === 0);
      expect(server.heldWatchAll).toEqual([]);
    });
  });

  it('기다리는 사이 새 팀이 열리면 그 대기를 끊고 새 팀까지 함께 기다린다 — 빠진 팀은 다음 대기에서 뺀다', async () => {
    server.watchAllEnabled = true;
    server.holdWatch = true;
    await inForeground(async () => {
      bootUnlocked();
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      await settleUntil(
        () => heldWith({}) && server.requests.includes('GET /teams'),
      );
      expect(heldWith({})).toBe(true);

      // 당겨서 새로 고침 — 그사이 들어간 팀이 열린다.
      const acme = acmeTeam();
      server.teams = [acme];
      const abortsBefore = server.watchAllAborts;
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      await settleUntil(() => heldWith({ 'team-acme': teamWatchEtag(acme) }));
      expect(heldWith({ 'team-acme': teamWatchEtag(acme) })).toBe(true);
      expect(server.watchAllAborts).toBe(abortsBefore + 1);
      expect(useMobileAppStore.getState().teamVaults[0]?.hosts).toHaveLength(2);

      // 팀에서 빠지면(서버는 개인 리비전도 올린다) 그 팀을 지우고, 다음 대기는 그 팀 없이 기다린다 — 끊지 않는다.
      // 답을 담는 중의 바뀜이라 감시 루프를 다시 시작하지 않는다: 다음 대기 하나만 나간다.
      server.requests = [];
      acme.member = false;
      server.personalEtag = '"2"';
      server.wakeWatchAll();
      await settleUntil(
        () => heldWith({}) && server.heldWatchAll[0]?.known.personal === '"2"',
      );
      expect(heldWith({})).toBe(true);
      expect(useMobileAppStore.getState().teamVaults).toEqual([]);
      expect(server.watchAllAborts).toBe(abortsBefore + 1);
      expect(watchAllRequests()).toBe(1);
      expect(teamWatchRequests()).toEqual([]);
    });
  });

  it('옛 서버(합친 감시 모름)면 개인 감시와 팀마다 감시를 그대로 쓴다', async () => {
    server.teams = [acmeTeam()];
    server.watchEnabled = true;
    server.holdWatch = true;
    await inForeground(async () => {
      bootUnlocked();
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      const held = (path: string) =>
        server.heldWatches.some(item => item.path === path && !item.aborted);
      await settleUntil(
        () => held('/sync/watch') && held('/teams/team-acme/sync/watch'),
      );
      expect(held('/sync/watch')).toBe(true);
      expect(held('/teams/team-acme/sync/watch')).toBe(true);
      expect(watchAllRequests()).toBe(0);
    });
  });

  it('안다고 한 서버가 합친 감시를 거절하면(앞단이 막음) 개인 감시와 팀마다 감시로 물러서고, 다음 당기기에도 다시 쓰지 않는다', async () => {
    server.teams = [acmeTeam()];
    server.watchAllEnabled = true;
    server.blockWatchAll = true;
    server.holdWatch = true;
    await inForeground(async () => {
      bootUnlocked();
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      const teamWatch = '/teams/team-acme/sync/watch';
      const held = (path: string) =>
        server.heldWatches.filter(item => item.path === path && !item.aborted)
          .length;
      await settleUntil(
        () => held('/sync/watch') === 1 && held(teamWatch) === 1,
      );
      expect(held('/sync/watch')).toBe(1);
      expect(held(teamWatch)).toBe(1);
      expect(watchAllRequests()).toBe(1);

      // 당기기가 /api/info(합친 감시를 안다고 함)를 다시 읽어도 다시 켜지 않는다 — 팀 감시도 그대로 둔다.
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      await settleUntil(() => false);
      expect(watchAllRequests()).toBe(1);
      expect(held(teamWatch)).toBe(1);
      expect(
        server.heldWatches.filter(item => item.path === teamWatch),
      ).toEqual([{ path: teamWatch, aborted: false }]);
    });
  });

  it('서버가 옛 버전으로 내려가면(합친 감시를 모름) 다음 당기기에서 팀마다 감시로 돌아간다', async () => {
    const acme = acmeTeam();
    server.teams = [acme];
    server.watchAllEnabled = true;
    server.holdWatch = true;
    await inForeground(async () => {
      bootUnlocked();
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      await settleUntil(() => heldWith({ 'team-acme': teamWatchEtag(acme) }));
      expect(teamWatchRequests()).toEqual([]);

      server.watchAllEnabled = false;
      server.watchEnabled = true;
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      const teamWatch = '/teams/team-acme/sync/watch';
      await settleUntil(() =>
        server.heldWatches.some(
          item => item.path === teamWatch && !item.aborted,
        ),
      );
      expect(
        server.heldWatches.filter(
          item => item.path === teamWatch && !item.aborted,
        ),
      ).toHaveLength(1);
    });
  });

  it('서버가 합친 감시를 알게 되면(업데이트) 다음 당기기에서 돌던 팀마다 감시를 멈춘다', async () => {
    server.teams = [acmeTeam()];
    server.watchEnabled = true;
    server.holdWatch = true;
    await inForeground(async () => {
      bootUnlocked();
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      const teamWatch = '/teams/team-acme/sync/watch';
      const heldTeamWatches = () =>
        server.heldWatches.filter(
          item => item.path === teamWatch && !item.aborted,
        );
      await settleUntil(() => heldTeamWatches().length === 1);
      expect(heldTeamWatches()).toHaveLength(1);

      // 서버를 새 판으로 올렸다 — 다음 당기기가 /api/info 로 알게 된다. 팀 목록을 다시 읽어도 돌던 루프는 저절로 멈추지 않는다.
      server.watchAllEnabled = true;
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      await settleUntil(() => heldTeamWatches().length === 0);
      expect(heldTeamWatches()).toEqual([]);
      expect(
        server.heldWatches.filter(item => item.path === teamWatch),
      ).toEqual([{ path: teamWatch, aborted: true }]);
    });
  });

  it('access 토큰이 만료돼 합친 감시가 401 이면 개인 동기화를 돌리고(토큰 갱신), 다시 기다린다', async () => {
    const acme = acmeTeam();
    server.teams = [acme];
    server.watchAllEnabled = true;
    server.holdWatch = true;
    server.watchAllStatusOnce = 401;
    await inForeground(async () => {
      bootUnlocked();
      const syncNow = useMobileAppStore.getState().syncNow;
      const loopPulls = jest.fn(() => syncNow());
      act(() => {
        useMobileAppStore.setState({ syncNow: loopPulls });
      });
      try {
        await act(async () => {
          await syncNow();
        });
        await settleUntil(() => heldWith({ 'team-acme': teamWatchEtag(acme) }));
        expect(server.watchAllStatusOnce).toBeNull();
        expect(heldWith({ 'team-acme': teamWatchEtag(acme) })).toBe(true);
        // 개인은 그대로였지만 401 이라 감시 루프가 개인 동기화를 돌렸다(그것이 토큰을 갱신한다).
        expect(loopPulls).toHaveBeenCalledTimes(1);
      } finally {
        useMobileAppStore.setState({ syncNow });
      }
    });
  });

  it('물러선 직후의 개인 당기기가 실패해도(앞단 장애) 팀마다 감시는 물러서기가 바로 켠다', async () => {
    const acme = acmeTeam();
    server.teams = [acme];
    server.watchAllEnabled = true;
    server.holdWatch = true;
    await inForeground(async () => {
      bootUnlocked();
      await act(async () => {
        await useMobileAppStore.getState().syncNow();
      });
      await settleUntil(() => heldWith({ 'team-acme': teamWatchEtag(acme) }));

      // 이제 앞단이 합친 감시를 막고, 다음 개인 당기기도 실패한다 — 팀 목록을 다시 읽어 줄 것이 없다.
      const watchAllBefore = watchAllRequests();
      server.blockWatchAll = true;
      server.pullFailures = 1;
      acme.records.snippets = [
        sealed(
          'acme-snippet-2',
          {
            id: 'acme-snippet-2',
            label: 'uptime',
            command: 'uptime',
            createdAt: UPDATED_AT,
            updatedAt: UPDATED_AT,
          },
          acme.dekBase64,
        ),
      ];
      acme.revision += 1;
      server.wakeWatchAll();
      const teamWatch = '/teams/team-acme/sync/watch';
      await settleUntil(
        () =>
          server.pullFailures === 0 &&
          server.heldWatches.some(
            item => item.path === teamWatch && !item.aborted,
          ),
      );
      expect(server.pullFailures).toBe(0);
      expect(
        server.heldWatches.filter(
          item => item.path === teamWatch && !item.aborted,
        ),
      ).toHaveLength(1);
      // 막힌 합친 감시는 한 번만 보냈다.
      expect(watchAllRequests() - watchAllBefore).toBe(1);
    });
  });
});

// ── 팀 기록의 스토어 배관(작업 8-5) ───────────────────────────────────────────────
// 앱을 켜면 지켜보기가 시작되고, 팀 호스트 접속의 줄이 그 팀 키로 서버에 올라간다. 빠진 팀은 연결을 닫고, 로그아웃은
// 끝 줄을 올려 본 뒤 정리한다. SFTP 동작은 그 줄의 숫자로 센다.

describe('team history — 스토어 배관', () => {
  const originalFetch = globalThis.fetch;
  const NOTICE = '팀에서 빠져 이 연결을 닫았습니다.';
  const CONNECTED_AT = '2026-10-27T01:00:00.000Z';

  beforeAll(() => {
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    resetMobileStoreRuntimeForTests();
  });

  beforeEach(() => {
    server = new FakeTeamServer();
    mockKeychainStore.clear();
    fetchMock.mockClear();
    server.teams = [acmeTeam()];
  });

  /** 앱을 켤 때처럼 팀 기록을 지켜보게 한 뒤(저장된 로그인이 없어 계정 칸은 한 번 비워진다) 풀린 볼트로 팀을 받는다. */
  async function bootWithTeamHistory(): Promise<void> {
    resetMobileStoreRuntimeForTests();
    await act(async () => {
      await useMobileAppStore.getState().initializeApp();
    });
    for (let index = 0; index < 10; index += 1) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
    bootUnlocked({ keepRuntime: true });
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(
      () => useMobileAppStore.getState().teamVaults[0]?.hosts.length === 2,
    );
  }

  function terminal(id: string, hostId: string, status: string) {
    return {
      id,
      sessionId: id,
      hostId,
      title: hostId,
      status,
      connectionKind: 'ssh',
      connectionDetails: `ops@${hostId}:22`,
      hasReceivedOutput: true,
      isRestorable: true,
      lastViewportSnapshot: '',
      lastEventAt: CONNECTED_AT,
      lastConnectedAt: CONNECTED_AT,
    } as never;
  }

  function sftp(id: string, hostId: string) {
    return {
      id,
      hostId,
      title: `${hostId} SFTP`,
      status: 'connected',
      currentPath: '/home/ops',
      lastEventAt: CONNECTED_AT,
      lastConnectedAt: CONNECTED_AT,
    } as never;
  }

  /** 서버에 올라온 팀 기록을 데스크톱처럼 푼다. */
  function teamLines(teamId = 'team-acme') {
    const team = server.team(teamId);
    return (server.events.get(teamId) ?? []).map(event =>
      openTeamEventBody<{
        v: number;
        phase: string;
        client: string;
        record: { id: string; kind: string; metadata: Record<string, unknown> };
      }>(toByteArray(team.dekBase64), team.id, event.id, event.payload),
    );
  }

  it('앱을 켜면 팀 호스트 접속의 시작·끝이 그 팀 키로 올라간다 — 개인 호스트 것은 없다', async () => {
    await bootWithTeamHistory();

    act(() => {
      useMobileAppStore.setState({
        sessions: [
          terminal('t-team', 'acme-app', 'connected'),
          terminal('t-mine', 'mine', 'connected'),
        ],
      });
    });
    act(() => {
      useMobileAppStore.setState({
        sessions: [
          terminal('t-team', 'acme-app', 'closed'),
          terminal('t-mine', 'mine', 'closed'),
        ],
      });
    });
    // 팀 목록을 다시 읽으면 기다리던 기록을 바로 올린다.
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(() => (server.events.get('team-acme')?.length ?? 0) >= 2);

    const lines = teamLines();
    expect(lines.map(line => line.phase)).toEqual(['start', 'end']);
    expect(lines.every(line => line.client === 'mobile')).toBe(true);
    expect(lines[0]?.record.id).toBe(lines[1]?.record.id);
    expect(lines[0]?.record.metadata).toMatchObject({
      hostId: 'acme-app',
      hostLabel: 'app',
      status: 'connected',
    });
    expect(lines[1]?.record.metadata).toMatchObject({ status: 'closed' });
  });

  it('팀에서 빠지면 그 팀 호스트의 연결(터미널·SFTP·원격 데스크톱)을 닫고 까닭을 남긴다 — 개인 호스트 것은 그대로다', async () => {
    await bootWithTeamHistory();
    act(() => {
      useMobileAppStore.setState({
        sessions: [
          terminal('t-team', 'acme-app', 'connected'),
          // 앱 전환으로 끊겨 다시 붙기를 기다리던 것도 닫는다(다시 붙지 않게).
          {
            ...(terminal('t-dropped', 'acme-bastion', 'error') as object),
            disconnectReason: 'dropped',
          } as never,
          terminal('t-mine', 'mine', 'connected'),
        ],
        sftpSessions: [sftp('s-team', 'acme-bastion')],
        remoteDesktopSessions: [
          {
            id: 'd-team',
            hostId: 'acme-app',
            protocol: 'vnc',
            title: 'desk',
            status: 'connected',
            inputMode: 'touch',
            scaleMode: 'fit',
            lastEventAt: CONNECTED_AT,
            lastConnectedAt: CONNECTED_AT,
          },
        ],
      });
    });

    const writesBefore = (AsyncStorage.setItem as jest.Mock).mock.calls.length;
    server.team('team-acme').member = false;
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(
      () =>
        useMobileAppStore
          .getState()
          .remoteDesktopSessions.find(session => session.id === 'd-team')
          ?.status === 'error',
    );
    // 그 팀에는 더 올릴 수 없다 — 닫은 연결의 끝 줄을 대기열에 남기지 않는다.
    const historyWrites = (AsyncStorage.setItem as jest.Mock).mock.calls
      .slice(writesBefore)
      .filter(([key]) => key === 'dolgate-mobile-team-history');
    expect(
      historyWrites.some(([, value]) => String(value).includes('"end"')),
    ).toBe(false);

    const state = useMobileAppStore.getState();
    expect(state.teamVaults).toEqual([]);
    const byId = (id: string) =>
      state.sessions.find(session => session.id === id);
    expect(byId('t-team')).toMatchObject({
      status: 'error',
      errorMessage: NOTICE,
    });
    expect(byId('t-dropped')).toMatchObject({
      status: 'error',
      errorMessage: NOTICE,
    });
    expect(byId('t-dropped')?.disconnectReason).toBeUndefined();
    expect(byId('t-mine')?.status).toBe('connected');
    expect(state.sftpSessions[0]).toMatchObject({
      status: 'error',
      errorMessage: NOTICE,
    });
    expect(state.remoteDesktopSessions[0]).toMatchObject({
      status: 'error',
      errorMessage: NOTICE,
    });
  });

  it('로그아웃하면 열린 팀 호스트 연결의 끝 줄까지 올린 뒤 정리한다', async () => {
    await bootWithTeamHistory();
    act(() => {
      useMobileAppStore.setState({
        sessions: [terminal('t-team', 'acme-app', 'connected')],
      });
    });

    await act(async () => {
      await useMobileAppStore.getState().logout();
    });

    const lines = teamLines();
    expect(lines.map(line => line.phase)).toEqual(['start', 'end']);
    expect(lines[1]?.record.metadata).toMatchObject({
      status: 'closed',
      disconnectReason: null,
    });
    expect(useMobileAppStore.getState().auth.status).toBe('unauthenticated');
  });

  it('팀 호스트 SFTP 의 폴더 만들기·이름 바꾸기·권한·지우기와 실패를 그 줄에 센다', async () => {
    await bootWithTeamHistory();
    const mkdir = jest
      .fn<Promise<void>, [string]>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Permission denied'));
    registerSftpRuntimeForTests('s-team', 'acme-app', {
      mkdir,
      rename: jest.fn(async () => undefined),
      chmod: jest.fn(async () => undefined),
      delete: jest.fn(async () => undefined),
      listDirectory: jest.fn(async (path: string) => ({ path, entries: [] })),
      close: jest.fn(async () => undefined),
    } as never);
    act(() => {
      useMobileAppStore.setState({
        sftpSessions: [sftp('s-team', 'acme-app')],
      });
    });

    const store = () => useMobileAppStore.getState();
    await act(async () => {
      await store().createSftpDirectory('s-team', 'logs');
    });
    await act(async () => {
      await expect(
        store().createSftpDirectory('s-team', 'secret'),
      ).rejects.toThrow('Permission denied');
    });
    await act(async () => {
      await store().renameSftpEntry('s-team', '/home/ops/a.txt', 'b.txt');
      await store().chmodSftpEntry('s-team', '/home/ops/b.txt', '640');
      await store().deleteSftpEntries('s-team', [
        '/home/ops/old-1.log',
        '/home/ops/old-2.log',
      ]);
    });
    await act(async () => {
      await store().logout();
    });

    const end = teamLines().find(line => line.phase === 'end');
    expect(end?.record.kind).toBe('sftp-lifecycle');
    expect(end?.record.metadata).toMatchObject({
      mkdirCount: 1,
      renameCount: 1,
      chmodCount: 1,
      deleteCount: 2,
      errorCount: 1,
    });
  });

  /** 앱 저장소의 그 키에 마지막으로 한 일 — 썼으면 그 값, 지웠으면 null. */
  function lastStored(key: string): string | null | undefined {
    const setItem = AsyncStorage.setItem as jest.Mock;
    const removeItem = AsyncStorage.removeItem as jest.Mock;
    const ops = [
      ...setItem.mock.calls.map((call, index) => ({
        order: setItem.mock.invocationCallOrder[index] ?? 0,
        key: call[0] as string,
        value: call[1] as string | null,
      })),
      ...removeItem.mock.calls.map((call, index) => ({
        order: removeItem.mock.invocationCallOrder[index] ?? 0,
        key: call[0] as string,
        value: null,
      })),
    ]
      .filter(op => op.key === key)
      .sort((left, right) => left.order - right.order);
    return ops.at(-1)?.value;
  }

  it('로그아웃 때 못 올린 팀 기록은 버린다(오프라인) — 다음 계정으로 가지 않는다', async () => {
    await bootWithTeamHistory();
    server.eventsOffline = true;
    act(() => {
      useMobileAppStore.setState({
        sessions: [terminal('t-team', 'acme-app', 'connected')],
      });
    });
    await settleUntil(
      () => typeof lastStored('dolgate-mobile-team-history') === 'string',
    );
    expect(lastStored('dolgate-mobile-team-history')).toContain('"start"');

    await act(async () => {
      await useMobileAppStore.getState().logout();
    });
    await settleUntil(() => lastStored('dolgate-mobile-team-history') === null);

    expect(server.events.size).toBe(0);
    expect(lastStored('dolgate-mobile-team-history')).toBeNull();
    expect(lastStored('dolgate-mobile-team-history-open')).toBeNull();
  });

  it('서버 기다리기에서 서버 주소를 바꾸면 못 올린 팀 기록도 버린다 — 새 서버나 다음 계정으로 가지 않는다', async () => {
    await bootWithTeamHistory();
    server.eventsOffline = true;
    act(() => {
      useMobileAppStore.setState({
        sessions: [terminal('t-team', 'acme-app', 'connected')],
      });
    });
    await settleUntil(
      () => typeof lastStored('dolgate-mobile-team-history') === 'string',
    );
    expect(lastStored('dolgate-mobile-team-history')).toContain('"start"');
    // 연결이 끝났다(끝 줄도 못 올림). 그 뒤 앱을 다시 켰는데 서버가 답하지 않는다(서버 기다리기).
    act(() => {
      useMobileAppStore.setState({
        sessions: [terminal('t-team', 'acme-app', 'closed')],
      });
    });
    await settleUntil(() =>
      String(lastStored('dolgate-mobile-team-history')).includes('"end"'),
    );
    expect(lastStored('dolgate-mobile-team-history')).toContain('"end"');
    act(() => {
      enterServerWaitShape();
    });

    await act(async () => {
      await useMobileAppStore
        .getState()
        .updateSettings({ serverUrl: 'https://other.example.com' });
    });
    await settleUntil(() => lastStored('dolgate-mobile-team-history') === null);

    expect(server.events.size).toBe(0);
    expect(lastStored('dolgate-mobile-team-history')).toBeNull();
    expect(lastStored('dolgate-mobile-team-history-open')).toBeNull();
  });

  // 팀 받기의 지우기는 호스트가 있는 팀만 그 팀 기록을 버린다(그 팀 호스트의 연결을 닫으며). 호스트가 다 지워진 팀에 못
  // 올린 줄은 팀 기록 쪽 지우기가 버린다 — 남기면 나중에 같은 팀의 다른 계정으로 올라갈 수 있다.
  it('서버 기다리기에서 서버 주소를 바꾸면 호스트가 다 지워진 팀에 못 올린 줄도 버린다', async () => {
    await bootWithTeamHistory();
    server.eventsOffline = true;
    act(() => {
      useMobileAppStore.setState({
        sessions: [terminal('t-team', 'acme-app', 'connected')],
      });
    });
    await settleUntil(
      () => typeof lastStored('dolgate-mobile-team-history') === 'string',
    );
    expect(lastStored('dolgate-mobile-team-history')).toContain('"start"');
    // 연결이 끝났다(끝 줄도 못 올림). 그 뒤 앱을 다시 켰는데 서버가 답하지 않는다(서버 기다리기).
    act(() => {
      useMobileAppStore.setState({
        sessions: [terminal('t-team', 'acme-app', 'closed')],
      });
    });
    await settleUntil(() =>
      String(lastStored('dolgate-mobile-team-history')).includes('"end"'),
    );
    expect(lastStored('dolgate-mobile-team-history')).toContain('"end"');
    // 그 뒤 팀의 호스트가 다 지워졌다(받은 팀 칸에 호스트가 없다).
    act(() => {
      useMobileAppStore.setState(state => ({
        teamVaults: state.teamVaults.map(vault => ({ ...vault, hosts: [] })),
      }));
    });
    expect(useMobileAppStore.getState().teamVaults[0]?.hosts).toEqual([]);
    act(() => {
      enterServerWaitShape();
    });

    await act(async () => {
      await useMobileAppStore
        .getState()
        .updateSettings({ serverUrl: 'https://other.example.com' });
    });
    await settleUntil(() => lastStored('dolgate-mobile-team-history') === null);

    expect(server.events.size).toBe(0);
    expect(lastStored('dolgate-mobile-team-history')).toBeNull();
    expect(lastStored('dolgate-mobile-team-history-open')).toBeNull();
  });

  it('세션이 만료되면 못 올린 팀 기록도 버린다', async () => {
    await bootWithTeamHistory();
    server.eventsOffline = true;
    act(() => {
      useMobileAppStore.setState({
        sessions: [terminal('t-team', 'acme-app', 'connected')],
      });
    });
    await settleUntil(
      () => typeof lastStored('dolgate-mobile-team-history') === 'string',
    );

    server.personalExpired = true;
    await act(async () => {
      await useMobileAppStore.getState().syncNow();
    });
    await settleUntil(() => lastStored('dolgate-mobile-team-history') === null);

    expect(useMobileAppStore.getState().auth.status).not.toBe('authenticated');
    expect(lastStored('dolgate-mobile-team-history')).toBeNull();
    expect(lastStored('dolgate-mobile-team-history-open')).toBeNull();
  });
});
