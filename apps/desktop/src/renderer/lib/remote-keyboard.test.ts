import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RemoteKeyboard, staysOnThisComputer, type RemoteKeyPress } from './remote-keyboard';

type Key = { id: string };

let keyboard: RemoteKeyboard<Key>;

function setPlatform(platform: 'darwin' | 'win32' | 'linux') {
  document.documentElement.dataset.platform = platform;
}

const event = (code: string, init: Partial<RemoteKeyPress> = {}): RemoteKeyPress => ({
  key: '',
  code,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...init,
});

/** 원격으로 나간 것을 읽기 좋게. 예: ["↓Shift", "↑Shift"] */
const show = (sent: Array<Key & { pressed: boolean }>) =>
  sent.map(({ id, pressed }) => `${pressed ? '↓' : '↑'}${id}`);

const press = (code: string, id = code, init: Partial<RemoteKeyPress> = {}) =>
  show(keyboard.press(event(code, init), { id }));
const release = (code: string) => show(keyboard.release(event(code)));
const leave = () => show(keyboard.releaseAll());

beforeEach(() => {
  keyboard = new RemoteKeyboard<Key>({ id: 'Ctrl' });
  setPlatform('win32');
});

afterEach(() => {
  delete document.documentElement.dataset.platform;
});

describe('눌러 둔 키', () => {
  // Shift 를 먼저 떼면 뗄 때의 글자가 소문자로 온다. 그것을 떼면 누른 대문자가 남는다.
  it('누를 때 보낸 것을 그대로 뗀다', () => {
    expect(press('KeyA', 'A')).toEqual(['↓A']);
    expect(release('KeyA')).toEqual(['↑A']);
    expect(release('KeyA')).toEqual([]);
  });

  it('누르고 있는 동안 다른 키가 되면 먼저 것을 뗀다', () => {
    press('KeyA', 'a');
    expect(press('KeyA', 'A', { repeat: true })).toEqual(['↑a', '↓A']);
    expect(release('KeyA')).toEqual(['↑A']);
  });

  it('누르고 있는 글자는 되풀이해서 보낸다', () => {
    press('KeyA');
    expect(press('KeyA', 'KeyA', { repeat: true })).toEqual(['↓KeyA']);
  });

  // 원격이 Shift 를 여러 번 누른 줄 알고 "고정 키" 창을 띄웠다.
  it('누르고 있는 조합 키는 한 번만 보낸다', () => {
    expect(press('ShiftLeft')).toEqual(['↓ShiftLeft']);
    expect(press('ShiftLeft', 'ShiftLeft', { repeat: true })).toEqual([]);
    expect(release('ShiftLeft')).toEqual(['↑ShiftLeft']);
  });
});

describe('화면을 떠날 때', () => {
  it('눌러 둔 것만 뗀다. 글자를 먼저, 조합 키를 나중에 뗀다', () => {
    press('ControlRight');
    press('KeyA');
    expect(leave()).toEqual(['↑KeyA', '↑ControlRight']);
    expect(leave()).toEqual([]);
  });

  // Alt+Tab 으로 나가면 원격에는 Alt 만 눌렸다 떨어진 것으로 보여 메뉴가 열리고, 돌아와서 친 첫 글자를 그 메뉴가 먹었다.
  it('Alt 가 눌려 있으면 Ctrl 을 끼워 메뉴가 열리지 않게 한다', () => {
    press('AltLeft');
    expect(leave()).toEqual(['↓Ctrl', '↑Ctrl', '↑AltLeft']);
  });

  it('맥의 RDP 처럼 Cmd 를 Ctrl 로 보내고 있으면 끼우지 않는다', () => {
    setPlatform('darwin');
    press('MetaLeft', 'Ctrl', { metaKey: true });
    expect(leave()).toEqual(['↑Ctrl']);
  });
});

// 윈도우 키는 이 컴퓨터의 시작 메뉴도 연다. 그대로 보내면 원격의 시작 메뉴도 열렸다.
describe('윈도우 키', () => {
  it('혼자 누른 것은 보내지 않는다', () => {
    expect(press('MetaLeft', 'Win', { metaKey: true })).toEqual([]);
    expect(release('MetaLeft')).toEqual([]);
  });

  it('누른 채로 떠나도 보내지 않는다', () => {
    press('MetaLeft', 'Win', { metaKey: true });
    expect(leave()).toEqual([]);
    expect(press('KeyA')).toEqual(['↓KeyA']);
  });

  it('다른 키와 같이 누르면 보낸다', () => {
    press('MetaLeft', 'Win', { metaKey: true });
    expect(press('KeyC', 'c', { metaKey: true })).toEqual(['↓Win', '↓c']);
    expect(release('KeyC')).toEqual(['↑c']);
    expect(release('MetaLeft')).toEqual(['↑Win']);
  });
});

// 맥은 Cmd 를 누르고 있는 동안 다른 키를 떼도 알려 주지 않는다.
describe('맥의 Cmd', () => {
  beforeEach(() => setPlatform('darwin'));

  it('바로 보내고, 같이 누른 키는 누르자마자 뗀다', () => {
    expect(press('MetaLeft', 'Cmd', { metaKey: true })).toEqual(['↓Cmd']);
    expect(press('KeyC', 'c', { metaKey: true })).toEqual(['↓c', '↑c']);
    expect(release('MetaLeft')).toEqual(['↑Cmd']);
  });

  it('같이 누른 Shift 는 뗄 때까지 둔다', () => {
    press('MetaLeft', 'Cmd', { metaKey: true });
    expect(press('ShiftLeft', 'Shift', { metaKey: true })).toEqual(['↓Shift']);
    expect(release('ShiftLeft')).toEqual(['↑Shift']);
  });

  it('Cmd 보다 먼저 누르고 있던 글자는 Cmd 를 뗄 때 뗀다', () => {
    press('KeyA', 'a');
    press('MetaLeft', 'Cmd', { metaKey: true });
    expect(release('MetaLeft')).toEqual(['↑a', '↑Cmd']);
  });
});

describe('이 컴퓨터가 받을 키', () => {
  const stays = (key: string, init: Partial<RemoteKeyPress>) =>
    staysOnThisComputer(event(`Key${key.toUpperCase()}`, { key, ...init }));

  it('맥의 종료·숨기기·최소화·창 닫기·전체 화면이다', () => {
    setPlatform('darwin');
    expect(stays('q', { metaKey: true })).toBe(true);
    expect(stays('h', { metaKey: true })).toBe(true);
    expect(stays('h', { metaKey: true, altKey: true })).toBe(true);
    expect(stays('m', { metaKey: true })).toBe(true);
    expect(stays('w', { metaKey: true, shiftKey: true })).toBe(true);
    expect(stays('f', { metaKey: true, ctrlKey: true })).toBe(true);
  });

  it('그 밖의 조합은 원격 것이다', () => {
    setPlatform('darwin');
    expect(stays('w', { metaKey: true })).toBe(false);
    expect(stays('c', { metaKey: true })).toBe(false);
    expect(stays('q', { ctrlKey: true })).toBe(false);
    expect(stays('q', {})).toBe(false);
  });

  it('윈도우와 리눅스에는 없다', () => {
    expect(stays('q', { metaKey: true })).toBe(false);
  });
});
