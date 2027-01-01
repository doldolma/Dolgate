import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ isPackaged: true, userData: "", fetch: vi.fn() }));
vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return electron.isPackaged;
    },
    getPath: () => electron.userData,
    getAppPath: () => path.join(electron.userData, "app"),
    getVersion: () => "0.0.0-test",
    once: vi.fn(),
  },
  net: { fetch: electron.fetch },
}));

import { CodexAppServerClient, codexAuthStatus, downloadCodexAhead } from "./codex-app-server";
import { codexDownloads, ensureCodex, findCodex, isCodexDownloading, needsCodexDownload } from "./codex-runtime";

const DEVICE = `${process.platform}-${process.arch}`;
const pinned = { ...codexDownloads };
const LONG_NAME = `package/vendor/${"deep/".repeat(25)}file.txt`;
const BINARY = process.platform === "win32" ? "codex.exe" : "codex";

/** npm 이 만드는 것과 같은 모양의 압축. */
function tarball(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  const add = (name: string, kind: string, text: string) => {
    const body = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(name.slice(0, 100), 0);
    header.write("0000755", 100);
    header.write(body.length.toString(8).padStart(11, "0"), 124);
    header.write(kind, 156);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  };
  for (const [name, text] of Object.entries(files)) {
    if (name.length > 100) {
      add("PaxHeader", "x", `${name.length + 10} path=${name}\n`);
    }
    add(name, "0", text);
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

/** 이 기기가 받을 것을 시험용으로 바꾼다. 실제 폴더 이름은 기기마다 다르므로 모두 넣는다. */
function publish(version: string, files: Record<string, string> = {}): Buffer {
  const triples = ["aarch64-apple-darwin", "x86_64-apple-darwin", "aarch64-unknown-linux-musl", "x86_64-unknown-linux-musl", "x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"];
  const body = tarball({
    "package/package.json": "{}",
    ...Object.fromEntries(triples.map((triple) => [`package/vendor/${triple}/bin/${BINARY}`, `codex ${version}`])),
    ...files,
  });
  codexDownloads[DEVICE] = { version, url: `https://registry.example/${version}.tgz`, integrity: `sha512-${createHash("sha512").update(body).digest("base64")}` };
  return body;
}
const answer = (body: Buffer) => electron.fetch.mockImplementation(async () => new Response(new Uint8Array(body)));
const downloads = () => path.join(electron.userData, "codex-runtime");

beforeEach(async () => {
  vi.stubEnv("DOLSSH_USER_DATA_DIR", "test"); // 윈도우에서도 진짜 로컬 폴더에 쓰지 않는다
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  electron.isPackaged = true;
  electron.userData = await mkdtemp(path.join(os.tmpdir(), "dolgate-codex-download-"));
  electron.fetch.mockReset();
});
afterEach(async () => {
  Object.assign(codexDownloads, pinned);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(electron.userData, { recursive: true, force: true });
});

describe("Codex 내려받기", () => {
  it("배포하는 기기마다 SDK 와 같은 버전의 주소와 검사값이 빌드에 들어간다", async () => {
    const sdk = JSON.parse(await readFile(path.resolve(__dirname, "../../../../../node_modules/@openai/codex-sdk/package.json"), "utf8"));
    expect(Object.keys(pinned).sort()).toEqual(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]);
    for (const [device, download] of Object.entries(pinned)) {
      expect(download).toEqual({
        version: `${sdk.version}-${device}`,
        url: `https://registry.npmjs.org/@openai/codex/-/codex-${sdk.version}-${device}.tgz`,
        integrity: expect.stringMatching(/^sha512-[\w+/]{86}==$/),
      });
    }
  });

  it("받아서 풀고, 옛 버전을 지운다. 여럿이 함께 불러도 한 번만 받는다", async () => {
    answer(publish("1.0.0"));
    await ensureCodex();
    answer(publish("2.0.0", { [LONG_NAME]: "긴 이름" }));
    expect(needsCodexDownload()).toBe(true);

    const waiting = Promise.all([ensureCodex(), ensureCodex()]);
    expect(isCodexDownloading()).toBe(true);
    await waiting;

    expect(isCodexDownloading()).toBe(false);
    expect(electron.fetch).toHaveBeenCalledTimes(2);
    const { binaryPath, packageRoot } = findCodex()!;
    expect(await readFile(binaryPath, "utf8")).toBe("codex 2.0.0");
    expect(await readFile(path.join(packageRoot, LONG_NAME.replace("package/", "")), "utf8")).toBe("긴 이름");
    expect(await readdir(downloads())).toEqual(["2.0.0"]);
    if (process.platform !== "win32") {
      expect((await stat(binaryPath)).mode & 0o111).toBe(0o111);
    }
    await ensureCodex();
    expect(electron.fetch).toHaveBeenCalledTimes(2);
  });

  it("검사값이 다르면 쓰지 않고 지우고, 다음에 부르면 다시 받는다", async () => {
    const real = publish("1.0.0");
    answer(Buffer.from("<html>사내 차단 화면</html>"));
    await expect(ensureCodex()).rejects.toThrow("Codex를 내려받지 못했습니다. 잠시 뒤 다시 시도해 주세요. (checksum mismatch)");
    expect(await readdir(downloads())).toEqual([]);
    expect(findCodex()).toBeNull();

    answer(real);
    await ensureCodex();
    expect(findCodex()).not.toBeNull();
  });

  it.each([
    ["끊기면", Object.assign(new Error("net::ERR_CONTENT_LENGTH_MISMATCH")), "인터넷 연결을 확인"],
    ["저장 공간이 모자라면", Object.assign(new Error("write"), { code: "ENOSPC" }), "저장 공간이 부족"],
  ])("받다가 %s 받던 것을 지우고 까닭을 알린다", async (_name, error, message) => {
    const body = publish("1.0.0");
    electron.fetch.mockImplementation(async () =>
      new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(new Uint8Array(body.subarray(0, 100))),
          pull: (controller) => controller.error(error),
        }),
      ),
    );
    await expect(ensureCodex()).rejects.toThrow(message);
    expect(await readdir(downloads())).toEqual([]);
  });

  it("받다 만 폴더는 쓰지 않고, 압축 안의 이름이 폴더를 벗어나면 풀지 않는다", async () => {
    const body = publish("1.0.0", { "package/../../outside.txt": "밖" });
    const unfinished = path.join(downloads(), "1.0.0");
    await mkdir(unfinished, { recursive: true });
    await writeFile(path.join(unfinished, "codex.tgz"), "반쪽");
    expect(findCodex()).toBeNull();

    answer(body);
    await expect(ensureCodex()).rejects.toThrow("unexpected path");
    expect(existsSync(path.join(electron.userData, "outside.txt"))).toBe(false);
  });

  it("개발 중에는 받지 않는다", async () => {
    electron.isPackaged = false;
    await ensureCodex();
    expect(electron.fetch).not.toHaveBeenCalled();
  });
});

describe("누가 받는가", () => {
  const signIn = async () => {
    await mkdir(path.join(electron.userData, "codex"), { recursive: true });
    await writeFile(path.join(electron.userData, "codex", "auth.json"), "{}");
  };

  it("로그인한 적이 없으면 상태를 묻는 것만으로는 받지 않는다", async () => {
    const spawned = vi.fn();
    await expect(codexAuthStatus(new CodexAppServerClient(spawned))).resolves.toMatchObject({ authenticated: false });
    expect(electron.fetch).not.toHaveBeenCalled();
    expect(spawned).not.toHaveBeenCalled();
  });

  it("앱을 켤 때는 Codex 를 골라 쓰던 사람만 미리 받고, 실패해도 조용하다", async () => {
    answer(publish("1.0.0"));
    const codex = { enabled: true, providerId: "codex", model: "auto" } as const;
    await downloadCodexAhead(codex); // 로그인한 적 없음
    await signIn();
    await downloadCodexAhead({ ...codex, enabled: false });
    await downloadCodexAhead({ ...codex, providerId: "anthropic" });
    await downloadCodexAhead(undefined);
    expect(electron.fetch).not.toHaveBeenCalled();

    electron.fetch.mockRejectedValueOnce(new Error("net::ERR_INTERNET_DISCONNECTED"));
    await expect(downloadCodexAhead(codex)).resolves.toBeUndefined();
    await downloadCodexAhead(codex);
    expect(findCodex()).not.toBeNull();
  });
});
