import React, { useEffect, useState } from "react";
import {
  Keyboard,
  Platform,
  ScrollView,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useMobilePalette } from "../theme";

/**
 * 키보드가 창 아래쪽을 덮은 높이.
 *
 * 안드로이드 15 부터는 키보드가 열려도 창이 줄지 않아 직접 비워야 한다. 그 전 버전은 창이 줄어들고 iOS 는
 * ScrollView 가 알아서 비우므로 0 이다. 열린 채 높이가 바뀔 때도 같은 알림이 온다(MainActivity).
 */
function useKeyboardCover(): number {
  const { bottom } = useSafeAreaInsets();
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  useEffect(() => {
    if (Platform.OS !== "android" || Platform.Version < 35) {
      return;
    }
    const subscriptions = [
      Keyboard.addListener("keyboardDidShow", ({ endCoordinates }) =>
        setKeyboardHeight(endCoordinates.height),
      ),
      Keyboard.addListener("keyboardDidHide", () => setKeyboardHeight(0)),
    ];
    return () => subscriptions.forEach((subscription) => subscription.remove());
  }, []);

  // 알려 오는 높이에는 키보드 밑에 깔린 시스템 버튼 자리가 빠져 있다.
  return keyboardHeight > 0 ? keyboardHeight + bottom : 0;
}

/** 입력칸이 있는 화면의 바탕. 키보드가 열려도 고른 칸이 그 위에 보이게 한다. 창 아래 끝까지 닿는 화면에 쓴다. */
export function FormScrollView({
  contentContainerStyle,
  children,
}: {
  contentContainerStyle: StyleProp<ViewStyle>;
  children: React.ReactNode;
}): React.JSX.Element {
  const palette = useMobilePalette();
  const keyboardCover = useKeyboardCover();

  return (
    <View
      style={[
        styles.screen,
        { backgroundColor: palette.background, paddingBottom: keyboardCover },
      ]}
    >
      <ScrollView
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={contentContainerStyle}
        keyboardShouldPersistTaps="handled"
      >
        {children}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
});
