/** 볼트 하나를 종류마다의 자리로 펼친 것. 화면·접속·에이전트는 이것으로만 볼트를 읽고 고친다. */
import type { LocalValues } from "./local-values";
import { AwsProfiles } from "./records/aws-profiles";
import { Credentials } from "./records/credentials";
import { DnsOverrides } from "./records/dns-overrides";
import { Groups } from "./records/groups";
import { Hosts } from "./records/hosts";
import { KnownHosts } from "./records/known-hosts";
import { MyTeamValues } from "./records/my-team-values";
import { PortForwards } from "./records/port-forwards";
import { AccountSettings } from "./records/settings";
import { Snippets } from "./records/snippets";
import { Tailnets } from "./records/tailnets";
import { TeamAwsProfiles, TeamHosts, TeamKnownHosts, TeamTailnets, TeamWorkspaces } from "./records/team-records";
import { Workspaces } from "./records/workspaces";
import type { Vault } from "./vault";

export const PERSONAL_VAULT_ID = "personal";

export interface VaultScope {
  /** 개인 볼트는 PERSONAL_VAULT_ID, 팀 볼트는 팀 ID. */
  readonly id: string;
  readonly vault: Vault;
  readonly local: LocalValues;
  readonly hosts: Hosts;
  readonly groups: Groups;
  readonly portForwards: PortForwards;
  readonly dnsOverrides: DnsOverrides;
  readonly snippets: Snippets;
  readonly workspaces: Workspaces;
  readonly knownHosts: KnownHosts;
  readonly credentials: Credentials;
  readonly awsProfiles: AwsProfiles;
  readonly tailnets: Tailnets;
  /** 팀 볼트에서 나만의 값. 개인 볼트면 null — 기록 안에 있다. */
  readonly mine: MyTeamValues | null;
}

export interface PersonalScope extends VaultScope {
  readonly settings: AccountSettings;
}

export interface TeamScope extends VaultScope {
  readonly mine: MyTeamValues;
}

export function openPersonalScope(vault: Vault, local: LocalValues): PersonalScope {
  const hosts = new Hosts(vault);
  return {
    ...common(PERSONAL_VAULT_ID, vault, local, hosts),
    workspaces: new Workspaces(vault, local),
    knownHosts: new KnownHosts(vault, local),
    awsProfiles: new AwsProfiles(vault, hosts),
    tailnets: new Tailnets(vault, hosts),
    mine: null,
    settings: new AccountSettings(vault),
  };
}

export function openTeamScope(teamId: string, vault: Vault, mineVault: Vault, local: LocalValues): TeamScope {
  const mine = new MyTeamValues(mineVault);
  const hosts = new TeamHosts(vault, mine, local);
  return {
    ...common(teamId, vault, local, hosts),
    workspaces: new TeamWorkspaces(vault, mine, local),
    knownHosts: new TeamKnownHosts(vault, mine, local),
    awsProfiles: new TeamAwsProfiles(vault, hosts, local),
    tailnets: new TeamTailnets(vault, hosts, local),
    mine,
  };
}

function common(id: string, vault: Vault, local: LocalValues, hosts: Hosts) {
  const portForwards = new PortForwards(vault);
  return {
    id,
    vault,
    local,
    hosts,
    groups: new Groups(vault),
    portForwards,
    dnsOverrides: new DnsOverrides(vault, portForwards),
    snippets: new Snippets(vault, hosts),
    credentials: new Credentials(vault, hosts),
  };
}
