const { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const desktopPackage = require(path.resolve(__dirname, '..', 'package.json'));

const DNS_HELPER_ENTRYPOINT = './cmd/hosts-helper';
const DNS_HELPER_BINARY_NAME = 'dolgate-dns-helper';
const MCP_BRIDGE_ENTRYPOINT = './cmd/dolgate-mcp';
const MCP_BRIDGE_BINARY_NAME = 'dolgate-mcp';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    ...options
  });

  if (result.status !== 0) {
    throw new Error(`Command failed: ${command} ${args.join(' ')}`);
  }
}

function buildGoBinary(serviceDir, outputPath, goos, goarch) {
  buildGoCommand(serviceDir, outputPath, goos, goarch, './cmd/ssh-core');
}

function buildHostsHelperBinary(serviceDir, outputPath, goos, goarch) {
  buildGoCommand(serviceDir, outputPath, goos, goarch, DNS_HELPER_ENTRYPOINT);
}

// MCP 브리지(dolgate-mcp)의 릴리스 빌드. 릴리스 브리지는 함께 설치된 앱(<앱>/dolgate, deb·rpm 은
// /opt/Dolgate/dolgate, Windows 는 <앱>\dolgate.exe)이 아닌 서버에는 붙지 않는다(services/ssh-core/cmd/dolgate-mcp 의
// verifyServer). Linux·Windows 는 여기서 만든다 — macOS 브리지는 cgo(Security.framework)가 필요해
// build-mcp.cjs --release 가 만든다.
function buildMcpBridgeBinary(serviceDir, outputPath, goos, goarch) {
  buildGoCommand(serviceDir, outputPath, goos, goarch, MCP_BRIDGE_ENTRYPOINT, [
    '-ldflags',
    '-s -w -X main.releaseBuild=true'
  ]);
}

function buildGoCommand(serviceDir, outputPath, goos, goarch, entrypoint, extraArgs = []) {
  run('go', ['build', '-trimpath', ...extraArgs, '-o', outputPath, entrypoint], {
    cwd: serviceDir,
    env: {
      ...process.env,
      CGO_ENABLED: '0',
      GOOS: goos,
      GOARCH: goarch
    }
  });
}

function ensureExecutable(targetPath) {
  if (process.platform !== 'win32') {
    chmodSync(targetPath, 0o755);
  }
}

function parseVersion(version) {
  const [major = '0', minor = '0', patch = '0'] = String(version).split('.');
  return {
    major: Number.parseInt(major, 10) || 0,
    minor: Number.parseInt(minor, 10) || 0,
    patch: Number.parseInt(patch, 10) || 0,
    raw: `${major}.${minor}.${patch}`
  };
}

function buildWindowsDnsHelperVersionInfo(serviceDir, repoRoot) {
  const helperDir = path.join(serviceDir, 'cmd', 'hosts-helper');
  const sysoPath = path.join(helperDir, 'zz_dolgate_dns_helper.syso');
  const versionInfoPath = path.join(helperDir, 'zz_dolgate_dns_helper_versioninfo.json');
  const iconPath = path.join(repoRoot, 'apps', 'desktop', 'build', 'icons', 'dolssh.ico');
  const version = parseVersion(desktopPackage.version);

  rmSync(sysoPath, { force: true });
  rmSync(versionInfoPath, { force: true });
  writeFileSync(
    versionInfoPath,
    JSON.stringify(
      {
        FixedFileInfo: {
          FileVersion: {
            Major: version.major,
            Minor: version.minor,
            Patch: version.patch,
            Build: 0
          },
          ProductVersion: {
            Major: version.major,
            Minor: version.minor,
            Patch: version.patch,
            Build: 0
          },
          FileFlagsMask: '3f',
          'FileFlags ': '00',
          FileOS: '040004',
          FileType: '01',
          FileSubType: '00'
        },
        StringFileInfo: {
          Comments: '',
          CompanyName: 'doldolma',
          FileDescription: 'Dolgate DNS Helper',
          FileVersion: `${version.raw}.0`,
          InternalName: DNS_HELPER_BINARY_NAME,
          LegalCopyright: '',
          LegalTrademarks: '',
          OriginalFilename: `${DNS_HELPER_BINARY_NAME}.exe`,
          PrivateBuild: '',
          ProductName: 'Dolgate',
          ProductVersion: `${version.raw}.0`,
          SpecialBuild: ''
        },
        VarFileInfo: {
          Translation: {
            LangID: '0409',
            CharsetID: '04B0'
          }
        }
      },
      null,
      2
    )
  );
  // 아이콘은 SVG 에서 만들어 내는 산출물이라 없을 수 있다(생성 도구가 macOS 전용이다).
  // 없다고 빌드를 세우지는 않는다 — 버전 정보는 그대로 박고 아이콘만 뺀다. 릴리스는 앞단에서
  // generate:icons 를 돌리므로 아이콘이 붙고, dev·CI 빌드는 아이콘 없이 그냥 만들어진다.
  const hasIcon = existsSync(iconPath);
  if (!hasIcon) {
    console.warn(
      `아이콘이 없어 DNS 헬퍼에 아이콘 없이 버전 정보만 넣습니다: ${iconPath}`,
    );
  }
  run(
    'go',
    [
      'run',
      'github.com/josephspurrier/goversioninfo/cmd/goversioninfo@v1.5.0',
      '-64',
      '-o',
      sysoPath,
      ...(hasIcon ? ['-icon', iconPath] : []),
      versionInfoPath
    ],
    {
      cwd: helperDir
    }
  );

  return { sysoPath, versionInfoPath };
}

function buildDarwinUniversal(serviceDir, releaseRoot, targetRoot) {
  const tempRoot = path.join(releaseRoot, 'tmp', 'ssh-core', 'darwin');
  const amd64Path = path.join(tempRoot, 'ssh-core-amd64');
  const arm64Path = path.join(tempRoot, 'ssh-core-arm64');
  const hostsHelperAmd64Path = path.join(tempRoot, `${DNS_HELPER_BINARY_NAME}-amd64`);
  const hostsHelperArm64Path = path.join(tempRoot, `${DNS_HELPER_BINARY_NAME}-arm64`);
  const outputPath = path.join(targetRoot, 'ssh-core');
  const hostsHelperOutputPath = path.join(targetRoot, DNS_HELPER_BINARY_NAME);

  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(tempRoot, { recursive: true });

  buildGoBinary(serviceDir, amd64Path, 'darwin', 'amd64');
  buildGoBinary(serviceDir, arm64Path, 'darwin', 'arm64');
  buildHostsHelperBinary(serviceDir, hostsHelperAmd64Path, 'darwin', 'amd64');
  buildHostsHelperBinary(serviceDir, hostsHelperArm64Path, 'darwin', 'arm64');
  run('lipo', ['-create', '-output', outputPath, amd64Path, arm64Path]);
  run('lipo', ['-create', '-output', hostsHelperOutputPath, hostsHelperAmd64Path, hostsHelperArm64Path]);
  ensureExecutable(outputPath);
  ensureExecutable(hostsHelperOutputPath);
}

function buildLinux(serviceDir, targetRoot, goarch) {
  const outputPath = path.join(targetRoot, 'ssh-core');
  const hostsHelperOutputPath = path.join(targetRoot, DNS_HELPER_BINARY_NAME);
  const mcpBridgeOutputPath = path.join(targetRoot, MCP_BRIDGE_BINARY_NAME);
  buildGoBinary(serviceDir, outputPath, 'linux', goarch);
  buildHostsHelperBinary(serviceDir, hostsHelperOutputPath, 'linux', goarch);
  buildMcpBridgeBinary(serviceDir, mcpBridgeOutputPath, 'linux', goarch);
  ensureExecutable(outputPath);
  ensureExecutable(hostsHelperOutputPath);
  ensureExecutable(mcpBridgeOutputPath);
}

function buildWindowsX64(serviceDir, targetRoot) {
  buildGoBinary(serviceDir, path.join(targetRoot, 'ssh-core.exe'), 'windows', 'amd64');
  const repoRoot = path.resolve(__dirname, '../../..');
  const { sysoPath, versionInfoPath } = buildWindowsDnsHelperVersionInfo(serviceDir, repoRoot);
  try {
    buildHostsHelperBinary(serviceDir, path.join(targetRoot, `${DNS_HELPER_BINARY_NAME}.exe`), 'windows', 'amd64');
  } finally {
    rmSync(sysoPath, { force: true });
    rmSync(versionInfoPath, { force: true });
  }
  buildGoCommand(
    serviceDir,
    path.join(targetRoot, 'aws-conpty-wrapper.exe'),
    'windows',
    'amd64',
    './cmd/aws-conpty-wrapper'
  );
  buildMcpBridgeBinary(serviceDir, path.join(targetRoot, `${MCP_BRIDGE_BINARY_NAME}.exe`), 'windows', 'amd64');
}

function main() {
  const [platform, arch] = process.argv.slice(2);
  if (!platform || !arch) {
    throw new Error('Usage: node ./scripts/build-ssh-core.cjs <platform> <arch>');
  }

  const repoRoot = path.resolve(__dirname, '../../..');
  const serviceDir = path.join(repoRoot, 'services', 'ssh-core');
  const releaseRoot = path.join(repoRoot, 'apps', 'desktop', 'release');
  const targetRoot = path.join(releaseRoot, 'resources', platform, arch, 'bin');

  mkdirSync(targetRoot, { recursive: true });

  if (platform === 'darwin' && arch === 'universal') {
    buildDarwinUniversal(serviceDir, releaseRoot, targetRoot);
    return;
  }

  if (platform === 'win32' && arch === 'x64') {
    buildWindowsX64(serviceDir, targetRoot);
    return;
  }

  if (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) {
    buildLinux(serviceDir, targetRoot, arch === 'x64' ? 'amd64' : 'arm64');
    return;
  }

  throw new Error(`Unsupported ssh-core release target: ${platform}/${arch}`);
}

main();
