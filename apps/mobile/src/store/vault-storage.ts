import {
  vaultRecordKey,
  type JsonObject,
  type RecordId,
  type StoredContents,
  type StoredRecord,
  type TeamInfo,
  type VaultContents,
  type VaultCursor,
  type VaultStore,
} from '@dolssh/shared-core';

/*
 * 폰의 볼트 저장. 비밀이 없는 기록은 앱 저장소에, 비밀이 든 기록과 이 폰에만 두는 값은 키체인에 둔다.
 *
 * 앱 저장소는 한 값을 통째로 쓰고, 안드로이드는 2MB 넘는 값을 읽지 못한다. 그래서 기록을 볼트마다 여러 칸에 나눠 담고 바뀐 칸만 쓴다. 쓰다
 * 꺼지면 칸끼리 때가 다를 수 있지만, 앱을 켤 때마다 서버의 것을 통째로 받으므로 그때 맞는다.
 */

const PREFIX = 'dolgate-vault:';
const BUCKETS = 64;

/** 앱 저장소(AsyncStorage)에서 쓰는 몫. */
export interface PlainStorage {
  getAllKeys(): Promise<string[]>;
  getMany(keys: string[]): Promise<Record<string, string | null>>;
  setMany(entries: Record<string, string>): Promise<void>;
  removeMany(keys: string[]): Promise<void>;
}

/** 키체인 — 볼트마다 하나. */
export interface SealedStorage {
  load(vaultId: string): Promise<string | null>;
  save(vaultId: string, text: string): Promise<void>;
  remove(vaultId: string): Promise<void>;
}

/** 볼트마다 하나 두는 머리. */
interface Head {
  /** 이 볼트의 계정. */
  owner: string | null;
  team: TeamInfo | null;
  cursor: VaultCursor | null;
  mineCursor: VaultCursor | null;
}

interface Records {
  vault: StoredRecord[];
  mine: StoredRecord[];
}

interface Sealed extends Records {
  owner: string | null;
  local: Readonly<JsonObject>;
}

/** 아직 쓰지 않은 것. */
interface Unsaved {
  /** 볼트를 지웠으면 null. */
  contents: VaultContents | null;
  /** 바뀐 칸. */
  buckets: ReadonlySet<number>;
  /** 키체인에 둘 것이 바뀌었는가. */
  sealed: boolean;
}

const headKey = (vaultId: string) => `${PREFIX}${vaultId}`;
const bucketKey = (vaultId: string, bucket: number) => `${PREFIX}${vaultId}#${bucket}`;

function bucketOf({ kind, id }: RecordId): number {
  let hash = 0;
  for (const char of vaultRecordKey(kind, id)) {
    hash = (hash * 31 + char.codePointAt(0)!) % 0x7fffffff;
  }
  return hash % BUCKETS;
}

/** 읽을 수 없으면 null — 그것만 버린다. 서버의 것으로 다시 찬다. */
function parse<T>(text: string | null | undefined): T | null {
  try {
    return JSON.parse(text ?? 'null') as T | null;
  } catch {
    return null;
  }
}

/** 앞서 쓰지 못한 것과 새것을 합친다. */
function both(older: Unsaved | undefined, newer: Unsaved): Unsaved {
  return { contents: newer.contents, buckets: new Set([...(older?.buckets ?? []), ...newer.buckets]), sealed: older?.sealed === true || newer.sealed };
}

export class VaultStorage implements VaultStore {
  /** 담아 둔 볼트들의 계정. 쓸 때 함께 적는다. */
  owner: string | null = null;
  private readonly unsaved = new Map<string, Unsaved>();
  private writing: Promise<void> = Promise.resolve();
  /** 볼트마다 키체인에 있는 글. 아직 읽지 않았으면 null 이고, 그동안은 키체인에 쓰지 않는다 — 읽지 못한 것을 덮는다. */
  private sealed: Map<string, string> | null = null;

  constructor(
    private readonly plain: PlainStorage,
    private readonly keychain: SealedStorage,
  ) {}

  // ── 읽기 ─────────────────────────────────────────────────────────────────

  /** 앱 저장소의 것 — 앱을 켤 때 읽는다. 키체인의 것은 뒤이어 loadSealed 로 읽는다. */
  async load(): Promise<StoredContents[]> {
    this.sealed = null;
    const keys = (await this.plain.getAllKeys()).filter(key => key.startsWith(PREFIX));
    const values = await this.plain.getMany(keys);
    const read = <T>(key: string) => parse<T>(values[key]);
    return keys
      .filter(key => !key.includes('#'))
      .flatMap(key => {
        const head = read<Head>(key);
        if (!head) {
          return [];
        }
        this.owner = head.owner;
        const buckets = keys.filter(other => other.startsWith(`${key}#`)).flatMap(other => read<Records>(other) ?? []);
        return [
          {
            id: key.slice(PREFIX.length),
            team: head.team,
            vault: { cursor: head.cursor, records: buckets.flatMap(({ vault }) => vault) },
            mine: head.team && { cursor: head.mineCursor, records: buckets.flatMap(({ mine }) => mine) },
            local: {},
          },
        ];
      });
  }

  /** 이 계정의 키체인까지 읽었는가. */
  isOpen(owner: string): boolean {
    return this.sealed !== null && this.owner === owner;
  }

  /** 키체인의 것을 읽어 take 에 건넨다 — 앱 저장소의 것을 담은 볼트들에 더 담을 몫이다. 다른 계정의 것은 버린다. */
  async loadSealed(vaults: readonly VaultContents[], take: (stored: StoredContents[]) => void): Promise<void> {
    const { owner } = this;
    const sealed = new Map<string, string>();
    const stored: StoredContents[] = [];
    for (const { id, team, vault, mine } of vaults) {
      const text = await this.keychain.load(id);
      const secret = parse<Sealed>(text);
      if (secret?.owner === owner) {
        sealed.set(id, text!);
        stored.push({
          id,
          team,
          vault: { cursor: vault.cursor, records: secret.vault },
          mine: mine && { cursor: mine.cursor, records: secret.mine },
          local: secret.local,
        });
      }
    }
    if (this.owner !== owner) {
      return; // 읽는 사이 계정을 나갔다.
    }
    // 담은 다음에 쓴다. 먼저 쓰면 키체인에 있던 것이 빠진 채로 덮는다.
    take(stored);
    this.sealed = sealed;
    void this.flush();
  }

  // ── 쓰기 ─────────────────────────────────────────────────────────────────

  save(contents: VaultContents, touched: { vault: readonly RecordId[]; mine: readonly RecordId[] }): void {
    const { vault, mine } = contents;
    const records = [...touched.vault, ...touched.mine];
    const sealed =
      records.length === 0 ||
      touched.vault.some(({ kind, id }) => vault.isSecret(kind, id)) ||
      touched.mine.some(({ kind, id }) => mine?.isSecret(kind, id));
    this.enqueue(contents.id, { contents, buckets: new Set(records.map(bucketOf)), sealed });
  }

  remove(vaultId: string): void {
    this.enqueue(vaultId, { contents: null, buckets: new Set(), sealed: true });
  }

  /** 계정을 나간다. 볼트를 비우기 전에 부른다 — 아직 읽지 않은 키체인의 것까지 비운다. */
  forgetOwner(): void {
    this.owner = null;
    this.sealed = new Map();
  }

  /** 쓰지 못하고 남은 것이 있으면 다시 쓰고 기다린다. 다 썼으면 true — 폰이 잠겨 있으면 키체인에 쓰지 못한다. */
  async flush(): Promise<boolean> {
    this.writing = this.writing.then(() => this.write());
    await this.writing;
    return this.unsaved.size === 0;
  }

  private enqueue(vaultId: string, item: Unsaved): void {
    this.unsaved.set(vaultId, both(this.unsaved.get(vaultId), item));
    void this.flush();
  }

  private async write(): Promise<void> {
    const waiting = [...this.unsaved];
    this.unsaved.clear();
    for (const [vaultId, item] of waiting) {
      try {
        await (item.contents ? this.writeVault(item.contents, item) : this.erase(vaultId));
      } catch (error) {
        console.warn('[vaults] could not save a vault; it will be tried again', error);
        this.unsaved.set(vaultId, both(item, this.unsaved.get(vaultId) ?? item));
      }
    }
  }

  private async writeVault({ id, team, vault, mine, local }: VaultContents, { buckets, sealed: sealedChanged }: Unsaved): Promise<void> {
    const plain = new Map([...buckets].map((bucket): [number, Records] => [bucket, { vault: [], mine: [] }]));
    const sealed: Sealed = { owner: this.owner, vault: [], mine: [], local: local.stored() };
    for (const part of ['vault', 'mine'] as const) {
      for (const { secret, ...record } of { vault, mine }[part]?.stored() ?? []) {
        (secret ? sealed : plain.get(bucketOf(record)))?.[part].push(record);
      }
    }
    const head: Head = { owner: this.owner, team, cursor: vault.cursor, mineCursor: mine?.cursor ?? null };
    const [full, empty] = [true, false].map(wanted => [...plain].filter(([, records]) => records.vault.length + records.mine.length > 0 === wanted));
    await this.plain.setMany({
      [headKey(id)]: JSON.stringify(head),
      ...Object.fromEntries(full.map(([bucket, records]) => [bucketKey(id, bucket), JSON.stringify(records)])),
    });
    if (empty.length > 0) {
      await this.plain.removeMany(empty.map(([bucket]) => bucketKey(id, bucket)));
    }
    if (!sealedChanged) {
      return;
    }
    if (!this.sealed) {
      const later: Unsaved = { contents: { id, team, vault, mine, local }, buckets: new Set(), sealed: true };
      this.unsaved.set(id, both(this.unsaved.get(id), later));
      return;
    }
    const text = JSON.stringify(sealed);
    if (this.sealed.get(id) !== text) {
      await this.keychain.save(id, text);
      this.sealed.set(id, text);
    }
  }

  private async erase(vaultId: string): Promise<void> {
    await this.plain.removeMany([headKey(vaultId), ...Array.from({ length: BUCKETS }, (_, bucket) => bucketKey(vaultId, bucket))]);
    await this.keychain.remove(vaultId);
    this.sealed?.delete(vaultId);
  }
}
