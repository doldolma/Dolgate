import { describe, expect, it } from "vitest";
import { removeHostsFrom, type HostRecord } from "@dolssh/shared-core";

const at = "2026-01-01T00:00:00.000Z";
const now = "2026-12-22T00:00:00.000Z";

function ssh(id: string, extra: Record<string, unknown> = {}): HostRecord {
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
    groupName: null,
    tags: [],
    terminalThemeId: null,
    createdAt: at,
    updatedAt: at,
    ...extra,
  } as HostRecord;
}

// 호스트 삭제와 그룹째 삭제(데스크톱·폰)가 모두 쓰는 규칙.
describe("removeHostsFrom", () => {
  it("drops the hosts and takes them out of the remaining hosts' jump chains, stamping only those", () => {
    const untouched = ssh("web");
    const rdp = { ...ssh("win"), kind: "rdp", port: 3389 } as unknown as HostRecord;
    const hosts = [
      ssh("jump-1"),
      ssh("jump-2"),
      ssh("target", { jumpHostIds: ["jump-1", "jump-2"], jumpHostId: "jump-1" }),
      ssh("legacy", { jumpHostId: "jump-1" }),
      ssh("other", { jumpHostIds: ["jump-2"], jumpHostId: "jump-2" }),
      untouched,
      rdp,
    ];

    const next = removeHostsFrom(hosts, ["jump-1"], now);

    expect(next.map((host) => host.id)).toEqual(["jump-2", "target", "legacy", "other", "web", "win"]);
    // 남은 홉만 남고, 옛 단일 필드는 첫 홉으로 맞춘다. 바뀐 호스트는 지금 시각이 찍혀 동기화로 올라간다.
    expect(next.find((host) => host.id === "target")).toMatchObject({
      jumpHostIds: ["jump-2"],
      jumpHostId: "jump-2",
      updatedAt: now,
    });
    // 옛 단일 필드만 있던 호스트도 직접 연결로 바뀐다.
    expect(next.find((host) => host.id === "legacy")).toMatchObject({
      jumpHostIds: null,
      jumpHostId: null,
      updatedAt: now,
    });
    // 지운 호스트를 쓰지 않던 호스트는 그대로(같은 객체, 같은 시각)다.
    expect(next.find((host) => host.id === "other")?.updatedAt).toBe(at);
    expect(next).toContain(untouched);
    expect(next).toContain(rdp);
  });

  it("takes several hosts out at once and leaves the list alone when nothing points at them", () => {
    const hosts = [ssh("a"), ssh("b"), ssh("c", { jumpHostIds: ["a", "b"], jumpHostId: "a" })];

    expect(removeHostsFrom(hosts, new Set(["a", "b"]), now)).toEqual([
      { ...hosts[2], jumpHostIds: null, jumpHostId: null, updatedAt: now },
    ]);
    expect(removeHostsFrom(hosts, ["gone"], now)).toEqual(hosts);
  });
});
