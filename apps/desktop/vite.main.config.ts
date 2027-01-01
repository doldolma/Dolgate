import { readFileSync } from 'node:fs';
import { mergeConfig } from 'vite';
import baseConfig from './vite.base.config';

/** 앱이 내려받을 Codex(src/main/ai/codex-runtime.ts). package-lock.json 에 SDK 와 함께 잠긴 버전·주소·검사값을 쓴다. */
function codexDownloads() {
  const lock = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'));
  const downloads = Object.fromEntries(
    ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64'].map((device) => {
      const { version, resolved, integrity } = lock.packages[`node_modules/@openai/codex-${device}`];
      return [device, { version, url: resolved, integrity }];
    })
  );
  return JSON.stringify(downloads);
}

export default mergeConfig(baseConfig, {
  define: {
    __CODEX_DOWNLOADS__: codexDownloads(),
    // Playwright 용 스모크 패키지(scripts/ensure-smoke-package.cjs)만 디버깅 스위치를 받는다(main.ts).
    __DOLSSH_SMOKE_PACKAGE__: JSON.stringify(process.env.DOLSSH_SMOKE_PACKAGE === '1')
  },
  test: {
    environment: 'node',
    setupFiles: ['./vitest.main.setup.ts'],
    // src/common 은 메인·렌더러 공용 코드다. 렌더러 프로젝트 root 가 src/renderer 라
    // 여기서 함께 돌리지 않으면 어느 프로젝트에도 안 잡혀 조용히 실행되지 않는다.
    // 공용 코드(shared-core)의 테스트는 그 옆에 있고, 돌리는 곳은 여기다 — 패키지에 따로 테스트 실행기가 없다.
    include: ['src/main/**/*.test.ts', 'src/common/**/*.test.ts', '../../packages/shared-core/src/**/*.test.ts']
  }
});
