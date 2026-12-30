import { base64ToBytes, openTeamEventBody, type ActivityLogRecord, type SshHostRecord, type TeamActivityBody } from '@dolssh/shared-core';
import { MobileVaultSync, type VaultAccess, type VaultSyncOptions } from '../src/store/vault-sync';
import { loadVaults, logs, vaults } from '../src/store/vaults';
import { savedApp } from '../test-support/storage';
import '../test-support/app-vaults';
import { installFakeSync, jsonResponse, type FakeSync, type FakeTeam } from '../test-support/fake-sync';
import { PHONE_KEY, PHONE_SERVER, until } from '../test-support/phone';

/* 폰의 동기화 하나만 — 언제 켜고 끄는지, 팀 호스트에서 한 일이 팀의 로그에 오르는지. */

const originalFetch = globalThis.fetch;
const T0 = '2026-12-01T00:00:00.000Z';
const ACCESS: VaultAccess = { userId: 'user-1', serverUrl: PHONE_SERVER, keyBase64: PHONE_KEY, epoch: 1 };
const act = (id: string, status = 'closed'): ActivityLogRecord => ({
  id,
  level: 'info',
  category: 'session',
  kind: 'session-lifecycle',
  message: id,
  metadata: { hostId: 'app', status },
  createdAt: T0,
});
const host = (id: string) => ({ id, kind: 'ssh', label: id, hostname: id, port: 22, username: 'me' }) as unknown as SshHostRecord;

let fake: FakeSync;
let team: FakeTeam;
let access: VaultAccess | null;
let teamsOn: boolean;
/** 로그 올리기를 가로챈 답. 주지 않으면 서버가 받는다. */
let answer: (() => Response) | null;
let sync: MobileVaultSync;
const removed: Array<[string, string[]]> = [];
const calls = { started: 0, idle: 0, stopped: [] as string[] };

function open(options: Partial<VaultSyncOptions> = {}): MobileVaultSync {
  return new MobileVaultSync({
    access: () => access,
    token: () => 'token',
    refreshToken: async () => null,
    teamsEnabled: () => teamsOn,
    onStarted: () => (calls.started += 1),
    onIdle: () => (calls.idle += 1),
    onError: () => undefined,
    onStopped: reason => calls.stopped.push(reason),
    onTeamsChanged: () => undefined,
    onTeamRemoved: (teamId, hostIds) => removed.push([teamId, [...hostIds].sort()]),
    ...options,
  });
}

beforeEach(async () => {
  removed.length = 0;
  Object.assign(calls, { started: 0, idle: 0, stopped: [] });
  access = ACCESS;
  teamsOn = true;
  answer = null;
  fake = installFakeSync({ routes: url => (url.pathname.endsWith('/events') ? answer?.() : undefined) });
  team = fake.createTeam('Acme', PHONE_KEY);
  fake.writeTeam(team, 'hosts', 'app', host('app'), T0);
  sync = open();
});

afterEach(() => {
  sync.stop();
  globalThis.fetch = originalFetch;
});

describe('켜고 끄기', () => {
  it('맞출 수 있을 때만 켠다. 이미 켜 둔 것은 다시 켜지 않는다', async () => {
    access = null;
    expect(sync.ensure()).toBe(false);
    await sync.refresh();
    expect(fake.requests).toEqual([]);
    access = ACCESS;
    expect([sync.ensure(), sync.ensure()]).toEqual([true, true]);
    await sync.refresh();
    expect(calls.started).toBe(1);
    expect(vaults.getTeam(team.id)?.vault.get('hosts', 'app')).toBeTruthy();
    access = null;
    expect(sync.ensure()).toBe(false);
  });

  it('계정·서버·열쇠·팀을 쓰는지가 바뀌면 새로 켠다', async () => {
    await sync.refresh();
    teamsOn = false;
    await sync.refresh();
    access = { ...ACCESS, epoch: 2 };
    sync.ensure();
    expect(calls.started).toBe(3);
  });

  it('로그인이 만료되면 멈추고 알린다', async () => {
    fake.server.revoked.add('user-1');
    await sync.refresh();
    expect(calls.stopped).toEqual(['auth']);
    const count = fake.requests.length;
    await new Promise<void>(resolve => setTimeout(resolve, 30));
    expect(fake.requests).toHaveLength(count);
  });
});

describe('팀의 로그', () => {
  /** 서버에 있는 그 팀의 로그 — 팀 열쇠로 푼 것. */
  const lines = () =>
    fake.server.teams
      .get(team.id)!
      .log.lines.map(({ id, payload }) => openTeamEventBody<TeamActivityBody>(base64ToBytes(team.dekBase64), team.id, id, payload));

  it('팀 호스트에서 한 일을 그 팀의 열쇠로 잠가 올린다. 폰이 남긴 것이라고 적는다', async () => {
    await sync.refresh();
    logs.note(act('접속', 'connected'), team.id);
    logs.note(act('접속'), team.id);
    await sync.flushLogs(3_000);
    expect(lines()).toMatchObject([
      { v: 1, phase: 'start', client: 'mobile', record: { id: '접속' } },
      { v: 1, phase: 'end', client: 'mobile', record: { id: '접속' } },
    ]);
    expect(savedApp.has(`dolgate-log:${team.id}`)).toBe(false);
  });

  it('끊긴 채 한 일은 앱을 껐다 켜도 남았다가, 이어지면 올라간다', async () => {
    await sync.refresh();
    answer = () => {
      throw new TypeError('Network request failed');
    };
    logs.note(act('끊긴 동안'), team.id);
    await sync.flushLogs(200);
    sync.stop();
    expect(savedApp.get(`dolgate-log:${team.id}`)).toContain('끊긴 동안');
    await loadVaults();
    answer = null;
    await sync.refresh();
    await sync.flushLogs(3_000);
    expect(lines().map(({ record }) => record.id)).toEqual(['끊긴 동안']);
    // 로그가 늦은 것은 동기화가 실패한 것이 아니다.
    expect(calls.stopped).toEqual([]);
  });

  it('팀에서 빠지면 그 팀을 지우고 남은 줄도 버린다. 지우기 직전에 그 팀의 호스트를 알린다', async () => {
    await sync.refresh();
    fake.server.removeMember(team.id, 'user-1');
    logs.note(act('빠진 뒤'), team.id);
    await until('팀이 지워짐', () => vaults.getTeam(team.id) === null);
    expect(removed).toEqual([[team.id, ['app']]]);
    await sync.flushLogs(200);
    expect([logs.hasQueued, savedApp.has(`dolgate-log:${team.id}`)]).toEqual([false, false]);
  });
});

it('기다림 도우미는 끝내 안 되면 실패한다', async () => {
  await expect(until('안 될 일', () => false, 20)).rejects.toThrow('안 될 일');
});
