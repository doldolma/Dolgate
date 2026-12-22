import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bytesToBase64,
  createServerInfoReader,
  createTeamDek,
  openTeamEventBody,
  sealTeamEventBody,
  type ActivityLogRecord,
  type TeamActivityBody,
} from "@shared";
import { deriveTeamEventId, resolveLogTeamId, TeamHistoryService } from "./team-history-service";
import { closeInterruptedSessions } from "./interrupted-sessions";
import { TeamApi, TeamApiError, type RawTeamEvent, type RawTeamReplay } from "./team-api";

const TEAM = "6f0b6a6e-6b0c-4f43-9a55-2c9b9a2f1e01";
const OTHER_TEAM = "1d3b6c3a-7f0c-4c43-8a55-2c9b9a2f1e02";
const teamDek = createTeamDek();
const teamKeyBase64 = bytesToBase64(teamDek);
const HISTORY = { replayMaxCount: 10, replayMaxBytes: 1 << 20, replayMaxBytesPerRecording: 1 << 18, segmentMaxBytes: 1 << 20 };

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempScope(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "team-history-"));
  directories.push(directory);
  return directory;
}

interface FakeServer {
  events: Map<string, Array<{ id: string; createdAt: string; payload: string }>>;
  fail: Error | null;
  history: typeof HISTORY | null;
  /** 서버 앞 프록시의 본문 한도(바이트). 넘으면 프록시가 413 을 준다. null 이면 없음. */
  proxyLimit: number | null;
  /** 올리기 요청마다 본문 크기와 결과. */
  posts: Array<{ bytes: number; status: number }>;
}

function createHarness(options: { open?: (teamId: string) => boolean } = {}) {
  const server: FakeServer = { events: new Map(), fail: null, history: HISTORY, proxyLimit: null, posts: [] };
  const timers: Array<{ callback: () => void; delayMs: number; cancelled: boolean }> = [];
  const lease = { serverUrl: "https://sync.example.com", accessToken: "t", vaultEpoch: 1, signal: new AbortController().signal, isActive: () => true };
  const api = {
    getServerInfo: vi.fn(async () => ({ capabilities: { teams: { enabled: true, ...(server.history ? { history: server.history } : {}) } } }) as never),
    appendTeamEvents: vi.fn(async (_lease: unknown, teamId: string, events: Array<{ id: string; createdAt: string; payload: string }>) => {
      if (server.fail) {
        throw server.fail;
      }
      const bytes = Buffer.byteLength(JSON.stringify({ events }), "utf8");
      if (server.proxyLimit !== null && bytes > server.proxyLimit) {
        server.posts.push({ bytes, status: 413 });
        // 프록시의 HTML 413 — TeamApi 는 code 를 붙여 던진다(toError).
        throw new TeamApiError(413, "team_request_too_large", "Request Entity Too Large");
      }
      server.posts.push({ bytes, status: 200 });
      const stored = server.events.get(teamId) ?? [];
      let accepted = 0;
      for (const event of events) {
        if (!stored.some((existing) => existing.id === event.id)) {
          stored.push(event);
          accepted += 1;
        }
      }
      server.events.set(teamId, stored);
      return accepted;
    }),
    listTeamEvents: vi.fn(async (): Promise<RawTeamEvent[]> => []),
    listTeamReplays: vi.fn(async (): Promise<RawTeamReplay[]> => []),
  };
  const service = new TeamHistoryService({
    api: api as never,
    openTeamAccess: (teamId) => ((options.open ?? (() => true))(teamId) ? { lease, teamKeyBase64 } : null),
    setTimer: (callback, delayMs) => {
      const timer = { callback, delayMs, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
  });
  service.setTeamResolver((metadata) =>
    metadata?.hostId === "team-host" ? TEAM : metadata?.hostId === "other-team-host" ? OTHER_TEAM : null,
  );
  /** 걸린 타이머를 모두 돌린다(보내기). */
  const runTimers = async () => {
    for (const timer of timers.splice(0)) {
      if (!timer.cancelled) {
        timer.callback();
      }
    }
    await service.flush();
  };
  const sentBodies = (teamId = TEAM) =>
    (server.events.get(teamId) ?? []).map((event) => openTeamEventBody<TeamActivityBody>(teamDek, teamId, event.id, event.payload));
  return { service, server, api, timers, runTimers, sentBodies };
}

function sessionRecord(status: string, overrides: Partial<ActivityLogRecord> = {}): ActivityLogRecord {
  return {
    id: "session-log-1",
    level: "info",
    category: "session",
    kind: "session-lifecycle",
    message: "SSH session",
    messageKey: "core.sessionLog",
    messageParams: null,
    metadata: { sessionId: "s1", hostId: "team-host", hostLabel: "web-1", status, recordingId: "rec-1", hasReplay: true },
    createdAt: "2026-10-21T01:00:00.000Z",
    updatedAt: "2026-10-21T01:00:00.000Z",
    ...overrides,
  };
}

function auditRecord(id: string, metadata: Record<string, unknown> | null, messageKey = "hostsIpc.hostUpdated"): ActivityLogRecord {
  return {
    id,
    level: "info",
    category: "audit",
    kind: "generic",
    message: "Host updated",
    messageKey,
    messageParams: null,
    metadata,
    createdAt: "2026-10-21T01:00:00.000Z",
    updatedAt: "2026-10-21T01:00:00.000Z",
  };
}

describe("TeamHistoryService mirroring", () => {
  it("pairs distinct operation rows even when team visibility changes",async()=>{
    const {service,runTimers,sentBodies}=createHarness({});
    service.activate(tempScope());
    const row=(operationPhase:string)=>auditRecord(operationPhase,{hostId:"team-host",operationId:"job",operationPhase})
    service.mirror(row("start"));
    service.setTeamResolver(()=>null);
    service.mirror(row("end"));
    await runTimers();
    expect(sentBodies().map(b=>b.record.id)).toEqual(["start","end"]);
  });
  it("sends the start and the end of an MCP job on a team host as separate lines", async () => {
    const { service, runTimers, sentBodies } = createHarness();
    service.activate(tempScope());
    const job = (status: string, state: string) => ({
      ...auditRecord("mcp-op", { operationId: "op", hostId: "team-host", status, state }),
      category: "mcp" as const,
      kind: "mcp-operation" as const,
    });
    service.mirror(job("running", "queued"));
    await runTimers();
    service.mirror({ ...job("closed", "succeeded"), updatedAt: "2026-10-21T01:00:09.000Z" });
    await runTimers();
    expect(sentBodies().map((body) => [body.phase, (body.record.metadata as { state: string }).state])).toEqual([
      ["start", "queued"],
      ["end", "succeeded"],
    ]);
  });

  it("retains the original team for the end line while teams are hidden", async () => {
    let visible = true;
    const { service, runTimers, sentBodies } = createHarness({ open: () => visible });
    service.activate(tempScope());
    service.mirror(sessionRecord("connected"));
    await runTimers();
    visible = false;
    service.setTeamResolver(() => null);
    service.mirror(sessionRecord("closed"));
    await runTimers();
    expect(sentBodies().map(b => b.phase)).toEqual(["start"]);
    visible = true;
    service.kick();
    await runTimers();
    expect(sentBodies().map(b => b.phase)).toEqual(["start", "end"]);
  });

  it("sends the start and the end of a team host session once each, sealed with the team key", async () => {
    const { service, runTimers, sentBodies, server } = createHarness();
    service.activate(tempScope());
    service.mirror(sessionRecord("connected"));
    // 붙은 뒤 녹화 표시만 고친 갱신은 다시 올리지 않는다.
    service.mirror(sessionRecord("connected", { updatedAt: "2026-10-21T01:00:05.000Z" }));
    await runTimers();
    service.mirror(sessionRecord("closed", { updatedAt: "2026-10-21T01:10:00.000Z" }));
    service.mirror(sessionRecord("closed", { metadata: { hostId: "team-host", status: "closed", hasReplay: false } }));
    await runTimers();

    const bodies = sentBodies();
    expect(bodies.map((body) => body.phase)).toEqual(["start", "end"]);
    expect(bodies.every((body) => body.record.id === "session-log-1" && body.v === 1)).toBe(true);
    expect(server.events.get(TEAM)?.map((event) => event.id)).toEqual([
      deriveTeamEventId("session-log-1|start"),
      deriveTeamEventId("session-log-1|end"),
    ]);
  });

  // 앱이 꺼져 끝을 못 적은 팀 호스트의 줄은 다음 실행 때 닫히고(interrupted-sessions), 그 끝이 보통 쓰기 길로 팀에 간다.
  it("sends the end of a team session the next run closed after the app stopped", async () => {
    const { service, runTimers, sentBodies } = createHarness();
    service.activate(tempScope());
    service.mirror(sessionRecord("connected"));
    await runTimers();

    closeInterruptedSessions({
      logs: {
        list: () => [sessionRecord("connected")],
        upsertMany: (records) => records.map((record) => (service.mirror(record), record)),
      },
      recordings: { recoverInterruptedRecording: () => null },
      startedBeforeMs: Date.parse("2026-10-21T02:00:00.000Z"),
    });
    await runTimers();

    const bodies = sentBodies();
    expect(bodies.map((body) => body.phase)).toEqual(["start", "end"]);
    expect(bodies[1].record.metadata).toMatchObject({
      status: "closed",
      disconnectedAt: null,
      disconnectReason: "앱이 꺼져 끊겼습니다.",
    });
  });

  // 접속 줄은 붙자마자 쓰이고, 녹화 ID 는 곧이어 붙는다 — 팀 쪽 진행 중인 접속에서도 Replay 를 열 수 있어야 한다.
  it("lets a start line still waiting to be sent pick up the recording attached right after it", async () => {
    const { service, runTimers, sentBodies } = createHarness();
    service.activate(tempScope());
    service.mirror(
      sessionRecord("connected", {
        metadata: { sessionId: "s1", hostId: "team-host", hostLabel: "web-1", status: "connected", recordingId: null, hasReplay: false },
      }),
    );
    service.mirror(sessionRecord("connected", { updatedAt: "2026-10-21T01:00:00.050Z" }));
    await runTimers();
    // 이미 보낸 줄은 다시 보내지 않는다.
    service.mirror(sessionRecord("connected", { updatedAt: "2026-10-21T01:00:09.000Z" }));
    await runTimers();

    const bodies = sentBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.record.metadata).toMatchObject({ status: "connected", recordingId: "rec-1", hasReplay: true });
  });

  // 녹화는 터미널이 붙은 뒤에 시작해, 시작 줄이 이미 나간 뒤에 ID 가 붙기도 한다. 그 줄은 고칠 수 없으니(서버는 같은 ID 를
  // 다시 받지 않는다) 같은 기록의 줄을 하나 더 보낸다 — 읽는 쪽은 같은 기록의 나중 줄을 쓴다.
  it("sends the start once more when the recording is attached after the start went out", async () => {
    const { service, runTimers, sentBodies } = createHarness();
    service.activate(tempScope());
    const noRecording = { sessionId: "s1", hostId: "team-host", hostLabel: "web-1", status: "connected", recordingId: null, hasReplay: false };
    service.mirror(sessionRecord("connected", { metadata: noRecording }));
    await runTimers();
    service.mirror(sessionRecord("connected", { updatedAt: "2026-10-21T01:00:03.000Z" }));
    // 같은 녹화를 다시 적은 것은 보내지 않는다.
    service.mirror(sessionRecord("connected", { updatedAt: "2026-10-21T01:00:04.000Z" }));
    await runTimers();
    service.mirror(sessionRecord("connected", { updatedAt: "2026-10-21T01:00:09.000Z" }));
    await runTimers();

    const bodies = sentBodies();
    expect(bodies.map((body) => [body.phase, body.record.id, (body.record.metadata as { recordingId: unknown }).recordingId])).toEqual([
      ["start", "session-log-1", null],
      ["start", "session-log-1", "rec-1"],
    ]);
  });

  // 보내는 중인 시작 줄은 이미 잠가 나갔다 — 그때 붙은 녹화가 그 줄과 함께 사라지면 안 된다.
  it("keeps the recording attached while the start line is on its way", async () => {
    const { service, api, timers, sentBodies } = createHarness();
    service.activate(tempScope());
    const noRecording = { sessionId: "s1", hostId: "team-host", hostLabel: "web-1", status: "connected", recordingId: null, hasReplay: false };
    service.mirror(sessionRecord("connected", { metadata: noRecording }));
    const append = api.appendTeamEvents.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    api.appendTeamEvents.mockImplementationOnce(async (...args) => {
      await gate;
      return append(...args);
    });
    for (const timer of timers.splice(0)) {
      timer.callback();
    }
    await vi.waitFor(() => expect(api.appendTeamEvents).toHaveBeenCalledTimes(1));
    service.mirror(sessionRecord("connected", { updatedAt: "2026-10-21T01:00:00.900Z" }));
    release();
    await service.flush();
    await service.flush();

    const bodies = sentBodies();
    expect(bodies.at(-1)!.record.metadata).toMatchObject({ recordingId: "rec-1", hasReplay: true });
  });

  it("leaves personal hosts, account events and my-credentials changes on this device only", async () => {
    const { service, runTimers, server } = createHarness();
    service.activate(tempScope());
    service.mirror(sessionRecord("connected", { metadata: { hostId: "personal-host", status: "connected" } }));
    service.mirror(auditRecord("8e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", null, "auth.signedIn"));
    service.mirror(auditRecord("9e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host" }, "teams.myCredentialsSaved"));
    // 붙는 중인 수명 줄은 아직 올리지 않는다.
    service.mirror(sessionRecord("connecting", { kind: "sftp-lifecycle" }));
    await runTimers();
    expect(server.events.size).toBe(0);
  });

  it("does nothing until an account history scope is open", async () => {
    const { service, runTimers, server } = createHarness();
    service.mirror(sessionRecord("connected"));
    await runTimers();
    expect(server.events.size).toBe(0);
  });

  it("keeps the queue across restarts and sends it once the team opens", async () => {
    let open = false;
    const scope = tempScope();
    const first = createHarness({ open: () => open });
    first.service.activate(scope);
    first.service.mirror(auditRecord("7e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host" }));
    await first.runTimers();
    expect(first.server.events.size).toBe(0);

    // 앱을 다시 켰다 — 같은 기록 자리에서 대기열을 읽는다.
    const second = createHarness({ open: () => open });
    second.service.activate(scope);
    open = true;
    second.service.kick();
    await second.runTimers();
    expect(second.sentBodies().map((body) => body.record.id)).toEqual(["7e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b"]);

    // 보낸 것은 대기열에서 빠진다 — 다시 켜도 다시 보내지 않는다.
    const third = createHarness();
    third.service.activate(scope);
    await third.runTimers();
    expect(third.server.events.size).toBe(0);
  });

  it("wipes this account's team history folder when the account is deleted", async () => {
    const scope = tempScope();
    const first = createHarness({ open: () => false });
    first.service.activate(scope);
    first.service.mirror(auditRecord("7e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host" }));
    const folder = first.service.stateDirectoryPath!;
    expect(existsSync(folder)).toBe(true);

    first.service.purgeLocalData();
    expect(existsSync(folder)).toBe(false);
    expect(first.service.stateDirectoryPath).toBeNull();
    const second = createHarness();
    second.service.activate(scope);
    await second.runTimers();
    expect(second.server.events.size).toBe(0);
  });

  it("retries after a network failure and sends a resent event only once", async () => {
    const { service, server, runTimers, timers, sentBodies } = createHarness();
    service.activate(tempScope());
    server.fail = new TypeError("fetch failed");
    service.mirror(auditRecord("6e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host" }));
    await runTimers();
    expect(server.events.size).toBe(0);
    expect(timers.some((timer) => timer.delayMs > 1000)).toBe(true);
    server.fail = null;
    await runTimers();
    await service.flush();
    expect(sentBodies()).toHaveLength(1);
  });

  // 서버 정보를 잠깐 못 읽었다(서버를 다시 띄우는 동안 앞단이 502). 그것을 '팀 기록을 모르는 서버'로 보면 그동안 쌓인
  // 팀 기록을 버린다.
  it("keeps the queue when the server info briefly fails behind the proxy and sends it once the server answers", async () => {
    const harness = createHarness();
    let infoStatus = 502;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | string) => {
        if (new URL(String(input)).pathname !== "/api/info") {
          throw new Error(`unexpected request ${String(input)}`);
        }
        return infoStatus === 200
          ? Response.json({ capabilities: { teams: { enabled: true, history: HISTORY } } })
          : new Response("<html>502 Bad Gateway</html>", { status: infoStatus });
      }),
    );
    try {
      const realApi = new TeamApi({} as never);
      harness.api.getServerInfo.mockImplementation(((lease: never) => realApi.getServerInfo(lease)) as never);
      harness.service.activate(tempScope());
      harness.service.mirror(auditRecord("3e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host" }));
      await harness.runTimers();
      expect(harness.server.events.size).toBe(0);

      infoStatus = 200;
      await harness.runTimers();
      await harness.service.flush();
      expect(harness.sentBodies()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("takes the server's history limits from the app's server-info reader instead of reading the server itself", async () => {
    const fetchInfo = vi.fn(async () => ({ kind: "info" as const, info: { capabilities: { teams: { enabled: true, history: HISTORY } } } }));
    const api = { getServerInfo: vi.fn(), appendTeamEvents: vi.fn(), listTeamEvents: vi.fn(), listTeamReplays: vi.fn() };
    const service = new TeamHistoryService({
      api: api as never,
      serverInfo: createServerInfoReader({ fetchInfo: fetchInfo as never }),
      openTeamAccess: () => null,
    });
    const lease = { serverUrl: "https://sync.example.com/", accessToken: "t", vaultEpoch: 1, signal: new AbortController().signal, isActive: () => true };

    await expect(service.getHistoryLimits(lease)).resolves.toEqual(HISTORY);
    await expect(service.getHistoryLimits(lease)).resolves.toEqual(HISTORY);
    expect(fetchInfo).toHaveBeenCalledTimes(1);
    expect(api.getServerInfo).not.toHaveBeenCalled();
  });

  it("drops the queue when the server no longer has the member or does not know team history", async () => {
    const removed = createHarness();
    removed.service.activate(tempScope());
    removed.server.fail = new TeamApiError(404, "team_not_found", "gone");
    removed.service.mirror(auditRecord("5e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host" }));
    await removed.runTimers();
    removed.server.fail = null;
    await removed.service.flush();
    expect(removed.server.events.size).toBe(0);

    const scope = tempScope();
    const oldServer = createHarness();
    oldServer.server.history = null;
    oldServer.service.activate(scope);
    oldServer.service.mirror(auditRecord("4e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host" }));
    await oldServer.runTimers();
    expect(oldServer.api.appendTeamEvents).not.toHaveBeenCalled();
    // 쌓아 두지 않았다 — 서버를 올린 뒤 다시 켜도 그 줄은 가지 않는다.
    const upgraded = createHarness();
    upgraded.service.activate(scope);
    await upgraded.runTimers();
    expect(upgraded.server.events.size).toBe(0);
  });

  it("drops a batch the server cannot take without trying it again, and sends the next line", async () => {
    const { service, server, runTimers, timers, sentBodies } = createHarness();
    service.activate(tempScope());
    server.fail = new TeamApiError(400, "invalid_request", "bad batch");
    service.mirror(auditRecord("2e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host" }));
    await runTimers();
    // 다시 보내도 같은 답이다 — 늦춰 다시 보내지 않는다.
    expect(timers.filter((timer) => !timer.cancelled)).toEqual([]);

    server.fail = null;
    service.mirror(auditRecord("1e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host" }));
    await runTimers();
    expect(sentBodies().map((body) => body.record.id)).toEqual(["1e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b"]);
  });

  it("keeps at most 10,000 lines a team, dropping that team's earliest first", () => {
    const scope = tempScope();
    const stored = Array.from({ length: 10_000 }, () => {
      const id = randomUUID();
      return { eventId: id, createdAt: "2026-10-21T01:00:00.000Z", body: { v: 1, record: auditRecord(id, { hostId: "team-host" }) } };
    });
    const outboxPath = path.join(scope, "team-history", "events-outbox.json");
    mkdirSync(path.dirname(outboxPath), { recursive: true });
    writeFileSync(outboxPath, JSON.stringify({ version: 1, teams: { [TEAM]: stored } }));
    const { service } = createHarness({ open: () => false });
    service.activate(scope);
    const fresh = randomUUID();
    service.mirror(auditRecord(fresh, { hostId: "team-host" }));

    const kept = (JSON.parse(readFileSync(outboxPath, "utf8")) as { teams: Record<string, Array<{ eventId: string }>> }).teams[TEAM]!;
    expect(kept).toHaveLength(10_000);
    expect(kept[0]!.eventId).toBe(stored[1]!.eventId);
    expect(kept.at(-1)!.eventId).toBe(fresh);
  });

  it("keeps the recording a waiting start line picked up when the app quits before sending it", async () => {
    const scope = tempScope();
    const first = createHarness({ open: () => false });
    first.service.activate(scope);
    first.service.mirror(
      sessionRecord("connected", {
        metadata: { sessionId: "s1", hostId: "team-host", hostLabel: "web-1", status: "connected", recordingId: null, hasReplay: false },
      }),
    );
    first.service.mirror(sessionRecord("connected", { updatedAt: "2026-10-21T01:00:00.050Z" }));

    // 보내기 전에 앱이 꺼졌다 — 다시 켜면 녹화가 붙은 줄이 간다.
    const second = createHarness();
    second.service.activate(scope);
    await second.runTimers();
    const bodies = second.sentBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.record.metadata).toMatchObject({ recordingId: "rec-1", hasReplay: true });
  });

  it("plans a send on its own when it opens and finds lines left from the last run", async () => {
    const scope = tempScope();
    const first = createHarness({ open: () => false });
    first.service.activate(scope);
    first.service.mirror(auditRecord("0e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host" }));

    const second = createHarness();
    second.service.activate(scope);
    const planned = second.timers.filter((timer) => !timer.cancelled);
    expect(planned.map((timer) => timer.delayMs)).toEqual([1000]);
    planned[0]!.callback();
    await second.service.flush();
    expect(second.sentBodies().map((body) => body.record.id)).toEqual(["0e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b"]);
  });

  it("drops a forgotten team's queue and sends what is left before quitting", async () => {
    const { service, runTimers, sentBodies, timers } = createHarness();
    service.activate(tempScope());
    service.mirror(auditRecord("3e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "other-team-host" }));
    service.forgetTeam(OTHER_TEAM);
    service.mirror(auditRecord("2e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host" }));
    timers.splice(0);
    await service.flushBeforeQuit(3000);
    expect(sentBodies()).toHaveLength(1);
    expect(sentBodies(OTHER_TEAM)).toHaveLength(0);
    await runTimers();
  });

  it("shrinks a body that would not fit the server limit", async () => {
    const { service, runTimers, sentBodies } = createHarness();
    service.activate(tempScope());
    service.mirror(auditRecord("1e0a1b2c-3d4e-4f60-8a7b-9c0d1e2f3a4b", { hostId: "team-host", message: "x".repeat(40_000) }));
    await runTimers();
    const [body] = sentBodies();
    expect(String(body.record.metadata?.message).length).toBeLessThan(400);
    expect(body.record.metadata?.hostId).toBe("team-host");
  });

  // 긴 줄(긴 오류 문구가 실린 접속 실패 등 — 본문 11KB 아래라 줄이지 않는다)이 모이면 100줄 묶음이 1MB 를 넘는다. 앞단
  // (nginx 기본 본문 한도 1MB)이 413 을 주면 예전에는 같은 묶음을 끝없이 다시 보내 그 팀 기록이 영영 막혔다.
  const longLine = (index: number) =>
    auditRecord(randomUUID(), { hostId: "team-host", error: `${index}: ${randomBytes(4500).toString("hex")}` });

  it("sends a pile of long lines in batches a 1MB proxy takes, and a later line is not stuck behind them", async () => {
    const { service, server, runTimers, sentBodies } = createHarness();
    server.proxyLimit = 1024 * 1024;
    service.activate(tempScope());
    for (let index = 0; index < 100; index += 1) {
      service.mirror(longLine(index));
    }
    await runTimers();
    service.mirror(auditRecord(randomUUID(), { hostId: "team-host" }));
    await runTimers();

    expect(sentBodies()).toHaveLength(101);
    expect(server.posts.every((post) => post.status === 200)).toBe(true);
    expect(server.posts.length).toBeGreaterThan(2);
    expect(Math.max(...server.posts.map((post) => post.bytes))).toBeLessThanOrEqual(256 * 1024);
  });

  it("halves the batch when the proxy takes less than the first batch, and keeps the smaller size", async () => {
    const { service, server, runTimers, sentBodies } = createHarness();
    server.proxyLimit = 100 * 1024;
    service.activate(tempScope());
    for (let index = 0; index < 100; index += 1) {
      service.mirror(longLine(index));
    }
    await runTimers();

    expect(sentBodies()).toHaveLength(100);
    const statuses = server.posts.map((post) => post.status);
    expect(statuses).toContain(413);
    // 줄여 다시 묶은 뒤로는 거절이 없다 — 받은 묶음은 모두 한도 아래다.
    expect(statuses.lastIndexOf(413)).toBeLessThan(statuses.indexOf(200));
    expect(server.posts.filter((post) => post.status === 200).every((post) => post.bytes <= 100 * 1024)).toBe(true);

    const before = server.posts.length;
    for (let index = 0; index < 30; index += 1) {
      service.mirror(longLine(100 + index));
    }
    await runTimers();
    expect(sentBodies()).toHaveLength(130);
    expect(server.posts.slice(before).every((post) => post.status === 200)).toBe(true);
  });

  it("forgets the smaller batch size when the account's history closes — the next account may sit behind another proxy", async () => {
    const { service, server, runTimers } = createHarness();
    server.proxyLimit = 100 * 1024;
    service.activate(tempScope());
    for (let index = 0; index < 100; index += 1) {
      service.mirror(longLine(index));
    }
    await runTimers();
    expect(server.posts.map((post) => post.status)).toContain(413);

    service.deactivate();
    server.proxyLimit = 1024 * 1024;
    service.activate(tempScope());
    const before = server.posts.length;
    for (let index = 0; index < 30; index += 1) {
      service.mirror(longLine(100 + index));
    }
    await runTimers();
    expect(server.posts[before]!.bytes).toBeGreaterThan(100 * 1024);
  });

  it("drops a line too large to send even on its own and sends the lines around it", async () => {
    const { service, server, runTimers, timers, sentBodies } = createHarness();
    server.proxyLimit = 8 * 1024;
    service.activate(tempScope());
    const first = auditRecord(randomUUID(), { hostId: "team-host" });
    const last = auditRecord(randomUUID(), { hostId: "team-host" });
    service.mirror(first);
    service.mirror(longLine(0));
    service.mirror(last);
    await runTimers();

    expect(sentBodies().map((body) => body.record.id)).toEqual([first.id, last.id]);
    // 그 줄은 버렸다 — 다시 보내지 않는다.
    const posts = server.posts.length;
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(0);
    await service.flush();
    expect(server.posts).toHaveLength(posts);
  });
});

describe("TeamHistoryService reading", () => {
  it("opens app activity with the team key and passes member changes through", async () => {
    const { service, api } = createHarness();
    const body: TeamActivityBody = { v: 1, phase: "start", record: sessionRecord("connected") };
    const events: RawTeamEvent[] = [
      { seq: 3, id: "e3", source: "app", authorUserId: "u2", authorEmail: "b@example.com", createdAt: "", receivedAt: "", payload: sealTeamEventBody(teamDek, TEAM, "e3", body) },
      { seq: 2, id: "e2", source: "app", authorUserId: "u2", authorEmail: "b@example.com", createdAt: "", receivedAt: "", payload: sealTeamEventBody(teamDek, TEAM, "e2", { v: 99 }) },
      { seq: 1, id: "e1", source: "server", authorUserId: "u2", authorEmail: "b@example.com", createdAt: "", receivedAt: "", payload: JSON.stringify({ type: "member_joined", userId: "u2", email: "b@example.com" }) },
      // 다른 줄의 암호문을 옮겨 놓으면 풀리지 않는다.
      { seq: 4, id: "e4", source: "app", authorUserId: "u2", authorEmail: "b@example.com", createdAt: "", receivedAt: "", payload: sealTeamEventBody(teamDek, TEAM, "e3", body) },
    ];
    api.listTeamEvents.mockResolvedValue(events);
    const items = await service.listActivity(TEAM, { limit: 10 });
    expect(items[0].activity).toEqual(body);
    expect(items[1]).toMatchObject({ activity: null, unreadable: "unsupported-version" });
    expect(items[2].memberChange).toEqual({ type: "member_joined", userId: "u2", email: "b@example.com" });
    expect(items[3]).toMatchObject({ activity: null, unreadable: "broken" });
  });

  // 기억하지 않는다 — 화면이 보이는 동안 새 줄만(after) 묻고, 녹화 상태도 물을 때마다 서버에 묻는다(역할이 바뀌면 볼 수 있는지도 바뀐다).
  it("passes the screen's place straight to the server and asks again every time", async () => {
    const { service, api } = createHarness();
    api.listTeamEvents.mockResolvedValue([]);
    api.listTeamReplays.mockResolvedValue([]);
    const recording = "6f0b6a6e-6b0c-4f43-9a55-2c9b9a2f1e09";

    await service.listActivity(TEAM, { after: 5, limit: 100 });
    await service.listActivity(TEAM, { after: 5, limit: 100 });
    await service.getReplayStatuses(TEAM, [recording]);
    await service.getReplayStatuses(TEAM, [recording]);

    expect(api.listTeamEvents).toHaveBeenCalledTimes(2);
    expect(api.listTeamEvents).toHaveBeenLastCalledWith(expect.anything(), TEAM, { before: undefined, after: 5, limit: 100 });
    expect(api.listTeamReplays).toHaveBeenCalledTimes(2);
  });

  it("asks the server about the recordings shown on screen", async () => {
    const { service, api } = createHarness();
    api.listTeamReplays.mockResolvedValue([
      { recordingId: "6f0b6a6e-6b0c-4f43-9a55-2c9b9a2f1e09", state: "deleted", authorEmail: "a@example.com", viewable: true } as RawTeamReplay,
      // 남의 녹화(관리자 아래 역할)와, 그 칸을 모르는 서버의 녹화는 볼 수 없는 것으로 본다.
      { recordingId: "7a1c7b7f-7c1d-4f54-8b66-3d0c0b3f2f1a", state: "ended", authorEmail: "b@example.com", viewable: false } as RawTeamReplay,
      { recordingId: "8b2d8c8a-8d2e-4a65-9c77-4e1d1c4a3a2b", state: "ended", authorEmail: "c@example.com" } as RawTeamReplay,
    ]);
    const statuses = await service.getReplayStatuses(TEAM, ["6f0b6a6e-6b0c-4f43-9a55-2c9b9a2f1e09", "not-a-uuid"]);
    expect(api.listTeamReplays).toHaveBeenCalledWith(expect.anything(), TEAM, { ids: ["6f0b6a6e-6b0c-4f43-9a55-2c9b9a2f1e09"] });
    expect(statuses).toEqual([
      { recordingId: "6f0b6a6e-6b0c-4f43-9a55-2c9b9a2f1e09", state: "deleted", authorEmail: "a@example.com", viewable: true },
      { recordingId: "7a1c7b7f-7c1d-4f54-8b66-3d0c0b3f2f1a", state: "ended", authorEmail: "b@example.com", viewable: false },
      { recordingId: "8b2d8c8a-8d2e-4a65-9c77-4e1d1c4a3a2b", state: "ended", authorEmail: "c@example.com", viewable: false },
    ]);
  });

  it("refuses to read a team that is not open on this device", async () => {
    const { service } = createHarness({ open: () => false });
    await expect(service.listActivity(TEAM)).rejects.toThrow();
  });
});

describe("resolveLogTeamId", () => {
  const scope = (id: string) => ({ id });
  const vaults = {
    getScope: (id: string) => (id === TEAM || id === "personal" ? scope(id) : null),
    scopeOfHost: (id: string) => scope(id === "team-host" ? TEAM : "personal"),
    scopeOfPortForward: (id: string) => scope(id === "team-rule" ? TEAM : "personal"),
    scopeOfDnsOverride: (id: string) => scope(id === "team-dns" ? TEAM : "personal"),
    scopeOfSnippet: (id: string) => scope(id === "team-snippet" ? TEAM : "personal"),
    scopeOfSecret: (id: string) => scope(id === "team-secret" ? TEAM : "personal"),
  } as never;

  it("finds the team from the vault in the log or the record it points at", () => {
    expect(resolveLogTeamId(vaults, { vaultId: TEAM, path: "Prod" })).toBe(TEAM);
    expect(resolveLogTeamId(vaults, { sourceVaultId: "personal", targetVaultId: TEAM })).toBe(TEAM);
    expect(resolveLogTeamId(vaults, { sourceVaultId: TEAM, targetVaultId: "personal" })).toBe(TEAM);
    expect(resolveLogTeamId(vaults, { hostId: "team-host" })).toBe(TEAM);
    expect(resolveLogTeamId(vaults, { ruleId: "team-rule" })).toBe(TEAM);
    expect(resolveLogTeamId(vaults, { portForwardRuleId: "team-rule" })).toBe(TEAM);
    expect(resolveLogTeamId(vaults, { dnsOverrideId: "team-dns" })).toBe(TEAM);
    expect(resolveLogTeamId(vaults, { snippetId: "team-snippet" })).toBe(TEAM);
    expect(resolveLogTeamId(vaults, { secretRef: "team-secret" })).toBe(TEAM);
  });

  it("leaves personal records, unknown teams and logs without a record alone", () => {
    expect(resolveLogTeamId(vaults, { hostId: "personal-host" })).toBeNull();
    expect(resolveLogTeamId(vaults, { vaultId: "personal" })).toBeNull();
    expect(resolveLogTeamId(vaults, { vaultId: OTHER_TEAM })).toBeNull();
    expect(resolveLogTeamId(vaults, { email: "a@example.com" })).toBeNull();
    expect(resolveLogTeamId(vaults, null)).toBeNull();
  });
});
