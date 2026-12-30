import {
  FakeSyncServer,
  fetchViaFakeServer,
  type FakeServerOptions,
} from '@dolssh/shared-core/src/vault-core/fake-server.test-support';
import { openRecord, sealRecord } from '@dolssh/shared-core/src/vault-core/record-cipher';
import type { SyncRecord, TeamRole } from '@dolssh/shared-core';
import { wrapTeamDek } from '@dolssh/shared-core';
import { randomBytes } from '@noble/ciphers/utils.js';
import { fromByteArray, toByteArray } from 'base64-js';

/*
 * 폰 시험의 가짜 동기화 서버 — shared-core 의 FakeSyncServer(services/sync-api 의 동기화 규칙을 메모리에서 따른다)에 앱의 fetch
 * 를 잇는다. 동기화 밖의 경로(토큰 갱신·볼트 API 등)는 routes 로 시험마다 답한다. 데스크톱 시험과 같은 서버 흉내다.
 */

export type FakeRoute = (
  url: URL,
  init: RequestInit | undefined,
) => Promise<Response | undefined> | Response | undefined;

export interface FakeRequest {
  method: string;
  path: string;
  search: string;
  body: unknown;
}

export interface FakeSync {
  server: FakeSyncServer;
  userId: string;
  /** 동기화 밖의 경로에 답하는 것 — 설치한 뒤에도 바꿀 수 있다. */
  routes: FakeRoute | undefined;
  /** 앱이 보낸 요청(동기화 경로와 routes 가 받은 것 모두). */
  requests: FakeRequest[];
  /** 그 경로·메서드의 요청 수. */
  count(method: string, path: string): number;
  /** 개인 볼트의 그 레코드(서버에 둔 그대로). */
  personalRecord(kind: string, id: string): SyncRecord | undefined;
  /** 개인 볼트에서 그 종류의 살아 있는 레코드를 푼다. */
  personal<T>(kind: string, keyBase64: string): T[];
  /** 다른 기기가 개인 볼트에 쓴 것처럼 둔다(지움이면 deleted). */
  writePersonal(
    kind: string,
    id: string,
    value: unknown,
    updatedAt: string,
    keyBase64: string,
    options?: { deleted?: boolean },
  ): void;
  /**
   * 팀을 만든다 — 다른 사람(owner-1)이 만들고 이 사용자를 role 로 넣는다. 팀 키는 진짜로 만들어 이 사용자의 개인 DEK 로 감싸
   * 둔다(key: 'none' 이면 사본이 없고, 'foreign' 이면 다른 DEK 로 감싼 사본 — 초기화 전 키처럼 못 푼다).
   */
  createTeam(
    name: string,
    personalDekBase64: string,
    options?: { role?: TeamRole; key?: 'wrapped' | 'none' | 'foreign' },
  ): FakeTeam;
  /** 다른 멤버가 팀 칸에 쓴 것처럼 둔다(팀 키로 잠근다). */
  writeTeam(
    team: FakeTeam,
    kind: string,
    id: string,
    value: unknown,
    updatedAt: string,
    options?: { deleted?: boolean },
  ): void;
  /** 내 다른 기기가 내 칸에 쓴 것처럼 둔다(내 개인 DEK 로 잠근다). */
  writeMine(
    team: FakeTeam,
    kind: string,
    id: string,
    value: unknown,
    updatedAt: string,
    personalDekBase64: string,
    options?: { deleted?: boolean },
  ): void;
  /** 내 칸에서 그 종류의 살아 있는 레코드를 푼다. */
  mine<T>(team: FakeTeam, kind: string, personalDekBase64: string): T[];
}

/** 가짜 서버의 팀 하나와 그 팀 키. */
export interface FakeTeam {
  id: string;
  dekBase64: string;
}

export const FULL_SERVER_INFO = {
  capabilities: {
    sync: { awsProfiles: true, watch: true, dataFloor: true },
    sessions: { awsSsm: true, awsSftp: true },
    vault: { e2ee: true },
    teams: { enabled: true, history: true },
  },
};

/** globalThis.fetch 를 가짜 서버로 바꾼다. 되돌리는 것은 부르는 쪽이 한다(원래 fetch 를 들고 있다가). */
export function installFakeSync(options: {
  userId?: string;
  serverOptions?: FakeServerOptions;
  /** /api/info 의 답. null 이면 404(정보가 없는 옛 서버). */
  info?: Record<string, unknown> | null;
  routes?: FakeRoute;
} = {}): FakeSync {
  const userId = options.userId ?? 'user-1';
  const server = new FakeSyncServer(options.serverOptions);
  server.addUser(userId);
  const requests: FakeRequest[] = [];
  const viaServer = fetchViaFakeServer(
    server,
    userId,
    undefined,
    options.info === undefined ? FULL_SERVER_INFO : options.info,
  );
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    requests.push({ method: (init?.method ?? 'GET').toUpperCase(), path: url.pathname, search: url.search, body });
    const routed = await fake.routes?.(url, init);
    if (routed) {
      return routed;
    }
    return viaServer(url, init);
  }) as typeof globalThis.fetch;

  const fake: FakeSync = {
    server,
    userId,
    routes: options.routes,
    requests,
    count: (method, path) =>
      requests.filter(request => request.method === method && request.path === path).length,
    personalRecord: (kind, id) => server.personal(userId, kind, id),
    personal: <T>(kind: string, keyBase64: string) => {
      const user = server.users.get(userId)!;
      const values: T[] = [];
      for (const [key, stored] of user.records) {
        if (key.startsWith(`${kind}\0`) && !stored.record.deleted_at) {
          values.push(openRecord(stored.record.encrypted_payload, keyBase64) as T);
        }
      }
      return values;
    },
    writePersonal: (kind, id, value, updatedAt, keyBase64, writeOptions) => {
      server.writePersonal(userId, kind, sealedRecord(id, value, updatedAt, keyBase64, writeOptions?.deleted));
    },
    createTeam: (name, personalDekBase64, teamOptions) => {
      if (!server.users.has(TEAM_OWNER)) {
        server.addUser(TEAM_OWNER);
      }
      const id = server.createTeam(TEAM_OWNER, name);
      server.addMember(id, userId, teamOptions?.role ?? 'member');
      const dek = randomBytes(32);
      const key = teamOptions?.key ?? 'wrapped';
      server.setWrappedKey(
        id,
        userId,
        key === 'none' ? null : wrapTeamDek(dek, key === 'foreign' ? randomBytes(32) : toByteArray(personalDekBase64), id),
      );
      return { id, dekBase64: fromByteArray(dek) };
    },
    writeTeam: (team, kind, id, value, updatedAt, writeOptions) => {
      server.writeTeam(team.id, kind, sealedRecord(id, value, updatedAt, team.dekBase64, writeOptions?.deleted));
    },
    writeMine: (team, kind, id, value, updatedAt, personalDekBase64, writeOptions) => {
      server.writeMine(team.id, userId, kind, sealedRecord(id, value, updatedAt, personalDekBase64, writeOptions?.deleted));
    },
    mine: <T>(team: FakeTeam, kind: string, personalDekBase64: string) => {
      const member = server.teams.get(team.id)?.members.get(userId);
      const values: T[] = [];
      for (const [key, stored] of member?.private ?? []) {
        if (key.startsWith(`${kind}\0`) && !stored.record.deleted_at) {
          values.push(openRecord(stored.record.encrypted_payload, personalDekBase64) as T);
        }
      }
      return values;
    },
  };
  return fake;
}

/** 팀을 만든 다른 사람. */
const TEAM_OWNER = 'owner-1';

/** 종류마다 빈 목록 — 바뀐 것만 주기를 모르는 서버의 빈 답. */
export function buildEmptySyncPayload(): Record<string, SyncRecord[]> {
  const kinds = [
    'groups',
    'hosts',
    'secrets',
    'knownHosts',
    'portForwards',
    'dnsOverrides',
    'preferences',
    'awsProfiles',
    'snippets',
    'workspaces',
    'tailnets',
  ];
  return Object.fromEntries(kinds.map(kind => [kind, []]));
}

/** 그 키로 잠근 레코드 하나(지움이면 본문 없이 지운 시각만). */
function sealedRecord(
  id: string,
  value: unknown,
  updatedAt: string,
  keyBase64: string,
  deleted?: boolean,
): SyncRecord {
  return {
    id,
    encrypted_payload: deleted ? '' : sealRecord(value, keyBase64),
    updated_at: updatedAt,
    deleted_at: deleted ? updatedAt : null,
  };
}

/** JSON 답 하나(토큰 갱신 등 routes 용). */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
