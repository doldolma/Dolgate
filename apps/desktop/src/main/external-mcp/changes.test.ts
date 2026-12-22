import { describe, expect, it } from "vitest";
import { CHANGE_LIMIT, changesOf, listChange, textOf } from "./changes";

describe("바뀐 칸 기록", () => {
  it("값을 읽을 글로 줄이고, 빈 값은 없는 것으로 본다", () => {
    expect(textOf(undefined)).toBeNull();
    expect(textOf(null)).toBeNull();
    expect(textOf("  ")).toBeNull();
    expect(textOf(22)).toBe("22");
    expect(textOf(false)).toBe("false");
    expect(textOf(["a", null, "b"])).toBe("a, b");
    expect(textOf([])).toBeNull();
    expect(textOf({ type: "command", command: "cd /srv" })).toBe('{"type":"command","command":"cd /srv"}');
    // 비밀값처럼 보이는 것은 가리고, 긴 값은 줄인다.
    expect(textOf("mysql -p'hunter22' -e 'select 1'")).not.toContain("hunter22");
    const long = textOf("x".repeat(1000))!;
    expect(long.length).toBeLessThanOrEqual(240);
    expect(long.endsWith("…")).toBe(true);
  });

  it("만들면 넣은 칸, 고치면 달라진 칸만 전·후로, 지우면 있던 칸을 적는다", () => {
    expect(changesOf(null, { label: "db", hostname: "db.internal", tags: [] })).toEqual([
      { field: "label", after: "db" },
      { field: "hostname", after: "db.internal" },
    ]);
    expect(
      changesOf(
        { label: "web", port: 22, groupName: "prod" },
        { label: "web", port: 2222, groupName: null },
      ),
    ).toEqual([
      { field: "port", before: "22", after: "2222" },
      { field: "groupName", before: "prod" },
    ]);
    expect(changesOf({ label: "deploy", keyword: null }, null)).toEqual([{ field: "label", before: "deploy" }]);
    // keys 를 주면 그 칸만 그 순서로.
    expect(changesOf(null, { b: "2", a: "1", c: "3" }, { keys: ["a", "b"] })).toEqual([
      { field: "a", after: "1" },
      { field: "b", after: "2" },
    ]);
  });

  it("비밀 칸과, 가려진 부분만 바뀐 칸은 값 없이 바뀐 것만 적는다", () => {
    expect(
      changesOf({ password: "old" }, { password: "new" }, { secrets: new Set(["password"]) }),
    ).toEqual([{ field: "password", secret: true }]);
    // 환경 변수는 이름만 보인다 — 값만 바뀌면 보일 글이 같다.
    const names = (value: unknown) =>
      Array.isArray(value) ? textOf(value.map((entry) => (entry as { key: string }).key)) : null;
    expect(
      changesOf(
        { env: [{ key: "TOKEN", value: "abc" }] },
        { env: [{ key: "TOKEN", value: "xyz" }] },
        { views: { env: names } },
      ),
    ).toEqual([{ field: "env", secret: true }]);
    expect(
      changesOf(null, { env: [{ key: "TOKEN", value: "abc" }] }, { views: { env: names } }),
    ).toEqual([{ field: "env", after: "TOKEN" }]);
  });

  it("한 작업에 적는 칸 수를 넘기지 않는다", () => {
    const many = Object.fromEntries(Array.from({ length: CHANGE_LIMIT + 10 }, (_, i) => [`f${i}`, i + 1]));
    expect(changesOf(null, many)).toHaveLength(CHANGE_LIMIT);
  });

  it("목록 칸은 이름을 이어 적고, 없으면 적지 않는다", () => {
    expect(listChange("hosts", ["web", "db"], "before")).toEqual([{ field: "hosts", before: "web, db" }]);
    expect(listChange("groups", [], "after")).toEqual([]);
  });
});
