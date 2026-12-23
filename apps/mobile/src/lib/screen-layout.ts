import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useStatusArea } from "./status-area";

interface ScreenPaddingOptions {
  horizontal?: number;
  includeSafeTop?: boolean;
  includeSafeBottom?: boolean;
  topOffset?: number;
  topMin?: number;
  bottomOffset?: number;
  bottomMin?: number;
}

export interface ScreenPadding {
  paddingLeft: number;
  paddingRight: number;
  paddingTop: number;
  paddingBottom: number;
}

export function useScreenPadding(
  options: ScreenPaddingOptions = {},
): ScreenPadding {
  const insets = useSafeAreaInsets();
  const {
    // Phone screens are narrow enough that the gutter competes with the content:
    // cards carry their own inner padding, so the outer margin only has to keep
    // them off the bezel. The screens that want a wider gutter (the auth landing)
    // ask for it rather than everyone paying for it.
    horizontal = 12,
    includeSafeTop = true,
    includeSafeBottom = true,
    topOffset = 10,
    topMin = 28,
    bottomOffset = 16,
    bottomMin = 24,
  } = options;

  return {
    // 좌우 안전 영역은 서로 다를 수 있다 — 카메라나 시계가 한쪽에만 서는 화면이 있다.
    paddingLeft: insets.left + horizontal,
    paddingRight: insets.right + horizontal,
    paddingTop: includeSafeTop
      ? Math.max(insets.top + topOffset, topMin)
      : topOffset,
    paddingBottom: includeSafeBottom
      ? Math.max(insets.bottom + bottomOffset, bottomMin)
      : bottomOffset,
  };
}

/**
 * 시계 글자의 세로 가운데는 시계 자리의 아래 끝에서 이만큼 위에 있다. iOS 는 자리의 크기만 알려 주고 글자가 어디
 * 놓이는지는 안 알려 줘서 iPhone Duo 에서 잰 값이다.
 */
const CLOCK_CENTER_ABOVE_BOTTOM = 34;

export interface TopRowLayout {
  /** 화면 위 끝에서 윗줄까지. `useScreenPadding` 의 paddingTop 대신 쓴다. */
  paddingTop: number;
  /** 윗줄에 줄 값. 시계 앞에서 끝나고, 폭을 다 쓰는 아래 내용은 시계 자리 밑에서 시작한다. */
  row: { marginRight: number; paddingBottom: number };
}

/**
 * 화면 맨 윗줄(홈의 검색창, 세션 탭)을 시계와 같은 줄에 올린다.
 *
 * iPhone Duo 는 시계·와이파이가 오른쪽 위 한 칸만 차지해 그 왼쪽이 통째로 빈다. 그런 화면이 아니면 null 이고,
 * 그때는 `useScreenPadding` 을 그대로 쓴다.
 */
export function useTopRowLayout(options: {
  /** 윗줄의 높이 — 가운데를 시계 글자에 맞춘다. */
  rowHeight: number;
  /** 화면이 이미 비워 둔 오른쪽 여백. */
  paddingRight: number;
  /** 윗줄과 그 아래 내용 사이에 이미 있는 간격. */
  gapBelow: number;
}): TopRowLayout | null {
  const area = useStatusArea();
  if (!area) {
    return null;
  }
  const paddingTop =
    area.height - CLOCK_CENTER_ABOVE_BOTTOM - options.rowHeight / 2;
  return {
    paddingTop,
    row: {
      marginRight: area.width - options.paddingRight,
      paddingBottom: Math.max(
        0,
        area.height - paddingTop - options.rowHeight - options.gapBelow,
      ),
    },
  };
}
