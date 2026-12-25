import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type {
  AwsProfilesServerSupport,
  ChangeLog,
  GroupRecord,
  HostRecord,
  ManagedAwsProfilePayload,
  ManagedSecretPayload,
  SecretMetadataRecord,
  ServerInfoRead,
  ServerInfoReader,
  ServerInfoResponse,
  SavedWorkspaceRecord,
  SyncCursor,
  SyncHttpRequest,
  SyncHttpResponse,
  SyncKind,
  SyncLoop,
  SyncOutboxEntry,
  SyncPayloadV2,
  SyncRecord,
  SyncRemoteAnswer,
  SyncStatus,
  SyncStop,
  SyncVault,
  TailnetPayload,
  TeamSummary,
  TerminalPreferencesRecord,
} from "@shared";
import {
  contestedRecords,
  createSyncLoop,
  pullBeforeSave,
  deriveSyncOutbox,
  firstLiveSyncRecord,
  isChangedKind,
  isKnownHostKind,
  nextServerAt,
  recordSentAt,
  syncRecordKey,
  collectGroupPaths,
  dedupeGroupPaths,
  materializeImplicitHostGroups,
  isGroupWithinPath,
  getParentGroupPath,
  keepPushableSyncRecords,
  mergeRemoteRecords,
  normalizeGroupPath,
  normalizeMcpHostRuleRecord,
  normalizeSavedWorkspaceRecord,
  PERSONAL_VAULT,
  rebaseGroupPath,
  projectSecretMetadata,
  stripAwsProfileKeys,
  SyncRejectedError,
  SyncStopError,
  SyncTooLargeError,
  SYNC_DATA_FLOOR_HEADER,
  SYNC_DATA_FLOOR_LEGACY_INTOLERANT_KINDS,
  LEGACY_TOLERATED_HOST_KINDS,
} from '@shared';
import {
  GroupRepository,
  HostRepository,
  KnownHostRepository,
  DnsOverrideRepository,
  PortForwardRepository,
  SnippetRepository,
  SavedWorkspaceRepository,
  TailnetRepository,
  SecretMetadataRepository,
  AwsProfileRepository,
  SettingsRepository,
  SyncOutboxRepository,
  normalizeTailnetPayloadForStorage,
  type SyncDeletionRecord
} from './database';
import { decodeSecretFromStorage, encodeSecretForStorage, SecretStore } from './secret-store';
import { AuthService, type AuthSyncContext } from './auth-service';
import {
  changeDeviceId,
  GLOBAL_THEME_NEVER_PICKED,
  getDesktopStateStorage,
  normalizePersonalHistorySettings,
} from './state-storage';
import { forgetMcpHostRules, notifyMcpHostRulesChanged } from './mcp-host-rules';
import {
  changeLogCandidate,
  deleteMergedGroups,
  reconcileReceived,
  storedChangeLog,
  sweepExpiredChanges,
  type ReceivedRecord,
} from './vault-history-sync';
import { PERSONAL_VAULT_ID, PERSONAL_VAULT_ROOT } from './vault-root';
import { forgetRemovedRecords } from './vault-write-times';
import { createDesktopServerInfoReader } from './server-info';
import { isDeveloperModeOn } from './developer-mode';
import {
  extractApiErrorMessage,
  normalizeAuthInvalidErrorMessage,
} from './auth-error-message';
import { t } from './i18n';

export class SyncAuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncAuthenticationError';
  }
}

// 서버가 push 를 stale DEK(다른 기기의 초기화 후 재설정으로 교체됨)로 판정해 거부했다.
// 일반 오류로 재시도하면 영원히 실패하므로, 캐시 DEK 를 버리고 재잠금해야 한다.
export class SyncVaultDekMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncVaultDekMismatchError';
  }
}

// pull 한 레코드를 캐시 DEK 로 복호화하지 못했다 — 다른 기기가 초기화 후 재설정해 DEK 가
// 교체됐다는 신호다(우리 DEK 로 만든 데이터라면 복호화가 실패할 리 없다). 재잠금 대상.
export class SyncVaultDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncVaultDecodeError';
  }
}

// 레코드 하나가 그것만 보내도 앞단(리버스 프록시)의 본문 한도를 넘는다. 나머지는 올렸다. 그 레코드가 남아 있는
// 동안은 받기를 하지 않는다 — 받기는 서버 사본으로 로컬을 갈아 끼우므로, 받으면 그 레코드를 잃는다.
export class SyncRecordTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncRecordTooLargeError';
  }
}

/** 올릴 수 있는 로컬 레코드 하나 — 서버에 보낼 모양 그대로의 값. */
interface PushCandidate {
  kind: SyncRecordKind;
  id: string;
  updatedAt: string;
  value: unknown;
}

function describeByteSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)}MB` : `${Math.ceil(bytes / 1024)}KB`;
}

/** 너무 큰 레코드를 알리는 문구 — 첫 레코드의 이름과 크기, 더 있으면 그 수. 팀 동기화도 쓴다. */
export function describeOversized(records: ReadonlyArray<{ label: string; bytes: number }>): string {
  const [first, ...rest] = records;
  return rest.length === 0
    ? t('sync.recordTooLarge', { name: first.label, size: describeByteSize(first.bytes) })
    : t('sync.recordsTooLarge', { name: first.label, size: describeByteSize(first.bytes), count: rest.length });
}

/** 너무 클 때 알릴 이름 — 호스트·스니펫·비밀값은 label, 그룹·워크스페이스는 name. 없으면 id. 팀 동기화도 쓴다. */
export function syncRecordLabel(value: unknown, id: string): string {
  const fields = value as { label?: unknown; name?: unknown } | null;
  const label = typeof fields?.label === 'string' && fields.label.trim() ? fields.label : null;
  const name = typeof fields?.name === 'string' && fields.name.trim() ? fields.name : null;
  return label ?? name ?? id;
}

function nowIso(): string {
  return new Date().toISOString();
}

interface GroupPathRename {
  from: string;
  to: string;
}

/**
 * pull 로 들어온 그룹 목록에서 **경로가 바뀐 것**을 골라낸다.
 *
 * 그룹 레코드는 id 가 안정적이므로 같은 id 의 path 를 대조하면 rename 매핑이 정확히 나온다 —
 * 스냅샷만 보고 추측하는 것이 아니다. 삭제(레코드가 사라진 것)는 liftSavedWorkspacesFromRemovedGroups 가
 * 다룬다.
 */
export function collectRenamedGroupPaths(
  previousGroups: readonly GroupRecord[],
  nextGroups: readonly GroupRecord[]
): GroupPathRename[] {
  const previousPathById = new Map(previousGroups.map((record) => [record.id, record.path]));
  const renames: GroupPathRename[] = [];
  for (const record of nextGroups) {
    const from = previousPathById.get(record.id);
    // record.path 가 비어 있으면 rename 이 아니다. 그것을 to 로 쓰면 rebaseGroupPath 가 null 로
    // 정규화해 그 하위 Workspace 를 전부 "그룹 없음" 으로 만들고, 그 손실이 push 된다. 다른
    // 곳에서는 경로 없는 그룹 레코드가 그냥 안 보일 뿐이다 — 여기서만 데이터가 사라졌다.
    if (from && record.path && from !== record.path) {
      renames.push({ from, to: record.path });
    }
  }
  // 가장 구체적인(긴) from 을 먼저 둔다 — 적용은 하나만 한다(rebaseSavedWorkspaceGroups).
  return renames.sort((left, right) => right.from.length - left.from.length);
}

/**
 * 이름이 바뀐 그룹에 소속된 저장된 Workspace 의 groupName 을 따라 옮긴다.
 *
 * 로컬에서 이름을 바꾸면 GroupRepository.applyPathMutation 이 이 일을 한다. 그런데 이름 변경이
 * **동기화로 들어오면** 그 래퍼를 지나지 않아 아무도 rebase 하지 않았고, 데스크톱 사이드바에는
 * 옛 경로를 든 유령 그룹이 워크스페이스를 안고 남았다(groups/hosts 는 서버 값으로 맞춰지는데
 * workspaces 의 groupName 만 옛 경로를 가리켰다).
 *
 * updatedAt 을 올리고, 호출부가 pendingPush 를 세워 push 를 예약한다 — 그러지 않으면 다음 pull 이
 * 옛 경로를 다시 설치하는데 그때는 rename diff 가 이미 사라져 되돌릴 방법이 없다(pull 이 로컬을
 * 고쳤으니 되올려야 한다는 점에서 AWS 프로필 이름 충돌 해소와 같은 처리다).
 */
export function rebaseSavedWorkspaceGroups(
  workspaces: readonly SavedWorkspaceRecord[],
  renames: readonly GroupPathRename[],
  survivingGroupPaths: ReadonlySet<string>,
  timestamp: string
): SavedWorkspaceRecord[] {
  return workspaces.map((workspace) => {
    const currentGroupName = normalizeGroupPath(workspace.groupName);
    if (!currentGroupName) {
      return workspace;
    }
    // **아직 있는 경로는 건드리지 않는다.** 이름을 바꾼 기기가 Workspace 도 아는 기기였다면
    // 이미 rebase 해서 올렸으므로 pull 로 온 값이 정답이다. 그 값에 rename 을 적용하면
    // 정답을 망친다 — 두 그룹이 경로를 맞바꾼 경우(a→b, b→a)나, 한 리비전에 prod→prod-2024 와
    // staging→prod 가 함께 온 경우가 그렇다(비워진 경로를 다른 그룹이 물려받는다).
    // rebase 가 필요한 것은 그 경로가 **사라진** 경우뿐이다.
    if (survivingGroupPaths.has(currentGroupName)) {
      return workspace;
    }
    // 적용은 가장 구체적인 rename 하나만 한다. 차례로 여러 번 고치면 앞 rename 이 만들어 낸
    // 값을 뒤 rename 이 또 고친다.
    const match = renames.find((rename) =>
      isGroupWithinPath(currentGroupName, rename.from)
    );
    if (!match) {
      return workspace;
    }
    const groupName = rebaseGroupPath(currentGroupName, match.from, match.to);
    return groupName === currentGroupName
      ? workspace
      : { ...workspace, groupName, updatedAt: timestamp };
  });
}

/**
 * pull 로 **사라진 그룹**(과 그 아래 경로)에 남은 저장된 Workspace 를, 남아 있는 가장 가까운 위 그룹으로 옮긴다(없으면 그룹
 * 없음). 지우지는 않는다.
 *
 * 폰은 Workspace 를 모르고 그룹을 지운다. 데스크톱은 지울 때 안의 Workspace 도 함께 지우거나 올리는데(GroupRepository.remove),
 * 폰이 지우면 그것이 빠져 지운 그룹이 Workspace 만 든 채로 다시 보였다. 받은 쪽은 delete-subtree 였는지 reparent 였는지
 * 모르고, 폰 사용자는 Workspace 가 있는 줄 모르고 지웠다 — 그래서 지우지 않고 위로만 올린다. 데스크톱이 지운 것이면 그
 * 데스크톱이 Workspace 까지 고쳐 함께 올리므로, 여기서 옮길 것이 남지 않는다.
 *
 * 그룹 **레코드**가 사라진 경우만 본다. 레코드 없이 호스트만으로 있던 경로가 호스트를 지워 사라진 것은 그룹을 지운 것이
 * 아니다 — 지운 기기에서도 Workspace 는 그 경로에 그대로 있다. 이름 바꾸기를 따라 옮긴 뒤(rebaseSavedWorkspaceGroups)에
 * 부르고, 바뀐 시각을 찍어 다시 올리게 한다(같은 이유).
 */
export function liftSavedWorkspacesFromRemovedGroups(
  workspaces: readonly SavedWorkspaceRecord[],
  previousGroups: readonly GroupRecord[],
  nextGroups: readonly GroupRecord[],
  survivingGroupPaths: ReadonlySet<string>,
  timestamp: string
): SavedWorkspaceRecord[] {
  const nextIds = new Set(nextGroups.map((record) => record.id));
  const removedPaths = previousGroups
    .filter((record) => !nextIds.has(record.id))
    .map((record) => normalizeGroupPath(record.path))
    .filter((path): path is string => Boolean(path));
  if (removedPaths.length === 0) {
    return [...workspaces];
  }
  return workspaces.map((workspace) => {
    const currentGroupName = normalizeGroupPath(workspace.groupName);
    if (
      !currentGroupName ||
      survivingGroupPaths.has(currentGroupName) ||
      !removedPaths.some((path) => isGroupWithinPath(currentGroupName, path))
    ) {
      return workspace;
    }
    let groupName = getParentGroupPath(currentGroupName);
    while (groupName && !survivingGroupPaths.has(groupName)) {
      groupName = getParentGroupPath(groupName);
    }
    return { ...workspace, groupName: groupName ?? null, updatedAt: timestamp };
  });
}

function defaultSyncStatus(): SyncStatus {
  return {
    status: 'idle',
    lastSuccessfulSyncAt: null,
    pendingPush: false,
    errorMessage: null,
    awsProfilesServerSupport: 'unknown'
  };
}

function isE2ESyncDisabled(): boolean {
  return process.env.DOLSSH_E2E_DISABLE_SYNC === '1';
}

function emptySyncPayload(): SyncPayloadV2 {
  return {
    groups: [],
    hosts: [],
    secrets: [],
    knownHosts: [],
    portForwards: [],
    dnsOverrides: [],
    snippets: [],
    workspaces: [],
    preferences: [],
    awsProfiles: [],
    tailnets: [],
    historySettings: [],
    mcpHostRules: [],
  };
}

export function normalizeSyncPayload(
  payload: Partial<SyncPayloadV2> | null | undefined,
  options?: { includeAwsProfiles?: boolean }
): SyncPayloadV2 {
  const includeAwsProfiles = options?.includeAwsProfiles ?? true;
  return {
    groups: Array.isArray(payload?.groups) ? payload.groups : [],
    hosts: Array.isArray(payload?.hosts) ? payload.hosts : [],
    secrets: Array.isArray(payload?.secrets) ? payload.secrets : [],
    knownHosts: Array.isArray(payload?.knownHosts) ? payload.knownHosts : [],
    portForwards: Array.isArray(payload?.portForwards) ? payload.portForwards : [],
    dnsOverrides: Array.isArray(payload?.dnsOverrides) ? payload.dnsOverrides : [],
    snippets: Array.isArray(payload?.snippets) ? payload.snippets : [],
    workspaces: Array.isArray(payload?.workspaces) ? payload.workspaces : [],
    tailnets: Array.isArray(payload?.tailnets) ? payload.tailnets : [],
    preferences: Array.isArray(payload?.preferences) ? payload.preferences : [],
    awsProfiles:
      includeAwsProfiles && Array.isArray(payload?.awsProfiles) ? payload.awsProfiles : [],
    historySettings: Array.isArray(payload?.historySettings) ? payload.historySettings : [],
    mcpHostRules: Array.isArray(payload?.mcpHostRules) ? payload.mcpHostRules : []
  };
}

function resolveAwsProfilesServerSupport(
  payload: Partial<ServerInfoResponse> | null | undefined
): AwsProfilesServerSupport {
  return payload?.capabilities?.sync?.awsProfiles === true ? 'supported' : 'unsupported';
}

function resolveManagedAwsProfileNameConflicts(
  profiles: ManagedAwsProfilePayload[]
): { profiles: ManagedAwsProfilePayload[]; hadConflicts: boolean } {
  if (profiles.length < 2) {
    return { profiles, hadConflicts: false };
  }

  const byName = new Map<string, ManagedAwsProfilePayload[]>();
  for (const profile of profiles) {
    const bucket = byName.get(profile.name) ?? [];
    bucket.push(profile);
    byName.set(profile.name, bucket);
  }

  const occupiedNames = new Set(profiles.map((profile) => profile.name));
  const renamedProfiles = new Map<string, ManagedAwsProfilePayload>();
  let hadConflicts = false;

  for (const [name, duplicates] of byName) {
    if (duplicates.length < 2) {
      continue;
    }

    hadConflicts = true;
    const ordered = [...duplicates].sort((left, right) => {
      const updatedCompare = right.updatedAt.localeCompare(left.updatedAt);
      if (updatedCompare !== 0) {
        return updatedCompare;
      }
      return left.id.localeCompare(right.id);
    });

    for (const profile of ordered.slice(1)) {
      occupiedNames.delete(profile.name);
      const shortId = profile.id.slice(0, 8);
      let suffix = 0;
      let nextName = `${name}-conflict-${shortId}`;
      while (occupiedNames.has(nextName)) {
        suffix += 1;
        nextName = `${name}-conflict-${shortId}-${suffix}`;
      }
      occupiedNames.add(nextName);
      renamedProfiles.set(profile.id, {
        ...profile,
        name: nextName,
        updatedAt: nowIso(),
      });
    }
  }

  if (!hadConflicts) {
    return { profiles, hadConflicts: false };
  }

  return {
    profiles: profiles.map((profile) => renamedProfiles.get(profile.id) ?? profile),
    hadConflicts: true,
  };
}

export function encodeEncryptedPayload(plaintext: string, keyBase64: string): string {
  const key = Buffer.from(keyBase64, 'base64');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64')
  });
}

export function decodeEncryptedPayload<T>(payload: string, keyBase64: string): T {
  try {
    const envelope = JSON.parse(payload) as {
      v: number;
      iv: string;
      tag: string;
      ciphertext: string;
    };
    const key = Buffer.from(keyBase64, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8');
    return JSON.parse(plaintext) as T;
  } catch (error) {
    // GCM 인증 실패(잘못된 DEK) 등 — stale DEK 신호로 올려보내 재잠금을 유도한다.
    throw new SyncVaultDecodeError(
      error instanceof Error ? error.message : t('sync.decryptFailed'),
    );
  }
}

export async function toApiErrorMessage(response: Response, fallback: string): Promise<string> {
  const contentType = response.headers.get('content-type') ?? '';
  const text = (await response.text()).trim();
  const looksLikeHtml =
    contentType.includes('text/html') ||
    text.startsWith('<!DOCTYPE html') ||
    text.startsWith('<html') ||
    text.includes('<body>');

  if (looksLikeHtml) {
    return t("sync.htmlResponse", { fallback, status: response.status });
  }

  const extracted = extractApiErrorMessage(text);
  const normalizedAuthMessage = extracted
    ? normalizeAuthInvalidErrorMessage({
        status: response.status,
        message: extracted,
      })
    : null;

  return normalizedAuthMessage || extracted || `${fallback} (${response.status})`;
}

export function isLikelyAuthError(response: Response, message: string): boolean {
  if (response.status === 401 || response.status === 403) {
    return true;
  }

  // 들어오는 오류 메시지를 판정하는 패턴이라 한국어 문구를 지우면 안 된다 — 예전
  // 메시지와 서버가 보내는 문구까지 잡아야 하므로 두 언어를 모두 유지한다.
  return /token is expired|invalid claims|unauthorized|forbidden|jwt|로그인이 필요합니다|sign-in is required|세션이 만료|session has expired/i.test(message);
}

export function isSyncAuthenticationError(error: unknown): error is SyncAuthenticationError {
  return error instanceof SyncAuthenticationError;
}

async function loadManagedSecret(secretStore: SecretStore, secretRef: string): Promise<ManagedSecretPayload | null> {
  const raw = await secretStore.load(secretRef);
  if (!raw) {
    return null;
  }
  return JSON.parse(raw) as ManagedSecretPayload;
}

/**
 * pull 로 받은 자격증명 페이로드를 목록용 메타데이터로 투영한다.
 *
 * 투영 자체는 shared-core 의 projectSecretMetadata 가 한다 — 같은 투영이 번들 가져오기·모바일에도
 * 있어서 필드를 빠뜨리면 세 곳이 갈렸다(kind 가 실제로 그랬다). 여기서는 이 경로의 사실만 얹는다:
 * pull 직후에는 호스트 연결 수를 세지 않고(0), 시각은 페이로드에 적힌 값을 쓴다.
 */
export function secretMetadataFromSyncedSecret(secret: ManagedSecretPayload): SecretMetadataRecord {
  return projectSecretMetadata(secret, {
    linkedHostCount: 0,
    updatedAt: secret.updatedAt,
  });
}

/** 팀 볼트(팀 칸·내 칸)를 맞추는 쪽 — 팀 동기화(TeamSyncService)가 갖춘다. 루프가 팀 볼트를 맞출 때 부른다. */
export type TeamSyncVault = Exclude<SyncVault, { kind: 'personal' }>;

export interface TeamVaultSyncPorts {
  cursor(vault: TeamSyncVault): SyncCursor | null;
  outbox(vault: TeamSyncVault): Promise<SyncOutboxEntry[]>;
  build(vault: TeamSyncVault, kind: string, id: string): Promise<SyncRecord | null>;
  markSent(vault: TeamSyncVault, sent: SyncOutboxEntry[]): Promise<void>;
  applyRemote(vault: TeamSyncVault, answer: SyncRemoteAnswer, writable: boolean): Promise<boolean>;
  /** 팀 목록을 적용한다 — 키를 풀어 열 수 있는 팀의 ID. */
  applyTeams(teams: TeamSummary[], context: AuthSyncContext): Promise<string[]>;
  /** 지금 열린 팀 볼트(로컬 편집 때 깨운다). */
  openVaults(): TeamSyncVault[];
  pushHeaders(vault: TeamSyncVault): Record<string, string>;
  noteChanged(vault: TeamSyncVault): void;
  noteStopped(vault: TeamSyncVault, stop: SyncStop): void;
  noteError(vault: TeamSyncVault, error: unknown): void;
  /** 루프가 멈췄다(로그아웃·잠금·계정 전환) — 메모리의 팀 키를 버린다. */
  noteLoopStopped(): void;
}

/**
 * 개인 볼트 동기화 — 앱의 동기화 루프(shared-core sync-loop) 하나를 맡는다. 루프는 개인 볼트와 팀 볼트(팀 동기화가 넘긴
 * 쪽)를 함께 맞춘다. 여기서는 개인 볼트의 저장·암호와, 요청(인증·토큰 갱신)·상태 표시·시작과 멈춤을 맡는다.
 *
 * 받은 것은 로컬과 레코드마다 견줘(나중 시각이 이김) 이긴 것만 로컬에 얹고, 그 합친 모습을 예전처럼 한 번에 담는다 — 그룹
 * 경로 정리·워크스페이스 따라 옮기기·AWS 프로필 이름 충돌·모르는 호스트 종류 숨기기가 그 담기에 있다. 커서와 '서버에 있는
 * 시각' 표도 같은 쓰기에서 적는다.
 */
export class SyncService {
  private readonly stateStorage = getDesktopStateStorage();
  private state: SyncStatus;
  private loop: SyncLoop | null = null;
  private loopTeamsEnabled = false;
  private loopContext: AuthSyncContext | null = null;
  /** 이 판에서 못 올린 레코드를 알렸는가 — 판 끝(onIdle)이 그 알림을 바로 지우지 않게. */
  private droppedInPass = false;
  /** 루프가 서버 정보를 읽고 시작할 때까지. */
  private loopStarting: Promise<void> = Promise.resolve();
  private teams: TeamVaultSyncPorts | null = null;
  // 서버 정보(/api/info) 읽기. 앱에서는 팀 동기화·팀 기록·로그인과 하나를 함께 쓴다(main 이 붙인다).
  private serverInfo: ServerInfoReader = createDesktopServerInfoReader();
  // outbox() 가 센 로컬 레코드 — 바로 이어지는 build() 가 그 값을 올린다(seq 와 올린 값이 같은 판이다).
  private counted: Map<string, PushCandidate> | null = null;
  private onAppliedSnapshot: (() => void | Promise<void>) | null = null;
  private onPurgedSyncedCache: (() => void | Promise<void>) | null = null;
  // 개인 기록·리플레이 동기화 설정을 다른 기기에서 받아 바꿨다(personal-history-service 가 올리기를 켜고 끈다).
  private onHistorySettingsChanged: (() => void) | null = null;
  // 동기화 한 판이 끝났다(볼트가 열려 맞췄다) — 개인 기록이 기다리던 것을 보내 본다.
  private onSyncIdle: (() => void) | null = null;

  constructor(
    private readonly authService: AuthService,
    private readonly hosts: HostRepository,
    private readonly groups: GroupRepository,
    private readonly portForwards: PortForwardRepository,
    private readonly dnsOverrides: DnsOverrideRepository,
    private readonly snippets: SnippetRepository,
    private readonly knownHosts: KnownHostRepository,
    private readonly secretMetadata: SecretMetadataRepository,
    private readonly awsProfiles: AwsProfileRepository,
    private readonly settings: SettingsRepository,
    private readonly secretStore: SecretStore,
    private readonly outbox: SyncOutboxRepository,
    // 새 인자는 끝에 붙인다. 중간에 끼우면 나머지 호출 인자가 조용히 한 칸씩 밀린다.
    private readonly tailnets: TailnetRepository,
    private readonly savedWorkspaces: SavedWorkspaceRepository
  ) {
    this.state = this.loadPersistedState();
  }

  getState(): SyncStatus {
    return this.state;
  }

  /** 서버 정보 읽기를 앱의 것 하나로 바꾼다(main). */
  setServerInfoReader(reader: ServerInfoReader): void {
    this.serverInfo = reader;
  }

  /** 팀 볼트 쪽을 붙인다(main). */
  setTeams(teams: TeamVaultSyncPorts | null): void {
    this.teams = teams;
  }

  /** 받은 것으로 개인 볼트가 바뀌었을 때 — 코어·화면에 알린다(main). */
  setOnAppliedSnapshot(listener: (() => void | Promise<void>) | null): void {
    this.onAppliedSnapshot = listener;
  }

  setOnPurgedSyncedCache(listener: (() => void | Promise<void>) | null): void {
    this.onPurgedSyncedCache = listener;
  }

  /**
   * 맞추기를 시작하거나(루프가 없으면 띄운다) 깨우고, 할 일을 다 할 때까지 기다린다. 로그인·잠금 해제·창이 앞으로 올 때
   * 화면이 부른다.
   */
  async bootstrap(): Promise<SyncStatus> {
    const loop = this.ensureLoop();
    if (!loop) {
      return this.state;
    }
    await this.loopStarting;
    loop.wake('foreground');
    await loop.settled();
    return this.state;
  }

  /** 로컬에서 무언가 고쳤다 — 개인과 열린 팀 볼트를 올린다(올릴 것이 있는 볼트만 실제로 보낸다). */
  async pushDirty(): Promise<SyncStatus> {
    const loop = this.ensureLoop();
    if (!loop) {
      // 계정이 없거나 볼트가 잠겼다. 표시만 남긴다 — 루프가 다시 서면 '서버에 있는 시각' 표가 올릴 것을 센다.
      if (this.authService.getState().status !== 'local-only') {
        this.patchState({ pendingPush: true });
      }
      return this.state;
    }
    loop.wake('localEdit', PERSONAL_VAULT);
    for (const vault of this.teams?.openVaults() ?? []) {
      loop.wake('localEdit', vault);
    }
    return this.state;
  }

  /** 저장하기 전에 부른다 — 못 받은 것이 있으면 먼저 받는다(길어야 2초). 다 받은 상태거나 맞출 수 없으면 바로 풀린다. */
  pullFirst(): Promise<void> {
    return pullBeforeSave(this.loop, this.loopStarting);
  }

  /** 팀 목록과 모든 볼트를 한 번 맞추고 기다린다(팀 관리 뒤). */
  async refreshTeams(): Promise<void> {
    const loop = this.ensureLoop();
    if (!loop) {
      return;
    }
    await this.loopStarting;
    loop.wake('reconnect');
    await loop.settled();
  }

  /** 잠자기·화면 잠금에서 돌아왔다 — 기다리던 감시를 끊고 모두 맞춘다. */
  interruptWatch(): void {
    this.loop?.wake('reconnect');
  }

  pause(errorMessage?: string | null): SyncStatus {
    this.stopLoop();
    this.patchState({
      status: 'paused',
      errorMessage: errorMessage ?? null,
    });
    return this.state;
  }

  // 볼트 라이프사이클(잠금해제·설정·초기화) — 볼트 키가 바뀌므로 루프를 내린다. 새 키로 연 뒤 bootstrap 이 다시 띄운다.
  resetVaultRecoveryState(): void {
    this.stopLoop();
    this.patchState({
      status: 'paused',
      errorMessage: null,
    });
  }

  async exportDecryptedSnapshot(): Promise<SyncPayloadV2> {
    const context = this.authService.captureSyncContext();
    const awsProfilesServerSupport = this.state.awsProfilesServerSupport ?? 'unknown';
    const candidates = await this.collectPushCandidates(awsProfilesServerSupport);
    const payload = emptySyncPayload();
    for (const candidate of candidates) {
      (payload[candidate.kind] ??= []).push(this.toSyncRecord(candidate, context.vaultKeyBase64));
    }
    for (const tombstone of this.listSyncableDeletions(awsProfilesServerSupport)) {
      (payload[tombstone.kind] ??= []).push({
        id: tombstone.recordId,
        encrypted_payload: '',
        updated_at: tombstone.deletedAt,
        deleted_at: tombstone.deletedAt,
      });
    }
    return keepPushableSyncRecords(payload as unknown as Record<string, SyncRecord[]>) as unknown as SyncPayloadV2;
  }

  markDeleted(kind: SyncRecordKind, recordId: string): void {
    this.outbox.upsertDeletion(kind, recordId);
  }

  async purgeAllSecrets(): Promise<void> {
    const entries = this.secretMetadata.list();
    for (const entry of entries) {
      await this.secretStore.remove(entry.secretRef).catch(() => undefined);
      this.secretMetadata.remove(entry.secretRef);
    }
  }

  async purgeSyncedCache(): Promise<void> {
    // 루프부터 내린다 — 늦게 도착한 받기가 방금 비운 저장소를 다시 채우지 않게.
    this.stopLoop();
    // 로그아웃 이후에는 서버에서 다시 받으므로, 동기화 대상 secret 은 source 와 무관하게 모두 제거한다.
    await this.purgeAllSecrets();
    this.hosts.replaceAll([]);
    this.groups.replaceAll([]);
    this.knownHosts.replaceAll([]);
    this.portForwards.replaceAll([]);
    this.dnsOverrides.replaceAll([]);
    this.snippets.replaceAll([]);
    this.savedWorkspaces.replaceAll([]);
    this.tailnets.replaceAll([]);
    this.awsProfiles.replaceAll([]);
    this.settings.clearSyncedTerminalPreferences();
    // 개인 기록 동기화 설정도 계정의 것이다 — 남기면 다음에 들어온 계정에 켜짐이 그대로 올라간다.
    if (this.stateStorage.getState().settings.personalHistory) {
      this.stateStorage.updateState((state) => {
        state.settings.personalHistory = null;
      });
      this.onHistorySettingsChanged?.();
    }
    // MCP 호스트 권한도 계정의 것이다.
    if (this.stateStorage.getState().settings.mcpHostRules.length > 0) {
      this.stateStorage.updateState((state) => {
        state.settings.mcpHostRules = [];
      });
      notifyMcpHostRulesChanged();
    }
    // 볼트 이력도 계정의 것이다. 지우며 기억해 둔 레코드도 남기지 않는다.
    this.stateStorage.updateState((state) => {
      state.data.changes = [];
    });
    forgetRemovedRecords();
    this.outbox.clearAll();
    this.stateStorage.updateSyncPosition(PERSONAL_VAULT, (position) => {
      position.cursor = null;
      position.serverAt = {};
    });
    this.stateStorage.updateSyncDataOwner({
      userId: null,
      serverUrl: null
    });
    // patchState 는 병합이라 이전 계정의 lastDataChangeAt 이 남는다 — 명시적으로 지운다.
    this.patchState({ ...defaultSyncStatus(), lastDataChangeAt: null });
    try {
      await this.onPurgedSyncedCache?.();
    } catch (error) {
      // 계정 경계 bookkeeping은 이미 완료됐다. 런타임 파일 정리 실패가 로그아웃이나
      // 다음 계정 로그인을 막지 않게 하고, 다음 materialize에서 다시 정리할 수 있게 둔다.
      console.error('[sync] failed to purge account-scoped runtime artifacts', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ── 루프 ───────────────────────────────────────────────────────────────────

  /** 맞출 수 있으면 루프를 돌게 하고 돌려준다. 계정·볼트가 바뀌었으면 새로 띄운다. 맞출 수 없으면 멈추고 null. */
  private ensureLoop(): SyncLoop | null {
    if (isE2ESyncDisabled()) {
      this.patchState({
        status: 'ready',
        lastSuccessfulSyncAt: new Date().toISOString(),
        pendingPush: false,
        errorMessage: null,
      });
      return null;
    }
    const status = this.authService.getState().status;
    if (status === 'offline-authenticated') {
      this.pause(t('sync.pausedOffline'));
      return null;
    }
    if (status !== 'authenticated') {
      this.stopLoop();
      return null;
    }
    if (!this.authService.isVaultReadyForSync()) {
      this.pause(t('sync.pausedNeedsVault'));
      return null;
    }
    let context: AuthSyncContext;
    try {
      context = this.authService.captureSyncContext();
    } catch {
      this.stopLoop();
      return null;
    }
    const teamsEnabled = isDeveloperModeOn();
    if (this.loop && this.loopTeamsEnabled === teamsEnabled && this.loopContext && this.authService.isSyncContextCurrent(this.loopContext)) {
      return this.loop;
    }
    this.stopLoop();
    this.loopTeamsEnabled = teamsEnabled;
    this.loopContext = context;
    const loop = this.createLoop(context);
    this.loop = loop;
    this.patchState({ status: 'syncing', errorMessage: null });
    // 서버가 무엇을 아는지(AWS 프로필·데이터 수준) 먼저 읽고 시작한다 — 옛 서버에 첫 판부터 모르는 종류를 보내지 않게.
    // 시작하면 첫 판이 모든 볼트를 맞춘다.
    const start = () => {
      if (this.loop === loop) {
        loop.start();
      }
    };
    this.loopStarting = this.readServerInfo(context).then(start, start);
    return loop;
  }

  private stopLoop(): void {
    if (!this.loop) {
      return;
    }
    this.loop.stop();
    this.loop = null;
    this.loopContext = null;
    this.counted = null;
    this.teams?.noteLoopStopped();
  }

  /** 이 루프의 계정·볼트가 아직 지금 것인가 — 아니면 쓰지 않는다(로그아웃·계정 전환·볼트 키 바뀜 사이의 늦은 답). */
  private assertCurrent(context: AuthSyncContext): void {
    if (this.loopContext !== context || !this.authService.isSyncContextCurrent(context)) {
      throw new Error(t('sync.generationChanged'));
    }
  }

  private createLoop(context: AuthSyncContext): SyncLoop {
    const teamVault = (vault: SyncVault): TeamSyncVault | null => (vault.kind === 'personal' ? null : vault);
    return createSyncLoop({
      serverKey: context.serverUrl,
      // 개발자 모드가 꺼진 기기는 팀을 묻지 않는다(팀을 모르는 옛 서버와 같다). 판마다 다시 읽는다.
      teamsEnabled: isDeveloperModeOn,
      send: (request) => this.send(context, request),
      personalEpoch: () => context.vaultEpoch,
      cursor: async (vault) => {
        const team = teamVault(vault);
        return team ? (this.teams?.cursor(team) ?? null) : this.stateStorage.getSyncPosition(PERSONAL_VAULT).cursor;
      },
      outbox: async (vault) => {
        const team = teamVault(vault);
        return team ? (this.teams?.outbox(team) ?? []) : this.personalOutbox();
      },
      build: async (vault, kind, id) => {
        const team = teamVault(vault);
        return team ? (this.teams?.build(team, kind, id) ?? null) : this.buildPersonal(context, kind, id);
      },
      markSent: async (vault, sent) => {
        this.assertCurrent(context);
        const team = teamVault(vault);
        if (team) {
          await this.teams?.markSent(team, sent);
          return;
        }
        this.markPersonalSent(sent);
      },
      applyRemote: async (vault, answer, writable) => {
        this.assertCurrent(context);
        const team = teamVault(vault);
        return team ? (this.teams?.applyRemote(team, answer, writable) ?? false) : this.applyPersonal(context, answer);
      },
      applyTeams: async (teams) => {
        this.assertCurrent(context);
        return this.teams?.applyTeams(teams, context) ?? [];
      },
      pushHeaders: (vault) => {
        const team = teamVault(vault);
        return team
          ? (this.teams?.pushHeaders(team) ?? {})
          : { [SYNC_DATA_FLOOR_HEADER]: String(this.resolveSyncDataFloor()) };
      },
      onChanged: (vault) => {
        const team = teamVault(vault);
        if (team) {
          this.teams?.noteChanged(team);
          return;
        }
        this.patchState({ lastDataChangeAt: new Date().toISOString() });
        void Promise.resolve(this.onAppliedSnapshot?.()).catch(() => undefined);
      },
      onIdle: () => {
        this.onSyncIdle?.();
        if (this.droppedInPass) {
          // 이 판에서 못 올린 레코드(너무 큼·거절)를 알렸다 — 판이 끝났다고 그 알림을 지우지 않는다(다음 판까지 둔다).
          this.droppedInPass = false;
          this.patchState({ lastSuccessfulSyncAt: new Date().toISOString(), pendingPush: false });
          return;
        }
        this.patchState({
          status: 'ready',
          lastSuccessfulSyncAt: new Date().toISOString(),
          pendingPush: false,
          errorMessage: null,
        });
      },
      onStopped: (stop) => {
        if (stop.reason === 'outdated' && stop.vault.kind !== 'personal') {
          this.teams?.noteStopped(stop.vault, stop);
          return;
        }
        void this.handleStop(context, stop);
      },
      onError: (error, vault) => {
        const team = vault ? teamVault(vault) : null;
        if (team) {
          this.teams?.noteError(team, error);
          return;
        }
        this.noteError(error);
      },
    });
  }

  /** 루프가 멈췄다 — 로그인 만료면 로그인으로, 볼트 키가 바뀌었으면 잠금(새 암호)으로, 앱이 낡았으면 업데이트 안내로. */
  private async handleStop(context: AuthSyncContext, stop: SyncStop): Promise<void> {
    if (this.loopContext !== context) {
      return;
    }
    this.stopLoop();
    if (stop.reason === 'auth') {
      this.patchState({ status: 'paused', errorMessage: null });
      if (this.authService.getState().status === 'authenticated') {
        await this.authService.forceUnauthenticated(t('auth.sessionExpired'));
      }
      return;
    }
    if (stop.reason === 'keyChanged') {
      // 세션을 갱신해 최신 볼트 세대로 다시 판정한다 — 다른 기기에서 바꿨으면 잠금(새 암호)으로 간다.
      await this.authService.handleVaultDekRejected();
      if (this.authService.getVaultStatus() === 'unlocked' && this.authService.isSyncContextCurrent(context)) {
        // 다시 판정해도 이 키가 맞다 — 키가 아니라 데이터가 깨졌다. 다시 잠가 봐야 같은 키를 받으니 오류로 둔다.
        this.pause(t('sync.decryptCorrupt'));
        return;
      }
      this.pause(t('sync.vaultKeyChanged'));
      return;
    }
    this.patchState({ status: 'error', errorMessage: t('sync.clientOutdated'), pendingPush: true });
  }

  private noteError(error: unknown): void {
    if (error instanceof SyncTooLargeError) {
      this.droppedInPass = true;
      this.patchState({
        status: 'error',
        pendingPush: true,
        errorMessage: describeOversized(
          error.records.map((record) => ({
            label: syncRecordLabel(this.counted?.get(syncRecordKey(record.kind, record.id))?.value, record.id),
            bytes: record.bytes,
          })),
        ),
      });
      return;
    }
    if (error instanceof SyncRejectedError) {
      console.warn('[sync] the server refused records', { status: error.status, count: error.records.length });
      this.droppedInPass = true;
      this.patchState({ status: 'error', pendingPush: true, errorMessage: t('sync.uploadFailed') });
      return;
    }
    this.patchState({
      status: 'error',
      pendingPush: true,
      errorMessage: error instanceof Error && error.message ? error.message : t('sync.fetchFailed'),
    });
  }

  /** 요청 하나 — 토큰을 붙이고, 만료(401)면 한 번 갱신해 다시 보낸다. 갱신이 끊김으로 실패하면 연결 실패로 던진다(다시 한다). */
  private async send(context: AuthSyncContext, request: SyncHttpRequest): Promise<SyncHttpResponse> {
    const url = new URL(request.path, context.serverUrl);
    const init = (token: string): RequestInit => {
      const headers = new Headers(request.headers ?? {});
      headers.set('Authorization', `Bearer ${token}`);
      for (const [name, value] of Object.entries(this.authService.getClientIdentificationHeaders())) {
        if (!headers.has(name)) {
          headers.set(name, value);
        }
      }
      if (request.body !== undefined) {
        headers.set('Content-Type', 'application/json');
      }
      return {
        method: request.method,
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        signal: request.signal,
      };
    };
    let response = await fetch(url, init(this.authService.getAccessToken()));
    if (response.status === 401) {
      await response.body?.cancel();
      const refreshed = await this.authService.refreshSession();
      if (refreshed.status === 'offline-authenticated') {
        throw new Error(t('sync.fetchFailed'));
      }
      if (refreshed.status !== 'authenticated') {
        return { status: 401, etag: null, body: null };
      }
      response = await fetch(url, init(this.authService.getAccessToken()));
    }
    const text = response.status === 304 ? '' : await response.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { status: response.status, etag: response.headers.get('etag'), body };
  }

  // 서버 정보로 이 서버가 무엇을 아는지 정한다 — 루프를 띄울 때 새로 한 번 읽는다(서버를 올렸을 수 있다). 그 값은 팀 동기화·
  // 팀 기록·녹화 올리기가 함께 쓴다. 못 읽으면 앞서 안 값을 그대로 둔다.
  private async readServerInfo(context: AuthSyncContext): Promise<void> {
    let read: ServerInfoRead;
    try {
      this.serverInfo.invalidate(context.serverUrl);
      read = await this.serverInfo.read(context.serverUrl);
    } catch {
      return;
    }
    if (this.loopContext !== context) {
      return;
    }
    if (read.kind === 'none') {
      // 구서버처럼 info endpoint 자체가 없거나 구현되지 않은 경우는 hard unsupported다.
      this.authService.noteServerVaultSupport(false);
      this.authService.noteServerWebauthnSupport(false);
      this.authService.noteServerDataFloorSupport(false);
      this.patchState({ awsProfilesServerSupport: 'unsupported' });
      return;
    }
    const serverInfo = read.info;
    // 셀프호스팅 구버전 서버(vault capability 없음)에서는 E2EE 전환 프롬프트를 숨긴다.
    this.authService.noteServerVaultSupport(serverInfo.capabilities?.vault?.e2ee === true);
    this.authService.noteServerWebauthnSupport(serverInfo.capabilities?.auth?.webauthn === true);
    // 이 서버가 계정 데이터 수준을 저장·판정할 수 있는지. 못 하면 옛 클라이언트를 막아 줄 장치가 없으므로, 화면이 그
    // 보호가 필요한 기능을 닫는다.
    this.authService.noteServerDataFloorSupport(serverInfo.capabilities?.sync?.dataFloor === true);
    this.patchState({ awsProfilesServerSupport: resolveAwsProfilesServerSupport(serverInfo) });
  }

  // ── 개인 볼트 ─────────────────────────────────────────────────────────────

  private async personalOutbox(): Promise<SyncOutboxEntry[]> {
    const awsProfilesServerSupport = this.state.awsProfilesServerSupport ?? 'unknown';
    sweepExpiredChanges(PERSONAL_VAULT_ROOT);
    const candidates = await this.collectPushCandidates(awsProfilesServerSupport);
    this.counted = new Map(candidates.map((candidate) => [syncRecordKey(candidate.kind, candidate.id), candidate]));
    return deriveSyncOutbox(
      candidates,
      this.listSyncableDeletions(awsProfilesServerSupport),
      this.stateStorage.getSyncPosition(PERSONAL_VAULT).serverAt,
    );
  }

  private async buildPersonal(context: AuthSyncContext, kind: string, id: string): Promise<SyncRecord | null> {
    let candidate = this.counted?.get(syncRecordKey(kind, id));
    if (!candidate) {
      const candidates = await this.collectPushCandidates(this.state.awsProfilesServerSupport ?? 'unknown');
      candidate = candidates.find((item) => item.kind === kind && item.id === id);
    }
    return candidate ? this.toSyncRecord(candidate, context.vaultKeyBase64) : null;
  }

  private markPersonalSent(sent: SyncOutboxEntry[]): void {
    this.stateStorage.updateSyncPosition(PERSONAL_VAULT, (position) => recordSentAt(position.serverAt, sent));
    const deletions = sent.flatMap((entry) =>
      entry.op === 'delete' ? [{ kind: entry.kind as SyncRecordKind, recordId: entry.id, deletedAt: entry.deletedAt }] : [],
    );
    if (deletions.length > 0) {
      this.outbox.clearMany(deletions);
    }
  }

  /** 받은 것을 적용한다 — 이긴 것만 로컬에 얹어 한 번에 담고, 커서·'서버에 있는 시각' 표를 같은 쓰기에서 적는다. */
  private async applyPersonal(context: AuthSyncContext, answer: SyncRemoteAnswer): Promise<boolean> {
    const awsProfilesServerSupport = this.state.awsProfilesServerSupport ?? 'unknown';
    const includeAwsProfiles = this.shouldSyncAwsProfiles(awsProfilesServerSupport);
    const records: Record<string, SyncRecord[]> = { ...answer.records };
    if (!includeAwsProfiles) {
      delete records.awsProfiles;
    }
    const candidates = await this.collectPushCandidates(awsProfilesServerSupport);
    this.assertCurrent(context);
    const local = new Map(candidates.map((candidate) => [syncRecordKey(candidate.kind, candidate.id), candidate]));
    const deletions = this.listSyncableDeletions(awsProfilesServerSupport);
    const position = this.stateStorage.getSyncPosition(PERSONAL_VAULT);
    const outbox = deriveSyncOutbox(candidates, deletions, position.serverAt);
    const merge = mergeRemoteRecords({
      remote: records,
      full: answer.full,
      outbox,
      writable: true,
      localTime: (kind, id) => local.get(syncRecordKey(kind, id))?.updatedAt ?? null,
      localRecords: () => candidates.map(({ kind, id }) => ({ kind, id })),
    });
    // 이긴 것부터 푼다 — 못 풀면(다른 기기에서 볼트 키가 바뀜) 아무것도 바꾸지 않고 멈춘다. 통째 답이면(처음·볼트 세대가 바뀜·옛
    // 서버) 한 레코드를 먼저 풀어 본다 — 다른 기기가 동기화 암호를 바꾸고 같은 시각으로 다시 올렸으면 이긴 것이 없어도 알아챈다.
    let taken: Array<{ kind: string; record: SyncRecord; value: unknown }>;
    let contested: Array<{ kind: string; record: SyncRecord; value: unknown }>;
    try {
      const probe = answer.full ? firstLiveSyncRecord(records) : null;
      if (probe) {
        decodeEncryptedPayload<unknown>(probe.encrypted_payload, context.vaultKeyBase64);
      }
      taken = merge.take.map(({ kind, record }) => ({
        kind,
        record,
        value: record.deleted_at ? null : decodeEncryptedPayload<unknown>(record.encrypted_payload, context.vaultKeyBase64),
      }));
      contested = contestedRecords(records, outbox, merge).map(({ kind, record }) => ({
        kind,
        record,
        value: decodeEncryptedPayload<unknown>(record.encrypted_payload, context.vaultKeyBase64),
      }));
    } catch (error) {
      if (error instanceof SyncVaultDecodeError) {
        throw new SyncStopError({ reason: 'keyChanged' });
      }
      throw error;
    }
    const nextPosition = {
      cursor: answer.cursor,
      serverAt: nextServerAt(position.serverAt, { records, full: answer.full }),
    };
    const revived = merge.drop.flatMap((entry) =>
      entry.op === 'delete' ? [{ kind: entry.kind as SyncRecordKind, recordId: entry.id, deletedAt: entry.deletedAt }] : [],
    );
    if (taken.length === 0 && contested.length === 0 && revived.length === 0) {
      this.stateStorage.updateSyncPosition(PERSONAL_VAULT, (draft) => {
        draft.cursor = nextPosition.cursor;
        draft.serverAt = nextPosition.serverAt;
      });
      return false;
    }
    const awsPayloads = new Map(
      candidates.flatMap((candidate) =>
        candidate.kind === 'awsProfiles' ? [[candidate.id, candidate.value as ManagedAwsProfilePayload] as const] : [],
      ),
    );
    this.assertCurrent(context);
    return this.patchPersonalState(taken, contested, includeAwsProfiles, nextPosition, revived, awsPayloads);
  }

  /**
   * 이긴 레코드를 지금 로컬 상태에 얹는다 — 한 번의 쓰기에서. 쓰는 순간 그 레코드의 로컬 시각을 다시 본다: 받는 사이 이 기기에서
   * 고쳐 더 새로워졌으면 건너뛴다(그것은 다음 올리기가 가져간다). 그 뒤 호스트·그룹을 이력과 합치고(contested 는 이 기기 것이 더
   * 새롭지만 서버에도 다른 판이 있는 것), 같은 경로 그룹은 하나만 남기고(나머지는 지움으로 올린다),
   * 이름이 바뀐 그룹을 따라 워크스페이스를 옮기고, AWS 프로필 이름 충돌을 푼다 — 그렇게 고친 레코드는 시각이 새로워 다음 올리기가
   * 가져간다. 커서와 '서버에 있는 시각' 표도 같은 쓰기에서 적는다. 로컬이 바뀌었으면 true.
   */
  private patchPersonalState(
    taken: Array<{ kind: string; record: SyncRecord; value: unknown }>,
    contested: Array<{ kind: string; record: SyncRecord; value: unknown }>,
    includeAwsProfiles: boolean,
    position: { cursor: SyncCursor | null; serverAt: Record<string, number> },
    revivedDeletions: Array<{ kind: SyncRecordKind; recordId: string; deletedAt: string }>,
    awsPayloads: Map<string, ManagedAwsProfilePayload>,
  ): boolean {
    let applied = 0;
    let merged = false;
    let duplicateGroups: GroupRecord[] = [];
    let historySettingsChanged = false;
    let hostRulesChanged = false;
    // 다른 기기에서 지운 호스트·그룹 — 그 규칙도 지운다(지운 기기가 옛 버전이면 규칙의 지움이 따로 오지 않는다).
    const deletedHostIds: string[] = [];
    const deletedGroupIds: string[] = [];
    const revived = new Set(revivedDeletions.map((entry) => `${entry.kind}:${entry.recordId}:${entry.deletedAt}`));
    this.stateStorage.updateState((state) => {
      const byId = <T extends { id: string }>(records: readonly T[]) => new Map(records.map((record) => [record.id, record]));
      const previousGroups = materializeImplicitHostGroups(state.data.groups, state.data.hosts);
      // 받기 전의 그룹 레코드(호스트만으로 있던 경로를 채운 것 말고) — 사라진 그룹을 가른다.
      const previousGroupRecords = state.data.groups;
      const groups = byId(state.data.groups);
      const hosts = byId(state.data.hosts);
      const knownHosts = byId(state.data.knownHosts);
      const portForwards = byId(state.data.portForwards);
      const dnsOverrides = byId(state.data.dnsOverrides);
      const snippets = byId(state.data.snippets);
      const workspaces = byId(state.data.savedWorkspaces);
      const tailnets = byId(state.data.tailnets);
      const awsProfiles = byId(state.data.awsProfiles);
      const secrets = new Map(state.data.secretMetadata.map((record) => [record.secretRef, record]));
      const hostRules = byId(state.settings.mcpHostRules);
      const changes = byId(state.data.changes);
      const received: ReceivedRecord[] = [];
      const logs: ChangeLog[] = [];
      const plain: Partial<Record<string, Map<string, { id: string; updatedAt: string }>>> = {
        groups,
        hosts,
        knownHosts,
        portForwards,
        dnsOverrides,
        snippets,
        workspaces,
        tailnets,
        awsProfiles,
        changes,
      };
      /** 받기 전 이 기기의 내용 — 이력과 견줄 때 쓴다. */
      const contentOf = (kind: string, id: string): object | null => {
        if (kind === 'secrets') {
          const stored = state.secure.managedSecretsByRef[id];
          const raw = stored ? decodeSecretFromStorage(stored) : null;
          return raw ? (JSON.parse(raw) as object) : null;
        }
        const payload = kind === 'awsProfiles' ? awsPayloads.get(id) : undefined;
        return payload ? stripAwsProfileKeys(payload) : (plain[kind]?.get(id) ?? null);
      };
      const localTime = (kind: string, id: string): string | null => {
        if (kind === 'secrets') {
          // 목록의 시각이 아니라 담긴 비밀번호의 시각이다 — 옛 버전은 목록만 새것으로 바꾸고 비밀번호는 옛것을 둔 적이 있다.
          return (contentOf(kind, id) as ManagedSecretPayload | null)?.updatedAt ?? null;
        }
        if (kind === 'preferences') {
          return state.terminal.globalThemeUpdatedAt ?? null;
        }
        if (kind === 'historySettings') {
          return state.settings.personalHistory?.updatedAt ?? null;
        }
        if (kind === 'mcpHostRules') {
          return hostRules.get(id)?.updatedAt ?? null;
        }
        return plain[kind]?.get(id)?.updatedAt ?? null;
      };
      let awsChanged = false;
      for (const { kind, record, value } of taken) {
        const local = localTime(kind, record.id);
        if (local !== null && !(Date.parse(record.updated_at) > Date.parse(local))) {
          continue;
        }
        const id = record.id;
        applied += 1;
        const before = isChangedKind(kind) ? contentOf(kind, id) : null;
        switch (kind) {
          case 'changes': {
            // 볼트 이력 한 줄.
            if (value) {
              changes.set(id, storedChangeLog(value));
              logs.push(value as ChangeLog);
            } else {
              changes.delete(id);
            }
            break;
          }
          case 'hosts': {
            // **이 빌드가 모르는 종류는 상태에 두지 않는다.** 다른 기기의 새 버전이 만든 호스트가 그대로 들어오면 그 레코드의
            // 없는 필드를 읽는 코드가 렌더 중에 던져 목록이 통째로 빈다(1.8.10 이 RDP 호스트를 받고 그렇게 됐다). 로컬에서
            // 지우는 것이지 서버에서 지우는 것이 아니다 — 로컬에 없으니 올리지 않고, 업데이트하면 다시 받는다.
            const host = value as HostRecord | null;
            if (value === null) {
              deletedHostIds.push(id);
            }
            if (host && isKnownHostKind(host.kind)) {
              hosts.set(id, host);
            } else {
              hosts.delete(id);
            }
            break;
          }
          case 'workspaces': {
            const workspace = value === null ? null : normalizeSavedWorkspaceRecord(value as SavedWorkspaceRecord);
            if (workspace) {
              workspaces.set(id, { ...workspace, lastOpenedAt: workspaces.get(id)?.lastOpenedAt ?? null });
            } else {
              workspaces.delete(id);
            }
            break;
          }
          case 'tailnets': {
            const tailnet = value as TailnetPayload | null;
            if (tailnet) {
              // 레코드와 auth key 를 한 커밋에서 같이 쓴다. 나눠 쓰면 그 사이에 ephemeral 판정이 hasAuthKey 를 잘못 본다.
              tailnets.set(id, normalizeTailnetPayloadForStorage(tailnet));
              if (tailnet.authKey) {
                state.secure.tailnetAuthKeysById[id] = encodeSecretForStorage(tailnet.authKey);
              } else {
                delete state.secure.tailnetAuthKeysById[id];
              }
            } else {
              tailnets.delete(id);
              delete state.secure.tailnetAuthKeysById[id];
            }
            break;
          }
          case 'awsProfiles': {
            if (!includeAwsProfiles) {
              applied -= 1;
              break;
            }
            const profile = value as ManagedAwsProfilePayload | null;
            awsChanged = true;
            if (profile) {
              awsPayloads.set(id, profile);
              awsProfiles.set(id, { id, name: profile.name, kind: profile.kind, updatedAt: profile.updatedAt });
              state.secure.managedAwsProfilesById[id] = encodeSecretForStorage(JSON.stringify(profile));
            } else {
              awsPayloads.delete(id);
              awsProfiles.delete(id);
              delete state.secure.managedAwsProfilesById[id];
            }
            break;
          }
          case 'preferences': {
            const preferences = value as TerminalPreferencesRecord | null;
            state.terminal.globalThemeId = preferences?.globalTerminalThemeId ?? 'system';
            state.terminal.globalThemeUpdatedAt = preferences?.updatedAt ?? GLOBAL_THEME_NEVER_PICKED;
            break;
          }
          case 'historySettings': {
            // 개인 기록·리플레이 동기화 설정(계정 단위). 지워졌으면(재설정 뒤 등) 고른 적 없음으로 돌린다 — 꺼짐.
            state.settings.personalHistory = value ? normalizePersonalHistorySettings(value) : null;
            historySettingsChanged = true;
            break;
          }
          case 'mcpHostRules': {
            // MCP 호스트 권한 규칙. 모양이 틀린 것(다른 버전이 만든 모르는 단계 등)은 없는 것으로 둔다.
            const rule = value === null ? null : normalizeMcpHostRuleRecord(value);
            if (rule && rule.id === id) {
              hostRules.set(id, rule);
            } else {
              hostRules.delete(id);
            }
            hostRulesChanged = true;
            break;
          }
          case 'secrets': {
            const secret = value as ManagedSecretPayload | null;
            if (secret) {
              secrets.set(id, secretMetadataFromSyncedSecret(secret));
              state.secure.managedSecretsByRef[id] = encodeSecretForStorage(JSON.stringify(secret));
            } else {
              secrets.delete(id);
              delete state.secure.managedSecretsByRef[id];
            }
            break;
          }
          default: {
            const records = plain[kind];
            if (!records) {
              // 이 빌드가 모르는 종류 — 담지 않는다.
              applied -= 1;
              break;
            }
            if (value === null) {
              if (kind === 'groups') {
                deletedGroupIds.push(id);
              }
              records.delete(id);
            } else {
              records.set(id, value as { id: string; updatedAt: string });
            }
          }
        }
        // 이 빌드가 모르는 종류의 호스트는 담지 않았다 — 지운 것이 아니다.
        const after = value === null ? null : contentOf(kind, id);
        if (isChangedKind(kind) && (after || value === null)) {
          received.push({ kind, id, time: record.updated_at, before, after });
        }
      }
      for (const { kind, record, value } of contested) {
        // 받는 사이 이 기기에서 지웠으면 둔다.
        const before = contentOf(kind, record.id);
        if (before && isChangedKind(kind)) {
          received.push({ kind, id: record.id, time: record.updated_at, before, after: value as object });
        }
      }
      state.data.groups = [...groups.values()];
      state.data.hosts = [...hosts.values()];
      state.data.changes = [...changes.values()];
      merged = reconcileReceived(state.data, changeDeviceId(state), { records: received, logs });
      // 내 두 기기가 받기 전에 같은 이름의 그룹을 만들면 같은 경로 레코드가 둘이다 — 정해진 규칙(dedupeGroupPaths)으로 하나만
      // 남기고 나머지는 지움으로 올린다. 같은 규칙이라 기기마다 따로 정리해도 같은 것이 남는다.
      const deduped = dedupeGroupPaths(state.data.groups);
      const removed = new Set(deduped.removedGroupIds);
      duplicateGroups = state.data.groups.filter((group) => removed.has(group.id));
      const nextHosts = state.data.hosts;
      state.data.groups = deduped.groups;
      state.data.knownHosts = [...knownHosts.values()];
      state.data.portForwards = [...portForwards.values()];
      state.data.dnsOverrides = [...dnsOverrides.values()];
      state.data.snippets = [...snippets.values()];
      // 이름이 바뀐 그룹을 따라 워크스페이스를 옮기고, 사라진 그룹에 남은 것은 위로 올린다(두 함수의 주석 참고).
      const renamedGroupPaths = collectRenamedGroupPaths(previousGroups, deduped.groups);
      const survivingGroupPaths = new Set(collectGroupPaths(deduped.groups, nextHosts));
      const workspaceTime = nowIso();
      const nextWorkspaces = [...workspaces.values()];
      state.data.savedWorkspaces = liftSavedWorkspacesFromRemovedGroups(
        renamedGroupPaths.length > 0
          ? rebaseSavedWorkspaceGroups(nextWorkspaces, renamedGroupPaths, survivingGroupPaths, workspaceTime)
          : nextWorkspaces,
        previousGroupRecords,
        deduped.groups,
        survivingGroupPaths,
        workspaceTime,
      );
      state.data.tailnets = [...tailnets.values()];
      if (includeAwsProfiles && awsChanged) {
        const { profiles, hadConflicts } = resolveManagedAwsProfileNameConflicts([...awsPayloads.values()]);
        if (hadConflicts) {
          for (const profile of profiles) {
            const current = awsProfiles.get(profile.id);
            if (current && (current.name !== profile.name || current.updatedAt !== profile.updatedAt)) {
              awsProfiles.set(profile.id, { id: profile.id, name: profile.name, kind: profile.kind, updatedAt: profile.updatedAt });
              state.secure.managedAwsProfilesById[profile.id] = encodeSecretForStorage(JSON.stringify(profile));
            }
          }
        }
      }
      state.data.awsProfiles = [...awsProfiles.values()];
      state.data.secretMetadata = [...secrets.values()];
      state.settings.mcpHostRules = [...hostRules.values()];
      // 받은 것이 이겨 되살아난 레코드의 지움은 거둔다 — 남기면 다음 올리기가 방금 받은 것을 지운다.
      if (revived.size > 0) {
        state.data.syncOutbox = state.data.syncOutbox.filter(
          (entry) => !revived.has(`${entry.kind}:${entry.recordId}:${entry.deletedAt}`),
        );
      }
      state.sync.position = { cursor: position.cursor, serverAt: position.serverAt };
    });
    deleteMergedGroups(PERSONAL_VAULT_ID, this.outbox, duplicateGroups);
    if (historySettingsChanged) {
      this.onHistorySettingsChanged?.();
    }
    if (deletedHostIds.length > 0) {
      forgetMcpHostRules(this.stateStorage, this.outbox, 'host', deletedHostIds);
    }
    if (deletedGroupIds.length > 0 || duplicateGroups.length > 0) {
      const duplicateGroupIds = duplicateGroups.map((group) => group.id);
      forgetMcpHostRules(this.stateStorage, this.outbox, 'group', [...deletedGroupIds, ...duplicateGroupIds]);
    }
    if (hostRulesChanged) {
      notifyMcpHostRulesChanged();
    }
    return applied > 0 || merged;
  }

  /** 다른 기기에서 개인 기록·리플레이 동기화 설정을 받아 바꿨을 때 부른다. */
  setHistorySettingsChangedHandler(handler: (() => void) | null): void {
    this.onHistorySettingsChanged = handler;
  }

  /** 동기화 한 판이 끝날 때마다 부른다. */
  setOnSyncIdle(handler: (() => void) | null): void {
    this.onSyncIdle = handler;
  }

  private toSyncRecord(candidate: PushCandidate, vaultKeyBase64: string): SyncRecord {
    return {
      id: candidate.id,
      encrypted_payload: encodeEncryptedPayload(JSON.stringify(candidate.value), vaultKeyBase64),
      updated_at: candidate.updatedAt,
    };
  }

  /**
   * 서버에 올리는 모양 그대로의 로컬 레코드 — 종류·id·시각·값(암호화 전). 올리기·받기·내보내기가 함께 쓴다.
   * AWS 프로필은 서버가 모르면 뺀다.
   */
  private async collectPushCandidates(awsProfilesServerSupport: AwsProfilesServerSupport): Promise<PushCandidate[]> {
    // 구버전 기기도 pull 이후에는 실제 Group ID로 이름을 바꿀 수 있도록,
    // Host만으로 존재하던 경로를 push 전에 영속화한다.
    const data = this.stateStorage.getState().data;
    const materializedGroups = materializeImplicitHostGroups(data.groups, data.hosts);
    if (materializedGroups.length !== data.groups.length) {
      this.stateStorage.updateState((state) => {
        state.data.groups = materializedGroups;
      });
    }
    // 볼트 이력.
    const candidates: PushCandidate[] = this.stateStorage.read((state) => state.data.changes).map(changeLogCandidate);
    const add = (kind: SyncRecordKind, id: string, updatedAt: string, value: unknown) => {
      candidates.push({ kind, id, updatedAt, value });
    };
    for (const record of this.groups.list()) add('groups', record.id, record.updatedAt, record);
    for (const record of this.hosts.list()) add('hosts', record.id, record.updatedAt, record);
    for (const record of this.knownHosts.list()) add('knownHosts', record.id, record.updatedAt, record);
    for (const record of this.portForwards.list()) add('portForwards', record.id, record.updatedAt, record);
    for (const record of this.dnsOverrides.list()) add('dnsOverrides', record.id, record.updatedAt, record);
    for (const record of this.snippets.list()) add('snippets', record.id, record.updatedAt, record);
    // 연 시각은 기기마다 다르다 — 올리지 않는다.
    for (const record of this.savedWorkspaces.list()) {
      add('workspaces', record.id, record.updatedAt, { ...record, lastOpenedAt: null });
    }
    // auth key 를 포함한 페이로드를 올린다. 서버는 암호문만 보므로(E2EE) 키가 실려도 안전하다.
    for (const record of this.tailnets.listPayloads()) add('tailnets', record.id, record.updatedAt, record);
    // 사용자가 고른 테마만 올린다.
    const preferences = this.settings.getSyncedTerminalPreferences();
    if (preferences.updatedAt !== GLOBAL_THEME_NEVER_PICKED) {
      add('preferences', preferences.id, preferences.updatedAt, preferences);
    }
    // 개인 기록·리플레이 동기화 설정 — 이 기기가 고르거나 받은 적이 있을 때만 올린다. 고른 적 없는 새 기기가 기본값(꺼짐)을
    // 더 새 시각으로 올려 계정 설정을 덮어쓰지 않게.
    const historySettings = this.stateStorage.getState().settings.personalHistory;
    if (historySettings) {
      add('historySettings', historySettings.id, historySettings.updatedAt, historySettings);
    }
    // MCP 호스트 권한 — 직접 정한 규칙만 있다.
    for (const rule of this.stateStorage.getState().settings.mcpHostRules) {
      add('mcpHostRules', rule.id, rule.updatedAt, rule);
    }
    if (this.shouldSyncAwsProfiles(awsProfilesServerSupport)) {
      for (const record of this.awsProfiles.listPayloads()) add('awsProfiles', record.id, record.updatedAt, record);
    }
    for (const entry of this.secretMetadata.list()) {
      const secret = await loadManagedSecret(this.secretStore, entry.secretRef);
      if (!secret) {
        continue;
      }
      add('secrets', entry.secretRef, secret.updatedAt, secret);
    }
    return candidates;
  }

  /**
   * 이 계정의 데이터를 다루는 데 필요한 클라이언트 수준.
   *
   * 페이로드를 다시 복호화해 보는 대신 로컬 저장소를 본다 — 같은 값이고 훨씬 싸다. 다른 기기만
   * RDP 호스트를 가진 경우는 그 기기가 이미 올려 뒀다(서버는 max 로만 반영한다).
   */
  private resolveSyncDataFloor(): number {
    // "RDP 가 있나" 가 아니라 "옛 버전이 모르는 종류가 있나" 로 본다 — 지난 빌드가 알던 목록만 고정해 두고 그 밖은 전부
    // 하한을 올린다. 새 종류를 만들 때마다 이 함수를 고칠 필요가 없다.
    return this.hosts
      .list()
      .some((record) => !LEGACY_TOLERATED_HOST_KINDS.has(record.kind))
      ? SYNC_DATA_FLOOR_LEGACY_INTOLERANT_KINDS
      : 0;
  }

  private loadPersistedState(): SyncStatus {
    const syncState = this.stateStorage.getState().sync;
    return {
      status: 'idle',
      lastSuccessfulSyncAt: syncState.lastSuccessfulSyncAt,
      pendingPush: syncState.pendingPush,
      errorMessage: syncState.errorMessage,
      awsProfilesServerSupport: syncState.awsProfilesServerSupport ?? 'unknown'
    };
  }

  private patchState(patch: Partial<SyncStatus>): void {
    this.state = {
      ...this.state,
      ...patch
    };
    this.stateStorage.updateSyncState({
      lastSuccessfulSyncAt: this.state.lastSuccessfulSyncAt ?? null,
      pendingPush: this.state.pendingPush,
      errorMessage: this.state.errorMessage ?? null,
      awsProfilesServerSupport: this.state.awsProfilesServerSupport ?? 'unknown'
    });
  }

  private shouldSyncAwsProfiles(awsProfilesServerSupport: AwsProfilesServerSupport): boolean {
    return awsProfilesServerSupport !== 'unsupported';
  }

  private listSyncableDeletions(awsProfilesServerSupport: AwsProfilesServerSupport): SyncDeletionRecord[] {
    const shouldSyncAwsProfiles = this.shouldSyncAwsProfiles(awsProfilesServerSupport);
    return this.outbox
      .list()
      .filter((record) => shouldSyncAwsProfiles || record.kind !== 'awsProfiles');
  }
}

type SyncRecordKind = SyncKind;
