import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { keepAppLanguages } = require('../../scripts/electron-languages.cjs') as {
  keepAppLanguages: (extractedDirectory: string, platform: string) => void;
};

describe('electron-languages', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dolgate-electron-languages-'));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  async function add(...files: string[]) {
    for (const file of files) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), '');
    }
  }

  it.each(['win32', 'linux'])('keeps only Korean and English on %s', async (platform) => {
    await add('locales/ko.pak', 'locales/en-US.pak', 'locales/en-GB.pak', 'locales/ja.pak', 'resources.pak');

    keepAppLanguages(root, platform);

    expect((await readdir(join(root, 'locales'))).sort()).toEqual(['en-GB.pak', 'en-US.pak', 'ko.pak']);
    expect(await readdir(root)).toContain('resources.pak');
  });

  it('keeps the same languages in both places on macOS and leaves other resources alone', async () => {
    const app = 'Electron.app/Contents/Resources';
    const framework = 'Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources';
    await add(`${app}/electron.icns`, `${framework}/resources.pak`, `${framework}/icudtl.dat`);
    for (const language of ['ko', 'en', 'en_GB', 'ja']) {
      await mkdir(join(root, app, `${language}.lproj`), { recursive: true });
      await add(`${framework}/${language}.lproj/locale.pak`);
    }

    keepAppLanguages(root, 'darwin');

    expect((await readdir(join(root, app))).sort()).toEqual(['electron.icns', 'en.lproj', 'en_GB.lproj', 'ko.lproj']);
    expect((await readdir(join(root, framework))).sort()).toEqual(['en.lproj', 'en_GB.lproj', 'icudtl.dat', 'ko.lproj', 'resources.pak']);
  });

  it('fails when Electron keeps its language files somewhere else', () => {
    expect(() => keepAppLanguages(root, 'win32')).toThrow(/ENOENT/);
  });
});
