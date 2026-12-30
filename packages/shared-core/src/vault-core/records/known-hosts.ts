import type { KnownHostRecord, KnownHostTrustInput } from "../../models";
import { compareText } from "../../text-compare";
import { newId } from "../ids";
import type { JsonObject } from "../json-merge";
import type { LocalValues } from "../local-values";
import type { Vault } from "../vault";
import { created, RecordList } from "./record-list";

/** 열쇠 하나의 자리. tailnet 이 다르면 이름이 같아도 다른 기계다 — 느슨하게 맞추면 신뢰한 적 없는 기계를 신뢰한다. */
export type KnownHostSlot = Pick<KnownHostRecord, "host" | "port" | "algorithm"> & { tailnetId?: string | null };

export function sameKnownHostSlot(left: KnownHostSlot, right: KnownHostSlot): boolean {
  return sameAddress(left, right) && left.algorithm === right.algorithm;
}

function sameAddress(left: Omit<KnownHostSlot, "algorithm">, right: Omit<KnownHostSlot, "algorithm">): boolean {
  const scope = (slot: { tailnetId?: string | null }) => slot.tailnetId?.trim() ?? "";
  return left.host === right.host && left.port === right.port && scope(left) === scope(right);
}

/** 신뢰한 열쇠를 기록의 칸으로. */
export function trustedKey(input: KnownHostTrustInput): Omit<KnownHostRecord, "id" | "createdAt" | "lastSeenAt" | "updatedAt"> {
  const tailnetId = input.tailnetId?.trim();
  return {
    ...(tailnetId ? { tailnetId } : {}),
    host: input.host,
    port: input.port,
    algorithm: input.algorithm,
    publicKeyBase64: input.publicKeyBase64,
    fingerprintSha256: input.fingerprintSha256,
  };
}

export class KnownHosts extends RecordList<KnownHostRecord> {
  constructor(
    vault: Vault,
    protected readonly local: LocalValues,
  ) {
    super(vault, "knownHosts", [local]);
  }

  protected show(record: JsonObject): KnownHostRecord | null {
    const { tailnetId, ...key } = record as unknown as KnownHostRecord;
    const complete = typeof key.host === "string" && typeof key.port === "number" && typeof key.publicKeyBase64 === "string";
    return complete ? { ...key, ...(tailnetId ? { tailnetId } : {}), lastSeenAt: key.lastSeenAt ?? key.updatedAt } : null;
  }

  /** 마지막으로 본 때는 기기마다 다르다. */
  protected present(record: JsonObject): KnownHostRecord | null {
    const key = super.present(record);
    const seenAt = key && this.local.get<string>("knownHostSeenAt", key.id);
    return seenAt ? { ...key, lastSeenAt: seenAt } : key;
  }

  protected compare(left: KnownHostRecord, right: KnownHostRecord): number {
    return compareText(left.host, right.host) || left.port - right.port || compareText(left.algorithm, right.algorithm);
  }

  /** 그 자리의 열쇠. */
  find(slot: KnownHostSlot): KnownHostRecord | null {
    return this.list().find((key) => sameKnownHostSlot(key, slot)) ?? null;
  }

  /** 그 주소의 열쇠들. 알고리즘은 서버가 고른다. */
  listByHostPort(host: string, port: number, tailnetId?: string | null): KnownHostRecord[] {
    return this.list().filter((key) => sameAddress(key, { host, port, tailnetId }));
  }

  trust(input: KnownHostTrustInput): KnownHostRecord {
    const id = this.find(input)?.id ?? newId();
    const known = this.vault.get("knownHosts", id) ?? { id, ...created(), lastSeenAt: created().createdAt };
    this.vault.put("knownHosts", id, { ...known, ...trustedKey(input) });
    this.touch(input);
    return this.getById(id)!;
  }

  /** 접속하며 이 열쇠를 봤다. */
  touch(slot: KnownHostSlot): void {
    const key = this.find(slot);
    if (key) {
      this.local.set("knownHostSeenAt", key.id, new Date().toISOString());
    }
  }
}
