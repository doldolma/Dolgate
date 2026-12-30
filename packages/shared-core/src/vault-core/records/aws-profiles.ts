import type { AwsProfileMetadataRecord, ManagedAwsProfilePayload } from "../../models";
import { compareText } from "../../text-compare";
import type { JsonObject } from "../json-merge";
import type { Vault } from "../vault";
import type { Hosts } from "./hosts";
import { RecordList } from "./record-list";

const FIELDS = {
  static: ["accessKeyId", "secretAccessKey"],
  sso: ["ssoStartUrl", "ssoRegion", "ssoAccountId", "ssoRoleName"],
  role: ["sourceProfileId", "roleArn"],
} as const satisfies Record<ManagedAwsProfilePayload["kind"], readonly string[]>;

type WithoutTime<T> = T extends unknown ? Omit<T, "updatedAt"> : never;
/** 저장할 프로필. 고친 시각은 볼트가 적는다. */
export type AwsProfileInput = WithoutTime<ManagedAwsProfilePayload>;

export class AwsProfiles extends RecordList<ManagedAwsProfilePayload> {
  constructor(
    vault: Vault,
    private readonly hosts: Hosts,
    overlays?: ReadonlyArray<{ readonly version: number }>,
  ) {
    super(vault, "awsProfiles", overlays);
  }

  protected show(record: JsonObject): ManagedAwsProfilePayload | null {
    const profile = record as unknown as ManagedAwsProfilePayload;
    if (typeof profile.name !== "string" || !FIELDS[profile.kind]) {
      return null;
    }
    const blank = Object.fromEntries(FIELDS[profile.kind].map((name) => [name, record[name] ?? ""]));
    return { ...profile, ...blank } as unknown as ManagedAwsProfilePayload;
  }

  protected compare(left: ManagedAwsProfilePayload, right: ManagedAwsProfilePayload): number {
    return compareText(left.name, right.name) || compareText(left.id, right.id);
  }

  getByName(name: string): ManagedAwsProfilePayload | null {
    return this.list().find((profile) => profile.name === name) ?? null;
  }

  /** 열쇠를 뺀 목록. */
  listMetadata(): AwsProfileMetadataRecord[] {
    return this.list().map(({ id, name, kind, updatedAt }) => ({ id, name, kind, updatedAt }));
  }

  /** 저장한다. 이름을 바꾸면 이 프로필을 쓰는 호스트에 적힌 이름도 바꾼다. */
  save(profile: AwsProfileInput): ManagedAwsProfilePayload {
    const { id } = profile;
    const saved = { ...profile, name: profile.name.trim(), region: profile.region ?? null };
    const current = this.getById(id);
    if (!current) {
      return this.add(id, saved);
    }
    // 종류를 바꾸면 앞 종류의 칸은 비운다.
    const cleared = current.kind === profile.kind ? {} : Object.fromEntries(FIELDS[current.kind].map((name) => [name, null]));
    return this.vault.batch(() => {
      this.hosts.renameAwsProfile(id, saved.name);
      return this.edit(id, current, { ...cleared, ...saved });
    });
  }

  /** 지운다. 쓰던 호스트에서도 뺀다. */
  removeMany(ids: readonly string[]): void {
    this.vault.batch(() => {
      super.removeMany(ids);
      ids.forEach((id) => this.hosts.clearAwsProfile(id));
    });
  }
}
