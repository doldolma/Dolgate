import { AppState } from 'react-native';
import { act } from 'react-test-renderer';
import {
  base64ToBytes,
  openTeamEventBody,
  type ChangeLog,
  type SshHostRecord,
} from '@dolssh/shared-core';
import {
  registerSftpRuntimeForTests,
  useMobileAppStore,
} from '../src/store/useMobileAppStore';
import { vaults } from '../src/store/vaults';
import {
  installFakeSync,
  jsonResponse,
  type FakeRoute,
  type FakeSync,
  type FakeTeam,
} from '../test-support/fake-sync';
import {
  accountRoutes,
  launchPhone,
  PHONE_KEY,
  quitPhone,
  restartPhone,
  signInPhone,
  store,
  until,
  untilSynced,
} from '../test-support/phone';
import { keychainMocks, savedApp, savedKeychain } from '../test-support/storage';

/*
 * 폰의 동기화 — 앱 전체를 저장소와 가짜 서버째 돌린다. 합치기와 맞추기의 규칙은 코어의 시험(shared-core vault-core)이 본다. 여기서는
 * 앱이 그것을 제때 켜고 끄고, 저장하고, 화면에 알리는지 본다.
 */

const T = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

function ssh(id: string, label = id, minute = 0): SshHostRecord {
  return {
    id,
    kind: 'ssh',
    label,
    hostname: `${id}.example.com`,
    port: 22,
    username: 'ubuntu',
    authType: 'password',
    groupName: null,
    createdAt: T(0),
    updatedAt: T(minute),
  };
}

const originalFetch = globalThis.fetch;
let fake: FakeSync;
/** 요청이 끊겼다 — 모두, 또는 올리기만. */
let cut: 'all' | 'push' | null;
let extraRoutes: FakeRoute | undefined;

const routes: FakeRoute = async (url, init) => {
  const pushes = (init?.method ?? 'GET') !== 'GET' && /\/(sync|me)$/.test(url.pathname);
  if (cut === 'all' || (cut === 'push' && pushes)) {
    throw new TypeError('Network request failed');
  }
  return (await extraRoutes?.(url, init)) ?? accountRoutes(url, init);
};

beforeEach(() => {
  cut = null;
  extraRoutes = undefined;
  fake = installFakeSync({ routes });
  signInPhone();
});

afterEach(async () => {
  await act(quitPhone);
  globalThis.fetch = originalFetch;
});

const labels = () => vaults.listHosts().map(({ label }) => label).sort();
const serverHosts = () =>
  fake.personal<SshHostRecord>('hosts', PHONE_KEY).map(({ label }) => label).sort();
const serverPasswords = () =>
  fake.personal<{ password?: string }>('secrets', PHONE_KEY).map(({ password }) => password);

function onServer(host: SshHostRecord, minute = 0): void {
  fake.writePersonal('hosts', host.id, host, T(minute), PHONE_KEY);
}

async function save(label: string, more: object = {}): Promise<void> {
  await act(() =>
    store().saveHost({
      label,
      hostname: `${label}.example.com`,
      port: 22,
      username: 'me',
      authType: 'password',
      groupName: null,
      ...more,
    }),
  );
}

/** 앱이 앞으로 오거나 뒤로 간다. */
function moveApp(spy: jest.SpyInstance, to: 'active' | 'background'): Promise<void> {
  const listener = spy.mock.calls.find(([event]) => event === 'change')?.[1] as (state: string) => void;
  (AppState as { currentState: unknown }).currentState = to;
  return act(async () => listener(to));
}

describe('폰 동기화', () => {
  it('켜면 서버의 것을 한 번 통째로 받고, 같은 것을 다시 올리지 않는다', async () => {
    onServer(ssh('web'));
    await launchPhone();
    await untilSynced();
    expect(labels()).toEqual(['web']);
    expect(fake.count('POST', '/sync')).toBe(0);
    expect(fake.requests.filter(({ path }) => path === '/sync').map(({ search }) => search)).toEqual(['?since=&epoch=1']);

    // 다시 켜면 저장한 것이 바로 보이고, 또 한 번 통째로 받는다.
    await quitPhone();
    cut = 'all';
    await launchPhone();
    expect(labels()).toEqual(['web']);
    cut = null;
    await act(() => store().syncNow());
    await untilSynced();
    expect(fake.requests.at(-1)?.path).toBe('/sync/watch');
    expect(fake.requests.filter(({ path }) => path === '/sync').at(-1)?.search).toBe('?since=&epoch=1');
    expect(fake.count('POST', '/sync')).toBe(0);
  });

  it('고친 것·지운 것이 올라가고, 다른 기기가 고친 것은 켜 둔 채로 받는다', async () => {
    onServer(ssh('web'));
    onServer(ssh('old'));
    await launchPhone();
    await untilSynced();
    await save('phone', { credentials: { password: 'pw' } });
    await act(() => store().deleteHost('old'));
    await until('서버에 반영됨', () => serverHosts().join() === 'phone,web');
    await until('비밀번호가 올라감', () => serverPasswords().includes('pw'));
    await untilSynced();

    onServer(ssh('web', 'web 고침', 10), 10);
    onServer(ssh('new'), 10);
    await until('다른 기기의 것이 보임', () => labels().join() === 'new,phone,web 고침');
    fake.writePersonal('hosts', 'new', null, T(20), PHONE_KEY, { deleted: true });
    await until('지운 것이 사라짐', () => labels().join() === 'phone,web 고침');
  });

  it('이 앱이 모르는 칸과 종류는 그대로 남는다', async () => {
    fake.writePersonal('hosts', 'web', { ...ssh('web'), next: { a: 1 } }, T(0), PHONE_KEY);
    fake.writePersonal('workspaces', 'w1', { id: 'w1', name: '작업', root: { id: 'r' } }, T(0), PHONE_KEY);
    fake.writePersonal('nextKind', 'n1', { id: 'n1', value: 1 }, T(0), PHONE_KEY);
    await launchPhone();
    await untilSynced();
    await act(() => store().toggleHostFavorite('web'));
    await until('별표가 올라감', () => fake.personal<{ favorite?: boolean }>('hosts', PHONE_KEY)[0]?.favorite === true);
    expect(fake.personal('hosts', PHONE_KEY)).toMatchObject([{ next: { a: 1 }, favorite: true }]);
    await restartPhone();
    await untilSynced();
    expect(fake.personal('workspaces', PHONE_KEY)).toEqual([{ id: 'w1', name: '작업', root: { id: 'r' } }]);
    expect(fake.personal('nextKind', PHONE_KEY)).toEqual([{ id: 'n1', value: 1 }]);
    expect(vaults.personal.vault.get('nextKind', 'n1')).toEqual({ id: 'n1', value: 1 });
  });

  it('고친 것은 누가 어느 기기에서 무엇을 바꿨는지 이력에 남는다', async () => {
    onServer(ssh('web'));
    await launchPhone();
    await untilSynced();
    await act(() =>
      store().saveHost({ hostId: 'web', label: 'web', hostname: 'web.example.com', port: 2222, username: 'ubuntu', authType: 'password', groupName: null, credentialMode: 'replace' }),
    );
    await until('이력이 올라감', () => fake.personal('changes', PHONE_KEY).length === 1);
    expect(fake.personal<ChangeLog>('changes', PHONE_KEY)[0]).toMatchObject({
      kind: 'hosts',
      recordId: 'web',
      changes: [{ by: { userId: 'user-1', email: 'user-1@example.com', device: 'Mobile' }, fields: { port: [22, 2222] } }],
    });
  });
});

describe('끊기고 꺼져도 잃지 않는다', () => {
  it('끊긴 채 만들고 고치고 지운 것이, 앱을 껐다 켠 뒤 이어지면 올라간다', async () => {
    onServer(ssh('web'));
    onServer(ssh('old'));
    await launchPhone();
    await untilSynced();
    cut = 'all';
    await save('offline', { credentials: { password: 'offline-pw' } });
    await act(() => store().toggleHostFavorite('web'));
    await act(() => store().deleteHost('old'));
    expect(store().syncStatus.pendingPush).toBe(true);

    await restartPhone();
    expect(labels()).toEqual(['offline', 'web']);
    cut = null;
    await act(() => store().syncNow());
    await untilSynced();
    expect(serverHosts()).toEqual(['offline', 'web']);
    expect(serverPasswords()).toEqual(['offline-pw']);
    expect(vaults.personal.hosts.getById('web')?.favorite).toBe(true);
  });

  it('올리기만 막히면 이 폰의 것은 남고, 다 맞췄다고 하지 않는다', async () => {
    await launchPhone();
    await untilSynced();
    cut = 'push';
    await save('waiting');
    await act(() => store().syncNow());
    expect(labels()).toEqual(['waiting']);
    expect(store().syncStatus).toMatchObject({ pendingPush: true });
    expect(store().syncStatus.status).not.toBe('ready');
    cut = null;
    await act(() => store().syncNow());
    await untilSynced();
    expect(serverHosts()).toEqual(['waiting']);
  });

  it('폰이 잠겨 키체인을 못 읽으면 맞추지 않는다. 앱이 앞으로 오면 다시 읽고 남은 것을 올린다', async () => {
    const spy = jest.spyOn(AppState, 'addEventListener');
    const { currentState } = AppState;
    try {
      await launchPhone();
      await untilSynced();
      cut = 'all';
      await save('offline', { credentials: { password: 'offline-pw' } });
      await quitPhone();
      cut = null;
      fake.requests.length = 0;

      const read = keychainMocks.getGenericPassword.getMockImplementation()!;
      keychainMocks.getGenericPassword.mockImplementation(async (options?: { service?: string }) => {
        if (options?.service === 'dolgate.mobile.vault.personal') {
          throw new Error('User interaction is not allowed.');
        }
        return read(options);
      });
      await launchPhone();
      await until('못 읽었다고 알림', () => store().syncStatus.status === 'error');
      expect(labels()).toEqual(['offline']);
      expect(store().secureStateReady).toBe(false);
      expect(fake.requests.some(({ path }) => path === '/sync')).toBe(false);

      keychainMocks.getGenericPassword.mockImplementation(read);
      await moveApp(spy, 'active');
      await untilSynced();
      expect(serverPasswords()).toEqual(['offline-pw']);
    } finally {
      (AppState as { currentState: unknown }).currentState = currentState;
      spy.mockRestore();
    }
  });

  it('앱이 뒤로 가면 감시를 끊고, 앞으로 오면 그 사이 바뀐 것을 받는다', async () => {
    fake.server.options.holdMs = 10_000;
    const watches: Array<AbortSignal | null | undefined> = [];
    extraRoutes = (url, init) => {
      if (url.pathname === '/sync/watch') watches.push(init?.signal);
      return undefined;
    };
    const spy = jest.spyOn(AppState, 'addEventListener');
    const { currentState } = AppState;
    try {
      onServer(ssh('web'));
      await launchPhone();
      await untilSynced();
      await until('감시가 기다림', () => watches.length >= 2 && watches.at(-1)?.aborted === false);
      await moveApp(spy, 'background');
      expect(watches.at(-1)?.aborted).toBe(true);
      const count = watches.length;
      onServer(ssh('web', 'web 고침', 10), 10);
      await act(() => new Promise<void>(resolve => setTimeout(resolve, 50)));
      expect(watches).toHaveLength(count);
      expect(labels()).toEqual(['web']);
      await moveApp(spy, 'active');
      await until('바뀐 것을 받음', () => labels().join() === 'web 고침');
    } finally {
      (AppState as { currentState: unknown }).currentState = currentState;
      spy.mockRestore();
    }
  });
});

describe('팀', () => {
  let team: FakeTeam;

  beforeEach(() => {
    team = fake.createTeam('Acme', PHONE_KEY);
    fake.writeTeam(team, 'hosts', 'acme-app', { ...ssh('acme-app'), secretRef: 'secret:acme' }, T(0));
    fake.writeTeam(team, 'hosts', 'acme-bastion', ssh('acme-bastion'), T(0));
    fake.writeTeam(team, 'secrets', 'secret:acme', { secretRef: 'secret:acme', label: 'acme', password: 'acme-pw', updatedAt: T(0) }, T(0));
  });

  async function launchWithTeam(): Promise<void> {
    await launchPhone();
    await until('팀이 열림', () => labels().includes('acme-app'));
    await untilSynced();
  }

  it('팀을 함께 받고, 팀 호스트의 별표는 내 칸으로만 올라간다. 다시 켜면 바로 보인다', async () => {
    await launchWithTeam();
    expect(store().teamSyncStatuses[team.id]?.state).toBe('ready');
    await act(() => store().toggleHostFavorite('acme-app'));
    await until('내 칸이 올라감', () => fake.mine(team, 'hostPrefs', PHONE_KEY).length === 1);
    expect(fake.mine(team, 'hostPrefs', PHONE_KEY)).toMatchObject([{ id: 'acme-app', favorite: true }]);
    expect(fake.count('POST', '/sync') + fake.count('POST', `/teams/${team.id}/sync`)).toBe(0);

    await quitPhone();
    cut = 'all';
    await launchPhone();
    await until('키체인을 읽음', () => store().secureStateReady);
    expect(labels()).toEqual(['acme-app', 'acme-bastion']);
    expect(vaults.getCredential('secret:acme')?.password).toBe('acme-pw');
    expect(vaults.getHost('acme-app')?.favorite).toBe(true);
  });

  it('팀 비밀값은 앱 저장소에 남지 않는다', async () => {
    await launchWithTeam();
    await quitPhone();
    expect([...savedApp.values()].join()).toContain('acme-bastion.example.com');
    expect([...savedApp.values()].join()).not.toContain('acme-pw');
    expect([...savedKeychain.values()].join()).toContain('acme-pw');
  });

  it('열쇠를 풀 수 없는 팀은 그 팀만 다시 들어와야 한다고 알린다. 다른 팀과 개인은 그대로다', async () => {
    const locked = fake.createTeam('Locked', PHONE_KEY, { key: 'foreign' });
    onServer(ssh('mine'));
    await launchWithTeam();
    expect(store().teamSyncStatuses).toMatchObject({ [team.id]: { state: 'ready' }, [locked.id]: { state: 'needs-rejoin' } });
    expect(labels()).toEqual(['acme-app', 'acme-bastion', 'mine']);
    expect(store().syncStatus.status).toBe('ready');
  });

  it('개발자 모드가 꺼진 폰은 팀을 묻지도 보이지도 않는다. 켜면 바로 받는다', async () => {
    const stored = JSON.parse(savedApp.get('dolgate-mobile-store')!) as { state: { settings: object } };
    savedApp.set('dolgate-mobile-store', JSON.stringify({ state: { settings: { ...stored.state.settings, developerMode: false } }, version: 0 }));
    await launchPhone();
    await untilSynced();
    expect(fake.count('GET', '/teams')).toBe(0);
    expect(fake.requests.filter(({ path }) => path === '/sync/watch').every(({ search }) => !search.includes('teams'))).toBe(true);
    await act(() => store().updateSettings({ developerMode: true }));
    await until('팀이 열림', () => labels().includes('acme-app'));
    await act(() => store().updateSettings({ developerMode: false }));
    expect(labels()).toEqual([]);
  });

  describe('팀의 로그', () => {
    const at = T(30);
    /** 서버가 받은 줄. */
    let uploaded: Array<{ id: string; payload: string }>;
    let historyCut: boolean;

    beforeEach(() => {
      uploaded = [];
      historyCut = false;
      extraRoutes = (url, init) => {
        if (url.pathname !== `/teams/${team.id}/events`) return undefined;
        if (historyCut) throw new TypeError('Network request failed');
        const { events } = JSON.parse(String(init?.body)) as { events: typeof uploaded };
        uploaded.push(...events.filter(({ id }) => !uploaded.some(known => known.id === id)));
        return jsonResponse({ accepted: events.length }, 202);
      };
    });

    const lines = () =>
      uploaded.map(({ id, payload }) =>
        openTeamEventBody<{ v: number; phase: string; client: string; record: { id: string; kind: string; metadata: Record<string, unknown> } }>(
          base64ToBytes(team.dekBase64),
          team.id,
          id,
          payload,
        ),
      );
    const waiting = () => savedApp.get(`dolgate-log:${team.id}`) ?? '';

    const terminal = (id: string, hostId: string, status: string) =>
      ({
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
        lastEventAt: at,
        lastConnectedAt: at,
      }) as never;
    const sftp = (id: string, hostId: string) =>
      ({ id, hostId, title: hostId, status: 'connected', currentPath: '/home/ops', lastEventAt: at, lastConnectedAt: at }) as never;
    const show = (state: object) =>
      act(async () => {
        useMobileAppStore.setState(state);
      });

    it('팀 호스트 접속의 시작과 끝이 그 팀의 열쇠로 올라간다. 개인 호스트의 것은 없다', async () => {
      await launchWithTeam();
      await show({ sessions: [terminal('t', 'acme-app', 'connected'), terminal('mine', 'mine', 'connected')] });
      await show({ sessions: [terminal('t', 'acme-app', 'closed'), terminal('mine', 'mine', 'closed')] });
      await until('두 줄이 올라감', () => uploaded.length === 2);
      expect(lines()).toMatchObject([
        { phase: 'start', client: 'mobile', record: { metadata: { hostId: 'acme-app', status: 'connected' } } },
        { phase: 'end', client: 'mobile', record: { metadata: { status: 'closed' } } },
      ]);
      expect(lines()[0]?.record.id).toBe(lines()[1]?.record.id);
    });

    it('팀에서 빠지면 그 팀의 것이 사라지고 그 호스트의 연결을 닫는다. 개인 것은 그대로다', async () => {
      onServer(ssh('mine'));
      await launchWithTeam();
      await show({
        sessions: [
          terminal('t', 'acme-app', 'connected'),
          // 앱 전환으로 끊겨 다시 붙기를 기다리던 것도 닫는다(다시 붙지 않게).
          { ...(terminal('dropped', 'acme-bastion', 'error') as object), disconnectReason: 'dropped' } as never,
          terminal('mine', 'mine', 'connected'),
        ],
        sftpSessions: [sftp('s', 'acme-bastion')],
        remoteDesktopSessions: [
          { id: 'd', hostId: 'acme-app', protocol: 'vnc', title: 'desk', status: 'connected', inputMode: 'touch', scaleMode: 'fit', lastEventAt: at, lastConnectedAt: at },
        ],
      });
      fake.server.removeMember(team.id, fake.userId);
      await until('연결을 닫음', () => store().remoteDesktopSessions[0]?.status === 'error');

      expect(labels()).toEqual(['mine']);
      const closed = { status: 'error', errorMessage: '팀에서 빠져 이 연결을 닫았습니다.' };
      const [open, dropped, mine] = store().sessions;
      expect([open, dropped]).toMatchObject([closed, closed]);
      expect(dropped?.disconnectReason).toBeUndefined();
      expect(mine?.status).toBe('connected');
      expect([store().sftpSessions[0], store().remoteDesktopSessions[0]]).toMatchObject([closed, closed]);
      // 그 팀에는 더 올릴 수 없다 — 끝 줄도 남기지 않는다.
      expect(waiting()).not.toContain('"end"');
    });

    it('SFTP 의 폴더 만들기·이름 바꾸기·권한·지우기와 실패를 그 줄에 센다. 로그아웃하면 끝 줄까지 올리고 정리한다', async () => {
      await launchWithTeam();
      registerSftpRuntimeForTests('s', 'acme-app', {
        mkdir: jest.fn(async () => undefined).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Permission denied')),
        rename: jest.fn(async () => undefined),
        chmod: jest.fn(async () => undefined),
        delete: jest.fn(async () => undefined),
        listDirectory: jest.fn(async (path: string) => ({ path, entries: [] })),
        close: jest.fn(async () => undefined),
      } as never);
      await show({ sftpSessions: [sftp('s', 'acme-app')] });
      await act(() => store().createSftpDirectory('s', 'logs'));
      await act(async () => {
        await expect(store().createSftpDirectory('s', 'secret')).rejects.toThrow('Permission denied');
      });
      await act(async () => {
        await store().renameSftpEntry('s', '/home/ops/a.txt', 'b.txt');
        await store().chmodSftpEntry('s', '/home/ops/b.txt', '640');
        await store().deleteSftpEntries('s', ['/home/ops/1.log', '/home/ops/2.log']);
      });
      await act(() => store().logout());
      expect(lines().map(({ phase }) => phase)).toEqual(['start', 'end']);
      expect(lines()[1]?.record).toMatchObject({
        kind: 'sftp-lifecycle',
        metadata: { mkdirCount: 1, renameCount: 1, chmodCount: 1, deleteCount: 2, errorCount: 1 },
      });
    });

    it.each([
      ['로그아웃하면', () => act(() => store().logout())],
      [
        '세션이 만료되면',
        async () => {
          fake.server.revoked.add(fake.userId);
          extraRoutes = url => (url.pathname === '/auth/refresh' ? jsonResponse({ error: '만료', code: 'auth_expired' }, 401) : undefined);
          await act(() => store().syncNow());
        },
      ],
      ['서버를 바꾸면', () => act(() => store().updateSettings({ serverUrl: 'https://other.example.com' }))],
    ])('%s 못 올린 로그를 버린다', async (_when, leave) => {
      await launchWithTeam();
      historyCut = true;
      await show({ sessions: [terminal('t', 'acme-app', 'connected')] });
      await until('줄이 기다림', () => waiting().includes('"start"'));
      await leave();
      await until('버림', () => waiting() === '');
      expect(uploaded).toEqual([]);
      expect(savedApp.get('dolgate-mobile-team-history-open') ?? '').toBe('');
    });
  });
});

describe('계정을 나가면 이 폰에 아무것도 남지 않는다', () => {
  async function useThePhone(): Promise<void> {
    const team = fake.createTeam('Acme', PHONE_KEY);
    fake.writeTeam(team, 'hosts', 'acme-app', ssh('acme-app'), T(0));
    fake.writeTeam(team, 'secrets', 'secret:acme', { secretRef: 'secret:acme', label: 'acme', password: 'acme-pw', updatedAt: T(0) }, T(0));
    await launchPhone();
    await until('팀이 열림', () => labels().includes('acme-app'));
    cut = 'push';
    await save('mine', { credentials: { password: 'mine-pw' } });
    cut = null;
  }

  function expectNothingLeft(): void {
    expect(labels()).toEqual([]);
    expect(vaults.listTeams()).toEqual([]);
    expect(vaults.hasPending()).toBe(false);
    expect([...savedApp.values(), ...savedKeychain.values()].join()).not.toMatch(/acme|mine\.example|mine-pw/);
  }

  it('로그아웃', async () => {
    await useThePhone();
    await act(() => store().logout());
    expect(store().auth.status).toBe('unauthenticated');
    expectNothingLeft();
  });

  it('서버 바꾸기', async () => {
    await useThePhone();
    await act(() => store().updateSettings({ serverUrl: 'https://other.example.com' }));
    expect(store().settings.serverUrl).toBe('https://other.example.com');
    expectNothingLeft();
  });

  it('볼트를 초기화하면 팀은 사라지고, 개인 것은 새 암호를 정하면 다시 올릴 수 있게 남는다', async () => {
    await useThePhone();
    await act(() => store().syncNow());
    await untilSynced();
    extraRoutes = url => (url.pathname === '/auth/vault/reset' ? jsonResponse({ epoch: 2 }) : undefined);
    await act(() => store().resetVault());
    expect(store().vault.status).toBe('setup-required');
    expect(vaults.listTeams()).toEqual([]);
    expect(labels()).toEqual(['mine']);
    expect([...savedApp.values(), ...savedKeychain.values()].join()).not.toContain('acme');
  });

  it('세션 만료', async () => {
    await useThePhone();
    fake.server.revoked.add(fake.userId);
    extraRoutes = url => (url.pathname === '/auth/refresh' ? jsonResponse({ error: '만료', code: 'auth_expired' }, 401) : undefined);
    await act(() => store().syncNow());
    await until('로그인 화면으로', () => store().auth.status === 'unauthenticated');
    await until('지움', () => labels().length === 0);
    expectNothingLeft();
  });
});
