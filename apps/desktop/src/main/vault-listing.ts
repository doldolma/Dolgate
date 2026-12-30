import type {
  DnsOverrideRecord,
  GroupRecord,
  HostRecord,
  KnownHostRecord,
  ManagedAwsProfilePayload,
  ManagedSecretPayload,
  PortForwardRuleRecord,
  SavedWorkspaceRecord,
  SnippetRecord,
  TailnetPayload,
  VaultScope,
} from "@shared";

/** 볼트 하나의 것을 종류마다 편 것. 내보내기·가져오기와 볼트 사이 복사가 이것을 읽는다. 비밀값도 들었다. */
export interface VaultListing {
  groups: GroupRecord[];
  hosts: HostRecord[];
  workspaces: SavedWorkspaceRecord[];
  secrets: ManagedSecretPayload[];
  knownHosts: KnownHostRecord[];
  portForwards: PortForwardRuleRecord[];
  dnsOverrides: DnsOverrideRecord[];
  awsProfiles: ManagedAwsProfilePayload[];
  snippets: SnippetRecord[];
  tailnets: TailnetPayload[];
}

export const EMPTY_LISTING: VaultListing = {
  groups: [],
  hosts: [],
  workspaces: [],
  secrets: [],
  knownHosts: [],
  portForwards: [],
  dnsOverrides: [],
  awsProfiles: [],
  snippets: [],
  tailnets: [],
};

export function listVault(scope: VaultScope): VaultListing {
  return {
    groups: scope.groups.list(),
    hosts: scope.hosts.list().map((host) => withVaultUsername(scope, host)),
    workspaces: scope.workspaces.list(),
    secrets: scope.credentials.list(),
    knownHosts: scope.knownHosts.list(),
    portForwards: scope.portForwards.list(),
    dnsOverrides: scope.dnsOverrides.list(),
    awsProfiles: scope.awsProfiles.list(),
    snippets: scope.snippets.list(),
    tailnets: scope.tailnets.list(),
  };
}

/** 팀에 사용자 이름이 없으면 화면에는 내 것이 보인다. 그것은 팀의 것이 아니므로 비운다 — 내 자격 증명은 따로 옮긴다. */
function withVaultUsername({ vault }: VaultScope, host: HostRecord): HostRecord {
  return host.kind === "ssh" ? { ...host, username: String(vault.get("hosts", host.id)?.username ?? "") } : host;
}
