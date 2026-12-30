import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ActivityLogRepository } from './activity-log-repository';
import { resolveLocalHistoryScope } from './local-history-scope';
import { getDesktopStateStorage, resetDesktopStateStorageForTests } from './state-storage';

const TEST_HISTORY_OWNER = {
  userId: 'user-1',
  serverUrl: 'https://ssh.doldolma.com',
};

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'dolgate-logs-'));
  process.env.DOLSSH_USER_DATA_DIR = directory;
  resetDesktopStateStorageForTests();
});
afterEach(() => {
  delete process.env.DOLSSH_USER_DATA_DIR;
  rmSync(directory, { recursive: true, force: true });
});

function openLogs(): ActivityLogRepository {
  getDesktopStateStorage().activateActivityLogScope(TEST_HISTORY_OWNER);
  return new ActivityLogRepository();
}

describe('ActivityLogRepository', () => {
  it('isolates logs by server and user while restoring the matching account history', () => {
    const logs = openLogs();

    logs.append('info', 'audit', 'user-1 log');
    expect(logs.list().map((entry) => entry.message)).toEqual(['user-1 log']);

    logs.activate({
      userId: 'user-2',
      serverUrl: TEST_HISTORY_OWNER.serverUrl,
    });
    expect(logs.list()).toEqual([]);
    logs.append('info', 'audit', 'user-2 log');

    logs.activate(TEST_HISTORY_OWNER);
    expect(logs.list().map((entry) => entry.message)).toEqual(['user-1 log']);

    logs.activate({
      userId: TEST_HISTORY_OWNER.userId,
      serverUrl: 'https://other.example.com',
    });
    expect(logs.list()).toEqual([]);

    logs.activate({
      userId: 'user-2',
      serverUrl: TEST_HISTORY_OWNER.serverUrl,
    });
    logs.clear();
    expect(logs.list()).toEqual([]);
    logs.activate(TEST_HISTORY_OWNER);
    expect(logs.list().map((entry) => entry.message)).toEqual(['user-1 log']);

    logs.deactivate();
    expect(logs.list()).toEqual([]);
  });

  it('rewrites several rows at once and still tells the observer about each', () => {
    const logs = openLogs();
    const lifecycle = (id: string, createdAt: string, status: string) => ({
      id,
      level: 'info' as const,
      category: 'session' as const,
      kind: 'session-lifecycle' as const,
      message: 'ssh 세션',
      metadata: { sessionId: id, status },
      createdAt,
      updatedAt: createdAt,
    });
    logs.upsert(lifecycle('a', '2026-01-01T00:00:00.000Z', 'connected'));
    logs.upsert(lifecycle('b', '2026-01-02T00:00:00.000Z', 'connected'));
    const observed: string[] = [];
    logs.setObserver((record) => observed.push(`${record.id}:${(record.metadata as { status: string }).status}`));

    logs.upsertMany([
      lifecycle('a', '2026-01-01T00:00:00.000Z', 'closed'),
      lifecycle('b', '2026-01-02T00:00:00.000Z', 'closed'),
    ]);

    expect(observed).toEqual(['a:closed', 'b:closed']);
    // 자리(시작 시각 순서)는 그대로, 줄 수도 그대로다.
    expect(logs.list().map((entry) => `${entry.id}:${(entry.metadata as { status: string }).status}`)).toEqual([
      'b:closed',
      'a:closed',
    ]);
  });

  it('rewrites a row by appending it once more, keeps one row, and reads the newest after a restart', () => {
    const logs = openLogs();
    const operation = (id: string, createdAt: string, status: string) => ({
      id,
      level: 'info' as const,
      category: 'mcp' as const,
      kind: 'mcp-operation' as const,
      message: id,
      metadata: { operationId: id, status },
      createdAt,
      updatedAt: createdAt,
    });
    logs.append('info', 'audit', 'other row');
    const observed: string[] = [];
    logs.setObserver((record) => observed.push(`${record.id}:${(record.metadata as { status: string }).status}`));
    logs.upsertAppend(operation('mcp-1', '2026-01-01T00:00:00.000Z', 'running'));
    logs.upsertAppend(operation('mcp-2', '2026-01-02T00:00:00.000Z', 'running'));
    logs.upsertAppend(operation('mcp-1', '2026-01-01T00:00:00.000Z', 'closed'));
    expect(observed).toEqual(['mcp-1:running', 'mcp-2:running', 'mcp-1:closed']);
    const statuses = () =>
      logs
        .listOfKind('mcp-operation', 10)
        .map((entry) => `${entry.id}:${(entry.metadata as { status: string }).status}`);
    expect(statuses()).toEqual(['mcp-2:running', 'mcp-1:closed']);
    expect(logs.listOfKind('mcp-operation', 1)).toHaveLength(1);
    expect(logs.list()).toHaveLength(3);

    // 파일에는 덧붙였을 뿐이라 같은 줄이 두 번 있다 — 다시 열면 나중 것을 쓴다.
    const file = resolveLocalHistoryScope(TEST_HISTORY_OWNER).activityLogFilePath;
    expect(file.startsWith(directory)).toBe(true);
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(4);
    resetDesktopStateStorageForTests();
    getDesktopStateStorage().activateActivityLogScope(TEST_HISTORY_OWNER);
    expect(statuses()).toEqual(['mcp-2:running', 'mcp-1:closed']);
    expect(logs.list()).toHaveLength(3);
  });

  it('clears hasReplay for session logs whose recording no longer exists', () => {
    const logs = openLogs();

    logs.upsert({
      id: 'log-keep',
      level: 'info',
      category: 'session',
      kind: 'session-lifecycle',
      message: 'ssh 세션',
      metadata: { recordingId: 'rec-keep', hasReplay: true, status: 'closed' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    logs.upsert({
      id: 'log-gone',
      level: 'info',
      category: 'session',
      kind: 'session-lifecycle',
      message: 'ssh 세션',
      metadata: { recordingId: 'rec-gone', hasReplay: true, status: 'closed' },
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });

    // 존재하는 녹화(rec-keep)만 전달 → 파일이 없는 rec-gone의 hasReplay만 꺼진다.
    expect(logs.reconcileReplayFlags(new Set(['rec-keep']))).toBe(1);

    const byId = new Map(logs.list().map((entry) => [entry.id, entry] as const));
    expect((byId.get('log-keep')?.metadata as { hasReplay?: boolean }).hasReplay).toBe(true);
    const goneMeta = byId.get('log-gone')?.metadata as {
      hasReplay?: boolean;
      recordingId?: string;
      status?: string;
    };
    expect(goneMeta.hasReplay).toBe(false);
    // 나머지 메타데이터(recordingId/status 등)는 보존한다.
    expect(goneMeta.recordingId).toBe('rec-gone');
    expect(goneMeta.status).toBe('closed');

    // 멱등 — 다시 호출해도 추가 변경 없음.
    expect(logs.reconcileReplayFlags(new Set(['rec-keep']))).toBe(0);
  });

  it('migrates and merges legacy unscoped logs into the first activated account', () => {
    const scope = resolveLocalHistoryScope(TEST_HISTORY_OWNER);
    const legacyRecord = {
      id: 'legacy-log',
      level: 'info',
      category: 'audit',
      kind: 'generic',
      message: 'legacy log',
      metadata: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const targetRecord = {
      ...legacyRecord,
      id: 'target-log',
      message: 'target log',
      createdAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    mkdirSync(path.dirname(scope.legacyActivityLogFilePath), { recursive: true });
    mkdirSync(path.dirname(scope.activityLogFilePath), { recursive: true });
    writeFileSync(
      scope.legacyActivityLogFilePath,
      `${JSON.stringify(legacyRecord)}\n${JSON.stringify({
        ...targetRecord,
        message: 'legacy duplicate',
      })}\n`,
      'utf8',
    );
    writeFileSync(
      scope.activityLogFilePath,
      `${JSON.stringify(targetRecord)}\n`,
      'utf8',
    );

    resetDesktopStateStorageForTests();
    const logs = new ActivityLogRepository();
    logs.activate(TEST_HISTORY_OWNER);

    expect(logs.list().map((entry) => entry.id)).toEqual([
      'target-log',
      'legacy-log',
    ]);
    expect(logs.list()[0]?.message).toBe('target log');
    expect(existsSync(scope.legacyActivityLogFilePath)).toBe(false);
    expect(existsSync(scope.activityLogFilePath)).toBe(true);
  });

  it('upserts session lifecycle logs by id and restores them after reload', () => {
    const logs = openLogs();

    logs.upsert({
      id: 'session:session-1',
      level: 'info',
      category: 'session',
      kind: 'session-lifecycle',
      message: 'SSH 세션',
      metadata: {
        sessionId: 'session-1',
        hostId: 'host-1',
        hostLabel: 'nas',
        title: 'NAS',
        connectionKind: 'ssh',
        connectedAt: '2026-03-29T00:00:00.000Z',
        status: 'connected'
      },
      createdAt: '2026-03-29T00:00:00.000Z',
      updatedAt: '2026-03-29T00:00:00.000Z'
    });

    logs.upsert({
      id: 'session:session-1',
      level: 'error',
      category: 'session',
      kind: 'session-lifecycle',
      message: 'SSH 세션',
      metadata: {
        sessionId: 'session-1',
        hostId: 'host-1',
        hostLabel: 'nas',
        title: 'NAS',
        connectionKind: 'ssh',
        connectedAt: '2026-03-29T00:00:00.000Z',
        disconnectedAt: '2026-03-29T00:05:00.000Z',
        durationMs: 300000,
        status: 'error',
        disconnectReason: 'socket closed'
      },
      createdAt: '2026-03-29T00:00:00.000Z',
      updatedAt: '2026-03-29T00:05:00.000Z'
    });

    expect(logs.list()).toHaveLength(1);
    expect(logs.list()[0]).toMatchObject({
      id: 'session:session-1',
      kind: 'session-lifecycle',
      level: 'error',
      updatedAt: '2026-03-29T00:05:00.000Z',
      metadata: {
        hostLabel: 'nas',
        status: 'error',
        durationMs: 300000
      }
    });

    resetDesktopStateStorageForTests();
    const reloadedLogs = openLogs();

    expect(reloadedLogs.list()).toHaveLength(1);
    expect(reloadedLogs.list()[0]).toMatchObject({
      id: 'session:session-1',
      kind: 'session-lifecycle',
      metadata: {
        hostLabel: 'nas',
        disconnectReason: 'socket closed'
      }
    });
  });

  it('restores port forward lifecycle logs after reload', () => {
    const logs = openLogs();

    logs.upsert({
      id: 'port-forward:rule-1:attempt-1',
      level: 'info',
      category: 'audit',
      kind: 'port-forward-lifecycle',
      message: 'RDS tunnel 포트 포워딩',
      metadata: {
        ruleId: 'rule-1',
        ruleLabel: 'RDS tunnel',
        hostId: 'host-1',
        hostLabel: 'bastion',
        transport: 'aws-ssm',
        mode: 'local',
        bindAddress: '127.0.0.1',
        bindPort: 15432,
        targetSummary: 'Remote host db.internal:5432',
        startedAt: '2026-03-29T00:00:00.000Z',
        stoppedAt: '2026-03-29T00:05:00.000Z',
        durationMs: 300000,
        status: 'closed'
      },
      createdAt: '2026-03-29T00:00:00.000Z',
      updatedAt: '2026-03-29T00:05:00.000Z'
    });

    resetDesktopStateStorageForTests();
    const reloadedLogs = openLogs();

    expect(reloadedLogs.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'port-forward:rule-1:attempt-1',
          kind: 'port-forward-lifecycle',
          metadata: expect.objectContaining({
            ruleLabel: 'RDS tunnel',
            targetSummary: 'Remote host db.internal:5432',
            status: 'closed',
          }),
        }),
      ]),
    );
  });

  it('restores SFTP and container activity log kinds after reload', () => {
    const logs = openLogs();
    const createdAt = '2026-06-18T00:00:00.000Z';

    logs.upsert({
      id: 'sftp:endpoint-1',
      level: 'info',
      category: 'session',
      kind: 'sftp-lifecycle',
      message: 'SFTP 세션',
      metadata: { endpointId: 'endpoint-1' },
      createdAt,
      updatedAt: createdAt,
    });
    logs.upsert({
      id: 'container:lifecycle-1',
      level: 'info',
      category: 'session',
      kind: 'container-lifecycle',
      message: 'Containers 연결',
      metadata: { lifecycleId: 'lifecycle-1', status: 'connected' },
      createdAt,
      updatedAt: createdAt,
    });
    logs.upsert({
      id: 'container-action:action-1',
      level: 'warn',
      category: 'audit',
      kind: 'container-action',
      message: '컨테이너 삭제',
      metadata: { actionId: 'action-1', action: 'remove' },
      createdAt,
      updatedAt: createdAt,
    });

    resetDesktopStateStorageForTests();

    expect(
      openLogs().list().map((entry) => entry.kind),
    ).toEqual(expect.arrayContaining([
      'sftp-lifecycle',
      'container-lifecycle',
      'container-action',
    ]));
  });
});
