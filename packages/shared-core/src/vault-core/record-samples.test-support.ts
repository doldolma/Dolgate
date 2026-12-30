/*
 * 종류마다 모든 칸이 찬 기록(RECORD_SAMPLES)과, 그것으로 보는 것(SAMPLE_CHECKS). 기록 곳곳에 이 앱이 모르는 칸을 끼워 넣고, 아는 칸을
 * 하나씩 모두 고치고 비우고 채운다.
 *
 * Full 로 적어 두었으므로 모델에 칸이 늘면 여기가 컴파일되지 않는다 — 새 칸도 저절로 시험에 든다.
 */
import type { McpHostRuleRecord } from "../mcp-host-access";
import type {
  AwsEc2HostRecord,
  AwsEcsHostRecord,
  AwsSsmPortForwardRuleRecord,
  ContainerPortForwardRuleRecord,
  EcsTaskPortForwardRuleRecord,
  GroupRecord,
  KnownHostRecord,
  LinkedDnsOverrideRecord,
  ManagedAwsProfilePayload,
  ManagedSecretPayload,
  PersonalHistorySettingsRecord,
  RdpHostRecord,
  SavedWorkspaceRecord,
  SerialHostRecord,
  SnippetRecord,
  SshHostRecord,
  SshPortForwardRuleRecord,
  StaticDnsOverrideRecord,
  TailnetPayload,
  TerminalPreferencesRecord,
  VncHostRecord,
  WarpgateSshHostRecord,
} from "../models";
import type { TeamHostPrefsRecord, TeamWorkspacePrefsRecord } from "../team-member-prefs";
import type { ChangeLog } from "../vault-changes";
import { mergeJson, type JsonMergeOptions } from "./json-merge";

/** 고를 수 있는 칸까지 빠짐없이, 빈 값 없이. */
type Full<T> = { [Name in keyof T]-?: NonNullable<T[Name]> };
type Rules = Pick<JsonMergeOptions, "itemKeys" | "together">;

const TIMES = { createdAt: "2026-01-02T03:04:05.000Z", updatedAt: "2026-06-07T08:09:10.000Z" };

const HOST = {
  id: "host-1",
  label: "운영 서버",
  groupName: "회사/운영",
  tags: ["prod", "서울"],
  terminalThemeId: "dolssh-dark" as const,
  favorite: true,
  detectedOs: { id: "ubuntu", like: "debian", prettyName: "Ubuntu 24.04" },
  notes: { text: "재시작 전에 알릴 것", agentEdit: true },
  ...TIMES,
};

const ssh = {
  ...HOST,
  kind: "ssh",
  tailnetId: "tailnet-1",
  hostname: "10.0.0.1",
  port: 22,
  username: "ubuntu",
  authType: "privateKey",
  privateKeyPath: "/keys/id",
  certificatePath: "/keys/id-cert.pub",
  secretRef: "secret:1",
  jumpHostId: "host-2",
  jumpHostIds: ["host-2", "host-3"],
  startupCommand: { type: "command", command: "tmux a" },
  useMosh: true,
  agentForwarding: true,
  env: [
    { key: "LANG", value: "ko_KR.UTF-8" },
    { key: "TZ", value: "Asia/Seoul" },
  ],
} satisfies Full<SshHostRecord>;

const ec2 = {
  ...HOST,
  kind: "aws-ec2",
  awsProfileId: "profile-1",
  awsProfileName: "prod",
  awsRegion: "ap-northeast-2",
  awsInstanceId: "i-0123456789",
  awsAvailabilityZone: "ap-northeast-2a",
  awsInstanceName: "web-1",
  awsPlatform: "linux",
  awsPrivateIp: "10.0.1.1",
  awsState: "running",
  awsSshUsername: "ec2-user",
  awsSshPort: 22,
  awsSshMetadataStatus: "ready",
  awsSshMetadataError: "없음",
  awsSsmServerProxyEnabled: true,
  agentForwarding: true,
  startupCommand: { type: "snippet", snippetId: "snippet-1" },
} satisfies Full<AwsEc2HostRecord>;

const ecs = {
  ...HOST,
  kind: "aws-ecs",
  awsProfileId: "profile-1",
  awsProfileName: "prod",
  awsRegion: "ap-northeast-2",
  awsEcsClusterArn: "arn:aws:ecs:ap-northeast-2:000000000000:cluster/main",
  awsEcsClusterName: "main",
} satisfies Full<AwsEcsHostRecord>;

const warpgate = {
  ...HOST,
  kind: "warpgate-ssh",
  warpgateBaseUrl: "https://gate.example.test",
  warpgateSshHost: "gate.example.test",
  warpgateSshPort: 2222,
  warpgateTargetId: "target-1",
  warpgateTargetName: "web",
  warpgateUsername: "admin",
  startupCommand: { type: "command", command: "htop" },
} satisfies Full<WarpgateSshHostRecord>;

const serial = {
  ...HOST,
  kind: "serial",
  transport: "raw-tcp",
  devicePath: "/dev/ttyUSB0",
  host: "10.0.0.9",
  port: 4001,
  baudRate: 115200,
  dataBits: 7,
  parity: "even",
  stopBits: 2,
  flowControl: "rts-cts",
  transmitLineEnding: "crlf",
  localEcho: true,
  localLineEditing: true,
} satisfies Full<SerialHostRecord>;

const rdp = {
  ...HOST,
  kind: "rdp",
  hostname: "10.0.0.2",
  port: 3389,
  secretRef: "secret:2",
  certificateFingerprint: "AA:BB",
  drives: [
    { path: "/Users/me/공유", readOnly: true },
    { path: "/tmp", readOnly: true },
  ],
  drivePath: "/old",
  driveReadOnly: true,
  adminSession: true,
  monitors: [
    { id: 1, label: "왼쪽", width: 1920, height: 1080 },
    { id: 2, label: "오른쪽", width: 2560, height: 1440 },
  ],
  useAllMonitors: true,
  audioEnabled: false,
  microphoneEnabled: true,
  cameraEnabled: true,
  clipboardEnabled: false,
  colorDepth: 16,
  tailnetId: "tailnet-1",
  awsSsm: { profileId: "profile-1", profileName: "prod", region: "ap-northeast-2", instanceId: "i-1" },
} satisfies Full<RdpHostRecord>;

const vnc = {
  ...HOST,
  kind: "vnc",
  hostname: "10.0.0.3",
  port: 5900,
  secretRef: "secret:3",
  shared: false,
  viewOnly: true,
  tailnetId: "tailnet-1",
  sshTunnelHostId: "host-1",
  imageQuality: "fast",
} satisfies Full<VncHostRecord>;

const group = {
  id: "group-1",
  name: "운영",
  path: "회사/운영",
  parentPath: "회사",
  sortRank: 3,
  notes: { text: "그룹 메모", agentEdit: true },
  ...TIMES,
} satisfies Full<GroupRecord>;

const FORWARD = { id: "forward-1", label: "DB", hostId: "host-1", bindPort: 15432, ...TIMES };

const sshForward = {
  ...FORWARD,
  transport: "ssh",
  mode: "local",
  bindAddress: "127.0.0.1",
  targetHost: "db.internal",
  targetPort: 5432,
} satisfies Full<SshPortForwardRuleRecord>;

const ssmForward = {
  ...FORWARD,
  transport: "aws-ssm",
  bindAddress: "127.0.0.1",
  targetKind: "remote-host",
  targetPort: 5432,
  remoteHost: "db.internal",
} satisfies Full<AwsSsmPortForwardRuleRecord>;

const ecsForward = {
  ...FORWARD,
  transport: "ecs-task",
  bindAddress: "127.0.0.1",
  serviceName: "api",
  containerName: "app",
  targetPort: 8080,
} satisfies Full<EcsTaskPortForwardRuleRecord>;

const containerForward = {
  ...FORWARD,
  transport: "container",
  bindAddress: "127.0.0.1",
  containerId: "0123abcd",
  containerName: "app",
  containerRuntime: "docker",
  networkName: "bridge",
  targetPort: 8080,
} satisfies Full<ContainerPortForwardRuleRecord>;

const linkedDns = {
  id: "dns-1",
  type: "linked",
  hostname: "db.local",
  portForwardRuleId: "forward-1",
  ...TIMES,
} satisfies Full<LinkedDnsOverrideRecord>;

const staticDns = {
  id: "dns-2",
  type: "static",
  hostname: "web.local",
  address: "10.0.0.1",
  ...TIMES,
} satisfies Full<StaticDnsOverrideRecord>;

const snippet = {
  id: "snippet-1",
  label: "로그 보기",
  command: "tail -f /var/log/syslog",
  keyword: "log",
  ...TIMES,
} satisfies Full<SnippetRecord>;

const workspace = {
  version: 1,
  id: "workspace-1",
  name: "배포",
  root: {
    id: "node-1",
    kind: "split",
    axis: "horizontal",
    ratio: 0.5,
    first: { id: "node-2", kind: "leaf", target: { kind: "host", hostId: "host-1", label: "웹" } },
    second: { id: "node-3", kind: "leaf", target: { kind: "host", hostId: "host-2", label: "DB" } },
  },
  favorite: true,
  groupName: "회사",
  lastOpenedAt: TIMES.updatedAt,
  ...TIMES,
} satisfies Full<SavedWorkspaceRecord>;

const knownHost = {
  id: "known-1",
  tailnetId: "tailnet-1",
  host: "10.0.0.1",
  port: 22,
  algorithm: "ssh-ed25519",
  publicKeyBase64: "AAAA",
  fingerprintSha256: "SHA256:abc",
  lastSeenAt: TIMES.updatedAt,
  ...TIMES,
} satisfies Full<KnownHostRecord>;

const secret = {
  secretRef: "secret:1",
  label: "운영 키",
  kind: "ssh",
  username: "ubuntu",
  domain: "CORP",
  password: "시험용 비밀번호",
  passphrase: "시험용 암호",
  privateKeyPem: "시험용 개인키",
  certificateText: "시험용 인증서",
  publicKey: "ssh-ed25519 AAAA",
  publicKeyFingerprintSha256: "SHA256:abc",
  keyAlgorithm: "ed25519",
  privateKeyEncrypted: true,
  keyCurve: "ed25519",
  keyBits: 256,
  privateKeyCipher: "aes256-ctr",
  privateKeyKdfRounds: 16,
  passphraseSaved: true,
  generatedByApp: true,
  updatedAt: TIMES.updatedAt,
} satisfies Full<ManagedSecretPayload>;

type AwsProfile<Kind> = Extract<ManagedAwsProfilePayload, { kind: Kind }>;
const PROFILE = { id: "profile-1", name: "prod", region: "ap-northeast-2", updatedAt: TIMES.updatedAt };

const staticProfile = {
  ...PROFILE,
  kind: "static",
  accessKeyId: "시험용 키 이름",
  secretAccessKey: "시험용 키",
} satisfies Full<AwsProfile<"static">>;

const ssoProfile = {
  ...PROFILE,
  kind: "sso",
  ssoStartUrl: "https://example.test/start",
  ssoRegion: "us-east-1",
  ssoAccountId: "000000000000",
  ssoRoleName: "Admin",
} satisfies Full<AwsProfile<"sso">>;

const roleProfile = {
  ...PROFILE,
  kind: "role",
  sourceProfileId: "profile-2",
  roleArn: "arn:aws:iam::000000000000:role/Admin",
} satisfies Full<AwsProfile<"role">>;

const tailnet = {
  id: "tailnet-1",
  label: "사내망",
  controlUrl: "https://headscale.example.test",
  ephemeral: true,
  hasAuthKey: true,
  tailnetName: "example.test",
  loginName: "me@example.test",
  authKey: "시험용 인증키",
  ...TIMES,
} satisfies Full<TailnetPayload>;

const preferences = {
  id: "global-terminal",
  globalTerminalThemeId: "system",
  updatedAt: TIMES.updatedAt,
} satisfies Full<TerminalPreferencesRecord>;

const historySettings = {
  id: "personal-history",
  enabled: true,
  excludedDeviceIds: ["device-1"],
  updatedAt: TIMES.updatedAt,
} satisfies Full<PersonalHistorySettingsRecord>;

const mcpRule = {
  id: "host:host-1",
  target: "host",
  targetId: "host-1",
  access: "ask",
  updatedAt: TIMES.updatedAt,
} satisfies Full<McpHostRuleRecord>;

const changeLog = {
  id: "log-1",
  kind: "hosts",
  recordId: "host-1",
  deviceId: "device-1",
  changes: [
    { set: "set-2", time: TIMES.updatedAt, by: { userId: "user-1", device: "맥북" }, fields: { label: ["가", "나"] } },
    { set: "set-1", time: TIMES.createdAt, by: { agent: "claude" }, fields: { port: [22, 2222] } },
  ],
  updatedAt: TIMES.updatedAt,
} satisfies Full<ChangeLog>;

const teamHostPrefs = {
  id: "host-1",
  favorite: true,
  agentForwarding: true,
  rdpCertificateFingerprint: "AA:BB",
  knownHosts: [knownHost, { ...knownHost, id: "known-2", algorithm: "ssh-rsa" }],
  updatedAt: TIMES.updatedAt,
} satisfies Full<TeamHostPrefsRecord>;

const teamWorkspacePrefs = {
  id: "workspace-1",
  favorite: true,
  lastOpenedAt: TIMES.updatedAt,
  updatedAt: TIMES.updatedAt,
} satisfies Full<TeamWorkspacePrefsRecord>;

const HOST_RULES: Rules = {
  itemKeys: { env: "key", drives: "path" },
  together: [
    ["authType", "secretRef", "privateKeyPath", "certificatePath"],
    ["jumpHostId", "jumpHostIds"],
    ["awsProfileId", "awsProfileName"],
    ["drives", "drivePath", "driveReadOnly"],
    ["monitors", "useAllMonitors"],
  ],
};

export const RECORD_SAMPLES: ReadonlyArray<{ name: string; record: object; rules: Rules }> = [
  { name: "SSH 호스트", record: ssh, rules: HOST_RULES },
  { name: "EC2 호스트", record: ec2, rules: HOST_RULES },
  { name: "ECS 호스트", record: ecs, rules: HOST_RULES },
  { name: "Warpgate 호스트", record: warpgate, rules: HOST_RULES },
  { name: "시리얼 호스트", record: serial, rules: { together: [["transport", "devicePath", "host", "port"]] } },
  { name: "RDP 호스트", record: rdp, rules: HOST_RULES },
  { name: "VNC 호스트", record: vnc, rules: HOST_RULES },
  { name: "그룹", record: group, rules: { together: [["name", "path", "parentPath"]] } },
  { name: "SSH 포워딩", record: sshForward, rules: {} },
  { name: "SSM 포워딩", record: ssmForward, rules: {} },
  { name: "ECS 포워딩", record: ecsForward, rules: {} },
  { name: "컨테이너 포워딩", record: containerForward, rules: {} },
  { name: "포워딩에 이은 DNS", record: linkedDns, rules: {} },
  { name: "고정 DNS", record: staticDns, rules: {} },
  { name: "스니펫", record: snippet, rules: {} },
  { name: "워크스페이스", record: workspace, rules: {} },
  { name: "known host", record: knownHost, rules: {} },
  { name: "자격 증명", record: secret, rules: {} },
  { name: "AWS 키 프로필", record: staticProfile, rules: {} },
  { name: "AWS SSO 프로필", record: ssoProfile, rules: {} },
  { name: "AWS 역할 프로필", record: roleProfile, rules: {} },
  { name: "Tailscale 네트워크", record: tailnet, rules: {} },
  { name: "전역 테마", record: preferences, rules: {} },
  { name: "기록 설정", record: historySettings, rules: {} },
  { name: "MCP 권한", record: mcpRule, rules: {} },
  { name: "변경 이력", record: changeLog, rules: { itemKeys: { changes: "set" } } },
  { name: "팀 호스트의 내 칸", record: teamHostPrefs, rules: {} },
  { name: "팀 워크스페이스의 내 칸", record: teamWorkspacePrefs, rules: {} },
];

type JsonObject = Record<string, unknown>;
type Path = ReadonlyArray<string | number>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => JSON.stringify(value);

/** 다음 버전이 넣은, 지금 앱이 모르는 칸의 이름. */
const UNKNOWN = "zNew";
const countUnknown = (value: unknown): number => text(value ?? null).split(`"${UNKNOWN}"`).length - 1;

/** 객체마다 모르는 칸을, 항목이 객체인 목록마다 모르는 항목을 끼운다. */
function withUnknown(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(withUnknown);
    return isObject(value[0]) ? [items[0], { [UNKNOWN]: "모르는 항목" }, ...items.slice(1)] : items;
  }
  return isObject(value)
    ? {
        ...Object.fromEntries(Object.entries(value).map(([name, item]) => [name, withUnknown(item)])),
        [UNKNOWN]: { deep: [1, null, "모르는 값"] },
      }
    : value;
}

/** 지금 앱이 아는 것만 남긴다. */
function known(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((item) => !isObject(item) || text(Object.keys(item)) !== text([UNKNOWN])).map(known);
  }
  return isObject(value)
    ? Object.fromEntries(
        Object.entries(value)
          .filter(([name]) => name !== UNKNOWN)
          .map(([name, item]) => [name, known(item)]),
      )
    : value;
}

const at = (value: unknown, path: Path): unknown =>
  path.reduce((inside, step) => (inside as JsonObject)[step as string], value);

function setAt(value: unknown, [step, ...rest]: Path, next: unknown): unknown {
  if (step === undefined) {
    return next;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => (index === step ? setAt(item, rest, next) : item));
  }
  return { ...(value as JsonObject), [step]: setAt((value as JsonObject)[step as string], rest, next) };
}

/** 고칠 수 있는 자리 전부 — 객체와 항목의 안쪽까지. 항목이 객체가 아닌 목록은 한 자리다. */
function pathsOf(value: unknown): Path[] {
  const entries: Array<[string | number, unknown]> = isObject(value)
    ? Object.entries(value)
    : Array.isArray(value) && isObject(value[0])
      ? [...value.entries()]
      : [];
  return entries.length === 0
    ? [[]]
    : entries.flatMap(([step, item]) => pathsOf(item).map((rest) => [step, ...rest]));
}

function altered(value: unknown): unknown {
  if (Array.isArray(value)) {
    return isObject(value[0]) ? value.slice(1) : [...value, "더함"];
  }
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, altered(item)]));
  }
  return typeof value === "string" ? `${value} 고침` : typeof value === "number" ? value + 1 : !value;
}

const sorted = (record: object): string => text(Object.entries(record).sort(([left], [right]) => (left < right ? -1 : 1)));

function expectSame(what: string, actual: string, want: string): void {
  if (actual !== want) {
    throw new Error(`${what}\n나온 것 ${actual}\n나와야 할 것 ${want}`);
  }
}

/** 기록 하나로 보는 것들. 틀리면 던지고, 본 경우의 수를 돌려준다. */
export const SAMPLE_CHECKS: ReadonlyArray<{ name: string; run(record: object, rules: Rules): number }> = [
  {
    name: "자리마다 고쳐도 다른 자리와 모르는 칸은 그대로다",
    run: (record, rules) => {
      const raw = withUnknown(record) as object;
      const itemKeys = new Set(["id", ...Object.values(rules.itemKeys ?? {})]);
      const paths = pathsOf(record);
      for (const path of paths) {
        const after = setAt(record, path, altered(at(record, path))) as object;
        const merged = mergeJson(raw, record, after, { prefer: "mine", ...rules });
        // 항목을 알아볼 칸을 고치면 그 항목을 빼고 새것을 더한 것이다 — 뺀 항목의 모르는 칸은 함께 간다.
        const isItemKey = path.length > 1 && typeof path[path.length - 2] === "number" && itemKeys.has(String(path[path.length - 1]));
        expectSame(`${path.join("/")} 을 고쳤다`, text(known(merged)), text(after));
        if (!isItemKey) {
          expectSame(`${path.join("/")} 을 고친 뒤 모르는 칸`, String(countUnknown(merged)), String(countUnknown(raw)));
        }
      }
      return paths.length;
    },
  },
  {
    name: "자리마다 비워도 다른 자리와 모르는 칸은 그대로다",
    run: (record, rules) => {
      const raw = withUnknown(record) as object;
      for (const [name, value] of Object.entries(raw).filter(([candidate]) => candidate !== UNKNOWN)) {
        const after = { ...record, [name]: null };
        const merged = mergeJson(raw, record, after, { prefer: "mine", ...rules });
        expectSame(`${name} 을 비웠다`, text(known(merged)), text(after));
        expectSame(`${name} 을 비운 뒤 모르는 칸`, String(countUnknown(merged)), String(countUnknown(raw) - countUnknown(value)));
      }
      return Object.keys(record).length;
    },
  },
  {
    name: "비어 있던 칸을 채워도 다른 칸과 모르는 칸은 그대로다",
    run: (record, rules) => {
      for (const name of Object.keys(record)) {
        const rest = Object.fromEntries(Object.entries(record).filter(([candidate]) => candidate !== name));
        const raw = withUnknown(rest) as object;
        const merged = mergeJson(raw, { ...record, [name]: null }, record, { prefer: "mine", ...rules });
        expectSame(`${name} 을 채웠다`, sorted(known(merged) as object), sorted(record));
        expectSame(`${name} 을 채운 뒤 모르는 칸`, String(countUnknown(merged)), String(countUnknown(raw)));
      }
      return Object.keys(record).length;
    },
  },
  {
    name: "두 기기가 서로 다른 두 칸을 고치면 둘 다 남는다",
    run: (record, rules) => {
      const raw = withUnknown(record) as object;
      const names = Object.keys(record);
      const change = (name: string) => altered((record as JsonObject)[name]);
      const edit = (name: string) => mergeJson(raw, record, { ...record, [name]: change(name) }, { prefer: "mine", ...rules });
      let count = 0;
      for (const theirs of names) {
        for (const mine of names) {
          if (theirs === mine || rules.together?.some((group) => group.includes(theirs) && group.includes(mine))) {
            continue;
          }
          count += 1;
          const want = { ...record, [theirs]: change(theirs), [mine]: change(mine) };
          for (const prefer of ["mine", "theirs"] as const) {
            const merged = mergeJson(edit(theirs), raw, edit(mine), { prefer, ...rules });
            expectSame(`그쪽은 ${theirs}, 나는 ${mine} (${prefer})`, text(known(merged)), text(want));
          }
        }
      }
      return count;
    },
  },
];
