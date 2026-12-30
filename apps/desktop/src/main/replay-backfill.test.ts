import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamReplayStatus } from "@shared";
import { ReplayBackfill, type FinishedRecording, type ReplayBackfillOptions } from "./replay-backfill";

const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const recording = (index: number, more: Partial<FinishedRecording> = {}): FinishedRecording => ({
  recordingId: uuid(index),
  hostId: "h",
  teamId: null,
  sizeBytes: 100,
  replayDirectoryPath: "/녹화",
  startMeta: { hostLabel: `접속 ${index}` } as never,
  end: { disconnectedAt: "2026-12-30T00:00:00.000Z", durationMs: 1 },
  ...more,
});

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), "replay-backfill-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

/** 최신부터의 녹화들. */
function setup(recordings: FinishedRecording[], options: Partial<ReplayBackfillOptions> = {}, limits = { replayMaxCount: 10, replayMaxBytes: 10_000 }) {
  const state = { epoch: 1 as number | null, pending: false };
  const sent: string[] = [];
  const enqueueFinished = vi.fn(({ recordingId }: { recordingId: string }) => {
    sent.push(recordingId);
    state.pending = true;
    return true;
  });
  const statuses = vi.fn(async (_ids: string[]): Promise<TeamReplayStatus[]> => []);
  const make = () =>
    new ReplayBackfill({
      uploads: { enqueueFinished, hasPendingBackfill: () => state.pending },
      recordings: () => recordings,
      isPersonal: (hostId) => hostId !== "팀 호스트",
      epoch: () => state.epoch,
      limits: async () => ({ replayMaxBytesPerRecording: 1, segmentMaxBytes: 1, ...limits }),
      statuses,
      ...options,
    });
  const backfill = make();
  backfill.open(directory);
  /** 앞의 것을 다 올렸다. */
  const finishOne = async (each = backfill) => {
    state.pending = false;
    await each.advance();
  };
  return { backfill, make, state, sent, enqueueFinished, statuses, finishOne };
}

describe("예전 녹화 올리기", () => {
  it("오래된 것부터 하나씩 넘기고, 앞의 것을 다 올려야 다음을 넘긴다", async () => {
    const { backfill, sent, enqueueFinished, finishOne } = setup([recording(3), recording(2), recording(1)]);
    await backfill.advance();
    await backfill.advance();
    expect(sent).toEqual([uuid(1)]);
    expect(enqueueFinished).toHaveBeenCalledWith({
      recordingId: uuid(1),
      teamId: "personal",
      replayDirectoryPath: "/녹화",
      startMeta: { hostLabel: "접속 1" },
      end: { disconnectedAt: "2026-12-30T00:00:00.000Z", durationMs: 1 },
      backfill: true,
    });
    await finishOne();
    await finishOne();
    expect(sent).toEqual([1, 2, 3].map(uuid));
  });

  it("팀의 녹화와 이름표가 옛 모양인 것은 빼고, 서버에 다 있는 것도 뺀다. 올리다 만 것은 잇는다", async () => {
    const { backfill, sent, statuses, finishOne } = setup([
      recording(6),
      recording(5, { teamId: "팀" }),
      recording(4, { hostId: "팀 호스트" }),
      recording(3, { recordingId: "옛 이름" }),
      recording(2),
      recording(1, { hostId: null }),
    ]);
    const status = (index: number, state: TeamReplayStatus["state"]) => ({ recordingId: uuid(index), state, segmentCount: 1, authorEmail: "", viewable: true });
    statuses.mockResolvedValue([status(6, "live"), status(2, "deleted")]);
    await backfill.advance();
    await finishOne();
    await finishOne();
    expect(statuses).toHaveBeenCalledExactlyOnceWith([6, 2, 1].map(uuid));
    expect(sent).toEqual([1, 6].map(uuid));
  });

  it("서버의 한도 안에서 최신 것만 고른다 — 개수와 크기", async () => {
    const all = [4, 3, 2, 1].map((index) => recording(index));
    const byCount = setup(all, {}, { replayMaxCount: 2, replayMaxBytes: 10_000 });
    await byCount.backfill.advance();
    expect(byCount.statuses).toHaveBeenCalledWith([4, 3].map(uuid));
    const bySize = setup(all, {}, { replayMaxCount: 10, replayMaxBytes: 300 });
    await bySize.backfill.advance();
    expect(bySize.statuses).toHaveBeenCalledWith([4, 3, 2].map(uuid));
  });

  it("다 넘기면 다시 켜도 하지 않고, 세대가 바뀌면 다시 한다", async () => {
    const { backfill, make, state, sent, finishOne } = setup([recording(1)]);
    await backfill.advance();
    await finishOne();
    const again = make();
    again.open(directory);
    await finishOne(again);
    expect(sent).toHaveLength(1);
    state.epoch = 2;
    await finishOne(again);
    expect(sent).toHaveLength(2);
  });

  it("옛 앱이 다 올렸다고 한 세대는 하지 않는다", async () => {
    const { make, sent } = setup([recording(1)]);
    const adopted = make();
    adopted.open(directory, 1);
    await adopted.advance();
    const again = make();
    again.open(directory);
    await again.advance();
    expect(sent).toEqual([]);
  });

  it("올릴 수 없거나, 서버가 녹화를 모르거나, 닫혀 있으면 기다린다", async () => {
    const { backfill, state, sent } = setup([recording(1)]);
    state.epoch = null;
    await backfill.advance();
    state.epoch = 1;
    const without = setup([recording(1)], { limits: async () => null });
    await without.backfill.advance();
    expect([sent, without.sent]).toEqual([[], []]);
    backfill.close();
    await backfill.advance();
    expect(sent).toEqual([]);
    backfill.open(directory);
    await backfill.advance();
    expect(sent).toEqual([uuid(1)]);
  });

  it("고르는 사이 껐으면 넘기지 않고, 다시 켜면 처음부터 본다", async () => {
    let answer: (statuses: TeamReplayStatus[]) => void = () => undefined;
    const { backfill, state, sent, finishOne } = setup([recording(1)], { statuses: () => new Promise((resolve) => (answer = resolve)) });
    const choosing = backfill.advance();
    await vi.waitFor(() => expect(answer).not.toBeUndefined());
    await Promise.resolve();
    state.epoch = null;
    answer([]);
    await choosing;
    expect(sent).toEqual([]);
    const done = setup([recording(1)]);
    await done.backfill.advance();
    await done.finishOne();
    done.backfill.reset();
    await done.finishOne();
    expect(done.sent).toHaveLength(2);
    void finishOne;
  });

  it("실패하면 알리고, 다음에 다시 한다", async () => {
    const { backfill, sent, statuses } = setup([recording(1)]);
    statuses.mockRejectedValueOnce(new Error("끊김"));
    await expect(backfill.advance()).rejects.toThrow("끊김");
    await backfill.advance();
    expect(sent).toEqual([uuid(1)]);
  });
});
