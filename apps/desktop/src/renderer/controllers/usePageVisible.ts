import { useEffect, useState, useSyncExternalStore } from 'react';

function isPageVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

// 메인이 알려 준 이 창의 보임(창 상태) — 창마다 렌더러가 따로라 이 창 것만 든다. 모르면 보이는 것으로 둔다.
let windowVisible = true;
const windowListeners = new Set<() => void>();

/**
 * 메인이 알려 준 창 상태를 넣는다(DesktopStateBridge) — 내리거나(최소화) 숨기면 false. 메인 창은 숨어도 페이지가 늘
 * '보임'이라(backgroundThrottling 끔) 페이지 보임 알림만으로는 창이 숨은 것을 모른다.
 */
export function noteWindowVisible(visible: boolean): void {
  if (windowVisible === visible) {
    return;
  }
  windowVisible = visible;
  for (const listener of windowListeners) {
    listener();
  }
}

function subscribeWindowVisible(listener: () => void): () => void {
  windowListeners.add(listener);
  return () => {
    windowListeners.delete(listener);
  };
}

const readWindowVisible = () => windowVisible;

/**
 * 이 창이 보이는가 — 최소화하거나 숨기거나 다른 데스크톱으로 가는 등 숨으면 false. 메인 창은 숨어도 타이머를 늦추지 않으므로
 * (backgroundThrottling 끔) 주기적으로 서버에 묻는 화면은 이것을 보고 쉰다. 페이지 보임과 창 상태가 둘 다 보여야 보임이다.
 */
export function usePageVisible(): boolean {
  const windowShown = useSyncExternalStore(subscribeWindowVisible, readWindowVisible, readWindowVisible);
  const [pageVisible, setPageVisible] = useState(isPageVisible);
  useEffect(() => {
    const update = () => setPageVisible(isPageVisible());
    document.addEventListener('visibilitychange', update);
    update();
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return pageVisible && windowShown;
}
