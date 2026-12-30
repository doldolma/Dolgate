import { describe, expect, it, vi } from "vitest";
import { addTeam, createTestVaults, seed, sshHost } from "../../vaults.test-support";
import { createSnapshotCoordinator } from "./snapshot-coordinator";

describe("snapshot coordinator", () => {
  it("builds bootstrap and synced workspace snapshots — every vault's hosts, my own groups and keys", async () => {
    const vaults = createTestVaults();
    seed(vaults.personal, {
      hosts: [sshHost("host-1", { groupName: "가" })],
      groups: [{ id: "group-1", name: "가", path: "가" }],
      secrets: [{ secretRef: "secret:1", label: "내 것", password: "p" }],
    });
    seed(addTeam(vaults, "team-1"), {
      hosts: [sshHost("team-host")],
      secrets: [{ secretRef: "secret:team", label: "팀 것", password: "p" }],
    });
    const coordinator = createSnapshotCoordinator({
      vaults,
      settings: { get: vi.fn(() => ({ theme: "system" })) } as any,
      listActivityLogs: vi.fn(() => [{ id: "log-1" }]) as any,
      coreManager: { listTabs: vi.fn(() => [{ id: "tab-1" }]) } as any,
      localFiles: {
        getHomeDirectory: vi.fn().mockResolvedValue("/Users/test"),
        list: vi.fn().mockResolvedValue({ path: "/Users/test", entries: [] }),
      } as any,
      dnsPortForwardCoordinator: {
        listPortForwardSnapshot: vi.fn(() => ({ rules: [], runtimes: [] })),
        listResolvedDnsOverrides: vi.fn(() => []),
      } as any,
    });
    const synced = await coordinator.getSyncedWorkspaceSnapshot();
    expect(synced.hosts.map(({ id }) => id)).toEqual(["host-1", "team-host"]);
    expect(synced.groups.map(({ id }) => id)).toEqual(["group-1"]);
    expect(synced.keychainEntries).toEqual([expect.objectContaining({ secretRef: "secret:1", hasPassword: true })]);
    expect(JSON.stringify(synced.keychainEntries)).not.toContain('"password"');
    expect(synced).toMatchObject({ portForwardSnapshot: { rules: [], runtimes: [] }, dnsOverrides: [], knownHosts: [] });
    await expect(coordinator.getInitialBootstrapSnapshot()).resolves.toMatchObject({
      ...synced,
      tabs: [{ id: "tab-1" }],
      activityLogs: [{ id: "log-1" }],
      localHomePath: "/Users/test",
    });
  });
});
