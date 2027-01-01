const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// 개발 실행 명령(dev:mobile:ios, dev:mobile:android)이 부르는 React Native 명령줄 도구. 버전을 올리면서 이 경로가 막혀 두
// 명령이 시작하자마자 죽은 적이 있다. 빌드도 테스트도 이 경로를 쓰지 않아 아무 데서도 드러나지 않았다.

const scriptsRoot = path.resolve(__dirname, '../scripts');
const { reactNativeCli } = require('../scripts/react-native-cli.cjs');

describe('React Native 명령줄 도구', () => {
  jest.setTimeout(60_000);

  it('실제로 실행된다', () => {
    const result = spawnSync(process.execPath, [reactNativeCli, '--version'], {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf8',
    });

    expect(result.stderr).not.toContain('ERR_');
    expect(result.status).toBe(0);
  });

  it('개발 실행 스크립트가 모두 이 경로를 쓴다', () => {
    const scripts = fs
      .readdirSync(scriptsRoot)
      .filter(name => /^(dev|run)-(ios|android)\.cjs$/.test(name));
    expect(scripts).toHaveLength(4);

    for (const name of scripts) {
      const source = fs.readFileSync(path.join(scriptsRoot, name), 'utf8');
      expect(source).toContain('require("./react-native-cli.cjs")');
      expect(source).not.toContain('react-native/cli');
    }
  });
});
