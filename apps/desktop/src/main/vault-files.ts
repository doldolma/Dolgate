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

  constructor(
    private readonly directory: string,
    private readonly owner: () => string | null,
  ) {}

  /**
   * 저장해 둔 볼트들. 다른 계정의 것은 지운다. 파일을 읽지 못하면(윈도우에서 다른 프로그램이 잡고 있을 때) 던진다 — 빈 볼트로 켜면
   * 다음 저장이 그 파일을 덮는다.
   */
  load(): StoredContents[] {
    mkdirSync(this.directory, { recursive: true });
    return readdirSync(this.directory)
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) => {
        const filePath = path.join(this.directory, name);
        const text = retryWhileHeld(() => readFileSync(filePath, "utf8"));
        try {
          const file = JSON.parse(text) as VaultFile;
          if (file.owner === null || file.owner === this.owner()) {
            return [this.open(file)];
          }
        } catch (error) {
          console.warn("[vaults] a vault file is damaged; it will be received again", error);
        }
        rmSync(filePath, { force: true });
        return [];
      });
  }

  private open({ id, team, vault, mine, sealed }: VaultFile): StoredContents {
    // 잠긴 것을 열 수 없으면(사용자가 열쇠고리를 허락하지 않았거나 바뀌었다) 그 기록만 빠진다. 파일의 것은 새로 잠글 것이 생길 때까지
    // 그대로 둔다 — 다음에 열릴 수 있다.
    const text = (sealed && decodeSecretFromStorage(sealed)) ?? JSON.stringify(NOTHING_SEALED);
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

  save({ id, team, vault, mine, local }: VaultContents): void {
    const [records, mineRecords] = [split(vault), mine ? split(mine) : null];
    const secret: Sealed = { vault: records.secret, mine: mineRecords?.secret ?? [], local: local.stored() };
    const file: VaultFile = {
      version: 1,
      owner: this.owner(),
      id,
      team,
      vault: { cursor: vault.cursor, records: records.plain },
      mine: mine && { cursor: mine.cursor, records: mineRecords!.plain },
      sealed: this.seal(id, secret),
    };
    writeFileAtomically(this.pathOf(id), JSON.stringify(file));
  }

  remove(id: string): void {
    this.sealed.delete(id);
    rmSync(this.pathOf(id), { force: true });
  }

  private seal(id: string, secret: Sealed): StoredEncryptedValue | null {
    const text = JSON.stringify(secret);
    const last = this.sealed.get(id);
    if (last?.text === text) {
      return last.value;
    }
    if (text === JSON.stringify(NOTHING_SEALED)) {
      this.sealed.delete(id);
      return null;
    }
    const value = encodeSecretForStorage(text);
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
