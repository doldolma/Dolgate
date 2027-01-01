import { randomBytes } from '@noble/ciphers/utils.js';
import type { JsonObject, SyncRecord } from '@dolssh/shared-core';
import {
  createTeamDek,
  createTeamInviteSecret,
  deriveTeamInviteJoinToken,
  hashTeamInviteJoinToken,
  openRecord,
  openTeamEventBody,
  openTeamInviteBox,
  sealRecord,
  sealTeamInviteBox,
  sealTeamInviteSecret,
  wrapTeamDek,
} from '@dolssh/shared-core';
import { fromByteArray } from 'base64-js';
import { createSessionLog, type SessionLogSource } from '../src/store/session-log';
import { MobileVaultSync } from '../src/store/vault-sync';
import { logs, vaults } from '../src/store/vaults';
import '../test-support/app-vaults';
import { savedApp } from '../test-support/storage';

/*
 * 폰의 동기화를 실제 서버(services/sync-api)에 붙여 본다.
 *
 * 다른 시험은 가짜 서버에 붙는다. 그 가짜는 실제 서버를 보고 따라 만든 것이라, 필드 이름·머리·ETag·감시 응답이 어긋나도 통과한다. 여기서는
 * 서버를 빌드해 임시 SQLite 로 띄우고 계정 둘(A·B)을 API 로 만든다. A 는 데스크톱이 하는 대로 팀을 만들어 레코드를 올리고 링크로 B 를
 * 들인다. B 의 폰은 앱의 실제 볼트와 동기화(store/vaults.ts·vault-sync.ts)다 — 시험마다 빈 폰으로 시작한다. 팀 호스트 접속 줄은 팀의 로그에
 * 올리고, A 가 같은 팀 키로 푼다.
 *
 * Go 가 있어야 하고 빌드까지 1분 안팎이라 평소 시험에서는 건너뛴다. 돌리려면:
 *   DOLGATE_TEAM_E2E=1 npm run test:mobile -- --runInBand __tests__/team-sync.e2e.test.ts
 */

// 모바일 tsconfig 는 node 타입을 싣지 않는다. 쓰는 것만 적어 jest 로 받는다.
interface ChildLike {
  kill(signal?: string): void;
  once(event: 'exit', listener: () => void): void;
  exitCode: number | null;
  signalCode: string | null;
  stdout: {
    on(event: 'data', listener: (chunk: unknown) => void): void;
  } | null;
  stderr: {
    on(event: 'data', listener: (chunk: unknown) => void): void;
  } | null;
}
interface NodeChildProcess {
  execFileSync(
    file: string,
    args: string[],
    options: { cwd: string; stdio: string; timeout: number },
  ): unknown;
  spawn(
    file: string,
    args: string[],
    options: {
      cwd: string;
      env: Record<string, string | undefined>;
      stdio: string[];
    },
  ): ChildLike;
}
interface NodeFs {
  mkdtempSync(prefix: string): string;
  rmSync(target: string, options: { recursive: boolean; force: boolean }): void;
}
interface NodeNet {
  createServer(): {
    once(event: 'error', listener: (error: unknown) => void): void;
    listen(port: number, host: string, listener: () => void): void;
    address(): { port: number } | string | null;
    close(listener: () => void): void;
  };
}
interface NodePath {
  dirname(file: string): string;
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
}

const nodeProcess = jest.requireActual<{
  env: Record<string, string | undefined>;
  platform: string;
}>('process');
const childProcess = jest.requireActual<NodeChildProcess>('child_process');
const fs = jest.requireActual<NodeFs>('fs');
const net = jest.requireActual<NodeNet>('net');
const os = jest.requireActual<{ tmpdir(): string }>('os');
const path = jest.requireActual<NodePath>('path');

const RUN = nodeProcess.env.DOLGATE_TEAM_E2E === '1';
const PASSWORD = 'team-e2e-password-1234';
const DESKTOP_HEADERS = {
  'X-Dolgate-Client': 'desktop',
  'X-Dolgate-Client-Version': '1.9.14',
};
const UPDATED_AT = '2026-10-27T00:00:00.000Z';

interface Account {
  email: string;
  userId: string;
  accessToken: string;
  /** 개인 DEK. 서버는 모른다 — 서버에는 감싼 것(여기서는 아무 바이트)만 올라간다. */
  dek: Uint8Array;
  epoch: number;
}

function uuid(): string {
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(
    12,
    16,
  )}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 클라이언트가 쓰는 봉투로 잠근 레코드 한 건. */
function sealed(id: string, value: object, key: Uint8Array): SyncRecord {
  return {
    id,
    encrypted_payload: sealRecord(value, fromByteArray(key)),
    updated_at: UPDATED_AT,
  };
}

/** 데스크톱처럼 푼다. 지운 것은 뺀다. */
function opened(records: unknown, key: Uint8Array): JsonObject[] {
  return ((records ?? []) as SyncRecord[])
    .filter(record => !record.deleted_at)
    .map(record => openRecord(record.encrypted_payload, fromByteArray(key)) as JsonObject);
}

function sshHost(
  id: string,
  label: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    kind: 'ssh',
    label,
    hostname: `${label}.internal`,
    port: 22,
    username: 'ops',
    authType: 'password',
    groupName: null,
    tags: [],
    createdAt: UPDATED_AT,
    updatedAt: UPDATED_AT,
    ...extra,
  };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() =>
        resolve(typeof address === 'object' && address ? address.port : 0),
      );
    });
  });
}

(RUN ? describe : describe.skip)(
  'team sync against the real sync server',
  () => {
    let workDir = '';
    let baseUrl = '';
    let server: ChildLike | null = null;
    let serverLog = '';
    let accountA: Account;
    let accountB: Account;
    let teamId = '';
    let teamDek: Uint8Array;
    /** 앞단이 멈춘 것처럼 — 참이면 서버로 가는 요청이 닿지 않는다(fetch 가 RN 처럼 던진다). */
    let unreachable = false;
    /** 폰이 보낸 요청('GET /sync' 처럼). */
    const phoneRequests: string[] = [];
    const realFetch = globalThis.fetch;

    async function waitUntil(check: () => boolean, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (!check()) {
        if (Date.now() > deadline) {
          throw new Error('timed out');
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }

    async function api(
      token: string | null,
      method: string,
      route: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ): Promise<{ status: number; body: Record<string, unknown> }> {
      const response = await fetch(new URL(route, baseUrl).toString(), {
        method,
        headers: {
          'content-type': 'application/json',
          ...DESKTOP_HEADERS,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      return {
        status: response.status,
        body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
      };
    }

    async function createAccount(email: string): Promise<Account> {
      const signup = await api(null, 'POST', '/auth/signup', {
        email,
        password: PASSWORD,
      });
      expect(signup.status).toBe(201);
      const session = signup.body as {
        user: { id: string };
        tokens: { accessToken: string };
        vaultBootstrap?: { epoch?: number };
      };
      const vault = await api(
        session.tokens.accessToken,
        'POST',
        '/auth/vault',
        {
          wrappedDekBase64: fromByteArray(randomBytes(60)),
          dekVerifierBase64: fromByteArray(randomBytes(32)),
          kdf: {
            algorithm: 'argon2id',
            saltBase64: fromByteArray(randomBytes(16)),
            memoryKib: 64 * 1024,
            timeCost: 3,
            parallelism: 1,
          },
          expectedEpoch: session.vaultBootstrap?.epoch ?? 0,
        },
      );
      expect(vault.status).toBe(200);
      return {
        email,
        userId: session.user.id,
        accessToken: session.tokens.accessToken,
        dek: randomBytes(32),
        epoch: Number(vault.body.epoch),
      };
    }

    const phones: MobileVaultSync[] = [];

    /** 그 계정의 폰. 로그인하고 볼트가 풀린 채로 켜서 한 판 맞춘다. */
    async function startPhone(account: Account): Promise<MobileVaultSync> {
      const phone = new MobileVaultSync({
        access: () => ({
          userId: account.userId,
          serverUrl: baseUrl,
          keyBase64: fromByteArray(account.dek),
          epoch: account.epoch,
        }),
        token: () => account.accessToken,
        refreshToken: async () => null,
        teamsEnabled: () => true,
        onStarted: () => undefined,
        onIdle: () => undefined,
        onError: () => undefined,
        onStopped: () => undefined,
        onTeamsChanged: () => undefined,
        onTeamRemoved: () => undefined,
        timing: { retryMs: [50, 100, 200] },
      });
      phones.push(phone);
      await phone.refresh();
      return phone;
    }

    const team = () => vaults.getTeam(teamId)!;
    const teamHostIds = () =>
      vaults.getTeam(teamId)?.vault.list('hosts').map(({ id }) => id).sort() ?? [];
    const myLogin = (hostId: string) =>
      team().mine.get('hostCredentials', hostId)?.credentials ?? null;
    const setMyLogin = (hostId: string, credentials: object) =>
      team().mine.put('hostCredentials', hostId, { id: hostId, credentials });

    /** B 의 내 개인 칸을 데스크톱처럼 읽어 푼다. */
    async function readMine() {
      const slot = await api(accountB.accessToken, 'GET', `/teams/${teamId}/me`);
      expect(slot.status).toBe(200);
      return {
        prefs: opened(slot.body.hostPrefs, accountB.dek),
        credentials: opened(slot.body.hostCredentials, accountB.dek),
        credentialRows: (slot.body.hostCredentials ?? []) as SyncRecord[],
      };
    }

    /** 서버가 조건을 맞출 때까지 묻는다(폰의 올리기는 뒤에서 돈다). */
    async function eventually(check: () => Promise<boolean>, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (!(await check())) {
        if (Date.now() > deadline) {
          throw new Error('timed out');
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }

    beforeAll(async () => {
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers['X-Dolgate-Client'] === 'mobile') {
          phoneRequests.push(`${(init?.method ?? 'GET').toUpperCase()} ${new URL(String(input)).pathname}`);
        }
        return unreachable
          ? Promise.reject(new TypeError('Network request failed'))
          : realFetch(input, init);
      }) as typeof globalThis.fetch;
      const syncApiDir = path.resolve(
        path.dirname(expect.getState().testPath ?? ''),
        '../../../services/sync-api',
      );
      workDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'dolgate-mobile-team-e2e-'),
      );
      const binary = path.join(
        workDir,
        nodeProcess.platform === 'win32' ? 'sync-api.exe' : 'sync-api',
      );
      childProcess.execFileSync('go', ['build', '-ldflags', '-X main.listenHost=127.0.0.1', '-o', binary, './cmd/api'], {
        cwd: syncApiDir,
        stdio: 'pipe',
        timeout: 240_000,
      });
      const port = await freePort();
      baseUrl = `http://127.0.0.1:${port}`;
      server = childProcess.spawn(binary, [], {
        cwd: workDir,
        env: {
          ...nodeProcess.env,
          PORT: String(port),
          DATABASE_URL: `file:${path.join(workDir, 'sync.db')}`,
          AUTH_SIGNING_PRIVATE_KEY_PATH: path.join(workDir, 'signing.pem'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      server.stdout?.on('data', chunk => (serverLog += String(chunk)));
      server.stderr?.on('data', chunk => (serverLog += String(chunk)));
      const deadline = Date.now() + 30_000;
      for (;;) {
        const healthy = await fetch(new URL('/healthz', baseUrl).toString())
          .then(response => response.ok)
          .catch(() => false);
        if (healthy) {
          break;
        }
        if (Date.now() > deadline) {
          throw new Error(`sync-api did not start:\n${serverLog}`);
        }
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      accountA = await createAccount('a@mobile-team-e2e.test');
      accountB = await createAccount('b@mobile-team-e2e.test');
    }, 300_000);

    afterEach(() => {
      for (const phone of phones.splice(0)) {
        phone.stop();
      }
      unreachable = false;
    });

    afterAll(async () => {
      globalThis.fetch = realFetch;
      // 끝난 것을 보고 지운다 — 윈도우는 돌고 있는 실행 파일을 지우지 못한다.
      const running = server;
      if (running && running.exitCode === null && running.signalCode === null) {
        const exited = new Promise<void>(resolve =>
          running.once('exit', () => resolve()),
        );
        running.kill('SIGTERM');
        await exited;
      }
      if (workDir) {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });

    it('A 가 팀을 만들어 올리고 링크로 B 를 들이면, B 의 폰이 팀 것을 받는다', async () => {
      // A — 데스크톱이 하는 대로: 팀 키를 만들어 내 개인 DEK 로 감싸 올리고, 레코드를 팀 키로 잠가 올린다.
      teamId = uuid();
      teamDek = createTeamDek();
      const created = await api(
        accountA.accessToken,
        'POST',
        '/teams',
        {
          id: teamId,
          name: 'Acme',
          wrappedTeamDek: wrapTeamDek(teamDek, accountA.dek, teamId),
        },
        { 'X-Dolgate-Vault-Epoch': String(accountA.epoch) },
      );
      expect(created.status).toBe(201);
      const pushed = await api(
        accountA.accessToken,
        'POST',
        `/teams/${teamId}/sync`,
        {
          hosts: [
            sealed(
              'e2e-app',
              sshHost('e2e-app', 'app', {
                secretRef: 'e2e-secret',
                favorite: true,
              }),
              teamDek,
            ),
            sealed('e2e-bastion', sshHost('e2e-bastion', 'bastion'), teamDek),
          ],
          secrets: [
            sealed(
              'e2e-secret',
              {
                secretRef: 'e2e-secret',
                label: 'app',
                password: 'team-pw',
                updatedAt: UPDATED_AT,
              },
              teamDek,
            ),
          ],
        },
        { 'X-Dolgate-Sync-Data-Floor': '1' },
      );
      expect(pushed.status).toBeLessThan(300);

      // 링크 — 상자에 팀 키, 서버에는 참여 토큰의 해시.
      const secret = createTeamInviteSecret();
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const invite = await api(
        accountA.accessToken,
        'POST',
        `/teams/${teamId}/invites`,
        {
          inviteBox: sealTeamInviteBox({ secret, teamId, teamDek, expiresAt }),
          sealedSecret: sealTeamInviteSecret({ secret, teamId, teamDek }),
          joinTokenHash: hashTeamInviteJoinToken(
            deriveTeamInviteJoinToken(secret),
          ),
          expiresAt,
          role: 'member',
        },
      );
      expect(invite.status).toBeLessThan(300);

      // B — 데스크톱에서 링크로 들어와 팀 키를 내 개인 DEK 로 감싸 올린다(폰은 참여하지 않는다).
      const joined = await api(
        accountB.accessToken,
        'POST',
        `/invite/${String(invite.body.code)}/join`,
        undefined,
        { 'X-Dolgate-Invite-Token': deriveTeamInviteJoinToken(secret) },
      );
      expect(joined.status).toBeLessThan(300);
      const invited = openTeamInviteBox({
        secret,
        teamId,
        box: String(joined.body.inviteBox),
      });
      const keyed = await api(
        accountB.accessToken,
        'PUT',
        `/teams/${teamId}/key`,
        { wrappedTeamDek: wrapTeamDek(invited.teamDek, accountB.dek, teamId) },
        { 'X-Dolgate-Vault-Epoch': String(accountB.epoch) },
      );
      expect(keyed.status).toBeLessThan(300);
      // B 의 데스크톱이 남긴 내 개인 칸 — 내 개인 DEK 로 잠갔다.
      const privateSlot = await api(
        accountB.accessToken,
        'PUT',
        `/teams/${teamId}/me`,
        {
          hostPrefs: [
            sealed(
              'e2e-app',
              {
                id: 'e2e-app',
                favorite: true,
                agentForwarding: null,
                rdpCertificateFingerprint: null,
                knownHosts: [],
                updatedAt: UPDATED_AT,
              },
              accountB.dek,
            ),
          ],
          hostCredentials: [
            sealed(
              'e2e-bastion',
              {
                id: 'e2e-bastion',
                updatedAt: UPDATED_AT,
                credentials: { username: 'b', password: 'b-pw' },
              },
              accountB.dek,
            ),
          ],
        },
        { 'X-Dolgate-Vault-Epoch': String(accountB.epoch) },
      );
      expect(privateSlot.status).toBeLessThan(300);

      await startPhone(accountB);
      expect(vaults.listTeams()).toMatchObject([{ id: teamId, name: 'Acme', role: 'member' }]);
      expect(teamHostIds()).toEqual(['e2e-app', 'e2e-bastion']);
      expect(vaults.getHost('e2e-app')).toMatchObject({ label: 'app', favorite: true });
      expect(vaults.getCredential('e2e-secret')?.password).toBe('team-pw');
      expect(myLogin('e2e-bastion')).toEqual({ username: 'b', password: 'b-pw' });
    }, 60_000);

    it('B 의 폰이 별표와 자격 증명을 고치면 내 개인 칸에 올라가고, 데스크톱이 푸는 그대로 나온다', async () => {
      const phone = await startPhone(accountB);
      vaults.scopeOfHost('e2e-bastion').hosts.setFavorite('e2e-bastion', true);
      setMyLogin('e2e-app', { username: 'b-app', password: 'b-app-pw' });
      await eventually(async () => {
        const mine = await readMine();
        return (
          mine.credentials.some(record => record.id === 'e2e-app') &&
          mine.prefs.some(record => record.id === 'e2e-bastion' && record.favorite === true)
        );
      });

      const { prefs, credentials } = await readMine();
      // 데스크톱이 남긴 것(e2e-app 별표·e2e-bastion 자격 증명)은 그대로 있고, 폰이 쓴 것이 더해졌다.
      expect(prefs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'e2e-app', favorite: true }),
          expect.objectContaining({ id: 'e2e-bastion', favorite: true }),
        ]),
      );
      expect(credentials).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'e2e-bastion', credentials: { username: 'b', password: 'b-pw' } }),
          expect.objectContaining({ id: 'e2e-app', credentials: { username: 'b-app', password: 'b-app-pw' } }),
        ]),
      );
      // 폰에도 그대로 남는다 — 다시 받아도 덮이지 않는다.
      await phone.refresh();
      expect(myLogin('e2e-app')).toEqual({ username: 'b-app', password: 'b-app-pw' });
    }, 60_000);

    // 오프라인에서 누른 별표가 네트워크가 돌아와도 안 올라갔다 — 앱을 앞으로 가져와야 올라갔다.
    it('B 의 폰이 서버에 닿지 않는 동안 고친 별표는, 다시 닿으면 다른 부름 없이 루프의 다시 하기가 올린다', async () => {
      await startPhone(accountB);
      const slotFavorite = async () =>
        (await readMine()).prefs.find(record => record.id === 'e2e-bastion')?.favorite ?? null;
      expect(await slotFavorite()).toBe(true);

      unreachable = true;
      try {
        vaults.scopeOfHost('e2e-bastion').hosts.setFavorite('e2e-bastion', false);
        // 팀의 실패는 그 팀의 상태로 남는다. 올릴 것은 그대로다.
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(team().mine.pending()).toHaveLength(1);
      } finally {
        unreachable = false;
      }

      // 다시 닿는다 — 다른 부름 없이 다시 해 올린다.
      await waitUntil(() => team().mine.pending().length === 0);
      expect(await slotFavorite()).toBeNull();
    }, 60_000);

    it('B 의 폰이 팀 호스트에 붙었다 끊으면 그 줄이 팀의 로그에 오르고, A 가 같은 팀 키로 풀면 모바일 줄이다', async () => {
      const phone = await startPhone(accountB);

      // 스토어 대신 세션 칸만 가진 작은 스토어.
      let state: SessionLogSource = {
        sessions: [],
        sftpSessions: [],
        remoteDesktopSessions: [],
        sftpTransfers: [],
      };
      const listeners: Array<
        (next: SessionLogSource, previous: SessionLogSource) => void
      > = [];
      const setSessions = (status: 'connected') => {
        const previous = state;
        state = {
          ...state,
          sessions: [
            {
              id: 'e2e-tab',
              sessionId: 'e2e-tab',
              hostId: 'e2e-app',
              title: 'app',
              status,
              connectionKind: 'ssh',
              connectionDetails: 'b-app@app.internal:22',
              hasReceivedOutput: true,
              isRestorable: true,
              lastViewportSnapshot: '',
              lastEventAt: UPDATED_AT,
              lastConnectedAt: UPDATED_AT,
            },
          ],
        };
        listeners.forEach(listener => listener(state, previous));
      };
      const sessionLog = createSessionLog({
        subscribe: listener => {
          listeners.push(listener);
          return () => undefined;
        },
        note: (record, noted) => logs.note(record, noted),
        storage: {
          getItem: async key => savedApp.get(key) ?? null,
          setItem: async (key, value) => void savedApp.set(key, value),
          removeItem: async key => void savedApp.delete(key),
        },
      });
      sessionLog.start();
      setSessions('connected');
      // 붙은 채로 로그아웃한다 — 끝 줄까지 올린다.
      sessionLog.closeAll();
      await phone.flushLogs(10_000);

      const listed = await api(
        accountA.accessToken,
        'GET',
        `/teams/${teamId}/events`,
      );
      expect(listed.status).toBe(200);
      const appEvents = (
        listed.body.events as Array<{
          id: string;
          source: string;
          authorEmail: string;
          payload: string;
        }>
      ).filter(event => event.source === 'app');
      expect(appEvents).toHaveLength(2);
      expect(
        appEvents.every(event => event.authorEmail === accountB.email),
      ).toBe(true);
      const lines = appEvents.map(event =>
        openTeamEventBody<{
          v: number;
          phase: string;
          client: string;
          record: {
            id: string;
            kind: string;
            metadata: Record<string, unknown>;
          };
        }>(teamDek, teamId, event.id, event.payload),
      );
      expect(lines.map(line => line.phase).sort()).toEqual(['end', 'start']);
      expect(
        lines.every(line => line.v === 1 && line.client === 'mobile'),
      ).toBe(true);
      expect(lines[0]?.record.id).toBe(lines[1]?.record.id);
      expect(lines.map(line => line.record.metadata.status).sort()).toEqual([
        'closed',
        'connected',
      ]);
      expect(lines[0]?.record).toMatchObject({
        kind: 'session-lifecycle',
        metadata: {
          hostId: 'e2e-app',
          connectionDetails: 'b-app@app.internal:22',
          recordingId: null,
        },
      });
      // 다 올라갔으므로 폰에 남은 줄이 없다.
      expect([...savedApp.keys()].filter(key => key.startsWith('dolgate-log:'))).toEqual([]);
    }, 60_000);

    it('감시 하나로 개인과 팀을 함께 기다린다 — A 가 올리면 그 팀만 받고, B 의 다른 기기가 개인 볼트를 고치면 개인만 받는다', async () => {
      await startPhone(accountB);
      // 첫 감시는 팀 목록 표식을 배우느라 바로 답한다 — 그다음 감시가 서버에서 기다린다.
      await waitUntil(() => phoneRequests.filter(line => line === 'GET /sync/watch').length >= 2);
      await new Promise(resolve => setTimeout(resolve, 300));

      let from = phoneRequests.length;
      let startedAt = Date.now();
      const pushed = await api(
        accountA.accessToken,
        'POST',
        `/teams/${teamId}/sync`,
        {
          hosts: [sealed('e2e-cache', sshHost('e2e-cache', 'cache'), teamDek)],
        },
        { 'X-Dolgate-Sync-Data-Floor': '1' },
      );
      expect(pushed.status).toBeLessThan(300);
      await waitUntil(
        () => teamHostIds().includes('e2e-cache'),
        5_000,
      );
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      let pulls = phoneRequests.slice(from).filter(line => line.startsWith('GET ') && !line.endsWith('/watch'));
      expect(pulls).toContain(`GET /teams/${teamId}/sync`);
      expect(pulls).not.toContain('GET /sync');

      // B 의 다른 기기가 개인 볼트를 고쳤다 — 개인만 받는다.
      await new Promise(resolve => setTimeout(resolve, 300));
      from = phoneRequests.length;
      startedAt = Date.now();
      const own = await api(
        accountB.accessToken,
        'POST',
        '/sync',
        {
          snippets: [
            sealed(
              'b-snippet',
              {
                id: 'b-snippet',
                label: 'uptime',
                command: 'uptime',
                createdAt: UPDATED_AT,
                updatedAt: UPDATED_AT,
              },
              accountB.dek,
            ),
          ],
        },
        { 'X-Dolgate-Vault-Epoch': String(accountB.epoch) },
      );
      expect(own.status).toBeLessThan(300);
      await waitUntil(() => vaults.personal.snippets.getById('b-snippet') !== null, 5_000);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      pulls = phoneRequests.slice(from).filter(line => line.startsWith('GET ') && !line.endsWith('/watch'));
      expect(pulls).toContain('GET /sync');
      expect(pulls).not.toContain(`GET /teams/${teamId}/sync`);
      // 감시는 늘 하나다(팀마다 감시가 없다).
      expect(phoneRequests.filter(line => line.includes('/watch')).every(line => line === 'GET /sync/watch')).toBe(true);
    }, 60_000);

    // 시계 빠른 내 다른 기기(데스크톱)가 지운 내 자격 증명을 폰에서 다시 두면, 예전에는 폰이
    // '지금'으로 올려 서버가 받지 않았고(지움 그대로) 다음 받기에서 폰에서도 사라졌다.
    it('B 의 시계 빠른 데스크톱이 지운 내 자격 증명을 폰에서 다시 두면, 그 지움보다 뒤로 올라가 서버와 폰에 남는다', async () => {
      const phone = await startPhone(accountB);
      const aheadOfPhone = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const cleared = await api(
        accountB.accessToken,
        'PUT',
        `/teams/${teamId}/me`,
        {
          hostCredentials: [
            {
              id: 'e2e-app',
              encrypted_payload: '',
              updated_at: aheadOfPhone,
              deleted_at: aheadOfPhone,
            },
          ],
        },
        { 'X-Dolgate-Vault-Epoch': String(accountB.epoch) },
      );
      expect(cleared.status).toBeLessThan(300);
      await waitUntil(() => myLogin('e2e-app') === null);

      setMyLogin('e2e-app', { username: 'b-app', password: 'set-again-on-phone' });
      await eventually(async () =>
        (await readMine()).credentialRows.some(row => row.id === 'e2e-app' && !row.deleted_at),
      );

      const { credentialRows, credentials } = await readMine();
      const row = credentialRows.find(record => record.id === 'e2e-app');
      expect(Date.parse(row?.updated_at ?? '')).toBe(Date.parse(aheadOfPhone) + 1);
      expect(credentials.find(record => record.id === 'e2e-app')?.credentials).toEqual({
        username: 'b-app',
        password: 'set-again-on-phone',
      });
      // 다시 받아도 폰에 남는다.
      await phone.refresh();
      expect(myLogin('e2e-app')).toEqual({ username: 'b-app', password: 'set-again-on-phone' });
    }, 60_000);

    it('감시로 A 가 올린 것을 받고, A 가 B 를 빼면 B 의 폰에서 그 팀이 지워진다', async () => {
      await startPhone(accountB);

      const pushed = await api(
        accountA.accessToken,
        'POST',
        `/teams/${teamId}/sync`,
        { hosts: [sealed('e2e-db', sshHost('e2e-db', 'db'), teamDek)] },
        { 'X-Dolgate-Sync-Data-Floor': '1' },
      );
      expect(pushed.status).toBeLessThan(300);
      await waitUntil(() => teamHostIds().includes('e2e-db'));

      const removed = await api(
        accountA.accessToken,
        'POST',
        `/teams/${teamId}/members/${accountB.userId}/remove`,
      );
      expect(removed.status).toBeLessThan(300);
      await waitUntil(() => vaults.listTeams().length === 0);
      expect(vaults.listHosts()).toEqual([]);
    }, 60_000);
  },
);
