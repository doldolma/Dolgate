// MCP 가 앱의 저장 데이터(포트포워딩 규칙, 호스트·그룹, 저장된 자격증명, 스니펫)를 다루는 도구. 화면이 쓰는 함수를 그대로
// 써서 같은 검사·같은 감사 기록·같은 동기화를 탄다. 호스트에 붙는 명령·파일 도구(backend.ts)와 달리 연결이 없다.

import { setTimeout as wait } from "node:timers/promises";
import {
  MAX_NOTES_LENGTH,
  agentsMayEditNotes,
  canUseSavedCredential,
  checkPortForwardDraft,
  deriveDefaultHostLabel,
  editNotes,
  getParentGroupPath,
  isGroupWithinPath,
  getUnusedSavedCredentialsAfterHostDeletion,
  hostRecordToDraft,
  isHostDraftValid,
  normalizeGroupPath,
  tidyPortForwardDraft,
  type GroupRemoveMode,
  type HostDraft,
  type HostKind,
  type HostRecord,
  type HostSecretInput,
  type McpHostAccessResolver,
  type NotesRecord,
  type PortForwardDraft,
  type SecretMetadataRecord,
  type SnippetRecord,
  type PortForwardDraftProblem,
  type PortForwardRuleRecord,
  type PortForwardRuntimeRecord,
} from "@shared";
import type { MainIpcContext } from "../ipc/context";
import { portForwardActions } from "../ipc/port-forwards-dns";
import { hostGroupActions } from "../ipc/hosts-groups";
import { removeSavedCredentials } from "../ipc/known-hosts-logs-keychain";
import { snippetActions } from "../ipc/snippets";
import type { VaultScope } from "../vault-catalog";
import { normalizeHostRecord } from "../state-storage";
import { redactSecrets } from "../ai/redact";
import { PERSONAL_VAULT_ID } from "../vault-root";
import { hash, Fault, isDataTool, type Args, type Job, type Target } from "./operations";
import { hostsInVault, mcpHostAccessOf } from "../mcp-host-rules";
import {
  connectionDenied,
  hostBlocked,
  hostRestricted,
  refuseChange,
  type ConnectConfirmAnswer,
  type ConnectConfirmRequest,
} from "./host-access";
import { changesOf, listChange, textOf, type FieldView } from "./changes";
import {
  badField,
  checkHostTogether,
  givenGroups,
  hostKinds,
  readHostInput,
  readRuleInput,
  readSnippetInput,
  transportHosts,
  transports,
  type Transport,
} from "./save-input";
import type { McpChange } from "../../common/external-mcp";
import { describeMcpAgent } from "../../common/mcp-name";
import { asOneSave } from "../vault-history";

/** 창에 맡기는 일(사람이 그 창에서 누른 것처럼). ipc/external-mcp.ts 가 준다. */
export interface DataWindows {
  /** 이 포트포워딩 규칙을 켜 달라(비밀번호 등은 그 창이 묻는다). 맡길 창이 없으면 false. */
  startPortForward?(ruleId: string): boolean;
  /**
   * 매번 확인 호스트에 연결해도 되는지 사람에게 묻는다(다른 앱 위에 뜨는 작은 창과 MCP 화면의 호스트 권한). signal 이
   * 끊기면 묻기를 거둔다.
   */
  confirmConnection?(request: ConnectConfirmRequest, signal: AbortSignal): Promise<ConnectConfirmAnswer>;
}

/** 사람이 창에서 답하기를 기다리는 시간(비밀번호 입력 등). 연결 도구와 같다. */
const ANSWER_MS = 300000;

/** 포트포워딩 입력의 문제(에이전트가 읽는다) — 어느 칸이 왜. */
function refuseForward(problem: PortForwardDraftProblem, draft: PortForwardDraft): never {
  const targetless = draft.transport === "ssh" && !draft.targetHost?.trim();
  const [field, message] = (
    {
      nameRequired: ["rule.label", "is required."],
      hostRequired: ["rule.hostId", "is required (a hostId from list_hosts)."],
      localPortInvalid: [
        "rule.bindPort",
        "must be a port from 1 to 65535 (0 picks a free port for ecs-task and container rules).",
      ],
      serviceRequired: ["rule.serviceName", "is required for ecs-task rules."],
      containerRequired:
        draft.transport === "container"
          ? ["rule.containerId", "is required for container rules."]
          : ["rule.containerName", "is required for ecs-task rules."],
      containerNetworkRequired: ["rule.networkName", "is required for container rules."],
      targetPortRequired: ["rule.targetPort", "is required."],
      targetPortInvalid: ["rule.targetPort", "must be a port from 1 to 65535."],
      ssmLoopbackRequired: ["rule.bindAddress", "must be a loopback address such as 127.0.0.1 for aws-ssm rules."],
      remoteHostRequired: ["rule.remoteHost", "is required when rule.targetKind is remote-host."],
      targetHostPortInvalid: [
        targetless ? "rule.targetHost" : "rule.targetPort",
        "is required for local and remote ssh rules (targetHost and targetPort).",
      ],
    } satisfies Record<PortForwardDraftProblem, [string, string]>
  )[problem];
  return badField(field, message);
}

/** 새 호스트에 주지 않은 칸의 값 — 호스트 폼이 처음 보여 주는 값과 같다. */
const newHostDefaults: Partial<Record<HostKind, Record<string, unknown>>> = {
  ssh: { port: 22, username: "", authType: "password" },
  rdp: { port: 3389 },
  vnc: { port: 5900 },
  serial: {
    transport: "local",
    baudRate: 115200,
    dataBits: 8,
    parity: "none",
    stopBits: 1,
    flowControl: "none",
    transmitLineEnding: "none",
    localEcho: false,
    localLineEditing: false,
  },
};
/** 자격증명이 있는 종류. RDP·VNC 는 계정도 자격증명에 딸린다. */
const credentialKinds = new Set<HostKind>(["ssh", "rdp", "vnc"]);
/** 저장소가 정하는 값 — 에이전트가 주어도 받지 않는다. */
const storedOnlyKeys = [
  "id",
  "createdAt",
  "updatedAt",
  "favorite",
  "detectedOs",
  "secretRef",
  "privateKeyPath",
  "certificatePath",
];

/**
 * 저장할 규칙 입력: 지금 규칙(새로 만들면 없다)에 준 필드를 덮는다. 전송 방식마다 그 방식의 필드만 옮긴다 — 방식을
 * 바꿨을 때 앞 방식의 필드가 남지 않게. 칸마다의 검사는 readRuleInput, 규칙 전체의 검사는 화면과 같은
 * checkPortForwardDraft 가 한다.
 */
export function forwardDraft(
  current: PortForwardRuleRecord | null | undefined,
  input: Record<string, unknown>,
  vaultId?: string,
): PortForwardDraft {
  const shown = current ? forwardView(current, vaultId ?? "") : null;
  const merged: Record<string, unknown> = { ...shown, ...readRuleInput(input, shown) };
  const text = (key: string) =>
    typeof merged[key] === "string" ? (merged[key] as string) : "";
  const number = (key: string) =>
    typeof merged[key] === "number" ? (merged[key] as number) : Number.NaN;
  const optionalNumber = (key: string) =>
    typeof merged[key] === "number" ? (merged[key] as number) : null;
  const base = {
    label: text("label"),
    hostId: text("hostId"),
    bindPort: number("bindPort"),
  };
  const oneOf = <T extends string>(key: string, fallback: T) => (merged[key] as T | undefined) ?? fallback;
  const transport = oneOf<Transport>("transport", "ssh");
  if (transport === "ecs-task")
    return {
      ...base,
      transport,
      bindAddress: "127.0.0.1",
      serviceName: text("serviceName"),
      containerName: text("containerName"),
      targetPort: number("targetPort"),
    };
  if (transport === "container")
    return {
      ...base,
      transport,
      bindAddress: "127.0.0.1",
      containerId: text("containerId"),
      containerName: text("containerName"),
      containerRuntime: oneOf("containerRuntime", "docker"),
      networkName: text("networkName"),
      targetPort: number("targetPort"),
    };
  const bindAddress = text("bindAddress") || "127.0.0.1";
  if (transport === "aws-ssm")
    return {
      ...base,
      transport,
      bindAddress,
      targetKind: oneOf("targetKind", "instance-port"),
      targetPort: number("targetPort"),
      remoteHost: text("remoteHost") || null,
    };
  return {
    ...base,
    transport,
    bindAddress,
    mode: oneOf("mode", "local"),
    targetHost: text("targetHost") || null,
    targetPort: optionalNumber("targetPort"),
  };
}

/**
 * 에이전트에게 보이는 저장된 자격증명: 무엇이 저장됐는지(true/false)와 몇 호스트가 쓰는지. 비밀값은 없다. kind 가 없는
 * 옛 항목은 SSH 용이다.
 */
function credentialView(entry: SecretMetadataRecord, vaultId: string) {
  return {
    credentialId: entry.secretRef,
    vaultId,
    label: entry.label,
    kind: entry.kind ?? "ssh",
    ...(entry.username ? { username: entry.username } : {}),
    ...(entry.domain ? { domain: entry.domain } : {}),
    password: entry.hasPassword,
    privateKey: entry.hasManagedPrivateKey,
    passphrase: entry.hasPassphrase,
    certificate: entry.hasCertificate,
    linkedHosts: entry.linkedHostCount,
    updatedAt: entry.updatedAt,
  };
}

const SNIPPET_KEYS = ["label", "command", "keyword"] as const;
function snippetFields(snippet: Pick<SnippetRecord, "label" | "command" | "keyword">) {
  return { label: snippet.label, command: snippet.command, keyword: snippet.keyword ?? null };
}
/** 그룹 저장 함수가 던진 것 — 없는 경로와 이미 있는 경로는 에이전트가 고칠 수 있는 입력이다. */
function groupFailure(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message === "Group not found")
    return new Fault("not_found", {
      message: "No group has this path in this vault.",
      nextStep: "Call list_groups for current paths.",
    });
  try {
    if (message === "Group already exists") badField("newPath", "is already a group in this vault. Choose another path.");
    if (message.startsWith("Group cannot be moved into itself"))
      badField("newPath", "is inside the group being moved. Choose a path outside it.");
  } catch (fault) {
    return fault;
  }
  return error;
}
/** 규칙의 저장 칸(id·시각을 뺀 것) — 무엇이 바뀌었는지 견줄 때 쓴다. */
function forwardFields(rule: PortForwardRuleRecord): Record<string, unknown> {
  const { id: _id, createdAt: _created, updatedAt: _updated, ...fields } = rule;
  return fields;
}
/** 비밀값 입력의 이름(로그에는 바꿨다는 것만 적는다). */
const secretFields: Partial<Record<keyof HostSecretInput, string>> = {
  password: "password",
  passphrase: "passphrase",
  privateKeyPem: "privateKey",
  certificateText: "certificate",
};

/** 지우기 전의 호스트 전부와 저장된 자격증명 — 지운 뒤 안 쓰게 되는 자격증명을 가르는 데 쓴다. */
interface CredentialSnapshot {
  hosts: HostRecord[];
  entries: SecretMetadataRecord[];
}

/** 에이전트에게 보이는 규칙: 저장할 때와 같은 필드에 ruleId·vaultId 를 붙인 것. */
function forwardView(rule: PortForwardRuleRecord, vaultId: string) {
  const { id, createdAt: _created, updatedAt, ...fields } = rule;
  return { ruleId: id, vaultId, ...fields, updatedAt };
}

function runtimeView(runtime: PortForwardRuntimeRecord | undefined) {
  if (!runtime) return { status: "stopped" };
  return {
    status: runtime.status,
    bindAddress: runtime.bindAddress,
    bindPort: runtime.bindPort,
    ...(runtime.message
      ? { message: redactSecrets(runtime.message).slice(0, 512) }
      : {}),
    ...(runtime.startedAt ? { startedAt: runtime.startedAt } : {}),
  };
}

export class DataTools {
  private forwards?: ReturnType<typeof portForwardActions>;
  private hostsAndGroups?: ReturnType<typeof hostGroupActions>;
  private snippetSaving?: ReturnType<typeof snippetActions>;
  /** 창이 켜지 못했다고 알린 포트포워딩(규칙 → 그 이유). 기다리던 작업이 가져간다. */
  private readonly forwardFailures = new Map<string, string>();
  constructor(
    private readonly ctx: MainIpcContext,
    private readonly windows: DataWindows | undefined,
    /** 이 계정·사용자의 도장(작업이 다른 계정의 것과 섞이지 않게). */
    private readonly owner: () => string,
  ) {}

  private get forward() {
    return (this.forwards ??= portForwardActions(this.ctx));
  }
  private get saving() {
    return (this.hostsAndGroups ??= hostGroupActions(this.ctx));
  }
  private get snippets() {
    return (this.snippetSaving ??= snippetActions(this.ctx));
  }
  /** 그 id 의 스니펫(어느 볼트든). 없으면 null. */
  private snippetOf(id: string) {
    return this.ctx.vaults.scopeOfSnippet(id).snippets.getById(id);
  }
  /** 새로 만들 곳으로 고른 볼트(없으면 개인). 이 기기에 없는 볼트면 거절한다. */
  private vaultFor(vaultId: string | undefined) {
    const id = vaultId ?? PERSONAL_VAULT_ID;
    if (!this.ctx.vaults.getScope(id))
      throw new Fault("not_found", {
        message: "No vault has this vaultId on this computer.",
        nextStep: "Use personal, or a team's vaultId from list_hosts.",
      });
    return id;
  }

  /** 데이터 작업의 대상(볼트와 활동 기록에 보일 이름). 데이터 작업이 아니면 undefined. */
  target(name: string, a: Args): Target | undefined {
    if (!isDataTool(name)) return undefined;
    const at = (vaultId: string, label: string, subject?: string): Target => ({
      vaultId,
      label,
      subject,
      data: true,
      stamp: hash(this.owner(), vaultId),
    });
    const vaults = this.ctx.vaults;
    if (name === "port_forward") {
      const rule = a.ruleId ? vaults.getPortForward(a.ruleId) : null;
      if (a.ruleId && !rule) throw this.missing("rule");
      const hostId =
        rule?.hostId ?? (typeof a.rule?.hostId === "string" ? a.rule.hostId : "");
      if (!hostId) badField("rule.hostId", "is required (a hostId from list_hosts).");
      const host = vaults.getHost(hostId);
      if (!host) throw this.missingHost();
      const label =
        typeof a.rule?.label === "string" ? a.rule.label : (rule?.label ?? "");
      return at(
        rule ? vaults.scopeOfPortForward(rule.id).id : vaults.scopeOfHost(host.id).id,
        host.label,
        label,
      );
    }
    if (name === "save_host") {
      const host = a.hostId ? vaults.getHost(a.hostId) : null;
      if (a.hostId && !host) throw this.missingHost();
      const label = typeof a.host?.label === "string" ? a.host.label : "";
      return host
        ? at(vaults.scopeOfHost(host.id).id, label || host.label)
        : at(this.vaultFor(a.vaultId), label || String(a.host?.hostname ?? a.host?.address ?? ""));
    }
    if (name === "delete_host") {
      const hosts = this.hostsOf(a.hostIds ?? []);
      const vaultIds = new Set(hosts.map((host) => vaults.scopeOfHost(host.id).id));
      // 여러 볼트의 호스트를 함께 지우면 개인 볼트의 작업으로 둔다(결과는 지운 사람만 본다).
      return at(
        vaultIds.size === 1 ? [...vaultIds][0] : PERSONAL_VAULT_ID,
        hosts.length > 1 ? `${hosts[0].label} +${hosts.length - 1}` : hosts[0].label,
      );
    }
    if (name === "save_group")
      return at(this.vaultFor(a.vaultId), a.newPath ?? "", a.path);
    if (name === "save_notes" && a.hostId) {
      const host = vaults.getHost(a.hostId);
      if (!host) throw this.missingHost();
      return at(vaults.scopeOfHost(host.id).id, host.label);
    }
    if (name === "delete_group" || name === "save_notes")
      return at(this.vaultFor(a.vaultId), normalizeGroupPath(a.path) ?? a.path ?? "");
    if (name === "snippet") {
      const snippet = a.snippetId ? this.snippetOf(a.snippetId) : null;
      if (a.snippetId && !snippet) throw this.missingSnippet();
      const label = typeof a.snippet?.label === "string" ? a.snippet.label : "";
      return snippet
        ? at(this.ctx.vaults.scopeOfSnippet(snippet.id).id, label || snippet.label)
        : at(this.vaultFor(a.vaultId), label);
    }
    throw new Fault("tool_unavailable");
  }

  /**
   * 새 데이터 작업을 받을지(MCP 호스트 권한). 막은 호스트·그룹은 에이전트에게 없는 것처럼 거절하고, 매번 확인이나 막음이
   * 걸린 호스트·그룹(위 그룹에서 물려받은 것 포함)은 고치거나 옮기거나 지우지 못하게 한다 — 그룹을 옮기거나 지워 확인을
   * 피하지 못하게. 그런 호스트·그룹이 들어 있는 그룹도 지우지 못한다.
   */
  admit(name: string, a: Args) {
    const vaults = this.ctx.vaults;
    const rules = this.ctx.mcpHostRules?.list();
    // 규칙이 없으면 아무것도 막지 않는다(볼트를 읽지 않는다).
    if (!rules?.length) return;
    const access = mcpHostAccessOf(vaults, rules);
    if (name === "port_forward") {
      const rule = a.ruleId ? vaults.getPortForward(a.ruleId) : null;
      const hostIds = [rule?.hostId, typeof a.rule?.hostId === "string" ? a.rule.hostId : undefined];
      for (const hostId of hostIds)
        if (hostId && access.host(hostId).access === "block") throw hostBlocked();
      return;
    }
    if (name === "save_host") {
      const current = a.hostId ? vaults.getHost(a.hostId) : null;
      if (current) refuseChange(access.host(current.id).access);
      // 막은 그룹에는 넣지 않는다(에이전트에게 보이지 않는 그룹이다). 더 엄한 그룹으로 옮기는 것은 막지 않는다.
      // 그룹은 list_hosts 의 이름(group)으로도 온다 — 둘 다 본다.
      const given = givenGroups(a.host);
      const vaultId = current ? vaults.scopeOfHost(current.id).id : (a.vaultId ?? PERSONAL_VAULT_ID);
      for (const group of given.length ? given : [current?.groupName])
        if (typeof group === "string" && access.group(vaultId, group).access === "block") throw hostBlocked();
      return;
    }
    if (name === "save_notes") {
      // 매번 확인은 막지 않는다 — 메모를 고쳐도 되는지는 그 메모의 스위치가 정한다.
      const { access: level } = a.hostId ? access.host(a.hostId) : access.group(a.vaultId ?? PERSONAL_VAULT_ID, a.path);
      if (level === "block") throw hostBlocked();
      return;
    }
    if (name === "delete_host") {
      for (const id of new Set(a.hostIds ?? []))
        if (vaults.getHost(id)) refuseChange(access.host(id).access);
      return;
    }
    if (name === "save_group") {
      const vaultId = a.vaultId ?? PERSONAL_VAULT_ID;
      if (a.path && normalizeGroupPath(a.path)) refuseChange(access.group(vaultId, a.path).access);
      const target = normalizeGroupPath(a.newPath);
      if (target && access.group(vaultId, target).access === "block") throw hostBlocked();
      return;
    }
    if (name === "delete_group") {
      const vaultId = a.vaultId ?? PERSONAL_VAULT_ID;
      const path = normalizeGroupPath(a.path);
      const scope = vaults.getScope(vaultId);
      if (!path || !scope) return; // 잘못된 경로·볼트는 작업이 알린다.
      refuseChange(access.group(vaultId, path).access);
      const inside = (groupPath: string | null | undefined) =>
        isGroupWithinPath(normalizeGroupPath(groupPath), path);
      for (const host of hostsInVault(vaults, vaultId))
        if (inside(host.groupName) && access.host(host.id).access !== "allow") throw hostRestricted();
      for (const group of scope.groups.list())
        if (inside(group.path) && access.group(vaultId, group.path).access !== "allow")
          throw hostRestricted();
    }
  }

  /** 그 볼트를 이 계정이 아직 볼 수 있는지(팀에서 빠졌거나 팀 기능을 껐으면 아니다). */
  vaultOpen(vaultId: string | undefined) {
    return !!this.ctx.vaults.getScope(vaultId ?? PERSONAL_VAULT_ID);
  }

  /** 볼트로 가리킨 요청 영수증(요청 기록)을 아직 볼 수 있는지. */
  hasVaultTarget(target: string) {
    return this.ctx.vaults
      .listScopes()
      .some((scope) => hash("vault", scope.id) === target);
  }

  /** 바로 답하는 읽기. 데이터 읽기가 아니면 undefined. */
  read(name: string, a: Args, account: string) {
    if (name === "list_port_forwards") return this.listForwards(a, account);
    if (name === "get_host") {
      const host = this.ctx.vaults.getHost(a.hostId);
      if (!host) throw this.missingHost();
      const rules = mcpHostAccessOf(this.ctx.vaults, this.ctx.mcpHostRules?.list());
      const { access } = rules.host(host.id);
      if (access === "block") throw hostBlocked();
      return { ...this.hostView(host), ...(access === "ask" ? { access } : {}), notes: this.notesView(host, rules) };
    }
    if (name === "list_credentials") return this.listCredentials(a, account);
    if (name === "list_groups") return this.listGroups(a);
    if (name === "list_snippets") return this.listSnippets(a, account);
    return undefined;
  }

  async run(j: Job): Promise<Record<string, unknown>> {
    j.state = "running";
    try {
      // 저장하는 작업은 못 받은 것을 먼저 받는다(화면의 저장과 같다). 그사이 그만뒀으면 저장하지 않는다.
      if (j.args.action !== "start" && j.args.action !== "stop") {
        await this.ctx.pullFirst();
        if (j.controller.signal.aborted) throw new Fault("cancelled");
      }
      // 고친 것은 볼트 이력에 그 에이전트의 이름으로 남는다.
      return await asOneSave(() => this.save(j), { agent: describeMcpAgent(j.caller.program).name });
    } catch (error) {
      throw this.failure(error, j.name);
    }
  }

  private async save(j: Job): Promise<Record<string, unknown>> {
    if (j.name === "port_forward") return this.portForward(j);
    if (j.name === "save_host") return this.saveHost(j);
    if (j.name === "delete_host") return this.deleteHosts(j);
    if (j.name === "save_group") return this.saveGroup(j);
    if (j.name === "delete_group") return this.deleteGroup(j);
    if (j.name === "save_notes") return this.saveNotes(j);
    if (j.name === "snippet") return this.snippet(j);
    throw new Fault("tool_unavailable");
  }

  /** 창이 부탁받은 포트포워딩을 켜지 못했다고 알렸다. */
  portForwardFailed(ruleId: string, message: string) {
    this.forwardFailures.set(ruleId, message);
  }

  private missing(what: "rule") {
    return new Fault("not_found", {
      message: `No port forward ${what} has this id.`,
      nextStep: "Call list_port_forwards for current ruleIds.",
    });
  }
  private missingSnippet() {
    return new Fault("not_found", {
      message: "No snippet has this snippetId.",
      nextStep: "Call list_snippets for current snippetIds.",
    });
  }
  private snippetView(snippet: SnippetRecord) {
    return {
      snippetId: snippet.id,
      vaultId: this.ctx.vaults.scopeOfSnippet(snippet.id).id,
      label: snippet.label,
      command: snippet.command,
      keyword: snippet.keyword ?? null,
      updatedAt: snippet.updatedAt,
    };
  }
  private listSnippets(a: Args, account: string) {
    const search = a.search?.toLowerCase();
    const rows = this.ctx.vaults
      .listSnippets()
      .map((snippet) => this.snippetView(snippet))
      .filter(
        (row) =>
          (!a.vaultId || row.vaultId === a.vaultId) &&
          (!search ||
            [row.label, row.command, row.keyword].some((v) =>
              v?.toLowerCase().includes(search),
            )),
      );
    return page(rows, a, (r) => r.label + "\0" + r.snippetId, account);
  }
  /** 스니펫 저장(준 필드만 바꾼다)·삭제. 화면과 같은 함수를 쓰고, 열린 창이 바로 다시 읽게 한다. */
  private async snippet(j: Job) {
    const a = j.args;
    if (a.action === "delete") {
      const id = a.snippetId!;
      const removed = this.snippetOf(id);
      if (!removed) throw this.missingSnippet();
      await this.snippets.remove(id);
      this.ctx.emitWorkspaceChanged();
      j.change = "delete";
      j.changes = changesOf(snippetFields(removed), null, { keys: SNIPPET_KEYS });
      return { snippetId: id, deleted: true };
    }
    const current = a.snippetId ? this.snippetOf(a.snippetId) : null;
    if (a.snippetId && !current) throw this.missingSnippet();
    const draft = {
      label: "",
      command: "",
      keyword: null,
      ...(current ? snippetFields(current) : {}),
      ...readSnippetInput(a.snippet ?? {}, current ? this.snippetView(current) : null),
    };
    const record = current
      ? await this.snippets.update(current.id, draft)
      : await this.snippets.create(draft, this.vaultFor(a.vaultId));
    this.ctx.emitWorkspaceChanged();
    j.change = current ? "update" : "create";
    j.changes = changesOf(current ? snippetFields(current) : null, draft, { keys: SNIPPET_KEYS });
    return this.snippetView(record);
  }
  private missingHost() {
    return new Fault("host_unavailable", {
      nextStep: "Call list_hosts for current hostIds.",
    });
  }

  /** 볼트 이름(개인, 팀은 그 이름). */
  private vaultView(vaultId: string) {
    if (vaultId === PERSONAL_VAULT_ID) return { kind: "personal" };
    const team = this.ctx.teams?.list().find((entry) => entry.id === vaultId);
    return { kind: "team", name: team?.name };
  }

  /**
   * 에이전트에게 보이는 호스트: save_host 가 받는 모양 그대로(수정용 변환)의 설정과, 걸린 저장된 자격증명(credentialId)과
   * 그것에 무엇이 저장됐는지. 비밀값은 보이지 않는다.
   */
  private hostView(host: HostRecord) {
    const scope = this.ctx.vaults.scopeOfHost(host.id);
    const fields = hostRecordToDraft(host) as unknown as Record<string, unknown>;
    for (const key of storedOnlyKeys) delete fields[key];
    const secretRef = "secretRef" in host ? host.secretRef : null;
    const meta = secretRef ? scope.secretMetadata.getBySecretRef(secretRef) : null;
    return {
      hostId: host.id,
      vaultId: scope.id,
      vault: this.vaultView(scope.id),
      host: fields,
      ...(credentialKinds.has(host.kind)
        ? {
            credentials: {
              credentialId: meta?.secretRef ?? null,
              password: meta?.hasPassword === true,
              privateKey: meta?.hasManagedPrivateKey === true,
              passphrase: meta?.hasPassphrase === true,
              certificate: meta?.hasCertificate === true,
              ...(meta?.username ? { username: meta.username } : {}),
              ...(meta?.domain ? { domain: meta.domain } : {}),
            },
          }
        : {}),
    };
  }

  /** 그 호스트와 위 그룹들의 메모(가까운 그룹부터)와 고쳐도 되는지. 막은 그룹의 것은 뺀다. */
  private notesView(host: HostRecord, access: McpHostAccessResolver) {
    const scope = this.ctx.vaults.scopeOfHost(host.id);
    // 보기만 하는 팀의 메모는 사용자도 고치지 못한다.
    const editable = this.ctx.vaults.canEditVault(scope.id);
    const view = (notes: NotesRecord | null | undefined) => ({
      text: notes?.text ?? "",
      canEdit: editable && agentsMayEditNotes(notes),
    });
    const records = new Map(scope.groups.list().map((group) => [group.path, group.notes]));
    const groups: Array<{ path: string } & ReturnType<typeof view>> = [];
    for (let path = normalizeGroupPath(host.groupName); path; path = getParentGroupPath(path)) {
      const notes = view(records.get(path));
      if ((notes.text || notes.canEdit) && access.group(scope.id, path).access !== "block")
        groups.push({ path, ...notes });
    }
    return { host: view(host.notes), groups };
  }

  /** 메모 끝에 덧붙이거나 한 부분을 바꾼다. 그 메모의 '에이전트의 메모 수정 허용' 을 꺼 두었으면 거절한다. */
  private saveNotes(j: Job) {
    const a = j.args;
    const change = (notes: NotesRecord | null) => {
      if (!agentsMayEditNotes(notes))
        throw new Fault("permission_denied", {
          message: "The user lets agents read these notes but not edit them. Nothing was saved.",
          nextStep:
            'Carry on without saving. Only the user can change this, with "Allow agents to edit these notes" in Dolgate.',
        });
      const was = notes?.text ?? "";
      let text = a.append!;
      if (a.oldText !== undefined) {
        const parts = was.split(a.oldText);
        if (parts.length !== 2)
          badField(
            "oldText",
            parts.length > 2 ? "occurs more than once in these notes. Give a longer part." : "is not in these notes.",
            "Nothing was saved. Read the current notes with get_host and try again with a new requestId.",
          );
        text = parts.join(a.newText);
      } else if (was) text = `${was}\n${text}`;
      if (text.length > MAX_NOTES_LENGTH)
        badField(
          a.append === undefined ? "newText" : "append",
          `would make these notes ${text.length} characters long; ${MAX_NOTES_LENGTH} is the most.`,
          "Nothing was saved. Shorten what is outdated with oldText and newText first, or save less.",
        );
      return editNotes(notes, text);
    };
    const saved = a.hostId
      ? this.saving.updateHostNotes(a.hostId, change)
      : this.saving.updateGroupNotes(a.path!, change, this.vaultFor(a.vaultId));
    if (!saved) throw a.hostId ? this.missingHost() : groupFailure(new Error("Group not found"));
    j.change = "update";
    j.changes = changesOf({ notes: a.oldText }, { notes: a.append ?? a.newText });
    return { saved: true, length: saved.notes?.text.length ?? 0, maxLength: MAX_NOTES_LENGTH };
  }

  /**
   * 호스트를 만들거나 준 필드만 고친다 — 지금 레코드를 수정용 입력으로 바꾼 것(화면의 복제·그룹 이동과 같은 변환)에 준
   * 필드를 덮어 화면과 같은 저장 함수로 저장한다. 칸마다의 검사는 readHostInput, 호스트 전체의 검사는 호스트 폼과 같고,
   * 다시 읽을 때 버려지지 않는 모양인지도 본다.
   */
  private async saveHost(j: Job) {
    const a = j.args;
    const wanted = a.host ?? {};
    const current = a.hostId ? this.ctx.vaults.getHost(a.hostId) : null;
    if (a.hostId && !current) throw this.missingHost();
    if (current && wanted.kind !== undefined && wanted.kind !== current.kind)
      badField("host.kind", `cannot change (this host is ${current.kind}). Create a new host for another kind.`);
    const kind = (current?.kind ?? wanted.kind) as HostKind;
    if (!hostKinds.includes(kind)) badField("host.kind", `must be one of ${hostKinds.join(", ")}.`);
    const {
      fields: input,
      secrets,
      credentialId,
    } = readHostInput(kind, wanted, current && (hostRecordToDraft(current) as unknown as Record<string, unknown>));
    // 저장된 자격증명을 고르거나(credentialId) 새 값을 주거나 — 폼에서도 둘 중 하나다.
    if (credentialId !== undefined && Object.keys(secrets).length > 0)
      badField(
        "host.credentialId",
        "cannot be given with new credential values (password, privateKey, passphrase, certificate, and for rdp and vnc username and domain). Give one or the other, not both.",
      );
    const base = current
      ? (hostRecordToDraft(current) as unknown as Record<string, unknown>)
      : {
          label: "",
          groupName: null,
          tags: [],
          terminalThemeId: null,
          ...newHostDefaults[kind],
        };
    const draft = { ...base, ...input, kind } as unknown as HostDraft;
    if (draft.kind === "ssh") {
      // 옛 한 홉 칸(jumpHostId)은 첫 홉과 같게 둔다 — 목록을 비웠는데 옛 칸이 남으면 저장소가 그 홉을 되살린다.
      if ("jumpHostIds" in input) draft.jumpHostId = draft.jumpHostIds?.[0] ?? null;
      else if ("jumpHostId" in input) draft.jumpHostIds = draft.jumpHostId ? [draft.jumpHostId] : [];
    }
    checkHostTogether(draft as unknown as Record<string, unknown>, new Set(Object.keys(input)), !current);
    // 이름을 비우면 폼처럼 주소 등에서 만든다.
    draft.label = draft.label.trim() || deriveDefaultHostLabel(draft);
    if (!isHostDraftValid(draft))
      badField(
        "host",
        "is missing what its kind needs (for example a hostname and a port from 1 to 65535). Compare with get_host of a similar host.",
      );
    // 다시 읽을 때 종류마다 꼭 있어야 하는 칸이 없거나 모양이 틀리면 저장소가 그 호스트를 버린다 — 저장하기 전에 같은
    // 규칙으로 본다.
    const at = new Date().toISOString();
    if (!normalizeHostRecord({ ...draft, id: "check", createdAt: at, updatedAt: at }))
      badField(
        "host",
        "has fields of the wrong kind or misses fields its kind needs. Compare with get_host of a similar host.",
      );
    const scope = current
      ? this.ctx.vaults.scopeOfHost(current.id)
      : this.ctx.vaults.getScope(this.vaultFor(a.vaultId));
    if (scope) this.checkReferences(input, scope, current);
    let saved: SecretMetadataRecord | null | undefined;
    if (credentialId !== undefined) {
      saved = this.chosenCredential(draft, credentialId, scope);
      (draft as { secretRef?: string | null }).secretRef = credentialId;
    } else {
      const secretRef = current && "secretRef" in current ? current.secretRef : null;
      saved = secretRef ? scope?.secretMetadata.getBySecretRef(secretRef) : null;
    }
    // 키·인증서 인증은 그 내용이 있어야 한다(호스트 폼과 같다).
    if (draft.kind === "ssh" && (draft.authType === "privateKey" || draft.authType === "certificate")) {
      if (!secrets.privateKeyPem && !saved?.hasManagedPrivateKey)
        badField(
          "host.privateKey",
          `(the PEM text) is needed for authType ${draft.authType}, or a saved one in host.credentialId.`,
        );
      if (draft.authType === "certificate" && !secrets.certificateText && !saved?.hasCertificate)
        badField("host.certificate", "is needed for authType certificate, or a saved one in host.credentialId.");
    }
    // RDP·VNC 의 계정은 비밀번호와 한 자격증명으로 저장한다 — 비밀번호 없이 준 계정은 저장할 곳이 없어 말없이 사라진다.
    if ((kind === "rdp" || kind === "vnc") && secrets.password === undefined && Object.keys(secrets).length > 0)
      badField(
        secrets.username !== undefined ? "host.username" : "host.domain",
        `is saved with the password for ${kind} hosts. Give host.password too, or leave it out: Dolgate asks for the account when the user connects.`,
      );
    // RDP·VNC 의 새 비밀번호만 받았으면 계정은 지금 자격증명의 것을 그대로 쓴다(빠뜨리면 계정 없는 자격증명이 된다).
    if ((kind === "rdp" || kind === "vnc") && secrets.password !== undefined) {
      secrets.username ??= saved?.username ?? undefined;
      secrets.domain ??= saved?.domain ?? undefined;
    }
    const given = Object.keys(secrets).length > 0;
    const currentRef = current && "secretRef" in current ? current.secretRef : null;
    const currentCredential = currentRef ? scope?.secretMetadata.getBySecretRef(currentRef) : null;
    const record = current
      ? await this.saving.updateHost(current.id, draft, given ? secrets : undefined)
      : await this.saving.createHost(draft, secrets, this.vaultFor(a.vaultId));
    // 무엇을 바꿨는지: 에이전트가 준 칸 중 달라진 것, 고른 자격증명, 새로 준 비밀값(값은 적지 않는다).
    const keys = current ? Object.keys(input) : ["kind", ...Object.keys(input).filter((key) => key !== "kind")];
    const changes: McpChange[] = changesOf(
      current ? (base as Record<string, unknown>) : null,
      draft as unknown as Record<string, unknown>,
      { keys, views: this.hostViews() },
    );
    if (credentialId !== undefined && credentialId !== currentRef)
      changes.push({
        field: "credential",
        ...(currentCredential ? { before: currentCredential.label } : {}),
        after: saved?.label ?? credentialId,
      });
    if (kind === "rdp" || kind === "vnc")
      changes.push(
        ...changesOf(
          current ? { username: currentCredential?.username ?? null, domain: currentCredential?.domain ?? null } : null,
          {
            username: secrets.username ?? currentCredential?.username ?? null,
            domain: secrets.domain ?? currentCredential?.domain ?? null,
          },
        ),
      );
    for (const [key, field] of Object.entries(secretFields))
      if (secrets[key as keyof HostSecretInput] !== undefined) changes.push({ field, secret: true });
    j.change = current ? "update" : "create";
    j.changes = changes;
    return this.hostView(record);
  }

  /**
   * 바꿀 참조(점프·터널 호스트, tailnet, 시작 스니펫, AWS 프로필)가 그 볼트에 있는지 — 없는 id 로 저장하면 붙을 때에야
   * 깨진다. 바꾸지 않는 참조는 보지 않는다(가리키는 것이 지워졌어도 다른 칸을 고칠 때 막지 않게).
   */
  private checkReferences(input: Record<string, unknown>, scope: VaultScope, current: HostRecord | null) {
    const sshHost = (field: string, id: string) => {
      const host = id === current?.id ? null : this.ctx.vaults.getHost(id);
      if (host?.kind !== "ssh" || this.ctx.vaults.scopeOfHost(id).id !== scope.id)
        badField(field, "must be the hostId of another ssh host in the same vault (from list_hosts).");
    };
    const known = (key: string, has: (id: string) => boolean, problem: string) => {
      const id = input[key];
      if (typeof id === "string" && !has(id)) badField("host." + key, problem);
    };
    // 홉을 더하거나 뺄 때, 전부터 있던 홉은 다시 보지 않는다.
    const hopsBefore = current?.kind === "ssh" ? [...(current.jumpHostIds ?? []), current.jumpHostId] : [];
    for (const [index, id] of ((input.jumpHostIds as string[] | undefined) ?? []).entries())
      if (!hopsBefore.includes(id)) sshHost(`host.jumpHostIds[${index}]`, id);
    for (const key of ["jumpHostId", "sshTunnelHostId"])
      if (typeof input[key] === "string") sshHost("host." + key, input[key]);
    known(
      "tailnetId",
      (id) => scope.tailnets.list().some((record) => record.id === id),
      "is not a tailnet saved in this host's vault. Copy it from get_host of a host that uses the tailnet.",
    );
    known(
      "awsProfileId",
      (id) => !!scope.awsProfiles.getMetadataById(id),
      "is not an AWS profile saved in this host's vault. Copy it from get_host of a similar host, or leave it out.",
    );
    const startup = input.startupCommand as { type?: string; snippetId?: string } | null | undefined;
    if (startup?.type === "snippet" && !scope.snippets.getById(startup.snippetId!))
      badField("host.startupCommand.snippetId", "is not a snippet in this host's vault (from list_snippets).");
  }

  /** 호스트 칸을 보일 글로 — 점프 호스트는 이름, 환경 변수는 이름만(값은 비밀일 수 있다). */
  private hostViews(): Record<string, FieldView> {
    const label = (id: unknown) =>
      typeof id === "string" ? (this.ctx.vaults.getHost(id)?.label ?? id) : null;
    return {
      jumpHostId: (value) => textOf(label(value)),
      jumpHostIds: (value) => (Array.isArray(value) ? textOf(value.map(label)) : null),
      env: (value) =>
        Array.isArray(value) ? textOf(value.map((entry) => (entry as { key?: unknown } | null)?.key)) : null,
    };
  }

  /** save_host 에 고른 저장된 자격증명: 그 호스트의 볼트에 있고, 호스트 폼이 고르게 하는 것이어야 한다. */
  private chosenCredential(draft: HostDraft, credentialId: string, scope: VaultScope | null | undefined) {
    // 폼도 SSH agent 인증에는 저장된 자격증명을 고르게 하지 않는다.
    if (draft.kind === "ssh" && draft.authType === "agent")
      badField(
        "host.credentialId",
        "cannot be used with authType agent, which uses the SSH agent on the Dolgate computer. Leave it out.",
      );
    const entry = scope?.secretMetadata.getBySecretRef(credentialId);
    if (!entry)
      throw new Fault("not_found", {
        message: "No saved credential in this host's vault has this credentialId.",
        nextStep: "Call list_credentials with the host's vaultId.",
      });
    if (!canUseSavedCredential(draft, entry))
      badField(
        "host.credentialId",
        draft.kind === "ssh"
          ? `does not fit authType ${draft.authType}: password needs a saved password, privateKey a saved private key, certificate a saved private key and certificate. rdp and vnc credentials are not for ssh.`
          : `must be a ${draft.kind} credential with a saved password.`,
      );
    return entry;
  }

  /** 저장된 자격증명(볼트마다). 비밀값은 없고, 무엇이 저장됐는지와 몇 호스트가 쓰는지만 보인다. */
  private listCredentials(a: Args, account: string) {
    const scopes = a.vaultId
      ? [this.ctx.vaults.getScope(this.vaultFor(a.vaultId))!]
      : this.ctx.vaults.listScopes();
    const search = a.search?.toLowerCase();
    const rows = scopes
      .flatMap((scope) => scope.secretMetadata.list().map((entry) => credentialView(entry, scope.id)))
      .filter(
        (row) =>
          !search ||
          [row.label, row.username, row.domain].some((v) => v?.toLowerCase().includes(search)),
      );
    return page(rows, a, (r) => r.label + "\0" + r.credentialId, account);
  }

  /** 지울 호스트들(같은 id 는 한 번). 하나라도 없으면 아무것도 지우지 않고 거절한다. */
  private hostsOf(ids: readonly string[]) {
    const unique = [...new Set(ids)];
    const hosts = unique.map((id) => this.ctx.vaults.getHost(id));
    const missing = unique.filter((_, i) => !hosts[i]);
    if (missing.length)
      throw new Fault("host_unavailable", {
        message: `No host has these hostIds: ${missing.slice(0, 20).join(", ")}. Nothing was deleted.`,
        nextStep: "Call list_hosts for current hostIds.",
      });
    return hosts as HostRecord[];
  }

  private credentialSnapshot(): CredentialSnapshot {
    return {
      hosts: this.ctx.vaults.listHosts(),
      entries: this.ctx.vaults.listScopes().flatMap((scope) => scope.secretMetadata.list()),
    };
  }

  /**
   * 지운 호스트가 쓰던 저장된 자격증명 중 이제 쓰는 호스트가 없는 것을 지운다 — 호스트 삭제 창의 '함께 삭제'와 같은 규칙·
   * 같은 함수다. 화면은 그때 묻고, MCP 는 묻지 않고 지운다. 못 지워도 호스트는 이미 지웠으니 작업은 실패로 돌리지 않는다.
   */
  private async removeUnusedCredentials(
    before: CredentialSnapshot,
    hostIds: string[],
  ): Promise<{ view: Record<string, unknown>; labels: string[] }> {
    const unused = getUnusedSavedCredentialsAfterHostDeletion(before.hosts, before.entries, hostIds);
    if (!unused.length) return { view: { deleted: 0 }, labels: [] };
    try {
      await removeSavedCredentials(this.ctx, unused);
      return {
        view: { deleted: unused.length },
        labels: unused.map((ref) => before.entries.find((entry) => entry.secretRef === ref)?.label ?? ref),
      };
    } catch (error) {
      return {
        view: {
          failed: true,
          message: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 512),
          nextStep:
            "The hosts were deleted, but Dolgate could not delete the saved credentials they no longer use. Tell the user.",
        },
        labels: [],
      };
    } finally {
      // 열린 창이 자격증명 목록도 다시 읽게 한다.
      this.ctx.emitWorkspaceChanged();
    }
  }

  /** 호스트를 지운다 — 화면의 삭제와 같은 함수다(감사 기록·동기화·점프 호스트 목록에서 빼기까지). */
  private async deleteHosts(j: Job) {
    const hosts = this.hostsOf(j.args.hostIds ?? []);
    const before = this.credentialSnapshot();
    const removed = this.saving.removeHosts(hosts.map((host) => host.id));
    const credentials = await this.removeUnusedCredentials(
      before,
      removed.map(({ host }) => host.id),
    );
    j.change = "delete";
    j.changes = [
      ...listChange("hosts", removed.map(({ host }) => host.label), "before"),
      ...listChange("credentials", credentials.labels, "before"),
    ];
    return {
      deleted: removed.map(({ host, vaultId }) => ({ hostId: host.id, label: host.label, vaultId })),
      credentials: credentials.view,
    };
  }

  /**
   * 그룹을 지운다 — 화면과 같은 함수다. 기본은 안의 호스트·하위 그룹을 한 단계 위로 올리고(reparent-descendants),
   * delete-subtree 면 함께 지우며 그 호스트들이 쓰던 자격증명도 delete_host 와 같이 정리한다.
   */
  private async deleteGroup(j: Job) {
    const a = j.args;
    const vaultId = this.vaultFor(a.vaultId);
    const path = normalizeGroupPath(a.path);
    if (!path) badField("path", "must be a group path such as prod/web.");
    const mode = (a.mode ?? "reparent-descendants") as GroupRemoveMode;
    const before = this.credentialSnapshot();
    const groupPaths = new Map(
      this.saving.groupVault(vaultId).groups.list().map((group) => [group.id, group.path]),
    );
    let result: ReturnType<ReturnType<typeof hostGroupActions>["removeGroup"]>;
    try {
      result = this.saving.removeGroup(path, mode, vaultId);
    } catch (error) {
      throw groupFailure(error);
    }
    const credentials = result.removedHostIds.length
      ? await this.removeUnusedCredentials(before, result.removedHostIds)
      : { view: { deleted: 0 }, labels: [] };
    const hostLabels = new Map(before.hosts.map((host) => [host.id, host.label]));
    j.change = "delete";
    j.changes = [
      { field: "path", before: path },
      ...listChange(
        "groups",
        result.removedGroupIds
          .map((id) => groupPaths.get(id))
          .filter((at): at is string => !!at && at !== path),
        "before",
      ),
      ...listChange(
        "hosts",
        result.removedHostIds.map((id) => hostLabels.get(id) ?? id),
        "before",
      ),
      ...listChange("credentials", credentials.labels, "before"),
    ];
    return {
      vaultId,
      path,
      mode,
      deletedGroups: result.removedGroupIds.length,
      deletedHosts: result.removedHostIds.length,
      deletedSavedWorkspaces: result.removedWorkspaceIds.length,
      credentials: credentials.view,
    };
  }

  /** 볼트마다의 그룹: 만든 그룹과, 호스트가 쓰는 경로(그 위 경로까지). 그룹마다 바로 아래 호스트 수. */
  private listGroups(a: Args) {
    const scopes = a.vaultId
      ? [this.vaultFor(a.vaultId)]
      : this.ctx.vaults.listScopes().map((scope) => scope.id);
    const search = a.search?.toLowerCase();
    const groups: { vaultId: string; path: string; hosts: number; hasNotes?: true; access?: "ask" }[] = [];
    // 막은 그룹과 호스트는 에이전트에게 없는 것처럼 뺀다 — 막은 그룹 안이라도 따로 허용한 것이 있으면 그 경로는 보인다.
    const access = mcpHostAccessOf(this.ctx.vaults, this.ctx.mcpHostRules?.list());
    for (const vaultId of scopes) {
      const counts = new Map<string, number>();
      const noted = new Set<string>();
      const add = (path: string | null) => {
        for (let at = path; at; at = getParentGroupPath(at))
          if (!counts.has(at)) counts.set(at, 0);
      };
      for (const group of this.saving.groupVault(vaultId).groups.list())
        if (access.group(vaultId, group.path).access !== "block") {
          add(group.path);
          if (group.notes?.text) noted.add(group.path);
        }
      for (const host of this.ctx.vaults.listHosts()) {
        const path = normalizeGroupPath(host.groupName);
        if (!path || this.ctx.vaults.scopeOfHost(host.id).id !== vaultId) continue;
        if (access.host(host.id).access === "block") continue;
        add(path);
        counts.set(path, (counts.get(path) ?? 0) + 1);
      }
      for (const [path, hosts] of counts)
        if (!search || path.toLowerCase().includes(search))
          groups.push({
            vaultId,
            path,
            hosts,
            ...(noted.has(path) ? { hasNotes: true as const } : {}),
            ...(access.group(vaultId, path).access === "ask" ? { access: "ask" as const } : {}),
          });
    }
    groups.sort((x, y) => x.vaultId.localeCompare(y.vaultId) || x.path.localeCompare(y.path));
    return { groups };
  }

  /**
   * 그룹 만들기(newPath 만 — 없는 위 그룹부터 차례로), 또는 옮기기·이름 바꾸기(path → newPath). 화면과 같은 함수라 그 안의
   * 호스트와 하위 그룹도 따라간다.
   */
  private async saveGroup(j: Job) {
    const a = j.args;
    const vaultId = this.vaultFor(a.vaultId);
    const target = normalizeGroupPath(a.newPath);
    if (!target) badField("newPath", "must be a group path such as prod/web.");
    const existing = () =>
      new Set(this.saving.groupVault(vaultId).groups.list().map((group) => group.path));
    // 새로 만든 그룹(로그와 활동에 보인다).
    const created: string[] = [];
    // 없는 위 그룹을 차례로 만든다(화면에서 한 단계씩 만드는 것과 같다).
    const ensure = async (path: string | null) => {
      if (!path) return;
      const have = existing();
      const parts = path.split("/");
      for (let i = 0; i < parts.length; i++) {
        const at = parts.slice(0, i + 1).join("/");
        if (!have.has(at)) {
          await this.saving.createGroup(parts[i], i ? parts.slice(0, i).join("/") : null, vaultId);
          created.push(at);
        }
      }
    };
    if (!a.path) {
      await ensure(target);
      if (created.length) {
        j.change = "create";
        j.changes = listChange("groups", created, "after");
      }
      return { vaultId, path: target };
    }
    const from = normalizeGroupPath(a.path);
    if (!from) badField("path", "must be a group path such as prod/web.");
    let path = from;
    const parent = getParentGroupPath(target);
    try {
      if (getParentGroupPath(from) !== parent) {
        // 자기 안으로는 옮길 수 없다 — 위 그룹을 만들기 전에 거절한다(빈 그룹만 남지 않게).
        if (isGroupWithinPath(target, from)) throw new Error("Group cannot be moved into itself or one of its descendants");
        await ensure(parent);
        path = (await this.saving.moveGroup(path, parent, vaultId)).nextPath;
      }
      const name = target.split("/").pop()!;
      if (path.split("/").pop() !== name)
        path = (await this.saving.renameGroup(path, name, vaultId)).nextPath;
    } catch (error) {
      throw groupFailure(error);
    }
    if (path !== from || created.length) {
      j.change = "update";
      j.changes = [
        ...(path !== from ? [{ field: "path", before: from, after: path }] : []),
        ...listChange("groups", created, "after"),
      ];
    }
    return { vaultId, path };
  }

  /** 저장·시작 함수가 던진 것을 에이전트가 읽을 실패로 바꾼다(원문은 가려서 싣는다). */
  private failure(error: unknown, tool: string) {
    if (error instanceof Fault) return error;
    // 엔진이 던진 것은 Dolgate 의 버그다. 원문은 에이전트에게 뜻이 없고 내부 모양만 드러낸다 — 개발자가 볼 로그에만 남긴다.
    if ([TypeError, RangeError, ReferenceError, SyntaxError].some((kind) => error instanceof kind)) {
      console.error(`[mcp] ${tool} hit an internal error`, redactSecrets(String((error as Error).stack)));
      return new Fault("execution_failed", {
        message: "Dolgate hit an internal error. This is a bug in Dolgate, not a mistake in your arguments.",
        nextStep:
          "Do not repeat the request. Check with the matching list or get tool whether anything was saved, and tell the user.",
      });
    }
    const message = redactSecrets(
      error instanceof Error ? error.message : String(error),
    ).slice(0, 512);
    if ((error as { name?: unknown } | null)?.name === "TeamVaultReadOnlyError")
      return new Fault("permission_denied", {
        message,
        nextStep:
          "The user can only view this team vault, so Dolgate did not change it. Tell the user.",
      });
    return new Fault("execution_failed", {
      message,
      nextStep: "Read message for the cause and tell the user if it needs them.",
    });
  }

  private listForwards(a: Args, account: string) {
    const { rules, runtimes } = this.ctx.listPortForwardSnapshot();
    const search = a.search?.toLowerCase();
    // 막은 호스트의 포트포워딩은 에이전트에게 없는 것처럼 뺀다.
    const access = mcpHostAccessOf(this.ctx.vaults, this.ctx.mcpHostRules?.list());
    if (a.hostId && access.host(a.hostId).access === "block") throw hostBlocked();
    const rows = rules
      .filter(
        (rule) =>
          access.host(rule.hostId).access !== "block" &&
          (!a.hostId || rule.hostId === a.hostId) &&
          (!search ||
            [rule.label, this.ctx.vaults.getHost(rule.hostId)?.label].some((v) =>
              v?.toLowerCase().includes(search),
            )),
      )
      .map((rule) => ({
        ...forwardView(rule, this.ctx.vaults.scopeOfPortForward(rule.id).id),
        hostLabel: this.ctx.vaults.getHost(rule.hostId)?.label,
        runtime: runtimeView(runtimes.find((r) => r.ruleId === rule.id)),
      }));
    return page(rows, a, (r) => r.label + "\0" + r.ruleId, account);
  }

  /** 규칙 칸을 보일 글로 — 호스트는 이름. */
  private forwardViews(): Record<string, FieldView> {
    return {
      hostId: (value) =>
        typeof value === "string" ? textOf(this.ctx.vaults.getHost(value)?.label ?? value) : null,
    };
  }

  private runtime(ruleId: string) {
    return this.ctx.coreManager
      .listPortForwardRuntimes()
      .find((runtime) => runtime.ruleId === ruleId);
  }

  /** 규칙의 호스트: 있어야 하고, 전송 방식에 맞는 종류여야 하고, 고칠 때는 규칙과 같은 볼트여야 한다. */
  private checkForwardHost(draft: PortForwardDraft, current: PortForwardRuleRecord | null) {
    if (current && current.hostId === draft.hostId && current.transport === draft.transport) return;
    const vaults = this.ctx.vaults;
    const host = vaults.getHost(draft.hostId);
    if (!host) badField("rule.hostId", "is not a saved host (from list_hosts).");
    if (!transportHosts[draft.transport].includes(host.kind)) {
      const fits = transports.filter((transport) => transportHosts[transport].includes(host.kind));
      badField(
        "rule.transport",
        `${draft.transport} does not work with this host (${host.kind}). ` +
          (fits.length ? `It takes ${fits.join(" or ")}.` : "Port forwards need an ssh, aws-ec2, aws-ecs or warpgate-ssh host."),
      );
    }
    if (current && vaults.scopeOfHost(host.id).id !== vaults.scopeOfPortForward(current.id).id)
      badField("rule.hostId", "must stay in the rule's vault. Create a new rule for a host in another vault.");
  }

  private async portForward(j: Job) {
    const a = j.args;
    if (a.action === "save") {
      const current = a.ruleId ? this.ctx.vaults.getPortForward(a.ruleId) : null;
      if (a.ruleId && !current) throw this.missing("rule");
      const draft = forwardDraft(
        current,
        a.rule ?? {},
        current ? this.ctx.vaults.scopeOfPortForward(current.id).id : undefined,
      );
      const problem = checkPortForwardDraft(draft);
      if (problem) refuseForward(problem, draft);
      this.checkForwardHost(draft, current);
      const tidy = tidyPortForwardDraft(draft);
      const record = current
        ? await this.forward.update(current.id, tidy)
        : await this.forward.create(tidy);
      // 열린 창이 바로 다시 읽게 한다(저장 함수는 부른 창에만 결과를 돌려준다).
      this.ctx.emitWorkspaceChanged();
      const fields = tidy as unknown as Record<string, unknown>;
      const was = current ? forwardFields(current) : null;
      j.change = current ? "update" : "create";
      j.changes = changesOf(was, fields, {
        // 전송 방식을 바꿨으면 앞 방식에만 있던 칸이 없어진 것도 보인다.
        keys: [
          ...new Set([
            ...Object.keys(fields),
            ...(was && was.transport !== fields.transport ? Object.keys(was) : []),
          ]),
        ],
        views: this.forwardViews(),
      });
      return {
        rule: forwardView(record, this.ctx.vaults.scopeOfPortForward(record.id).id),
      };
    }
    const ruleId = a.ruleId!;
    if (!this.ctx.vaults.getPortForward(ruleId)) throw this.missing("rule");
    if (a.action === "delete") {
      const removed = this.ctx.vaults.getPortForward(ruleId)!;
      await this.forward.remove(ruleId);
      this.ctx.emitWorkspaceChanged();
      j.change = "delete";
      j.changes = changesOf(forwardFields(removed), null, { views: this.forwardViews() });
      return { ruleId, deleted: true };
    }
    if (a.action === "stop") {
      await this.forward.stop(ruleId);
      return { ruleId, runtime: runtimeView(this.runtime(ruleId)) };
    }
    return this.startForward(j, ruleId);
  }

  /**
   * 포트포워딩을 켠다 — 사람이 시작을 누른 것과 같은 함수다. OTP·호스트 키 같은 물음은 그 창이 띄우고, 그동안 에이전트에게는
   * 사용자를 기다린다고 알린다. 저장한 비밀번호가 없으면 창에 맡겨 그 창이 묻게 하고 켜질 때까지 기다린다.
   */
  private async startForward(j: Job, ruleId: string) {
    const signal = j.controller.signal;
    if (this.runtime(ruleId)?.status === "running")
      return { ruleId, runtime: runtimeView(this.runtime(ruleId)) };
    // 매번 확인 호스트 — 켜기 전에 사람에게 묻는다(포트포워딩도 그 호스트에 연결한다).
    const hostId = this.ctx.vaults.getPortForward(ruleId)?.hostId;
    if (hostId && mcpHostAccessOf(this.ctx.vaults, this.ctx.mcpHostRules?.list()).host(hostId).access === "ask") {
      if (!this.windows?.confirmConnection) throw new Fault("tool_unavailable");
      j.waitingFor = "connect_confirm";
      let answer: ConnectConfirmAnswer;
      try {
        answer = await this.windows.confirmConnection(
          {
            hostId,
            host: this.ctx.vaults.getHost(hostId)?.label ?? "",
            program: j.caller.program,
          },
          signal,
        );
      } finally {
        j.waitingFor = undefined;
      }
      if (signal.aborted) throw new Fault("cancelled");
      if (answer !== "allow") throw connectionDenied(answer);
    }
    let asked = false;
    const watch = setInterval(() => {
      j.waitingFor =
        this.ctx.coreManager.endpointPrompt?.(ruleId) ??
        (asked ? "credentials_required" : undefined);
    }, 200);
    // 그만두면 켜던 것도 끈다.
    const stop = () => void this.forward.stop(ruleId).catch(() => undefined);
    signal.addEventListener("abort", stop, { once: true });
    try {
      this.forwardFailures.delete(ruleId);
      const starting = this.forward.start(ruleId);
      // 그만둬서 기다리지 않게 된 시작의 실패는 여기서 끝낸다(아무도 받지 않는 거부가 되지 않게).
      starting.catch(() => undefined);
      const started = await Promise.race([
        starting,
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(new Fault("cancelled")), {
            once: true,
          }),
        ),
      ]);
      if (!("credentialsNeeded" in started))
        return { ruleId, runtime: runtimeView(started) };
      if (!this.windows?.startPortForward?.(ruleId))
        throw new Fault("credentials_required", {
          nextStep:
            "Dolgate has no saved password for this host or one of its jump hosts, and no Dolgate window is open to ask for it. Ask the user to open Dolgate and start this port forward there once, then retry.",
        });
      asked = true;
      j.waitingFor = "credentials_required";
      const deadline = j.start + ANSWER_MS;
      for (;;) {
        await wait(200);
        signal.throwIfAborted();
        const runtime = this.runtime(ruleId);
        if (runtime?.status === "running") return { ruleId, runtime: runtimeView(runtime) };
        if (runtime?.status === "error")
          throw new Fault("execution_failed", {
            message: runtime.message ? redactSecrets(runtime.message).slice(0, 512) : undefined,
            nextStep: "Read message for the cause and tell the user if it needs them.",
          });
        const failed = this.forwardFailures.get(ruleId);
        if (failed !== undefined) {
          this.forwardFailures.delete(ruleId);
          throw new Fault("execution_failed", {
            message: redactSecrets(failed).slice(0, 512),
            nextStep: "Read message for the cause and tell the user if it needs them.",
          });
        }
        if (Date.now() > deadline)
          throw new Fault("authentication_timeout", {
            nextStep:
              "Nobody entered the password for this port forward in Dolgate within 5 minutes. Ask the user to be at the Dolgate window, then retry with a new requestId.",
          });
      }
    } catch (error) {
      if (signal.aborted) throw new Fault("cancelled");
      throw error;
    } finally {
      clearInterval(watch);
      signal.removeEventListener("abort", stop);
      j.waitingFor = undefined;
    }
  }
}

/** 목록을 이름 순으로 나눠 준다(커서는 같은 조건의 다음 쪽). backend.ts 의 page 와 같은 규칙. */
function page<T>(rows: T[], a: Args, key: (r: T) => string, scope: string) {
  const filter = hash(scope, "data", a.hostId, a.vaultId, a.search);
  rows.sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
  const index = a.cursor
    ? rows.findIndex((r) => hash(filter, key(r)) === a.cursor) + 1
    : 0;
  if (a.cursor && !index) throw new Fault("invalid_cursor");
  const items = rows.slice(index, index + (a.limit ?? 100));
  return {
    items,
    nextCursor:
      index + items.length < rows.length
        ? hash(filter, key(items[items.length - 1]))
        : null,
  };
}
