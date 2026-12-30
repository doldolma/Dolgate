import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { isUuid, PERSONAL_VAULT_ID, type TeamReplayStatus } from "@shared";
import type { ReplayLimits } from "./team-api";
import type { TeamReplayFinishedRecording, TeamReplayUploads } from "./team-replay-uploads";
import { writeFileAtomically } from "./write-file-atomically";

/** 이 기기의 끝난 녹화 하나. */
export interface FinishedRecording extends Omit<TeamReplayFinishedRecording, "teamId" | "backfill"> {
  hostId: string | null;
  sizeBytes: number;
  /** 팀 호스트의 녹화면 그 팀. */
  teamId: string | null;
}

export interface ReplayBackfillOptions {
  uploads: Pick<TeamReplayUploads, "enqueueFinished" | "hasPendingBackfill">;
  /** 이 기기의 끝난 녹화, 최신부터. */
  recordings(): FinishedRecording[];
  /** 그 호스트가 개인 볼트의 것인가. */
  isPersonal(hostId: string): boolean;
  /** 지금 개인 녹화를 올릴 수 있으면 개인 열쇠의 세대, 아니면 null. */
  epoch(): number | null;
  limits(): Promise<ReplayLimits | null>;
  /** 그 녹화들이 서버에 있는가. */
  statuses(recordingIds: string[]): Promise<TeamReplayStatus[]>;
}

const STATE_FILE = "replay-backfill.json";

/**
 * 예전 녹화 올리기. 개인 로그 동기화를 켜면 이 기기에 이미 있던 개인 녹화를 최신 것부터 서버의 한도까지 올린다. 하나씩 녹화 올리기
 * (team-replay-uploads)에 넘긴다 — 몇 GB 가 될 수 있어 진행 중인 세션의 녹화를 밀면 안 된다.
 */
export class ReplayBackfill {
  private filePath: string | null = null;
  /** 다 올린 세대. 세대가 바뀌면(동기화 암호를 새로 정했다) 서버의 것이 지워져 다시 올린다. */
  private doneEpoch: number | null = null;
  private waiting: { epoch: number; recordings: FinishedRecording[] } | null = null;
  private running: Promise<void> | null = null;

  constructor(private readonly options: ReplayBackfillOptions) {}

  /** 이 계정의 것을 연다. formerEpoch 는 옛 앱이 다 올린 세대다. */
  open(directory: string, formerEpoch: number | null = null): void {
    this.close();
    this.filePath = path.join(directory, STATE_FILE);
    this.doneEpoch = formerEpoch ?? this.read();
    if (formerEpoch !== null) {
      this.save();
    }
  }

  close(): void {
    this.filePath = null;
    this.doneEpoch = null;
    this.waiting = null;
  }

  /** 이 기기가 더 올리지 않는다. 다시 켜면 처음부터 본다. */
  reset(): void {
    this.waiting = null;
    this.doneEpoch = null;
    if (this.filePath) {
      rmSync(this.filePath, { force: true });
    }
  }

  /** 넘길 것이 있고 앞의 것을 다 올렸으면 하나를 넘긴다. */
  advance(): Promise<void> {
    this.running ??= this.next().finally(() => (this.running = null));
    return this.running;
  }

  private async next(): Promise<void> {
    const { uploads, epoch: currentEpoch } = this.options;
    const epoch = currentEpoch();
    if (!this.filePath || epoch === null || epoch === this.doneEpoch || uploads.hasPendingBackfill(PERSONAL_VAULT_ID)) {
      return;
    }
    if (this.waiting?.epoch !== epoch) {
      const recordings = await this.choose();
      if (!recordings || currentEpoch() !== epoch || !this.filePath) {
        return;
      }
      this.waiting = { epoch, recordings };
    }
    for (let next = this.waiting.recordings.shift(); next; next = this.waiting.recordings.shift()) {
      const { recordingId, replayDirectoryPath, startMeta, end } = next;
      if (uploads.enqueueFinished({ recordingId, teamId: PERSONAL_VAULT_ID, replayDirectoryPath, startMeta, end, backfill: true })) {
        return;
      }
    }
    this.doneEpoch = epoch;
    this.save();
  }

  /** 최신 것부터 한도까지 고르고, 서버에 없는 것만 오래된 것부터 — 서버는 먼저 올라온 것부터 지운다. */
  private async choose(): Promise<FinishedRecording[] | null> {
    const { recordings, isPersonal, limits: readLimits, statuses } = this.options;
    const limits = await readLimits();
    if (!limits) {
      return null;
    }
    const chosen: FinishedRecording[] = [];
    let bytes = 0;
    for (const recording of recordings()) {
      if (recording.teamId || !isUuid(recording.recordingId) || (recording.hostId && !isPersonal(recording.hostId))) {
        continue;
      }
      bytes += recording.sizeBytes;
      if (chosen.length >= limits.replayMaxCount || bytes > limits.replayMaxBytes) {
        break;
      }
      chosen.push(recording);
    }
    const found = await statuses(chosen.map(({ recordingId }) => recordingId));
    // 올리다 만 것은 녹화 올리기가 이어서 보낸다.
    const settled = new Set(found.flatMap(({ recordingId, state }) => (state === "live" ? [] : [recordingId])));
    return chosen.filter(({ recordingId }) => !settled.has(recordingId)).reverse();
  }

  private read(): number | null {
    try {
      return (JSON.parse(readFileSync(this.filePath!, "utf8")) as { doneEpoch: number }).doneEpoch;
    } catch {
      return null;
    }
  }

  private save(): void {
    writeFileAtomically(this.filePath!, JSON.stringify({ doneEpoch: this.doneEpoch }));
  }
}
