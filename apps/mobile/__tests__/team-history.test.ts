import {
  teamEventBatchBytes,
  utf8ByteLength,
  type HostRecord,
  type MobileRemoteDesktopSessionRecord,
  type MobileSessionRecord,
  type MobileSftpSessionRecord,
  type MobileSftpTransferRecord,
  type TeamActivityBody,
} from '@dolssh/shared-core';
import {
  createTeamHistory,
  type TeamHistorySource,
  type TeamHistoryStorage,
} from '../src/store/team-history';
import type {
  MobileTeamVault,
  TeamEventDraft,
  TeamEventsOutcome,
} from '../src/store/team-sync';

// 폰의 팀 기록(작업 8-5) — 팀 호스트 접속의 시작·끝 줄, 대기열, 앱이 꺼져 남은 줄, 빠진 팀·로그아웃·지우기.
// 스토어 대신 작은 가짜 스토어를 지켜보게 하고, 보내기·앱 저장소·타이머를 손으로 돌린다.

// lib/mobile 이 저장소·키체인을 딸고 온다. 이 시험은 그것을 쓰지 않는다.
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => null),
  removeItem: jest.fn(async () => null),
  clear: jest.fn(async () => null),
}));
jest.mock('react-native-keychain', () => ({
  ACCESSIBLE: {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  },
  getGenericPassword: jest.fn(async () => null),
  setGenericPassword: jest.fn(async () => true),
  resetGenericPassword: jest.fn(async () => true),
}));

const OUTBOX_KEY = 'dolgate-mobile-team-history';
const OPEN_LINES_KEY = 'dolgate-mobile-team-history-open';
const CANONICAL_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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

function teamVault(id: string, hosts: HostRecord[]): MobileTeamVault {
  return {
    id,
    name: id,
    role: 'member',
    wrappedTeamDek: 'wrapped',
    state: 'ready',
    errorMessage: null,
    hosts,
    groups: [],
    knownHosts: [],
    awsProfiles: [],
    tailnets: [],
    snippets: [],
    hostPrefs: [],
  };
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

/** 지켜보는 칸만 가진 작은 스토어 — 고치면 지켜보는 쪽에 지금 것과 앞의 것을 준다(zustand 와 같다). */
function fakeStore() {
  let state: TeamHistorySource = {
    hosts: [sshHost('mine', 'mine')],
    teamVaults: [
      teamVault('team-acme', [
        sshHost('acme-app', 'app'),
        sshHost('acme-desk', 'desk', 'vnc'),
      ]),
      teamVault('team-beta', [sshHost('beta-db', 'db')]),
    ],
    teamSecrets: {},
    sessions: [],
    sftpSessions: [],
    remoteDesktopSessions: [],
    sftpTransfers: [],
  };
  const listeners = new Set<
    (next: TeamHistorySource, previous: TeamHistorySource) => void
  >();
  return {
    get: () => state,
    set(patch: Partial<TeamHistorySource>) {
      const previous = state;
      state = { ...state, ...patch };
      for (const listener of listeners) {
        listener(state, previous);
      }
    },
    subscribe(
      listener: (next: TeamHistorySource, previous: TeamHistorySource) => void,
    ) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** 앱 저장소 — 키마다 문자열. */
function memoryStorage(): TeamHistoryStorage & { data: Map<string, string> } {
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

/** 손으로 돌리는 타이머. */
function manualTimers() {
  const pending: Array<{
    callback: () => void;
    delayMs: number;
    cancelled: boolean;
  }> = [];
  return {
    setTimer(callback: () => void, delayMs: number) {
      const timer = { callback, delayMs, cancelled: false };
      pending.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
    /** 걸려 있는 타이머의 시간들. */
    delays: () =>
      pending.filter(timer => !timer.cancelled).map(timer => timer.delayMs),
    /** 걸려 있는 것을 모두 울리고 그 뒤의 일을 마저 돌린다. */
    async fire() {
      const due = pending.splice(0).filter(timer => !timer.cancelled);
      for (const timer of due) {
        timer.callback();
      }
      await settle();
    },
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await new Promise<void>(resolve => setImmediate(() => resolve()));
  }
}

function harness(options?: {
  storage?: ReturnType<typeof memoryStorage>;
  send?: (
    teamId: string,
    events: TeamEventDraft[],
  ) => Promise<TeamEventsOutcome>;
}) {
  const store = fakeStore();
  const storage = options?.storage ?? memoryStorage();
  const timers = manualTimers();
  const sent: Array<{ teamId: string; events: TeamEventDraft[] }> = [];
  const send = jest.fn(
    options?.send ??
      (async (teamId: string, events: TeamEventDraft[]) => {
        sent.push({ teamId, events });
        return 'sent' as const;
      }),
  );
  const history = createTeamHistory({
    subscribe: listener => store.subscribe(listener),
    send,
    storage,
    setTimer: (callback, delayMs) => timers.setTimer(callback, delayMs),
  });
  history.start();
  return { store, storage, timers, sent, send, history };
}

/** 보낸 줄의 본문(보낸 차례대로). */
function bodies(sent: Array<{ events: TeamEventDraft[] }>): TeamActivityBody[] {
  return sent.flatMap(batch =>
    batch.events.map(event => event.body as TeamActivityBody),
  );
}

function storedOutbox(storage: ReturnType<typeof memoryStorage>) {
  const raw = storage.data.get(OUTBOX_KEY);
  return raw
    ? (
        JSON.parse(raw) as {
          teams: Record<
            string,
            Array<{ eventId: string; body: TeamActivityBody }>
          >;
        }
      ).teams
    : {};
}

describe('team history — 줄 만들기', () => {
  it('팀 호스트 세션이 붙으면 시작, 닫히면 끝 — 같은 줄 id, 모바일 표시, 데스크톱 번역 키', async () => {
    const { store, timers, sent } = harness();
    await settle();

    store.set({ sessions: [terminal('t1', 'acme-app', 'connecting')] });
    expect(timers.delays()).toEqual([]);
    store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    store.set({ sessions: [terminal('t1', 'acme-app', 'disconnecting')] });
    store.set({ sessions: [terminal('t1', 'acme-app', 'closed')] });
    await timers.fire();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.teamId).toBe('team-acme');
    const [start, end] = bodies(sent);
    expect(sent[0]?.events.every(event => CANONICAL_UUID.test(event.id))).toBe(
      true,
    );
    expect(start).toMatchObject({
      v: 1,
      phase: 'start',
      client: 'mobile',
      record: {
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
      },
    });
    expect(start?.record.id).toMatch(/^session:/);
    expect(end).toMatchObject({
      phase: 'end',
      client: 'mobile',
      record: {
        id: start?.record.id,
        level: 'info',
        createdAt: CONNECTED_AT,
        metadata: { status: 'closed', disconnectReason: null },
      },
    });
    const metadata = end?.record.metadata as Record<string, unknown>;
    expect(typeof metadata.disconnectedAt).toBe('string');
    expect(metadata.durationMs).toBe(
      Date.parse(metadata.disconnectedAt as string) - Date.parse(CONNECTED_AT),
    );
    expect(sent[0]?.events[1]?.createdAt).toBe(metadata.disconnectedAt);
  });

  it('개인 호스트 세션은 남기지 않는다', async () => {
    const { store, timers, send, storage } = harness();
    await settle();

    store.set({ sessions: [terminal('t1', 'mine', 'connected')] });
    store.set({
      sftpSessions: [sftp('s1', 'mine', 'connected')],
      remoteDesktopSessions: [desktop('d1', 'mine', 'connected')],
    });
    store.set({ sessions: [terminal('t1', 'mine', 'closed')] });
    await timers.fire();

    expect(send).not.toHaveBeenCalled();
    expect(storage.data.has(OUTBOX_KEY)).toBe(false);
    expect(storage.data.has(OPEN_LINES_KEY)).toBe(false);
  });

  it('끊겼다 다시 붙으면 새 줄이다 — 끊긴 까닭은 앞 줄의 끝에 남는다', async () => {
    const { store, timers, sent } = harness();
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
    await timers.fire();

    const lines = bodies(sent);
    expect(lines.map(body => body.phase)).toEqual(['start', 'end', 'start']);
    expect(lines[1]).toMatchObject({
      record: {
        id: lines[0]?.record.id,
        level: 'error',
        metadata: { status: 'error', disconnectReason: '연결이 끊겼습니다.' },
      },
    });
    expect(lines[2]?.record.id).not.toBe(lines[0]?.record.id);
    expect(lines[2]?.record.createdAt).toBe('2026-10-27T02:00:00.000Z');
  });

  it('탭을 지워 목록에서 빠져도 닫힌 것으로 끝낸다', async () => {
    const { store, timers, sent } = harness();
    await settle();

    store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    store.set({ sessions: [] });
    await timers.fire();

    expect(bodies(sent).map(body => body.phase)).toEqual(['start', 'end']);
    expect(bodies(sent)[1]?.record.metadata).toMatchObject({
      status: 'closed',
    });
  });

  it('원격 데스크톱은 RDP·VNC 로 남고, 붙었다는 소식이 여러 번 와도 한 줄이다', async () => {
    const { store, timers, sent } = harness();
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
    await timers.fire();

    const lines = bodies(sent);
    expect(lines.map(body => body.phase)).toEqual(['start', 'end']);
    expect(lines[0]?.record).toMatchObject({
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
    const { store, timers, sent } = harness();
    await settle();

    store.set({
      sessions: [
        terminal('t1', 'acme-app', 'connected', {
          connectionKind: 'aws-ssm',
          connectionDetails: 'acme · ap-northeast-2 · i-0abc',
        }),
      ],
    });
    await timers.fire();

    expect(bodies(sent)[0]?.record).toMatchObject({
      messageParams: { kind: 'AWS SSM' },
      metadata: {
        connectionKind: 'aws-ssm',
        connectionDetails: 'acme · ap-northeast-2 · i-0abc',
      },
    });
  });

  it('SFTP 는 들른 곳·전송·고친 것·실패를 세어 끝 줄에 싣는다', async () => {
    const { store, timers, sent, history } = harness();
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
    history.countSftp('s1', { mkdirCount: 1 });
    history.countSftp('s1', { renameCount: 1 });
    history.countSftp('s1', { chmodCount: 1 });
    history.countSftp('s1', { deleteCount: 2 });
    history.countSftp('s1', { errorCount: 1 });
    // 개인 호스트의 SFTP·없는 SFTP 는 세지 않는다.
    history.countSftp('other', { mkdirCount: 1 });
    store.set({ sftpSessions: [sftp('s1', 'acme-app', 'closed')] });
    await timers.fire();

    const [start, end] = bodies(sent);
    expect(start?.record).toMatchObject({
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
    expect(start?.record.id).toMatch(/^sftp:/);
    expect(end?.record).toMatchObject({
      id: start?.record.id,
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
      typeof (end?.record.metadata as Record<string, unknown>).endedAt,
    ).toBe('string');
  });

  it('긴 오류 문구는 줄여 본문을 11KB 안에 둔다', async () => {
    const { store, timers, sent } = harness();
    await settle();

    store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    store.set({
      sessions: [
        terminal('t1', 'acme-app', 'error', {
          errorMessage: 'x'.repeat(20_000),
        }),
      ],
    });
    await timers.fire();

    const end = bodies(sent)[1];
    expect(
      new TextEncoder().encode(JSON.stringify(end)).length,
    ).toBeLessThanOrEqual(11 * 1024);
    expect(
      (end?.record.metadata as Record<string, unknown>).disconnectReason,
    ).toBe(`${'x'.repeat(300)}…`);
  });
});

describe('team history — 대기열', () => {
  /** 팀 호스트 접속 count 번(시작·끝 두 줄씩). 붙은 시각은 from 번째 초부터 1초씩 늦다. */
  function connectTimes(
    store: ReturnType<typeof fakeStore>,
    count: number,
    hostId = 'acme-app',
    from = 0,
  ) {
    for (let index = 0; index < count; index += 1) {
      const at = new Date(
        Date.parse(CONNECTED_AT) + (from + index) * 1000,
      ).toISOString();
      store.set({
        sessions: [
          terminal(`t${index}`, hostId, 'connected', { lastConnectedAt: at }),
        ],
      });
      store.set({ sessions: [] });
    }
  }

  it('100줄씩 보내고 보낸 것만 뺀다 — 다 보내면 앱 저장소에서도 지운다', async () => {
    const { store, timers, sent, storage } = harness();
    await settle();

    connectTimes(store, 75);
    await settle();
    expect(storedOutbox(storage)['team-acme']).toHaveLength(150);
    await timers.fire();

    expect(sent.map(batch => batch.events.length)).toEqual([100, 50]);
    expect(storage.data.has(OUTBOX_KEY)).toBe(false);
  });

  it('오프라인이면 남겨 두고 늦춰 가며 다시 보낸다', async () => {
    let online = false;
    const sent: TeamEventDraft[] = [];
    const { store, timers, storage } = harness({
      send: async (_teamId, events) => {
        if (!online) {
          throw new TypeError('Network request failed');
        }
        sent.push(...events);
        return 'sent';
      },
    });
    await settle();

    connectTimes(store, 1);
    await timers.fire();
    expect(timers.delays()).toEqual([2000]);
    await timers.fire();
    expect(timers.delays()).toEqual([4000]);
    expect(storedOutbox(storage)['team-acme']).toHaveLength(2);

    online = true;
    await timers.fire();
    expect(sent).toHaveLength(2);
    expect(timers.delays()).toEqual([]);
    expect(storage.data.has(OUTBOX_KEY)).toBe(false);
  });

  it('팀을 지금 열 수 없으면 남겨 두고, 팀 목록을 다시 읽으면(kick) 보낸다', async () => {
    let open = false;
    const sent: TeamEventDraft[] = [];
    const { store, timers, history } = harness({
      send: async (_teamId, events) => {
        if (!open) {
          return 'not-open';
        }
        sent.push(...events);
        return 'sent';
      },
    });
    await settle();

    connectTimes(store, 1);
    await timers.fire();
    // 열 수 없으면 되풀이하지 않는다 — 팀 목록이 바뀌어 kick 이 올 때까지.
    expect(timers.delays()).toEqual([]);

    open = true;
    history.kick();
    expect(timers.delays()).toEqual([0]);
    await timers.fire();
    expect(sent).toHaveLength(2);
  });

  it('팀에서 빠졌거나 팀 기록을 모르는 서버면 그 팀 것을 버리고, 다른 팀 것은 보낸다', async () => {
    const outcomes: Record<string, TeamEventsOutcome> = {
      'team-acme': 'gone',
      'team-beta': 'sent',
    };
    const sentTeams: string[] = [];
    const { store, timers, storage, send } = harness({
      send: async teamId => {
        sentTeams.push(teamId);
        return outcomes[teamId]!;
      },
    });
    await settle();

    // 한 묶음(100줄)을 넘게 쌓아 둔다 — 빠진 팀이면 그 묶음만이 아니라 팀 것을 모두 버린다.
    connectTimes(store, 60, 'acme-app');
    connectTimes(store, 1, 'beta-db');
    await timers.fire();
    expect(sentTeams).toEqual(['team-acme', 'team-beta']);
    expect(storage.data.has(OUTBOX_KEY)).toBe(false);

    outcomes['team-acme'] = 'unsupported';
    connectTimes(store, 60, 'acme-app');
    await timers.fire();
    expect(send).toHaveBeenCalledTimes(3);
    expect(storage.data.has(OUTBOX_KEY)).toBe(false);
    expect(timers.delays()).toEqual([]);
  });

  it('서버가 받을 수 없다고 한 묶음(rejected)만 버리고 다음 묶음을 보낸다', async () => {
    const sizes: number[] = [];
    const { store, timers, storage } = harness({
      send: async (_teamId, events) => {
        sizes.push(events.length);
        return sizes.length === 1 ? 'rejected' : 'sent';
      },
    });
    await settle();

    connectTimes(store, 60);
    await timers.fire();

    expect(sizes).toEqual([100, 20]);
    expect(storage.data.has(OUTBOX_KEY)).toBe(false);
  });

  // 긴 줄(긴 오류 문구가 실린 접속 실패 등 — 본문 11KB 아래라 줄이지 않는다)이 모이면 100줄 묶음이 1MB 를 넘는다. 앞단
  // (nginx 기본 본문 한도 1MB)이 413 을 주면 예전에는 같은 묶음을 끝없이 다시 보내 그 팀 기록이 영영 막혔다.

  /** 앞선 실행이 남긴 것처럼 앱 저장소의 대기열에 줄을 넣는다 — 줄마다 본문 크기를 text 로 정한다. */
  function queueLines(
    storage: ReturnType<typeof memoryStorage>,
    texts: string[],
  ): string[] {
    const startedAt = Date.parse(CONNECTED_AT);
    const entries = texts.map((text, index) => {
      const at = new Date(startedAt + index).toISOString();
      return {
        eventId: `6e0a1b2c-3d4e-4f60-8a7b-${String(index).padStart(12, '0')}`,
        createdAt: at,
        queuedAt: startedAt + index,
        body: {
          v: 1,
          record: {
            id: `line-${index}`,
            level: 'error',
            category: 'session',
            message: 'SSH 접속 실패',
            messageKey: null,
            messageParams: null,
            metadata: { error: text },
            createdAt: at,
            updatedAt: at,
          },
        },
      };
    });
    storage.data.set(
      OUTBOX_KEY,
      JSON.stringify({ version: 1, teams: { 'team-acme': entries } }),
    );
    return entries.map(entry => entry.eventId);
  }

  const longText = (index: number) =>
    `${index}: ${'0123456789abcdef'.repeat(560)}`;

  /** 보낸 묶음의 본문 크기 — 앱이 보내는 JSON 과 같다(team-event-batches). */
  const batchBytes = (events: TeamEventDraft[]) =>
    teamEventBatchBytes(
      events.map(event => ({
        eventId: event.id,
        createdAt: event.createdAt,
        body: event.body,
      })),
    );

  /** 본문 한도가 limit 인 앞단 — 넘으면 too-large, 아니면 받는다. 묶음마다 크기와 결과를 남긴다. */
  function proxy(limit: () => number) {
    const posts: Array<{ bytes: number; outcome: TeamEventsOutcome }> = [];
    const accepted: string[] = [];
    const send = async (_teamId: string, events: TeamEventDraft[]) => {
      const bytes = batchBytes(events);
      const outcome: TeamEventsOutcome = bytes > limit() ? 'too-large' : 'sent';
      posts.push({ bytes, outcome });
      if (outcome === 'sent') {
        accepted.push(...events.map(event => event.id));
      }
      return outcome;
    };
    return { posts, accepted, send };
  }

  it('긴 줄이 모이면 크기로도 나눠 보낸다 — 묶음마다 앞단 기본 한도의 1/4 아래, 줄 순서 그대로', async () => {
    const storage = memoryStorage();
    const ids = queueLines(
      storage,
      Array.from({ length: 100 }, (_, index) => longText(index)),
    );
    const front = proxy(() => 1024 * 1024);
    const { timers } = harness({ storage, send: front.send });
    await settle();
    await timers.fire();

    expect(front.accepted).toEqual(ids);
    expect(front.posts.every(post => post.outcome === 'sent')).toBe(true);
    expect(front.posts.length).toBeGreaterThan(2);
    expect(
      Math.max(...front.posts.map(post => post.bytes)),
    ).toBeLessThanOrEqual(256 * 1024);
    expect(storage.data.has(OUTBOX_KEY)).toBe(false);
  });

  it('앞단이 413 을 주면(too-large) 묶음을 반으로 줄여 다시 보내고, 줄인 크기를 기억한다', async () => {
    const storage = memoryStorage();
    const ids = queueLines(
      storage,
      Array.from({ length: 100 }, (_, index) => longText(index)),
    );
    const front = proxy(() => 100 * 1024);
    const { store, timers } = harness({ storage, send: front.send });
    await settle();
    await timers.fire();

    expect(front.accepted).toEqual(ids);
    const outcomes = front.posts.map(post => post.outcome);
    expect(outcomes).toContain('too-large');
    expect(outcomes.lastIndexOf('too-large')).toBeLessThan(
      outcomes.indexOf('sent'),
    );

    // 그 뒤의 긴 줄도 처음부터 줄인 크기로 묶는다 — 다시 거절되지 않는다.
    const before = front.posts.length;
    for (let index = 0; index < 20; index += 1) {
      store.set({
        sessions: [terminal(`late-${index}`, 'acme-app', 'connected')],
      });
      store.set({
        sessions: [
          terminal(`late-${index}`, 'acme-app', 'error', {
            errorMessage: longText(index),
          }),
        ],
      });
    }
    await timers.fire();
    expect(front.accepted).toHaveLength(140);
    expect(
      front.posts.slice(before).every(post => post.outcome === 'sent'),
    ).toBe(true);
  });

  it('한 줄만으로도 너무 크면 그 줄만 버리고 앞뒤 줄은 보낸다 — 다시 보내지 않는다', async () => {
    const storage = memoryStorage();
    const ids = queueLines(storage, ['short', longText(0), 'short too']);
    const front = proxy(() => 8 * 1024);
    const { timers } = harness({ storage, send: front.send });
    await settle();
    await timers.fire();

    expect(front.accepted).toEqual([ids[0], ids[2]]);
    expect(storage.data.has(OUTBOX_KEY)).toBe(false);
    expect(timers.delays()).toEqual([]);
  });

  it('지우거나(계정·서버가 바뀜) 다시 시작하면 줄인 크기를 잊는다 — 다음 앞단은 다를 수 있다', async () => {
    const storage = memoryStorage();
    queueLines(
      storage,
      Array.from({ length: 100 }, (_, index) => longText(index)),
    );
    let limit = 100 * 1024;
    const front = proxy(() => limit);
    const { store, timers, history } = harness({ storage, send: front.send });
    await settle();
    await timers.fire();
    const learned = Math.max(
      ...front.posts
        .filter(post => post.outcome === 'sent')
        .map(post => post.bytes),
    );
    expect(learned).toBeLessThanOrEqual(100 * 1024);

    const longLines = (prefix: string) => {
      for (let index = 0; index < 30; index += 1) {
        store.set({
          sessions: [terminal(`${prefix}-${index}`, 'acme-app', 'connected')],
        });
        store.set({
          sessions: [
            terminal(`${prefix}-${index}`, 'acme-app', 'error', {
              errorMessage: longText(index),
            }),
          ],
        });
      }
    };

    // 지운 뒤에는 처음 크기로 묶는다.
    await history.purge();
    limit = 1024 * 1024;
    let before = front.posts.length;
    longLines('after-purge');
    await timers.fire();
    expect(front.posts[before]!.bytes).toBeGreaterThan(100 * 1024);

    // 다시 배운 뒤 런타임을 내려놓고 다시 지켜봐도 처음 크기다.
    limit = 100 * 1024;
    longLines('learn-again');
    await timers.fire();
    history.resetRuntime();
    history.start();
    await settle();
    limit = 1024 * 1024;
    before = front.posts.length;
    longLines('after-reset');
    await timers.fire();
    expect(front.posts[before]!.bytes).toBeGreaterThan(100 * 1024);
  });

  it('모두 합쳐 1,000줄을 넘으면 먼저 넣은 줄부터 버린다 — 줄의 시각이 아니라 넣은 차례로', async () => {
    const now = jest.spyOn(Date, 'now');
    let clock = Date.parse('2026-10-27T03:00:00.000Z');
    now.mockImplementation(() => (clock += 1));
    try {
      const { store, storage } = harness({ send: async () => 'not-open' });
      await settle();

      connectTimes(store, 500, 'acme-app');
      // 붙은 시각은 이른 접속이다(앱을 켜기 전에 붙어 있던 것 등) — 그래도 나중에 넣었으니 남는다.
      connectTimes(store, 1, 'beta-db', -3600);
      await settle();

      const outbox = storedOutbox(storage);
      const acme = outbox['team-acme'] ?? [];
      expect(acme.length + (outbox['team-beta']?.length ?? 0)).toBe(1000);
      expect(outbox['team-beta']).toHaveLength(2);
      // 먼저 넣은 두 줄(첫 접속의 시작·끝)이 빠졌다.
      expect(
        (acme[0]?.body.record.metadata as { sessionId: string }).sessionId,
      ).toBe('t1');
      expect(acme[0]?.body.phase).toBe('start');
    } finally {
      now.mockRestore();
    }
  });

  // 긴 줄(긴 오류 문구 등, 11KB 까지)이 쌓이면 줄 수 상한(1,000줄)보다 먼저 저장한 값이 커진다. 안드로이드 앱 저장소는
  // 2MB 넘는 값을 읽지 못해, 예전에는 다시 켤 때 대기열을 통째로 잃었다.

  const MAX_QUEUED_BYTES = 1024 * 1024;

  /** 줄 하나가 저장한 대기열에서 차지하는 바이트 — 줄 사이 쉼표까지. */
  const entryBytes = (entry: unknown) =>
    utf8ByteLength(JSON.stringify(entry)) + 1;
  const sumBytes = (entries: readonly unknown[]) =>
    entries.reduce<number>((sum, entry) => sum + entryBytes(entry), 0);

  /** 서버가 보낸 긴 한국어 안내가 실린 오류 문구 — UTF-8 로 한 글자 3바이트라 글자 수의 두 배를 넘는다. */
  const koreanText = (index: number) =>
    `${index}: ${'접속 정책을 확인하세요. '.repeat(260)}`;

  /** 팀 호스트 접속이 count 번 붙었다가 오류로 끝난다 — 끝 줄마다 긴 오류 문구가 실린다. */
  function failLong(store: ReturnType<typeof fakeStore>, count: number) {
    for (let index = 0; index < count; index += 1) {
      store.set({
        sessions: [terminal(`long-${index}`, 'acme-app', 'connected')],
      });
      store.set({
        sessions: [
          terminal(`long-${index}`, 'acme-app', 'error', {
            errorMessage: koreanText(index),
          }),
        ],
      });
    }
  }

  /** 줄을 '세션/시작·끝'으로 — 넣은 차례를 견줄 때. */
  const lineNames = (entries: Array<{ body: TeamActivityBody }>) =>
    entries.map(entry => {
      const { sessionId } = entry.body.record.metadata as { sessionId: string };
      return `${sessionId}/${entry.body.phase}`;
    });

  /** 2MB 넘는 값을 읽지 못하는 앱 저장소 — 안드로이드(CursorWindow). */
  function androidStorage(): ReturnType<typeof memoryStorage> {
    const storage = memoryStorage();
    return {
      ...storage,
      getItem: async key => {
        const value = storage.data.get(key) ?? null;
        if (value !== null && utf8ByteLength(value) > 2 * 1024 * 1024) {
          throw new Error('Row too big to fit into CursorWindow');
        }
        return value;
      },
    };
  }

  it('긴 줄이 쌓여 1MB 를 넘으면 줄 수 상한 전이라도 먼저 넣은 줄부터 버린다 — 넘는 만큼만', async () => {
    const { store, storage } = harness({ send: async () => 'not-open' });
    await settle();

    failLong(store, 260);
    await settle();

    const kept = storedOutbox(storage)['team-acme'] ?? [];
    expect(sumBytes(kept)).toBeLessThanOrEqual(MAX_QUEUED_BYTES);
    // 긴 줄 하나를 더 남겼어도 넘는다 — 더 버리지 않았다.
    expect(sumBytes(kept) + Math.max(...kept.map(entryBytes))).toBeGreaterThan(
      MAX_QUEUED_BYTES,
    );
    // 남은 것은 나중에 넣은 줄들이다 — 마지막 접속의 끝 줄까지 넣은 차례 그대로.
    const all = Array.from({ length: 260 }, (_, index) => [
      `long-${index}/start`,
      `long-${index}/end`,
    ]).flat();
    expect(kept.length).toBeGreaterThan(100);
    expect(kept.length).toBeLessThan(all.length);
    expect(lineNames(kept)).toEqual(all.slice(all.length - kept.length));
  });

  it('다시 켜면 남긴 줄을 읽어 보낸다 — 2MB 넘는 값을 못 읽는 저장소(안드로이드)에서도', async () => {
    const storage = androidStorage();
    const first = harness({
      storage,
      send: async () => {
        throw new TypeError('Network request failed');
      },
    });
    await settle();
    failLong(first.store, 260);
    await first.timers.fire();
    first.history.resetRuntime();
    const kept = storedOutbox(storage)['team-acme'] ?? [];
    expect(kept.length).toBeGreaterThan(0);

    const second = harness({ storage });
    await settle();
    await second.timers.fire();

    expect(
      second.sent.flatMap(batch => batch.events.map(event => event.id)),
    ).toEqual(kept.map(entry => entry.eventId));
    expect(storage.data.has(OUTBOX_KEY)).toBe(false);
  });

  it('크기는 저장한 값 그대로 센다 — 줄 사이 쉼표까지, 꼭 1MB 면 다 남기고 1바이트라도 넘으면 먼저 넣은 줄을 버린다', async () => {
    /** 앞선 실행이 남긴 대기열을 줄들의 크기 합이 total 바이트가 되게 넣는다 — 맨 앞 줄의 길이로 맞춘다. */
    const queueTotal = (
      storage: ReturnType<typeof memoryStorage>,
      total: number,
    ) => {
      const ids = queueLines(
        storage,
        Array.from({ length: 100 }, () => 'x'.repeat(10_000)),
      );
      const file = JSON.parse(storage.data.get(OUTBOX_KEY)!) as {
        teams: Record<
          string,
          Array<{ body: { record: { metadata: { error: string } } } }>
        >;
      };
      const entries = file.teams['team-acme']!;
      entries[0]!.body.record.metadata.error += 'x'.repeat(
        total - sumBytes(entries),
      );
      expect(sumBytes(entries)).toBe(total);
      storage.data.set(OUTBOX_KEY, JSON.stringify(file));
      return ids;
    };
    const keptIds = (storage: ReturnType<typeof memoryStorage>) =>
      (storedOutbox(storage)['team-acme'] ?? []).map(entry => entry.eventId);

    const exact = memoryStorage();
    const exactIds = queueTotal(exact, MAX_QUEUED_BYTES);
    harness({ storage: exact, send: async () => 'not-open' });
    await settle();
    expect(keptIds(exact)).toEqual(exactIds);

    const over = memoryStorage();
    const overIds = queueTotal(over, MAX_QUEUED_BYTES + 1);
    harness({ storage: over, send: async () => 'not-open' });
    await settle();
    expect(keptIds(over)).toEqual(overIds.slice(1));
  });

  it('읽은 값이 1MB 를 한참 넘으면(2MB 아래라 읽을 수는 있으면) 한 번에 여러 줄을 버려 나중에 넣은 줄만 1MB 안으로 남긴다', async () => {
    const storage = memoryStorage();
    const ids = queueLines(
      storage,
      Array.from({ length: 160 }, (_, index) => longText(index)),
    );
    expect(utf8ByteLength(storage.data.get(OUTBOX_KEY)!)).toBeGreaterThan(
      1.4 * MAX_QUEUED_BYTES,
    );
    harness({ storage, send: async () => 'not-open' });
    await settle();

    const kept = storedOutbox(storage)['team-acme'] ?? [];
    expect(sumBytes(kept)).toBeLessThanOrEqual(MAX_QUEUED_BYTES);
    expect(sumBytes(kept) + Math.max(...kept.map(entryBytes))).toBeGreaterThan(
      MAX_QUEUED_BYTES,
    );
    expect(kept.map(entry => entry.eventId)).toEqual(
      ids.slice(ids.length - kept.length),
    );
  });

  it('다시 켜면 앞서 못 보낸 것을 먼저 보낸다', async () => {
    const storage = memoryStorage();
    const first = harness({ storage, send: async () => 'not-open' });
    await settle();
    connectTimes(first.store, 1);
    await first.timers.fire();
    first.history.resetRuntime();

    const second = harness({ storage });
    await settle();
    connectTimes(second.store, 1);
    await second.timers.fire();

    const lines = bodies(second.sent);
    expect(lines.map(body => body.phase)).toEqual([
      'start',
      'end',
      'start',
      'end',
    ]);
    expect(lines[0]?.record.metadata).toMatchObject({ sessionId: 't0' });
    expect(lines[0]?.record.id).not.toBe(lines[2]?.record.id);
    expect(storage.data.has(OUTBOX_KEY)).toBe(false);
  });

  it('앞선 실행이 남긴 줄을 다 읽기 전에는 보내지 않는다 — 읽기가 늦어도 남긴 줄이 먼저 간다', async () => {
    const storage = memoryStorage();
    const first = harness({ storage, send: async () => 'not-open' });
    await settle();
    connectTimes(first.store, 1);
    await first.timers.fire();
    first.history.resetRuntime();
    const left = (storedOutbox(storage)['team-acme'] ?? []).map(
      line => line.body.record.id,
    );
    expect(left).toHaveLength(2);

    // 새 실행 — 남긴 것을 읽는 동안 새 접속이 줄을 만들고 보낼 때가 된다.
    let releaseRead!: () => void;
    const held = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    const slowStorage = {
      ...storage,
      getItem: async (key: string) => {
        await held;
        return storage.getItem(key);
      },
    };
    const second = harness({ storage: slowStorage as typeof storage });
    connectTimes(second.store, 1, 'acme-app', 5);
    await second.timers.fire();
    expect(second.sent).toEqual([]);

    releaseRead();
    await settle();
    await second.timers.fire();
    const sentIds = bodies(second.sent).map(body => body.record.id);
    expect(sentIds).toHaveLength(4);
    expect(sentIds.slice(0, 2)).toEqual(left);
  });
});

describe('team history — 앱이 꺼져 남은 줄', () => {
  it('끝을 못 적은 줄은 다음에 켤 때 앱이 꺼져 끊긴 것으로 닫는다 — 끝 시각은 비우고, 센 숫자는 남긴다', async () => {
    const storage = memoryStorage();
    const first = harness({ storage, send: async () => 'not-open' });
    await settle();
    first.store.set({
      sessions: [terminal('t1', 'acme-app', 'connected')],
      sftpSessions: [sftp('s1', 'acme-app', 'connected')],
    });
    first.history.countSftp('s1', { mkdirCount: 2 });
    await settle();
    // 앱이 꺼졌다 — 끝을 적지 못했다.
    first.history.resetRuntime();
    expect(storage.data.has(OPEN_LINES_KEY)).toBe(true);

    const second = harness({ storage });
    await settle();
    await second.timers.fire();

    const lines = bodies(second.sent);
    const starts = lines.filter(body => body.phase === 'start');
    const ends = lines.filter(body => body.phase === 'end');
    expect(starts).toHaveLength(2);
    expect(ends).toHaveLength(2);
    const sessionEnd = ends.find(
      body => body.record.kind === 'session-lifecycle',
    );
    expect(sessionEnd?.record).toMatchObject({
      id: starts.find(body => body.record.kind === 'session-lifecycle')?.record
        .id,
      level: 'info',
      metadata: {
        status: 'closed',
        disconnectedAt: null,
        durationMs: null,
        disconnectReason: '앱이 꺼져 끊겼습니다.',
      },
    });
    const sftpEnd = ends.find(body => body.record.kind === 'sftp-lifecycle');
    expect(sftpEnd?.record.metadata).toMatchObject({
      status: 'closed',
      endedAt: null,
      durationMs: null,
      endReason: '앱이 꺼져 끊겼습니다.',
      mkdirCount: 2,
    });
    expect(storage.data.has(OPEN_LINES_KEY)).toBe(false);
  });

  it('이번 실행에서 연 줄은 닫지 않는다 — 앞선 실행의 것을 읽기 전에 붙었어도', async () => {
    const storage = memoryStorage();
    const first = harness({ storage, send: async () => 'not-open' });
    await settle();
    first.store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    await settle();
    first.history.resetRuntime();

    // 읽기를 붙든 채로 새 실행이 시작되고, 그 사이 같은 탭 id 로 다시 붙는다.
    let releaseRead!: () => void;
    const held = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    const slowStorage = {
      ...storage,
      getItem: async (key: string) => {
        await held;
        return storage.getItem(key);
      },
    };
    const second = harness({ storage: slowStorage as typeof storage });
    second.store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    releaseRead();
    await settle();
    await second.timers.fire();

    const lines = bodies(second.sent);
    // 앞선 실행이 못 보낸 시작 줄이 먼저 간다 — 새 실행이 읽기 전에 쓴 것이 그것을 덮지 않았다.
    expect(lines[0]?.record.metadata).toMatchObject({ status: 'connected' });
    const fresh = lines.filter(
      body => body.phase === 'start' && body.record.id !== lines[0]?.record.id,
    );
    expect(fresh).toHaveLength(1);
    // 새 줄은 열려 있다(끝 줄이 없다). 앞선 실행의 줄만 닫혔다.
    expect(
      lines.filter(body => body.record.id === fresh[0]?.record.id),
    ).toHaveLength(1);
    expect(
      lines.filter(
        body => body.phase === 'end' && body.record.id === lines[0]?.record.id,
      ),
    ).toHaveLength(1);
    expect(storage.data.has(OPEN_LINES_KEY)).toBe(true);
  });
});

describe('team history — 빠진 팀·로그아웃·지우기', () => {
  it('빠진 팀의 열린 줄과 대기열만 버린다 — 그 뒤에 닫혀도 끝 줄이 없다', async () => {
    const { store, timers, sent, history, storage } = harness({
      send: async () => 'not-open',
    });
    await settle();

    store.set({
      sessions: [
        terminal('t1', 'acme-app', 'connected'),
        terminal('t2', 'beta-db', 'connected'),
      ],
    });
    history.forgetTeam('team-acme');
    store.set({
      sessions: [
        terminal('t1', 'acme-app', 'error', {
          errorMessage: '팀에서 빠져 이 연결을 닫았습니다.',
        }),
        terminal('t2', 'beta-db', 'connected'),
      ],
    });
    await timers.fire();

    expect(sent).toEqual([]);
    expect(Object.keys(storedOutbox(storage))).toEqual(['team-beta']);
    const open = JSON.parse(storage.data.get(OPEN_LINES_KEY) ?? '{}') as {
      lines: Array<{ teamId: string }>;
    };
    expect(open.lines.map(line => line.teamId)).toEqual(['team-beta']);
  });

  it('로그아웃 직전에는 열린 줄을 닫아 올려 본다 — 서버가 늦으면 정한 시간에 끝낸다', async () => {
    const sent: TeamEventDraft[] = [];
    let respond = true;
    const { store, timers, history } = harness({
      send: (_teamId, events) =>
        respond
          ? (sent.push(...events), Promise.resolve('sent'))
          : new Promise<TeamEventsOutcome>(() => undefined),
    });
    await settle();

    store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    await timers.fire();
    expect(sent).toHaveLength(1);

    await history.finishBeforeLogout(2000);
    expect(sent.map(event => (event.body as TeamActivityBody).phase)).toEqual([
      'start',
      'end',
    ]);
    expect((sent[1]?.body as TeamActivityBody).record.metadata).toMatchObject({
      status: 'closed',
      disconnectReason: null,
    });

    // 서버가 답하지 않으면 정한 시간에 끝낸다.
    respond = false;
    store.set({ sessions: [terminal('t2', 'acme-app', 'connected')] });
    let finished = false;
    const finishing = history.finishBeforeLogout(2000).then(() => {
      finished = true;
    });
    await settle();
    expect(finished).toBe(false);
    expect(timers.delays()).toContain(2000);
    await timers.fire();
    await finishing;
    expect(finished).toBe(true);
  });

  it('지우면 대기열·열린 줄·저장한 것을 버리고, 늦게 끝난 보내기가 되살리지 않는다 — 지켜보기는 이어진다', async () => {
    let release!: (outcome: TeamEventsOutcome) => void;
    const calls: TeamEventDraft[][] = [];
    const { store, timers, history, storage } = harness({
      send: (_teamId, events) => {
        calls.push(events);
        return calls.length === 1
          ? new Promise<TeamEventsOutcome>(resolve => {
              release = resolve;
            })
          : Promise.resolve('not-open');
      },
    });
    await settle();

    store.set({ sessions: [terminal('t1', 'acme-app', 'connected')] });
    void timers.fire();
    await settle();
    expect(calls).toHaveLength(1);
    store.set({ sessions: [terminal('t1', 'acme-app', 'closed')] });

    await history.purge();
    release('sent');
    await settle();

    expect(storage.data.has(OUTBOX_KEY)).toBe(false);
    expect(storage.data.has(OPEN_LINES_KEY)).toBe(false);
    expect(timers.delays()).toEqual([]);

    // 다음 계정의 접속도 남긴다.
    store.set({ sessions: [terminal('t9', 'acme-app', 'connected')] });
    await settle();
    expect(storedOutbox(storage)['team-acme']).toHaveLength(1);
  });
});
