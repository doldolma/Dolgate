/*
 * 팀 볼트의 기록 — 하는 일은 개인 볼트와 같다. 다른 것은 하나다: 사람마다 다른 값은 팀 기록에 적지 않고 내 칸(MyTeamValues)이나 이
 * 기기(LocalValues)에 두고, 건넬 때 얹는다. 옛 앱이 팀 기록에 섞어 적은 것은 보지 않는다.
 */
import type { HostDetectedOs } from "../../host-os";
import type {
  HostDraft,
  HostRecord,
  KnownHostRecord,
  KnownHostTrustInput,
  ManagedAwsProfilePayload,
  SavedWorkspaceDraft,
  SavedWorkspaceRecord,
  TailnetPayload,
  TailnetRecord,
  TerminalThemeId,
} from "../../models";
import { compareText } from "../../text-compare";
import { newId } from "../ids";
import type { JsonObject } from "../json-merge";
import type { LocalValues } from "../local-values";
import type { Vault } from "../vault";
import { AwsProfiles, type AwsProfileInput } from "./aws-profiles";
import { Hosts } from "./hosts";
import { KnownHosts, sameKnownHostSlot, trustedKey, type KnownHostSlot } from "./known-hosts";
import type { MyTeamValues } from "./my-team-values";
import { created } from "./record-list";
import { Tailnets } from "./tailnets";
import { Workspaces } from "./workspaces";

export class TeamHosts extends Hosts {
  constructor(
    vault: Vault,
    private readonly mine: MyTeamValues,
    private readonly local: LocalValues,
  ) {
    super(vault, [mine, local]);
  }

  protected present(record: JsonObject): HostRecord | null {
    const host = super.present(record);
    if (!host) {
      return null;
    }
    const { favorite, agentForwarding, rdpCertificateFingerprint } = this.mine.hostValues(host.id);
    const view = { ...host, favorite, terminalThemeId: this.local.get<TerminalThemeId>("hostTheme", host.id) } as HostRecord;
    if (view.kind === "ssh" || view.kind === "aws-ec2") {
      view.agentForwarding = agentForwarding;
    }
    if (view.kind === "ssh" && !view.username.trim()) {
      // 팀에 사용자 이름이 없으면 내 것을 보인다. 안 채우면 붙을 때마다 묻는다.
      view.username = this.mine.credentials(host.id)?.username?.trim() ?? "";
    }
    if (view.kind === "rdp" && rdpCertificateFingerprint) {
      view.certificateFingerprint = rdpCertificateFingerprint;
    }
    return view;
  }

  create(id: string, draft: HostDraft, secretRef?: string | null): HostRecord {
    super.create(id, withoutMine(draft), secretRef);
    this.keepMine(id, draft);
    return this.getById(id)!;
  }

  update(id: string, draft: HostDraft, secretRef?: string | null, opened?: HostDraft): HostRecord {
    super.update(id, withoutMine(draft), secretRef, opened && withoutMine(opened));
    this.keepMine(id, draft);
    return this.getById(id)!;
  }

  setFavorite(id: string, favorite: boolean): HostRecord | null {
    this.mine.setHostValues(id, { favorite: favorite || null });
    return this.getById(id);
  }

  setTerminalTheme(id: string, terminalThemeId: TerminalThemeId | null): HostRecord | null {
    this.local.set("hostTheme", id, terminalThemeId);
    return this.getById(id);
  }

  setLoginUsername(id: string, username: string): HostRecord | null {
    const { username: teamUsername } = (this.vault.get("hosts", id) ?? {}) as { username?: string };
    const { username: _had, ...rest } = this.mine.credentials(id) ?? {};
    const name = username.trim();
    this.mine.setCredentials(id, name && name !== teamUsername?.trim() ? { ...rest, username: name } : rest);
    return this.getById(id);
  }

  /** 꾸밈 정보라, 읽기 전용이면 적지 않는다. */
  setDetectedOs(id: string, detectedOs: HostDetectedOs | null): HostRecord | null {
    return this.vault.writable ? super.setDetectedOs(id, detectedOs) : this.getById(id);
  }

  /** 읽기 전용이면 내가 신뢰한 것으로만 남긴다. */
  setRdpCertificateFingerprint(id: string, fingerprint: string | null): HostRecord | null {
    if (this.vault.writable) {
      super.setRdpCertificateFingerprint(id, fingerprint);
    }
    if (this.mine.hostValues(id).rdpCertificateFingerprint || !this.vault.writable) {
      this.mine.setHostValues(id, { rdpCertificateFingerprint: this.vault.writable ? null : fingerprint });
    }
    return this.getById(id);
  }

  private keepMine(id: string, draft: HostDraft): void {
    if (draft.terminalThemeId !== undefined) {
      this.local.set("hostTheme", id, draft.terminalThemeId);
    }
    if ("agentForwarding" in draft && draft.agentForwarding !== undefined) {
      this.mine.setHostValues(id, { agentForwarding: draft.agentForwarding || null });
    }
  }
}

function withoutMine(draft: HostDraft): HostDraft {
  return { ...draft, terminalThemeId: undefined, ...("agentForwarding" in draft ? { agentForwarding: undefined } : {}) } as HostDraft;
}

export class TeamWorkspaces extends Workspaces {
  constructor(
    vault: Vault,
    private readonly mine: MyTeamValues,
    local: LocalValues,
  ) {
    super(vault, local, [mine]);
  }

  protected present(record: JsonObject): SavedWorkspaceRecord | null {
    const workspace = super.present(record);
    return workspace && { ...workspace, ...this.mine.workspaceValues(workspace.id), id: workspace.id, updatedAt: workspace.updatedAt };
  }

  create(draft: SavedWorkspaceDraft): SavedWorkspaceRecord {
    const { id } = super.create({ ...draft, favorite: false });
    return draft.favorite ? this.setFavorite(id, true) : this.getById(id)!;
  }

  setFavorite(id: string, favorite: boolean): SavedWorkspaceRecord {
    this.require(id, "Saved workspace");
    this.mine.setWorkspaceValues(id, { favorite });
    return this.getById(id)!;
  }

  touchOpened(id: string): SavedWorkspaceRecord {
    this.require(id, "Saved workspace");
    this.mine.setWorkspaceValues(id, { lastOpenedAt: new Date().toISOString() });
    return this.getById(id)!;
  }
}

/**
 * 팀을 고칠 수 없는 사람이 신뢰한 열쇠는 내 칸에 둔다. 찾을 때는 내 것이 먼저다 — 내가 확인한 것이다. 목록에는 팀의 것만 나온다.
 */
export class TeamKnownHosts extends KnownHosts {
  constructor(
    vault: Vault,
    private readonly mine: MyTeamValues,
    local: LocalValues,
  ) {
    super(vault, local);
  }

  private keys(): KnownHostRecord[] {
    const mine = this.mine.allHostValues().flatMap(({ knownHosts }) => knownHosts);
    return [...mine, ...this.list().filter((key) => !mine.some((own) => sameKnownHostSlot(own, key)))];
  }

  find(slot: KnownHostSlot): KnownHostRecord | null {
    return this.keys().find((key) => sameKnownHostSlot(key, slot)) ?? null;
  }

  listByHostPort(host: string, port: number, tailnetId?: string | null): KnownHostRecord[] {
    return this.keys()
      .filter((key) => sameKnownHostSlot(key, { host, port, tailnetId, algorithm: key.algorithm }))
      .sort((left, right) => compareText(left.algorithm, right.algorithm));
  }

  trust(input: KnownHostTrustInput): KnownHostRecord {
    if (this.vault.writable) {
      return super.trust(input);
    }
    const now = created().createdAt;
    const known = this.mine.hostValues(input.hostId).knownHosts;
    const had = known.find((key) => sameKnownHostSlot(key, input));
    const key = { id: had?.id ?? newId(), createdAt: had?.createdAt ?? now, lastSeenAt: now, updatedAt: now, ...trustedKey(input) };
    this.mine.setHostValues(input.hostId, { knownHosts: [...known.filter((other) => other !== had), key] });
    return key;
  }

  removeMany(ids: readonly string[]): void {
    const owner = this.mine.allHostValues().find(({ knownHosts }) => knownHosts.some(({ id }) => ids.includes(id)));
    if (owner) {
      this.mine.setHostValues(owner.id, { knownHosts: owner.knownHosts.filter(({ id }) => !ids.includes(id)) });
    } else {
      super.removeMany(ids);
    }
  }
}

/** auth key 와 로그인한 계정은 사람과 기기의 것이라 이 기기에만 둔다. 팀에는 설정만 간다. */
export class TeamTailnets extends Tailnets {
  constructor(
    vault: Vault,
    hosts: Hosts,
    private readonly local: LocalValues,
  ) {
    super(vault, hosts, [local]);
  }

  protected present(record: JsonObject): TailnetPayload | null {
    const tailnet = super.present(record);
    if (!tailnet) {
      return null;
    }
    const { authKey: _team, loginName: _theirs, ...settings } = tailnet;
    const authKey = this.local.get<string>("tailnetAuthKey", tailnet.id);
    const loginName = this.local.get<string>("tailnetLogin", tailnet.id);
    return { ...settings, hasAuthKey: Boolean(authKey), ...(authKey && { authKey }), ...(loginName && { loginName }) };
  }

  save({ loginName, ...record }: TailnetRecord, authKey?: string): TailnetRecord {
    this.local.set("tailnetLogin", record.id, loginName || null);
    if (authKey !== undefined) {
      this.local.set("tailnetAuthKey", record.id, authKey || null);
    }
    return super.save(record);
  }
}

/** 정적 프로필의 열쇠는 사람의 것이라 이 기기에만 둔다. 팀에는 설정만 간다. */
export class TeamAwsProfiles extends AwsProfiles {
  constructor(
    vault: Vault,
    hosts: Hosts,
    private readonly local: LocalValues,
  ) {
    super(vault, hosts, [local]);
  }

  protected present(record: JsonObject): ManagedAwsProfilePayload | null {
    const profile = super.present(record);
    return profile?.kind === "static" ? { ...profile, ...(this.local.get<AwsKey>("awsKey", profile.id) ?? NO_KEY) } : profile;
  }

  save(profile: AwsProfileInput): ManagedAwsProfilePayload {
    if (profile.kind !== "static") {
      return super.save(profile);
    }
    const { accessKeyId, secretAccessKey } = profile;
    super.save({ ...profile, ...NO_KEY });
    this.local.set("awsKey", profile.id, accessKeyId || secretAccessKey ? { accessKeyId, secretAccessKey } : null);
    return this.getById(profile.id)!;
  }
}

interface AwsKey {
  accessKeyId: string;
  secretAccessKey: string;
}

const NO_KEY: AwsKey = { accessKeyId: "", secretAccessKey: "" };
