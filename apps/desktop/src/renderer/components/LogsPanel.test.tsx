import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActivityLogRecord, ContainerActionLogMetadata, ContainerLifecycleLogMetadata, PortForwardLifecycleLogMetadata, SessionLifecycleLogMetadata, SftpLifecycleLogMetadata } from '@shared';
import { LogsPanel } from './LogsPanel';
import { appStore } from '../store/appStore';
import { createEmptyVaultIndex } from '../store/utils';

function createLifecycleLog(
  metadata: SessionLifecycleLogMetadata,
  overrides: Partial<ActivityLogRecord> = {}
): ActivityLogRecord {
  return {
    id: `session:${metadata.sessionId}`,
    level: metadata.status === 'error' ? 'error' : 'info',
    category: 'session',
    kind: 'session-lifecycle',
    message: '세션',
    metadata: metadata as unknown as Record<string, unknown>,
    createdAt: metadata.connectedAt,
    updatedAt: metadata.disconnectedAt ?? metadata.connectedAt,
    ...overrides
  };
}

function createPortForwardLifecycleLog(
  metadata: PortForwardLifecycleLogMetadata,
  overrides: Partial<ActivityLogRecord> = {}
): ActivityLogRecord {
  return {
    id: `port-forward:${metadata.ruleId}:attempt-1`,
    level: metadata.status === 'error' ? 'error' : 'info',
    category: 'audit',
    kind: 'port-forward-lifecycle',
    message: `${metadata.ruleLabel} 포트 포워딩`,
    metadata: metadata as unknown as Record<string, unknown>,
    createdAt: metadata.startedAt,
    updatedAt: metadata.stoppedAt ?? metadata.startedAt,
    ...overrides
  };
}

function createSftpLifecycleLog(
  metadata: SftpLifecycleLogMetadata,
  overrides: Partial<ActivityLogRecord> = {}
): ActivityLogRecord {
  return {
    id: `sftp:${metadata.endpointId}`,
    level: metadata.status === 'error' || metadata.errorCount > 0 ? 'error' : 'info',
    category: 'session',
    kind: 'sftp-lifecycle',
    message: 'SFTP 세션',
    metadata: metadata as unknown as Record<string, unknown>,
    createdAt: metadata.startedAt,
    updatedAt: metadata.endedAt ?? metadata.startedAt,
    ...overrides
  };
}

function createContainerLifecycleLog(metadata: ContainerLifecycleLogMetadata): ActivityLogRecord {
  return {
    id: `container:${metadata.lifecycleId}`,
    level: metadata.status === 'error' ? 'error' : 'info',
    category: 'session',
    kind: 'container-lifecycle',
    message: 'Containers 연결',
    metadata: metadata as unknown as Record<string, unknown>,
    createdAt: metadata.startedAt,
    updatedAt: metadata.endedAt ?? metadata.startedAt,
  };
}

function createContainerActionLog(metadata: ContainerActionLogMetadata): ActivityLogRecord {
  return {
    id: `container-action:${metadata.actionId}`,
    level: metadata.status === 'error' ? 'error' : 'warn',
    category: 'audit',
    kind: 'container-action',
    message: '컨테이너 삭제',
    metadata: metadata as unknown as Record<string, unknown>,
    createdAt: metadata.startedAt,
    updatedAt: metadata.completedAt,
  };
}

/** 목록 끝 자리가 보이게 됐다고 알리는 함수를 돌려준다. */
function stubScrolling() {
  let seen: (entries: Array<{ isIntersecting: boolean }>) => void = () => undefined;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: typeof seen) {
        seen = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  return async () => {
    // 목록이 바뀌면 끝 자리를 지키는 것도 새로 만든다. 그 일이 끝난 뒤의 것에 알린다.
    await act(async () => undefined);
    await act(async () => seen([{ isIntersecting: true }]));
  };
}

it('내 여러 기기의 기록이 섞여 있으면 어느 컴퓨터의 것인지 보이고, 그 이름으로 찾는다', () => {
  const session = (host: string, deviceName?: string): ActivityLogRecord => ({
    ...createLifecycleLog({
      sessionId: host,
      hostId: host,
      hostLabel: host,
      title: host,
      connectionKind: 'ssh',
      connectedAt: '2026-12-24T00:00:00.000Z',
      status: 'closed',
    } as SessionLifecycleLogMetadata),
    deviceName,
  });
  const audit: ActivityLogRecord = {
    id: 'audit',
    level: 'info',
    category: 'audit',
    message: '로그인했습니다.',
    metadata: null,
    createdAt: '2026-12-24T00:00:00.000Z',
    deviceName: 'office-pc',
  };
  render(<LogsPanel logs={[session('web', 'mina-mac'), session('db', 'office-pc'), session('old'), audit]} onClear={vi.fn()} onOpenReplay={vi.fn()} />);
  const card = (text: string) => screen.getByText(text).closest('article')!;
  expect(within(card('web')).getByText('mina-mac')).toBeInTheDocument();
  expect(within(card('db')).getByText('office-pc')).toBeInTheDocument();
  expect(within(card('로그인했습니다.')).getByText('office-pc')).toBeInTheDocument();
  expect(card('old')).not.toHaveTextContent(/mac|pc/);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Office' } });
  expect(screen.queryByText('web')).toBeNull();
  expect(screen.getByText('db')).toBeInTheDocument();
});

describe('LogsPanel 의 많은 기록', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('처음 100줄만 그리고 내려가면 더 그린다. 개수와 찾기는 전체를 본다', async () => {
    const reachEnd = stubScrolling();
    const logs = Array.from({ length: 250 }, (_, index) =>
      createLifecycleLog({
        sessionId: `s${index}`,
        hostId: 'host',
        hostLabel: `web-${index}`,
        title: `web-${index}`,
        connectionKind: 'ssh',
        connectedAt: '2026-12-24T00:00:00.000Z',
        status: 'closed',
      } as SessionLifecycleLogMetadata),
    );
    render(<LogsPanel logs={logs} onClear={vi.fn()} onOpenReplay={vi.fn()} />);
    const cards = () => screen.queryAllByTestId('logs-lifecycle-card');
    expect(cards()).toHaveLength(100);
    expect(screen.getByText('기록 250개')).toBeInTheDocument();
    await reachEnd();
    expect(cards()).toHaveLength(200);
    await reachEnd();
    expect(cards()).toHaveLength(250);
    expect(document.querySelector('[data-logs-load-more]')).toBeNull();

    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'web-24' } });
    expect(cards()).toHaveLength(11);
    // 찾기를 지우거나 다른 탭에 다녀오면 다시 처음 한 쪽부터다.
    fireEvent.change(search, { target: { value: '' } });
    expect(cards()).toHaveLength(100);
    await reachEnd();
    expect(cards()).toHaveLength(200);
    fireEvent.click(screen.getByRole('tab', { name: 'Changes' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Activity' }));
    expect(cards()).toHaveLength(100);
  });
});

describe('LogsPanel', () => {
  it.each([
    ['ssh-over-ssm', true, 'SSH over SSM (tmux)'],
    ['ssm-shell', false, 'SSM Shell'],
    [undefined, false, 'AWS SSM'],
  ] as const)('labels EC2 logs with actual transport %s', (awsTransport, tmux, label) => {
    render(<LogsPanel onClear={vi.fn()} onOpenReplay={vi.fn()} logs={[createLifecycleLog({
      sessionId: 'ec2', hostId: 'host', hostLabel: 'EC2', title: 'EC2',
      connectionKind: 'aws-ssm', awsTransport, tmux,
      connectedAt: '2026-06-18T00:00:00.000Z', status: 'connected',
    })]} />);
    expect(screen.getAllByText(label).length).toBeGreaterThan(0);
  });
  it('renders a container lifecycle summary card', () => {
    render(
      <LogsPanel
        logs={[
          createContainerLifecycleLog({
            lifecycleId: 'lifecycle-1',
            hostId: 'host-1',
            hostLabel: 'Prod Docker',
            workspaceKind: 'host-runtime',
            transport: 'aws-ssm',
            runtime: 'docker',
            startedAt: '2026-06-18T00:00:00.000Z',
            connectedAt: '2026-06-18T00:00:01.000Z',
            status: 'connected',
            refreshCount: 2,
            errorCount: 1,
            resourceCount: 4,
            lastError: 'refresh failed',
          }),
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByTestId('logs-container-lifecycle-card')).toBeInTheDocument();
    expect(screen.getByText('Prod Docker')).toBeInTheDocument();
    expect(screen.getByText('AWS SSM')).toBeInTheDocument();
    expect(screen.getByText('DOCKER')).toBeInTheDocument();
    expect(screen.getByText('컨테이너 4개')).toBeInTheDocument();
    expect(screen.getByText('새로고침 2회')).toBeInTheDocument();
    expect(screen.getByText('오류 1회')).toBeInTheDocument();
    expect(screen.getByText('refresh failed')).toBeInTheDocument();
  });

  it('renders container actions in the audit category', () => {
    render(
      <LogsPanel
        logs={[
          createContainerActionLog({
            actionId: 'action-1',
            hostId: 'host-1',
            hostLabel: 'Prod Docker',
            containerId: 'abc123',
            containerName: 'api',
            runtime: 'podman',
            action: 'remove',
            status: 'success',
            startedAt: '2026-06-18T00:00:00.000Z',
            completedAt: '2026-06-18T00:00:01.000Z',
            durationMs: 1000,
          }),
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByTestId('logs-container-action-card')).toBeInTheDocument();
    expect(screen.getByText('api')).toBeInTheDocument();
    expect(screen.getByText('abc123')).toBeInTheDocument();
    expect(screen.getByText('PODMAN')).toBeInTheDocument();
    expect(screen.getByText('Remove')).toBeInTheDocument();
    expect(screen.getByText('Success')).toBeInTheDocument();
  });

  it('renders remote session lifecycle rows with host label, kind badge, and connected state', () => {
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'ssh-session-1',
            hostId: 'host-1',
            hostLabel: 'nas',
            title: 'Production NAS',
            connectionDetails: 'doldolma.com · 22 · doyoung',
            connectionKind: 'warpgate',
            connectedAt: '2026-03-29T00:00:00.000Z',
            status: 'connected'
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(screen.getByText('nas')).toBeInTheDocument();
    expect(screen.getByText('doldolma.com · 22 · doyoung')).toBeInTheDocument();
    expect(screen.getByText('Warpgate')).toBeInTheDocument();
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(screen.getByText('연결 중')).toBeInTheDocument();
  });

  it('renders an RDP lifecycle row with its own kind badge and duration', () => {
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'rdp-session-1',
            hostId: 'host-2',
            hostLabel: 'work-pc',
            title: 'work-pc',
            connectionDetails: '10.0.0.5 · 3389 · admin',
            connectionKind: 'rdp',
            connectedAt: '2026-03-29T00:00:00.000Z',
            disconnectedAt: '2026-03-29T00:01:00.000Z',
            durationMs: 60000,
            status: 'closed',
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(screen.getByText('work-pc')).toBeInTheDocument();
    // 라벨 폴백이 'SSH' 라서, 케이스가 빠지면 RDP 행이 SSH 로 표시된다.
    expect(screen.getByText('RDP')).toBeInTheDocument();
    expect(screen.getByText('1분 0초')).toBeInTheDocument();
  });

  it('renders a VNC lifecycle row with its own kind badge', () => {
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'vnc-session-1',
            hostId: 'host-3',
            hostLabel: 'lab-console',
            title: 'lab-console',
            // SSH 터널을 경유하면 붙는 주소가 로컬 끝단이다 — 그래서 배지 말고는 종류를 알
            // 방법이 없다.
            connectionDetails: '127.0.0.1 · 5901',
            connectionKind: 'vnc',
            connectedAt: '2026-03-29T00:00:00.000Z',
            disconnectedAt: '2026-03-29T00:00:45.000Z',
            durationMs: 45000,
            status: 'closed',
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(screen.getByText('lab-console')).toBeInTheDocument();
    // 라벨 폴백이 'SSH' 라서, 케이스가 빠지면 VNC 행이 SSH 로 표시된다(실제로 그랬다).
    expect(screen.getByText('VNC')).toBeInTheDocument();
    expect(screen.queryByText('SSH')).not.toBeInTheDocument();
  });

  it('renders a local terminal lifecycle row with replay access', () => {
    const onOpenReplay = vi.fn().mockResolvedValue(undefined);
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'local-session-1',
            hostId: 'local-terminal',
            hostLabel: 'Local Terminal',
            title: 'Terminal 2',
            connectionKind: 'local',
            connectedAt: '2026-03-29T00:00:00.000Z',
            disconnectedAt: '2026-03-29T00:01:00.000Z',
            durationMs: 60000,
            status: 'closed',
            recordingId: 'local-recording-1',
            hasReplay: true,
          }),
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={onOpenReplay}
      />
    );

    expect(screen.getByText('Local Terminal')).toBeInTheDocument();
    expect(screen.getByText('Terminal 2')).toBeInTheDocument();
    expect(screen.getByText('Local')).toBeInTheDocument();
    expect(screen.getByText('1분 0초')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Replay' }));
    expect(onOpenReplay).toHaveBeenCalledWith('local-recording-1', null);
  });

  // 개인 기록 동기화 — 로컬 터미널은 어느 기기에서나 같은 호스트라 그 컴퓨터의 호스트명으로 가른다. 다른 기기의 줄은
  // 서버에 올라온 녹화를 연다(진행 중이어도 구간이 있으면).
  it('names a local terminal row by its computer and opens another device\'s replay from the server', () => {
    const onOpenReplay = vi.fn().mockResolvedValue(undefined);
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'local-session-a',
            hostId: 'local-terminal',
            hostLabel: 'Local Terminal',
            title: 'Terminal',
            connectionKind: 'local',
            connectedAt: '2026-03-29T00:00:00.000Z',
            status: 'connected',
            localHostname: 'home-pc',
            recordingId: 'remote-recording-1',
            hasReplay: true,
            replaySource: 'personal',
          }),
          createLifecycleLog({
            sessionId: 'local-session-b',
            hostId: 'local-terminal',
            hostLabel: 'Local Terminal',
            title: 'Terminal',
            connectionKind: 'local',
            connectedAt: '2026-03-28T00:00:00.000Z',
            disconnectedAt: '2026-03-28T00:01:00.000Z',
            durationMs: 60000,
            status: 'closed',
            localHostname: 'work-mac',
            recordingId: 'not-uploaded',
            hasReplay: false,
            replaySource: 'personal',
          }),
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={onOpenReplay}
      />
    );

    expect(screen.getByText('Local Terminal (home-pc)')).toBeInTheDocument();
    expect(screen.getByText('Local Terminal (work-mac)')).toBeInTheDocument();
    // 서버에 녹화가 없는 줄에는 Replay 가 없다.
    const replays = screen.getAllByRole('button', { name: 'Replay' });
    expect(replays).toHaveLength(1);
    fireEvent.click(replays[0]!);
    expect(onOpenReplay).toHaveBeenCalledWith('remote-recording-1', 'personal');
  });

  it('renders ECS Exec lifecycle metadata with the AWS ECS Exec badge', () => {
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'ecs-session-1',
            hostId: 'ecs-host-1',
            hostLabel: 'prod',
            title: 'prod · api · web',
            connectionDetails: 'api · web · task-1',
            connectionKind: 'aws-ecs-exec',
            connectedAt: '2026-03-29T00:00:00.000Z',
            disconnectedAt: '2026-03-29T00:00:30.000Z',
            durationMs: 30000,
            status: 'closed',
          }),
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(screen.getByText('prod')).toBeInTheDocument();
    expect(screen.getByText('api · web · task-1')).toBeInTheDocument();
    expect(screen.getByText('AWS ECS Exec')).toBeInTheDocument();
  });

  it('hides duplicate lifecycle subtitles when host label and title are the same', () => {
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'ssh-session-duplicate',
            hostId: 'host-4',
            hostLabel: 'nas',
            title: 'nas',
            connectionDetails: 'doldolma.com · 22 · doyoung',
            connectionKind: 'ssh',
            connectedAt: '2026-03-29T00:00:00.000Z',
            status: 'connected'
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(screen.getByText('nas')).toBeInTheDocument();
    expect(screen.queryAllByText('nas')).toHaveLength(1);
    expect(screen.getByText('doldolma.com · 22 · doyoung')).toBeInTheDocument();
  });

  it('labels tmux SSH lifecycle sessions in the connection badge', () => {
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'tmux-session-1',
            hostId: 'host-tmux',
            hostLabel: 'tmux host',
            title: 'tmux host',
            connectionKind: 'ssh',
            tmux: true,
            connectedAt: '2026-03-29T00:00:00.000Z',
            status: 'connected',
          }),
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByText('SSH (tmux)')).toBeInTheDocument();
  });

  it('renders disconnected lifecycle rows with duration and disconnect reason', () => {
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'aws-session-1',
            hostId: 'host-2',
            hostLabel: 'bastion',
            title: 'AWS Bastion',
            connectionDetails: 'default · ap-northeast-2 · i-1234567890',
            connectionKind: 'aws-ssm',
            connectedAt: '2026-03-29T00:00:00.000Z',
            disconnectedAt: '2026-03-29T00:05:12.000Z',
            durationMs: 312000,
            status: 'error',
            disconnectReason: 'opening SSM data channel: websocket: bad handshake',
            recordingId: 'recording-1',
            hasReplay: true,
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    const lifecycleCard = screen.getByText('bastion').closest('article');
    expect(lifecycleCard).not.toBeNull();
    expect(screen.getByText('AWS SSM')).toBeInTheDocument();
    expect(screen.getByText('default · ap-northeast-2 · i-1234567890')).toBeInTheDocument();
    expect(within(lifecycleCard as HTMLElement).getByText('Error')).toBeInTheDocument();
    expect(screen.getByText('5분 12초')).toBeInTheDocument();
    expect(screen.getByText('opening SSM data channel: websocket: bad handshake')).toBeInTheDocument();
  });

  // 앱이 꺼져 끝을 못 적은 줄은 다음 실행 때 닫힌다(interrupted-sessions). 끝 시각을 모르면 비워 둔다 — "연결 중"이나
  // 0초로 보이면 아직 붙어 있거나 아무것도 안 한 것처럼 읽힌다.
  it('leaves the end and the duration blank on a row that ended at an unknown time', () => {
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'crashed-1',
            hostId: 'host-2',
            hostLabel: 'bastion',
            title: 'bastion',
            connectionKind: 'ssh',
            connectedAt: '2026-03-29T00:00:00.000Z',
            disconnectedAt: null,
            durationMs: null,
            status: 'closed',
            disconnectReason: '앱이 꺼져 끊겼습니다.',
          }),
          createPortForwardLifecycleLog({
            ruleId: 'rule-1',
            ruleLabel: 'db tunnel',
            hostId: 'host-2',
            hostLabel: 'bastion',
            transport: 'ssh',
            mode: 'local',
            bindAddress: '127.0.0.1',
            bindPort: 15432,
            targetSummary: 'db:5432',
            startedAt: '2026-03-29T00:00:00.000Z',
            stoppedAt: null,
            durationMs: null,
            status: 'closed',
            endReason: '앱이 꺼져 끊겼습니다.',
          }),
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    for (const name of ['bastion', 'db tunnel']) {
      const card = screen.getAllByText(name)[0]!.closest('article') as HTMLElement;
      expect(within(card).getByText('Closed')).toBeInTheDocument();
      expect(within(card).getAllByText('—')).toHaveLength(2);
      expect(within(card).queryByText('연결 중')).not.toBeInTheDocument();
      expect(within(card).queryByText('포워딩 중')).not.toBeInTheDocument();
      expect(within(card).queryByText('0초')).not.toBeInTheDocument();
      expect(within(card).getByText('앱이 꺼져 끊겼습니다.')).toBeInTheDocument();
    }
  });

  it('keeps generic logs rendering metadata details', () => {
    render(
      <LogsPanel
        logs={[
          {
            id: 'generic-1',
            level: 'warn',
            category: 'audit',
            kind: 'generic',
            message: '설정이 변경되었습니다.',
            metadata: { field: 'theme' },
            createdAt: '2026-03-29T00:00:00.000Z',
            updatedAt: '2026-03-29T00:00:00.000Z'
          }
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(screen.getByText('설정이 변경되었습니다.')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Metadata'));
    expect(screen.getByText(/"field": "theme"/)).toBeInTheDocument();
  });

  it('renders port forward lifecycle rows as a single lifecycle card', () => {
    render(
      <LogsPanel
        logs={[
          createPortForwardLifecycleLog({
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
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    const lifecycleCard = screen.getByText('RDS tunnel').closest('article');
    expect(lifecycleCard).not.toBeNull();
    expect(screen.getByText('bastion')).toBeInTheDocument();
    expect(screen.getByText('127.0.0.1:15432 -> Remote host db.internal:5432')).toBeInTheDocument();
    expect(screen.getByText('AWS SSM')).toBeInTheDocument();
    expect(within(lifecycleCard as HTMLElement).getByText('Closed')).toBeInTheDocument();
    expect(screen.queryByText('포워딩 중')).not.toBeInTheDocument();
    expect(screen.getByText('5분 0초')).toBeInTheDocument();
  });

  // 끊긴 까닭은 포트 화면과 같은 문구로 보인다. 원문은 단서라 툴팁에 남긴다.
  it('says in words why a port forward dropped, and finds it by those words', () => {
    const raw = 'connection reset: the SSH server stopped answering';
    const { container } = render(
      <LogsPanel
        logs={[
          createPortForwardLifecycleLog({
            ruleId: 'rule-1',
            ruleLabel: 'DB 터널',
            hostId: 'host-1',
            hostLabel: 'Bastion',
            transport: 'ssh',
            mode: 'local',
            bindAddress: '127.0.0.1',
            bindPort: 15432,
            targetSummary: 'db.internal:5432',
            startedAt: '2026-12-25T00:00:00.000Z',
            stoppedAt: '2026-12-25T00:03:00.000Z',
            durationMs: 180000,
            status: 'error',
            endReason: raw,
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(screen.getByText(/연결이 중간에 끊겼습니다/)).toHaveAttribute('title', raw);
    expect(screen.queryByText(raw)).not.toBeInTheDocument();
    fireEvent.change(container.querySelector('input[type="search"], input[type="text"]')!, { target: { value: '중간에 끊겼' } });
    expect(screen.getByText('DB 터널')).toBeInTheDocument();
  });

  it('renders SFTP lifecycle rows as a single summary card', () => {
    render(
      <LogsPanel
        logs={[
          createSftpLifecycleLog({
            endpointId: 'endpoint-1',
            hostId: 'host-1',
            hostLabel: 'Synology',
            title: 'Synology',
            startedAt: '2026-03-29T00:00:00.000Z',
            connectedAt: '2026-03-29T00:00:01.000Z',
            endedAt: '2026-03-29T00:03:01.000Z',
            durationMs: 180000,
            status: 'closed',
            uploadedCount: 1,
            downloadedCount: 3,
            remoteCopyCount: 1,
            uploadedBytes: 2048,
            downloadedBytes: 4096,
            remoteCopyBytes: 1024,
            mkdirCount: 1,
            renameCount: 1,
            chmodCount: 2,
            chownCount: 0,
            deleteCount: 2,
            errorCount: 1,
            visitedPathCount: 4,
            lastPath: '/volume1/logs',
            endReason: 'client requested disconnect',
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    const lifecycleCard = screen.getByText('Synology').closest('article');
    expect(lifecycleCard).not.toBeNull();
    expect(screen.getByText('SFTP')).toBeInTheDocument();
    expect(within(lifecycleCard as HTMLElement).getByText('Closed')).toBeInTheDocument();
    expect(screen.getByText('3분 0초')).toBeInTheDocument();
    expect(screen.getByText('다운로드 3개 · 4KB')).toBeInTheDocument();
    expect(screen.getByText('업로드 1개 · 2KB')).toBeInTheDocument();
    expect(screen.getByText('원격 복사 1개 · 1KB')).toBeInTheDocument();
    expect(screen.getByText('삭제 2개')).toBeInTheDocument();
    expect(screen.getByText('폴더 생성 1개')).toBeInTheDocument();
    expect(screen.getByText('이름 변경 1개')).toBeInTheDocument();
    expect(screen.getByText('권한 변경 2개')).toBeInTheDocument();
    expect(screen.getByText('경로 탐색 4개')).toBeInTheDocument();
    expect(screen.getByText('오류 1개')).toBeInTheDocument();
    expect(screen.getByText('마지막 경로: /volume1/logs')).toBeInTheDocument();
    expect(screen.getByText('client requested disconnect')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replay' })).not.toBeInTheDocument();
  });

  it('keeps empty SFTP lifecycle rows compact without noisy summary chips', () => {
    render(
      <LogsPanel
        logs={[
          createSftpLifecycleLog({
            endpointId: 'endpoint-empty',
            hostId: 'host-empty',
            hostLabel: 'Empty SFTP',
            title: 'Empty SFTP',
            startedAt: '2026-03-29T00:00:00.000Z',
            connectedAt: '2026-03-29T00:00:00.000Z',
            status: 'connected',
            uploadedCount: 0,
            downloadedCount: 0,
            remoteCopyCount: 0,
            uploadedBytes: 0,
            downloadedBytes: 0,
            remoteCopyBytes: 0,
            mkdirCount: 0,
            renameCount: 0,
            chmodCount: 0,
            chownCount: 0,
            deleteCount: 0,
            errorCount: 0,
            visitedPathCount: 1,
            lastPath: '/home/user',
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    expect(screen.getByText('Empty SFTP')).toBeInTheDocument();
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(screen.getByText('연결 중')).toBeInTheDocument();
    expect(screen.queryByText(/다운로드/)).not.toBeInTheDocument();
    expect(screen.queryByText(/경로 탐색/)).not.toBeInTheDocument();
  });

  it('keeps category and level filters working for lifecycle rows', () => {
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'ssh-session-2',
            hostId: 'host-3',
            hostLabel: 'ssh-host',
            title: 'SSH Host',
            connectionKind: 'ssh',
            connectedAt: '2026-03-29T00:00:00.000Z',
            disconnectedAt: '2026-03-29T00:01:00.000Z',
            durationMs: 60000,
            status: 'closed'
          }),
          {
            id: 'audit-2',
            level: 'info',
            category: 'audit',
            kind: 'generic',
            message: 'known_hosts가 갱신되었습니다.',
            metadata: null,
            createdAt: '2026-03-29T00:02:00.000Z',
            updatedAt: '2026-03-29T00:02:00.000Z'
          }
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    fireEvent.change(screen.getByLabelText('Category'), {
      target: { value: 'session' }
    });
    expect(screen.getByText('ssh-host')).toBeInTheDocument();
    expect(
      screen.queryByText('known_hosts가 갱신되었습니다.')
    ).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Level'), {
      target: { value: 'error' }
    });
    expect(screen.getByText('조건에 맞는 로그가 없습니다.')).toBeInTheDocument();
  });

  it('filters to MCP job lines with the MCP category', () => {
    render(
      <LogsPanel
        logs={[
          {
            id: 'mcp-1',
            level: 'info',
            category: 'mcp',
            kind: 'mcp-operation',
            message: 'Claude Code · 명령 · nas · 완료',
            messageKey: 'mcp.log.operation',
            messageParams: { agent: 'Claude Code', tool: 'run_command', target: 'nas', state: 'succeeded' },
            metadata: { operationId: '1', tool: 'run_command', agent: 'claude', label: 'nas', status: 'closed', state: 'succeeded', startedAt: 1 },
            createdAt: '2026-03-29T00:03:00.000Z',
            updatedAt: '2026-03-29T00:03:00.000Z'
          },
          {
            id: 'audit-3',
            level: 'info',
            category: 'audit',
            kind: 'generic',
            message: 'known_hosts가 갱신되었습니다.',
            metadata: null,
            createdAt: '2026-03-29T00:02:00.000Z',
            updatedAt: '2026-03-29T00:02:00.000Z'
          }
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    fireEvent.change(screen.getByLabelText('Category'), {
      target: { value: 'mcp' }
    });
    // 하나뿐인 일은 접지 않는다. 작업 이름·결과는 그릴 때 그 언어로 옮긴다.
    const card = screen.getByTestId('logs-mcp-card');
    expect(within(card).getByText('claude')).toBeInTheDocument();
    expect(within(card).getByRole('button')).toHaveTextContent(/^nas · 명령.+ · 완료$/);
    expect(screen.queryByText('known_hosts가 갱신되었습니다.')).not.toBeInTheDocument();
  });

  it('shows Replay only for ended sessions with a recording and opens it', () => {
    const onOpenReplay = vi.fn().mockResolvedValue(undefined);
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'ended-session',
            hostId: 'host-9',
            hostLabel: 'nas',
            title: 'NAS',
            connectionKind: 'ssh',
            connectedAt: '2026-03-29T00:00:00.000Z',
            disconnectedAt: '2026-03-29T00:01:00.000Z',
            durationMs: 60000,
            status: 'closed',
            recordingId: 'recording-9',
            hasReplay: true,
          }),
          createLifecycleLog({
            sessionId: 'active-session',
            hostId: 'host-10',
            hostLabel: 'warp',
            title: 'Warp',
            connectionKind: 'warpgate',
            connectedAt: '2026-03-29T00:02:00.000Z',
            status: 'connected',
            recordingId: 'recording-10',
            hasReplay: true,
          }),
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={onOpenReplay}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Replay' }));

    expect(onOpenReplay).toHaveBeenCalledWith('recording-9', null);
    expect(screen.queryAllByRole('button', { name: 'Replay' })).toHaveLength(1);
  });

  it('keeps audit category filters working for port forward lifecycle rows', () => {
    render(
      <LogsPanel
        logs={[
          createPortForwardLifecycleLog({
            ruleId: 'rule-2',
            ruleLabel: 'Kafka tunnel',
            hostId: 'host-2',
            hostLabel: 'broker-host',
            transport: 'ssh',
            mode: 'local',
            bindAddress: '127.0.0.2',
            bindPort: 19092,
            targetSummary: 'Target kafka.internal:9092',
            startedAt: '2026-03-29T00:00:00.000Z',
            status: 'running'
          }),
          createLifecycleLog({
            sessionId: 'ssh-session-3',
            hostId: 'host-3',
            hostLabel: 'ssh-host',
            title: 'SSH Host',
            connectionKind: 'ssh',
            connectedAt: '2026-03-29T00:01:00.000Z',
            status: 'connected'
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    fireEvent.change(screen.getByLabelText('Category'), {
      target: { value: 'audit' }
    });
    expect(screen.getByText('Kafka tunnel')).toBeInTheDocument();
    expect(screen.queryByText('ssh-host')).not.toBeInTheDocument();
  });

  /**
   * 카드 여섯 종류 중 다섯은 번역된 메시지를 안 쓰고 메타데이터에서 직접 그린다. 저장된
   * message 만 훑는 검색은 화면에 보이는 글자의 대부분을 못 찾는다 — 그 배선을 지킨다.
   */
  it('searches the text the cards actually render, not the stored message', () => {
    render(
      <LogsPanel
        logs={[
          createPortForwardLifecycleLog({
            ruleId: 'rule-7',
            ruleLabel: 'Kafka tunnel',
            hostId: 'host-7',
            hostLabel: 'broker-host',
            transport: 'ssh',
            mode: 'local',
            bindAddress: '127.0.0.1',
            bindPort: 19092,
            targetSummary: 'kafka.internal:9092',
            startedAt: '2026-03-29T00:00:00.000Z',
            status: 'running'
          }),
          createLifecycleLog({
            sessionId: 'ssh-session-7',
            hostId: 'host-8',
            hostLabel: 'ssh-host',
            title: 'SSH Host',
            connectionKind: 'ssh',
            connectedAt: '2026-03-29T00:01:00.000Z',
            status: 'connected'
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    // 포트는 메타데이터에만 있고 message 에는 없다.
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: '19092' } });
    expect(screen.getByText('Kafka tunnel')).toBeInTheDocument();
    expect(screen.queryByText('ssh-host')).not.toBeInTheDocument();

    // 전달 대상 주소도 마찬가지.
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'kafka.internal' } });
    expect(screen.getByText('Kafka tunnel')).toBeInTheDocument();
  });

  it('matches host names case-insensitively and clears back to the full list', () => {
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'a',
            hostId: 'host-a',
            hostLabel: 'prod-web-01',
            title: 'prod-web-01',
            connectionKind: 'ssh',
            connectedAt: '2026-03-29T00:00:00.000Z',
            status: 'connected'
          }),
          createLifecycleLog({
            sessionId: 'b',
            hostId: 'host-b',
            hostLabel: 'db-replica',
            title: 'db-replica',
            connectionKind: 'ssh',
            connectedAt: '2026-03-29T00:01:00.000Z',
            status: 'connected'
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'PROD-WEB' } });
    expect(screen.getByText('prod-web-01')).toBeInTheDocument();
    expect(screen.queryByText('db-replica')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Search'), { target: { value: '   ' } });
    expect(screen.getByText('prod-web-01')).toBeInTheDocument();
    expect(screen.getByText('db-replica')).toBeInTheDocument();
  });

  /** 호스트 검색과 같은 규칙. 같은 앱 안에서 검색 동작이 갈리면 안 된다. */
  it('finds Hangul host names typed on a QWERTY layout', () => {
    render(
      <LogsPanel
        logs={[
          createLifecycleLog({
            sessionId: 'kr',
            hostId: 'host-kr',
            hostLabel: '서버-01',
            title: '서버-01',
            connectionKind: 'ssh',
            connectedAt: '2026-03-29T00:00:00.000Z',
            status: 'connected'
          }),
          createLifecycleLog({
            sessionId: 'en',
            hostId: 'host-en',
            hostLabel: 'bastion',
            title: 'bastion',
            connectionKind: 'ssh',
            connectedAt: '2026-03-29T00:01:00.000Z',
            status: 'connected'
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'tjqj' } });
    expect(screen.getByText('서버-01')).toBeInTheDocument();
    expect(screen.queryByText('bastion')).not.toBeInTheDocument();
  });

  it('narrows together with the category and level filters', () => {
    render(
      <LogsPanel
        logs={[
          createContainerActionLog({
            actionId: 'act-1',
            hostId: 'host-c',
            hostLabel: 'docker-host',
            containerId: 'abc123',
            containerName: 'redis-cache',
            action: 'restart',
            status: 'success',
            startedAt: '2026-03-29T00:00:00.000Z',
            completedAt: '2026-03-29T00:00:02.000Z',
            durationMs: 2000,
          }),
          createLifecycleLog({
            sessionId: 'sess-c',
            hostId: 'host-d',
            hostLabel: 'redis-box',
            title: 'redis-box',
            connectionKind: 'ssh',
            connectedAt: '2026-03-29T00:01:00.000Z',
            status: 'connected'
          })
        ]}
        onClear={vi.fn().mockResolvedValue(undefined)}
        onOpenReplay={vi.fn().mockResolvedValue(undefined)}
      />
    );

    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'redis' } });
    expect(screen.getByText('redis-cache')).toBeInTheDocument();
    expect(screen.getByText('redis-box')).toBeInTheDocument();

    // 컨테이너 액션은 audit, 세션은 session 이다.
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'audit' } });
    expect(screen.getByText('redis-cache')).toBeInTheDocument();
    expect(screen.queryByText('redis-box')).not.toBeInTheDocument();

    // 걸리는 것이 없으면 빈 상태 문구가 나온다(로그가 아예 없다는 뜻이 아니다).
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'nothing-here' } });
    expect(screen.getByText('조건에 맞는 로그가 없습니다.')).toBeInTheDocument();
  });
});

// 써 보는 점검: Logs 의 개인 칸(이 기기 기록)에는 내가 팀 호스트에 붙은 줄도 섞이는데 어느 팀 것인지 표시가 없었다.
describe('LogsPanel 의 에이전트가 한 일', () => {
  afterEach(() => vi.unstubAllGlobals());

  const START = Date.parse('2026-12-31T05:00:00.000Z');
  /** 1분마다 하나씩 한 일. */
  const job = (index: number, metadata: Record<string, unknown> = {}): ActivityLogRecord => {
    const startedAt = START + index * 60_000;
    return {
      id: `mcp-${index}`,
      level: metadata.status === 'error' ? 'warn' : 'info',
      category: 'mcp',
      kind: 'mcp-operation',
      message: 'Claude Code · 명령 · web-01 · 완료',
      messageKey: 'mcp.log.operation',
      messageParams: { agent: 'Claude Code', tool: 'run_command', target: 'web-01', state: metadata.state ?? 'succeeded' },
      metadata: {
        operationId: `${index}`,
        tool: 'run_command',
        agent: 'Q6L2SF6YDW/com.anthropic.claude-code',
        hostId: 'web',
        label: 'web-01',
        command: `echo ${index}`,
        status: 'closed',
        state: 'succeeded',
        startedAt,
        endedAt: startedAt + 1000,
        ...metadata,
      },
      createdAt: new Date(startedAt).toISOString(),
    };
  };
  const newestFirst = (...logs: ActivityLogRecord[]) =>
    logs.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const show = (logs: ActivityLogRecord[]) => <LogsPanel logs={logs} onClear={vi.fn()} onOpenReplay={vi.fn()} />;
  const rows = (card: HTMLElement) => within(card).getAllByRole('button').slice(1);

  const work = [
    job(1, { command: 'systemctl status nginx' }),
    job(2, { command: 'nginx -t', status: 'error', state: 'failed', reason: 'nonzero_exit', exitCode: 1 }),
    job(3, { tool: 'upload_file', command: undefined, remotePath: '/etc/nginx/nginx.conf', total: 2048 }),
    job(4, { command: 'sleep 60', status: 'running', state: 'queued', endedAt: undefined }),
  ];

  it('이어서 한 일을 한 칸으로 접어 몇 개인지와 실패만 보이고, 누르면 하나씩 보인다', () => {
    render(show(newestFirst(...work)));
    const card = screen.getByTestId('logs-mcp-card');
    const header = within(card).getByRole('button', { expanded: false });
    expect(header).toHaveTextContent(/^Claude Code · web-01작업 4개실패 1개펼치기/);
    expect(header).toHaveTextContent(/명령 3 · 업로드 1$/);
    expect(screen.getByText('기록 4개')).toBeInTheDocument();
    expect(screen.queryByText(/nginx/)).toBeNull();

    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(header).toHaveTextContent('접기');
    expect(rows(card).map((row) => row.firstElementChild!.textContent)).toEqual([
      '$ sleep 60',
      '/etc/nginx/nginx.conf 업로드 · 2.0 KB',
      '$ nginx -t · 종료 코드 1',
      '$ systemctl status nginx',
    ]);
    // 끝나지 않은 일의 줄은 시작할 때(대기 중) 쓴 그대로다.
    expect(rows(card).map((row) => row.lastElementChild!.textContent!.split(' · ').slice(1).join(' · '))).toEqual([
      '실행 중',
      '완료',
      '실패 · 0이 아닌 종료 코드',
      '완료',
    ]);

    // 줄을 누르면 기록 그대로가 나온다.
    fireEvent.click(rows(card)[3]);
    expect(within(card).getByText(/"operationId": "1"/)).toBeInTheDocument();
    fireEvent.click(header);
    expect(within(card).getAllByRole('button')).toHaveLength(1);
  });

  it('펼쳐 둔 묶음은 새 일이 더해져도 펼친 채로 남는다', () => {
    const view = render(show(newestFirst(job(1), job(2))));
    const card = () => screen.getByTestId('logs-mcp-card');
    fireEvent.click(within(card()).getByRole('button', { expanded: false }));
    fireEvent.click(rows(card())[1]);
    view.rerender(show(newestFirst(job(1), job(2), job(3))));
    expect(rows(card()).map((row) => row.firstElementChild!.textContent)).toEqual(['$ echo 3', '$ echo 2', '$ echo 1']);
    expect(within(card()).getByText(/"operationId": "1"/)).toBeInTheDocument();
    // 접으면 어느 줄로 기억했든 접힌다.
    fireEvent.click(within(card()).getAllByRole('button')[0]);
    expect(within(card()).getAllByRole('button')).toHaveLength(1);
  });

  it('줄에 보이는 명령으로 찾고, 찾은 일만 센다', () => {
    render(show(newestFirst(...work)));
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'nginx' } });
    expect(within(screen.getByTestId('logs-mcp-card')).getByText('작업 3개')).toBeInTheDocument();
    // 수준으로 거르면 실패한 일 하나만 남아 그대로 보인다.
    fireEvent.change(screen.getByLabelText('Level'), { target: { value: 'warn' } });
    expect(within(screen.getByTestId('logs-mcp-card')).getByRole('button')).toHaveTextContent('$ nginx -t');
    fireEvent.change(search, { target: { value: 'apache' } });
    expect(screen.queryByTestId('logs-mcp-card')).toBeNull();
  });

  it('많은 일을 펼쳐도 한 번에 100줄까지만 그리고, 내려가면 이어서 그린다', async () => {
    const reachEnd = stubScrolling();
    const before = createLifecycleLog({
      sessionId: 'before',
      hostId: 'host',
      hostLabel: 'db-01',
      title: 'db-01',
      connectionKind: 'ssh',
      connectedAt: '2026-12-31T04:00:00.000Z',
      status: 'closed',
    } as SessionLifecycleLogMetadata);
    render(show([...newestFirst(...Array.from({ length: 150 }, (_, index) => job(index))), before]));
    expect(screen.getByText('db-01')).toBeInTheDocument();
    expect(document.querySelector('[data-logs-load-more]')).toBeNull();

    const card = screen.getByTestId('logs-mcp-card');
    fireEvent.click(within(card).getByRole('button', { expanded: false }));
    expect(rows(card)).toHaveLength(99);
    expect(screen.queryByText('db-01')).toBeNull();
    await reachEnd();
    expect(rows(card)).toHaveLength(150);
    expect(screen.getByText('db-01')).toBeInTheDocument();
    expect(document.querySelector('[data-logs-load-more]')).toBeNull();
  });
});

describe('LogsPanel team marks in this device log', () => {
  it('marks a session on a team host with its team, and leaves a personal host plain', () => {
    appStore.setState({
      vaultIndex: { ...createEmptyVaultIndex(), teamIdByHostId: { 'h-team': 'team-1' } },
    });
    try {
      const session = (sessionId: string, hostId: string, hostLabel: string) =>
        createLifecycleLog({
          sessionId,
          hostId,
          hostLabel,
          title: hostLabel,
          connectionKind: 'ssh',
          connectedAt: '2026-11-25T00:00:00.000Z',
          status: 'connected',
        });
      render(
        <LogsPanel
          onClear={vi.fn()}
          onOpenReplay={vi.fn()}
          teams={[{ id: 'team-1', name: 'Acme Infra', role: 'member' }]}
          logs={[session('s-team', 'h-team', 'nas'), session('s-mine', 'h-mine', 'mine-box')]}
        />,
      );
      const cards = screen.getAllByTestId('logs-lifecycle-card');
      const teamCard = cards.find((card) => card.textContent?.includes('nas'))!;
      const mineCard = cards.find((card) => card.textContent?.includes('mine-box'))!;
      expect(teamCard.querySelector('[data-team-tag]')).toHaveTextContent('Acme Infra');
      expect(mineCard.querySelector('[data-team-tag]')).toBeNull();
    } finally {
      appStore.setState(appStore.getInitialState(), true);
    }
  });

  it('marks an SFTP session on a team host with its team too', () => {
    appStore.setState({
      vaultIndex: { ...createEmptyVaultIndex(), teamIdByHostId: { 'h-team': 'team-1' } },
    });
    try {
      render(
        <LogsPanel
          onClear={vi.fn()}
          onOpenReplay={vi.fn()}
          teams={[{ id: 'team-1', name: 'Acme Infra', role: 'member' }]}
          logs={[
            createSftpLifecycleLog({
              endpointId: 'endpoint-team',
              hostId: 'h-team',
              hostLabel: 'nas',
              title: 'nas',
              startedAt: '2026-11-25T00:00:00.000Z',
              connectedAt: '2026-11-25T00:00:00.000Z',
              status: 'connected',
              uploadedCount: 0,
              downloadedCount: 0,
              remoteCopyCount: 0,
              uploadedBytes: 0,
              downloadedBytes: 0,
              remoteCopyBytes: 0,
              mkdirCount: 0,
              renameCount: 0,
              chmodCount: 0,
              chownCount: 0,
              deleteCount: 0,
              errorCount: 0,
              visitedPathCount: 1,
              lastPath: '/home/user',
            }),
          ]}
        />,
      );
      const card = screen.getByText('nas').closest('article')!;
      expect(card.querySelector('[data-team-tag]')).toHaveTextContent('Acme Infra');
    } finally {
      appStore.setState(appStore.getInitialState(), true);
    }
  });
});

