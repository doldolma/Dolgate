/*
 * 이 계정의 로그 — 볼트마다 하나. 이 기기에서 한 일이 어느 볼트의 것인지 찾아 그 볼트의 로그에 넣는다. 앱에 하나만 있다.
 *
 * 팀의 일은 늘 팀의 로그로 간다. 개인의 일은 로그 동기화를 켰을 때만 개인 로그로 가고, 아니면 이 기기에만 남는다. 저장은 플랫폼이 한다.
 */
import type { ActivityLogRecord, PersonalHistoryDevice } from "../models";
import { PERSONAL_HISTORY_OWNER, TEAM_HISTORY_FORMAT_VERSION } from "../team-history-crypto";
import { fitBody, lineId, phaseOf, recordingOf, type LogLine } from "./log-lines";
import type { VaultKindName } from "./kinds";
import { PERSONAL_VAULT_ID } from "./scope";
import { VaultLog, type LogDevice, type LogPart, type OlderLine, type StoredLog } from "./vault-log";
import type { VaultSet } from "./vault-set";

export interface LogStore {
  /** 저장해 둔 로그의 볼트들. */
  list(): string[];
  load(vaultId: string): Partial<StoredLog> | null;
  save<Part extends LogPart>(vaultId: string, part: Part, value: StoredLog[Part]): void;
  /** part 를 주면 그것만 지운다. */
  remove(vaultId: string, part?: LogPart): void;
}

export interface VaultLogsOptions {
  vaults: VaultSet;
  /** 이 기기. 개인 로그의 줄마다 실린다. 없으면 개인 로그를 다루지 않는다. */
  device?: PersonalHistoryDevice;
  /** 폰에서 남긴 줄에 적는다. */
  client?: "mobile";
  /** 이 기기의 활동 기록. 개인 로그 동기화를 켜면 있던 것부터 올린다. */
  records?(): ActivityLogRecord[];
  /** 볼트마다 올릴 줄을 이만큼(바이트)까지 쌓는다. */
  queueBytes: number;
}

/** 볼트의 로그를 서버와 어떻게 맞추나. */
export interface LogLink {
  log: VaultLog;
  /** 이 기기의 것을 올리는가. */
  send: boolean;
  /** 늘 받아 두는가. 개인 로그는 이 기기의 기록과 한 목록에 보이므로 그렇다. 팀의 로그는 볼 때 받는다. */
  follow: boolean;
}

/** 이 기기의 로컬 터미널. 기기마다 같은 값이라 컴퓨터 이름으로 가른다. */
const LOCAL_TERMINAL_HOST_ID = "local-terminal";

/** 받은 줄은 크고 다시 받을 수도 있어, 잇따라 받는 동안 이만큼 모았다가 저장하고 알린다. 올릴 줄은 바로 저장한다. */
const RECEIVED_SAVE_MS = 1_000;

/** 어디에도 올리지 않는 일 — 팀 호스트에 쓰는 내 자격 증명은 나만의 것이다. */
const UNSHARED_MESSAGES = new Set(["teams.myCredentialsSaved", "teams.myCredentialsCleared"]);
/** 팀에 관한 일. 그 팀을 찾을 수 없으면 개인 로그에도 올리지 않는다. */
const TEAM_MESSAGES = /^(teams|teamReplay)\./;

/** 기록의 칸 → 그것이 가리키는 것의 종류. */
const REFERENCES: ReadonlyArray<readonly [field: string, kind: VaultKindName]> = [
  ["hostId", "hosts"],
  ["ruleId", "portForwards"],
  ["portForwardRuleId", "portForwards"],
  ["dnsOverrideId", "dnsOverrides"],
  ["snippetId", "snippets"],
  ["secretRef", "secrets"],
];

export class VaultLogs {
  private store: LogStore | null = null;
  private readonly logs = new Map<string, VaultLog>();
  /** 시작을 남긴 일 → 그 볼트. 그 사이 호스트를 옮기거나 팀을 감춰도 끝이 같은 곳에 남는다. */
  private readonly ongoing = new Map<string, string>();
  /** 바뀌고 아직 저장하지 않은 볼트. */
  private readonly dirty = { own: new Set<string>(), received: new Set<string>() };
  private receivedTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<(vaultId: string, part: LogPart) => void>();
  private mode = { enabled: false, sending: false };

  constructor(private readonly options: VaultLogsOptions) {
    options.vaults.onChange(({ records }) => records.some(({ kind }) => kind === "historySettings") && this.applySettings());
  }

  // ── 여닫기 ───────────────────────────────────────────────────────────────

  /** 이 계정의 로그를 연다. 열기 전에 남긴 일은 이 기기의 기록에만 있다. */
  open(store: LogStore): void {
    this.close();
    this.store = store;
    this.applySettings();
  }

  /** 닫는다. 안 올린 줄은 다음에 열 때 있다. 로그아웃이면 받은 것은 지운다 — 원본은 서버에 있다. */
  close({ forgetReceived = false } = {}): void {
    this.save("own");
    this.save("received");
    if (forgetReceived) {
      this.store?.list().forEach((vaultId) => this.store!.remove(vaultId, "received"));
    }
    this.store = null;
    this.logs.clear();
    this.ongoing.clear();
    this.mode = { enabled: false, sending: false };
  }

  /** 볼트가 이 기기에서 없어졌다. */
  forget(vaultId: string): void {
    this.logs.delete(vaultId);
    this.ongoing.forEach((owner, work) => owner === vaultId && this.ongoing.delete(work));
    this.store?.remove(vaultId);
  }

  /** 지금 있는 볼트의 것만 남긴다. */
  keepOnly(vaultIds: ReadonlySet<string>): void {
    this.store?.list().forEach((vaultId) => vaultIds.has(vaultId) || this.forget(vaultId));
  }

  onChange(listener: (vaultId: string, part: LogPart) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ── 남기기 ───────────────────────────────────────────────────────────────

  /** 이 기기에서 한 일을 그 볼트의 로그에 넣는다. 어느 볼트의 것인지 이미 알면 함께 준다. */
  note(record: ActivityLogRecord, knownVaultId?: string): void {
    const phase = phaseOf(record);
    if (phase === undefined) {
      return;
    }
    const { work, at } = workOf(record, phase);
    const vaultId = knownVaultId ?? (at && this.ongoing.get(work)) ?? this.vaultOf(record);
    if (!vaultId) {
      return;
    }
    if (at === "start") {
      this.ongoing.set(work, vaultId);
    } else if (at === "end") {
      this.ongoing.delete(work);
    }
    if (vaultId !== PERSONAL_VAULT_ID || this.mode.sending) {
      this.of(vaultId)?.add(record, phase, this.lineOf(vaultId, record, phase).body);
    }
  }

  /** 그 일이 남을 볼트. 올릴 일이 아니면 null. */
  private vaultOf({ messageKey = "", metadata }: ActivityLogRecord): string | null {
    if (UNSHARED_MESSAGES.has(messageKey)) {
      return null;
    }
    return this.teamOf(metadata) ?? (TEAM_MESSAGES.test(messageKey) ? null : PERSONAL_VAULT_ID);
  }

  /** 적어 둔 볼트가 먼저고(지운 호스트의 일, 볼트 사이의 복사), 없으면 가리키는 것이 든 볼트다. */
  private teamOf(metadata: Record<string, unknown> | null): string | null {
    const { vaults } = this.options;
    const named = ["vaultId", "targetVaultId", "sourceVaultId"].map((field) => metadata?.[field]);
    const holders = REFERENCES.flatMap(([field, kind]) => {
      const id = metadata?.[field];
      return typeof id === "string" && id ? [vaults.scopeOf(kind, id).id] : [];
    });
    const found = [...named, ...holders].find((id) => typeof id === "string" && id !== PERSONAL_VAULT_ID && vaults.getScope(id));
    return (found as string | undefined) ?? null;
  }

  private lineOf(vaultId: string, record: ActivityLogRecord, phase: "start" | "end" | null): LogLine {
    const { client } = this.options;
    const device = vaultId === PERSONAL_VAULT_ID ? this.options.device : undefined;
    return {
      id: lineId(record, phase),
      createdAt: record.updatedAt ?? record.createdAt,
      body: fitBody({
        v: TEAM_HISTORY_FORMAT_VERSION,
        ...(phase && { phase }),
        ...(client && { client }),
        ...(device && { device }),
        record: device ? onThisComputer(record, device.name) : record,
      }),
    };
  }

  /** 켜기 전부터 있던 개인의 일. */
  private olderLines(): OlderLine[] {
    return (this.options.records?.() ?? []).flatMap((record) => {
      const phase = phaseOf(record);
      return phase !== undefined && this.vaultOf(record) === PERSONAL_VAULT_ID
        ? [{ position: `${record.createdAt}\0${record.id}`, line: () => this.lineOf(PERSONAL_VAULT_ID, record, phase) }]
        : [];
    });
  }

  // ── 볼트마다 ──────────────────────────────────────────────────────────────

  /** 그 볼트의 로그. 열려 있지 않으면 null. */
  private of(vaultId: string): VaultLog | null {
    const known = this.logs.get(vaultId);
    if (known || !this.store) {
      return known ?? null;
    }
    const isPersonal = vaultId === PERSONAL_VAULT_ID;
    const log = new VaultLog({
      stored: this.store.load(vaultId),
      queueBytes: this.options.queueBytes,
      ...(isPersonal && { deviceId: this.options.device?.id, olderLines: () => this.olderLines() }),
      onChange: (part) => this.noteDirty(vaultId, part),
    });
    this.logs.set(vaultId, log);
    return log;
  }

  /** 서버와 맞출 로그. 이 볼트의 로그를 맞추지 않으면 null. */
  link(vaultId: string): LogLink | null {
    const isPersonal = vaultId === PERSONAL_VAULT_ID;
    const log = isPersonal && !this.mode.enabled ? null : this.of(vaultId);
    return log && { log, send: !isPersonal || this.mode.sending, follow: isPersonal };
  }

  /** 아직 안 올린 줄이 있는가. */
  get hasQueued(): boolean {
    return [...this.logs.values()].some((log) => log.hasQueued);
  }

  // ── 개인 로그 ─────────────────────────────────────────────────────────────

  get device(): PersonalHistoryDevice | undefined {
    return this.options.device;
  }

  /** 이 기기의 개인 기록을 올리는가 — 계정에서 켰고 이 기기를 빼지 않았다. */
  get sendsPersonal(): boolean {
    return this.mode.sending;
  }

  /** 설정이 바뀌었다(다른 기기에서 바꾼 것을 받았을 수도 있다). 끄면 올리려던 것과 받은 것을 버린다. */
  private applySettings(): void {
    const { device, vaults } = this.options;
    if (!this.store || !device) {
      return;
    }
    const { history } = vaults.personal.settings;
    const enabled = history?.enabled === true;
    const previous = this.mode;
    this.mode = { enabled, sending: enabled && !history!.excludedDeviceIds.includes(device.id) };
    if (previous.sending && !this.mode.sending) {
      this.of(PERSONAL_VAULT_ID)!.stopSending();
    }
    if (previous.enabled && !enabled) {
      this.of(PERSONAL_VAULT_ID)!.dropReceived();
    }
  }

  /** 개인 기록을 남긴 다른 기기들. */
  devices(): Readonly<Record<string, LogDevice>> {
    return this.link(PERSONAL_VAULT_ID)?.log.devices ?? {};
  }

  /**
   * 화면에 보일 개인 기록 — 이 기기의 기록에 다른 기기의 것을 더한다. 같은 일이면 이 기기의 것이다. 여러 컴퓨터의 것이 섞이면 줄마다 어느
   * 컴퓨터의 것인지 싣는다.
   */
  withOthers(own: readonly ActivityLogRecord[]): ActivityLogRecord[] {
    const { device } = this.options;
    const mine = device ? own.map((record) => onThisComputer(record, device.name)) : [...own];
    const log = this.link(PERSONAL_VAULT_ID)?.log;
    if (!log || log.lines.length === 0) {
      return mine;
    }
    const seen = new Set(own.map(({ id }) => id));
    const others = log.lines.flatMap(({ activity }) => {
      if (!activity || seen.has(activity.record.id)) {
        return [];
      }
      seen.add(activity.record.id);
      const name = (activity.device && log.devices[activity.device.id]?.name) ?? null;
      const record = onThisComputer(activity.record, name);
      return [{ ...record, metadata: withReplay(record, log), deviceName: name }];
    });
    return [...mine.map((record) => ({ ...record, deviceName: device!.name })), ...others];
  }

  /** 사용자가 기록을 지웠다 — 받아 둔 다른 기기의 것도 지운다. 서버의 것은 그대로다. */
  clearPersonal(at = new Date().toISOString()): void {
    this.link(PERSONAL_VAULT_ID)?.log.clear(at);
  }

  // ── 저장 ─────────────────────────────────────────────────────────────────

  /** 잇따라 바뀌면 한 번만 저장하고 알린다. */
  private noteDirty(vaultId: string, part: LogPart): void {
    if (part === "received") {
      this.receivedTimer ??= setTimeout(() => this.save("received"), RECEIVED_SAVE_MS);
    } else if (this.dirty.own.size === 0) {
      void Promise.resolve().then(() => this.save("own"));
    }
    this.dirty[part].add(vaultId);
  }

  private save(part: LogPart): void {
    if (part === "received" && this.receivedTimer) {
      clearTimeout(this.receivedTimer);
      this.receivedTimer = null;
    }
    const vaultIds = [...this.dirty[part]];
    this.dirty[part].clear();
    for (const vaultId of vaultIds) {
      const log = this.logs.get(vaultId);
      if (log) {
        this.store?.save(vaultId, part, log.stored()[part]);
        this.listeners.forEach((listener) => listener(vaultId, part));
      }
    }
  }
}

/** 시작과 끝을 잇는 이름과, 지금이 그 어디인지. 에이전트의 작업은 시작과 끝이 서로 다른 기록이고 작업 번호로 이어진다. */
function workOf({ id, metadata }: ActivityLogRecord, phase: "start" | "end" | null) {
  const { operationId, operationPhase } = metadata ?? {};
  return typeof operationId === "string" && (operationPhase === "start" || operationPhase === "end")
    ? { work: `op:${operationId}`, at: operationPhase as "start" | "end" }
    : { work: id, at: phase };
}

/** 로컬 터미널의 기록이면 그 컴퓨터의 이름을 채운다. 이미 있으면 그대로다. */
function onThisComputer(record: ActivityLogRecord, computer: string | null): ActivityLogRecord {
  const { metadata } = record;
  const named = typeof metadata?.localHostname === "string" && metadata.localHostname.trim() !== "";
  return metadata?.hostId === LOCAL_TERMINAL_HOST_ID && !named ? { ...record, metadata: { ...metadata, localHostname: computer } } : record;
}

/** 다른 기기의 접속이면 서버에 올라온 녹화를 본다 — 온 것이 있어야 열린다. */
function withReplay(record: ActivityLogRecord, log: VaultLog): Record<string, unknown> | null {
  const recordingId = record.kind === "session-lifecycle" ? recordingOf(record) : null;
  if (!recordingId) {
    return record.metadata;
  }
  const replay = log.replay(recordingId);
  const hasReplay = replay !== undefined && replay.state !== "deleted" && replay.segmentCount > 0;
  return { ...record.metadata, hasReplay, replaySource: PERSONAL_HISTORY_OWNER };
}
