import React from "react";
import {
  Modal as NativeModal,
  StyleSheet,
  View,
  type ModalProps,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useKeyboardCover, windowCoversSystemBars } from "../lib/keyboard-layout";
import { useMobilePalette } from "../theme";

/**
 * 앱의 팝업 창. React Native 의 Modal 대신 이것을 쓴다.
 *
 * 안드로이드 15 부터 팝업도 상태 표시줄과 아래 시스템 버튼 자리까지 깔리고 키보드가 열려도 줄지 않는다. 그대로 두면 제목이
 * 시계와 겹치고 필드와 버튼이 키보드에 가린다 — 그 자리를 뺀 곳에 내용을 둔다. 그 전 버전과 iOS 에서는 그대로다.
 */
export function Modal({ children, ...props }: ModalProps): React.JSX.Element {
  const palette = useMobilePalette();

  if (!windowCoversSystemBars()) {
    return <NativeModal {...props}>{children}</NativeModal>;
  }
  return (
    // 불투명한 창은 비운 자리에 이 색이 보인다.
    <NativeModal {...props} backdropColor={palette.background}>
      <InsideSystemBars>{children}</InsideSystemBars>
    </NativeModal>
  );
}

function InsideSystemBars({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  const { top, bottom, left, right } = useSafeAreaInsets();
  const keyboardCover = useKeyboardCover();

  return (
    <View
      style={[
        styles.inside,
        {
          paddingTop: top,
          paddingBottom: Math.max(bottom, keyboardCover),
          paddingLeft: left,
          paddingRight: right,
        },
      ]}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  inside: { flex: 1 },
});
