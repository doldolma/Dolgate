import fs from "node:fs";
import path from "node:path";
import { HOST_AUTH_TYPES, type HostKind } from "@shared";
import { describe, expect, it, vi } from "vitest";
import {
  hostFieldNames,
  hostKinds,
  readHostInput,
  readRuleInput,
  readSnippetInput,
  ruleFieldNames,
  snippetFieldNames,
  transports,
} from "./save-input";
import { Fault } from "./operations";

vi.mock("electron", () => ({}));

/** 거절된 칸과 그 문장. 받아들여졌으면 null. */
function refused(read: () => unknown) {
  try {
    read();
    return null;
  } catch (error) {
    if (!(error instanceof Fault)) throw error;
    expect(error.message).toBe("invalid_arguments");
    // 고칠 칸과 이유, 다음에 할 일이 늘 함께 간다.
    expect(error.detail).toMatchObject({
      field: expect.any(String),
      message: expect.any(String),
      nextStep: expect.stringContaining("requestId"),
    });
    return `${error.detail!.field}: ${error.detail!.message}`;
  }
}
const host = (kind: HostKind, given: Record<string, unknown>, current: Record<string, unknown> | null = null) =>
  readHostInput(kind, given, current);

/** 종류마다 새로 만들 수 있는 가장 작은 입력. */
const smallest: Record<HostKind, Record<string, unknown>> = {
  ssh: { hostname: "web.internal" },
  rdp: { hostname: "win.internal" },
  vnc: { hostname: "kvm.internal" },
  serial: { transport: "local", devicePath: "COM3" },
  "aws-ec2": { awsProfileName: "ops", awsRegion: "ap-northeast-2", awsInstanceId: "i-1" },
  "aws-ecs": { awsProfileName: "ops", awsRegion: "ap-northeast-2", awsEcsClusterArn: "arn:c", awsEcsClusterName: "c" },
  "warpgate-ssh": {
    label: "bastion",
    warpgateBaseUrl: "https://w",
    warpgateSshHost: "w",
    warpgateSshPort: 2222,
    warpgateTargetId: "t",
    warpgateTargetName: "db",
    warpgateUsername: "me",
  },
};

describe("save_host 의 host", () => {
  // 전에는 hostname 이 없으면 내부 오류(Cannot read properties of undefined)를 그대로 돌려줬다. 모든 종류가 그랬다.
  it.each(hostKinds)("%s: 가장 작은 입력은 받고, 빠진 필수 칸은 이름을 대며 거절한다", (kind) => {
    expect(host(kind, smallest[kind]).fields).toEqual(smallest[kind]);
    for (const key of Object.keys(smallest[kind])) {
      if (kind === "serial") continue; // 전송 방식에 따라 다르다 — 저장할 모양에서 함께 본다.
      const { [key]: _left, ...rest } = smallest[kind];
      expect(refused(() => host(kind, rest)), key).toContain(`host.${key} is required for ${kind} hosts`);
    }
  });

  it("빠진 필수 칸이 여럿이면 한 번에 알린다", () => {
    expect(refused(() => host("aws-ec2", {}))).toBe(
      "host.awsProfileName: host.awsProfileName is required for aws-ec2 hosts, and so are host.awsRegion, host.awsInstanceId.",
    );
  });

  it("고칠 때는 바꿀 칸만 돌려주고, 주지 않은 필수 칸은 묻지 않는다", () => {
    const current = { kind: "ssh", hostname: "web.internal", port: 22 };
    expect(host("ssh", { port: 2222 }, current)).toEqual({ fields: { port: 2222 }, secrets: {} });
    expect(host("ssh", {}, current)).toEqual({ fields: {}, secrets: {} });
    // 필수 칸을 비울 수는 없다.
    expect(refused(() => host("ssh", { hostname: "  " }, current))).toBe("host.hostname: host.hostname must not be empty.");
  });

  it.each([
    ["ssh", { hostname: null }, "host.hostname must be a string"],
    ["ssh", { hostname: 5 }, "host.hostname must be a string"],
    ["ssh", { port: "22" }, "host.port must be a number from 1 to 65535"],
    ["ssh", { port: 0 }, "host.port must be a number from 1 to 65535"],
    ["ssh", { port: 22.5 }, "host.port must be a number from 1 to 65535"],
    ["ssh", { authType: "passwd" }, "host.authType must be one of password"],
    ["ssh", { username: null }, "host.username must be a string"],
    ["ssh", { label: 3 }, "host.label must be a string"],
    ["ssh", { groupName: 3 }, "host.groupName must be a string"],
    ["ssh", { tags: "prod" }, "host.tags must be a list"],
    ["ssh", { tags: ["prod", ""] }, "host.tags[1] must not be empty"],
    ["ssh", { terminalThemeId: "dracula" }, "is not a Dolgate terminal theme"],
    ["ssh", { useMosh: "yes" }, "host.useMosh must be true or false"],
    ["ssh", { jumpHostIds: "h1" }, "host.jumpHostIds must be a list"],
    ["ssh", { startupCommand: "ls" }, "host.startupCommand must be {"],
    ["ssh", { startupCommand: { type: "command", command: " " } }, "host.startupCommand must be {"],
    ["ssh", { env: { A: "1" } }, "host.env must be a list"],
    ["ssh", { env: [{ key: "1A", value: "x" }] }, "host.env[0].key must be a variable name"],
    ["ssh", { env: [{ key: "A", value: "x\ny" }] }, "host.env[0].value must be a single line"],
    ["ssh", { password: "" }, "host.password must not be empty"],
    ["ssh", { password: null }, "host.password must be a string"],
    ["ssh", { credentialId: " " }, "host.credentialId must be a credentialId"],
    ["serial", { baudRate: 0 }, "host.baudRate must be a positive number"],
    ["serial", { stopBits: 3 }, "host.stopBits must be one of 1, 1.5, 2"],
    ["rdp", { colorDepth: 24 }, "host.colorDepth must be one of 16, 32"],
    ["rdp", { awsSsm: { region: "r" } }, "host.awsSsm.profileName is required"],
    ["vnc", { imageQuality: "best" }, "host.imageQuality must be one of lossless"],
    ["aws-ec2", { awsSshPort: 70000 }, "host.awsSshPort must be a number from 1 to 65535"],
  ] as const)("%s 의 틀린 값 %j 는 어느 칸이 왜 틀렸는지 알린다", (kind, given, message) => {
    expect(refused(() => host(kind, given, {}))).toContain(message);
  });

  it("그 종류가 받지 않는 칸은 말없이 버리지 않고 알린다", () => {
    expect(refused(() => host("ssh", { description: "x" }, {}))).toContain(
      "host.description is not a field of ssh hosts. They take kind, label",
    );
    // 다른 종류의 칸, 자격증명이 없는 종류에 준 비밀번호.
    expect(refused(() => host("ssh", { awsRegion: "x" }, {}))).toContain("not a field of ssh hosts");
    expect(refused(() => host("aws-ec2", { password: "x" }, {}))).toContain("not a field of aws-ec2 hosts");
    expect(refused(() => host("vnc", { privateKey: "x" }, {}))).toContain("not a field of vnc hosts");
    // 대신 무엇을 쓸지, 어디에 둘지.
    expect(refused(() => host("ssh", { privateKeyPath: "~/.ssh/id" }, {}))).toContain("PEM text in host.privateKey");
    expect(refused(() => host("ssh", { secretRef: "secret:1" }, {}))).toContain("Use host.credentialId");
    expect(refused(() => host("ssh", { vaultId: "personal" }, {}))).toContain("belongs next to host");
    expect(refused(() => host("ssh", { favorite: true }, {}))).toContain("set by Dolgate");
  });

  it("비밀값은 저장할 칸에 섞지 않고, 다듬지 않는다", () => {
    expect(
      host("ssh", { hostname: "a", username: "me", password: " pw ", privateKey: "PEM\n", passphrase: "p", certificate: "c" }),
    ).toEqual({
      fields: { hostname: "a", username: "me" },
      secrets: { password: " pw ", privateKeyPem: "PEM\n", passphrase: "p", certificateText: "c" },
    });
    // RDP·VNC 는 계정도 자격증명에 딸린다.
    expect(host("rdp", { hostname: "a", username: "admin", domain: "", password: "pw" })).toEqual({
      fields: { hostname: "a" },
      secrets: { username: "admin", domain: "", password: "pw" },
    });
  });

  describe("list_hosts 의 이름(address·group)", () => {
    it("hostname·groupName 으로 받는다 — 실제로 에이전트가 보낸 입력이다", () => {
      expect(
        host("ssh", { label: "test", group: "test", kind: "ssh", address: "192.0.2.1", port: 22, username: "test" }).fields,
      ).toEqual({ label: "test", groupName: "test", hostname: "192.0.2.1", port: 22, username: "test" });
      for (const kind of ["rdp", "vnc"] as const)
        expect(host(kind, { address: "10.0.0.1" }).fields).toEqual({ hostname: "10.0.0.1" });
    });

    it("정식 이름과 함께 오면 값이 같을 때만 받는다", () => {
      expect(host("ssh", { hostname: "a.internal", address: " a.internal " }).fields).toEqual({ hostname: "a.internal" });
      expect(refused(() => host("ssh", { hostname: "a", address: "b" }))).toContain(
        "host.address and host.hostname are the same setting, but their values differ",
      );
      expect(refused(() => host("ssh", { hostname: "a", groupName: "x", group: "y" }))).toContain("host.group and host.groupName");
    });

    // list_hosts 는 이 종류들의 address 에 사설 IP·장치 경로처럼 보여 주려고 고른 값을 넣는다. hostname 이 아니다.
    it.each([
      ["aws-ec2", "host.awsInstanceId"],
      ["aws-ecs", "host.awsEcsClusterArn"],
      ["warpgate-ssh", "host.warpgateSshHost"],
      ["serial", "host.devicePath"],
    ] as const)("%s 의 address 는 뜻이 달라 받지 않고 쓸 칸을 알린다", (kind, field) => {
      expect(refused(() => host(kind, { ...smallest[kind], address: "10.0.0.1" }))).toContain(field);
      // group 은 모든 종류에서 같은 뜻이다.
      expect(host(kind, { ...smallest[kind], group: "prod" }).fields.groupName).toBe("prod");
    });
  });

  it("get_host 가 보여 준 것을 그대로 되돌려 보내면 받고, 접속하며 정해지는 칸을 바꾸려 하면 거절한다", () => {
    const current = { kind: "rdp", hostname: "win", port: 3389, certificateFingerprint: "ab:cd", monitors: null, drivePath: null };
    expect(host("rdp", { ...current, port: 3390 }, current).fields).toEqual({ port: 3390 });
    expect(refused(() => host("rdp", { certificateFingerprint: "ff" }, current))).toContain("set by Dolgate");
    expect(refused(() => host("rdp", { hostname: "a", certificateFingerprint: "ff" }))).toContain("set by Dolgate");
  });

  // AWS 프로필을 지우면 그 프로필을 쓰던 호스트의 이름 칸이 빈다. 새로는 받지 않는 값이지만 이미 있는 호스트다.
  it("새로는 받지 않는 값도 이미 저장된 것과 같으면 막지 않는다", () => {
    const current = { kind: "aws-ec2", label: "app", awsProfileName: "", awsRegion: "r", awsInstanceId: "i-1" };
    expect(host("aws-ec2", { ...current, label: "api" }, current).fields).toEqual({ label: "api" });
    expect(refused(() => host("aws-ec2", { awsProfileName: "" }, { ...current, awsProfileName: "ops" }))).toContain(
      "host.awsProfileName must not be empty",
    );
    expect(refused(() => host("aws-ec2", current))).toContain("host.awsProfileName must not be empty");
    // 지금 값과 같아도 다른 이름으로 온 값과 어긋나면 어느 쪽인지 알 수 없다.
    expect(refused(() => host("ssh", { hostname: "a", address: "b" }, { hostname: "a" }))).toContain("their values differ");
  });

  it("null 이나 빈 글은 비울 수 있는 칸을 비운다", () => {
    expect(host("ssh", { groupName: "", tailnetId: null, tags: null, env: null, startupCommand: null, useMosh: null }, {}).fields).toEqual({
      groupName: null,
      tailnetId: null,
      tags: [],
      env: [],
      startupCommand: null,
      useMosh: null,
    });
  });
});

describe("port_forward 의 rule 과 snippet", () => {
  const rule = { label: "db", hostId: "h1", bindPort: 15432, targetHost: "db.internal", targetPort: 5432 };

  it("틀린 값과 다른 방식의 칸을 알린다(전에는 bindAddress 가 숫자면 말없이 127.0.0.1 로 저장했다)", () => {
    expect(readRuleInput(rule, null)).toEqual(rule);
    for (const [given, message] of [
      [{ ...rule, bindAddress: 0 }, "rule.bindAddress must be a string"],
      [{ ...rule, label: 3 }, "rule.label must be a string"],
      [{ ...rule, targetPort: "5432" }, "rule.targetPort must be a number"],
      [{ ...rule, transport: "udp" }, "rule.transport must be one of ssh"],
      [{ ...rule, localPort: 1 }, "rule.localPort is not a field of ssh rules"],
      [{ ...rule, serviceName: "api" }, "rule.serviceName is not a field of ssh rules"],
      [{ ...rule, mode: "dynamic" }, "rule.targetHost is not used when rule.mode is dynamic"],
      [{ transport: "aws-ssm", remoteHost: "db" }, "rule.remoteHost is only for rule.targetKind remote-host"],
      [{ transport: "container", bindAddress: "0.0.0.0" }, "rule.bindAddress is always 127.0.0.1"],
    ] as const)
      expect(refused(() => readRuleInput(given, null)), message).toContain(message);
  });

  it("목록에서 받은 규칙·스니펫을 되돌려 보내면 받고, 다른 규칙의 id 가 섞이면 거절한다", () => {
    const listed = { ...rule, ruleId: "r1", vaultId: "personal", transport: "ssh", mode: "local", bindAddress: "127.0.0.1" };
    expect(
      readRuleInput({ ...listed, bindPort: 1, hostLabel: "web", runtime: { status: "stopped" }, updatedAt: "t" }, listed),
    ).toEqual({ bindPort: 1 });
    expect(refused(() => readRuleInput({ ...listed, ruleId: "r2" }, listed))).toContain("belongs next to rule");
    expect(refused(() => readRuleInput(listed, null))).toContain("belongs next to rule");
    // 규칙의 볼트는 고르는 것이 아니라 호스트를 따른다.
    expect(refused(() => readRuleInput({ ...rule, vaultId: "team" }, null))).toContain("saved in its host's vault");
    // 방식을 바꾸며 앞 방식의 칸까지 되돌려 보내도 된다(저장할 때 그 방식의 칸만 남는다).
    const moved = { transport: "ecs-task", hostId: "c1", serviceName: "api", containerName: "app" };
    expect(readRuleInput({ ...listed, ...moved }, listed)).toEqual(moved);

    const snippet = { snippetId: "s1", vaultId: "personal", label: "up", command: "uptime", keyword: null };
    expect(readSnippetInput({ ...snippet, command: " ls \n" }, snippet)).toEqual({ command: " ls \n" });
    expect(refused(() => readSnippetInput({ ...snippet, vaultId: "team" }, snippet))).toContain("belongs next to snippet");
  });

  it("새 스니펫에는 이름과 명령이 있어야 하고, 모르는 칸은 알린다", () => {
    expect(refused(() => readSnippetInput({ command: "ls" }, null))).toContain("snippet.label is required");
    expect(refused(() => readSnippetInput({ label: "x" }, null))).toContain("snippet.command is required");
    expect(refused(() => readSnippetInput({ label: "x", command: ["ls"] }, null))).toContain("snippet.command must be a string");
    expect(refused(() => readSnippetInput({ name: "x", label: "x", command: "ls" }, null))).toContain("snippet.name is not a field");
    expect(readSnippetInput({ keyword: "" }, {})).toEqual({ keyword: null });
  });
});

// 에이전트가 보는 스키마(tools.json)와 여기의 검사가 갈라지지 않게 한다 — 스키마에 있는데 거절하거나, 받는데 알려 주지 않거나.
describe("tools.json 의 스키마", () => {
  type Schema = { description?: string; enum?: string[]; properties?: Record<string, Schema> };
  const catalog: { tools: Array<{ name: string; inputSchema: Schema }> } = JSON.parse(
    fs.readFileSync(path.resolve("../../services/ssh-core/cmd/dolgate-mcp/tools.json"), "utf8"),
  );
  const argument = (tool: string, key: string) =>
    catalog.tools.find((entry) => entry.name === tool)!.inputSchema.properties![key];

  it("host: 받는 칸을 모두 알리고(드문 칸은 설명에), 없는 칸은 알리지 않는다", () => {
    const schema = argument("save_host", "host");
    const accepted = new Set(hostKinds.flatMap(hostFieldNames));
    expect(Object.keys(schema.properties!).filter((key) => !accepted.has(key))).toEqual([]);
    const told = (key: string) => key in schema.properties! || new RegExp(`\\b${key}\\b`).test(schema.description!);
    // get_host 로 보고 고치면 되는 칸 — 스키마를 늘리지 않으려고 알리지 않는다(save_host 의 설명이 받는다고 적는다).
    expect([...accepted].filter((key) => !told(key)).sort()).toEqual(
      [
        "awsAvailabilityZone",
        "awsInstanceName",
        "awsPlatform",
        "awsPrivateIp",
        "awsProfileId",
        "awsSsm",
        "awsSsmServerProxyEnabled",
        "awsState",
        "colorDepth",
        "dataBits",
        "drives",
        "flowControl",
        "jumpHostId",
        "localEcho",
        "localLineEditing",
        "parity",
        "stopBits",
        "terminalThemeId",
        "transmitLineEnding",
      ].sort(),
    );
    expect(schema.properties!.kind.enum).toEqual(hostKinds);
    expect(schema.properties!.authType.enum).toEqual(HOST_AUTH_TYPES);
    for (const transport of schema.properties!.transport.enum!)
      expect(refused(() => host("serial", { transport }, {})), transport).toBeNull();
  });

  it("rule 과 snippet: 받는 칸과 같고, 고를 수 있는 값은 모두 받는다", () => {
    const rule = argument("port_forward", "rule").properties!;
    expect(new Set(Object.keys(rule))).toEqual(new Set(transports.flatMap(ruleFieldNames)));
    for (const [key, schema] of Object.entries(rule))
      for (const value of schema.enum ?? []) {
        const transport = key === "transport" ? value : transports.find((t) => ruleFieldNames(t).includes(key))!;
        expect(refused(() => readRuleInput({ transport, [key]: value }, null)), `${key} ${value}`).toBeNull();
      }
    expect(Object.keys(argument("snippet", "snippet").properties!)).toEqual(snippetFieldNames);
  });
});
