import { useEffect } from "react";

/**
 * 원격 화면의 탭을 열거나 그 탭으로 돌아오면 화면에 포커스를 준다. RDP 와 VNC 가 함께 쓴다.
 *
 * 주지 않으면 화면을 한 번 눌러야 키가 들어간다. 그 전에는 앱이 키를 받아서 Ctrl+W 가 이 탭을 닫고, Enter 가 방금 누른
 * 호스트를 한 번 더 연다. 터미널 탭도 같은 때에 포커스를 가져간다.
 */
export function useRemoteScreenFocus(
  surfaceRef: React.RefObject<HTMLElement | null>,
  /** 지금 보고 있는 화면인지. 나눈 화면이면 그중 고른 하나다. */
  active: boolean,
  /** 원격이 붙어 화면이 나왔는지. */
  ready: boolean,
): void {
  useEffect(() => {
    if (active) {
      surfaceRef.current?.focus({ preventScroll: true });
    }
  }, [active, surfaceRef]);

  // 열어 둔 탭에 화면이 뒤늦게 나왔다(비밀번호를 넣거나 인증서를 신뢰한 뒤, 다시 연결한 뒤). 그사이 다른 곳에 글을 쓰고
  // 있으면 뺏지 않는다.
  useEffect(() => {
    if (active && ready && (document.activeElement ?? document.body) === document.body) {
      surfaceRef.current?.focus({ preventScroll: true });
    }
  }, [active, ready, surfaceRef]);
}
