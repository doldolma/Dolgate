import React from "react";
import {
  ScrollView,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { useKeyboardCover } from "../lib/keyboard-layout";
import { useMobilePalette } from "../theme";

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
