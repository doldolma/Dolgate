import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { keepAppLanguages } = require('./scripts/electron-languages.cjs') as {
  keepAppLanguages: (extractedDirectory: string, platform: string) => void;
};
const { writeThirdPartyLicenses } = require('./scripts/third-party-licenses.cjs') as {
  writeThirdPartyLicenses: (resourcesDirectory: string) => Promise<void>;
};
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const targetPlatform = process.env.DOLSSH_TARGET_PLATFORM ?? process.platform;
const hasExplicitPackageTarget =
  Boolean(process.env.DOLSSH_TARGET_PLATFORM) ||
  Boolean(process.env.DOLSSH_TARGET_ARCH);

function resolveDefaultTargetArch(platform: string): string {
  if (platform === 'darwin') {
    return 'universal';
  }

  if (platform === 'win32') {
    return 'x64';
  }

  return process.arch;
}

const targetArch =
  process.env.DOLSSH_TARGET_ARCH ?? resolveDefaultTargetArch(targetPlatform);

// package/make/publish 는 리소스 누락 시 ssh-core 없는 앱이 만들어지므로 실패시키고,
// start(dev) 는 번들 리소스를 쓰지 않으므로 경고만 남긴다.
// forge CLI 는 서브커맨드를 electron-forge-package.js 같은 별도 프로세스로 실행하므로
// argv 의 단어와 스크립트 파일명을 함께 본다.
const forgePackagingCommands = new Set(['package', 'make', 'publish']);
const isPackagingCommand = process.argv.some((arg) => {
  const token = path.basename(arg);
  return (
    forgePackagingCommands.has(token) ||
    /^electron-forge-(package|make|publish)\b/.test(token)
  );
});

function resolveExtraResources(): string[] {
  const extraResources = [path.resolve(__dirname, 'config'), path.resolve(__dirname, 'assets')];

  const binDir = path.resolve(__dirname, `release/resources/${targetPlatform}/${targetArch}/bin`);
  if (!existsSync(binDir)) {
    const detail = `${binDir} (fix: npm run prepare:ssh-core:dev)`;
    if (hasExplicitPackageTarget || isPackagingCommand) {
      throw new Error(`Bundled release resource directory not found: ${detail}`);
    }
    console.warn(`[forge] Bundled release resource directory not found, packaging would omit ssh-core: ${detail}`);
    return extraResources;
  }

  extraResources.push(binDir);
  return extraResources;
}

function resolveAppIcon(): string {
  if (targetPlatform === 'win32') {
    return path.resolve(__dirname, 'build/icons/dolssh.ico');
  }

  if (targetPlatform === 'darwin') {
    return path.resolve(__dirname, 'build/icons/dolssh.icns');
  }

  return path.resolve(__dirname, 'build/icons/dolssh.png');
}

// 패키지 앱의 Electron 퓨즈. 기본값대로 두면 같은 사용자의 아무 프로그램이나 서명된 Dolgate 실행 파일로 자기
// 코드를 돌릴 수 있다(ELECTRON_RUN_AS_NODE, NODE_OPTIONS, --inspect, 고친 app.asar). macOS 는 그것을 Dolgate 로
// 보므로 키체인의 Dolgate 항목에 닿거나 MCP 브리지의 서명 확인을 통과할 수 있다. 앱 코드는 이 기능들을 쓰지
// 않는다(Codex 는 자기 실행 파일로, Termius 도우미는 앱 모드로 띄운다). app.asar 무결성 확인은 macOS 만 켠다 —
// Windows 는 실기기에서 확인한 뒤에 켜고, Linux 에는 그 기능이 없다. 개발 실행(electron-forge start)에는
// 적용되지 않는다. Playwright 용 스모크 패키지(scripts/ensure-smoke-package.cjs 가 DOLSSH_SMOKE_PACKAGE=1 로
// 만든다)는 Playwright 가 --inspect 로 메인에 붙으므로 그것만 켜 둔다 — 배포 스크립트는 언제나 새로 패키징한다.
const smokePackage = process.env.DOLSSH_SMOKE_PACKAGE === '1';

// 유니버설 맥 패키징은 x64·arm64 앱을 따로 만든 뒤 합친다. 퓨즈 플러그인은 서명 설정이 없으면 arm64 쪽만
// 임시 서명을 다시 해서 그쪽에만 _CodeSignature 가 생기고 합치기가 실패한다. 합친 앱은 배포 서명
// (scripts/sign-notarize-mac.cjs)이 모든 바이너리를 다시 서명하므로 유니버설일 때는 임시 서명을 하지 않는다.
// arm64 만 만드는 스모크 패키지는 임시 서명이 있어야 켜진다. targetArch 는 맥 기본값이 universal 이라 쓰지 않는다.
const packagingUniversal =
  process.env.DOLSSH_TARGET_ARCH === 'universal' ||
  process.argv.some(
    (arg, index, args) =>
      arg === '--arch=universal' || (arg === '--arch' && args[index + 1] === 'universal')
  );

function resolveFuses() {
  return new FusesPlugin({
    version: FuseVersion.V1,
    ...(packagingUniversal ? { resetAdHocDarwinSignature: false } : {}),
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: smokePackage,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: targetPlatform === 'darwin',
    [FuseV1Options.OnlyLoadAppFromAsar]: true
  });
}

const config = {
  packagerConfig: {
    asar: true,
    prune: false,
    executableName: 'dolgate',
    name: 'dolgate',
    // dolgate: 로그인 콜백, dolgate-invite: 팀 초대 링크 페이지의 `앱 열기`(src/main/protocol-links.ts).
    protocols: [
      {
        name: 'Dolgate',
        schemes: ['dolgate', 'dolgate-invite']
      }
    ],
    icon: resolveAppIcon(),
    ignore: (file: string) => {
      if (!file) {
        return false;
      }

      // Vite 산출물만 넣는다. npm 패키지의 코드도 모두 그 안에 합쳐져 있다. 소스맵은 뺀다.
      return !(file === '/.vite' || file.startsWith('/.vite/')) || file.endsWith('.map');
    },
    extraResource: resolveExtraResources()
  },
  rebuildConfig: {},
  hooks: {
    packageAfterExtract: async (_config: unknown, extractedDirectory: string, _electronVersion: string, platform: string) => {
      keepAppLanguages(extractedDirectory, platform);
    },
    // 앱에 합쳐진 npm 패키지의 라이선스 글을 한 파일로 모아 resources 폴더(맥은 .app/Contents/Resources)에 넣는다.
    // 이때 앱 코드는 아직 그 안의 app 폴더에 있다.
    packageAfterCopy: async (_config: unknown, appDirectory: string) => {
      await writeThirdPartyLicenses(path.dirname(appDirectory));
    }
  },
  makers: [],
  plugins: [
    new AutoUnpackNativesPlugin({}),
    resolveFuses(),
    new VitePlugin({
      build: [
        {
          entry: 'src/main/main.ts',
          config: 'vite.main.config.ts'
        },
        {
          entry: 'src/preload/preload.ts',
          config: 'vite.preload.config.ts'
        },
        {
          // 팀 녹화 훑기 작업 스레드(src/main/replay-scan-host.ts 가 띄운다).
          entry: 'src/main/replay-scan-worker.ts',
          config: 'vite.main.config.ts'
        }
      ],
      renderer: [
        {
          name: 'main_window',
          config: 'vite.renderer.config.ts'
        }
      ]
    })
  ]
};

export default config;
