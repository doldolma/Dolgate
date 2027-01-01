import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createDecipheriv, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { unwrapTeamDek, type ActivityLogRecord, type HostDraft, type SessionReplaySegment } from "@shared";

/*
 * 팀 볼트를 실제 서버(services/sync-api)에 붙여 처음부터 끝까지 돌린다.
 *
 * 다른 팀 시험은 가짜 서버에 붙는다. 그 가짜는 실제 서버를 보고 따라 만든 것이라, 필드 이름·헤더·
 * ETag·감시 응답이 어긋나도 그 시험들은 통과한다. 여기서는 서버를 빌드해 임시 SQLite 로 띄우고, 계정
 * 둘(A·B)을 API 로 만든 뒤 앱의 실제 코드(볼트·동기화·팀 관리·실제 볼트 파일)를 기기
 * 셋(A 의 기기 둘, B)에 붙인다. 팀 기록·녹화(올리기·보기)도 기기마다 실제 코드로 붙인다 — 서버는 녹화를 둘만
 * 남기게 띄워 오래된 녹화가 지워지는 것까지 본다. 나가는 멤버는 C 다(B 는 마지막에 내보낸다).
 *
 * Go 가 있어야 하고 빌드까지 1분 안팎 걸려 평소 시험에서는 건너뛴다. 돌리려면:
 *   npm run test:desktop:team-e2e   (DOLGATE_TEAM_E2E=1)
 */

const RUN = process.env.DOLGATE_TEAM_E2E === "1";
const SYNC_API_DIR = fileURLToPath(new URL("../../../../services/sync-api", import.meta.url));
const PASSWORD = "team-e2e-password-1234";
const CLIENT_HEADERS = { "X-Dolgate-Client": "desktop", "X-Dolgate-Client-Version": "1.10.2" };
/** 서버가 팀에 남기는 녹화 수. 셋째 녹화가 시작하면 가장 오래된 것이 지워진다. */
const REPLAY_MAX_COUNT = 2;
/** 셸 통합 표시가 있는 짧은 세션 — 명령 둘(ls -la, uptime). */
const SESSION_LINES: Array<[number, string]> = [
  [0, "ops@prod:~$ \x1b]133;B\x07"],
  [100, "ls -la\r\n\x1b]133;C\x07"],
  [150, "file-a\r\nfile-b\r\n"],
  [400, "\x1b]133;D;0\x07"],
  [410, "ops@prod:~$ \x1b]133;B\x07"],
  [500, "uptime\r\n\x1b]133;C\x07"],
  [600, " 10:00 up 3 days\r\n\x1b]133;D;0\x07"],
];

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getVersion: vi.fn(() => "1.10.2-e2e"),
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, "utf8")),
    decryptString: vi.fn((value: Buffer) => value.toString("utf8")),
  },
}));

interface Account {
  email: string;
  userId: string;
  accessToken: string;
  /** 개인 DEK. 서버는 모른다 — 서버에는 감싼 것(여기서는 아무 바이트)만 올라간다. */
  dekBase64: string;
  epoch: number;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

function decrypt<T = Record<string, unknown>>(payload: string, keyBase64: string): T {
  const envelope = JSON.parse(payload) as { iv: string; tag: string; ciphertext: string };
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(keyBase64, "base64"), Buffer.from(envelope.iv, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  return JSON.parse(
    Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]).toString("utf8"),
  ) as T;
}

describe.skipIf(!RUN)("team vault against the real sync server", () => {
  let workDir = "";
  let server: ChildProcess | null = null;
  let serverLog = "";
  let baseUrl = "";
  let accountA: Account;
  let accountB: Account;
  let deviceA1: Awaited<ReturnType<typeof createDevice>>;
  let deviceA2: Awaited<ReturnType<typeof createDevice>>;
  let deviceB: Awaited<ReturnType<typeof createDevice>>;
  let teamId = "";
  let link = "";
  let secretRef = "";
  /** 앞단이 멈춘 것처럼 — 참이면 서버로 가는 요청이 닿지 않는다(fetch 가 undici 처럼 던진다). */
  let unreachable = false;
  /** 기기마다 띄운 동기화 — 끝에 멈춘다(서버를 내리기 전에). */
  const running: Array<{ pause(): void }> = [];

  async function api(
    token: string | null,
    method: string,
    pathname: string,
    body?: unknown,
  ): Promise<{ status: number; etag: string | null; body: Record<string, unknown> }> {
    const response = await fetch(new URL(pathname, baseUrl), {
      method,
      headers: {
        // 실제 앱처럼 이름과 버전을 밝힌다. 안 밝히면 서버가 옛 클라이언트로 보고 v1(서버 보관 키) 볼트를 만든다.
        ...CLIENT_HEADERS,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      etag: response.headers.get("etag"),
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    };
  }

  /** 계정을 만들고 v2 볼트(E2EE)를 연다. DEK 는 시험이 만들고, 서버에는 감싼 것 대신 아무 바이트를 올린다. */
  async function createAccount(email: string): Promise<Account> {
    const signup = await api(null, "POST", "/auth/signup", { email, password: PASSWORD });
    expect(signup.status, JSON.stringify(signup.body)).toBe(201);
    const session = signup.body as {
      user: { id: string };
      tokens: { accessToken: string };
      vaultBootstrap?: { epoch?: number };
    };
    const vault = await api(session.tokens.accessToken, "POST", "/auth/vault", {
      wrappedDekBase64: randomBytes(60).toString("base64"),
      dekVerifierBase64: randomBytes(32).toString("base64"),
      kdf: {
        algorithm: "argon2id",
        saltBase64: randomBytes(16).toString("base64"),
        memoryKib: 64 * 1024,
        timeCost: 3,
        parallelism: 1,
      },
      expectedEpoch: session.vaultBootstrap?.epoch ?? 0,
    });
    expect(vault.status, JSON.stringify(vault.body)).toBe(200);
    return {
      email,
      userId: session.user.id,
      accessToken: session.tokens.accessToken,
      dekBase64: randomBytes(32).toString("base64"),
      epoch: Number(vault.body.epoch),
    };
  }

  /** 기기 하나 — 자기 데이터 폴더와 모듈(저장소 싱글턴 포함)을 따로 가진다. former 는 옛 앱이 남긴 상태 파일이다. */
  async function createDevice(name: string, account: Account, former?: object) {
    const dataDir = mkdtempSync(path.join(workDir, `${name}-`));
    process.env.DOLSSH_USER_DATA_DIR = dataDir;
    if (former) {
      mkdirSync(path.join(dataDir, "storage"));
      writeFileSync(path.join(dataDir, "storage", "state.json"), JSON.stringify(former));
    }
    vi.resetModules();
    const { createDesktopVaults } = await import("./vaults");
    const { SyncService } = await import("./sync-service");
    const { TeamService } = await import("./team-service");
    const { SecretStore } = await import("./secret-store");
    const { VaultCopyService } = await import("./vault-copy-service");
    const { createDesktopServerInfoReader } = await import("./server-info");

    const context = {
      userId: account.userId,
      serverUrl: baseUrl,
      accessToken: account.accessToken,
      vaultKeyBase64: account.dekBase64,
      vaultEpoch: account.epoch as number | null,
    };
    const auth = {
      getState: () => ({ status: "authenticated" }),
      getVaultStatus: () => "unlocked",
      isVaultReadyForSync: () => true,
      captureSyncContext: () => ({ ...context }),
      isSyncContextCurrent: (candidate: typeof context) =>
        candidate.userId === context.userId &&
        candidate.serverUrl === context.serverUrl &&
        candidate.vaultKeyBase64 === context.vaultKeyBase64 &&
        candidate.vaultEpoch === context.vaultEpoch,
      refreshSession: async () => ({ status: "authenticated" }),
      forceUnauthenticated: async () => undefined,
      handleVaultDekRejected: async () => undefined,
      noteServerVaultSupport: () => undefined,
      noteServerWebauthnSupport: () => undefined,
      getAccessToken: () => context.accessToken,
      getServerUrl: () => context.serverUrl,
      getClientIdentificationHeaders: () => ({ ...CLIENT_HEADERS }),
    };
    // 앱처럼 연결한다(main.ts). 팀을 잃으면 그 팀의 로그·녹화 올리기·녹화 캐시를 지운다.
    const { vaults, open } = createDesktopVaults();
    open();
    const { VaultLogs } = await import("@shared");
    const { LogFiles } = await import("./log-files");
    /** 이 기기의 활동 기록. */
    const records: ActivityLogRecord[] = [];
    const logs = new VaultLogs({ vaults, device: { id: `${name}-device`, name, platform: "darwin" }, records: () => records, queueBytes: 1024 * 1024 });
    logs.open(new LogFiles(path.join(dataDir, "logs")));
    const act = (record: ActivityLogRecord) => {
      const known = records.findIndex(({ id }) => id === record.id);
      records.splice(Math.max(known, 0), known < 0 ? 0 : 1, record);
      logs.note(record);
    };
    let forgetTeamHistory: (teamId: string) => void = () => undefined;
    const serverInfo = createDesktopServerInfoReader();
    const sync: InstanceType<typeof SyncService> = new SyncService({
      auth: auth as never,
      vaults,
      logs,
      serverInfo,
      finishJoin: (forTeam) => teams.finishJoin(forTeam),
      onTeamRemoved: (forgotten) => forgetTeamHistory(forgotten),
      onTeamsChanged: () => undefined,
      onIdle: () => undefined,
      // 다른 기기의 로그를 1분씩 기다리지 않는다.
      timing: { logPollMs: 0 },
    });
    const teams: InstanceType<typeof TeamService> = new TeamService({ auth, vaults, sync, secretStore: new SecretStore(), serverInfo });
    running.push(sync);
    const copies = new VaultCopyService({ vaults, onCopied: () => undefined });

    // 녹화 — 타이머 대신 시험이 보내기를 직접 건다(pump).
    const { TeamApi } = await import("./team-api");
    const { TeamReplayUploads } = await import("./team-replay-uploads");
    const { TeamReplayViewer } = await import("./team-replay-viewer");
    const { TeamReplayCache } = await import("./team-replay-cache");
    const { createInProcessScanHost } = await import("./replay-scan-host");
    const teamApi = new TeamApi(auth);
    const openTeamAccess = (vaultId: string) => sync.openVaultAccess(vaultId);
    const manualTimer = () => ({ cancel: () => undefined });
    const replayStateDir = path.join(dataDir, "team-history");
    /** 이 기기에서 지금 녹화 중인 것(세션 서비스의 isRecordingActive). */
    const recording = new Set<string>();
    const uploads = new TeamReplayUploads({
      api: teamApi,
      getHistoryLimits: (_access, vaultId) => sync.replayLimits(vaultId),
      openTeamAccess,
      scanHost: createInProcessScanHost(),
      isRecordingActive: (recordingId) => recording.has(recordingId),
      onTruncated: () => undefined,
      setTimer: manualTimer,
    });
    uploads.activate(replayStateDir);
    const viewer = new TeamReplayViewer({ api: teamApi, openTeamAccess, cache: new TeamReplayCache() });
    viewer.activate(replayStateDir);
    // 볼트 이력 — ipc.ts 의 연결 그대로(올리기는 시험이 직접 건다). 저장 하나는 save 로 묶는다(ipc/handle-save.ts).
    const { asOneSave: save, setChangeAuthor } = await import("./vault-history");
    setChangeAuthor(() => ({ userId: account.userId, email: account.email }));
    const { VaultHistoryService } = await import("./vault-history-service");
    const vaultHistory = new VaultHistoryService({ vaults, onRestored: () => undefined });
    forgetTeamHistory = (forgotten) => {
      uploads.forgetTeam(forgotten);
      viewer.forgetTeam(forgotten);
    };
    /** 고친 것을 올리고, 팀 목록과 모든 볼트를 받아 다 맞출 때까지 기다린다. */
    const settle = () => sync.bootstrap();
    return {
      name,
      account,
      vaults,
      sync,
      settle,
      teams,
      copies,
      logs,
      records,
      act,
      uploads,
      viewer,
      recording,
      dataDir,
      replayCacheDir: path.join(replayStateDir, "replay-cache"),
      vaultDir: path.join(dataDir, "storage", "vaults"),
      api: teamApi,
      vaultHistory,
      save,
    };
  }

  type Device = Awaited<ReturnType<typeof createDevice>>;

  /** 서버가 준, 이 계정의 열쇠로 감싼 팀 열쇠를 연다. */
  function teamKeyOf({ vaults, account }: Device): string {
    const wrapped = vaults.getTeam(teamId)!.team.wrappedTeamDek!;
    return Buffer.from(unwrapTeamDek(wrapped, Buffer.from(account.dekBase64, "base64"), teamId)).toString("base64");
  }

  /** 팀 호스트 접속 줄(core-manager 가 남기는 수명 기록). */
  function sessionRecord(sessionId: string, status: "connected" | "closed", recordingId: string, connectedAt: string, hostId = "team-host"): ActivityLogRecord {
    return {
      id: `session:${sessionId}`,
      level: "info",
      category: "session",
      kind: "session-lifecycle",
      message: "SSH 세션",
      messageKey: "core.sessionLog",
      messageParams: { kind: "SSH" },
      metadata: {
        sessionId,
        hostId,
        hostLabel: "from-b",
        title: "from-b",
        connectionKind: "ssh",
        connectedAt,
        disconnectedAt: status === "closed" ? new Date().toISOString() : null,
        status,
        recordingId,
        hasReplay: true,
      },
      createdAt: connectedAt,
      updatedAt: new Date().toISOString(),
    } as ActivityLogRecord;
  }

  /**
   * 팀 호스트 세션 하나 — 세션 서비스가 하는 일 그대로: 접속 줄을 남기고, 실제 녹화 쓰기가 구간을 끊어 넘기는 대로
   * 올리기에 주고, 세션 동안 한 번 보낸 뒤 끝을 알린다. 로컬 녹화 파일 자리를 돌려준다.
   */
  async function recordTeamSession(device: Device, recordingId: string, onLive?: () => Promise<void>, { vaultId = teamId, hostId = "team-host" } = {}) {
    // 세션마다 다른 ID — 접속 줄의 기록 ID 가 여기서 나오고, 서버는 같은 기록 ID 를 다시 보낸 것으로 본다.
    const sessionId = `session-${recordingId}`;
    const connectedAt = new Date().toISOString();
    const replayDir = mkdtempSync(path.join(workDir, `${device.name}-replays-`));
    device.act(sessionRecord(sessionId, "connected", recordingId, connectedAt, hostId));
    device.recording.add(recordingId);
    device.uploads.onRecordingStarted({
      recordingId,
      teamId: vaultId,
      replayDirectoryPath: replayDir,
      startMeta: {
        sessionId,
        hostId,
        hostLabel: "from-b",
        title: "from-b",
        connectionDetails: "ops@prod.internal:22",
        connectionKind: "ssh",
        connectedAt,
        initialCols: 80,
        initialRows: 24,
      },
    });
    const { ReplayEventsWriter } = await import("./session-replay-events");
    const writer = new ReplayEventsWriter(
      path.join(replayDir, `${recordingId}.events.jsonl.gz`),
      path.join(replayDir, `${recordingId}.index.jsonl`),
      { segmentBytes: 160, onSegment: (record, index, data) => device.uploads.onSegment(recordingId, index, record, data) },
    );
    for (const [atMs, text] of SESSION_LINES) {
      writer.append(JSON.stringify({ type: "output", atMs, dataBase64: Buffer.from(text).toString("base64") }), atMs, text.length);
    }
    await writer.end();
    // 세션 동안 — 끝난 구간은 벌써 팀에 간다.
    await device.sync.flushLogs(10_000);
    await device.uploads.pump();
    await onLive?.();
    device.uploads.onRecordingEnded(recordingId, {
      disconnectedAt: new Date().toISOString(),
      durationMs: SESSION_LINES[SESSION_LINES.length - 1]![0],
      lastSegment: writer.segments.length - 1,
    });
    device.recording.delete(recordingId);
    device.act(sessionRecord(sessionId, "closed", recordingId, connectedAt, hostId));
    await device.sync.flushLogs(10_000);
    await device.uploads.pump();
    return { replayDir, segments: writer.segments.length };
  }

  /** 이 기기의 녹화 파일을 처음부터 끝까지 읽는다. */
  async function readLocalRecording(replayDir: string, recordingId: string): Promise<SessionReplaySegment> {
    const { loadReplaySegments, readReplaySegment } = await import("./session-replay-events");
    const { concatReplaySegments } = await import("./replay-segment-groups");
    const events = path.join(replayDir, `${recordingId}.events.jsonl.gz`);
    const records = await loadReplaySegments({
      events,
      legacyEvents: path.join(replayDir, `${recordingId}.events.jsonl`),
      index: path.join(replayDir, `${recordingId}.index.jsonl`),
    });
    return concatReplaySegments(await Promise.all(records.map((record) => readReplaySegment(events, record))));
  }

  /** 팀 녹화를 보는 쪽처럼 연다: 녹화 정보와 구간 전부. */
  async function playTeamRecording(device: Device, recordingId: string, vaultId = teamId) {
    const { concatReplaySegments } = await import("./replay-segment-groups");
    const view = await device.viewer.load(vaultId, recordingId);
    const parts: SessionReplaySegment[] = [];
    for (let index = 0; index < view.segments.length; index += 1) {
      parts.push(await device.viewer.readSegment(vaultId, recordingId, index));
    }
    return { view, played: concatReplaySegments(parts) };
  }

  function sameEntries(left: SessionReplaySegment, right: SessionReplaySegment): boolean {
    return (
      [...left.atMs].join(",") === [...right.atMs].join(",") &&
      [...left.dataEnd].join(",") === [...right.dataEnd].join(",") &&
      Buffer.from(left.data).equals(Buffer.from(right.data))
    );
  }

  beforeAll(async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      unreachable ? Promise.reject(new TypeError("fetch failed")) : realFetch(input, init),
    );
    workDir = mkdtempSync(path.join(os.tmpdir(), "dolgate-team-e2e-"));
    const binary = path.join(workDir, process.platform === "win32" ? "sync-api.exe" : "sync-api");
    execFileSync("go", ["build", "-ldflags", "-X main.listenHost=127.0.0.1", "-o", binary, "./cmd/api"], { cwd: SYNC_API_DIR, stdio: "pipe", timeout: 240_000 });
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(binary, [], {
      cwd: workDir,
      env: {
        ...process.env,
        PORT: String(port),
        DATABASE_URL: `file:${path.join(workDir, "sync.db")}`,
        AUTH_SIGNING_PRIVATE_KEY_PATH: path.join(workDir, "signing.pem"),
        TEAM_REPLAY_MAX_COUNT: String(REPLAY_MAX_COUNT),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout?.on("data", (chunk) => (serverLog += String(chunk)));
    server.stderr?.on("data", (chunk) => (serverLog += String(chunk)));
    const deadline = Date.now() + 30_000;
    for (;;) {
      const healthy = await fetch(new URL("/healthz", baseUrl)).then((response) => response.ok).catch(() => false);
      if (healthy) {
        break;
      }
      if (Date.now() > deadline) {
        throw new Error(`sync-api did not start:\n${serverLog}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    accountA = await createAccount("a@team-e2e.test");
    accountB = await createAccount("b@team-e2e.test");
    deviceA1 = await createDevice("a1", accountA);
    deviceB = await createDevice("b", accountB);
  }, 300_000);

  afterAll(async () => {
    running.forEach((sync) => sync.pause());
    vi.unstubAllGlobals();
    // 끝난 것을 보고 지운다 — 윈도우는 돌고 있는 실행 파일을 지우지 못한다.
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill("SIGTERM");
      await exited;
    }
    delete process.env.DOLSSH_USER_DATA_DIR;
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("A creates a team and shares a host whose password stays in the team, sealed with the team key", async () => {
    const created = await deviceA1.teams.create("Acme");
    teamId = created.id;
    expect(created).toMatchObject({ name: "Acme", role: "owner", syncState: "ready" });

    // 호스트를 만드는 IPC 가 하는 일 그대로: 비밀값은 그 팀 볼트에, 호스트는 그 팀에.
    const scope = deviceA1.vaults.getScope(teamId)!;
    secretRef = "secret:team-e2e-password";
    scope.credentials.save({ secretRef, label: "prod", password: "hunter2" });
    deviceA1.vaults.getScope(teamId)!.hosts.create(
      "team-host",
      {
        kind: "ssh",
        label: "prod",
        hostname: "prod.internal",
        port: 22,
        username: "ubuntu",
        authType: "password",
        agentForwarding: true,
        terminalThemeId: "night-owl",
      },
      secretRef,
    );
    await deviceA1.settle();

    // 서버에는 팀 키로 잠긴 것만 있고, 사람마다 다른 값은 들어 있지 않다.
    const teamKey = teamKeyOf(deviceA1);
    const snapshot = await api(accountA.accessToken, "GET", `/teams/${teamId}/sync`);
    expect(snapshot.status).toBe(200);
    const hosts = snapshot.body.hosts as Array<{ id: string; encrypted_payload: string }>;
    expect(hosts.map((record) => record.id)).toEqual(["team-host"]);
    expect(decrypt(hosts[0].encrypted_payload, teamKey)).toMatchObject({
      label: "prod",
      favorite: null,
      terminalThemeId: null,
      agentForwarding: null,
    });
    const secrets = snapshot.body.secrets as Array<{ id: string; encrypted_payload: string }>;
    expect(secrets.map((record) => record.id)).toEqual([secretRef]);
    expect(decrypt(secrets[0].encrypted_payload, teamKey)).toMatchObject({ password: "hunter2" });
    expect(() => decrypt(hosts[0].encrypted_payload, accountA.dekBase64)).toThrow();
  }, 60_000);

  it("B joins with the invite link and receives the host and its password", async () => {
    ({ link } = await deviceA1.teams.createInvite(teamId));
    expect(link.startsWith(`${baseUrl}/invite/`)).toBe(true);

    await expect(deviceB.teams.getInviteInfo(link)).resolves.toMatchObject({
      teamId,
      teamName: "Acme",
      inviterEmail: accountA.email,
      memberCount: 1,
      role: "member",
      alreadyJoined: false,
    });
    await expect(deviceB.teams.join(link)).resolves.toMatchObject({ id: teamId, role: "member", syncState: "ready" });
    await deviceB.settle();
    // 링크 목록(다시 복사)은 관리자 이상의 일이다 — 멤버인 B 는 받지 못하고, A 는 서버의 잠근 비밀값을 팀 키로 연다.
    await expect(deviceB.teams.listInvites(teamId)).rejects.toMatchObject({ code: "team_admin_only" });
    const invites = await deviceA1.teams.listInvites(teamId);
    expect(invites.find((invite) => link.includes(`/invite/${invite.code}#`))?.link).toBe(link);

    expect(deviceB.vaults.getHost("team-host")).toMatchObject({ label: "prod", agentForwarding: null, terminalThemeId: null });
    expect(deviceB.vaults.getCredential(secretRef)).toMatchObject({ password: "hunter2" });
    const members = await deviceA1.teams.listMembers(teamId);
    expect(members.map((member) => [member.email, member.role, member.hasKey]).sort()).toEqual([
      [accountA.email, "owner", true],
      [accountB.email, "member", true],
    ]);
  }, 60_000);

  it("recovers B's unreadable key using a valid invite without another membership", async () => {
    const access = deviceB.sync.openVaultAccess(teamId)!;
    await deviceB.api.putTeamKey(access.lease, teamId, "invalid-copy");
    await deviceB.teams.refresh();
    expect(await deviceB.teams.previewInvite(link)).toMatchObject({ alreadyJoined: false });
    await expect(deviceB.teams.join(link)).resolves.toMatchObject({ role: "member", syncState: "ready" });
    expect(deviceB.sync.openVaultAccess(teamId)?.teamKeyBase64).toBe(access.teamKeyBase64);
    expect(await deviceA1.teams.listMembers(teamId)).toHaveLength(2);
  }, 60_000);

  it("A's rename reaches B by waking B's waiting watch", async () => {
    // B 의 루프는 바뀐 것이 없으니 서버의 감시에 붙들려 있다. A 가 올리면 B 를 부르지 않아도 그 자리에서 깨어 받아야 한다.
    await deviceB.settle();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const started = Date.now();
    deviceA1.vaults.scopeOfHost("team-host").hosts.update("team-host", {
      kind: "ssh",
      label: "prod-renamed",
      hostname: "prod.internal",
      port: 22,
      username: "ubuntu",
      authType: "password",
      agentForwarding: true,
      terminalThemeId: "night-owl",
    }, secretRef);
    await deviceA1.settle();

    await vi.waitFor(() => expect(deviceB.vaults.getHost("team-host")).toMatchObject({ label: "prod-renamed" }), {
      timeout: 10_000,
      interval: 50,
    });
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it("keeps each member's favorite with that member, synced only across their own devices", async () => {
    deviceB.vaults.scopeOfHost("team-host").hosts.setFavorite("team-host", true);
    await deviceB.settle();

    // A 의 두 번째 기기 — 같은 계정·같은 개인 DEK 로 새로 들어온다.
    deviceA2 = await createDevice("a2", accountA);
    await deviceA2.settle();
    await deviceA2.settle();
    expect(deviceA2.vaults.getHost("team-host")).toMatchObject({ label: "prod-renamed", favorite: null });
    expect(deviceA1.vaults.getHost("team-host")).toMatchObject({ favorite: null });
    // A 가 A1 에서 정한 agent forwarding 은 A2 로 온다(내 개인 칸). B 에게는 안 간다.
    expect(deviceA2.vaults.getHost("team-host")).toMatchObject({ agentForwarding: true });
    expect(deviceB.vaults.getHost("team-host")).toMatchObject({ agentForwarding: null });

    deviceA1.vaults.scopeOfHost("team-host").hosts.setFavorite("team-host", true);
    await deviceA1.settle();
    await deviceA2.settle();
    expect(deviceA2.vaults.getHost("team-host")).toMatchObject({ favorite: true });

    deviceB.vaults.scopeOfHost("team-host").hosts.setFavorite("team-host", false);
    await deviceB.settle();
    expect(deviceB.vaults.getHost("team-host")).toMatchObject({ favorite: null });
    expect(deviceA1.vaults.getHost("team-host")).toMatchObject({ favorite: true });
  }, 60_000);

  it("settles two members' edits of the same host on the later one, even when the older one is pushed last", async () => {
    const draft = (label: string) => ({
      kind: "ssh" as const,
      label,
      hostname: "prod.internal",
      port: 22,
      username: "ubuntu",
      authType: "password" as const,
    });
    deviceA1.vaults.scopeOfHost("team-host").hosts.update("team-host", draft("from-a"), secretRef);
    await new Promise((resolve) => setTimeout(resolve, 20));
    deviceB.vaults.scopeOfHost("team-host").hosts.update("team-host", draft("from-b"), secretRef);
    await deviceB.settle();
    // A 의 편집이 먼저였다 — 나중에 올려도 지고, A 는 B 의 것을 받는다.
    await deviceA1.settle();
    await deviceA2.settle();

    for (const device of [deviceA1, deviceA2, deviceB]) {
      expect(device.vaults.getHost("team-host"), device.name).toMatchObject({ label: "from-b" });
    }
  }, 60_000);

  it("pushes nothing when nothing changed", async () => {
    const before = await api(accountA.accessToken, "GET", `/teams/${teamId}/sync`);
    await deviceA1.settle();
    await deviceB.settle();
    const after = await api(accountA.accessToken, "GET", `/teams/${teamId}/sync`);
    expect(after.etag).toBe(before.etag);
  }, 60_000);

  // 서버에 닿지 않는 동안 고친 것이, 다시 닿은 뒤에도 서버가 그대로인 한 올라가지 않았다 — 실패한 올리기를 다시 할 길이
  // 없었다. 지금은 루프가 기다렸다 스스로 다시 한다. 앞단을 멈추는 대신 요청이 닿지 않게 한다.
  it("A's edit made while the server is unreachable goes up on A's own retry once it is back, and wakes B", async () => {
    const draft = (label: string) => ({
      kind: "ssh" as const,
      label,
      hostname: "prod.internal",
      port: 22,
      username: "ubuntu",
      authType: "password" as const,
    });
    const serverLabel = async () => {
      const teamKey = teamKeyOf(deviceA1);
      const snapshot = await api(accountA.accessToken, "GET", `/teams/${teamId}/sync`);
      const host = (snapshot.body.hosts as Array<{ id: string; encrypted_payload: string }>).find((record) => record.id === "team-host")!;
      return decrypt<{ label: string }>(host.encrypted_payload, teamKey).label;
    };
    unreachable = true;
    try {
      deviceA1.vaults.scopeOfHost("team-host").hosts.update("team-host", draft("edited-offline"), secretRef);
      await deviceA1.settle();
    } finally {
      unreachable = false;
    }
    expect(await serverLabel()).not.toBe("edited-offline");

    // 다시 닿는다 — 다른 부름 없이 A 의 루프가 다시 해 올린다.
    await vi.waitFor(async () => expect(await serverLabel()).toBe("edited-offline"), { timeout: 10_000, interval: 200 });
    await deviceB.settle();
    expect(deviceB.vaults.getHost("team-host")).toMatchObject({ label: "edited-offline" });

    // 뒤의 시험은 B 가 붙인 이름을 본다 — 되돌려 둔다.
    deviceA1.vaults.scopeOfHost("team-host").hosts.update("team-host", draft("from-b"), secretRef);
    await deviceA1.settle();
    await deviceB.settle();
    expect(deviceB.vaults.getHost("team-host")).toMatchObject({ label: "from-b" });
  }, 60_000);

  it("A copies a personal host and its jump host into the team, and B connects with the copied password", async () => {
    // A1 의 개인 볼트: 점프 호스트를 거치는 호스트, 둘이 함께 쓰는 비밀번호.
    const { credentials, hosts: personalHosts } = deviceA1.vaults.personal;
    credentials.save({ secretRef: "secret:a-personal", label: "mine", password: "a-personal-pw" });
    const draft = (label: string) => ({
      kind: "ssh" as const,
      label,
      hostname: `${label}.internal`,
      port: 22,
      username: "ops",
      authType: "password" as const,
    });
    personalHosts.create("copy-bastion", draft("bastion"), "secret:a-personal");
    personalHosts.create("copy-web", { ...draft("web"), jumpHostIds: ["copy-bastion"] }, "secret:a-personal");

    const result = deviceA1.copies.copy({
      sourceVaultId: "personal",
      targetVaultId: teamId,
      selection: { kind: "hosts", hostIds: ["copy-web"] },
      targetGroupPath: "Shared",
    });
    await deviceA1.settle();
    await deviceB.settle();

    // B 는 팀 볼트에서 복사본을 받고, 점프 호스트도 복사본끼리 이어져 있으며, 비밀번호를 연다.
    const webOnB = deviceB.vaults.getHost(result.hostIds["copy-web"]) as Record<string, unknown> | null;
    expect(webOnB).toMatchObject({
      label: "web",
      groupName: "Shared",
      jumpHostIds: [result.hostIds["copy-bastion"]],
    });
    expect(deviceB.vaults.scopeOfHost(result.hostIds["copy-web"]).id).toBe(teamId);
    expect(deviceB.vaults.getHostInSameVault(result.hostIds["copy-web"], result.hostIds["copy-bastion"])).not.toBeNull();
    expect(deviceB.vaults.getCredential(String(webOnB?.secretRef))).toMatchObject({ password: "a-personal-pw" });
    // A 의 개인 원본은 그대로이고, B 의 개인 볼트에는 아무것도 오지 않는다.
    expect(personalHosts.list().map((host) => host.id).sort()).toEqual(["copy-bastion", "copy-web"]);
    expect(deviceB.vaults.personal.hosts.list()).toEqual([]);
  }, 60_000);

  it("A's own login to a team host follows A to A2, locked with A's key, and never reaches B", async () => {
    deviceA1.vaults.scopeOfHost("team-host").mine!.setCredentials("team-host", { username: "alice", authType: "password", password: "a-own-pw" });
    await deviceA1.settle();
    await deviceA2.settle();
    // settled() also resolves before backoff. Wait for the watch to apply this change without forcing another push.
    await vi.waitFor(() => {
      expect(deviceA2.vaults.scopeOfHost("team-host").mine!.credentials("team-host")).toMatchObject({ username: "alice", password: "a-own-pw" });
    }, { timeout: 10_000, interval: 100 });

    // 서버에는 A 의 개인 칸에만, A 의 개인 DEK 로 잠겨 있다 — 팀 키로는 안 열린다.
    const teamKey = teamKeyOf(deviceA1);
    const mine = await api(accountA.accessToken, "GET", `/teams/${teamId}/me`);
    const records = mine.body.hostCredentials as Array<{ id: string; encrypted_payload: string }>;
    expect(records.map((record) => record.id)).toEqual(["team-host"]);
    expect(decrypt(records[0].encrypted_payload, accountA.dekBase64)).toMatchObject({
      credentials: { username: "alice", password: "a-own-pw" },
    });
    expect(() => decrypt(records[0].encrypted_payload, teamKey)).toThrow();
    // B 의 개인 칸에도, 팀 레코드에도 없다.
    const theirs = await api(accountB.accessToken, "GET", `/teams/${teamId}/me`);
    expect(theirs.body.hostCredentials ?? []).toEqual([]);
    const team = await api(accountB.accessToken, "GET", `/teams/${teamId}/sync`);
    expect(team.body.hostCredentials ?? []).toEqual([]);
    expect(JSON.stringify(team.body)).not.toContain("a-own-pw");
    expect(deviceB.vaults.scopeOfHost("team-host").mine!.credentials("team-host")).toBeNull();

    // 지우면 A2 에서도 지워진다.
    deviceA1.vaults.scopeOfHost("team-host").mine!.setCredentials("team-host", null);
    await deviceA1.settle();
    await deviceA2.settle();
    await vi.waitFor(() => expect(deviceA2.vaults.scopeOfHost("team-host").mine!.credentials("team-host")).toBeNull(), {
      timeout: 10_000, interval: 100,
    });
  }, 60_000);

  it("A shares a host without its password: B gets the host only, while A and A2 connect with A's own", async () => {
    deviceA1.vaults.personal.credentials.save({ secretRef: "secret:a-quiet", label: "quiet", password: "a-quiet-pw" });
    deviceA1.vaults.personal.hosts.create(
      "quiet",
      { kind: "ssh", label: "quiet", hostname: "quiet.internal", port: 22, username: "ops", authType: "password" },
      "secret:a-quiet",
    );

    const result = deviceA1.copies.copy({
      sourceVaultId: "personal",
      targetVaultId: teamId,
      selection: { kind: "hosts", hostIds: ["quiet"] },
      shareSecrets: false,
    });
    await deviceA1.settle();
    await deviceB.settle();
    await deviceA2.settle();

    const copyId = result.hostIds.quiet;
    // B 는 호스트만 받는다 — 비밀값도 A 의 자격 증명도 없어서, 처음 접속할 때 자기 것을 넣는다.
    expect(deviceB.vaults.getHost(copyId)).toMatchObject({ label: "quiet", username: "ops", secretRef: null });
    expect(deviceB.vaults.scopeOfHost(copyId).mine!.credentials(copyId)).toBeNull();
    // A 의 두 기기는 A 의 자격 증명으로 그대로 붙는다.
    expect(deviceA1.vaults.scopeOfHost(copyId).mine!.credentials(copyId)).toEqual({ password: "a-quiet-pw" });
    expect(deviceA2.vaults.scopeOfHost(copyId).mine!.credentials(copyId)).toEqual({ password: "a-quiet-pw" });
    // 서버의 팀 레코드에는 어디에도 없다.
    const teamKey = teamKeyOf(deviceA1);
    const snapshot = await api(accountB.accessToken, "GET", `/teams/${teamId}/sync`);
    const opened = Object.values(snapshot.body)
      .filter((records): records is Array<{ encrypted_payload: string }> => Array.isArray(records))
      .flat()
      .filter((record) => typeof record?.encrypted_payload === "string")
      .map((record) => JSON.stringify(decrypt(record.encrypted_payload, teamKey)));
    expect(opened.some((text) => text.includes(copyId))).toBe(true);
    expect(opened.join("\n")).not.toContain("a-quiet-pw");
  }, 60_000);

  // AWS 정적 키와 tailnet auth key 는 사람의 인증 정보라 함께 공유여도 팀에 가지 않는다 — 팀에는 설정만. 키는 동기화하지
  // 않으니 공유한 기기(A1)에만 남아 거기서 바로 쓰고, A 의 다른 기기와 B 에는 없다.
  it("A shares an EC2 host and a tailnet host: the team gets the settings, the keys stay on the device that shared them", async () => {
    const at = new Date().toISOString();
    const { awsProfiles, tailnets, hosts: personalHosts } = deviceA1.vaults.personal;
    awsProfiles.save({
      id: "a-static",
      kind: "static",
      name: "a-prod",
      region: "ap-northeast-2",
      accessKeyId: "AKIAAONLY",
      secretAccessKey: "a-only-secret",
    });
    tailnets.save({ id: "a-tailnet", label: "corp", createdAt: at, updatedAt: at }, "tskey-a-only");
    personalHosts.create("a-ec2", {
      kind: "aws-ec2",
      label: "a-ec2",
      awsProfileId: "a-static",
      awsProfileName: "a-prod",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-0e2e000000000001",
    });
    personalHosts.create("a-tn", {
      kind: "ssh",
      label: "a-tn",
      hostname: "tn.internal",
      port: 22,
      username: "ops",
      authType: "password",
      tailnetId: "a-tailnet",
    });

    // 함께 공유(기본)로 복사한다.
    const result = deviceA1.copies.copy({
      sourceVaultId: "personal",
      targetVaultId: teamId,
      selection: { kind: "hosts", hostIds: ["a-ec2", "a-tn"] },
    });
    await deviceA1.settle();
    await deviceB.settle();
    await deviceA2.settle();

    const ec2OnB = deviceB.vaults.getHost(result.hostIds["a-ec2"]) as Record<string, unknown> | null;
    const tnOnB = deviceB.vaults.getHost(result.hostIds["a-tn"]) as Record<string, unknown> | null;
    const profileId = String(ec2OnB?.awsProfileId);
    const tailnetId = String(tnOnB?.tailnetId);
    expect(ec2OnB).toMatchObject({ awsProfileName: "a-prod" });

    // 서버의 팀 레코드에는 설정만 있다.
    const teamKey = teamKeyOf(deviceA1);
    const snapshot = await api(accountB.accessToken, "GET", `/teams/${teamId}/sync`);
    const opened = Object.values(snapshot.body)
      .filter((records): records is Array<{ encrypted_payload: string }> => Array.isArray(records))
      .flat()
      .filter((record) => typeof record?.encrypted_payload === "string")
      .map((record) => JSON.stringify(decrypt(record.encrypted_payload, teamKey)));
    expect(opened.some((text) => text.includes(profileId) && text.includes("a-prod"))).toBe(true);
    expect(opened.some((text) => text.includes(tailnetId) && text.includes("corp"))).toBe(true);
    expect(opened.join("\n")).not.toMatch(/AKIAAONLY|a-only-secret|tskey-a-only/);

    // 키는 A 의 개인 칸(/me)에도 올라가지 않는다.
    const mine = await api(accountA.accessToken, "GET", `/teams/${teamId}/me`);
    expect(mine.body.awsProfileCredentials ?? []).toEqual([]);
    expect(mine.body.tailnetCredentials ?? []).toEqual([]);

    // 공유한 A1 에서는 키가 채워져 바로 쓴다. A 의 다른 기기(A2)와 B 에는 없다 — 거기서는 넣어야 한다(Tailscale 은
    // 비워 두면 브라우저 로그인).
    const keysOn = (device: typeof deviceA1) => ({
      aws: device.vaults.getScope(teamId)!.awsProfiles.getById(profileId),
      authKey: device.vaults.getScope(teamId)!.tailnets.getById(tailnetId)?.authKey,
    });
    expect(keysOn(deviceA1)).toEqual({
      aws: expect.objectContaining({ accessKeyId: "AKIAAONLY", secretAccessKey: "a-only-secret" }),
      authKey: "tskey-a-only",
    });
    for (const device of [deviceA2, deviceB]) {
      expect(keysOn(device)).toEqual({
        aws: expect.objectContaining({ accessKeyId: "", secretAccessKey: "" }),
        authKey: undefined,
      });
    }
  }, 60_000);

  it("delivers distinct MCP start and finish records to B without command output or local paths", async () => {
    const { DesktopBackend } = await import("./external-mcp/backend");
    const { Operations } = await import("./external-mcp/operations");
    const backend = new DesktopBackend({
      vaults: deviceA1.vaults,
      settings: { get: () => ({ serverUrl: baseUrl }) },
      activityLogs: {
        upsertAppend(record: ActivityLogRecord) {
          deviceA1.act(record);
        },
      },
    } as unknown as import("./ipc/context").MainIpcContext);
    const execute = vi.spyOn(backend, "run").mockResolvedValue({ stdout: "private-output", exitCode: 0 });
    const ops = new Operations(path.join(deviceA1.dataDir, "mcp-test.json"), backend);
    const caller = { account: "A", program: "codex", owner: "bridge", valid: () => true };
    const command = { hostId: "team-host", requestId: "cmd", command: "pwd" } as import("./external-mcp/operations").Args;
    const first = await ops.call(caller, "run_command", command);
    expect(first.state).toBe("succeeded");
    await ops.call(caller, "run_command", command);
    expect(execute).toHaveBeenCalledOnce();
    const localPath = process.platform === "win32" ? "C:\\private\\local-source" : "/private/local-source";
    const transfer = await ops.call(caller, "upload_file", {
      hostId: "team-host", requestId: "file", localPath, remotePath: "/tmp/target",
    } as import("./external-mcp/operations").Args);
    await deviceA1.sync.flushLogs(10_000);
    const rows = await deviceB.sync.readLog(teamId, { limit: 10 });
    for (const id of [first.operationId, transfer.operationId]) {
      const lines = rows.filter(row => (row.activity?.record.metadata as Record<string, unknown> | undefined)?.operationId === id);
      expect(lines.map(row => row.activity!.phase).sort()).toEqual(["end", "start"]);
      expect(JSON.stringify(lines)).not.toMatch(/private-output|local-source/);
      for (const row of lines) {
        expect(row.activity!.record.metadata).toMatchObject({ agent: "codex", vaultId: teamId });
      }
    }
  }, 60_000);

  // 팀 호스트 세션은 접속 기록과 녹화가 팀에 남는다 — 서버는 잠긴 것만 보고, B 는 받아 열어 본다.
  const recordingIds = [
    "5e1f0c3a-1b2c-4d5e-8f60-000000000001",
    "5e1f0c3a-1b2c-4d5e-8f60-000000000002",
    "5e1f0c3a-1b2c-4d5e-8f60-000000000003",
    "5e1f0c3a-1b2c-4d5e-8f60-000000000004",
  ];

  it("A's team host session reaches B as activity and a recording B plays exactly like A's file", async () => {
    let sawLive = false;
    const { replayDir, segments } = await recordTeamSession(deviceA1, recordingIds[0]!, async () => {
      // 아직 세션 중 — B 는 이미 접속 줄을 보고 녹화를 열 수 있다.
      const [status] = await deviceB.sync.replayStatuses(teamId, [recordingIds[0]!]);
      expect(status).toMatchObject({ state: "live", authorEmail: accountA.email });
      expect(status!.segmentCount).toBeGreaterThan(0);
      const [start] = await deviceB.sync.readLog(teamId, { limit: 1 });
      expect(start).toMatchObject({ authorEmail: accountA.email, activity: { phase: "start" } });
      expect(start!.activity!.record.metadata).toMatchObject({ status: "connected", recordingId: recordingIds[0] });
      sawLive = true;
    });
    expect(sawLive).toBe(true);
    expect(segments).toBeGreaterThan(1);

    // 끝난 뒤 — 끝 줄과 끝난 녹화.
    const [end] = await deviceB.sync.readLog(teamId, { limit: 1 });
    expect(end).toMatchObject({ authorEmail: accountA.email, activity: { phase: "end" } });
    expect(end!.activity!.record.metadata).toMatchObject({ status: "closed", recordingId: recordingIds[0] });
    // 멤버는 남의 녹화를 받지 못한다(관리자 이상과 녹화한 사람만). 기록과 녹화가 있다는 것은 본다.
    expect((await deviceB.sync.replayStatuses(teamId, [recordingIds[0]!]))[0]).toMatchObject({ state: "ended", viewable: false });
    await expect(deviceB.viewer.load(teamId, recordingIds[0]!)).rejects.toMatchObject({ code: "team_replay_forbidden" });
    // A 가 B 를 관리자로 올리면 B 도 모두의 녹화를 본다.
    await deviceA1.teams.setMemberRole(teamId, accountB.userId, "admin");
    await deviceB.settle();
    expect(deviceB.vaults.getTeam(teamId)?.team.role).toBe("admin");
    expect((await deviceB.sync.replayStatuses(teamId, [recordingIds[0]!]))[0]).toMatchObject({ viewable: true });
    const { view, played } = await playTeamRecording(deviceB, recordingIds[0]!);
    expect(view.team).toMatchObject({ teamId, authorEmail: accountA.email, state: "ended" });
    expect(view.team!.commands!.blocks.map((block) => block.command)).toEqual(["ls -la", "uptime"]);
    expect(view).toMatchObject({ hostLabel: "from-b", connectionDetails: "ops@prod.internal:22", initialCols: 80 });
    expect(sameEntries(played, await readLocalRecording(replayDir, recordingIds[0]!))).toBe(true);
    expect(existsSync(path.join(deviceB.replayCacheDir, teamId, recordingIds[0]!))).toBe(true);

    // 서버에는 잠긴 것만 있다 — 호스트 이름도 명령도 평문으로 없다.
    const rawEvents = await api(accountB.accessToken, "GET", `/teams/${teamId}/events`);
    expect(rawEvents.status).toBe(200);
    expect(JSON.stringify(rawEvents.body)).not.toMatch(/from-b|prod\.internal/);
    const rawReplay = await api(accountB.accessToken, "GET", `/teams/${teamId}/replays/${recordingIds[0]}`);
    expect(JSON.stringify(rawReplay.body)).not.toMatch(/from-b|ls -la|uptime/);
  }, 60_000);

  it("keeps only the newest recordings: the oldest is gone for B, and B's copy of it goes too", async () => {
    await recordTeamSession(deviceA1, recordingIds[1]!);
    await recordTeamSession(deviceA1, recordingIds[2]!);

    const statuses = await deviceB.sync.replayStatuses(teamId, recordingIds.slice(0, 3));
    expect(Object.fromEntries(statuses.map((status) => [status.recordingId, status.state]))).toEqual({
      [recordingIds[0]!]: "deleted",
      [recordingIds[1]!]: "ended",
      [recordingIds[2]!]: "ended",
    });
    await expect(deviceB.viewer.load(teamId, recordingIds[0]!)).rejects.toMatchObject({ code: "team_replay_deleted" });
    // 지워진 녹화의 캐시도 지운다.
    expect(existsSync(path.join(deviceB.replayCacheDir, teamId, recordingIds[0]!))).toBe(false);
    await expect(playTeamRecording(deviceB, recordingIds[2]!)).resolves.toMatchObject({ view: { team: { state: "ended" } } });
  }, 60_000);

  it("a member who leaves stays in the team's history: A sees C's session, recording and leaving", async () => {
    const accountC = await createAccount("c@team-e2e.test");
    const deviceC = await createDevice("c", accountC);
    const invite = await deviceA1.teams.createInvite(teamId);
    await expect(deviceC.teams.join(invite.link)).resolves.toMatchObject({ id: teamId, role: "member" });
    await deviceC.settle();
    expect(deviceC.vaults.scopeOfHost("team-host").id).toBe(teamId);

    const { replayDir } = await recordTeamSession(deviceC, recordingIds[3]!);
    // 멤버라 A 의 녹화는 못 받고, 자기 녹화는 받는다.
    await expect(deviceC.viewer.load(teamId, recordingIds[2]!)).rejects.toMatchObject({ code: "team_replay_forbidden" });
    await playTeamRecording(deviceC, recordingIds[3]!);
    expect(existsSync(path.join(deviceC.replayCacheDir, teamId))).toBe(true);
    await deviceC.teams.leave(teamId);
    // C 의 기기에서 팀이 지워지며 팀 녹화 캐시도 지워진다.
    expect(existsSync(path.join(deviceC.replayCacheDir, teamId))).toBe(false);
    expect(deviceC.uploads.isPending(recordingIds[3]!)).toBe(false);

    const recent = await deviceA1.sync.readLog(teamId, { limit: 10 });
    expect(recent[0]).toMatchObject({ source: "server", memberChange: { type: "member_left", email: accountC.email } });
    expect(recent.some((item) => item.memberChange?.type === "member_joined" && item.memberChange.email === accountC.email)).toBe(true);
    const sessionOfC = recent.filter((item) => item.authorEmail === accountC.email && item.activity?.record.kind === "session-lifecycle");
    expect(sessionOfC.map((item) => item.activity!.phase)).toEqual(["end", "start"]);

    const { view, played } = await playTeamRecording(deviceA1, recordingIds[3]!);
    expect(view.team).toMatchObject({ authorEmail: accountC.email, state: "ended" });
    expect(sameEntries(played, await readLocalRecording(replayDir, recordingIds[3]!))).toBe(true);
    expect((await deviceA1.teams.listMembers(teamId)).map((member) => member.email).sort()).toEqual([accountA.email, accountB.email]);
  }, 60_000);

  it("A's own devices see each other's activity and recordings once A turns it on, and keep it to themselves once A turns it off", async () => {
    const shown = (device: Device) => new Map(device.logs.withOthers([]).map((record) => [record.id, record]));
    const personal = (id: string) => ({ ...sessionRecord(id, "closed", "", new Date().toISOString(), "a-own-host"), id, kind: "generic" }) as ActivityLogRecord;
    const rawEvents = () => api(accountA.accessToken, "GET", "/me/history/events");
    deviceA1.act(personal("before-turning-on"));
    await deviceA1.sync.flushLogs(10_000);
    expect((await rawEvents()).body.events).toEqual([]);

    // A2 에서 켜면 A1 도 따른다. 켜기 전의 일도 서로 보인다. 팀의 일은 섞이지 않는다.
    deviceA2.vaults.personal.settings.setHistory({ enabled: true, excludedDeviceIds: [] });
    await deviceA2.settle();
    await deviceA1.settle();
    await vi.waitFor(() => expect(deviceA1.logs.sendsPersonal).toBe(true), { timeout: 10_000 });
    await vi.waitFor(
      async () => {
        await deviceA2.settle();
        expect(shown(deviceA2).get("before-turning-on")).toMatchObject({ deviceName: "a1" });
      },
      { timeout: 20_000, interval: 200 },
    );
    expect([...shown(deviceA2).values()].some(({ metadata }) => metadata?.hostId === "team-host")).toBe(false);

    // 접속과 녹화 — 본문은 열 때 받는다.
    const recordingId = "5e1f0c3a-1b2c-4d5e-8f60-000000000011";
    const { replayDir } = await recordTeamSession(deviceA1, recordingId, undefined, { vaultId: "personal", hostId: "a-own-host" });
    await vi.waitFor(
      async () => {
        await deviceA2.settle();
        expect(shown(deviceA2).get(`session:session-${recordingId}`)).toMatchObject({ metadata: { status: "closed", hasReplay: true, replaySource: "personal" } });
      },
      { timeout: 20_000, interval: 200 },
    );
    const { view, played } = await playTeamRecording(deviceA2, recordingId, "personal");
    expect(view.team!.commands!.blocks.map((block) => block.command)).toEqual(["ls -la", "uptime"]);
    expect(sameEntries(played, await readLocalRecording(replayDir, recordingId))).toBe(true);
    // 서버에는 잠긴 것만 있고, 다른 계정은 볼 수 없다.
    const sealed = await rawEvents();
    expect(sealed.body.events).toHaveLength(3);
    expect(JSON.stringify(sealed.body)).not.toMatch(/before-turning-on|a-own-host/);
    expect((await api(accountB.accessToken, "GET", "/me/history/events")).body.events).toEqual([]);

    // A1 에서 끄면 A2 가 받아 둔 것도 사라지고, 그 뒤의 일은 이 기기에만 남는다.
    deviceA1.vaults.personal.settings.setHistory({ enabled: false, excludedDeviceIds: [] });
    await deviceA1.settle();
    await vi.waitFor(() => expect(shown(deviceA2).size).toBe(0), { timeout: 10_000 });
    deviceA1.act(personal("after-turning-off"));
    await deviceA1.sync.flushLogs(10_000);
    expect((await rawEvents()).body.events).toHaveLength(3);
  }, 90_000);

  it("a viewer reads and trusts but never writes the team, until A makes them a member", async () => {
    const accountD = await createAccount("d@team-e2e.test");
    const deviceD = await createDevice("d", accountD);
    const invite = await deviceA1.teams.createInvite(teamId, { role: "viewer" });
    await expect(deviceD.teams.previewInvite(invite.link)).resolves.toMatchObject({ status: "ok", role: "viewer" });
    await expect(deviceD.teams.join(invite.link)).resolves.toMatchObject({ id: teamId, role: "viewer" });
    await deviceD.settle();
    expect(deviceD.vaults.getHost("team-host")).toMatchObject({ label: "from-b" });

    // 읽기 전용은 팀 것을 고치지 못한다 — 메인이 먼저 막고, 서버도 거절한다.
    expect(() => deviceD.vaults.getScope(teamId)!.hosts.create("d-host", { kind: "ssh", label: "d", hostname: "d.internal", port: 22, username: "u", authType: "password" } as never, null)).toThrow(
      expect.objectContaining({ name: "VaultReadOnlyError" }),
    );
    const forced = await api(accountD.accessToken, "POST", `/teams/${teamId}/sync`, {
      hosts: [{ id: "forced", encrypted_payload: "x", updated_at: new Date().toISOString() }],
    });
    expect(forced).toMatchObject({ status: 403, body: { code: "team_read_only" } });
    await expect(deviceD.teams.createInvite(teamId)).rejects.toMatchObject({ code: "team_admin_only" });

    // 접속하며 신뢰한 호스트 키는 D 의 내 칸에 간다. 팀의 호스트 키에는 없다.
    const teamKnownHosts = () => deviceA1.vaults.getTeam(teamId)!.vault.list("knownHosts").length;
    const before = teamKnownHosts();
    deviceD.vaults.scopeOfHost("team-host").knownHosts.trust({
      hostId: "team-host",
      hostLabel: "from-b",
      host: "prod.internal",
      port: 22,
      algorithm: "ssh-ed25519",
      publicKeyBase64: "AAAAC3NzaC1lZDI1NTE5AAAAID",
      fingerprintSha256: "SHA256:viewer-trusted",
    });
    await deviceD.settle();
    expect(deviceD.vaults.scopeOfHost("team-host").knownHosts.find({ host: "prod.internal", port: 22, algorithm: "ssh-ed25519" })).toMatchObject({
      fingerprintSha256: "SHA256:viewer-trusted",
    });
    const privateSlot = await api(accountD.accessToken, "GET", `/teams/${teamId}/me`);
    expect((privateSlot.body.hostPrefs as unknown[]).length).toBeGreaterThan(0);
    await deviceA1.settle();
    expect(teamKnownHosts()).toBe(before);

    // A 가 멤버로 올리면 D 의 기기는 팀 감시로 알고, 그때부터 고친 것이 팀에 간다.
    await deviceA1.teams.setMemberRole(teamId, accountD.userId, "member");
    await deviceD.settle();
    expect(deviceD.vaults.getTeam(teamId)?.team.role).toBe("member");
    deviceD.vaults.getScope(teamId)!.hosts.create("d-host", { kind: "ssh", label: "from-d", hostname: "d.internal", port: 22, username: "u", authType: "password" } as never, null);
    await deviceD.settle();
    await deviceA1.settle();
    expect(deviceA1.vaults.getHost("d-host")).toMatchObject({ label: "from-d" });

    // 멤버가 지운 것은 볼트 이력에 남아 팀이 함께 본다.
    deviceD.save(() => deviceD.vaults.removeHosts(["d-host"]));
    await deviceD.settle();
    await deviceA1.settle();
    expect(deviceA1.vaultHistory.list(teamId).sets[0]).toMatchObject({
      by: { userId: accountD.userId, email: accountD.email },
      items: [{ kind: "hosts", recordId: "d-host", label: "from-d", deleted: true }],
    });
    await deviceD.teams.leave(teamId);
  }, 60_000);

  it("A restores a host B deleted with its password and jump host, though B removed those in a later push", async () => {
    // 녹화 보기 때 관리자로 올린 B 를 멤버로 — 지우고 복원하는 것은 멤버도 한다.
    const adminLink = await deviceB.teams.createInvite(teamId);
    const ownerLink = await deviceA1.teams.createInvite(teamId);
    await deviceA1.teams.setMemberRole(teamId, accountB.userId, "member");
    expect(await deviceA1.teams.previewInvite(adminLink.link)).toEqual({ status: "expired" });
    expect(await deviceA1.teams.previewInvite(ownerLink.link)).toMatchObject({ status: "ok" });
    await deviceB.settle();
    expect(deviceB.vaults.getTeam(teamId)?.team.role).toBe("member");
    const scope = deviceA1.vaults.getScope(teamId)!;
    const dbSecret = "secret:e2e-restore-db";
    scope.credentials.save({ secretRef: dbSecret, label: "restore-db", password: "s3cret" });
    const ssh = (label: string, hostname: string, extra: Record<string, unknown> = {}) =>
      ({ kind: "ssh", label, hostname, port: 22, username: "ops", authType: "password", ...extra }) as never;
    deviceA1.vaults.getScope(teamId)!.hosts.create("restore-jump", ssh("restore-jump", "jump.internal"), null);
    deviceA1.vaults.getScope(teamId)!.hosts.create("restore-db", ssh("restore-db", "db.internal", { jumpHostIds: ["restore-jump"] }), dbSecret);
    await deviceA1.settle();
    await deviceB.settle();
    expect(deviceB.vaults.getHost("restore-db")).toMatchObject({ label: "restore-db" });

    // B 가 앱의 지우기처럼 지운다 — 호스트를 먼저 올리고, 안 쓰게 된 비밀번호와 점프 호스트는 다음 올리기에.
    deviceB.save(() => deviceB.vaults.removeHosts(["restore-db"]));
    await deviceB.settle();
    deviceB.save(() => {
      deviceB.vaults.getScope(teamId)!.credentials.remove(dbSecret);
      deviceB.vaults.removeHosts(["restore-jump"]);
    });
    await deviceB.settle();
    await deviceA1.settle();
    expect(deviceA1.vaults.getHost("restore-db")).toBeNull();

    const [cleanup, removal] = deviceA1.vaultHistory.list(teamId).sets;
    expect(deviceB.vaultHistory.list(teamId).sets.slice(0, 2)).toEqual([cleanup, removal]);
    expect(cleanup!.items.map((item) => [item.kind, item.recordId, item.deleted]).sort()).toEqual([
      ["hosts", "restore-jump", true],
      ["secrets", dbSecret, true],
    ]);
    expect(removal).toMatchObject({
      by: { email: accountB.email },
      items: [{ kind: "hosts", recordId: "restore-db", label: "restore-db", deleted: true, currentLabel: null }],
      changedLater: false,
      restored: false,
    });

    const outcome = deviceA1.vaultHistory.restore(teamId, removal!);
    expect(outcome).toMatchObject({ status: "restored", restored: [{ recordId: "restore-db" }], skipped: [] });
    expect(outcome.status === "restored" ? outcome.dependencies.map((record) => record.recordId).sort() : null).toEqual(
      ["restore-jump", dbSecret].sort(),
    );
    await deviceA1.settle();
    await deviceB.settle();
    expect(deviceB.vaults.getHost("restore-db")).toMatchObject({ label: "restore-db", jumpHostIds: ["restore-jump"] });
    expect(deviceB.vaults.getHost("restore-jump")).toMatchObject({ label: "restore-jump" });
    expect(deviceB.vaults.getCredential(dbSecret)).toMatchObject({ password: "s3cret" });
    expect(deviceB.vaultHistory.list(teamId).sets.find((set) => set.set === removal!.set)).toMatchObject({ restored: true });
  }, 60_000);

  it("A reverts B's rename without touching B's later address edit, and asks before overwriting a later rename", async () => {
    const draft = (label: string, hostname: string) =>
      ({ kind: "ssh", label, hostname, port: 22, username: "ops", authType: "password", jumpHostIds: ["restore-jump"] }) as never;
    const edit = (device: Device, label: string, hostname: string) =>
      device.save(() => device.vaults.scopeOfHost("restore-db").hosts.update("restore-db", draft(label, hostname), "secret:e2e-restore-db"));
    edit(deviceB, "restore-db-2", "db.internal");
    edit(deviceB, "restore-db-2", "db2.internal");
    await deviceB.settle();
    await deviceA1.settle();

    const [addressEdit, rename] = deviceA1.vaultHistory.listRecord(teamId, "hosts", "restore-db");
    expect(addressEdit!.items[0]!.fields).toEqual([{ name: "hostname", was: "db.internal", now: "db2.internal" }]);
    expect(rename).toMatchObject({ changedLater: false, by: { email: accountB.email } });
    expect(deviceA1.vaultHistory.restore(teamId, rename!)).toMatchObject({ status: "restored" });
    await deviceA1.settle();
    await deviceB.settle();
    expect(deviceB.vaults.getHost("restore-db")).toMatchObject({ label: "restore-db", hostname: "db2.internal" });
    // 되돌린 것도 A 의 새 변경으로 남아 다시 되돌릴 수 있다.
    expect(deviceB.vaultHistory.list(teamId).sets[0]).toMatchObject({
      by: { email: accountA.email },
      items: [{ fields: [{ name: "label", was: "restore-db-2", now: "restore-db" }] }],
    });

    edit(deviceB, "restore-db-3", "db2.internal");
    await deviceB.settle();
    await deviceA1.settle();
    const asked = deviceA1.vaultHistory.restore(teamId, rename!);
    expect(asked).toMatchObject({ status: "needs-confirm", overwrites: [{ recordId: "restore-db", by: { email: accountB.email } }] });
    expect(deviceA1.vaults.getHost("restore-db")).toMatchObject({ label: "restore-db-3" });
    expect(deviceA1.vaultHistory.restore(teamId, rename!, { overwrite: true })).toMatchObject({ status: "restored" });
    await deviceA1.settle();
    await deviceB.settle();
    expect(deviceB.vaults.getHost("restore-db")).toMatchObject({ label: "restore-db", hostname: "db2.internal" });
  }, 60_000);

  it("A and B edit different fields of the same host while both are offline, and both edits survive", async () => {
    const draft = (extra: object) =>
      ({ kind: "ssh", label: "restore-db", hostname: "db2.internal", port: 22, username: "ops", authType: "password", jumpHostIds: ["restore-jump"], ...extra }) as never;
    deviceA1.save(() => deviceA1.vaults.scopeOfHost("restore-db").hosts.update("restore-db", draft({ port: 2222 }), "secret:e2e-restore-db"));
    deviceB.save(() => deviceB.vaults.scopeOfHost("restore-db").hosts.update("restore-db", draft({ username: "deploy" }), "secret:e2e-restore-db"));
    await deviceB.settle();
    await deviceA1.settle();
    await deviceA1.settle();
    await deviceB.settle();
    await deviceA1.settle();
    for (const device of [deviceA1, deviceB]) {
      expect(device.vaults.getHost("restore-db")).toMatchObject({ port: 2222, username: "deploy" });
    }
  }, 60_000);

  it("removing B wipes B's copy and the old link stops working", async () => {
    await deviceA1.teams.removeMember(teamId, accountB.userId);
    await deviceB.settle();

    expect(deviceB.vaults.listTeams()).toEqual([]);
    expect(readdirSync(deviceB.vaultDir)).toEqual(["personal.json"]);
    expect(deviceB.vaults.getHost("team-host")).toBeNull();
    expect(deviceB.vaults.getCredential(secretRef)).toBeNull();
    await expect(deviceB.teams.getInviteInfo(link)).rejects.toMatchObject({ code: "team_invite_invalid" });
    // 취소된 링크는 다시 복사할 수도 없다.
    const invites = await deviceA1.teams.listInvites(teamId);
    expect(invites.length).toBeGreaterThan(0);
    expect(invites.map((invite) => invite.link)).toEqual(invites.map(() => null));
    // A 쪽은 그대로다.
    expect(deviceA1.vaults.getHost("team-host")).toMatchObject({ label: "from-b" });
    expect((await deviceA1.teams.listMembers(teamId)).map((member) => member.email)).toEqual([accountA.email]);
  }, 60_000);

  // 옛 앱을 올려 처음 켠 기기다. 옛 상태 파일의 것이 볼트로 들어와, 못 올렸던 것이 올라가고 서버의 것과 합쳐진다. 옛 메인이 지움 기록의
  // id 자리에 배열을 쓴 적이 있다(서버가 묶음째 거절한다) — 그런 것이 있어도 나머지는 올라간다.
  it("takes over what an older build left on the device and uploads what it could not", async () => {
    const account = await createAccount("p@team-e2e.test");
    const draft = (label: string): HostDraft => ({ kind: "ssh", label, hostname: `${label}.internal`, port: 22, username: "ubuntu", authType: "password" });
    const first = await createDevice("p1", account);
    first.vaults.personal.hosts.create("p-deleted", draft("gone"));
    first.vaults.personal.hosts.create("p-server", draft("server"));
    await first.settle();

    const at = new Date().toISOString();
    const record = (id: string, label: string) => ({ id, ...draft(label), createdAt: at, updatedAt: at });
    const upgraded = await createDevice("p2", account, {
      schemaVersion: 1,
      settings: { updatedAt: at },
      data: {
        hosts: [record("p-first", "first"), record("p-second", "second")],
        syncOutbox: [
          { kind: "secrets", recordId: ["secret:a", "secret:b"], deletedAt: at },
          { kind: "hosts", recordId: "p-deleted", deletedAt: at },
        ],
      },
    });
    await expect(upgraded.settle()).resolves.toMatchObject({ status: "ready", errorMessage: null, pendingPush: false });

    const { hosts } = (await api(account.accessToken, "GET", "/sync")).body as { hosts: Array<{ id: string; deleted_at?: string | null }> };
    expect(hosts.filter((host) => !host.deleted_at).map((host) => host.id).sort()).toEqual(["p-first", "p-second", "p-server"]);
    await first.settle();
    for (const device of [first, upgraded]) {
      expect(device.vaults.personal.hosts.list().map((host) => host.id).sort(), device.name).toEqual(["p-first", "p-second", "p-server"]);
    }
  }, 60_000);

  // 다른 기기(다른 멤버의 기기도 같다)의 시계가 빠르면 그 기기가 고친 레코드의 시각이 내 '지금'보다 뒤다. 예전에는 그 레코드를
  // 고치거나 지워도 올라가지 않고 다음 받기에서 덮였다(2026-11-02 리뷰). 실제 서버에서도 내 수정·지움이 간다.
  it("lets an edit and a deletion win over a device whose clock runs an hour ahead", async () => {
    const draft = (label: string) => ({
      kind: "ssh" as const,
      label,
      hostname: "skew.internal",
      port: 22,
      username: "ubuntu",
      authType: "password" as const,
    });
    const teamKey = teamKeyOf(deviceA1);
    const serverLabel = async () => {
      const body = (await api(accountA.accessToken, "GET", `/teams/${teamId}/sync`)).body;
      const row = (body.hosts as Array<{ id: string; encrypted_payload: string; deleted_at?: string | null }>).find(
        (record) => record.id === "skew-host",
      );
      return !row ? "(none)" : row.deleted_at ? "(deleted)" : (decrypt(row.encrypted_payload, teamKey) as { label: string }).label;
    };
    const onFastClock = async (work: () => Promise<void>) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 60 * 60 * 1000);
      try {
        await work();
      } finally {
        vi.useRealTimers();
      }
    };

    deviceA1.vaults.getScope(teamId)!.hosts.create("skew-host", draft("first"), null);
    await deviceA1.settle();
    await deviceA2.settle();

    await onFastClock(async () => {
      deviceA2.vaults.scopeOfHost("skew-host").hosts.update("skew-host", draft("from-fast-clock"), null);
      await deviceA2.settle();
    });
    await deviceA1.settle();
    expect(deviceA1.vaults.getHost("skew-host")).toMatchObject({ label: "from-fast-clock" });

    deviceA1.vaults.scopeOfHost("skew-host").hosts.update("skew-host", draft("from-a1-after"), null);
    await deviceA1.settle();
    await deviceA2.settle();
    expect(await serverLabel()).toBe("from-a1-after");
    expect(deviceA2.vaults.getHost("skew-host")).toMatchObject({ label: "from-a1-after" });

    await onFastClock(async () => {
      deviceA2.vaults.scopeOfHost("skew-host").hosts.update("skew-host", draft("again-fast"), null);
      await deviceA2.settle();
    });
    await deviceA1.settle();
    deviceA1.vaults.removeHosts(["skew-host"]);
    await deviceA1.settle();
    await deviceA2.settle();
    expect(await serverLabel()).toBe("(deleted)");
    expect(deviceA1.vaults.getHost("skew-host")).toBeNull();
    expect(deviceA2.vaults.getHost("skew-host")).toBeNull();
  }, 60_000);

  // 내 칸(별표·내 자격 증명)도 같다. 예전에는 시계 빠른 내 다른 기기가 둔 것을 받은 뒤 이 기기에서 고치거나, 그 기기가 지운
  // 것을 이 기기에서 다시 두면 올라가지 않고 다음 받기에서 덮였다.
  it("lets my own values set on this device win over my other device whose clock runs an hour ahead", async () => {
    const credentials = (password: string) => ({ username: "alice", authType: "password" as const, password });
    const serverCredentials = async () => {
      const body = (await api(accountA.accessToken, "GET", `/teams/${teamId}/me`)).body;
      const row = (body.hostCredentials as Array<{ id: string; encrypted_payload: string; deleted_at?: string | null }> | undefined)?.find(
        (record) => record.id === "skew-mine",
      );
      return !row
        ? "(none)"
        : row.deleted_at
          ? "(deleted)"
          : decrypt<{ credentials: { password: string } }>(row.encrypted_payload, accountA.dekBase64).credentials.password;
    };
    const onFastClock = async (work: () => Promise<void>) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 60 * 60 * 1000);
      try {
        await work();
      } finally {
        vi.useRealTimers();
      }
    };
    deviceA1.vaults.getScope(teamId)!.hosts.create(
      "skew-mine",
      { kind: "ssh", label: "mine", hostname: "mine.internal", port: 22, username: "ubuntu", authType: "password" },
      null,
    );
    await deviceA1.settle();
    await deviceA2.settle();

    // 시계 빠른 A2 가 별표와 내 자격 증명을 두고, A1 이 받는다.
    await onFastClock(async () => {
      deviceA2.vaults.scopeOfHost("skew-mine").hosts.setFavorite("skew-mine", true);
      deviceA2.vaults.scopeOfHost("skew-mine").mine!.setCredentials("skew-mine", credentials("from-fast-clock"));
      await deviceA2.settle();
    });
    await deviceA1.settle();
    expect(deviceA1.vaults.getHost("skew-mine")).toMatchObject({ favorite: true });
    expect(deviceA1.vaults.scopeOfHost("skew-mine").mine!.credentials("skew-mine")).toEqual(credentials("from-fast-clock"));

    // A1 에서 고친 것이 서버와 A2 로 간다.
    deviceA1.vaults.scopeOfHost("skew-mine").hosts.setFavorite("skew-mine", false);
    deviceA1.vaults.scopeOfHost("skew-mine").mine!.setCredentials("skew-mine", credentials("from-a1-after"));
    await deviceA1.settle();
    await deviceA2.settle();
    expect(await serverCredentials()).toBe("from-a1-after");
    expect(deviceA2.vaults.getHost("skew-mine")).toMatchObject({ favorite: null });
    expect(deviceA2.vaults.scopeOfHost("skew-mine").mine!.credentials("skew-mine")).toEqual(credentials("from-a1-after"));

    // 시계 빠른 A2 가 지운 것을 A1 이 받고 다시 둔다.
    await onFastClock(async () => {
      deviceA2.vaults.scopeOfHost("skew-mine").mine!.setCredentials("skew-mine", null);
      await deviceA2.settle();
    });
    await deviceA1.settle();
    expect(deviceA1.vaults.scopeOfHost("skew-mine").mine!.credentials("skew-mine")).toBeNull();
    deviceA1.vaults.scopeOfHost("skew-mine").mine!.setCredentials("skew-mine", credentials("again-on-a1"));
    await deviceA1.settle();
    await deviceA2.settle();
    expect(await serverCredentials()).toBe("again-on-a1");
    expect(deviceA2.vaults.scopeOfHost("skew-mine").mine!.credentials("skew-mine")).toEqual(credentials("again-on-a1"));

    // A1 이 지웠다가 다시 둔다 — 그 칸의 시각은 A2 의 시계 쪽에 있다.
    deviceA1.vaults.scopeOfHost("skew-mine").mine!.setCredentials("skew-mine", null);
    await deviceA1.settle();
    expect(await serverCredentials()).toBe("(deleted)");
    deviceA1.vaults.scopeOfHost("skew-mine").mine!.setCredentials("skew-mine", credentials("third-on-a1"));
    await deviceA1.settle();
    await deviceA2.settle();
    expect(await serverCredentials()).toBe("third-on-a1");
    for (const device of [deviceA1, deviceA2]) {
      expect(device.vaults.scopeOfHost("skew-mine").mine!.credentials("skew-mine"), device.name).toEqual(credentials("third-on-a1"));
    }
  }, 60_000);
});
