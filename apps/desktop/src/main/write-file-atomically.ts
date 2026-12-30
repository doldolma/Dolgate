import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** 임시 파일에 다 쓴 뒤 이름을 바꾼다. 도중에 꺼져도 앞의 것이나 새것 가운데 하나가 온전히 남는다. */
export function writeFileAtomically(filePath: string, text: string): void {
  const tempPath = `${filePath}.tmp`;
  mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    writeFileSync(tempPath, text, { flush: true });
    renameSync(tempPath, filePath);
  } catch (error) {
    // 윈도우에서는 다른 프로그램이 열어 둔 파일을 바꾸지 못한다. 쓰다 만 것을 남기지 않는다.
    rmSync(tempPath, { force: true });
    throw error;
  }
}
