import { useSyncExternalStore } from "react";
import { NativeEventEmitter, NativeModules } from "react-native";

/**
 * 시계·와이파이가 화면 오른쪽 위에서 차지하는 자리.
 *
 * 폭은 화면 오른쪽 끝에서, 높이는 화면 위 끝에서 잰다.
 */
export interface StatusArea {
  width: number;
  height: number;
}

type StatusAreaModuleShape = {
  current(): StatusArea | null | undefined;
  addListener(eventName: string): void;
  removeListeners(count: number): void;
};

let area: StatusArea | null = null;
let listening = false;
const listeners = new Set<() => void>();

function refresh(native: StatusAreaModuleShape): void {
  const next = native.current() ?? null;
  if (next?.width === area?.width && next?.height === area?.height) {
    return;
  }
  area = next;
  listeners.forEach((listener) => listener());
}

function getStatusArea(): StatusArea | null {
  // 조회를 호출 시점까지 미룬다 — import 시점에 붙잡아 두면 테스트가 갈아끼울 틈이 없다.
  const native = NativeModules.StatusAreaModule as
    | StatusAreaModuleShape
    | undefined;
  if (native && !listening) {
    listening = true;
    // 듣기부터 시작하고 읽는다. 거꾸로 하면 그 사이에 바뀐 값을 놓친다.
    new NativeEventEmitter(native).addListener("statusAreaChanged", () =>
      refresh(native),
    );
    refresh(native);
  }
  return area;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 시계 왼쪽을 앱이 쓸 수 있는 화면(iPhone Duo)에서만 값이 있다.
 *
 * 보통 아이폰은 상태 표시가 폭 전체를 차지하고, 안드로이드에는 이 모듈이 없다 — 둘 다 null 이다.
 */
export function useStatusArea(): StatusArea | null {
  return useSyncExternalStore(subscribe, getStatusArea);
}
