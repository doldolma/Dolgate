import { describe, expect, it, vi } from "vitest";
import { hostRecordToDraft } from "../../host-draft";
import type { HostDraft, HostRecord, ManagedAwsProfilePayload, SavedWorkspaceDraft, SshHostRecord } from "../../models";
import type { JsonObject } from "../json-merge";
import { RECORD_SAMPLES } from "../record-samples.test-support";
import { give, personalScope } from "./scope.test-support";

const sample = (name: string) => JSON.parse(JSON.stringify(RECORD_SAMPLES.find((each) => each.name === name)!.record)) as JsonObject;
const without = (record: object, ...names: string[]) => Object.fromEntries(Object.entries(record).filter(([name]) => !names.includes(name)));
const HOST_NAMES = ["SSH 호스트", "EC2 호스트", "ECS 호스트", "Warpgate 호스트", "시리얼 호스트", "RDP 호스트", "VNC 호스트"];
const NEW = { 새칸: { 안: ["그대로"] } };

const ssh = (label: string, more: object = {}): HostDraft =>
  ({ kind: "ssh", label, hostname: "h", port: 22, username: "u", authType: "password", ...more }) as HostDraft;
const localLeaf = { kind: "leaf", target: { kind: "local", label: "L" } } as const;
const workspaceDraft = (name: string, groupName: string | null = null): SavedWorkspaceDraft => ({
  name,
  groupName,
  root: { id: "r", kind: "split", axis: "horizontal", ratio: 0.5, first: { id: "a", ...localLeaf }, second: { id: "b", ...localLeaf } },
});

describe("이 앱이 모르는 칸은 무엇을 고쳐도 남는다", () => {
  it.each(HOST_NAMES)("%s", (name) => {
    const host = sample(name) as unknown as HostRecord;
    const { hosts, groups, vault } = personalScope({ hosts: [{ ...host, ...NEW }], groups: [{ ...sample("그룹"), ...NEW }] });
    const draft = hostRecordToDraft(host);
    const kept = (what: string) => expect([what, vault.get("hosts", host.id)!.새칸, vault.list("groups")[0]?.새칸]).toEqual([what, NEW.새칸, NEW.새칸]);
    hosts.update(host.id, { ...draft, label: "고침" });
    kept("폼 저장");
    hosts.setFavorite(host.id, true);
    hosts.setTerminalTheme(host.id, "night-owl");
    hosts.setDetectedOs(host.id, { id: "alpine" });
    hosts.updateNotes(host.id, () => ({ text: "메모" }));
    hosts.setCredential(host.id, "secret:새것", "privateKey");
    hosts.clearSecretRefs(["secret:새것"]);
    hosts.renameAwsProfile("profile-1", "새 이름");
    hosts.clearAwsProfile("profile-1");
    hosts.clearTailnet("tailnet-1");
    hosts.clearStartupSnippet("snippet-1");
    kept("좁은 저장");
    groups.rename("회사/운영", "새 이름");
    groups.move("회사/새 이름", null);
    groups.updateNotes("새 이름", () => ({ text: "메모" }));
    expect(hosts.getById(host.id)?.groupName).toBe("새 이름");
    kept("그룹 고치기");
    groups.removeAt("새 이름", "reparent-descendants");
    expect(vault.get("hosts", host.id)!.새칸).toEqual(NEW.새칸);
  });

  it("안쪽 칸 — 폼이 모르는 것은 두고, 아는 것을 비우면 비운다", () => {
    const { hosts, vault } = personalScope({
      hosts: [{ ...sample("SSH 호스트"), id: "h", notes: { text: "메모", 새칸: 1 }, startupCommand: { type: "command", command: "ls", 새칸: 1 }, env: [{ key: "A", value: "1", 새칸: 1 }] }],
    });
    const draft = hostRecordToDraft(hosts.getById("h")!) as SshHostRecord;
    hosts.update("h", { ...draft, startupCommand: { type: "snippet", snippetId: "s" }, env: [{ key: "A", value: "2" }, { key: "B", value: "3" }] } as HostDraft);
    expect(vault.get("hosts", "h")).toMatchObject({
      startupCommand: { type: "snippet", snippetId: "s", 새칸: 1 },
      env: [{ key: "A", value: "2", 새칸: 1 }, { key: "B", value: "3" }],
    });
    expect((vault.get("hosts", "h")!.startupCommand as JsonObject).command ?? null).toBeNull();
    hosts.updateNotes("h", (notes) => ({ ...notes!, text: "고침" }));
    expect(vault.get("hosts", "h")!.notes).toMatchObject({ text: "고침", 새칸: 1 });
  });

  it("그 밖의 종류", () => {
    const { portForwards, dnsOverrides, snippets, workspaces, credentials, awsProfiles, tailnets, knownHosts, settings, vault } = personalScope({
      portForwards: ["SSH 포워딩", "SSM 포워딩", "ECS 포워딩", "컨테이너 포워딩"].map((name) => ({ ...sample(name), id: name, ...NEW })),
      dnsOverrides: [{ ...sample("고정 DNS"), id: "dns", ...NEW }],
      snippets: [{ ...sample("스니펫"), id: "s", ...NEW }],
      workspaces: [{ ...sample("워크스페이스"), id: "w", ...NEW }],
      secrets: [{ ...sample("자격 증명"), secretRef: "secret:1", ...NEW }],
      awsProfiles: [{ ...sample("AWS 키 프로필"), id: "p", ...NEW }],
      tailnets: [{ ...sample("Tailscale 네트워크"), id: "t", ...NEW }],
      knownHosts: [{ ...sample("known host"), id: "k", ...NEW }],
      preferences: [{ ...sample("전역 테마"), ...NEW }],
      historySettings: [{ ...sample("기록 설정"), ...NEW }],
      mcpHostRules: [{ ...sample("MCP 권한"), ...NEW }],
    });
    portForwards.list().forEach((rule) => portForwards.update(rule.id, { ...rule, label: "고침" }));
    dnsOverrides.update("dns", { type: "static", hostname: "new.local", address: "10.0.0.9" });
    snippets.update("s", { label: "고침", command: "pwd" });
    workspaces.rename("w", "고침");
    workspaces.moveToGroup("w", "새 그룹");
    credentials.save({ ...credentials.getById("secret:1")!, password: "고침" });
    awsProfiles.save({ ...awsProfiles.getById("p")!, name: "고침" });
    tailnets.save({ ...tailnets.listRecords()[0], label: "고침" }, "tskey-새것");
    const key = knownHosts.getById("k")!;
    knownHosts.trust({ ...key, hostId: "h", hostLabel: "h", publicKeyBase64: "새 열쇠" });
    settings.setTerminalTheme("night-owl");
    settings.setHistory({ enabled: false, excludedDeviceIds: [] });
    const [rule] = settings.mcpHostRules;
    settings.setMcpHostRule(rule.target, rule.targetId, rule.access === "block" ? "ask" : "block");
    const records = [...vault.stored()].filter(({ edit }) => edit);
    expect(records).toHaveLength(14);
    records.forEach(({ kind, edit }) => expect([kind, edit!.after!.새칸]).toEqual([kind, NEW.새칸]));
  });
});

describe("모르는 것은 보이지 않을 뿐 그대로 있다", () => {
  it("모르는 종류의 호스트·포워딩·DNS, 꼭 있어야 하는 칸이 빠진 것", () => {
    const { hosts, portForwards, dnsOverrides, vault } = personalScope({
      hosts: [
        { id: "새것", kind: "telnet", label: "가", hostname: "h" },
        { id: "빠짐", kind: "ssh", label: "나" },
      ],
      portForwards: [
        { id: "새것", transport: "quic", label: "가", hostId: "h", bindAddress: "a", bindPort: 1 },
        { id: "빠짐", transport: "container", label: "가", hostId: "h", bindAddress: "a", bindPort: 1 },
      ],
      dnsOverrides: [
        { id: "새것", type: "wildcard", hostname: "a.b" },
        { id: "빠짐", type: "static", hostname: "a.b", address: "주소 아님" },
      ],
    });
    expect([hosts.list(), portForwards.list(), dnsOverrides.list()]).toEqual([[], [], []]);
    expect(["hosts", "portForwards", "dnsOverrides"].map((kind) => vault.list(kind).length)).toEqual([2, 2, 2]);
    expect(vault.pending()).toEqual([]);
  });

  it("모르는 선택지는 기본값으로 보이고, 다른 칸만 고치면 그대로 남는다", () => {
    const { hosts, vault } = personalScope({
      hosts: [
        { ...sample("SSH 호스트"), id: "ssh", authType: "passkey", terminalThemeId: "새 테마" },
        { ...sample("시리얼 호스트"), id: "serial", parity: "새 패리티" },
        { ...sample("VNC 호스트"), id: "vnc", imageQuality: "새 화질" },
      ],
    });
    expect(hosts.getById("ssh")).toMatchObject({ authType: "password", terminalThemeId: null });
    expect(hosts.getById("serial")).toMatchObject({ parity: "none" });
    expect(hosts.getById("vnc")).toMatchObject({ imageQuality: null });
    for (const { id } of hosts.list()) {
      hosts.update(id, { ...hostRecordToDraft(hosts.getById(id)!), label: "고침" });
    }
    expect(vault.get("hosts", "ssh")).toMatchObject({ label: "고침", authType: "passkey", terminalThemeId: "새 테마" });
    expect(vault.get("hosts", "serial")).toMatchObject({ label: "고침", parity: "새 패리티" });
    expect(vault.get("hosts", "vnc")).toMatchObject({ label: "고침", imageQuality: "새 화질" });
  });

  it("모르는 종류의 호스트도 그룹을 따라 움직인다", () => {
    const { groups, vault } = personalScope({ hosts: [{ id: "h", kind: "telnet", label: "가", groupName: "가/나" }] });
    groups.rename("가", "다");
    expect(vault.get("hosts", "h")).toMatchObject({ kind: "telnet", groupName: "다/나" });
    groups.removeAt("다", "delete-subtree");
    expect(vault.get("hosts", "h")).toBeNull();
  });
});

describe("폼을 열어 둔 사이 다른 기기가 고친 칸은 남는다", () => {
  it.each(HOST_NAMES)("%s", (name) => {
    const host = sample(name) as unknown as HostRecord;
    const { hosts, vault } = personalScope({ hosts: [host] });
    const opened = hostRecordToDraft(hosts.getById(host.id)!);
    give(vault, { hosts: [{ ...host, label: "다른 기기", notes: { text: "다른 기기의 메모" } }] });
    hosts.update(host.id, { ...opened, tags: ["내 태그"] }, undefined, opened);
    expect(hosts.getById(host.id)).toMatchObject({ label: "다른 기기", notes: { text: "다른 기기의 메모" }, tags: ["내 태그"] });
  });

  it("그 밖의 폼", () => {
    const { portForwards, dnsOverrides, snippets, credentials, vault } = personalScope({
      portForwards: [{ ...sample("SSH 포워딩"), id: "f" }],
      dnsOverrides: [{ ...sample("고정 DNS"), id: "d" }],
      snippets: [{ ...sample("스니펫"), id: "s" }],
      secrets: [{ ...sample("자격 증명"), secretRef: "secret:1" }],
    });
    const [rule, dns, snippet, secret] = [portForwards.getById("f")!, dnsOverrides.getById("d")!, snippets.getById("s")!, credentials.getById("secret:1")!];
    give(vault, {
      portForwards: [{ ...rule, label: "다른 기기" }],
      dnsOverrides: [{ ...dns, hostname: "other.local" }],
      snippets: [{ ...snippet, label: "다른 기기" }],
      secrets: [{ ...secret, label: "다른 기기" }],
    });
    portForwards.update("f", { ...rule, bindPort: 9999 }, rule);
    snippets.update("s", { ...snippet, command: "내 것" }, snippet);
    credentials.save({ ...secret, password: "내 것" }, secret);
    if (dns.type === "static") dnsOverrides.update("d", { ...dns, address: "10.9.9.9" }, dns);
    expect(portForwards.getById("f")).toMatchObject({ label: "다른 기기", bindPort: 9999 });
    expect(dnsOverrides.getById("d")).toMatchObject({ hostname: "other.local", address: "10.9.9.9" });
    expect(snippets.getById("s")).toMatchObject({ label: "다른 기기", command: "내 것" });
    expect(credentials.getById("secret:1")).toMatchObject({ label: "다른 기기", password: "내 것" });
  });
});

describe("호스트", () => {
  it("주지 않은 칸은 모르는 칸이다 — 비우지 않는다", () => {
    const { hosts } = personalScope({ hosts: [{ ...sample("SSH 호스트"), id: "h" }] });
    const before = hosts.getById("h") as SshHostRecord;
    hosts.update("h", ssh("새 이름"));
    const after = hosts.getById("h") as SshHostRecord;
    expect(after).toMatchObject({ label: "새 이름", secretRef: before.secretRef, jumpHostIds: before.jumpHostIds, env: before.env, useMosh: before.useMosh });
    hosts.update("h", ssh("새 이름", { jumpHostIds: [], env: null, useMosh: false, secretRef: null }));
    expect(hosts.getById("h")).toMatchObject({ jumpHostIds: null, jumpHostId: null, env: null, useMosh: null, secretRef: null });
  });

  it("같은 것을 저장하면 고친 시각이 그대로다 — 기본값을 채워 보여도 적지 않는다", () => {
    const records = HOST_NAMES.map((name) => sample(name));
    const { hosts, vault } = personalScope({ hosts: records });
    hosts.list().forEach((host) => hosts.update(host.id, hostRecordToDraft(host)));
    expect(vault.pending()).toEqual([]);
  });

  it("접속 방식을 바꾸면 앞 방식의 칸은 비우고 별표·메모는 남긴다", () => {
    const { hosts, vault } = personalScope({ hosts: [{ ...sample("SSH 호스트"), id: "h", favorite: true, notes: { text: "메모" } }] });
    hosts.update("h", { kind: "vnc", label: "화면", hostname: "h", port: 5900 });
    expect(hosts.getById("h")).toMatchObject({ kind: "vnc", label: "화면", favorite: true, notes: { text: "메모" } });
    expect(["authType", "username", "jumpHostIds", "env"].map((name) => vault.get("hosts", "h")![name])).toEqual([null, null, null, null]);
  });

  it("지우면 남은 호스트의 점프 목록에서도 뺀다", () => {
    const { hosts } = personalScope();
    ["a", "b", "c"].forEach((id) => hosts.create(id, ssh(id)));
    hosts.create("d", ssh("d", { jumpHostIds: ["a", "b", "c"] }));
    hosts.removeMany(["a", "b"]);
    expect(hosts.getById("d")).toMatchObject({ jumpHostId: "c", jumpHostIds: ["c"] });
    hosts.remove("c");
    expect(hosts.getById("d")).toMatchObject({ jumpHostId: null, jumpHostIds: null });
  });

  it("프로필 이름은 지금 이름으로 보인다", () => {
    const { hosts, vault } = personalScope({
      hosts: [{ ...sample("EC2 호스트"), id: "h", awsProfileId: "p", awsProfileName: "옛 이름" }],
      awsProfiles: [{ id: "p", name: "지금 이름", kind: "static" }],
    });
    expect(hosts.getById("h")).toMatchObject({ awsProfileName: "지금 이름" });
    expect(vault.pending()).toEqual([]);
  });

  it("지운 자격 증명은 종류를 가리지 않고 뺀다", () => {
    const { hosts } = personalScope({
      hosts: ["SSH 호스트", "RDP 호스트", "VNC 호스트"].map((name) => ({ ...sample(name), id: name, secretRef: "secret:1" })),
    });
    hosts.clearSecretRefs(["secret:1"]);
    expect(hosts.list().map((host) => ("secretRef" in host ? host.secretRef : "없음"))).toEqual([null, null, null]);
  });

  it("없는 호스트를 고치면 — 폼 저장은 던지고, 좁은 저장은 아무 일도 없다", () => {
    const { hosts, vault } = personalScope();
    expect(() => hosts.update("없음", ssh("가"))).toThrow("Host not found");
    expect([hosts.setFavorite("없음", true), hosts.updateNotes("없음", () => null), hosts.setCredential("없음", "s", null)]).toEqual([null, null, null]);
    expect(vault.pending()).toEqual([]);
  });

  it("RDP — 이름으로만 적힌 프로필에 id 를 채우고, 있으면 두고, 지문을 둔다", () => {
    const target = { profileName: "prod", region: "r", instanceId: "i" };
    const { hosts } = personalScope({ hosts: [{ ...sample("RDP 호스트"), id: "r", awsSsm: target }] });
    expect(hosts.fillRdpAwsSsmProfileId("r", "p1")).toMatchObject({ awsSsm: { ...target, profileId: "p1" } });
    expect(hosts.fillRdpAwsSsmProfileId("r", "p2")).toMatchObject({ awsSsm: { profileId: "p1" } });
    expect(hosts.setRdpCertificateFingerprint("r", "지문")).toMatchObject({ certificateFingerprint: "지문" });
    expect(hosts.setRdpCertificateFingerprint("r", null)).toMatchObject({ certificateFingerprint: null });
  });
});

describe("그룹", () => {
  it("같은 경로가 둘이면 하나로 보이고, 고치면 하나가 된다", () => {
    const { groups, vault } = personalScope({ groups: [{ id: "g1", name: "가", path: "가" }, { id: "g2", name: "가", path: "가" }] });
    expect(groups.list()).toHaveLength(1);
    expect(vault.pending()).toEqual([]);
    groups.rename("가", "나");
    expect(groups.list().map(({ path }) => path)).toEqual(["나"]);
    expect(vault.list("groups")).toHaveLength(1);
  });

  it("이름을 바꾸면 안의 호스트와 워크스페이스가 따라간다", () => {
    const { groups, hosts, workspaces, vault } = personalScope();
    groups.create("g1", "가");
    groups.create("g2", "나", "가");
    hosts.create("h", ssh("호스트", { groupName: "가/나" }));
    hosts.create("밖", ssh("밖", { groupName: "가가" }));
    const { id } = workspaces.create(workspaceDraft("워크", "가/나"));
    vault.noteSending([]);
    expect(groups.rename("가", "다")).toBe("다");
    expect(groups.list().map(({ path }) => path)).toEqual(["다", "다/나"]);
    expect(hosts.getById("h")?.groupName).toBe("다/나");
    expect(hosts.getById("밖")?.groupName).toBe("가가");
    expect(workspaces.getById(id)?.groupName).toBe("다/나");
  });

  it("지울 때 안의 것까지 지우거나 한 단계 올린다", () => {
    const make = () => {
      const scope = personalScope();
      scope.groups.create("g1", "가");
      scope.groups.create("g2", "나", "가");
      scope.hosts.create("h", ssh("호스트", { groupName: "가/나" }));
      const { id } = scope.workspaces.create(workspaceDraft("워크", "가/나"));
      return { ...scope, workspaceId: id };
    };
    const all = make();
    expect(all.groups.removeAt("가/나", "delete-subtree")).toEqual({ groupIds: ["g2"], hostIds: ["h"], workspaceIds: [all.workspaceId] });
    expect([all.hosts.list(), all.workspaces.list(), all.groups.list().map(({ path }) => path)]).toEqual([[], [], ["가"]]);
    const up = make();
    expect(up.groups.removeAt("가/나", "reparent-descendants")).toEqual({ groupIds: ["g2"], hostIds: [], workspaceIds: [] });
    expect([up.hosts.getById("h")?.groupName, up.workspaces.getById(up.workspaceId)?.groupName]).toEqual(["가", "가"]);
  });

  it("호스트의 경로로만 있는 그룹은 고칠 때 만들고, 어느 기기에서 만들어도 id 가 같다", () => {
    const host = { ...sample("SSH 호스트"), id: "h", groupName: "가/나" };
    const [one, two] = [personalScope({ hosts: [host] }), personalScope({ hosts: [host] })];
    const made = [one, two].map(({ groups }) => groups.updateNotes("가/나", () => ({ text: "메모" })));
    expect(made[0]).toMatchObject({ path: "가/나", parentPath: "가", notes: { text: "메모" } });
    expect(made[0]!.id).toBe(made[1]!.id);
    expect(one.groups.updateNotes("없는 그룹", () => ({ text: "메모" }))).toBeNull();
    expect(one.groups.materialize("가/나")!.id).toBe(made[0]!.id);
  });

  it("워크스페이스만 든 그룹도 옮길 수 있다", () => {
    const { groups, workspaces } = personalScope();
    const { id } = workspaces.create(workspaceDraft("워크", "가/나"));
    groups.rename("가", "다");
    expect(workspaces.getById(id)?.groupName).toBe("다/나");
  });

  it("직접 정한 순서를 적는다", () => {
    const { groups } = personalScope();
    ["가", "나"].forEach((name, index) => groups.create(`g${index}`, name));
    expect(groups.setSortRanks([{ id: "g1", sortRank: 1 }, { id: "없음", sortRank: 2 }]).map(({ sortRank }) => sortRank ?? null)).toEqual([null, 1]);
  });
});

describe("포트 포워딩과 DNS", () => {
  const ssh: Parameters<ReturnType<typeof personalScope>["portForwards"]["create"]>[0] = {
    transport: "ssh",
    label: " 로컬 ",
    hostId: "h",
    mode: "local",
    bindAddress: "127.0.0.1",
    bindPort: 8080,
    targetHost: "db",
    targetPort: 5432,
  };

  it("방식을 적지 않던 때의 규칙은 SSH 로 보인다", () => {
    const { portForwards } = personalScope({ portForwards: [without({ ...sample("SSH 포워딩"), id: "f" }, "transport")] });
    expect(portForwards.getById("f")).toMatchObject({ transport: "ssh" });
  });

  it("방식을 바꾸면 앞 방식의 칸은 비운다", () => {
    const { portForwards, vault } = personalScope();
    const { id } = portForwards.create(ssh);
    portForwards.update(id, { ...ssh, mode: "dynamic" });
    expect(portForwards.getById(id)).toMatchObject({ mode: "dynamic", targetHost: null, targetPort: null });
    portForwards.update(id, { transport: "aws-ssm", label: "SSM", hostId: "h", bindAddress: "", bindPort: 1, targetKind: "instance-port", targetPort: 22 });
    expect(vault.get("portForwards", id)).toMatchObject({ transport: "aws-ssm", bindAddress: "127.0.0.1", mode: null, targetHost: null, targetPort: 22 });
  });

  it("DNS — 겹치는 이름·틀린 이름·틀린 주소·이을 수 없는 포워딩은 받지 않는다", () => {
    const { portForwards, dnsOverrides } = personalScope();
    const open = portForwards.create({ ...ssh, bindAddress: "0.0.0.0" });
    const local = portForwards.create(ssh);
    const made = dnsOverrides.create({ type: "static", hostname: " DB.local ", address: " 10.0.0.1 " });
    expect(made).toMatchObject({ hostname: "db.local", address: "10.0.0.1" });
    expect(() => dnsOverrides.create({ type: "static", hostname: "db.LOCAL", address: "::1" })).toThrow("already exists");
    expect(() => dnsOverrides.create({ type: "static", hostname: "-틀림", address: "::1" })).toThrow("hostname is invalid");
    expect(() => dnsOverrides.create({ type: "static", hostname: "a.b", address: "10.0.0" })).toThrow("valid IPv4 or IPv6");
    expect(() => dnsOverrides.create({ type: "linked", hostname: "a.b", portForwardRuleId: "없음" })).toThrow("not found");
    expect(() => dnsOverrides.create({ type: "linked", hostname: "a.b", portForwardRuleId: open.id })).toThrow("loopback");
    const changed = dnsOverrides.update(made.id, { type: "linked", hostname: "db.local", portForwardRuleId: local.id });
    expect(changed).toMatchObject({ type: "linked", portForwardRuleId: local.id });
    expect(dnsOverrides.update(made.id, { type: "static", hostname: "db.local", address: "::1" })).toMatchObject({ type: "static", address: "::1" });
  });
});

describe("스니펫과 워크스페이스", () => {
  it("스니펫 — 이름과 명령이 있어야 한다", () => {
    const { snippets } = personalScope();
    expect(() => snippets.create({ label: " ", command: "ls" })).toThrow("label is required");
    expect(() => snippets.create({ label: "가", command: " " })).toThrow("command is required");
    const { id } = snippets.create({ label: " 가 ", command: " ls ", keyword: " " });
    expect(snippets.getById(id)).toMatchObject({ label: "가", command: " ls ", keyword: null });
  });

  it("워크스페이스 — 연 때는 이 기기에만 남고 올리지 않는다", () => {
    const { workspaces, vault } = personalScope();
    const [first, second] = [workspaces.create(workspaceDraft("가")), workspaces.create(workspaceDraft("나"))];
    const pending = JSON.stringify(vault.pending());
    expect(workspaces.touchOpened(second.id).lastOpenedAt).toBeTruthy();
    expect(JSON.stringify(vault.pending())).toBe(pending);
    expect(workspaces.list().map(({ id }) => id)).toEqual([second.id, first.id]);
    workspaces.setFavorite(first.id, true);
    expect(workspaces.list().map(({ id }) => id)).toEqual([first.id, second.id]);
    expect(() => workspaces.rename(first.id, " ")).toThrow("name is required");
    expect(() => workspaces.rename("없음", "가")).toThrow("not found");
    expect(() => workspaces.create({ ...workspaceDraft("가"), root: { id: "r", ...localLeaf } })).toThrow();
  });
});

describe("자격 증명·프로필·tailnet", () => {
  it("목록에는 비밀을 빼고, 몇 대가 쓰는지 센다", () => {
    const { hosts, credentials } = personalScope();
    credentials.save({ secretRef: "secret:1", label: "가", password: "비밀", kind: "ssh" });
    hosts.create("h", ssh("호스트", { secretRef: "secret:1" }));
    expect(credentials.listMetadata()).toMatchObject([{ secretRef: "secret:1", label: "가", hasPassword: true, linkedHostCount: 1 }]);
    expect(JSON.stringify(credentials.listMetadata())).not.toContain("비밀");
    expect(credentials.getMetadata("없음")).toBeNull();
  });

  it("목록에는 종류와 계정도 싣는다 — 종류가 없던 때의 것은 비어 있다", () => {
    const { credentials } = personalScope();
    credentials.save({ secretRef: "secret:1", label: "가", kind: "rdp", username: "admin", domain: "WORKGROUP", password: "비밀" });
    credentials.save({ secretRef: "secret:2", label: "나", privateKeyPem: "키" });
    expect(credentials.listMetadata()).toMatchObject([
      { kind: "rdp", username: "admin", domain: "WORKGROUP", hasPassword: true },
      { kind: null, username: null, domain: null, hasManagedPrivateKey: true },
    ]);
  });

  it("주지 않은 비밀은 비운 것이다", () => {
    const { credentials, vault } = personalScope();
    credentials.save({ secretRef: "secret:1", label: "가", password: "비밀", passphrase: "구" });
    credentials.save({ secretRef: "secret:1", label: "가", privateKeyPem: "키" });
    expect(credentials.getById("secret:1")).toMatchObject({ privateKeyPem: "키" });
    expect(credentials.getById("secret:1")).not.toHaveProperty("password");
    expect(vault.get("secrets", "secret:1")).toMatchObject({ password: null, passphrase: null });
  });

  it("AWS 프로필 — 종류를 바꾸면 앞 종류의 칸은 비운다. 목록에는 열쇠가 없다", () => {
    const { awsProfiles, vault } = personalScope();
    awsProfiles.save({ id: "p", name: " prod ", kind: "static", accessKeyId: "AK", secretAccessKey: "비밀" } as ManagedAwsProfilePayload);
    expect(awsProfiles.getByName("prod")).toMatchObject({ accessKeyId: "AK" });
    expect(JSON.stringify(awsProfiles.listMetadata())).not.toContain("비밀");
    awsProfiles.save({ id: "p", name: "prod", kind: "sso", ssoStartUrl: "u", ssoRegion: "r", ssoAccountId: "a", ssoRoleName: "n" } as ManagedAwsProfilePayload);
    expect(vault.get("awsProfiles", "p")).toMatchObject({ kind: "sso", accessKeyId: null, secretAccessKey: null, ssoStartUrl: "u" });
  });

  it("tailnet — 열쇠는 주면 바꾸고, 안 주면 두고, 빈 글이면 지운다. 지우면 호스트를 일반 네트워크로 돌린다", () => {
    const { tailnets, hosts, vault } = personalScope();
    const record = { id: "t", label: "회사", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "" };
    expect(tailnets.save(record, "tskey")).toMatchObject({ hasAuthKey: true });
    expect(tailnets.listRecords()[0]).not.toHaveProperty("authKey");
    tailnets.save({ ...record, label: "회사 망" });
    expect(tailnets.getById("t")).toMatchObject({ label: "회사 망", authKey: "tskey" });
    expect(tailnets.save({ ...record, label: "회사 망" }, "")).toMatchObject({ hasAuthKey: false });
    expect(vault.get("tailnets", "t")).toMatchObject({ authKey: null, hasAuthKey: false });
    hosts.create("h", ssh("호스트", { tailnetId: "t" }));
    tailnets.remove("t");
    expect(hosts.getById("h")).toMatchObject({ tailnetId: null });
  });
});

describe("호스트 키", () => {
  const input = { hostId: "h", hostLabel: "h", host: "a", port: 22, algorithm: "ed25519", publicKeyBase64: "k1", fingerprintSha256: "f1" };

  it("같은 주소라도 tailnet 이 다르면 다른 기계다", () => {
    const { knownHosts } = personalScope();
    knownHosts.trust(input);
    knownHosts.trust({ ...input, tailnetId: " t ", publicKeyBase64: "k2" });
    knownHosts.trust({ ...input, algorithm: "rsa", publicKeyBase64: "k3" });
    expect(knownHosts.list()).toHaveLength(3);
    expect(knownHosts.listByHostPort("a", 22).map(({ publicKeyBase64 }) => publicKeyBase64)).toEqual(["k1", "k3"]);
    expect(knownHosts.listByHostPort("a", 22, "t").map(({ publicKeyBase64 }) => publicKeyBase64)).toEqual(["k2"]);
    knownHosts.trust({ ...input, publicKeyBase64: "k4" });
    expect(knownHosts.find(input)?.publicKeyBase64).toBe("k4");
    expect(knownHosts.list()).toHaveLength(3);
  });

  it("본 때는 이 기기에만 남는다", () => {
    const { knownHosts, vault, local } = personalScope({ knownHosts: [{ ...sample("known host"), id: "k", lastSeenAt: "2020-01-01T00:00:00.000Z" }] });
    const key = knownHosts.getById("k")!;
    knownHosts.touch(key);
    expect(knownHosts.getById("k")!.lastSeenAt > key.lastSeenAt).toBe(true);
    expect(vault.pending()).toEqual([]);
    expect(Object.keys(local.stored())).toHaveLength(1);
  });
});

describe("설정", () => {
  it("고른 적이 없으면 기록이 없고, 읽기만 해서는 생기지 않는다", () => {
    const { settings, vault } = personalScope();
    expect([settings.terminalTheme, settings.history, settings.mcpHostRules]).toEqual(["system", null, []]);
    settings.setTerminalTheme("system");
    settings.setMcpHostRule("host", "h", null);
    expect(vault.pending()).toEqual([]);
    settings.setTerminalTheme("night-owl");
    settings.setHistory({ enabled: true, excludedDeviceIds: ["d"] });
    settings.setMcpHostRule("host", "h", "ask");
    expect([settings.terminalTheme, settings.history, settings.mcpHostRules]).toMatchObject(["night-owl", { enabled: true, excludedDeviceIds: ["d"] }, [{ target: "host", targetId: "h", access: "ask" }]]);
    settings.setMcpHostRule("host", "h", null);
    expect(settings.mcpHostRules).toEqual([]);
  });

  it("모르는 테마는 기본으로 보이고 그대로 남는다", () => {
    const { settings, vault } = personalScope({ preferences: [{ id: "global-terminal", globalTerminalThemeId: "새 테마" }] });
    expect(settings.terminalTheme).toBe("system");
    settings.setTerminalTheme("system");
    expect(vault.pending()).toEqual([]);
  });
});

describe("지우면 가리키던 것에서도 뺀다", () => {
  const command = { type: "snippet", snippetId: "s" };
  const open = () => {
    const scope = personalScope({
      snippets: [{ id: "s", label: "재시작", command: "ls" }],
      secrets: [{ secretRef: "secret:1", label: "가", password: "p" }],
      awsProfiles: [{ id: "p", name: "prod", kind: "static", accessKeyId: "A", secretAccessKey: "B" }],
      tailnets: [{ id: "t", label: "회사" }],
    });
    const { hosts, portForwards, dnsOverrides } = scope;
    hosts.create("a", ssh("a", { secretRef: "secret:1", startupCommand: command, tailnetId: "t" }));
    hosts.create("b", ssh("b"));
    hosts.create("e", { ...hostRecordToDraft(sample("EC2 호스트") as unknown as HostRecord), awsProfileId: "p", awsProfileName: "prod" } as HostDraft);
    const rule = portForwards.create({ transport: "ssh", mode: "local", label: "db", hostId: "a", bindAddress: "127.0.0.1", bindPort: 1, targetHost: "db", targetPort: 2 });
    const [linked, fixed] = [
      dnsOverrides.create({ type: "linked", hostname: "db.test", portForwardRuleId: rule.id }),
      dnsOverrides.create({ type: "static", hostname: "web.test", address: "10.0.0.1" }),
    ];
    return { ...scope, rule, linked, fixed };
  };

  it("스니펫·자격 증명·tailnet 은 쓰던 호스트에서, 포워딩은 이은 DNS 까지", () => {
    const { hosts, snippets, credentials, tailnets, portForwards, dnsOverrides, rule, fixed, vault } = open();
    const untouched = vault.record("hosts", "b");
    snippets.remove("s");
    credentials.remove("secret:1");
    tailnets.remove("t");
    expect(hosts.getById("a")).toMatchObject({ startupCommand: null, secretRef: null, tailnetId: null });
    portForwards.remove(rule.id);
    expect(dnsOverrides.list().map(({ id }) => id)).toEqual([fixed.id]);
    expect(vault.record("hosts", "b")).toBe(untouched);
  });

  it("AWS 프로필은 이름을 바꾸면 따라가고, 지우면 뺀다", () => {
    const { hosts, awsProfiles } = open();
    awsProfiles.save({ ...awsProfiles.getById("p")!, name: "새 이름" });
    expect(hosts.getById("e")).toMatchObject({ awsProfileId: "p", awsProfileName: "새 이름" });
    awsProfiles.remove("p");
    expect(hosts.getById("e")).toMatchObject({ awsProfileId: null, awsProfileName: "" });
  });
});

describe("목록", () => {
  const twoHosts = () => personalScope({ hosts: ["h1", "h2"].map((id) => ({ ...sample("SSH 호스트"), id })) });

  it("바뀐 것이 없으면 다시 만들지 않고, 바뀌지 않은 기록은 같은 객체를 건넨다", () => {
    const { vault, hosts } = twoHosts();
    const read = vi.spyOn(vault, "list");
    const first = hosts.list();
    expect(hosts.list()).toEqual(first);
    expect(read).toHaveBeenCalledTimes(1);
    hosts.setFavorite("h2", true);
    const second = hosts.list();
    expect(second.find(({ id }) => id === "h2")).toMatchObject({ favorite: true });
    expect(second.find(({ id }) => id === "h1")).toBe(first.find(({ id }) => id === "h1"));
  });

  it("받은 목록을 고쳐도 다음 목록은 그대로다", () => {
    const { hosts } = twoHosts();
    hosts.list().length = 0;
    expect(hosts.list()).toHaveLength(2);
  });
});
