import { act } from 'react-test-renderer';
import type { SshHostRecord } from '@dolssh/shared-core';
import { vaults } from '../src/store/vaults';
import {
  installFakeSync,
  type FakeRoute,
  type FakeSync,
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
import {
  keychainMocks,
  savedApp,
  savedKeychain,
} from '../test-support/storage';

/*
 * 옛 앱을 쓰던 폰에서 이 버전으로 업데이트한다. 폰에 남아 있던 것은 출시된 1.9.15·1.10.1 앱의 코드를 그대로 돌려 만들었다
 * (test-support/fixtures) — 서버와 맞춘 뒤 끊긴 채로 web 을 고치고, offline 을 만들고, old 를 지웠다. 1.10.1 은 팀에도 들어 있다.
 */

const FORMER = { '1.9.15': require('../test-support/fixtures/phone-1.9.15.json'), '1.10.1': require('../test-support/fixtures/phone-1.10.1.json') } as Record<
  string,
  { app: Record<string, string>; keychain: Record<string, string> }
>;
const T0 = '2026-10-01T00:00:00.000Z';
const TEAM_ID = '00000000-0000-4000-8000-000000000001';

const originalFetch = globalThis.fetch;
let fake: FakeSync;
let cut: boolean;

const routes: FakeRoute = (url, init) => {
  if (cut) {
    throw new TypeError('Network request failed');
  }
  return accountRoutes(url, init);
};

const ssh = (id: string): SshHostRecord => ({
  id,
  kind: 'ssh',
  label: id,
  hostname: `${id}.example.com`,
  port: 22,
  username: 'ubuntu',
  authType: 'password',
  groupName: null,
  createdAt: T0,
  updatedAt: T0,
});

/** 그 버전의 앱을 쓰던 폰. 서버에는 그 폰이 마지막으로 맞춘 것이 있다. */
function usedToRun(version: string): void {
  Object.entries(FORMER[version].app).forEach(([key, value]) => savedApp.set(key, value));
  Object.entries(FORMER[version].keychain).forEach(([key, value]) => savedKeychain.set(key, value));
  signInPhone();
  const { hosts } = (JSON.parse(FORMER[version].app['dolgate-mobile-store']) as { state: { hosts: SshHostRecord[] } }).state;
  const put = (kind: string, id: string, value: object, at = T0) => fake.writePersonal(kind, id, value, at, PHONE_KEY);
  for (const id of ['web', 'bastion', 'old']) {
    put('hosts', id, id === 'web' ? { ...ssh(id), groupName: 'work', secretRef: 'secret:web', port: 2200 } : ssh(id));
  }
  const phone = hosts.find(({ label }) => label === 'phone')!;
  put('hosts', phone.id, phone, phone.updatedAt);
  put('groups', 'g-work', { id: 'g-work', name: 'work', path: 'work', parentPath: null, createdAt: T0, updatedAt: T0 });
  put('secrets', 'secret:web', { secretRef: 'secret:web', label: 'web', password: 'web-pw', updatedAt: T0 });
}

const labels = () => vaults.personal.hosts.list().map(({ label }) => label).sort();
const passwords = () => vaults.personal.credentials.list().map(({ password }) => password).sort();
const serverHost = (label: string) =>
  fake.personal<SshHostRecord>('hosts', PHONE_KEY).find(host => host.label === label);

const SEEN = ['bastion', 'offline', 'phone', 'web (끊긴 채 고침)', 'win'];

beforeEach(() => {
  cut = false;
  fake = installFakeSync({ routes });
});

afterEach(async () => {
  await act(quitPhone);
  globalThis.fetch = originalFetch;
});

describe.each(['1.9.15', '1.10.1'])('%s 폰에서 업데이트', version => {
  it('끊긴 채 켜도 쓰던 것이 모두 보인다. 다시 켜도 그렇다', async () => {
    usedToRun(version);
    cut = true;
    await launchPhone();
    await until('키체인을 읽음', () => store().secureStateReady);
    for (let round = 0; round < 2; round += 1) {
      expect(labels()).toEqual(SEEN);
      expect(passwords()).toEqual(['offline-pw', 'phone-pw', 'web-pw', 'win-pw']);
      expect(vaults.personal.groups.list().map(({ path }) => path)).toEqual(['work']);
      expect(vaults.personal.snippets.list().map(({ command }) => command)).toEqual(['df -h']);
      expect(vaults.personal.knownHosts.list().map(({ host }) => host)).toEqual(['web.example.com']);
      expect(vaults.personal.awsProfiles.list()).toMatchObject([{ name: 'prod', secretAccessKey: 'prod-secret' }]);
      expect(vaults.personal.tailnets.list()).toMatchObject([{ label: 'corp', authKey: 'tskey-corp' }]);
      expect(store().settings.serverUrl).toBe('https://sync.example.com');
      await restartPhone();
      await until('키체인을 읽음', () => store().secureStateReady);
    }
  });

  it('못 올린 수정·새 호스트·지움이 올라가고, 옛 앱이 두던 자리는 비운다', async () => {
    usedToRun(version);
    await launchPhone();
    await untilSynced();
    expect(serverHost('web (끊긴 채 고침)')).toBeDefined();
    expect(serverHost('offline')).toBeDefined();
    expect(serverHost('old')).toBeUndefined();
    expect(fake.personal<{ password?: string }>('secrets', PHONE_KEY).map(({ password }) => password)).toContain('offline-pw');
    expect(labels()).toEqual(SEEN);

    const left = [...savedApp.keys(), ...savedKeychain.keys()].filter(key => /former|team-vault|managed-|team-secrets/.test(key));
    expect(left).toEqual([]);
    expect(savedApp.get('dolgate-mobile-store')).not.toContain('"hosts"');
  });

  it('업데이트하기 전에 다른 기기가 고친 것이 더 나중이면 그것이 남는다', async () => {
    usedToRun(version);
    fake.writePersonal('hosts', 'bastion', { ...ssh('bastion'), label: 'bastion 고침' }, '2099-01-01T00:00:00.000Z', PHONE_KEY);
    fake.writePersonal('hosts', 'web', null, '2099-01-01T00:00:00.000Z', PHONE_KEY, { deleted: true });
    await launchPhone();
    await untilSynced();
    expect(labels()).toEqual(['bastion 고침', 'offline', 'phone', 'win']);
  });

  it('폰이 잠겨 키체인을 못 읽으면 옛것을 그대로 두고, 읽히면 옮긴다', async () => {
    usedToRun(version);
    const read = keychainMocks.getGenericPassword.getMockImplementation()!;
    keychainMocks.getGenericPassword.mockImplementation(async (options?: { service?: string }) => {
      if (options?.service?.startsWith('dolgate.mobile.managed-')) {
        throw new Error('User interaction is not allowed.');
      }
      return read(options);
    });
    await launchPhone();
    await until('못 읽었다고 알림', () => store().syncStatus.status === 'error');
    expect(savedKeychain.has('dolgate.mobile.managed-secrets')).toBe(true);
    expect(savedApp.has('dolgate-mobile-former-state')).toBe(true);

    keychainMocks.getGenericPassword.mockImplementation(read);
    await restartPhone();
    await untilSynced();
    expect(labels()).toEqual(SEEN);
    expect(passwords()).toContain('offline-pw');
  });

  it('새 자리에 쓰지 못하면 옛것을 지우지 않는다. 다음에 켤 때 다시 옮겨도 그 사이 고친 것은 그대로다', async () => {
    usedToRun(version);
    const write = keychainMocks.setGenericPassword.getMockImplementation()!;
    keychainMocks.setGenericPassword.mockImplementation(async (...args: unknown[]) => {
      const { service } = args[2] as { service: string };
      return service.startsWith('dolgate.mobile.vault.') ? false : write(...args);
    });
    await launchPhone();
    await untilSynced();
    expect(labels()).toEqual(SEEN);
    expect(savedKeychain.has('dolgate.mobile.managed-secrets')).toBe(true);
    const id = vaults.personal.hosts.list().find(({ label }) => label === 'phone')!.id;
    await act(() => store().toggleHostFavorite(id));
    await untilSynced();

    keychainMocks.setGenericPassword.mockImplementation(write);
    await restartPhone();
    await untilSynced();
    expect(passwords()).toEqual(['offline-pw', 'phone-pw', 'web-pw', 'win-pw']);
    expect(vaults.personal.hosts.getById(id)?.favorite).toBe(true);
    expect(savedKeychain.has('dolgate.mobile.managed-secrets')).toBe(false);
  });
});

describe('1.10.1 폰의 팀', () => {
  it('팀의 것과 내 칸이 보이고, 못 올린 별표가 올라간다', async () => {
    usedToRun('1.10.1');
    cut = true;
    await launchPhone();
    await until('키체인을 읽음', () => store().secureStateReady);
    expect(vaults.listTeams()).toMatchObject([{ id: TEAM_ID, name: 'Acme', role: 'member' }]);
    expect(vaults.getHost('acme-app')).toMatchObject({ label: 'acme-app', favorite: true });
    expect(vaults.getCredential('secret:acme')?.password).toBe('acme-pw');
    const { mine, vault } = vaults.getTeam(TEAM_ID)!;
    expect(mine.pending().map(({ kind, id }) => [kind, id])).toEqual([['hostPrefs', 'acme-app']]);
    expect(vault.pending()).toEqual([]);
  });
});

describe('다른 계정', () => {
  it('폰에 남은 것이 다른 계정의 것이면 보이지도 올리지도 않는다', async () => {
    signInPhone();
    fake.writePersonal('hosts', 'web', ssh('web'), T0, PHONE_KEY);
    await launchPhone();
    await untilSynced();
    await quitPhone();
    for (const [key, value] of savedApp) {
      savedApp.set(key, value.replaceAll('user-1@https', 'user-9@https'));
    }
    for (const [key, value] of savedKeychain) {
      savedKeychain.set(key, value.replaceAll('user-1@https', 'user-9@https'));
    }
    cut = true;
    await launchPhone();
    await until('키체인을 읽음', () => store().secureStateReady);
    expect(labels()).toEqual([]);
    expect(vaults.hasPending()).toBe(false);
    expect([...savedApp.values(), ...savedKeychain.values()].join()).not.toContain('user-9@');
  });
});
