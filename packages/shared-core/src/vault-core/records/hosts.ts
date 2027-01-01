import { normalizeGroupPath } from "../../group-paths";
import { HOST_AUTH_TYPES, hostRecordToDraft } from "../../host-draft";
import type { HostDetectedOs } from "../../host-os";
import { removeHostsFrom } from "../../host-removal";
import {
  getHostSecretRef,
  isKnownHostKind,
  isTerminalThemeId,
  normalizeHostEnvVars,
  normalizeJumpHostIds,
  type AuthType,
  type HostDraft,
  type HostRecord,
  type SshHostRecord,
  type TerminalThemeId,
} from "../../models";
import { normalizeNotes, type NotesRecord } from "../../notes";
import { authTypeFor, usesCredential, type CredentialAuthType } from "../../saved-credentials";
import { compareText } from "../../text-compare";
import type { JsonObject } from "../json-merge";
import type { Vault } from "../vault";
import { driveShares, hostFields, SERIAL_CHOICES, sshMetadataStatus, ssmTarget, startupCommand } from "./host-fields";
import { created, given, RecordList, tagList } from "./record-list";

/** 지금 메모로 새 메모를 만든다. 받은 것을 그대로 돌려주면 고치지 않는다. */
export type ChangeNotes = (notes: NotesRecord | null) => NotesRecord | null;

/** 종류마다 이것이 없으면 다룰 수 없다. */
const REQUIRED: Record<HostRecord["kind"], Readonly<Record<string, "string" | "number">>> = {
  ssh: { hostname: "string", port: "number", username: "string" },
  "aws-ec2": { awsProfileName: "string", awsRegion: "string", awsInstanceId: "string" },
  "aws-ecs": { awsProfileName: "string", awsRegion: "string", awsEcsClusterArn: "string", awsEcsClusterName: "string" },
  "warpgate-ssh": {
    warpgateBaseUrl: "string",
    warpgateSshHost: "string",
    warpgateSshPort: "number",
    warpgateTargetId: "string",
    warpgateTargetName: "string",
    warpgateUsername: "string",
  },
  serial: { transport: "string", baudRate: "number" },
  rdp: { hostname: "string" },
  vnc: { hostname: "string" },
};

/** 이 앱이 아는 선택지가 아니면 기본값으로 보인다. */
function known<T>(choices: readonly T[], value: unknown): T {
  return choices.includes(value as T) ? (value as T) : choices[0];
}

/** 화면이 쓰는 모양. 새 앱이 만든 모르는 종류는 null 이다 — 다룰 수 없을 뿐 볼트에는 그대로 있다. */
export function showHost(record: JsonObject): HostRecord | null {
  const { kind } = record;
  if (!isKnownHostKind(kind) || typeof record.label !== "string") {
    return null;
  }
  if (Object.entries(REQUIRED[kind]).some(([name, type]) => typeof record[name] !== type)) {
    return null;
  }
  const host = record as unknown as HostRecord;
  const common = {
    ...record,
    groupName: normalizeGroupPath(host.groupName),
    tags: tagList(host.tags),
    terminalThemeId: isTerminalThemeId(host.terminalThemeId) ? host.terminalThemeId : null,
    notes: normalizeNotes(host.notes) ?? null,
  };
  return { ...common, ...kindView(host) } as unknown as HostRecord;
}

function kindView(host: HostRecord): object {
  switch (host.kind) {
    case "ssh": {
      const jumpHostIds = normalizeJumpHostIds(host.jumpHostIds, host.jumpHostId);
      return {
        authType: known(HOST_AUTH_TYPES, host.authType),
        jumpHostId: jumpHostIds[0] ?? null,
        jumpHostIds: jumpHostIds.length > 0 ? jumpHostIds : null,
        startupCommand: startupCommand(host.startupCommand),
        env: host.env ? normalizeHostEnvVars(host.env) : null,
      };
    }
    case "aws-ec2":
      return {
        startupCommand: startupCommand(host.startupCommand),
        awsSshMetadataStatus: sshMetadataStatus(host.awsSshMetadataStatus, host),
        awsSsmServerProxyEnabled: host.awsSsmServerProxyEnabled === true,
      };
    case "warpgate-ssh":
      return { startupCommand: startupCommand(host.startupCommand) };
    case "serial":
      return {
        dataBits: known([8, ...SERIAL_CHOICES.dataBits], host.dataBits),
        parity: known(SERIAL_CHOICES.parity, host.parity),
        stopBits: known(SERIAL_CHOICES.stopBits, host.stopBits),
        flowControl: known(SERIAL_CHOICES.flowControl, host.flowControl),
        transmitLineEnding: known(SERIAL_CHOICES.transmitLineEnding, host.transmitLineEnding),
        localEcho: Boolean(host.localEcho),
        localLineEditing: Boolean(host.localLineEditing),
      };
    case "rdp":
      return {
        port: host.port ?? 3389,
        // 공유 폴더를 하나만 담던 예전 기록이면 그것을 한 항목으로 보인다.
        drives: driveShares(host.drives) ?? driveShares([{ path: host.drivePath ?? "", readOnly: host.driveReadOnly }]),
        awsSsm: ssmTarget(host.awsSsm),
      };
    case "vnc":
      return { port: host.port ?? 5900, imageQuality: known([null, "balanced", "fast"], host.imageQuality) };
    default:
      return {};
  }
}

function endpointOf(host: HostRecord): string {
  switch (host.kind) {
    case "ssh":
      return host.hostname;
    case "aws-ec2":
      return `${host.awsRegion}\0${host.awsInstanceId}`;
    case "aws-ecs":
      return `${host.awsRegion}\0${host.awsEcsClusterName}`;
    case "warpgate-ssh":
      return `${host.warpgateSshHost}\0${host.warpgateTargetName}`;
    case "serial":
      return host.transport === "local" ? (host.devicePath ?? "") : `${host.host ?? ""}\0${String(host.port ?? 0).padStart(5, "0")}`;
    default:
      return "";
  }
}

export class Hosts extends RecordList<HostRecord> {
  constructor(vault: Vault, overlays?: ReadonlyArray<{ readonly version: number }>) {
    super(vault, "hosts", overlays);
  }

  protected show(record: JsonObject): HostRecord | null {
    return showHost(record);
  }

  protected compare(left: HostRecord, right: HostRecord): number {
    return (
      compareText(left.groupName ?? "", right.groupName ?? "") ||
      compareText(left.label, right.label) ||
      compareText(left.kind, right.kind) ||
      compareText(endpointOf(left), endpointOf(right))
    );
  }

  /**
   * 다른 기록에서 온 값은 그 기록의 지금 것으로 보인다. AWS 프로필의 이름은 바뀔 수 있고, SSH 의 인증 방식은 자격 증명에 든 것과
   * 맞아야 붙는다 — 예전 앱은 자격 증명만 고쳐서 둘이 어긋난 호스트가 있다.
   */
  protected present(record: JsonObject): HostRecord | null {
    const host = super.present(record);
    if (host?.kind === "ssh" && host.secretRef) {
      const authType = authTypeFor(host.authType, this.vault.get("secrets", host.secretRef) ?? {});
      return authType === host.authType ? host : { ...host, authType };
    }
    if (!host || !("awsProfileId" in host) || !host.awsProfileId) {
      return host;
    }
    const name = this.vault.get("awsProfiles", host.awsProfileId)?.name;
    return typeof name === "string" && name !== host.awsProfileName ? { ...host, awsProfileName: name } : host;
  }

  create(id: string, draft: HostDraft, secretRef?: string | null): HostRecord {
    return this.add(id, { id, ...hostFields(withSecret(draft, secretRef)), favorite: null, detectedOs: null, ...created() });
  }

  /** opened 는 폼을 열었을 때의 입력이다. 없으면 지금 값과 견준다. */
  update(id: string, draft: HostDraft, secretRef?: string | null, opened?: HostDraft): HostRecord {
    const current = this.require(id, "Host");
    const saved = hostFields(withSecret(draft, secretRef));
    if (draft.kind !== current.kind) {
      // 접속 방식을 바꿨다. 앞 방식의 칸은 비운다.
      const { id: _id, createdAt, favorite, notes } = current;
      return this.add(id, { id, ...saved, createdAt, favorite, notes });
    }
    const seen = hostFields(opened ?? hostRecordToDraft(current));
    return this.edit(id, seen, given(saved, linked(withSecret(draft, secretRef)), opened && linked(opened)));
  }

  setFavorite(id: string, favorite: boolean): HostRecord | null {
    return this.patch(id, { favorite: favorite || null });
  }

  setTerminalTheme(id: string, terminalThemeId: TerminalThemeId | null): HostRecord | null {
    return this.patch(id, { terminalThemeId });
  }

  /** 접속하며 알아낸 운영체제. */
  setDetectedOs(id: string, detectedOs: HostDetectedOs | null): HostRecord | null {
    return this.patch(id, { detectedOs });
  }

  /** SSH 로 붙을 사용자 이름. */
  setLoginUsername(id: string, username: string): HostRecord | null {
    const host = this.getById(id);
    return host?.kind === "ssh" ? this.patch(id, { username: username.trim() }) : host;
  }

  updateNotes(id: string, change: ChangeNotes): HostRecord | null {
    const host = this.getById(id);
    return host && this.patch(id, { notes: change(host.notes ?? null) });
  }

  /** 접속하며 신뢰한 RDP 서버 인증서의 지문. null 이면 신뢰를 거둔다. */
  setRdpCertificateFingerprint(id: string, certificateFingerprint: string | null): HostRecord | null {
    const host = this.getById(id);
    return host?.kind === "rdp" ? this.patch(id, { certificateFingerprint }) : host;
  }

  /** 프로필을 이름으로만 적어 둔 예전 호스트에, 접속하며 찾은 프로필의 id 를 적는다. 이름은 바뀔 수 있다. */
  fillRdpAwsSsmProfileId(id: string, profileId: string): HostRecord | null {
    const host = this.getById(id);
    return host?.kind === "rdp" && host.awsSsm && !host.awsSsm.profileId
      ? this.patch(id, { awsSsm: { ...host.awsSsm, profileId } })
      : host;
  }

  /**
   * 이 호스트가 쓸 자격 증명과 SSH 인증 방식. 하나만 바꾸면 붙지 못하므로 함께 받는다. authType 이 null 이면 방식은 그대로다(RDP·VNC
   * 에는 없다).
   */
  setCredential(id: string, secretRef: string | null, authType: AuthType | null): HostRecord | null {
    const host = this.getById(id);
    if (host?.kind !== "ssh" && host?.kind !== "rdp" && host?.kind !== "vnc") {
      return host;
    }
    const fields = secretFields(host, secretRef);
    // 보이는 방식(present)이 아니라 적힌 방식과 견준다. 적힌 것이 어긋나 있으면 이때 바로잡힌다.
    return this.edit(id, this.vault.get("hosts", id)!, host.kind === "ssh" && authType ? { ...fields, authType } : fields);
  }

  /** 이 자격 증명으로 붙는 SSH 호스트에 적힌 인증 방식을 맞춘다. 지금 방식을 받아 맞는 방식을 돌려준다. */
  matchAuthType(secretRef: string, match: (authType: CredentialAuthType) => AuthType): void {
    this.forEach(
      (host) => host.kind === "ssh" && host.secretRef === secretRef && usesCredential(host.authType),
      (host) => ({ authType: match((host as SshHostRecord).authType as CredentialAuthType) }),
    );
  }

  /** 지운 자격 증명을 쓰던 호스트에서 뺀다. */
  clearSecretRefs(secretRefs: readonly string[]): void {
    const gone = new Set(secretRefs);
    this.forEach(
      (host) => gone.has(getHostSecretRef(host) ?? ""),
      (host) => secretFields(host, null),
    );
  }

  clearStartupSnippet(snippetId: string): void {
    this.forEach(
      (host) => "startupCommand" in host && host.startupCommand?.type === "snippet" && host.startupCommand.snippetId === snippetId,
      () => ({ startupCommand: null }),
    );
  }

  clearTailnet(tailnetId: string): void {
    this.forEach(
      (host) => "tailnetId" in host && host.tailnetId?.trim() === tailnetId,
      () => ({ tailnetId: null }),
    );
  }

  renameAwsProfile(awsProfileId: string, awsProfileName: string): void {
    this.forEach(
      (host) => "awsProfileId" in host && host.awsProfileId === awsProfileId,
      () => ({ awsProfileName }),
    );
  }

  clearAwsProfile(awsProfileId: string): void {
    this.forEach(
      (host) => "awsProfileId" in host && host.awsProfileId === awsProfileId,
      () => ({ awsProfileId: null, awsProfileName: "" }),
    );
  }

  /** 지운다. 남은 호스트의 점프 호스트 목록에서도 뺀다. */
  removeMany(ids: readonly string[]): void {
    const hosts = this.vault.list("hosts") as unknown as HostRecord[];
    const kept = removeHostsFrom(hosts, ids, "");
    this.vault.batch(() => {
      super.removeMany(ids);
      kept.filter((host) => !hosts.includes(host)).forEach((host) => this.vault.put("hosts", host.id, host));
    });
  }

  private forEach(wanted: (host: HostRecord) => boolean, fields: (host: HostRecord) => object): void {
    this.vault.batch(() => {
      for (const host of this.list().filter(wanted)) {
        this.edit(host.id, this.vault.get("hosts", host.id)!, fields(host));
      }
    });
  }
}

function withSecret(draft: HostDraft, secretRef: string | null | undefined): HostDraft {
  return secretRef ? ({ ...draft, secretRef } as HostDraft) : draft;
}

function secretFields(host: HostRecord, secretRef: string | null): object {
  return host.kind === "ssh" ? { secretRef, privateKeyPath: null, certificatePath: null } : { secretRef };
}

/** 점프 호스트는 두 칸이 한 짝이다 — 하나를 주면 둘 다 준 것이다. */
function linked(draft: HostDraft): object {
  return draft.kind === "ssh" && (draft.jumpHostIds ?? draft.jumpHostId) !== undefined
    ? { ...draft, jumpHostIds: draft.jumpHostIds ?? null, jumpHostId: draft.jumpHostId ?? null }
    : draft;
}
