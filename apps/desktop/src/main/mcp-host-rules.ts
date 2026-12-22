import {
  createMcpHostAccess,
  materializeImplicitHostGroups,
  mcpHostRuleId,
  serverTimeOf,
  writeTimeAfter,
  type McpHostAccess,
  type McpHostAccessResolver,
  type McpHostRuleRecord,
  type McpHostRuleTarget,
} from "@shared";
import type { SyncOutboxRepository } from "./database";
import type { DesktopStateFile } from "./state-storage";
import type { VaultCatalog } from "./vault-catalog";

/**
 * MCP 호스트 권한 규칙의 저장(개인 설정 — state.settings.mcpHostRules). 정하지 않은 호스트는 허용이고, 직접 정한 것만
 * 여기 있다. 개인 볼트로 동기화한다(종류 mcpHostRules, sync-service). 지운 규칙은 지움 대기열로 올린다.
 */

const KIND = "mcpHostRules";
const listeners = new Set<() => void>();

/** 규칙을 읽고 쓰는 상태 저장소(데스크톱 상태 파일). */
export interface McpHostRuleStorage {
  getState(): DesktopStateFile;
  updateState(mutator: (state: DesktopStateFile) => void): unknown;
}

/** 지운 규칙을 올릴 개인 볼트의 지움 대기열. */
export type McpHostRuleOutbox = Pick<SyncOutboxRepository, "upsertDeletion">;

/** 규칙이 바뀌면(이 기기에서 고침·다른 기기에서 받음) 부른다. 화면과 MCP 가 다시 읽는다. */
export function onMcpHostRulesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyMcpHostRulesChanged(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 한 곳이 실패해도 나머지는 알린다.
    }
  }
}

export function listMcpHostRules(storage: McpHostRuleStorage): McpHostRuleRecord[] {
  return storage.getState().settings.mcpHostRules ?? [];
}

/**
 * 규칙을 정한다. access 가 null 이면 지운다 — 그 대상은 위 그룹을 따른다(맨 위면 허용). 바뀌었으면 true.
 *
 * 시각은 그 규칙의 마지막 시각(로컬·서버)보다 뒤로 적는다 — 다른 기기 시계가 빨라도 이 기기에서 고친 것이 이기게.
 * 다시 정하면 남아 있던 지움 대기를 거둔다(남기면 다음 올리기가 방금 정한 것을 지운다).
 */
export function setMcpHostRule(
  storage: McpHostRuleStorage,
  outbox: McpHostRuleOutbox,
  target: McpHostRuleTarget,
  targetId: string,
  access: McpHostAccess | null,
  now: string = new Date().toISOString(),
): boolean {
  const id = mcpHostRuleId(target, targetId);
  const current = listMcpHostRules(storage).find((rule) => rule.id === id);
  if (access === null ? !current : current?.access === access) return false;
  let removedAt: string | null = null;
  storage.updateState((state) => {
    const rules = state.settings.mcpHostRules ?? [];
    const before = rules.find((rule) => rule.id === id);
    const last = latest(before?.updatedAt, serverTimeOf(state.sync.position.serverAt, KIND, id));
    if (access === null) {
      state.settings.mcpHostRules = rules.filter((rule) => rule.id !== id);
      removedAt = writeTimeAfter(now, last);
      return;
    }
    const next: McpHostRuleRecord = {
      id,
      target,
      targetId,
      access,
      updatedAt: writeTimeAfter(now, last),
    };
    state.settings.mcpHostRules = before
      ? rules.map((rule) => (rule.id === id ? next : rule))
      : [...rules, next];
    state.data.syncOutbox = state.data.syncOutbox.filter(
      (entry) => !(entry.kind === KIND && entry.recordId === id),
    );
  });
  if (removedAt) outbox.upsertDeletion(KIND, id, removedAt);
  notifyMcpHostRulesChanged();
  return true;
}

/**
 * 지운 호스트·그룹의 규칙을 같이 지운다(지움도 올린다). 남겨 두면 적용할 대상 없이 쌓인다. 지울 규칙이 없으면 상태
 * 파일을 건드리지 않는다.
 */
export function forgetMcpHostRules(
  storage: McpHostRuleStorage,
  outbox: McpHostRuleOutbox,
  target: McpHostRuleTarget,
  targetIds: Iterable<string>,
  now: string = new Date().toISOString(),
): void {
  const ids = new Set([...targetIds].map((targetId) => mcpHostRuleId(target, targetId)));
  if (!ids.size || !listMcpHostRules(storage).some((rule) => ids.has(rule.id))) return;
  const removed: Array<{ id: string; at: string }> = [];
  storage.updateState((state) => {
    const rules = state.settings.mcpHostRules ?? [];
    for (const rule of rules)
      if (ids.has(rule.id))
        removed.push({
          id: rule.id,
          at: writeTimeAfter(
            now,
            latest(rule.updatedAt, serverTimeOf(state.sync.position.serverAt, KIND, rule.id)),
          ),
        });
    state.settings.mcpHostRules = rules.filter((rule) => !ids.has(rule.id));
  });
  for (const entry of removed) outbox.upsertDeletion(KIND, entry.id, entry.at);
  if (removed.length) notifyMcpHostRulesChanged();
}

/** 앱이 쓰는 규칙 저장소(IPC 컨텍스트에 실린다). */
export class McpHostRuleStore {
  constructor(
    private readonly storage: McpHostRuleStorage,
    private readonly outbox: McpHostRuleOutbox,
  ) {}
  list(): McpHostRuleRecord[] {
    return listMcpHostRules(this.storage);
  }
  set(target: McpHostRuleTarget, targetId: string, access: McpHostAccess | null): boolean {
    return setMcpHostRule(this.storage, this.outbox, target, targetId, access);
  }
  forget(target: McpHostRuleTarget, targetIds: Iterable<string>): void {
    forgetMcpHostRules(this.storage, this.outbox, target, targetIds);
  }
}

const ALLOW_ALL: McpHostAccessResolver = createMcpHostAccess({
  rules: [],
  hostOf: () => null,
  groupsOf: () => [],
});

/**
 * 지금 볼트들의 호스트·그룹으로 만든 판정기. 기록 없이 호스트 경로로만 있는 그룹도 넣는다(그 id 는 기기마다 같게 정해진다
 * — materializeImplicitHostGroups). 규칙이 하나도 없으면 볼트를 읽지 않고 모두 허용이다.
 */
export function mcpHostAccessOf(
  vaults: VaultCatalog,
  rules: readonly McpHostRuleRecord[] | undefined,
): McpHostAccessResolver {
  if (!rules?.length) return ALLOW_ALL;
  const groups = new Map<string, ReturnType<typeof materializeImplicitHostGroups>>();
  return createMcpHostAccess({
    rules,
    hostOf: (hostId) => {
      const host = vaults.getHost(hostId);
      if (!host) return null;
      return { vaultId: vaults.scopeOfHost(hostId).id, groupName: host.groupName };
    },
    groupsOf: (vaultId) => {
      let list = groups.get(vaultId);
      if (!list) {
        const scope = vaults.getScope(vaultId);
        list = scope ? materializeImplicitHostGroups(scope.groups.list(), hostsInVault(vaults, vaultId)) : [];
        groups.set(vaultId, list);
      }
      return list;
    },
  });
}

/** 그 볼트의 호스트(카탈로그를 거쳐 읽는다). */
export function hostsInVault(vaults: VaultCatalog, vaultId: string) {
  return vaults.listHosts().filter((host) => vaults.scopeOfHost(host.id).id === vaultId);
}

function latest(...times: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const time of times) {
    if (!time || Number.isNaN(Date.parse(time))) continue;
    if (!best || Date.parse(time) > Date.parse(best)) best = time;
  }
  return best;
}
