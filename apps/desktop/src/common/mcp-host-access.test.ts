import { describe, expect, it } from "vitest";
import {
  createMcpHostAccess,
  materializeImplicitHostGroups,
  mcpHostRuleId,
  normalizeMcpHostRuleRecord,
  normalizeMcpHostRules,
  type GroupRecord,
  type HostRecord,
  type McpHostAccess,
  type McpHostRuleRecord,
} from "@dolssh/shared-core";

const at = "2026-01-01T00:00:00.000Z";

function host(id: string, groupName: string | null = null): HostRecord {
  return {
    id,
    kind: "ssh",
    label: id,
    hostname: `${id}.example.com`,
    port: 22,
    username: "ubuntu",
    authType: "password",
    privateKeyPath: null,
    secretRef: null,
    groupName,
    tags: [],
    terminalThemeId: null,
    createdAt: at,
    updatedAt: at,
  } as HostRecord;
}

function group(id: string, path: string): GroupRecord {
  const parts = path.split("/");
  return {
    id,
    name: parts[parts.length - 1]!,
    path,
    parentPath: parts.length > 1 ? parts.slice(0, -1).join("/") : null,
    createdAt: at,
    updatedAt: at,
  };
}

function rule(
  target: "host" | "group",
  targetId: string,
  access: McpHostAccess,
  updatedAt = at,
): McpHostRuleRecord {
  return { id: mcpHostRuleId(target, targetId), target, targetId, access, updatedAt };
}

function resolverOf(
  vaults: Record<string, { hosts: HostRecord[]; groups: GroupRecord[] }>,
  rules: McpHostRuleRecord[],
) {
  return createMcpHostAccess({
    rules,
    hostOf: (hostId) => {
      for (const [vaultId, vault] of Object.entries(vaults)) {
        const found = vault.hosts.find((h) => h.id === hostId);
        if (found) return { vaultId, groupName: found.groupName };
      }
      return null;
    },
    groupsOf: (vaultId) =>
      vaults[vaultId]
        ? materializeImplicitHostGroups(vaults[vaultId]!.groups, vaults[vaultId]!.hosts)
        : [],
  });
}

describe("MCP host access", () => {
  const prod = group("g-prod", "prod");
  const web = group("g-web", "prod/web");
  const dev = group("g-dev", "dev");
  const hosts = [
    host("web-1", "prod/web"),
    host("db-1", "prod"),
    host("box", "dev"),
    host("loose"),
  ];

  it("allows everything when nothing is set", () => {
    const access = resolverOf({ personal: { hosts, groups: [prod, web, dev] } }, []);
    for (const h of hosts) expect(access.host(h.id)).toEqual({ access: "allow", from: "default" });
    expect(access.group("personal", "prod/web")).toEqual({ access: "allow", from: "default" });
    expect(access.host("unknown")).toEqual({ access: "allow", from: "default" });
  });

  it("applies a group's rule to its hosts and subgroups, with the nearest group winning", () => {
    const access = resolverOf({ personal: { hosts, groups: [prod, web, dev] } }, [
      rule("group", "g-prod", "block"),
      rule("group", "g-web", "ask"),
    ]);
    expect(access.host("db-1")).toEqual({ access: "block", from: "group", groupId: "g-prod" });
    expect(access.host("web-1")).toEqual({ access: "ask", from: "group", groupId: "g-web" });
    expect(access.group("personal", "prod/web/deep")).toMatchObject({ access: "ask", groupId: "g-web" });
    expect(access.host("box").access).toBe("allow");
    expect(access.host("loose").access).toBe("allow");
  });

  it("lets a host's own rule win over its group, including allow inside a blocked group", () => {
    const access = resolverOf({ personal: { hosts, groups: [prod, web, dev] } }, [
      rule("group", "g-prod", "block"),
      rule("host", "web-1", "allow"),
      rule("host", "box", "ask"),
    ]);
    expect(access.host("web-1")).toEqual({ access: "allow", from: "host" });
    expect(access.host("box")).toEqual({ access: "ask", from: "host" });
    expect(access.host("db-1").access).toBe("block");
  });

  it("keeps the same paths in different vaults apart", () => {
    const team = { hosts: [host("team-db", "prod")], groups: [group("g-team-prod", "prod")] };
    const access = resolverOf({ personal: { hosts, groups: [prod] }, team }, [
      rule("group", "g-team-prod", "block"),
    ]);
    expect(access.host("team-db").access).toBe("block");
    expect(access.host("db-1").access).toBe("allow");
    expect(access.group("team", "prod").access).toBe("block");
    expect(access.group("personal", "prod").access).toBe("allow");
  });

  it("finds groups that exist only as host paths by their deterministic implicit id", () => {
    const only = [host("a", "lab/x")];
    const implicit = materializeImplicitHostGroups([], only).find((g) => g.path === "lab")!;
    const access = resolverOf({ personal: { hosts: only, groups: [] } }, [
      rule("group", implicit.id, "ask"),
    ]);
    expect(access.host("a")).toEqual({ access: "ask", from: "group", groupId: implicit.id });
    expect(access.groupRecord("personal", "lab")?.id).toBe(implicit.id);
  });

  it("normalizes rules: drops malformed ones and keeps the newest per target", () => {
    const good = rule("host", "h1", "block", "2026-02-01T00:00:00.000Z");
    expect(normalizeMcpHostRuleRecord(good)).toEqual(good);
    expect(normalizeMcpHostRuleRecord({ ...good, access: "maybe" })).toBeNull();
    expect(normalizeMcpHostRuleRecord({ ...good, id: "host:other" })).toBeNull();
    expect(normalizeMcpHostRuleRecord({ ...good, target: "vault" })).toBeNull();
    expect(normalizeMcpHostRuleRecord({ ...good, updatedAt: "soon" })).toBeNull();
    expect(normalizeMcpHostRuleRecord(null)).toBeNull();
    const older = rule("host", "h1", "allow", "2026-01-15T00:00:00.000Z");
    expect(normalizeMcpHostRules([older, good, { junk: true }])).toEqual([good]);
    expect(normalizeMcpHostRules([good, older])).toEqual([good]);
    expect(normalizeMcpHostRules("nope")).toEqual([]);
  });
});
