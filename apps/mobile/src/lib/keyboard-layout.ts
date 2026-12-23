import { useEffect, useState } from 'react';
import { Dimensions, Keyboard, Platform } from 'react-native';

/**
 * iOS 가 키보드가 떴다고 알려 왔지만 화면에는 없는 동안 참.
 *
 * 펼친 iPhone Duo 를 돌리면 iOS 가 높이가 0 이거나 화면 아래로 벗어난 키보드를 떴다고 알린다. 진짜로 받으면
 * 탭 바가 숨고 키보드 자리가 비는데, 짝이 되는 숨김 알림은 오지 않아서 키보드를 한 번 열었다 닫기 전까지
 * 돌아오지 않는다.
 */
export function useKeyboardOffScreen(): boolean {
  const [offScreen, setOffScreen] = useState(false);

  useEffect(() => {
    if (Platform.OS !== 'ios') {
      return;
    }
    // 알려 온 키보드의 윗변. 높이가 0 이면 어디에도 없으니 무한대로 둔다. 키보드를 여닫을 때마다 화면을 다시
    // 그리지 않게, 상태로는 결과만 둔다.
    let keyboardTop: number | null = null;
    const update = () => {
      const next =
        keyboardTop !== null &&
        keyboardTop > Dimensions.get('window').height - 1;
      if (next) {
        // 그 뒤에 폰을 접거나 펴서 창 높이가 바뀌어도, 다음 알림이 올 때까지는 없는 키보드다.
        keyboardTop = Infinity;
      }
      setOffScreen(next);
    };
    const subscriptions = [
      Keyboard.addListener('keyboardWillShow', ({ endCoordinates }) => {
        keyboardTop =
          endCoordinates.height === 0 ? Infinity : endCoordinates.screenY;
        update();
      }),
      Keyboard.addListener('keyboardWillHide', () => {
        keyboardTop = null;
        update();
      }),
      Dimensions.addEventListener('change', update),
    ];
    return () => subscriptions.forEach(subscription => subscription.remove());
  }, []);

  return offScreen;
}

export function getKeyboardDockInset(params: {
  keyboardVisible: boolean;
  keyboardInset: number;
  currentViewportHeight: number;
  keyboardClosedViewportHeight: number;
  minimumVisibleInset?: number;
}): number {
  const {
    keyboardVisible,
    keyboardInset,
    currentViewportHeight,
    keyboardClosedViewportHeight,
    minimumVisibleInset = 0,
  } = params;

  if (!keyboardVisible || keyboardInset <= 0) {
    return 0;
  }

  const viewportShrink = Math.max(
    0,
    keyboardClosedViewportHeight - currentViewportHeight,
  );

  return Math.max(minimumVisibleInset, keyboardInset - viewportShrink);
}

/**
 * 세션 화면 본문의 아래 여백.
 *
 * 바닥에 붙는 것(터미널 툴바, 원격 데스크톱 키 스트립)이 키보드에 덮이지 않게 그만큼 비운다.
 * 예전에는 터미널만 비웠고, 원격 데스크톱은 안드로이드 `adjustResize` 가 창을 줄여 주는 것에
 * 기대고 있었다 — iOS 는 창을 줄이지 않고, targetSdk 35+ 안드로이드는 edge-to-edge 강제로
 * 그 동작이 사라져 기기에 따라 키보드가 컨트롤바를 덮었다.
 */
export function getConnectionBodyPaddingBottom(params: {
  tabKind: 'terminal' | 'sftp' | 'rdp' | 'vnc';
  toolbarHeight: number;
  keyboardDockInset: number;
  safeAreaPaddingBottom: number;
}): number {
  const { tabKind, toolbarHeight, keyboardDockInset, safeAreaPaddingBottom } =
    params;

  if (tabKind === 'terminal') {
    return toolbarHeight + keyboardDockInset;
  }

  if (tabKind === 'rdp' || tabKind === 'vnc') {
    // 둘을 더하지 않는다 — 키보드가 떠 있으면 안전영역은 그 밑에 가려 의미가 없고,
    // 더하면 바가 그만큼 붕 뜬다. 안드로이드에서는 인셋 계산이 안전영역을 이미 품는다.
    return Math.max(safeAreaPaddingBottom, keyboardDockInset);
  }

  return safeAreaPaddingBottom;
}
