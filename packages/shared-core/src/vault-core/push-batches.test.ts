import { afterEach, describe, expect, it } from "vitest";
import type { SyncRecord } from "../api";
import { halveBatches, PUSH_BATCH_BYTES, pushBatchBytes, pushOrder, resetPushBatches, sentBytes, takeBatch, utf8ByteLength } from "./push-batches";

const AT = "2026-11-13T00:00:00.000Z";
const entry = (kind: string, id: string, deleted = false) => ({
  kind,
  record: { id, encrypted_payload: "", updated_at: AT, ...(deleted ? { deleted_at: AT } : {}) } as SyncRecord,
});
const sized = (...bytes: number[]) => bytes.map((size, index) => ({ id: index, bytes: size }));

afterEach(resetPushBatches);

describe("묶음 나누기", () => {
  it("크기와 개수로 자르고 차례를 지킨다", () => {
    expect(takeBatch(sized(400, 400, 400), 1000).map(({ id }) => id)).toEqual([0, 1]);
    expect(takeBatch(sized(500, 500), 1000)).toHaveLength(2);
    expect(takeBatch(sized(500, 501), 1000)).toHaveLength(1);
    expect(takeBatch(sized(1, 1, 1, 1), 1000, 3)).toHaveLength(3);
    expect(takeBatch([], 1000)).toEqual([]);
  });

  it("하나가 그 자체로 크면 그것 혼자 간다", () => {
    expect(takeBatch(sized(5000, 10), 1000).map(({ id }) => id)).toEqual([0]);
    expect(takeBatch(sized(10, 5000), 1000).map(({ id }) => id)).toEqual([0]);
  });

  it("앞단이 거절하면 그 묶음의 반으로 줄이고, 그 서버만 기억한다", () => {
    expect(pushBatchBytes("https://a")).toBe(256 * 1024);
    halveBatches("https://a", sized(600, 400));
    expect(pushBatchBytes("https://a")).toBe(500);
    expect(pushBatchBytes("https://b")).toBe(PUSH_BATCH_BYTES);
    halveBatches("https://a", sized(1));
    expect(pushBatchBytes("https://a")).toBe(1);
  });

  it("가리킴을 받는 것을 먼저, 모르는 종류는 끝에, 지운 것은 그 뒤에 거꾸로 싣는다", () => {
    const order = pushOrder([
      entry("workspaces", "w"),
      entry("새 종류", "x"),
      entry("hosts", "h1"),
      entry("hosts", "h-지움", true),
      entry("secrets", "s-지움", true),
      entry("hosts", "h2"),
      entry("secrets", "s"),
      entry("changes", "c"),
      entry("groups", "g"),
    ]);
    expect(order.map(({ kind, record }) => `${kind}:${record.id}`)).toEqual([
      "changes:c",
      "secrets:s",
      "groups:g",
      "hosts:h1",
      "hosts:h2",
      "workspaces:w",
      "새 종류:x",
      "hosts:h-지움",
      "secrets:s-지움",
    ]);
  });

  it("UTF-8 바이트로 센다", () => {
    for (const text of ["", "abc", "é", "한글", "😀", "a한😀\n\"", "\ud800"]) {
      expect(utf8ByteLength(text)).toBe(new TextEncoder().encode(text).length);
    }
    expect(sentBytes({ 이름: "한" })).toBe(new TextEncoder().encode('{"이름":"한"}').length + 1);
  });
});
