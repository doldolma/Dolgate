import {
  normalizeServerUrl,
  VaultSet,
  type GroupRecord,
  type HostRecord,
  type JsonObject,
  type KnownHostRecord,
  type ManagedAwsProfilePayload,
  type ManagedSecretPayload,
  type SnippetRecord,
  type TailnetPayload,
  type TeamHostCredentials,
  type TeamHostPrefsRecord,
  type TeamRole,
} from '@dolssh/shared-core';
import { AsyncStorage, vaultKeychain } from '../src/lib/mobile';
import { useMobileAppStore } from '../src/store/useMobileAppStore';
import { VaultStorage } from '../src/store/vault-storage';
import { forgetVaults, noteVaultsChanged, vaults } from '../src/store/vaults';

/*
 * 앱의 볼트를 서버에서 받은 것처럼 채운다. 화면과 스토어 시험이 쓴다. 이것을 쓰는 시험은 저마다 빈 볼트로 시작한다.
 */
beforeEach(() => forgetVaults());

export interface VaultLists {
  groups?: GroupRecord[];
  hosts?: HostRecord[];
  knownHosts?: KnownHostRecord[];
  snippets?: SnippetRecord[];
  awsProfiles?: ManagedAwsProfilePayload[];
  tailnets?: TailnetPayload[];
  secretsByRef?: Record<string, ManagedSecretPayload>;
}

export interface TeamVaultLists extends VaultLists {
  id: string;
  name?: string;
  role?: TeamRole;
  wrappedTeamDek?: string | null;
  /** 내 칸 — 별표 등. */
  hostPrefs?: TeamHostPrefsRecord[];
  /** 내 칸 — 호스트마다 내 자격 증명. */
  hostCredentials?: Record<string, TeamHostCredentials>;
  /** 이 폰에만 둔 팀 AWS 키 — 프로필마다. */
  awsKeys?: Record<string, { accessKeyId: string; secretAccessKey: string }>;
}

type AppState = ReturnType<typeof useMobileAppStore.getState>;
type ReceivingVault = VaultSet['personal']['vault'];

const SEEDED_AT = '2026-07-01T00:00:00.000Z';

/** 볼트를 모두 비우고 이것으로 채운다. */
export function fillVaults(personal: VaultLists = {}): void {
  vaults.clear();
  receive(vaults.personal.vault, personal);
}

/** 스토어의 상태를 두고, 준 목록은 개인 볼트에, 팀은 팀 볼트에 채운다. 주지 않은 종류는 그대로다. */
export function setAppState(
  given: Partial<AppState> & VaultLists & { teams?: readonly TeamVaultLists[] },
): void {
  const { teams, ...rest } = given;
  const { groups, hosts, knownHosts, snippets, ...others } = rest;
  const { awsProfiles, tailnets, secretsByRef, ...state } = others;
  receive(vaults.personal.vault, {
    groups,
    hosts,
    knownHosts,
    snippets,
    awsProfiles,
    tailnets,
    secretsByRef,
  });
  teams?.forEach(putTeamVault);
  useMobileAppStore.setState(state);
}

/**
 * 앞선 실행이 그 계정으로 이 폰에 남긴 볼트. 앱을 켜면 이것을 읽는다. edit 은 그때 고치고 못 올린 것이다.
 */
export async function saveVaults(
  account: { userId: string; serverUrl: string },
  personal: VaultLists,
  teams: readonly TeamVaultLists[] = [],
  edit?: (vaults: VaultSet) => void,
): Promise<void> {
  const store = new VaultStorage(AsyncStorage, vaultKeychain);
  store.owner = `${account.userId}@${normalizeServerUrl(account.serverUrl)}`;
  await store.loadSealed([], () => undefined);
  const saved = new VaultSet({
    store,
    deviceId: () => 'this-phone',
    currentSave: () => ({}),
    teamsEnabled: () => true,
  });
  receive(saved.personal.vault, personal);
  teams.forEach(team => putTeamIn(saved, team));
  edit?.(saved);
  await store.flush();
}

/** 팀 볼트 하나를 이것으로 둔다. */
export function putTeamVault(team: TeamVaultLists): void {
  putTeamIn(vaults, team);
  noteVaultsChanged();
}

function putTeamIn(set: VaultSet, team: TeamVaultLists): void {
  const { id, name = '팀', role = 'member', wrappedTeamDek = 'key' } = team;
  set.removeTeam(id);
  set.putTeam({ id, name, role, wrappedTeamDek });
  const { vault, mine, local } = set.getTeam(id)!;
  receive(vault, team);
  receiveKind(mine, 'hostPrefs', team.hostPrefs ?? []);
  receiveKind(
    mine,
    'hostCredentials',
    Object.entries(team.hostCredentials ?? {}).map(([hostId, credentials]) => ({
      id: hostId,
      credentials,
      updatedAt: SEEDED_AT,
    })),
  );
  Object.entries(team.awsKeys ?? {}).forEach(([profileId, key]) =>
    local.set('awsKey', profileId, key),
  );
}

/** 팀에서 빠진 것처럼 그 팀을 이 폰에서 지운다. */
export function removeTeamVault(id: string): void {
  vaults.removeTeam(id);
  noteVaultsChanged();
}

function receive(
  vault: ReceivingVault,
  { secretsByRef, ...lists }: VaultLists,
): void {
  const byKind = {
    ...lists,
    secrets: secretsByRef && Object.values(secretsByRef),
  };
  for (const kind of [
    'groups',
    'hosts',
    'knownHosts',
    'snippets',
    'awsProfiles',
    'tailnets',
    'secrets',
  ] as const) {
    const records = byKind[kind];
    if (records) {
      receiveKind(vault, kind, records);
    }
  }
}

const idOf = (record: object) => {
  const { id, secretRef } = record as { id?: string; secretRef?: string };
  return String(id ?? secretRef);
};

/** 그 종류를 이것으로 바꾼다. 있던 것이 빠졌으면 다른 기기가 지운 것이다. */
function receiveKind(
  vault: ReceivingVault,
  kind: string,
  records: readonly object[],
): void {
  const kept = new Set(records.map(idOf));
  const gone = vault.list(kind).map(idOf).filter(id => !kept.has(id));
  vault.receive({
    records: [
      ...gone.map(id => ({ kind, id, value: null, at: SEEDED_AT })),
      ...records.map(record => {
        const value = JSON.parse(JSON.stringify(record)) as JsonObject;
        const at = String(value.updatedAt ?? SEEDED_AT);
        return { kind, id: idOf(record), value, at };
      }),
    ],
    full: false,
    cursor: null,
  });
}

/** 개인 볼트의 비밀값 — 자격 증명마다. */
export function personalSecrets(): Record<string, ManagedSecretPayload> {
  return Object.fromEntries(
    vaults.personal.credentials.list().map(secret => [secret.secretRef, secret]),
  );
}
