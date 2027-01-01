import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const mainDir = path.dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(mainDir, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts") && !/\.(test|test-support)\.ts$/.test(file))
  .map((file) => ({ file: file.replaceAll(path.sep, "/"), code: readFileSync(path.join(mainDir, file), "utf8") }));
const filesWith = (pattern: RegExp) => sources.filter(({ code }) => pattern.test(code)).map(({ file }) => file).sort();

// 볼트에 닿는 길은 하나다 — 앱에 하나인 볼트 묶음. 두 벌이 되면 한쪽이 고친 것을 다른 쪽이 모르는 채로 올린다.
it("볼트 묶음·저장 파일·동기화는 저마다 한 곳에서만 만든다", () => {
  expect(filesWith(/new VaultSet\(/)).toEqual(["vaults.ts"]);
  expect(filesWith(/new VaultFiles\(/)).toEqual(["vaults.ts"]);
  expect(filesWith(/new AccountSync\(/)).toEqual(["sync-service.ts"]);
  expect(filesWith(/= createDesktopVaults\(/)).toEqual(["main.ts"]);
  expect(filesWith(/new Vault\(/)).toEqual([]);
});

it("로그도 한 곳에서만 만들고, 서버의 로그에는 코어만 닿는다", () => {
  expect(filesWith(/new VaultLogs\(/)).toEqual(["main.ts"]);
  expect(filesWith(/new LogFiles\(/)).toEqual(["main.ts"]);
  expect(filesWith(/[/}]events[`"?]/)).toEqual([]);
});

// 나머지는 종류별 기록(scope.hosts 등)으로 고친다 — 지우면 가리키던 곳에서도 빠지는 것 같은 규칙이 거기 있다.
it("기록을 통째로 놓는 곳은 옮겨 오기·가져오기·복사·이력 되돌리기뿐이다", () => {
  expect(filesWith(/\bvault\.(put|merge|adopt|receive|load|clear)\(/)).toEqual([
    "former-vaults.ts",
    "host-transfer-service.ts",
    "ipc/port-forwards-dns.ts",
    "vault-copy-service.ts",
    "vault-history-service.ts",
  ]);
});

it("쓰는 자격 증명을 그 자리에서 덮는 곳은 설정의 '연결된 호스트 전체 변경' 뿐이다", () => {
  // 한 호스트의 것을 바꾸는 화면은 saveForHost·createForHost 를 쓴다 — 같이 쓰는 다른 호스트와 인증 방식까지 거기서 챙긴다.
  expect(filesWith(/credentials\s*\.save\(/)).toEqual([]);
  expect(filesWith(/credentials\s*\.replace\(/)).toEqual(["ipc/known-hosts-logs-keychain.ts"]);
  expect(filesWith(/\.setCredential\(/)).toEqual(["ipc/coordinators/ssh-key-coordinator.ts"]);
});
