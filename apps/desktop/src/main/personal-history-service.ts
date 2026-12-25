import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  base64ToBytes,
  boundTeamEventBody,
  createServerInfoReader,
  createTeamEventOutbox,
  openTeamEventBody,
  PERSONAL_HISTORY_OWNER,
  PERSONAL_HISTORY_SETTINGS_ID,
  sealTeamEventBody,
  TEAM_HISTORY_FORMAT_VERSION,
  type ActivityLogRecord,
  type PersonalHistoryDevice,
  type PersonalHistorySettingsRecord,
  type ServerInfoReader,
  type ServerInfoResponse,
  type TeamActivityBody,
  type TeamEventOutbox,
  type TeamEventOutboxEntry,
  type TeamEventSendOutcome,
} from "@shared";
import type { PersonalHistoryDeviceView, PersonalHistoryState } from "../shared/ipc";
import { isTeamApiError, type RawTeamEvent, type TeamApi, type TeamRequestLease } from "./team-api";
import {
  CANONICAL_UUID,
  deriveTeamEventId,
  type TeamAccess,
  type TeamHistoryLimits,
  type TeamLogResolver,
} from "./team-history-service";
import { captureTeamContext, type TeamSyncAuth } from "./team-sync-service";
import { localDeviceName } from "./local-device-name";
import type { TeamReplayFinishedRecording, TeamReplayUploads } from "./team-replay-uploads";

/*
 * 개인 기록·리플레이 동기화 — 내 기기들의 개인 기록과 리플레이를 서로 보인다. 계정 단위로 켜고(기본 꺼짐), 기기마다 끈다.
 *
 * - 올리기: 로컬 기록 저장소에 쓰인 줄 가운데 팀 볼트에 걸리지 않은 것을 개인 대기열에 넣어 /me/history 에 올린다. 팀 기록과
 *   같은 대기열·같은 줄 ID 규칙이라, 다시 보내도(백필과 실시간이 겹쳐도) 서버에는 한 번만 쌓인다. 본문은 개인 볼트 DEK 로
 *   잠근다 — 서버는 내용을 못 본다.
 * - 백필: 켜질 때(이 기기가 제외에서 풀릴 때) 이 기기의 로컬 기록을 오래된 것부터 조금씩 넣는다. 진행은 볼트 세대·기기마다
 *   이 계정의 기록 자리에 남긴다. 예전 녹화도 한도 안에서 최신 것들을 골라 하나씩, 실시간 녹화 뒤에 올린다.
 * - 받기: 다른 기기의 줄을 seq 로 이어 받아 평문 캐시에 둔다(로컬 기록도 평문이다). 이 기기가 올린 줄은 넣지 않는다. 볼트
 *   세대가 바뀌면 비운다.
 * - 합치기: 화면의 기록 목록은 로컬 기록 ∪ 캐시(같은 기록이면 로컬 것). 로컬 터미널 줄에는 그 컴퓨터의 호스트명을 붙인다.
 */

export const PERSONAL_HISTORY_DIRNAME = "personal-history";
/** 로컬 터미널 세션의 호스트 ID(ipc/ssh.ts connectLocal). 기기마다 같은 값이라 호스트명으로 가른다. */
export const LOCAL_TERMINAL_HOST_ID = "local-terminal";

const OUTBOX_FILE = "events-outbox.json";
const REMOTE_FILE = "remote-events.json";
const BACKFILL_FILE = "backfill.json";
const FILE_VERSION = 1;

/** 이 쓰임의 기록은 올리지 않는다 — 팀에 관한 줄이다(팀 기록에만 간다). */
const TEAM_MESSAGE_PREFIXES = ["teams.", "teamReplay."];
// mcp-operation: MCP 작업 한 줄(받을 때 running, 끝나면 closed·error) — 끝 줄도 따로 올라가야 결과가 보인다.
const LIFECYCLE_KINDS = new Set(["session-lifecycle", "sftp-lifecycle", "port-forward-lifecycle", "container-lifecycle", "mcp-operation"]);
const START_STATUSES = new Set(["connected", "running"]);
const END_STATUSES = new Set(["closed", "error", "unsupported"]);

/** 대기열 상한. 백필은 조금씩 넣으므로(BACKFILL_CHUNK) 평소에는 한참 아래다. */
const MAX_QUEUED = 20_000;
/** 받아 둔 다른 기기 줄의 상한(최근 것부터). 로컬 기록 상한과 같다. */
const REMOTE_LINE_LIMIT = 10_000;
/** 서버의 한 번 읽기 상한(GET /me/history/events). */
const EVENT_PAGE = 200;
/** 처음 받을 때 최근 쪽에서 거슬러 읽는 쪽 수의 상한. */
const INITIAL_PAGES = Math.ceil(REMOTE_LINE_LIMIT / EVENT_PAGE) + 10;
/** 한 번 받기에서 이어 읽는 쪽 수의 상한(나머지는 다음 받기에). */
const FORWARD_PAGES = 50;
/** 켜져 있는 동안 다른 기기 줄을 받는 간격. 감시(/sync/watch)에는 걸지 않는다(팀 기록과 같다). */
export const PERSONAL_HISTORY_PULL_INTERVAL_MS = 60_000;
/** 화면이 기록 목록을 읽을 때 받기를 거는 최소 간격. */
const LIST_PULL_THROTTLE_MS = 15_000;
/** 백필이 한 번에 넣는 줄 수, 그리고 대기열이 이만큼 아래로 내려가야 다음 묶음을 넣는다. */
const BACKFILL_CHUNK = 500;
const BACKFILL_LOW_WATER = 1_000;
/** 녹화 상태를 한 번에 묻는 수(서버 상한과 같다). */
const REPLAY_STATUS_CHUNK = 200;
/**
 * 아직 없거나 녹화 중인 녹화의 상태를 다시 묻는 간격 — 최근 줄(RECENT_LINE_MS 안에 바뀐 줄)은 짧게, 오래된 줄은 길게. 녹화
 * 올리기는 접속의 끝 줄보다 늦게 끝날 수 있어서, 끝 줄을 받은 받기에서 "없음"을 본 녹화도 곧 올라온다.
 */
const REPLAY_STATUS_RECENT_RECHECK_MS = 30_000;
const REPLAY_STATUS_RECHECK_MS = 30 * 60_000;
const RECENT_LINE_MS = 60 * 60_000;
/** 한 번 받기에서 묻는 녹화 수의 상한(최근 줄부터). */
const REPLAY_STATUS_PER_PULL = 400;
const FINAL_REPLAY_STATES = new Set(["ended", "cut", "truncated", "deleted"]);
/** 서버 정보를 읽는 길이 따로 없을 때(시험) 한 번 읽기의 상한. */
const SERVER_INFO_TIMEOUT_MS = 20_000;

export type PersonalHistoryLimits = NonNullable<ServerInfoResponse["capabilities"]["history"]>;

/** 이 기기의 기본 정보 — 설치마다 정해지는 ID, 호스트명, 플랫폼. */
export function describeThisDevice(id: string): PersonalHistoryDevice {
  return { id, name: localDeviceName(), platform: process.platform };
}

/** 이 기기의 끝난 녹화 하나(예전 녹화 올리기 후보). */
export interface PersonalReplayCandidate extends Omit<TeamReplayFinishedRecording, "teamId" | "backfill"> {
  hostId: string | null;
  /** 녹화 파일 크기(바이트). */
  sizeBytes: number;
  /** 팀 호스트 녹화면 그 팀(메타에 남은 것). */
  teamId: string | null;
}

/** 녹화 쪽 — 이 기기의 끝난 녹화 목록과 올리기. 없으면(시험) 녹화는 다루지 않는다. */
export interface PersonalReplayPort {
  /** 이 기기의 끝난 녹화, 최신부터. */
  listFinishedRecordings(): PersonalReplayCandidate[];
  uploads: Pick<TeamReplayUploads, "enqueueFinished" | "hasPendingBackfill" | "forgetTeam" | "kick">;
}

export interface PersonalHistoryServiceOptions {
  api: Pick<TeamApi, "getServerInfo" | "appendTeamEvents" | "listTeamEvents" | "listTeamReplays">;
  auth: Pick<TeamSyncAuth, "getState" | "getVaultStatus" | "captureSyncContext" | "isSyncContextCurrent">;
  /** 서버 정보(/api/info) 읽기 — 앱에서는 다른 서비스와 하나를 함께 쓴다. 없으면 api.getServerInfo 로 읽는다(시험). */
  serverInfo?: ServerInfoReader;
  /** 계정 설정(개인 볼트로 동기화되는 레코드). 고른 적이 없으면 null. */
  getSettings(): PersonalHistorySettingsRecord | null;
  /** 계정 설정을 쓰고 개인 동기화에 올린다. */
  saveSettings(next: PersonalHistorySettingsRecord): void;
  device: PersonalHistoryDevice;
  /** 이 기기의 로컬 기록(최신부터). 백필이 읽는다. */
  listLocalLogs(): ActivityLogRecord[];
  replays?: PersonalReplayPort;
  /** 다른 기기 줄이나 기능 상태가 바뀌었다 — 화면이 기록 목록과 설정을 다시 읽게 한다. */
  onChanged(): void;
  /** 시험용. */
  setTimer?: (callback: () => void, delayMs: number) => { cancel(): void };
  now?: () => Date;
}

interface RemoteLine {
  seq: number;
  record: ActivityLogRecord;
  deviceId: string | null;
}

interface RemoteDevice {
  name: string;
  platform: string | null;
  lastSeenAt: string;
}

interface ReplayStatus {
  state: string;
  segmentCount: number;
  checkedAt: number;
}

interface RemoteFile {
  version: number;
  epoch: number | null;
  /** 받은 가장 큰 seq. 0 이면 아직 받은 적 없음. */
  cursor: number;
  /** 기록을 지운 때 — 그 전에 만든 다른 기기 줄은 받지 않는다. */
  clearedAt: string | null;
  lines: RemoteLine[];
  devices: Record<string, RemoteDevice>;
  replays: Record<string, ReplayStatus>;
}

interface LogBackfill {
  epoch: number;
  deviceId: string;
  /** 넣은 마지막 줄(createdAt\0id). 없으면 처음부터. */
  cursor: string | null;
  done: boolean;
}

interface ReplayBackfill {
  epoch: number;
  deviceId: string;
  done: boolean;
}

interface BackfillFile {
  version: number;
  logs: LogBackfill | null;
  replays: ReplayBackfill | null;
}

function emptyRemote(epoch: number | null = null): RemoteFile {
  return { version: FILE_VERSION, epoch, cursor: 0, clearedAt: null, lines: [], devices: {}, replays: {} };
}

/** 수명 줄이면 시작·끝·버림, 아니면 null(한 줄 그대로). 팀 기록과 같은 규칙이다. */
function lifecyclePhase(record: ActivityLogRecord): "start" | "end" | "ignore" | null {
  if (!record.kind || !LIFECYCLE_KINDS.has(record.kind)) {
    return null;
  }
  const status = (record.metadata as { status?: unknown } | null)?.status;
  if (typeof status === "string" && START_STATUSES.has(status)) {
    return "start";
  }
  if (typeof status === "string" && END_STATUSES.has(status)) {
    return "end";
  }
  return "ignore";
}

function isTeamMessage(record: ActivityLogRecord): boolean {
  const key = record.messageKey;
  return Boolean(key && TEAM_MESSAGE_PREFIXES.some((prefix) => key.startsWith(prefix)));
}

function recordingIdOf(record: ActivityLogRecord): string | null {
  const recordingId = (record.metadata as { recordingId?: unknown } | null)?.recordingId;
  return typeof recordingId === "string" && recordingId ? recordingId : null;
}

function isLocalTerminal(record: ActivityLogRecord): boolean {
  return (record.metadata as { hostId?: unknown } | null)?.hostId === LOCAL_TERMINAL_HOST_ID;
}

/** 로컬 터미널 줄에 그 컴퓨터의 호스트명을 채운다(없을 때만 — 새 줄에는 접속할 때 실린다). */
export function withLocalHostname(record: ActivityLogRecord, deviceName: string): ActivityLogRecord {
  if (!isLocalTerminal(record)) {
    return record;
  }
  const metadata = record.metadata as Record<string, unknown>;
  if (typeof metadata.localHostname === "string" && metadata.localHostname.trim()) {
    return record;
  }
  return { ...record, metadata: { ...metadata, localHostname: deviceName } };
}

/** 줄 ID — 수명 줄은 그 기록 ID 와 시작·끝에서, 아니면 기록 ID(표준 UUID 가 아니면 뽑는다). 팀 기록과 같다. */
function eventIdOf(record: ActivityLogRecord, phase: "start" | "end" | null): string {
  if (phase) {
    return deriveTeamEventId(`${record.id}|${phase}`);
  }
  return CANONICAL_UUID.test(record.id) ? record.id : deriveTeamEventId(record.id);
}

function backfillKey(record: ActivityLogRecord): string {
  return `${record.createdAt}\0${record.id}`;
}

function defaultTimer(callback: () => void, delayMs: number): { cancel(): void } {
  const handle = setTimeout(callback, delayMs);
  handle.unref?.();
  return { cancel: () => clearTimeout(handle) };
}

export class PersonalHistoryService {
  private directoryPath: string | null = null;
  private readonly events: TeamEventOutbox;
  private readonly serverInfo: ServerInfoReader;
  private readonly setTimer: (callback: () => void, delayMs: number) => { cancel(): void };
  private readonly now: () => Date;
  private resolveTeamId: TeamLogResolver = () => null;
  /** 요청 권한을 끊는 신호 — 계정 자리를 닫으면 바꾼다. */
  private abort = new AbortController();
  /** 최근 줄 ID(같은 줄을 두 번 넣지 않게). */
  private readonly queuedIds = new Set<string>();
  /** 이번 실행에서 넣은 수명 줄 → 가장 나중 줄 ID 와 거기 실은 녹화 ID(팀 기록과 같은 고침 규칙). */
  private readonly lifecycleLines = new Map<string, { eventId: string; recordingId: string | null }>();
  /** 개인 쪽으로 시작한 열린 줄 — 끝 줄도 개인 쪽으로 보낸다(그사이 호스트가 팀으로 옮겨져도). */
  private readonly openLines = new Set<string>();
  private remote: RemoteFile = emptyRemote();
  private remoteLines = new Map<string, RemoteLine>();
  private backfill: BackfillFile = { version: FILE_VERSION, logs: null, replays: null };
  /** 예전 녹화 올리기에서 아직 넣지 않은 것(최신 것들을 골라 오래된 것부터). */
  private replayQueue: Array<Omit<TeamReplayFinishedRecording, "backfill">> = [];
  private replayQueueEpoch: number | null = null;
  private replayBackfillRunning: Promise<void> | null = null;
  private pulling: Promise<void> | null = null;
  private pullTimer: { cancel(): void } | null = null;
  private lastListPullAt = 0;
  private backfillScheduled = false;
  /** 마지막으로 본 기능 상태 — 바뀔 때만 움직인다. */
  private lastMode: { enabled: boolean; uploading: boolean } = { enabled: false, uploading: false };

  constructor(private readonly options: PersonalHistoryServiceOptions) {
    this.setTimer = options.setTimer ?? defaultTimer;
    this.now = options.now ?? (() => new Date());
    this.events = createTeamEventOutbox({
      send: (_owner, batch) => this.sendEvents(batch),
      save: (teams) => this.writeOutbox(teams),
      batchCommits: true,
      limits: { perTeam: MAX_QUEUED },
      setTimer: this.setTimer,
      warn: (message, detail) => console.warn(`[personal-history] ${message}`, detail ?? ""),
    });
    this.serverInfo =
      options.serverInfo ??
      createServerInfoReader({
        fetchInfo: async (serverUrl) => {
          const info = await options.api.getServerInfo({
            serverUrl,
            accessToken: "",
            vaultEpoch: null,
            signal: AbortSignal.timeout(SERVER_INFO_TIMEOUT_MS),
            isActive: () => true,
          });
          return info ? { kind: "info", info } : { kind: "none" };
        },
      });
  }

  get device(): PersonalHistoryDevice {
    return this.options.device;
  }

  /** 기록의 볼트를 찾는 길(팀 볼트 줄은 올리지 않는다). 볼트 카탈로그를 만드는 IPC 쪽이 넣는다. */
  setTeamResolver(resolver: TeamLogResolver): void {
    this.resolveTeamId = resolver;
  }

  // ── 상태 ─────────────────────────────────────────────────────────────────

  private settings(): PersonalHistorySettingsRecord | null {
    return this.options.getSettings();
  }

  /** 계정에서 켜져 있는가(받기·합치기). */
  isEnabled(): boolean {
    return this.settings()?.enabled === true;
  }

  /** 이 기기가 올리는가(켜짐이고 이 기기가 제외되지 않음). */
  isUploading(): boolean {
    const settings = this.settings();
    return Boolean(settings?.enabled && !settings.excludedDeviceIds.includes(this.options.device.id));
  }

  /** 개인 기록 요청 권한과 열쇠(개인 볼트 DEK). 로그인하지 않았거나 볼트가 잠겼으면 null. */
  openAccess(): TeamAccess | null {
    if (!this.directoryPath) {
      return null;
    }
    const context = captureTeamContext(this.options.auth as TeamSyncAuth);
    if (!context) {
      return null;
    }
    const signal = this.abort.signal;
    const auth = this.options.auth;
    return {
      lease: {
        serverUrl: context.serverUrl,
        accessToken: context.accessToken,
        vaultEpoch: context.vaultEpoch,
        signal,
        isActive: () => !signal.aborted && auth.isSyncContextCurrent(context),
      },
      teamKeyBase64: context.vaultKeyBase64,
    };
  }

  /** 녹화 올리기의 권한 — 이 기기가 올리는 동안만 준다. */
  openUploadAccess(): TeamAccess | null {
    return this.isUploading() ? this.openAccess() : null;
  }

  /** 서버의 개인 기록·녹화 한도. 모르는 서버면 null(못 읽으면 던진다 — 보내기가 늦췄다 다시 해 본다). */
  async getLimits(lease: Pick<TeamRequestLease, "serverUrl">): Promise<PersonalHistoryLimits | null> {
    const read = await this.serverInfo.read(lease.serverUrl);
    if (read.kind !== "info") {
      return null;
    }
    const history = read.info.capabilities?.history;
    return history?.enabled ? history : null;
  }

  /** 녹화 올리기가 쓰는 한도(팀 녹화 한도와 같은 모양). */
  async getReplayLimits(lease: Pick<TeamRequestLease, "serverUrl">): Promise<TeamHistoryLimits | null> {
    const limits = await this.getLimits(lease);
    return limits
      ? {
          replayMaxCount: limits.replayMaxCount,
          replayMaxBytes: limits.replayMaxBytes,
          replayMaxBytesPerRecording: limits.replayMaxBytesPerRecording,
          segmentMaxBytes: limits.segmentMaxBytes,
        }
      : null;
  }

  /** 설정 화면이 보이는 상태. */
  async getState(): Promise<PersonalHistoryState> {
    const settings = this.settings();
    let available = false;
    try {
      if (this.options.auth.getState().status === "authenticated") {
        const context = this.options.auth.captureSyncContext();
        available = Boolean(this.directoryPath) && (await this.getLimits(context)) !== null;
      }
    } catch {
      available = false;
    }
    return {
      available,
      enabled: settings?.enabled === true,
      uploading: this.isUploading(),
      currentDeviceId: this.options.device.id,
      devices: this.listDevices(settings),
    };
  }

  private listDevices(settings: PersonalHistorySettingsRecord | null): PersonalHistoryDeviceView[] {
    const excluded = new Set(settings?.excludedDeviceIds ?? []);
    const devices = new Map<string, PersonalHistoryDeviceView>();
    const self = this.options.device;
    devices.set(self.id, {
      id: self.id,
      name: self.name,
      platform: self.platform ?? null,
      lastSeenAt: null,
      current: true,
      excluded: excluded.has(self.id),
    });
    for (const [id, device] of Object.entries(this.remote.devices)) {
      if (id === self.id) continue;
      devices.set(id, {
        id,
        name: device.name,
        platform: device.platform,
        lastSeenAt: device.lastSeenAt,
        current: false,
        excluded: excluded.has(id),
      });
    }
    // 줄을 하나도 받지 못한 기기도 제외 목록에 있으면 보인다 — 다시 켤 수 있게.
    for (const id of excluded) {
      if (!devices.has(id)) {
        devices.set(id, { id, name: null, platform: null, lastSeenAt: null, current: false, excluded: true });
      }
    }
    return [...devices.values()].sort(
      (left, right) =>
        Number(right.current) - Number(left.current) || (right.lastSeenAt ?? "").localeCompare(left.lastSeenAt ?? ""),
    );
  }

  /** 계정에서 켜고 끈다. 모든 기기가 따른다. */
  setEnabled(enabled: boolean): void {
    const current = this.settings();
    this.writeSettings({
      enabled,
      excludedDeviceIds: current?.excludedDeviceIds ?? [],
    });
  }

  /** 그 기기의 올리기를 끄고 켠다(어느 기기에서든). */
  setDeviceExcluded(deviceId: string, excluded: boolean): void {
    const current = this.settings();
    const ids = new Set(current?.excludedDeviceIds ?? []);
    if (excluded) {
      ids.add(deviceId);
    } else {
      ids.delete(deviceId);
    }
    this.writeSettings({ enabled: current?.enabled === true, excludedDeviceIds: [...ids] });
  }

  private writeSettings(next: Pick<PersonalHistorySettingsRecord, "enabled" | "excludedDeviceIds">): void {
    const previous = this.settings();
    // 시각은 앞의 값보다 늘 뒤다 — 다른 기기가 정한 값보다 이 기기 시계가 늦어도 이 고침이 이긴다.
    const previousMs = previous ? Date.parse(previous.updatedAt) : Number.NaN;
    const nowMs = this.now().getTime();
    const updatedAt = new Date(Number.isFinite(previousMs) ? Math.max(nowMs, previousMs + 1) : nowMs).toISOString();
    this.options.saveSettings({
      id: PERSONAL_HISTORY_SETTINGS_ID,
      enabled: next.enabled,
      excludedDeviceIds: next.excludedDeviceIds,
      updatedAt,
    });
    this.onSettingsChanged();
  }

  /** 설정이 바뀌었다(이 기기에서, 또는 다른 기기의 것을 받아서) — 올리기·받기를 켜고 끈다. */
  onSettingsChanged(): void {
    const mode = { enabled: this.isEnabled(), uploading: this.isUploading() };
    const previous = this.lastMode;
    this.lastMode = mode;
    if (!this.directoryPath) {
      return;
    }
    if (previous.uploading && !mode.uploading) {
      // 이 기기는 더 올리지 않는다 — 기다리던 줄·녹화를 버리고, 백필 진행도 잊는다(다시 켜면 처음부터 맞춘다. 서버에 이미
      // 있는 것은 같은 ID 라 다시 쌓이지 않는다).
      this.events.forgetTeam(PERSONAL_HISTORY_OWNER);
      this.events.persist();
      this.queuedIds.clear();
      this.lifecycleLines.clear();
      this.openLines.clear();
      this.replayQueue = [];
      this.options.replays?.uploads.forgetTeam(PERSONAL_HISTORY_OWNER);
      this.backfill = { version: FILE_VERSION, logs: null, replays: null };
      this.writeBackfill();
    }
    if (previous.enabled && !mode.enabled) {
      // 계정에서 껐다 — 받아 둔 다른 기기 줄도 지운다(기기 목록은 남긴다).
      this.stopPullTimer();
      const devices = this.remote.devices;
      this.remote = { ...emptyRemote(), devices };
      this.remoteLines.clear();
      this.writeRemote();
    }
    if (mode.uploading) {
      this.events.kick();
      this.scheduleBackfill();
    }
    if (mode.enabled) {
      this.startPullTimer();
      void this.pull().catch(() => undefined);
    }
    this.options.onChanged();
  }

  // ── 계정 자리 ────────────────────────────────────────────────────────────

  /** 이 계정의 기록 자리를 연다. 남아 있던 대기열·캐시·백필 진행을 읽고 이어 간다. */
  activate(scopeDirectoryPath: string): void {
    const directoryPath = path.join(scopeDirectoryPath, PERSONAL_HISTORY_DIRNAME);
    if (this.directoryPath === directoryPath) {
      return;
    }
    this.deactivate();
    this.directoryPath = directoryPath;
    this.abort = new AbortController();
    this.events.restore(this.readOutbox());
    for (const entries of Object.values(this.events.teams())) {
      for (const entry of entries) {
        this.remember(entry.eventId);
      }
    }
    this.remote = this.readRemote();
    this.remoteLines = new Map(this.remote.lines.map((line) => [line.record.id, line]));
    this.backfill = this.readBackfill();
    this.lastMode = { enabled: false, uploading: false };
    this.onSettingsChanged();
    this.events.schedule();
  }

  deactivate(): void {
    if (this.directoryPath) this.events.persist();
    this.abort.abort();
    this.stopPullTimer();
    this.directoryPath = null;
    this.events.reset();
    this.queuedIds.clear();
    this.lifecycleLines.clear();
    this.openLines.clear();
    this.remote = emptyRemote();
    this.remoteLines.clear();
    this.backfill = { version: FILE_VERSION, logs: null, replays: null };
    this.replayQueue = [];
    this.replayQueueEpoch = null;
    this.lastMode = { enabled: false, uploading: false };
  }

  /** 계정을 지운다 — 이 계정의 개인 기록 폴더(대기열·캐시·백필 진행)를 지우고 닫는다. */
  purgeLocalData(): void {
    const directoryPath = this.directoryPath;
    this.deactivate();
    if (directoryPath) {
      rmSync(directoryPath, { recursive: true, force: true });
    }
  }

  /** 앱을 끌 때 — 남은 줄을 timeoutMs 안에 보내 본다. 못 보낸 것은 다음 실행 때 간다. */
  async flushBeforeQuit(timeoutMs: number): Promise<void> {
    await this.events.flushWithin(timeoutMs);
  }

  /** 볼트가 열렸거나 계정이 바뀌었을 수 있다 — 기다리던 것을 보내 보고 받아 본다. */
  kick(): void {
    if (!this.directoryPath) {
      return;
    }
    if (this.isUploading()) {
      this.events.kick();
      this.options.replays?.uploads.kick();
      this.scheduleBackfill();
    }
    this.noteListed();
  }

  // ── 올리기 ───────────────────────────────────────────────────────────────

  private remember(eventId: string): void {
    this.queuedIds.add(eventId);
    while (this.queuedIds.size > MAX_QUEUED) {
      const oldest = this.queuedIds.values().next().value!;
      this.queuedIds.delete(oldest);
      this.lifecycleLines.delete(oldest);
    }
  }

  /** 줄 하나가 개인 기록에 갈 것이면 단계(수명 줄의 시작·끝, 아니면 null)를, 아니면 undefined 를 준다. */
  private personalPhase(record: ActivityLogRecord): "start" | "end" | null | undefined {
    if (isTeamMessage(record)) {
      return undefined;
    }
    const phase = lifecyclePhase(record);
    if (phase === "ignore") {
      return undefined;
    }
    if (phase === "end" && this.openLines.has(record.id)) {
      return phase;
    }
    return this.resolveTeamId((record.metadata as Record<string, unknown> | null) ?? null) === null ? phase : undefined;
  }

  private bodyOf(record: ActivityLogRecord, phase: "start" | "end" | null): TeamActivityBody {
    return boundTeamEventBody({
      v: TEAM_HISTORY_FORMAT_VERSION,
      ...(phase ? { phase } : {}),
      device: this.options.device,
      record: withLocalHostname(record, this.options.device.name),
    });
  }

  /** 로컬 기록 하나가 쓰였다. 개인 줄이고 이 기기가 올리는 중이면 대기열에 넣는다. */
  mirror(record: ActivityLogRecord): void {
    if (!this.directoryPath || !this.isUploading()) {
      return;
    }
    const phase = this.personalPhase(record);
    if (phase === undefined) {
      return;
    }
    if (phase === "start") this.openLines.add(record.id);
    if (phase === "end") this.openLines.delete(record.id);
    const eventId = eventIdOf(record, phase);
    const body = this.bodyOf(record, phase);
    const createdAt = record.updatedAt ?? record.createdAt;
    const recordingId = recordingIdOf(record);
    if (this.queuedIds.has(eventId)) {
      const line = this.lifecycleLines.get(eventId);
      // 아직 보내지 않았으면 새 내용으로 바꾼다 — 접속 시작 줄에는 곧이어 녹화 ID 가 붙는다.
      if (this.events.replace(PERSONAL_HISTORY_OWNER, line?.eventId ?? eventId, { body, createdAt })) {
        if (line) {
          line.recordingId = recordingId;
        }
        this.events.persist();
        return;
      }
      // 이미 나갔다 — 녹화가 새로 붙었을 때만 같은 기록의 줄을 하나 더 보낸다(읽는 쪽은 나중 줄을 쓴다).
      if (!phase || !recordingId || line?.recordingId === recordingId) {
        return;
      }
      const nextId = deriveTeamEventId(`${record.id}|${phase}|${recordingId}`);
      this.lifecycleLines.set(eventId, { eventId: nextId, recordingId });
      this.remember(nextId);
      this.events.enqueue(PERSONAL_HISTORY_OWNER, { eventId: nextId, createdAt, body });
      this.events.commit();
      return;
    }
    this.remember(eventId);
    if (phase) {
      this.lifecycleLines.set(eventId, { eventId, recordingId });
    }
    this.events.enqueue(PERSONAL_HISTORY_OWNER, { eventId, createdAt, body });
    this.events.commit();
  }

  /** 묶음 하나를 보낸다 — 공용 대기열이 부른다. 끊김·5xx 는 던진다(대기열이 늦췄다 다시 보낸다). */
  private async sendEvents(batch: readonly TeamEventOutboxEntry[]): Promise<TeamEventSendOutcome> {
    if (!this.isUploading()) {
      // 꺼졌거나 이 기기가 빠졌다 — 기다리던 줄을 버린다.
      return "gone";
    }
    const access = this.openAccess();
    if (!access) {
      // 로그인하지 않았거나 볼트가 잠겼다. 열리면 kick 이 깨운다.
      return "not-open";
    }
    if (!(await this.getLimits(access.lease))) {
      // 개인 기록을 모르는 서버 — 쌓아 두지 않는다.
      return "unsupported";
    }
    const key = base64ToBytes(access.teamKeyBase64);
    try {
      await this.options.api.appendTeamEvents(
        access.lease,
        PERSONAL_HISTORY_OWNER,
        batch.map((entry) => ({
          id: entry.eventId,
          createdAt: entry.createdAt,
          payload: sealTeamEventBody(key, PERSONAL_HISTORY_OWNER, entry.eventId, entry.body),
        })),
      );
      this.scheduleBackfill();
      return "sent";
    } catch (error) {
      if (isTeamApiError(error) && error.status === 413) {
        return "too-large";
      }
      if (isTeamApiError(error) && error.status === 400) {
        return "rejected";
      }
      throw error;
    }
  }

  // ── 백필 ─────────────────────────────────────────────────────────────────

  private scheduleBackfill(): void {
    if (this.backfillScheduled || !this.directoryPath || !this.isUploading()) {
      return;
    }
    this.backfillScheduled = true;
    this.setTimer(() => {
      this.backfillScheduled = false;
      this.runLogBackfill();
      void this.runReplayBackfill().catch((error) => {
        console.warn("[personal-history] replay backfill failed — retrying later", error);
      });
    }, 0);
  }

  /**
   * 기록 백필 한 걸음 — 대기열이 넉넉하면 이 기기의 로컬 기록에서 다음 묶음(오래된 것부터)을 넣는다. 다 넣으면 이 볼트 세대·
   * 기기에서는 끝이다. 대기열은 파일이라 넣은 뒤 앱이 꺼져도 간다.
   */
  runLogBackfill(): void {
    if (!this.directoryPath || !this.isUploading()) {
      return;
    }
    const access = this.openAccess();
    const epoch = access?.lease.vaultEpoch;
    if (epoch === null || epoch === undefined) {
      return;
    }
    const deviceId = this.options.device.id;
    let progress = this.backfill.logs;
    if (!progress || progress.epoch !== epoch || progress.deviceId !== deviceId) {
      progress = { epoch, deviceId, cursor: null, done: false };
      this.backfill.logs = progress;
    }
    if (progress.done) {
      return;
    }
    const queued = this.events.teams()[PERSONAL_HISTORY_OWNER]?.length ?? 0;
    if (queued >= BACKFILL_LOW_WATER) {
      return;
    }
    const cursor = progress.cursor;
    const pending = this.options
      .listLocalLogs()
      .filter((record) => cursor === null || backfillKey(record) > cursor)
      .sort((left, right) => (backfillKey(left) < backfillKey(right) ? -1 : 1));
    const chunk = pending.slice(0, BACKFILL_CHUNK);
    // 지금 대기열에 있는 줄만 건너뛴다 — 이미 보낸 줄도 다시 넣는다(재설정으로 서버에서 지워졌을 수 있다. 서버는 같은 ID 를
    // 한 번만 받는다).
    const queuedNow = new Set((this.events.teams()[PERSONAL_HISTORY_OWNER] ?? []).map((entry) => entry.eventId));
    let added = 0;
    for (const record of chunk) {
      const phase = this.personalPhase(record);
      if (phase === undefined) {
        continue;
      }
      // 최종 상태로 한 줄 — 진행 중인 접속은 시작, 끝난 접속은 끝. 실시간 올리기와 같은 ID 라 겹쳐도 한 번만 쌓인다.
      const eventId = eventIdOf(record, phase);
      if (queuedNow.has(eventId)) {
        continue;
      }
      queuedNow.add(eventId);
      if (phase === "start") this.openLines.add(record.id);
      this.remember(eventId);
      this.events.enqueue(PERSONAL_HISTORY_OWNER, {
        eventId,
        createdAt: record.updatedAt ?? record.createdAt,
        body: this.bodyOf(record, phase),
      });
      added += 1;
    }
    if (chunk.length > 0) {
      progress.cursor = backfillKey(chunk[chunk.length - 1]);
    }
    progress.done = pending.length <= chunk.length;
    if (added > 0) {
      this.events.commit();
    } else {
      this.events.persist();
    }
    this.writeBackfill();
    if (!progress.done && added === 0) {
      // 이 묶음에 개인 줄이 없었다 — 보내기를 기다리지 않고 다음 묶음을 본다.
      this.scheduleBackfill();
    }
  }

  /**
   * 예전 녹화 올리기 — 이 기기의 끝난 개인 녹화 가운데 최신 것들을 서버 한도(바이트·개수) 안에서 고르고, 서버에 아직 없거나
   * 덜 간 것만 오래된 것부터 하나씩 녹화 올리기에 넘긴다. 녹화 올리기는 그것을 실시간 녹화 뒤에 조금씩 보낸다.
   */
  async runReplayBackfill(): Promise<void> {
    if (this.replayBackfillRunning) {
      return this.replayBackfillRunning;
    }
    this.replayBackfillRunning = this.replayBackfillStep().finally(() => {
      this.replayBackfillRunning = null;
    });
    return this.replayBackfillRunning;
  }

  private async replayBackfillStep(): Promise<void> {
    const port = this.options.replays;
    if (!port || !this.directoryPath || !this.isUploading()) {
      return;
    }
    const access = this.openAccess();
    const epoch = access?.lease.vaultEpoch;
    if (!access || epoch === null || epoch === undefined) {
      return;
    }
    const deviceId = this.options.device.id;
    let progress = this.backfill.replays;
    if (!progress || progress.epoch !== epoch || progress.deviceId !== deviceId) {
      progress = { epoch, deviceId, done: false };
      this.backfill.replays = progress;
      this.writeBackfill();
    }
    if (progress.done) {
      return;
    }
    if (this.replayQueueEpoch !== epoch) {
      const limits = await this.getLimits(access.lease);
      if (!limits || !access.lease.isActive()) {
        return;
      }
      this.replayQueue = await this.buildReplayQueue(access, limits);
      if (!access.lease.isActive() || !this.isUploading()) {
        return;
      }
      this.replayQueueEpoch = epoch;
    }
    if (port.uploads.hasPendingBackfill(PERSONAL_HISTORY_OWNER)) {
      return;
    }
    while (this.replayQueue.length > 0) {
      const next = this.replayQueue.shift()!;
      if (port.uploads.enqueueFinished({ ...next, backfill: true })) {
        return;
      }
    }
    progress.done = true;
    this.writeBackfill();
  }

  private async buildReplayQueue(
    access: TeamAccess,
    limits: PersonalHistoryLimits,
  ): Promise<Array<Omit<TeamReplayFinishedRecording, "backfill">>> {
    const candidates = this.options.replays!.listFinishedRecordings().filter(
      (candidate) =>
        !candidate.teamId &&
        CANONICAL_UUID.test(candidate.recordingId) &&
        this.resolveTeamId(candidate.hostId ? { hostId: candidate.hostId } : null) === null,
    );
    // 최신부터 한도까지 고른다.
    const chosen: PersonalReplayCandidate[] = [];
    let bytes = 0;
    for (const candidate of candidates) {
      if (chosen.length >= limits.replayMaxCount || bytes + candidate.sizeBytes > limits.replayMaxBytes) {
        break;
      }
      chosen.push(candidate);
      bytes += candidate.sizeBytes;
    }
    // 서버에 이미 다 간 것(끝났거나 지워진 것)은 뺀다. 덜 간 것은 녹화 올리기가 이어서 보낸다.
    const complete = new Set<string>();
    for (let start = 0; start < chosen.length; start += REPLAY_STATUS_CHUNK) {
      const ids = chosen.slice(start, start + REPLAY_STATUS_CHUNK).map((candidate) => candidate.recordingId);
      const replays = await this.options.api.listTeamReplays(access.lease, PERSONAL_HISTORY_OWNER, { ids });
      if (!access.lease.isActive()) {
        return [];
      }
      for (const replay of replays) {
        if (FINAL_REPLAY_STATES.has(replay.state)) {
          complete.add(replay.recordingId);
        }
      }
    }
    // 서버의 정리(한도를 넘으면 끝난 것 중 먼저 올라온 것부터 지운다)가 실제 순서를 따르게 오래된 것부터 올린다.
    return chosen
      .filter((candidate) => !complete.has(candidate.recordingId))
      .reverse()
      .map((candidate) => ({
        recordingId: candidate.recordingId,
        teamId: PERSONAL_HISTORY_OWNER,
        replayDirectoryPath: candidate.replayDirectoryPath,
        startMeta: candidate.startMeta,
        end: candidate.end,
      }));
  }

  /** 녹화 올리기가 녹화 하나에서 손을 뗐다 — 예전 녹화 올리기면 다음 것을 넣는다. */
  onReplayFinished(state: { teamId: string; backfill: boolean }): void {
    if (state.teamId === PERSONAL_HISTORY_OWNER && state.backfill) {
      this.scheduleBackfill();
    }
  }

  // ── 받기 ─────────────────────────────────────────────────────────────────

  private startPullTimer(): void {
    if (this.pullTimer || !this.directoryPath) {
      return;
    }
    const tick = () => {
      this.pullTimer = this.setTimer(() => {
        this.pullTimer = null;
        if (!this.directoryPath || !this.isEnabled()) {
          return;
        }
        void this.pull().catch(() => undefined);
        tick();
      }, PERSONAL_HISTORY_PULL_INTERVAL_MS);
    };
    tick();
  }

  private stopPullTimer(): void {
    this.pullTimer?.cancel();
    this.pullTimer = null;
  }

  /** 다른 기기 줄을 이어 받는다. 이미 받는 중이면 그것을 기다린다. */
  pull(): Promise<void> {
    if (this.pulling) {
      return this.pulling;
    }
    this.pulling = this.runPull().finally(() => {
      this.pulling = null;
    });
    return this.pulling;
  }

  private async runPull(): Promise<void> {
    if (!this.directoryPath || !this.isEnabled()) {
      return;
    }
    const access = this.openAccess();
    if (!access) {
      return;
    }
    const { lease } = access;
    if (!(await this.getLimits(lease)) || !lease.isActive()) {
      return;
    }
    let changed = false;
    if (this.remote.epoch !== lease.vaultEpoch) {
      // 동기화 암호를 재설정했다 — 서버의 개인 기록이 지워졌고 열쇠도 바뀌었다. 받은 것을 비우고 다시 받는다.
      changed = this.remoteLines.size > 0;
      this.remote = emptyRemote(lease.vaultEpoch);
      this.remoteLines.clear();
    }
    const key = base64ToBytes(access.teamKeyBase64);
    let cursor = this.remote.cursor;
    if (cursor === 0) {
      let before: number | undefined;
      for (let page = 0; page < INITIAL_PAGES; page += 1) {
        const events = await this.options.api.listTeamEvents(lease, PERSONAL_HISTORY_OWNER, { before, limit: EVENT_PAGE });
        if (!lease.isActive()) {
          return;
        }
        for (const event of events) {
          cursor = Math.max(cursor, event.seq);
          changed = this.absorb(event, key) || changed;
        }
        if (events.length < EVENT_PAGE || this.remoteLines.size >= REMOTE_LINE_LIMIT) {
          break;
        }
        before = Math.min(...events.map((event) => event.seq));
      }
    } else {
      for (let page = 0; page < FORWARD_PAGES; page += 1) {
        const events = await this.options.api.listTeamEvents(lease, PERSONAL_HISTORY_OWNER, { after: cursor, limit: EVENT_PAGE });
        if (!lease.isActive()) {
          return;
        }
        for (const event of events) {
          cursor = Math.max(cursor, event.seq);
          changed = this.absorb(event, key) || changed;
        }
        if (events.length < EVENT_PAGE) {
          break;
        }
      }
    }
    this.remote.cursor = cursor;
    this.trimRemote();
    changed = (await this.refreshReplayStatuses(access)) || changed;
    if (!lease.isActive()) {
      return;
    }
    this.writeRemote();
    if (changed) {
      this.options.onChanged();
    }
  }

  /** 받은 줄 하나를 캐시에 넣는다. 바뀌었으면 true. */
  private absorb(event: RawTeamEvent, key: Uint8Array): boolean {
    if (event.source !== "app") {
      return false;
    }
    let body: TeamActivityBody;
    try {
      body = openTeamEventBody<TeamActivityBody>(key, PERSONAL_HISTORY_OWNER, event.id, event.payload);
    } catch {
      // 다른 열쇠로 잠근 것(재설정 직전에 나간 줄)이거나 모르는 형식이다 — 건너뛴다.
      return false;
    }
    const record = body?.record;
    if (!record || typeof record.id !== "string" || typeof record.createdAt !== "string") {
      return false;
    }
    let changed = false;
    const device = body.device;
    const deviceId = device && typeof device.id === "string" && device.id ? device.id : null;
    if (deviceId && device) {
      const seenAt = record.updatedAt ?? record.createdAt;
      const known = this.remote.devices[deviceId];
      if (!known || known.name !== device.name || (known.lastSeenAt ?? "") < seenAt) {
        this.remote.devices[deviceId] = {
          name: typeof device.name === "string" && device.name ? device.name : known?.name ?? deviceId,
          platform: typeof device.platform === "string" ? device.platform : known?.platform ?? null,
          lastSeenAt: known && known.lastSeenAt > seenAt ? known.lastSeenAt : seenAt,
        };
        changed = true;
      }
    }
    if (deviceId === this.options.device.id) {
      // 이 기기가 올린 줄 — 로컬 기록에 이미 있다.
      return changed;
    }
    if (this.remote.clearedAt && record.createdAt <= this.remote.clearedAt) {
      return changed;
    }
    const existing = this.remoteLines.get(record.id);
    if (existing && existing.seq >= event.seq) {
      return changed;
    }
    this.remoteLines.set(record.id, { seq: event.seq, record, deviceId });
    // 같은 접속의 새 줄(끝남 등) — 그 녹화가 막 올라왔을 수 있으니 이번 받기에서 다시 묻는다.
    const recordingId = recordingIdOf(record);
    if (existing && recordingId) {
      delete this.remote.replays[recordingId];
    }
    return true;
  }

  private trimRemote(): void {
    if (this.remoteLines.size <= REMOTE_LINE_LIMIT) {
      return;
    }
    const kept = [...this.remoteLines.values()]
      .sort((left, right) => right.record.createdAt.localeCompare(left.record.createdAt))
      .slice(0, REMOTE_LINE_LIMIT);
    this.remoteLines = new Map(kept.map((line) => [line.record.id, line]));
  }

  /** 받아 둔 접속 줄의 녹화가 서버에 있는지 묻는다(Replay 단추). 바뀌었으면 true. */
  private async refreshReplayStatuses(access: TeamAccess): Promise<boolean> {
    const nowMs = this.now().getTime();
    const lineTime = (line: RemoteLine) => line.record.updatedAt ?? line.record.createdAt;
    const due: string[] = [];
    const newestFirst = [...this.remoteLines.values()].sort((left, right) => lineTime(right).localeCompare(lineTime(left)));
    for (const line of newestFirst) {
      if (line.record.kind !== "session-lifecycle") continue;
      const recordingId = recordingIdOf(line.record);
      if (!recordingId || !CANONICAL_UUID.test(recordingId)) continue;
      const known = this.remote.replays[recordingId];
      if (known && FINAL_REPLAY_STATES.has(known.state)) continue;
      const lineAt = Date.parse(lineTime(line));
      const recent = Number.isFinite(lineAt) && nowMs - lineAt < RECENT_LINE_MS;
      if (known && nowMs - known.checkedAt < (recent ? REPLAY_STATUS_RECENT_RECHECK_MS : REPLAY_STATUS_RECHECK_MS)) continue;
      due.push(recordingId);
      if (due.length >= REPLAY_STATUS_PER_PULL) break;
    }
    let changed = false;
    for (let start = 0; start < due.length; start += REPLAY_STATUS_CHUNK) {
      const ids = due.slice(start, start + REPLAY_STATUS_CHUNK);
      const replays = await this.options.api.listTeamReplays(access.lease, PERSONAL_HISTORY_OWNER, { ids });
      if (!access.lease.isActive()) {
        return changed;
      }
      const found = new Map(replays.map((replay) => [replay.recordingId, replay]));
      for (const id of ids) {
        const replay = found.get(id);
        const previous = this.remote.replays[id];
        const next: ReplayStatus = {
          state: replay?.state ?? "missing",
          segmentCount: replay?.segmentCount ?? 0,
          checkedAt: nowMs,
        };
        if (!previous || previous.state !== next.state || previous.segmentCount !== next.segmentCount) {
          changed = true;
        }
        this.remote.replays[id] = next;
      }
    }
    // 캐시에서 빠진 줄의 녹화 상태는 잊는다.
    const live = new Set<string>();
    for (const line of this.remoteLines.values()) {
      const recordingId = recordingIdOf(line.record);
      if (recordingId) live.add(recordingId);
    }
    for (const id of Object.keys(this.remote.replays)) {
      if (!live.has(id)) delete this.remote.replays[id];
    }
    return changed;
  }

  /** 화면의 기록 목록 — 합친 것을 바로 주고, 새 줄은 뒤에서 받아 온다(바뀌면 logs.changed 로 다시 읽힌다). */
  listForDisplay(local: readonly ActivityLogRecord[]): ActivityLogRecord[] {
    this.noteListed();
    return this.mergeForDisplay(local);
  }

  /** 화면이 기록 목록을 읽었거나 동기화 한 판이 끝났다 — 켜져 있으면 받기를 건다(잦으면 거른다). */
  private noteListed(): void {
    if (!this.directoryPath || !this.isEnabled()) {
      return;
    }
    const nowMs = this.now().getTime();
    if (nowMs - this.lastListPullAt < LIST_PULL_THROTTLE_MS) {
      return;
    }
    this.lastListPullAt = nowMs;
    void this.pull().catch(() => undefined);
  }

  // ── 합치기 ───────────────────────────────────────────────────────────────

  /**
   * 화면의 기록 목록 — 로컬 기록에 다른 기기의 개인 줄을 더한다(같은 기록이면 로컬 것). 섞이면 줄마다 그것을 남긴 컴퓨터의 이름을,
   * 다른 기기의 접속 줄에는 서버의 녹화 상태(Replay)를 싣는다. 로컬 터미널 줄에는 호스트명을 채운다.
   */
  mergeForDisplay(local: readonly ActivityLogRecord[]): ActivityLogRecord[] {
    const deviceName = this.options.device.name;
    const own = local.map((record) => withLocalHostname(record, deviceName));
    if (!this.directoryPath || !this.isEnabled() || this.remoteLines.size === 0) {
      return own;
    }
    const localIds = new Set(local.map((record) => record.id));
    const others = [...this.remoteLines.values()].filter((line) => !localIds.has(line.record.id));
    return [...own.map((record) => ({ ...record, deviceName })), ...others.map((line) => this.decorate(line))];
  }

  private decorate(line: RemoteLine): ActivityLogRecord {
    const record = line.record;
    const device = line.deviceId ? this.remote.devices[line.deviceId] : undefined;
    const metadata: Record<string, unknown> = { ...((record.metadata as Record<string, unknown> | null) ?? {}) };
    if (isLocalTerminal(record) && !(typeof metadata.localHostname === "string" && metadata.localHostname)) {
      metadata.localHostname = device?.name ?? null;
    }
    const recordingId = record.kind === "session-lifecycle" ? recordingIdOf(record) : null;
    if (recordingId) {
      // 다른 기기의 로컬 녹화가 아니라 서버의 것을 본다 — 올라온 구간이 있어야 열린다.
      const status = this.remote.replays[recordingId];
      metadata.hasReplay = Boolean(status && status.state !== "deleted" && status.segmentCount > 0);
      metadata.replaySource = PERSONAL_HISTORY_OWNER;
    }
    return { ...record, metadata, deviceName: device?.name ?? null };
  }

  /** 기록을 지웠다 — 받아 둔 다른 기기 줄도 지우고, 그 전에 만든 줄은 다시 받지 않는다. */
  clearRemote(): void {
    if (!this.directoryPath) {
      return;
    }
    this.remote.clearedAt = this.now().toISOString();
    this.remoteLines.clear();
    this.remote.replays = {};
    this.writeRemote();
  }

  // ── 파일 ─────────────────────────────────────────────────────────────────

  private filePath(name: string): string | null {
    return this.directoryPath ? path.join(this.directoryPath, name) : null;
  }

  private readJson<T>(name: string): T | null {
    const filePath = this.filePath(name);
    if (!filePath || !existsSync(filePath)) {
      return null;
    }
    try {
      return JSON.parse(readFileSync(filePath, "utf8")) as T;
    } catch {
      return null;
    }
  }

  private writeJson(name: string, value: unknown | null): void {
    const filePath = this.filePath(name);
    if (!filePath) {
      return;
    }
    try {
      if (value === null) {
        rmSync(filePath, { force: true });
        return;
      }
      mkdirSync(path.dirname(filePath), { recursive: true });
      const temporaryPath = `${filePath}.tmp`;
      writeFileSync(temporaryPath, JSON.stringify(value), "utf8");
      renameSync(temporaryPath, filePath);
    } catch (error) {
      // 디스크가 막혀도 로컬 기록 쓰기는 이어간다. 메모리의 상태는 그대로 쓴다.
      console.warn(`[personal-history] could not save ${name}`, error);
    }
  }

  private readOutbox(): Record<string, TeamEventOutboxEntry[]> {
    const parsed = this.readJson<{ version?: number; teams?: Record<string, TeamEventOutboxEntry[]> }>(OUTBOX_FILE);
    if (!parsed || parsed.version !== FILE_VERSION || typeof parsed.teams !== "object" || !parsed.teams) {
      return {};
    }
    return parsed.teams;
  }

  private writeOutbox(teams: Readonly<Record<string, readonly TeamEventOutboxEntry[]>>): void {
    const empty = !Object.values(teams).some((entries) => entries.length > 0);
    this.writeJson(OUTBOX_FILE, empty ? null : { version: FILE_VERSION, teams });
  }

  private readRemote(): RemoteFile {
    const parsed = this.readJson<Partial<RemoteFile>>(REMOTE_FILE);
    if (!parsed || parsed.version !== FILE_VERSION || !Array.isArray(parsed.lines)) {
      return emptyRemote();
    }
    return {
      version: FILE_VERSION,
      epoch: typeof parsed.epoch === "number" ? parsed.epoch : null,
      cursor: typeof parsed.cursor === "number" && parsed.cursor > 0 ? parsed.cursor : 0,
      clearedAt: typeof parsed.clearedAt === "string" ? parsed.clearedAt : null,
      lines: parsed.lines.filter(
        (line): line is RemoteLine =>
          Boolean(line && typeof line.seq === "number" && line.record && typeof line.record.id === "string"),
      ),
      devices: parsed.devices && typeof parsed.devices === "object" ? parsed.devices : {},
      replays: parsed.replays && typeof parsed.replays === "object" ? parsed.replays : {},
    };
  }

  private writeRemote(): void {
    this.remote.lines = [...this.remoteLines.values()];
    this.writeJson(REMOTE_FILE, this.remote);
  }

  private readBackfill(): BackfillFile {
    const parsed = this.readJson<Partial<BackfillFile>>(BACKFILL_FILE);
    if (!parsed || parsed.version !== FILE_VERSION) {
      return { version: FILE_VERSION, logs: null, replays: null };
    }
    return { version: FILE_VERSION, logs: parsed.logs ?? null, replays: parsed.replays ?? null };
  }

  private writeBackfill(): void {
    const empty = !this.backfill.logs && !this.backfill.replays;
    this.writeJson(BACKFILL_FILE, empty ? null : this.backfill);
  }
}
