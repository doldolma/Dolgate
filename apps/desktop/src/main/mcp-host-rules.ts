import { createMcpHostAccess, materializeImplicitHostGroups, type GroupRecord, type McpHostAccessResolver, type VaultSet } from "@shared";

/**
 * 지금 볼트들의 호스트·그룹과 정해 둔 규칙(개인 설정)으로 만든, 에이전트의 호스트 권한 판정기. 기록 없이 호스트 경로로만 있는 그룹도
 * 넣는다 — 그 id 는 기기마다 같게 정해진다.
 */
export function mcpHostAccessOf(vaults: VaultSet): McpHostAccessResolver {
  const groups = new Map<string, GroupRecord[]>();
  return createMcpHostAccess({
    rules: vaults.personal.settings.mcpHostRules,
    hostOf: (hostId) => {
      const host = vaults.getHost(hostId);
      return host && { vaultId: vaults.scopeOfHost(hostId).id, groupName: host.groupName };
    },
    groupsOf: (vaultId) => {
      const known = groups.get(vaultId);
      if (known) {
        return known;
      }
      const scope = vaults.getScope(vaultId);
      const list = scope ? materializeImplicitHostGroups(scope.groups.list(), scope.hosts.list()) : [];
      groups.set(vaultId, list);
      return list;
    },
  });
}
