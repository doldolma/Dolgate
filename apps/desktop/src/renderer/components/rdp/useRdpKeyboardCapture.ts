import { useCallback, useEffect, useRef } from "react";
import { setRdpKeyboardCapture } from "../../services/desktop/rdp";

/**
 * 원격 화면에 포커스가 있는 동안 우리 앱 단축키를 비켜 달라고 메인에 알린다. RDP 와 VNC 화면이 함께 쓴다.
 *
 * 왜 메인에 알려야 하는가: 캔버스는 받은 키를 제대로 원격으로 보내는데, Ctrl+Tab 같은 키가 캔버스에
 * **도달하지 못한다.** Win/Linux 는 `before-input-event` 가 렌더러 도달 전에 가져간다. 메인 프로세스라 렌더러가
 * 스스로 막을 수 없다. macOS 는 키가 캔버스에 먼저 오고, 캔버스가 막지 않은 것만 메뉴로 간다.
 *
 * 그동안 Dolgate 자신의 탭은 키보드로 옮길 수 없다 — 마우스로 탭을 누르거나, 캔버스 밖을 한 번
 * 클릭해 포커스를 뺀 뒤 평소 단축키를 쓴다(제품 결정).
 *
 * `enabled` 가 거짓이면 포커스가 있어도 비켜 달라고 하지 않는다. 원격이 키를 받지 않는 동안(VNC 보기 전용·끊긴 화면)에는
 * 단축키가 우리 것이다.
 */
export function useRdpKeyboardCapture(enabled: boolean): {
  onFocus: () => void;
  onBlur: () => void;
} {
  const focusedRef = useRef(false);
  // 지금 켜 둔 상태인지. 언마운트 때 켜져 있었으면 반드시 꺼야 한다.
  const activeRef = useRef(false);

  const apply = useCallback((active: boolean) => {
    if (activeRef.current === active) {
      return;
    }
    activeRef.current = active;
    setRdpKeyboardCapture(active);
  }, []);

  // 포커스를 쥔 채로 붙거나 끊길 수 있다.
  useEffect(() => {
    apply(enabled && focusedRef.current);
  }, [apply, enabled]);

  useEffect(() => {
    return () => {
      // 포커스를 쥔 채 세션이 끝나는 경우(탭 닫기·원격 로그오프·재연결로 교체)에는 blur 가 오지
      // 않는다. 여기서 끄지 않으면 앱 단축키가 영구히 죽는다.
      if (activeRef.current) {
        activeRef.current = false;
        setRdpKeyboardCapture(false);
      }
    };
  }, []);

  return {
    onFocus: useCallback(() => {
      focusedRef.current = true;
      apply(enabled);
    }, [apply, enabled]),
    onBlur: useCallback(() => {
      focusedRef.current = false;
      apply(false);
    }, [apply]),
  };
}
