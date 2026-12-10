import { act, render, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthState } from '@shared';
import { AuthBootstrapBridge } from './AuthBootstrapBridge';
import { DesktopEventBridge } from './DesktopEventBridge';
import { DesktopStateBridge } from './DesktopStateBridge';
import { noteWindowVisible, usePageVisible } from '../controllers/usePageVisible';

const mocks = vi.hoisted(() => {
  const listeners = {
    core: null as ((event: unknown) => void) | null,
    sftpProgress: null as ((event: unknown) => void) | null,
    containersProgress: null as ((event: unknown) => void) | null,
    activityLogsChanged: null as (() => void) | null,
    transfer: null as ((event: unknown) => void) | null,
    forward: null as ((event: unknown) => void) | null,
    sessionShare: null as ((event: unknown) => void) | null,
    sessionShareChat: null as ((event: unknown) => void) | null,
    aiChat: null as ((event: unknown) => void) | null,
    aiTerminalOutput: null as ((event: unknown) => void) | null,
    auth: null as ((state: unknown) => void) | null,
    updater: null as ((event: { state: unknown }) => void) | null,
    windowState: null as ((state: unknown) => void) | null,
    zoom: null as ((factor: number) => void) | null,
  };

  return {
    desktopApi: {
      rdp: {
        onEvent: vi.fn(() => vi.fn()),
      },
      vnc: {
        onEvent: vi.fn(() => vi.fn()),
      },
      ssh: {
        onEvent: vi.fn((listener: (event: unknown) => void) => {
          listeners.core = listener;
          return vi.fn();
        }),
      },
      sftp: {
        onConnectionProgress: vi.fn((listener: (event: unknown) => void) => {
          listeners.sftpProgress = listener;
          return vi.fn();
        }),
        onTransferEvent: vi.fn((listener: (event: unknown) => void) => {
          listeners.transfer = listener;
          return vi.fn();
        }),
      },
      containers: {
        onConnectionProgress: vi.fn((listener: (event: unknown) => void) => {
          listeners.containersProgress = listener;
          return vi.fn();
        }),
      },
      logs: {
        onChanged: vi.fn((listener: () => void) => {
          listeners.activityLogsChanged = listener;
          return vi.fn();
        }),
      },
      portForwards: {
        onEvent: vi.fn((listener: (event: unknown) => void) => {
          listeners.forward = listener;
          return vi.fn();
        }),
      },
      sessionShares: {
        onEvent: vi.fn((listener: (event: unknown) => void) => {
          listeners.sessionShare = listener;
          return vi.fn();
        }),
        onChatEvent: vi.fn((listener: (event: unknown) => void) => {
          listeners.sessionShareChat = listener;
          return vi.fn();
        }),
      },
      ai: {
        onChatEvent: vi.fn((listener: (event: unknown) => void) => {
          listeners.aiChat = listener;
          return vi.fn();
        }),
        onTerminalOutputRequest: vi.fn((listener: (event: unknown) => void) => {
          listeners.aiTerminalOutput = listener;
          return vi.fn();
        }),
        respondTerminalOutput: vi.fn().mockResolvedValue(undefined),
      },
      auth: {
        onEvent: vi.fn((listener: (state: unknown) => void) => {
          listeners.auth = listener;
          return vi.fn();
        }),
        bootstrap: vi.fn().mockResolvedValue({
          status: 'authenticated',
          session: { user: { id: 'user-1' } },
          offline: null,
          errorMessage: null,
        }),
      },
      updater: {
        getState: vi.fn().mockResolvedValue({ status: 'idle' }),
        onEvent: vi.fn((listener: (event: { state: unknown }) => void) => {
          listeners.updater = listener;
          return vi.fn();
        }),
      },
      window: {
        getState: vi.fn().mockResolvedValue({ isMaximized: false }),
        onStateChanged: vi.fn((listener: (state: unknown) => void) => {
          listeners.windowState = listener;
          return vi.fn();
        }),
        onZoomChanged: vi.fn((listener: (factor: number) => void) => {
          listeners.zoom = listener;
          return vi.fn();
        }),
      },
    },
    listeners,
  };
});

vi.mock('../store/appStore', () => ({
  get desktopApi() {
    return mocks.desktopApi;
  },
}));

describe('renderer bridges', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.values(mocks.listeners).forEach((listenerKey) => {
      void listenerKey;
    });
    mocks.listeners.core = null;
    mocks.listeners.sftpProgress = null;
    mocks.listeners.containersProgress = null;
    mocks.listeners.activityLogsChanged = null;
    mocks.listeners.transfer = null;
    mocks.listeners.forward = null;
    mocks.listeners.sessionShare = null;
    mocks.listeners.sessionShareChat = null;
    mocks.listeners.aiChat = null;
    mocks.listeners.aiTerminalOutput = null;
    mocks.listeners.auth = null;
    mocks.listeners.updater = null;
    mocks.listeners.windowState = null;
  });

  it('does not re-subscribe desktop events when props rerender', () => {
    const firstCore = vi.fn();
    const latestCore = vi.fn();
    const firstAuth = vi.fn();
    const latestAuth = vi.fn();
    const stableFn = vi.fn();

    const { rerender } = render(
      <DesktopEventBridge
        onCoreEvent={firstCore}
        onRdpEvent={stableFn}
        onVncEvent={stableFn}
        onSftpConnectionProgress={stableFn}
        onContainerConnectionProgress={stableFn}
        onActivityLogsChanged={stableFn}
        onTransferEvent={stableFn}
        onPortForwardEvent={stableFn}
        onSessionShareEvent={stableFn}
        onSessionShareChatEvent={stableFn}
        onAuthEvent={firstAuth}
        onAiChatEvent={stableFn}
      />,
    );

    rerender(
      <DesktopEventBridge
        onCoreEvent={latestCore}
        onRdpEvent={stableFn}
        onVncEvent={stableFn}
        onSftpConnectionProgress={stableFn}
        onContainerConnectionProgress={stableFn}
        onActivityLogsChanged={stableFn}
        onTransferEvent={stableFn}
        onPortForwardEvent={stableFn}
        onSessionShareEvent={stableFn}
        onSessionShareChatEvent={stableFn}
        onAuthEvent={latestAuth}
        onAiChatEvent={stableFn}
      />,
    );

    expect(mocks.desktopApi.ssh.onEvent).toHaveBeenCalledTimes(1);
    expect(mocks.desktopApi.auth.onEvent).toHaveBeenCalledTimes(1);

    mocks.listeners.core?.({ type: 'connected' });
    mocks.listeners.auth?.({ status: 'authenticated' });

    expect(firstCore).not.toHaveBeenCalled();
    expect(firstAuth).not.toHaveBeenCalled();
    expect(latestCore).toHaveBeenCalledWith({ type: 'connected' });
    expect(latestAuth).toHaveBeenCalledWith({ status: 'authenticated' });
  });

  it('responds to terminal output client-tool requests', async () => {
    const stableFn = vi.fn();
    render(
      <DesktopEventBridge
        onCoreEvent={stableFn}
        onRdpEvent={stableFn}
        onVncEvent={stableFn}
        onSftpConnectionProgress={stableFn}
        onContainerConnectionProgress={stableFn}
        onActivityLogsChanged={stableFn}
        onTransferEvent={stableFn}
        onPortForwardEvent={stableFn}
        onSessionShareEvent={stableFn}
        onSessionShareChatEvent={stableFn}
        onAuthEvent={stableFn}
        onAiChatEvent={stableFn}
      />,
    );

    mocks.listeners.aiTerminalOutput?.({
      requestId: 'request-1',
      clientRequestId: 'client-1',
      snapshotId: 'missing-snapshot',
      beforeRecentLines: 100,
      lines: 200,
    });

    await waitFor(() => {
      expect(mocks.desktopApi.ai.respondTerminalOutput).toHaveBeenCalledWith(
        expect.objectContaining({
          clientRequestId: 'client-1',
          error: expect.stringContaining('no longer available'),
        }),
      );
    });
  });

  it('does not reload settings or re-subscribe state bridges on rerender', async () => {
    const loadSettings = vi.fn().mockResolvedValue(undefined);
    const onLoginServerSettingsReady = vi.fn();
    const onUpdateState = vi.fn();
    const latestOnUpdateState = vi.fn();
    const onWindowState = vi.fn();
    const latestOnWindowState = vi.fn();

    const { rerender } = render(
      <DesktopStateBridge
        loadSettings={loadSettings}
        onLoginServerSettingsReady={onLoginServerSettingsReady}
        onUpdateState={onUpdateState}
        onWindowState={onWindowState}
      />,
    );

    await waitFor(() => {
      expect(loadSettings).toHaveBeenCalledTimes(1);
    });

    rerender(
      <DesktopStateBridge
        loadSettings={loadSettings}
        onLoginServerSettingsReady={onLoginServerSettingsReady}
        onUpdateState={latestOnUpdateState}
        onWindowState={latestOnWindowState}
      />,
    );

    expect(loadSettings).toHaveBeenCalledTimes(1);
    expect(mocks.desktopApi.updater.onEvent).toHaveBeenCalledTimes(1);
    expect(mocks.desktopApi.window.onStateChanged).toHaveBeenCalledTimes(1);

    mocks.listeners.updater?.({ state: { status: 'available' } });
    mocks.listeners.windowState?.({ isMaximized: true });

    expect(onUpdateState).not.toHaveBeenCalledWith({ status: 'available' });
    expect(onWindowState).not.toHaveBeenCalledWith({ isMaximized: true });
    expect(latestOnUpdateState).toHaveBeenCalledWith({ status: 'available' });
    expect(latestOnWindowState).toHaveBeenCalledWith({ isMaximized: true });
  });

  // 창을 내리면 메인이 창 상태로 알린다 — 주기적으로 서버에 묻는 화면들(usePageVisible)이 그것을 보고 쉰다.
  it('passes whether the window is shown on to the screens that pause while it is not', async () => {
    mocks.desktopApi.window.getState.mockResolvedValueOnce({ isMaximized: false, isFullScreen: false, isVisible: false });
    const visible = renderHook(() => usePageVisible());
    try {
      render(
        <DesktopStateBridge
          loadSettings={vi.fn().mockResolvedValue(undefined)}
          onLoginServerSettingsReady={vi.fn()}
          onUpdateState={vi.fn()}
          onWindowState={vi.fn()}
        />,
      );
      await waitFor(() => expect(visible.result.current).toBe(false));

      act(() => mocks.listeners.windowState?.({ isMaximized: false, isFullScreen: false, isVisible: true }));
      expect(visible.result.current).toBe(true);
      act(() => mocks.listeners.windowState?.({ isMaximized: false, isFullScreen: false, isVisible: false }));
      expect(visible.result.current).toBe(false);
      // 모르면(예전 모양) 보이는 것으로 둔다.
      act(() => mocks.listeners.windowState?.({ isMaximized: true }));
      expect(visible.result.current).toBe(true);
    } finally {
      act(() => noteWindowVisible(true));
      visible.unmount();
    }
  });

  it('bootstraps auth only once across rerenders', async () => {
    const onStarted = vi.fn();
    const onAuthState = vi.fn();
    const onHydrateWorkspace = vi.fn().mockResolvedValue(undefined);
    const isWorkspaceAccessibleAuthState = (
      authState: Pick<AuthState, 'status' | 'session'>,
    ): authState is AuthState & {
      session: NonNullable<AuthState['session']>;
    } =>
      authState.status === 'authenticated' && Boolean(authState.session);

    const { rerender } = render(
      <AuthBootstrapBridge
        hasStarted={false}
        onStarted={onStarted}
        onAuthState={onAuthState}
        onHydrateWorkspace={onHydrateWorkspace}
        isWorkspaceOpenableAuthState={isWorkspaceAccessibleAuthState}
      />,
    );

    await waitFor(() => {
      expect(mocks.desktopApi.auth.bootstrap).toHaveBeenCalledTimes(1);
    });

    rerender(
      <AuthBootstrapBridge
        hasStarted={true}
        onStarted={vi.fn()}
        onAuthState={vi.fn()}
        onHydrateWorkspace={vi.fn().mockResolvedValue(undefined)}
        isWorkspaceOpenableAuthState={isWorkspaceAccessibleAuthState}
      />,
    );

    expect(mocks.desktopApi.auth.bootstrap).toHaveBeenCalledTimes(1);
    expect(onStarted).toHaveBeenCalledTimes(1);
  });
});
