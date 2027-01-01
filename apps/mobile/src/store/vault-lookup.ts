import {
  isAwsEc2HostRecord,
  isRdpHostRecord,
  isSshHostRecord,
  PERSONAL_VAULT_ID,
  teamSshLogin,
  type GroupRecord,
  type HostRecord,
  type ManagedAwsProfilePayload,
  type ManagedSecretPayload,
  type SnippetRecord,
  type TeamHostCredentials,
  type TeamSyncStatus,
  type VaultScope,
} from '@dolssh/shared-core';
import { vaults } from './vaults';

/*
 * 폰이 볼트에서 찾는 법 가운데 볼트 자체에 없는 것 — 팀 호스트에 내 계정을 얹기, 홈의 볼트 목록, 이 폰에 넣어야 하는 팀 AWS 키. 폰은 팀
 * 호스트를 고치지 않으므로 보일 때와 붙을 때가 같다.
 */

/** 그 호스트가 든 팀의 id. 개인 호스트거나 모르는 호스트면 null. */
export function teamIdOfHost(hostId: string): string | null {
  const { id } = vaults.scopeOfHost(hostId);
  return id === PERSONAL_VAULT_ID ? null : id;
}

export function findHost(hostId: string): HostRecord | null {
  const scope = vaults.scopeOfHost(hostId);
  const host = scope.hosts.getById(hostId);
  return host && withMyLogin(scope, host);
}

/** 그 호스트와 같은 볼트의 호스트들 — 점프 호스트와 tailnet 은 볼트를 넘지 않는다. */
export function hostsInVaultOf(hostId: string): HostRecord[] {
  return hostsOf(vaults.scopeOfHost(hostId));
}

/** 모든 볼트의 호스트. */
export function listHosts(): HostRecord[] {
  return vaults.listAll(hostsOf);
}

function hostsOf(scope: VaultScope): HostRecord[] {
  const hosts = scope.hosts.list();
  return scope.mine ? hosts.map(host => withMyLogin(scope, host)) : hosts;
}

const logins = new WeakMap<HostRecord, HostRecord>();

/** 팀 호스트에는 내 자격 증명의 사용자 이름과, 그것으로 붙을 때의 인증 방식을 얹는다. 비운 칸은 팀 것이다. */
function withMyLogin({ mine, credentials }: VaultScope, host: HostRecord): HostRecord {
  const own = mine?.credentials(host.id);
  if (!own || !isSshHostRecord(host)) {
    return host;
  }
  const username = own.username ?? host.username;
  const { authType } = teamSshLogin(host, host.secretRef ? credentials.getById(host.secretRef) : null, own);
  if (username === host.username && authType === host.authType) {
    return host;
  }
  const last = logins.get(host);
  if (last && isSshHostRecord(last) && last.username === username && last.authType === authType) {
    return last;
  }
  const view = { ...host, username, authType };
  logins.set(host, view);
  return view;
}

export function myCredentials(hostId: string): TeamHostCredentials | null {
  return vaults.scopeOfHost(hostId).mine?.credentials(hostId) ?? null;
}

/** 붙을 때 쓸 비밀값. 팀 호스트면 내 자격 증명이 먼저고, 비운 칸은 팀 것이다. */
export function secretToConnect(host: Pick<HostRecord, 'id'> & { secretRef?: string | null }): ManagedSecretPayload | null {
  const shared = host.secretRef ? vaults.scopeOfHost(host.id).credentials.getById(host.secretRef) : null;
  const mine = myCredentials(host.id);
  if (!mine) {
    return shared;
  }
  const { username, domain, password, passphrase, privateKeyPem, certificateText } = mine;
  const given = Object.entries({ username, domain, password, passphrase, privateKeyPem, certificateText }).filter(([, value]) => value !== undefined);
  return { ...(shared ?? { secretRef: host.secretRef ?? '', label: '', updatedAt: '' }), ...Object.fromEntries(given) };
}

/** 세션 자동 완성이 볼 스니펫 — 그 세션 호스트의 볼트 것이 먼저다. */
export function snippetsForSession(hostId: string | null): SnippetRecord[] {
  const own = hostId ? vaults.scopeOfHost(hostId) : vaults.personal;
  return [own, ...vaults.listScopes().filter(scope => scope !== own)].flatMap(({ snippets }) => snippets.list());
}

// ── 홈 ───────────────────────────────────────────────────────────────────

/** 홈 맨 윗단의 볼트 하나. */
export interface VaultView {
  /** 개인은 null, 팀은 팀 id. */
  id: string | null;
  /** 팀 이름. 개인은 null — 화면이 정한 이름으로 그린다. */
  name: string | null;
  /** 동기화가 막혀 손봐야 할 때만(다시 들어와야 함·업데이트 필요). */
  blocked: 'needs-rejoin' | 'outdated' | null;
  groups: GroupRecord[];
  hosts: HostRecord[];
}

/** 개인이 먼저고, 그다음 팀이다. */
export function listVaults(statuses: Readonly<Record<string, TeamSyncStatus>> = {}): VaultView[] {
  return vaults.listScopes().map(scope => {
    const state = statuses[scope.id]?.state;
    return {
      id: scope.id === PERSONAL_VAULT_ID ? null : scope.id,
      name: vaults.getTeam(scope.id)?.team.name ?? null,
      blocked: state === 'needs-rejoin' || state === 'outdated' ? state : null,
      groups: scope.groups.list(),
      hosts: hostsOf(scope),
    };
  });
}

/** 팀 호스트 id → 그 팀 이름. */
export function teamNamesByHostId(): ReadonlyMap<string, string> {
  const teams = listVaults().flatMap(({ name, hosts }) => (name === null ? [] : hosts.map(({ id }): [string, string] => [id, name])));
  return new Map(teams.filter(([hostId]) => teamIdOfHost(hostId) !== null));
}

// ── 팀 AWS 키 ─────────────────────────────────────────────────────────────

/** 이 폰의 키를 넣는 팀 정적 AWS 프로필. 키는 팀에 올리지 않아 기기마다 넣는다. */
export interface TeamAwsKeySlot {
  teamName: string;
  profile: Extract<ManagedAwsProfilePayload, { kind: 'static' }>;
  /** 이 폰에 넣은 키가 있는가. */
  hasKey: boolean;
}

/** 그 호스트가 쓰는 팀 정적 프로필(role 이면 그 원본). 개인 호스트거나 정적 프로필을 쓰지 않으면 null. */
export function teamAwsKeySlot(hostId: string): TeamAwsKeySlot | null {
  const scope = vaults.scopeOfHost(hostId);
  const teamName = vaults.getTeam(scope.id)?.team.name;
  const host = scope.hosts.getById(hostId);
  const used = host && awsProfileOf(scope.awsProfiles.list(), host);
  const profile = used?.kind === 'role' ? scope.awsProfiles.getById(used.sourceProfileId) : used;
  return teamName !== undefined && profile?.kind === 'static'
    ? { teamName, profile, hasKey: Boolean(profile.accessKeyId && profile.secretAccessKey) }
    : null;
}

/** 그 호스트가 쓰는 프로필. SSM 으로 닿는 원격 데스크톱이면 그 터널의 프로필이다. */
function awsProfileOf(profiles: ManagedAwsProfilePayload[], host: HostRecord): ManagedAwsProfilePayload | undefined {
  if (isAwsEc2HostRecord(host)) {
    return profiles.find(({ id }) => id === host.awsProfileId);
  }
  const target = isRdpHostRecord(host) ? host.awsSsm : null;
  return target ? profiles.find(({ id, name }) => (target.profileId ? id === target.profileId : name === target.profileName)) : undefined;
}

/**
 * 이 폰에서 키를 (다시) 넣어야 붙는 팀 AWS 프로필 — 키가 없거나, 넣은 키를 AWS 가 거절했다(rejections, 프로필 id). 거절된 키라도 다시 붙을
 * 때는 AWS 에 다시 묻는다.
 */
export function teamAwsKeyToEnter(rejections: Readonly<Record<string, true>>, hostId: string): TeamAwsKeySlot | null {
  const slot = teamAwsKeySlot(hostId);
  return slot && (!slot.hasKey || rejections[slot.profile.id]) ? slot : null;
}
