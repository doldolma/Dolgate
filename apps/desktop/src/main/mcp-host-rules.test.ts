import { describe, expect, it } from "vitest";
import { mcpHostAccessOf } from "./mcp-host-rules";
import { addTeam, seed, sshHost, vaultsWith } from "./vaults.test-support";

const open = () => {
  const vaults = vaultsWith({
    groups: [{ id: "g-prod", name: "prod", path: "prod" }],
    hosts: [sshHost("web", { groupName: "prod/web" }), sshHost("db", { groupName: "prod" }), sshHost("lab", { groupName: "lab" }), sshHost("top")],
  });
  const team = addTeam(vaults, "team-1");
  seed(team, { groups: [{ id: "t-prod", name: "prod", path: "prod" }], hosts: [sshHost("t-web", { groupName: "prod" })] });
  const { settings } = vaults.personal;
  const levels = () => Object.fromEntries(["web", "db", "lab", "top", "t-web"].map((id) => [id, mcpHostAccessOf(vaults).host(id).access]));
  return { vaults, team, settings, levels };
};

describe("에이전트의 호스트 권한", () => {
  it("호스트에 정한 것이 먼저, 없으면 가까운 위 그룹, 그것도 없으면 허용이다", () => {
    const { settings, levels } = open();
    expect(levels()).toEqual({ web: "allow", db: "allow", lab: "allow", top: "allow", "t-web": "allow" });
    settings.setMcpHostRule("group", "g-prod", "block");
    settings.setMcpHostRule("host", "db", "ask");
    // 같은 경로라도 다른 볼트의 그룹은 다른 그룹이다.
    expect(levels()).toEqual({ web: "block", db: "ask", lab: "allow", top: "allow", "t-web": "allow" });
    settings.setMcpHostRule("group", "t-prod", "block");
    settings.setMcpHostRule("host", "db", null);
    expect(levels()).toEqual({ web: "block", db: "block", lab: "allow", top: "allow", "t-web": "block" });
  });

  it("그룹에 정한 것은 이름을 바꿔도 따라가고, 기록 없이 호스트 경로로만 있는 그룹에도 정할 수 있다", () => {
    const { vaults, settings, levels } = open();
    const lab = mcpHostAccessOf(vaults).groupRecord("personal", "lab")!;
    expect(lab.id).toMatch(/^implicit-/);
    settings.setMcpHostRule("group", lab.id, "block");
    expect(levels().lab).toBe("block");
    vaults.personal.groups.materialize("lab");
    vaults.personal.groups.rename("lab", "lab-2");
    expect(levels().lab).toBe("block");
    expect(mcpHostAccessOf(vaults).group("personal", "lab-2/안쪽")).toMatchObject({ access: "block", from: "group" });
  });

  it("이 앱이 모르는 단계는 정하지 않은 것으로 본다", () => {
    const { vaults, levels } = open();
    seed(vaults.personal, { mcpHostRules: [{ id: "host:top", target: "host", targetId: "top", access: "sometimes" }] });
    expect(levels().top).toBe("allow");
  });
});
