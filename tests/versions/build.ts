/*
 * 시험할 앱과 서버를 만든다. 서버의 수신 주소만 빌드 시 루프백으로 제한한다. 앱은 동기화에 닿는 만큼만 esbuild 로 묶어 Node 에서 돌린다 —
 * Electron 과 폰의 네이티브 모듈은 빈 것으로 바꾼다(apps/native).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, type BuildOptions, type Plugin } from "esbuild";
import { NEW_VERSION, NEXT_VERSION, RELEASES } from "./releases.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY = path.join(HERE, "../..");
const CACHE = path.join(REPOSITORY, "node_modules/.cache/dolgate-versions");
/** 이 시험 파일만 쓰는 곳. 시험 파일은 저마다 다른 프로세스인데, 윈도우에서는 다른 프로세스가 쓰는 파일을 바꾸지 못한다. */
const OWN = mkdtempSync(path.join(tmpdir(), "dolgate-versions-"));
process.on("exit", () => rmSync(OWN, { recursive: true, force: true, maxRetries: 5 }));
const EXE = process.platform === "win32" ? ".exe" : "";

/** 그 버전의 저장소. 나간 버전은 태그에서 꺼내고, 지금 것은 이 폴더다. */
function sourceOf(version: string): string {
  if (!RELEASES.some((release) => release.version === version)) {
    return REPOSITORY;
  }
  return makeOnce(path.join("source", version), (partial) => {
    mkdirSync(partial, { recursive: true });
    const archive = path.join(partial, "source.tar");
    const folders = ["package.json", "packages/shared-core", "apps/desktop/src", "apps/mobile/src", "apps/mobile/package.json", "services/sync-api", "services/ssh-core"];
    execFileSync("git", ["archive", "-o", archive, `v${version}`, ...folders], { cwd: REPOSITORY });
    execFileSync("tar", ["xf", "source.tar"], { cwd: partial });
    rmSync(archive);
  });
}

/** 나간 버전의 것. 바뀌지 않아 한 번만 만든다. */
function makeOnce(name: string, make: (partial: string) => void): string {
  const target = path.join(CACHE, name);
  if (!existsSync(target)) {
    const partial = `${target}.${process.pid}`;
    mkdirSync(path.dirname(target), { recursive: true });
    make(partial);
    try {
      renameSync(partial, target);
    } catch (error) {
      // 다른 시험 파일이 먼저 만들어 놓았다.
      rmSync(partial, { recursive: true, force: true });
      if (!existsSync(target)) throw error;
    }
  }
  return target;
}

export function buildServer(version: string): string {
  const name = `sync-api-${version}${EXE}`;
  const make = (output: string) => {
    // 이전 릴리스도 외부 연결을 받지 않도록 원본 대신 빌드용 파일만 바꾼다.
    const cwd = path.join(sourceOf(version), "services/sync-api");
    if (version === NEW_VERSION) {
      execFileSync("go", ["build", "-ldflags", "-X main.listenHost=127.0.0.1", "-o", output, "./cmd/api"], { cwd, stdio: "pipe" });
      return;
    }
    const main = path.join(cwd, "cmd/api/main.go");
    const source = readFileSync(main, "utf8");
    const listen = 'net.Listen("tcp", ":"+cfg.Server.Port)';
    if (source.split(listen).length !== 2) throw new Error(`Check test server bind address for ${version}`);
    const local = path.join(OWN, "main-loopback.go");
    const overlay = path.join(OWN, "overlay.json");
    writeFileSync(local, source.replace(listen, 'net.Listen("tcp", "127.0.0.1:"+cfg.Server.Port)'));
    writeFileSync(overlay, JSON.stringify({ Replace: { [main]: local } }));
    execFileSync("go", ["build", "-overlay", overlay, "-o", output, "./cmd/api"], { cwd, stdio: "pipe" });
  };
  if (version !== NEW_VERSION) {
    return makeOnce(path.join("loopback-servers", name), make);
  }
  make(path.join(OWN, name));
  return path.join(OWN, name);
}

/** 다음 버전은 새 종류를 하나 안다. 새 필드는 기록 안에 넣을 뿐이라 코드가 없다. */
const addNextKind: Plugin = {
  name: "next-kind",
  setup(bundle) {
    bundle.onLoad({ filter: /vault-core[\\/]kinds\.ts$/ }, ({ path: file }) => {
      const source = readFileSync(file, "utf8");
      const next = source.replace("export const VAULT_KINDS = {", "export const VAULT_KINDS = {\n  nextKind: { history: true },");
      if (next === source) {
        throw new Error("VAULT_KINDS moved; update tests/versions/build.ts");
      }
      return { contents: next, loader: "ts" };
    });
  },
};

/** 폰의 네이티브 모듈. 저장소와 키체인만 파일에 남기고, 나머지는 불러도 아무 일도 하지 않는다. */
const phoneModules: Plugin = {
  name: "phone-modules",
  setup(bundle) {
    const native = (name: string) => () => ({ path: path.join(HERE, "apps/native", name) });
    bundle.onResolve({ filter: /^@react-native-async-storage\// }, native("async-storage.cjs"));
    bundle.onResolve({ filter: /^react-native-keychain$/ }, native("keychain.cjs"));
    bundle.onResolve({ filter: /^react-native$/ }, native("react-native.cjs"));
    bundle.onResolve({ filter: /^(react-native|@react-native|@fressh|expo|@xterm|@shopify|lucide-react-native|@gorhom|@dolssh\/react-native)/ }, native("nothing.cjs"));
    bundle.onResolve({ filter: /\.(png|svg|ttf|jpg|html)$/ }, native("nothing.cjs"));
  },
};

export type AppKind = "desktop" | "phone";

/** 앱 하나를 묶고 그 파일을 돌려준다. */
export async function buildApp(kind: AppKind, version: string): Promise<string> {
  const root = sourceOf(version);
  const driver = RELEASES.find((release) => release.version === version)?.[kind] ?? kind;
  const core = path.join(root, "packages/shared-core/src/index.ts");
  const plugins = version === NEXT_VERSION ? [addNextKind] : [];
  const common: BuildOptions & { write: false } = {
    write: false,
    entryPoints: [path.join(HERE, "apps", `${driver}.ts`)],
    bundle: true,
    platform: "node",
    target: "node24",
    logLevel: "error",
    nodePaths: [path.join(REPOSITORY, "node_modules"), path.join(REPOSITORY, "apps/desktop/node_modules"), path.join(REPOSITORY, "apps/mobile/node_modules")],
  };
  if (kind === "desktop") {
    const { outputFiles } = await build({
      ...common,
      format: "esm",
      plugins,
      alias: { electron: path.join(HERE, "apps/native/electron.mjs"), "@shared": path.join(root, "apps/desktop/src/shared/index.ts"), "@dolssh/shared-core": core, desktop: path.join(root, "apps/desktop/src/main") },
      banner: { js: "import { createRequire as $require } from 'node:module'; const require = $require(import.meta.url);" },
    });
    return place(`desktop-${version}.mjs`, outputFiles[0].contents);
  }
  const { outputFiles } = await build({
    ...common,
    format: "cjs",
    loader: { ".js": "jsx" },
    plugins: [...plugins, phoneModules],
    alias: { "@dolssh/shared-core": core, phone: path.join(root, "apps/mobile/src") },
    define: { __DEV__: "false" },
  });
  return place(`phone-${version}.cjs`, outputFiles[0].contents);
}

function place(name: string, contents: Uint8Array): string {
  const output = path.join(OWN, name);
  writeFileSync(output, contents);
  return output;
}

/** 시험이 서버의 것을 직접 열고 만들 때 쓰는 코어의 함수들. */
export async function loadCore(): Promise<typeof import("./core.ts")> {
  const { outputFiles } = await build({ entryPoints: [path.join(HERE, "core.ts")], write: false, bundle: true, platform: "node", format: "esm", target: "node24", logLevel: "error" });
  return (await import(pathToFileURL(place("core.mjs", outputFiles[0].contents)).href)) as typeof import("./core.ts");
}

