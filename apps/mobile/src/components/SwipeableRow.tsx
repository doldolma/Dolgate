import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  Pressable,
  StyleSheet,
  Text,
  useAnimatedValue,
  View,
} from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Ionicons from "react-native-vector-icons/Ionicons";

/**
 * 목록의 한 줄을 왼쪽으로 밀면 액션이 드러난다.
 *
 * **액션 판은 줄과 같은 자리·같은 크기에 깔린다.** 줄이 그 위로 미끄러지므로 "줄의 오른쪽 끝이
 * 액션으로 바뀌는" 것처럼 보인다 — iOS 메일부터 할 일 앱까지 쓰는 그 모양이다. 판을 줄 옆에
 * 따로 띄우면 둥근 덩어리 둘로 읽혀서 한 줄로 안 보인다.
 *
 * 줄 전체가 밀리므로 왼쪽 끝 글자는 화면 밖으로 나간다. 이건 이 방식의 성질이고 익숙한 앱들도
 * 같다 — 미는 동안에는 "내가 민 만큼 따라온다" 로 읽힌다.
 *
 * 밀기는 직접 만든다. `react-native-gesture-handler` 3 은 예전의 `Swipeable` 을 없앴고, 남은
 * `ReanimatedSwipeable` 은 `react-native-reanimated` 를 요구하는데 이 앱에는 없다. 문턱·속도·멈추는
 * 느낌은 예전 `Swipeable` 의 값을 그대로 옮겼다.
 */

/** 손을 뗄 때의 속도를 민 거리에 얼마나 더하는지 — 짧게 튕겨도 열리고 닫힌다. */
const TOSS = 0.05;

interface Row {
  close: () => void;
}

/** 지금 열려 있는 줄. 다른 줄이 열리면 닫는다 — 열린 줄이 여럿이면 어느 것을 누르는지 모른다. */
let openRow: Row | null = null;

/**
 * 열려 있는 줄을 닫는다.
 *
 * 표준 동작은 **열린 줄이 다른 조작 한 번에 닫히는 것**이다 — 목록을 스크롤하거나, 다른 화면에
 * 갔다 오거나, 빈 곳을 누르면 닫힌다. 그 조작들은 이 줄을 모르므로 화면 쪽에서 불러 준다.
 */
export function closeOpenSwipeableRow(): void {
  openRow?.close();
}

export interface SwipeableRowAction {
  key: string;
  label: string;
  icon: string;
  /** 판 배경색. 파괴적인 것만 빨강을 준다(화면에 빨강이 하나여야 눈에 먼저 들어온다). */
  background: string;
  onPress: () => void;
}

interface SwipeableRowProps {
  /**
   * 오른쪽 끝에서부터 놓인다. 마지막 항목이 가장 바깥이다.
   *
   * 비어 있으면 오른쪽 판을 그리지 않는다 — 줄은 움직이지 않고 미는 손짓만 삼킨다. 밀기 줄이 없는 카드는
   * 손가락이 카드 안에서 떨어질 때 누르기로 읽혀서, 고칠 것이 없는 줄(팀 호스트)을 밀면 접속이 시작됐다.
   */
  actions: SwipeableRowAction[];
  /** 액션 한 칸의 폭. 글자와 아이콘이 들어갈 만큼. */
  actionWidth?: number;
  /** 줄의 모서리. 액션 판이 같은 값을 써야 한 줄로 읽힌다. */
  borderRadius?: number;
  children: React.ReactNode;
}

export function SwipeableRow({
  actions,
  actionWidth = 74,
  borderRadius = 18,
  children,
}: SwipeableRowProps): React.ReactElement {
  const openWidth = actions.length * actionWidth;
  // 줄의 자리 = 손을 뗐을 때의 자리 + 지금 밀고 있는 거리.
  const restX = useAnimatedValue(0);
  const dragX = useAnimatedValue(0);
  const isOpenRef = useRef(false);
  // 열려 있는 동안에는 줄 위에 투명한 덮개를 덮는다 — 아래를 보라.
  const [open, setOpen] = useState(false);
  const row = useRef<Row>({ close: () => undefined }).current;

  /** 줄을 from 에서 열린(또는 닫힌) 자리로 보낸다. */
  const settle = useCallback(
    (from: number, toOpen: boolean, velocity = 0) => {
      dragX.setValue(0);
      restX.setValue(from);
      isOpenRef.current = toOpen;
      if (toOpen) {
        if (openRow !== row) {
          openRow?.close();
        }
        openRow = row;
        setOpen(true);
      }
      Animated.spring(restX, {
        toValue: toOpen ? -openWidth : 0,
        velocity,
        bounciness: 0,
        restSpeedThreshold: 1.7,
        restDisplacementThreshold: 0.4,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished && !toOpen) {
          if (openRow === row) {
            openRow = null;
          }
          setOpen(false);
        }
      });
    },
    [dragX, openWidth, restX, row],
  );

  const close = useCallback(
    () => settle(isOpenRef.current ? -openWidth : 0, false),
    [openWidth, settle],
  );
  useEffect(() => {
    row.close = close;
  }, [close, row]);

  /**
   * 내려갈 때 열린 줄 자리를 비운다.
   *
   * 안 비우면 이미 사라진 줄이 계속 "열려 있는 줄" 로 등록돼 있고, 다음에 열리는 줄이 그
   * 죽은 줄에 `close()` 를 부른다 — 화면을 떠날 때 열린 채로 두면 그렇게 된다.
   */
  useEffect(
    () => () => {
      if (openRow === row) {
        openRow = null;
      }
    },
    [row],
  );

  const followFinger = useMemo(
    () =>
      Animated.event(
        [{ nativeEvent: { handlerData: { translationX: dragX } } }],
        { useNativeDriver: true },
      ),
    [dragX],
  );
  const pan = usePanGesture({
    testID: "swipeable-row",
    // 가로로 이만큼 밀어야 시작한다 — 목록을 세로로 넘기는 손짓을 빼앗지 않는다.
    activeOffsetX: [-10, 10],
    useAnimated: true,
    onUpdate: followFinger,
    onDeactivate: ({ translationX, velocityX }) => {
      const start = (isOpenRef.current ? -openWidth : 0) + translationX;
      const thrown = translationX + TOSS * velocityX;
      // **열리고 닫히는 문턱은 액션 판 폭의 절반이다** — iOS 의 스와이프 액션과 같은 감각이다. 판 폭과 무관한
      // 숫자를 쓰면 액션이 둘인 이 목록에서 너무 쉽게 열린다(세로로 넘기다 실수로 열린다).
      const half = openWidth / 2;
      const toOpen = isOpenRef.current ? thrown < half : thrown < -half;
      settle(
        Math.min(0, Math.max(-openWidth, start)),
        openWidth > 0 && toOpen,
        velocityX,
      );
    },
  });

  // 판보다 더 밀리거나 오른쪽으로 밀리지 않는다.
  const translateX = useMemo(
    () =>
      openWidth > 0
        ? Animated.add(restX, dragX).interpolate({
            inputRange: [-openWidth, 0],
            outputRange: [-openWidth, 0],
            extrapolate: "clamp",
          })
        : null,
    [dragX, openWidth, restX],
  );

  return (
    <GestureDetector gesture={pan}>
      <View collapsable={false} style={styles.container}>
        {translateX ? (
          // 닫혀 있을 때는 화면 밖에 둔다 — 줄 뒤에 그대로 깔아 두면 둥근 모서리로 판 색이 비친다.
          <Animated.View
            style={[
              styles.panel,
              {
                transform: [
                  {
                    translateX: translateX.interpolate({
                      inputRange: [-0.01, 0],
                      outputRange: [0, -10000],
                      extrapolate: "clamp",
                    }),
                  },
                ],
              },
            ]}
          >
            <View style={[styles.tray, { borderRadius }]}>
              {actions.map(action => (
                <Pressable
                  key={action.key}
                  accessibilityRole="button"
                  accessibilityLabel={action.label}
                  onPress={() => {
                    // **먼저 닫고 실행한다.** 확인창이나 화면 전환이 열린 줄 위로 올라오면, 돌아왔을 때
                    // 그 줄만 열린 채로 남는다.
                    close();
                    action.onPress();
                  }}
                  style={[
                    styles.action,
                    { width: actionWidth, backgroundColor: action.background },
                  ]}
                >
                  <Ionicons name={action.icon} size={17} color="#FFFFFF" />
                  <Text style={styles.actionLabel}>{action.label}</Text>
                </Pressable>
              ))}
            </View>
          </Animated.View>
        ) : null}
        <Animated.View style={translateX ? { transform: [{ translateX }] } : null}>
          {children}
          {/* **열려 있을 때의 첫 탭은 닫기에만 쓰인다.**

              덮개가 없으면 열린 줄을 눌렀을 때 아래의 카드가 그 탭을 받는다 — 지우려고 열어 둔
              줄을 눌렀는데 그 호스트에 접속해 버린다. 표준 동작(iOS 메일 등)은 그 탭이 닫기만
              하는 것이다. 액션은 덮개 바깥(줄 오른쪽)에 있으므로 가려지지 않는다. */}
          {open ? (
            <Pressable
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              onPress={close}
              style={StyleSheet.absoluteFill}
            />
          ) : null}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  container: { overflow: "hidden" },
  // 줄과 같은 자리에 깔린다. 판은 오른쪽 끝에 붙고, 줄이 그 위로 밀린다.
  panel: { ...StyleSheet.absoluteFill, flexDirection: "row-reverse" },
  tray: { flexDirection: "row", overflow: "hidden" },
  action: {
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  actionLabel: { color: "#FFFFFF", fontSize: 12, fontWeight: "600" },
});
