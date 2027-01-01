const { readdirSync, rmSync } = require('node:fs');
const path = require('node:path');

// Electron 이 스스로 그리는 글(입력 칸의 확인 문구 등)은 언어마다 파일이 따로 있다. 앱은 한국어와 영어만 지원하므로 나머지
// 50여 개(약 50MB)는 뺀다. electron-builder 의 electronLanguages 로는 안 된다 — 이미 만든 앱(--prepackaged)에는 적용되지
// 않는다.
// 기기 언어의 파일이 없으면 app.getLocale() 은 기기의 다음 순위 언어로 넘어간다. 영국 영어까지 빼면 영국·호주 영어에
// 한국어를 둘째로 둔 기기에서 앱이 한국어로 바뀌므로, 영어는 지역 것도 모두 남긴다.
const APP_LANGUAGES = ['ko', 'en'];

/** 언어 파일이 있는 곳과 그 확장자. macOS 는 두 곳에 같은 이름으로 있어 함께 빼야 한다. */
function languageFiles(extractedDirectory, platform) {
  if (platform !== 'darwin') {
    return { directories: [path.join(extractedDirectory, 'locales')], extension: '.pak' };
  }
  const contents = path.join(extractedDirectory, 'Electron.app', 'Contents');
  const framework = path.join(contents, 'Frameworks', 'Electron Framework.framework', 'Versions', 'A');
  return { directories: [path.join(contents, 'Resources'), path.join(framework, 'Resources')], extension: '.lproj' };
}

/** 압축을 푼 Electron 에서 앱이 지원하는 언어만 남긴다. */
function keepAppLanguages(extractedDirectory, platform) {
  const { directories, extension } = languageFiles(extractedDirectory, platform);
  for (const directory of directories) {
    for (const file of readdirSync(directory)) {
      if (path.extname(file) === extension && !APP_LANGUAGES.includes(file.split(/[-_.]/)[0])) {
        rmSync(path.join(directory, file), { recursive: true });
      }
    }
  }
}

module.exports = { keepAppLanguages };
