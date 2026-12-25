import { describe, expect, it } from "vitest";
import {
  changedFields,
  dropExpiredChanges,
  listChangeSets,
  mergeWithChanges,
  rebaseChanges,
  stamped,
  unrecordedChange,
  withChange,
  writtenByOldApp,
  type ChangeLog,
  type RecordChange,
} from "@shared";

// 볼트 이력의 규칙 — 데스크톱과 폰, 개인과 팀이 함께 쓴다.

const at = (minute: number) => new Date(Date.UTC(2026, 11, 24, 10, minute)).toISOString();

interface Host {
  id: string;
  kind: string;
  label: string;
  hostname: string;
  port: number;
  username: string;
  favorite?: boolean | null;
  authType?: string;
  secretRef?: string | null;
  notes?: { text: string } | null;
  createdAt: string;
  updatedAt: string;
}

const web: Host = {
  id: "web",
  kind: "ssh",
  label: "web",
  hostname: "10.0.0.1",
  port: 22,
  username: "ubuntu",
  createdAt: "2026-01-01T00:00:00.123Z",
  updatedAt: "2026-01-01T00:00:00.123Z",
};

/** 이력을 아는 앱의 저장 — 레코드와 그 변경. */
function save(before: Host, patch: Partial<Host>, minute: number, set = `save-${minute}`): [Host, RecordChange] {
  const after = stamped({ ...before, ...patch, updatedAt: at(minute) });
  return [after, { set, time: at(minute), fields: changedFields("hosts", before, after)! }];
}

/** 이력을 모르는 앱(1.9.15)의 저장 — 들고 있던 판에서 고치고, 모르는 필드(메모)는 뺀다. */
function saveInOldApp(before: Host, patch: Partial<Host>, minute: number): Host {
  const { notes: _unknown, ...known } = before;
  return { ...known, ...patch, updatedAt: at(minute) };
}

function merge(received: Host | null, local: Host | null, changes: RecordChange[]): Host {
  return mergeWithChanges("hosts", received, local, changes)!.record;
}

describe("바뀐 필드", () => {
  it("비운 값끼리는 같다", () => {
    expect(changedFields("hosts", { ...web, favorite: null }, { ...web, favorite: false })).toBeNull();
    expect(changedFields("hosts", { ...web, tags: [] }, web)).toBeNull();
    expect(changedFields("hosts", web, { ...web, port: 2222 })).toEqual({ port: [22, 2222] });
  });

  it("인증 방식과 자격 증명은 함께 적는다", () => {
    const before = { ...web, authType: "password", secretRef: "secret:1" };
    expect(changedFields("hosts", before, { ...before, authType: "agent" })).toEqual({
      authType: ["password", "agent"],
      secretRef: ["secret:1", "secret:1"],
    });
  });

  it("이 기기에만 뜻이 있는 필드는 적지 않는다", () => {
    expect(changedFields("knownHosts", { id: "k", lastSeenAt: at(0) }, { id: "k", lastSeenAt: at(1) })).toBeNull();
  });
});

describe("이력에 더하기", () => {
  it("같은 저장에서 두 번 고치면 하나로 합친다", () => {
    const first: RecordChange = { set: "a", time: at(1), fields: { port: [22, 2222] } };
    const second: RecordChange = { set: "a", time: at(1), fields: { port: [2222, 3333], label: ["web", "web2"] } };
    expect(withChange("hosts", [first], second)).toEqual([
      { set: "a", time: at(1), fields: { port: [22, 3333], label: ["web", "web2"] } },
    ]);
    const undone: RecordChange = { set: "a", time: at(1), fields: { port: [2222, 22] } };
    expect(withChange("hosts", [first], undone)).toEqual([]);
  });

  it("90일이 지나면 필드마다 마지막 변경만 남긴다", () => {
    const day = (days: number) => new Date(Date.UTC(2026, 0, 1 + days)).toISOString();
    const port = (days: number, was: number, now: number): RecordChange => ({
      set: `p${days}`,
      time: day(days),
      fields: { port: [was, now] },
    });
    let changes: RecordChange[] = [];
    changes = withChange("hosts", changes, port(0, 22, 23));
    changes = withChange("hosts", changes, port(1, 23, 24));
    changes = withChange("hosts", changes, { set: "l", time: day(200), fields: { label: ["a", "b"] } });
    expect(changes.map((change) => change.set)).toEqual(["l", "p1"]);
  });

  it("비밀번호의 이전 값은 90일이 지나면 남기지 않는다", () => {
    const old: RecordChange = { set: "s", time: "2026-01-01T00:00:00.000Z", fields: { secret: [{ password: "x" }, null] } };
    const next: RecordChange = { set: "t", time: at(0), fields: { secret: [{ password: "y" }, null] } };
    expect(withChange("secrets", [old], next)).toEqual([next]);
  });

  it("앱이 알아낸 값은 마지막 것만 남긴다", () => {
    const seen = (minute: number, was: string, now: string): RecordChange => ({
      set: `s${minute}`,
      time: at(minute),
      fields: { awsState: [was, now] },
    });
    expect(withChange("hosts", [seen(1, "running", "stopped")], seen(2, "stopped", "running"))).toHaveLength(1);
  });
});

describe("기간이 지난 이력 치우기", () => {
  const now = Date.parse(at(0));
  const days = (count: number) => new Date(now - count * 24 * 60 * 60 * 1000).toISOString();
  const log = (id: string, changes: RecordChange[], kind: ChangeLog["kind"] = "hosts"): ChangeLog => ({
    id,
    kind,
    recordId: "web",
    deviceId: id,
    changes,
    updatedAt: changes[0]?.time ?? days(1),
  });
  const port = (age: number, was: number, to: number): RecordChange => ({
    set: `p${age}`,
    time: days(age),
    fields: { port: [was, to] },
  });

  it("90일이 지난 것은 어느 기기가 남긴 것이든 필드마다 마지막 변경만 남긴다", () => {
    const left = log("a", [port(100, 23, 24), port(200, 21, 22)]);
    const right = log("b", [port(150, 22, 23)]);
    expect(dropExpiredChanges([left, right, log("c", [port(10, 24, 25)])], true, now)).toEqual([
      { ...left, changes: [], updatedAt: new Date(Date.parse(left.updatedAt) + 1).toISOString() },
      { ...right, changes: [], updatedAt: new Date(Date.parse(right.updatedAt) + 1).toISOString() },
    ]);
    const [kept] = dropExpiredChanges([left, right], true, now);
    expect(kept!.changes.map((change) => change.set)).toEqual(["p100"]);
  });

  it("치울 것이 없으면 줄을 건드리지 않는다", () => {
    expect(dropExpiredChanges([log("a", [port(1, 22, 23), port(80, 21, 22)]), log("b", [port(100, 20, 21)])], true, now)).toHaveLength(1);
    expect(dropExpiredChanges([log("a", [port(1, 22, 23), port(80, 21, 22)])], true, now)).toEqual([]);
    expect(dropExpiredChanges([log("a", [port(300, 21, 22)])], true, now)).toEqual([]);
  });

  it("지운 레코드와 예전 비밀번호는 90일이 지나면 하나도 남기지 않는다", () => {
    const removed: RecordChange = { set: "d", time: days(91), deleted: { id: "web" } };
    expect(dropExpiredChanges([log("a", [removed, port(100, 21, 22)])], false, now)[0]!.changes).toEqual([]);
    expect(dropExpiredChanges([log("a", [{ ...removed, time: days(89) }, port(100, 21, 22)])], false, now)[0]!.changes).toHaveLength(1);
    const secret: RecordChange = { set: "s", time: days(91), fields: { password: ["x", "y"] } };
    expect(dropExpiredChanges([log("a", [secret], "secrets")], true, now)[0]!.changes).toEqual([]);
  });
});

describe("합치기", () => {
  it("두 기기가 저마다 다른 필드를 고치면 둘 다 남고, 같은 필드면 나중 것이 남는다", () => {
    const [pc, pcChange] = save(web, { port: 2222, label: "web2" }, 1);
    const [phone, phoneChange] = save(web, { username: "admin", label: "web3" }, 2);
    // 서버에는 나중에 고친 폰의 레코드가 있다.
    const onPc = merge(phone, pc, [pcChange, phoneChange]);
    const onPhone = merge(phone, phone, [pcChange, phoneChange]);
    expect(onPc).toMatchObject({ port: 2222, username: "admin", label: "web3" });
    expect(onPhone).toEqual(onPc);
    // 합친 것을 다시 받으면 더 올릴 것이 없다.
    expect(mergeWithChanges("hosts", onPc, onPhone, [pcChange, phoneChange])).toMatchObject({ changed: false });
  });

  it("먼저 고친 쪽이 나중에 올려도 남는다", () => {
    const [offline, offlineChange] = save(web, { port: 2222 }, 1);
    const [online, onlineChange] = save(web, { label: "web2" }, 5);
    expect(merge(online, offline, [offlineChange, onlineChange])).toMatchObject({ port: 2222, label: "web2" });
  });

  it("이력에 없는 값을 받으면 그대로 둔다 — 그 변경을 적은 줄이 아직 안 왔다", () => {
    const [first, firstChange] = save(web, { port: 2222 }, 1);
    const [second] = save(first, { port: 3333 }, 2);
    expect(mergeWithChanges("hosts", second, first, [firstChange])).toEqual({ record: second, changed: false, adopted: null });
  });

  it("이력을 알기 전의 버전에서 못 올린 채 업데이트한 수정은 서버의 옛 내용에 지지 않는다", () => {
    const edited = { ...web, label: "고친 이름", updatedAt: at(5) };
    const onServer = { ...web, updatedAt: at(1) };
    expect(mergeWithChanges("hosts", onServer, edited, [])).toEqual({ record: edited, changed: true, adopted: null });
    // 그사이 다른 기기가 다른 필드를 고쳤으면 둘 다 남는다.
    const [other, otherChange] = save(web, { port: 2222 }, 2);
    expect(merge(other, edited, [otherChange])).toMatchObject({ label: "고친 이름", port: 2222 });
  });

  it("이력만 받아도 합친다 — 그 레코드는 나중 것에 밀려 서버가 받지 않았다", () => {
    const [, offlineChange] = save(web, { port: 2222 }, 1);
    const [online, onlineChange] = save(web, { label: "web2" }, 5);
    const merged = merge(null, online, [onlineChange, offlineChange]);
    expect(merged).toMatchObject({ port: 2222, label: "web2" });
    expect(Date.parse(merged.updatedAt)).toBe(Date.parse(at(5)) + 1);
  });

  it("레코드보다 나중의 변경은 그 레코드가 올 때까지 합치지 않는다", () => {
    const [ahead, change] = save(web, { port: 2222 }, 1);
    expect(mergeWithChanges("hosts", null, web, [change])).toEqual({ record: web, changed: false, adopted: null });
    expect(mergeWithChanges("hosts", ahead, web, [change])).toEqual({ record: ahead, changed: false, adopted: null });
  });
});

describe("못 올린 내 수정 다시 얹기(폰)", () => {
  const rebase = (received: Host, local: Host, mine: RecordChange[]) => rebaseChanges("hosts", received, local, mine);

  it("내가 고치지 않은 필드는 받은 것을, 고친 필드는 내 것을 쓴다", () => {
    const [mine, change] = save(web, { port: 2222, label: "phone" }, 5);
    const [theirs] = save(web, { username: "admin", label: "pc" }, 1);
    const rebased = rebase(theirs, mine, [change]);
    expect(rebased).toMatchObject({ port: 2222, label: "phone", username: "admin", updatedAt: at(5) });
    expect(writtenByOldApp(rebased)).toBe(false);
  });

  it("받은 것이 더 나중이면 그쪽이 고치지 않은 필드에만 내 것을 얹는다", () => {
    const [mine, change] = save(web, { port: 2222, label: "phone" }, 1);
    const [theirs, theirChange] = save(web, { label: "pc" }, 5);
    const rebased = rebase(theirs, mine, [change]);
    expect(rebased).toMatchObject({ port: 2222, label: "pc" });
    // 이력을 다 가진 데스크톱이 합친 것과 시각까지 같다.
    expect(rebased).toEqual(merge(null, theirs, [change, theirChange]));
  });

  it("함께 바뀌는 필드는 한쪽만 얹지 않는다", () => {
    const signIn = { ...web, authType: "password", secretRef: "secret:a" };
    const [mine, change] = save(signIn, { authType: "privateKey", secretRef: "secret:mine" }, 1);
    const [theirs] = save(signIn, { secretRef: "secret:theirs" }, 5);
    expect(rebase(theirs, mine, [change])).toEqual(theirs);
  });

  it("얹을 것이 없으면 받은 것 그대로다", () => {
    const [theirs] = save(web, { label: "pc" }, 5);
    expect(rebase(theirs, web, [])).toEqual(theirs);
  });

  it("이력을 모르는 앱이 빠뜨린 메모는 이 기기의 것으로 두되, 그 앱의 레코드라는 표시는 건드리지 않는다", () => {
    const [saved] = save(web, { notes: { text: "메모" } }, 1);
    const received = saveInOldApp(saved, { username: "admin" }, 5);
    const kept = rebase(received, saved, []);
    expect(kept).toEqual({ ...received, notes: { text: "메모" } });
    expect(writtenByOldApp(kept)).toBe(true);
  });
});

describe("이력을 모르는 앱(1.9.15)과 섞일 때", () => {
  const [saved, change] = save(web, { port: 2222, label: "web2", notes: { text: "메모" } }, 1);

  it("그 앱이 쓴 레코드를 알아본다", () => {
    expect(writtenByOldApp(saved)).toBe(false);
    expect(writtenByOldApp(saveInOldApp(saved, {}, 2))).toBe(true);
    expect(writtenByOldApp(web)).toBe(true);
  });

  it("옛 판에서 고쳐 올려도 그 앱이 고친 필드만 바뀐다", () => {
    const received = saveInOldApp(web, { favorite: true, username: "admin" }, 5);
    const merged = mergeWithChanges("hosts", received, saved, [change])!;
    expect(merged.record).toMatchObject({
      port: 2222,
      label: "web2",
      notes: { text: "메모" },
      favorite: true,
      username: "admin",
    });
    expect(merged.changed).toBe(true);
    expect(merged.adopted).toMatchObject({ time: at(5), fields: { favorite: [null, true], username: ["ubuntu", "admin"] } });
    // 대신 적은 뒤에는 다시 적지 않는다.
    expect(mergeWithChanges("hosts", received, saved, [change, merged.adopted!])!.adopted).toBeNull();
  });

  it("최신 판에서 일부러 되돌린 값은 받아들인다", () => {
    const received = saveInOldApp(saved, { port: 22 }, 5);
    expect(merge(received, saved, [change])).toMatchObject({ port: 22, label: "web2", notes: { text: "메모" } });
  });

  it("별표를 켰다가 바로 꺼도 꺼진 대로 남는다", () => {
    const on = saveInOldApp(saved, { favorite: true }, 5);
    const first = mergeWithChanges("hosts", on, saved, [change])!;
    // 합친 것을 받기 전에 다시 껐다 — 들고 있던 판은 그대로다.
    const off = saveInOldApp(saved, { favorite: false }, 6);
    const second = mergeWithChanges("hosts", off, first.record, [change, first.adopted!])!;
    expect(second.record.favorite ?? false).toBe(false);
  });

  it("그 앱이 모르는 필드를 빼고 같은 시각으로 올려도, 새로 받은 기기에서 메모가 보인다", () => {
    const { notes: _dropped, ...wiped } = saved;
    expect(merge(wiped, null, [change]).notes).toEqual({ text: "메모" });
  });

  it("메모를 아는 버전이 이력 없이 고친 메모는 받아들인다", () => {
    const received = { ...web, notes: { text: "새 메모" }, updatedAt: at(5) };
    expect(merge(received, { ...web, notes: { text: "예전 메모" } }, []).notes).toEqual({ text: "새 메모" });
  });

  it("메모가 빠진 레코드를 이력을 아는 앱이 다시 올려도 메모는 이력에서 돌아온다", () => {
    const withNotes = { ...web, notes: { text: "예전 메모" } };
    const [edited, notesChange] = save(withNotes, { notes: { text: "메모" } }, 1);
    const { notes: _lost, ...rest } = edited;
    const [resaved, portChange] = save(rest, { port: 2222 }, 5);
    expect(merge(resaved, null, [portChange, notesChange])).toMatchObject({ notes: { text: "메모" }, port: 2222 });
  });

  it("이력이 없던 레코드의 메모도 지운 것으로 보지 않는다", () => {
    const noted = { ...web, notes: { text: "예전 메모" } };
    expect(merge(saveInOldApp(noted, { port: 2222 }, 5), noted, [])).toMatchObject({
      port: 2222,
      notes: { text: "예전 메모" },
    });
  });
});

describe("이력 없이 바뀐 것", () => {
  it("받은 쪽이 대신 적고, 고친 기기의 이력이 오면 그것만 보인다", () => {
    const before = { id: "s", label: "disk", command: "df", updatedAt: at(0) };
    const change = unrecordedChange("snippets", "s", at(3), before, { ...before, command: "df -h", updatedAt: at(3) }, [])!;
    expect(change.fields).toEqual({ command: ["df", "df -h"] });
    const log = (id: string, deviceId: string, changes: RecordChange[]): ChangeLog => ({
      id,
      kind: "snippets",
      recordId: "s",
      deviceId,
      changes,
      updatedAt: at(3),
    });
    // 두 기기가 저마다 대신 적어도 하나만 보인다.
    expect(listChangeSets([log("1", "a", [change]), log("2", "b", [change])])).toHaveLength(1);
    const own: RecordChange = { set: "own", time: at(3), by: { agent: "Codex" }, fields: { command: ["df", "df -h"] } };
    expect(listChangeSets([log("1", "a", [change]), log("3", "c", [own])]).map((set) => set.set)).toEqual(["own"]);
    expect(unrecordedChange("snippets", "s", at(3), before, null, [own])).toBeNull();
  });
});

describe("보기", () => {
  it("한 번에 저장한 것을 묶고, 별표만 바뀐 것은 빼고, 새것부터 보인다", () => {
    const log = (kind: ChangeLog["kind"], recordId: string, changes: RecordChange[]): ChangeLog => ({
      id: `${kind}-${recordId}`,
      kind,
      recordId,
      deviceId: "mac",
      changes,
      updatedAt: at(9),
    });
    const sets = listChangeSets([
      log("hosts", "web", [
        { set: "b", time: at(5), fields: { groupName: ["prod", "production"], favorite: [null, true] } },
        { set: "a", time: at(1), fields: { favorite: [null, true] } },
      ]),
      log("groups", "g", [{ set: "b", time: at(5), fields: { path: ["prod", "production"], name: ["prod", "production"] } }]),
      log("hosts", "old", [{ set: "c", time: at(8), deleted: { id: "old", label: "old" } }]),
    ]);
    expect(sets.map((set) => [set.set, set.records.length])).toEqual([
      ["c", 1],
      ["b", 2],
    ]);
    // 묶음 안의 순서는 줄이 놓인 순서와 상관없이 같다.
    expect(sets[1].records.map((record) => record.kind)).toEqual(["groups", "hosts"]);
    expect(sets[1].records[1].fields).toEqual({ groupName: ["prod", "production"] });
  });
});
