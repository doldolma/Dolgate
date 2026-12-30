import { getHostSecretRef, projectSecretMetadata, type ManagedSecretPayload, type SecretMetadataRecord } from "../../models";
import { compareText } from "../../text-compare";
import type { JsonObject } from "../json-merge";
import type { Vault } from "../vault";
import type { Hosts } from "./hosts";
import { RecordList } from "./record-list";

/** 자격 증명이 담는 것 전부. 저장할 때 여기 있는데 주지 않은 것은 비운 것이다. */
const FIELDS: ReadonlyArray<Exclude<keyof ManagedSecretPayload, "secretRef" | "updatedAt">> = [
  "label",
  "kind",
  "username",
  "domain",
  "password",
  "passphrase",
  "privateKeyPem",
  "certificateText",
  "publicKey",
  "publicKeyFingerprintSha256",
  "keyAlgorithm",
  "privateKeyEncrypted",
  "keyCurve",
  "keyBits",
  "privateKeyCipher",
  "privateKeyKdfRounds",
  "passphraseSaved",
  "generatedByApp",
];

/** 저장된 비밀번호와 키. 목록(list)에는 비밀을 빼고 무엇이 있는지만 싣는다. */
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
    const users = secret && this.hosts.list().filter((host) => getHostSecretRef(host) === secretRef);
    return secret && metadataOf(secret, users!.length);
  }

  /** 지운다. 쓰던 호스트에서도 뺀다. */
  removeMany(secretRefs: readonly string[]): void {
    this.vault.batch(() => {
      super.removeMany(secretRefs);
      this.hosts.clearSecretRefs(secretRefs);
    });
  }

  /** 자격 증명을 이 내용으로 둔다. 없으면 만든다. opened 는 고치기 전에 본 것이다. */
  save(secret: Omit<ManagedSecretPayload, "updatedAt">, opened?: Omit<ManagedSecretPayload, "updatedAt">): ManagedSecretPayload {
    const { secretRef } = secret;
    const current = this.getById(secretRef);
    const saved = Object.fromEntries(FIELDS.map((name) => [name, secret[name] ?? null]));
    if (current) {
      return this.edit(secretRef, opened ?? current, saved);
    }
    const filled = Object.fromEntries(Object.entries(saved).filter(([, value]) => value !== null));
    return this.add(secretRef, { ...filled, secretRef });
  }
}

function metadataOf(secret: ManagedSecretPayload, linkedHostCount: number): SecretMetadataRecord {
  return projectSecretMetadata(secret, { linkedHostCount, updatedAt: secret.updatedAt });
}
