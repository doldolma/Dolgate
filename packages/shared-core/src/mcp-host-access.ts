import type { GroupRecord } from './models';
import { getParentGroupPath, normalizeGroupPath } from './group-paths';

/**
 * MCP 호스트 권한 — 에이전트가 이 호스트를 쓸 수 있는가.
 *
 * - allow: 확인 없이 쓴다(기본).
 * - ask: MCP 가 이 호스트에 새로 연결할 때마다 사용자에게 묻는다. 허용하면 그 연결이 끊길 때까지 다시 묻지 않는다.
 * - block: 에이전트에게는 없는 호스트처럼 — 목록에서 빠지고 모든 도구가 거절한다.
 *
 * 직접 정한 것만 저장한다(그룹이나 호스트에). 호스트에 정한 것이 먼저, 없으면 가장 가까운 위 그룹의 것, 그것도 없으면
 * 허용이다. 사람마다 다른 설정이라 호스트 레코드에 넣지 않고 개인 볼트에 따로 동기화한다(종류 mcpHostRules) — 팀
 * 호스트에 정한 것도 그 사람 것이다. 모든 에이전트에 똑같이 적용한다.
 */
export type McpHostAccess = 'allow' | 'ask' | 'block';

export const MCP_HOST_ACCESS_LEVELS: readonly McpHostAccess[] = ['allow', 'ask', 'block'];

export type McpHostRuleTarget = 'host' | 'group';

export interface McpHostRuleRecord {
  /**
   * `host:<호스트 id>` 또는 `group:<그룹 id>`. 같은 대상은 어느 기기에서 정해도 같은 레코드라 나중에 고친 것이 이긴다.
   * 그룹은 경로가 아니라 id 로 묶는다 — 이름을 바꾸거나 옮겨도 규칙이 따라간다.
   */
  id: string;
  target: McpHostRuleTarget;
  targetId: string;
  access: McpHostAccess;
  updatedAt: string;
}

export function mcpHostRuleId(target: McpHostRuleTarget, targetId: string): string {
  return `${target}:${targetId}`;
}

export function isMcpHostAccess(value: unknown): value is McpHostAccess {
  return value === 'allow' || value === 'ask' || value === 'block';
}

/**
 * 읽은·받은 값을 규칙으로 고른다. 모양이 틀리면(다른 버전이 만든 모르는 단계 등) null — 그 규칙은 없는 것으로 본다.
 * id 가 대상과 맞지 않는 것도 버린다(같은 대상의 규칙이 둘이 되면 어느 것을 따를지 기기마다 갈린다).
 */
export function normalizeMcpHostRuleRecord(value: unknown): McpHostRuleRecord | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const target = record.target;
  if (target !== 'host' && target !== 'group') return null;
  const targetId = record.targetId;
  if (typeof targetId !== 'string' || targetId.length === 0) return null;
  if (!isMcpHostAccess(record.access)) return null;
  const updatedAt = record.updatedAt;
  if (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) return null;
  const id = mcpHostRuleId(target, targetId);
  if (record.id !== id) return null;
  return { id, target, targetId, access: record.access, updatedAt };
}

/** 규칙 목록을 고르고 같은 대상은 나중에 고친 것 하나만 남긴다. */
export function normalizeMcpHostRules(value: unknown): McpHostRuleRecord[] {
  if (!Array.isArray(value)) return [];
  const byId = new Map<string, McpHostRuleRecord>();
  for (const item of value) {
    const rule = normalizeMcpHostRuleRecord(item);
    if (!rule) continue;
    const current = byId.get(rule.id);
    if (!current || Date.parse(rule.updatedAt) > Date.parse(current.updatedAt)) byId.set(rule.id, rule);
  }
  return [...byId.values()];
}

export interface McpHostAccessResult {
  access: McpHostAccess;
  /** 어디서 정해졌나 — 호스트 자기 규칙, 위 그룹(그 그룹 id), 아무도 정하지 않음(허용). */
  from: 'host' | 'group' | 'default';
  groupId?: string;
}

const DEFAULT_ACCESS: McpHostAccessResult = { access: 'allow', from: 'default' };

export interface McpHostAccessInput {
  rules: readonly McpHostRuleRecord[];
  /** 호스트 id → 그 호스트의 볼트와 그룹 경로. 모르는 호스트면 null(기본값 허용). */
  hostOf: (hostId: string) => { vaultId: string; groupName?: string | null } | null;
  /**
   * 그 볼트의 그룹. 기록 없이 호스트 경로로만 있는 그룹은 materializeImplicitHostGroups 로 채워 넘긴다 — 그 그룹에
   * 정한 규칙의 id 가 거기서 나온다.
   */
  groupsOf: (vaultId: string) => readonly GroupRecord[];
}

export interface McpHostAccessResolver {
  /** 이 호스트의 실제 단계. */
  host(hostId: string): McpHostAccessResult;
  /** 이 볼트의 이 경로 그룹의 실제 단계(위 그룹에서 물려받은 것 포함). 경로가 없으면(맨 위) 기본값. */
  group(vaultId: string, path: string | null | undefined): McpHostAccessResult;
  /** 이 볼트의 이 경로 그룹 기록(없으면 undefined). */
  groupRecord(vaultId: string, path: string | null | undefined): GroupRecord | undefined;
}

/** 규칙 판정기. 목록과 규칙을 한 번 받아 여러 번 묻는다(목록이 바뀌면 새로 만든다). */
export function createMcpHostAccess(input: McpHostAccessInput): McpHostAccessResolver {
  const rules = new Map(input.rules.map((rule) => [rule.id, rule]));
  const groupIndex = new Map<string, Map<string, GroupRecord>>();
  const groupsByPath = (vaultId: string) => {
    let index = groupIndex.get(vaultId);
    if (!index) {
      index = new Map();
      for (const group of input.groupsOf(vaultId)) {
        const path = normalizeGroupPath(group.path);
        if (path && !index.has(path)) index.set(path, group);
      }
      groupIndex.set(vaultId, index);
    }
    return index;
  };
  const groupRecord = (vaultId: string, path: string | null | undefined) => {
    const normalized = normalizeGroupPath(path);
    return normalized ? groupsByPath(vaultId).get(normalized) : undefined;
  };
  const group = (vaultId: string, path: string | null | undefined): McpHostAccessResult => {
    for (let current = normalizeGroupPath(path); current; current = getParentGroupPath(current)) {
      const record = groupsByPath(vaultId).get(current);
      if (!record) continue;
      const rule = rules.get(mcpHostRuleId('group', record.id));
      if (rule) return { access: rule.access, from: 'group', groupId: record.id };
    }
    return DEFAULT_ACCESS;
  };
  return {
    host(hostId) {
      const own = rules.get(mcpHostRuleId('host', hostId));
      if (own) return { access: own.access, from: 'host' };
      const info = input.hostOf(hostId);
      return info ? group(info.vaultId, info.groupName) : DEFAULT_ACCESS;
    },
    group,
    groupRecord,
  };
}
