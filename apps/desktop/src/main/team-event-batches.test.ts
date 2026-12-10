import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createTeamDek,
  sealedTeamEventLength,
  sealTeamEventBody,
  shrinkTeamEventBatchBytes,
  takeTeamEventBatch,
  TEAM_EVENT_BATCH_MAX,
  teamEventBatchBytes,
  type TeamEventBatchEntry,
} from "@shared";

// 팀 기록 올리기 묶음 — 줄 수(서버 한도)와 본문 크기로 자른다. 크기는 잠그지 않고 세므로, 실제로
// 보내는 JSON 과 바이트까지 같아야 앞단 한도 아래로 자를 수 있다.

const TEAM = "6f0b6a6e-6b0c-4f43-9a55-2c9b9a2f1e01";
const teamDek = createTeamDek();

function entry(text: string): TeamEventBatchEntry {
  return {
    eventId: randomUUID(),
    createdAt: new Date().toISOString(),
    body: { v: 1, record: { id: randomUUID(), message: text, metadata: { error: text } } } as { v: number },
  };
}

/** 앱이 보내는 본문 — 데스크톱 TeamApi.appendTeamEvents·모바일 lib/team-api.ts 와 같은 모양. */
function sentBytes(entries: readonly TeamEventBatchEntry[]): number {
  const events = entries.map((item) => ({
    id: item.eventId,
    createdAt: item.createdAt,
    payload: sealTeamEventBody(teamDek, TEAM, item.eventId, item.body),
  }));
  return Buffer.byteLength(JSON.stringify({ events }), "utf8");
}

describe("team event batches", () => {
  it("counts the upload body to the byte without sealing — plain, Korean, emoji and escaped text", () => {
    const samples = [
      "",
      "SSH 접속 실패",
      "a".repeat(9000),
      `${"정책 안내 ".repeat(500)}🙂🚀`,
      "quote \" backslash \\ newline \n tab \t control \u0001",
      randomBytes(3000).toString("base64"),
    ];
    for (const text of samples) {
      const one = entry(text);
      expect(sealedTeamEventLength(one.body)).toBe(sealTeamEventBody(teamDek, TEAM, one.eventId, one.body).length);
      expect(teamEventBatchBytes([one])).toBe(sentBytes([one]));
    }
    const many = samples.map(entry);
    expect(teamEventBatchBytes(many)).toBe(sentBytes(many));
    expect(teamEventBatchBytes([])).toBe(Buffer.byteLength(JSON.stringify({ events: [] })));
  });

  it("cuts at the server's line limit and at the byte limit, keeping the order", () => {
    const small = Array.from({ length: 150 }, (_, index) => entry(`line ${index}`));
    const byCount = takeTeamEventBatch(small, 10 * 1024 * 1024);
    expect(byCount).toHaveLength(TEAM_EVENT_BATCH_MAX);
    expect(byCount).toEqual(small.slice(0, TEAM_EVENT_BATCH_MAX));

    const long = Array.from({ length: 100 }, (_, index) => entry(`${index}: ${randomBytes(4500).toString("hex")}`));
    const limit = 256 * 1024;
    const batch = takeTeamEventBatch(long, limit);
    expect(batch).toEqual(long.slice(0, batch.length));
    expect(batch.length).toBeGreaterThan(1);
    expect(batch.length).toBeLessThan(long.length);
    expect(sentBytes(batch)).toBeLessThanOrEqual(limit);
    // 다음 줄까지 실으면 넘는다 — 그 아래에서 가장 많이 싣는다.
    expect(sentBytes(long.slice(0, batch.length + 1))).toBeGreaterThan(limit);
  });

  it("counts the commas between lines when it cuts — a limit one byte short of four lines takes three", () => {
    const same = Array.from({ length: 10 }, () => entry("z".repeat(1000)));
    const limit = teamEventBatchBytes(same.slice(0, 4)) - 1;
    const batch = takeTeamEventBatch(same, limit);
    expect(batch).toHaveLength(3);
    expect(sentBytes(batch)).toBeLessThanOrEqual(limit);
    expect(takeTeamEventBatch(same, limit + 1)).toHaveLength(4);
  });

  it("sends a line bigger than the limit on its own, and halves the size after a rejected batch", () => {
    const huge = entry(randomBytes(9000).toString("hex"));
    const after = entry("after");
    expect(takeTeamEventBatch([huge, after], 1024)).toEqual([huge]);
    expect(takeTeamEventBatch([after, huge], 1024)).toEqual([after]);

    const rejected = [entry("x".repeat(5000)), entry("y".repeat(5000))];
    expect(shrinkTeamEventBatchBytes(rejected)).toBe(Math.floor(teamEventBatchBytes(rejected) / 2));
    expect(shrinkTeamEventBatchBytes([])).toBeGreaterThanOrEqual(1);
  });
});
