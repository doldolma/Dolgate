import { act } from 'react-test-renderer';
import type {
  AuthSession,
  AuthState,
  GroupRecord,
  HostRecord,
  KnownHostRecord,
  LoadedManagedSecretPayload,
  SshHostRecord,
} from '@dolssh/shared-core';
import {
  computeVaultDekVerifier,
  createTeamDek,
  createVaultKdfDescriptor,
  wrapTeamDek,
  type TeamHostPrefsRecord,
} from '@dolssh/shared-core';
import { toByteArray } from 'base64-js';
import { Buffer } from 'buffer';
import {
  buildKnownHostRecord,
  createDefaultMobileSettings,
  createDefaultSyncStatus,
  encodeEncryptedPayload,
  mergePromptedSecrets,
  openSyncRecord,
} from '../src/lib/mobile';
import { fromByteArray } from 'base64-js';
import { APP_VERSION } from '../src/lib/app-metadata';
import {
  resetMobileStoreRuntimeForTests,
  useMobileAppStore,
} from '../src/store/useMobileAppStore';
import {
  installFakeSync,
  jsonResponse,
  type FakeRoute,
  type FakeSync,
} from '../test-support/fake-sync';

/*
 * 폰 동기화 루프 — 실제 스토어를 가짜 동기화 서버(services/sync-api 규칙 흉내)에 붙여 본다. 처음 맞추기는 받기부터, 고친 것은
 * '서버에 있는 시각' 표로 세어 올리고, 다시 켜면 저장한 위치에서 바뀐 것만 받는다.
 */

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => null),
  removeItem: jest.fn(async () => null),
  clear: jest.fn(async () => null),
}));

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

const DEK_BASE64 = Buffer.alloc(32, 9).toString('base64');
const KDF = createVaultKdfDescriptor();
const EPOCH = 1;
const T0 = '2026-11-01T00:00:00.000Z';
const T1 = '2026-11-01T01:00:00.000Z';

function e2eeSession(): AuthSession {
  return {
    user: { id: 'user-1', email: 'phone@example.com' },
    tokens: {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresInSeconds: 900,
    },
    vaultBootstrap: {
      version: 2,
      wrappedDekBase64: 'wrapped-dek',
      epoch: EPOCH,
      wrapRevision: 0,
      dekVerifierBase64: computeVaultDekVerifier(toByteArray(DEK_BASE64)),
      kdf: KDF,
    },
    offlineLease: {
      token: 'offline-token',
      issuedAt: '2026-11-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      verificationPublicKeyPem: 'public-key',
    },
    syncServerTime: '2026-11-01T00:00:00.000Z',
  } as AuthSession;
}

function authenticated(session: AuthSession): AuthState {
  return { status: 'authenticated', session, offline: null, errorMessage: null };
}

type Store = ReturnType<typeof useMobileAppStore.getState>;

/** 앱을 켠다 — 계정·볼트는 이미 정해졌고(잠금 풀림) 비밀값 복원도 끝난 상태. 넘긴 것만 바꾸고 나머지는 지금 그대로 둔다. */
function bootApp(overrides: Partial<Store> = {}): void {
  resetMobileStoreRuntimeForTests();
  useMobileAppStore.setState({
    hydrated: true,
    bootstrapping: false,
    authGateResolved: true,
    secureStateReady: true,
    auth: authenticated(e2eeSession()),
    vault: {
      status: 'unlocked',
      dekBase64: DEK_BASE64,
      wrappedDekBase64: 'wrapped-dek',
      kdf: KDF,
      epoch: EPOCH,
      wrapRevision: 0,
    },
    ...overrides,
  } as Partial<Store>);
}

function freshState(): Partial<Store> {
  return {
    settings: createDefaultMobileSettings(),
    syncStatus: createDefaultSyncStatus(),
    hosts: [],
    groups: [],
    knownHosts: [],
    awsProfiles: [],
    tailnets: [],
    snippets: [],
    secretsByRef: {},
    secretMetadata: [],
    syncOutbox: [],
    syncPosition: null,
    teamVaults: [],
    teamSecrets: {},
    sessions: [],
  };
}

function ssh(id: string, label: string, updatedAt: string, extra: Partial<SshHostRecord> = {}): SshHostRecord {
  return {
    id,
    kind: 'ssh',
    label,
    hostname: `${id}.example.com`,
    port: 22,
    username: 'ubuntu',
    authType: 'password',
    groupName: null,
    createdAt: T0,
    updatedAt,
    ...extra,
  } as SshHostRecord;
}

async function sync(): Promise<void> {
  await act(async () => {
    await useMobileAppStore.getState().syncNow();
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await useMobileAppStore.getState().flushSyncOutbox();
  });
}

async function waitUntil(what: string, predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting: ${what}`);
    }
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
    });
  }
}

const localHost = (id: string) => useMobileAppStore.getState().hosts.find(host => host.id === id);

describe('폰 동기화 루프', () => {
  const originalFetch = globalThis.fetch;
  let fake: FakeSync;
  let offline = false;
  let refreshes = 0;

  const routes: FakeRoute = url => {
    if (offline) {
      throw new TypeError('Network request failed');
    }
    if (url.pathname === '/auth/refresh') {
      refreshes += 1;
      return jsonResponse({ ...e2eeSession(), tokens: { ...e2eeSession().tokens, accessToken: `fresh-${refreshes}` } });
    }
    return undefined;
  };

  beforeEach(() => {
    mockKeychainStore.clear();
    offline = false;
    refreshes = 0;
    fake = installFakeSync({ routes });
    fake.server.users.get('user-1')!.epoch = EPOCH;
    bootApp(freshState());
  });

  afterEach(() => {
    resetMobileStoreRuntimeForTests();
    globalThis.fetch = originalFetch;
  });

  it('처음 맞출 때 받기부터 하고, 서버와 같은 것을 다시 올리지 않는다', async () => {
    fake.writePersonal('hosts', 'h1', ssh('h1', 'from desktop', T0), T0, DEK_BASE64);
    fake.writePersonal('groups', 'g1', { id: 'g1', path: 'work', createdAt: T0, updatedAt: T0 }, T0, DEK_BASE64);
    fake.writePersonal(
      'secrets',
      'secret-1',
      { secretRef: 'secret-1', label: 'db', password: 'hunter2', updatedAt: T0 },
      T0,
      DEK_BASE64,
    );

    await sync();

    const state = useMobileAppStore.getState();
    expect(state.hosts.map(host => host.label)).toEqual(['from desktop']);
    expect(state.groups.map((group: GroupRecord) => group.path)).toEqual(['work']);
    expect(state.secretsByRef['secret-1']?.password).toBe('hunter2');
    expect(state.syncStatus.status).toBe('ready');
    expect(state.syncPosition).toMatchObject({ appVersion: APP_VERSION, cursor: { revision: 3, epoch: EPOCH } });
    const pulls = fake.requests.filter(request => request.method === 'GET' && request.path === '/sync');
    expect(pulls[0].search).toBe(`?since=&epoch=${EPOCH}`);
    expect(fake.count('POST', '/sync')).toBe(0);
  });

  // 안드로이드 기본 HTTP 캐시(OkHttp)가 옛 서버(v1.9.4 전)에서 저장한 응답에 제 ETag 를 붙여 304 를 받고, 그 옛 본문을
  // 200 인 척 넘기지 못하게 한다 — 받기·감시 같은 GET 은 모두 캐시를 건너뛴다.
  it('개발자 모드가 꺼진 폰은 팀을 묻지 않고 감시도 개인 것만 기다리며, 켜면 바로 묻기 시작한다', async () => {
    // 실제 서버처럼 바뀐 것이 없으면 감시를 오래 붙든다 — 켤 때 루프를 깨우지 않으면 그동안 팀을 묻지 않는다.
    fake = installFakeSync({ routes, serverOptions: { holdMs: 10_000 } });
    fake.server.users.get('user-1')!.epoch = EPOCH;
    bootApp({ ...freshState(), settings: { ...createDefaultMobileSettings(), developerMode: false } });

    await sync();
    await waitUntil('the watch starts', () => fake.requests.some(request => request.path === '/sync/watch'));
    expect(fake.requests.filter(request => request.path === '/teams' || request.path.startsWith('/teams/'))).toEqual([]);
    expect(
      fake.requests.filter(request => request.path === '/sync/watch' && request.search.includes('teams=')),
    ).toEqual([]);

    await act(async () => {
      await useMobileAppStore.getState().updateSettings({ developerMode: true });
    });
    await waitUntil('teams are asked for', () => fake.requests.some(request => request.path === '/teams'), 2_000);
  });

  it('받기 요청은 플랫폼 HTTP 캐시를 건너뛴다', async () => {
    const gets: Array<Record<string, string>> = [];
    fake.routes = (url, init) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'GET' && url.pathname !== '/api/info') {
        gets.push((init?.headers ?? {}) as Record<string, string>);
      }
      return routes(url, init);
    };

    await sync();

    expect(gets.length).toBeGreaterThan(0);
    expect(gets.every(headers => headers['Cache-Control'] === 'no-cache')).toBe(true);
  });

  it('고친 호스트는 올라가고, 다음 판에는 다시 올리지 않는다', async () => {
    await sync();
    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        label: 'new box',
        hostname: 'new.example.com',
        port: 22,
        username: 'ubuntu',
        authType: 'password',
        credentials: { password: 'pw' },
      } as Parameters<Store['saveHost']>[0]);
    });
    await flush();

    const onServer = fake.personal<SshHostRecord>('hosts', DEK_BASE64);
    expect(onServer.map(host => host.label)).toEqual(['new box']);
    const secrets = fake.personal<LoadedManagedSecretPayload>('secrets', DEK_BASE64);
    expect(secrets.map(secret => secret.password)).toEqual(['pw']);
    const posts = fake.count('POST', '/sync');
    expect(posts).toBeGreaterThan(0);
    expect(useMobileAppStore.getState().syncStatus.pendingPush).toBe(false);

    await sync();
    expect(fake.count('POST', '/sync')).toBe(posts);
  });

  it('지운 호스트는 지움으로 올라가고 지움 대기열이 빈다', async () => {
    fake.writePersonal('hosts', 'h1', ssh('h1', 'doomed', T0), T0, DEK_BASE64);
    await sync();
    expect(localHost('h1')).toBeDefined();

    await act(async () => {
      await useMobileAppStore.getState().deleteHost('h1');
    });
    await flush();

    expect(fake.personalRecord('hosts', 'h1')?.deleted_at).toBeTruthy();
    expect(useMobileAppStore.getState().syncOutbox).toEqual([]);
    expect(localHost('h1')).toBeUndefined();
  });

  it('다시 켜면 저장한 위치에서 바뀐 것만 받는다', async () => {
    fake.writePersonal('hosts', 'h1', ssh('h1', 'one', T0), T0, DEK_BASE64);
    await sync();
    const revision = useMobileAppStore.getState().syncPosition?.cursor?.revision;

    // 앱을 껐다 켠다 — 저장된 상태(목록·위치)는 그대로다.
    bootApp();
    fake.writePersonal('hosts', 'h2', ssh('h2', 'two', T1), T1, DEK_BASE64);
    fake.requests.length = 0;
    await sync();

    const pulls = fake.requests.filter(request => request.method === 'GET' && request.path === '/sync');
    expect(pulls[0].search).toBe(`?since=${revision}&epoch=${EPOCH}`);
    expect(useMobileAppStore.getState().hosts.map(host => host.id).sort()).toEqual(['h1', 'h2']);
  });

  it('앱 버전이 바뀌면 저장한 위치를 버리고 처음부터 받는다', async () => {
    fake.writePersonal('hosts', 'h1', ssh('h1', 'one', T0), T0, DEK_BASE64);
    await sync();
    const position = useMobileAppStore.getState().syncPosition!;

    bootApp({ syncPosition: { ...position, appVersion: '0.0.1-old' } });
    fake.requests.length = 0;
    await sync();

    const pulls = fake.requests.filter(request => request.method === 'GET' && request.path === '/sync');
    expect(pulls[0].search).toBe(`?since=&epoch=${EPOCH}`);
    expect(useMobileAppStore.getState().syncPosition?.appVersion).toBe(APP_VERSION);
    expect(fake.count('POST', '/sync')).toBe(0);
  });

  it('다른 기기가 바꾼 것은 감시가 알려 받는다', async () => {
    fake.writePersonal('hosts', 'h1', ssh('h1', 'before', T0), T0, DEK_BASE64);
    await sync();

    fake.writePersonal('hosts', 'h1', ssh('h1', 'after', T1), T1, DEK_BASE64);

    await waitUntil('다른 기기의 변경', () => localHost('h1')?.label === 'after');
  });

  it('받는 사이 이 기기에서 고친 호스트는 받은 것으로 덮지 않고 다음에 올린다', async () => {
    fake.writePersonal('hosts', 'h1', ssh('h1', 'mine', T0), T0, DEK_BASE64);
    await sync();
    const T2 = '2026-11-01T02:00:00.000Z';
    fake.writePersonal('hosts', 'h1', ssh('h1', 'desktop', T1), T1, DEK_BASE64);
    // 다음 받기가 서버에 닿는 순간(답이 오기 전) 이 기기에서 고친다.
    let edited = false;
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (!edited && url.pathname === '/sync' && (init?.method ?? 'GET') === 'GET') {
        edited = true;
        useMobileAppStore.setState(state => ({
          hosts: state.hosts.map(host => (host.id === 'h1' ? { ...host, label: 'edited here', updatedAt: T2 } : host)),
        }));
      }
      return original(input, init);
    }) as typeof globalThis.fetch;

    await sync();
    expect(edited).toBe(true);
    expect(localHost('h1')?.label).toBe('edited here');

    await flush();
    expect(fake.personal<HostRecord>('hosts', DEK_BASE64).map(host => host.label)).toEqual(['edited here']);
  });

  it('끊긴 동안 고친 것은 다시 이어지면 올라간다', async () => {
    await sync();
    offline = true;
    await act(async () => {
      await useMobileAppStore.getState().saveHost({
        label: 'offline box',
        hostname: 'offline.example.com',
        port: 22,
        username: 'ubuntu',
        authType: 'password',
      } as Parameters<Store['saveHost']>[0]);
    });
    await flush();
    expect(fake.personal<HostRecord>('hosts', DEK_BASE64)).toEqual([]);
    // 오프라인 임대가 살아 있으면 옛처럼 '오프라인'으로 넘어간다(노란 안내).
    expect(useMobileAppStore.getState().auth.status).toBe('offline-authenticated');

    offline = false;
    await sync();
    expect(useMobileAppStore.getState().auth.status).toBe('authenticated');
    expect(fake.personal<HostRecord>('hosts', DEK_BASE64).map(host => host.label)).toEqual(['offline box']);
  });

  // 저장은 받고 나서 한다(pull, 저장, push). 기록은 통째로 올리므로, 앱을 막 연 순간 옛 목록 위에 별표만 눌러도 다른 기기가 고친
  // 메모까지 되돌아갔다(2026-12-24).
  it('앱을 막 열어 아직 못 받았을 때 저장해도, 먼저 받아서 다른 기기가 고친 것이 남는다', async () => {
    fake.writePersonal('hosts', 'h1', ssh('h1', 'old name', T0), T0, DEK_BASE64);
    await sync();
    // 뒤에 있던 동안 데스크톱이 이름과 메모를 고쳤다. 앱을 다시 열면 루프가 새로 서고, 아직 받기 전이다.
    fake.writePersonal(
      'hosts',
      'h1',
      ssh('h1', 'new name', T1, { notes: { text: 'desktop note' } } as Partial<SshHostRecord>),
      T1,
      DEK_BASE64,
    );
    bootApp();
    expect(localHost('h1')?.label).toBe('old name');

    await act(async () => {
      await useMobileAppStore.getState().toggleHostFavorite('h1');
    });
    await flush();

    const expected = { label: 'new name', favorite: true, notes: { text: 'desktop note' } };
    expect(localHost('h1')).toMatchObject(expected);
    expect(fake.personal<HostRecord>('hosts', DEK_BASE64)).toEqual([expect.objectContaining(expected)]);
  });

  it('접속 창을 띄운 사이 받은 것을, 거기서 고친 사용자 이름이 되돌리지 않는다', async () => {
    fake.writePersonal('hosts', 'h1', ssh('h1', 'old name', T0), T0, DEK_BASE64);
    await sync();
    useMobileAppStore.setState({
      pendingCredentialPrompt: {
        hostId: 'h1',
        hostLabel: 'old name',
        authType: 'password',
        message: null,
        initialValue: {},
        initialUsername: 'ubuntu',
      },
    });
    bootApp();
    fake.writePersonal('hosts', 'h1', ssh('h1', 'new name', T1), T1, DEK_BASE64);

    await act(async () => {
      await useMobileAppStore.getState().submitCredentialPrompt({ username: 'deploy', password: 'pw' });
    });
    await flush();

    expect(fake.personal<SshHostRecord>('hosts', DEK_BASE64)).toEqual([
      expect.objectContaining({ label: 'new name', username: 'deploy' }),
    ]);
  });

  it('바꾸지 않고 저장한 호스트는 올리지 않는다', async () => {
    fake.writePersonal('hosts', 'h1', ssh('h1', 'box', T0, { secretRef: 'secret-1' }), T0, DEK_BASE64);
    fake.writePersonal(
      'secrets',
      'secret-1',
      { secretRef: 'secret-1', label: 'box credentials', password: 'pw', updatedAt: T0 },
      T0,
      DEK_BASE64,
    );
    await sync();
    const save = (patch: Record<string, unknown> = {}) =>
      act(async () => {
        await useMobileAppStore.getState().saveHost({
          hostId: 'h1',
          label: 'box',
          hostname: 'h1.example.com',
          port: 22,
          username: 'ubuntu',
          authType: 'password',
          groupName: null,
          tags: [],
          ...patch,
        } as Parameters<Store['saveHost']>[0]);
      });

    await save();
    // 같은 비밀번호를 다시 넣은 것도 바뀐 것이 아니다.
    await save({ credentialMode: 'replace', credentials: { password: 'pw' } });
    await flush();
    expect(fake.count('POST', '/sync')).toBe(0);
    expect(localHost('h1')?.updatedAt).toBe(T0);

    await save({ port: 2222 });
    await flush();
    expect(fake.count('POST', '/sync')).toBe(1);
    expect(fake.personal<SshHostRecord>('hosts', DEK_BASE64)[0].port).toBe(2222);
  });

  it('출시된 앱의 대기열은 지움 줄만 올리고 고침 줄은 버린다', async () => {
    fake.writePersonal('hosts', 'gone', ssh('gone', 'old', T0), T0, DEK_BASE64);
    const deletedAt = '2026-11-01T03:00:00.000Z';
    bootApp({
      ...freshState(),
      hosts: [ssh('kept', 'kept', T1)],
      syncOutbox: [
        { kind: 'hosts', id: 'gone', op: 'delete', deletedAt },
        { kind: 'hosts', id: 'kept', op: 'upsert' },
      ],
    });

    await sync();

    expect(fake.personalRecord('hosts', 'gone')?.deleted_at).toBeTruthy();
    expect(fake.personal<HostRecord>('hosts', DEK_BASE64).map(host => host.id)).toEqual(['kept']);
    expect(useMobileAppStore.getState().syncOutbox).toEqual([]);
    expect(localHost('gone')).toBeUndefined();
  });

  it('너무 커서 못 올린 호스트는 이름을 알리고, 그 판이 끝나도 알림이 남는다', async () => {
    resetMobileStoreRuntimeForTests();
    globalThis.fetch = originalFetch;
    fake = installFakeSync({ routes, serverOptions: { bodyLimit: 2_000 } });
    fake.server.users.get('user-1')!.epoch = EPOCH;
    bootApp({ ...freshState(), hosts: [ssh('big', 'huge host', T0, { startupCommand: { type: 'command', command: 'x'.repeat(4_000) } } as Partial<SshHostRecord>)] });

    await sync();

    const status = useMobileAppStore.getState().syncStatus;
    expect(status.status).toBe('error');
    expect(status.errorMessage).toContain('huge host');
  });

  describe('팀', () => {
    const teamDek = createTeamDek();
    const teamKey = fromByteArray(teamDek);
    let teamId = '';

    /** 다른 멤버(user-2)가 팀 칸에 쓴 것처럼 둔다. */
    const postTeam = async (kind: string, id: string, value: unknown, updatedAt: string, key = teamKey) => {
      const answer = await fake.server.handle('user-2', {
        method: 'POST',
        path: `/teams/${teamId}/sync`,
        body: { [kind]: [{ id, encrypted_payload: encodeEncryptedPayload(value, key), updated_at: updatedAt }] },
      });
      expect(answer.status).toBe(202);
    };
    const vaultOf = () => useMobileAppStore.getState().teamVaults.find(vault => vault.id === teamId);

    beforeEach(async () => {
      fake.server.addUser('user-2');
      teamId = fake.server.createTeam('user-2', 'Ops');
      fake.server.addMember(teamId, 'user-1', 'member');
      fake.server.teams.get(teamId)!.members.get('user-1')!.wrappedKey = wrapTeamDek(
        teamDek,
        toByteArray(DEK_BASE64),
        teamId,
      );
      await postTeam('hosts', 'team-h1', ssh('team-h1', 'team box', T0), T0);
      await postTeam('secrets', 'team-s1', { secretRef: 'team-s1', label: 'shared', password: 'team-pw', updatedAt: T0 }, T0);
    });

    it('팀을 열어 팀 칸을 받고, 팀 비밀값은 팀마다 따로 둔다', async () => {
      await sync();

      const vault = vaultOf();
      expect(vault?.state).toBe('ready');
      expect(vault?.hosts.map(host => host.label)).toEqual(['team box']);
      expect(useMobileAppStore.getState().teamSecrets[teamId]?.secretsByRef['team-s1']?.password).toBe('team-pw');
      // 개인 목록과 섞지 않는다.
      expect(useMobileAppStore.getState().hosts).toEqual([]);
      expect(vault?.syncPosition?.cursor?.revision).toBe(fake.server.teams.get(teamId)!.revision);
    });

    it('다른 멤버가 팀 호스트를 바꾸면 감시가 알려 받는다', async () => {
      await sync();
      await postTeam('hosts', 'team-h1', ssh('team-h1', 'renamed', T1), T1);

      await waitUntil('팀 변경', () => vaultOf()?.hosts[0]?.label === 'renamed');
    });

    it('팀에서 빠지면 그 팀 사본과 팀 비밀값을 지운다', async () => {
      await sync();
      expect(vaultOf()).toBeDefined();

      fake.server.removeMember(teamId, 'user-1');

      await waitUntil('팀 잊기', () => vaultOf() === undefined);
      expect(useMobileAppStore.getState().teamSecrets[teamId]).toBeUndefined();
    });

    it('팀 호스트의 별표는 내 칸에 올라가고 팀 레코드는 고치지 않는다', async () => {
      await sync();
      await act(async () => {
        await useMobileAppStore.getState().toggleHostFavorite('team-h1');
      });

      await waitUntil('내 칸 올리기', () => fake.server.teams.get(teamId)!.members.get('user-1')!.private.size > 0);
      const stored = [...fake.server.teams.get(teamId)!.members.get('user-1')!.private.values()][0];
      expect(stored.kind).toBe('hostPrefs');
      const prefs = openSyncRecord<TeamHostPrefsRecord>(stored.record, DEK_BASE64);
      expect(prefs).toMatchObject({ id: 'team-h1', favorite: true });
      expect(fake.server.teams.get(teamId)!.revision).toBe(2);
    });

    it('팀 키로 못 푸는 팀 레코드가 오면 그 팀만 막고(다시 참여) 개인 동기화는 그대로 간다', async () => {
      await sync();
      await postTeam('hosts', 'team-h2', ssh('team-h2', 'bad key', T1), T1, Buffer.alloc(32, 7).toString('base64'));
      fake.writePersonal('hosts', 'p1', ssh('p1', 'personal', T1), T1, DEK_BASE64);

      await waitUntil('개인 받기', () => localHost('p1') !== undefined);
      await waitUntil('그 팀 막기', () => vaultOf()?.state === 'needs-rejoin');
    });

    it('개인과 id 가 겹치는 팀 레코드는 담지 않는다(개인이 이긴다)', async () => {
      fake.writePersonal('hosts', 'team-h1', ssh('team-h1', 'mine', T1), T1, DEK_BASE64);

      await sync();

      expect(localHost('team-h1')?.label).toBe('mine');
      expect(vaultOf()?.hosts).toEqual([]);
    });
  });
  // 꼭 있어야 하는 넷 중 둘째 — 서버는 나중 시각이 이기므로, 폰이 쓸 때 시각을 그 레코드의 마지막 시각 뒤로 잡아야 시계가 빠른
  // 다른 기기가 막 쓴 것 뒤에도 폰의 것이 남는다. 편집하는 곳마다 그 시각을 잡는다.
  describe('시계가 빠른 다른 기기 뒤에 폰이 쓴 것', () => {
    /** 다른 기기의 시계 — 폰보다 한 시간 빠르다. */
    const fastClock = () => new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const later = (left: string | undefined, right: string) =>
      left !== undefined && Date.parse(left) > Date.parse(right);
    const onServer = <T,>(kind: string, id: string): T | undefined => {
      const record = fake.personalRecord(kind, id);
      return record && !record.deleted_at ? openSyncRecord<T>(record, DEK_BASE64) : undefined;
    };
    const liveIds = (kind: string) =>
      fake.personal<{ id?: string; secretRef?: string }>(kind, DEK_BASE64).map(value => value.id ?? value.secretRef);
    const group = (id: string, path: string, updatedAt: string): GroupRecord => {
      const parts = path.split('/');
      return {
        id,
        name: parts[parts.length - 1],
        path,
        parentPath: parts.length > 1 ? parts.slice(0, -1).join('/') : null,
        createdAt: T0,
        updatedAt,
      } as GroupRecord;
    };
    /** 고친 것을 올리고 다시 받는다(서버가 폰의 것을 받았는지·받은 뒤에도 폰에 남는지). */
    const pushThenPull = async () => {
      await flush();
      await sync();
    };

    it('호스트를 고치면 폰의 것이 남는다', async () => {
      const future = fastClock();
      fake.writePersonal('hosts', 'h1', ssh('h1', 'h1', future, { username: 'desktop' }), future, DEK_BASE64);
      await sync();
      expect((localHost('h1') as SshHostRecord).username).toBe('desktop');

      await act(async () => {
        await useMobileAppStore.getState().saveHost({
          hostId: 'h1',
          label: 'h1',
          hostname: '10.0.0.1',
          port: 22,
          username: 'phone',
          authType: 'password',
          groupName: null,
        } as Parameters<Store['saveHost']>[0]);
      });
      await pushThenPull();

      expect((localHost('h1') as SshHostRecord).username).toBe('phone');
      expect(onServer<SshHostRecord>('hosts', 'h1')?.username).toBe('phone');
      expect(later(localHost('h1')?.updatedAt, future)).toBe(true);
    });

    it('즐겨찾기를 바꾸면 남는다', async () => {
      const future = fastClock();
      fake.writePersonal('hosts', 'h1', ssh('h1', 'h1', future), future, DEK_BASE64);
      await sync();

      await act(async () => {
        await useMobileAppStore.getState().toggleHostFavorite('h1');
      });
      await pushThenPull();

      expect(localHost('h1')?.favorite).toBe(true);
      expect(onServer<HostRecord>('hosts', 'h1')?.favorite).toBe(true);
    });

    it('SSM 서버 프록시를 켜면 남는다', async () => {
      const future = fastClock();
      const ec2 = {
        id: 'e1',
        kind: 'aws-ec2',
        label: 'e1',
        awsProfileName: 'default',
        awsRegion: 'ap-northeast-2',
        awsInstanceId: 'i-0123456789',
        groupName: null,
        tags: [],
        createdAt: T0,
        updatedAt: future,
      };
      fake.writePersonal('hosts', 'e1', ec2, future, DEK_BASE64);
      await sync();

      await act(async () => {
        await useMobileAppStore.getState().setAwsSsmServerProxyEnabled('e1', true);
      });
      await pushThenPull();

      expect(onServer<{ awsSsmServerProxyEnabled?: boolean }>('hosts', 'e1')?.awsSsmServerProxyEnabled).toBe(true);
    });

    it('호스트를 지우면 되살아나지 않는다', async () => {
      const future = fastClock();
      fake.writePersonal('hosts', 'h1', ssh('h1', 'h1', future), future, DEK_BASE64);
      await sync();

      await act(async () => {
        await useMobileAppStore.getState().deleteHost('h1');
      });
      await pushThenPull();

      expect(localHost('h1')).toBeUndefined();
      expect(liveIds('hosts')).toEqual([]);
    });

    it('자격 증명을 바꾸면 남는다', async () => {
      const future = fastClock();
      fake.writePersonal('hosts', 'h1', ssh('h1', 'h1', future, { secretRef: 's1' }), future, DEK_BASE64);
      const oldSecret: LoadedManagedSecretPayload = {
        secretRef: 's1',
        label: 'h1 credentials',
        password: 'old-pass',
        updatedAt: future,
      };
      fake.writePersonal('secrets', 's1', oldSecret, future, DEK_BASE64);
      await sync();
      expect(useMobileAppStore.getState().secretsByRef.s1?.password).toBe('old-pass');

      await act(async () => {
        await useMobileAppStore.getState().saveHost({
          hostId: 'h1',
          label: 'h1',
          hostname: '10.0.0.1',
          port: 22,
          username: 'ec2-user',
          authType: 'password',
          groupName: null,
          credentialMode: 'replace',
          credentials: { password: 'new-pass' },
        } as Parameters<Store['saveHost']>[0]);
      });
      await pushThenPull();

      expect(useMobileAppStore.getState().secretsByRef.s1?.password).toBe('new-pass');
      expect(onServer<LoadedManagedSecretPayload>('secrets', 's1')?.password).toBe('new-pass');
    });

    it('그룹 이름을 바꾸면 그룹과 그 아래 호스트가 남는다', async () => {
      const future = fastClock();
      fake.writePersonal('groups', 'g1', group('g1', 'prod', future), future, DEK_BASE64);
      fake.writePersonal('hosts', 'h1', ssh('h1', 'h1', future, { groupName: 'prod' }), future, DEK_BASE64);
      // 시각이 폰보다 이른 호스트는 그대로 지금으로 적는다.
      fake.writePersonal('hosts', 'h2', ssh('h2', 'h2', T0, { groupName: 'prod' }), T0, DEK_BASE64);
      await sync();

      await act(async () => {
        await useMobileAppStore.getState().renameGroup('prod', 'live');
      });
      await pushThenPull();

      const state = useMobileAppStore.getState();
      expect(state.groups.map(item => item.path)).toEqual(['live']);
      expect((localHost('h1') as SshHostRecord).groupName).toBe('live');
      expect((localHost('h2') as SshHostRecord).groupName).toBe('live');
      expect(onServer<GroupRecord>('groups', 'g1')?.path).toBe('live');
      expect(onServer<SshHostRecord>('hosts', 'h1')?.groupName).toBe('live');
      expect(onServer<SshHostRecord>('hosts', 'h2')?.groupName).toBe('live');
      // 시계가 빠른 기기가 쓴 것만 그 뒤로 밀렸다 — 나머지는 폰의 지금이다.
      expect(later(localHost('h1')?.updatedAt, future)).toBe(true);
      expect(later(localHost('h2')?.updatedAt, future)).toBe(false);
    });

    it('그룹을 지우면 그룹과 그 아래 호스트가 되살아나지 않는다', async () => {
      const future = fastClock();
      fake.writePersonal('groups', 'g1', group('g1', 'prod', future), future, DEK_BASE64);
      fake.writePersonal('hosts', 'h1', ssh('h1', 'h1', future, { groupName: 'prod' }), future, DEK_BASE64);
      await sync();

      await act(async () => {
        await useMobileAppStore.getState().removeGroup('prod', 'delete-subtree');
      });
      await pushThenPull();

      expect(useMobileAppStore.getState().groups).toEqual([]);
      expect(localHost('h1')).toBeUndefined();
      expect(liveIds('groups')).toEqual([]);
      expect(liveIds('hosts')).toEqual([]);
    });

    it('알려진 호스트를 다시 믿거나 물어서 넣은 자격 증명도 앞선 시각보다 뒤로 적는다', () => {
      const future = fastClock();
      const existing: KnownHostRecord = {
        id: 'kh1',
        host: '10.0.0.1',
        port: 22,
        algorithm: 'ssh-ed25519',
        publicKeyBase64: 'AAAA',
        fingerprintSha256: 'SHA256:old',
        createdAt: T0,
        lastSeenAt: future,
        updatedAt: future,
      };
      const trusted = buildKnownHostRecord(
        { host: '10.0.0.1', port: 22, algorithm: 'ssh-ed25519', keyBase64: 'BBBB', fingerprintSha256: 'SHA256:new' },
        existing,
      );
      expect(later(trusted.updatedAt, future)).toBe(true);
      // 처음 믿는 것은 그냥 지금이다.
      const fresh = buildKnownHostRecord({
        host: '10.0.0.2',
        port: 22,
        algorithm: 'ssh-ed25519',
        keyBase64: 'CCCC',
        fingerprintSha256: 'SHA256:fresh',
      });
      expect(later(fresh.updatedAt, future)).toBe(false);

      const merged = mergePromptedSecrets(
        { secretRef: 's1', label: 'h1 credentials', password: 'old', updatedAt: future },
        ssh('h1', 'h1', T0, { secretRef: 's1' }),
        { password: 'new' },
      );
      expect(merged?.password).toBe('new');
      expect(later(merged?.updatedAt, future)).toBe(true);
    });
  });
});

