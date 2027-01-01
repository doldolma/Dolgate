// 모바일 tsconfig 는 node 타입을 싣지 않는다(앱 코드가 node 것을 쓰면 걸리게). 쓰는 것만 적어 jest 로 받는다.
interface NodeFs {
  readdirSync(dir: string, options: { recursive: true }): string[];
  readFileSync(file: string, encoding: 'utf8'): string;
}
interface NodePath {
  dirname(file: string): string;
  join(...parts: string[]): string;
}
const { readdirSync, readFileSync } = jest.requireActual<NodeFs>('fs');
const { dirname, join } = jest.requireActual<NodePath>('path');

/*
 * 볼트에 닿는 길은 하나다. 화면과 스토어는 볼트 묶음(store/vaults.ts)으로만 읽고 고치고, 저장과 동기화는 저마다 한 파일만 한다. 다른 길이
 * 생기면 여기서 걸린다.
 */

const SRC = join(dirname(expect.getState().testPath!), '..', 'src');
const files = readdirSync(SRC, { recursive: true }).filter(file => /\.tsx?$/.test(file));

/** 주석을 뺀 코드에 이것이 나오는 파일. */
function filesWith(pattern: RegExp): string[] {
  return files
    .filter(file => pattern.test(readFileSync(join(SRC, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '$1')))
    .map(file => file.replace(/\\/g, '/'))
    .sort();
}

describe('볼트에 닿는 길', () => {
  it('볼트를 만들고 저장하는 곳은 하나다', () => {
    expect(filesWith(/new VaultSet\(/)).toEqual(['store/vaults.ts']);
    expect(filesWith(/new VaultStorage\(/)).toEqual(['store/vaults.ts']);
    expect(filesWith(/dolgate-vault:/)).toEqual(['store/vault-storage.ts']);
    expect(filesWith(/new VaultLogs\(|new LogStorage\(/)).toEqual(['store/vaults.ts']);
    expect(filesWith(/dolgate-log:/)).toEqual(['store/log-storage.ts']);
    expect(filesWith(/dolgate\.mobile\.vault\.\$/)).toEqual(['lib/mobile.ts']);
  });

  it('서버와 맞추는 곳은 하나다', () => {
    expect(filesWith(/new AccountSync\(/)).toEqual(['store/vault-sync.ts']);
    expect(filesWith(/['"`]\/sync/)).toEqual([]);
    expect(filesWith(/[/}]events[`'?]/)).toEqual([]);
  });

  it('호스트의 자격 증명은 saveForHost 로만 바꾼다', () => {
    // 있던 것을 바로 덮으면 같이 쓰는 다른 호스트의 비밀번호까지 바뀐다.
    expect(filesWith(/credentials\s*\.save\(/)).toEqual([]);
    expect(filesWith(/\.setCredential\(/)).toEqual([]);
  });

  it('옛 앱이 두던 자리는 옮기는 파일만 안다', () => {
    expect(filesWith(/dolgate-mobile-(?:team-vault|former-state)/)).toEqual(['store/former-vaults.ts']);
    expect(filesWith(/dolgate\.mobile\.(?:managed-|team-secrets)/)).toEqual(['lib/mobile.ts']);
  });

  it('스토어는 볼트의 목록을 따로 들고 있지 않다', () => {
    const store = readFileSync(join(SRC, 'store/useMobileAppStore.ts'), 'utf8');
    const state = store.slice(store.indexOf('interface MobileAppState'), store.indexOf('\n}\n', store.indexOf('interface MobileAppState')));
    expect(state).toMatch(/^ {2}settings:/m);
    for (const name of ['hosts', 'groups', 'knownHosts', 'snippets', 'awsProfiles', 'tailnets', 'secretsByRef', 'teamVaults', 'syncOutbox', 'changes']) {
      expect(state).not.toMatch(new RegExp(`^  ${name}\\??:`, 'm'));
    }
  });
});
