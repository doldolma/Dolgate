import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openTeamEventBody,
  type ActivityLogRecord,
  type PersonalHistorySettingsRecord,
  type TeamActivityBody,
} from "@shared";

// 개인 기록 동기화 — 가짜 서버 하나에 기기 둘(서비스 둘)을 붙여 실제 봉인·풀기로 왕복한다.

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => os.tmpdir()), getVersion: vi.fn(() => "1.9.16-test"), isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
}));

const { PersonalHistoryService, withLocalHostname } = await import("./personal-history-service");
type Service = InstanceType<typeof PersonalHistoryService>;

const KEY = Buffer.alloc(32, 9).toString("base64");
const HISTORY_LIMITS = {
  enabled: true,
  eventMaxCount: 100_000,
  replayMaxCount: 10_000,
  replayMaxBytes: 10 * 1024 * 1024,
  replayMaxBytesPerRecording: 1024 * 1024,
  segmentMaxBytes: 1024 * 1024,
};

interface StoredEvent {
  seq: number;
  id: string;
  source: "app";
  authorUserId: string;
  authorEmail: string;
  createdAt: string;
  receivedAt: string;
  payload: string;
}

/** /me/history 의 기록 쪽과 녹화 상태 묻기만 흉내 낸다. */
class FakeHistoryServer {
  events: StoredEvent[] = [];
  replays = new Map<string, { recordingId: string; state: string; segmentCount: number }>();
  appendCalls = 0;
  supported = true;

  api = {
    getServerInfo: vi.fn(),
    appendTeamEvents: vi.fn(async (_lease: unknown, owner: string, events: Array<{ id: string; createdAt: string; payload: string }>) => {
      expect(owner).toBe("personal");
      this.appendCalls += 1;
      let accepted = 0;
      for (const event of events) {
        if (this.events.some((stored) => stored.id === event.id)) continue;
        this.events.push({
          seq: this.events.length + 1,
          id: event.id,
          source: "app",
          authorUserId: "user-1",
          authorEmail: "me@example.com",
          createdAt: event.createdAt,
          receivedAt: event.createdAt,
          payload: event.payload,
        });
        accepted += 1;
      }
      return accepted;
    }),
    listTeamEvents: vi.fn(async (_lease: unknown, owner: string, query: { before?: number; after?: number; limit?: number }) => {
      expect(owner).toBe("personal");
      const limit = query.limit ?? 100;
      if (query.after) {
        return this.events.filter((event) => event.seq > query.after!).slice(0, limit);
      }
      return [...this.events]
        .filter((event) => !query.before || event.seq < query.before)
        .sort((left, right) => right.seq - left.seq)
        .slice(0, limit);
    }),
    listTeamReplays: vi.fn(async (_lease: unknown, owner: string, query: { ids?: string[] }) => {
      expect(owner).toBe("personal");
      return (query.ids ?? []).flatMap((id) => {
        const replay = this.replays.get(id);
        return replay
          ? [{ ...replay, authorUserId: "user-1", authorEmail: "", lastSegment: replay.segmentCount - 1, totalBytes: 0, createdAt: "", lastActivityAt: "", viewable: true }]
          : [];
      });
    }),
  };

  serverInfo = {
    read: vi.fn(async () =>
      this.supported
        ? { kind: "info" as const, info: { serverVersion: "test", capabilities: { history: HISTORY_LIMITS } } as never }
        : { kind: "info" as const, info: { serverVersion: "old", capabilities: {} } as never },
    ),
    peek: vi.fn(() => null),
    invalidate: vi.fn(),
    clear: vi.fn(),
  };

  bodies(): TeamActivityBody[] {
    return this.events.map((event) =>
      openTeamEventBody<TeamActivityBody>(Buffer.from(KEY, "base64"), "personal", event.id, event.payload),
    );
  }
}

interface Device {
  service: Service;
  logs: ActivityLogRecord[];
  settings: { current: PersonalHistorySettingsRecord | null };
  saved: PersonalHistorySettingsRecord[];
  changed: ReturnType<typeof vi.fn>;
  epoch: { value: number };
  /** 서비스가 보는 지금(ms). */
  now: { value: number };
  timers: Array<{ callback: () => void; delayMs: number; cancelled: boolean }>;
  /** 1분 아래로 걸린 타이머(대기열 보내기·백필)를 다 돌린다. 받기 주기(1분)는 돌리지 않는다. */
  runTimers(): Promise<void>;
  directory: string;
}

let tempDirs: string[] = [];

function makeDevice(
  server: FakeHistoryServer,
  deviceId: string,
  options: { name?: string; settings?: { current: PersonalHistorySettingsRecord | null }; replays?: unknown } = {},
): Device {
  const directory = mkdtempSync(path.join(os.tmpdir(), "dolgate-personal-history-"));
  tempDirs.push(directory);
  const settings = options.settings ?? { current: null };
  const saved: PersonalHistorySettingsRecord[] = [];
  const logs: ActivityLogRecord[] = [];
  const changed = vi.fn();
  const epoch = { value: 3 };
  const now = { value: Date.parse("2026-12-10T00:00:00.000Z") };
  const timers: Device["timers"] = [];
  const context = () => ({
    userId: "user-1",
    serverUrl: "https://sync.example.com/",
    accessToken: "access",
    vaultKeyBase64: KEY,
    vaultEpoch: epoch.value,
  });
  const service = new PersonalHistoryService({
    api: server.api as never,
    auth: {
      getState: () => ({ status: "authenticated" }),
      getVaultStatus: () => "unlocked",
      captureSyncContext: context,
      isSyncContextCurrent: (candidate: { vaultEpoch: number | null }) => candidate.vaultEpoch === epoch.value,
    } as never,
    serverInfo: server.serverInfo as never,
    getSettings: () => settings.current,
    saveSettings: (next) => {
      settings.current = next;
      saved.push(next);
    },
    device: { id: deviceId, name: options.name ?? deviceId, platform: "darwin" },
    listLocalLogs: () => [...logs].sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
    replays: options.replays as never,
    onChanged: changed,
    now: () => new Date(now.value),
    setTimer: (callback, delayMs) => {
      const timer = { callback, delayMs, cancelled: false };
      timers.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
  });
  service.setTeamResolver((metadata) => (metadata?.hostId === "team-host" ? "team-1" : null));
  const runTimers = async () => {
    for (let round = 0; round < 50; round += 1) {
      const due = timers.filter((timer) => !timer.cancelled && timer.delayMs < 60_000);
      if (due.length === 0) {
        break;
      }
      for (const timer of due) {
        timer.cancelled = true;
        timer.callback();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      await service.pull();
    }
  };
  return { service, logs, settings, saved, changed, epoch, now, timers, runTimers, directory };
}

function enabledSettings(overrides: Partial<PersonalHistorySettingsRecord> = {}): PersonalHistorySettingsRecord {
  return { id: "personal-history", enabled: true, excludedDeviceIds: [], updatedAt: "2026-12-01T00:00:00.000Z", ...overrides };
}

let counter = 0;
function line(overrides: Partial<ActivityLogRecord> & { metadata?: Record<string, unknown> | null } = {}): ActivityLogRecord {
  counter += 1;
  const createdAt = new Date(Date.UTC(2026, 11, 1, 0, 0, counter)).toISOString();
  return {
    id: `0b0c0d0e-0000-4000-8000-${String(counter).padStart(12, "0")}`,
    level: "info",
    category: "audit",
    message: `line ${counter}`,
    metadata: null,
    createdAt,
    ...overrides,
  } as ActivityLogRecord;
}

function sessionLine(status: string, metadata: Record<string, unknown> = {}): ActivityLogRecord {
  return line({
    kind: "session-lifecycle",
    category: "session",
    metadata: {
      sessionId: "s1",
      hostId: "host-1",
      hostLabel: "box",
      title: "box",
      connectionKind: "ssh",
      connectedAt: "2026-12-01T00:00:00.000Z",
      status,
      ...metadata,
    },
  });
}

beforeEach(() => {
  counter = 0;
});

afterEach(() => {
  for (const directory of tempDirs) {
    rmSync(directory, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe("PersonalHistoryService — 올리기", () => {
  it("켜져 있으면 개인 줄을 잠가 올리고, 팀 볼트 줄·팀 문구는 올리지 않는다", async () => {
    const server = new FakeHistoryServer();
    const device = makeDevice(server, "device-a", { settings: { current: enabledSettings() } });
    device.service.activate(device.directory);
    await device.runTimers();

    device.service.mirror(line({ message: "personal" }));
    device.service.mirror(line({ message: "team host", metadata: { hostId: "team-host" } }));
    device.service.mirror(line({ message: "team note", messageKey: "teams.connectionsClosed.log" }));
    await device.service.flushBeforeQuit(1000);

    const bodies = server.bodies();
    expect(bodies.map((body) => body.record.message)).toEqual(["personal"]);
    expect(bodies[0]!.device).toEqual({ id: "device-a", name: "device-a", platform: "darwin" });
  });

  it("MCP 작업 줄은 받을 때와 끝날 때를 따로 올려, 먼저 나간 시작 줄 뒤에도 결과가 간다", async () => {
    const server = new FakeHistoryServer();
    const device = makeDevice(server, "device-a", { settings: { current: enabledSettings() } });
    device.service.activate(device.directory);
    await device.runTimers();

    const started = line({
      kind: "mcp-operation",
      category: "mcp",
      metadata: { operationId: "op", tool: "run_command", agent: "claude", hostId: "host-1", label: "box", status: "running", state: "queued", startedAt: 1 },
    });
    device.service.mirror(started);
    await device.service.flushBeforeQuit(1000);
    device.service.mirror({
      ...started,
      metadata: { ...(started.metadata as object), status: "closed", state: "succeeded", endedAt: 2 },
      updatedAt: "2026-12-02T00:00:00.000Z",
    });
    await device.service.flushBeforeQuit(1000);

    expect(server.bodies().map((body) => [body.phase, (body.record.metadata as { state: string }).state])).toEqual([
      ["start", "queued"],
      ["end", "succeeded"],
    ]);
  });

  it("꺼져 있거나 이 기기가 빠졌으면 올리지 않는다", async () => {
    const server = new FakeHistoryServer();
    const off = makeDevice(server, "device-a", { settings: { current: enabledSettings({ enabled: false }) } });
    off.service.activate(off.directory);
    off.service.mirror(line());
    await off.service.flushBeforeQuit(1000);

    const excluded = makeDevice(server, "device-b", {
      settings: { current: enabledSettings({ excludedDeviceIds: ["device-b"] }) },
    });
    excluded.service.activate(excluded.directory);
    excluded.service.mirror(line());
    await excluded.service.flushBeforeQuit(1000);

    expect(server.events).toEqual([]);
  });

  it("로컬 터미널 줄에는 그 컴퓨터의 호스트명을 싣는다", async () => {
    const server = new FakeHistoryServer();
    const device = makeDevice(server, "device-a", { name: "work-mac", settings: { current: enabledSettings() } });
    device.service.activate(device.directory);
    await device.runTimers();

    device.service.mirror(
      line({
        kind: "session-lifecycle",
        metadata: { hostId: "local-terminal", hostLabel: "Local Terminal", status: "closed", sessionId: "s", title: "t", connectionKind: "local", connectedAt: "x" },
      }),
    );
    await device.service.flushBeforeQuit(1000);

    expect(server.bodies()[0]!.record.metadata).toMatchObject({ localHostname: "work-mac" });
  });

  it("개인 기록을 모르는 서버면 쌓아 두지 않는다", async () => {
    const server = new FakeHistoryServer();
    server.supported = false;
    const device = makeDevice(server, "device-a", { settings: { current: enabledSettings() } });
    device.service.activate(device.directory);
    device.service.mirror(line());
    await device.service.flushBeforeQuit(1000);

    expect(server.appendCalls).toBe(0);
    expect((await device.service.getState()).available).toBe(false);
  });
});

describe("PersonalHistoryService — 백필", () => {
  it("켜면 이 기기의 로컬 기록을 오래된 것부터 올리고, 실시간과 같은 ID 라 다시 켜도 두 번 쌓이지 않는다", async () => {
    const server = new FakeHistoryServer();
    const device = makeDevice(server, "device-a", { settings: { current: null } });
    const ended = sessionLine("closed", { recordingId: "rec-1" });
    device.logs.push(line({ message: "first" }), ended, line({ message: "team", metadata: { hostId: "team-host" } }));
    device.service.activate(device.directory);

    device.service.setEnabled(true);
    await device.runTimers();
    await device.service.flushBeforeQuit(1000);

    // 오래된 것부터(ended 가 먼저 만들어졌다).
    expect(server.bodies().map((body) => body.record.message)).toEqual([ended.message, "first"]);
    // 끝난 접속은 끝 줄 하나다.
    expect(server.bodies()[0]!.phase).toBe("end");

    // 끄고 다시 켠다 — 같은 줄을 다시 넣지만 서버에는 더 쌓이지 않는다.
    device.service.setEnabled(false);
    device.service.setEnabled(true);
    await device.runTimers();
    await device.service.flushBeforeQuit(1000);
    expect(server.events).toHaveLength(2);
  });

  it("빠졌다가 다시 켜진 기기는 그동안의 로컬 기록부터 이어 올린다", async () => {
    const server = new FakeHistoryServer();
    const device = makeDevice(server, "device-a", { settings: { current: enabledSettings() } });
    device.logs.push(line({ message: "before" }));
    device.service.activate(device.directory);
    await device.runTimers();
    await device.service.flushBeforeQuit(1000);

    device.service.setDeviceExcluded("device-a", true);
    const missed = line({ message: "while excluded" });
    device.logs.push(missed);
    device.service.mirror(missed);
    await device.service.flushBeforeQuit(1000);
    expect(server.bodies().map((body) => body.record.message)).toEqual(["before"]);

    device.service.setDeviceExcluded("device-a", false);
    await device.runTimers();
    await device.service.flushBeforeQuit(1000);
    expect(server.bodies().map((body) => body.record.message)).toEqual(["before", "while excluded"]);
  });

  it("볼트 세대가 바뀌면(동기화 암호 재설정) 백필을 다시 한다", async () => {
    const server = new FakeHistoryServer();
    const device = makeDevice(server, "device-a", { settings: { current: enabledSettings() } });
    device.logs.push(line({ message: "kept locally" }));
    device.service.activate(device.directory);
    await device.runTimers();
    await device.service.flushBeforeQuit(1000);
    expect(server.events).toHaveLength(1);

    // 서버가 개인 기록을 지웠고 세대가 올랐다.
    server.events = [];
    device.epoch.value = 4;
    device.service.kick();
    await device.runTimers();
    await device.service.flushBeforeQuit(1000);

    expect(server.bodies().map((body) => body.record.message)).toEqual(["kept locally"]);
  });

  it("큰 기록은 묶음으로 나눠 넣는다(대기열에 한 번에 다 넣지 않는다)", async () => {
    const server = new FakeHistoryServer();
    const device = makeDevice(server, "device-a", { settings: { current: enabledSettings() } });
    for (let index = 0; index < 1_200; index += 1) {
      device.logs.push(line({ message: `bulk ${index}` }));
    }
    device.service.activate(device.directory);
    await device.runTimers();
    await device.service.flushBeforeQuit(5000);
    await device.runTimers();
    await device.service.flushBeforeQuit(5000);
    await device.runTimers();
    await device.service.flushBeforeQuit(5000);

    expect(server.events).toHaveLength(1_200);
    const messages = server.bodies().map((body) => body.record.message);
    expect(messages[0]).toBe("bulk 0");
    expect(messages[1_199]).toBe("bulk 1199");
  });
});

describe("PersonalHistoryService — 받기와 합치기", () => {
  async function twoDevices() {
    const server = new FakeHistoryServer();
    const shared = { current: enabledSettings() as PersonalHistorySettingsRecord | null };
    const a = makeDevice(server, "device-a", { name: "mac-a", settings: shared });
    const b = makeDevice(server, "device-b", { name: "mac-b", settings: shared });
    a.service.activate(a.directory);
    b.service.activate(b.directory);
    await a.runTimers();
    await b.runTimers();
    return { server, a, b, shared };
  }

  it("다른 기기의 개인 줄을 받아 로컬 기록에 합친다 — 내 줄은 받지 않고, 같은 기록이면 로컬 것", async () => {
    const { a, b } = await twoDevices();
    const mine = line({ message: "a's own" });
    a.logs.push(mine);
    a.service.mirror(mine);
    // 이 컴퓨터의 줄뿐이면 이름을 싣지 않는다.
    expect(a.service.mergeForDisplay(a.logs)).toEqual([mine]);
    const theirs = line({ message: "b's line" });
    b.service.mirror(theirs);
    await a.service.flushBeforeQuit(1000);
    await b.service.flushBeforeQuit(1000);

    await a.service.pull();
    const merged = a.service.mergeForDisplay(a.logs);

    expect(merged.map((record) => record.message).sort()).toEqual(["a's own", "b's line"]);
    // 섞이면 줄마다 어느 컴퓨터의 것인지 싣는다.
    expect(merged.map((record) => [record.message, record.deviceName]).sort()).toEqual([
      ["a's own", "mac-a"],
      ["b's line", "mac-b"],
    ]);
    expect(a.changed).toHaveBeenCalled();
  });

  it("진행 중이던 접속이 끝나면 같은 줄이 끝난 상태로 바뀐다", async () => {
    const { a, b } = await twoDevices();
    const started = sessionLine("connected");
    b.service.mirror(started);
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();
    expect(a.service.mergeForDisplay([]).map((record) => (record.metadata as { status: string }).status)).toEqual([
      "connected",
    ]);

    b.service.mirror({ ...started, metadata: { ...(started.metadata as object), status: "closed" }, updatedAt: "2026-12-02T00:00:00.000Z" });
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();

    const merged = a.service.mergeForDisplay([]);
    expect(merged).toHaveLength(1);
    expect((merged[0]!.metadata as { status: string }).status).toBe("closed");
  });

  it("다른 기기 접속 줄의 Replay 는 서버에 올라온 녹화가 있어야 켜진다", async () => {
    const { server, a, b } = await twoDevices();
    const recordingId = "7e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
    const other = "8e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
    b.service.mirror(sessionLine("closed", { recordingId, hasReplay: true }));
    b.service.mirror(sessionLine("closed", { recordingId: other, hasReplay: true }));
    await b.service.flushBeforeQuit(1000);
    server.replays.set(recordingId, { recordingId, state: "ended", segmentCount: 3 });

    await a.service.pull();
    const byRecording = new Map(
      a.service.mergeForDisplay([]).map((record) => [(record.metadata as { recordingId: string }).recordingId, record.metadata]),
    );

    expect(byRecording.get(recordingId)).toMatchObject({ hasReplay: true, replaySource: "personal" });
    // b 의 로컬에는 녹화가 있지만 서버에는 아직 없다 — 열 수 없다.
    expect(byRecording.get(other)).toMatchObject({ hasReplay: false, replaySource: "personal" });
  });

  it("다른 기기의 접속이 끝나 녹화가 올라오면 다음 받기에서 Replay 가 켜진다 — 없다고 본 상태를 오래 붙들지 않는다", async () => {
    const { server, a, b } = await twoDevices();
    const recordingId = "9e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
    const live = sessionLine("connected", { recordingId, hasReplay: true });
    b.service.mirror(live);
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();
    // 진행 중 — 아직 올라온 구간이 없다.
    expect(a.service.mergeForDisplay([])[0]!.metadata).toMatchObject({ hasReplay: false });

    // 접속이 끝나고 녹화가 올라왔다. 끝 줄을 받는 받기에서 녹화 상태를 다시 묻는다.
    b.service.mirror({ ...live, metadata: { ...(live.metadata as object), status: "closed" }, updatedAt: "2026-12-02T00:00:00.000Z" });
    await b.service.flushBeforeQuit(1000);
    server.replays.set(recordingId, { recordingId, state: "ended", segmentCount: 1 });
    await a.service.pull();

    expect(a.service.mergeForDisplay([])[0]!.metadata).toMatchObject({ status: "closed", hasReplay: true });
  });

  it("최근 줄의 녹화는 줄이 그대로여도 받을 때마다 다시 묻는다(올리기가 끝 줄보다 늦을 수 있다)", async () => {
    const { server, a, b } = await twoDevices();
    const recordingId = "ae0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b";
    b.service.mirror(line({ kind: "session-lifecycle", createdAt: new Date(a.now.value).toISOString(), metadata: { hostId: "host-1", status: "closed", recordingId } }));
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();
    expect(a.service.mergeForDisplay([])[0]!.metadata).toMatchObject({ hasReplay: false });

    server.replays.set(recordingId, { recordingId, state: "ended", segmentCount: 2 });
    a.now.value += 31_000;
    await a.service.pull();

    expect(a.service.mergeForDisplay([])[0]!.metadata).toMatchObject({ hasReplay: true });
  });

  it("로컬 터미널 줄은 그 기기의 호스트명으로 가른다 — 이 기기의 옛 줄도 같은 모양이다", async () => {
    const { a, b } = await twoDevices();
    const local = (status: string) =>
      line({ kind: "session-lifecycle", metadata: { hostId: "local-terminal", hostLabel: "Local Terminal", status, sessionId: "s", title: "t", connectionKind: "local", connectedAt: "x" } });
    b.service.mirror(local("closed"));
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();

    const oldLocal = local("closed");
    const merged = a.service.mergeForDisplay([oldLocal]);
    const hostnames = merged.map((record) => (record.metadata as { localHostname?: string }).localHostname).sort();
    expect(hostnames).toEqual(["mac-a", "mac-b"]);
    expect(withLocalHostname(line({ message: "x" }), "mac-a").metadata).toBeNull();
  });

  it("계정에서 끄면 받은 것을 지우고 로컬 기록만 보인다", async () => {
    const { a, b, shared } = await twoDevices();
    b.service.mirror(line({ message: "b's line" }));
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();
    expect(a.service.mergeForDisplay([])).toHaveLength(1);

    shared.current = enabledSettings({ enabled: false, updatedAt: "2026-12-05T00:00:00.000Z" });
    a.service.onSettingsChanged();

    expect(a.service.mergeForDisplay([])).toEqual([]);
    expect(existsSync(path.join(a.directory, "personal-history", "remote-events.json"))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(a.directory, "personal-history", "remote-events.json"), "utf8")).lines).toEqual([]);
  });

  it("기록을 지우면 그 전에 만든 다른 기기 줄은 다시 받지 않는다", async () => {
    const { server, a, b } = await twoDevices();
    b.service.mirror(line({ message: "old" }));
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();
    a.service.clearRemote();
    expect(a.service.mergeForDisplay([])).toEqual([]);

    // 처음부터 다시 받아도(캐시를 잃어도) 지운 때 전의 줄은 넣지 않는다.
    server.events = server.events.map((event) => ({ ...event }));
    await a.service.pull();
    expect(a.service.mergeForDisplay([])).toEqual([]);

    const fresh = line({ message: "new", createdAt: new Date(Date.now() + 60_000).toISOString() });
    b.service.mirror(fresh);
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();
    expect(a.service.mergeForDisplay([]).map((record) => record.message)).toEqual(["new"]);
  });

  it("볼트 세대가 바뀌면 받은 것을 비우고 처음부터 다시 받는다", async () => {
    const { server, a, b } = await twoDevices();
    b.service.mirror(line({ message: "before reset" }));
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();
    expect(a.service.mergeForDisplay([])).toHaveLength(1);

    server.events = [];
    a.epoch.value = 4;
    await a.service.pull();

    expect(a.service.mergeForDisplay([])).toEqual([]);
  });

  it("다른 기기 줄은 앱을 다시 켜도(캐시 파일) 남고, 받은 데부터 이어 받는다", async () => {
    const { server, a, b } = await twoDevices();
    b.service.mirror(line({ message: "first" }));
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();
    a.service.deactivate();

    a.service.activate(a.directory);
    expect(a.service.mergeForDisplay([]).map((record) => record.message)).toEqual(["first"]);
    server.api.listTeamEvents.mockClear();
    b.service.mirror(line({ message: "second" }));
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();

    expect(server.api.listTeamEvents.mock.calls[0]![2]).toMatchObject({ after: 1 });
    expect(a.service.mergeForDisplay([]).map((record) => record.message).sort()).toEqual(["first", "second"]);
  });
});

describe("PersonalHistoryService — 설정과 기기 목록", () => {
  it("켜고 끄는 시각은 앞의 값보다 늘 뒤다 — 다른 기기의 시계가 앞서 있어도 이 고침이 이긴다", () => {
    const server = new FakeHistoryServer();
    const device = makeDevice(server, "device-a", {
      settings: { current: enabledSettings({ updatedAt: "2999-01-01T00:00:00.000Z" }) },
    });
    device.service.activate(device.directory);

    device.service.setEnabled(false);

    expect(device.saved.at(-1)).toMatchObject({ enabled: false, updatedAt: "2999-01-01T00:00:00.001Z" });
  });

  it("기기 목록 — 이 기기, 줄을 남긴 기기, 줄이 없어도 제외된 기기", async () => {
    const server = new FakeHistoryServer();
    const shared = { current: enabledSettings({ excludedDeviceIds: ["device-gone"] }) as PersonalHistorySettingsRecord | null };
    const a = makeDevice(server, "device-a", { name: "mac-a", settings: shared });
    const b = makeDevice(server, "device-b", { name: "mac-b", settings: shared });
    a.service.activate(a.directory);
    b.service.activate(b.directory);
    b.service.mirror(line({ message: "b" }));
    await b.service.flushBeforeQuit(1000);
    await a.service.pull();

    const state = await a.service.getState();

    expect(state).toMatchObject({ available: true, enabled: true, uploading: true, currentDeviceId: "device-a" });
    expect(state.devices.map((device) => [device.id, device.name, device.current, device.excluded])).toEqual([
      ["device-a", "mac-a", true, false],
      ["device-b", "mac-b", false, false],
      ["device-gone", null, false, true],
    ]);

    a.service.setDeviceExcluded("device-b", true);
    expect(shared.current?.excludedDeviceIds.sort()).toEqual(["device-b", "device-gone"]);
    // b 는 설정을 받으면 올리기를 멈춘다.
    b.service.onSettingsChanged();
    b.service.mirror(line({ message: "after exclusion" }));
    await b.service.flushBeforeQuit(1000);
    expect(server.bodies().map((body) => body.record.message)).toEqual(["b"]);
  });
});

describe("PersonalHistoryService — 예전 녹화 올리기", () => {
  function candidate(id: string, disconnectedAt: string, sizeBytes: number, extra: Record<string, unknown> = {}) {
    return {
      recordingId: id,
      hostId: "host-1",
      teamId: null,
      sizeBytes,
      replayDirectoryPath: "/replays",
      startMeta: {
        sessionId: "s",
        hostId: "host-1",
        hostLabel: "box",
        title: "box",
        connectionDetails: null,
        connectionKind: "ssh",
        connectedAt: disconnectedAt,
        initialCols: 80,
        initialRows: 24,
      },
      end: { disconnectedAt, durationMs: 1000 },
      ...extra,
    };
  }

  it("최신 것들을 한도 안에서 골라, 서버에 없는 것만 오래된 것부터 하나씩 넘긴다", async () => {
    const server = new FakeHistoryServer();
    const ids = ["10000000-0000-4000-8000-000000000001", "10000000-0000-4000-8000-000000000002", "10000000-0000-4000-8000-000000000003", "10000000-0000-4000-8000-000000000004", "10000000-0000-4000-8000-000000000005"];
    // 최신부터: 5, 4, 3, 2, 1. 한도 10MB — 5·4·3 까지 넣으면 9MB, 2 를 더하면 넘는다. 4 는 서버에 이미 다 갔다. 팀 녹화는 뺀다.
    const candidates = [
      candidate(ids[4]!, "2026-12-05T00:00:00.000Z", 3 * 1024 * 1024),
      candidate(ids[3]!, "2026-12-04T00:00:00.000Z", 3 * 1024 * 1024),
      candidate("20000000-0000-4000-8000-000000000009", "2026-12-04T00:00:00.000Z", 1, { teamId: "team-1" }),
      candidate(ids[2]!, "2026-12-03T00:00:00.000Z", 3 * 1024 * 1024),
      candidate(ids[1]!, "2026-12-02T00:00:00.000Z", 3 * 1024 * 1024),
      candidate(ids[0]!, "2026-12-01T00:00:00.000Z", 1),
    ];
    server.replays.set(ids[3]!, { recordingId: ids[3]!, state: "ended", segmentCount: 2 });
    let pending = false;
    const enqueued: Array<{ recordingId: string; backfill: boolean; teamId: string }> = [];
    const uploads = {
      enqueueFinished: vi.fn((input: { recordingId: string; backfill: boolean; teamId: string }) => {
        enqueued.push(input);
        pending = true;
        return true;
      }),
      hasPendingBackfill: vi.fn(() => pending),
      forgetTeam: vi.fn(),
      kick: vi.fn(),
    };
    const device = makeDevice(server, "device-a", {
      settings: { current: enabledSettings() },
      replays: { listFinishedRecordings: () => candidates, uploads },
    });
    device.service.activate(device.directory);
    await device.runTimers();
    await device.service.runReplayBackfill();

    expect(enqueued.map((entry) => entry.recordingId)).toEqual([ids[2]]);
    expect(enqueued[0]).toMatchObject({ backfill: true, teamId: "personal" });

    // 하나를 다 보냈다 — 다음 것을 넣는다.
    pending = false;
    device.service.onReplayFinished({ teamId: "personal", backfill: true });
    await device.runTimers();
    await device.service.runReplayBackfill();
    expect(enqueued.map((entry) => entry.recordingId)).toEqual([ids[2], ids[4]]);

    pending = false;
    await device.service.runReplayBackfill();
    // 더 없다 — 이 세대에서는 끝났다.
    expect(enqueued).toHaveLength(2);
    expect(JSON.parse(readFileSync(path.join(device.directory, "personal-history", "backfill.json"), "utf8")).replays).toMatchObject({
      done: true,
      epoch: 3,
    });
  });

  it("이 기기가 빠지면 기다리던 녹화 올리기를 버린다", async () => {
    const server = new FakeHistoryServer();
    const uploads = {
      enqueueFinished: vi.fn(() => true),
      hasPendingBackfill: vi.fn(() => false),
      forgetTeam: vi.fn(),
      kick: vi.fn(),
    };
    const shared = { current: enabledSettings() as PersonalHistorySettingsRecord | null };
    const device = makeDevice(server, "device-a", {
      settings: shared,
      replays: { listFinishedRecordings: () => [], uploads },
    });
    device.service.activate(device.directory);

    device.service.setDeviceExcluded("device-a", true);

    expect(uploads.forgetTeam).toHaveBeenCalledWith("personal");
    expect(device.service.openUploadAccess()).toBeNull();
    expect(device.service.openAccess()).not.toBeNull();
  });
});
