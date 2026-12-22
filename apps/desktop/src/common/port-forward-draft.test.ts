import { describe, expect, it } from "vitest";
import {
  checkPortForwardDraft,
  tidyPortForwardDraft,
  type PortForwardDraft,
} from "@dolssh/shared-core";

// 방식마다 모양이 달라 시험 입력은 넓게 두고 부를 때 맞춘다.
const check = (draft: object) => checkPortForwardDraft(draft as PortForwardDraft);
const tidy = (draft: object) => tidyPortForwardDraft(draft as PortForwardDraft);
const ssh = {
  label: "db",
  hostId: "h",
  transport: "ssh",
  mode: "local",
  bindAddress: "127.0.0.1",
  bindPort: 15432,
  targetHost: " db.internal ",
  targetPort: 5432,
};

// 규칙 편집 창과 MCP 가 같이 쓰는 검사. 화면이 하던 검사 그대로에 포트 상한(65535)을 더했다.
describe("포트포워딩 규칙 입력 검사", () => {
  it("방식마다 화면과 같은 문제를 찾고, 포트는 1~65535 다", () => {
    expect(check(ssh)).toBeNull();
    expect(check({ ...ssh, label: " " })).toBe("nameRequired");
    expect(check({ ...ssh, bindPort: 0 })).toBe("localPortInvalid");
    expect(check({ ...ssh, bindPort: 70000 })).toBe("localPortInvalid");
    expect(check({ ...ssh, targetPort: 70000 })).toBe("targetHostPortInvalid");
    expect(
      check({ ...ssh, mode: "dynamic", targetHost: null, targetPort: null }),
    ).toBeNull();
    const ssm = { ...ssh, transport: "aws-ssm", targetKind: "remote-host", remoteHost: "" };
    expect(check({ ...ssm, bindAddress: "0.0.0.0" })).toBe("ssmLoopbackRequired");
    expect(check(ssm)).toBe("remoteHostRequired");
    const ecs = {
      label: "api",
      hostId: "h",
      transport: "ecs-task",
      bindAddress: "127.0.0.1",
      bindPort: 0,
      serviceName: "api",
      containerName: "",
      targetPort: 8080,
    };
    expect(check(ecs)).toBe("containerRequired");
    expect(check({ ...ecs, containerName: "app" })).toBeNull();
    expect(check({ ...ecs, containerName: "app", targetPort: 99999 })).toBe(
      "targetPortInvalid",
    );
  });

  it("저장 전에 화면이 하던 대로 다듬는다", () => {
    expect(tidy(ssh)).toMatchObject({ targetHost: "db.internal", targetPort: 5432 });
    expect(
      tidy({ ...ssh, mode: "dynamic" }),
    ).toMatchObject({ targetHost: null, targetPort: null });
  });
});
