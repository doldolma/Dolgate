/*
 * 호스트 입력(폼·에이전트·가져오기)을 기록의 칸으로. 종류마다 그 종류의 칸을 모두 낸다 — 비운 칸은 null 이다. 값의 규칙: 기본이 켜짐인
 * 것은 끈 것만, 기본이 꺼짐인 것은 켠 것만 적는다. 나중에 기본값을 바꿀 수 있다.
 */
import { normalizeGroupPath } from "../../group-paths";
import {
  MAX_HOST_STARTUP_COMMAND_LENGTH,
  normalizeHostEnvVars,
  normalizeJumpHostIds,
  type AwsEc2HostDraft,
  type AwsEcsHostDraft,
  type AwsSshMetadataStatus,
  type HostDraft,
  type HostStartupCommand,
  type RdpAwsSsmTarget,
  type RdpDriveShare,
  type RdpHostDraft,
  type RdpMonitorSelection,
  type SerialHostDraft,
  type SshHostDraft,
  type VncHostDraft,
  type WarpgateSshHostDraft,
} from "../../models";
import { tagList, trimmed } from "./record-list";

const on = (value: unknown) => (value === true ? true : null);
const off = (value: unknown) => (value === false ? false : null);
const port = (value: number, fallback: number) => (Number.isFinite(value) ? Math.round(value) : fallback);
const oneOf = <T>(choices: readonly T[], value: unknown, fallback: T): T => (choices.includes(value as T) ? (value as T) : fallback);

export const SERIAL_CHOICES = {
  dataBits: [5, 6, 7, 8],
  parity: ["none", "odd", "even", "mark", "space"],
  stopBits: [1, 1.5, 2],
  flowControl: ["none", "xon-xoff", "rts-cts", "dsr-dtr"],
  transmitLineEnding: ["none", "cr", "lf", "crlf"],
} as const;

export function startupCommand(value: HostStartupCommand | null | undefined): HostStartupCommand | null {
  if (value?.type === "command") {
    return value.command?.trim() && value.command.length <= MAX_HOST_STARTUP_COMMAND_LENGTH ? { type: "command", command: value.command } : null;
  }
  const snippetId = value?.type === "snippet" ? value.snippetId?.trim() : "";
  return snippetId ? { type: "snippet", snippetId } : null;
}

export function sshMetadataStatus(
  status: AwsSshMetadataStatus | null | undefined,
  known: { awsSshUsername?: string | null; awsSshPort?: number | null },
): AwsSshMetadataStatus {
  const fallback = known.awsSshUsername?.trim() || known.awsSshPort ? "ready" : "idle";
  return oneOf(["idle", "loading", "ready", "error"] as const, status, fallback);
}

/** 셋이 다 있어야 터널을 연다. 하나라도 비면 없는 것이다 — 반쯤 찬 값은 매번 실패한다. */
export function ssmTarget(target: RdpAwsSsmTarget | null | undefined): RdpAwsSsmTarget | null {
  const [profileName, region, instanceId] = [target?.profileName, target?.region, target?.instanceId].map(trimmed);
  return profileName && region && instanceId ? { ...target, profileId: trimmed(target?.profileId), profileName, region, instanceId } : null;
}

export function driveShares(drives: RdpDriveShare[] | null | undefined): RdpDriveShare[] | null {
  const shares = (Array.isArray(drives) ? drives : []).flatMap((drive) =>
    drive?.path?.trim() ? [{ ...drive, path: drive.path.trim(), readOnly: on(drive.readOnly) }] : [],
  );
  return shares.length > 0 ? shares : null;
}

function monitorList(monitors: RdpMonitorSelection[] | null | undefined): RdpMonitorSelection[] | null {
  return Array.isArray(monitors) && monitors.length > 0
    ? monitors.map((monitor) => ({
        ...monitor,
        id: Math.round(monitor.id),
        label: String(monitor.label ?? ""),
        width: Math.round(monitor.width),
        height: Math.round(monitor.height),
      }))
    : null;
}

function sshFields(draft: SshHostDraft) {
  const jumpHostIds = normalizeJumpHostIds(draft.jumpHostIds, draft.jumpHostId);
  return {
    hostname: draft.hostname,
    port: draft.port,
    username: draft.username,
    authType: draft.authType,
    // 키 파일의 내용은 자격 증명에 담고 경로는 남기지 않는다.
    privateKeyPath: null,
    certificatePath: null,
    secretRef: draft.secretRef ?? null,
    // 첫 홉은 예전 칸에도 적는다 — 다단을 모르는 옛 앱이 읽는다.
    jumpHostId: jumpHostIds[0] ?? null,
    jumpHostIds: jumpHostIds.length > 0 ? jumpHostIds : null,
    tailnetId: trimmed(draft.tailnetId),
    useMosh: on(draft.useMosh),
    agentForwarding: on(draft.agentForwarding),
    startupCommand: startupCommand(draft.startupCommand),
    env: draft.env ? normalizeHostEnvVars(draft.env) : null,
  };
}

function ec2Fields(draft: AwsEc2HostDraft) {
  return {
    awsProfileId: draft.awsProfileId ?? null,
    awsProfileName: draft.awsProfileName,
    awsRegion: draft.awsRegion,
    awsInstanceId: draft.awsInstanceId,
    awsAvailabilityZone: draft.awsAvailabilityZone ?? null,
    awsInstanceName: draft.awsInstanceName ?? null,
    awsPlatform: draft.awsPlatform ?? null,
    awsPrivateIp: draft.awsPrivateIp ?? null,
    awsState: draft.awsState ?? null,
    awsSshUsername: draft.awsSshUsername ?? null,
    awsSshPort: draft.awsSshPort ?? null,
    awsSshMetadataStatus: sshMetadataStatus(draft.awsSshMetadataStatus, draft),
    awsSshMetadataError: trimmed(draft.awsSshMetadataError),
    awsSsmServerProxyEnabled: draft.awsSsmServerProxyEnabled ?? false,
    agentForwarding: on(draft.agentForwarding),
    startupCommand: startupCommand(draft.startupCommand),
  };
}

function ecsFields(draft: AwsEcsHostDraft) {
  return {
    awsProfileId: draft.awsProfileId ?? null,
    awsProfileName: draft.awsProfileName,
    awsRegion: draft.awsRegion,
    awsEcsClusterArn: draft.awsEcsClusterArn,
    awsEcsClusterName: draft.awsEcsClusterName,
  };
}

function warpgateFields(draft: WarpgateSshHostDraft) {
  return {
    warpgateBaseUrl: draft.warpgateBaseUrl,
    warpgateSshHost: draft.warpgateSshHost,
    warpgateSshPort: draft.warpgateSshPort,
    warpgateTargetId: draft.warpgateTargetId,
    warpgateTargetName: draft.warpgateTargetName,
    warpgateUsername: draft.warpgateUsername,
    startupCommand: startupCommand(draft.startupCommand),
  };
}

function serialFields(draft: SerialHostDraft) {
  const local = draft.transport === "local";
  return {
    transport: draft.transport,
    devicePath: local ? trimmed(draft.devicePath) : null,
    host: local ? null : trimmed(draft.host),
    port: local || typeof draft.port !== "number" ? null : Math.round(draft.port),
    baudRate: Math.max(1, Math.round(draft.baudRate)),
    dataBits: oneOf(SERIAL_CHOICES.dataBits, draft.dataBits, 8),
    parity: oneOf(SERIAL_CHOICES.parity, draft.parity, "none"),
    stopBits: oneOf(SERIAL_CHOICES.stopBits, draft.stopBits, 1),
    flowControl: oneOf(SERIAL_CHOICES.flowControl, draft.flowControl, "none"),
    transmitLineEnding: oneOf(SERIAL_CHOICES.transmitLineEnding, draft.transmitLineEnding, "none"),
    localEcho: Boolean(draft.localEcho),
    localLineEditing: Boolean(draft.localLineEditing),
  };
}

function rdpFields(draft: RdpHostDraft) {
  return {
    hostname: draft.hostname.trim(),
    port: port(draft.port, 3389),
    secretRef: draft.secretRef ?? null,
    drives: driveShares(draft.drives),
    // 공유 폴더 하나만 담던 예전 칸은 쓰지 않는다.
    drivePath: null,
    driveReadOnly: null,
    adminSession: on(draft.adminSession),
    useAllMonitors: on(draft.useAllMonitors),
    audioEnabled: off(draft.audioEnabled),
    microphoneEnabled: on(draft.microphoneEnabled),
    cameraEnabled: on(draft.cameraEnabled),
    clipboardEnabled: off(draft.clipboardEnabled),
    colorDepth: draft.colorDepth === 16 ? 16 : null,
    tailnetId: trimmed(draft.tailnetId),
    awsSsm: ssmTarget(draft.awsSsm),
    monitors: monitorList(draft.monitors),
  };
}

function vncFields(draft: VncHostDraft) {
  return {
    hostname: draft.hostname.trim(),
    port: port(draft.port, 5900),
    secretRef: draft.secretRef ?? null,
    shared: off(draft.shared),
    viewOnly: on(draft.viewOnly),
    tailnetId: trimmed(draft.tailnetId),
    sshTunnelHostId: trimmed(draft.sshTunnelHostId),
    imageQuality: oneOf(["balanced", "fast", null] as const, draft.imageQuality, null),
  };
}

function kindFields(draft: HostDraft): object {
  switch (draft.kind) {
    case "ssh":
      return sshFields(draft);
    case "aws-ec2":
      return ec2Fields(draft);
    case "aws-ecs":
      return ecsFields(draft);
    case "warpgate-ssh":
      return warpgateFields(draft);
    case "serial":
      return serialFields(draft);
    case "rdp":
      return rdpFields(draft);
    case "vnc":
      return vncFields(draft);
    default:
      throw new Error("Unsupported host draft type");
  }
}

/** 입력이 담는 칸 전부. */
export function hostFields(draft: HostDraft): object {
  const isScreen = draft.kind === "rdp" || draft.kind === "vnc";
  return {
    kind: draft.kind,
    label: isScreen ? draft.label.trim() || draft.hostname.trim() : draft.label,
    ...kindFields(draft),
    groupName: normalizeGroupPath(draft.groupName),
    tags: tagList(draft.tags),
    terminalThemeId: draft.terminalThemeId ?? null,
  };
}
