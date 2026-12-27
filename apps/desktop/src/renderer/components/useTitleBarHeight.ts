import { useLayoutEffect, type RefObject } from "react";

/**
 * 타이틀바의 실제 높이를 --title-bar-height 로 알린다. 내용은 그 아래에서 시작한다(AppShell 의 스페이서).
 *
 * 높이는 탭의 글자가 정하는데, 같은 글꼴이라도 OS 마다 다르다(맥 46.3px, 윈도우 50.1px). 정해 둔 값을 쓰면
 * 모자란 만큼 내용의 맨 위가 타이틀바에 가려지고 눌리지도 않는다 — 원격 화면에서 드러난다.
 */
export function useTitleBarHeight(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar || typeof ResizeObserver === "undefined") {
      return;
    }
    const root = document.documentElement.style;
    const observer = new ResizeObserver(([entry]) => {
      // 타이틀바에는 배율의 역수가 걸려 있다. 여기서 오는 값은 그것을 곱하기 전이라, 쓰는 쪽이 배율로 나눈다.
      const height = entry?.borderBoxSize[0]?.blockSize;
      if (height) {
        root.setProperty("--title-bar-height", `${height}px`);
      }
    });
    observer.observe(bar, { box: "border-box" });
    return () => {
      observer.disconnect();
      root.removeProperty("--title-bar-height");
    };
  }, [ref]);
}
