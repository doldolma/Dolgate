import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PERSONAL_VAULT, type SyncHttpRequest, type SyncHttpResponse, type SyncVault } from "@shared";

import { FakeSyncDevice, waitUntil } from "./sync-loop-device.test-support";

/*
 * 동기화 루프를 실제 서버(services/sync-api, SQLite 임시)에 붙인다 — 계정 A 의 기기 둘(a1·a2)과 계정 B 의 기기 하나(b). 루프는
 * 가짜 기기(저장·암호 흉내)로 돌고, 요청은 실제 HTTP 다. 팀 관리(만들기·링크·참여·키 사본·빼기)는 앱의 일반 API 호출 자리라
 * 시험이 직접 부른다.
 *
 *   DOLGATE_SYNC_LOOP_E2E=1 npx vitest run --config vite.main.config.ts src/main/sync-loop.e2e.test.ts
 */

const RUN = process.env.DOLGATE_SYNC_LOOP_E2E === "1";
const SYNC_API_DIR = fileURLToPath(new URL("../../../../services/sync-api", import.meta.url));
const CLIENT_HEADERS = { "X-Dolgate-Client": "desktop", "X-Dolgate-Client-Version": "1.9.14" };
const P = PERSONAL_VAULT;
const team = (teamId: string): SyncVault => ({ kind: "team", teamId });
const mine = (teamId: string): SyncVault => ({ kind: "teamMine", teamId });
const REAL_TIMING = { retryMs: [50, 100, 200], watchTimeoutMs: 45_000, quickAnswerMs: 500, noWatchPollMs: 30_000 };

interface Account {
  userId: string;
  token: string;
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

describe.skipIf(!RUN)("동기화 루프 — 실제 서버", () => {
  let workDir = "";
  let baseUrl = "";
  let server: ChildProcess | null = null;
  let serverLog = "";
  let accountA: Account;
  let accountB: Account;
  let a1: FakeSyncDevice;
  let a2: FakeSyncDevice;
  let b: FakeSyncDevice;
  let teamId = "";
  /** 기기마다 보낸 요청(방법 경로). */
  const requests = new Map<FakeSyncDevice, string[]>();

  async function api(token: string | null, method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(new URL(pathname, baseUrl), {
      method,
      headers: {
        ...CLIENT_HEADERS,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  }

  async function createAccount(email: string): Promise<Account> {
    const signup = await api(null, "POST", "/auth/signup", { email, password: "supersecure-pass" });
    expect(signup.status, JSON.stringify(signup.body)).toBe(201);
    const session = signup.body as { user: { id: string }; tokens: { accessToken: string }; vaultBootstrap?: { epoch?: number } };
    const vault = await api(session.tokens.accessToken, "POST", "/auth/vault", {
      wrappedDekBase64: randomBytes(60).toString("base64"),
      dekVerifierBase64: randomBytes(32).toString("base64"),
      kdf: { algorithm: "argon2id", saltBase64: randomBytes(16).toString("base64"), memoryKib: 64 * 1024, timeCost: 3, parallelism: 1 },
      expectedEpoch: session.vaultBootstrap?.epoch ?? 0,
    });
    expect(vault.status, JSON.stringify(vault.body)).toBe(200);
    return { userId: session.user.id, token: session.tokens.accessToken, epoch: Number(vault.body.epoch) };
  }

  function createDevice(account: Account): FakeSyncDevice {
    const sent: string[] = [];
    const device = new FakeSyncDevice(null, account.userId, REAL_TIMING, {
      epoch: account.epoch,
      send: async (request: SyncHttpRequest): Promise<SyncHttpResponse> => {
        sent.push(`${request.method} ${new URL(request.path, baseUrl).pathname}`);
        const response = await fetch(new URL(request.path, baseUrl), {
          method: request.method,
          headers: {
            ...CLIENT_HEADERS,
            Authorization: `Bearer ${account.token}`,
            ...(request.body === undefined ? {} : { "Content-Type": "application/json" }),
            ...request.headers,
          },
          body: request.body === undefined ? undefined : JSON.stringify(request.body),
          signal: request.signal,
        });
        const text = await response.text();
        return { status: response.status, etag: response.headers.get("etag"), body: text ? JSON.parse(text) : null };
      },
    });
    requests.set(device, sent);
    return device;
  }

  const epochHeader = (account: Account) => ({ "X-Dolgate-Vault-Epoch": String(account.epoch) });

  beforeAll(async () => {
    workDir = mkdtempSync(path.join(os.tmpdir(), "dolgate-sync-loop-e2e-"));
    const binary = path.join(workDir, process.platform === "win32" ? "sync-api.exe" : "sync-api");
    execFileSync("go", ["build", "-o", binary, "./cmd/api"], { cwd: SYNC_API_DIR, stdio: "pipe", timeout: 240_000 });
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(binary, [], {
      cwd: workDir,
      env: {
        ...process.env,
        PORT: String(port),
        DATABASE_URL: `file:${path.join(workDir, "sync.db")}`,
        AUTH_SIGNING_PRIVATE_KEY_PATH: path.join(workDir, "signing.pem"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    server.stdout?.on("data", (chunk) => (serverLog += String(chunk)));
    server.stderr?.on("data", (chunk) => (serverLog += String(chunk)));
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (await fetch(new URL("/healthz", baseUrl)).then((response) => response.ok).catch(() => false)) {
        break;
      }
      if (Date.now() > deadline) {
        throw new Error(`sync-api did not start:\n${serverLog}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    accountA = await createAccount("a@sync-loop-e2e.test");
    accountB = await createAccount("b@sync-loop-e2e.test");
    a1 = createDevice(accountA);
    a2 = createDevice(accountA);
    b = createDevice(accountB);
    for (const device of [a1, a2, b]) {
      device.loop.start();
    }
    for (const device of [a1, a2, b]) {
      await device.loop.settled();
    }
  }, 300_000);

  afterAll(async () => {
    for (const device of [a1, a2, b]) {
      device?.loop.stop();
    }
    // 끝난 것을 보고 지운다 — 윈도우는 돌고 있는 실행 파일을 지우지 못한다.
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, "exit");
      server.kill("SIGTERM");
      await exited;
    }
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("한 계정의 두 기기 사이에 개인 볼트 편집이 감시로 오간다", async () => {
    a1.edit(P, "hosts", "h1", "from-a1");
    await waitUntil(() => a2.value(P, "hosts", "h1") === "from-a1", "a2 gets a1's edit", 10_000);
    a2.remove(P, "hosts", "h1");
    await waitUntil(() => a1.value(P, "hosts", "h1") === undefined, "a1 gets a2's deletion", 10_000);
    expect([...a1.stops, ...a2.stops]).toEqual([]);
  });

  it("새 팀이 감시로 보이고, 팀 칸은 함께 받고, 내 칸은 나만 받는다", async () => {
    teamId = randomUUID();
    expect((await api(accountA.token, "POST", "/teams", { id: teamId, name: "Acme", wrappedTeamDek: "owner-copy" }, epochHeader(accountA))).status).toBe(201);
    await waitUntil(() => a2.teamList.some((item) => item.id === teamId), "a2 sees the new team", 10_000);

    const token = `token-${randomUUID()}`;
    const invite = await api(accountA.token, "POST", `/teams/${teamId}/invites`, {
      inviteBox: "sealed-team-key",
      joinTokenHash: createHash("sha256").update(token).digest("hex"),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    expect(invite.status).toBe(201);
    expect((await api(accountB.token, "POST", `/invite/${String(invite.body.code)}/join`, undefined, { "X-Dolgate-Invite-Token": token })).status).toBe(200);
    expect((await api(accountB.token, "PUT", `/teams/${teamId}/key`, { wrappedTeamDek: "member-copy" }, epochHeader(accountB))).status).toBe(204);
    await waitUntil(() => b.teamList.find((item) => item.id === teamId)?.wrappedTeamDek === "member-copy", "b opens the team", 10_000);
    await waitUntil(() => a1.teamList.find((item) => item.id === teamId)?.memberCount === 2, "a1 sees the new member count", 10_000);

    a1.edit(team(teamId), "hosts", "shared", "S");
    await waitUntil(() => b.value(team(teamId), "hosts", "shared") === "S", "b gets the shared host", 10_000);
    await waitUntil(() => a2.value(team(teamId), "hosts", "shared") === "S", "a2 gets the shared host", 10_000);

    b.edit(mine(teamId), "hostPrefs", "p", "only-b");
    await waitUntil(() => b.outbox(mine(teamId)).length === 0, "b's own slot goes up", 10_000);
    a1.edit(mine(teamId), "hostPrefs", "p", "only-a");
    await waitUntil(() => a2.value(mine(teamId), "hostPrefs", "p") === "only-a", "a2 gets a1's own slot", 10_000);
    expect(b.value(mine(teamId), "hostPrefs", "p")).toBe("only-b");
  });

  it("끊긴 동안 고친 것은 다시 이어지면 올라간다", async () => {
    a2.offline = true;
    a2.edit(P, "hosts", "offline", "made-offline");
    a2.edit(team(teamId), "hosts", "offline-team", "made-offline");
    await waitUntil(() => a2.errors.length > 0, "a2 fails while offline", 10_000);
    a2.offline = false;
    a2.loop.wake("reconnect");
    await waitUntil(() => a1.value(P, "hosts", "offline") === "made-offline", "a1 gets the offline personal edit", 10_000);
    await waitUntil(() => b.value(team(teamId), "hosts", "offline-team") === "made-offline", "b gets the offline team edit", 10_000);
  });

  it("쉬는 동안은 감시만 묻고, 바뀌면 바뀐 볼트만 받는다", async () => {
    for (const device of [a1, a2, b]) {
      await device.loop.settled();
    }
    const before = requests.get(b)!.length;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(requests.get(b)!.slice(before).filter((request) => !request.endsWith("/sync/watch"))).toEqual([]);

    const mark = requests.get(b)!.length;
    a1.edit(team(teamId), "hosts", "x", "1");
    await waitUntil(() => b.value(team(teamId), "hosts", "x") === "1", "b gets the team edit", 10_000);
    expect(requests.get(b)!.slice(mark).filter((request) => !request.endsWith("/sync/watch"))).toEqual([`GET /teams/${teamId}/sync`]);
  });

  it("팀에서 빠지면 그 팀의 로컬 데이터가 사라지고 더 묻지 않는다", async () => {
    const removed = await api(accountA.token, "POST", `/teams/${teamId}/members/${accountB.userId}/remove`);
    expect(removed.status).toBe(204);
    await waitUntil(
      () => !b.teamList.some((item) => item.id === teamId) && b.value(team(teamId), "hosts", "shared") === undefined,
      "b drops the team",
      10_000,
    );
    await b.loop.settled();
    const mark = requests.get(b)!.length;
    a1.edit(team(teamId), "hosts", "after", "x");
    await waitUntil(() => a2.value(team(teamId), "hosts", "after") === "x", "a2 still gets team edits", 10_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(requests.get(b)!.slice(mark).filter((request) => request.includes(`/teams/${teamId}`))).toEqual([]);
    expect([...a1.stops, ...a2.stops, ...b.stops]).toEqual([]);
  });
});
