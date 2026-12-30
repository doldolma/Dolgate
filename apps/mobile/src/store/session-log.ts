import type {
  ActivityLogRecord,
  HostRecord,
  MobileRemoteDesktopSessionRecord,
  MobileSessionRecord,
  MobileSftpSessionRecord,
  MobileSftpTransferRecord,
  SessionConnectionKind,
  SessionLifecycleLogMetadata,
  SftpLifecycleLogMetadata,
} from '@dolssh/shared-core';
import { t } from '../i18n';
import { createRandomUuid } from '../lib/mobile';
import { findHost, teamIdOfHost } from './vault-lookup';

/*
 * 폰에서 팀 호스트에 붙은 접속(터미널·SFTP·원격 데스크톱·AWS SSM)의 시작과 끝을 그 팀의 로그에 남긴다. 줄을 만들기만 한다 — 올리는 것은
 * 코어의 로그(VaultLogs)다.
 *
 * - 스토어의 세션 목록을 지켜본다. 붙지 못한 시도는 남기지 않는다. 다시 붙으면(앱 전환 뒤 자동 재연결 포함) 새 줄이다 — 실제로 연결이 둘이다.
 * - 줄 모양은 데스크톱의 활동 기록과 같고 데스크톱의 번역 키를 싣는다 — 데스크톱이 자기 언어로 그린다. 폰은 녹화하지 않으므로 녹화가 없다.
 * - 시작만 남긴 줄은 '열린 줄'로 앱 저장소에도 둔다. 앱이 꺼져 끝을 못 남겼으면 다음에 켤 때 '앱이 꺼져 끊겼습니다'로 닫는다.
 */

/** SFTP 줄이 기억하는 들른 경로 수 — 들른 곳 수(visitedPathCount)는 여기까지 센다. */
const MAX_VISITED_PATHS = 500;
const OPEN_LINES_KEY = 'dolgate-mobile-team-history-open';
const FILE_VERSION = 1;

/** 지켜보는 스토어 칸. */
export interface SessionLogSource {
  sessions: MobileSessionRecord[];
  sftpSessions: MobileSftpSessionRecord[];
  remoteDesktopSessions: MobileRemoteDesktopSessionRecord[];
  sftpTransfers: MobileSftpTransferRecord[];
}

/** SFTP 줄에 더하는 숫자(데스크톱 SftpLifecycleLogMetadata 의 칸). */
export type SftpCounts = Partial<
  Record<
    | 'uploadedCount'
    | 'downloadedCount'
    | 'remoteCopyCount'
    | 'uploadedBytes'
    | 'downloadedBytes'
    | 'remoteCopyBytes'
    | 'mkdirCount'
    | 'renameCount'
    | 'chmodCount'
    | 'deleteCount'
    | 'errorCount',
    number
  >
>;

/** 앱 저장소(AsyncStorage)에서 쓰는 몫. */
export interface OpenLineStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface SessionLogDeps {
  /** 스토어를 지켜본다. 돌려준 함수로 그만 본다. */
  subscribe(listener: (state: SessionLogSource, previous: SessionLogSource) => void): () => void;
  /** 그 팀의 로그에 남긴다. */
  note(record: ActivityLogRecord, teamId: string): void;
  storage: OpenLineStorage;
}

export interface SessionLog {
  /** 지켜보기 시작한다(앱을 켤 때 한 번). 앞선 실행이 끝을 못 남긴 줄은 '앱이 꺼져 끊겼습니다'로 닫는다. */
  start(): void;
  /** 팀 호스트 SFTP 줄의 숫자를 더한다(폴더 만들기·이름 바꾸기·권한·지우기·실패). 그 SFTP 의 줄이 없으면 그냥 둔다. */
  countSftp(sftpSessionId: string, counts: SftpCounts): void;
  /** 열린 줄을 모두 지금 닫는다 — 로그아웃하면 연결이 끊긴다. */
  closeAll(): void;
  /** 열린 줄을 닫지 않고 버린다 — 그 팀에서 빠졌거나(teamId), 다른 계정이 된다. 지켜보기는 그대로다. */
  forget(teamId?: string): Promise<void>;
  /** 시험용 — 지켜보기를 그만두고 담아 둔 것을 내려놓는다(저장한 것은 그대로). */
  resetRuntime(): void;
}

type WatchedSource = 'terminal' | 'remoteDesktop' | 'sftp';

/** 지켜보는 세션 레코드(터미널·원격 데스크톱·SFTP 가 같이 가진 칸). */
interface WatchedRecord {
  id: string;
  hostId: string;
  title: string;
  status: string;
  lastConnectedAt?: string | null;
  errorMessage?: string | null;
}

/** 시작만 보낸 줄. 끝을 보낼 때까지 남는다(앱 저장소에도). */
interface OpenLine {
  teamId: string;
  source: WatchedSource;
  /** 지켜보는 세션 레코드의 id. */
  sourceId: string;
  /** 시작 줄. SFTP 는 숫자가 여기에 쌓인다. */
  record: ActivityLogRecord;
  /** SFTP 가 들른 경로 — 들른 곳 수를 셀 때 겹친 것을 뺀다. */
  visitedPaths?: string[];
}

function lineKey(source: WatchedSource, sourceId: string): string {
  return `${source}:${sourceId}`;
}

/** 데스크톱 기록이 쓰는 연결 종류 이름(core-manager getConnectionKindLabel). */
function connectionKindLabel(kind: SessionConnectionKind): string {
  switch (kind) {
    case 'aws-ssm':
      return 'AWS SSM';
    case 'rdp':
      return 'RDP';
    case 'vnc':
      return 'VNC';
    case 'mosh':
      return 'Mosh';
    default:
      return 'SSH';
  }
}

/** 원격 데스크톱 줄의 '어디에 붙었나' — 데스크톱과 같은 모양(주소 · 포트). */
function remoteDesktopDetails(host: HostRecord | null): string | null {
  if (!host || !('hostname' in host) || !host.hostname) {
    return null;
  }
  return 'port' in host && host.port
    ? `${host.hostname} · ${host.port}`
    : host.hostname;
}

function durationBetween(
  startedAt: string,
  endedAt: string | null,
): number | null {
  if (!endedAt) {
    return null;
  }
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  return Number.isFinite(start) && Number.isFinite(end)
    ? Math.max(0, end - start)
    : null;
}

function transferCounts(transfer: MobileSftpTransferRecord): SftpCounts {
  const bytes = Math.max(0, transfer.bytesTransferred || 0);
  switch (transfer.direction) {
    case 'download':
      return { downloadedCount: 1, downloadedBytes: bytes };
    case 'upload':
      return { uploadedCount: 1, uploadedBytes: bytes };
    default:
      return { remoteCopyCount: 1, remoteCopyBytes: bytes };
  }
}

function parseOpenLines(raw: string | null): OpenLine[] {
  try {
    const parsed = raw
      ? (JSON.parse(raw) as { version?: unknown; lines?: unknown })
      : null;
    return parsed?.version === FILE_VERSION && Array.isArray(parsed.lines)
      ? (parsed.lines as OpenLine[])
      : [];
  } catch {
    return [];
  }
}

export function createSessionLog(deps: SessionLogDeps): SessionLog {
  let unsubscribe: (() => void) | null = null;
  const openLines = new Map<string, OpenLine>();
  /** 저장은 줄을 세운다 — 늦게 끝난 옛 쓰기가 새 것을 덮지 않게. */
  let writes: Promise<void> = Promise.resolve();

  const nowIso = () => new Date().toISOString();

  const saveOpenLines = () => {
    writes = writes
      .then(() =>
        openLines.size > 0
          ? deps.storage.setItem(OPEN_LINES_KEY, JSON.stringify({ version: FILE_VERSION, lines: [...openLines.values()] }))
          : deps.storage.removeItem(OPEN_LINES_KEY),
      )
      // 저장이 막혀도 접속은 이어간다.
      .catch(error => console.warn('[session-log] could not save the open connections', error));
  };

  /** 줄을 닫는 끝 줄. 끝 시각을 모르면(앱이 꺼져 끊김) 비운다 — 모르는 시각을 지어내지 않는다(데스크톱과 같다). */
  const endRecord = (
    line: OpenLine,
    status: 'closed' | 'error',
    reason: string | null,
    endedAt: string | null,
  ): ActivityLogRecord => {
    const metadata = line.record.metadata ?? {};
    const durationMs = durationBetween(line.record.createdAt, endedAt);
    const updatedAt = endedAt ?? nowIso();
    if (line.record.kind === 'sftp-lifecycle') {
      return {
        ...line.record,
        level:
          status === 'error' || Number(metadata.errorCount) > 0
            ? 'error'
            : 'info',
        metadata: {
          ...metadata,
          status,
          endedAt,
          durationMs,
          endReason: reason,
        } satisfies Partial<SftpLifecycleLogMetadata>,
        updatedAt,
      };
    }
    return {
      ...line.record,
      level: status === 'error' ? 'error' : 'info',
      metadata: {
        ...metadata,
        status,
        disconnectedAt: endedAt,
        durationMs,
        disconnectReason: reason,
      } satisfies Partial<SessionLifecycleLogMetadata>,
      updatedAt,
    };
  };

  const endLine = (
    line: OpenLine,
    status: 'closed' | 'error',
    reason: string | null,
    endedAt: string | null,
  ) => {
    openLines.delete(lineKey(line.source, line.sourceId));
    deps.note(endRecord(line, status, reason, endedAt), line.teamId);
  };

  const startLine = (
    teamId: string,
    source: WatchedSource,
    record: WatchedRecord,
  ) => {
    const host = findHost(record.hostId);
    const connectedAt = record.lastConnectedAt ?? nowIso();
    const hostLabel = host?.label ?? record.title;
    let line: OpenLine;
    if (source === 'sftp') {
      const path = (record as MobileSftpSessionRecord).currentPath || null;
      const visitedPaths = path ? [path] : [];
      const metadata: SftpLifecycleLogMetadata = {
        endpointId: record.id,
        hostId: record.hostId,
        hostLabel,
        title: record.title,
        startedAt: connectedAt,
        connectedAt,
        endedAt: null,
        durationMs: null,
        status: 'connected',
        endReason: null,
        uploadedCount: 0,
        downloadedCount: 0,
        remoteCopyCount: 0,
        uploadedBytes: 0,
        downloadedBytes: 0,
        remoteCopyBytes: 0,
        mkdirCount: 0,
        renameCount: 0,
        chmodCount: 0,
        chownCount: 0,
        deleteCount: 0,
        errorCount: 0,
        visitedPathCount: visitedPaths.length,
        lastPath: path,
      };
      line = {
        teamId,
        source,
        sourceId: record.id,
        visitedPaths,
        record: {
          id: `sftp:${createRandomUuid()}`,
          level: 'info',
          category: 'session',
          kind: 'sftp-lifecycle',
          message: t('teamHistory.sftpSession'),
          messageKey: 'core.sftpSession',
          messageParams: null,
          metadata: metadata as unknown as Record<string, unknown>,
          createdAt: connectedAt,
          updatedAt: connectedAt,
        },
      };
    } else {
      const connectionKind: SessionConnectionKind =
        source === 'remoteDesktop'
          ? (record as MobileRemoteDesktopSessionRecord).protocol
          : ((record as MobileSessionRecord).connectionKind ?? 'ssh');
      const kind = connectionKindLabel(connectionKind);
      const metadata: SessionLifecycleLogMetadata = {
        sessionId: record.id,
        hostId: record.hostId,
        hostLabel,
        title: record.title,
        connectionDetails:
          source === 'remoteDesktop'
            ? remoteDesktopDetails(host)
            : ((record as MobileSessionRecord).connectionDetails ?? null),
        connectionKind,
        connectedAt,
        disconnectedAt: null,
        durationMs: null,
        status: 'connected',
        disconnectReason: null,
        recordingId: null,
        hasReplay: false,
      };
      line = {
        teamId,
        source,
        sourceId: record.id,
        record: {
          id: `session:${createRandomUuid()}`,
          level: 'info',
          category: 'session',
          kind: 'session-lifecycle',
          message: t('teamHistory.sessionLog', { kind }),
          messageKey: 'core.sessionLog',
          messageParams: { kind },
          metadata: metadata as unknown as Record<string, unknown>,
          createdAt: connectedAt,
          updatedAt: connectedAt,
        },
      };
    }
    openLines.set(lineKey(source, record.id), line);
    deps.note(line.record, teamId);
  };

  const addCounts = (line: OpenLine, counts: SftpCounts) => {
    const metadata: Record<string, unknown> = { ...line.record.metadata };
    for (const [key, value] of Object.entries(counts)) {
      metadata[key] = (Number(metadata[key]) || 0) + (value ?? 0);
    }
    line.record = { ...line.record, metadata };
  };

  /**
   * 한 종류의 세션 목록을 본다. 붙어 있는 동안(끊는 중 포함) 줄이 열려 있고, 그 밖의 상태가 되거나 목록에서 빠지면
   * 닫는다. 붙은 것이 팀 호스트면 새 줄을 연다. 열린 줄이 바뀌었으면 true.
   */
  const watch = (
    source: WatchedSource,
    records: readonly WatchedRecord[],
  ): boolean => {
    let changed = false;
    const present = new Set<string>();
    const now = nowIso();
    for (const record of records) {
      present.add(record.id);
      const line = openLines.get(lineKey(source, record.id));
      if (line) {
        if (
          record.status === 'connected' ||
          record.status === 'disconnecting'
        ) {
          if (source === 'sftp') {
            changed =
              visit(line, (record as MobileSftpSessionRecord).currentPath) ||
              changed;
          }
          continue;
        }
        endLine(
          line,
          record.status === 'error' ? 'error' : 'closed',
          record.status === 'error' ? (record.errorMessage ?? null) : null,
          now,
        );
        changed = true;
        continue;
      }
      if (record.status !== 'connected') {
        continue;
      }
      const teamId = teamIdOfHost(record.hostId);
      if (teamId) {
        startLine(teamId, source, record);
        changed = true;
      }
    }
    for (const line of [...openLines.values()]) {
      if (line.source === source && !present.has(line.sourceId)) {
        endLine(line, 'closed', null, now);
        changed = true;
      }
    }
    return changed;
  };

  /** SFTP 가 다른 경로를 열었다 — 들른 곳 수와 마지막 경로를 고친다. */
  const visit = (line: OpenLine, path: string): boolean => {
    if (!path || line.record.metadata?.lastPath === path) {
      return false;
    }
    const visitedPaths = line.visitedPaths ?? [];
    if (
      !visitedPaths.includes(path) &&
      visitedPaths.length < MAX_VISITED_PATHS
    ) {
      visitedPaths.push(path);
    }
    line.visitedPaths = visitedPaths;
    line.record = {
      ...line.record,
      metadata: {
        ...line.record.metadata,
        lastPath: path,
        visitedPathCount: visitedPaths.length,
      },
    };
    return true;
  };

  /** 끝난 전송(받기·올리기·복사)을 그 SFTP 줄에 센다. 실패는 실패 수로. */
  const countTransfers = (
    transfers: readonly MobileSftpTransferRecord[],
    previous: readonly MobileSftpTransferRecord[],
  ): boolean => {
    const before = new Map(
      previous.map(transfer => [transfer.id, transfer.status]),
    );
    let changed = false;
    for (const transfer of transfers) {
      if (
        (transfer.status !== 'completed' && transfer.status !== 'error') ||
        before.get(transfer.id) === transfer.status
      ) {
        continue;
      }
      const line = openLines.get(lineKey('sftp', transfer.sftpSessionId));
      if (line) {
        addCounts(
          line,
          transfer.status === 'error'
            ? { errorCount: 1 }
            : transferCounts(transfer),
        );
        changed = true;
      }
    }
    return changed;
  };

  const observe = (state: SessionLogSource, previous: SessionLogSource) => {
    const changes = [
      // 전송을 먼저 센다 — 같은 때 SFTP 가 닫혀도 그 숫자가 끝 줄에 들어간다.
      state.sftpTransfers !== previous.sftpTransfers && countTransfers(state.sftpTransfers, previous.sftpTransfers),
      state.sessions !== previous.sessions && watch('terminal', state.sessions),
      state.remoteDesktopSessions !== previous.remoteDesktopSessions && watch('remoteDesktop', state.remoteDesktopSessions),
      state.sftpSessions !== previous.sftpSessions && watch('sftp', state.sftpSessions),
    ];
    if (changes.includes(true)) {
      saveOpenLines();
    }
  };

  /** 앞선 실행이 끝을 못 남긴 줄(강제 종료·멈춤·전원)을 닫는다. */
  const closeInterrupted = async () => {
    const reason = t('teamHistory.interruptedByAppExit');
    for (const line of parseOpenLines(await deps.storage.getItem(OPEN_LINES_KEY))) {
      if (line.teamId && line.record) {
        deps.note(endRecord(line, 'closed', reason, null), line.teamId);
      }
    }
  };

  /** 하이드레이트 뒤에 부른다 — 저장해 둔 세션은 그때 이미 '끊김'으로 내려와 있어 시작 줄을 만들지 않는다. */
  function start(): void {
    if (unsubscribe) {
      return;
    }
    unsubscribe = deps.subscribe((state, previous) => {
      try {
        observe(state, previous);
      } catch (error) {
        // 기록이 접속을 막지 않는다 — 지켜보기는 스토어 쓰기 안에서 돈다.
        console.warn('[session-log] could not record a connection', error);
      }
    });
    // 앞선 실행이 남긴 것을 읽기 전에는 쓰지 않는다 — 먼저 쓰면 그것을 덮는다.
    writes = closeInterrupted().catch(error => console.warn('[session-log] could not read the open connections', error));
    saveOpenLines();
  }

  function countSftp(sftpSessionId: string, counts: SftpCounts): void {
    const line = openLines.get(lineKey('sftp', sftpSessionId));
    if (line) {
      addCounts(line, counts);
      saveOpenLines();
    }
  }

  function closeAll(): void {
    const endedAt = nowIso();
    [...openLines.values()].forEach(line => endLine(line, 'closed', null, endedAt));
    saveOpenLines();
  }

  async function forget(teamId?: string): Promise<void> {
    for (const [key, line] of openLines) {
      if (teamId === undefined || line.teamId === teamId) {
        openLines.delete(key);
      }
    }
    saveOpenLines();
    await writes;
  }

  function resetRuntime(): void {
    unsubscribe?.();
    unsubscribe = null;
    openLines.clear();
  }

  return { start, countSftp, closeAll, forget, resetRuntime };
}
