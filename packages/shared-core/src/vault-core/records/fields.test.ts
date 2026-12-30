import { describe, expect, it } from "vitest";
import { MAX_HOST_STARTUP_COMMAND_LENGTH, type HostDraft, type PortForwardDraft } from "../../models";
import type { JsonObject } from "../json-merge";
import { RECORD_SAMPLES } from "../record-samples.test-support";
import { personalScope } from "./scope.test-support";

type Scope = ReturnType<typeof personalScope>;
const sample = (name: string) => JSON.parse(JSON.stringify(RECORD_SAMPLES.find((each) => each.name === name)!.record)) as JsonObject;
const without = (record: JsonObject, ...names: string[]) => Object.fromEntries(Object.entries(record).filter(([name]) => !names.includes(name)));

describe("호스트 입력은 이런 칸으로 적힌다", () => {
  const saved = (draft: object) => {
    const { hosts, vault } = personalScope();
    hosts.create("h", draft as HostDraft);
    return without(vault.get("hosts", "h")!, "id", "createdAt", "updatedAt", "favorite", "detectedOs");
  };
  const common = { groupName: null, tags: [], terminalThemeId: null };

  it.each<[name: string, draft: object, fields: object]>([
    [
      "SSH — 다 채운 것",
      {
        ...{ kind: "ssh", label: " 웹 ", hostname: "web", port: 2222, username: "root", authType: "privateKey", privateKeyPath: "/k", certificatePath: "/c" },
        ...{ secretRef: "secret:1", jumpHostIds: ["a", "b"], tailnetId: " t ", useMosh: true, agentForwarding: true },
        ...{ startupCommand: { type: "command", command: " ls " }, env: [{ key: "A", value: "1" }, { key: "1틀린 이름", value: "x" }] },
        ...{ groupName: "/가/나/", tags: [" 운영 ", "운영", "", 7, "DB", "db"], terminalThemeId: "night-owl" },
      },
      {
        ...{ kind: "ssh", label: " 웹 ", hostname: "web", port: 2222, username: "root", authType: "privateKey", privateKeyPath: null, certificatePath: null },
        ...{ secretRef: "secret:1", jumpHostId: "a", jumpHostIds: ["a", "b"], tailnetId: "t", useMosh: true, agentForwarding: true },
        ...{ startupCommand: { type: "command", command: " ls " }, env: [{ key: "A", value: "1" }] },
        ...{ groupName: "가/나", tags: ["운영", "DB"], terminalThemeId: "night-owl" },
      },
    ],
    [
      "SSH — 비운 것",
      { kind: "ssh", label: "웹", hostname: "web", port: 22, username: "", authType: "password", useMosh: false, agentForwarding: false, jumpHostIds: [], tailnetId: " " },
      {
        ...{ ...common, kind: "ssh", label: "웹", hostname: "web", port: 22, username: "", authType: "password", privateKeyPath: null, certificatePath: null },
        ...{ secretRef: null, jumpHostId: null, jumpHostIds: null, tailnetId: null, useMosh: null, agentForwarding: null, startupCommand: null, env: null },
      },
    ],
    [
      "EC2 — 다 채운 것",
      {
        ...{ kind: "aws-ec2", label: "웹", awsProfileId: "p", awsProfileName: "prod", awsRegion: "r", awsInstanceId: "i", awsAvailabilityZone: "ra", awsInstanceName: "web" },
        ...{ awsPlatform: "linux", awsPrivateIp: "10.0.0.1", awsState: "running", awsSshUsername: "ec2-user", awsSshPort: 22, awsSshMetadataStatus: "error" },
        ...{ awsSshMetadataError: " 오류 ", awsSsmServerProxyEnabled: true, agentForwarding: true, startupCommand: { type: "snippet", snippetId: " s " } },
      },
      {
        ...{ ...common, kind: "aws-ec2", label: "웹", awsProfileId: "p", awsProfileName: "prod", awsRegion: "r", awsInstanceId: "i", awsAvailabilityZone: "ra", awsInstanceName: "web" },
        ...{ awsPlatform: "linux", awsPrivateIp: "10.0.0.1", awsState: "running", awsSshUsername: "ec2-user", awsSshPort: 22, awsSshMetadataStatus: "error" },
        ...{ awsSshMetadataError: "오류", awsSsmServerProxyEnabled: true, agentForwarding: true, startupCommand: { type: "snippet", snippetId: "s" } },
      },
    ],
    [
      "EC2 — 비운 것",
      { kind: "aws-ec2", label: "웹", awsProfileName: "prod", awsRegion: "r", awsInstanceId: "i", awsSshUsername: " " },
      {
        ...{ ...common, kind: "aws-ec2", label: "웹", awsProfileId: null, awsProfileName: "prod", awsRegion: "r", awsInstanceId: "i", awsAvailabilityZone: null },
        ...{ awsInstanceName: null, awsPlatform: null, awsPrivateIp: null, awsState: null, awsSshUsername: " ", awsSshPort: null, awsSshMetadataStatus: "idle" },
        ...{ awsSshMetadataError: null, awsSsmServerProxyEnabled: false, agentForwarding: null, startupCommand: null },
      },
    ],
    [
      "ECS",
      { kind: "aws-ecs", label: "클러스터", awsProfileId: "p", awsProfileName: "prod", awsRegion: "r", awsEcsClusterArn: "arn", awsEcsClusterName: "main" },
      { ...common, kind: "aws-ecs", label: "클러스터", awsProfileId: "p", awsProfileName: "prod", awsRegion: "r", awsEcsClusterArn: "arn", awsEcsClusterName: "main" },
    ],
    [
      "Warpgate",
      {
        ...{ kind: "warpgate-ssh", label: "문", warpgateBaseUrl: "https://w", warpgateSshHost: "w", warpgateSshPort: 2222, warpgateTargetId: "t", warpgateTargetName: "web" },
        ...{ warpgateUsername: "admin", startupCommand: { type: "command", command: "ls" } },
      },
      {
        ...{ ...common, kind: "warpgate-ssh", label: "문", warpgateBaseUrl: "https://w", warpgateSshHost: "w", warpgateSshPort: 2222, warpgateTargetId: "t" },
        ...{ warpgateTargetName: "web", warpgateUsername: "admin", startupCommand: { type: "command", command: "ls" } },
      },
    ],
    [
      "시리얼 — 이 컴퓨터의 장치",
      {
        ...{ kind: "serial", label: "콘솔", transport: "local", devicePath: " /dev/tty ", host: "h", port: 1, baudRate: 9600.4, dataBits: 7, parity: "odd", stopBits: 1.5 },
        ...{ flowControl: "xon-xoff", transmitLineEnding: "lf", localEcho: true, localLineEditing: true },
      },
      {
        ...{ ...common, kind: "serial", label: "콘솔", transport: "local", devicePath: "/dev/tty", host: null, port: null, baudRate: 9600, dataBits: 7, parity: "odd" },
        ...{ stopBits: 1.5, flowControl: "xon-xoff", transmitLineEnding: "lf", localEcho: true, localLineEditing: true },
      },
    ],
    [
      "시리얼 — 네트워크 너머, 모르는 선택지",
      {
        ...{ kind: "serial", label: "콘솔", transport: "raw-tcp", devicePath: "/dev/tty", host: " h ", port: 4001.2, baudRate: 0, dataBits: 9, parity: "새것", stopBits: 3 },
        ...{ flowControl: "새것", transmitLineEnding: "새것" },
      },
      {
        ...{ ...common, kind: "serial", label: "콘솔", transport: "raw-tcp", devicePath: null, host: "h", port: 4001, baudRate: 1, dataBits: 8, parity: "none", stopBits: 1 },
        ...{ flowControl: "none", transmitLineEnding: "none", localEcho: false, localLineEditing: false },
      },
    ],
    [
      "RDP — 다 채운 것",
      {
        ...{ kind: "rdp", label: " 창 ", hostname: " win ", port: 3390.4, secretRef: "secret:1", adminSession: true, useAllMonitors: true, audioEnabled: false },
        ...{ microphoneEnabled: true, cameraEnabled: true, clipboardEnabled: false, colorDepth: 16, tailnetId: " t " },
        ...{ drives: [{ path: " /가 ", readOnly: true }, { path: " " }, { path: "/나", readOnly: false }] },
        ...{ awsSsm: { profileId: " p ", profileName: " prod ", region: " r ", instanceId: " i " }, monitors: [{ id: 1.2, label: "왼쪽", width: 1920.4, height: 1080.4 }, { id: 2, width: 1, height: 1 }] },
      },
      {
        ...{ ...common, kind: "rdp", label: "창", hostname: "win", port: 3390, secretRef: "secret:1", adminSession: true, useAllMonitors: true, audioEnabled: false },
        ...{ microphoneEnabled: true, cameraEnabled: true, clipboardEnabled: false, colorDepth: 16, tailnetId: "t", drivePath: null, driveReadOnly: null },
        ...{ drives: [{ path: "/가", readOnly: true }, { path: "/나", readOnly: null }], awsSsm: { profileId: "p", profileName: "prod", region: "r", instanceId: "i" } },
        ...{ monitors: [{ id: 1, label: "왼쪽", width: 1920, height: 1080 }, { id: 2, label: "", width: 1, height: 1 }] },
      },
    ],
    [
      "RDP — 기본값 그대로",
      {
        ...{ kind: "rdp", label: " ", hostname: "win", port: Number.NaN, adminSession: false, useAllMonitors: false, audioEnabled: true, microphoneEnabled: false },
        ...{ cameraEnabled: false, clipboardEnabled: true, colorDepth: 32, drives: [], monitors: [] },
      },
      {
        ...{ ...common, kind: "rdp", label: "win", hostname: "win", port: 3389, secretRef: null, adminSession: null, useAllMonitors: null, audioEnabled: null },
        ...{ microphoneEnabled: null, cameraEnabled: null, clipboardEnabled: null, colorDepth: null, tailnetId: null, drivePath: null, driveReadOnly: null },
        ...{ drives: null, awsSsm: null, monitors: null },
      },
    ],
    [
      "VNC — 다 채운 것",
      { kind: "vnc", label: "맥", hostname: " mac ", port: 5901.4, secretRef: "secret:1", shared: false, viewOnly: true, tailnetId: " t ", sshTunnelHostId: " b ", imageQuality: "fast" },
      { ...common, kind: "vnc", label: "맥", hostname: "mac", port: 5901, secretRef: "secret:1", shared: false, viewOnly: true, tailnetId: "t", sshTunnelHostId: "b", imageQuality: "fast" },
    ],
    [
      "VNC — 기본값 그대로",
      { kind: "vnc", label: "", hostname: "mac", port: Number.NaN, shared: true, viewOnly: false, imageQuality: "새 화질" },
      { ...common, kind: "vnc", label: "mac", hostname: "mac", port: 5900, secretRef: null, shared: null, viewOnly: null, tailnetId: null, sshTunnelHostId: null, imageQuality: null },
    ],
  ])("%s", (_name, draft, fields) => {
    expect(saved(draft)).toEqual(fields);
  });

  it("시리얼 — 아는 선택지는 고른 대로 적고 고른 대로 보인다. 포트가 없으면 비어 있다", () => {
    const draft = { kind: "serial", label: "a", transport: "raw-tcp", host: "h", baudRate: 9600 };
    const all = {
      dataBits: [5, 6, 7, 8],
      parity: ["none", "odd", "even", "mark", "space"],
      stopBits: [1, 1.5, 2],
      flowControl: ["none", "xon-xoff", "rts-cts", "dsr-dtr"],
      transmitLineEnding: ["none", "cr", "lf", "crlf"],
    };
    for (const [name, choices] of Object.entries(all)) {
      for (const choice of choices) {
        const { hosts, vault } = personalScope();
        const shown = hosts.create("h", { ...draft, [name]: choice } as never);
        expect([vault.get("hosts", "h")![name], (shown as unknown as JsonObject)[name]]).toEqual([choice, choice]);
      }
    }
    expect(saved(draft).port).toBeNull();
  });

  it("시작 명령 — 빈 것·너무 긴 것·모르는 것은 없는 것이다", () => {
    const longest = "x".repeat(MAX_HOST_STARTUP_COMMAND_LENGTH);
    const of = (startupCommand: unknown) => saved({ kind: "ssh", label: "a", hostname: "h", port: 22, username: "u", authType: "password", startupCommand }).startupCommand;
    expect(of({ type: "command", command: longest })).toEqual({ type: "command", command: longest });
    const nothing = [null, { type: "command", command: `${longest}x` }, { type: "command", command: " " }, { type: "command" }, { type: "snippet", snippetId: " " }, { type: "새것" }];
    expect(nothing.map(of)).toEqual(nothing.map(() => null));
  });

  it("EC2 의 SSH 정보 — 적지 않았으면 사용자나 포트를 아는지로 안다", () => {
    const of = (more: object) => saved({ kind: "aws-ec2", label: "a", awsProfileName: "p", awsRegion: "r", awsInstanceId: "i", ...more }).awsSshMetadataStatus;
    expect([of({ awsSshUsername: "u" }), of({ awsSshPort: 22 }), of({ awsSshMetadataStatus: "새것" }), of({ awsSshMetadataStatus: "loading", awsSshPort: 22 })]).toEqual([
      ...["ready", "ready", "idle", "loading"],
    ]);
  });

  it("RDP 의 SSM 터널 — 셋이 다 있어야 있는 것이다", () => {
    const target = { profileName: "p", region: "r", instanceId: "i" };
    const of = (awsSsm: object | null) => saved({ kind: "rdp", label: "a", hostname: "h", port: 1, awsSsm }).awsSsm;
    expect(of(target)).toEqual({ ...target, profileId: null });
    expect([null, ...Object.keys(target).map((name) => ({ ...target, [name]: " " }))].map(of)).toEqual([null, null, null, null]);
  });

  it("RDP — 모니터를 하나만 골라도 고른 것이다", () => {
    const one = [{ id: 2, label: "오른쪽", width: 100, height: 50 }];
    expect(saved({ kind: "rdp", label: "a", hostname: "h", port: 1, monitors: one }).monitors).toEqual(one);
  });

  it("모르는 종류는 만들 수 없다. 자격 증명을 새로 만들었으면 그것을 적는다", () => {
    const { hosts } = personalScope();
    expect(() => hosts.create("h", { kind: "telnet", label: "a" } as never)).toThrow("Unsupported");
    const draft = { kind: "vnc", label: "a", hostname: "h", port: 1, secretRef: "secret:옛것" } as HostDraft;
    expect(hosts.create("h", draft, "secret:1")).toMatchObject({ secretRef: "secret:1" });
    expect(hosts.update("h", draft, "secret:2")).toMatchObject({ secretRef: "secret:2" });
    expect(hosts.update("h", draft)).toMatchObject({ secretRef: "secret:옛것" });
  });
});

describe("포워딩 입력은 이런 칸으로 적힌다", () => {
  const rule = { label: " 웹 ", hostId: "h", bindAddress: " 0.0.0.0 ", bindPort: 80, targetPort: 8080 };
  const trimmedRule = { label: "웹", hostId: "h", bindAddress: "127.0.0.1", bindPort: 80, targetPort: 8080 };

  it.each<[name: string, draft: object, fields: object]>([
    [
      "SSH",
      { ...rule, transport: "ssh", mode: "remote", targetHost: " db " },
      { ...trimmedRule, transport: "ssh", mode: "remote", bindAddress: "0.0.0.0", targetHost: "db" },
    ],
    ["SSH — 대상 포트 없이", { ...rule, transport: "ssh", mode: "local", targetPort: undefined }, { ...trimmedRule, transport: "ssh", mode: "local", bindAddress: "0.0.0.0", targetHost: null, targetPort: null }],
    [
      "SSH — SOCKS",
      { ...rule, transport: "ssh", mode: "dynamic", targetHost: "db" },
      { ...trimmedRule, transport: "ssh", mode: "dynamic", bindAddress: "0.0.0.0", targetHost: null, targetPort: null },
    ],
    [
      "SSM — 인스턴스 너머",
      { ...rule, transport: "aws-ssm", targetKind: "remote-host", remoteHost: " db " },
      { ...trimmedRule, transport: "aws-ssm", bindAddress: "0.0.0.0", targetKind: "remote-host", remoteHost: "db" },
    ],
    [
      "SSM — 인스턴스",
      { ...rule, transport: "aws-ssm", bindAddress: " ", targetKind: "instance-port", remoteHost: "db" },
      { ...trimmedRule, transport: "aws-ssm", targetKind: "instance-port", remoteHost: null },
    ],
    ["ECS", { ...rule, transport: "ecs-task", serviceName: " s ", containerName: " c " }, { ...trimmedRule, transport: "ecs-task", serviceName: "s", containerName: "c" }],
    [
      "컨테이너",
      { ...rule, transport: "container", bindPort: -1, containerId: " i ", containerName: " c ", containerRuntime: "docker", networkName: " n " },
      { ...trimmedRule, transport: "container", bindPort: 0, containerId: "i", containerName: "c", containerRuntime: "docker", networkName: "n" },
    ],
  ])("%s", (_name, draft, fields) => {
    const { portForwards, vault } = personalScope();
    const { id } = portForwards.create(draft as PortForwardDraft);
    expect(without(vault.get("portForwards", id)!, "id", "createdAt", "updatedAt")).toEqual(fields);
  });
});

/** 표본의 이름 → 볼트의 종류, 읽는 목록, 없으면 다룰 수 없는 칸. */
const SHOWN: ReadonlyArray<[name: string, kind: string, list: (scope: Scope) => object[], required: string[]]> = [
  ["SSH 호스트", "hosts", ({ hosts }) => hosts.list(), ["kind", "label", "hostname", "port", "username"]],
  ["EC2 호스트", "hosts", ({ hosts }) => hosts.list(), ["kind", "label", "awsProfileName", "awsRegion", "awsInstanceId"]],
  ["ECS 호스트", "hosts", ({ hosts }) => hosts.list(), ["kind", "label", "awsProfileName", "awsRegion", "awsEcsClusterArn", "awsEcsClusterName"]],
  [
    ...(["Warpgate 호스트", "hosts", ({ hosts }: Scope) => hosts.list()] as const),
    ["kind", "label", "warpgateBaseUrl", "warpgateSshHost", "warpgateSshPort", "warpgateTargetId", "warpgateTargetName", "warpgateUsername"],
  ],
  ["시리얼 호스트", "hosts", ({ hosts }) => hosts.list(), ["kind", "label", "transport", "baudRate"]],
  ["RDP 호스트", "hosts", ({ hosts }) => hosts.list(), ["kind", "label", "hostname"]],
  ["VNC 호스트", "hosts", ({ hosts }) => hosts.list(), ["kind", "label", "hostname"]],
  ["그룹", "groups", ({ groups }) => groups.list(), ["path"]],
  ["스니펫", "snippets", ({ snippets }) => snippets.list(), ["label", "command"]],
  ["SSH 포워딩", "portForwards", ({ portForwards }) => portForwards.list(), ["label", "hostId", "bindAddress", "bindPort"]],
  ["SSM 포워딩", "portForwards", ({ portForwards }) => portForwards.list(), ["label", "hostId", "bindAddress", "bindPort", "targetPort"]],
  ["ECS 포워딩", "portForwards", ({ portForwards }) => portForwards.list(), ["label", "hostId", "bindAddress", "bindPort", "targetPort"]],
  [
    ...(["컨테이너 포워딩", "portForwards", ({ portForwards }: Scope) => portForwards.list()] as const),
    ["label", "hostId", "bindAddress", "bindPort", "containerId", "containerName", "networkName", "targetPort"],
  ],
  ["고정 DNS", "dnsOverrides", ({ dnsOverrides }) => dnsOverrides.list(), ["type", "hostname", "address"]],
  ["자격 증명", "secrets", ({ credentials }) => credentials.list(), ["label"]],
  ["AWS 키 프로필", "awsProfiles", ({ awsProfiles }) => awsProfiles.list(), ["name", "kind"]],
  ["Tailscale 네트워크", "tailnets", ({ tailnets }) => tailnets.list(), ["label"]],
  ["known host", "knownHosts", ({ knownHosts }) => knownHosts.list(), ["host", "port", "publicKeyBase64"]],
];

describe("다 찬 기록은 그대로 보인다", () => {
  it.each(SHOWN)("%s", (name, kind, list) => {
    const record = { createdAt: "2026-01-02T00:00:00.000Z", ...sample(name), 새칸: { 안: 1 }, ...(kind === "tailnets" ? { ephemeral: false } : {}) };
    expect(list(personalScope({ [kind]: [record] }))).toEqual([record]);
  });

  it("워크스페이스 — 별표와 그룹이 없던 때의 것", () => {
    const { workspaces } = personalScope({ workspaces: [{ ...without(sample("워크스페이스"), "favorite"), groupName: "" }] });
    expect(workspaces.list()).toMatchObject([{ favorite: false, groupName: null }]);
  });

  it("워크스페이스 — 연 때는 이 기기의 것이다", () => {
    const record = { ...sample("워크스페이스"), 새칸: { 안: 1 } };
    const { workspaces, local } = personalScope({ workspaces: [record] });
    expect(workspaces.list()).toEqual([{ ...record, lastOpenedAt: null }]);
    local.set("workspaceOpenedAt", "workspace-1", "2026-03-03T00:00:00.000Z");
    expect(workspaces.list()).toEqual([{ ...record, lastOpenedAt: "2026-03-03T00:00:00.000Z" }]);
  });
});

describe("칸이 빠진 기록", () => {
  it.each(SHOWN)("%s — 꼭 있어야 하는 것이 없으면 보이지 않고, 그 밖의 것은 없어도 보인다", (name, kind, list, required) => {
    const record = sample(name);
    const count = (stored: JsonObject) => {
      const scope = personalScope({ [kind]: [stored] });
      expect(scope.vault.list(kind)).toHaveLength(1);
      return list(scope).length;
    };
    const names = Object.keys(record).filter((each) => !["id", "secretRef", "createdAt", "updatedAt"].includes(each));
    const hidden = names.filter((each) => count(without(record, each)) === 0);
    // 방식을 적지 않던 때의 포워딩은 SSH 로 본다 — 빠지면 다른 방식의 것이 SSH 로 보인다.
    expect(hidden.sort()).toEqual([...required].sort());
    expect(count(without(record, ...names.filter((each) => !required.includes(each) && each !== "transport")))).toBe(1);
  });

  it("없는 칸은 기본값으로 보인다", () => {
    const show = (name: string, kind: string, change: object, ...missing: string[]) =>
      SHOWN.find(([each]) => each === name)![2](personalScope({ [kind]: [{ ...without(sample(name), ...missing), ...change }] }))[0];
    expect(show("SSH 호스트", "hosts", { groupName: "", tags: "태그 아님", notes: "메모 아님" }, "jumpHostIds")).toMatchObject({
      ...{ groupName: null, tags: [], notes: null, jumpHostId: "host-2", jumpHostIds: ["host-2"] },
    });
    expect(show("EC2 호스트", "hosts", {}, "awsSsmServerProxyEnabled", "awsSshMetadataStatus")).toMatchObject({ awsSsmServerProxyEnabled: false, awsSshMetadataStatus: "ready" });
    const serial = ["dataBits", "parity", "stopBits", "flowControl", "transmitLineEnding", "localEcho", "localLineEditing"];
    expect(show("시리얼 호스트", "hosts", {}, ...serial)).toMatchObject({
      ...{ dataBits: 8, parity: "none", stopBits: 1, flowControl: "none", transmitLineEnding: "none", localEcho: false, localLineEditing: false },
    });
    expect(show("RDP 호스트", "hosts", { awsSsm: { profileName: "p" } }, "port", "drives")).toMatchObject({ port: 3389, awsSsm: null, drives: [{ path: "/old", readOnly: true }] });
    expect(show("RDP 호스트", "hosts", {}, "drives", "drivePath")).toMatchObject({ drives: null });
    expect(show("VNC 호스트", "hosts", {}, "port")).toMatchObject({ port: 5900 });
    expect([show("RDP 호스트", "hosts", { port: 3390 }), show("VNC 호스트", "hosts", { port: 5999 })]).toMatchObject([{ port: 3390 }, { port: 5999 }]);
    for (const name of ["SSH 호스트", "EC2 호스트", "Warpgate 호스트"]) {
      expect(show(name, "hosts", { startupCommand: { type: "새것" } })).toMatchObject({ startupCommand: null });
    }
    expect(show("그룹", "groups", { parentPath: "" })).toMatchObject({ parentPath: null });
    expect(show("스니펫", "snippets", { keyword: " " })).toMatchObject({ keyword: null });
    expect(show("SSH 포워딩", "portForwards", {}, "mode")).toMatchObject({ mode: "local" });
    expect(show("ECS 포워딩", "portForwards", {})).not.toHaveProperty("mode");
    expect(show("고정 DNS", "dnsOverrides", { hostname: " Web.Test ", address: " 10.0.0.1 " })).toMatchObject({ hostname: "web.test", address: "10.0.0.1" });
    expect(show("고정 DNS", "dnsOverrides", { portForwardRuleId: "f" }, "type")).toMatchObject({ type: "linked", portForwardRuleId: "f" });
    expect(show("고정 DNS", "dnsOverrides", { portForwardRuleId: "옛것" })).toMatchObject({ type: "static", address: "10.0.0.1" });
    expect(show("known host", "knownHosts", { lastSeenAt: "2026-05-05T00:00:00.000Z" })).toMatchObject({ lastSeenAt: "2026-05-05T00:00:00.000Z" });
    expect(show("자격 증명", "secrets", { password: null })).not.toHaveProperty("password");
    expect(show("AWS 키 프로필", "awsProfiles", {}, "accessKeyId")).toMatchObject({ accessKeyId: "" });
    expect(show("Tailscale 네트워크", "tailnets", { controlUrl: null, ephemeral: true, hasAuthKey: true }, "authKey")).toMatchObject({ hasAuthKey: false, ephemeral: false });
    expect(show("Tailscale 네트워크", "tailnets", { controlUrl: null })).not.toHaveProperty("controlUrl");
    const key = show("known host", "knownHosts", { tailnetId: "", updatedAt: "2026-02-02T00:00:00.000Z" }, "lastSeenAt");
    expect(key).toMatchObject({ lastSeenAt: "2026-02-02T00:00:00.000Z" });
    expect(key).not.toHaveProperty("tailnetId");
  });
});

describe("목록의 차례", () => {
  const time = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
  const [ssh, ec2, ecs, warpgate, serial, vnc] = ["SSH 호스트", "EC2 호스트", "ECS 호스트", "Warpgate 호스트", "시리얼 호스트", "VNC 호스트"].map((name) => ({
    ...sample(name),
    ...{ label: "가", groupName: null },
  }));
  const [forward, fixed, key] = [sample("SSH 포워딩"), sample("고정 DNS"), sample("known host")];
  const linked = { type: "linked", hostname: "b", address: null };

  it.each<[name: string, kind: string, list: (scope: Scope) => object[], inOrder: object[]]>([
    [
      ...(["호스트 — 그룹, 이름, 종류, 주소", "hosts", ({ hosts }: Scope) => hosts.list()] as const),
      [
        { ...ssh, label: "나" },
        { ...ec2, groupName: "가" },
        { ...ssh, groupName: "가", hostname: "a" },
        { ...ssh, groupName: "가", hostname: "b" },
        { ...ec2, groupName: "가", label: "나" },
        { ...ssh, groupName: "나" },
      ],
    ],
    ["EC2 — 리전, 인스턴스", "hosts", ({ hosts }) => hosts.list(), [{ ...ec2, awsRegion: "a", awsInstanceId: "z" }, { ...ec2, awsRegion: "b", awsInstanceId: "a" }, { ...ec2, awsRegion: "b", awsInstanceId: "b" }]],
    ["ECS — 리전, 클러스터", "hosts", ({ hosts }) => hosts.list(), [{ ...ecs, awsRegion: "a", awsEcsClusterName: "z" }, { ...ecs, awsRegion: "b", awsEcsClusterName: "a" }, { ...ecs, awsRegion: "b", awsEcsClusterName: "b" }]],
    [
      ...(["Warpgate — 서버, 대상", "hosts", ({ hosts }: Scope) => hosts.list()] as const),
      [
        { ...warpgate, warpgateSshHost: "a", warpgateTargetName: "z" },
        { ...warpgate, warpgateSshHost: "b", warpgateTargetName: "a" },
        { ...warpgate, warpgateSshHost: "b", warpgateTargetName: "b" },
      ],
    ],
    ["시리얼 — 장치", "hosts", ({ hosts }) => hosts.list(), [{ ...serial, transport: "local", devicePath: null }, { ...serial, transport: "local", devicePath: "a" }, { ...serial, transport: "local", devicePath: "b" }]],
    [
      ...(["시리얼 — 서버, 포트(수로)", "hosts", ({ hosts }: Scope) => hosts.list()] as const),
      [{ ...serial, host: null, port: null }, { ...serial, host: "a", port: 9000 }, { ...serial, host: "b", port: 500 }, { ...serial, host: "b", port: 4001 }],
    ],
    ["그룹 — 경로", "groups", ({ groups }) => groups.list(), ["가", "가/나", "나"].map((path) => ({ path, name: path }))],
    [
      ...(["스니펫 — 이름, id", "snippets", ({ snippets }: Scope) => snippets.list()] as const),
      [{ id: "3", label: "가", command: "a" }, { id: "1", label: "나", command: "a" }, { id: "2", label: "나", command: "a" }],
    ],
    [
      ...(["포워딩 — 나중에 고친 것, 이름", "portForwards", ({ portForwards }: Scope) => portForwards.list()] as const),
      [{ ...forward, label: "다", updatedAt: time(3) }, { ...forward, label: "가", updatedAt: time(2) }, { ...forward, label: "나", updatedAt: time(2) }],
    ],
    [
      ...(["DNS — 이름, 가리키는 것", "dnsOverrides", ({ dnsOverrides }: Scope) => dnsOverrides.list()] as const),
      [
        { ...fixed, hostname: "a", address: "10.0.0.9" },
        { ...linked, portForwardRuleId: "1" },
        { ...linked, portForwardRuleId: "2" },
        { ...fixed, hostname: "b", address: "10.0.0.1" },
        { ...fixed, hostname: "b", address: "10.0.0.2" },
      ],
    ],
    [
      ...(["자격 증명 — 이름, 이름표", "secrets", ({ credentials }: Scope) => credentials.list()] as const),
      [{ secretRef: "3", label: "가" }, { secretRef: "1", label: "나" }, { secretRef: "2", label: "나" }],
    ],
    [
      ...(["AWS 프로필 — 이름, id", "awsProfiles", ({ awsProfiles }: Scope) => awsProfiles.list()] as const),
      [{ id: "3", name: "a", kind: "sso" }, { id: "1", name: "b", kind: "sso" }, { id: "2", name: "b", kind: "sso" }],
    ],
    [
      ...(["tailnet — 만든 때, id", "tailnets", ({ tailnets }: Scope) => tailnets.list()] as const),
      [{ id: "3", label: "다", createdAt: time(1) }, { id: "1", label: "나", createdAt: time(2) }, { id: "2", label: "가", createdAt: time(2) }],
    ],
    [
      ...(["호스트 키 — 주소, 포트(수로), 알고리즘", "knownHosts", ({ knownHosts }: Scope) => knownHosts.list()] as const),
      [
        { ...key, host: "a", port: 9000 },
        { ...key, host: "b", port: 22, algorithm: "ed25519" },
        { ...key, host: "b", port: 22, algorithm: "rsa" },
        { ...key, host: "b", port: 2222 },
        { ...key, host: "b", port: 10022 },
      ],
    ],
  ])("%s", (_name, kind, list, inOrder) => {
    const records = inOrder.map((record, place) => ({ ...record, 차례: place, ...("secretRef" in record && kind === "secrets" ? {} : { id: (record as { id?: string }).id ?? `기록-${place}` }) }));
    // 같은 이름표의 표본을 여러 번 쓰므로 이름표를 차례로 새로 붙인다.
    const named = records.map((record, place) => (/^[1-9]$/.test(String((record as { id?: string }).id ?? "1")) ? record : { ...record, id: `기록-${place}` }));
    for (const given of [named, [...named].reverse(), [...named.slice(1), named[0]]]) {
      expect(list(personalScope({ [kind]: given })).map((record) => (record as { 차례?: number }).차례)).toEqual(inOrder.map((_, place) => place));
    }
  });

  it("워크스페이스 — 별표, 나중에 연 것, 이름, id", () => {
    const record = (id: string, name: string, favorite = false) => ({ ...sample("워크스페이스"), id, name, favorite });
    const records = [record("6", "하", true), record("5", "나", true), record("4", "하"), record("3", "가"), record("7", "가"), record("1", "나"), record("2", "나")];
    const opened = { "6": 1, "4": 9, "3": 8 };
    for (const given of [records, [...records].reverse()]) {
      const { workspaces, local } = personalScope({ workspaces: given });
      Object.entries(opened).forEach(([id, day]) => local.set("workspaceOpenedAt", id, time(day)));
      expect(workspaces.list().map(({ id }) => id)).toEqual(["6", "5", "4", "3", "7", "1", "2"]);
    }
  });
});
