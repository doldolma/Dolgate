import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { act } from 'react-test-renderer';
import type {
  AuthSession,
  ManagedAwsProfilePayload,
  ServerInfoRead,
  SshHostRecord,
  SyncRecord,
  SyncStop,
  TeamHostPrefsRecord,
} from '@dolssh/shared-core';
import {
  computeVaultDekVerifier,
  createVaultKdfDescriptor,
  openTeamEventBody,
  wrapVaultDek,
} from '@dolssh/shared-core';
import { randomBytes } from '@noble/ciphers/utils.js';
import { fromByteArray, toByteArray } from 'base64-js';
import {
  createDefaultMobileSettings,
  createDefaultSyncStatus,
  createUnauthenticatedState,
} from '../src/lib/mobile';
import * as mobileLib from '../src/lib/mobile';
import { APP_VERSION } from '../src/lib/app-metadata';
import { createMobileSync, type MobileSync } from '../src/store/mobile-sync';
import type { PersonalSyncStoreState } from '../src/store/personal-vault-sync';
import {
  createTeamSync,
  type MobileTeamVault,
  type TeamSync,
  type TeamSyncStoreState,
} from '../src/store/team-sync';
import {
  createTeamVaultStore,
  TEAM_VAULTS_INDEX_KEY,
} from '../src/store/team-vault-storage';
import {
  registerSftpRuntimeForTests,
  resetMobileStoreRuntimeForTests,
  useMobileAppStore,
} from '../src/store/useMobileAppStore';
import {
  FULL_SERVER_INFO,
  installFakeSync,
  jsonResponse,
  type FakeRoute,
  type FakeSync,
  type FakeTeam,
} from '../test-support/fake-sync';

/*
 * 폰의 팀 동기화 — 팀 어댑터(store/team-sync)를 실제 동기화 루프(store/mobile-sync)에 붙여, 데스크톱 시험과 같은 가짜 서버
 * (services/sync-api 규칙 흉내)로 돌린다. 팀 칸은 받기만 하고(바뀐 것만), 내 칸(내 설정·자격 증명)은 '서버에 있는 시각' 표로
 * 세어 올린다. 팀에서 빠지면 그 팀 것을 모두 지우고, 이 앱이 못 다루는 팀(426)은 그 팀만 멈춘다. 끝의 묶음은 스토어째 돌려
 * 배관(로그아웃·서버 바꾸기·볼트 초기화·세션 만료·다시 켜기·팀 기록)을 본다.
 */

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
const T0 = '2026-11-20T00:00:00.000Z';
const T1 = '2026-11-20T01:00:00.000Z';
/** 시계가 빠른 다른 기기가 쓴 시각. */
const AHEAD = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const PERSONAL_DEK = randomBytes(32);
const DEK = fromByteArray(PERSONAL_DEK);
const EPOCH = 1;
const FAST_TIMING = {
  retryMs: [20, 40, 80],
  watchTimeoutMs: 3_000,
  quickAnswerMs: 30,
  noWatchPollMs: 150,
};

function sshHost(
  id: string,
  label: string,
  extra: Partial<SshHostRecord> = {},
): SshHostRecord {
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
    createdAt: T0,
    updatedAt: T0,
    ...extra,
  } as SshHostRecord;
}

function staticAwsProfile(id: string, name: string): ManagedAwsProfilePayload {
  return {
    id,
    name,
    kind: 'static',
    region: 'ap-northeast-2',
    accessKeyId: '',
    secretAccessKey: '',
    updatedAt: T0,
  } as ManagedAwsProfilePayload;
}

/** 데스크톱이 올린 것 같은 팀 하나 — 호스트 둘(하나는 비밀값을 쓴다)·그룹·비밀값과, 내 칸에 내 별표. */
function acmeTeam(fake: FakeSync): FakeTeam {
  const team = fake.createTeam('Acme Infra', DEK);
  // 옛 앱이 레코드에 남긴 사람마다 다른 값(별표·agent forwarding)은 받을 때 뺀다.
  fake.writeTeam(
    team,
    'hosts',
    'acme-app',
    sshHost('acme-app', 'app', { secretRef: 'acme-secret', favorite: true, agentForwarding: true }),
    T0,
  );
  fake.writeTeam(team, 'hosts', 'acme-bastion', sshHost('acme-bastion', 'bastion'), T0);
  fake.writeTeam(
    team,
    'groups',
    'acme-group',
    { id: 'acme-group', name: 'prod', path: 'prod', parentPath: null, createdAt: T0, updatedAt: T0 },
    T0,
  );
  fake.writeTeam(
    team,
    'secrets',
    'acme-secret',
    { secretRef: 'acme-secret', label: 'app', password: 'team-pw', updatedAt: T0 },
    T0,
  );
  fake.writeMine(
    team,
    'hostPrefs',
    'acme-bastion',
    { id: 'acme-bastion', favorite: true, agentForwarding: null, rdpCertificateFingerprint: null, knownHosts: [], updatedAt: T0 },
    T0,
    DEK,
  );
  return team;
}

async function waitUntil(what: string, predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting: ${what}`);
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// ── 팀 어댑터 + 실제 루프 ────────────────────────────────────────────────────────

type HarnessState = PersonalSyncStoreState & TeamSyncStoreState;

function emptyState(): HarnessState {
  return {
    hosts: [],
    groups: [],
    knownHosts: [],
    snippets: [],
    awsProfiles: [],
    tailnets: [],
    secretsByRef: {},
    syncOutbox: [],
    changes: [],
    syncPosition: null,
    teamVaults: [],
    teamSecrets: {},
  };
}

/** 팀 기록 올리기에 서버가 한 답. */
type EventsAnswer = 'accept' | 'offline' | { status: number; body?: unknown };

interface Harness {
  state(): HarnessState;
  patch(patch: Partial<HarnessState>): void;
  teams: TeamSync;
  sync: MobileSync;
  /** 지우기 직전 알린 팀과 그 호스트(열린 연결을 닫게). */
  forgotten: Array<{ teamId: string; hostIds: string[] }>;
  stops: SyncStop[];
  errors: unknown[];
  /** 팀 기록 올리기가 받은 줄(팀마다). */
  events: Map<string, Array<{ id: string; createdAt: string; payload: string }>>;
  eventsAnswer: EventsAnswer;
  /** 루프를 띄우고 한 판을 마칠 때까지 기다린다. */
  start(): Promise<void>;
  /** 지금 판을 마칠 때까지 기다린다. */
  settle(): Promise<void>;
  /** 루프를 멈춘다(뒤로 감·로그아웃과 같다). */
  stop(): void;
}

const harnesses: Harness[] = [];

/**
 * 스토어 없이 팀 어댑터를 실제 루프에 붙인다 — 상태는 평범한 객체 하나. 앞서 받은 상태를 넘기면 앱을 다시 켠 것과 같다(앱 저장소의
 * 팀 칸·위치는 남고 메모리의 팀 키는 없다).
 */
function createHarness(
  fake: FakeSync,
  options: { state?: HarnessState; historySupported?: boolean; appVersion?: string } = {},
): Harness {
  let state = options.state ?? emptyState();
  let accessible = false;
  const setState = (patch: Partial<HarnessState>) => {
    state = { ...state, ...patch };
  };
  const harness = {
    forgotten: [],
    stops: [],
    errors: [],
    events: new Map(),
    eventsAnswer: 'accept',
  } as unknown as Harness;
  const routes: FakeRoute = (url, init) => {
    const events = /^\/teams\/([^/]+)\/events$/.exec(url.pathname);
    if (!events || (init?.method ?? 'GET').toUpperCase() !== 'POST') {
      return undefined;
    }
    const answer = harness.eventsAnswer;
    if (answer === 'offline') {
      throw new TypeError('Network request failed');
    }
    if (answer !== 'accept') {
      return jsonResponse(answer.body ?? {}, answer.status);
    }
    const teamId = decodeURIComponent(events[1]);
    const body = JSON.parse(String(init?.body)) as {
      events: Array<{ id: string; createdAt: string; payload: string }>;
    };
    harness.events.set(teamId, [...(harness.events.get(teamId) ?? []), ...body.events]);
    return jsonResponse({ accepted: body.events.length }, 202);
  };
  fake.routes = routes;
  const appVersion = options.appVersion ?? APP_VERSION;
  let sync: MobileSync | null = null;
  const teams = createTeamSync({
    getState: () => state,
    setState,
    send: request => sync!.request(request),
    onLocalEdit: vault => sync!.wake('localEdit', vault),
    onTeamForgotten: (teamId, hostIds) => {
      harness.forgotten.push({ teamId, hostIds: [...hostIds].sort() });
    },
  });
  sync = createMobileSync({
    getState: () => state,
    setState,
    teams,
    appVersion,
    access: () =>
      accessible
        ? {
            userId: fake.userId,
            serverUrl: SERVER_URL,
            accessToken: 'access-token',
            vaultKeyBase64: DEK,
            vaultEpoch: EPOCH,
          }
        : null,
    refreshAccessToken: async () => 'access-token',
    readServerInfo: async (): Promise<ServerInfoRead> => ({
      kind: 'info',
      info: {
        ...FULL_SERVER_INFO,
        capabilities: {
          ...FULL_SERVER_INFO.capabilities,
          // 팀 기록을 아는 서버는 그 한도를 알린다. 모르는 옛 서버는 칸이 없다.
          teams: {
            enabled: true,
            ...(options.historySupported === false
              ? {}
              : {
                  history: {
                    replayMaxCount: 100,
                    replayMaxBytes: 1_000_000,
                    replayMaxBytesPerRecording: 1_000_000,
                    segmentMaxBytes: 100_000,
                  },
                }),
          },
        },
      },
    }),
    dataFloor: () => 0,
    canPush: () => true,
    saveSecrets: async () => undefined,
    saveAwsProfiles: async () => undefined,
    saveTailnets: async () => undefined,
    commitPersonal: write => {
      setState({
        ...write.records,
        ...(write.syncOutbox ? { syncOutbox: write.syncOutbox } : {}),
        syncPosition: write.syncPosition,
      });
    },
    onServerInfo: () => undefined,
    onSyncing: () => undefined,
    onIdle: () => undefined,
    onChanged: () => undefined,
    onError: error => {
      harness.errors.push(error);
    },
    onStopped: stop => {
      harness.stops.push(stop);
    },
    timing: FAST_TIMING,
  });
  Object.assign(harness, {
    state: () => state,
    patch: setState,
    teams,
    sync,
    start: async () => {
      accessible = true;
      sync!.ensure();
      await sync!.settled();
    },
    settle: () => sync!.settled(),
    stop: () => {
      accessible = false;
      sync!.stop();
    },
  });
  harnesses.push(harness);
  return harness;
}

const vaultOf = (h: Harness, teamId: string): MobileTeamVault | undefined =>
  h.state().teamVaults.find(vault => vault.id === teamId);

/** 가짜 서버가 이 팀 칸 받기에 한 답들(from 번째 기록부터). */
function teamPulls(fake: FakeSync, teamId: string, from = 0) {
  return fake.server.log.slice(from).filter(entry => entry.method === 'GET' && entry.path === `/teams/${teamId}/sync`);
}

/** 가짜 서버가 이 팀 칸 받기에 한 답(마지막 것). */
function lastTeamPull(fake: FakeSync, teamId: string) {
  return teamPulls(fake, teamId).at(-1);
}

describe('폰 팀 동기화 — 팀 칸 받기', () => {
  const originalFetch = globalThis.fetch;
  let fake: FakeSync;

  beforeEach(() => {
    mockKeychainStore.clear();
    fake = installFakeSync();
  });

  afterEach(() => {
    for (const h of harnesses.splice(0)) {
      h.stop();
    }
    jest.restoreAllMocks();
    globalThis.fetch = originalFetch;
  });

  it('팀 목록을 받아 팀마다 레코드와 내 칸을 풀어 따로 담고, 다른 멤버가 하나를 고치면 그것만 받는다', async () => {
    const team = acmeTeam(fake);
    const h = createHarness(fake);

    await h.start();

    // 켤 때 팀 칸·내 칸을 한 번씩만 묻는다.
    expect(teamPulls(fake, team.id)).toHaveLength(1);
    expect(fake.server.log.filter(entry => entry.path === `/teams/${team.id}/me`)).toHaveLength(1);
    const vault = vaultOf(h, team.id)!;
    expect(vault).toMatchObject({ name: 'Acme Infra', role: 'member', state: 'ready' });
    expect(vault.hosts.map(host => host.label)).toEqual(['app', 'bastion']);
    // 사람마다 다른 값은 팀 레코드에 담지 않는다(내 칸에서 온다).
    expect(vault.hosts[0]).toMatchObject({ favorite: null, agentForwarding: null });
    expect(vault.groups.map(group => group.id)).toEqual(['acme-group']);
    expect(vault.hostPrefs).toEqual([expect.objectContaining({ id: 'acme-bastion', favorite: true })]);
    expect(h.state().teamSecrets[team.id]?.secretsByRef['acme-secret']?.password).toBe('team-pw');
    // 비밀값은 키체인에만 — 개인 볼트에는 아무것도 없다.
    expect(JSON.parse(mockKeychainStore.get(TEAM_SECRETS_SERVICE) ?? '{}')[team.id]?.secretsByRef['acme-secret']?.password).toBe(
      'team-pw',
    );
    expect(h.state().hosts).toEqual([]);
    expect(h.state().secretsByRef).toEqual({});

    fake.writeTeam(team, 'hosts', 'acme-bastion', sshHost('acme-bastion', 'jump', { updatedAt: T1 }), T1);
    await waitUntil('the edit arrives', () => vaultOf(h, team.id)?.hosts.some(host => host.label === 'jump') === true);

    expect(lastTeamPull(fake, team.id)).toMatchObject({ status: 200, full: false, records: 1 });
    expect(vaultOf(h, team.id)!.hosts.map(host => host.label)).toEqual(['app', 'jump']);
  });

  it('바뀐 것이 없으면 다시 받지 않고, 다른 멤버가 지우면 폰에서도 지운다', async () => {
    const team = acmeTeam(fake);
    const h = createHarness(fake);
    await h.start();
    const pullsBefore = fake.server.log.filter(entry => entry.path === `/teams/${team.id}/sync`).length;

    // 개인 볼트만 바뀌었다 — 팀 칸은 묻지 않는다.
    fake.writePersonal('hosts', 'mine', sshHost('mine', 'mine'), T1, DEK);
    await waitUntil('the personal edit arrives', () => h.state().hosts.length === 1);
    expect(fake.server.log.filter(entry => entry.path === `/teams/${team.id}/sync`)).toHaveLength(pullsBefore);

    fake.writeTeam(team, 'hosts', 'acme-app', null, T1, { deleted: true });
    fake.writeTeam(team, 'secrets', 'acme-secret', null, T1, { deleted: true });
    await waitUntil('the deletion arrives', () => vaultOf(h, team.id)!.hosts.length === 1);
    await waitUntil('the secret goes', () => !h.state().teamSecrets[team.id]?.secretsByRef['acme-secret']);
    expect(vaultOf(h, team.id)!.hosts.map(host => host.id)).toEqual(['acme-bastion']);
  });

  it('팀 키 사본이 없거나 못 풀면 그 팀만 다시 들어와야 함이고, 다른 팀은 연다', async () => {
    const good = acmeTeam(fake);
    const missing = fake.createTeam('No copy', DEK, { key: 'none' });
    const foreign = fake.createTeam('Old key', DEK, { key: 'foreign' });
    fake.writeTeam(missing, 'hosts', 'missing-host', sshHost('missing-host', 'm'), T0);
    const h = createHarness(fake);

    await h.start();

    expect(vaultOf(h, good.id)).toMatchObject({ state: 'ready' });
    expect(vaultOf(h, good.id)!.hosts).toHaveLength(2);
    expect(vaultOf(h, missing.id)).toMatchObject({ state: 'needs-rejoin', hosts: [] });
    expect(vaultOf(h, foreign.id)).toMatchObject({ state: 'needs-rejoin', hosts: [] });
    // 못 연 팀은 묻지 않는다.
    expect(fake.server.log.some(entry => entry.path.startsWith(`/teams/${missing.id}/`))).toBe(false);
    expect(fake.server.log.some(entry => entry.path.startsWith(`/teams/${foreign.id}/`))).toBe(false);
  });

  it('다른 볼트와 id 가 겹치는 팀 레코드는 버린다 — 개인이 이기고, 먼저 연 팀이 이긴다', async () => {
    const first = fake.createTeam('First', DEK);
    const second = fake.createTeam('Second', DEK);
    fake.writeTeam(first, 'hosts', 'shared', sshHost('shared', 'team copy'), T0);
    fake.writeTeam(first, 'hosts', 'first-only', sshHost('first-only', 'first'), T0);
    fake.writeTeam(second, 'hosts', 'first-only', sshHost('first-only', 'second copy'), T0);
    fake.writeTeam(second, 'hosts', 'second-only', sshHost('second-only', 'second'), T0);
    const h = createHarness(fake);
    h.patch({ hosts: [sshHost('shared', 'mine')] });

    await h.start();

    expect(vaultOf(h, first.id)!.hosts.map(host => host.id)).toEqual(['first-only']);
    expect(vaultOf(h, second.id)!.hosts.map(host => host.id)).toEqual(['second-only']);
    expect(h.state().hosts.map(host => host.label)).toEqual(['mine']);
  });

  it('팀에서 빠지면 그 팀 것을 모두 지운다 — 팀 칸·비밀값·이 기기의 AWS 키, 지우기 전에 그 팀 호스트를 알린다', async () => {
    const team = acmeTeam(fake);
    const other = fake.createTeam('Other', DEK);
    fake.writeTeam(team, 'awsProfiles', 'acme-aws', staticAwsProfile('acme-aws', 'acme'), T0);
    const h = createHarness(fake);
    await h.start();
    await h.teams.setAwsKey(team.id, 'acme-aws', { accessKeyId: 'AKIAMINE', secretAccessKey: 'mine' });
    expect(h.state().teamSecrets[team.id]?.awsKeys).toEqual({
      'acme-aws': { accessKeyId: 'AKIAMINE', secretAccessKey: 'mine' },
    });

    fake.server.removeMember(team.id, fake.userId);
    await waitUntil('the team goes', () => !vaultOf(h, team.id));

    expect(h.state().teamVaults.map(vault => vault.id)).toEqual([other.id]);
    expect(h.state().teamSecrets[team.id]).toBeUndefined();
    expect(h.forgotten).toEqual([{ teamId: team.id, hostIds: ['acme-app', 'acme-bastion'] }]);
    await waitUntil('the keychain forgets it', () => !(mockKeychainStore.get(TEAM_SECRETS_SERVICE) ?? '').includes(team.id));
    expect(mockKeychainStore.get(TEAM_SECRETS_SERVICE) ?? '').not.toContain('AKIAMINE');
  });

  it('이 앱이 못 다루는 팀(426)은 그 팀만 업데이트 필요로 두고 담아 둔 것은 그대로다 — 다른 팀은 이어 간다', async () => {
    const team = acmeTeam(fake);
    const other = fake.createTeam('Other', DEK);
    const h = createHarness(fake);
    await h.start();

    fake.server.teams.get(team.id)!.outdated = true;
    fake.writeTeam(team, 'hosts', 'acme-new', sshHost('acme-new', 'new'), T1);
    await waitUntil('the team stops', () => vaultOf(h, team.id)?.state === 'outdated');
    expect(vaultOf(h, team.id)!.hosts.map(host => host.id)).toEqual(['acme-app', 'acme-bastion']);

    fake.writeTeam(other, 'hosts', 'other-host', sshHost('other-host', 'other'), T1);
    await waitUntil('the other team goes on', () => vaultOf(h, other.id)!.hosts.length === 1);
    expect(vaultOf(h, team.id)!.state).toBe('outdated');
  });

  it('통째 답에 없는 로컬 팀 레코드는 지운다 — 폰은 팀 칸을 받기만 한다', async () => {
    const team = acmeTeam(fake);
    // 앞서 담아 둔 팀 칸(위치 없음 — 출시된 앱이 남긴 것)에 서버에 없는 호스트가 있다.
    const stale: MobileTeamVault = {
      id: team.id,
      name: 'Acme Infra',
      role: 'member',
      wrappedTeamDek: null,
      state: 'ready',
      errorMessage: null,
      hosts: [sshHost('acme-gone', 'gone'), sshHost('acme-app', 'app')],
      groups: [],
      knownHosts: [],
      awsProfiles: [],
      tailnets: [],
      snippets: [],
      hostPrefs: [],
    };
    const h = createHarness(fake, { state: { ...emptyState(), teamVaults: [stale] } });

    await h.start();

    expect(teamPulls(fake, team.id)).toEqual([expect.objectContaining({ status: 200, full: true })]);
    expect(vaultOf(h, team.id)!.hosts.map(host => host.id)).toEqual(['acme-app', 'acme-bastion']);
  });

  it('다시 켜면 저장한 위치 뒤로 바뀐 것만 받고, 다른 앱 버전이 적은 위치는 버리고 통째로 받는다', async () => {
    const team = acmeTeam(fake);
    const first = createHarness(fake);
    await first.start();
    first.stop();
    const saved = first.state();
    expect(vaultOf(first, team.id)!.syncPosition).toMatchObject({ appVersion: APP_VERSION });

    // 그대로면 서버가 '바뀐 것 없음'(304)으로 답한다 — 받지도 풀지도 않는다.
    let from = fake.server.log.length;
    const again = createHarness(fake, { state: saved });
    await again.start();
    expect(teamPulls(fake, team.id, from)).toEqual([expect.objectContaining({ status: 304 })]);
    expect(vaultOf(again, team.id)!.hosts).toHaveLength(2);
    again.stop();

    // 그 사이 바뀐 것이 있으면 그것만 받는다.
    fake.writeTeam(team, 'hosts', 'acme-new', sshHost('acme-new', 'new'), T1);
    from = fake.server.log.length;
    const later = createHarness(fake, { state: saved });
    await later.start();
    expect(teamPulls(fake, team.id, from)).toEqual([expect.objectContaining({ status: 200, full: false, records: 1 })]);
    expect(vaultOf(later, team.id)!.hosts).toHaveLength(3);
    later.stop();

    from = fake.server.log.length;
    const upgraded = createHarness(fake, { state: saved, appVersion: `${APP_VERSION}-next` });
    await upgraded.start();
    expect(teamPulls(fake, team.id, from)).toEqual([expect.objectContaining({ status: 200, full: true })]);
    expect(vaultOf(upgraded, team.id)!.hosts).toHaveLength(3);
  });

  it('팀이 정적 AWS 프로필을 지우면 이 기기의 그 키도 지우고, 남은 프로필의 키는 둔다', async () => {
    const team = acmeTeam(fake);
    fake.writeTeam(team, 'awsProfiles', 'aws-a', staticAwsProfile('aws-a', 'a'), T0);
    fake.writeTeam(team, 'awsProfiles', 'aws-b', staticAwsProfile('aws-b', 'b'), T0);
    const h = createHarness(fake);
    await h.start();
    await h.teams.setAwsKey(team.id, 'aws-a', { accessKeyId: 'AKIA-A', secretAccessKey: 'a' });
    await h.teams.setAwsKey(team.id, 'aws-b', { accessKeyId: 'AKIA-B', secretAccessKey: 'b' });
    // 키는 어디로도 올리지 않는다.
    expect(fake.requests.some(request => JSON.stringify(request.body ?? '').includes('AKIA-'))).toBe(false);

    fake.writeTeam(team, 'awsProfiles', 'aws-a', null, T1, { deleted: true });
    await waitUntil('the key goes', () => !h.state().teamSecrets[team.id]?.awsKeys?.['aws-a']);

    expect(h.state().teamSecrets[team.id]?.awsKeys).toEqual({
      'aws-b': { accessKeyId: 'AKIA-B', secretAccessKey: 'b' },
    });
    await waitUntil('the keychain follows', () => !(mockKeychainStore.get(TEAM_SECRETS_SERVICE) ?? '').includes('AKIA-A'));
    expect(mockKeychainStore.get(TEAM_SECRETS_SERVICE)).toContain('AKIA-B');
  });

  it('큰 팀을 처음 열 때는 나눠 풀며 그사이 다른 일(화면·타이머)이 돈다', async () => {
    const team = fake.createTeam('Big', DEK);
    for (let index = 0; index < 12; index += 1) {
      fake.writeTeam(team, 'hosts', `big-${index}`, sshHost(`big-${index}`, `host ${index}`), T0);
    }
    const order: string[] = [];
    const realOpen = mobileLib.openSyncRecord;
    jest.spyOn(mobileLib, 'openSyncRecord').mockImplementation((record: SyncRecord, keyBase64: string) => {
      if (keyBase64 === team.dekBase64) {
        if (!order.includes('decode')) {
          setTimeout(() => order.push('timer'), 0);
        }
        order.push('decode');
        // 느린 폰에서 레코드 하나를 푸는 데 드는 시간.
        const until = Date.now() + 15;
        while (Date.now() < until) {
          // 바쁘게 기다린다.
        }
      }
      return realOpen(record, keyBase64);
    });
    const h = createHarness(fake);

    await h.start();

    expect(vaultOf(h, team.id)!.hosts).toHaveLength(12);
    expect(order.filter(step => step === 'decode')).toHaveLength(12);
    expect(order.indexOf('timer')).toBeGreaterThan(-1);
    expect(order.indexOf('timer')).toBeLessThan(order.lastIndexOf('decode'));
  });
});

interface MineCredentials {
  id: string;
  updatedAt: string;
  credentials: { username?: string; password?: string };
}

describe('폰 팀 동기화 — 내 칸 쓰기', () => {
  const originalFetch = globalThis.fetch;
  let fake: FakeSync;

  beforeEach(() => {
    mockKeychainStore.clear();
    fake = installFakeSync();
  });

  afterEach(() => {
    for (const h of harnesses.splice(0)) {
      h.stop();
    }
    globalThis.fetch = originalFetch;
  });

  const minePrefs = (team: FakeTeam) => fake.mine<TeamHostPrefsRecord>(team, 'hostPrefs', DEK);
  const mineCredentials = (team: FakeTeam) => fake.mine<MineCredentials>(team, 'hostCredentials', DEK);

  it('내 설정을 고치면 폰에 먼저 반영하고, 그 레코드만 내 개인 DEK 로 잠가 올린다 — 개인 볼트에는 섞이지 않는다', async () => {
    const team = acmeTeam(fake);
    const h = createHarness(fake);
    await h.start();
    const putsBefore = fake.requests.filter(request => request.method === 'PUT').length;

    h.teams.updateHostPrefs(team.id, 'acme-app', prefs => ({ ...prefs, favorite: true }));
    // 폰에는 바로 보인다.
    expect(vaultOf(h, team.id)!.hostPrefs.find(prefs => prefs.id === 'acme-app')?.favorite).toBe(true);
    await waitUntil('it is uploaded', () => minePrefs(team).some(prefs => prefs.id === 'acme-app' && prefs.favorite === true));
    await h.settle();

    const puts = fake.requests.filter(request => request.method === 'PUT').slice(putsBefore);
    expect(puts.map(request => request.path)).toEqual([`/teams/${team.id}/me`]);
    expect(Object.keys(puts[0].body as object)).toEqual(['hostPrefs']);
    expect((puts[0].body as { hostPrefs: SyncRecord[] }).hostPrefs.map(record => record.id)).toEqual(['acme-app']);
    expect(fake.count('POST', '/sync')).toBe(0);
    expect(fake.count('POST', `/teams/${team.id}/sync`)).toBe(0);
  });

  it('끊긴 동안 고친 내 설정·자격 증명은 남았다가 다시 이어지면 올라간다 — 그 사이 받은 옛 값이 덮지 않는다', async () => {
    const team = acmeTeam(fake);
    const h = createHarness(fake);
    await h.start();
    const answer = fake.routes;
    let offline = true;
    fake.routes = (url, init) => {
      if (offline) {
        throw new TypeError('Network request failed');
      }
      return answer?.(url, init);
    };

    h.teams.updateHostPrefs(team.id, 'acme-app', prefs => ({ ...prefs, favorite: true }));
    await h.teams.updateHostCredentials(team.id, 'acme-app', current => ({ ...current, password: 'typed' }));
    await waitUntil('it fails while offline', () => h.errors.length > 0);
    // 그 사이 내 다른 기기가 같은 레코드를 옛 시각으로 썼다.
    fake.writeMine(
      team,
      'hostPrefs',
      'acme-app',
      { id: 'acme-app', favorite: false, agentForwarding: null, rdpCertificateFingerprint: null, knownHosts: [], updatedAt: T0 },
      T0,
      DEK,
    );
    offline = false;
    h.sync.wake('foreground');

    await waitUntil(
      'both are uploaded',
      () =>
        mineCredentials(team)[0]?.credentials.password === 'typed' &&
        minePrefs(team).find(prefs => prefs.id === 'acme-app')?.favorite === true,
    );
    await h.settle();
    expect(vaultOf(h, team.id)!.hostPrefs.find(prefs => prefs.id === 'acme-app')?.favorite).toBe(true);
    expect(h.state().teamSecrets[team.id]?.hostCredentials['acme-app']).toMatchObject({ password: 'typed' });
  });

  it('내 자격 증명은 키체인에 두고 {id·updatedAt·credentials} 로 올린다 — 시각은 서버에 있는 그 레코드보다 뒤다', async () => {
    const team = acmeTeam(fake);
    // 시계가 빠른 내 다른 기기가 먼저 썼다.
    fake.writeMine(team, 'hostCredentials', 'acme-app', { id: 'acme-app', updatedAt: AHEAD, credentials: { password: 'old' } }, AHEAD, DEK);
    const h = createHarness(fake);
    await h.start();
    expect(h.state().teamSecrets[team.id]?.hostCredentials['acme-app']).toMatchObject({ password: 'old' });

    await h.teams.updateHostCredentials(team.id, 'acme-app', current => ({ ...current, password: 'new' }));
    await waitUntil('it is uploaded', () => mineCredentials(team)[0]?.credentials.password === 'new');

    const [uploaded] = mineCredentials(team);
    expect(uploaded).toEqual({ id: 'acme-app', updatedAt: expect.any(String), credentials: expect.objectContaining({ password: 'new' }) });
    expect(Date.parse(uploaded.updatedAt)).toBeGreaterThan(Date.parse(AHEAD));
    expect(fake.server.mineRecord(team.id, fake.userId, 'hostCredentials', 'acme-app')?.updated_at).toBe(uploaded.updatedAt);
    expect(JSON.parse(mockKeychainStore.get(TEAM_SECRETS_SERVICE) ?? '{}')[team.id]?.hostCredentials['acme-app']).toMatchObject({
      password: 'new',
    });
  });

  it('시계 빠른 내 다른 기기가 지운 것을 다시 두면 그 지움보다 뒤로 적어 남는다 — 앱을 다시 켜 받기 전에 둬도 같다', async () => {
    const team = acmeTeam(fake);
    fake.writeMine(team, 'hostCredentials', 'acme-app', { id: 'acme-app', updatedAt: T0, credentials: { password: 'x' } }, T0, DEK);
    const first = createHarness(fake);
    await first.start();
    fake.writeMine(team, 'hostCredentials', 'acme-app', null, AHEAD, DEK, { deleted: true });
    fake.writeMine(team, 'hostPrefs', 'acme-bastion', null, AHEAD, DEK, { deleted: true });
    await waitUntil(
      'the deletions arrive',
      () =>
        !first.state().teamSecrets[team.id]?.hostCredentials['acme-app'] &&
        !vaultOf(first, team.id)!.hostPrefs.some(prefs => prefs.id === 'acme-bastion'),
    );
    first.stop();

    // 앱을 다시 켰다 — 받기 전에 다시 둔다(받은 지움의 시각은 저장한 내 칸 위치에 남아 있다).
    const again = createHarness(fake, { state: first.state() });
    await again.teams.updateHostCredentials(team.id, 'acme-app', current => ({ ...current, password: 'again' }));
    again.teams.updateHostPrefs(team.id, 'acme-bastion', prefs => ({ ...prefs, favorite: true }));
    await again.start();
    await waitUntil(
      'both are on the server',
      () =>
        mineCredentials(team)[0]?.credentials.password === 'again' &&
        minePrefs(team).some(prefs => prefs.id === 'acme-bastion' && prefs.favorite === true),
    );

    // 다음 받기 뒤에도 남는다.
    again.sync.wake('foreground');
    await again.settle();
    expect(again.state().teamSecrets[team.id]?.hostCredentials['acme-app']).toMatchObject({ password: 'again' });
    expect(vaultOf(again, team.id)!.hostPrefs.find(prefs => prefs.id === 'acme-bastion')?.favorite).toBe(true);
    for (const [kind, id] of [
      ['hostCredentials', 'acme-app'],
      ['hostPrefs', 'acme-bastion'],
    ]) {
      const record = fake.server.mineRecord(team.id, fake.userId, kind, id)!;
      expect(record.deleted_at).toBeNull();
      expect(Date.parse(record.updated_at)).toBeGreaterThan(Date.parse(AHEAD));
    }
  });

  it('올리다 팀에서 빠졌으면(404) 그 팀을 지운다', async () => {
    const team = acmeTeam(fake);
    const h = createHarness(fake);
    await h.start();
    // 서버에서 빠졌다 — 팀 목록이 바뀌었다는 신호보다 내 칸 올리기가 먼저 닿는다.
    fake.server.teams.get(team.id)!.members.delete(fake.userId);
    h.teams.updateHostPrefs(team.id, 'acme-app', prefs => ({ ...prefs, favorite: true }));

    await waitUntil('the team goes', () => !vaultOf(h, team.id));
    expect(h.forgotten.map(entry => entry.teamId)).toEqual([team.id]);
    expect(h.state().teamSecrets[team.id]).toBeUndefined();
  });

  it('다른 기기에서 동기화 암호를 바꿨으면(볼트 세대가 달라 409) 내 칸을 올리지 않고 루프가 멈춘다', async () => {
    const team = acmeTeam(fake);
    const h = createHarness(fake);
    await h.start();
    fake.server.users.get(fake.userId)!.epoch = EPOCH + 1;

    h.teams.updateHostPrefs(team.id, 'acme-app', prefs => ({ ...prefs, favorite: true }));

    await waitUntil('the loop stops', () => h.stops.length > 0);
    expect(h.stops[0]).toMatchObject({ reason: 'keyChanged' });
    expect(minePrefs(team).some(prefs => prefs.id === 'acme-app')).toBe(false);
  });
});

describe('폰 팀 동기화 — 팀 기록 올리기', () => {
  const originalFetch = globalThis.fetch;
  let fake: FakeSync;
  const line = (id: string) => ({ id, createdAt: T1, body: { v: 1, phase: 'start' } as { v: number } });

  beforeEach(() => {
    mockKeychainStore.clear();
    fake = installFakeSync();
  });

  afterEach(() => {
    for (const h of harnesses.splice(0)) {
      h.stop();
    }
    globalThis.fetch = originalFetch;
  });

  it('그 팀 키로 잠가 올리고, 데스크톱이 같은 키로 풀면 같은 줄이다', async () => {
    const team = acmeTeam(fake);
    const h = createHarness(fake);
    await h.start();

    await expect(h.teams.sendTeamEvents(team.id, [line('e1')])).resolves.toBe('sent');

    const [event] = h.events.get(team.id)!;
    expect(event).toMatchObject({ id: 'e1', createdAt: T1 });
    expect(openTeamEventBody(toByteArray(team.dekBase64), team.id, 'e1', event.payload)).toEqual({ v: 1, phase: 'start' });
  });

  it('팀을 아직 열지 않았거나 루프가 멈췄으면(뒤로 감·잠김) not-open 이고 아무것도 보내지 않는다', async () => {
    const team = acmeTeam(fake);
    const h = createHarness(fake);
    await expect(h.teams.sendTeamEvents(team.id, [line('e1')])).resolves.toBe('not-open');
    await h.start();
    h.stop();
    await expect(h.teams.sendTeamEvents(team.id, [line('e2')])).resolves.toBe('not-open');
    expect(h.events.size).toBe(0);
  });

  it('팀에서 빠졌으면(404) gone 이고, 그 팀을 지우기 직전 그 팀 호스트를 알린다', async () => {
    const team = acmeTeam(fake);
    const h = createHarness(fake);
    await h.start();
    h.eventsAnswer = { status: 404, body: { code: 'team_not_found' } };

    await expect(h.teams.sendTeamEvents(team.id, [line('e1')])).resolves.toBe('gone');

    expect(vaultOf(h, team.id)).toBeUndefined();
    expect(h.forgotten).toEqual([{ teamId: team.id, hostIds: ['acme-app', 'acme-bastion'] }]);
  });

  it('받을 수 없다는 답(400)은 rejected, 앞단 본문 한도(코드 없는 413)는 too-large, 팀 기록을 모르는 서버면 unsupported, 끊기면 던진다', async () => {
    const team = acmeTeam(fake);
    const h = createHarness(fake);
    await h.start();

    h.eventsAnswer = { status: 400, body: { error: 'bad batch' } };
    await expect(h.teams.sendTeamEvents(team.id, [line('e1')])).resolves.toBe('rejected');
    h.eventsAnswer = { status: 413, body: '<html>413 Request Entity Too Large</html>' };
    await expect(h.teams.sendTeamEvents(team.id, [line('e2')])).resolves.toBe('too-large');
    h.eventsAnswer = 'offline';
    await expect(h.teams.sendTeamEvents(team.id, [line('e3')])).rejects.toThrow('Network request failed');
    h.eventsAnswer = 'accept';
    await expect(h.teams.sendTeamEvents(team.id, [line('e4')])).resolves.toBe('sent');
    expect(h.events.get(team.id)!.map(event => event.id)).toEqual(['e4']);
    h.stop();

    const before = fake.requests.length;
    const old = createHarness(fake, { historySupported: false });
    await old.start();
    await expect(old.teams.sendTeamEvents(team.id, [line('e5')])).resolves.toBe('unsupported');
    expect(fake.requests.slice(before).some(request => request.path.endsWith('/events'))).toBe(false);
  });
});

// ── 스토어째 — 배관 ───────────────────────────────────────────────────────────────

function e2eeSession(): AuthSession {
  return {
    user: { id: 'user-1', email: 'member@example.com' },
    tokens: {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresInSeconds: 900,
    },
    vaultBootstrap: {
      version: 2,
      wrappedDekBase64: wrapVaultDek(PERSONAL_DEK, randomBytes(32)),
      epoch: EPOCH,
      dekVerifierBase64: computeVaultDekVerifier(PERSONAL_DEK),
      kdf: createVaultKdfDescriptor(),
    },
    offlineLease: {
      token: 'offline-token',
      issuedAt: '2026-11-20T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      verificationPublicKeyPem: 'public-key',
    },
    syncServerTime: '2026-11-20T00:00:00.000Z',
  } as AuthSession;
}

/** 로그인했고 볼트가 풀린 채로 앱을 켠다(비밀값 복원도 끝남). keepRuntime 이면 앞서 켠 것(팀 기록 지켜보기)을 그대로 둔다. */
function bootUnlocked(options?: { keepRuntime?: boolean }): void {
  if (!options?.keepRuntime) {
    resetMobileStoreRuntimeForTests();
  }
  const session = e2eeSession();
  const bootstrap = session.vaultBootstrap as { wrappedDekBase64: string; kdf: ReturnType<typeof createVaultKdfDescriptor> };
  useMobileAppStore.setState({
    hydrated: true,
    bootstrapping: false,
    authGateResolved: true,
    secureStateReady: true,
    auth: { status: 'authenticated', session, offline: null, errorMessage: null },
    vault: {
      status: 'unlocked',
      dekBase64: DEK,
      wrappedDekBase64: bootstrap.wrappedDekBase64,
      kdf: bootstrap.kdf,
      epoch: EPOCH,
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
    changes: [],
    syncPosition: null,
    sessions: [],
    sftpSessions: [],
    sftpTransfers: [],
    remoteDesktopSessions: [],
  } as Partial<ReturnType<typeof useMobileAppStore.getState>>);
}

/**
 * 서버 기다리기(enterServerWait) 모양 — 앱을 켤 때 서버가 세션을 확인해 주지 못했고 오프라인으로 쓸 기간도 끝났다. 로그인 화면을
 * 띄우되 서버가 돌아오면 다시 붙으려고 계정의 것(팀 것까지)을 남겨 둔다. 화면에서 서버 주소를 바꿀 수 있는 것은 로그인 화면뿐이다.
 */
function enterServerWaitShape(): void {
  useMobileAppStore.setState({
    auth: { ...createUnauthenticatedState(), errorMessage: '다시 로그인이 필요합니다.' },
  });
}

/** 앱 저장소(AsyncStorage 흉내)에 지금 남아 있는 것 — 쓰고 지운 순서대로 따라간다. */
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

/** 앱 저장소의 그 키에 마지막으로 한 일 — 썼으면 그 값, 지웠으면 null, 손대지 않았으면 undefined. */
function lastStored(key: string): string | null | undefined {
  const stored = storedNow();
  if (stored.has(key)) {
    return stored.get(key);
  }
  const touched = [
    ...(AsyncStorage.setItem as jest.Mock).mock.calls,
    ...(AsyncStorage.removeItem as jest.Mock).mock.calls,
  ].some(call => call[0] === key);
  return touched ? null : undefined;
}

async function settleUntil(what: string, predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting: ${what}`);
    }
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
    });
  }
}

const store = () => useMobileAppStore.getState();

describe('폰 팀 동기화 — 스토어 배관', () => {
  const originalFetch = globalThis.fetch;
  let fake: FakeSync;
  let team: FakeTeam;
  /** 팀 기록 올리기가 받은 줄(팀마다). */
  let uploaded: Map<string, Array<{ id: string; createdAt: string; payload: string }>>;
  let eventsOffline = false;
  /** 감시 요청마다 끊는 신호 — 뒤로 가면 끊겨야 한다. */
  let watchSignals: Array<AbortSignal | null | undefined>;

  const routes: FakeRoute = (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.pathname === '/auth/logout') {
      return jsonResponse({});
    }
    if (url.pathname === '/auth/refresh') {
      return jsonResponse({ error: '세션이 만료되었습니다.', code: 'auth_expired' }, 401);
    }
    if (url.pathname === '/auth/vault/reset' && method === 'POST') {
      return jsonResponse({ epoch: EPOCH + 1 });
    }
    if (url.pathname === '/sync/watch') {
      watchSignals.push(init?.signal);
      return undefined;
    }
    const events = /^\/teams\/([^/]+)\/events$/.exec(url.pathname);
    if (events && method === 'POST') {
      if (eventsOffline) {
        throw new TypeError('Network request failed');
      }
      const teamId = decodeURIComponent(events[1]);
      const body = JSON.parse(String(init?.body)) as {
        events: Array<{ id: string; createdAt: string; payload: string }>;
      };
      const list = uploaded.get(teamId) ?? [];
      for (const event of body.events) {
        if (!list.some(item => item.id === event.id)) {
          list.push(event);
        }
      }
      uploaded.set(teamId, list);
      return jsonResponse({ accepted: body.events.length }, 202);
    }
    return undefined;
  };

  beforeEach(() => {
    mockKeychainStore.clear();
    jest.clearAllMocks();
    uploaded = new Map();
    eventsOffline = false;
    watchSignals = [];
    fake = installFakeSync({ routes });
    team = acmeTeam(fake);
  });

  afterEach(() => {
    resetMobileStoreRuntimeForTests();
    globalThis.fetch = originalFetch;
  });

  async function syncTeams(): Promise<void> {
    await act(async () => {
      await store().syncNow();
    });
    await settleUntil('the team arrives', () => store().teamVaults[0]?.hosts.length === 2);
    await settleUntil('team secrets are kept', () => mockKeychainStore.has(TEAM_SECRETS_SERVICE));
  }

  it('개인과 함께 팀을 받고, 팀 호스트 별표는 내 칸으로만 올라간다 — 개인 올리기에는 팀 것이 없다', async () => {
    bootUnlocked();
    await syncTeams();
    expect(store().teamVaults[0]).toMatchObject({ id: team.id, state: 'ready' });

    await act(async () => {
      await store().saveHost({
        label: 'mine',
        hostname: 'mine.example.com',
        port: 22,
        username: 'me',
        authType: 'password',
        groupName: null,
        credentials: { password: 'mine-pw' },
      } as Parameters<ReturnType<typeof store>['saveHost']>[0]);
      await store().toggleHostFavorite('acme-app');
    });
    await settleUntil(
      'both are uploaded',
      () =>
        fake.count('POST', '/sync') > 0 &&
        fake.mine<TeamHostPrefsRecord>(team, 'hostPrefs', DEK).some(prefs => prefs.id === 'acme-app' && prefs.favorite === true),
    );

    const pushedPersonal = fake.requests
      .filter(request => request.method === 'POST' && request.path === '/sync')
      .flatMap(request => Object.values(request.body as Record<string, SyncRecord[]>).flat().map(record => record.id));
    expect(pushedPersonal.length).toBeGreaterThan(0);
    expect(pushedPersonal.some(id => id.startsWith('acme-'))).toBe(false);
    expect(store().hosts.map(host => host.label)).toEqual(['mine']);
  });

  // 앱 상태는 한 키에 한 값으로 쓴다. 팀 칸까지 넣으면 큰 팀에서 2MB 를 넘어 안드로이드가 다시 켤 때 못 읽었다.
  it('팀 칸은 앱 상태 값에 넣지 않고 팀마다 따로 남긴다 — 비밀값은 어디에도 남기지 않는다', async () => {
    bootUnlocked();
    await syncTeams();
    await settleUntil('the team vault is stored', () => storedNow().has(TEAM_VAULTS_INDEX_KEY));

    const persisted = useMobileAppStore.persist.getOptions().partialize?.(store()) as Record<string, unknown>;
    expect(persisted).not.toHaveProperty('teamVaults');
    expect(persisted).not.toHaveProperty('teamSecrets');
    const stored = storedNow();
    const reread = await createTeamVaultStore({
      getItem: async key => stored.get(key) ?? null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    }).load();
    expect(reread).toEqual(store().teamVaults);
    const teamValues = [...stored]
      .filter(([key]) => key.startsWith('dolgate-mobile-team-vault'))
      .map(([, value]) => value)
      .join('\n');
    expect(teamValues).toContain('acme-bastion');
    expect(teamValues).not.toContain('team-pw');
  });

  it('로그아웃하면 팀 것도 지운다', async () => {
    bootUnlocked();
    await syncTeams();

    await act(async () => {
      await store().logout();
    });

    expect(store().teamVaults).toEqual([]);
    expect(store().teamSecrets).toEqual({});
    expect(mockKeychainStore.has(TEAM_SECRETS_SERVICE)).toBe(false);
  });

  it('서버 기다리기(로그인 화면)에서 서버 주소를 바꾸면 남겨 둔 팀 것도 지운다 — 팀 칸·팀 비밀값·키체인·팀마다 나눠 둔 칸', async () => {
    bootUnlocked();
    await syncTeams();
    await settleUntil('the team vault is stored', () => storedNow().has(TEAM_VAULTS_INDEX_KEY));
    act(() => {
      useMobileAppStore.setState({ teamAwsKeyRejections: { 'acme-aws': true } });
      enterServerWaitShape();
    });

    await act(async () => {
      await store().updateSettings({ serverUrl: 'https://other.example.com' });
    });

    expect(store().settings.serverUrl).toBe('https://other.example.com');
    expect(store().auth.status).toBe('unauthenticated');
    expect(store().teamVaults).toEqual([]);
    expect(store().teamSecrets).toEqual({});
    expect(store().teamAwsKeyRejections).toEqual({});
    expect(mockKeychainStore.has(TEAM_SECRETS_SERVICE)).toBe(false);
    const teamVaultKeys = () => [...storedNow().keys()].filter(key => key.startsWith('dolgate-mobile-team-vault:'));
    await settleUntil('the per-team values go', () => teamVaultKeys().length === 0);
    const stored = storedNow();
    const reread = await createTeamVaultStore({
      getItem: async key => stored.get(key) ?? null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    }).load();
    expect(reread).toEqual([]);
  });

  it('볼트를 초기화하면 팀 것도 지운다', async () => {
    bootUnlocked();
    await syncTeams();

    await act(async () => {
      await store().resetVault();
    });

    expect(store().vault.status).toBe('setup-required');
    expect(store().teamVaults).toEqual([]);
    expect(store().teamSecrets).toEqual({});
    expect(mockKeychainStore.has(TEAM_SECRETS_SERVICE)).toBe(false);
  });

  it('세션이 만료되면 팀 것도 지운다', async () => {
    bootUnlocked();
    await syncTeams();

    fake.server.revoked.add(fake.userId);
    await act(async () => {
      await store().syncNow();
    });
    await settleUntil('team secrets go', () => !mockKeychainStore.has(TEAM_SECRETS_SERVICE));

    expect(store().auth.status).not.toBe('authenticated');
    expect(store().teamVaults).toEqual([]);
    expect(store().teamSecrets).toEqual({});
  });

  it('다시 켤 때 남겨 둔 팀 칸에 키체인의 팀 비밀값을 채운다', async () => {
    bootUnlocked();
    await syncTeams();
    const persistedVaults = store().teamVaults;

    // 앱을 다시 켠다 — 앱 저장소의 팀 칸은 남고, 비밀값은 키체인에만 있다.
    bootUnlocked();
    useMobileAppStore.setState({ teamVaults: persistedVaults, secureStateReady: false });
    await act(async () => {
      store().ensureSecureStateRestored();
    });
    await settleUntil('team secrets are restored', () => Boolean(store().teamSecrets[team.id]));

    expect(store().teamSecrets[team.id]?.secretsByRef['acme-secret']?.password).toBe('team-pw');
  });

  it('앱이 뒤로 가면 루프를 멈춰 감시를 끊고, 앞으로 오면 다시 맞춘다', async () => {
    // 서버가 감시를 오래 붙든다(실제 서버처럼) — 뒤로 갈 때 감시가 열려 있다.
    fake.server.options.holdMs = 10_000;
    const appStateSpy = jest.spyOn(AppState, 'addEventListener');
    bootUnlocked();
    await syncTeams();
    // 첫 감시는 팀 목록 표식을 배우느라 바로 답이 온다 — 그다음 감시가 서버에서 기다린다.
    await settleUntil('a watch is held', () => watchSignals.length >= 2 && watchSignals.at(-1)?.aborted === false);
    const onChange = appStateSpy.mock.calls.find(([event]) => event === 'change')?.[1] as
      | ((state: string) => void)
      | undefined;
    expect(onChange).toBeDefined();
    const appState = AppState as unknown as { currentState: unknown };
    const currentState = appState.currentState;
    try {
      appState.currentState = 'background';
      await act(async () => {
        onChange?.('background');
      });
      // 기다리던 감시(마지막 것)가 끊긴다.
      await settleUntil('the watch is cut', () => watchSignals.at(-1)?.aborted === true);
      const watchesInBackground = watchSignals.length;
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
      });
      expect(watchSignals).toHaveLength(watchesInBackground);

      // 뒤에 있는 동안 다른 멤버가 고쳤다 — 앞으로 오면 받는다.
      fake.writeTeam(team, 'hosts', 'acme-bastion', sshHost('acme-bastion', 'jump'), T1);
      appState.currentState = 'active';
      await act(async () => {
        onChange?.('active');
      });
      await settleUntil('the edit arrives', () => store().teamVaults[0]?.hosts.some(host => host.label === 'jump') === true);
    } finally {
      appState.currentState = currentState;
      appStateSpy.mockRestore();
    }
  });

  describe('팀 기록', () => {
    const NOTICE = '팀에서 빠져 이 연결을 닫았습니다.';
    const CONNECTED_AT = '2026-11-20T01:00:00.000Z';

    /** 앱을 켤 때처럼 팀 기록을 지켜보게 한 뒤(저장된 로그인이 없어 계정 칸은 한 번 비워진다) 풀린 볼트로 팀을 받는다. */
    async function bootWithTeamHistory(): Promise<void> {
      resetMobileStoreRuntimeForTests();
      await act(async () => {
        await store().initializeApp();
      });
      for (let index = 0; index < 10; index += 1) {
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 0));
        });
      }
      bootUnlocked({ keepRuntime: true });
      await syncTeams();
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
    function teamLines() {
      return (uploaded.get(team.id) ?? []).map(event =>
        openTeamEventBody<{
          v: number;
          phase: string;
          client: string;
          record: { id: string; kind: string; metadata: Record<string, unknown> };
        }>(toByteArray(team.dekBase64), team.id, event.id, event.payload),
      );
    }

    it('팀 호스트 접속의 시작·끝이 그 팀 키로 올라간다 — 개인 호스트 것은 없다', async () => {
      await bootWithTeamHistory();
      act(() => {
        useMobileAppStore.setState({
          sessions: [terminal('t-team', 'acme-app', 'connected'), terminal('t-mine', 'mine', 'connected')],
        });
      });
      act(() => {
        useMobileAppStore.setState({
          sessions: [terminal('t-team', 'acme-app', 'closed'), terminal('t-mine', 'mine', 'closed')],
        });
      });
      await settleUntil('both lines go up', () => (uploaded.get(team.id)?.length ?? 0) >= 2);

      const lines = teamLines();
      expect(lines.map(item => item.phase)).toEqual(['start', 'end']);
      expect(lines.every(item => item.client === 'mobile')).toBe(true);
      expect(lines[0]?.record.id).toBe(lines[1]?.record.id);
      expect(lines[0]?.record.metadata).toMatchObject({ hostId: 'acme-app', hostLabel: 'app', status: 'connected' });
      expect(lines[1]?.record.metadata).toMatchObject({ status: 'closed' });
    });

    it('팀에서 빠지면 그 팀 호스트의 연결(터미널·SFTP·원격 데스크톱)을 닫고 까닭을 남긴다 — 개인 호스트 것은 그대로다', async () => {
      await bootWithTeamHistory();
      act(() => {
        useMobileAppStore.setState({
          sessions: [
            terminal('t-team', 'acme-app', 'connected'),
            // 앱 전환으로 끊겨 다시 붙기를 기다리던 것도 닫는다(다시 붙지 않게).
            { ...(terminal('t-dropped', 'acme-bastion', 'error') as object), disconnectReason: 'dropped' } as never,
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
          ] as never,
        });
      });
      const writesBefore = (AsyncStorage.setItem as jest.Mock).mock.calls.length;

      fake.server.removeMember(team.id, fake.userId);
      await settleUntil(
        'the team connections close',
        () => store().remoteDesktopSessions.find(item => item.id === 'd-team')?.status === 'error',
      );

      // 그 팀에는 더 올릴 수 없다 — 닫은 연결의 끝 줄을 대기열에 남기지 않는다.
      const historyWrites = (AsyncStorage.setItem as jest.Mock).mock.calls
        .slice(writesBefore)
        .filter(([key]) => key === 'dolgate-mobile-team-history');
      expect(historyWrites.some(([, value]) => String(value).includes('"end"'))).toBe(false);
      const state = store();
      expect(state.teamVaults).toEqual([]);
      const byId = (id: string) => state.sessions.find(item => item.id === id);
      expect(byId('t-team')).toMatchObject({ status: 'error', errorMessage: NOTICE });
      expect(byId('t-dropped')).toMatchObject({ status: 'error', errorMessage: NOTICE });
      expect(byId('t-dropped')?.disconnectReason).toBeUndefined();
      expect(byId('t-mine')?.status).toBe('connected');
      expect(state.sftpSessions[0]).toMatchObject({ status: 'error', errorMessage: NOTICE });
      expect(state.remoteDesktopSessions[0]).toMatchObject({ status: 'error', errorMessage: NOTICE });
    });

    it('로그아웃하면 열린 팀 호스트 연결의 끝 줄까지 올린 뒤 정리한다', async () => {
      await bootWithTeamHistory();
      act(() => {
        useMobileAppStore.setState({ sessions: [terminal('t-team', 'acme-app', 'connected')] });
      });

      await act(async () => {
        await store().logout();
      });

      const lines = teamLines();
      expect(lines.map(item => item.phase)).toEqual(['start', 'end']);
      expect(lines[1]?.record.metadata).toMatchObject({ status: 'closed', disconnectReason: null });
      expect(store().auth.status).toBe('unauthenticated');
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
        useMobileAppStore.setState({ sftpSessions: [sftp('s-team', 'acme-app')] });
      });

      await act(async () => {
        await store().createSftpDirectory('s-team', 'logs');
      });
      await act(async () => {
        await expect(store().createSftpDirectory('s-team', 'secret')).rejects.toThrow('Permission denied');
      });
      await act(async () => {
        await store().renameSftpEntry('s-team', '/home/ops/a.txt', 'b.txt');
        await store().chmodSftpEntry('s-team', '/home/ops/b.txt', '640');
        await store().deleteSftpEntries('s-team', ['/home/ops/old-1.log', '/home/ops/old-2.log']);
      });
      await act(async () => {
        await store().logout();
      });

      const end = teamLines().find(item => item.phase === 'end');
      expect(end?.record.kind).toBe('sftp-lifecycle');
      expect(end?.record.metadata).toMatchObject({
        mkdirCount: 1,
        renameCount: 1,
        chmodCount: 1,
        deleteCount: 2,
        errorCount: 1,
      });
    });

    /** 연결을 하나 열고(시작 줄을 못 올림) 대기열에 남을 때까지 기다린다. */
    async function openWhileEventsOffline(): Promise<void> {
      await bootWithTeamHistory();
      eventsOffline = true;
      act(() => {
        useMobileAppStore.setState({ sessions: [terminal('t-team', 'acme-app', 'connected')] });
      });
      await settleUntil('the start line waits', () => typeof lastStored('dolgate-mobile-team-history') === 'string');
      expect(lastStored('dolgate-mobile-team-history')).toContain('"start"');
    }

    it('로그아웃 때 못 올린 팀 기록은 버린다(오프라인) — 다음 계정으로 가지 않는다', async () => {
      await openWhileEventsOffline();

      await act(async () => {
        await store().logout();
      });
      await settleUntil('the queue goes', () => lastStored('dolgate-mobile-team-history') === null);

      expect(uploaded.size).toBe(0);
      expect(lastStored('dolgate-mobile-team-history-open') ?? null).toBeNull();
    });

    it('서버 기다리기에서 서버 주소를 바꾸면 못 올린 팀 기록도 버린다 — 호스트가 다 지워진 팀 것까지', async () => {
      await openWhileEventsOffline();
      // 연결이 끝났다(끝 줄도 못 올림). 그 뒤 팀의 호스트가 다 지워졌고, 앱을 다시 켰는데 서버가 답하지 않는다(서버 기다리기).
      act(() => {
        useMobileAppStore.setState({ sessions: [terminal('t-team', 'acme-app', 'closed')] });
      });
      await settleUntil('the end line waits', () => String(lastStored('dolgate-mobile-team-history')).includes('"end"'));
      act(() => {
        useMobileAppStore.setState(state => ({
          teamVaults: state.teamVaults.map(vault => ({ ...vault, hosts: [] })),
        }));
        enterServerWaitShape();
      });

      await act(async () => {
        await store().updateSettings({ serverUrl: 'https://other.example.com' });
      });
      await settleUntil('the queue goes', () => lastStored('dolgate-mobile-team-history') === null);

      expect(uploaded.size).toBe(0);
      expect(lastStored('dolgate-mobile-team-history-open') ?? null).toBeNull();
    });

    it('세션이 만료되면 못 올린 팀 기록도 버린다', async () => {
      await openWhileEventsOffline();

      fake.server.revoked.add(fake.userId);
      await act(async () => {
        await store().syncNow();
      });
      await settleUntil('the queue goes', () => lastStored('dolgate-mobile-team-history') === null);

      expect(store().auth.status).not.toBe('authenticated');
      expect(lastStored('dolgate-mobile-team-history-open') ?? null).toBeNull();
    });
  });
});
