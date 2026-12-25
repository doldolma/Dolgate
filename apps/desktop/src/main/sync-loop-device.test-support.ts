import {
  applyMergeToSyncOutbox,
  createSyncLoop,
  enqueueSyncOutbox,
  mergeRemoteRecords,
  removeSentSyncOutbox,
  syncVaultKey,
  SyncStopError,
  writeTimeAfter,
  type SyncCursor,
  type SyncHttpRequest,
  type SyncHttpResponse,
  type SyncLoop,
  type SyncLoopTiming,
  type SyncOutboxEntry,
  type SyncStop,
  type SyncVault,
  type TeamSummary,
} from "@shared";

import type { FakeSyncServer } from "./sync-loop-server.test-support";

/*
 * 동기화 루프 시험용 가짜 기기 — 플랫폼이 넘기는 것(요청·저장·암호)을 메모리로 흉내 낸다. 적용은 실제 플랫폼이 할 일 그대로:
 * mergeRemoteRecords 로 정하고 로컬·대기열·커서를 한 번에 바꾼다. 암호는 '열쇠|값' 문자열 — 열쇠가 다르면 풀지 못한다
 * (다른 기기에서 동기화 암호를 바꾼 흉내).
 */

interface LocalRecord {
  kind: string;
  id: string;
  value: string;
  updatedAt: string;
}

export const FAST_TIMING: Partial<SyncLoopTiming> = {
  retryMs: [20, 40, 80],
  watchTimeoutMs: 3_000,
  requestTimeoutMs: 10_000,
  quickAnswerMs: 30,
  noWatchPollMs: 150,
  noProgressMs: 50,
};

export class FakeSyncDevice {
  readonly local = new Map<string, Map<string, LocalRecord>>();
  readonly outboxes = new Map<string, SyncOutboxEntry[]>();
  readonly cursors = new Map<string, SyncCursor | null>();
  readonly changed: string[] = [];
  readonly stops: SyncStop[] = [];
  readonly errors: unknown[] = [];
  teamList: TeamSummary[] = [];
  offline = false;
  /** 이 기기에서 팀을 쓰는가(개발자 모드). 바꾼 뒤 loop.wake 로 깨운다. */
  teamsOn = true;
  clockSkewMs = 0;
  onIdle: () => void = () => undefined;
  epoch: number;
  readonly loop: SyncLoop;

  /** 실제 서버에 붙일 때 — 요청을 보내는 길과 볼트 세대. 없으면 가짜 서버로 보낸다. */
  constructor(
    readonly server: FakeSyncServer | null,
    readonly userId: string,
    timing: Partial<SyncLoopTiming> = FAST_TIMING,
    transport?: { send: (request: SyncHttpRequest) => Promise<SyncHttpResponse>; epoch: number },
  ) {
    this.epoch = transport?.epoch ?? server!.users.get(userId)!.epoch;
    this.loop = createSyncLoop({
      serverKey: `fake-${userId}`,
      timing,
      teamsEnabled: () => this.teamsOn,
      send: async (request) => {
        if (this.offline) {
          throw new TypeError("fetch failed");
        }
        return transport ? transport.send(request) : this.server!.handle(this.userId, request);
      },
      personalEpoch: () => this.epoch,
      cursor: async (vault) => this.cursors.get(syncVaultKey(vault)) ?? null,
      outbox: async (vault) => [...this.outbox(vault)],
      build: async (vault, kind, id) => {
        const record = this.records(vault).get(`${kind}\0${id}`);
        return record ? { id, encrypted_payload: this.encode(vault, record.value), updated_at: record.updatedAt } : null;
      },
      markSent: async (vault, sent) => {
        this.outboxes.set(syncVaultKey(vault), removeSentSyncOutbox(this.outbox(vault), sent));
      },
      applyRemote: async (vault, answer, writable) => {
        const records = this.records(vault);
        const outbox = this.outbox(vault);
        const merge = mergeRemoteRecords({
          remote: answer.records,
          full: answer.full,
          outbox,
          writable,
          localTime: (kind, id) => records.get(`${kind}\0${id}`)?.updatedAt ?? null,
          localRecords: () => [...records.values()].map(({ kind, id }) => ({ kind, id })),
        });
        // 풀기부터 — 못 풀면 아무것도 바꾸지 않고 멈춘다.
        const taken = merge.take.map(({ kind, record }) => ({
          kind,
          record,
          value: record.deleted_at ? null : this.decode(vault, record.encrypted_payload),
        }));
        for (const { kind, record, value } of taken) {
          if (value === null) {
            records.delete(`${kind}\0${record.id}`);
          } else {
            records.set(`${kind}\0${record.id}`, { kind, id: record.id, value, updatedAt: record.updated_at });
          }
        }
        for (const { kind, id } of merge.remove) {
          records.delete(`${kind}\0${id}`);
        }
        this.outboxes.set(syncVaultKey(vault), applyMergeToSyncOutbox(outbox, merge));
        this.cursors.set(syncVaultKey(vault), answer.cursor);
        return taken.length > 0 || merge.remove.length > 0;
      },
      applyTeams: async (teams) => {
        this.teamList = teams;
        const present = new Set(teams.map((team) => team.id));
        for (const key of [...this.local.keys(), ...this.outboxes.keys(), ...this.cursors.keys()]) {
          const teamId = key.includes(":") ? key.slice(key.indexOf(":") + 1) : null;
          if (teamId && !present.has(teamId)) {
            this.local.delete(key);
            this.outboxes.delete(key);
            this.cursors.delete(key);
          }
        }
        return teams.filter((team) => team.wrappedTeamDek).map((team) => team.id);
      },
      onChanged: (vault) => this.changed.push(syncVaultKey(vault)),
      onIdle: () => this.onIdle(),
      onStopped: (stop) => this.stops.push(stop),
      onError: (error) => this.errors.push(error),
    });
  }

  now(): string {
    return new Date(Date.now() + this.clockSkewMs).toISOString();
  }

  records(vault: SyncVault): Map<string, LocalRecord> {
    const key = syncVaultKey(vault);
    let records = this.local.get(key);
    if (!records) {
      records = new Map();
      this.local.set(key, records);
    }
    return records;
  }

  outbox(vault: SyncVault): SyncOutboxEntry[] {
    return this.outboxes.get(syncVaultKey(vault)) ?? [];
  }

  value(vault: SyncVault, kind: string, id: string): string | undefined {
    return this.local.get(syncVaultKey(vault))?.get(`${kind}\0${id}`)?.value;
  }

  /** 로컬 편집 — 플랫폼이 할 일 그대로: 마지막 시각보다 뒤로 적고, 같은 쓰기에서 대기열에 넣고, 루프를 깨운다. */
  edit(vault: SyncVault, kind: string, id: string, value: string, options: { wake?: boolean } = {}): void {
    const records = this.records(vault);
    const before = records.get(`${kind}\0${id}`)?.updatedAt;
    records.set(`${kind}\0${id}`, { kind, id, value, updatedAt: writeTimeAfter(this.now(), before) });
    this.outboxes.set(syncVaultKey(vault), enqueueSyncOutbox(this.outbox(vault), [{ kind, id, op: "upsert" }]));
    if (options.wake !== false) {
      this.loop.wake("localEdit", vault);
    }
  }

  remove(vault: SyncVault, kind: string, id: string): void {
    const records = this.records(vault);
    const before = records.get(`${kind}\0${id}`)?.updatedAt;
    records.delete(`${kind}\0${id}`);
    this.outboxes.set(
      syncVaultKey(vault),
      enqueueSyncOutbox(this.outbox(vault), [{ kind, id, op: "delete", deletedAt: writeTimeAfter(this.now(), before) }]),
    );
    this.loop.wake("localEdit", vault);
  }

  private keyFor(vault: SyncVault): string {
    return vault.kind === "team" ? `t-${vault.teamId}` : `p-${this.epoch}`;
  }

  encode(vault: SyncVault, value: string): string {
    return `${this.keyFor(vault)}|${value}`;
  }

  private decode(vault: SyncVault, payload: string): string {
    const prefix = `${this.keyFor(vault)}|`;
    if (!payload.startsWith(prefix)) {
      throw new SyncStopError({ reason: "keyChanged" });
    }
    return payload.slice(prefix.length);
  }
}

/** 조건이 맞을 때까지 기다린다. 끝내 안 맞으면 실패한다. */
export async function waitUntil(condition: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for: ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
