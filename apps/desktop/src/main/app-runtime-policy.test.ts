import { describe, expect, it } from "vitest";
import {
  refusedDebugSwitch,
  shouldRequestSingleInstanceLock,
} from "./app-runtime-policy";

describe("app runtime policy", () => {
  it("keeps the single-instance lock for packaged apps", () => {
    expect(
      shouldRequestSingleInstanceLock({
        isPackaged: true,
      }),
    ).toBe(true);
  });

  it("does not request the single-instance lock for dev apps", () => {
    expect(
      shouldRequestSingleInstanceLock({
        isPackaged: false,
      }),
    ).toBe(false);
  });

  it("allows explicit multi-instance runs even when packaged", () => {
    expect(
      shouldRequestSingleInstanceLock({
        isPackaged: true,
        allowMultiInstanceEnv: "1",
      }),
    ).toBe(false);
  });

  it("배포한 앱은 디버깅 스위치를 받으면 그 이름을 알려 시작하지 않게 한다", () => {
    for (const name of [
      "remote-debugging-port",
      "remote-debugging-pipe",
      "inspect",
      "inspect-brk",
      "inspect-port",
    ])
      expect(
        refusedDebugSwitch({
          isPackaged: true,
          smokePackage: false,
          hasSwitch: (s) => s === name,
        }),
      ).toBe(name);
    expect(
      refusedDebugSwitch({
        isPackaged: true,
        smokePackage: false,
        hasSwitch: (s) => s === "remote-debugging-address",
      }),
    ).toBeUndefined();
  });

  it("개발 실행과 Playwright 스모크 패키지는 디버깅 스위치를 받는다", () => {
    const hasSwitch = () => true;
    expect(
      refusedDebugSwitch({ isPackaged: false, smokePackage: false, hasSwitch }),
    ).toBeUndefined();
    expect(
      refusedDebugSwitch({ isPackaged: true, smokePackage: true, hasSwitch }),
    ).toBeUndefined();
  });
});
