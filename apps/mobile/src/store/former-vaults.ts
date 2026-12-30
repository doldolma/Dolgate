/*
 * 1.10.1 까지의 앱이 폰에 두던 볼트를 새 자리로 한 번 옮긴다. 개인 목록은 앱 상태 안에, 팀은 팀마다 조각으로, 비밀값은 키체인 네 곳에
 * 있었다. 새 자리에 다 적은 뒤에 지운다 — 못 적었으면 다음에 켤 때 다시 옮긴다(더 새것은 덮지 않는다).
 */
import {
  FormerRecords,
  type FormerPosition,
  type JsonObject,
  type TeamInfo,
  type VaultSet,
} from '@dolssh/shared-core';
import { AsyncStorage, clearFormerKeychain, readFormerKeychain } from '../lib/mobile';

const FORMER_STATE_KEY = 'dolgate-mobile-former-state';
const TEAM_INDEX_KEY = 'dolgate-mobile-team-vaults';
const TEAM_PREFIX = 'dolgate-mobile-team-vault:';

type Stored = Record<string, string | null>;

/** 개인과 팀이 같이 쓰던 목록. */
type FormerLists = Partial<Record<(typeof LISTS)[number], JsonObject[]>>;
const LISTS = ['groups', 'hosts', 'knownHosts', 'snippets', 'awsProfiles', 'tailnets'] as const;

interface FormerState extends FormerLists {
  changes?: JsonObject[];
  syncOutbox?: Array<{ kind: string; id: string; op: string; deletedAt?: string }>;
  syncPosition?: FormerPosition | null;
  /** 팀을 나눠 두기 전의 앱은 팀도 앱 상태에 뒀다. */
  teamVaults?: FormerTeam[];
}

interface FormerTeam extends FormerLists, TeamInfo {
  hostPrefs?: JsonObject[];
  credentialsUpdatedAt?: Record<string, string>;
  privatePosition?: FormerPosition;
}

/** 키체인에 있던 것. */
export interface FormerSecrets {
  secretsByRef: Record<string, JsonObject>;
  awsProfiles: JsonObject[];
  tailnets: JsonObject[];
  teams: Record<
    string,
    { secretsByRef?: Record<string, JsonObject>; hostCredentials?: Record<string, JsonObject>; awsKeys?: Record<string, JsonObject> } | undefined
  >;
}

/** 볼트가 든 옛 앱 상태면 따로 둔다 — 앱 상태는 다음에 쓸 때 볼트가 빠진다. */
export async function keepFormerState(raw: string, state: object): Promise<void> {
  if ('hosts' in state) {
    await AsyncStorage.setItem(FORMER_STATE_KEY, raw);
  }
}

/** 옮겼으면 true. isCurrent 가 아니게 되면 그만둔다 — 읽는 사이 계정을 나갔다. */
export async function adoptFormerVaults(vaults: VaultSet, isCurrent: () => boolean): Promise<boolean> {
  const keys = await formerKeys();
  if (keys.length === 0) {
    return false;
  }
  const stored = await AsyncStorage.getMany(keys);
  const state = parse<{ state?: FormerState }>(stored[FORMER_STATE_KEY])?.state ?? {};
  const secrets = await readFormerKeychain();
  if (!isCurrent()) {
    return false;
  }
  adoptPersonal(vaults, state, secrets);
  [...(state.teamVaults ?? []), ...readTeams(stored)].forEach(team => adoptTeam(vaults, team, secrets.teams[team.id]));
  return true;
}

export async function dropFormerVaults(): Promise<void> {
  await clearFormerKeychain();
  await AsyncStorage.removeMany(await formerKeys());
}

async function formerKeys(): Promise<string[]> {
  const keys = await AsyncStorage.getAllKeys();
  return keys.filter(key => key === FORMER_STATE_KEY || key === TEAM_INDEX_KEY || key.startsWith(TEAM_PREFIX));
}

function adoptPersonal({ personal }: VaultSet, state: FormerState, secrets: FormerSecrets): void {
  const records = new FormerRecords(state.syncPosition);
  addLists(records, { ...state, awsProfiles: secrets.awsProfiles, tailnets: secrets.tailnets });
  addSecrets(records, secrets.secretsByRef);
  state.changes?.forEach(line => records.add('changes', line.id, line, line.updatedAt));
  state.syncOutbox?.forEach(({ kind, id, op, deletedAt }) => op === 'delete' && records.add(kind, id, null, deletedAt));
  personal.vault.adopt(records.list);
  state.knownHosts?.forEach(({ id, lastSeenAt }) => personal.local.set('knownHostSeenAt', String(id), lastSeenAt));
}

/** 폰은 팀의 기록을 고치지 않았다. 고친 것은 내 칸뿐이다. */
function adoptTeam(vaults: VaultSet, team: FormerTeam, secrets: FormerSecrets['teams'][string]): void {
  vaults.putTeam(team);
  const { vault, mine, local } = vaults.getTeam(team.id)!;
  const records = new FormerRecords(null);
  addLists(records, team);
  addSecrets(records, secrets?.secretsByRef);
  vault.adopt(records.list.map(record => ({ ...record, serverAt: record.at })));

  const own = new FormerRecords(team.privatePosition);
  team.hostPrefs?.forEach(prefs => own.add('hostPrefs', prefs.id, prefs, prefs.updatedAt));
  Object.entries(secrets?.hostCredentials ?? {}).forEach(([hostId, credentials]) => {
    const updatedAt = team.credentialsUpdatedAt?.[hostId] ?? null;
    own.add('hostCredentials', hostId, { id: hostId, credentials, updatedAt }, updatedAt);
  });
  mine.adopt(own.list);
  Object.entries(secrets?.awsKeys ?? {}).forEach(([profileId, key]) => local.set('awsKey', profileId, key));
}

function addLists(records: FormerRecords, lists: FormerLists): void {
  LISTS.forEach(kind => lists[kind]?.forEach(record => records.add(kind, record.id, record, record.updatedAt)));
}

function addSecrets(records: FormerRecords, secretsByRef: Record<string, JsonObject> = {}): void {
  Object.values(secretsByRef).forEach(secret => records.add('secrets', secret.secretRef, secret, secret.updatedAt));
}

/** 목차가 가리키는 조각을 이어 붙인다. */
function readTeams(stored: Stored): FormerTeam[] {
  const index = parse<{ teams?: Array<{ id: string; gen: number; chunks: number }> }>(stored[TEAM_INDEX_KEY]);
  return (index?.teams ?? []).flatMap(({ id, gen, chunks }) => {
    const team = parse<FormerTeam>(stored[`${TEAM_PREFIX}${id}:meta`]);
    const parts = Array.from({ length: chunks }, (_, part) => stored[`${TEAM_PREFIX}${id}:records:${gen}:${part}`] ?? '');
    return team ? [{ ...parse<FormerLists>(parts.join('')), ...team }] : [];
  });
}

function parse<T>(text: string | null | undefined): T | null {
  try {
    return JSON.parse(text || 'null') as T | null;
  } catch {
    return null;
  }
}
