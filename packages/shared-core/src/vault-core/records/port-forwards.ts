import type { PortForwardDraft, PortForwardRuleRecord } from "../../models";
import { compareText } from "../../text-compare";
import { newId } from "../ids";
import type { JsonObject } from "../json-merge";
import type { Vault } from "../vault";
import { created, given, RecordList, trimmed } from "./record-list";

const LOOPBACK = "127.0.0.1";

function ruleFields(draft: PortForwardDraft): object {
  const common = { transport: draft.transport, label: draft.label.trim(), hostId: draft.hostId, bindAddress: LOOPBACK, bindPort: draft.bindPort };
  switch (draft.transport) {
    case "container":
      return {
        ...common,
        bindPort: Math.max(0, draft.bindPort),
        containerId: draft.containerId.trim(),
        containerName: draft.containerName.trim(),
        containerRuntime: draft.containerRuntime,
        networkName: draft.networkName.trim(),
        targetPort: draft.targetPort,
      };
    case "ecs-task":
      return { ...common, serviceName: draft.serviceName.trim(), containerName: draft.containerName.trim(), targetPort: draft.targetPort };
    case "aws-ssm":
      return {
        ...common,
        bindAddress: draft.bindAddress.trim() || LOOPBACK,
        targetKind: draft.targetKind,
        targetPort: draft.targetPort,
        remoteHost: draft.targetKind === "remote-host" ? trimmed(draft.remoteHost) : null,
      };
    default: {
      const dynamic = draft.mode === "dynamic";
      return {
        ...common,
        transport: "ssh",
        mode: draft.mode,
        bindAddress: draft.bindAddress.trim(),
        targetHost: dynamic ? null : trimmed(draft.targetHost),
        targetPort: dynamic ? null : (draft.targetPort ?? null),
      };
    }
  }
}

/** 방식마다 이것이 없으면 열 수 없다. */
const REQUIRED: Record<PortForwardRuleRecord["transport"], Readonly<Record<string, "string" | "number">>> = {
  ssh: {},
  "aws-ssm": { targetPort: "number" },
  "ecs-task": { targetPort: "number" },
  container: { containerId: "string", containerName: "string", networkName: "string", targetPort: "number" },
};

/** 화면이 쓰는 모양. 이 앱이 다룰 수 없으면 null. */
export function showPortForward(record: JsonObject): PortForwardRuleRecord | null {
  // 방식을 적지 않던 때의 규칙은 SSH 다. 이 앱이 모르는 방식은 보이지 않는다.
  const transport = (record.transport ?? "ssh") as PortForwardRuleRecord["transport"];
  const required = { label: "string", hostId: "string", bindAddress: "string", bindPort: "number", ...REQUIRED[transport] };
  if (!REQUIRED[transport] || Object.entries(required).some(([name, type]) => typeof record[name] !== type)) {
    return null;
  }
  return { ...record, transport, ...(transport === "ssh" ? { mode: record.mode ?? "local" } : {}) } as unknown as PortForwardRuleRecord;
}

export class PortForwards extends RecordList<PortForwardRuleRecord> {
  constructor(vault: Vault) {
    super(vault, "portForwards");
  }

  protected show(record: JsonObject): PortForwardRuleRecord | null {
    return showPortForward(record);
  }

  protected compare(left: PortForwardRuleRecord, right: PortForwardRuleRecord): number {
    return compareText(right.updatedAt, left.updatedAt) || compareText(left.label, right.label);
  }

  /** 지운다. 이 규칙에 이은 DNS 도 지운다. */
  removeMany(ids: readonly string[]): void {
    this.vault.batch(() => {
      super.removeMany(ids);
      this.vault
        .list("dnsOverrides")
        .filter(({ portForwardRuleId }) => ids.includes(String(portForwardRuleId)))
        .forEach(({ id }) => this.vault.put("dnsOverrides", String(id), null));
    });
  }

  create(draft: PortForwardDraft): PortForwardRuleRecord {
    const id = newId();
    return this.add(id, { id, ...ruleFields(draft), ...created() });
  }

  update(id: string, draft: PortForwardDraft, opened?: PortForwardDraft): PortForwardRuleRecord {
    const current = this.require(id, "Port forward rule");
    const seen = ruleFields(opened ?? (current as PortForwardDraft));
    // 방식을 바꾸면 앞 방식의 칸은 비운다.
    const cleared = Object.fromEntries(Object.keys(seen).map((name) => [name, null]));
    const saved = ruleFields(draft);
    return this.edit(id, seen, draft.transport === current.transport ? given(saved, draft, opened) : { ...cleared, ...saved });
  }
}
