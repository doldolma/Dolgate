import React from "react";
import renderer, { act } from "react-test-renderer";
import { ServerKeyPromptModal } from "../src/components/ServerKeyPromptModal";

// 팔레트가 스토어를 타고 들어와서 저장소·키체인까지 딸려 온다. 이 시험은 창 하나만 본다.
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

const question = (host: string) => ({
  hostId: host,
  hostLabel: host,
  status: "untrusted" as const,
  info: {
    host,
    port: 22,
    algorithm: "ssh-ed25519",
    fingerprintSha256: `SHA256:${host}`,
    keyBase64: host,
  },
});

function press(tree: renderer.ReactTestRenderer, text: string): void {
  const button = tree.root.find(
    (node) =>
      typeof node.props.onPress === "function" &&
      node.findAll((child) => child.children.includes(text)).length > 0,
  );
  act(() => button.props.onPress());
}

describe("ServerKeyPromptModal", () => {
  let now = 1_000_000;
  beforeEach(() => {
    now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  // 여러 서버가 함께 물으면 창은 그대로 있고 내용만 바뀐다. 두 번 누른 손가락이 읽지도 않은 키를 믿게 두지 않는다.
  it("ignores a press right after the question changed to the next server", () => {
    const onAccept = jest.fn();
    const onReject = jest.fn();
    const view = (host: string) => (
      <ServerKeyPromptModal
        prompt={question(host)}
        onAccept={onAccept}
        onReject={onReject}
      />
    );
    let tree!: renderer.ReactTestRenderer;
    act(() => {
      tree = renderer.create(view("a"));
    });
    now += 2_000;
    press(tree, "신뢰하고 계속");
    expect(onAccept).toHaveBeenCalledTimes(1);

    act(() => tree.update(view("b")));
    now += 150;
    press(tree, "신뢰하고 계속");
    press(tree, "취소");
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onReject).not.toHaveBeenCalled();

    now += 2_000;
    press(tree, "취소");
    expect(onReject).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });
});
