import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { buildWindowState, wireWindowStateEvents } from './window-state';

/** 창 하나 — 상태는 손으로 바꾸고 이벤트는 손으로 낸다. 렌더러로 보낸 것은 send 에 남는다. */
class FakeWindow extends EventEmitter {
  maximized = false;
  fullScreen = false;
  visible = true;
  minimized = false;
  destroyed = false;
  readonly webContents = { send: vi.fn() };
  isMaximized() {
    return this.maximized;
  }
  isFullScreen() {
    return this.fullScreen;
  }
  isVisible() {
    return this.visible;
  }
  isMinimized() {
    return this.minimized;
  }
  isDestroyed() {
    return this.destroyed;
  }
}

describe('window state', () => {
  it('counts a minimized or hidden window as not visible', () => {
    const window = new FakeWindow();
    expect(buildWindowState(window as never)).toEqual({ isMaximized: false, isFullScreen: false, isVisible: true });
    // 내린 창을 isVisible() 이 아직 보인다고 하는 플랫폼이어도 안 보이는 것이다.
    window.minimized = true;
    expect(buildWindowState(window as never).isVisible).toBe(false);
    window.minimized = false;
    window.visible = false;
    expect(buildWindowState(window as never).isVisible).toBe(false);
  });

  it('tells the screen when the window is minimized, hidden, restored or shown — once for each change', () => {
    const window = new FakeWindow();
    wireWindowStateEvents(window as never);
    window.emit('focus');
    window.minimized = true;
    window.emit('minimize');
    window.minimized = false;
    window.emit('restore');
    window.visible = false;
    window.emit('hide');
    window.visible = true;
    window.emit('show');
    // 바뀐 것이 없으면 보내지 않는다.
    window.emit('focus');
    window.emit('resize');

    const calls = window.webContents.send.mock.calls as Array<[string, { isVisible: boolean }]>;
    expect(calls.map(([, state]) => state.isVisible)).toEqual([true, false, true, false, true]);
    expect(calls.every(([channel]) => channel === 'window:state-changed')).toBe(true);
  });

  it('sends nothing to a window that is already closed', () => {
    const window = new FakeWindow();
    wireWindowStateEvents(window as never);
    window.destroyed = true;
    window.minimized = true;
    window.emit('minimize');
    expect(window.webContents.send).not.toHaveBeenCalled();
  });
});
