import React from "react";
import renderer, { act } from "react-test-renderer";
import type { XtermWebViewHandle } from "@fressh/react-native-xtermjs-webview";

// 페이지(HTML)는 vite 가 문자열로 넣는다. 여기서는 필요 없다.
jest.mock(
  "../../../packages/fressh-react-native-xtermjs-webview/dist-internal/index.html?raw",
  () => ({ __esModule: true, default: "" }),
  { virtual: true },
);
const mockInjected: string[] = [];
jest.mock("react-native-webview", () => {
  const ReactActual = jest.requireActual("react");
  return {
    WebView: ReactActual.forwardRef((props: object, ref: unknown) => {
      ReactActual.useImperativeHandle(ref, () => ({
        injectJavaScript: (script: string) => mockInjected.push(script),
      }));
      return ReactActual.createElement("WebView", props);
    }),
  };
});

// 빌드한 것이 아니라 소스를 본다 — 빌드가 낡았을 때 옛 것을 시험하지 않게.
const { XtermJsWebView } = jest.requireActual<
  typeof import("@fressh/react-native-xtermjs-webview")
>("../../../packages/fressh-react-native-xtermjs-webview/src/index");

/** 페이지로 보낸 쓰기의 번호(답을 바라지 않는 쓰기는 undefined). */
const sentWrites = () =>
  mockInjected
    .map(
      (script) =>
        JSON.parse(script.slice(script.indexOf("{data:") + 6, -10)) as {
          type: string;
          id?: number;
        },
    )
    .filter((message) => message.type === "write")
    .map((message) => message.id);

describe("XtermJsWebView writes", () => {
  let tree: renderer.ReactTestRenderer;
  const handle = React.createRef<XtermWebViewHandle>();
  const page = () => tree.root.findByType("WebView" as never).props;
  const fromPage = (message: object) =>
    act(() => page().onMessage({ nativeEvent: { data: JSON.stringify(message) } }));
  const big = () => new Uint8Array(10_000);

  beforeEach(() => {
    mockInjected.length = 0;
    act(() => {
      tree = renderer.create(<XtermJsWebView ref={handle} />);
    });
  });
  afterEach(() => act(() => tree.unmount()));

  it("tells the writer only after the page parsed that write", () => {
    const written: string[] = [];
    handle.current!.write(big(), () => written.push("first"));
    handle.current!.write(big(), () => written.push("second"));
    handle.current!.write(big());
    expect(sentWrites()).toEqual([1, 2, undefined]);
    expect(written).toEqual([]);

    fromPage({ type: "written", id: 1 });
    expect(written).toEqual(["first"]);
    fromPage({ type: "written", id: 2 });
    expect(written).toEqual(["first", "second"]);
  });

  it("answers small writes that were sent together with one report", () => {
    const written: string[] = [];
    handle.current!.write(new Uint8Array(10), () => written.push("a"));
    handle.current!.write(new Uint8Array(10), () => written.push("b"));
    handle.current!.flush();
    expect(sentWrites()).toEqual([1]);
    fromPage({ type: "written", id: 1 });
    expect(written).toEqual(["a", "b"]);
  });

  // 답할 페이지가 사라졌는데 기다리면 그 세션의 출력이 영영 멈춘다.
  it.each([
    ["starts over", () => fromPage({ type: "initialized" })],
    ["crashes on iOS", () => act(() => page().onContentProcessDidTerminate({}))],
    ["crashes on Android", () => act(() => page().onRenderProcessGone({}))],
    ["goes away", () => act(() => tree.update(<></>))],
  ])("lets writers go when the page %s", (_label, happen) => {
    const written: string[] = [];
    handle.current!.write(big(), () => written.push("sent"));
    handle.current!.write(new Uint8Array(10), () => written.push("waiting"));
    happen();
    expect(written).toEqual(["sent", "waiting"]);
  });
});
