import { render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTitleBarHeight } from "./useTitleBarHeight";

function Bar() {
  const ref = useRef<HTMLElement | null>(null);
  useTitleBarHeight(ref);
  return <header ref={ref} />;
}

const written = () =>
  document.documentElement.style.getPropertyValue("--title-bar-height");

describe("useTitleBarHeight", () => {
  let measured: (height: number) => void;

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: (entries: unknown[]) => void) {
          measured = (blockSize) =>
            callback([{ borderBoxSize: [{ blockSize, inlineSize: 0 }] }]);
        }
        observe() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("잰 높이를 적고, 바뀌면 고쳐 적고, 타이틀바가 사라지면 지운다", () => {
    const { unmount } = render(<Bar />);

    measured(46.34);
    expect(written()).toBe("46.34px");
    measured(50.1);
    expect(written()).toBe("50.1px");

    unmount();
    expect(written()).toBe("");
  });
});
