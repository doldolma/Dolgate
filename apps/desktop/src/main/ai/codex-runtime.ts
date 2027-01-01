import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { app, net } from "electron";
import { t } from "../i18n";

/*
 * Codex 실행 파일을 찾고 마련한다. 앱에는 넣지 않는다 — 설치된 크기의 절반이 넘는데 ChatGPT 계정으로 AI 를 쓰는 사람만 쓴다.
 * 필요할 때 npm 저장소에 있는 파일을 그대로 받아(컴퓨터에 npm 이 없어도 된다) 검사하고 푼다. 개발 중에는 node_modules 의 것을 쓴다.
 */

export interface CodexDownload {
  version: string;
  url: string;
  /** 받은 파일의 검사값(sha512-…). */
  integrity: string;
}

declare const __CODEX_DOWNLOADS__: Record<string, CodexDownload | undefined>;
/** 기기마다 받을 것. 빌드할 때 package-lock.json 에서 넣으므로(vite.main.config.ts) 늘 SDK 와 같은 버전이다. */
export const codexDownloads = __CODEX_DOWNLOADS__;

export interface CodexInstallation {
  binaryPath: string;
  /** codex 가 부르는 도구(rg 등)가 든 폴더. */
  pathDirs: string[];
  packageRoot: string;
}

/** npm 플랫폼 패키지 안의 폴더 이름(@openai/codex 의 bin/codex.js 와 같은 규칙). */
const VENDOR_DIRECTORIES: Record<string, string | undefined> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "linux-x64": "x86_64-unknown-linux-musl",
  "win32-arm64": "aarch64-pc-windows-msvc",
  "win32-x64": "x86_64-pc-windows-msvc",
};

/** 끝까지 풀었다는 표시. 이것이 없는 폴더는 받다 만 것이다. */
const READY_MARK = ".ready";
/** 이만큼 아무것도 오지 않으면 끊긴 것으로 본다. */
const STALL_MS = 60_000;

const device = () => `${process.platform}-${process.arch}`;
// 윈도우에서는 백신이 방금 쓴 실행 파일을 잠깐 붙들고 있을 수 있다.
const remove = (target: string) => rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

// ── 찾기 ─────────────────────────────────────────────────────────────────

/**
 * 받은 것을 두는 곳. 윈도우의 userData 는 로밍 폴더라 회사 PC 에서는 서버를 오갈 수 있다 — 500MB 짜리는 로컬 폴더에 둔다. 앱을 지우면
 * 제거 프로그램이 이 폴더를 지운다(build/installer.nsh).
 */
function downloadsDirectory(): string {
  const { LOCALAPPDATA, DOLSSH_USER_DATA_DIR } = process.env;
  return process.platform === "win32" && LOCALAPPDATA && !DOLSSH_USER_DATA_DIR
    ? path.join(LOCALAPPDATA, "dolgate-codex")
    : path.join(app.getPath("userData"), "codex-runtime");
}

function installationIn(packageRoot: string): CodexInstallation | null {
  const vendor = path.join(packageRoot, "vendor", VENDOR_DIRECTORIES[device()] ?? "");
  const binaryPath = path.join(vendor, "bin", process.platform === "win32" ? "codex.exe" : "codex");
  return existsSync(binaryPath)
    ? { binaryPath, pathDirs: [path.join(vendor, "codex-path")].filter((directory) => existsSync(directory)), packageRoot }
    : null;
}

/** 지금 쓸 수 있는 Codex. 패키지 앱은 내려받은 것, 개발 중에는 워크스페이스 node_modules 의 플랫폼 패키지다. */
export function findCodex(): CodexInstallation | null {
  if (app.isPackaged) {
    const directory = path.join(downloadsDirectory(), codexDownloads[device()]?.version ?? "");
    return existsSync(path.join(directory, READY_MARK)) ? installationIn(directory) : null;
  }
  const appPath = app.getAppPath();
  return (
    installationIn(path.join(appPath, "node_modules", "@openai", `codex-${device()}`)) ??
    installationIn(path.resolve(appPath, "..", "..", "node_modules", "@openai", `codex-${device()}`))
  );
}

export function needsCodexDownload(): boolean {
  return app.isPackaged && findCodex() === null;
}

// ── 받기 ─────────────────────────────────────────────────────────────────

let running: Promise<void> | null = null;

export function isCodexDownloading(): boolean {
  return running !== null;
}

/** 쓸 수 있을 때까지 기다린다. 없으면 받는다 — 여럿이 불러도 한 번만 받고, 실패하면 다음에 부를 때 다시 받는다. */
export async function ensureCodex(): Promise<void> {
  if (!needsCodexDownload()) {
    return;
  }
  const download = codexDownloads[device()];
  if (!download) {
    throw new Error(t("codex.downloadFailed", { detail: device() }));
  }
  running ??= installCodex(download, path.join(downloadsDirectory(), download.version)).finally(() => {
    running = null;
  });
  await running;
}

export async function installCodex({ url, integrity }: CodexDownload, directory: string): Promise<void> {
  try {
    await remove(directory); // 지난번에 받다 만 것
    await mkdir(directory, { recursive: true });
    const archive = path.join(directory, "codex.tgz");
    await download(url, integrity, archive);
    await unpack(archive, directory);
    await remove(archive);
    await writeFile(path.join(directory, READY_MARK), "");
  } catch (error) {
    console.warn("[codex] download failed", error);
    await remove(directory).catch(() => undefined);
    throw new Error(failureMessage(error));
  }
  // 옛 버전은 더 쓰지 않는다. 지우지 못하면(아직 켜져 있음) 다음에 받을 때 지운다.
  const downloads = path.dirname(directory);
  for (const name of await readdir(downloads)) {
    if (name !== path.basename(directory)) {
      await remove(path.join(downloads, name)).catch(() => undefined);
    }
  }
}

function failureMessage(error: unknown): string {
  const { code, message } = error as NodeJS.ErrnoException;
  if (code === "ENOSPC") {
    return t("codex.downloadNoSpace");
  }
  return message.startsWith("net::") ? t("codex.downloadOffline") : t("codex.downloadFailed", { detail: message });
}

/** 검사값이 다르면 실패다 — 도중에 바뀌었거나 다른 것(사내 차단 화면 등)을 받은 것이다. */
async function download(url: string, integrity: string, file: string): Promise<void> {
  const stalled = new AbortController();
  const timer = setTimeout(() => stalled.abort(), STALL_MS);
  const output = await open(file, "w");
  try {
    // 시스템 프록시를 따르게 Electron 의 네트워크로 받는다.
    const response = await net.fetch(url, { cache: "no-store", signal: stalled.signal });
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`);
    }
    const hash = createHash("sha512");
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      timer.refresh();
      hash.update(chunk);
      await output.appendFile(chunk);
    }
    if (`sha512-${hash.digest("base64")}` !== integrity) {
      throw new Error("checksum mismatch");
    }
  } catch (error) {
    throw stalled.signal.aborted ? new Error("net::ERR_TIMED_OUT") : error;
  } finally {
    clearTimeout(timer);
    await output.close();
  }
}

// ── 풀기 ─────────────────────────────────────────────────────────────────

/** 흘러 들어오는 것을 원하는 만큼씩 끊어 읽는다. */
class ByteReader {
  private rest: Buffer = Buffer.alloc(0);

  constructor(private readonly source: AsyncIterator<Buffer>) {}

  async *take(size: number): AsyncGenerator<Buffer> {
    for (let left = size; left > 0; ) {
      if (this.rest.length === 0) {
        const next = await this.source.next();
        if (next.done) {
          throw new Error("archive ends early");
        }
        this.rest = next.value;
      }
      const part = this.rest.subarray(0, left);
      this.rest = this.rest.subarray(part.length);
      left -= part.length;
      yield part;
    }
  }

  async read(size: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const part of this.take(size)) {
      parts.push(part);
    }
    return Buffer.concat(parts);
  }
}

/** npm 이 만든 압축(tar)을 푼다. npm 처럼 파일만 꺼내고 맨 앞의 package/ 를 뗀다. */
async function unpack(archive: string, directory: string): Promise<void> {
  await pipeline(createReadStream(archive), createGunzip(), async (source: AsyncIterable<Buffer>) => {
    const reader = new ByteReader(source[Symbol.asyncIterator]());
    let longName: string | undefined;
    for (;;) {
      const header = await reader.read(512);
      const field = (start: number, length: number) =>
        header.toString("utf8", start, start + length).replace(/\0[\s\S]*$/, "");
      if (field(0, 100) === "") {
        break; // 빈 블록이면 끝이다.
      }
      const size = parseInt(field(124, 12), 8);
      const kind = field(156, 1);
      const name = longName ?? [field(345, 155), field(0, 100)].filter(Boolean).join("/");
      longName = undefined;
      if (kind === "x") {
        // 100자를 넘는 이름은 바로 앞에 따로 적혀 온다.
        longName = / path=([^\n]+)/.exec((await reader.read(size)).toString("utf8"))?.[1];
      } else if (kind === "0" || kind === "") {
        const target = path.join(directory, name.replace(/^package\//, ""));
        if (!target.startsWith(directory + path.sep)) {
          throw new Error(`unexpected path: ${name}`);
        }
        await mkdir(path.dirname(target), { recursive: true });
        const file = await open(target, "w");
        try {
          for await (const part of reader.take(size)) {
            await file.appendFile(part);
          }
          await file.chmod(parseInt(field(100, 8), 8));
        } finally {
          await file.close();
        }
      } else {
        await reader.read(size);
      }
      await reader.read((512 - (size % 512)) % 512);
    }
  });
}
