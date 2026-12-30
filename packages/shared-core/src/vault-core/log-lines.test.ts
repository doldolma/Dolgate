import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ActivityLogRecord } from "../models";
import { TEAM_KEY, TEST_KEY } from "./device.test-support";
import { fitBody, lineBytes, lineId, openLine, phaseOf, recordingOf, sealLine, type LogLine } from "./log-lines";
import { sentBytes, utf8ByteLength } from "./push-batches";

const AT = "2026-12-30T01:00:00.000Z";
const record = (over: Partial<ActivityLogRecord> = {}): ActivityLogRecord => ({
  id: "11111111-1111-4111-8111-111111111111",
  level: "info",
  category: "audit",
  message: "한 일",
  metadata: null,
  createdAt: AT,
  ...over,
});
const lineOf = (message: string, over: Partial<ActivityLogRecord> = {}): LogLine => ({
  id: "22222222-2222-4222-8222-222222222222",
  createdAt: AT,
  body: { v: 1, record: record({ message, ...over }) },
});

describe("로그 한 줄", () => {
  it("이어지는 일은 시작과 끝을 가르고, 붙는 중이면 아직 남기지 않는다", () => {
    const at = (kind: ActivityLogRecord["kind"], status?: unknown) => phaseOf(record({ kind, metadata: status === undefined ? null : { status } }));
    for (const kind of ["session-lifecycle", "sftp-lifecycle", "port-forward-lifecycle", "container-lifecycle", "mcp-operation"] as const) {
      expect([at(kind, "connected"), at(kind, "running")]).toEqual(["start", "start"]);
      expect([at(kind, "closed"), at(kind, "error"), at(kind, "unsupported")]).toEqual(["end", "end", "end"]);
      expect([at(kind, "connecting"), at(kind, 3), at(kind)]).toEqual([undefined, undefined, undefined]);
    }
    expect([at("generic", "running"), at("container-action", "closed"), at(undefined)]).toEqual([null, null, null]);
  });

  it("이름표는 이미 나간 앱과 같은 규칙으로 뽑는다", () => {
    // 1.10.1 데스크톱의 deriveTeamEventId 를 그대로 옮긴 것.
    const former = (key: string) => {
      const bytes = createHash("sha256").update(key, "utf8").digest().subarray(0, 16);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = bytes.toString("hex");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    };
    expect(lineId(record(), null)).toBe(record().id);
    expect(lineId(record({ id: "세션-1" }), null)).toBe(former("세션-1"));
    expect(lineId(record({ id: "세션-1" }), "start")).toBe(former("세션-1|start"));
    expect(lineId(record({ id: "세션-1" }), "end")).toBe(former("세션-1|end"));
    expect(lineId(record({ id: "세션-1" }), "start", "녹화-1")).toBe(former("세션-1|start|녹화-1"));
  });

  it("녹화는 글자로 적힌 것만 본다", () => {
    expect(recordingOf(record({ metadata: { recordingId: "r1" } }))).toBe("r1");
    expect([recordingOf(record()), recordingOf(record({ metadata: { recordingId: "" } })), recordingOf(record({ metadata: { recordingId: 3 } }))]).toEqual([null, null, null]);
  });

  it("맞으면 그대로 두고, 너무 길면 11KB 안으로 줄인다", () => {
    const small = lineOf("짧다").body;
    expect(fitBody(small)).toBe(small);
    const long = fitBody(lineOf("가".repeat(6_000), { metadata: { error: "나".repeat(3_000), code: 7, ok: true, none: null, list: [1], inner: { a: 1 } }, messageParams: { x: 1 } }).body);
    expect(utf8ByteLength(JSON.stringify(long))).toBeLessThanOrEqual(11 * 1024);
    expect(long.record.message).toBe(`${"가".repeat(500)}…`);
    expect(long.record.metadata).toEqual({ error: `${"나".repeat(300)}…`, code: 7, ok: true, none: null });
    expect(long.record.messageParams).toBeNull();
  });

  it("올릴 때의 크기를 잠그지 않고 바이트까지 맞게 센다", () => {
    for (const message of ["", "SSH 접속 실패", "a".repeat(9_000), "정책 🙂🚀 ".repeat(300), 'quote " backslash \\ newline \n control \u0001']) {
      const line = lineOf(message);
      expect(lineBytes(line)).toBe(sentBytes(sealLine(line, TEST_KEY, "personal")));
    }
  });

  it("잠근 줄은 그 볼트의 열쇠와 이름표로만 풀린다", () => {
    const line = lineOf("비밀");
    const server = { ...sealLine(line, TEST_KEY, "personal"), seq: 1, source: "app" as const, authorUserId: "나", authorEmail: "me@example.com", receivedAt: AT };
    expect(openLine(server, TEST_KEY, "personal")).toMatchObject({ seq: 1, activity: line.body, memberChange: null, unreadable: null });
    expect(openLine(server, TEAM_KEY, "personal").unreadable).toBe("broken");
    expect(openLine(server, TEST_KEY, "다른 볼트").unreadable).toBe("broken");
    expect(openLine({ ...server, id: "33333333-3333-4333-8333-333333333333" }, TEST_KEY, "personal").unreadable).toBe("broken");
    expect(openLine(server, TEST_KEY, "personal")).not.toHaveProperty("payload");
  });

  it("멤버 변화는 평문이고, 읽을 수 없는 줄은 그렇다고만 적는다", () => {
    const server = { id: "x", createdAt: AT, seq: 1, authorUserId: "", authorEmail: "", receivedAt: AT };
    expect(openLine({ ...server, source: "server", payload: '{"type":"member_joined","userId":"u"}' }, TEST_KEY, "팀").memberChange).toEqual({ type: "member_joined", userId: "u" });
    expect(openLine({ ...server, source: "server", payload: "{" }, TEST_KEY, "팀").unreadable).toBe("broken");
    const seal = (body: object) => sealLine({ id: "x", createdAt: AT, body: body as LogLine["body"] }, TEST_KEY, "팀").payload;
    expect(openLine({ ...server, source: "app", payload: seal({ v: 2, record: record() }) }, TEST_KEY, "팀").unreadable).toBe("unsupported-version");
    expect(openLine({ ...server, source: "app", payload: seal({ v: 1 }) }, TEST_KEY, "팀").unreadable).toBe("broken");
  });
});
