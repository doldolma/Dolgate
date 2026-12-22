// 빌드할 때 vite.main.config.ts 의 define 이 값을 넣는다.

/** Playwright 용 스모크 패키지(scripts/ensure-smoke-package.cjs)다. 배포하는 패키지는 false. */
declare const __DOLSSH_SMOKE_PACKAGE__: boolean;
