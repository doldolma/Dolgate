import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import type { JsonObject, StoredContents, StoredRecord, Vault, VaultContents, VaultCursor, VaultStore } from "@shared";
import { decodeSecretFromStorage, encodeSecretForStorage } from "./secret-store";
import type { StoredEncryptedValue } from "./state-storage";
import { retryWhileHeld, writeFileAtomically } from "./write-file-atomically";

/** 파일 하나 — 볼트 하나와 딸린 것. */
interface VaultFile {
  version: 1;
  /** 이 볼트의 계정. 계정 없이 쓰던 것이면 null 이고, 로그인한 계정의 것이 된다. */
  owner: string | null;
  id: string;
  team: StoredContents["team"];
  vault: StoredPart;
  mine: StoredPart | null;
  /** 비밀이 든 기록과 이 기기에만 두는 값. OS 보안 저장소로 잠근다. */
  sealed: StoredEncryptedValue | null;
}

interface StoredPart {
  cursor: VaultCursor | null;
  records: StoredRecord[];
}

interface Sealed {
  vault: StoredRecord[];
  mine: StoredRecord[];
  local: Readonly<JsonObject>;
}

const NOTHING_SEALED: Sealed = { vault: [], mine: [], local: {} };

/**
 * 볼트마다 파일 하나(storage/vaults/<볼트>.json). 바뀔 때마다 통째로 다시 쓴다 — 임시 파일에 쓰고 이름을 바꾸므로 도중에 꺼져도 앞의
 * 것이 남는다.
 */
export class VaultFiles implements VaultStore {
  /** 파일에 있는 잠근 것과 그 내용. 내용이 그대로면 다시 잠그지 않는다. */
  private readonly sealed = new Map<string, { text: string; value: StoredEncryptedValue }>();
  /** 아직 적지 않은 볼트. 지운 볼트면 null. */
  private readonly unsaved = new Map<string, VaultContents | null>();
  private writing: Promise<void> | null = null;

  constructor(
    private readonly directory: string,
    private readonly owner: () => string | null,
  ) {}

  /**
   * 저장해 둔 볼트들. 다른 계정의 것은 지운다. 파일을 읽지 못하면(윈도우에서 다른 프로그램이 잡고 있을 때) 던진다 — 빈 볼트로 켜면
   * 다음 저장이 그 파일을 덮는다.
   */
  async load(): Promise<StoredContents[]> {
    mkdirSync(this.directory, { recursive: true });
    const stored: StoredContents[] = [];
    for (const name of readdirSync(this.directory).filter((entry) => entry.endsWith(".json"))) {
      const filePath = path.join(this.directory, name);
      const text = retryWhileHeld(() => readFileSync(filePath, "utf8"));
      try {
        const file = JSON.parse(text) as VaultFile;
        if (file.owner === null || file.owner === this.owner()) {
          stored.push(await this.open(file));
          continue;
        }
      } catch (error) {
        console.warn("[vaults] a vault file is damaged; it will be received again", error);
      }
      rmSync(filePath, { force: true });
    }
    return stored;
  }

  private async open({ id, team, vault, mine, sealed }: VaultFile): Promise<StoredContents> {
    // 잠긴 것을 열 수 없으면(사용자가 열쇠고리를 허락하지 않았거나 바뀌었다) 그 기록만 빠진다. 파일의 것은 새로 잠글 것이 생길 때까지
    // 그대로 둔다 — 다음에 열릴 수 있다.
    const text = (sealed && (await decodeSecretFromStorage(sealed))) ?? JSON.stringify(NOTHING_SEALED);
    const secret = JSON.parse(text) as Sealed;
    if (sealed) {
      this.sealed.set(id, { text, value: sealed });
    }
    return {
      id,
      team,
      vault: { cursor: vault.cursor, records: [...vault.records, ...secret.vault] },
      mine: mine && { cursor: mine.cursor, records: [...mine.records, ...secret.mine] },
      local: secret.local,
    };
  }

  save(contents: VaultContents): void {
    this.note(contents.id, contents);
  }

  remove(id: string): void {
    this.note(id, null);
  }

  /** 여태 고친 것이 파일에 다 적힐 때까지 기다린다. 적지 못하면 던지고, 그것은 다음에 적을 때 함께 적는다. */
  saved(): Promise<void> {
    if (!this.writing && this.unsaved.size > 0) {
      this.writing = this.writeUnsaved();
    }
    return this.writing ?? Promise.resolve();
  }

  private note(id: string, contents: VaultContents | null): void {
    this.unsaved.set(id, contents);
    this.saved().catch(() => undefined);
  }

  /** 하나씩 적는다. 적는 사이에 고친 것도 이어서 적으므로 늦게 잠근 것이 나중에 고친 것을 덮지 않는다. */
  private async writeUnsaved(): Promise<void> {
    await null; // 한꺼번에 고친 것은 한 번에 적는다.
    const failed = new Map<string, { contents: VaultContents | null; error: unknown }>();
    while (this.unsaved.size > 0) {
      const [[id, contents]] = this.unsaved;
      this.unsaved.delete(id);
      failed.delete(id);
      try {
        await this.write(id, contents);
      } catch (error) {
        console.warn("[vaults] could not save a vault", error);
        failed.set(id, { contents, error });
      }
    }
    this.writing = null;
    failed.forEach(({ contents }, id) => this.unsaved.set(id, contents));
    const [failure] = failed.values();
    if (failure) {
      throw failure.error;
    }
  }

  private async write(id: string, contents: VaultContents | null): Promise<void> {
    if (!contents) {
      this.sealed.delete(id);
      rmSync(this.pathOf(id), { force: true });
      return;
    }
    const { team, vault, mine, local } = contents;
    const [records, mineRecords] = [split(vault), mine ? split(mine) : null];
    const secret: Sealed = { vault: records.secret, mine: mineRecords?.secret ?? [], local: local.stored() };
    const file: Omit<VaultFile, "sealed"> = {
      version: 1,
      owner: this.owner(),
      id,
      team,
      vault: { cursor: vault.cursor, records: records.plain },
      mine: mine && { cursor: mine.cursor, records: mineRecords!.plain },
    };
    const sealed = await this.seal(id, secret);
    writeFileAtomically(this.pathOf(id), JSON.stringify({ ...file, sealed } satisfies VaultFile));
  }

  private async seal(id: string, secret: Sealed): Promise<StoredEncryptedValue | null> {
    const text = JSON.stringify(secret);
    const last = this.sealed.get(id);
    if (last?.text === text) {
      return last.value;
    }
    if (text === JSON.stringify(NOTHING_SEALED)) {
      this.sealed.delete(id);
      return null;
    }
    const value = await encodeSecretForStorage(text);
    this.sealed.set(id, { text, value });
    return value;
  }

  private pathOf(id: string): string {
    return path.join(this.directory, `${id}.json`);
  }
}

function split(vault: Vault): { plain: StoredRecord[]; secret: StoredRecord[] } {
  const parts = { plain: [] as StoredRecord[], secret: [] as StoredRecord[] };
  for (const { secret, ...record } of vault.stored()) {
    parts[secret ? "secret" : "plain"].push(record);
  }
  return parts;
}
