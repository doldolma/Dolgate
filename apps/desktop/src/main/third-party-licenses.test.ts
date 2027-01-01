import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const licenses = require('../../scripts/third-party-licenses.cjs') as {
  bundledPackageDirectories: (buildDirectory: string) => string[];
  formatLicenses: (packageDirectories: string[]) => string;
};

describe('third-party-licenses', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dolgate-licenses-'));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  async function addPackage(name: string, files: Record<string, string>, manifest: object = {}) {
    const directory = join(root, 'node_modules', name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }));
    for (const [file, text] of Object.entries(files)) await writeFile(join(directory, file), text);
    return directory;
  }

  it('lists packages that share a license text together, above one copy of it', async () => {
    const directories = [
      await addPackage('zeta', { LICENSE: 'Same text\nSecond line\n' }),
      await addPackage('@scope/alpha', { 'license.md': 'Same text\r\nSecond line' }),
      await addPackage('middle', { LICENSE: 'Own text', NOTICE: 'Keep this notice', 'license.js': 'not a license' }),
      await addPackage('@dolssh/shared-core', {}),
    ];

    const text = licenses.formatLicenses(directories);

    expect(text.split('Same text\nSecond line')).toHaveLength(2);
    expect(text).toContain('@scope/alpha 1.0.0\nzeta 1.0.0\n---');
    expect(text).toContain('Own text\n\nKeep this notice');
    expect(text).not.toMatch(/not a license|@dolssh/);
    // 맥 유니버설 앱은 인텔용과 애플 실리콘용의 파일이 같아야 합쳐진다.
    expect(licenses.formatLicenses(directories.reverse())).toBe(text);
  });

  it('says what the manifest says when a package ships no license file', async () => {
    const directory = await addPackage('bare', { 'README.md': 'hi' }, { license: 'MIT', author: { name: 'Someone' }, homepage: 'https://example.test' });

    expect(licenses.formatLicenses([directory])).toContain(
      'bare 1.0.0\n' + '-'.repeat(80) + '\n\nThis package does not include a license file.\nLicense: MIT\nAuthor: Someone\nhttps://example.test\n',
    );
  });

  it('finds the packages the build merged in, nested copies included', async () => {
    const assets = join(root, 'app', '.vite', 'assets');
    await mkdir(assets, { recursive: true });
    const sources = ['../../../node_modules/react/index.js', '../../../node_modules/@a/b/node_modules/c/lib/c.js', '../../src/main.ts'];
    await writeFile(join(assets, 'index.js.map'), JSON.stringify({ sources }));

    expect(licenses.bundledPackageDirectories(join(root, 'app', '.vite'))).toEqual([
      join(root, 'node_modules', 'react'),
      join(root, 'node_modules', '@a', 'b', 'node_modules', 'c'),
    ]);
  });

  it('fails instead of writing an incomplete list when the build has no source maps', () => {
    expect(() => licenses.bundledPackageDirectories(root)).toThrow(/소스맵/);
  });
});
