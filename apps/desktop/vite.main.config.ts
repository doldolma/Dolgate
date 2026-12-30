import { mergeConfig } from 'vite';
import baseConfig from './vite.base.config';

const externalMainDependencies = [
  '@anthropic-ai/sdk',
  /^@modelcontextprotocol\/sdk(\/.*)?$/,
  'html-to-text',
  'openai'
];

export default mergeConfig(baseConfig, {
  define: {
    // Playwright 용 스모크 패키지(scripts/ensure-smoke-package.cjs)만 디버깅 스위치를 받는다(main.ts).
    __DOLSSH_SMOKE_PACKAGE__: JSON.stringify(process.env.DOLSSH_SMOKE_PACKAGE === '1')
  },
  build: {
    rollupOptions: {
      // AI provider/MCP packages have large server-side dependency graphs and
      // are copied into the packaged app by sync-runtime-deps. Keep the Codex
      // SDK bundled because it is ESM-only and cannot be required by the CJS
      // Electron main entry at runtime.
      external: externalMainDependencies
    }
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
