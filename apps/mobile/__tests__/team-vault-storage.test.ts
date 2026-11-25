import { Buffer } from 'buffer';
import type { MobileTeamVault } from '../src/store/team-sync';
import {
  createTeamVaultStore,
  TEAM_VAULT_CHUNK_CHARS,
  TEAM_VAULTS_INDEX_KEY,
  teamVaultChunkKey,
  teamVaultMetaKey,
  type TeamVaultStorage,
} from '../src/store/team-vault-storage';

// 팀 칸을 팀마다 나눠 두는 저장소. 안드로이드 앱 저장소는 한 값을 2MB 까지만 읽는다 — 예전에는 앱 상태
// 전체를 한 값으로 써서, 호스트 5,000 팀이면 다시 켤 때 상태 전체를 못 읽고 기본값(서버 주소까지)으로 시작했다.

/** 안드로이드 한 줄 한도(CursorWindow 2MB)를 흉내 낸 저장소 — 그보다 큰 값은 읽을 때 던진다. */
function androidLikeStorage(options?: {
  failSetOn?: (key: string) => boolean;
}): TeamVaultStorage & {
  data: Map<string, string>;
  ops: string[];
} {
  const data = new Map<string, string>();
  const ops: string[] = [];
  return {
    data,
    ops,
    getItem: async key => {
      const value = data.get(key) ?? null;
      if (value !== null && Buffer.byteLength(value, 'utf8') > 2 * 1024 * 1024) {
        throw new Error('Row too big to fit into CursorWindow');
      }
      return value;
    },
    setItem: async (key, value) => {
      if (options?.failSetOn?.(key)) {
        throw new Error('disk full');
      }
      ops.push(`set ${key}`);
      data.set(key, value);
    },
    removeItem: async key => {
      ops.push(`remove ${key}`);
      data.delete(key);
    },
    getAllKeys: async () => [...data.keys()],
  };
}

function host(id: string, label: string) {
  return {
    id,
    kind: 'ssh' as const,
    label,
    hostname: `${label}.prod.internal`,
    port: 22,
    username: 'ops',
    authType: 'password' as const,
    groupName: `Prod/${id.length % 7}`,
    secretRef: `secret:${id}`,
    tags: [],
    favorite: null,
    terminalThemeId: null,
    agentForwarding: null,
    createdAt: '2026-11-13T00:00:00.000Z',
    updatedAt: '2026-11-13T00:00:00.000Z',
  };
}

function vault(id: string, hostCount: number, extra: Partial<MobileTeamVault> = {}): MobileTeamVault {
  return {
    id,
    name: `Team ${id}`,
    role: 'member',
    wrappedTeamDek: 'wrapped',
    state: 'ready',
    errorMessage: null,
    hosts: Array.from({ length: hostCount }, (_, index) => host(`${id}-h${index}`, `${id}-${index}`)) as never,
    groups: [{ id: `${id}-g`, name: 'Prod', path: 'Prod', createdAt: 'x', updatedAt: 'x' }] as never,
    knownHosts: [],
    awsProfiles: [],
    tailnets: [],
    snippets: [],
    hostPrefs: [],
    ...extra,
  };
}

describe('team vault storage', () => {
  it('팀마다 나눠 쓰고 그대로 다시 읽는다 — 레코드는 정한 크기 조각으로', async () => {
    const storage = androidLikeStorage();
    // 내 칸의 시각들과 위치('서버에 있는 시각' 표 — 받은 지움 포함)도 가벼운 칸에 함께 남는다.
    const vaults = [
      vault('a', 40),
      vault('b', 3, {
        credentialsUpdatedAt: { 'b-h1': '2026-11-17T00:00:00.000Z' },
        privatePosition: {
          owner: 'user-1@https://sync.example.com',
          appVersion: '1.0.0',
          cursor: { epoch: null, revision: 2 },
          serverAt: { 'hostCredentials\u0000b-h2': Date.parse('2099-01-01T00:00:00.000Z') },
        },
      }),
    ];
    await createTeamVaultStore(storage, { chunkChars: 1000 }).save(vaults);

    const index = JSON.parse(storage.data.get(TEAM_VAULTS_INDEX_KEY) ?? '{}');
    expect(index.teams.map((entry: { id: string }) => entry.id)).toEqual(['a', 'b']);
    expect(index.teams[0].chunks).toBeGreaterThan(1);
    for (const [key, value] of storage.data) {
      if (key.includes(':records:')) {
        expect(value.length).toBeLessThanOrEqual(1000);
      }
    }
    // 가벼운 칸에는 레코드가 없다.
    expect(storage.data.get(teamVaultMetaKey('a'))).not.toContain('"hosts"');

    const reread = await createTeamVaultStore(storage).load();
    expect(reread).toEqual(vaults);
  });

  it('통째로는 2MB 가 넘는 팀(호스트 7,000)도 안드로이드 한 줄 한도 아래로 나눠 써서 다시 읽힌다', async () => {
    const storage = androidLikeStorage();
    const big = vault('big', 7000);
    expect(JSON.stringify(big).length).toBeGreaterThan(2 * 1024 * 1024);
    // 한 값으로 두면 이 저장소가 못 읽는다(예전 모양).
    storage.data.set('one-value', JSON.stringify(big));
    await expect(storage.getItem('one-value')).rejects.toThrow('CursorWindow');
    storage.data.delete('one-value');

    await createTeamVaultStore(storage).save([big]);

    for (const value of storage.data.values()) {
      expect(value.length).toBeLessThanOrEqual(TEAM_VAULT_CHUNK_CHARS);
    }
    const reread = await createTeamVaultStore(storage).load();
    expect(reread?.[0]?.hosts).toHaveLength(7000);
    expect(reread).toEqual([big]);
  });

  it('바뀐 쪽만 쓴다 — 같은 칸이면 쓰지 않고, 가벼운 칸만 바뀌면 레코드는 그대로 둔다', async () => {
    const storage = androidLikeStorage();
    const store = createTeamVaultStore(storage, { chunkChars: 1000 });
    const first = vault('a', 40);
    await store.save([first]);

    storage.ops.length = 0;
    await store.save([first]);
    expect(storage.ops).toEqual([]);

    // 별표처럼 내 칸만 바뀐 것 — 호스트 배열은 그대로다.
    const starred: MobileTeamVault = {
      ...first,
      hostPrefs: [
        {
          id: 'a-h1',
          favorite: true,
          agentForwarding: null,
          rdpCertificateFingerprint: null,
          knownHosts: [],
          updatedAt: '2026-11-16T00:00:00.000Z',
        },
      ],
    };
    await store.save([starred]);
    expect(storage.ops).toEqual([`set ${teamVaultMetaKey('a')}`]);

    const reread = await createTeamVaultStore(storage).load();
    expect(reread).toEqual([starred]);
  });

  it('레코드가 바뀌면 새 세대 조각을 다 쓴 뒤 목차를 바꾸고, 그다음 옛 조각을 지운다', async () => {
    const storage = androidLikeStorage();
    const store = createTeamVaultStore(storage, { chunkChars: 1000 });
    const first = vault('a', 40);
    await store.save([first]);
    const oldChunks = [...storage.data.keys()].filter(key => key.includes(':records:1:'));
    expect(oldChunks.length).toBeGreaterThan(1);

    storage.ops.length = 0;
    const edited = { ...first, hosts: first.hosts.map((item, index) => (index === 3 ? { ...item, label: 'edited' } : item)) };
    await store.save([edited]);

    const indexAt = storage.ops.indexOf(`set ${TEAM_VAULTS_INDEX_KEY}`);
    const newChunkWrites = storage.ops.filter(op => op.startsWith(`set ${teamVaultChunkKey('a', 2, 0).slice(0, -1)}`));
    const removals = storage.ops.filter(op => op.startsWith('remove '));
    expect(newChunkWrites.length).toBeGreaterThan(0);
    expect(storage.ops.indexOf(newChunkWrites.at(-1)!)).toBeLessThan(indexAt);
    expect(removals.sort()).toEqual(oldChunks.map(key => `remove ${key}`).sort());
    expect(Math.min(...removals.map(op => storage.ops.indexOf(op)))).toBeGreaterThan(indexAt);
    expect(await createTeamVaultStore(storage).load()).toEqual([edited]);
  });

  it('레코드를 쓰다 실패하면(꺼짐) 앞 세대가 그대로 읽힌다', async () => {
    let failing = false;
    const storage = androidLikeStorage({
      failSetOn: key => failing && key === teamVaultChunkKey('a', 2, 1),
    });
    const store = createTeamVaultStore(storage, { chunkChars: 1000 });
    const first = vault('a', 40);
    await store.save([first]);

    failing = true;
    const edited = { ...first, hosts: first.hosts.slice(1) };
    await expect(store.save([edited])).rejects.toThrow('disk full');

    expect(await createTeamVaultStore(storage).load()).toEqual([first]);
    // 쓰다 남은 새 세대 조각은 읽을 때 치운다.
    expect([...storage.data.keys()].some(key => key.includes(':records:2:'))).toBe(false);
  });

  // 다시 켤 때 이어 갈 팀 받기의 자리는 목차에 둔다 — 그 자리까지 담은 레코드 세대와 한 번에 바뀌게.
  it('팀 받기의 자리는 목차에 두고 다시 읽는다 — 자리만 바뀌면 레코드 조각은 다시 쓰지 않는다', async () => {
    const storage = androidLikeStorage();
    const store = createTeamVaultStore(storage, { chunkChars: 1000 });
    const position = { owner: 'user-1@https://sync.example.com', appVersion: '1.0.0', cursor: { epoch: null, revision: 7 } };
    const first = vault('a', 10, { syncPosition: position });
    await store.save([first]);
    const index = JSON.parse(storage.data.get(TEAM_VAULTS_INDEX_KEY) ?? '{}');
    expect(index.teams[0].position).toEqual(position);
    expect(storage.data.get(teamVaultMetaKey('a'))).not.toContain('syncPosition');
    expect(await createTeamVaultStore(storage).load()).toEqual([first]);

    storage.ops.length = 0;
    const moved = { ...first, syncPosition: { ...position, cursor: { epoch: null, revision: 8 } } };
    await store.save([moved]);
    expect(storage.ops).toEqual([`set ${teamVaultMetaKey('a')}`, `set ${TEAM_VAULTS_INDEX_KEY}`]);
    expect(await createTeamVaultStore(storage).load()).toEqual([moved]);
  });

  it('새 레코드를 쓰다 목차 전에 꺼지면, 옛 레코드와 옛 자리가 함께 읽힌다', async () => {
    let failIndex = false;
    const storage = androidLikeStorage({ failSetOn: key => failIndex && key === TEAM_VAULTS_INDEX_KEY });
    const store = createTeamVaultStore(storage, { chunkChars: 1000 });
    const old = vault('a', 5, {
      syncPosition: { owner: 'user-1@https://sync.example.com', appVersion: '1.0.0', cursor: { epoch: null, revision: 3 } },
    });
    await store.save([old]);

    failIndex = true;
    const next = {
      ...vault('a', 9),
      syncPosition: { owner: 'user-1@https://sync.example.com', appVersion: '1.0.0', cursor: { epoch: null, revision: 4 } },
    };
    await expect(store.save([next])).rejects.toThrow('disk full');

    const [reread] = (await createTeamVaultStore(storage).load()) ?? [];
    expect(reread.hosts).toHaveLength(5);
    expect(reread.syncPosition).toEqual(old.syncPosition);
  });

  it('빠진 팀은 목차에서 빼고 그 키를 지운다', async () => {
    const storage = androidLikeStorage();
    const store = createTeamVaultStore(storage, { chunkChars: 1000 });
    const a = vault('a', 5);
    const b = vault('b', 5);
    await store.save([a, b]);
    await store.save([a]);
    const teamKeys = () =>
      [...storage.data.keys()].filter(key => key.startsWith('dolgate-mobile-team-vault:'));
    expect(teamKeys().some(key => key.includes(':b:'))).toBe(false);
    expect(teamKeys().some(key => key.includes(':a:'))).toBe(true);
    expect(await createTeamVaultStore(storage).load()).toEqual([a]);

    await store.save([]);
    expect(teamKeys()).toEqual([]);
    expect(JSON.parse(storage.data.get(TEAM_VAULTS_INDEX_KEY) ?? '{}').teams).toEqual([]);
  });

  it('한 번도 나눠 쓴 적이 없으면 null(옛 저장 모양), 목차가 깨졌거나 조각이 없으면 그 팀만 버린다', async () => {
    const storage = androidLikeStorage();
    expect(await createTeamVaultStore(storage).load()).toBeNull();

    await createTeamVaultStore(storage, { chunkChars: 1000 }).save([vault('a', 30), vault('b', 3)]);
    storage.data.delete(teamVaultChunkKey('a', 1, 1));
    expect((await createTeamVaultStore(storage).load())?.map(item => item.id)).toEqual(['b']);

    storage.data.set(TEAM_VAULTS_INDEX_KEY, '{not json');
    expect(await createTeamVaultStore(storage).load()).toEqual([]);
  });
});
