import React from "react";
import { Alert, TextInput } from "react-native";
import renderer, { act } from "react-test-renderer";
import type { MobileSftpSessionRecord } from "@dolssh/shared-core";
import { SftpBrowserView } from "../src/components/SftpBrowserView";
import { getPalette } from "../src/theme";

const AT = "2026-12-25T00:00:00.000Z";
const session: MobileSftpSessionRecord = {
  id: "sftp-1",
  hostId: "host-1",
  title: "Prod",
  status: "connected",
  currentPath: "/home",
  listing: { path: "/home", entries: [] },
  lastEventAt: AT,
};

// 이름이 아니라 경로로 쓰여, 만든 폴더가 말없이 다른 곳에 생겼다.
it("does not take a slash in a new folder's name, and keeps what was typed", () => {
  const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
  const onMkdir = jest.fn(async () => undefined);
  const nothing = async () => undefined;
  let tree!: renderer.ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <SftpBrowserView
        palette={getPalette("light", "light")}
        session={session}
        transfers={[]}
        onNavigate={nothing}
        onRefresh={nothing}
        onUpload={nothing}
        onDownload={nothing}
        onDownloadEntries={nothing}
        onMkdir={onMkdir}
        onRename={nothing}
        onChmod={nothing}
        onDelete={nothing}
        copyBufferCount={0}
        onCopy={() => undefined}
        onPaste={nothing}
        onClearCopy={() => undefined}
        onCancelTransfer={() => undefined}
      />,
    );
  });
  const button = tree.root.findAll(
    (node) =>
      node.props.accessibilityLabel === "새 폴더" && Boolean(node.props.onPress),
  )[0];
  act(() => button.props.onPress());
  const input = () => tree.root.findByType(TextInput);
  act(() => input().props.onChangeText("docs/new"));
  act(() => input().props.onSubmitEditing());

  expect(alert.mock.calls).toEqual([["이름에 /를 쓸 수 없습니다."]]);
  expect(onMkdir).not.toHaveBeenCalled();
  expect(input().props.value).toBe("docs/new");

  act(() => input().props.onChangeText("docs"));
  act(() => input().props.onSubmitEditing());
  expect(onMkdir).toHaveBeenCalledWith("docs");
  act(() => tree.unmount());
});
