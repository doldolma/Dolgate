import type {
  ActivityLogRecord,
  HostRecord,
  MobileRemoteDesktopSessionRecord,
  MobileSessionRecord,
  MobileSftpSessionRecord,
  MobileSftpTransferRecord,
} from '@dolssh/shared-core';
import { createSessionLog, type OpenLineStorage, type SessionLogSource } from '../src/store/session-log';
import { fillVaults, putTeamVault } from '../test-support/app-vaults';

// 폰에서 팀 호스트에 붙은 접속의 시작·끝 줄과, 앱이 꺼져 끝을 못 남긴 줄. 스토어 대신 작은 가짜 스토어를 지켜보게 한다.

const OPEN_LINES_KEY = 'dolgate-mobile-team-history-open';
const CONNECTED_AT = '2026-10-27T01:00:00.000Z';

function sshHost(id: string, label: string, kind = 'ssh'): HostRecord {
  return {
    id,
    kind,
    label,
    hostname: `${label}.internal`,
    port: kind === 'vnc' ? 5901 : 22,
    username: 'ops',
    authType: 'password',
    groupName: null,
    tags: [],
    createdAt: CONNECTED_AT,
    updatedAt: CONNECTED_AT,
  } as HostRecord;
}

function terminal(
  id: string,
  hostId: string,
  status: MobileSessionRecord['status'],
  extra: Partial<MobileSessionRecord> = {},
): MobileSessionRecord {
  return {
    id,
    sessionId: id,
    hostId,
    title: 'tab title',
    status,
    connectionKind: 'ssh',
    connectionDetails: 'ops@app.internal:22',
    hasReceivedOutput: true,
    isRestorable: true,
    lastViewportSnapshot: '',
    lastEventAt: CONNECTED_AT,
    lastConnectedAt: status === 'connected' ? CONNECTED_AT : null,
    ...extra,
  };
}

function sftp(
  id: string,
  hostId: string,
  status: MobileSftpSessionRecord['status'],
  currentPath = '/home/ops',
): MobileSftpSessionRecord {
  return {
    id,
    hostId,
    title: 'app SFTP',
    status,
    currentPath,
    lastEventAt: CONNECTED_AT,
    lastConnectedAt: status === 'connected' ? CONNECTED_AT : null,
  };
}

function desktop(
  id: string,
  hostId: string,
  status: MobileRemoteDesktopSessionRecord['status'],
  extra: Partial<MobileRemoteDesktopSessionRecord> = {},
): MobileRemoteDesktopSessionRecord {
  return {
    id,
    hostId,
    protocol: 'vnc',
    title: 'desk',
    status,
    inputMode: 'touch',
    scaleMode: 'fit',
    lastEventAt: CONNECTED_AT,
    lastConnectedAt: status === 'connected' ? CONNECTED_AT : null,
    ...extra,
  };
}

function transfer(
  id: string,
  sftpSessionId: string,
  direction: MobileSftpTransferRecord['direction'],
  status: MobileSftpTransferRecord['status'],
  bytesTransferred: number,
): MobileSftpTransferRecord {
  return {
    id,
    sftpSessionId,
    direction,
    remotePath: `/home/ops/${id}`,
    localName: id,
    status,
    bytesTransferred,
    createdAt: CONNECTED_AT,
    updatedAt: CONNECTED_AT,
  };
}

/** 개인 호스트 하나와 팀 둘. */
function fillHosts(): void {
  fillVaults({ hosts: [sshHost('mine', 'mine')] });
  putTeamVault({
    id: 'team-acme',
    hosts: [sshHost('acme-app', 'app'), sshHost('acme-desk', 'desk', 'vnc')],
  });
  putTeamVault({ id: 'team-beta', hosts: [sshHost('beta-db', 'db')] });
}

/** 지켜보는 칸만 가진 작은 스토어 — 고치면 지켜보는 쪽에 지금 것과 앞의 것을 준다(zustand 와 같다). */
function fakeStore() {
  let state: SessionLogSource = {
    sessions: [],
    sftpSessions: [],
    remoteDesktopSessions: [],
    sftpTransfers: [],
  };
  const listeners = new Set<
    (next: SessionLogSource, previous: SessionLogSource) => void
  >();
  return {
    get: () => state,
    set(patch: Partial<SessionLogSource>) {
      const previous = state;
      state = { ...state, ...patch };
      for (const listener of listeners) {
        listener(state, previous);
      }
    },
    subscribe(
      listener: (next: SessionLogSource, previous: SessionLogSource) => void,
    ) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** 앱 저장소 — 키마다 문자열. */
function memoryStorage(): OpenLineStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: async key => data.get(key) ?? null,
    setItem: async (key, value) => {
      data.set(key, value);
    },
    removeItem: async key => {
      data.delete(key);
    },
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await new Promise<void>(resolve => setImmediate(() => resolve()));
  }
}

/** 남긴 줄 — 어느 팀에, 시작인지 끝인지. */
interface Noted {
  teamId: string;
  phase: 'start' | 'end';
  record: ActivityLogRecord;
}

function harness(storage: OpenLineStorage & { data: Map<string, string> } = memoryStorage()) {
  fillHosts();
  const store = fakeStore();
  const noted: Noted[] = [];
  const log = createSessionLog({
    subscribe: listener => store.subscribe(listener),
    note: (record, teamId) => noted.push({ teamId, phase: record.metadata?.status === 'connected' ? 'start' : 'end', record }),
    storage,
  });
  log.start();
  return { store, storage, noted, log };
}

describe('줄 만들기', () => {
  it('팀 호스트 세션이 붙으면 시작, 닫히면 끝 — 같은 줄 id, 데스크톱 번역 키', async () => {
    const { store, noted } = harness();
    await settle();

    store.set({ sessions: [terminal('t1', 'acme-app', 'connecting')] });
    expect(noted).toEqual([]);
    store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    store.set({ sessions: [terminal('t1', 'acme-app', 'disconnecting')] });
    store.set({ sessions: [terminal('t1', 'acme-app', 'closed')] });

    expect(noted.map(({ teamId, phase }) => [teamId, phase])).toEqual([
      ['team-acme', 'start'],
      ['team-acme', 'end'],
    ]);
    const [start, end] = noted.map(({ record }) => record);
    expect(start).toMatchObject({
      level: 'info',
      category: 'session',
      kind: 'session-lifecycle',
      message: 'SSH 세션',
      messageKey: 'core.sessionLog',
      messageParams: { kind: 'SSH' },
      createdAt: CONNECTED_AT,
      metadata: {
        sessionId: 't1',
        hostId: 'acme-app',
        hostLabel: 'app',
        title: 'tab title',
        connectionDetails: 'ops@app.internal:22',
        connectionKind: 'ssh',
        connectedAt: CONNECTED_AT,
        disconnectedAt: null,
        durationMs: null,
        status: 'connected',
        recordingId: null,
        hasReplay: false,
      },
    });
    expect(start.id).toMatch(/^session:/);
    expect(end).toMatchObject({
      id: start.id,
      level: 'info',
      createdAt: CONNECTED_AT,
      metadata: { status: 'closed', disconnectReason: null },
    });
    const { disconnectedAt, durationMs } = end.metadata as Record<string, unknown>;
    expect(durationMs).toBe(Date.parse(String(disconnectedAt)) - Date.parse(CONNECTED_AT));
    expect(end.updatedAt).toBe(disconnectedAt);
  });

  it('개인 호스트 세션은 남기지 않는다', async () => {
    const { store, noted, storage } = harness();
    await settle();

    store.set({ sessions: [terminal('t1', 'mine', 'connected')] });
    store.set({
      sftpSessions: [sftp('s1', 'mine', 'connected')],
      remoteDesktopSessions: [desktop('d1', 'mine', 'connected')],
    });
    store.set({ sessions: [terminal('t1', 'mine', 'closed')] });
    await settle();

    expect(noted).toEqual([]);
    expect(storage.data.has(OPEN_LINES_KEY)).toBe(false);
  });

  it('끊겼다 다시 붙으면 새 줄이다 — 끊긴 까닭은 앞 줄의 끝에 남는다', async () => {
    const { store, noted } = harness();
    await settle();

    store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    store.set({
      sessions: [
        terminal('t1', 'acme-app', 'error', {
          errorMessage: '연결이 끊겼습니다.',
          disconnectReason: 'dropped',
        }),
      ],
    });
    store.set({ sessions: [terminal('t1', 'acme-app', 'connecting')] });
    store.set({
      sessions: [
        terminal('t1', 'acme-app', 'connected', {
          lastConnectedAt: '2026-10-27T02:00:00.000Z',
        }),
      ],
    });

    expect(noted.map(({ phase }) => phase)).toEqual(['start', 'end', 'start']);
    const [first, dropped, second] = noted.map(({ record }) => record);
    expect(dropped).toMatchObject({
      id: first.id,
      level: 'error',
      metadata: { status: 'error', disconnectReason: '연결이 끊겼습니다.' },
    });
    expect(second.id).not.toBe(first.id);
    expect(second.createdAt).toBe('2026-10-27T02:00:00.000Z');
  });

  it('탭을 지워 목록에서 빠져도 닫힌 것으로 끝낸다', async () => {
    const { store, noted } = harness();
    await settle();

    store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    store.set({ sessions: [] });

    expect(noted.map(({ phase }) => phase)).toEqual(['start', 'end']);
    expect(noted[1].record.metadata).toMatchObject({ status: 'closed' });
  });

  it('원격 데스크톱은 RDP·VNC 로 남고, 붙었다는 소식이 여러 번 와도 한 줄이다', async () => {
    const { store, noted } = harness();
    await settle();

    store.set({
      remoteDesktopSessions: [desktop('d1', 'acme-desk', 'connected')],
    });
    // 크기가 바뀔 때마다 connected 가 다시 온다(붙은 시각도 바뀐다).
    store.set({
      remoteDesktopSessions: [
        desktop('d1', 'acme-desk', 'connected', {
          lastConnectedAt: '2026-10-27T01:05:00.000Z',
          desktopWidth: 1280,
        }),
      ],
    });
    store.set({
      remoteDesktopSessions: [desktop('d1', 'acme-desk', 'closed')],
    });

    expect(noted.map(({ phase }) => phase)).toEqual(['start', 'end']);
    expect(noted[0].record).toMatchObject({
      message: 'VNC 세션',
      messageParams: { kind: 'VNC' },
      metadata: {
        sessionId: 'd1',
        connectionKind: 'vnc',
        hostLabel: 'desk',
        connectionDetails: 'desk.internal · 5901',
      },
    });
  });

  it('AWS SSM 터미널은 AWS SSM 으로 남는다', async () => {
    const { store, noted } = harness();
    await settle();

    store.set({
      sessions: [
        terminal('t1', 'acme-app', 'connected', {
          connectionKind: 'aws-ssm',
          connectionDetails: 'acme · ap-northeast-2 · i-0abc',
        }),
      ],
    });

    expect(noted[0].record).toMatchObject({
      messageParams: { kind: 'AWS SSM' },
      metadata: {
        connectionKind: 'aws-ssm',
        connectionDetails: 'acme · ap-northeast-2 · i-0abc',
      },
    });
  });

  it('SFTP 는 들른 곳·전송·고친 것·실패를 세어 끝 줄에 싣는다', async () => {
    const { store, noted, log } = harness();
    await settle();

    store.set({ sftpSessions: [sftp('s1', 'acme-app', 'connected')] });
    store.set({
      sftpSessions: [sftp('s1', 'acme-app', 'connected', '/var/log')],
    });
    store.set({
      sftpSessions: [sftp('s1', 'acme-app', 'connected', '/home/ops')],
    });
    // 마지막으로 연 곳은 처음과 다른 곳이다 — 마지막 경로가 따라오는지 본다.
    store.set({
      sftpSessions: [sftp('s1', 'acme-app', 'connected', '/tmp')],
    });
    store.set({
      sftpTransfers: [
        transfer('x1', 's1', 'download', 'running', 10),
        transfer('x2', 's1', 'upload', 'running', 0),
      ],
    });
    store.set({
      sftpTransfers: [
        transfer('x1', 's1', 'download', 'completed', 100),
        transfer('x2', 's1', 'upload', 'completed', 50),
        transfer('x3', 's1', 'copy', 'completed', 10),
        transfer('x4', 's1', 'download', 'error', 3),
      ],
    });
    // 끝난 전송을 다시 고쳐 써도(내려받은 이름 등) 두 번 세지 않는다.
    store.set({
      sftpTransfers: [
        transfer('x1', 's1', 'download', 'completed', 100),
        transfer('x2', 's1', 'upload', 'completed', 50),
        transfer('x3', 's1', 'copy', 'completed', 10),
        transfer('x4', 's1', 'download', 'error', 3),
      ],
    });
    log.countSftp('s1', { mkdirCount: 1 });
    log.countSftp('s1', { renameCount: 1 });
    log.countSftp('s1', { chmodCount: 1 });
    log.countSftp('s1', { deleteCount: 2 });
    log.countSftp('s1', { errorCount: 1 });
    // 개인 호스트의 SFTP·없는 SFTP 는 세지 않는다.
    log.countSftp('other', { mkdirCount: 1 });
    store.set({ sftpSessions: [sftp('s1', 'acme-app', 'closed')] });

    const [start, end] = noted.map(({ record }) => record);
    expect(start).toMatchObject({
      kind: 'sftp-lifecycle',
      message: 'SFTP 세션',
      messageKey: 'core.sftpSession',
      metadata: {
        endpointId: 's1',
        hostLabel: 'app',
        title: 'app SFTP',
        startedAt: CONNECTED_AT,
        connectedAt: CONNECTED_AT,
        status: 'connected',
        uploadedCount: 0,
        errorCount: 0,
        visitedPathCount: 1,
        lastPath: '/home/ops',
      },
    });
    expect(start.id).toMatch(/^sftp:/);
    expect(end).toMatchObject({
      id: start.id,
      level: 'error',
      metadata: {
        status: 'closed',
        endReason: null,
        downloadedCount: 1,
        downloadedBytes: 100,
        uploadedCount: 1,
        uploadedBytes: 50,
        remoteCopyCount: 1,
        remoteCopyBytes: 10,
        mkdirCount: 1,
        renameCount: 1,
        chmodCount: 1,
        chownCount: 0,
        deleteCount: 2,
        errorCount: 2,
        visitedPathCount: 3,
        lastPath: '/tmp',
      },
    });
    expect(
      typeof (end.metadata as Record<string, unknown>).endedAt,
    ).toBe('string');
  });
});

describe('앱이 꺼져 남은 줄', () => {
  it('끝을 못 남긴 줄은 다음에 켤 때 앱이 꺼져 끊긴 것으로 닫는다 — 끝 시각은 비우고, 센 숫자는 남긴다', async () => {
    const first = harness();
    await settle();
    first.store.set({
      sessions: [terminal('t1', 'acme-app', 'connected')],
      sftpSessions: [sftp('s1', 'acme-app', 'connected')],
    });
    first.log.countSftp('s1', { mkdirCount: 2 });
    await settle();
    // 앱이 꺼졌다 — 끝을 남기지 못했다.
    first.log.resetRuntime();
    expect(first.storage.data.has(OPEN_LINES_KEY)).toBe(true);

    const second = harness(first.storage);
    await settle();

    expect(second.noted.map(({ teamId, phase }) => [teamId, phase])).toEqual([
      ['team-acme', 'end'],
      ['team-acme', 'end'],
    ]);
    const startOf = (kind: string) => first.noted.find(({ record }) => record.kind === kind)!.record;
    const endOf = (kind: string) => second.noted.find(({ record }) => record.kind === kind)!.record;
    expect(endOf('session-lifecycle')).toMatchObject({
      id: startOf('session-lifecycle').id,
      level: 'info',
      metadata: {
        status: 'closed',
        disconnectedAt: null,
        durationMs: null,
        disconnectReason: '앱이 꺼져 끊겼습니다.',
      },
    });
    expect(endOf('sftp-lifecycle')).toMatchObject({
      id: startOf('sftp-lifecycle').id,
      metadata: {
        status: 'closed',
        endedAt: null,
        durationMs: null,
        endReason: '앱이 꺼져 끊겼습니다.',
        mkdirCount: 2,
      },
    });
    expect(first.storage.data.has(OPEN_LINES_KEY)).toBe(false);
  });

  it('이번 실행에서 연 줄은 닫지 않는다 — 앞선 실행의 것을 읽기 전에 붙었어도', async () => {
    const first = harness();
    await settle();
    first.store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    await settle();
    first.log.resetRuntime();

    // 읽기를 붙든 채로 새 실행이 시작되고, 그 사이 같은 탭 id 로 다시 붙는다.
    let releaseRead!: () => void;
    const held = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    const second = harness({
      ...first.storage,
      getItem: async (key: string) => {
        await held;
        return first.storage.getItem(key);
      },
    });
    second.store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    releaseRead();
    await settle();

    const old = first.noted[0].record.id;
    expect(second.noted.map(({ phase, record }) => [phase, record.id === old])).toEqual([
      ['start', false],
      ['end', true],
    ]);
    // 새 줄만 열려 있다.
    const { lines } = JSON.parse(first.storage.data.get(OPEN_LINES_KEY)!) as { lines: Array<{ record: ActivityLogRecord }> };
    expect(lines.map(({ record }) => record.id)).toEqual([second.noted[0].record.id]);
  });

  it('저장해 둔 것이 깨졌거나 저장할 수 없어도 접속은 남긴다', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const storage = memoryStorage();
    storage.data.set(OPEN_LINES_KEY, '{깨짐');
    const { store, noted } = harness({ ...storage, setItem: () => Promise.reject(new Error('가득 참')) });
    await settle();
    store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    await settle();
    expect(noted.map(({ phase }) => phase)).toEqual(['start']);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('빠진 팀·로그아웃', () => {
  const openTeams = (storage: { data: Map<string, string> }) =>
    (JSON.parse(storage.data.get(OPEN_LINES_KEY) ?? '{"lines":[]}') as { lines: Array<{ teamId: string }> }).lines.map(({ teamId }) => teamId);

  it('빠진 팀의 열린 줄만 버린다 — 그 뒤에 닫혀도 끝 줄이 없다', async () => {
    const { store, noted, log, storage } = harness();
    await settle();
    store.set({
      sessions: [terminal('t1', 'acme-app', 'connected'), terminal('t2', 'beta-db', 'connected')],
    });
    await log.forget('team-acme');
    store.set({
      sessions: [
        terminal('t1', 'acme-app', 'error', { errorMessage: '팀에서 빠져 이 연결을 닫았습니다.' }),
        terminal('t2', 'beta-db', 'connected'),
      ],
    });
    await settle();
    expect(noted.map(({ phase }) => phase)).toEqual(['start', 'start']);
    expect(openTeams(storage)).toEqual(['team-beta']);
  });

  it('로그아웃 직전에는 열린 줄을 모두 닫는다. 뒤이어 연결이 끊겨도 한 번만 닫힌다', async () => {
    const { store, noted, log, storage } = harness();
    await settle();
    store.set({ sessions: [terminal('t1', 'acme-app', 'connected')], sftpSessions: [sftp('s1', 'beta-db', 'connected')] });
    log.closeAll();
    store.set({ sessions: [terminal('t1', 'acme-app', 'closed')], sftpSessions: [] });
    await settle();
    expect(noted.map(({ teamId, phase }) => [teamId, phase])).toEqual([
      ['team-acme', 'start'],
      ['team-beta', 'start'],
      ['team-acme', 'end'],
      ['team-beta', 'end'],
    ]);
    expect(noted[2].record.metadata).toMatchObject({ status: 'closed', disconnectReason: null });
    expect(openTeams(storage)).toEqual([]);
  });

  it('다른 계정이 되면 열린 줄을 버리되, 다음 계정의 접속도 남긴다', async () => {
    const { store, noted, log, storage } = harness();
    await settle();
    store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    await log.forget();
    expect(storage.data.has(OPEN_LINES_KEY)).toBe(false);
    store.set({ sessions: [terminal('t9', 'acme-app', 'connected')] });
    expect(noted.map(({ phase }) => phase)).toEqual(['start', 'start']);
  });
});
