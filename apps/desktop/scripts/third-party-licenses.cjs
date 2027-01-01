const { readFileSync, readdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { collectRuntimeDependencyGraph } = require('./sync-runtime-deps.cjs');

// npm 패키지의 코드와 글꼴은 Vite 산출물에 합쳐져 나가고, 라이선스 파일이 든 패키지 폴더는 나가지 않는다(forge.config.ts
// 의 ignore). MIT·Apache-2.0·OFL 은 받는 사람에게 저작권 표시와 라이선스 글도 함께 주라고 하므로, 한 파일로 모아 앱의
// resources 폴더에 넣는다.
const OUTPUT_NAME = 'THIRD_PARTY_LICENSES.txt';
const LICENSE_FILE = /^(licen[cs]e|notice|copying|copyright)[^.]*(\.(md|txt))?$/i;
const PACKAGE_DIRECTORY = /^.*node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/;

/** 빌드 결과에 합쳐진 패키지의 폴더. react 처럼 dependencies 에 없는 것은 소스맵에만 나온다. */
function bundledPackageDirectories(buildDirectory) {
  const directories = new Set();
  for (const file of readdirSync(buildDirectory, { recursive: true })) {
    if (!file.endsWith('.map')) continue;
    const map = path.join(buildDirectory, file);
    for (const source of JSON.parse(readFileSync(map, 'utf8')).sources) {
      const directory = PACKAGE_DIRECTORY.exec(path.resolve(path.dirname(map), source))?.[0];
      if (directory) directories.add(directory);
    }
  }
  if (directories.size === 0) {
    throw new Error(`라이선스를 모을 소스맵이 없습니다: ${buildDirectory}`);
  }
  return [...directories];
}

function readLicense(directory, { license, author, homepage }) {
  const texts = readdirSync(directory)
    .filter((file) => LICENSE_FILE.test(file))
    .sort()
    .map((file) => readFileSync(path.join(directory, file), 'utf8').replace(/\r\n/g, '\n').trim());
  if (texts.length > 0) return texts.join('\n\n');

  const details = [`License: ${license}`, author && `Author: ${author.name ?? author}`, homepage];
  return ['This package does not include a license file.', ...details].filter(Boolean).join('\n');
}

/**
 * 라이선스 글이 같은 패키지끼리 묶는다. 같은 패키지를 주면 늘 같은 글이 나와야 한다 — 맥 유니버설 앱은 인텔용과
 * 애플 실리콘용의 파일이 다르면 합치지 못한다.
 */
function formatLicenses(packageDirectories) {
  const packagesByText = new Map();
  for (const directory of packageDirectories) {
    const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
    if (manifest.name.startsWith('@dolssh/')) continue;
    const text = readLicense(directory, manifest);
    packagesByText.set(text, (packagesByText.get(text) ?? new Set()).add(`${manifest.name} ${manifest.version}`));
  }

  const sections = [...packagesByText]
    .map(([text, packages]) => `${'='.repeat(80)}\n${[...packages].sort().join('\n')}\n${'-'.repeat(80)}\n\n${text}\n`)
    .sort();
  return [
    'Dolgate uses the npm packages below. Packages with the same license text are listed together above it.\n',
    ...sections
  ].join('\n');
}

async function writeThirdPartyLicenses(resourcesDirectory) {
  const dependencies = await collectRuntimeDependencyGraph();
  const text = formatLicenses([
    ...dependencies.map(({ sourceDirectory }) => sourceDirectory),
    ...bundledPackageDirectories(path.resolve(__dirname, '../.vite'))
  ]);
  writeFileSync(path.join(resourcesDirectory, OUTPUT_NAME), text);
}

module.exports = {
  bundledPackageDirectories,
  formatLicenses,
  writeThirdPartyLicenses
};
