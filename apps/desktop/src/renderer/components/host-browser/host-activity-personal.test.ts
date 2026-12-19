import { describe, expect, it } from 'vitest';
import type { ActivityLogRecord } from '@shared';
import { buildActivityEntries } from './HostDetailPanel';

function session(id: string, metadata: Record<string, unknown>): ActivityLogRecord {
  return {
    id,
    level: 'info',
    category: 'session',
    kind: 'session-lifecycle',
    message: '세션',
    metadata: { hostId: 'h1', hostLabel: 'box', connectionKind: 'ssh', ...metadata },
    createdAt: '2026-12-01T00:00:00.000Z',
  } as ActivityLogRecord;
}

// 개인 기록 동기화가 합친 다른 기기의 줄은 서버의 개인 녹화를 연다(진행 중이어도 구간이 있으면). 이 기기의 줄은 지금처럼
// 끝난 접속의 로컬 녹화다.
describe('buildActivityEntries — 다른 기기의 개인 기록 줄', () => {
  it('opens another device\'s replay from the personal history and this device\'s from the local file', () => {
    const entries = buildActivityEntries({
      localLogs: [
        session('remote-live', { status: 'connected', recordingId: 'r-remote', hasReplay: true, replaySource: 'personal' }),
        session('remote-missing', { status: 'closed', recordingId: 'r-missing', hasReplay: false, replaySource: 'personal' }),
        session('local-done', { status: 'closed', recordingId: 'r-local', hasReplay: true }),
        session('local-live', { status: 'connected', recordingId: 'r-local-live', hasReplay: true }),
      ],
      includeHost: () => true,
      teams: [],
      replayStatuses: new Map(),
    });

    expect(Object.fromEntries(entries.map((entry) => [entry.key, entry.replay]))).toEqual({
      'remote-live': { recordingId: 'r-remote', teamId: 'personal' },
      'remote-missing': null,
      'local-done': { recordingId: 'r-local', teamId: null },
      'local-live': null,
    });
  });
});
