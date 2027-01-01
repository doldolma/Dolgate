import type { HostSecretInput } from "../../client-api";
import { getHostSecretRef, projectSecretMetadata, type AuthType, type ManagedSecretPayload, type SecretMetadataRecord } from "../../models";
import { authTypeFor, CREDENTIAL_FIELDS, editedCredential, sshAuthTypeOf } from "../../saved-credentials";
import { compareText } from "../../text-compare";
import { newId } from "../ids";
import type { JsonObject } from "../json-merge";
import type { Vault } from "../vault";
import type { Hosts } from "./hosts";
import { RecordList } from "./record-list";

/** 자격 증명이 담는 것 전부. 저장할 때 여기 있는데 주지 않은 것은 비운 것이다. */
const FIELDS = ["label", ...CREDENTIAL_FIELDS] as const;

/** 호스트에 걸 때 — 새로 만들면 붙일 이름과, SSH 면 붙는 방식(RDP·VNC 는 null). */
interface ForHost {
  label: string;
  authType: AuthType | null;
}

/**
 * 저장된 비밀번호와 키. 목록(listMetadata)에는 비밀을 빼고 무엇이 있는지만 싣는다.
 *
 * 자격 증명을 바꾸는 화면(두 앱의 호스트 화면·편집 창·접속 중 다시 묻기, 데스크톱의 설정·키 설치)은 모두 여기를
 * 거친다. 어느 호스트까지 바뀌는지, 인증 방식을 어떻게 맞추는지를 화면마다 정하지 않는다.
 */
export class Credentials extends RecordList<ManagedSecretPayload> {
  constructor(
    vault: Vault,
    private readonly hosts: Hosts,
  ) {
    super(vault, "secrets");
  }

  /** 비운 칸(null)은 없는 칸으로 건넨다. */
  protected show(record: JsonObject): ManagedSecretPayload | null {
    return typeof record.secretRef === "string" && typeof record.label === "string"
      ? (Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null)) as unknown as ManagedSecretPayload)
      : null;
  }

  protected compare(left: ManagedSecretPayload, right: ManagedSecretPayload): number {
    return compareText(left.label, right.label) || compareText(left.secretRef, right.secretRef);
  }

  /** 비밀을 뺀 목록. */
  listMetadata(): SecretMetadataRecord[] {
    const users = new Map<string, number>();
    for (const host of this.hosts.list()) {
      const secretRef = getHostSecretRef(host);
      if (secretRef) {
        users.set(secretRef, (users.get(secretRef) ?? 0) + 1);
      }
    }
    return this.list().map((secret) => metadataOf(secret, users.get(secret.secretRef) ?? 0));
  }

  getMetadata(secretRef: string): SecretMetadataRecord | null {
    const secret = this.getById(secretRef);
    return secret && metadataOf(secret, this.userCount(secretRef));
  }

  private userCount(secretRef: string): number {
    return this.hosts.list().filter((host) => getHostSecretRef(host) === secretRef).length;
  }

  /** 지운다. 쓰던 호스트에서도 뺀다. */
  removeMany(secretRefs: readonly string[]): void {
    this.vault.batch(() => {
      super.removeMany(secretRefs);
      this.hosts.clearSecretRefs(secretRefs);
    });
  }

  /** 새로 만들고 그 이름표를 건넨다. */
  create(label: string, secret: HostSecretInput): string {
    const secretRef = `secret:${newId()}`;
    this.save({ ...secret, secretRef, label });
    return secretRef;
  }

  /** 이 호스트 것으로 새로 만들어 건다. 쓰던 것은 그대로 둔다. */
  createForHost(hostId: string, secret: HostSecretInput, { label, authType }: ForHost): string {
    return this.vault.batch(() => {
      const secretRef = this.create(label, secret);
      this.hosts.setCredential(hostId, secretRef, authType);
      return secretRef;
    });
  }

  /** 편집 창에서 고친 것으로 바꾼다. 쓰는 호스트 모두에게 바뀐다. shown 은 창에 보인 필드 전부다. 빈 이름은 있던 이름 그대로다. */
  replace(secretRef: string, label: string, shown: HostSecretInput): ManagedSecretPayload {
    const current = this.require(secretRef, "Credential");
    return this.save({ ...editedCredential(current, shown), secretRef, label: label.trim() || current.label });
  }

  /**
   * 호스트 하나의 자격 증명을 이 내용으로 바꾼다. 다른 호스트도 쓰던 것이면 이 호스트 것만 새로 만든다. 저장된 개인 키가 바뀔 때도
   * 새로 만든다 — 덮으면 앞 키를 되찾을 수 없다. 그 사이 지워진 호스트면 아무것도 하지 않고 null 을 건넨다.
   */
  saveForHost(hostId: string, secret: HostSecretInput, how: ForHost): string | null {
    const host = this.hosts.getById(hostId);
    if (!host) {
      return null;
    }
    const current = this.getById(getHostSecretRef(host) ?? "");
    const keepsKey = !current?.privateKeyPem || current.privateKeyPem === secret.privateKeyPem;
    if (!current || !keepsKey || this.userCount(current.secretRef) > 1) {
      return this.createForHost(hostId, secret, how);
    }
    const { secretRef, label } = current;
    this.vault.batch(() => {
      this.save({ ...secret, secretRef, label });
      this.hosts.setCredential(hostId, secretRef, how.authType);
    });
    return secretRef;
  }

  /**
   * 자격 증명을 이 내용으로 둔다. 없으면 만든다. opened 는 고치기 전에 본 것이다. 쓰는 호스트 모두에게 바뀐다.
   *
   * SSH 에 붙는 방식이 달라지면(비밀번호에서 개인 키로) 쓰는 호스트에 적힌 방식도 함께 바꾼다. 그대로 두면 호스트는 없어진 비밀번호로
   * 붙으려 한다.
   */
  save(secret: Omit<ManagedSecretPayload, "updatedAt">, opened?: Omit<ManagedSecretPayload, "updatedAt">): ManagedSecretPayload {
    const { secretRef } = secret;
    const current = this.getById(secretRef);
    const saved = Object.fromEntries(FIELDS.map((name) => [name, secret[name] ?? null]));
    if (current) {
      const now = sshAuthTypeOf(secret);
      const changed = now !== sshAuthTypeOf(current);
      return this.vault.batch(() => {
        this.hosts.matchAuthType(secretRef, (authType) => (changed && now) || authTypeFor(authType, secret));
        return this.edit(secretRef, opened ?? current, saved);
      });
    }
    const filled = Object.fromEntries(Object.entries(saved).filter(([, value]) => value !== null));
    return this.add(secretRef, { ...filled, secretRef });
  }
}

function metadataOf(secret: ManagedSecretPayload, linkedHostCount: number): SecretMetadataRecord {
  return projectSecretMetadata(secret, { linkedHostCount, updatedAt: secret.updatedAt });
}
