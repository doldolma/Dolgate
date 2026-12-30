import { utf8ByteLength, VaultSet } from '@dolssh/shared-core';
import { VaultStorage, type PlainStorage, type SealedStorage } from '../src/store/vault-storage';

const OWNER = 'user-1@https://sync.example.com';
const TEAM = { id: 'team-1', name: 'Acme', role: 'member' as const, wrappedTeamDek: 'key' };

/** 폰의 저장소 — 쓴 것을 센다. fail 에 넣은 쪽은 쓰기에 실패한다. */
function phone() {
  const app = new Map<string, string>();
  const keychain = new Map<string, string>();
  const written: string[] = [];
  const fail = new Set<'app' | 'keychain'>();
  const guard = (part: 'app' | 'keychain') => {
    if (fail.has(part)) {
      throw new Error(`cannot write to the ${part}`);
    }
  };
  const plain: PlainStorage = {
    getAllKeys: async () => [...app.keys()],
    getMany: async keys => Object.fromEntries(keys.map(key => [key, app.get(key) ?? null])),
    setMany: async entries => {
      guard('app');
      Object.entries(entries).forEach(([key, value]) => {
        app.set(key, value);
        written.push(key);
      });
    },
    removeMany: async keys => keys.forEach(key => app.delete(key)),
  };
  const sealed: SealedStorage = {
    load: async id => keychain.get(id) ?? null,
    save: async (id, text) => {
      guard('keychain');
      keychain.set(id, text);
      written.push(`keychain:${id}`);
    },
    remove: async id => void keychain.delete(id),
  };
  return { app, keychain, written, fail, plain, sealed };
}

type Phone = ReturnType<typeof phone>;

function vaultSet(store: VaultStorage): VaultSet {
  return new VaultSet({ store, deviceId: () => 'phone', currentSave: () => ({}), teamsEnabled: () => true });
}

/** 앱을 켠다. sealed 가 false 면 키체인은 아직 읽지 않았다. */
async function open({ plain, sealed }: Phone, { owner = OWNER, unseal = true } = {}) {
  const store = new VaultStorage(plain, sealed);
  const set = vaultSet(store);
  set.load(await store.load());
  const readKeychain = async () => {
    store.owner = owner;
    const { vault, local } = set.personal;
    const contents = [
      { id: 'personal', team: null, vault, mine: null, local },
      ...set.listTeams().map(({ id }) => set.getTeam(id)!),
    ];
    await store.loadSealed(contents, stored => set.load(stored));
  };
  if (unseal) {
    await readKeychain();
  }
  return { store, set, readKeychain, vault: set.personal.vault };
}

const host = (id: string, more: object = {}) => ({ id, kind: 'ssh', label: id, hostname: `${id}.example.com`, port: 22, username: 'me', ...more });
const received = (kind: string, value: { id: string }) => ({ kind, id: value.id, value, at: '2026-12-01T00:00:00.000Z' });

function fill(set: VaultSet): void {
  const { vault, local } = set.personal;
  vault.receive({ records: [received('hosts', host('web')), received('snippets', { id: 's1' })], full: true, cursor: { revision: 7, epoch: 1 } });
  vault.put('hosts', 'web', { ...host('web'), port: 2222 });
  vault.put('secrets', 'secret:1', { secretRef: 'secret:1', label: '가', password: 'pw' });
  local.set('knownHostSeenAt', 'k1', '2026-12-01');
  set.putTeam(TEAM);
  const team = set.getTeam(TEAM.id)!;
  team.vault.receive({ records: [received('hosts', host('app')), received('secrets', { id: 'secret:t', password: 'team-pw' } as never)], full: true, cursor: { revision: 3, epoch: null } });
  team.mine.put('hostCredentials', 'app', { id: 'app', credentials: { password: 'my-pw' } });
  team.local.set('awsKey', 'p1', { secretAccessKey: 'aws-secret' });
}

const snapshot = (set: VaultSet) =>
  [set.personal, ...set.listTeams().map(({ id }) => set.getTeam(id)!)].map(({ vault, local, ...rest }) => ({
    cursor: vault.cursor,
    records: [...vault.stored()].sort((a, b) => (a.kind + a.id < b.kind + b.id ? -1 : 1)),
    mine: 'mine' in rest && rest.mine && 'stored' in rest.mine ? [...rest.mine.stored()] : null,
    local: local.stored(),
  }));

describe('폰의 볼트 저장', () => {
  it('다시 켜면 모두 그대로다 — 받은 자리, 못 올린 수정, 팀과 내 칸, 이 폰의 값', async () => {
    const device = phone();
    const { store, set } = await open(device);
    fill(set);
    expect(await store.flush()).toBe(true);
    const again = await open(device);
    expect(snapshot(again.set)).toEqual(snapshot(set));
    expect(again.set.listTeams()).toEqual([TEAM]);
    expect(again.vault.pending().map(({ id }) => id)).toEqual(expect.arrayContaining(['web', 'secret:1']));
  });

  it('비밀이 든 기록과 이 폰의 값은 키체인에만 있다', async () => {
    const device = phone();
    const { store, set } = await open(device);
    fill(set);
    await store.flush();
    const inApp = [...device.app.values()].join();
    expect(inApp).toContain('web.example.com');
    for (const secret of ['"pw"', 'team-pw', 'my-pw', 'aws-secret']) {
      expect(inApp).not.toContain(secret);
      expect([...device.keychain.values()].join()).toContain(secret);
    }
  });

  it('키체인을 읽기 전에도 비밀이 아닌 것은 보인다. 그동안 키체인에는 쓰지 않는다', async () => {
    const device = phone();
    const first = await open(device);
    fill(first.set);
    await first.store.flush();
    const before = new Map(device.keychain);

    const { store, set, vault, readKeychain } = await open(device, { unseal: false });
    expect(vault.get('hosts', 'web')).toMatchObject({ port: 2222 });
    expect(vault.get('secrets', 'secret:1')).toBeNull();
    vault.put('secrets', 'secret:2', { secretRef: 'secret:2', label: '나', password: 'pw2' });
    expect(await store.flush()).toBe(false);
    expect(device.keychain).toEqual(before);

    await readKeychain();
    expect(await store.flush()).toBe(true);
    expect(set.personal.credentials.list().map(({ password }) => password)).toEqual(['pw', 'pw2']);
    expect((await open(device)).set.personal.credentials.list().map(({ password }) => password)).toEqual(['pw', 'pw2']);
  });

  it('바뀐 칸만 다시 쓴다', async () => {
    const device = phone();
    const { store, vault } = await open(device);
    vault.receive({ records: Array.from({ length: 500 }, (_, index) => received('hosts', host(`h${index}`))), full: true, cursor: null });
    await store.flush();
    device.written.length = 0;
    vault.put('snippets', 's1', { id: 's1', label: '가' });
    await store.flush();
    // 머리 하나, 스니펫이 든 칸, 그 이력이 든 칸이 전부다. 키체인은 그대로다.
    expect(device.written.length).toBeLessThanOrEqual(3);
    expect(device.written.some(key => key.startsWith('keychain'))).toBe(false);
  });

  it('호스트 7,000개도 안드로이드가 읽을 수 있는 크기(2MB)보다 한참 작은 값으로 나뉜다', async () => {
    const device = phone();
    const { store, vault } = await open(device);
    const notes = { text: '메모'.repeat(200) };
    vault.receive({ records: Array.from({ length: 7_000 }, (_, index) => received('hosts', host(`host-${index}`, { notes }))), full: true, cursor: null });
    await store.flush();
    const sizes = [...device.app.values()].map(value => utf8ByteLength(value));
    expect(sizes.reduce((total, size) => total + size, 0)).toBeGreaterThan(8 * 1024 * 1024);
    expect(Math.max(...sizes)).toBeLessThan(512 * 1024);
    expect((await open(device)).vault.list('hosts')).toHaveLength(7_000);
  });

  it.each(['app', 'keychain'] as const)('쓰지 못하면(%s) 남겨 두었다가 다음에 함께 쓴다', async part => {
    const device = phone();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { store, vault } = await open(device);
      await store.flush();
      device.fail.add(part);
      vault.put('hosts', 'web', host('web'));
      vault.put('secrets', 'secret:1', { secretRef: 'secret:1', label: '가', password: 'pw' });
      expect(await store.flush()).toBe(false);
      vault.put('hosts', 'web', null);
      vault.put('hosts', 'new', host('new'));
      expect(await store.flush()).toBe(false);
      device.fail.clear();
      expect(await store.flush()).toBe(true);
      const { set } = await open(device);
      expect(set.personal.hosts.list().map(({ id }) => id)).toEqual(['new']);
      expect(set.personal.credentials.getById('secret:1')?.password).toBe('pw');
    } finally {
      warn.mockRestore();
    }
  });

  it('지운 것과 빈 칸은 남지 않는다. 팀을 지우면 그 팀의 것이 모두 사라진다', async () => {
    const device = phone();
    const { store, set, vault } = await open(device);
    fill(set);
    await store.flush();
    vault.receive({ records: [], full: false, cursor: null });
    vault.clear();
    set.removeTeam(TEAM.id);
    await store.flush();
    expect([...device.app.keys()]).toEqual(['dolgate-vault:personal']);
    expect([...device.keychain.keys()]).toEqual(['personal']);
    expect([...device.app.values(), ...device.keychain.values()].join()).not.toMatch(/web|app\.example|pw/);
  });

  it('다른 계정의 키체인 글은 담지 않는다', async () => {
    const device = phone();
    const { store, set } = await open(device);
    fill(set);
    await store.flush();
    const other = await open(device, { owner: 'user-2@https://sync.example.com' });
    expect(other.set.personal.credentials.list()).toEqual([]);
  });

  it('읽는 사이 계정을 나갔으면 담지 않는다', async () => {
    const device = phone();
    const { store, set } = await open(device);
    fill(set);
    await store.flush();
    const reading: VaultStorage = new VaultStorage(device.plain, {
      ...device.sealed,
      load: async id => {
        reading.forgetOwner();
        return device.sealed.load(id);
      },
    });
    reading.owner = OWNER;
    const { vault, local } = set.personal;
    const take = jest.fn();
    await reading.loadSealed([{ id: 'personal', team: null, vault, mine: null, local }], take);
    expect(take).not.toHaveBeenCalled();
  });

  it('깨진 칸이 있으면 그 칸만 버린다', async () => {
    const device = phone();
    const { store, vault } = await open(device);
    vault.receive({ records: Array.from({ length: 200 }, (_, index) => received('hosts', host(`h${index}`))), full: true, cursor: null });
    await store.flush();
    const broken = [...device.app.keys()].find(key => key.includes('#'))!;
    const lost = (JSON.parse(device.app.get(broken)!) as { vault: unknown[] }).vault.length;
    device.app.set(broken, '{"vault":[{');
    expect((await open(device)).vault.list('hosts')).toHaveLength(200 - lost);
    device.app.set('dolgate-vault:personal', '{');
    expect((await open(device)).vault.list('hosts')).toHaveLength(0);
  });
});
