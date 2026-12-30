import { describe, expect, it, vi } from "vitest";
import type { SyncRecord } from "../api";
import type { ChangeLog } from "../vault-changes";
import { openRecord, sealRecord } from "./record-cipher";
import { keyOf, markOf, Vault, VaultReadOnlyError, type StoredVault, type VaultChange, type VaultOptions } from "./vault";

const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const T = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

function openVault(options: VaultOptions & { minute?: number } = {}) {
  const clock = { minute: options.minute ?? 10 };
  const changes: VaultChange[] = [];
  const vault = new Vault({ now: () => Date.parse(T(clock.minute)), onChange: (change) => changes.push(change), ...options });
  /** 서버에서 받았다. 값이 null 이면 지운 표시다. */
  const receive = (kind: string, id: string, at: string, value: object | null) =>
    vault.receive({
      records: [{ kind, id, at, value: value && { id, ...value, updatedAt: at }, mark: `${kind}${id}${at}` }],
      full: false,
      cursor: { revision: 1, epoch: 1 },
    });
  /** 올려 보낸다. */
  const send = (items = vault.pending()) => vault.noteSending(items.map((item) => ({ ...item, sealed: vault.seal(item, KEY) })));
  /** 시각을 뺀 내용. */
  const content = (kind: string, id: string) => {
    const record = vault.get(kind, id);
    if (!record) return null;
    const { id: _id, createdAt: _created, updatedAt: _updated, ...rest } = record;
    return rest;
  };
  return { vault, clock, changes, receive, send, content };
}

describe("볼트 — 받은 그대로 들고 있는다", () => {
  it("모르는 칸과 모르는 종류도 받은 그대로다", () => {
    const { vault, receive } = openVault();
    receive("hosts", "h1", T(1), { label: "가", 새칸: { 안: [1, { 더: true }] } });
    receive("새종류", "n1", T(1), { 무엇: "이든" });
    expect(vault.get("hosts", "h1")).toEqual({ id: "h1", label: "가", 새칸: { 안: [1, { 더: true }] }, updatedAt: T(1) });
    expect(vault.list("새종류")).toEqual([{ id: "n1", 무엇: "이든", updatedAt: T(1) }]);
  });

  it("밖에서 고칠 수 없다", () => {
    const { vault, receive } = openVault();
    receive("hosts", "h1", T(1), { tags: ["가"] });
    const host = vault.get("hosts", "h1") as { tags: string[]; label?: string };
    expect(() => host.tags.push("나")).toThrow();
    expect(() => (host.label = "나")).toThrow();
  });

  it("지운 표시를 받으면 없어지고, 지운 시각은 기억한다", () => {
    const { vault, receive } = openVault();
    receive("hosts", "h1", T(1), { label: "가" });
    receive("hosts", "h1", T(2), null);
    expect(vault.get("hosts", "h1")).toBeNull();
    expect(vault.list("hosts")).toEqual([]);
    expect(vault.record("hosts", "h1")).toMatchObject({ base: null, at: T(2) });
  });

  it("같은 암호문이면 풀 필요가 없다고 답한다", () => {
    const { vault } = openVault();
    const record: SyncRecord = { id: "h1", encrypted_payload: sealRecord({ id: "h1" }, KEY), updated_at: T(1) };
    const again: SyncRecord = { ...record, encrypted_payload: sealRecord({ id: "h1" }, KEY) };
    const gone: SyncRecord = { id: "h2", encrypted_payload: "", updated_at: T(1), deleted_at: T(1) };
    expect(vault.has("hosts", record)).toBe(false);
    vault.receive({
      records: [
        { kind: "hosts", id: "h1", at: T(1), value: { id: "h1" }, mark: markOf(record) },
        { kind: "hosts", id: "h2", at: T(1), value: null, mark: markOf(gone) },
      ],
      full: true,
      cursor: null,
    });
    expect(vault.has("hosts", record)).toBe(true);
    expect(vault.has("hosts", gone)).toBe(true);
    expect(vault.has("hosts", again)).toBe(false);
    expect(vault.has("hosts", { ...record, updated_at: T(2) })).toBe(false);
  });
});

describe("볼트 — 고치기", () => {
  it("만들고, 고치고, 지운다", () => {
    const { vault, content } = openVault();
    vault.put("snippets", "s1", { id: "s1", label: "가" });
    expect(content("snippets", "s1")).toEqual({ label: "가" });
    vault.put("snippets", "s1", { id: "s1", label: "나" });
    expect(content("snippets", "s1")).toEqual({ label: "나" });
    vault.put("snippets", "s1", null);
    expect(content("snippets", "s1")).toBeNull();
    expect(vault.pending()).toEqual([{ kind: "snippets", id: "s1", edit: { after: null, at: expect.any(String) } }]);
  });

  it("내용이 그대로면 아무 일도 없다", () => {
    const { vault, clock, changes, receive } = openVault();
    receive("snippets", "s1", T(1), { label: "가", tags: [] });
    changes.length = 0;
    clock.minute = 20;
    vault.put("snippets", "s1", { id: "s1", label: "가", tags: null, updatedAt: T(20) });
    vault.put("snippets", "없는것", null);
    expect(changes).toEqual([]);
    expect(vault.pending()).toEqual([]);
    expect(vault.get("snippets", "s1")?.updatedAt).toBe(T(1));
  });

  it("뺀 칸은 null 로 적는다 — 안쪽도", () => {
    const { vault, content } = openVault();
    vault.put("hosts", "h1", { id: "h1", label: "가", groupName: "나", startupCommand: { type: "command", command: "ls" } });
    vault.put("hosts", "h1", { id: "h1", label: "가", startupCommand: { type: "snippet", snippetId: "s1" } });
    expect(content("hosts", "h1")).toEqual({
      label: "가",
      groupName: null,
      startupCommand: { type: "snippet", command: null, snippetId: "s1" },
    });
  });

  it("본 것과 고친 것을 주면 내가 고친 칸만 바뀐다", () => {
    const { vault, receive, content } = openVault();
    receive("hosts", "h1", T(1), { label: "가", port: 22, 새칸: "그대로", notes: { text: "메모", 새: 1 } });
    // 폼을 연 뒤 다른 기기가 포트를 바꿨다.
    receive("hosts", "h1", T(2), { label: "가", port: 2222, 새칸: "그대로", notes: { text: "메모", 새: 1 } });
    vault.merge("hosts", "h1", { label: "가", port: 22, notes: { text: "메모" } }, { label: "나", port: 22, notes: { text: "고침" } });
    expect(content("hosts", "h1")).toEqual({ label: "나", port: 2222, 새칸: "그대로", notes: { text: "고침", 새: 1 } });
    expect(vault.merge("hosts", "없는것", {}, { label: "나" })).toBeNull();
  });

  it("시각은 지금이다. 시계가 빠른 기기가 고친 것 위에 고치면 그보다 1ms 뒤다", () => {
    const { vault, clock, receive } = openVault({ minute: 10 });
    receive("snippets", "s1", T(1), { label: "가" });
    vault.put("snippets", "s1", { id: "s1", label: "나" });
    expect(vault.get("snippets", "s1")?.updatedAt).toBe(T(10));
    receive("snippets", "s2", T(60), { label: "가" });
    vault.put("snippets", "s2", { id: "s2", label: "나" });
    expect(vault.get("snippets", "s2")?.updatedAt).toBe(T(60).replace(".000Z", ".001Z"));
    clock.minute = 5;
    vault.put("snippets", "s2", { id: "s2", label: "다" });
    expect(vault.get("snippets", "s2")?.updatedAt).toBe(T(60).replace(".000Z", ".002Z"));
  });

  it("초까지만 돌려주는 옛 서버의 시각은 그 초의 끝으로 본다", () => {
    const { vault, receive } = openVault({ minute: 0 });
    receive("snippets", "s1", "2026-01-01T00:05:07Z", { label: "가" });
    vault.put("snippets", "s1", { id: "s1", label: "나" });
    expect(vault.get("snippets", "s1")?.updatedAt).toBe("2026-01-01T00:05:08.000Z");
  });

  it("호스트와 그룹에는 도장을 찍어 1.10.1 앱이 옛 앱이 쓴 것으로 보지 않게 한다", () => {
    const { vault, receive } = openVault();
    const createdAt = "2026-01-01T00:00:00.123Z";
    const dated = (kind: string) => vault.get(kind, "r1") as unknown as { id: string; createdAt: string; updatedAt: string };
    // 만든 시각의 밀리초 뒤에 붙은 숫자가 고친 시각이다.
    const stampOf = (kind: string) => Number(/\.\d{3}(\d+)Z$/.exec(dated(kind).createdAt)?.[1]);
    for (const kind of ["hosts", "groups", "snippets"]) {
      vault.put(kind, "r1", { id: "r1", createdAt });
    }
    expect(dated("snippets").createdAt).toBe(createdAt);
    for (const kind of ["hosts", "groups"]) {
      expect(stampOf(kind)).toBe(Date.parse(dated(kind).updatedAt));
      expect(Date.parse(dated(kind).createdAt)).toBe(Date.parse(createdAt));
      // 다른 기기의 것과 합쳐 다시 올릴 때도 새 시각으로 찍는다.
      receive(kind, "r1", T(30), { createdAt, label: "그쪽" });
      vault.put(kind, "r1", { ...dated(kind), favorite: true });
      receive(kind, "r1", T(40), { createdAt, label: "그쪽 둘" });
      expect(vault.get(kind, "r1")).toMatchObject({ label: "그쪽 둘", favorite: true });
      expect(stampOf(kind)).toBe(Date.parse(dated(kind).updatedAt));
    }
  });

  it("한 묶음으로 고치면 저장과 알림은 한 번이다. 도중에 던져도 고친 것까지는 저장한다", () => {
    const { vault, changes } = openVault();
    vault.batch(() => {
      vault.put("snippets", "s1", { id: "s1" });
      vault.batch(() => vault.put("snippets", "s2", { id: "s2" }));
    });
    const both = [{ kind: "snippets", id: "s1" }, { kind: "snippets", id: "s2" }];
    expect(changes).toEqual([{ from: "device", touched: both, changed: both }]);
    expect(() =>
      vault.batch(() => {
        vault.put("snippets", "s3", { id: "s3" });
        throw new Error("도중에");
      }),
    ).toThrow("도중에");
    expect(changes).toHaveLength(2);
    vault.batch(() => undefined);
    expect(changes).toHaveLength(2);
  });

  it("고칠 수 있는 채로 있으면 안 올린 것을 버리지 않는다", () => {
    const { vault } = openVault();
    vault.put("hosts", "h1", { id: "h1", label: "나" });
    vault.setWritable(true);
    expect(vault.pending()).toHaveLength(1);
  });

  it("한 묶음에서 만들었다가 지운 것은 바뀐 것으로 알리지 않는다", () => {
    const { vault, changes } = openVault();
    vault.batch(() => {
      vault.put("hosts", "잠깐", { id: "잠깐", label: "가" });
      vault.put("hosts", "잠깐", null);
      vault.put("hosts", "남음", { id: "남음", label: "하나" });
      vault.put("hosts", "남음", { id: "남음", label: "둘" });
    });
    expect(changes).toHaveLength(1);
    expect(changes[0].touched.map(({ id }) => id)).toEqual(["잠깐", "남음"]);
    expect(changes[0].changed.map(({ id }) => id)).toEqual(["남음"]);
  });

  it("글이던 칸이 객체로, 객체이던 칸이 글로 바뀌어도 새 값만 남는다", () => {
    const { vault, receive, content } = openVault();
    receive("hosts", "h1", T(1), { proxy: "ab", auth: { kind: "key", path: "p" } });
    vault.put("hosts", "h1", { id: "h1", proxy: { host: "x" }, auth: "password" });
    expect(content("hosts", "h1")).toEqual({ proxy: { host: "x" }, auth: "password" });
  });

  it("합친 뒤의 기록을 돌려준다. 없는 기록이면 null 이다", () => {
    const { vault, receive } = openVault();
    receive("hosts", "h1", T(1), { label: "가", port: 22 });
    expect(vault.merge("hosts", "h1", { label: "가" }, { label: "나" })).toMatchObject({ label: "나", port: 22 });
    expect(vault.merge("hosts", "없음", {}, { label: "나" })).toBeNull();
  });

  it("시각을 주면 그 시각으로 적는다. 마지막에 쓴 때보다 앞이면 그 바로 뒤다", () => {
    const { vault } = openVault();
    vault.put("snippets", "s1", { id: "s1", label: "가" }, T(3));
    vault.put("snippets", "s1", { id: "s1", label: "나" }, T(4));
    vault.put("snippets", "s1", { id: "s1", label: "다" }, T(2));
    expect(vault.get("snippets", "s1")?.updatedAt).toBe(new Date(Date.parse(T(4)) + 1).toISOString());
  });

  it("보내려는 사이 받은 것으로 끝난 고침을 되살리지 않는다", () => {
    const { vault, receive, send } = openVault();
    vault.put("hosts", "h1", { id: "h1", label: "나" });
    const items = vault.pending();
    receive("hosts", "h1", T(20), { label: "서버" });
    send(items);
    expect(vault.pending()).toEqual([]);
    expect(vault.get("hosts", "h1")).toMatchObject({ label: "서버" });
  });

  it("넣은 값을 함께 쓰지 않는다", () => {
    const { vault, content } = openVault();
    const draft = { id: "s1", tags: ["가"], 없는칸: undefined };
    vault.put("snippets", "s1", draft);
    draft.tags.push("나");
    expect(content("snippets", "s1")).toEqual({ tags: ["가"] });
  });

  it("읽기 전용 볼트는 고칠 수 없다. 읽기 전용이 되면 안 올린 것은 버리고 서버 것을 보인다", () => {
    const { vault, receive, content } = openVault();
    receive("hosts", "h1", T(1), { label: "서버" });
    vault.put("hosts", "h1", { id: "h1", label: "나" });
    vault.put("hosts", "h2", { id: "h2", label: "새것" });
    vault.setWritable(false);
    expect(content("hosts", "h1")).toEqual({ label: "서버" });
    expect(vault.get("hosts", "h2")).toBeNull();
    expect([...vault.stored()].map(({ id }) => id)).toEqual(["h1"]);
    expect(vault.pending()).toEqual([]);
    expect(() => vault.put("hosts", "h1", null)).toThrow(VaultReadOnlyError);
    vault.setWritable(true);
    vault.put("hosts", "h1", null);
    expect(vault.get("hosts", "h1")).toBeNull();
  });
});

describe("볼트 — 내가 고친 것 위에 다른 기기의 것을 받는다", () => {
  const start = { label: "가", port: 22, username: "root", 새칸: 1 };

  it("다른 칸을 고쳤으면 둘 다 남는다", () => {
    const { vault, receive, content } = openVault();
    receive("hosts", "h1", T(1), start);
    vault.put("hosts", "h1", { ...vault.get("hosts", "h1"), label: "나" });
    receive("hosts", "h1", T(5), { ...start, port: 2222, 새칸: 2 });
    expect(content("hosts", "h1")).toEqual({ ...start, label: "나", port: 2222, 새칸: 2 });
    receive("hosts", "h1", T(50), { ...start, port: 2222, 새칸: 2, username: "ubuntu" });
    expect(content("hosts", "h1")).toEqual({ ...start, label: "나", port: 2222, 새칸: 2, username: "ubuntu" });
    expect(vault.pending()).toHaveLength(1);
  });

  it.each([
    ["내가 나중이면 내 것", 5, "나"],
    ["그쪽이 나중이면 그쪽 것", 50, "그쪽"],
  ])("같은 칸을 고쳤으면 나중 것이 남는다 — %s", (_name, minute, want) => {
    const { vault, receive, content } = openVault();
    receive("hosts", "h1", T(1), start);
    vault.put("hosts", "h1", { ...vault.get("hosts", "h1"), label: "나" });
    receive("hosts", "h1", T(minute), { ...start, label: "그쪽" });
    expect(content("hosts", "h1")).toEqual({ ...start, label: want });
    expect(vault.pending()).toHaveLength(want === "나" ? 1 : 0);
  });

  it("짝이 어긋나면 안 되는 칸은 한쪽 것으로 고른다", () => {
    const { vault, receive, content } = openVault();
    receive("hosts", "h1", T(1), { authType: "password", secretRef: "비번" });
    vault.put("hosts", "h1", { ...vault.get("hosts", "h1"), secretRef: "새 비번" });
    receive("hosts", "h1", T(50), { authType: "privateKey", secretRef: "키" });
    expect(content("hosts", "h1")).toEqual({ authType: "privateKey", secretRef: "키" });
  });

  it("내 것이 서버에 들어간 것을 보면 고침을 지운다 — 시각이 달라도 내용으로 안다", () => {
    const { vault, receive, content } = openVault();
    receive("hosts", "h1", T(1), start);
    vault.put("hosts", "h1", { ...vault.get("hosts", "h1"), label: "나" });
    receive("hosts", "h1", "2026-01-01T00:10:00Z", { ...start, label: "나" });
    expect(vault.pending()).toEqual([]);
    expect(content("hosts", "h1")).toEqual({ ...start, label: "나" });
  });

  it("같은 것을 두 번 받아도 달라지지 않는다", () => {
    const { vault, receive } = openVault();
    receive("hosts", "h1", T(1), start);
    vault.put("hosts", "h1", { ...vault.get("hosts", "h1"), label: "나" });
    receive("hosts", "h1", T(5), { ...start, port: 1 });
    const once = [...vault.stored()];
    receive("hosts", "h1", T(5), { ...start, port: 1 });
    expect([...vault.stored()]).toEqual(once);
  });

  it.each([
    ["나는 지우고 그쪽은 먼저 고쳤다 — 지운 채다", null, 5, { label: "그쪽" }, null, 1],
    ["나는 지우고 그쪽은 나중에 고쳤다 — 되살아난다", null, 50, { label: "그쪽" }, { label: "그쪽" }, 0],
    ["나는 고치고 그쪽은 먼저 지웠다 — 내 것이 남는다", { label: "나" }, 5, null, { label: "나" }, 1],
    ["나는 고치고 그쪽은 나중에 지웠다 — 지워진다", { label: "나" }, 50, null, null, 0],
    ["둘 다 지웠다", null, 5, null, null, 0],
  ])("%s", (_name, mine, minute, theirs, want, pending) => {
    const { vault, receive, content } = openVault();
    receive("snippets", "s1", T(1), { label: "가" });
    vault.put("snippets", "s1", mine && { id: "s1", ...mine });
    receive("snippets", "s1", T(minute), theirs);
    expect(content("snippets", "s1")).toEqual(want);
    expect(vault.pending()).toHaveLength(pending);
  });

  it("고친 것을 되돌려도 올릴 것으로 남는다 — 앞서 고친 것이 올라가는 중일 수 있다", () => {
    const { vault, receive, send, content } = openVault();
    receive("snippets", "s1", T(1), { label: "가" });
    vault.put("snippets", "s1", { id: "s1", label: "나" });
    send();
    vault.put("snippets", "s1", { id: "s1", label: "가" });
    expect(vault.pending()).toHaveLength(1);
    // 앞서 올린 것이 돌아왔다.
    receive("snippets", "s1", T(10), { label: "나" });
    expect(content("snippets", "s1")).toEqual({ label: "가" });
    expect(vault.pending()).toHaveLength(1);
  });

  it("올린 것 위에 다른 기기가 고친 것을 받아도, 그 사이 되돌린 것은 되돌린 채다", () => {
    const { vault, clock, receive, send, content } = openVault();
    receive("hosts", "h1", T(1), start);
    vault.put("hosts", "h1", { ...vault.get("hosts", "h1"), label: "나" });
    send();
    clock.minute = 30;
    vault.put("hosts", "h1", { ...vault.get("hosts", "h1"), label: "가" });
    receive("hosts", "h1", T(20), { ...start, label: "나", port: 2222 });
    expect(content("hosts", "h1")).toEqual({ ...start, port: 2222 });
  });

  it("같은 순간에 고친 다른 기기의 것을 내가 올린 것으로 잘못 보지 않는다", () => {
    const { vault, receive, send, content } = openVault();
    receive("hosts", "h1", T(1), start);
    vault.put("hosts", "h1", { ...vault.get("hosts", "h1"), label: "나" });
    send();
    receive("hosts", "h1", T(10), { ...start, port: 2222 });
    expect(content("hosts", "h1")).toEqual({ ...start, label: "나", port: 2222 });
  });
});

describe("볼트 — 서버에 없던 것", () => {
  it("올린 것이 돌아오면 고침을 지운다", () => {
    const { vault, receive, send } = openVault();
    vault.put("snippets", "s1", { id: "s1", label: "가" });
    send();
    expect(vault.pending()).toHaveLength(1);
    receive("snippets", "s1", T(10), { label: "가" });
    expect(vault.pending()).toEqual([]);
  });

  it("올린 뒤 받기 전에 나와 다른 기기가 저마다 고쳐도 둘 다 남는다", () => {
    const { vault, clock, receive, send, content } = openVault();
    vault.put("snippets", "s1", { id: "s1", label: "가", command: "ls", keyword: "k" });
    send();
    clock.minute = 30;
    vault.put("snippets", "s1", { id: "s1", label: "나", command: "ls", keyword: "k" });
    receive("snippets", "s1", T(20), { label: "가", command: "pwd", keyword: null });
    expect(content("snippets", "s1")).toEqual({ label: "나", command: "pwd", keyword: null });
  });

  it("올리는 사이에 고친 것도 무엇을 올렸는지 안다", () => {
    const { vault, clock, receive, send, content } = openVault();
    vault.put("snippets", "s1", { id: "s1", label: "가", command: "ls" });
    const sent = vault.pending();
    clock.minute = 30;
    vault.put("snippets", "s1", { id: "s1", label: "나", command: "ls" });
    send(sent);
    receive("snippets", "s1", T(20), { label: "가", command: "pwd" });
    expect(content("snippets", "s1")).toEqual({ label: "나", command: "pwd" });
  });

  it("두 기기가 같은 것을 만들었으면 나중 것이 통째로 남는다. 모르는 칸은 그대로다", () => {
    const { vault, receive, content } = openVault({ minute: 10 });
    vault.put("mcpHostRules", "host:1", { id: "host:1", access: "block" });
    vault.put("mcpHostRules", "host:2", { id: "host:2", access: "block" });
    receive("mcpHostRules", "host:1", T(5), { access: "ask", 새칸: 1 });
    receive("mcpHostRules", "host:2", T(50), { access: "ask", 새칸: 1 });
    expect(content("mcpHostRules", "host:1")).toEqual({ access: "block", 새칸: 1 });
    expect(content("mcpHostRules", "host:2")).toEqual({ access: "ask", 새칸: 1 });
    expect(vault.pending()).toHaveLength(1);
  });

  it("먼저 있던 다른 기기의 것은 내가 올린 것에서 나온 것이 아니다", () => {
    const { vault, clock, receive, send, content } = openVault({ minute: 10 });
    vault.put("mcpHostRules", "host:1", { id: "host:1", access: "block" });
    send();
    clock.minute = 11;
    receive("mcpHostRules", "host:1", T(5), { access: "ask" });
    expect(content("mcpHostRules", "host:1")).toEqual({ access: "block" });
  });

  it("한 번도 안 올린 것을 지워도 지움을 올린다 — 올리는 중이었을 수 있다", () => {
    const { vault, receive } = openVault();
    vault.put("snippets", "s1", { id: "s1" });
    vault.put("snippets", "s1", null);
    receive("snippets", "s1", T(10), { label: "올라간 것" });
    expect(vault.get("snippets", "s1")).toBeNull();
    expect(vault.pending()).toHaveLength(1);
  });
});

describe("볼트 — 통째로 받는다", () => {
  const full = (vault: Vault, records: Array<[kind: string, id: string, at: string, value: object | null]>) =>
    vault.receive({
      records: records.map(([kind, id, at, value]) => ({ kind, id, at, value: value as Record<string, unknown> | null })),
      full: true,
      cursor: { revision: 9, epoch: 2 },
    });

  it("서버에서 사라진 것은 다시 올린다", () => {
    const { vault, receive, content } = openVault();
    receive("hosts", "h1", T(1), { label: "가", 새칸: 1 });
    receive("hosts", "h2", T(1), { label: "나" });
    receive("hosts", "h3", T(1), null);
    receive("hosts", "h4", T(1), { label: "라" });
    vault.put("hosts", "h2", { id: "h2", label: "고침" });
    vault.put("hosts", "h4", null);
    expect(vault.complete).toBe(false);
    full(vault, [["hosts", "h9", T(3), { id: "h9" }]]);
    expect(vault.complete).toBe(true);
    expect(vault.cursor).toEqual({ revision: 9, epoch: 2 });
    expect(content("hosts", "h1")).toEqual({ label: "가", 새칸: 1 });
    expect(vault.pending().map(({ id, edit }) => [id, edit.at])).toEqual([
      ["h1", T(1)],
      ["h2", T(10)],
    ]);
    expect(vault.record("hosts", "h1")).toMatchObject({ base: null, at: null });
    expect([vault.record("hosts", "h3"), vault.record("hosts", "h4")]).toEqual([null, null]);
  });

  it("읽기 전용이면 서버에 없는 것은 지운다", () => {
    const { vault, receive } = openVault({ writable: false });
    receive("hosts", "h1", T(1), { label: "가" });
    full(vault, []);
    expect(vault.record("hosts", "h1")).toBeNull();
  });

  it("풀지 않고 넘어간 것은 서버에 있는 것이다", () => {
    const { vault, receive } = openVault();
    receive("hosts", "h1", T(1), { label: "가" });
    vault.receive({ records: [], full: true, cursor: null }, new Set(["hosts\0h1"]));
    expect(vault.record("hosts", "h1")).toMatchObject({ at: T(1) });
    expect(vault.pending()).toEqual([]);
  });

  it("바뀐 것만 받았을 때는 거기 없는 것을 건드리지 않는다", () => {
    const { vault, receive } = openVault();
    receive("hosts", "h1", T(1), { label: "가" });
    receive("hosts", "h2", T(1), { label: "나" });
    expect(vault.list("hosts")).toHaveLength(2);
    expect(vault.pending()).toEqual([]);
  });
});

describe("볼트 — 옛 저장본에서 가져온 것", () => {
  const imported = (edit: { after: object | null; at: string }): StoredVault => ({
    cursor: null,
    records: [{ kind: "hosts", id: "h1", base: null, at: null, edit: edit as never }],
  });

  it.each([
    ["안 올린 것이 나중이면 그것이 남고 모르는 칸은 채운다", 5, { label: "안 올린 것", groupName: null, 새칸: 1 }, 1],
    ["서버 것이 나중이면 서버 것이다", 50, { label: "서버", groupName: "가", 새칸: 1 }, 0],
  ])("%s", (_name, minute, want, pending) => {
    const { vault, receive, content } = openVault({
      stored: imported({ after: { id: "h1", label: "안 올린 것", groupName: null }, at: T(10) }),
    });
    expect(content("hosts", "h1")).toEqual({ label: "안 올린 것", groupName: null });
    receive("hosts", "h1", T(minute), { label: "서버", groupName: "가", 새칸: 1 });
    expect(content("hosts", "h1")).toEqual(want);
    expect(vault.pending()).toHaveLength(pending);
  });
});

describe("볼트 — 올릴 모양", () => {
  it("고친 뒤의 기록을 잠그고, 보고 고친 서버 것의 시각을 함께 싣는다", () => {
    const { vault, receive } = openVault();
    receive("snippets", "s1", T(1), { label: "가", 새칸: 1 });
    vault.put("snippets", "s1", { ...vault.get("snippets", "s1"), label: "나" });
    vault.put("snippets", "s2", { id: "s2", label: "새것" });
    const [first, second] = vault.pending().map((item) => vault.seal(item, KEY));
    expect(first).toMatchObject({ id: "s1", updated_at: T(10), base_updated_at: T(1) });
    expect(first).not.toHaveProperty("deleted_at");
    expect(openRecord(first.encrypted_payload, KEY)).toEqual({ id: "s1", label: "나", 새칸: 1, updatedAt: T(10) });
    expect(second).toMatchObject({ id: "s2", updated_at: T(10), base_updated_at: "" });
  });

  it("지움은 시각만 싣는다", () => {
    const { vault, receive } = openVault();
    receive("snippets", "s1", T(1), { label: "가" });
    vault.put("snippets", "s1", null);
    expect(vault.seal(vault.pending()[0], KEY)).toEqual({
      id: "s1",
      encrypted_payload: "",
      updated_at: T(10),
      deleted_at: T(10),
      base_updated_at: T(1),
    });
  });

  it("그 사이 더 나중 것을 받았으면 그보다 뒤로 올린다", () => {
    const { vault, receive } = openVault();
    receive("snippets", "s1", T(1), { label: "가", command: "ls" });
    vault.put("snippets", "s1", { id: "s1", label: "나", command: "ls" });
    receive("snippets", "s1", T(50), { label: "가", command: "pwd" });
    const after = T(50).replace(".000Z", ".001Z");
    const sealed = vault.seal(vault.pending()[0], KEY);
    expect(sealed).toMatchObject({ updated_at: after, base_updated_at: T(50) });
    expect(openRecord(sealed.encrypted_payload, KEY)).toEqual({ id: "s1", label: "나", command: "pwd", updatedAt: after });
  });
});

describe("볼트 — 저장했다 다시 연다", () => {
  it("저장한 것을 읽으면 그대로다. 비밀은 따로 가려 준다", () => {
    const { vault, receive } = openVault();
    receive("hosts", "h1", T(1), { label: "가" });
    vault.put("hosts", "h1", { id: "h1", label: "나" });
    receive("hosts", "h2", T(1), null);
    vault.put("secrets", "secret:1", { secretRef: "secret:1", password: "비번" });
    vault.put("secrets", "secret:1", null);
    receive("secrets", "secret:1", T(1), { password: "서버 비번" });
    receive("changes", "c1", T(1), { kind: "secrets", changes: [] });
    receive("changes", "c2", T(1), { kind: "hosts", changes: [] });
    receive("새종류", "n1", T(1), { 무엇: 1 });
    const stored = JSON.parse(JSON.stringify([...vault.stored()])) as Array<StoredVault["records"][number] & { secret: boolean }>;
    expect(stored.filter(({ secret }) => secret).map(({ kind, id }) => `${kind}/${id}`)).toEqual([
      "secrets/secret:1",
      "changes/c1",
      "새종류/n1",
    ]);
    const again = new Vault({ stored: { cursor: vault.cursor, records: stored.map(({ secret: _secret, ...record }) => record) } });
    expect(again.cursor).toEqual({ revision: 1, epoch: 1 });
    expect(again.pending()).toEqual(vault.pending());
    for (const { kind, id, secret } of stored) {
      expect(again.get(kind, id)).toEqual(vault.get(kind, id));
      expect(again.record(kind, id)).toEqual(vault.record(kind, id));
      expect(vault.isSecret(kind, id)).toBe(secret);
    }
    // 없어진 기록은 비밀이었을 수 있다 — 두 곳에서 다 지운다.
    expect(vault.isSecret("hosts", "없음")).toBe(true);
  });

  it("담으면 판이 바뀐다 — 앞서 만든 목록을 다시 만든다", () => {
    const vault = new Vault();
    const before = vault.version;
    vault.load({ cursor: null, records: [{ kind: "hosts", id: "h1", base: { id: "h1" }, at: T(1) }] });
    expect(vault.version).not.toBe(before);
    const loaded = vault.version;
    vault.put("hosts", "h1", null);
    expect(vault.version).not.toBe(loaded);
  });
});

describe("볼트 — 이력", () => {
  const open = (options: { minute?: number; restore?: true } = {}) => {
    let set = 0;
    const opened = openVault({
      minute: options.minute,
      history: {
        deviceId: () => "맥북",
        save: () => ({ set: `저장 ${(set += 1)}`, by: { email: "me@example.test" }, ...(options.restore && { restore: true }) }),
      },
    });
    const line = (kind: string, id: string) => opened.vault.get("changes", `맥북:${kind}:${id}`) as unknown as ChangeLog | null;
    return { ...opened, line };
  };

  it("고친 칸의 앞뒤 값과 시각·사람을 남긴다. 새로 만든 것은 남기지 않는다", () => {
    const { vault, line } = open();
    vault.put("snippets", "s1", { id: "s1", label: "가", command: "ls" });
    expect(line("snippets", "s1")).toBeNull();
    vault.put("snippets", "s1", { id: "s1", label: "나", command: "ls" });
    const { updatedAt } = vault.get("snippets", "s1") as { updatedAt: string };
    expect(line("snippets", "s1")).toMatchObject({
      kind: "snippets",
      recordId: "s1",
      deviceId: "맥북",
      changes: [{ set: "저장 2", time: updatedAt, by: { email: "me@example.test" }, fields: { label: ["가", "나"] } }],
    });
  });

  it("지우면 지우기 전의 내용을 남긴다. 되살리면 누가 했는지 남긴다", () => {
    const { vault, line } = open({ restore: true });
    vault.put("snippets", "s1", { id: "s1", label: "가" });
    vault.put("snippets", "s1", null);
    vault.put("snippets", "s1", { id: "s1", label: "가" });
    expect(line("snippets", "s1")?.changes.map(({ deleted, restore }) => [(deleted as { label?: string })?.label, restore])).toEqual([
      [undefined, true],
      ["가", true],
      [undefined, true],
    ]);
  });

  it("한 번에 고친 것은 한 묶음이다. 같은 묶음에서 두 번 고치면 하나로 본다", () => {
    const { vault, line } = open();
    vault.batch(() => {
      vault.put("snippets", "s1", { id: "s1", label: "가" });
      vault.put("snippets", "s2", { id: "s2", label: "가" });
    });
    vault.batch(() => {
      vault.put("snippets", "s1", { id: "s1", label: "나" });
      vault.put("snippets", "s1", { id: "s1", label: "다" });
      vault.put("snippets", "s2", { id: "s2", label: "나" });
    });
    expect(line("snippets", "s1")?.changes).toMatchObject([{ set: "저장 2", fields: { label: ["가", "다"] } }]);
    expect(line("snippets", "s2")?.changes).toMatchObject([{ set: "저장 2", fields: { label: ["가", "나"] } }]);
  });

  it("비밀번호는 통째로 두고, 열쇠와 이 기기에만 뜻이 있는 칸은 적지 않는다", () => {
    const { vault, line } = open();
    vault.put("secrets", "secret:1", { secretRef: "secret:1", label: "가", password: "옛" });
    vault.put("secrets", "secret:1", { secretRef: "secret:1", label: "가", password: "새" });
    expect(line("secrets", "secret:1")?.changes[0].fields).toEqual({ secret: [expect.objectContaining({ password: "옛" }), null] });

    vault.put("tailnets", "t1", { id: "t1", label: "가", authKey: "비밀" });
    vault.put("tailnets", "t1", { id: "t1", label: "가", authKey: "새 비밀" });
    expect(line("tailnets", "t1")).toBeNull();
    vault.put("tailnets", "t1", null);
    vault.put("awsProfiles", "a1", { id: "a1", name: "가", accessKeyId: "비밀", secretAccessKey: "비밀" });
    vault.put("awsProfiles", "a1", null);
    expect(JSON.stringify([line("tailnets", "t1"), line("awsProfiles", "a1")])).not.toContain("비밀");
    expect(line("awsProfiles", "a1")?.changes[0].deleted).toMatchObject({ id: "a1", name: "가" });
  });

  it("받은 것은 이력에 적지 않는다. 고친 기기가 적는다", () => {
    const { vault, receive } = open();
    receive("snippets", "s1", T(1), { label: "가" });
    receive("snippets", "s1", T(2), { label: "나" });
    receive("snippets", "s1", T(3), null);
    expect(vault.list("changes")).toEqual([]);
  });

  it("설정처럼 이력이 없는 종류는 적지 않는다", () => {
    const { vault } = open();
    vault.put("preferences", "global-terminal", { id: "global-terminal", globalTerminalThemeId: "system" });
    vault.put("preferences", "global-terminal", null);
    expect(vault.list("changes")).toEqual([]);
  });

  it("줄 하나는 앞단의 본문 한도 안이다 — 오래된 것부터 빼고, 혼자 너무 큰 변경은 적지 않는다", () => {
    const { vault, line } = open();
    vault.put("snippets", "s1", { id: "s1", label: "가", command: "0" });
    for (let time = 1; time <= 30; time += 1) {
      vault.put("snippets", "s1", { id: "s1", label: "가", command: `${time}${"가".repeat(5_000)}` });
    }
    const { changes } = line("snippets", "s1")!;
    expect(changes.length).toBeGreaterThan(10);
    expect(changes[0].fields!.command[1]).toMatch(/^30/);
    expect(new TextEncoder().encode(JSON.stringify(changes)).length).toBeLessThan(400 * 1024);
    vault.put("snippets", "s1", { id: "s1", label: "가", command: "나".repeat(200_000) });
    expect(line("snippets", "s1")!.changes[0].fields!.command[1]).toMatch(/^30/);
    vault.put("snippets", "s2", { id: "s2", label: "가", command: "나".repeat(200_000) });
    vault.put("snippets", "s2", null);
    expect(line("snippets", "s2")).toBeNull();
  });

  it("90일이 지난 변경은 치운다 — 칸마다 마지막 변경은 남긴다", () => {
    const { vault, clock } = open({ minute: 0 });
    vault.put("snippets", "s1", { id: "s1", label: "가" });
    vault.put("snippets", "s1", { id: "s1", label: "나" });
    vault.put("snippets", "s1", { id: "s1", label: "다" });
    vault.put("snippets", "s2", { id: "s2", label: "가" });
    vault.put("snippets", "s2", null);
    clock.minute = 100 * 24 * 60;
    vault.dropExpiredHistory();
    expect((vault.list("changes") as unknown as ChangeLog[]).map(({ recordId, changes }) => [recordId, changes.length])).toEqual([["s1", 1]]);
    const pending = vault.pending().length;
    vault.dropExpiredHistory();
    expect(vault.pending()).toHaveLength(pending);
    // 읽기 전용이면 치우지 않는다. 고칠 수 있는 사람의 기기가 치운다.
    vault.setWritable(false);
    clock.minute = 300 * 24 * 60;
    expect(() => vault.dropExpiredHistory()).not.toThrow();
  });
});

it("고칠 때마다 알림이 한 번씩 온다", () => {
  const onChange = vi.fn();
  const vault = new Vault({ onChange });
  vault.put("snippets", "s1", { id: "s1" });
  vault.put("snippets", "s1", null);
  expect(onChange).toHaveBeenCalledTimes(2);
});

describe("볼트 — 옮겨 오기와 비우기", () => {
  it("옛 저장소의 것을 놓는다 — 올린 것은 서버 것으로, 안 올린 것과 지운 것은 고침으로", () => {
    const { vault, changes } = openVault({ history: { deviceId: () => "기기", save: () => ({}) } });
    vault.adopt([
      { kind: "snippets", id: "올림", value: { id: "올림", label: "가" }, at: T(1), serverAt: T(1) },
      { kind: "snippets", id: "고침", value: { id: "고침", label: "나" }, at: T(3), serverAt: T(2) },
      { kind: "snippets", id: "새것", value: { id: "새것", label: "다" }, at: T(3), serverAt: null },
      { kind: "snippets", id: "지움", value: null, at: T(4), serverAt: T(2) },
    ]);
    expect(vault.list("snippets").map(({ label }) => label)).toEqual(["가", "나", "다"]);
    expect(vault.pending().map(({ id, edit }) => [id, edit.at])).toEqual([["고침", T(3)], ["새것", T(3)], ["지움", T(4)]]);
    expect(vault.list("changes")).toEqual([]);
    expect(changes).toHaveLength(1);
  });

  it("옮겨 온 고침은 서버 것 위에 얹힌다 — 옛 저장소가 버린 칸은 서버 것이 남는다", () => {
    const { vault, receive, content } = openVault();
    vault.adopt([
      { kind: "hosts", id: "나중", value: { id: "나중", label: "옛 앱에서 고침" }, at: T(5), serverAt: T(1) },
      { kind: "hosts", id: "먼저", value: { id: "먼저", label: "옛 앱에서 고침" }, at: T(2), serverAt: T(1) },
    ]);
    receive("hosts", "나중", T(3), { label: "서버", 새칸: "그대로" });
    receive("hosts", "먼저", T(3), { label: "서버", 새칸: "그대로" });
    expect(content("hosts", "나중")).toEqual({ label: "옛 앱에서 고침", 새칸: "그대로" });
    expect(content("hosts", "먼저")).toEqual({ label: "서버", 새칸: "그대로" });
    expect(vault.pending().map(({ id }) => id)).toEqual(["나중"]);
  });

  it("다시 옮겨 와도 더 새것을 덮지 않는다", () => {
    const { vault, receive, content } = openVault();
    receive("snippets", "s1", T(5), { label: "새것" });
    vault.adopt([{ kind: "snippets", id: "s1", value: { id: "s1", label: "옛것" }, at: T(3), serverAt: T(3) }]);
    expect(content("snippets", "s1")).toEqual({ label: "새것" });
    receive("snippets", "s1", T(6), null);
    vault.adopt([{ kind: "snippets", id: "s1", value: { id: "s1", label: "옛것" }, at: T(3), serverAt: T(3) }]);
    expect(vault.get("snippets", "s1")).toBeNull();
    vault.adopt([{ kind: "snippets", id: "s1", value: { id: "s1", label: "더 새것" }, at: T(7), serverAt: null }]);
    expect(content("snippets", "s1")).toEqual({ label: "더 새것" });
    // 이 앱에서 고치고 아직 안 올린 것도 새것이다.
    vault.put("snippets", "s1", { id: "s1", label: "이 앱에서" }, T(9));
    vault.adopt([{ kind: "snippets", id: "s1", value: { id: "s1", label: "옛 앱에서" }, at: T(8), serverAt: null }]);
    expect(content("snippets", "s1")).toEqual({ label: "이 앱에서" });
  });

  it("알던 기록에 옮겨 온 고침은, 다른 기기가 고친 다른 칸과 합쳐진다", () => {
    const { vault, receive, content } = openVault();
    receive("snippets", "s1", T(1), { label: "가", command: "ls" });
    vault.adopt([{ kind: "snippets", id: "s1", value: { id: "s1", label: "옛 앱에서", command: "ls" }, at: T(3), serverAt: T(1) }]);
    receive("snippets", "s1", T(5), { label: "가", command: "df" });
    expect(content("snippets", "s1")).toEqual({ label: "옛 앱에서", command: "df" });
    expect(vault.pending()).toHaveLength(1);
  });

  it("비우면 받은 자리도 처음으로 돌아가고, 다시 올릴 것이 남지 않는다", () => {
    const { vault, receive, changes } = openVault();
    receive("snippets", "s1", T(1), { label: "가" });
    vault.put("snippets", "s2", { id: "s2" });
    vault.receive({ records: [], full: true, cursor: { revision: 7, epoch: 1 } }, new Set([keyOf("snippets", "s1")]));
    changes.length = 0;
    vault.clear();
    expect([...vault.stored()]).toEqual([]);
    expect(vault.cursor).toBeNull();
    expect(vault.complete).toBe(false);
    expect(changes).toMatchObject([{ from: "server", changed: [{ id: "s1" }, { id: "s2" }] }]);
  });

  it("내가 올린 것이 서버에 들어간 것은 저장만 하고 보이는 것은 그대로다", () => {
    const { vault, receive, changes } = openVault();
    vault.put("snippets", "s1", { id: "s1", label: "가" });
    const { at, after } = vault.pending()[0].edit;
    changes.length = 0;
    receive("snippets", "s1", at, after);
    expect(changes).toMatchObject([{ from: "server", touched: [{ id: "s1" }], changed: [] }]);
    receive("snippets", "s1", T(50), { label: "나" });
    expect(changes[1]).toMatchObject({ changed: [{ id: "s1" }] });
  });
});
