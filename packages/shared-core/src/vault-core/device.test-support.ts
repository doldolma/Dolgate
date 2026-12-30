/*
 * 시험용 기기 — 앱과 같은 볼트 묶음과 계정 동기화를 가짜 서버에 붙인다. 끊기고, 답을 못 받고, 껐다 켜고, 시계가 어긋난다. 바뀔 때마다
 * 저장한 것(files)만 다시 켤 때 남는다.
 */
import { base64ToBytes } from "../base64";
import { wrapTeamDek } from "../team-crypto";
import { AccountSync } from "./account-sync";
import type { ActivityLogRecord } from "../models";
import type { FakeSyncServer } from "./fake-server.test-support";
import type { SyncHttpRequest, SyncHttpResponse } from "./http";
import type { JsonObject } from "./json-merge";
import { openRecord } from "./record-cipher";
import type { SyncStop, SyncTiming } from "./sync";
import type { Vault } from "./vault";
import type { StoredLog } from "./vault-log";
import { VaultLogs, type LogStore } from "./vault-logs";
import { VaultSet, type StoredContents, type VaultContents } from "./vault-set";

export const TEST_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
export const TEAM_KEY = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCA=";

const TIMING = { retryMs: [2, 5, 10], watchMs: 60_000, requestMs: 2_000, quickMs: 5, pollMs: 20, logPollMs: 0 };

/** 저장소가 둘 모양 — 되읽으면 같은 볼트가 된다. */
export function contentsToStore({ id, team, vault, mine, local }: VaultContents): StoredContents {
  const stored = (source: Vault) => ({ cursor: source.cursor, records: [...source.stored()] });
  return JSON.parse(JSON.stringify({ id, team, vault: stored(vault), mine: mine && stored(mine), local: local.stored() })) as StoredContents;
}

/** 이 열쇠의 주인이 그 팀을 열 수 있는 사본. */
export function wrappedFor(teamId: string, personalKey = TEST_KEY, teamKey = TEAM_KEY): string {
  return wrapTeamDek(base64ToBytes(teamKey), base64ToBytes(personalKey), teamId);
}

export interface TestDeviceOptions {
  user?: string;
  name?: string;
  now?: () => number;
  epoch?: number | null;
  teams?: boolean;
  timing?: Partial<SyncTiming>;
  key?: string;
  /** 올릴 로그를 쌓는 크기. */
  queueBytes?: number;
  /** 기기 이름을 싣지 않는 폰. */
  phone?: boolean;
}

/** 저장한 로그 — 되읽으면 같은 로그가 된다. */
export class LogFiles implements LogStore {
  readonly files = new Map<string, Partial<StoredLog>>();
  saves = 0;

  list(): string[] {
    return [...this.files.keys()];
  }

  load(vaultId: string): Partial<StoredLog> | null {
    return this.files.get(vaultId) ?? null;
  }

  save(vaultId: string, part: keyof StoredLog, value: StoredLog[keyof StoredLog]): void {
    this.saves += 1;
    this.files.set(vaultId, { ...this.files.get(vaultId), [part]: JSON.parse(JSON.stringify(value)) });
  }

  remove(vaultId: string, part?: keyof StoredLog): void {
    const { [part ?? "own"]: _removed, ...rest } = this.files.get(vaultId) ?? {};
    if (part && Object.keys(rest).length > 0) {
      this.files.set(vaultId, rest);
    } else {
      this.files.delete(vaultId);
    }
  }
}

export class TestDevice {
  readonly user: string;
  vaults!: VaultSet;
  logs!: VaultLogs;
  account!: AccountSync;
  /** 이 기기의 활동 기록 — 새것부터. */
  records: ActivityLogRecord[] = [];
  readonly logFiles = new LogFiles();
  readonly logErrors: unknown[] = [];
  /** 요청을 가로챈다. 던지면 연결이 끊긴 것이다. */
  intercept: ((request: SyncHttpRequest, send: () => Promise<SyncHttpResponse>) => Promise<SyncHttpResponse>) | null = null;
  /** 저장소. */
  readonly files = new Map<string, StoredContents>();
  readonly errors: unknown[] = [];
  readonly stops: SyncStop[] = [];
  readonly removedTeams: Array<[teamId: string, hostIds: string[]]> = [];
  readonly requests: SyncHttpRequest[] = [];
  epoch: number | null;
  key: string;
  idles = 0;
  /** 팀이 바뀌었다고 알린 횟수. */
  teamChanges = 0;
  /** 마지막으로 다 맞췄을 때 남은 것. */
  problem: string | null = null;

  constructor(
    readonly server: FakeSyncServer,
    private readonly options: TestDeviceOptions = {},
  ) {
    this.user = options.user ?? "나";
    this.epoch = options.epoch === undefined ? 1 : options.epoch;
    this.key = options.key ?? TEST_KEY;
    this.open();
  }

  get vault(): Vault {
    return this.vaults.personal.vault;
  }

  team(teamId: string) {
    return this.vaults.getTeam(teamId)!;
  }

  private open(): void {
    const teamsEnabled = () => this.options.teams === true;
    this.vaults = new VaultSet({
      store: {
        save: (contents) => void this.files.set(contents.id, contentsToStore(contents)),
        remove: (id) => void this.files.delete(id),
      },
      deviceId: () => this.options.name ?? "기기",
      currentSave: () => ({}),
      teamsEnabled,
      now: this.options.now,
    });
    this.vaults.load([...this.files.values()]);
    const name = this.options.name ?? "기기";
    this.logs = new VaultLogs({
      vaults: this.vaults,
      ...(this.options.phone ? { client: "mobile" } : { device: { id: `${name}-id`, name, platform: "darwin" } }),
      records: () => this.records,
      queueBytes: this.options.queueBytes ?? 1024 * 1024,
    });
    this.logs.open(this.logFiles);
    this.account = new AccountSync({
      vaults: this.vaults,
      logs: this.logs,
      onLogError: (error) => this.logErrors.push(error),
      teamsEnabled,
      onIdle: (problem) => {
        this.idles += 1;
        this.problem = problem;
      },
      onError: (_message, error) => this.errors.push(error),
      text: { failed: (error) => String(error), refused: (records) => `못 올림 ${records.map(({ id }) => id).join(",")}` },
      onStopped: (reason) => this.stops.push(reason),
      onTeamRemoved: (teamId, hostIds) => this.removedTeams.push([teamId, [...hostIds]]),
      onTeamsChanged: () => {
        this.teamChanges += 1;
      },
      timing: { ...TIMING, ...this.options.timing },
    });
  }

  start(): Promise<void> {
    if (!this.account.session) {
      this.account.start({
        serverUrl: "http://fake",
        keyBase64: this.key,
        epoch: this.epoch,
        send: async (request) => {
          this.requests.push(request);
          const send = () => this.server.handle(this.user, JSON.parse(JSON.stringify({ ...request, signal: undefined })) as SyncHttpRequest, request.signal);
          return this.intercept ? this.intercept(request, send) : send();
        },
      });
    }
    return this.account.settled();
  }

  stop(): void {
    this.account.stop();
  }

  /** 켜서 다 맞추고 끈다. 끊기면 될 때까지 다시 한다. */
  async syncOnce(): Promise<void> {
    void this.start();
    for (;;) {
      const { idles } = this;
      await this.account.refresh();
      if (this.idles > idles || this.stops.length > 0) break;
    }
    this.stop();
  }

  /** 껐다 켠다 — 저장한 것만 남는다. */
  restart(): void {
    this.stop();
    this.logs.close();
    this.open();
  }

  /** 이 기기에서 한 일 — 이 기기의 기록에 적고 로그에 넣는다. */
  act(record: ActivityLogRecord): void {
    this.records = [record, ...this.records.filter(({ id }) => id !== record.id)];
    this.logs.note(record);
  }

  /** 남은 로그까지 올리고 받는다. */
  async syncLogs(): Promise<void> {
    void this.start();
    await this.account.settled();
    await this.account.flushLogs(3_000);
  }

  /** 시각을 뺀 볼트의 내용 — 기기끼리 견준다. */
  content(kinds: readonly string[], vault: Vault = this.vault): JsonObject {
    return Object.fromEntries(kinds.map((kind) => [kind, contentOf(vault.list(kind))]));
  }
}

function contentOf(records: readonly JsonObject[]): JsonObject {
  return Object.fromEntries(
    records
      .map(({ createdAt: _created, updatedAt: _updated, ...record }) => [String(record.id ?? record.secretRef), record] as const)
      .sort(([left], [right]) => (left < right ? -1 : 1)),
  );
}

/** 서버에 있는 개인 볼트의 내용. */
export function serverContent(server: FakeSyncServer, user: string, kinds: readonly string[], key = TEST_KEY): JsonObject {
  const stored = [...server.users.get(user)!.records.values()];
  return Object.fromEntries(
    kinds.map((kind) => [
      kind,
      contentOf(
        stored
          .filter((entry) => entry.kind === kind && !entry.record.deleted_at)
          .map((entry) => openRecord(entry.record.encrypted_payload, key) as JsonObject),
      ),
    ]),
  );
}
