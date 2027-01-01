import React from "react";
import { Modal, Platform, TextInput } from "react-native";
import renderer, { act } from "react-test-renderer";
import { GroupNamePromptModal } from "../src/components/GroupNamePromptModal";

describe("GroupNamePromptModal", () => {
  const { OS } = Platform;
  let tree: renderer.ReactTestRenderer | null = null;

  function open(os: "ios" | "android"): {
    input: renderer.ReactTestInstance;
    focus: jest.Mock;
  } {
    Object.defineProperty(Platform, "OS", { configurable: true, get: () => os });
    act(() => {
      tree = renderer.create(
        <GroupNamePromptModal
          visible
          title="새 그룹 만들기"
          submitLabel="새 그룹"
          onSubmit={jest.fn()}
          onClose={jest.fn()}
        />,
      );
    });
    const input = tree!.root.findByType(TextInput);
    const { focus } = input.instance as unknown as { focus: jest.Mock };
    focus.mockClear();
    act(() => tree!.root.findByType(Modal).props.onShow());
    return { input, focus };
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    act(() => tree?.unmount());
    jest.useRealTimers();
    Object.defineProperty(Platform, "OS", { configurable: true, get: () => OS });
  });

  it("on Android focuses the name only once the window can take input, so the keyboard comes up", () => {
    const { input, focus } = open("android");
    expect(input.props.autoFocus).toBe(false);
    expect(focus).not.toHaveBeenCalled();
    act(() => jest.runAllTimers());
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("does nothing if the window is closed before that", () => {
    const { focus } = open("android");
    act(() => tree!.unmount());
    act(() => jest.runAllTimers());
    expect(focus).not.toHaveBeenCalled();
  });

  it("leaves it to autoFocus on iOS", () => {
    const { input, focus } = open("ios");
    expect(input.props.autoFocus).toBe(true);
    act(() => jest.runAllTimers());
    expect(focus).not.toHaveBeenCalled();
  });
});
