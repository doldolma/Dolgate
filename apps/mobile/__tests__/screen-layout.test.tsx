import React from "react";
import { DeviceEventEmitter, NativeModules } from "react-native";
import renderer, { act } from "react-test-renderer";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  useScreenPadding,
  useTopRowLayout,
  type ScreenPadding,
  type TopRowLayout,
} from "../src/lib/screen-layout";
import type { StatusArea } from "../src/lib/status-area";

function readPadding(
  insets: { top: number; right: number; bottom: number; left: number },
  options?: Parameters<typeof useScreenPadding>[0],
): ScreenPadding {
  let padding: ScreenPadding | null = null;
  function Probe(): null {
    padding = useScreenPadding(options);
    return null;
  }
  act(() => {
    renderer.create(
      <SafeAreaProvider
        initialMetrics={{ frame: { x: 0, y: 0, width: 466, height: 678 }, insets }}
      >
        <Probe />
      </SafeAreaProvider>,
    );
  });
  return padding!;
}

describe("useScreenPadding", () => {
  it("clears only the side that carries a safe area", () => {
    // 카메라·시계가 오른쪽에 서고 위쪽은 비어 있는 화면.
    expect(readPadding({ top: 0, right: 84, bottom: 34, left: 0 })).toEqual({
      paddingLeft: 12,
      paddingRight: 96,
      paddingTop: 28,
      paddingBottom: 50,
    });
  });

  it("keeps the usual margins when neither side has a safe area", () => {
    expect(
      readPadding({ top: 62, right: 0, bottom: 34, left: 0 }, { horizontal: 20 }),
    ).toMatchObject({ paddingLeft: 20, paddingRight: 20 });
  });
});

describe("useTopRowLayout", () => {
  const home = { rowHeight: 48, paddingRight: 12, gapBelow: 12 };
  const session = { rowHeight: 42, paddingRight: 0, gapBelow: 4 };
  let nativeArea: StatusArea | null = null;
  let layout: TopRowLayout | null = null;
  let renderCount = 0;

  function Probe(props: { options: Parameters<typeof useTopRowLayout>[0] }): null {
    renderCount += 1;
    layout = useTopRowLayout(props.options);
    return null;
  }

  function moveClock(next: StatusArea | null): void {
    nativeArea = next;
    act(() => {
      DeviceEventEmitter.emit("statusAreaChanged");
    });
  }

  function render(options: Parameters<typeof useTopRowLayout>[0]): void {
    act(() => {
      renderer.create(<Probe options={options} />);
    });
  }

  it("does nothing on Android and older apps, where nobody reports a clock", () => {
    render(home);
    expect(layout).toBeNull();
  });

  it("does nothing when the clock leaves no room beside it", () => {
    NativeModules.StatusAreaModule = {
      current: () => nativeArea,
      addListener: jest.fn(),
      removeListeners: jest.fn(),
    };
    render(home);
    expect(layout).toBeNull();
  });

  it("lines the row up with the clock and stops short of it", () => {
    // 펼친 iPhone Duo — 시계 글자의 가운데는 위에서 48pt.
    moveClock({ width: 144, height: 82 });

    render(home);
    expect(layout).toEqual({
      paddingTop: 24,
      row: { marginRight: 132, paddingBottom: 0 },
    });

    render(session);
    expect(layout).toEqual({
      paddingTop: 27,
      row: { marginRight: 144, paddingBottom: 9 },
    });
  });

  it.each([
    ["the search row", home],
    ["the session tabs", session],
  ])("keeps what is below %s out from under the clock", (_name, options) => {
    moveClock({ width: 200, height: 82 });
    render(options);
    const rowBottom =
      layout!.paddingTop + options.rowHeight + layout!.row.paddingBottom;
    expect(rowBottom + options.gapBelow).toBeGreaterThanOrEqual(82);
  });

  it("follows the clock when the phone is folded, unfolded or turned", () => {
    moveClock({ width: 144, height: 82 });
    render(session);
    expect(layout?.row.marginRight).toBe(144);

    moveClock({ width: 200, height: 82 });
    expect(layout?.row.marginRight).toBe(200);

    moveClock(null);
    expect(layout).toBeNull();
  });

  it("does not redraw when the clock has not moved", () => {
    moveClock({ width: 144, height: 82 });
    render(session);
    const before = renderCount;
    moveClock({ width: 144, height: 82 });
    expect(renderCount).toBe(before);
  });
});
