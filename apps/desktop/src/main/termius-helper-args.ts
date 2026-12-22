import path from "node:path";

/**
 * Dolgate 실행 파일을 --dolssh-termius-helper 로 띄웠을 때 도우미에 넘길 인자. 받는 것은 결과 파일(--out)과
 * 앱에 든 탐색 페이지(--probe-file)뿐이다. 도우미의 native-decrypt 모드(입력 파일에 적힌 경로를 require 한다)는
 * Termius 실행 파일 안에서만 돌아야 하고, 탐색 페이지는 Node 가 켜진 창에서 열리므로 앱에 든 것만 연다 — 그러지
 * 않으면 같은 사용자의 아무 프로그램이나 서명된 Dolgate 로 자기 코드를 돌릴 수 있다.
 */
export function termiusHelperArgs(argv: string[], probeFile: string): string[] {
  const probe = path.resolve(probeFile);
  const args: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--out" && next !== undefined) {
      args.push(arg, next);
      index += 1;
    } else if (arg.startsWith("--out=")) {
      args.push(arg);
    } else if (
      arg === "--probe-file" &&
      next !== undefined &&
      path.resolve(next) === probe
    ) {
      args.push(arg, next);
      index += 1;
    } else if (
      arg.startsWith("--probe-file=") &&
      path.resolve(arg.slice("--probe-file=".length)) === probe
    ) {
      args.push(arg);
    } else {
      throw new Error(`Unsupported Termius helper argument: ${arg}`);
    }
  }
  return args;
}
