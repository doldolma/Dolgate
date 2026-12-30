import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERSONAL_VAULT_ID, type OwnLog } from "@shared";
import former from "./fixtures/logs-1.10.1.json";
import { adoptFormerLogs } from "./former-logs";
import { LogFiles } from "./log-files";
import { createTestLogs, vaultsWith } from "./vaults.test-support";

const TEAM = "22222222-2222-4222-8222-222222222222";
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), "logs-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const own = (id: string): OwnLog => ({ queue: [{ id, createdAt: "2026-12-30T00:00:00.000Z", body: { v: 1, record: { id } } as never }], shared: null, clearedAt: null });

describe("로그 파일", () => {
  it("볼트마다 둘로 나눠 두고, 다시 열면 그대로다", () => {
    const files = new LogFiles(path.join(directory, "logs"));
    expect(files.list()).toEqual([]);
    files.save(PERSONAL_VAULT_ID, "own", own("가"));
    files.save(TEAM, "own", own("나"));
    files.save(TEAM, "received", { from: 1, to: 2, whole: true, lines: [], devices: {}, replays: {} });
    const again = new LogFiles(path.join(directory, "logs"));
    expect(again.list().sort()).toEqual([PERSONAL_VAULT_ID, TEAM].sort());
    expect(again.load(PERSONAL_VAULT_ID)).toEqual({ own: own("가") });
    expect(again.load(TEAM)).toMatchObject({ own: own("나"), received: { to: 2 } });
    again.remove(TEAM, "received");
    expect(again.load(TEAM)).toEqual({ own: own("나") });
    again.remove(TEAM);
    expect(again.list()).toEqual([PERSONAL_VAULT_ID]);
  });

  it("깨진 파일은 없는 것으로 보고, 쓸 수 없어도 던지지 않는다", () => {
    const files = new LogFiles(directory);
    writeFileSync(path.join(directory, `${TEAM}.own.json`), "{깨짐");
    expect(files.load(TEAM)).toEqual({});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mkdirSync(path.join(directory, `${PERSONAL_VAULT_ID}.own.json.tmp`));
    expect(() => files.save(PERSONAL_VAULT_ID, "own", own("가"))).not.toThrow();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("옛 앱의 로그 옮기기", () => {
  type FormerFiles = Record<string, unknown>;
  const put = (files: FormerFiles) => {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
      writeFileSync(path.join(directory, name), JSON.stringify(content));
    }
  };
  const progress = former["personal-history/backfill.json"].logs;
  const adopt = (deviceId = "this-device") => {
    const files = new LogFiles(path.join(directory, "logs"));
    return { files, uploadedEpoch: adoptFormerLogs(directory, files, deviceId) };
  };

  it("1.10.1 이 못 올린 줄을 그 이름표로 옮겨, 서버에 한 번만 남는다", () => {
    put(former);
    const { files } = adopt();
    const queued = (vaultId: string) => files.load(vaultId).own!.queue.map(({ id, body }) => [id, body.record.id, body.phase]);
    const formerLines = (name: "team-history/events-outbox.json" | "personal-history/events-outbox.json", vaultId: string) =>
      (former[name].teams as Record<string, Array<{ eventId: string; body: { phase: string; record: { id: string } } }>>)[vaultId].map(({ eventId, body }) => [eventId, body.record.id, body.phase]);
    expect(queued(TEAM)).toEqual(formerLines("team-history/events-outbox.json", TEAM));
    expect(queued(PERSONAL_VAULT_ID)).toEqual(formerLines("personal-history/events-outbox.json", PERSONAL_VAULT_ID));
    // 새 앱이 같은 일에 붙이는 이름표도 같다.
    const vaults = vaultsWith({}, { [TEAM]: { hosts: [{ id: "team-host", kind: "ssh", label: "h" }] } });
    const logs = createTestLogs(vaults);
    logs.open(files);
    const [first] = files.load(TEAM).own!.queue;
    logs.note(first.body.record);
    logs.close();
    expect(files.load(TEAM).own!.queue.map(({ id }) => id)).toEqual(queued(TEAM).map(([id]) => id));
  });

  it("지운 때와 어디까지 올렸나를 옮기고, 옛 파일은 지운다. 받은 줄은 다시 받는다", () => {
    put(former);
    const { files, uploadedEpoch } = adopt();
    expect(files.load(PERSONAL_VAULT_ID)).toMatchObject({
      own: { clearedAt: former["personal-history/remote-events.json"].clearedAt, shared: { epoch: 3, through: progress.cursor, done: true } },
    });
    expect(files.load(PERSONAL_VAULT_ID)).not.toHaveProperty("received");
    expect(uploadedEpoch).toBeNull();
    for (const name of Object.keys(former)) expect(existsSync(path.join(directory, name))).toBe(false);
    // 다시 켜면 옮길 것이 없다.
    const before = files.load(PERSONAL_VAULT_ID);
    expect(adopt().files.load(PERSONAL_VAULT_ID)).toEqual(before);
  });

  it("옛 앱이 올리다 만 자리부터 이어 올린다", () => {
    const at = (minute: number) => new Date(Date.parse("2026-12-20T00:00:00.000Z") + minute * 60_000).toISOString();
    const records = [1, 2, 3].map((minute) => ({ id: `일 ${minute}`, level: "info", category: "audit", message: "", metadata: null, createdAt: at(minute) }) as never);
    put({ "personal-history/backfill.json": { version: 1, logs: { epoch: 3, deviceId: "this-device", cursor: `${at(2)}\0일 2`, done: false }, replays: { epoch: 3, deviceId: "this-device", done: true } } });
    const { files, uploadedEpoch } = adopt();
    expect(uploadedEpoch).toBe(3);
    const vaults = vaultsWith();
    vaults.personal.settings.setHistory({ enabled: true, excludedDeviceIds: [] });
    const logs = createTestLogs(vaults, { records: () => records });
    logs.open(files);
    expect(logs.link(PERSONAL_VAULT_ID)!.log.next(1024 * 1024, 3)!.items.map(({ line }) => line.body.record.id)).toEqual(["일 3"]);
  });

  it("다른 기기의 자리는 쓰지 않는다", () => {
    put({ "personal-history/backfill.json": { version: 1, logs: { ...progress }, replays: { epoch: 3, deviceId: "다른 기기", done: true } } });
    const { files, uploadedEpoch } = adopt("새 설치");
    expect([files.list(), uploadedEpoch]).toEqual([[], null]);
  });

  it("옛 앱으로 되돌렸다 다시 올려도 두 앱이 남긴 줄이 모두 있다", () => {
    put(former);
    const { files } = adopt();
    files.save(TEAM, "own", { ...files.load(TEAM).own!, queue: [...files.load(TEAM).own!.queue, ...own("새 앱의 줄").queue] });
    put(former);
    adopt();
    expect(files.load(TEAM).own!.queue.map(({ body }) => body.record.id)).toEqual(["팀 접속", "팀 접속", "새 앱의 줄"]);
  });

  it("옛 파일이 없거나 깨졌으면 아무것도 하지 않는다", () => {
    expect(adopt().files.list()).toEqual([]);
    mkdirSync(path.join(directory, "team-history"), { recursive: true });
    writeFileSync(path.join(directory, "team-history", "events-outbox.json"), "{깨짐");
    expect(adopt().files.list()).toEqual([]);
    expect(readdirSync(path.join(directory, "logs"))).toEqual([]);
  });

  it("녹화 올리기의 상태와 캐시는 그대로 둔다", () => {
    put({ ...former, "team-history/replay-uploads.json": { version: 1, recordings: [] } });
    adopt();
    expect(JSON.parse(readFileSync(path.join(directory, "team-history", "replay-uploads.json"), "utf8"))).toEqual({ version: 1, recordings: [] });
  });
});
