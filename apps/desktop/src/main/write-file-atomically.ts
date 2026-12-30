import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/** 임시 파일에 다 쓴 뒤 이름을 바꾼다. 도중에 꺼져도 앞의 것이나 새것 가운데 하나가 온전히 남는다. */
export function writeFileAtomically(filePath: string, text: string): void {
  const tempPath = `${filePath}.tmp`;
  mkdirSync(path.dirname(filePath), { recursive: true });
  const descriptor = openSync(tempPath, "w");
  try {
    writeFileSync(descriptor, text, "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(tempPath, filePath);
}
