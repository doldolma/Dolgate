import type { LogPart, LogStore, OwnLog, StoredLog } from '@dolssh/shared-core';
import type { PlainStorage } from './vault-storage';

/*
 * 아직 안 올린 로그를 앱 저장소에 둔다 — 끊겼거나 앱이 꺼져도 다음에 올라간다. 볼트마다 한 값이다. 안드로이드는 2MB 넘는 값을 읽지
 * 못하므로 쌓는 크기를 그 아래로 정한다(LOG_QUEUE_BYTES). 폰은 로그를 보이지 않아 받은 것은 없다.
 */

const PREFIX = 'dolgate-log:';
/** 1.10.1 까지의 앱이 모든 팀의 줄을 한 값에 두던 자리. */
const FORMER_KEY = 'dolgate-mobile-team-history';

/** 볼트마다 쌓는 크기 — 안드로이드가 읽는 한도의 반. */
export const LOG_QUEUE_BYTES = 1024 * 1024;

interface FormerQueue {
  teams?: Record<string, Array<{ eventId: string; createdAt: string; body: OwnLog['queue'][number]['body'] }>>;
}

export class LogStorage implements LogStore {
  private readonly logs = new Map<string, Partial<StoredLog>>();
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly plain: PlainStorage) {}

  /** 앱을 켤 때 한 번 읽는다. 그 뒤로는 메모리의 것을 준다. */
  async read(): Promise<void> {
    const keys = (await this.plain.getAllKeys()).filter(key => key.startsWith(PREFIX) || key === FORMER_KEY);
    const values = await this.plain.getMany(keys);
    this.logs.clear();
    for (const key of keys.filter(each => each !== FORMER_KEY)) {
      const own = parse<OwnLog>(values[key]);
      if (own) {
        this.logs.set(key.slice(PREFIX.length), { own });
      }
    }
    if (keys.includes(FORMER_KEY)) {
      this.adopt(parse<FormerQueue>(values[FORMER_KEY]));
    }
  }

  private adopt(former: FormerQueue | null): void {
    for (const [vaultId, lines] of Object.entries(former?.teams ?? {})) {
      const queue = lines.map(({ eventId: id, createdAt, body }) => ({ id, createdAt, body }));
      this.save(vaultId, 'own', { shared: null, clearedAt: null, ...this.logs.get(vaultId)?.own, queue });
    }
    this.write(() => this.plain.removeMany([FORMER_KEY]));
  }

  list(): string[] {
    return [...this.logs.keys()];
  }

  load(vaultId: string): Partial<StoredLog> | null {
    return this.logs.get(vaultId) ?? null;
  }

  save<Part extends LogPart>(vaultId: string, part: Part, value: StoredLog[Part]): void {
    this.logs.set(vaultId, { ...this.logs.get(vaultId), [part]: value });
    this.write(async () => {
      const own = this.logs.get(vaultId)?.own;
      const key = PREFIX + vaultId;
      await (own && own.queue.length > 0 ? this.plain.setMany({ [key]: JSON.stringify(own) }) : this.plain.removeMany([key]));
    });
  }

  remove(vaultId: string): void {
    this.logs.delete(vaultId);
    this.write(() => this.plain.removeMany([PREFIX + vaultId]));
  }

  /** 쓰던 것을 다 쓸 때까지 기다린다. */
  flush(): Promise<void> {
    return this.writing;
  }

  /** 차례대로 쓴다. 쓰지 못해도 하던 일은 이어 간다 — 메모리의 줄은 그대로 올라간다. */
  private write(run: () => Promise<void>): void {
    this.writing = this.writing.then(run).catch(error => {
      console.warn('[logs] could not save', error);
    });
  }
}

function parse<T>(text: string | null | undefined): T | null {
  try {
    return JSON.parse(text ?? 'null') as T | null;
  } catch {
    return null;
  }
}
