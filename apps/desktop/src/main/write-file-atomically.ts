import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * 윈도우에서는 백신이나 백업 프로그램이 잡고 있는 파일을 읽거나 바꾸지 못한다. 대개 금방 놓으므로 0.1초 간격으로 다섯 번까지 다시 해
 * 본다. 맥과 리눅스에서는 다른 프로그램이 열어 두어도 막히지 않는다.
 */
export function retryWhileHeld<T>(run: () => T): T {
  for (let retries = process.platform === "win32" ? 5 : 0; ; retries -= 1) {
    try {
      return run();
    } catch (error) {
      if (retries === 0) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/** 임시 파일에 다 쓴 뒤 이름을 바꾼다. 도중에 꺼져도 앞의 것이나 새것 가운데 하나가 온전히 남는다. */
export function writeFileAtomically(filePath: string, text: string): void {
  const tempPath = `${filePath}.tmp`;
  mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    writeFileSync(tempPath, text, { flush: true });
    retryWhileHeld(() => renameSync(tempPath, filePath));
  } catch (error) {
    // 쓰다 만 것을 남기지 않는다.
    rmSync(tempPath, { force: true });
    throw error;
  }
}
