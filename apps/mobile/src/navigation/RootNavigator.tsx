import React from "react";
import { Platform, Pressable } from "react-native";
import { useTranslation } from "react-i18next";
import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";
import {
  createNativeStackNavigator,
  type NativeStackNavigationOptions,
} from "@react-navigation/native-stack";
import { useTheme } from "@react-navigation/native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "react-native-vector-icons/Ionicons";
import type { AuthState } from "@dolssh/shared-core";
import { AuthLandingScreen } from "../screens/AuthLandingScreen";
import { HomeScreen } from "../screens/HomeScreen";
import { SessionScreen } from "../screens/SessionScreen";
import { AuthSettingsScreen, SettingsScreen } from "../screens/SettingsScreen";
import { CredentialEditScreen } from "../screens/CredentialEditScreen";
import { HostFormScreen } from "../screens/HostFormScreen";
import {
  VaultErrorScreen,
  VaultMigrateScreen,
  VaultSetupScreen,
  VaultUnlockScreen,
} from "../screens/VaultGateScreen";
import type { EditedCredential } from "../lib/host-credential";
import { useKeyboardOffScreen } from "../lib/keyboard-layout";
import { useMobileAppStore } from "../store/useMobileAppStore";
import { useMobilePalette } from "../theme";

export type AuthStackParamList = {
  AuthLanding: undefined;
  AuthSettings: undefined;
};

/** 설정 화면의 섹션. 검색에서 바로 그 자리로 스크롤할 때 쓴다. */
export type SettingsSectionKey = 'account' | 'server' | 'security' | 'app';

export type MainTabParamList = {
  Home: undefined;
  Sessions: undefined;
  Settings: { section?: SettingsSectionKey } | undefined;
};

// 메인 탭 위에 얹히는 루트 스택 — 호스트 폼(생성·수정)과 거기서 여는 인증 정보 편집을 모달로 띄운다.
export type RootStackParamList = {
  Main: undefined;
  HostForm:
    | {
        hostId?: string;
        /** 새로 만들 때 미리 채울 그룹 경로. 보고 있던 그룹에 그대로 추가되게 한다. */
        defaultGroupPath?: string;
        /**
         * 새로 만들 종류. 생략하면 SSH 다.
         *
         * 고치는 경우에는 넘기지 않는다 — 종류는 호스트 레코드가 이미 알고 있고, 여기서
         * 다시 받으면 서로 어긋났을 때 종류가 바뀐 것처럼 보인다.
         */
        kind?: 'ssh' | 'rdp' | 'vnc';
        /** 인증 정보 편집이 저장하고 돌아오며 건넨다. */
        editedCredential?: EditedCredential;
      }
    | undefined;
  CredentialEdit: {
    secretRef: string;
    /** 고치던 호스트 — "이 호스트만" 의 대상이다. */
    hostId: string;
  };
};

interface RootNavigatorProps {
  authState: AuthState;
}

const AuthStack = createNativeStackNavigator<AuthStackParamList>();
const RootStack = createNativeStackNavigator<RootStackParamList>();
const Tab = createBottomTabNavigator<MainTabParamList>();
export const MAIN_TAB_INITIAL_ROUTE = "Home";
export const MAIN_TAB_BACK_BEHAVIOR = "fullHistory";

// 모달 헤더의 닫기. 글자("취소")로 두면 두 플랫폼에서 각각 다르게 망가진다 — iOS 26 은 바
// 버튼에 둥근 배경을 깔아 짧은 글자 주위에 원이 생기고, Android 는 제목이 왼쪽 정렬이라
// 글자끼리 붙는다. 아이콘은 크기가 일정해 어느 쪽에서도 자리를 지키고, 언어에 따라 폭이
// 바뀌지도 않는다(취소/Cancel).
function HeaderCloseButton({
  label,
  onPress,
}: {
  label: string;
  onPress: () => void;
}): React.JSX.Element {
  const palette = useMobilePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      hitSlop={12}
    >
      <Ionicons name="close" size={24} color={palette.accent} />
    </Pressable>
  );
}

function getTabIconName(
  routeName: keyof MainTabParamList,
  focused: boolean,
): string {
  switch (routeName) {
    case "Home":
      return focused ? "home" : "home-outline";
    case "Sessions":
      return focused ? "layers" : "layers-outline";
    case "Settings":
      return focused ? "settings" : "settings-outline";
    default:
      return focused ? "ellipse" : "ellipse-outline";
  }
}

function MainTabs(): React.JSX.Element {
  const palette = useMobilePalette();
  const keyboardOffScreen = useKeyboardOffScreen();
  const safeAreaInsets = useSafeAreaInsets();
  // 안드로이드는 뒤로·홈·최근 앱 버튼이 앱 맨 아래에 겹쳐 선다. 그만큼 탭을 올려야 눌린다.
  const systemBarHeight = Platform.OS === "android" ? safeAreaInsets.bottom : 0;
  // 원격 데스크톱 전체화면. 세션 화면이 스토어에 올리고 여기서 탭 바를 접는다 — 탭 바는
  // 내비게이터 소유라 화면 안에서는 숨길 수 없다. 세션이 사라지거나 다른 탭으로 옮기면
  // 스토어 값이 정리되므로(SessionScreen) 탭 바가 숨겨진 채 갇히지 않는다.
  const immersive = useMobileAppStore(state => state.remoteDesktopImmersive);

  return (
    <Tab.Navigator
      initialRouteName={MAIN_TAB_INITIAL_ROUTE}
      backBehavior={MAIN_TAB_BACK_BEHAVIOR}
      screenOptions={({ route }) => ({
        headerShown: false,
        tabBarHideOnKeyboard: !keyboardOffScreen,
        tabBarStyle: immersive ? { display: 'none' } : {
          backgroundColor: palette.sessionToolbar,
          borderTopColor: palette.sessionToolbarBorder,
          borderTopWidth: 1,
          height: 58 + systemBarHeight,
          paddingBottom: 4 + systemBarHeight,
          paddingTop: 4,
          elevation: 0,
          shadowOpacity: 0,
        },
        tabBarActiveTintColor: palette.sessionToolbarActive,
        tabBarInactiveTintColor: palette.sessionToolbarInactive,
        tabBarLabelStyle: {
          fontSize: 12,
          fontWeight: "700",
          marginBottom: 0,
        },
        tabBarItemStyle: {
          paddingVertical: 0,
        },
        tabBarIcon: ({ color, size, focused }) => (
          <Ionicons
            name={getTabIconName(route.name as keyof MainTabParamList, focused)}
            color={color}
            size={size}
          />
        ),
      })}
    >
      <Tab.Screen name="Home" component={HomeScreen} />
      <Tab.Screen name="Sessions" component={SessionScreen} />
      <Tab.Screen name="Settings" component={SettingsScreen} />
    </Tab.Navigator>
  );
}

/**
 * 아이폰의 상태 표시줄(시계·와이파이). scene 을 쓰는 앱에서는 React Native 의 <StatusBar> 가 듣지 않아 화면에 정해 준다.
 * 안드로이드는 AppRoot 가 한다.
 */
function useStatusBarOptions(): NativeStackNavigationOptions {
  const { dark } = useTheme();
  // 원격 데스크톱 전체화면에서는 시계까지 감춘다.
  const immersive = useMobileAppStore(state => state.remoteDesktopImmersive);
  return Platform.OS === "ios"
    ? { statusBarStyle: dark ? "light" : "dark", statusBarHidden: immersive }
    : {};
}

function UnauthenticatedNavigator(): React.JSX.Element {
  const { t: translate } = useTranslation();
  const { colors } = useTheme();
  const statusBar = useStatusBarOptions();

  return (
    <AuthStack.Navigator
      screenOptions={{
        ...statusBar,
        headerStyle: {
          backgroundColor: colors.card,
        },
        headerTintColor: colors.text,
        headerShadowVisible: false,
      }}
    >
      <AuthStack.Screen
        name="AuthLanding"
        component={AuthLandingScreen}
        options={{ headerShown: false }}
      />
      <AuthStack.Screen
        name="AuthSettings"
        component={AuthSettingsScreen}
        options={{
          title: translate("nav.authSettings"),
          // iOS 의 뒤로 버튼은 앞 화면의 제목을 쓰는데, 로그인 화면에는 제목이 없어 경로 이름(AuthLanding)이 보인다.
          headerBackTitle: translate("authLanding.login"),
        }}
      />
    </AuthStack.Navigator>
  );
}

function isAppAccessible(authState: AuthState): boolean {
  return (
    (authState.status === "authenticated" ||
      authState.status === "offline-authenticated") &&
    Boolean(authState.session)
  );
}

export function RootNavigator({
  authState,
}: RootNavigatorProps): React.JSX.Element {
  const vault = useMobileAppStore((state) => state.vault);
  const vaultMigrationDeferred = useMobileAppStore(
    (state) => state.vaultMigrationDeferred,
  );
  const vaultE2eeServerSupport = useMobileAppStore(
    (state) => state.syncStatus.vaultE2eeServerSupport,
  );

  if (!isAppAccessible(authState)) {
    return <UnauthenticatedNavigator />;
  }

  // E2EE 볼트 게이트 — 동기화 암호 설정/입력 전에는 복호화된 데이터가 없으므로
  // 메인 탭 대신 해당 화면을 띄운다. unlocked 는 그대로 통과한다.
  if (vault.status === "setup-required") {
    return <VaultSetupScreen />;
  }
  if (vault.status === "locked") {
    return <VaultUnlockScreen />;
  }
  if (vault.status === "error") {
    return <VaultErrorScreen />;
  }
  // 기존(v1) 유저 전환 프롬프트 — 서버가 E2EE 를 지원하고, 온라인이며, 이번 실행에서
  // "나중에"를 누르지 않았을 때만. 오프라인 캐시 상태에서는 전환할 수 없으므로 건너뛴다.
  if (
    vault.status === "legacy" &&
    authState.status === "authenticated" &&
    (vault.migrationRequired ||
      (vaultE2eeServerSupport === "supported" && !vaultMigrationDeferred))
  ) {
    return <VaultMigrateScreen />;
  }

  return <AuthenticatedNavigator />;
}

function AuthenticatedNavigator(): React.JSX.Element {
  const { t: translate } = useTranslation();
  const { colors } = useTheme();
  const statusBar = useStatusBarOptions();

  const modalHeader = (goBack: () => void): NativeStackNavigationOptions => ({
    presentation: "modal",
    headerShown: true,
    headerStyle: {
      backgroundColor: colors.card,
    },
    headerTintColor: colors.text,
    headerShadowVisible: false,
    // 지정하지 않으면 iOS 는 가운데, Android 는 왼쪽으로 갈려 같은 화면이 다르게 보인다.
    headerTitleAlign: "center",
    // 모달에는 back chevron 이 없다 — 이게 없으면 화면을 벗어나는 유일한 길이 아래로
    // 스와이프하는 제스처뿐이고, 그건 보이지 않는 경로다. 저장하지 않은 내용이 있으면
    // 화면 쪽 beforeRemove 가드가 확인을 받으므로 여기서는 그냥 나가기만 요청한다.
    headerLeft: () => (
      <HeaderCloseButton label={translate("common.cancel")} onPress={() => goBack()} />
    ),
  });

  return (
    <RootStack.Navigator screenOptions={{ ...statusBar, headerShown: false }}>
      <RootStack.Screen name="Main" component={MainTabs} />
      <RootStack.Screen
        name="HostForm"
        component={HostFormScreen}
        options={({ navigation, route }) => ({
          ...modalHeader(navigation.goBack),
          title: route.params?.hostId ? translate("nav.hostEdit") : translate("nav.hostAdd"),
        })}
      />
      <RootStack.Screen
        name="CredentialEdit"
        component={CredentialEditScreen}
        options={({ navigation }) => ({
          ...modalHeader(navigation.goBack),
          title: translate("nav.credentialEdit"),
        })}
      />
    </RootStack.Navigator>
  );
}
