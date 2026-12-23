// save_host·port_forward·snippet 이 받는 묶음 인자(host·rule·snippet)의 검사.
//
// 에이전트가 보낸 JSON 은 칸 이름도 자료형도 믿을 수 없다. 저장 함수는 검사를 마친 화면의 입력을 받는다고 보고 만든 것이라,
// 그대로 넘기면 내부 오류로 죽거나(hostname 없이 .trim()) 모르는 칸과 틀린 값이 말없이 버려진 채 저장됐다고 답한다. 여기서
// 칸마다 보고 어느 칸이 왜 틀렸는지 알린다.
//
// 칸 이름과 고를 수 있는 값은 에이전트가 보는 스키마(services/ssh-core/cmd/dolgate-mcp/tools.json)와 맞춘다 —
// save-input.test.ts 가 둘을 견준다.

import { isDeepStrictEqual } from "node:util";
import {
  HOST_AUTH_TYPES,
  MAX_HOST_ENV_VARS,
  MAX_HOST_STARTUP_COMMAND_LENGTH,
  type HostKind,
  type HostSecretInput,
} from "@shared";
import { isTerminalThemeId } from "../state-storage";
import { Fault } from "./operations";

type Fields = Record<string, unknown>;

/** 칸 하나가 틀렸다. 저장하지 않았으니 그 칸만 고쳐 다시 부르면 된다(요청 번호는 이미 쓴 것이라 새로 만든다). */
export function badField(field: string, problem: string, nextStep?: string): never {
  throw new Fault("invalid_arguments", {
    field,
    message: `${field} ${problem}`,
    nextStep: nextStep ?? `Nothing was saved. Correct ${field} and try again with a new requestId.`,
  });
}

/** 칸 하나의 검사 — 저장할 값을 돌려주거나 badField 를 던진다. */
type Reader = (value: unknown, field: string) => unknown;

const isObject = (value: unknown): value is Fields =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * 에이전트가 준 칸 중 지금 값과 다른 것. 같은 칸은 get_host 나 목록이 보여 준 것을 그대로 되돌려 보낸 것이라 주지 않은 것과
 * 같다 — 새로는 받지 않는 값이어도(AWS 프로필을 지운 호스트의 빈 프로필 이름 등) 다른 칸을 고치는 것을 막지 않는다.
 */
const changedFields = (given: Fields, current: Fields | null) =>
  Object.entries(given).filter(
    ([key, value]) =>
      value !== undefined &&
      !(current && Object.hasOwn(current, key) && isDeepStrictEqual(value ?? null, current[key] ?? null)),
  );

const text: Reader = (value, field) =>
  typeof value === "string" && !value.includes("\0") ? value.trim() : badField(field, "must be a string.");
const filled: Reader = (value, field) =>
  text(value, field) || badField(field, "must not be empty.");
/** 비울 수 있는 글 — null 이나 빈 글이면 비운다. */
const clearable: Reader = (value, field) => (value === null ? null : text(value, field) || null);
const port: Reader = (value, field) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535
    ? value
    : badField(field, "must be a number from 1 to 65535.");
/** 켜고 끄는 칸. null 은 기본값으로 되돌린다. */
const flag: Reader = (value, field) =>
  value === null || typeof value === "boolean" ? value : badField(field, "must be true or false.");
const orNull =
  (read: Reader): Reader =>
  (value, field) =>
    value === null ? null : read(value, field);
const oneOf =
  (allowed: readonly (string | number)[]): Reader =>
  (value, field) =>
    (allowed as readonly unknown[]).includes(value)
      ? value
      : badField(field, `must be one of ${allowed.join(", ")}.`);
const listOf =
  (read: Reader, what: string): Reader =>
  (value, field) =>
    value === null
      ? []
      : Array.isArray(value)
        ? value.map((entry, index) => read(entry, `${field}[${index}]`))
        : badField(field, `must be a list of ${what}.`);

const theme: Reader = (value, field) =>
  value === null || isTerminalThemeId(value)
    ? value
    : badField(field, "is not a Dolgate terminal theme. Leave it out, or copy it from get_host of another host.");

const startupCommand: Reader = (value, field) => {
  if (value === null) return null;
  if (isObject(value)) {
    const { type, command, snippetId } = value;
    if (type === "command" && typeof command === "string" && command.trim())
      return command.length <= MAX_HOST_STARTUP_COMMAND_LENGTH
        ? { type, command }
        : badField(`${field}.command`, `must be at most ${MAX_HOST_STARTUP_COMMAND_LENGTH} characters.`);
    if (type === "snippet" && typeof snippetId === "string" && snippetId.trim())
      return { type, snippetId: snippetId.trim() };
  }
  return badField(
    field,
    'must be {"type":"command","command":"..."}, {"type":"snippet","snippetId":"..."}, or null for none.',
  );
};

const env: Reader = (value, field) => {
  if (value === null) return [];
  if (!Array.isArray(value)) return badField(field, 'must be a list such as [{"key":"NAME","value":"text"}].');
  if (value.length > MAX_HOST_ENV_VARS) return badField(field, `must have at most ${MAX_HOST_ENV_VARS} entries.`);
  return value.map((entry: unknown, index) => {
    const at = `${field}[${index}]`;
    if (!isObject(entry) || typeof entry.key !== "string" || typeof entry.value !== "string")
      return badField(at, "must have a string key and a string value.");
    const key = entry.key.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      return badField(`${at}.key`, "must be a variable name (letters, digits and _, not starting with a digit).");
    if (/[\r\n]/.test(entry.value)) return badField(`${at}.value`, "must be a single line.");
    return { key, value: entry.value };
  });
};

/** 이름 있는 칸들로 된 객체. optional 에 든 칸은 없어도 된다. */
const shape =
  (readers: Record<string, Reader>, optional: readonly string[] = []): Reader =>
  (value, field) => {
    if (!isObject(value)) return badField(field, `must be an object with ${Object.keys(readers).join(", ")}.`);
    for (const key of Object.keys(value))
      if (!Object.hasOwn(readers, key))
        badField(`${field}.${key}`, `is not one of its fields (${Object.keys(readers).join(", ")}).`);
    return Object.fromEntries(
      Object.entries(readers)
        .filter(([key]) => value[key] !== undefined || !optional.includes(key))
        .map(([key, read]) => [
          key,
          value[key] === undefined ? badField(`${field}.${key}`, "is required.") : read(value[key], `${field}.${key}`),
        ]),
    );
  };

export const hostKinds: readonly HostKind[] = [
  "ssh",
  "aws-ec2",
  "aws-ecs",
  "warpgate-ssh",
  "serial",
  "rdp",
  "vnc",
];

const common = { label: text, groupName: clearable, tags: listOf(filled, "tag names"), terminalThemeId: theme };

/** 종류마다 받는 칸. filled·required 인 칸은 새로 만들 때 꼭 있어야 한다(requiredOf). */
const hostFields: Record<HostKind, Record<string, Reader>> = {
  ssh: {
    ...common,
    hostname: filled,
    port,
    username: text,
    authType: oneOf(HOST_AUTH_TYPES),
    tailnetId: clearable,
    jumpHostIds: listOf(filled, "hostIds, first hop first"),
    // 한 홉만 두던 때의 칸. get_host 가 아직 보여 줘서 되돌려 보내기도 한다.
    jumpHostId: clearable,
    startupCommand,
    env,
    useMosh: flag,
    agentForwarding: flag,
  },
  "aws-ec2": {
    ...common,
    awsProfileId: clearable,
    awsProfileName: filled,
    awsRegion: filled,
    awsInstanceId: filled,
    awsInstanceName: clearable,
    awsAvailabilityZone: clearable,
    awsPlatform: clearable,
    awsPrivateIp: clearable,
    awsState: clearable,
    awsSshUsername: clearable,
    awsSshPort: orNull(port),
    awsSsmServerProxyEnabled: (value, field) => flag(value, field) ?? false,
    startupCommand,
    agentForwarding: flag,
  },
  "aws-ecs": {
    ...common,
    awsProfileId: clearable,
    awsProfileName: filled,
    awsRegion: filled,
    awsEcsClusterArn: filled,
    awsEcsClusterName: filled,
  },
  "warpgate-ssh": {
    ...common,
    warpgateBaseUrl: filled,
    warpgateSshHost: filled,
    warpgateSshPort: port,
    warpgateTargetId: filled,
    warpgateTargetName: filled,
    warpgateUsername: filled,
    startupCommand,
  },
  serial: {
    ...common,
    transport: oneOf(["local", "raw-tcp", "rfc2217"]),
    devicePath: clearable,
    host: clearable,
    port: orNull(port),
    baudRate: (value, field) =>
      typeof value === "number" && Number.isInteger(value) && value >= 1
        ? value
        : badField(field, "must be a positive number such as 115200."),
    dataBits: oneOf([5, 6, 7, 8]),
    parity: oneOf(["none", "odd", "even", "mark", "space"]),
    stopBits: oneOf([1, 1.5, 2]),
    flowControl: oneOf(["none", "xon-xoff", "rts-cts", "dsr-dtr"]),
    transmitLineEnding: oneOf(["none", "cr", "lf", "crlf"]),
    localEcho: flag,
    localLineEditing: flag,
  },
  rdp: {
    ...common,
    hostname: filled,
    port,
    tailnetId: clearable,
    adminSession: flag,
    useAllMonitors: flag,
    audioEnabled: flag,
    microphoneEnabled: flag,
    cameraEnabled: flag,
    clipboardEnabled: flag,
    colorDepth: orNull(oneOf([16, 32])),
    awsSsm: orNull(
      shape({ profileId: clearable, profileName: filled, region: filled, instanceId: filled }, ["profileId"]),
    ),
    drives: orNull(listOf(shape({ path: filled, readOnly: flag }, ["readOnly"]), "shared folders")),
  },
  vnc: {
    ...common,
    hostname: filled,
    port,
    tailnetId: clearable,
    sshTunnelHostId: clearable,
    shared: flag,
    viewOnly: flag,
    imageQuality: orNull(oneOf(["lossless", "balanced", "fast"])),
  },
};

/** 새로 만들 때 꼭 있어야 하는 칸(시리얼은 전송 방식에 따라 다르다 — requireSerialTarget). */
const requiredHostFields: Record<HostKind, readonly string[]> = {
  ssh: ["hostname"],
  rdp: ["hostname"],
  vnc: ["hostname"],
  "aws-ec2": ["awsProfileName", "awsRegion", "awsInstanceId"],
  "aws-ecs": ["awsProfileName", "awsRegion", "awsEcsClusterArn", "awsEcsClusterName"],
  "warpgate-ssh": [
    "label",
    "warpgateBaseUrl",
    "warpgateSshHost",
    "warpgateSshPort",
    "warpgateTargetId",
    "warpgateTargetName",
    "warpgateUsername",
  ],
  serial: [],
};

/** 자격증명 칸 → 비밀 저장소에 넣을 이름. RDP·VNC 는 계정도 자격증명에 딸린다(SSH 의 username 은 호스트의 칸이다). */
const secretFields: Partial<Record<HostKind, Record<string, keyof HostSecretInput>>> = {
  ssh: {
    password: "password",
    passphrase: "passphrase",
    privateKey: "privateKeyPem",
    certificate: "certificateText",
  },
  rdp: { username: "username", domain: "domain", password: "password" },
  vnc: { username: "username", domain: "domain", password: "password" },
};
/** 비워 두면 안 되는 비밀값 — 지금 것을 그대로 두려면 칸을 빼야 한다. */
const secretMayBeEmpty = new Set(["username", "domain"]);

/** list_hosts 가 쓰는 이름 → save_host 의 이름. 값의 뜻이 같아 save_host 에서도 받는다. */
const listingNames = { address: "hostname", group: "groupName" } as const;
/** address 가 hostname 이 아닌 종류 — list_hosts 의 address 는 보여 주려고 고른 값이라 저장할 칸이 따로 있다. */
const addressFields: Partial<Record<HostKind, string>> = {
  "aws-ec2": "host.awsInstanceId",
  "aws-ecs": "host.awsEcsClusterArn",
  "warpgate-ssh": "host.warpgateSshHost",
  serial: "host.devicePath, or host.host and host.port",
};

/** get_host 가 보여 주지만 접속하며 정해지거나 이제 쓰지 않아 여기서 바꿀 수 없는 칸. */
const readOnlyHostFields: Partial<Record<HostKind, readonly string[]>> = {
  rdp: ["certificateFingerprint", "drivePath", "driveReadOnly", "monitors"],
  "aws-ec2": ["awsSshMetadataStatus", "awsSshMetadataError"],
};

/** 자주 잘못 넣는 칸에 대신 무엇을 쓸지. */
const hostFieldHints: Record<string, string> = {
  privateKeyPath: "is not accepted. Give the key's PEM text in host.privateKey, or a saved one in host.credentialId.",
  certificatePath: "is not accepted. Give the certificate's text in host.certificate, or a saved one in host.credentialId.",
  secretRef: "is not accepted. Use host.credentialId from list_credentials.",
  hostId: "belongs next to host, not inside it.",
  vaultId: "belongs next to host, not inside it.",
  requestId: "belongs next to host, not inside it.",
  ...Object.fromEntries(
    ["id", "createdAt", "updatedAt", "favorite", "detectedOs"].map((key) => [
      key,
      "is set by Dolgate and cannot be given.",
    ]),
  ),
};

/** 그 종류가 받는 칸 이름(자격증명 칸까지). */
export function hostFieldNames(kind: HostKind): string[] {
  return [
    "kind",
    ...Object.keys(hostFields[kind]),
    ...Object.keys(secretFields[kind] ?? {}).filter((key) => !Object.hasOwn(hostFields[kind], key)),
    ...(secretFields[kind] ? ["credentialId"] : []),
  ];
}

/** 에이전트가 고른 그룹 경로(groupName, 또는 list_hosts 의 이름 group). 주지 않았으면 빈 목록이다. */
export function givenGroups(host: Fields | undefined): unknown[] {
  return ["groupName", "group"].filter((key) => !!host && Object.hasOwn(host, key)).map((key) => host![key]);
}

export interface HostInput {
  /** 저장할 칸(바꿀 것만). */
  fields: Fields;
  secrets: HostSecretInput;
  credentialId?: string;
}

/**
 * save_host 의 host 를 읽는다. current 는 고칠 호스트의 지금 값(새로 만들면 null)이다. 바꿀 칸만 돌려주므로 나머지는 부르는
 * 쪽이 지금 값을 그대로 둔다.
 */
export function readHostInput(kind: HostKind, given: Fields, current: Fields | null): HostInput {
  const { kind: _kind, ...input } = given;
  const readers = hostFields[kind];
  for (const [alias, name] of Object.entries(listingNames)) {
    if (input[alias] === undefined || !Object.hasOwn(readers, name)) continue;
    const value = readers[name](input[alias], `host.${alias}`);
    delete input[alias];
    if (input[name] !== undefined && readers[name](input[name], `host.${name}`) !== value)
      badField(
        `host.${alias}`,
        `and host.${name} are the same setting, but their values differ. Give only host.${name}.`,
      );
    input[name] = value;
  }

  const result: HostInput = { fields: {}, secrets: {} };
  const secrets = secretFields[kind] ?? {};
  for (const [key, value] of changedFields(input, current)) {
    const field = `host.${key}`;
    if (key === "credentialId" && secretFields[kind]) {
      if (typeof value !== "string" || !value.trim())
        badField(field, "must be a credentialId from list_credentials.");
      result.credentialId = (value as string).trim();
    } else if (Object.hasOwn(secrets, key)) {
      if (typeof value !== "string") badField(field, "must be a string.");
      // 비밀값은 다듬지 않는다(앞뒤 공백도 값이다).
      if (!(value as string) && !secretMayBeEmpty.has(key))
        badField(field, "must not be empty. Leave it out to keep the saved one.");
      result.secrets[secrets[key]] = value as never;
    } else if (Object.hasOwn(readers, key)) {
      result.fields[key] = readers[key](value, field);
    } else if (readOnlyHostFields[kind]?.includes(key)) {
      badField(field, "is set by Dolgate and cannot be changed here.");
    } else if (key === "address") {
      badField(field, `is how list_hosts shows this host. For ${kind} hosts set ${addressFields[kind]}.`);
    } else {
      badField(
        field,
        hostFieldHints[key] ?? `is not a field of ${kind} hosts. They take ${hostFieldNames(kind).join(", ")}.`,
      );
    }
  }
  if (!current) {
    // 빠진 것을 한 번에 알린다 — 하나씩 알리면 칸 수만큼 다시 부른다.
    const missing = requiredHostFields[kind].filter((key) => !result.fields[key]).map((key) => "host." + key);
    if (missing.length)
      badField(
        missing[0],
        `is required for ${kind} hosts` + (missing.length > 1 ? `, and so are ${missing.slice(1).join(", ")}.` : "."),
        `Nothing was saved. Provide ${missing.join(", ")} and try again with a new requestId.`,
      );
  }
  return result;
}

/** 저장할 모양(지금 값에 바꿀 칸을 덮은 것)에서 함께 봐야 하는 칸들. touched 는 바꿀 칸이다. */
export function checkHostTogether(draft: Fields, touched: ReadonlySet<string>, creating: boolean) {
  const any = (...keys: string[]) => creating || keys.some((key) => touched.has(key));
  if (draft.kind === "serial" && any("transport", "devicePath", "host", "port")) {
    const local = draft.transport === "local";
    for (const key of local ? ["devicePath"] : ["host", "port"])
      if (!draft[key]) badField(`host.${key}`, `is required when host.transport is ${draft.transport}.`);
    // 저장소가 다른 방식의 칸을 버린다 — 준 것이 말없이 사라지지 않게 알린다.
    for (const key of local ? ["host", "port"] : ["devicePath"])
      if (touched.has(key) && draft[key]) badField(`host.${key}`, `is not used when host.transport is ${draft.transport}.`);
  }
  if (draft.kind === "ssh" && draft.useMosh === true && (draft.jumpHostIds as unknown[] | null)?.length && any("useMosh", "jumpHostIds", "jumpHostId"))
    badField("host.useMosh", "cannot be true with jump hosts: mosh connects directly.");
  if (draft.kind === "vnc" && draft.sshTunnelHostId && draft.tailnetId && any("sshTunnelHostId", "tailnetId"))
    badField("host.sshTunnelHostId", "cannot be combined with host.tailnetId. Give one and set the other to null.");
}

export const transports = ["ssh", "aws-ssm", "ecs-task", "container"] as const;
export type Transport = (typeof transports)[number];

const ruleCommon = {
  label: filled,
  hostId: filled,
  transport: oneOf(transports),
  bindAddress: filled,
  // 0(빈 포트 아무거나)을 받는 방식은 checkPortForwardDraft 가 가른다.
  bindPort: ((value, field) => (value === 0 ? 0 : port(value, field))) as Reader,
};
/** 전송 방식마다 받는 칸. */
const ruleFields: Record<Transport, Record<string, Reader>> = {
  ssh: {
    ...ruleCommon,
    mode: oneOf(["local", "remote", "dynamic"]),
    targetHost: clearable,
    targetPort: orNull(port),
  },
  "aws-ssm": {
    ...ruleCommon,
    targetKind: oneOf(["instance-port", "remote-host"]),
    targetPort: port,
    remoteHost: clearable,
  },
  "ecs-task": { ...ruleCommon, serviceName: filled, containerName: filled, targetPort: port },
  container: {
    ...ruleCommon,
    containerId: filled,
    containerName: text,
    containerRuntime: oneOf(["docker", "podman"]),
    networkName: filled,
    targetPort: port,
  },
};
/** 전송 방식마다 쓸 수 있는 호스트의 종류(규칙 편집 창이 고르게 하는 것과 같다). */
export const transportHosts: Record<Transport, readonly HostKind[]> = {
  ssh: ["ssh"],
  "aws-ssm": ["aws-ec2"],
  "ecs-task": ["aws-ecs"],
  container: ["ssh", "aws-ec2", "warpgate-ssh"],
};

export function ruleFieldNames(transport: Transport): string[] {
  return Object.keys(ruleFields[transport]);
}

/** 목록이 규칙·스니펫에 붙여 보여 주는 정보 — 목록을 부를 때마다 달라질 수 있어 되돌려 보내면 그냥 뺀다. */
const listedOnly = new Set(["hostLabel", "runtime", "createdAt", "updatedAt"]);

/** port_forward save 의 rule 을 읽는다. current 는 고칠 규칙(목록이 보여 주는 모양, 새로 만들면 null)이다. 바꿀 칸만 돌려준다. */
export function readRuleInput(given: Fields, current: Fields | null): Fields {
  const transport = oneOf(transports)(given.transport ?? current?.transport ?? "ssh", "rule.transport") as Transport;
  const readers = ruleFields[transport];
  const fields: Fields = {};
  for (const [key, value] of changedFields(given, current)) {
    if (listedOnly.has(key)) continue;
    if (Object.hasOwn(readers, key)) fields[key] = readers[key](value, `rule.${key}`);
    else if (key === "ruleId") badField("rule.ruleId", "belongs next to rule, not inside it.");
    else if (key === "vaultId") badField("rule.vaultId", "cannot be given: a rule is saved in its host's vault.");
    else
      badField(
        `rule.${key}`,
        `is not a field of ${transport} rules. They take ${ruleFieldNames(transport).join(", ")}.`,
      );
  }
  if ((transport === "ecs-task" || transport === "container") && ![undefined, "127.0.0.1"].includes(fields.bindAddress as string))
    badField("rule.bindAddress", `is always 127.0.0.1 for ${transport} rules. Leave it out.`);
  const merged: Fields = { ...current, ...fields };
  if (transport === "ssh" && merged.mode === "dynamic" && (fields.targetHost || fields.targetPort))
    badField(fields.targetHost ? "rule.targetHost" : "rule.targetPort", "is not used when rule.mode is dynamic. Leave it out.");
  if (transport === "aws-ssm" && (merged.targetKind ?? "instance-port") === "instance-port" && fields.remoteHost)
    badField("rule.remoteHost", "is only for rule.targetKind remote-host.");
  return fields;
}

const snippetReaders: Record<string, Reader> = {
  label: filled,
  // 명령은 다듬지 않는다(여러 줄이거나 앞뒤 공백에 뜻이 있을 수 있다).
  command: (value, field) =>
    typeof value !== "string"
      ? badField(field, "must be a string.")
      : value.trim()
        ? value
        : badField(field, "must not be empty."),
  keyword: clearable,
};
export const snippetFieldNames = Object.keys(snippetReaders);

/** snippet save 의 snippet 을 읽는다(바꿀 칸만). 새로 만들면 이름과 명령이 있어야 한다. */
export function readSnippetInput(given: Fields, current: Fields | null): Fields {
  const fields: Fields = {};
  for (const [key, value] of changedFields(given, current)) {
    if (listedOnly.has(key)) continue;
    if (Object.hasOwn(snippetReaders, key)) fields[key] = snippetReaders[key](value, `snippet.${key}`);
    else if (key === "snippetId" || key === "vaultId")
      badField(`snippet.${key}`, "belongs next to snippet, not inside it.");
    else badField(`snippet.${key}`, `is not a field of snippets. They take ${snippetFieldNames.join(", ")}.`);
  }
  if (!current)
    for (const key of ["label", "command"])
      if (fields[key] === undefined) badField(`snippet.${key}`, "is required.");
  return fields;
}
