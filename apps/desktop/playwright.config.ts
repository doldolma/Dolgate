import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  // 기본 5초는 GitHub 의 느린 컴퓨터에서 모자란다. 되는지를 보는 것이지 얼마나 빠른지를 재는 것이 아니다.
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: 'list'
});
