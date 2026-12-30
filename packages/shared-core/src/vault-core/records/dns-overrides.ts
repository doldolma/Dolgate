import { isIpAddress } from "../../ip-address";
import {
  isDnsOverrideEligiblePortForwardRule,
  isLinkedDnsOverrideRecord,
  type DnsOverrideDraft,
  type DnsOverrideRecord,
} from "../../models";
import { compareText } from "../../text-compare";
import { newId } from "../ids";
import type { JsonObject } from "../json-merge";
import type { Vault } from "../vault";
import type { PortForwards } from "./port-forwards";
import { created, RecordList } from "./record-list";

const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function targetOf(record: DnsOverrideRecord): string {
  return isLinkedDnsOverrideRecord(record) ? `linked:${record.portForwardRuleId}` : `static:${record.address}`;
}

/** 화면이 쓰는 모양. 이 앱이 다룰 수 없으면 null. */
export function showDnsOverride(record: JsonObject): DnsOverrideRecord | null {
  if (typeof record.hostname !== "string" || !record.hostname.trim()) {
    return null;
  }
  const hostname = record.hostname.trim().toLowerCase();
  // 종류를 적지 않던 때의 것은 포워딩에 이은 것이다.
  const type = record.type ?? "linked";
  if (type === "linked" && typeof record.portForwardRuleId === "string") {
    return { ...record, type, hostname } as unknown as DnsOverrideRecord;
  }
  return type === "static" && typeof record.address === "string" && isIpAddress(record.address.trim())
    ? ({ ...record, type, hostname, address: record.address.trim() } as unknown as DnsOverrideRecord)
    : null;
}

export class DnsOverrides extends RecordList<DnsOverrideRecord> {
  constructor(
    vault: Vault,
    private readonly portForwards: PortForwards,
  ) {
    super(vault, "dnsOverrides");
  }

  protected show(record: JsonObject): DnsOverrideRecord | null {
    return showDnsOverride(record);
  }

  protected compare(left: DnsOverrideRecord, right: DnsOverrideRecord): number {
    return compareText(left.hostname, right.hostname) || compareText(targetOf(left), targetOf(right));
  }

  create(draft: DnsOverrideDraft): DnsOverrideRecord {
    const id = newId();
    return this.add(id, { id, ...this.fields(id, draft), ...created() });
  }

  update(id: string, draft: DnsOverrideDraft, opened?: DnsOverrideDraft): DnsOverrideRecord {
    const current = this.require(id, "DNS override");
    const seen = opened ?? current;
    // 방식을 바꾸면 앞 방식의 칸은 비운다.
    const cleared = draft.type === current.type ? {} : { address: null, portForwardRuleId: null };
    return this.edit(id, { ...seen, hostname: seen.hostname.trim().toLowerCase() }, { ...cleared, ...this.fields(id, draft) });
  }

  private fields(id: string, draft: DnsOverrideDraft): object {
    const hostname = draft.hostname.trim().toLowerCase();
    if (!hostname.split(".").every((label) => HOSTNAME_LABEL.test(label))) {
      throw new Error("DNS override hostname is invalid");
    }
    if (this.list().some((record) => record.hostname === hostname && record.id !== id)) {
      throw new Error("DNS override hostname already exists");
    }
    if (draft.type === "linked") {
      const rule = this.portForwards.getById(draft.portForwardRuleId);
      if (!rule) {
        throw new Error("Linked port forward rule not found");
      }
      if (!isDnsOverrideEligiblePortForwardRule(rule)) {
        throw new Error("Linked port forward rule must be a local listener with a loopback bind address");
      }
      return { type: "linked", hostname, portForwardRuleId: rule.id };
    }
    if (draft.type !== "static") {
      throw new Error("DNS override type is invalid");
    }
    const address = draft.address.trim();
    if (!isIpAddress(address)) {
      throw new Error("DNS override address must be a valid IPv4 or IPv6 address");
    }
    return { type: "static", hostname, address };
  }
}
