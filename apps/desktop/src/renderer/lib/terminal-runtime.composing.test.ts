import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTerminalRuntime } from './terminal-runtime';

/**
 * 진짜 xterm 으로 본다 — 확정된 글자와 Ctrl 키의 차례가 xterm 안의 차례에 달려 있다. 이벤트는 맥에서 진짜 키보드로 쳐서 적은 것이다.
 */
describe('한글을 조합하는 중에 누른 Ctrl 키', () => {
  let close: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    // jsdom 에 없고 xterm 이 창의 배율을 지켜보느라 부른다.
    vi.stubGlobal('matchMedia', () => ({ addListener: () => undefined, removeListener: () => undefined }));
  });

  afterEach(() => {
    close();
    document.body.replaceChildren();
    delete document.documentElement.dataset.platform;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function open(platform: string) {
    document.documentElement.dataset.platform = platform;
    const sent: string[] = [];
    const runtime = createTerminalRuntime({
      container: document.body.appendChild(document.createElement('div')),
      appearance: {
        theme: {}, fontFamily: 'monospace', fontSize: 13, scrollbackLines: 100, lineHeight: 1, letterSpacing: 0,
        minimumContrastRatio: 1, macOptionIsMeta: false,
      },
      onData: (data) => sent.push(data),
      onBinary: () => undefined,
      dependencies: { logger: { warn: () => undefined } },
    });
    close = () => runtime.dispose();
    const textarea = runtime.terminal.textarea!;
    const fire = (event: Event) => {
      textarea.dispatchEvent(event);
      vi.advanceTimersByTime(1);
    };
    const key = (type: 'keydown' | 'keyup', code: string, init: KeyboardEventInit & { keyCode?: number }) =>
      fire(new KeyboardEvent(type, { code, bubbles: true, cancelable: true, ctrlKey: true, ...init }));
    return {
      sent: () => sent.join(''),
      key,
      compose(text: string) {
        fire(new CompositionEvent('compositionstart'));
        fire(new CompositionEvent('compositionupdate', { data: text }));
        textarea.value += text;
      },
      /** 조합 중에 누른 키. 입력기가 글자를 확정하지 않으면 commit 을 주지 않는다. */
      press(code: string, { commit, ...init }: KeyboardEventInit & { commit?: string }) {
        textarea.dispatchEvent(new KeyboardEvent('keydown', { code, keyCode: 229, isComposing: true, ctrlKey: true, ...init } as KeyboardEventInit));
        if (commit) {
          fire(new CompositionEvent('compositionend', { data: commit }));
        }
      },
    };
  }

  it.each([
    ['KeyC', '\x03'],
    ['KeyD', '\x04'],
    ['KeyU', '\x15'],
    ['BracketLeft', '\x1b'],
  ])('맥: 확정된 글자 뒤에 %s 를 한 번 보낸다', (code, control) => {
    const terminal = open('darwin');
    terminal.compose('가');
    terminal.press(code, { commit: '가' });
    terminal.key('keyup', code, {});
    expect(terminal.sent()).toBe(`가${control}`);
  });

  it('맥: 입력기가 쓴 키와 Ctrl 만 누른 것이 아닌 키는 보내지 않는다', () => {
    const terminal = open('darwin');
    terminal.compose('가');
    terminal.press('KeyC', {});
    terminal.key('keyup', 'KeyC', {});
    terminal.press('KeyC', { shiftKey: true, commit: '가' });
    expect(terminal.sent()).toBe('가');
  });

  it('윈도우: 확정한 뒤에 오는 진짜 키를 xterm 이 보내므로 더 보내지 않는다', () => {
    const terminal = open('win32');
    terminal.compose('가');
    terminal.press('KeyC', { commit: '가' });
    terminal.key('keydown', 'KeyC', { key: 'c', keyCode: 67 });
    expect(terminal.sent()).toBe('가\x03');
  });
});
