import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { LogPart, LogStore, StoredLog } from "@shared";
import { writeFileAtomically } from "./write-file-atomically";

const PARTS: readonly LogPart[] = ["own", "received"];

/**
 * 계정의 로그를 두는 곳(기록 폴더의 logs/). 볼트마다 파일 둘이다 — 올릴 줄(own)은 작고 자주 바뀌고, 받은 줄(received)은 크고 드물게
 * 바뀐다. 이 기기의 활동 기록처럼 평문이다.
 */
export class LogFiles implements LogStore {
  constructor(private readonly directory: string) {
    mkdirSync(directory, { recursive: true });
  }

  list(): string[] {
    const names = readdirSync(this.directory).flatMap((name) => /^(.+)\.(?:own|received)\.json$/.exec(name)?.[1] ?? []);
    return [...new Set(names)];
  }

  load(vaultId: string): Partial<StoredLog> {
    return Object.fromEntries(PARTS.flatMap((part) => {
      try {
        return [[part, JSON.parse(readFileSync(this.pathOf(vaultId, part), "utf8"))]];
      } catch {
        // 아직 없거나 깨졌다. 받은 줄은 다시 받는다.
        return [];
      }
    }));
  }

  save<Part extends LogPart>(vaultId: string, part: Part, value: StoredLog[Part]): void {
    try {
      writeFileAtomically(this.pathOf(vaultId, part), JSON.stringify(value));
    } catch (error) {
      // 디스크가 막혀도 하던 일은 이어 간다. 올릴 줄은 메모리에 있어 그대로 올라간다.
      console.warn("[logs] could not save", error);
    }
  }

  remove(vaultId: string, part?: LogPart): void {
    (part ? [part] : PARTS).forEach((each) => rmSync(this.pathOf(vaultId, each), { force: true }));
  }

  private pathOf(vaultId: string, part: LogPart): string {
    return path.join(this.directory, `${vaultId}.${part}.json`);
  }
}
