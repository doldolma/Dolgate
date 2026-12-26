import React from "react";
import renderer, { act } from "react-test-renderer";
import { Dimensions, Keyboard, Platform, StyleSheet } from "react-native";
import { NavigationContainer } from "@react-navigation/native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import type { AuthState } from "@dolssh/shared-core";
import { createDefaultMobileSettings, createDefaultSyncStatus, createUnauthenticatedState } from "../src/lib/mobile";
import {
  MAIN_TAB_BACK_BEHAVIOR,
  MAIN_TAB_INITIAL_ROUTE,
  RootNavigator,
} from "../src/navigation/RootNavigator";
import { useMobileAppStore } from "../src/store/useMobileAppStore";

jest.mock("react-native-vector-icons/Ionicons", () => "Ionicons");
jest.mock("../src/screens/SessionScreen", () => ({
  SessionScreen: () => null,
}));
jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => null),
  removeItem: jest.fn(async () => null),
  clear: jest.fn(async () => null),
}));
jest.mock("react-native-keychain", () => ({
  ACCESSIBLE: {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: "WHEN_UNLOCKED_THIS_DEVICE_ONLY",
  },
  getGenericPassword: jest.fn(async () => null),
  setGenericPassword: jest.fn(async () => true),
  resetGenericPassword: jest.fn(async () => true),
}));

function collectText(node: renderer.ReactTestRendererJSON | renderer.ReactTestRendererJSON[] | null): string[] {
  if (!node) {
    return [];
  }
  if (Array.isArray(node)) {
    return node.flatMap((child) => collectText(child));
  }

  const ownChildren = node.children ?? [];
  return ownChildren.flatMap((child) => {
    if (typeof child === "string") {
      return [child];
    }
    return collectText(child);
  });
}

function resetStore(
  authState: AuthState,
  vault?: ReturnType<typeof useMobileAppStore.getState>["vault"],
): void {
  useMobileAppStore.setState({
    hydrated: true,
    bootstrapping: false,
    authGateResolved: true,
    secureStateReady: true,
    auth: authState,
    vault: vault ?? { status: "none" },
    settings: createDefaultMobileSettings(),
    syncStatus: createDefaultSyncStatus(),
    groups: [],
    hosts: [],
    knownHosts: [],
    secretMetadata: [],
    sessions: [],
    activeSessionTabId: null,
    secretsByRef: {},
    pendingBrowserLoginState: null,
    pendingServerKeyPrompt: null,
    pendingCredentialPrompt: null,
  });
}

/** display:none 이 걸린 노드가 있는지. 탭 바 숨김은 스타일로만 나타난다. */
function hasHiddenTabBar(tree: renderer.ReactTestRenderer): boolean {
  const flatten = (style: unknown): Array<Record<string, unknown>> => {
    if (Array.isArray(style)) {
      return style.flatMap(flatten);
    }
    return style && typeof style === "object"
      ? [style as Record<string, unknown>]
      : [];
  };
  return tree.root.findAll(
    (node) =>
      typeof node.type === "string" &&
      flatten(node.props?.style).some((entry) => entry.display === "none"),
    { deep: true },
  ).length > 0;
}

/** 탭 바의 바깥 상자. 높이와 터치 여부가 여기 걸린다. */
function findTabBar(tree: renderer.ReactTestRenderer): renderer.ReactTestInstance {
  let node: renderer.ReactTestInstance | null = tree.root.findAll(
    (candidate) =>
      typeof candidate.type === "string" && candidate.props.role === "tablist",
  )[0];
  while (node && !["none", "auto"].includes(node.props.pointerEvents)) {
    node = node.parent;
  }
  if (!node) {
    throw new Error("탭 바를 찾지 못했다");
  }
  return node;
}

/** 키보드 때문에 탭 바가 숨었는가. 라이브러리는 숨긴 탭 바의 터치를 끈다. */
function isTabBarHiddenForKeyboard(tree: renderer.ReactTestRenderer): boolean {
  return findTabBar(tree).props.pointerEvents === "none";
}

describe("RootNavigator auth gating", () => {
  beforeEach(async () => {
    await act(async () => {
      resetStore(createUnauthenticatedState());
    });
  });

  afterEach(async () => {
    await act(async () => {
      resetStore(createUnauthenticatedState());
    });
  });

  it("renders the auth landing flow while unauthenticated", async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <NavigationContainer>
          <RootNavigator authState={createUnauthenticatedState()} />
        </NavigationContainer>,
      );
    });

    const text = collectText(tree!.toJSON());
    expect(text).toContain("Dolgate");
    expect(text).toContain("로그인");
    expect(text).not.toContain("현재 서버");
    expect(text).not.toContain(
      "로그인 후에만 동기화된 SSH 호스트와 세션을 사용할 수 있습니다.",
    );
    expect(text).not.toContain("Sessions");
    expect(
      tree!.root.findAll((node) => String(node.type) === "Ionicons"),
    ).toHaveLength(1);

    await act(async () => {
      tree!.unmount();
    });
  });

  it("renders the authenticated tabs and tab icons when a session exists", async () => {
    const authenticatedState: AuthState = {
      status: "authenticated",
      session: {
        user: {
          id: "user-1",
          email: "mobile@example.com",
        },
        tokens: {
          accessToken: "access-token",
          refreshToken: "refresh-token",
          expiresInSeconds: 900,
        },
        vaultBootstrap: {
          keyBase64: "a2V5",
        },
        offlineLease: {
          token: "offline-token",
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          verificationPublicKeyPem: "public-key",
        },
        syncServerTime: new Date().toISOString(),
      },
      offline: null,
      errorMessage: null,
    };
    await act(async () => {
      resetStore(authenticatedState);
    });

    let tree: renderer.ReactTestRenderer;
    const safeAreaMetrics = {
      frame: { x: 0, y: 0, width: 390, height: 844 },
      insets: { top: 0, left: 0, right: 0, bottom: 0 },
    };
    await act(async () => {
      tree = renderer.create(
        <SafeAreaProvider initialMetrics={safeAreaMetrics}>
          <NavigationContainer>
            <RootNavigator authState={authenticatedState} />
          </NavigationContainer>
        </SafeAreaProvider>,
      );
    });

    const text = collectText(tree!.toJSON());
    expect(text).toContain("Home");
    expect(text).toContain("Sessions");
    expect(text).toContain("Settings");
    expect(text).toContain("아직 호스트가 없습니다.");
    expect(text).not.toContain("Sync 상태");
    expect(text).not.toContain("지금 동기화");
    expect(
      tree!.root.findAll((node) => String(node.type) === "Ionicons").length,
    ).toBeGreaterThanOrEqual(3);

    await act(async () => {
      tree!.unmount();
    });
  });

  // 전체화면은 탭 바를 숨긴다. 탭 바는 내비게이터 소유라 세션 화면에서 못 감추므로 이
  // 연결(스토어 → screenOptions)이 끊기면 화면에서는 아무 일도 일어나지 않는다.
  it("hides the bottom tabs for immersive remote desktop and for a real keyboard only", async () => {
    const keyboardListeners = new Map<string, Set<(event: unknown) => void>>();
    const addKeyboardListener = jest
      .spyOn(Keyboard, "addListener")
      .mockImplementation((name, listener) => {
        const added = listener as (event: unknown) => void;
        const listeners = keyboardListeners.get(name) ?? new Set();
        keyboardListeners.set(name, listeners.add(added));
        return {
          remove: () => void listeners.delete(added),
        } as ReturnType<typeof Keyboard.addListener>;
      });
    const authenticatedState: AuthState = {
      status: "authenticated",
      session: {
        user: { id: "user-1", email: "mobile@example.com" },
        tokens: {
          accessToken: "access-token",
          refreshToken: "refresh-token",
          expiresInSeconds: 900,
        },
        vaultBootstrap: { keyBase64: "a2V5" },
        offlineLease: {
          token: "offline-token",
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          verificationPublicKeyPem: "public-key",
        },
        syncServerTime: new Date().toISOString(),
      },
      offline: null,
      errorMessage: null,
    };
    await act(async () => {
      resetStore(authenticatedState);
      useMobileAppStore.setState({ remoteDesktopImmersive: true });
    });

    let tree: renderer.ReactTestRenderer;
    const safeAreaMetrics = {
      frame: { x: 0, y: 0, width: 844, height: 390 },
      insets: { top: 0, left: 0, right: 0, bottom: 0 },
    };
    await act(async () => {
      tree = renderer.create(
        <SafeAreaProvider initialMetrics={safeAreaMetrics}>
          <NavigationContainer>
            <RootNavigator authState={authenticatedState} />
          </NavigationContainer>
        </SafeAreaProvider>,
      );
    });

    // 라벨 텍스트는 트리에 남는다(display:none 은 스타일이다). 그래서 스타일로 단정한다.
    expect(hasHiddenTabBar(tree!)).toBe(true);
    // 아이폰은 시계도 감춘다. scene 을 쓰는 앱에서는 <StatusBar> 가 듣지 않아 화면이 정한다.
    const isClockHidden = () =>
      tree!.root.findAll((node) => node.props.statusBarHidden !== undefined)[0]?.props
        .statusBarHidden;
    expect(isClockHidden()).toBe(true);

    // 전체화면을 끄면 다시 나온다 — 숨김이 단방향이면 나갈 길이 없어진다.
    await act(async () => {
      useMobileAppStore.setState({ remoteDesktopImmersive: false });
    });
    expect(hasHiddenTabBar(tree!)).toBe(false);
    expect(isClockHidden()).toBe(false);

    // 키보드가 뜨면 숨되, 화면에 없는 키보드의 알림(펼친 iPhone Duo 를 돌릴 때 iOS 가 보낸다)에는 그대로 있어야 한다.
    const windowHeight = Dimensions.get("window").height;
    const showKeyboard = async (height: number, screenY: number) => {
      await act(async () => {
        for (const listener of keyboardListeners.get("keyboardWillShow") ?? []) {
          listener({ endCoordinates: { height, screenY } });
        }
      });
    };
    await showKeyboard(0, windowHeight);
    expect(isTabBarHiddenForKeyboard(tree!)).toBe(false);
    await showKeyboard(227, windowHeight);
    expect(isTabBarHiddenForKeyboard(tree!)).toBe(false);
    await showKeyboard(227, windowHeight - 227);
    expect(isTabBarHiddenForKeyboard(tree!)).toBe(true);
    addKeyboardListener.mockRestore();

    await act(async () => {
      tree!.unmount();
    });
  });

  // 안드로이드 15 부터 앱이 시스템 버튼 밑까지 그린다. 비켜 앉지 않으면 탭 대신 폰의 홈 버튼이 눌린다.
  it.each([
    ["android", 58 + 48, 4 + 48],
    ["ios", 58, 4],
  ])("leaves room for the system buttons below the tabs on %s", async (os, height, paddingBottom) => {
    const originalOs = Platform.OS;
    Object.defineProperty(Platform, "OS", { configurable: true, get: () => os });
    const authenticatedState: AuthState = {
      status: "authenticated",
      session: {
        user: { id: "user-1", email: "mobile@example.com" },
        tokens: {
          accessToken: "access-token",
          refreshToken: "refresh-token",
          expiresInSeconds: 900,
        },
        vaultBootstrap: { keyBase64: "a2V5" },
        offlineLease: {
          token: "offline-token",
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          verificationPublicKeyPem: "public-key",
        },
        syncServerTime: new Date().toISOString(),
      },
      offline: null,
      errorMessage: null,
    };
    await act(async () => {
      resetStore(authenticatedState);
      useMobileAppStore.setState({ remoteDesktopImmersive: false });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 411, height: 914 },
            insets: { top: 32, left: 0, right: 0, bottom: 48 },
          }}
        >
          <NavigationContainer>
            <RootNavigator authState={authenticatedState} />
          </NavigationContainer>
        </SafeAreaProvider>,
      );
    });

    expect(StyleSheet.flatten(findTabBar(tree!).props.style)).toMatchObject({
      height,
      paddingBottom,
    });

    await act(async () => {
      tree!.unmount();
    });
    Object.defineProperty(Platform, "OS", { configurable: true, get: () => originalOs });
  });

  it("keeps the main tabs on Home with full visit-history back behavior", () => {
    expect(MAIN_TAB_INITIAL_ROUTE).toBe("Home");
    expect(MAIN_TAB_BACK_BEHAVIOR).toBe("fullHistory");
  });

  it("gates authenticated users into vault setup and unlock screens", async () => {
    const authenticatedState: AuthState = {
      status: "authenticated",
      session: {
        user: {
          id: "user-1",
          email: "vault@example.com",
        },
        tokens: {
          accessToken: "access-token",
          refreshToken: "refresh-token",
          expiresInSeconds: 900,
        },
        vaultBootstrap: {
          version: 0,
        },
        offlineLease: {
          token: "offline-token",
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          verificationPublicKeyPem: "public-key",
        },
        syncServerTime: new Date().toISOString(),
      },
      offline: null,
      errorMessage: null,
    };

    // 신규 유저: 동기화 암호 설정 화면이 메인 탭 대신 뜬다.
    await act(async () => {
      resetStore(authenticatedState, { status: "setup-required", epoch: 0 });
    });
    const safeAreaMetrics = {
      frame: { x: 0, y: 0, width: 390, height: 844 },
      insets: { top: 0, left: 0, right: 0, bottom: 0 },
    };
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <SafeAreaProvider initialMetrics={safeAreaMetrics}>
          <NavigationContainer>
            <RootNavigator authState={authenticatedState} />
          </NavigationContainer>
        </SafeAreaProvider>,
      );
    });
    let text = collectText(tree!.toJSON());
    expect(text).toContain("동기화 암호 설정");
    expect(text).not.toContain("Sessions");
    await act(async () => {
      tree!.unmount();
    });

    // 새 기기: 잠금해제 화면이 뜬다.
    await act(async () => {
      resetStore(authenticatedState, {
        status: "locked",
        wrappedDekBase64: "wrapped",
        kdf: {
          algorithm: "argon2id",
          saltBase64: "c2FsdA==",
          memoryKib: 65536,
          timeCost: 3,
          parallelism: 1,
        },
        epoch: 1,
        wrapRevision: 0,
      });
    });
    await act(async () => {
      tree = renderer.create(
        <SafeAreaProvider initialMetrics={safeAreaMetrics}>
          <NavigationContainer>
            <RootNavigator authState={authenticatedState} />
          </NavigationContainer>
        </SafeAreaProvider>,
      );
    });
    text = collectText(tree!.toJSON());
    expect(text).toContain("동기화 잠금 해제");
    expect(text).not.toContain("Sessions");
    await act(async () => {
      tree!.unmount();
    });

    // descriptor를 안전하게 해석하지 못하면 메인 탭이나 암호 입력 대신 오류 게이트다.
    await act(async () => {
      resetStore(authenticatedState, {
        status: "error",
        errorMessage: "지원하지 않는 볼트 형식입니다.",
      });
    });
    await act(async () => {
      tree = renderer.create(
        <SafeAreaProvider initialMetrics={safeAreaMetrics}>
          <NavigationContainer>
            <RootNavigator authState={authenticatedState} />
          </NavigationContainer>
        </SafeAreaProvider>,
      );
    });
    text = collectText(tree!.toJSON());
    expect(text).toContain("동기화 볼트 오류");
    expect(text).toContain("지원하지 않는 볼트 형식입니다.");
    expect(text).not.toContain("Sessions");
    await act(async () => {
      tree!.unmount();
    });
  });

  it("prompts legacy users to migrate and honors the defer button", async () => {
    const authenticatedState: AuthState = {
      status: "authenticated",
      session: {
        user: { id: "user-1", email: "legacy@example.com" },
        tokens: {
          accessToken: "access-token",
          refreshToken: "refresh-token",
          expiresInSeconds: 900,
        },
        vaultBootstrap: { version: 1, keyBase64: "a2V5" },
        offlineLease: {
          token: "offline-token",
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          verificationPublicKeyPem: "public-key",
        },
        syncServerTime: new Date().toISOString(),
      },
      offline: null,
      errorMessage: null,
    };

    await act(async () => {
      resetStore(authenticatedState, {
        status: "legacy",
        epoch: 0,
        migrationRequired: false,
      });
      useMobileAppStore.setState({
        syncStatus: {
          ...createDefaultSyncStatus(),
          vaultE2eeServerSupport: "supported",
        },
        vaultMigrationDeferred: false,
      });
    });

    const safeAreaMetrics = {
      frame: { x: 0, y: 0, width: 390, height: 844 },
      insets: { top: 0, left: 0, right: 0, bottom: 0 },
    };
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <SafeAreaProvider initialMetrics={safeAreaMetrics}>
          <NavigationContainer>
            <RootNavigator authState={authenticatedState} />
          </NavigationContainer>
        </SafeAreaProvider>,
      );
    });

    let text = collectText(tree!.toJSON());
    expect(text).toContain("종단간 암호화 켜기");
    expect(text).not.toContain("Sessions");

    // "나중에" → 이번 실행 동안 프롬프트가 사라지고 메인 탭이 뜬다.
    const deferButton = tree!.root.findAll(
      (node) =>
        node.props.accessibilityLabel === "나중에" &&
        typeof node.props.onPress === "function",
    )[0];
    await act(async () => {
      deferButton.props.onPress();
    });

    text = collectText(tree!.toJSON());
    expect(text).not.toContain("종단간 암호화 켜기");
    expect(text).toContain("Sessions");

    await act(async () => {
      tree!.unmount();
    });
  });

  it("keeps mandatory legacy migration gated without a defer action", async () => {
    const authenticatedState: AuthState = {
      status: "authenticated",
      session: {
        user: { id: "user-1", email: "legacy@example.com" },
        tokens: {
          accessToken: "access-token",
          refreshToken: "refresh-token",
          expiresInSeconds: 900,
        },
        vaultBootstrap: {
          version: 1,
          keyBase64: "a2V5",
          epoch: 3,
          e2eeRequired: true,
        },
        offlineLease: {
          token: "offline-token",
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          verificationPublicKeyPem: "public-key",
        },
        syncServerTime: new Date().toISOString(),
      },
      offline: null,
      errorMessage: null,
    };
    await act(async () => {
      resetStore(authenticatedState, {
        status: "legacy",
        epoch: 3,
        migrationRequired: true,
      });
      useMobileAppStore.setState({
        syncStatus: {
          ...createDefaultSyncStatus(),
          vaultE2eeServerSupport: "unknown",
        },
        vaultMigrationDeferred: true,
      });
    });

    const safeAreaMetrics = {
      frame: { x: 0, y: 0, width: 390, height: 844 },
      insets: { top: 0, left: 0, right: 0, bottom: 0 },
    };
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <SafeAreaProvider initialMetrics={safeAreaMetrics}>
          <NavigationContainer>
            <RootNavigator authState={authenticatedState} />
          </NavigationContainer>
        </SafeAreaProvider>,
      );
    });

    const text = collectText(tree!.toJSON());
    expect(text).toContain("종단간 암호화 켜기");
    expect(text).not.toContain("나중에");
    expect(text).not.toContain("Sessions");

    await act(async () => {
      tree!.unmount();
    });
  });
});
