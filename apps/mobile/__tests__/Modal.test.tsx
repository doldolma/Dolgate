import React from "react";
import {
  Keyboard,
  Modal as NativeModal,
  Platform,
  StyleSheet,
  Text,
} from "react-native";
import renderer, { act } from "react-test-renderer";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { Modal } from "../src/components/Modal";

// 모바일 tsconfig 는 node 타입을 싣지 않는다. 쓰는 것만 적어 jest 로 받는다.
interface NodeFs {
  readdirSync(dir: string): string[];
  readFileSync(file: string, encoding: "utf8"): string;
}
interface NodePath {
  dirname(file: string): string;
  join(...parts: string[]): string;
}

describe("Modal", () => {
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
            insets: { top: 24, left: 0, right: 0, bottom: 48 },
          }}
        >
          <Modal visible>
            <Text>내용</Text>
          </Modal>
        </SafeAreaProvider>,
      );
    });
  }

  /** 내용의 위와 아래에 비워 둔 높이. */
  function emptied(): [unknown, unknown] {
    const style = StyleSheet.flatten(
      tree!.root.findByType(Text).parent!.props.style,
    );
    return [style?.paddingTop, style?.paddingBottom];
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

  it("keeps its content clear of the system bars and the keyboard on Android 15", () => {
    setPlatform("android", 35);
    render();
    expect(emptied()).toEqual([24, 48]);
    act(() =>
      listeners.get("keyboardDidShow")?.({ endCoordinates: { height: 300 } }),
    );
    expect(emptied()).toEqual([24, 348]);
    act(() => listeners.get("keyboardDidHide")?.());
    expect(emptied()).toEqual([24, 48]);
  });

  it("counts a keyboard that was open before the window came up", () => {
    setPlatform("android", 35);
    jest
      .spyOn(Keyboard, "metrics")
      .mockReturnValue({ screenX: 0, screenY: 566, width: 411, height: 300 });
    render();
    expect(emptied()).toEqual([24, 348]);
  });

  it.each([
    ["android", 34],
    ["ios", "27.1"],
  ])("leaves the window as it is on %s %s", (os, version) => {
    setPlatform(os, version);
    render();
    expect(emptied()).toEqual([undefined, undefined]);
    expect(
      tree!.root.findByType(NativeModal).props.backdropColor,
    ).toBeUndefined();
  });

  // React Native 의 Modal 을 바로 쓰면 그 창만 안드로이드 15 에서 시계와 키보드에 가린다.
  it("is the only pop-up window the app uses", () => {
    const { readdirSync, readFileSync } = jest.requireActual<NodeFs>("fs");
    const { dirname, join } = jest.requireActual<NodePath>("path");
    const src = join(dirname(expect.getState().testPath!), "..", "src");
    const direct = ["components", "screens"].flatMap((folder) =>
      readdirSync(join(src, folder))
        .filter((name) => name.endsWith(".tsx") && name !== "Modal.tsx")
        .filter((name) =>
          /import \{[^}]*\bModal\b[^}]*\} from ["']react-native["']/.test(
            readFileSync(join(src, folder, name), "utf8"),
          ),
        ),
    );
    expect(direct).toEqual([]);
  });
});
