import React from "react";
import { Keyboard, Platform, ScrollView, StyleSheet, Text } from "react-native";
import renderer, { act } from "react-test-renderer";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { FormScrollView } from "../src/components/FormScrollView";

// 팔레트가 스토어를 타고 들어와서 저장소·키체인까지 딸려 온다. 이 시험은 바탕 하나만 본다.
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

describe("FormScrollView", () => {
  const { OS, Version } = Platform;
  const listeners = new Map<string, (event?: unknown) => void>();
  let tree: renderer.ReactTestRenderer | null = null;

  function setPlatform(os: string, version: number | string): void {
    Object.defineProperty(Platform, "OS", { configurable: true, get: () => os });
    Object.defineProperty(Platform, "Version", {
      configurable: true,
      get: () => version,
    });
  }

  function render(): void {
    act(() => {
      tree = renderer.create(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 411, height: 914 },
            insets: { top: 32, left: 0, right: 0, bottom: 48 },
          }}
        >
          <FormScrollView contentContainerStyle={null}>
            <Text>입력칸</Text>
          </FormScrollView>
        </SafeAreaProvider>,
      );
    });
  }

  /** 화면 아래에서 비워 둔 높이. */
  function emptied(): number {
    return StyleSheet.flatten(
      tree!.root.findByType(ScrollView).parent!.props.style,
    ).paddingBottom;
  }

  function show(height: number): void {
    act(() => listeners.get("keyboardDidShow")?.({ endCoordinates: { height } }));
  }

  beforeEach(() => {
    listeners.clear();
    jest.spyOn(Keyboard, "addListener").mockImplementation((name, listener) => {
      listeners.set(name, listener as (event?: unknown) => void);
      return {
        remove: () => listeners.delete(name),
      } as unknown as ReturnType<typeof Keyboard.addListener>;
    });
  });

  afterEach(() => {
    act(() => tree?.unmount());
    expect(listeners.size).toBe(0);
    jest.restoreAllMocks();
    setPlatform(OS, Version);
  });

  it("keeps the form above the keyboard where Android no longer shrinks the window", () => {
    setPlatform("android", 35);
    render();
    expect(emptied()).toBe(0);
    show(300);
    // 키보드 밑에 깔린 시스템 버튼 48 까지 비운다.
    expect(emptied()).toBe(348);
    // 비밀번호 칸으로 옮기면 숫자 줄이 붙어, 열린 채로 높아진다.
    show(334);
    expect(emptied()).toBe(382);
    act(() => listeners.get("keyboardDidHide")?.());
    expect(emptied()).toBe(0);
  });

  it("does not lift the form twice on Android 14, which shrinks the window", () => {
    setPlatform("android", 34);
    render();
    show(300);
    expect(emptied()).toBe(0);
  });

  it("leaves it to the scroll view on iOS", () => {
    setPlatform("ios", "27.1");
    render();
    show(300);
    expect(emptied()).toBe(0);
    expect(
      tree!.root.findByType(ScrollView).props.automaticallyAdjustKeyboardInsets,
    ).toBe(true);
  });
});
