import { describe, expect, it } from "vitest";
import {
  changedFields,
  dropExpiredChanges,
  listChangeSets,
  withChange,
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

describe("1.10.1 앱이 대신 적은 줄", () => {
  it("여러 기기가 적었어도 하나만 보이고, 고친 기기의 이력이 있으면 그것만 보인다", () => {
    const fields = { command: ["df", "df -h"] as [unknown, unknown] };
    const written: RecordChange = { set: `old:s:${at(3)}`, time: at(3), base: 0, fields };
    const own: RecordChange = { set: "own", time: at(3), by: { agent: "Codex" }, fields };
    const log = (id: string, deviceId: string, changes: RecordChange[]): ChangeLog => ({
      id,
      kind: "snippets",
      recordId: "s",
      deviceId,
      changes,
      updatedAt: at(3),
    });
    expect(listChangeSets([log("1", "a", [written]), log("2", "b", [written])])).toHaveLength(1);
    expect(listChangeSets([log("1", "a", [written]), log("3", "c", [own])]).map((set) => set.set)).toEqual(["own"]);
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
