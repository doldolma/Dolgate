import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  openedByAgent,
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

describe("에이전트가 켠 앱", () => {
  // 브리지(services/ssh-core/cmd/dolgate-mcp/wake.go)가 붙이는 인자와 같아야 한다.
  it("브리지가 붙인 인자로 안다", () => {
    const flag = /openedByAgent = "(--[a-z-]+)"/.exec(
      readFileSync(
        path.resolve("../../services/ssh-core/cmd/dolgate-mcp/wake.go"),
        "utf8",
      ),
    )?.[1];
    expect(flag).toBeTruthy();
    expect(openedByAgent(["/opt/Dolgate/dolgate", flag!])).toBe(true);
    // 두 번째 실행의 인자에는 Chromium 이 제 것을 끼워 넣는다.
    expect(
      openedByAgent(["dolgate.exe", "--allow-file-access-from-files", flag!]),
    ).toBe(true);
  });

  it("사용자가 켠 것은 아니다", () => {
    expect(openedByAgent(["/opt/Dolgate/dolgate"])).toBe(false);
    expect(openedByAgent(["dolgate.exe", "--new-window"])).toBe(false);
    expect(openedByAgent(["dolgate.exe", "dolgate://auth/callback"])).toBe(false);
  });
});
