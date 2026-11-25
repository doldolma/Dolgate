import { fromByteArray, toByteArray } from 'base64-js';
import {
  deriveSyncOutbox,
  isTeamCryptoError,
  mergeRemoteRecords,
  nextServerAt,
  normalizeTeamHostCredentials,
  normalizeTeamHostPrefsRecord,
  recordSentAt,
  sealTeamEventBody,
  serverTimeOf,
  stripAwsProfileKeys,
  stripHostMemberPrefs,
  syncRecordKey,
  SyncStopError,
  unwrapTeamDek,
  type GroupRecord,
  type HostRecord,
  type KnownHostRecord,
  type LoadedManagedSecretPayload,
  type ManagedAwsProfilePayload,
  type SnippetRecord,
  type SyncCursor,
  type SyncHttpRequest,
  type SyncHttpResponse,
  type SyncOutboxEntry,
  type SyncRecord,
  type SyncRemoteAnswer,
  type SyncStop,
  type TailnetPayload,
  type TeamHostCredentials,
  type TeamHostPrefsRecord,
  type TeamRole,
  type TeamSummary,
} from '@dolssh/shared-core';
import {
  clearStoredTeamSecrets,
  encodeEncryptedPayload,
  isSyncRecordDecryptError,
  loadStoredTeamSecrets,
  openSyncRecord,
  saveStoredTeamSecrets,
  type StoredTeamSecrets,
  type TeamAwsKey,
} from '../lib/mobile';
import { compareText } from '../lib/text-compare';
import { isMobileSupportedHost, type StoredSyncPosition } from './personal-vault-sync';

/*
 * 폰의 팀 동기화 — 공통 동기화 루프(shared-core sync-loop)의 팀 몫. 팀마다 팀 칸(팀 키)과 내 칸(내 개인 DEK)을 루프가 맞추고,
 * 여기서는 팀 목록 적용(키 풀기·빠진 팀 지우기), 받은 것 적용, 내 칸의 올릴 것을 맡는다 — 데스크톱 main/team-sync-service.ts 의 폰판.
 *
 * 폰이 팀에 올리는 것은 내 칸(별표·agent forwarding·신뢰한 호스트 키·RDP 인증서·내 자격 증명)과 팀 기록 줄(store/team-history.ts)
 * 뿐이다. 팀 레코드는 고치지 않는다 — 팀 칸은 받기만 하고 서버 것을 그대로 따른다(통째 답에 없는 로컬 레코드는 지운다).
 *
 * 개인 목록(hosts 등)과 섞지 않는다. 둘을 함께 찾는 것은 vault-catalog.ts 다. 개인·다른 팀과 id 가 겹치는 팀 레코드는 담지 않는다
 * (개인이 이긴다). 사람마다 다른 값과 사람의 키(AWS 정적 키·tailnet auth key·로그인한 계정)는 옛 앱이 섞어 올렸어도 담지 않는다.
 */

/** 그 팀을 지금 받을 수 있는가. ready 가 아니면 담아 둔 것은 마지막으로 받은 그대로다. */
export type MobileTeamState = 'ready' | 'needs-rejoin' | 'outdated' | 'error';

/** 내 개인 칸에서 폰이 고치는 종류. */
export type TeamPrivateKind = 'hostPrefs' | 'hostCredentials';

/** 팀 칸 받기의 위치 — 폰은 팀 칸을 올리지 않아 커서만 든다(목차에 레코드 세대와 함께 저장 — team-vault-storage). */
export interface TeamRecordsPosition {
  owner: string;
  appVersion: string;
  cursor: SyncCursor | null;
}

/** 폰에 담아 둔 팀 하나. 비밀값은 빼고(키체인에 따로) 앱 저장소에 남는다. */
export interface MobileTeamVault {
  id: string;
  name: string;
  role: TeamRole;
  /** 내 개인 DEK 로 감싼 팀 키. 사본이 없으면 null — 데스크톱에서 링크로 다시 들어와야 한다. */
  wrappedTeamDek: string | null;
  state: MobileTeamState;
  errorMessage: string | null;
  hosts: HostRecord[];
  groups: GroupRecord[];
  knownHosts: KnownHostRecord[];
  awsProfiles: ManagedAwsProfilePayload[];
  tailnets: TailnetPayload[];
  snippets: SnippetRecord[];
  /** 내 개인 칸 — 팀 호스트마다 내 설정(별표·agent forwarding·신뢰한 호스트 키·RDP 인증서). */
  hostPrefs: TeamHostPrefsRecord[];
  /** 내 자격 증명 레코드마다 마지막 시각. 자격 증명 자체는 키체인(teamSecrets)에 있다. */
  credentialsUpdatedAt?: Record<string, string>;
  /** 팀 칸 받기의 위치. */
  syncPosition?: TeamRecordsPosition;
  /** 내 칸의 위치(커서·'서버에 있는 시각' 표) — 내 칸과 같은 쓰기(팀 칸의 가벼운 쪽)에 든다. */
  privatePosition?: StoredSyncPosition;
}

/** 팀 하나의 비밀값과 내 자격 증명(키체인). */
export type MobileTeamSecrets = StoredTeamSecrets[string];

/** 팀 기록 한 줄(잠그기 전). 보낼 때 그 팀 키로 잠근다. */
export interface TeamEventDraft {
  id: string;
  createdAt: string;
  body: { v: number };
}

/**
 * 팀 기록 올리기의 결과. not-open 은 그 팀을 지금 열 수 없다(잠김·로그아웃·키를 푸는 중·멈춘 팀) — 남겼다가 팀 목록이
 * 바뀌면 다시 보낸다. gone 은 팀에서 빠졌다(팀은 지운다), unsupported 는 서버가 팀 기록을 모른다, rejected 는 서버가 이
 * 묶음을 받을 수 없다고 했다(400 — 다시 보내도 같다). too-large 는 본문이 너무 크다(413) — 부르는 쪽이 묶음을 줄여 다시 보낸다.
 */
export type TeamEventsOutcome =
  | 'sent'
  | 'not-open'
  | 'gone'
  | 'unsupported'
  | 'rejected'
  | 'too-large';

/** 스토어에 두는 팀 칸. */
export interface TeamSyncSlice {
  teamVaults: MobileTeamVault[];
  teamSecrets: StoredTeamSecrets;
}

/** 팀 레코드를 받을 때 id 가 겹치는지 볼 개인 볼트 칸. */
export interface PersonalVaultRecords {
  hosts: HostRecord[];
  groups: GroupRecord[];
  knownHosts: KnownHostRecord[];
  awsProfiles: ManagedAwsProfilePayload[];
  tailnets: TailnetPayload[];
  snippets: SnippetRecord[];
  secretsByRef: Record<string, LoadedManagedSecretPayload>;
}

export type TeamSyncStoreState = TeamSyncSlice & PersonalVaultRecords;

/** 루프 하나의 문맥 — 루프가 시작할 때 받는다. */
export interface TeamSyncContext {
  /** 계정@서버 — 저장된 위치가 누구의 것인지. */
  owner: string;
  appVersion: string;
  personalDekBase64: string;
  /** 서버가 팀 기록을 아는가(루프를 띄울 때 읽은 서버 정보). 정보를 못 읽은 옛 서버면 보내 본다. */
  historySupported: boolean;
}

export type TeamSyncVault =
  | { kind: 'team'; teamId: string }
  | { kind: 'teamMine'; teamId: string };

export interface TeamSyncDeps {
  getState(): TeamSyncStoreState;
  setState(patch: Partial<TeamSyncSlice>): void;
  /** 요청 하나(팀 기록 올리기) — 토큰 붙이기·갱신은 루프와 같은 길이다. 연결이 안 되면 던진다. */
  send(request: SyncHttpRequest): Promise<SyncHttpResponse>;
  /** 내 칸을 고쳤다 — 루프를 깨워 올린다. */
  onLocalEdit(vault: TeamSyncVault): void;
  /**
   * 팀을 이 기기에서 지우기 직전 — 그 팀 호스트의 열린 연결을 닫게 한다(데스크톱 onTeamForgotten 과 같다). 지운 뒤에는
   * 어느 호스트가 그 팀 것인지 모른다.
   */
  onTeamForgotten?(teamId: string, hostIds: ReadonlySet<string>): void;
}

export interface TeamSync {
  /** 루프가 섰다 — 이 문맥으로 팀을 연다. */
  begin(context: TeamSyncContext): void;
  /** 루프가 멈췄다(로그아웃·잠금·뒤로 감) — 메모리의 팀 키를 버린다. 담아 둔 것은 그대로다. */
  end(): void;
  openVaults(): TeamSyncVault[];
  cursor(vault: TeamSyncVault): SyncCursor | null;
  outbox(vault: TeamSyncVault): SyncOutboxEntry[];
  build(vault: TeamSyncVault, kind: string, id: string): SyncRecord | null;
  markSent(vault: TeamSyncVault, sent: SyncOutboxEntry[]): void;
  applyRemote(vault: TeamSyncVault, answer: SyncRemoteAnswer): Promise<boolean>;
  /** 팀 목록을 적용한다 — 빠진 팀은 지우고, 새 팀은 키를 풀어 연다. 열 수 있는 팀의 ID 를 돌려준다. */
  applyTeams(teams: TeamSummary[]): Promise<string[]>;
  noteStopped(vault: TeamSyncVault, stop: SyncStop): void;
  noteError(vault: TeamSyncVault, error: unknown): void;
  /** 다 지운다(로그아웃·볼트 초기화·계정 삭제). */
  purge(): Promise<void>;
  /** 키체인의 팀 비밀값을 읽어 온다(앱을 켤 때). */
  restoreSecrets(): Promise<void>;
  /** 팀 호스트에 대한 내 설정을 고친다(별표·신뢰한 호스트 키·RDP 인증서). 폰에 먼저 반영하고 루프가 내 칸에 올린다. */
  updateHostPrefs(
    teamId: string,
    hostId: string,
    change: (current: TeamHostPrefsRecord) => TeamHostPrefsRecord,
  ): void;
  /** 팀 호스트에 쓰는 내 자격 증명을 고친다(물어서 넣은 비밀값·사용자 이름). 키체인에 두고 루프가 내 칸에 올린다. */
  updateHostCredentials(
    teamId: string,
    hostId: string,
    change: (current: TeamHostCredentials) => TeamHostCredentials,
  ): Promise<void>;
  /**
   * 팀 정적 AWS 프로필에 이 기기의 키를 둔다. 키체인에만 두고 어디로도 올리지 않는다 — 키는 기기마다 넣는다(데스크톱과
   * 같다). 팀에서 빠지거나 로그아웃하면 팀 비밀값과 함께 지워진다.
   */
  setAwsKey(teamId: string, profileId: string, key: TeamAwsKey): Promise<void>;
  /** 팀 기록 줄을 그 팀 키로 잠가 올린다. 결과는 TeamEventsOutcome 이고, 그 밖의 실패(오프라인 등)는 던진다. */
  sendTeamEvents(teamId: string, events: TeamEventDraft[]): Promise<TeamEventsOutcome>;
}

/** 다른 볼트(개인·다른 팀)가 이미 쓰는 레코드 id — 겹치는 팀 레코드는 버린다(개인이 이긴다, 설계안 4절). */
export interface TakenRecordIds {
  hosts: Set<string>;
  groups: Set<string>;
  knownHosts: Set<string>;
  awsProfiles: Set<string>;
  tailnets: Set<string>;
  snippets: Set<string>;
  secrets: Set<string>;
}

/** 팀 칸에서 폰이 담는 종류. */
const TEAM_RECORD_KINDS = [
  'hosts',
  'groups',
  'knownHosts',
  'awsProfiles',
  'tailnets',
  'snippets',
  'secrets',
] as const;

type TeamRecordKind = (typeof TEAM_RECORD_KINDS)[number];
type TeamListKind = Exclude<TeamRecordKind, 'secrets'>;

const TEAM_KIND_SET: ReadonlySet<string> = new Set(TEAM_RECORD_KINDS);
const PRIVATE_KIND_SET: ReadonlySet<string> = new Set(['hostPrefs', 'hostCredentials']);

const EMPTY_SECRETS: MobileTeamSecrets = {
  secretsByRef: {},
  hostCredentials: {},
};

/**
 * 이만큼(ms) 풀었으면 화면에 한 번 양보한다. 팀 레코드는 바뀐 것만 받아 다시 풀지 않지만, 처음 열 때(통째 답)는 다 푼다 — 호스트
 * 5,000·비밀값 5,000 팀이면 폰이 수십 초 멈췄다.
 */
const DECODE_SLICE_MS = 50;

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function emptyVault(team: TeamSummary): MobileTeamVault {
  return {
    id: team.id,
    name: team.name,
    role: team.role,
    wrappedTeamDek: team.wrappedTeamDek,
    state: 'ready',
    errorMessage: null,
    hosts: [],
    groups: [],
    knownHosts: [],
    awsProfiles: [],
    tailnets: [],
    snippets: [],
    hostPrefs: [],
  };
}

/** 그 팀 호스트에 내 설정이 아직 없을 때의 빈 레코드. */
function emptyHostPrefs(hostId: string, updatedAt: string): TeamHostPrefsRecord {
  return {
    id: hostId,
    favorite: null,
    agentForwarding: null,
    rdpCertificateFingerprint: null,
    knownHosts: [],
    updatedAt,
  };
}

/** 다음 쓰기 시각 — 지금, 단 그 레코드의 마지막 시각들(폰에 있는 판, 서버에 있는 시각·지움)보다는 뒤다(서버는 나중 것만 받는다). */
function nextUpdatedAt(...previous: Array<string | null | undefined>): string {
  let next = Date.now();
  for (const time of previous) {
    const known = time ? Date.parse(time) : Number.NaN;
    if (Number.isFinite(known) && known >= next) {
      next = known + 1;
    }
  }
  return new Date(next).toISOString();
}

/** 정적 프로필의 id — 이 기기에서 넣은 팀 AWS 키는 이것들에만 남긴다. */
function staticProfileIds(profiles: ManagedAwsProfilePayload[]): Set<string> {
  return new Set(profiles.filter(profile => profile.kind === 'static').map(profile => profile.id));
}

function compareHosts(left: HostRecord, right: HostRecord): number {
  return compareText(left.label, right.label) || compareText(left.id, right.id);
}

function sortTeamList(kind: TeamListKind, list: unknown[]): unknown[] {
  switch (kind) {
    case 'hosts':
      return (list as HostRecord[]).sort(compareHosts);
    case 'awsProfiles':
      return (list as ManagedAwsProfilePayload[]).sort((a, b) => compareText(a.name, b.name));
    case 'tailnets':
      return (list as TailnetPayload[]).sort((a, b) => compareText(a.label, b.label));
    case 'snippets':
      return (list as SnippetRecord[]).sort((a, b) => compareText(a.label, b.label));
    default:
      return list;
  }
}

/**
 * 받은 팀 레코드 하나를 담을 모양으로 — 폰이 다루는 호스트만, 사람마다 다른 값·사람의 키는 뺀다(데스크톱 toStoredTeamRecords 와
 * 같은 규칙). 담을 수 없으면 null.
 */
function teamValueOf(kind: TeamRecordKind, value: unknown): unknown | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  switch (kind) {
    case 'hosts':
      return isMobileSupportedHost(value as HostRecord) ? stripHostMemberPrefs(value as HostRecord) : null;
    case 'awsProfiles':
      return stripAwsProfileKeys(value as ManagedAwsProfilePayload);
    case 'tailnets': {
      const tailnet = value as TailnetPayload & { loginName?: string };
      if (typeof tailnet.id !== 'string' || tailnet.id.trim().length === 0) {
        return null;
      }
      const { authKey: _person, loginName: _theirs, ...shared } = tailnet;
      return shared;
    }
    default:
      return value;
  }
}

function idOfTeamValue(kind: TeamRecordKind, value: unknown): string {
  return kind === 'secrets'
    ? (value as LoadedManagedSecretPayload).secretRef
    : (value as { id: string }).id;
}

export function createTeamSync(deps: TeamSyncDeps): TeamSync {
  let context: TeamSyncContext | null = null;
  /** 지금 연 팀(팀 키). 루프가 멈추면 비운다. */
  const open = new Map<string, { dekBase64: string }>();
  // 키체인 쓰기는 줄을 세운다 — 늦게 끝난 옛 쓰기가 새 것을 덮지 않게, 늘 지금 상태를 쓴다.
  let secretsWrite: Promise<void> = Promise.resolve();

  const vaults = () => deps.getState().teamVaults;
  const findVault = (teamId: string) => vaults().find(vault => vault.id === teamId);

  const persistSecrets = (): Promise<void> => {
    secretsWrite = secretsWrite
      .catch(() => undefined)
      .then(() => saveStoredTeamSecrets(deps.getState().teamSecrets));
    return secretsWrite;
  };

  const patchVault = (teamId: string, patch: Partial<MobileTeamVault>) => {
    const current = vaults();
    if (!current.some(vault => vault.id === teamId)) {
      return;
    }
    deps.setState({
      teamVaults: current.map(vault => (vault.id === teamId ? { ...vault, ...patch } : vault)),
    });
  };

  const patchSecrets = (teamId: string, patch: Partial<MobileTeamSecrets>): Promise<void> => {
    const current = deps.getState().teamSecrets;
    deps.setState({
      teamSecrets: {
        ...current,
        [teamId]: { ...(current[teamId] ?? EMPTY_SECRETS), ...patch },
      },
    });
    return persistSecrets();
  };

  /** 그 팀 말고 다른 볼트(개인·다른 팀)에 있는 레코드 id. */
  const takenOutside = (teamId: string): TakenRecordIds => {
    const state = deps.getState();
    const taken: TakenRecordIds = {
      hosts: new Set(state.hosts.map(record => record.id)),
      groups: new Set(state.groups.map(record => record.id)),
      knownHosts: new Set(state.knownHosts.map(record => record.id)),
      awsProfiles: new Set(state.awsProfiles.map(record => record.id)),
      tailnets: new Set(state.tailnets.map(record => record.id)),
      snippets: new Set(state.snippets.map(record => record.id)),
      secrets: new Set(Object.keys(state.secretsByRef)),
    };
    for (const vault of state.teamVaults) {
      if (vault.id === teamId) {
        continue;
      }
      for (const record of vault.hosts) taken.hosts.add(record.id);
      for (const record of vault.groups) taken.groups.add(record.id);
      for (const record of vault.knownHosts) taken.knownHosts.add(record.id);
      for (const record of vault.awsProfiles) taken.awsProfiles.add(record.id);
      for (const record of vault.tailnets) taken.tailnets.add(record.id);
      for (const record of vault.snippets) taken.snippets.add(record.id);
      for (const secretRef of Object.keys(state.teamSecrets[vault.id]?.secretsByRef ?? {})) {
        taken.secrets.add(secretRef);
      }
    }
    return taken;
  };

  const usable = <T extends { owner: string; appVersion: string }>(position: T | undefined): T | null =>
    position && context && position.owner === context.owner && position.appVersion === context.appVersion
      ? position
      : null;

  const privatePositionOf = (vault: MobileTeamVault): StoredSyncPosition =>
    usable(vault.privatePosition) ?? {
      cursor: null,
      serverAt: {},
      owner: context?.owner ?? '',
      appVersion: context?.appVersion ?? '',
    };

  /** 그 팀 호스트의 열린 연결을 닫게 한다 — 팀을 지우기 직전에. */
  const closeTeamConnections = (vault: MobileTeamVault) => {
    if (vault.hosts.length > 0) {
      deps.onTeamForgotten?.(vault.id, new Set(vault.hosts.map(host => host.id)));
    }
  };

  /** 팀에서 빠졌다(목록에서 사라짐). 이 기기의 그 팀 데이터와 비밀값을 지운다. */
  const forgetTeam = (teamId: string) => {
    open.delete(teamId);
    const state = deps.getState();
    const vault = state.teamVaults.find(item => item.id === teamId);
    if (vault) {
      closeTeamConnections(vault);
    }
    const { [teamId]: _gone, ...teamSecrets } = state.teamSecrets;
    deps.setState({
      teamVaults: state.teamVaults.filter(item => item.id !== teamId),
      teamSecrets,
    });
    void persistSecrets().catch(() => undefined);
  };

  /** 그 팀을 닫는다(키가 없음·못 풂). */
  const markBlocked = (teamId: string, state: Exclude<MobileTeamState, 'ready'>, message: string | null) => {
    open.delete(teamId);
    const vault = findVault(teamId);
    if (vault && (vault.state !== state || vault.errorMessage !== message)) {
      patchVault(teamId, { state, errorMessage: message });
    }
  };

  const markReady = (teamId: string) => {
    const vault = findVault(teamId);
    if (open.has(teamId) && vault && (vault.state !== 'ready' || vault.errorMessage !== null)) {
      patchVault(teamId, { state: 'ready', errorMessage: null });
    }
  };

  /** 팀 키를 푼다. */
  const openTeam = (team: TeamSummary, personalDekBase64: string) => {
    if (!team.wrappedTeamDek) {
      markBlocked(team.id, 'needs-rejoin', null);
      return;
    }
    let dekBase64: string;
    try {
      dekBase64 = fromByteArray(unwrapTeamDek(team.wrappedTeamDek, toByteArray(personalDekBase64), team.id));
    } catch (error) {
      if (!isTeamCryptoError(error)) {
        throw error;
      }
      // 초기화 전 DEK 로 감싼 사본 등. 그 팀만 멈추고 다른 팀과 개인 동기화는 그대로 간다.
      markBlocked(team.id, 'needs-rejoin', error.message);
      return;
    }
    if (open.get(team.id)?.dekBase64 !== dekBase64) {
      open.set(team.id, { dekBase64 });
    }
    markReady(team.id);
  };

  /** 팀 칸의 지금 레코드 — 종류·id → 시각. */
  const teamLocalIndex = (vault: MobileTeamVault, secrets: MobileTeamSecrets) => {
    const index = new Map<string, { kind: TeamRecordKind; id: string; updatedAt: string }>();
    const add = (kind: TeamRecordKind, id: string, updatedAt: string) =>
      index.set(syncRecordKey(kind, id), { kind, id, updatedAt });
    for (const record of vault.hosts) add('hosts', record.id, record.updatedAt);
    for (const record of vault.groups) add('groups', record.id, record.updatedAt);
    for (const record of vault.knownHosts) add('knownHosts', record.id, record.updatedAt);
    for (const record of vault.awsProfiles) add('awsProfiles', record.id, record.updatedAt);
    for (const record of vault.tailnets) add('tailnets', record.id, record.updatedAt);
    for (const record of vault.snippets) add('snippets', record.id, record.updatedAt);
    for (const secret of Object.values(secrets.secretsByRef)) add('secrets', secret.secretRef, secret.updatedAt);
    return index;
  };

  /** 받은 팀 칸을 적용한다 — 서버 것을 그대로(폰은 팀 레코드를 고치지 않는다). */
  const applyTeamRecords = async (teamId: string, answer: SyncRemoteAnswer): Promise<boolean> => {
    const team = open.get(teamId);
    const vault = findVault(teamId);
    if (!team || !vault || !context) {
      return false;
    }
    const secrets = deps.getState().teamSecrets[teamId] ?? EMPTY_SECRETS;
    const local = teamLocalIndex(vault, secrets);
    const merge = mergeRemoteRecords({
      remote: answer.records,
      full: answer.full,
      outbox: [],
      writable: false,
      localTime: (kind, id) => local.get(syncRecordKey(kind, id))?.updatedAt ?? null,
      localRecords: () => local.values(),
    });
    const taken = takenOutside(teamId);
    // 종류마다 놓을 것(값이 null 이면 지운다).
    const changes = new Map<TeamRecordKind, Map<string, unknown | null>>();
    const put = (kind: TeamRecordKind, id: string, value: unknown | null) => {
      const list = changes.get(kind) ?? new Map<string, unknown | null>();
      list.set(id, value);
      changes.set(kind, list);
    };
    let sliceStartedAt = Date.now();
    for (const { kind, record } of merge.take) {
      if (!TEAM_KIND_SET.has(kind)) {
        continue;
      }
      const teamKind = kind as TeamRecordKind;
      const known = local.has(syncRecordKey(teamKind, record.id));
      if (record.deleted_at) {
        if (known) {
          put(teamKind, record.id, null);
        }
        continue;
      }
      if (Date.now() - sliceStartedAt >= DECODE_SLICE_MS) {
        // 큰 팀을 처음 열 때(통째 답) 화면이 먹통이 되지 않게 양보한다. 그사이 팀이 닫혔으면(잠김·로그아웃·빠짐) 그만둔다 —
        // 위치를 적지 않았으니 다음 판이 다시 받는다.
        await yieldToEventLoop();
        if (open.get(teamId) !== team || !context) {
          return false;
        }
        sliceStartedAt = Date.now();
      }
      let opened: unknown;
      try {
        opened = openSyncRecord<unknown>(record, team.dekBase64);
      } catch (error) {
        if (isSyncRecordDecryptError(error)) {
          // 팀 키로 못 푼다 — 그 팀만 막고(다시 참여) 다른 팀과 개인은 그대로 간다.
          markBlocked(teamId, 'needs-rejoin', errorMessageOf(error));
          throw new SyncStopError({ reason: 'outdated', vault: { kind: 'team', teamId } });
        }
        throw error;
      }
      const value = teamValueOf(teamKind, opened);
      if (value === null || taken[teamKind].has(record.id) || idOfTeamValue(teamKind, value) !== record.id) {
        // 담을 수 없거나 다른 볼트가 쓰는 id 다 — 폰에서는 뺀다(개인이 이긴다).
        if (known) {
          put(teamKind, record.id, null);
        }
        continue;
      }
      put(teamKind, record.id, value);
    }
    for (const { kind, id } of merge.remove) {
      if (TEAM_KIND_SET.has(kind)) {
        put(kind as TeamRecordKind, id, null);
      }
    }

    const latest = findVault(teamId);
    if (!latest || open.get(teamId) !== team) {
      return false;
    }
    const patch: Partial<MobileTeamVault> = {};
    for (const [kind, list] of changes) {
      if (kind === 'secrets') {
        continue;
      }
      const byId = new Map((latest[kind] as Array<{ id: string }>).map(record => [record.id, record as unknown]));
      for (const [id, value] of list) {
        if (value === null) {
          byId.delete(id);
        } else {
          byId.set(id, value);
        }
      }
      (patch as Record<string, unknown>)[kind] = sortTeamList(kind, [...byId.values()]);
    }
    const secretChanges = changes.get('secrets');
    const awsProfiles = (patch.awsProfiles as ManagedAwsProfilePayload[] | undefined) ?? latest.awsProfiles;
    const currentSecrets = deps.getState().teamSecrets[teamId] ?? EMPTY_SECRETS;
    // 팀이 지운 정적 프로필의 키는 이 기기에도 남기지 않는다.
    const staticIds = staticProfileIds(awsProfiles);
    const awsKeys = currentSecrets.awsKeys ?? {};
    const keptKeys = Object.entries(awsKeys).filter(([profileId]) => staticIds.has(profileId));
    if (secretChanges || keptKeys.length < Object.keys(awsKeys).length) {
      const secretsByRef = { ...currentSecrets.secretsByRef };
      for (const [secretRef, value] of secretChanges ?? []) {
        if (value === null) {
          delete secretsByRef[secretRef];
        } else {
          secretsByRef[secretRef] = value as LoadedManagedSecretPayload;
        }
      }
      // 키체인을 먼저 쓴다 — 중간에 앱이 죽어도 위치가 앞서지 않아 다음에 다시 받는다.
      await patchSecrets(teamId, {
        secretsByRef,
        ...(keptKeys.length < Object.keys(awsKeys).length ? { awsKeys: Object.fromEntries(keptKeys) } : {}),
      });
    }
    if (open.get(teamId) !== team || !findVault(teamId)) {
      return false;
    }
    patchVault(teamId, {
      ...patch,
      syncPosition: { owner: context.owner, appVersion: context.appVersion, cursor: answer.cursor },
    });
    markReady(teamId);
    return changes.size > 0;
  };

  /** 내 칸의 지금 레코드(설정·자격 증명) — 종류·id → 시각. */
  const privateLocalIndex = (vault: MobileTeamVault, secrets: MobileTeamSecrets) => {
    const index = new Map<string, { kind: string; id: string; updatedAt: string }>();
    for (const record of vault.hostPrefs) {
      index.set(syncRecordKey('hostPrefs', record.id), { kind: 'hostPrefs', id: record.id, updatedAt: record.updatedAt });
    }
    for (const [hostId, updatedAt] of Object.entries(vault.credentialsUpdatedAt ?? {})) {
      if (secrets.hostCredentials[hostId]) {
        index.set(syncRecordKey('hostCredentials', hostId), { kind: 'hostCredentials', id: hostId, updatedAt });
      }
    }
    return index;
  };

  const privateOutbox = (vault: MobileTeamVault): SyncOutboxEntry[] => {
    const secrets = deps.getState().teamSecrets[vault.id] ?? EMPTY_SECRETS;
    return deriveSyncOutbox(privateLocalIndex(vault, secrets).values(), [], privatePositionOf(vault).serverAt);
  };

  /** 받은 내 칸을 적용한다 — 레코드마다 나중 시각이 이긴 것만(못 올린 내 변경은 다음 올리기가 가져간다). */
  const applyPrivate = async (teamId: string, answer: SyncRemoteAnswer): Promise<boolean> => {
    const vault = findVault(teamId);
    if (!vault || !context || !open.has(teamId)) {
      return false;
    }
    const personalDek = context.personalDekBase64;
    const secrets = deps.getState().teamSecrets[teamId] ?? EMPTY_SECRETS;
    const local = privateLocalIndex(vault, secrets);
    const merge = mergeRemoteRecords({
      remote: answer.records,
      full: answer.full,
      outbox: privateOutbox(vault),
      writable: true,
      localTime: (kind, id) => local.get(syncRecordKey(kind, id))?.updatedAt ?? null,
      localRecords: () => local.values(),
    });
    const prefs = new Map<string, TeamHostPrefsRecord | null>();
    const credentials = new Map<string, { credentials: TeamHostCredentials; updatedAt: string } | null>();
    for (const { kind, record } of merge.take) {
      if (!PRIVATE_KIND_SET.has(kind)) {
        continue;
      }
      if (record.deleted_at) {
        if (kind === 'hostPrefs') prefs.set(record.id, null);
        else credentials.set(record.id, null);
        continue;
      }
      let value: unknown;
      try {
        value = openSyncRecord<unknown>(record, personalDek);
      } catch (error) {
        if (isSyncRecordDecryptError(error)) {
          // 내 개인 DEK 로 못 푼다 — 다른 기기에서 동기화 암호를 바꿨다. 루프째 멈춘다(개인과 같다).
          throw new SyncStopError({ reason: 'keyChanged' });
        }
        throw error;
      }
      if (kind === 'hostPrefs') {
        const normalized = normalizeTeamHostPrefsRecord(value);
        if (normalized && normalized.id === record.id) {
          prefs.set(record.id, normalized);
        }
        continue;
      }
      const shaped = value && typeof value === 'object'
        ? (value as { id?: unknown; updatedAt?: unknown; credentials?: unknown })
        : null;
      const normalized = normalizeTeamHostCredentials(shaped?.credentials);
      if (shaped?.id === record.id && normalized) {
        credentials.set(record.id, {
          credentials: normalized,
          updatedAt: typeof shaped.updatedAt === 'string' ? shaped.updatedAt : record.updated_at,
        });
      }
    }

    if (credentials.size > 0) {
      // 키체인을 먼저 쓴다. 쓰는 사이 이 기기에서 고친 자격 증명은 덮지 않는다(아래에서 다시 본다).
      const current = deps.getState().teamSecrets[teamId] ?? EMPTY_SECRETS;
      const before = findVault(teamId)?.credentialsUpdatedAt ?? {};
      const hostCredentials = { ...current.hostCredentials };
      for (const [hostId, next] of credentials) {
        if ((before[hostId] ?? null) !== (local.get(syncRecordKey('hostCredentials', hostId))?.updatedAt ?? null)) {
          continue;
        }
        if (next === null) {
          delete hostCredentials[hostId];
        } else {
          hostCredentials[hostId] = next.credentials;
        }
      }
      await patchSecrets(teamId, { hostCredentials });
    }

    const latest = findVault(teamId);
    if (!latest || !open.has(teamId)) {
      return false;
    }
    // 쓰는 순간 다시 본다 — 받는 사이 이 기기에서 고친 레코드는 받은 것으로 덮지 않는다(다음 올리기가 가져간다).
    const latestPrefs = new Map(latest.hostPrefs.map(record => [record.id, record]));
    const credentialsUpdatedAt = { ...(latest.credentialsUpdatedAt ?? {}) };
    for (const [hostId, next] of prefs) {
      const was = local.get(syncRecordKey('hostPrefs', hostId))?.updatedAt ?? null;
      if ((latestPrefs.get(hostId)?.updatedAt ?? null) !== was) {
        continue;
      }
      if (next === null) {
        latestPrefs.delete(hostId);
      } else {
        latestPrefs.set(hostId, next);
      }
    }
    for (const [hostId, next] of credentials) {
      const was = local.get(syncRecordKey('hostCredentials', hostId))?.updatedAt ?? null;
      if ((credentialsUpdatedAt[hostId] ?? null) !== was) {
        continue;
      }
      if (next === null) {
        delete credentialsUpdatedAt[hostId];
      } else {
        credentialsUpdatedAt[hostId] = next.updatedAt;
      }
    }
    const position = privatePositionOf(latest);
    patchVault(teamId, {
      ...(prefs.size > 0 ? { hostPrefs: [...latestPrefs.values()] } : {}),
      ...(credentials.size > 0 ? { credentialsUpdatedAt } : {}),
      privatePosition: {
        ...position,
        cursor: answer.cursor,
        serverAt: nextServerAt(position.serverAt, answer),
      },
    });
    markReady(teamId);
    return prefs.size > 0 || credentials.size > 0;
  };

  const requireContext = (): TeamSyncContext => {
    if (!context) {
      throw new Error('team sync is not running');
    }
    return context;
  };

  return {
    begin(next) {
      if (context && (context.owner !== next.owner || context.personalDekBase64 !== next.personalDekBase64)) {
        open.clear();
      }
      context = next;
    },

    end() {
      context = null;
      open.clear();
    },

    openVaults() {
      return [...open.keys()].flatMap((teamId): TeamSyncVault[] => [
        { kind: 'team', teamId },
        { kind: 'teamMine', teamId },
      ]);
    },

    cursor(vault) {
      const stored = findVault(vault.teamId);
      if (!stored) {
        return null;
      }
      return vault.kind === 'team'
        ? (usable(stored.syncPosition)?.cursor ?? null)
        : (usable(stored.privatePosition)?.cursor ?? null);
    },

    outbox(vault) {
      if (vault.kind === 'team' || !open.has(vault.teamId)) {
        // 폰은 팀 레코드를 올리지 않는다.
        return [];
      }
      const stored = findVault(vault.teamId);
      return stored ? privateOutbox(stored) : [];
    },

    build(vault, kind, id) {
      const stored = findVault(vault.teamId);
      if (vault.kind === 'team' || !stored || !context) {
        return null;
      }
      let value: unknown = null;
      let updatedAt: string | null = null;
      if (kind === 'hostPrefs') {
        const record = stored.hostPrefs.find(item => item.id === id);
        value = record ?? null;
        updatedAt = record?.updatedAt ?? null;
      } else if (kind === 'hostCredentials') {
        const credentials = deps.getState().teamSecrets[vault.teamId]?.hostCredentials[id];
        updatedAt = stored.credentialsUpdatedAt?.[id] ?? null;
        value = credentials && updatedAt ? { id, updatedAt, credentials } : null;
      }
      if (value === null || updatedAt === null) {
        return null;
      }
      return {
        id,
        encrypted_payload: encodeEncryptedPayload(value, context.personalDekBase64),
        updated_at: updatedAt,
      };
    },

    markSent(vault, sent) {
      const stored = findVault(vault.teamId);
      if (vault.kind === 'team' || !stored) {
        return;
      }
      const position = privatePositionOf(stored);
      const serverAt = { ...position.serverAt };
      recordSentAt(serverAt, sent);
      patchVault(vault.teamId, { privatePosition: { ...position, serverAt } });
      markReady(vault.teamId);
    },

    applyRemote(vault, answer) {
      return vault.kind === 'team' ? applyTeamRecords(vault.teamId, answer) : applyPrivate(vault.teamId, answer);
    },

    async applyTeams(teams) {
      const active = requireContext();
      const listed = new Set(teams.map(team => team.id));
      for (const vault of vaults()) {
        if (!listed.has(vault.id)) {
          forgetTeam(vault.id);
        }
      }
      const current = vaults();
      deps.setState({
        teamVaults: teams.map(team => {
          const known = current.find(vault => vault.id === team.id);
          return known
            ? { ...known, name: team.name, role: team.role, wrappedTeamDek: team.wrappedTeamDek }
            : emptyVault(team);
        }),
      });
      for (const team of teams) {
        try {
          openTeam(team, active.personalDekBase64);
        } catch (error) {
          // 한 팀이 실패해도 다른 팀은 연다.
          markBlocked(team.id, 'error', errorMessageOf(error));
        }
      }
      return [...open.keys()].filter(teamId => listed.has(teamId));
    },

    noteStopped(vault, stop) {
      if (stop.reason !== 'outdated') {
        return;
      }
      const stored = findVault(vault.teamId);
      // 키로 못 풀어 막은 팀은 그 까닭(다시 참여)을 둔다.
      if (stored && stored.state !== 'needs-rejoin') {
        patchVault(vault.teamId, { state: 'outdated', errorMessage: null });
      }
    },

    noteError(vault, error) {
      if (findVault(vault.teamId)) {
        patchVault(vault.teamId, { state: 'error', errorMessage: errorMessageOf(error) });
      }
    },

    async purge() {
      context = null;
      open.clear();
      // 볼트 초기화 — 서버가 나를 모든 팀에서 뺐다. 팀 호스트의 열린 연결도 닫는다(빠진 팀과 같다).
      for (const vault of vaults()) {
        closeTeamConnections(vault);
      }
      deps.setState({ teamVaults: [], teamSecrets: {} });
      await secretsWrite.catch(() => undefined);
      await clearStoredTeamSecrets();
    },

    async restoreSecrets() {
      const stored = await loadStoredTeamSecrets();
      const known = new Set(vaults().map(vault => vault.id));
      const teamSecrets: StoredTeamSecrets = {};
      for (const [teamId, secrets] of Object.entries(stored)) {
        if (known.has(teamId)) {
          teamSecrets[teamId] = {
            secretsByRef: secrets?.secretsByRef ?? {},
            hostCredentials: secrets?.hostCredentials ?? {},
            ...(secrets?.awsKeys ? { awsKeys: secrets.awsKeys } : {}),
          };
        }
      }
      // 받기가 그 사이 새로 채운 팀은 그대로 둔다.
      deps.setState({ teamSecrets: { ...teamSecrets, ...deps.getState().teamSecrets } });
    },

    updateHostPrefs(teamId, hostId, change) {
      const vault = findVault(teamId);
      if (!vault) {
        return;
      }
      const current = vault.hostPrefs.find(record => record.id === hostId);
      const updatedAt = nextUpdatedAt(
        current?.updatedAt,
        serverTimeOf(vault.privatePosition?.serverAt ?? {}, 'hostPrefs', hostId),
      );
      const next: TeamHostPrefsRecord = {
        ...change(current ?? emptyHostPrefs(hostId, updatedAt)),
        id: hostId,
        updatedAt,
      };
      patchVault(teamId, {
        hostPrefs: [...vault.hostPrefs.filter(record => record.id !== hostId), next],
      });
      deps.onLocalEdit({ kind: 'teamMine', teamId });
    },

    async updateHostCredentials(teamId, hostId, change) {
      const vault = findVault(teamId);
      if (!vault) {
        return;
      }
      const secrets = deps.getState().teamSecrets[teamId] ?? EMPTY_SECRETS;
      const next = normalizeTeamHostCredentials(change(secrets.hostCredentials[hostId] ?? {}));
      if (!next) {
        return;
      }
      const updatedAt = nextUpdatedAt(
        vault.credentialsUpdatedAt?.[hostId],
        serverTimeOf(vault.privatePosition?.serverAt ?? {}, 'hostCredentials', hostId),
      );
      // 키체인을 먼저 — 시각이 앞서 바뀌면 루프가 아직 없는 자격 증명을 올리려 든다.
      await patchSecrets(teamId, {
        hostCredentials: { ...secrets.hostCredentials, [hostId]: next },
      });
      const latest = findVault(teamId);
      if (!latest) {
        return;
      }
      patchVault(teamId, {
        credentialsUpdatedAt: { ...latest.credentialsUpdatedAt, [hostId]: updatedAt },
      });
      deps.onLocalEdit({ kind: 'teamMine', teamId });
    },

    async setAwsKey(teamId, profileId, key) {
      if (!findVault(teamId)) {
        return;
      }
      await patchSecrets(teamId, {
        awsKeys: { ...deps.getState().teamSecrets[teamId]?.awsKeys, [profileId]: key },
      });
    },

    async sendTeamEvents(teamId, events) {
      const team = open.get(teamId);
      const active = context;
      if (!team || !active) {
        return 'not-open';
      }
      if (!active.historySupported) {
        return 'unsupported';
      }
      const teamDek = toByteArray(team.dekBase64);
      const uploads = events.map(event => ({
        id: event.id,
        createdAt: event.createdAt,
        payload: sealTeamEventBody(teamDek, teamId, event.id, event.body),
      }));
      const response = await deps.send({
        method: 'POST',
        path: `/teams/${encodeURIComponent(teamId)}/events`,
        body: { events: uploads },
      });
      if (open.get(teamId) !== team) {
        return 'not-open';
      }
      if (response.status >= 200 && response.status < 300) {
        return 'sent';
      }
      const code = (response.body as { code?: unknown } | null)?.code;
      if (response.status === 404 && code === 'team_not_found') {
        forgetTeam(teamId);
        return 'gone';
      }
      if (response.status === 426) {
        markBlocked(teamId, 'outdated', null);
        throw new Error(`team history upload refused: ${response.status}`);
      }
      if (response.status === 413) {
        return 'too-large';
      }
      if (response.status === 400) {
        return 'rejected';
      }
      throw new Error(`team history upload failed: ${response.status}`);
    },
  };
}

/**
 * 팀 칸이 바뀌면 따로 쓰게 한다(store/team-vault-storage.ts — 앱 상태의 한 값에 넣지 않는다). 저장된 것을 다
 * 읽기 전(hydrated 전)에는 쓰지 않는다 — 빈 칸으로 저장된 팀을 지우게 된다. 다 읽은 순간 한 번 쓴다: 옛 저장 모양(앱 상태 안의
 * teamVaults)이면 그때 팀마다 옮겨 쓴다. 그만 볼 함수를 돌려준다.
 */
export function persistTeamVaultsOnChange(
  subscribe: (
    listener: (
      state: Pick<TeamSyncSlice, 'teamVaults'> & { hydrated: boolean },
      previous: Pick<TeamSyncSlice, 'teamVaults'> & { hydrated: boolean },
    ) => void,
  ) => () => void,
  save: (vaults: MobileTeamVault[]) => Promise<void>,
): () => void {
  return subscribe((state, previous) => {
    if (!state.hydrated) {
      return;
    }
    if (state.teamVaults !== previous.teamVaults || !previous.hydrated) {
      void save(state.teamVaults).catch(error => {
        console.warn('Failed to persist team vaults.', error);
      });
    }
  });
}
