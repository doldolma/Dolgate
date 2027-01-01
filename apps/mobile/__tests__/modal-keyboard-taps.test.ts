// 모바일 tsconfig 는 node 타입을 싣지 않는다. 쓰는 것만 적어 jest 로 받는다.
interface NodeFs {
  readdirSync(dir: string): string[];
  readFileSync(file: string, encoding: 'utf8'): string;
}
interface NodePath {
  dirname(file: string): string;
  join(...parts: string[]): string;
}
const { readdirSync, readFileSync } = jest.requireActual<NodeFs>('fs');
const { dirname, join } = jest.requireActual<NodePath>('path');
// 모듈이 아니면 같은 이름을 쓰는 다른 테스트 파일과 부딪힌다.
export {};

const COMPONENTS = join(dirname(expect.getState().testPath!), '..', 'src', 'components');
const count = (source: string, text: string): number => source.split(text).length - 1;

/** 글자를 치는 창. */
const typingWindows = readdirSync(COMPONENTS)
  .filter(name => name.endsWith('Modal.tsx'))
  .map((name): [string, string] => [name, readFileSync(join(COMPONENTS, name), 'utf8')])
  .filter(([, source]) => source.includes('<TextInput'));

// 키보드가 열려 있으면 RN 의 스크롤 영역은 첫 번째 누름을 키보드 닫기에 쓴다 — 글자를 치고 나서 버튼을 두 번 눌러야 한다. 글자를
// 치는 창은 모두 그 기본값을 끈다.
it.each(typingWindows)('%s: 키보드가 열려 있어도 한 번에 눌린다', (_name, source) => {
  expect(count(source, 'keyboardShouldPersistTaps="handled"')).toBe(count(source, '<ScrollView'));
});

// 아이폰은 키보드가 창을 덮는다(안드로이드는 창이 줄어든다). 아래에 붙은 창에서 인증 번호를 치면 필드도 버튼도 보이지 않았다.
it.each(typingWindows.filter(([, source]) => /overlay: \{\s*flex: 1,\s*justifyContent: ['"]flex-end['"]/.test(source)))(
  '%s: 키보드만큼 올라간다',
  (_name, source) => {
    expect(source).toContain('<KeyboardAvoidingView');
  },
);
