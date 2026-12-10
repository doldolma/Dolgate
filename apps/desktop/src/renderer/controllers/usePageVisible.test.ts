import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { noteWindowVisible, usePageVisible } from './usePageVisible';

function setPageVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

afterEach(() => {
  act(() => noteWindowVisible(true));
  delete (document as { visibilityState?: unknown }).visibilityState;
});

describe('usePageVisible', () => {
  // 메인 창은 숨어도 페이지가 늘 '보임'이다(backgroundThrottling 끔) — 창이 보이는지는 메인이 알려 준 창 상태로 안다.
  it('is false while the window is minimized or hidden, though the page still says visible', () => {
    const { result } = renderHook(() => usePageVisible());
    expect(result.current).toBe(true);
    act(() => noteWindowVisible(false));
    expect(result.current).toBe(false);
    act(() => noteWindowVisible(true));
    expect(result.current).toBe(true);
  });

  it('is visible only while both the page and the window are', () => {
    const { result } = renderHook(() => usePageVisible());
    setPageVisibility('hidden');
    expect(result.current).toBe(false);
    act(() => noteWindowVisible(false));
    setPageVisibility('visible');
    expect(result.current).toBe(false);
    act(() => noteWindowVisible(true));
    expect(result.current).toBe(true);
  });

  it('starts from what the window was last said to be', () => {
    act(() => noteWindowVisible(false));
    const { result } = renderHook(() => usePageVisible());
    expect(result.current).toBe(false);
  });
});
