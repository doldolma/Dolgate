import React from "react";
import renderer, { act } from "react-test-renderer";
import { TextInput } from "react-native";
import { InteractiveAuthPromptModal } from "../src/components/InteractiveAuthPromptModal";
import type { EngineInteractiveChallenge } from "../src/engine/types";

const challenge = {
  challengeId: "c1",
  hasStoredPassword: true,
  prompts: [
    { label: "Password:", masked: true, allowStoredPassword: true },
    { label: "Code:", masked: false, allowStoredPassword: false },
    { label: "PIN:", masked: true, allowStoredPassword: false },
  ],
} as unknown as EngineInteractiveChallenge;

describe("InteractiveAuthPromptModal", () => {
  let tree: renderer.ReactTestRenderer;
  const inputs = () => tree.root.findAllByType(TextInput);

  afterEach(() => act(() => tree.unmount()));

  // 키보드의 완료 키를 눌러도 아무 일이 없어, 키보드를 내리고 버튼을 찾아야 했다.
  it("moves to the next question with the return key, and sends from the last one", () => {
    const onSubmit = jest.fn();
    act(() => {
      tree = renderer.create(
        <InteractiveAuthPromptModal challenge={challenge} onSubmit={onSubmit} onCancel={jest.fn()} />,
      );
    });
    act(() => inputs().forEach((input, index) => input.props.onChangeText(`answer ${index}`)));
    const { focus } = inputs()[1].instance as unknown as { focus: jest.Mock };
    focus.mockClear();

    act(() => inputs()[0].props.onSubmitEditing());
    expect(focus).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();

    act(() => inputs()[2].props.onSubmitEditing());
    expect(onSubmit).toHaveBeenCalledWith({ responses: ["answer 0", "answer 1", "answer 2"] });
  });
});
