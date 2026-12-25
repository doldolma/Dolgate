export function shouldRequestSingleInstanceLock(input: {
  isPackaged: boolean;
  allowMultiInstanceEnv?: string;
}): boolean {
  if (input.allowMultiInstanceEnv === "1") {
    return false;
  }
  return input.isPackaged;
}

/**
 * 꺼져 있던 앱을 에이전트의 MCP 요청이 켰는가. 브리지가 이 인자를 붙인다(services/ssh-core/cmd/dolgate-mcp/wake.go).
 * 사용자는 다른 프로그램에서 일하는 중이라, 창이 앞으로 나와 입력을 가져가면 안 된다.
 */
export function openedByAgent(argv: readonly string[]): boolean {
  return argv.includes("--opened-by-agent");
}

// 배포한 앱이 받지 않는 디버깅 스위치. 이것으로 띄운 Dolgate 에는 같은 사용자의 아무 프로그램이나 붙어
// 메인(Node 검사기)이나 창(DevTools 프로토콜, window.dolssh)을 마음대로 부릴 수 있다. --inspect 는 퓨즈도
// 막지만(forge.config.ts) --remote-debugging-* 는 막는 퓨즈가 없다. 개발 실행과 Playwright 용 스모크 패키지는
// 이것들로 붙으므로 둔다.
const DEBUG_SWITCHES = [
  "remote-debugging-port",
  "remote-debugging-pipe",
  "inspect",
  "inspect-brk",
  "inspect-port",
];

/** 배포한 앱이 이 스위치를 받았으면 그 이름을 준다 — 앱은 시작하지 않고 끝낸다. */
export function refusedDebugSwitch(input: {
  isPackaged: boolean;
  smokePackage: boolean;
  hasSwitch: (name: string) => boolean;
}): string | undefined {
  if (!input.isPackaged || input.smokePackage) return undefined;
  return DEBUG_SWITCHES.find((name) => input.hasSwitch(name));
}
