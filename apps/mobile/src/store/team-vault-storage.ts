import type { MobileTeamVault } from './team-sync';

/*
 * 폰에 담아 둔 팀 칸(teamVaults)을 앱 저장소에 팀마다 나눠 둔다.
 *
 * 예전에는 앱 상태 전체를 한 키(dolgate-mobile-store)에 한 값으로 썼다. 호스트 5,000 팀이면 그 값이 2.5MB 였는데, 안드로이드
 * 앱 저장소(SQLite)는 한 줄을 2MB 까지만 읽는다(CursorWindow) — 다시 켤 때 상태 전체를 못 읽고 기본값(서버 주소까지)으로
 * 시작했다. 상태가 조금만 바뀌어도 그 2.5MB 를 통째로 다시 썼다.
 *
 * 그래서 팀마다 가벼운 칸(이름·역할·상태·내 칸·못 올린 변경)과 레코드(호스트·그룹 등)를 따로 둔다. 레코드는 조각으로 나눠
 * 쓰고, 바뀐 팀의 바뀐 쪽만 쓴다. 레코드는 세대를 올려 새 조각을 다 쓴 뒤 목차를 바꾼다 — 쓰다 꺼져도 앞 세대가 그대로다.
 *
 * 다시 켤 때 이어 갈 팀 받기의 자리(syncPosition)는 목차에 둔다 — 그 자리까지 담은 레코드 세대와 한 번에 바뀌게. 다른 칸에
 * 두면 쓰다 꺼졌을 때 옛 레코드에 새 자리가 붙어, 다시 켠 뒤 그 사이 바뀐 것을 영영 받지 않는다.
 */

/** 앱 저장소(AsyncStorage)에서 쓰는 몫. */
export interface TeamVaultStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  /** 있으면 읽을 때 목차에 없는 조각(쓰다 꺼진 것)을 치운다. */
  getAllKeys?(): Promise<readonly string[]>;
}

export const TEAM_VAULTS_INDEX_KEY = 'dolgate-mobile-team-vaults';
const KEY_PREFIX = 'dolgate-mobile-team-vault:';

/**
 * 레코드 조각 하나의 글자 수. 안드로이드는 한 값을 2MB 까지만 읽는데, UTF-8 로 한 글자가 3바이트여도 1.5MB 라 그 아래다.
 */
export const TEAM_VAULT_CHUNK_CHARS = 500_000;

const RECORD_FIELDS = [
  'hosts',
  'groups',
  'knownHosts',
  'awsProfiles',
  'tailnets',
  'snippets',
] as const;

type RecordField = (typeof RECORD_FIELDS)[number];

interface IndexEntry {
  id: string;
  /** 레코드 조각의 세대 — 새로 쓸 때마다 하나씩 올린다. */
  gen: number;
  chunks: number;
  /** 다시 켤 때 이어 갈 팀 받기의 자리(MobileTeamVault.syncPosition) — 모양은 팀 동기화가 읽을 때 본다. */
  position?: unknown;
}

interface Written extends IndexEntry {
  /** 마지막으로 쓴 팀 칸(같은 객체면 다시 쓰지 않는다). */
  vault: MobileTeamVault;
}

export function teamVaultMetaKey(teamId: string): string {
  return `${KEY_PREFIX}${teamId}:meta`;
}

export function teamVaultChunkKey(
  teamId: string,
  gen: number,
  index: number,
): string {
  return `${KEY_PREFIX}${teamId}:records:${gen}:${index}`;
}

function recordsOf(vault: MobileTeamVault): Pick<MobileTeamVault, RecordField> {
  return {
    hosts: vault.hosts,
    groups: vault.groups,
    knownHosts: vault.knownHosts,
    awsProfiles: vault.awsProfiles,
    tailnets: vault.tailnets,
    snippets: vault.snippets,
  };
}

function metaOf(
  vault: MobileTeamVault,
): Omit<MobileTeamVault, RecordField | 'syncPosition'> {
  const {
    hosts: _hosts,
    groups: _groups,
    knownHosts: _knownHosts,
    awsProfiles: _awsProfiles,
    tailnets: _tailnets,
    snippets: _snippets,
    syncPosition: _position,
    ...meta
  } = vault;
  return meta;
}

function splitText(text: string, size: number): string[] {
  const parts: string[] = [];
  for (let start = 0; start < text.length; start += size) {
    parts.push(text.slice(start, start + size));
  }
  return parts.length > 0 ? parts : [''];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 읽은 칸을 팀 칸으로 — 모양이 틀리면 null(그 팀은 다시 받는다). */
function toVault(
  meta: unknown,
  records: unknown,
  position: unknown,
): MobileTeamVault | null {
  if (!isRecord(meta) || typeof meta.id !== 'string' || !meta.id) {
    return null;
  }
  const source = isRecord(records) ? records : {};
  const { syncPosition: _ignored, ...rest } = meta;
  const vault = { ...rest } as Record<string, unknown>;
  if (position !== undefined) {
    vault.syncPosition = position;
  }
  for (const field of RECORD_FIELDS) {
    vault[field] = Array.isArray(source[field]) ? source[field] : [];
  }
  if (!Array.isArray(vault.hostPrefs)) {
    vault.hostPrefs = [];
  }
  return vault as unknown as MobileTeamVault;
}

function readIndex(raw: string): IndexEntry[] {
  const parsed: unknown = JSON.parse(raw);
  const teams = isRecord(parsed) && Array.isArray(parsed.teams) ? parsed.teams : [];
  return teams.filter(
    (entry): entry is IndexEntry =>
      isRecord(entry) &&
      typeof entry.id === 'string' &&
      entry.id.length > 0 &&
      Number.isInteger(entry.gen) &&
      Number.isInteger(entry.chunks) &&
      (entry.chunks as number) >= 0,
  );
}

export interface TeamVaultStore {
  /**
   * 저장된 팀 칸. 아직 한 번도 나눠 쓴 적이 없으면 null — 옛 저장 모양이면 앱 상태 안의 teamVaults 를 쓴다(다음 쓰기가 옮긴다).
   */
  load(): Promise<MobileTeamVault[] | null>;
  /** 지금 팀 칸을 쓴다 — 바뀐 팀의 바뀐 쪽만. 쓰기는 줄을 선다. */
  save(vaults: readonly MobileTeamVault[]): Promise<void>;
}

export function createTeamVaultStore(
  storage: TeamVaultStorage,
  options: { chunkChars?: number } = {},
): TeamVaultStore {
  const chunkChars = options.chunkChars ?? TEAM_VAULT_CHUNK_CHARS;
  let written = new Map<string, Written>();
  /** 저장소에 목차가 있는가(한 번이라도 나눠 썼다). */
  let indexed = false;
  let tail: Promise<void> = Promise.resolve();

  const chunkKeysOf = (entry: IndexEntry): string[] =>
    Array.from({ length: entry.chunks }, (_, index) =>
      teamVaultChunkKey(entry.id, entry.gen, index),
    );

  async function load(): Promise<MobileTeamVault[] | null> {
    const rawIndex = await storage.getItem(TEAM_VAULTS_INDEX_KEY);
    if (rawIndex === null) {
      return null;
    }
    let entries: IndexEntry[] = [];
    try {
      entries = readIndex(rawIndex);
    } catch {
      // 목차가 깨졌다 — 팀 칸은 다시 받는다.
    }
    const vaults: MobileTeamVault[] = [];
    const next = new Map<string, Written>();
    for (const entry of entries) {
      try {
        const rawMeta = await storage.getItem(teamVaultMetaKey(entry.id));
        if (rawMeta === null) {
          continue;
        }
        const parts: string[] = [];
        for (const key of chunkKeysOf(entry)) {
          const part = await storage.getItem(key);
          if (part === null) {
            throw new Error(`missing ${key}`);
          }
          parts.push(part);
        }
        const vault = toVault(
          JSON.parse(rawMeta),
          entry.chunks > 0 ? JSON.parse(parts.join('')) : {},
          entry.position,
        );
        if (vault && vault.id === entry.id && !next.has(vault.id)) {
          vaults.push(vault);
          next.set(vault.id, { ...entry, vault });
        }
      } catch {
        // 그 팀만 버린다 — 다음 받기가 다시 채운다.
      }
    }
    written = next;
    indexed = true;
    await removeOrphans().catch(() => undefined);
    return vaults;
  }

  /** 목차에 없는 팀 칸 키(쓰다 꺼진 조각·옛 세대)를 치운다. */
  async function removeOrphans(): Promise<void> {
    if (!storage.getAllKeys) {
      return;
    }
    const live = new Set<string>();
    for (const entry of written.values()) {
      live.add(teamVaultMetaKey(entry.id));
      for (const key of chunkKeysOf(entry)) {
        live.add(key);
      }
    }
    for (const key of await storage.getAllKeys()) {
      if (key.startsWith(KEY_PREFIX) && !live.has(key)) {
        await storage.removeItem(key);
      }
    }
  }

  async function write(vaults: readonly MobileTeamVault[]): Promise<void> {
    const next = new Map<string, Written>();
    const stale: string[] = [];
    for (const vault of vaults) {
      const before = written.get(vault.id);
      if (before?.vault === vault) {
        next.set(vault.id, before);
        continue;
      }
      let gen = before?.gen ?? 0;
      let chunks = before?.chunks ?? 0;
      const recordsChanged =
        !before ||
        RECORD_FIELDS.some(field => before.vault[field] !== vault[field]);
      if (recordsChanged) {
        const parts = splitText(JSON.stringify(recordsOf(vault)), chunkChars);
        gen += 1;
        for (let index = 0; index < parts.length; index += 1) {
          await storage.setItem(teamVaultChunkKey(vault.id, gen, index), parts[index]);
        }
        if (before) {
          stale.push(...chunkKeysOf(before));
        }
        chunks = parts.length;
      }
      await storage.setItem(teamVaultMetaKey(vault.id), JSON.stringify(metaOf(vault)));
      next.set(vault.id, {
        id: vault.id,
        gen,
        chunks,
        ...(vault.syncPosition ? { position: vault.syncPosition } : {}),
        vault,
      });
    }
    for (const entry of written.values()) {
      if (!next.has(entry.id)) {
        stale.push(teamVaultMetaKey(entry.id), ...chunkKeysOf(entry));
      }
    }
    const entriesOf = (map: Map<string, Written>) =>
      [...map.values()].map(({ id, gen, chunks, position }) => ({
        id,
        gen,
        chunks,
        ...(position !== undefined ? { position } : {}),
      }));
    const indexOf = (map: Map<string, Written>) => JSON.stringify(entriesOf(map));
    if (!indexed || indexOf(written) !== indexOf(next)) {
      await storage.setItem(
        TEAM_VAULTS_INDEX_KEY,
        JSON.stringify({ v: 1, teams: entriesOf(next) }),
      );
      indexed = true;
    }
    written = next;
    // 목차를 바꾼 뒤에 옛 조각을 지운다 — 그 사이 꺼져도 목차는 늘 다 쓴 조각을 가리킨다.
    for (const key of stale) {
      await storage.removeItem(key);
    }
  }

  function save(vaults: readonly MobileTeamVault[]): Promise<void> {
    tail = tail.catch(() => undefined).then(() => write(vaults));
    return tail;
  }

  return { load, save };
}
