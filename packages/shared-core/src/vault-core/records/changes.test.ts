import { describe, expect, it } from "vitest";
import type { HostDraft } from "../../models";
import type { JsonObject } from "../json-merge";
import { RECORD_SAMPLES } from "../record-samples.test-support";
import type { Vault } from "../vault";
import type { AwsProfileInput } from "./aws-profiles";
import { personalScope, teamScope } from "./scope.test-support";

const sample = (name: string) => JSON.parse(JSON.stringify(RECORD_SAMPLES.find((each) => each.name === name)!.record)) as JsonObject;

/** 올라갈 것 전부 — 기록마다 서버 것과 달라진 칸. 지운 것은 null. */
function changes(vault: Vault): Record<string, JsonObject | null> {
  const others = vault.pending().filter(({ kind }) => kind !== "changes");
  return Object.fromEntries(others.map(({ kind, id, edit: { after } }) => [id, after && changedFields(vault.record(kind, id)?.base ?? {}, after)]));
}

function changedFields(before: JsonObject, after: JsonObject): JsonObject {
  const isNew = ([name, value]: [string, unknown]) => !["createdAt", "updatedAt"].includes(name) && JSON.stringify(value) !== JSON.stringify(before[name]);
  return Object.fromEntries(Object.entries(after).filter(isNew));
}

/** 서로 이어진 기록들과, 이름만 비슷하고 이어지지 않은 기록들(남). */
const RECORDS = {
  hosts: [
    { ...sample("SSH 호스트"), id: "ssh", groupName: "가/나", tailnetId: " tailnet-1 ", startupCommand: { type: "snippet", snippetId: "snippet-1" }, jumpHostId: "host-2", jumpHostIds: ["host-2", "vnc"] },
    { ...sample("EC2 호스트"), id: "ec2", groupName: "가", startupCommand: { type: "command", command: "snippet-1" } },
    { ...sample("RDP 호스트"), id: "rdp", groupName: "가나", tailnetId: "tailnet-2" },
    { ...sample("VNC 호스트"), id: "vnc", groupName: null, secretRef: "secret:1" },
    { ...sample("ECS 호스트"), id: "ecs", groupName: "라", awsProfileId: "profile-2", awsProfileName: "dev" },
    { ...sample("시리얼 호스트"), id: "serial", groupName: "가/나" },
    { id: "ssh2", kind: "ssh", label: "둘", hostname: "h", port: 22, username: "u", authType: "password", startupCommand: { type: "snippet", snippetId: "snippet-2" }, tags: [] },
    { id: "rdp2", kind: "rdp", label: "둘", hostname: "h", tags: [] },
  ],
  groups: [
    { id: "g1", name: "가", path: "가", parentPath: null },
    { id: "g2", name: "나", path: "가/나", parentPath: "가", notes: { text: "메모", agentEdit: true } },
    { id: "g3", name: "가나", path: "가나", parentPath: null },
  ],
  workspaces: [
    { ...sample("워크스페이스"), id: "w1", groupName: "가/나" },
    { ...sample("워크스페이스"), id: "w2", groupName: "가나" },
    { ...sample("워크스페이스"), id: "w3", groupName: null },
    { ...sample("워크스페이스"), id: "w4", groupName: "마/바" },
  ],
  snippets: [sample("스니펫"), { ...sample("스니펫"), id: "snippet-2" }],
  portForwards: [sample("SSH 포워딩"), { ...sample("SSH 포워딩"), id: "forward-2" }],
  dnsOverrides: [sample("포워딩에 이은 DNS"), { ...sample("포워딩에 이은 DNS"), id: "dns-3", hostname: "b.local", portForwardRuleId: "forward-2" }, sample("고정 DNS")],
  secrets: [sample("자격 증명"), { ...sample("자격 증명"), secretRef: "secret:2" }, { ...sample("자격 증명"), secretRef: "secret:3" }],
  awsProfiles: [sample("AWS 키 프로필"), { ...sample("AWS SSO 프로필"), id: "profile-2", name: "dev" }],
  tailnets: [sample("Tailscale 네트워크"), { ...sample("Tailscale 네트워크"), id: "tailnet-2" }],
  knownHosts: [sample("known host"), { ...sample("known host"), id: "known-2", port: 2222 }],
  mcpHostRules: [sample("MCP 권한")],
};
type Scope = ReturnType<typeof personalScope>;
const SSH2 = { kind: "ssh", label: "둘", hostname: "h", port: 22, username: "u", authType: "password", tags: [] } as const satisfies HostDraft;
const KEY = { hostId: "h", hostLabel: "h", host: "a", port: 22, algorithm: "ed25519", publicKeyBase64: "하나", fingerprintSha256: "f" };
const FORWARD = { transport: "ssh", label: "DB", hostId: "host-1", mode: "local", bindAddress: "127.0.0.1", bindPort: 15432 };
const noKeyFiles = { privateKeyPath: null, certificatePath: null };

describe("한 일마다 그것과 이어진 칸만 바뀐다", () => {
  it.each<[name: string, act: (scope: Scope) => unknown, changed: Record<string, object | null>]>([
    ["별표 끄기", ({ hosts }) => hosts.setFavorite("ssh", false), { ssh: { favorite: null } }],
    ["별표 — 이미 켜져 있다", ({ hosts }) => hosts.setFavorite("ssh", true), {}],
    ["테마", ({ hosts }) => hosts.setTerminalTheme("ssh", "night-owl"), { ssh: { terminalThemeId: "night-owl" } }],
    ["알아낸 운영체제", ({ hosts }) => hosts.setDetectedOs("ssh", { id: "alpine" }), { ssh: { detectedOs: { id: "alpine", like: null, prettyName: null } } }],
    ["로그인 이름", ({ hosts }) => hosts.setLoginUsername("ssh", " root "), { ssh: { username: "root" } }],
    ["로그인 이름 — SSH 가 아니다", ({ hosts }) => hosts.setLoginUsername("ec2", "root"), {}],
    ["메모", ({ hosts }) => hosts.updateNotes("ssh", (notes) => ({ ...notes!, text: "고침" })), { ssh: { notes: { text: "고침", agentEdit: true } } }],
    ["메모 — 그대로 돌려준다", ({ hosts }) => hosts.updateNotes("ssh", (notes) => notes), {}],
    ["RDP 인증서", ({ hosts }) => hosts.setRdpCertificateFingerprint("rdp", "새 지문"), { rdp: { certificateFingerprint: "새 지문" } }],
    ["RDP 인증서 — RDP 가 아니다", ({ hosts }) => hosts.setRdpCertificateFingerprint("vnc", "새 지문"), {}],
    ["프로필 id 채우기 — SSM 을 지나지 않는다", ({ hosts }) => hosts.fillRdpAwsSsmProfileId("rdp2", "p"), {}],
    ["프로필 id 채우기 — RDP 가 아니다", ({ hosts }) => hosts.fillRdpAwsSsmProfileId("ec2", "p"), {}],
    ["자격 증명 고르기 — SSH", ({ hosts }) => hosts.setSecretRef("ssh", "secret:9"), { ssh: { secretRef: "secret:9", ...noKeyFiles } }],
    ["자격 증명 고르기 — RDP", ({ hosts }) => hosts.setSecretRef("rdp", "secret:9"), { rdp: { secretRef: "secret:9" } }],
    ["자격 증명 고르기 — VNC", ({ hosts }) => hosts.setSecretRef("vnc", "secret:9"), { vnc: { secretRef: "secret:9" } }],
    ["자격 증명 고르기 — 자격 증명을 쓰지 않는 종류", ({ hosts }) => hosts.setSecretRef("ec2", "secret:9"), {}],
    ["SSH 키", ({ hosts }) => hosts.setSshKey("ssh", "certificate", "secret:9"), { ssh: { authType: "certificate", secretRef: "secret:9", ...noKeyFiles } }],
    ["SSH 키 — SSH 가 아니다", ({ hosts }) => hosts.setSshKey("vnc", "certificate", "secret:9"), {}],
    ["점프 호스트를 하나만 아는 입력", ({ hosts }) => hosts.update("ssh2", { ...SSH2, jumpHostId: "vnc" }), { ssh2: { jumpHostId: "vnc", jumpHostIds: ["vnc"] } }],
    ["점프 호스트를 여럿 아는 입력", ({ hosts }) => hosts.update("ssh", { ...SSH2, jumpHostIds: ["vnc"] }), {
      ssh: { label: "둘", hostname: "h", username: "u", authType: "password", jumpHostId: "vnc", jumpHostIds: ["vnc"], tags: [] },
    }],
    ["값이 없는 칸은 모르는 칸이다", ({ hosts }) => hosts.update("ssh2", { ...SSH2, startupCommand: undefined, env: undefined }), {}],
    ["폼을 열 때 있던 칸이 없어졌으면 비운 것이다", ({ hosts }) => hosts.update("ssh2", SSH2, undefined, { ...SSH2, startupCommand: { type: "snippet", snippetId: "snippet-2" } }), {
      ssh2: { startupCommand: null },
    }],
    ["포워딩 — 주지 않은 칸은 모르는 칸이다", ({ portForwards }) => portForwards.update("forward-1", { ...FORWARD, label: "새 이름" } as never), { "forward-1": { label: "새 이름" } }],
    ["호스트 지우기", ({ hosts }) => hosts.removeMany(["vnc"]), { vnc: null, ssh: { jumpHostIds: ["host-2"] } }],

    ["그룹 이름 바꾸기", ({ groups }) => groups.rename("가", "다"), {
      ...{ g1: { name: "다", path: "다" }, g2: { path: "다/나", parentPath: "다" }, ec2: { groupName: "다" }, ssh: { groupName: "다/나" } },
      ...{ serial: { groupName: "다/나" }, w1: { groupName: "다/나" } },
    }],
    ["그룹 옮기기", ({ groups }) => groups.move("가/나", null), {
      ...{ g2: { path: "나", parentPath: null }, ssh: { groupName: "나" }, serial: { groupName: "나" }, w1: { groupName: "나" } },
    }],
    ["그룹을 안의 것까지 지우기", ({ groups }) => groups.removeAt("가", "delete-subtree"), { g1: null, g2: null, ssh: null, ec2: null, serial: null, w1: null }],
    ["그룹만 지우기", ({ groups }) => groups.removeAt("가", "reparent-descendants"), {
      ...{ g1: null, g2: { path: "나", parentPath: null }, ec2: { groupName: null }, ssh: { groupName: "나" }, serial: { groupName: "나" }, w1: { groupName: "나" } },
    }],
    ["워크스페이스만 든 그룹 지우기", ({ groups }) => groups.removeAt("마", "delete-subtree"), { w4: null }],
    ["있는 그룹의 메모", ({ groups }) => groups.updateNotes("가/나", (notes) => ({ ...notes!, text: "고침" })), { g2: { notes: { text: "고침", agentEdit: true } } }],
    ["메모가 없던 그룹의 메모", ({ groups }) => groups.updateNotes("가", (notes) => (notes === null ? { text: "새 메모" } : null)), { g1: { notes: { text: "새 메모" } } }],
    ["그룹 순서", ({ groups }) => groups.setSortRanks([{ id: "g3", sortRank: 0 }]), { g3: { sortRank: 0 } }],

    ["스니펫 지우기", ({ snippets }) => snippets.remove("snippet-1"), { "snippet-1": null, ssh: { startupCommand: null } }],
    ["포워딩 지우기", ({ portForwards }) => portForwards.remove("forward-1"), { "forward-1": null, "dns-1": null }],
    ["DNS 지우기", ({ dnsOverrides }) => dnsOverrides.remove("dns-2"), { "dns-2": null }],
    ["자격 증명 지우기", ({ credentials }) => credentials.remove("secret:1"), { "secret:1": null, ssh: { secretRef: null, ...noKeyFiles }, vnc: { secretRef: null } }],
    ["프로필 이름 바꾸기", ({ awsProfiles }) => awsProfiles.save({ ...awsProfiles.getById("profile-1")!, name: " 새 이름 " }), {
      ...{ "profile-1": { name: "새 이름" }, ec2: { awsProfileName: "새 이름" } },
    }],
    ["프로필 지우기", ({ awsProfiles }) => awsProfiles.remove("profile-1"), { "profile-1": null, ec2: { awsProfileId: null, awsProfileName: "" } }],
    ["프로필 — 그대로 저장", ({ awsProfiles }) => awsProfiles.list().forEach((profile) => awsProfiles.save(profile)), {}],
    ["tailnet 지우기", ({ tailnets }) => tailnets.remove("tailnet-1"), { "tailnet-1": null, ssh: { tailnetId: null }, vnc: { tailnetId: null } }],
    ["tailnet 설정 비우기", ({ tailnets }) => tailnets.save({ id: "tailnet-2", label: "새 이름", createdAt: "", updatedAt: "" }), {
      "tailnet-2": { label: "새 이름", controlUrl: null, tailnetName: null, loginName: null },
    }],
    ["호스트 키 지우기", ({ knownHosts }) => knownHosts.remove("known-1"), { "known-1": null }],
    ["워크스페이스 이름", ({ workspaces }) => workspaces.rename("w1", " 새 이름 "), { w1: { name: "새 이름" } }],
    ["워크스페이스 별표", ({ workspaces }) => workspaces.setFavorite("w1", false), { w1: { favorite: false } }],
    ["워크스페이스 옮기기", ({ workspaces }) => workspaces.moveToGroup("w1", "/새/그룹/"), { w1: { groupName: "새/그룹" } }],
    ["에이전트 권한 바꾸기", ({ settings }) => settings.setMcpHostRule("host", "host-1", "block"), { "host:host-1": { access: "block" } }],
    ["에이전트 권한 거두기", ({ settings }) => settings.setMcpHostRule("host", "host-1", null), { "host:host-1": null }],
  ])("%s", (_name, act, changed) => {
    const scope = personalScope(RECORDS);
    act(scope);
    expect(changes(scope.vault)).toEqual(changed);
  });

  it("없는 그룹은 고칠 수 없다", () => {
    const { groups, vault } = personalScope(RECORDS);
    expect(() => groups.rename("없음", "가")).toThrow("not found");
    expect(() => groups.removeAt("없음", "delete-subtree")).toThrow("not found");
    expect([groups.getByPath("없음"), groups.getByPath("가/나")?.id]).toEqual([null, "g2"]);
    expect(changes(vault)).toEqual({});
  });
});

describe("새로 만든 것", () => {
  it("만든 때와 고친 때가 있다", () => {
    const { hosts, groups, snippets, portForwards, dnsOverrides, workspaces, knownHosts, vault } = personalScope();
    hosts.create("h", SSH2);
    groups.create("g", "가");
    snippets.create({ label: "가", command: "ls" });
    portForwards.create({ ...FORWARD, targetHost: "db", targetPort: 1 } as never);
    dnsOverrides.create({ type: "static", hostname: "a.b", address: "10.0.0.1" });
    workspaces.create({ name: "가", root: sample("워크스페이스").root } as never);
    knownHosts.trust(KEY);
    const made = vault.pending().filter(({ kind }) => kind !== "changes");
    expect(made).toHaveLength(7);
    made.forEach(({ kind, edit: { after } }) => expect([kind, Date.parse(String(after!.createdAt)) > 0, Date.parse(String(after!.updatedAt)) > 0]).toEqual([kind, true, true]));
  });

  it("자격 증명·AWS 프로필·tailnet — 준 것만 적는다", () => {
    const { credentials, awsProfiles, tailnets, vault } = personalScope();
    credentials.save({ secretRef: "secret:1", label: "가", password: "비밀" });
    expect(vault.get("secrets", "secret:1")).toEqual({ secretRef: "secret:1", label: "가", password: "비밀", updatedAt: expect.any(String) });
    awsProfiles.save({ id: "p", name: " prod ", kind: "role", sourceProfileId: "q", roleArn: "arn" } as AwsProfileInput);
    expect(vault.get("awsProfiles", "p")).toMatchObject({ id: "p", name: "prod", kind: "role", region: null, sourceProfileId: "q", roleArn: "arn" });
    expect([awsProfiles.getByName("prod")?.id, awsProfiles.getByName("없음")]).toEqual(["p", null]);
    expect(awsProfiles.listMetadata()).toEqual([{ id: "p", name: "prod", kind: "role", updatedAt: expect.any(String) }]);
    const at = "2026-01-01T00:00:00.000Z";
    const saved = tailnets.save({ id: "t", label: "회사", controlUrl: "https://c", tailnetName: "n", loginName: "나", createdAt: at, updatedAt: "" });
    expect(saved).toMatchObject({ id: "t", controlUrl: "https://c", tailnetName: "n", loginName: "나", createdAt: at, hasAuthKey: false, ephemeral: false });
    tailnets.save({ id: "u", label: "집", updatedAt: "" } as never, "열쇠");
    expect(vault.get("tailnets", "u")).toEqual({ id: "u", label: "집", ephemeral: false, authKey: "열쇠", hasAuthKey: true, createdAt: expect.any(String), updatedAt: expect.any(String) });
  });

  it("워크스페이스 — 별표는 켰을 때만 켜지고, 그룹의 경로를 다듬는다", () => {
    const { workspaces, vault } = personalScope();
    const { root } = sample("워크스페이스") as never;
    const { id } = workspaces.create({ name: " 배포 ", groupName: "/가/", root });
    expect(vault.get("workspaces", id)).toMatchObject({ version: 1, id, name: "배포", groupName: "가", favorite: false });
    expect(workspaces.create({ name: "둘", favorite: true, root })).toMatchObject({ favorite: true });
    expect(() => workspaces.touchOpened("없음")).toThrow("not found");
  });

  it("DNS — 이름과 주소를 다듬어 적는다. 고칠 때 저 자신과는 겹치지 않는다", () => {
    const { dnsOverrides, vault } = personalScope(RECORDS);
    const { id } = dnsOverrides.create({ type: "linked", hostname: " New.Local ", portForwardRuleId: "forward-1" });
    expect(vault.get("dnsOverrides", id)).toEqual({ id, type: "linked", hostname: "new.local", portForwardRuleId: "forward-1", createdAt: expect.any(String), updatedAt: expect.any(String) });
    dnsOverrides.update("dns-2", { type: "static", hostname: "WEB.local", address: " 10.0.0.2 " });
    dnsOverrides.update("dns-1", { type: "static", hostname: "db.local", address: "10.0.0.3" });
    expect(changes(vault)).toMatchObject({ "dns-2": { address: "10.0.0.2" }, "dns-1": { type: "static", portForwardRuleId: null, address: "10.0.0.3" } });
    expect(() => dnsOverrides.create({ type: "새것", hostname: "x.local" } as never)).toThrow("type is invalid");
    for (const hostname of ["a..b", "a.-b", `${"a".repeat(64)}.b`, ""]) {
      expect(() => dnsOverrides.create({ type: "static", hostname, address: "10.0.0.1" })).toThrow("hostname is invalid");
    }
  });
});

describe("읽는 것", () => {
  it("자격 증명을 몇 대가 쓰는지는 그것을 쓰는 호스트만 센다", () => {
    const { credentials } = personalScope(RECORDS);
    expect(credentials.listMetadata().map(({ secretRef, linkedHostCount }) => [secretRef, linkedHostCount])).toEqual([["secret:1", 2], ["secret:2", 1], ["secret:3", 0]]);
    expect(["secret:1", "secret:2", "secret:3"].map((secretRef) => credentials.getMetadata(secretRef)?.linkedHostCount)).toEqual([2, 1, 0]);
  });

  it("지운 프로필을 가리키는 호스트는 적힌 이름으로 보인다", () => {
    const { hosts } = personalScope({ hosts: RECORDS.hosts });
    expect(hosts.getById("ec2")).toMatchObject({ awsProfileName: "prod" });
    const { hosts: renamed } = personalScope({ hosts: RECORDS.hosts, awsProfiles: [{ ...sample("AWS 키 프로필"), name: "지금 이름" }] });
    expect(renamed.getById("ec2")).toEqual({ ...hosts.getById("ec2"), awsProfileName: "지금 이름" });
  });

  it("호스트 키 — 주소와 포트와 tailnet 이 모두 같아야 같은 기계다", () => {
    const { knownHosts } = personalScope();
    const slots = [{}, { host: "b" }, { port: 2222 }, { tailnetId: "t" }, { tailnetId: "u" }, { algorithm: "rsa" }];
    slots.forEach((slot, index) => knownHosts.trust({ ...KEY, ...slot, publicKeyBase64: String(index) }));
    expect(knownHosts.list()).toHaveLength(slots.length);
    expect(slots.map((slot) => knownHosts.find({ ...KEY, ...slot })?.publicKeyBase64)).toEqual(slots.map((_, index) => String(index)));
    expect(slots.map(({ host = "a", port = 22, tailnetId = null }: { host?: string; port?: number; tailnetId?: string | null }) => knownHosts.listByHostPort(host, port, tailnetId).length)).toEqual([2, 1, 1, 1, 1, 2]);
    expect(knownHosts.find({ ...KEY, host: "없음" })).toBeNull();
    knownHosts.touch({ ...KEY, host: "없음" });
  });

  it("호스트 키 — 다시 신뢰하면 이 기기에서 지금 본 것이다", () => {
    const { knownHosts, local } = personalScope({ knownHosts: [{ ...KEY, id: "k", lastSeenAt: "2020-01-01T00:00:00.000Z" }] });
    expect(knownHosts.getById("k")).toMatchObject({ lastSeenAt: "2020-01-01T00:00:00.000Z" });
    expect(Date.parse(knownHosts.trust(KEY).lastSeenAt)).toBeGreaterThan(Date.parse("2026-01-01"));
    expect(Object.keys(local.stored())).toEqual(["knownHostSeenAt:k"]);
  });

  it("에이전트 권한 — 모양이 틀린 것은 없는 것이다", () => {
    const { settings } = personalScope({ mcpHostRules: [sample("MCP 권한"), { id: "host:h", target: "host", targetId: "h", access: "새 권한" }, { id: "깨짐" }] });
    expect(settings.mcpHostRules).toEqual([sample("MCP 권한")]);
  });

  it("기록 설정 — 모양이 틀리면 고른 적이 없는 것이다", () => {
    const history = (record: object) => personalScope({ historySettings: [{ id: "personal-history", updatedAt: "2026-01-01T00:00:00.000Z", ...record }] }).settings.history;
    expect(history({ enabled: false, excludedDeviceIds: ["d", "", 3] })).toEqual({ id: "personal-history", enabled: false, excludedDeviceIds: ["d"], updatedAt: "2026-01-01T00:00:00.000Z" });
    expect(history({ enabled: true })).toMatchObject({ enabled: true, excludedDeviceIds: [] });
    expect(history({ enabled: "켬" })).toBeNull();
  });
});

describe("팀 — 이어진 것만, 팀의 것만", () => {
  it("읽을 수 없는 기록은 얹을 것도 없다", () => {
    const { hosts, workspaces, tailnets, awsProfiles, knownHosts } = teamScope({
      ...{ hosts: [{ id: "h", kind: "새 종류", label: "a" }], workspaces: [{ id: "w" }], tailnets: [{ id: "t" }], awsProfiles: [{ id: "p", name: "a", kind: "새 종류" }], knownHosts: [{ id: "k" }] },
    });
    expect([hosts, workspaces, tailnets, awsProfiles, knownHosts].map((list) => list.list())).toEqual([[], [], [], [], []]);
  });

  it("팀 기록에 적힌 남의 agent forwarding 은 어느 종류에서도 보지 않는다", () => {
    const { hosts } = teamScope({ hosts: ["SSH 호스트", "EC2 호스트"].map((name) => ({ ...sample(name), id: name })) });
    expect(hosts.list().map((host) => ("agentForwarding" in host ? host.agentForwarding : "없음"))).toEqual([null, null]);
  });

  it("EC2 의 agent forwarding 도 내 것이고, 나머지 종류에는 그 칸이 없다", () => {
    const { hosts, mine } = teamScope({ hosts: ["SSH 호스트", "EC2 호스트", "RDP 호스트"].map((name) => ({ ...sample(name), id: name })) });
    ["SSH 호스트", "EC2 호스트", "RDP 호스트"].forEach((id) => mine.setHostValues(id, { agentForwarding: true }));
    expect(["SSH 호스트", "EC2 호스트"].map((id) => hosts.getById(id))).toMatchObject([{ agentForwarding: true }, { agentForwarding: true }]);
    expect(hosts.getById("RDP 호스트")).not.toHaveProperty("agentForwarding");
    mine.setHostValues("SSH 호스트", { rdpCertificateFingerprint: "내 지문" });
    expect(hosts.getById("SSH 호스트")).not.toHaveProperty("certificateFingerprint");
    hosts.update("RDP 호스트", { kind: "rdp", label: "a", hostname: "h", port: 1, agentForwarding: false } as never);
    expect(mine.hostValues("RDP 호스트").agentForwarding).toBeNull();
  });

  it("고치는 일은 모두 고친 뒤의 호스트를 돌려준다", () => {
    const { hosts, mine, mineVault } = teamScope();
    expect(hosts.create("h", { ...SSH2, terminalThemeId: "night-owl" })).toMatchObject({ label: "둘", terminalThemeId: "night-owl", favorite: null });
    expect(hosts.update("h", { ...SSH2, label: "셋" })).toMatchObject({ label: "셋" });
    expect(hosts.setTerminalTheme("h", null)).toMatchObject({ label: "셋", terminalThemeId: null });
    expect(hosts.setFavorite("h", true)).toMatchObject({ label: "셋", favorite: true });
    expect(mineVault.get("hostPrefs", "h")).toEqual({ id: "h", favorite: true, agentForwarding: null, rdpCertificateFingerprint: null, knownHosts: [], updatedAt: expect.any(String) });
    expect(hosts.setFavorite("h", false)).toMatchObject({ favorite: null });
    expect(mine.hostValues("h").favorite).toBeNull();
    expect(hosts.setLoginUsername("h", "나")).toMatchObject({ label: "셋" });
    hosts.setLoginUsername("h", " ");
    expect(mine.credentials("h")).toBeNull();
  });

  it("폼을 열 때의 내 값이 팀 기록에 적히거나, 팀 기록의 남의 값을 지우지 않는다", () => {
    const theirs = { terminalThemeId: "light-owl", agentForwarding: true };
    const { hosts, vault } = teamScope({ hosts: [{ id: "h", ...SSH2, ...theirs }] });
    const opened = { ...SSH2, terminalThemeId: "night-owl", agentForwarding: true } as const;
    hosts.update("h", { ...opened, label: "고침", terminalThemeId: null, agentForwarding: false }, undefined, opened);
    expect(changes(vault)).toEqual({ h: { label: "고침" } });
  });

  it("팀 호스트에 적힌 사용자 이름이 있으면 그것을 보인다. 내 것도 없으면 비어 있다", () => {
    const { hosts, mine } = teamScope({ hosts: [{ ...sample("SSH 호스트"), id: "h" }, { ...sample("SSH 호스트"), id: "빈 것", username: " " }] });
    mine.setCredentials("h", { username: "나" });
    expect([hosts.getById("h"), hosts.getById("빈 것")]).toMatchObject([{ username: "ubuntu" }, { username: "" }]);
  });

  it("폼에 없던 내 값은 건드리지 않는다", () => {
    const { hosts, local, mine } = teamScope();
    const draft = { kind: "ssh", label: "a", hostname: "h", port: 22, username: "u", authType: "password" } as const;
    hosts.create("h", { ...draft, agentForwarding: true, terminalThemeId: "night-owl" });
    hosts.update("h", { ...draft, label: "b" });
    hosts.update("h", { ...draft, label: "c", agentForwarding: undefined, terminalThemeId: undefined });
    expect([local.get("hostTheme", "h"), mine.hostValues("h").agentForwarding]).toEqual(["night-owl", true]);
  });

  it("고칠 수 있는 팀에서 알아낸 운영체제와 신뢰한 것은 팀에 적는다", () => {
    const { hosts, knownHosts, vault, mineVault } = teamScope({ hosts: [{ ...sample("RDP 호스트"), id: "r" }] });
    hosts.setDetectedOs("r", { id: "windows" });
    hosts.setRdpCertificateFingerprint("r", "새 지문");
    const { id } = knownHosts.trust({ hostId: "r", hostLabel: "r", host: "a", port: 22, algorithm: "rsa", publicKeyBase64: "k", fingerprintSha256: "f" });
    expect(changes(vault)).toMatchObject({ r: { detectedOs: { id: "windows" }, certificateFingerprint: "새 지문" }, [id]: { host: "a" } });
    expect(mineVault.pending()).toEqual([]);
    knownHosts.remove(id);
    expect(knownHosts.list()).toEqual([]);
  });

  it("내가 신뢰한 열쇠를 바꾸면 처음 만난 때와 이름표는 그대로고, 지우면 그것만 없어진다", () => {
    const { knownHosts, mine } = teamScope({}, { writable: false });
    const input = { hostId: "h", hostLabel: "h", host: "a", port: 22, algorithm: "ed25519", publicKeyBase64: "하나", fingerprintSha256: "f" };
    const first = knownHosts.trust(input);
    const other = knownHosts.trust({ ...input, algorithm: "rsa" });
    const second = knownHosts.trust({ ...input, publicKeyBase64: "둘" });
    expect(second).toMatchObject({ id: first.id, createdAt: first.createdAt, publicKeyBase64: "둘" });
    expect(second).not.toHaveProperty("hostLabel");
    knownHosts.trust({ ...input, hostId: "다른 호스트", host: "b" });
    knownHosts.remove(first.id);
    expect(mine.hostValues("h").knownHosts.map(({ id }) => id)).toEqual([other.id]);
    expect(mine.hostValues("다른 호스트").knownHosts).toHaveLength(1);
  });

  it("내 자격 증명을 비우면 기록도 없어진다", () => {
    const { mine, mineVault } = teamScope();
    mine.setCredentials("h", { username: "나" });
    mine.setCredentials("h", {});
    expect([mine.credentials("h"), mineVault.list("hostCredentials")]).toEqual([null, []]);
    expect(mine.workspaceValues("w")).toEqual({ favorite: false, lastOpenedAt: null });
    mine.setWorkspaceValues("w", { favorite: true });
    expect(mineVault.get("workspacePrefs", "w")).toEqual({ id: "w", favorite: true, lastOpenedAt: null, updatedAt: expect.any(String) });
    expect(mine.hostValues("h")).toEqual({ favorite: null, agentForwarding: null, rdpCertificateFingerprint: null, knownHosts: [] });
  });

  it("내 열쇠는 하나만 적어도 이 기기에 남고, 둘 다 비우면 없어진다", () => {
    const { awsProfiles, local, vault } = teamScope();
    const profile = { id: "p", name: "prod", kind: "static", accessKeyId: "", secretAccessKey: "" } as const;
    awsProfiles.save({ ...profile, accessKeyId: "AK" });
    expect(awsProfiles.getById("p")).toMatchObject({ accessKeyId: "AK", secretAccessKey: "" });
    awsProfiles.save({ ...profile, secretAccessKey: "비밀" });
    expect(awsProfiles.getById("p")).toMatchObject({ accessKeyId: "", secretAccessKey: "비밀" });
    awsProfiles.save(profile);
    expect(local.stored()).toEqual({});
    awsProfiles.save({ id: "r", name: "역할", kind: "role", sourceProfileId: "p", roleArn: "arn" } as AwsProfileInput);
    expect(vault.get("awsProfiles", "r")).not.toHaveProperty("accessKeyId");
  });

  it("tailnet — 열쇠와 계정은 있는 것만 싣고, 주지 않은 열쇠는 그대로 둔다", () => {
    const { tailnets } = teamScope();
    const record = { id: "t", label: "회사", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "" };
    tailnets.save(record);
    expect(Object.keys(tailnets.getById("t")!)).not.toEqual(expect.arrayContaining(["authKey"]));
    expect(tailnets.getById("t")).not.toHaveProperty("loginName");
    tailnets.save(record, "열쇠");
    tailnets.save({ ...record, label: "새 이름" });
    expect(tailnets.getById("t")).toMatchObject({ label: "새 이름", authKey: "열쇠", hasAuthKey: true });
  });

  it("워크스페이스 — 내 값을 얹어도 나머지는 그대로다. 없는 것은 열 수 없다", () => {
    const record: JsonObject = { ...sample("워크스페이스"), 새칸: 1 };
    const { workspaces } = teamScope({ workspaces: [record] });
    expect(workspaces.list()).toEqual([{ ...record, favorite: false, lastOpenedAt: null }]);
    expect(workspaces.create({ name: "가", root: record.root } as never)).toMatchObject({ favorite: false });
    expect(() => workspaces.touchOpened("없음")).toThrow("not found");
  });

  it("내 값이나 이 기기의 값 하나만 바뀌어도 목록에 보인다", () => {
    const { hosts, mine, local } = teamScope({ hosts: [{ id: "h", ...SSH2 }] });
    expect(hosts.list()).toMatchObject([{ favorite: null, terminalThemeId: null }]);
    mine.setHostValues("h", { favorite: true });
    expect(hosts.list()).toMatchObject([{ favorite: true, terminalThemeId: null }]);
    local.set("hostTheme", "h", "night-owl");
    expect(hosts.list()).toMatchObject([{ favorite: true, terminalThemeId: "night-owl" }]);
  });

  it("팀에서 찾은 열쇠에는 다른 기계의 것이 섞이지 않는다", () => {
    const { knownHosts } = teamScope({ knownHosts: [{ ...KEY, id: "k1" }, { ...KEY, id: "k2", host: "b" }] });
    expect(knownHosts.listByHostPort("a", 22).map(({ id }) => id)).toEqual(["k1"]);
    expect(knownHosts.find({ ...KEY, host: "없음" })).toBeNull();
  });
});
