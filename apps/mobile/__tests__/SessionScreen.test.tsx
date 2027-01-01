import React from 'react';
import { Buffer } from 'buffer';
import renderer, { act } from 'react-test-renderer';
import {
  Dimensions,
  Keyboard,
  Platform,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type {
  AwsEc2HostRecord,
  AuthState,
  HostRecord,
  MobileSessionRecord,
  MobileSftpSessionRecord,
  MobileRemoteDesktopSessionRecord,
  SshHostRecord,
} from '@dolssh/shared-core';
import {
  createDefaultMobileSettings,
  createDefaultSyncStatus,
} from '../src/lib/mobile';
import type { TopRowLayout } from '../src/lib/screen-layout';
import type { StatusArea } from '../src/lib/status-area';
import {
  TERMINAL_PRIMARY_SHORTCUTS,
  TERMINAL_SECONDARY_SHORTCUTS,
} from '../src/lib/terminal-input';
import { terminalPasteSequence } from '../src/lib/terminal-gestures';
import { AwsKeyModal } from '../src/components/AwsKeyModal';
import { SessionScreen } from '../src/screens/SessionScreen';
import { useMobileAppStore } from '../src/store/useMobileAppStore';
import * as vaultLookup from '../src/store/vault-lookup';
import { getPalette } from '../src/theme';
import {
  putTeamVault,
  setAppState,
  type TeamVaultLists,
} from '../test-support/app-vaults';

const mockNavigationGoBack = jest.fn();
const mockNavigationCanGoBack = jest.fn(() => true);
const mockNavigationNavigate = jest.fn();
let mockScreenFocused = true;
const mockSetOrientationUnlocked = jest.fn<Promise<void>, [boolean]>(
  async () => undefined,
);

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({
    goBack: mockNavigationGoBack,
    canGoBack: mockNavigationCanGoBack,
    navigate: mockNavigationNavigate,
  }),
  useIsFocused: () => mockScreenFocused,
}));
jest.mock('react-native-vector-icons/Ionicons', () => 'Ionicons');
let mockCapturedXtermProps: Record<string, unknown> | null = null;
let mockNativeTerminalInputHandle: {
  focus: jest.Mock;
  blur: jest.Mock;
} | null = null;
let mockTerminalHandle: {
  write: jest.Mock;
  writeMany: jest.Mock;
  flush: jest.Mock;
  clear: jest.Mock;
  focus: jest.Mock;
  blur: jest.Mock;
  resize: jest.Mock;
  fit: jest.Mock;
} | null = null;
const keyboardListeners = new Map<string, Set<(event?: unknown) => void>>();
const platformOsDescriptor = Object.getOwnPropertyDescriptor(Platform, 'OS');

function setPlatformOs(os: 'ios' | 'android') {
  Object.defineProperty(Platform, 'OS', {
    configurable: true,
    get: () => os,
  });
}

function emitKeyboardEvent(
  name: string,
  event?: { endCoordinates?: { height?: number; screenY?: number } },
) {
  const listeners = keyboardListeners.get(name);
  if (!listeners) {
    return;
  }

  for (const listener of [...listeners]) {
    listener(event);
  }
}

jest.mock('@fressh/react-native-xtermjs-webview', () => {
  const mockReact = require('react') as typeof React;
  return {
    XtermJsWebView: mockReact.forwardRef(
      (
        props: {
          onInitialized?: () => void;
          webViewOptions?: Record<string, unknown>;
        },
        ref: React.ForwardedRef<unknown>,
      ) => {
        mockCapturedXtermProps = props as Record<string, unknown>;
        mockReact.useImperativeHandle(ref, () => mockTerminalHandle, []);
        mockReact.useEffect(() => {
          props.onInitialized?.();
        }, [props.onInitialized]);
        return null;
      },
    ),
  };
});
const mockOpenInAppBrowser = jest.fn<Promise<void>, [string]>(
  async () => undefined,
);
jest.mock('../src/lib/in-app-browser', () => ({
  openInAppBrowser: (url: string) => mockOpenInAppBrowser(url),
}));
jest.mock('../src/components/TerminalInputView', () => {
  const mockReact = require('react') as typeof React;
  return {
    TerminalInputView: mockReact.forwardRef(
      (props: Record<string, unknown>, ref: React.ForwardedRef<unknown>) => {
        mockReact.useImperativeHandle(
          ref,
          () => mockNativeTerminalInputHandle,
          [],
        );
        return mockReact.createElement('TerminalInputView', props);
      },
    ),
  };
});
const mockScreenPadding = {
  paddingLeft: 0,
  paddingRight: 0,
  paddingTop: 16,
  paddingBottom: 12,
};
let mockTopRow: TopRowLayout | null = null;
jest.mock('../src/lib/screen-layout', () => ({
  useScreenPadding: () => mockScreenPadding,
  useTopRowLayout: () => mockTopRow,
}));
let mockStatusArea: StatusArea | null = null;
jest.mock('../src/lib/status-area', () => ({
  useStatusArea: () => mockStatusArea,
}));
jest.mock('react-native-safe-area-context', () => {
  const insets = { top: 0, bottom: 24, left: 0, right: 0 };
  return {
    useSafeAreaInsets: () => insets,
    // 컨텍스트를 직접 읽는 화면도 있다(RemoteDesktopSurface). 훅만 흉내내면 그쪽이 죽는다.
    SafeAreaInsetsContext: (require('react') as typeof React).createContext(
      insets,
    ),
  };
});

// 화면이 꺼지지 않게 잡는 호출. 살아 있는 세션을 보고 있을 때만 켜져야 한다.
const mockSetKeepAwake = jest.fn(async (_enabled: boolean) => undefined);

jest.mock('@dolssh/react-native-remote-desktop', () => {
  const mockReact = require('react') as typeof React;
  return {
    RemoteDesktopView: (props: any) =>
      mockReact.createElement('RemoteDesktopView', props),
    nativeSetActive: jest.fn(async () => undefined),
    setOrientationUnlocked: (unlocked: boolean) =>
      mockSetOrientationUnlocked(unlocked),
    setKeepAwake: (enabled: boolean) => mockSetKeepAwake(enabled),
    nativePointerMove: jest.fn(),
    nativePointerButton: jest.fn(),
    nativeScroll: jest.fn(),
    nativeKeyEvent: jest.fn(),
    nativeRefresh: jest.fn(async () => undefined),
  };
});

function collectText(
  node:
    | renderer.ReactTestRendererJSON
    | renderer.ReactTestRendererJSON[]
    | null,
): string[] {
  if (!node) {
    return [];
  }
  if (Array.isArray(node)) {
    return node.flatMap(child => collectText(child));
  }

  return (node.children ?? []).flatMap(child => {
    if (typeof child === 'string') {
      return [child];
    }
    return collectText(child);
  });
}

function formatExpectedModifiedTime(value: number): string {
  const date = new Date(value);
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}.${pad(date.getMonth() + 1)}.${pad(
    date.getDate(),
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function createAuthenticatedState(): AuthState {
  return {
    status: 'authenticated',
    session: {
      user: {
        id: 'user-1',
        email: 'mobile@example.com',
      },
      tokens: {
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        expiresInSeconds: 900,
      },
      vaultBootstrap: {
        keyBase64: 'a2V5',
      },
      offlineLease: {
        token: 'offline-token',
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        verificationPublicKeyPem: 'public-key',
      },
      syncServerTime: new Date().toISOString(),
    },
    offline: null,
    errorMessage: null,
  };
}

describe('SessionScreen', () => {
  const session: MobileSessionRecord = {
    id: 'session-1',
    sessionId: 'session-1',
    hostId: 'host-1',
    title: 'Synology',
    status: 'connected',
    hasReceivedOutput: true,
    isRestorable: true,
    lastViewportSnapshot: 'prompt',
    lastEventAt: new Date().toISOString(),
    lastConnectedAt: new Date().toISOString(),
    lastDisconnectedAt: null,
    errorMessage: null,
  };

  const secondSession: MobileSessionRecord = {
    id: 'session-2',
    sessionId: 'session-2',
    hostId: 'host-2',
    title: 'Docker-ubuntu',
    status: 'connecting',
    hasReceivedOutput: false,
    isRestorable: true,
    lastViewportSnapshot: '',
    lastEventAt: new Date(Date.now() - 1_000).toISOString(),
    lastConnectedAt: null,
    lastDisconnectedAt: null,
    errorMessage: null,
  };

  const hosts: SshHostRecord[] = [
    {
      id: 'host-1',
      kind: 'ssh',
      label: 'Synology',
      hostname: 'doldolma.com',
      port: 2788,
      username: 'doyoung',
      authType: 'password',
      secretRef: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    {
      id: 'host-2',
      kind: 'ssh',
      label: 'Docker-ubuntu',
      hostname: 'docker.example.com',
      port: 22,
      username: 'ubuntu',
      authType: 'password',
      secretRef: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ];

  beforeEach(() => {
    jest.useFakeTimers();
    setPlatformOs('ios');
    mockNavigationGoBack.mockReset();
    mockNavigationCanGoBack.mockReset();
    mockNavigationCanGoBack.mockReturnValue(true);
    mockNavigationNavigate.mockReset();
    mockScreenFocused = true;
    mockSetOrientationUnlocked.mockClear();
    keyboardListeners.clear();
    jest
      .spyOn(Keyboard, 'addListener')
      .mockImplementation((eventName, listener) => {
        const typedListener = listener as (event?: unknown) => void;
        const listeners = keyboardListeners.get(eventName) ?? new Set();
        listeners.add(typedListener);
        keyboardListeners.set(eventName, listeners);
        return {
          remove: () => {
            listeners.delete(typedListener);
          },
        } as ReturnType<typeof Keyboard.addListener>;
      });
    mockCapturedXtermProps = null;
    mockNativeTerminalInputHandle = {
      focus: jest.fn(),
      blur: jest.fn(),
    };
    mockTerminalHandle = {
      write: jest.fn(),
      writeMany: jest.fn(),
      flush: jest.fn(),
      clear: jest.fn(),
      focus: jest.fn(),
      blur: jest.fn(),
      resize: jest.fn(),
      fit: jest.fn(),
    };
    act(() => {
      setAppState({
        hydrated: true,
        bootstrapping: false,
        authGateResolved: true,
        secureStateReady: true,
        auth: createAuthenticatedState(),
        settings: {
          ...createDefaultMobileSettings(),
          theme: 'dark',
        },
        syncStatus: createDefaultSyncStatus(),
        groups: [],
        hosts,
        knownHosts: [],
        sessions: [session, secondSession],
        sftpSessions: [],
        sftpTransfers: [],
        sftpCopyBuffer: null,
        remoteDesktopSessions: [],
        activeSessionTabId: 'session-1',
        activeConnectionTab: { kind: 'terminal', id: 'session-1' },
        secretsByRef: {},
        pendingBrowserLoginState: null,
        pendingServerKeyPrompt: null,
        pendingCredentialPrompt: null,
        resumeSession: jest.fn(async () => 'session-1'),
        duplicateSession: jest.fn(async () => 'session-copy'),
        disconnectSession: jest.fn(async () => undefined),
        writeToSession: jest.fn(async () => undefined),
        subscribeToSessionTerminal: jest.fn(() => () => undefined),
        setActiveConnectionTab: jest.fn(),
        setActiveSessionTab: jest.fn(),
        openSftpForSession: jest.fn(async () => 'sftp-1'),
        disconnectSftpSession: jest.fn(async () => undefined),
        listSftpDirectory: jest.fn(async () => undefined),
        downloadSftpFile: jest.fn(async () => undefined),
        downloadSftpEntries: jest.fn(async () => undefined),
        uploadSftpFile: jest.fn(async () => undefined),
        createSftpDirectory: jest.fn(async () => undefined),
        renameSftpEntry: jest.fn(async () => undefined),
        chmodSftpEntry: jest.fn(async () => undefined),
        deleteSftpEntries: jest.fn(async () => undefined),
        copySftpEntries: jest.fn(),
        pasteSftpEntries: jest.fn(async () => undefined),
        clearSftpCopyBuffer: jest.fn(),
        updateRemoteDesktopSession: jest.fn(),
        disconnectRemoteDesktopSession: jest.fn(async () => undefined),
      });
    });
  });

  afterEach(() => {
    act(() => {
      jest.runOnlyPendingTimers();
    });
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  afterAll(() => {
    if (platformOsDescriptor) {
      Object.defineProperty(Platform, 'OS', platformOsDescriptor);
    }
  });

  it('renders the live session tabs and hides the old detail header controls', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const text = collectText(tree!.toJSON());
    expect(text).toContain('Synology');
    expect(text).toContain('Docker-ubuntu');
    expect(text).not.toContain('키보드');
    expect(text).toContain('더보기');
    expect(text).not.toContain('Backspace');
    expect(text).not.toContain('Connected');
    expect(text).not.toContain('세션 뒤로가기');
    expect(text).not.toContain('세션 메뉴 열기');
    expect(mockCapturedXtermProps).not.toBeNull();
    expect(mockCapturedXtermProps?.webViewOptions).toMatchObject({
      hideKeyboardAccessoryView: true,
    });
    expect(
      tree!.root.findByProps({
        accessibilityLabel: '키보드 열기',
      }),
    ).toBeDefined();

    await act(async () => {
      tree!.unmount();
    });
  });

  // 탭은 연 순서로 늘어서고 그 뒤로 움직이지 않아야 한다. 종류별로 이어 붙이면 SFTP 뒤에 연
  // 터미널이 SFTP 앞으로 끼어들고, SFTP 를 활동 순으로 재정렬하면 목록을 새로 읽을 때마다
  // 탭이 튄다 — 두 경우 모두 여기서 막는다.
  // 배너는 터미널에 찍는다 — OpenSSH 가 하는 것과 같고, 데스크톱도 그렇게 한다. 패널에 글로
  // 두면 링크를 누를 수 없다(URL 을 찾는 일은 xterm 의 web-links 애드온이 한다).
  //
  // 화면이 배너를 직접 쓰지는 않는다. 스토어의 onBanner 가 세션 스냅샷에 합쳐 두고
  // (lib/terminal-banner) 화면은 그 스냅샷을 그린다 — 그래야 활성 탭이 아닌 세션의
  // 배너도 살아남고, 스냅샷 복원이 화면을 지울 때 같이 지워지지 않는다.
  it('writes the server banner into the terminal', async () => {
    const BANNER_URL = 'https://login.example.com/a/abc';
    act(() => {
      useMobileAppStore.setState({
        sessions: [
          {
            ...session,
            lastViewportSnapshot: `To authenticate, visit: ${BANNER_URL}\r\n`,
          },
          secondSession,
        ],
        connectionViews: {
          'session-1': {
            hostId: 'host-1',
            hasTailnet: false,
            banner: `To authenticate, visit: ${BANNER_URL}`,
          },
        },
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const written = (mockTerminalHandle?.write.mock.calls ?? [])
      .map(call => Buffer.from(call[0] as Uint8Array).toString('utf8'))
      .join('');
    expect(written).toContain(BANNER_URL);
    // 패널이 같은 글을 또 보여주면 화면에 두 번 뜬다.
    expect(collectText(tree!.toJSON())).not.toContain('login.example.com');

    await act(async () => {
      tree!.unmount();
    });
  });

  // 탭을 옮겼다 돌아오면 스냅샷을 다시 그린다. 그때 화면을 먼저 지우므로 배너가 두 번
  // 쌓이지 않는다 — 덧쓰기가 되면 같은 안내가 화면에 겹쳐 보인다.
  it('redraws the banner from the snapshot without stacking it', async () => {
    const BANNER_URL = 'https://login.example.com/a/abc';
    act(() => {
      useMobileAppStore.setState({
        sessions: [
          {
            ...session,
            lastViewportSnapshot: `approve at ${BANNER_URL}\r\n`,
          },
          secondSession,
        ],
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    await act(async () => {
      useMobileAppStore.setState({
        activeConnectionTab: { kind: 'terminal', id: 'session-2' },
      });
    });
    await act(async () => {
      useMobileAppStore.setState({
        activeConnectionTab: { kind: 'terminal', id: 'session-1' },
      });
    });

    const writes = (mockTerminalHandle?.write.mock.calls ?? []).map(call =>
      Buffer.from(call[0] as Uint8Array).toString('utf8'),
    );
    // 배너를 담은 쓰기마다 그 직전에 화면 초기화가 있어야 한다.
    for (const [index, text] of writes.entries()) {
      if (!text.includes('login.example.com')) {
        continue;
      }
      const preceding = writes.slice(0, index).join('');
      expect(preceding).toMatch(/\x1b\[2J|\x1bc/);
    }
    expect(writes.join('')).toContain(BANNER_URL);

    await act(async () => {
      tree!.unmount();
    });
  });

  // 애드온이 링크를 찾아 올려주면 앱이 어디서 열지 정한다. 페이지가 직접 열면 WebView 가 그
  // 주소로 이동해 터미널이 사라진다 — 세션도 함께 죽는다.
  it('opens a tapped terminal link in the in-app browser', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const onLinkActivated = mockCapturedXtermProps?.onLinkActivated as
      | ((uri: string) => void)
      | undefined;
    expect(onLinkActivated).toBeInstanceOf(Function);

    await act(async () => {
      onLinkActivated?.('https://ubuntu.com/pro');
    });

    expect(mockOpenInAppBrowser).toHaveBeenCalledWith('https://ubuntu.com/pro');

    await act(async () => {
      tree!.unmount();
    });
  });

  it('orders tabs by the time they were opened, mixing terminal and SFTP', async () => {
    const openedAt = (offsetMs: number) =>
      new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + offsetMs).toISOString();
    act(() => {
      useMobileAppStore.setState({
        sessions: [
          {
            ...session,
            id: 'session-1',
            title: 'First',
            openedAt: openedAt(0),
          },
          // 나중에 연 터미널 — SFTP 보다 뒤에 와야 한다.
          {
            ...secondSession,
            id: 'session-2',
            title: 'Third',
            openedAt: openedAt(2000),
          },
        ],
        sftpSessions: [
          {
            id: 'sftp-1',
            hostId: 'host-1',
            sourceSessionId: 'session-1',
            title: 'Second SFTP',
            status: 'connected',
            currentPath: '.',
            listing: null,
            connectionStatusMessage: null,
            errorMessage: null,
            openedAt: openedAt(1000),
            // 활동이 가장 최근이다 — 활동 순으로 정렬하면 이 탭이 앞으로 튄다.
            lastEventAt: openedAt(9000),
            lastConnectedAt: null,
            lastDisconnectedAt: null,
          },
          {
            id: 'sftp-2',
            hostId: 'host-2',
            sourceSessionId: 'session-2',
            title: 'Fourth SFTP',
            status: 'connected',
            currentPath: '.',
            listing: null,
            connectionStatusMessage: null,
            errorMessage: null,
            openedAt: openedAt(3000),
            lastEventAt: openedAt(1000),
            lastConnectedAt: null,
            lastDisconnectedAt: null,
          },
        ],
        activeSessionTabId: 'session-1',
        activeConnectionTab: { kind: 'terminal', id: 'session-1' },
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const text = collectText(tree!.toJSON());
    expect(text.indexOf('First')).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('First')).toBeLessThan(text.indexOf('Second SFTP'));
    expect(text.indexOf('Second SFTP')).toBeLessThan(text.indexOf('Third'));
    expect(text.indexOf('Third')).toBeLessThan(text.indexOf('Fourth SFTP'));

    await act(async () => {
      tree!.unmount();
    });
  });

  it('uses iOS edge-swipe to return to the previous tab without closing sessions', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const { disconnectSession, disconnectSftpSession } =
      useMobileAppStore.getState();
    await act(async () => {
      tree!.root
        .findByProps({ testID: 'ios-edge-swipe-back' })
        .props.onTouchEnd();
    });

    expect(mockNavigationCanGoBack).toHaveBeenCalled();
    expect(mockNavigationGoBack).toHaveBeenCalledTimes(1);
    expect(mockNavigationNavigate).not.toHaveBeenCalled();
    expect(disconnectSession).not.toHaveBeenCalled();
    expect(disconnectSftpSession).not.toHaveBeenCalled();

    await act(async () => {
      jest.runOnlyPendingTimers();
      tree!.unmount();
    });
  });

  it('falls back to Home when iOS edge-swipe has no tab history', async () => {
    mockNavigationCanGoBack.mockReturnValue(false);
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    await act(async () => {
      tree!.root
        .findByProps({ testID: 'ios-edge-swipe-back' })
        .props.onTouchEnd();
    });

    expect(mockNavigationGoBack).not.toHaveBeenCalled();
    expect(mockNavigationNavigate).toHaveBeenCalledWith('Home');

    await act(async () => {
      jest.runOnlyPendingTimers();
      tree!.unmount();
    });
  });

  it('expands and collapses the secondary keyboard shortcut row', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const expandButton = tree!.root.findByProps({
      accessibilityLabel: '추가 제어키 표시',
    });

    await act(async () => {
      expandButton.props.onPress();
    });

    expect(collectText(tree!.toJSON())).toContain('Backspace');
    expect(collectText(tree!.toJSON())).toContain(':');
    expect(collectText(tree!.toJSON())).toContain('!');
    expect(collectText(tree!.toJSON())).toContain('Ctrl+Z');

    const collapseButton = tree!.root.findByProps({
      accessibilityLabel: '추가 제어키 숨기기',
    });

    await act(async () => {
      collapseButton.props.onPress();
    });

    expect(collectText(tree!.toJSON())).not.toContain('Backspace');

    await act(async () => {
      tree!.unmount();
    });
  });

  it('makes the selected tab visually distinct without reusing the session status color', async () => {
    const palette = getPalette('dark', 'dark');
    let tree: renderer.ReactTestRenderer;

    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const activeTab = tree!.root.findByProps({
      accessibilityLabel: 'Synology Connected 세션 탭',
    });
    const inactiveTab = tree!.root.findByProps({
      accessibilityLabel: 'Docker-ubuntu Connecting 세션 탭',
    });

    const activeTabStyle = StyleSheet.flatten(activeTab.props.style);
    const inactiveTabStyle = StyleSheet.flatten(inactiveTab.props.style);

    expect(activeTab.props.accessibilityState).toEqual({ selected: true });
    expect(inactiveTab.props.accessibilityState).toEqual({ selected: false });
    expect(activeTabStyle.backgroundColor).toBe(palette.accentSoft);
    expect(activeTabStyle.borderColor).toBe(palette.accent);
    expect(activeTabStyle.borderWidth).toBe(2);
    expect(inactiveTabStyle.backgroundColor).toBe(palette.surfaceAlt);
    expect(inactiveTabStyle.borderColor).toBe(palette.sessionToolbarBorder);
    expect(inactiveTabStyle.borderWidth).toBe(1);

    const activeTabTitle = activeTab.findByType(Text);
    const activeTitleStyle = StyleSheet.flatten(activeTabTitle.props.style);
    expect(activeTitleStyle.color).toBe(palette.text);
    expect(activeTitleStyle.fontWeight).toBe('800');

    await act(async () => {
      tree!.unmount();
    });
  });

  // OS 가 백그라운드 프로세스를 회수하면 세션이 closed 로 정규화되고 탭에서 사라진다.
  // 사용자가 다시 붙을 수 있도록 빈 상태에 재연결 목록을 남겨야 한다.
  it('offers reconnect for sessions closed by a cold start', async () => {
    const resumeSession = jest.fn(async () => 'session-1');
    act(() => {
      useMobileAppStore.setState({
        sessions: [
          { ...session, status: 'closed', isRestorable: true },
          { ...secondSession, status: 'closed', isRestorable: false },
        ],
        resumeSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const reconnect = tree!.root.findByProps({
      accessibilityLabel: 'Synology 세션 재연결',
    });

    // 복원 불가 세션은 노출하지 않는다.
    expect(() =>
      tree!.root.findByProps({
        accessibilityLabel: 'Docker-ubuntu 세션 재연결',
      }),
    ).toThrow();

    await act(async () => {
      reconnect.props.onPress();
    });

    expect(resumeSession).toHaveBeenCalledWith('session-1');

    await act(async () => {
      tree!.unmount();
    });
  });

  // 재연결 목록은 볼트가 섞인 목록이다 — 팀 호스트에는 홈의 검색·즐겨찾기처럼 어느 팀인지 단다.
  it('marks a team host in the recent list with its team', async () => {
    const acme: TeamVaultLists = {
      id: 'team-acme',
      name: 'Acme Infra',
      hosts: [{ ...hosts[1], id: 'team-web', label: 'prod-web-1' }],
    };
    act(() => {
      setAppState({
        sessions: [
          { ...session, status: 'closed', isRestorable: true },
          {
            ...secondSession,
            id: 'session-team',
            sessionId: 'session-team',
            hostId: 'team-web',
            title: 'prod-web-1',
            status: 'closed',
            isRestorable: true,
          },
        ],
        teams: [acme],
      });
    });
    const textIn = (node: renderer.ReactTestInstance) =>
      node
        .findAllByType(Text)
        .map(text => ([] as unknown[]).concat(text.props.children).join(''));

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    try {
      expect(
        textIn(
          tree!.root.findByProps({
            accessibilityLabel: 'prod-web-1 세션 재연결',
          }),
        ),
      ).toContain('Acme Infra');
      expect(
        textIn(
          tree!.root.findByProps({
            accessibilityLabel: 'Synology 세션 재연결',
          }),
        ),
      ).not.toContain('Acme Infra');
    } finally {
      await act(async () => {
        tree!.unmount();
      });
    }
  });

  // 써 보는 점검: 팀에서 빠진 뒤 닫힌 세션에 '재연결'이 남아, 누르면 '호스트 정보를 찾을 수 없습니다'만 떴다. 그 호스트가
  // 이 기기에 없으면 오류 배너에도, 다시 붙을 목록에도 재연결을 내지 않는다.
  it('offers no reconnect for a session whose host is gone from this device', async () => {
    const gone = {
      ...session,
      id: 'session-gone',
      sessionId: 'session-gone',
      hostId: 'team-gone',
      title: 't-nouser',
    };
    act(() => {
      useMobileAppStore.setState({
        sessions: [{ ...gone, status: 'error', errorMessage: '팀에서 빠져 이 연결을 닫았습니다.' }],
      });
    });
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    try {
      expect(
        tree!.root.findAllByProps({ accessibilityLabel: 't-nouser 세션 재연결' }),
      ).toHaveLength(0);
    } finally {
      await act(async () => {
        tree!.unmount();
      });
    }

    // 닫힌 세션만 남았을 때의 다시 붙을 목록에서도 뺀다(있는 호스트의 것은 그대로).
    act(() => {
      useMobileAppStore.setState({
        sessions: [
          { ...gone, status: 'closed', isRestorable: true },
          { ...session, status: 'closed', isRestorable: true },
        ],
      });
    });
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    try {
      expect(
        tree!.root.findAllByProps({ accessibilityLabel: 't-nouser 세션 재연결' }),
      ).toHaveLength(0);
      expect(
        tree!.root.findAllByProps({ accessibilityLabel: 'Synology 세션 재연결' }).length,
      ).toBeGreaterThan(0);
    } finally {
      await act(async () => {
        tree!.unmount();
      });
    }
  });

  it('offers no reconnect for a remote desktop whose host is gone, and keeps it for one that is here', async () => {
    const rdSession: MobileRemoteDesktopSessionRecord = {
      id: 'rd-gone',
      hostId: 'team-gone',
      protocol: 'vnc',
      title: 't-vnc',
      status: 'error',
      inputMode: 'trackpad',
      scaleMode: 'fit',
      errorMessage: '팀에서 빠져 이 연결을 닫았습니다.',
      openedAt: '2024-01-01T00:00:02.000Z',
      lastEventAt: '2024-01-01T00:00:02.000Z',
      lastConnectedAt: null,
      lastDisconnectedAt: null,
    };
    act(() => {
      useMobileAppStore.setState({
        remoteDesktopSessions: [rdSession, { ...rdSession, id: 'rd-here', hostId: 'host-1', title: 'My VNC' }],
        activeConnectionTab: { kind: 'vnc', id: 'rd-gone' },
      });
    });
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    const surface = () =>
      tree!.root.find(
        node =>
          typeof node.props.sessionId === 'string' &&
          node.props.onDisconnect !== undefined &&
          node.props.protocol === 'vnc',
      );
    try {
      expect(surface().props.onReconnect).toBeUndefined();
      act(() => {
        useMobileAppStore.setState({ activeConnectionTab: { kind: 'vnc', id: 'rd-here' } });
      });
      expect(surface().props.onReconnect).toEqual(expect.any(Function));
    } finally {
      await act(async () => {
        tree!.unmount();
        useMobileAppStore.setState({ remoteDesktopSessions: [] });
      });
    }
  });

  // 써 보는 점검 뒤: 팀에서 빠져 닫힌 세션의 메뉴 'Duplicate' 는 눌러도 아무 일이 없었다(복제할 호스트가 없어 조용히
  // 끝남). 그 호스트가 이 기기에 없으면 메뉴에서 빼고(닫기는 그대로), 있으면 예전처럼 둔다.
  it('offers no Duplicate in the menu of a session whose host is gone, and keeps it for one that is here', async () => {
    act(() => {
      useMobileAppStore.setState({
        sessions: [
          {
            ...session,
            id: 'session-gone',
            sessionId: 'session-gone',
            hostId: 'team-gone',
            title: 't-slow',
            status: 'error',
            errorMessage: '팀에서 빠져 이 연결을 닫았습니다.',
          },
          session,
        ],
        activeSessionTabId: 'session-gone',
        activeConnectionTab: { kind: 'terminal', id: 'session-gone' },
      });
    });
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    const openMenu = async (title: string) => {
      await act(async () => {
        tree!.root
          .findByProps({ accessibilityLabel: `${title} 세션 메뉴` })
          .props.onPress({ stopPropagation: () => undefined });
      });
    };
    try {
      await openMenu('t-slow');
      expect(tree!.root.findAllByProps({ accessibilityLabel: 't-slow 세션 복제' })).toHaveLength(0);
      expect(
        tree!.root.findAllByProps({ accessibilityLabel: 't-slow 세션 닫기' }).length,
      ).toBeGreaterThan(0);

      await openMenu('Synology');
      expect(
        tree!.root.findAllByProps({ accessibilityLabel: 'Synology 세션 복제' }).length,
      ).toBeGreaterThan(0);
    } finally {
      await act(async () => {
        tree!.unmount();
      });
    }
  });

  // 개인 호스트만 보고 '없다'고 하면 팀 호스트의 재연결까지 사라진다 — 팀 호스트가 이 기기에 그대로면 낸다.
  it('keeps reconnect for a team host that is still on this device', async () => {
    const acme: TeamVaultLists = {
      id: 'team-acme',
      name: 'Acme Infra',
      hosts: [{ ...hosts[1], id: 'team-web', label: 'prod-web-1' }],
    };
    act(() => {
      setAppState({
        teams: [acme],
        sessions: [
          {
            ...session,
            id: 'session-team',
            sessionId: 'session-team',
            hostId: 'team-web',
            title: 'prod-web-1',
            status: 'error',
            errorMessage: '연결이 끊겼습니다.',
          },
        ],
        activeSessionTabId: 'session-team',
        activeConnectionTab: { kind: 'terminal', id: 'session-team' },
      });
    });
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    try {
      expect(
        tree!.root.findAllByProps({ accessibilityLabel: 'prod-web-1 세션 재연결' }).length,
      ).toBeGreaterThan(0);
    } finally {
      await act(async () => {
        tree!.unmount();
      });
    }

    act(() => {
      useMobileAppStore.setState({
        sessions: [],
        remoteDesktopSessions: [
          {
            id: 'rd-team',
            hostId: 'team-web',
            protocol: 'vnc',
            title: 't-vnc',
            status: 'error',
            inputMode: 'trackpad',
            scaleMode: 'fit',
            errorMessage: '연결이 끊겼습니다.',
            openedAt: '2024-01-01T00:00:02.000Z',
            lastEventAt: '2024-01-01T00:00:02.000Z',
            lastConnectedAt: null,
            lastDisconnectedAt: null,
          },
        ],
        activeConnectionTab: { kind: 'vnc', id: 'rd-team' },
      });
    });
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    try {
      const surface = tree!.root.find(
        node =>
          typeof node.props.sessionId === 'string' &&
          node.props.onDisconnect !== undefined &&
          node.props.protocol === 'vnc',
      );
      expect(surface.props.onReconnect).toEqual(expect.any(Function));
    } finally {
      await act(async () => {
        tree!.unmount();
        useMobileAppStore.setState({ remoteDesktopSessions: [] });
      });
    }
  });

  // 자동 완성 스니펫은 지금 보이는 세션 호스트의 볼트 것이 먼저다(작업 8-4) — 화면이 그 호스트로 고르는지.
  it('asks the catalog for snippets of the shown session host', async () => {
    const spy = jest.spyOn(vaultLookup, 'snippetsForSession');
    act(() => {
      useMobileAppStore.setState({ sessions: [session] });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    try {
      expect(spy).toHaveBeenCalledWith('host-1');
    } finally {
      spy.mockRestore();
      await act(async () => {
        tree!.unmount();
      });
    }
  });

  it('renders the native terminal input overlay on iOS', async () => {
    // iOS도 네이티브 입력 오버레이를 쓴다 — WebView(xterm) 직접 입력은 한글 IME 조합이
    // 깨져 자모가 분리되기 때문(SessionScreen.useTerminalInputOverlay 참고).
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const nativeInputs = tree!.root.findAll(
      node => (node.type as unknown) === 'TerminalInputView',
    );
    expect(nativeInputs).toHaveLength(1);

    await act(async () => {
      tree!.unmount();
    });
  });

  it('routes iOS terminal input directly from the xterm webview', async () => {
    const writeToSession = jest.fn(async () => undefined);
    act(() => {
      useMobileAppStore.setState({
        writeToSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    await act(async () => {
      (
        mockCapturedXtermProps?.onData as ((data: string) => void) | undefined
      )?.('ls');
    });

    expect(writeToSession).toHaveBeenLastCalledWith('session-1', 'ls');
    expect(mockNativeTerminalInputHandle!.focus).not.toHaveBeenCalled();
    expect(mockNativeTerminalInputHandle!.blur).not.toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  // 출력이 흐르는 동안 세션 레코드는 750ms 마다 새 객체로 바뀐다(스냅샷 플러시). 그때마다
  // fit() 을 다시 부르면 안드로이드에서는 이미 떠 있는 IME 를 다시 띄우게 되어 화면이 깜빡였다
  // — 실기기에서 "3~4글자마다 한 번" 으로 보였다. 세션 id 가 그대로면 다시 맞출 이유가 없다.
  it('does not refit the terminal when only the session snapshot changes', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    // 마운트 때 한 번 맞추는 것은 정상이다 — 여기서부터 세 본다.
    expect(mockTerminalHandle!.fit).toHaveBeenCalled();
    mockTerminalHandle!.fit.mockClear();

    // 같은 세션의 스냅샷·활동 시각만 바뀐 경우(= 타이핑 중 플러시).
    await act(async () => {
      useMobileAppStore.setState(state => ({
        sessions: state.sessions.map(item =>
          item.id === 'session-1'
            ? {
                ...item,
                lastViewportSnapshot: `${item.lastViewportSnapshot}x`,
                lastEventAt: new Date(Date.now() + 1_000).toISOString(),
              }
            : item,
        ),
      }));
      jest.runOnlyPendingTimers();
    });
    // 이펙트는 act 가 끝날 때 흘러 rAF 를 예약한다. 그 rAF 까지 돌려야 fit 이 불렸는지 볼 수 있다.
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    expect(mockTerminalHandle!.fit).not.toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  /**
   * 살아 있는 세션을 보고 있는 동안에는 화면이 꺼지지 않아야 한다.
   *
   * 명령이 끝나기를 기다리며 터미널을 보는 것이 이 화면의 주 용도인데 그때 화면이 꺼지면
   * 진행을 놓친다. 반대로 끊긴 탭에서는 잡지 않는다 — 볼 것이 늘지 않고 배터리만 쓴다.
   */
  it('keeps the screen awake while a live session is visible', async () => {
    mockSetKeepAwake.mockClear();

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    expect(mockSetKeepAwake).toHaveBeenLastCalledWith(true);

    // 세션이 모두 끊기면 놓아 준다.
    mockSetKeepAwake.mockClear();
    await act(async () => {
      useMobileAppStore.setState(state => ({
        sessions: state.sessions.map(item => ({
          ...item,
          status: 'closed' as const,
        })),
      }));
    });

    expect(mockSetKeepAwake).toHaveBeenLastCalledWith(false);

    await act(async () => {
      tree!.unmount();
    });
  });

  // 기기의 자동 꺼짐 설정을 앱이 덮는 동작이라 끌 수 있어야 한다. 끈 사용자에게는 살아 있는
  // 세션을 보고 있어도 잡지 않는다.
  it('does not keep the screen awake when the setting is off', async () => {
    act(() => {
      useMobileAppStore.setState(state => ({
        settings: { ...state.settings, keepScreenAwake: false },
      }));
    });
    mockSetKeepAwake.mockClear();

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    expect(mockSetKeepAwake).toHaveBeenLastCalledWith(false);

    await act(async () => {
      tree!.unmount();
    });
  });

  // 안 보이는 WebView 는 그리기를 멈춘다. 다른 화면에 있는 동안에도 기다리면 서버에서 돌던 명령까지 멈춘다.
  it('does not hold the output back while another screen is open, and redraws on return only if some was skipped', async () => {
    type Handlers = Parameters<
      ReturnType<typeof useMobileAppStore.getState>['subscribeToSessionTerminal']
    >[1];
    const subscribed: Handlers[] = [];
    act(() => {
      useMobileAppStore.setState({
        subscribeToSessionTerminal: jest.fn((_id, handlers) => {
          subscribed.push(handlers);
          return () => undefined;
        }),
      });
    });
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    const show = (focused: boolean) =>
      act(async () => {
        mockScreenFocused = focused;
        tree!.update(<SessionScreen />);
      });
    // 화면은 끝내 그리지 않는다(write 의 콜백을 부르지 않는 가짜).
    const push = async (bytes: number) => {
      let done = false;
      void Promise.resolve(
        subscribed[subscribed.length - 1].onData(new Uint8Array(bytes)),
      ).then(() => {
        done = true;
      });
      await act(async () => undefined);
      return () => done;
    };
    const subscriptions = subscribed.length;

    const seen = await push(10);
    expect(seen()).toBe(false);
    await show(false);
    expect(seen()).toBe(true);
    expect((await push(10))()).toBe(true);
    await show(true);
    expect(subscribed).toHaveLength(subscriptions);

    await show(false);
    for (let index = 0; index < 8; index += 1) {
      expect((await push(64 * 1024))()).toBe(true);
    }
    await show(true);
    expect(subscribed).toHaveLength(subscriptions + 1);

    await act(async () => {
      tree!.unmount();
    });
  });

  /**
   * 트립와이어 — 출력이 흐를 때 세션 레코드가 갱신되는 것만으로 **터미널에 아무 일도
   * 일어나지 않아야 한다.**
   *
   * 이 규칙이 깨진 것을 지금까지 세 번 고쳤다: 터미널 옵션 신원(73e57335), 주기적 fit
   * (26a6e460), 화면 클리어(이슈 #1). 매번 "그 이펙트의 의존성을 좁힌다" 로 대응했으므로,
   * 새 이펙트가 같은 실수를 하면 또 재발한다. 개별 증상이 아니라 **경로 전체**를 여기서 막는다.
   */
  it('touches nothing in the terminal when only session activity changes', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    function focusToken() {
      const input = tree!.root.findAll(
        node => (node.type as unknown) === 'TerminalInputView',
      )[0];
      return input?.props.focusToken as number | undefined;
    }

    // 마운트 때 하는 일(클리어·리플레이·fit·포커스)은 정상이다 — 여기서부터 센다.
    const tokenBefore = focusToken();
    mockTerminalHandle!.write.mockClear();
    mockTerminalHandle!.writeMany.mockClear();
    mockTerminalHandle!.fit.mockClear();
    mockNativeTerminalInputHandle!.focus.mockClear();

    // 출력이 흐르는 동안 스토어가 하는 일: 스냅샷과 활동 시각만 바뀐다.
    await act(async () => {
      useMobileAppStore.setState(state => ({
        sessions: state.sessions.map(item =>
          item.id === 'session-1'
            ? {
                ...item,
                lastViewportSnapshot: `${item.lastViewportSnapshot}x`,
                lastEventAt: new Date(Date.now() + 1_000).toISOString(),
              }
            : item,
        ),
      }));
      jest.runOnlyPendingTimers();
    });
    // 이펙트는 rAF 안에서 일하는 것도 있다. 그것까지 흘려보낸 뒤에 센다.
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    expect(mockTerminalHandle!.write).not.toHaveBeenCalled();
    expect(mockTerminalHandle!.writeMany).not.toHaveBeenCalled();
    expect(mockTerminalHandle!.fit).not.toHaveBeenCalled();
    expect(mockNativeTerminalInputHandle!.focus).not.toHaveBeenCalled();
    expect(focusToken()).toBe(tokenBefore);

    await act(async () => {
      tree!.unmount();
    });
  });

  /**
   * 이슈 #1 의 본체 — 출력이 흐르는 동안 화면 전체가 주기적으로 번쩍였다.
   *
   * 터미널 출력 구독 이펙트가 세션 레코드를 의존성에 두고 있었다. 그 이펙트는 다시 돌 때마다
   * 구독을 끊고 **화면을 지운다**(ESC[3J ESC[2J ESC[H — 스크롤백까지). 레코드는 스냅샷
   * 플러시마다 새 객체가 되므로, 750ms 마다 "지우고 리플레이로 되그리기"가 반복됐다. 키보드와
   * 무관하고(그래서 키보드를 내려도 보였다), 에뮬레이터에서는 한 프레임에 끝나 안 보였다.
   */
  it('does not clear the terminal when only the session snapshot changes', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    // 마운트 때 한 번 지우고 리플레이하는 것은 정상이다 — 여기서부터 센다.
    mockTerminalHandle!.write.mockClear();

    await act(async () => {
      useMobileAppStore.setState(state => ({
        sessions: state.sessions.map(item =>
          item.id === 'session-1'
            ? {
                ...item,
                lastViewportSnapshot: `${item.lastViewportSnapshot}x`,
                lastEventAt: new Date(Date.now() + 1_000).toISOString(),
              }
            : item,
        ),
      }));
      jest.runOnlyPendingTimers();
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    // 화면 클리어 시퀀스가 다시 나가면 그것이 번쩍임이다.
    const reset = Buffer.from('\u001b[3J\u001b[2J\u001b[H', 'utf8').toString();
    const wroteReset = mockTerminalHandle!.write.mock.calls.some(call => {
      const payload = call[0] as Uint8Array | undefined;
      return payload ? Buffer.from(payload).toString() === reset : false;
    });
    expect(wroteReset).toBe(false);

    await act(async () => {
      tree!.unmount();
    });
  });

  /**
   * 이슈 #1 — 태블릿에서 화면 전체가 0.6~1.3초 간격으로 한 프레임 번쩍였다.
   *
   * 그 주기는 스냅샷 플러시(750ms)다. 세션 레코드를 의존성에 둔 이펙트가 그때마다 포커스를
   * 다시 요청했고, 포커스 토큰이 올라가면 네이티브 입력 뷰가 showSoftInput 을 다시 부른다 —
   * 이미 떠 있는 IME 가 다시 뜨며 창 전체가 재배치되는 것이 그 번쩍임이었다. claude-code·htop
   * 처럼 출력이 끊이지 않는 화면에서 계속 보였고, 하드웨어 키보드를 쓰는 에뮬레이터에서는
   * 보이지 않았다.
   */
  it('does not re-request input focus when only the session snapshot changes', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    function focusToken() {
      const input = tree!.root.findAll(
        node => (node.type as unknown) === 'TerminalInputView',
      )[0];
      return input?.props.focusToken as number | undefined;
    }

    // 마운트 때 한 번 잡는 것은 정상이다 — 여기서부터 센다.
    const tokenBefore = focusToken();
    mockNativeTerminalInputHandle!.focus.mockClear();

    // 출력이 흐를 때 벌어지는 일: 스냅샷과 활동 시각만 바뀐 새 레코드.
    await act(async () => {
      useMobileAppStore.setState(state => ({
        sessions: state.sessions.map(item =>
          item.id === 'session-1'
            ? {
                ...item,
                lastViewportSnapshot: `${item.lastViewportSnapshot}x`,
                lastEventAt: new Date(Date.now() + 1_000).toISOString(),
              }
            : item,
        ),
      }));
      jest.runOnlyPendingTimers();
    });
    // 이펙트는 rAF 안에서 포커스를 잡는다. 그 rAF 까지 돌려야 안 잡혔음을 볼 수 있다.
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    expect(focusToken()).toBe(tokenBefore);
    expect(mockNativeTerminalInputHandle!.focus).not.toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  // xterm 은 포커스가 없으면 커서를 1px 짜리 윤곽선으로 그린다(기본값 outline). 그런데 이
  // 화면의 xterm 은 거의 항상 포커스가 없다 — 안드로이드는 소프트 키보드가 뜨는 순간 네이티브
  // 입력 뷰가 포커스를 가져가고 돌려주지 않는다. 실기기에서 커서를 찾을 수 없던 이유다.
  it('draws the cursor even while the terminal has no focus', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    expect(mockCapturedXtermProps?.xtermOptions).toMatchObject({
      cursorInactiveStyle: 'block',
    });

    await act(async () => {
      tree!.unmount();
    });
  });

  // 패키지는 옵션 변경을 **얕은 비교**로 판단한다(dist 의 ee: 키 한 겹). theme 이 중첩 객체라
  // 인라인으로 넘기면 렌더마다 비교가 실패해 WebView 로 setOptions 가 다시 나가고, xterm 은
  // theme 을 다시 세울 때 값이 같아도 전체를 다시 그린다 — 실기기에서 주기적 깜빡임으로 보였다.
  it('keeps terminal option identities stable across re-renders', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });

    const before = {
      xtermOptions: mockCapturedXtermProps?.xtermOptions,
      webViewOptions: mockCapturedXtermProps?.webViewOptions,
    };
    expect(before.xtermOptions).toBeDefined();
    expect(before.webViewOptions).toBeDefined();

    // 출력이 흐르는 동안 벌어지는 일: 스냅샷 플러시가 세션 레코드를 패치해 이 화면이 리렌더된다.
    await act(async () => {
      useMobileAppStore.setState(state => ({
        sessions: state.sessions.map(item =>
          item.id === 'session-1'
            ? {
                ...item,
                lastViewportSnapshot: `${item.lastViewportSnapshot}y`,
                lastEventAt: new Date(Date.now() + 2_000).toISOString(),
              }
            : item,
        ),
      }));
      jest.runOnlyPendingTimers();
    });

    expect(mockCapturedXtermProps?.xtermOptions).toBe(before.xtermOptions);
    expect(mockCapturedXtermProps?.webViewOptions).toBe(before.webViewOptions);

    await act(async () => {
      tree!.unmount();
    });
  });

  it('toggles the iOS keyboard through the native terminal input overlay', async () => {
    const dismissKeyboard = jest
      .spyOn(Keyboard, 'dismiss')
      .mockImplementation(() => undefined);
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    mockTerminalHandle!.focus.mockClear();
    mockNativeTerminalInputHandle!.focus.mockClear();

    const openKeyboardButton = tree!.root.findByProps({
      accessibilityLabel: '키보드 열기',
    });

    await act(async () => {
      openKeyboardButton.props.onPress();
      jest.runOnlyPendingTimers();
    });

    expect(mockNativeTerminalInputHandle!.focus).toHaveBeenCalled();
    expect(mockTerminalHandle!.focus).not.toHaveBeenCalled();

    mockTerminalHandle!.blur.mockClear();
    mockNativeTerminalInputHandle!.blur.mockClear();

    await act(async () => {
      emitKeyboardEvent('keyboardDidShow', {
        endCoordinates: { height: 280 },
      });
    });

    const closeKeyboardButton = tree!.root.findByProps({
      accessibilityLabel: '키보드 닫기',
    });

    await act(async () => {
      closeKeyboardButton.props.onPress();
      jest.runOnlyPendingTimers();
    });

    expect(dismissKeyboard).toHaveBeenCalled();
    expect(mockNativeTerminalInputHandle!.blur).toHaveBeenCalled();
    expect(mockTerminalHandle!.blur).not.toHaveBeenCalled();

    // 닫은 뒤에 화면이 다시 그려지면서 입력창을 도로 잡으면, 키보드가 남은 채 단축키 줄만 그 뒤로 내려간다.
    mockNativeTerminalInputHandle!.focus.mockClear();
    await act(async () => {
      emitKeyboardEvent('keyboardDidHide');
      jest.runOnlyPendingTimers();
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });
    expect(mockNativeTerminalInputHandle!.focus).not.toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  // 아이폰의 웹 화면은 키보드를 갖지 못한다. 톡 누른 것을 앱이 받아 입력창을 열지 않으면, 닫은 키보드를 화면을 눌러 다시 열 수 없다.
  it('reopens the iOS keyboard from a tap on the terminal, and only from a tap', async () => {
    jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => undefined);
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
      jest.runOnlyPendingTimers();
    });
    const input = () =>
      tree!.root.find(node => (node.type as unknown) === 'TerminalInputView');
    const touch = async (payload: unknown) => {
      const logger = mockCapturedXtermProps?.logger as {
        log: (...args: unknown[]) => void;
      };
      await act(async () => {
        logger.log(`__dolgate_gesture__ ${JSON.stringify(payload)}`);
        tree!.root
          .findByProps({ testID: 'session-terminal-card' })
          .props.onTouchEnd?.();
        jest.runOnlyPendingTimers();
      });
    };

    await act(async () => {
      emitKeyboardEvent('keyboardDidShow', { endCoordinates: { height: 280 } });
    });
    await act(async () => {
      tree!.root
        .findByProps({ accessibilityLabel: '키보드 닫기' })
        .props.onPress();
      emitKeyboardEvent('keyboardDidHide');
      jest.runOnlyPendingTimers();
    });
    expect(input().props.focused).toBe(false);

    // 닫고 출력을 훑어보는 동안에는 열리지 않는다.
    await touch({ type: 'trace', text: 'scroll' });
    await touch({ type: 'arrow', direction: 'up', count: 1 });
    expect(input().props.focused).toBe(false);

    mockNativeTerminalInputHandle!.focus.mockClear();
    await touch({ type: 'tap' });
    expect(input().props.focused).toBe(true);
    expect(mockNativeTerminalInputHandle!.focus).toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  it('does not try to reopen the iOS keyboard after a system dismiss event', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
      jest.runOnlyPendingTimers();
    });

    mockTerminalHandle!.focus.mockClear();

    await act(async () => {
      emitKeyboardEvent('keyboardDidShow', {
        endCoordinates: { height: 280 },
      });
      emitKeyboardEvent('keyboardDidHide');
    });

    expect(mockTerminalHandle!.focus).not.toHaveBeenCalled();
    expect(mockNativeTerminalInputHandle!.focus).not.toHaveBeenCalled();

    const openKeyboardButton = tree!.root.findByProps({
      accessibilityLabel: '키보드 열기',
    });
    expect(openKeyboardButton).toBeDefined();

    await act(async () => {
      tree!.unmount();
    });
  });

  it('focuses the iOS terminal when switching tabs after a manual close', async () => {
    const setActiveSessionTab = jest.fn();
    act(() => {
      useMobileAppStore.setState({
        setActiveSessionTab,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    await act(async () => {
      emitKeyboardEvent('keyboardDidShow', {
        endCoordinates: { height: 280 },
      });
    });

    const closeKeyboardButton = tree!.root.findByProps({
      accessibilityLabel: '키보드 닫기',
    });

    await act(async () => {
      closeKeyboardButton.props.onPress();
      jest.runOnlyPendingTimers();
    });

    mockTerminalHandle!.focus.mockClear();
    mockNativeTerminalInputHandle!.focus.mockClear();

    const secondTab = tree!.root.findByProps({
      accessibilityLabel: 'Docker-ubuntu Connecting 세션 탭',
    });

    await act(async () => {
      secondTab.props.onPress();
      jest.runOnlyPendingTimers();
    });

    expect(setActiveSessionTab).toHaveBeenCalledWith('session-2');
    await act(async () => {
      useMobileAppStore.setState({
        activeSessionTabId: 'session-2',
        activeConnectionTab: { kind: 'terminal', id: 'session-2' },
      });
      jest.runOnlyPendingTimers();
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });
    expect(mockNativeTerminalInputHandle!.focus).toHaveBeenCalled();
    expect(mockTerminalHandle!.focus).not.toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  it('focuses the iOS terminal when retrying a failed session after a manual close', async () => {
    const resumeSession = jest.fn(async () => 'session-1');
    act(() => {
      useMobileAppStore.setState({
        sessions: [
          {
            ...session,
            status: 'error',
            errorMessage: '세션이 종료되었습니다.',
          },
          secondSession,
        ],
        resumeSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    await act(async () => {
      emitKeyboardEvent('keyboardDidShow', {
        endCoordinates: { height: 280 },
      });
    });

    const closeKeyboardButton = tree!.root.findByProps({
      accessibilityLabel: '키보드 닫기',
    });

    await act(async () => {
      closeKeyboardButton.props.onPress();
      jest.runOnlyPendingTimers();
    });

    mockTerminalHandle!.focus.mockClear();
    mockNativeTerminalInputHandle!.focus.mockClear();

    const reconnectButton = tree!.root.findByProps({
      accessibilityLabel: 'Synology 세션 재연결',
    });

    await act(async () => {
      await reconnectButton.props.onPress();
      jest.runOnlyPendingTimers();
    });

    expect(resumeSession).toHaveBeenCalledWith('session-1');
    await act(async () => {
      useMobileAppStore.setState({
        sessions: [{ ...session, status: 'connected' }, secondSession],
      });
      jest.runOnlyPendingTimers();
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });
    expect(mockNativeTerminalInputHandle!.focus).toHaveBeenCalled();
    expect(mockTerminalHandle!.focus).not.toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  it('puts the session tabs beside the clock where the clock leaves room', async () => {
    // 펼친 iPhone Duo — 시계가 오른쪽 위 한 칸만 차지한다.
    mockTopRow = { paddingTop: 27, row: { marginRight: 144, paddingBottom: 9 } };
    let tree: renderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = renderer.create(<SessionScreen />);
      });

      const isStyled = (key: string) => (node: renderer.ReactTestInstance) =>
        node.type === View &&
        StyleSheet.flatten(node.props.style)?.[key] !== undefined;
      expect(
        StyleSheet.flatten(tree!.root.findAll(isStyled('paddingTop'))[0].props.style)
          .paddingTop,
      ).toBe(27);
      expect(
        StyleSheet.flatten(tree!.root.findAll(isStyled('marginRight'))[0].props.style),
      ).toMatchObject({ marginRight: 144, paddingBottom: 9 });
    } finally {
      mockTopRow = null;
    }

    await act(async () => {
      tree!.unmount();
    });
  });

  it('keeps the terminal clear of a clock at the side while the key bar uses the full width', async () => {
    // 카메라·시계가 오른쪽에 서는 화면.
    mockScreenPadding.paddingRight = 84;
    let tree: renderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = renderer.create(<SessionScreen />);
      });

      let screen = tree!.root.findByProps({ testID: 'session-screen-body' }).parent;
      while (screen && StyleSheet.flatten(screen.props.style)?.paddingRight === undefined) {
        screen = screen.parent;
      }
      expect(StyleSheet.flatten(screen!.props.style)).toMatchObject({
        paddingLeft: 0,
        paddingRight: 84,
      });
      expect(
        StyleSheet.flatten(
          tree!.root.findByProps({ testID: 'session-toolbar-shell' }).props.style,
        ).right,
      ).toBe(-84);
    } finally {
      mockScreenPadding.paddingRight = 0;
    }

    await act(async () => {
      tree!.unmount();
    });
  });

  // 터미널은 준비되는 대로 포커스를 가져간다. 그때 묻는 창이 떠 있으면 버튼이 키보드에 덮이고, 치던 비밀번호가 터미널로 들어간다.
  it.each([
    [
      'host key',
      { pendingServerKeyPrompt: { hostId: 'host-2', hostLabel: 'New host', status: 'untrusted', info: {} as never } },
      { pendingServerKeyPrompt: null },
    ],
    ['password', { pendingCredentialPrompt: {} as never }, { pendingCredentialPrompt: null }],
    ['retry', { pendingCredentialRetry: {} as never }, { pendingCredentialRetry: null }],
    ['one-time code', { pendingInteractiveAuthPrompt: {} as never }, { pendingInteractiveAuthPrompt: null }],
    ['startup command', { pendingStartupCommandPrompt: {} as never }, { pendingStartupCommandPrompt: null }],
  ])('lets go of the iOS keyboard while the %s dialog is open', async (_name, open, closed) => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    await act(async () => {
      jest.runOnlyPendingTimers();
    });
    const isInputFocused = () =>
      tree!.root.find(node => (node.type as unknown) === 'TerminalInputView')
        .props.focused;
    expect(isInputFocused()).toBe(true);

    await act(async () => {
      useMobileAppStore.setState(open as never);
    });
    expect(isInputFocused()).toBe(false);

    // 창이 떠 있는 동안 들어온 포커스 요청도 키보드를 다시 올리지 않는다.
    mockNativeTerminalInputHandle!.focus.mockClear();
    await act(async () => {
      tree!.root
        .findByProps({ accessibilityLabel: '키보드 열기' })
        .props.onPress();
      jest.runOnlyPendingTimers();
    });
    expect(mockNativeTerminalInputHandle!.focus).not.toHaveBeenCalled();

    await act(async () => {
      useMobileAppStore.setState(closed as never);
    });
    expect(isInputFocused()).toBe(true);

    await act(async () => {
      tree!.unmount();
    });
  });

  it.each([
    ['with no height', 0],
    ['below the screen', 226],
  ])('does not take an iOS notice of a keyboard %s for an open keyboard', async (_name, height) => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    // 펼친 iPhone Duo 를 돌리면 키보드 없이 이 알림만 온다.
    const endCoordinates = { height, screenY: Dimensions.get('window').height };
    await act(async () => {
      emitKeyboardEvent('keyboardWillShow', { endCoordinates });
      emitKeyboardEvent('keyboardDidShow', { endCoordinates });
    });

    expect(
      tree!.root.findAllByProps({ accessibilityLabel: '키보드 닫기' }),
    ).toHaveLength(0);
    expect(
      tree!.root.findAllByProps({ accessibilityLabel: '키보드 열기' }).length,
    ).toBeGreaterThan(0);
    // 키보드 자리를 비워 두지도 않는다.
    expect(
      StyleSheet.flatten(
        tree!.root.findByProps({ testID: 'session-screen-body' }).props.style,
      ).paddingBottom,
    ).toBe(56);

    await act(async () => {
      tree!.unmount();
    });
  });

  it.each([
    ['turned', { width: 669, height: 951 }, 311],
    ['unfolded', { width: 466, height: 678 }, 265],
  ])('keeps the toolbar above the iOS keyboard when the phone is %s with it open', async (_name, size, keyboardHeight) => {
    const original = {
      window: Dimensions.get('window'),
      screen: Dimensions.get('screen'),
    };
    const setWindow = (next: { width: number; height: number }) => {
      const window = { ...original.window, ...next };
      Dimensions.set({ window, screen: window });
    };
    const showKeyboard = (height: number) =>
      emitKeyboardEvent('keyboardWillShow', {
        endCoordinates: {
          height,
          screenY: Dimensions.get('window').height - height,
        },
      });
    const readPaddingBottom = () =>
      StyleSheet.flatten(
        tree.root.findByProps({ testID: 'session-screen-body' }).props.style,
      ).paddingBottom;

    act(() => setWindow(size));
    let tree!: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    await act(async () => showKeyboard(keyboardHeight));
    expect(readPaddingBottom()).toBe(56 + keyboardHeight);

    // 펼친 iPhone Duo 의 가로 창. iOS 는 키보드를 닫았다가 새 높이로 다시 연다고 잇따라 알린다.
    await act(async () => {
      setWindow({ width: 951, height: 669 });
      emitKeyboardEvent('keyboardWillHide');
      showKeyboard(227);
    });
    expect(readPaddingBottom()).toBe(56 + 227);

    await act(async () => {
      tree.unmount();
    });
    act(() => Dimensions.set(original));
  });

  it('adds keyboard inset to the session body so the toolbar can ride above the keyboard', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const screenBody = tree!.root.findByProps({
      testID: 'session-screen-body',
    });

    let screenBodyStyle = StyleSheet.flatten(screenBody.props.style);
    expect(screenBodyStyle.paddingBottom).toBe(56);

    await act(async () => {
      emitKeyboardEvent('keyboardWillShow', {
        endCoordinates: { height: 280 },
      });
      emitKeyboardEvent('keyboardDidShow', {
        endCoordinates: { height: 280 },
      });
    });

    const screenBodyNode = tree!.root.findByProps({
      testID: 'session-screen-body',
    });
    await act(async () => {
      tree!.root
        .findByProps({ testID: 'session-toolbar-shell' })
        .props.onLayout({
          nativeEvent: {
            layout: {
              height: 72,
            },
          },
        });
    });
    expect(screenBodyNode.props.style).toEqual(
      expect.arrayContaining([expect.objectContaining({ paddingBottom: 352 })]),
    );
    screenBodyStyle = StyleSheet.flatten(screenBodyNode.props.style);
    expect(screenBodyStyle.paddingBottom).toBe(352);

    await act(async () => {
      emitKeyboardEvent('keyboardWillHide');
      emitKeyboardEvent('keyboardDidHide');
    });

    screenBodyStyle = StyleSheet.flatten(
      tree!.root.findByProps({ testID: 'session-screen-body' }).props.style,
    );
    expect(screenBodyStyle.paddingBottom).toBe(72);

    await act(async () => {
      tree!.unmount();
    });
  });

  it('fits the terminal to the measured terminal viewport', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const terminalCard = tree!.root.findByProps({
      testID: 'session-terminal-card',
    });

    await act(async () => {
      terminalCard.props.onLayout({
        nativeEvent: {
          layout: {
            width: 360,
            height: 240,
          },
        },
      });
    });

    expect(mockTerminalHandle!.fit).toHaveBeenCalledTimes(1);

    await act(async () => {
      terminalCard.props.onLayout({
        nativeEvent: {
          layout: {
            width: 360,
            height: 180,
          },
        },
      });
    });

    expect(mockTerminalHandle!.fit).toHaveBeenCalledTimes(2);

    await act(async () => {
      tree!.unmount();
    });
  });

  it('disconnects the tab from the tab overflow menu', async () => {
    const disconnectSession = jest.fn(async () => undefined);
    act(() => {
      useMobileAppStore.setState({
        disconnectSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const menuButton = tree!.root.findByProps({
      accessibilityLabel: 'Synology 세션 메뉴',
    });

    await act(async () => {
      await menuButton.props.onPress({ stopPropagation: jest.fn() });
    });

    const closeButton = tree!.root.findByProps({
      accessibilityLabel: 'Synology 세션 닫기',
    });

    await act(async () => {
      await closeButton.props.onPress();
    });

    expect(disconnectSession).toHaveBeenCalledWith('session-1');

    await act(async () => {
      tree!.unmount();
    });
  });

  it.each([
    ['at its usual place', null, 62],
    // iPhone Duo — 시계가 오른쪽 위 한 칸을 차지한다.
    ['below a clock at the top right', { width: 144, height: 82 }, 82],
  ])('opens the tab overflow menu %s', async (_place, area, top) => {
    mockStatusArea = area;
    let tree: renderer.ReactTestRenderer;
    try {
      await act(async () => {
        tree = renderer.create(<SessionScreen />);
      });
      await act(async () => {
        await tree!.root
          .findByProps({ accessibilityLabel: 'Synology 세션 메뉴' })
          .props.onPress({ stopPropagation: jest.fn() });
      });

      let overlay = tree!.root.findByProps({
        accessibilityLabel: 'Synology 세션 닫기',
      }).parent;
      while (
        overlay &&
        StyleSheet.flatten(overlay.props.style)?.paddingTop === undefined
      ) {
        overlay = overlay.parent;
      }
      expect(StyleSheet.flatten(overlay!.props.style).paddingTop).toBe(top);
    } finally {
      mockStatusArea = null;
    }

    await act(async () => {
      tree!.unmount();
    });
  });

  it('duplicates the terminal session from the tab overflow menu', async () => {
    const duplicateSession = jest.fn(async () => 'session-copy');
    act(() => {
      useMobileAppStore.setState({
        duplicateSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const menuButton = tree!.root.findByProps({
      accessibilityLabel: 'Synology 세션 메뉴',
    });

    await act(async () => {
      await menuButton.props.onPress({ stopPropagation: jest.fn() });
    });

    const duplicateButton = tree!.root.findByProps({
      accessibilityLabel: 'Synology 세션 복제',
    });

    await act(async () => {
      await duplicateButton.props.onPress();
    });

    expect(duplicateSession).toHaveBeenCalledWith('session-1');

    await act(async () => {
      tree!.unmount();
    });
  });

  it('orders the terminal overflow menu as Duplicate, SFTP, Close', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const menuButton = tree!.root.findByProps({
      accessibilityLabel: 'Synology 세션 메뉴',
    });

    await act(async () => {
      await menuButton.props.onPress({ stopPropagation: jest.fn() });
    });

    const menuLabels = tree!.root
      .findAll(node => {
        if (node.type !== Text) {
          return false;
        }
        const child = node.props.children;
        return (
          typeof child === 'string' &&
          ['Duplicate', 'Connect via SFTP', 'Close'].includes(child)
        );
      })
      .map(node => {
        const child = String(node.props.children);
        return child === 'Duplicate'
          ? 'Synology 세션 복제'
          : child === 'Close'
            ? 'Synology 세션 닫기'
            : child;
      })
      .filter((label: unknown) =>
        [
          'Synology 세션 복제',
          'Connect via SFTP',
          'Synology 세션 닫기',
        ].includes(String(label)),
      );
    expect(menuLabels).toEqual([
      'Synology 세션 복제',
      'Connect via SFTP',
      'Synology 세션 닫기',
    ]);

    await act(async () => {
      tree!.unmount();
    });
  });

  it('opens SSH SFTP from the terminal tab menu', async () => {
    const openSftpForSession = jest.fn(async () => 'sftp-1');
    act(() => {
      useMobileAppStore.setState({
        openSftpForSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const menuButton = tree!.root.findByProps({
      accessibilityLabel: 'Synology 세션 메뉴',
    });

    await act(async () => {
      menuButton.props.onPress({ stopPropagation: jest.fn() });
    });

    const sftpItem = tree!.root.findByProps({
      accessibilityLabel: 'Connect via SFTP',
    });

    await act(async () => {
      await sftpItem.props.onPress();
    });

    expect(openSftpForSession).toHaveBeenCalledWith('session-1');

    await act(async () => {
      tree!.unmount();
    });
  });

  it('opens AWS SFTP from an AWS terminal tab menu', async () => {
    const awsHost: AwsEc2HostRecord = {
      id: 'host-aws',
      kind: 'aws-ec2',
      label: 'AWS EC2',
      awsProfileName: 'prod',
      awsRegion: 'ap-northeast-2',
      awsInstanceId: 'i-0123456789abcdef0',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const awsSession: MobileSessionRecord = {
      ...session,
      id: 'session-aws',
      sessionId: 'session-aws',
      hostId: awsHost.id,
      title: awsHost.label,
      connectionKind: 'aws-ssm',
    };
    const openSftpForSession = jest.fn(async () => 'sftp-aws');
    act(() => {
      setAppState({
        hosts: [awsHost],
        sessions: [awsSession],
        activeSessionTabId: awsSession.id,
        activeConnectionTab: { kind: 'terminal', id: awsSession.id },
        openSftpForSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const menuButton = tree!.root.findByProps({
      accessibilityLabel: 'AWS EC2 세션 메뉴',
    });

    await act(async () => {
      menuButton.props.onPress({ stopPropagation: jest.fn() });
    });

    const sftpItem = tree!.root.findByProps({
      accessibilityLabel: 'Connect via SFTP',
    });

    await act(async () => {
      await sftpItem.props.onPress();
    });

    expect(openSftpForSession).toHaveBeenCalledWith('session-aws');

    await act(async () => {
      tree!.unmount();
    });
  });

  it('renders an active SFTP tab beside terminal tabs', async () => {
    const sftpSession: MobileSftpSessionRecord = {
      id: 'sftp-1',
      hostId: 'host-1',
      sourceSessionId: 'session-1',
      title: 'Synology SFTP',
      status: 'connected',
      currentPath: '/home/doyoung',
      listing: {
        path: '/home/doyoung',
        entries: [
          {
            name: 'logs',
            path: '/home/doyoung/logs',
            isDirectory: true,
            size: 0,
            mtime: '',
            kind: 'folder',
          },
          {
            name: 'notes.txt',
            path: '/home/doyoung/notes.txt',
            isDirectory: false,
            size: 120,
            mtime: '',
            kind: 'file',
          },
        ],
      },
      errorMessage: null,
      lastEventAt: new Date().toISOString(),
      lastConnectedAt: new Date().toISOString(),
      lastDisconnectedAt: null,
    };
    act(() => {
      useMobileAppStore.setState({
        sftpSessions: [sftpSession],
        activeConnectionTab: { kind: 'sftp', id: 'sftp-1' },
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    expect(
      tree!.root.findByProps({
        accessibilityLabel: 'Synology SFTP Connected 세션 탭',
      }),
    ).toBeDefined();
    const text = collectText(tree!.toJSON());
    expect(text).toContain('/home/doyoung');
    expect(text).toContain('logs');
    expect(text).toContain('notes.txt');
    const control = tree!.root.findByType(RefreshControl);
    await act(async () => {
      await Promise.all([control.props.onRefresh(), control.props.onRefresh()]);
    });
    const list = useMobileAppStore.getState().listSftpDirectory;
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith('sftp-1');
    expect(control.props.refreshing).toBe(false);

    expect(
      tree!.root.findByProps({ testID: 'session-terminal-card' }),
    ).toBeDefined();
    expect(() =>
      tree!.root.findByProps({ testID: 'session-toolbar-shell' }),
    ).toThrow();

    await act(async () => {
      tree!.unmount();
    });
  });

  it('keeps the Android terminal webview mounted while an SFTP tab is active', async () => {
    setPlatformOs('android');
    const sftpSession: MobileSftpSessionRecord = {
      id: 'sftp-1',
      hostId: 'host-1',
      sourceSessionId: 'session-1',
      title: 'Synology SFTP',
      status: 'connected',
      currentPath: '/home/doyoung',
      listing: {
        path: '/home/doyoung',
        entries: [],
      },
      errorMessage: null,
      lastEventAt: new Date().toISOString(),
      lastConnectedAt: new Date().toISOString(),
      lastDisconnectedAt: null,
    };
    act(() => {
      useMobileAppStore.setState({
        sftpSessions: [sftpSession],
        activeConnectionTab: { kind: 'sftp', id: 'sftp-1' },
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
      jest.runOnlyPendingTimers();
    });

    const hiddenTerminalCard = tree!.root.findByProps({
      testID: 'session-terminal-card',
    });
    expect(
      StyleSheet.flatten(hiddenTerminalCard.parent?.props.style).opacity,
    ).toBe(0);
    expect(hiddenTerminalCard.parent?.props.pointerEvents).toBe('none');
    expect(
      tree!.root.findAll(
        node => (node.type as unknown) === 'TerminalInputView',
      ),
    ).toHaveLength(0);
    expect(() =>
      tree!.root.findByProps({ testID: 'session-toolbar-shell' }),
    ).toThrow();
    expect(mockNativeTerminalInputHandle!.focus).not.toHaveBeenCalled();

    await act(async () => {
      useMobileAppStore.setState({
        activeConnectionTab: { kind: 'terminal', id: 'session-1' },
      });
      jest.runOnlyPendingTimers();
    });

    const visibleTerminalCard = tree!.root.findByProps({
      testID: 'session-terminal-card',
    });
    expect(
      StyleSheet.flatten(visibleTerminalCard.parent?.props.style).opacity,
    ).toBe(1);
    expect(visibleTerminalCard.parent?.props.pointerEvents).toBe('auto');
    expect(
      tree!.root.findAll(
        node => (node.type as unknown) === 'TerminalInputView',
      ),
    ).toHaveLength(1);
    expect(
      tree!.root.findByProps({ testID: 'session-toolbar-shell' }),
    ).toBeDefined();
    await act(async () => {
      visibleTerminalCard.props.onLayout({
        nativeEvent: {
          layout: {
            width: 360,
            height: 220,
          },
        },
      });
    });
    expect(mockTerminalHandle!.fit).toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  it('supports SFTP long-press multi-select and polished row metadata', async () => {
    const listSftpDirectory = jest.fn(async () => undefined);
    const downloadSftpEntries = jest.fn(async () => undefined);
    const copySftpEntries = jest.fn();
    const pasteSftpEntries = jest.fn(async () => undefined);
    const sftpSession: MobileSftpSessionRecord = {
      id: 'sftp-1',
      hostId: 'host-1',
      sourceSessionId: 'session-1',
      title: 'Synology SFTP',
      status: 'connected',
      currentPath: '/home/doyoung',
      listing: {
        path: '/home/doyoung',
        entries: [
          {
            name: 'logs',
            path: '/home/doyoung/logs',
            isDirectory: true,
            size: 0,
            mtime: '0',
            kind: 'folder',
            permissions: '0755',
          },
          {
            name: 'notes.txt',
            path: '/home/doyoung/notes.txt',
            isDirectory: false,
            size: 120,
            mtime: '0',
            kind: 'file',
            permissions: '0644',
          },
        ],
      },
      errorMessage: null,
      lastEventAt: new Date().toISOString(),
      lastConnectedAt: new Date().toISOString(),
      lastDisconnectedAt: null,
    };
    act(() => {
      useMobileAppStore.setState({
        sftpSessions: [sftpSession],
        activeConnectionTab: { kind: 'sftp', id: 'sftp-1' },
        listSftpDirectory,
        downloadSftpEntries,
        copySftpEntries,
        pasteSftpEntries,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const initialText = collectText(tree!.toJSON());
    expect(initialText).toEqual(
      expect.arrayContaining(['drwxr-xr-x', formatExpectedModifiedTime(0)]),
    );
    expect(initialText.some(value => value.includes('-rw-r--r--'))).toBe(true);

    const fileRow = tree!.root.findByProps({
      accessibilityLabel: 'notes.txt 파일',
    });
    await act(async () => {
      fileRow.props.onLongPress();
    });
    expect(collectText(tree!.toJSON()).join('')).toContain('선택 1개');

    const folderRow = tree!.root.findByProps({
      accessibilityLabel: 'logs 폴더',
    });
    await act(async () => {
      folderRow.props.onPress();
    });
    expect(collectText(tree!.toJSON()).join('')).toContain('선택 2개');
    expect(listSftpDirectory).not.toHaveBeenCalledWith(
      'sftp-1',
      '/home/doyoung/logs',
    );

    await act(async () => {
      tree!.root
        .findByProps({ accessibilityLabel: '다운로드' })
        .props.onPress();
    });
    expect(downloadSftpEntries).toHaveBeenCalledWith('sftp-1', [
      '/home/doyoung/notes.txt',
      '/home/doyoung/logs',
    ]);

    await act(async () => {
      fileRow.props.onLongPress();
    });
    await act(async () => {
      tree!.root.findByProps({ accessibilityLabel: '복사' }).props.onPress();
    });
    expect(copySftpEntries).toHaveBeenCalledWith('sftp-1', [
      '/home/doyoung/notes.txt',
    ]);

    act(() => {
      useMobileAppStore.setState({
        sftpCopyBuffer: {
          sftpSessionId: 'sftp-1',
          hostId: 'host-1',
          entries: [
            {
              path: '/home/doyoung/notes.txt',
              name: 'notes.txt',
              isDirectory: false,
              kind: 'file',
            },
          ],
          createdAt: new Date().toISOString(),
        },
      });
    });
    await act(async () => {
      tree!.root
        .findByProps({ accessibilityLabel: '붙여넣기' })
        .props.onPress();
    });
    expect(pasteSftpEntries).toHaveBeenCalledWith('sftp-1');

    await act(async () => {
      tree!.unmount();
    });
  });

  // 전송이 도는 동안 다른 버튼은 모두 잠긴다. 취소만은 눌려야 한다.
  describe('an SFTP tab with something wrong', () => {
    const now = new Date().toISOString();
    const files = (patch: Partial<MobileSftpSessionRecord>) => ({
      id: 'sftp-1',
      hostId: 'host-1',
      title: 'Files',
      status: 'error' as const,
      currentPath: '/home/docs',
      listing: {
        path: '/home/docs',
        entries: [
          {
            name: 'notes.txt',
            path: '/home/docs/notes.txt',
            isDirectory: false,
            size: 120,
            mtime: '',
            kind: 'file' as const,
          },
        ],
      },
      lastEventAt: now,
      lastConnectedAt: now,
      lastDisconnectedAt: now,
      ...patch,
    });
    const dropped = files({
      disconnectReason: 'dropped',
      errorMessage: '연결이 끊겼습니다.',
    });

    async function show(record: MobileSftpSessionRecord) {
      const reconnectSftpSession = jest.fn();
      act(() => {
        useMobileAppStore.setState({
          sessions: [],
          sftpSessions: [record],
          activeConnectionTab: { kind: 'sftp', id: record.id },
          reconnectSftpSession,
        });
      });
      let tree!: renderer.ReactTestRenderer;
      await act(async () => {
        tree = renderer.create(<SessionScreen />);
      });
      const find = (label: string) =>
        tree.root.findAll(
          node =>
            node.props.accessibilityLabel === label &&
            typeof node.props.onPress === 'function',
          { deep: false },
        );
      return { tree, find, reconnectSftpSession };
    }

    it('says that it was disconnected, and connects again from the button or the tab', async () => {
      const { tree, find, reconnectSftpSession } = await show(dropped);
      const text = collectText(tree.toJSON());
      expect(text).toContain('연결이 끊겼습니다.');
      expect(text).toContain('notes.txt');

      await act(async () => find('Files 세션 재연결')[0].props.onPress());
      expect(reconnectSftpSession).toHaveBeenLastCalledWith('sftp-1');
      await act(async () =>
        find('Files Disconnected 세션 탭')[0].props.onPress(),
      );
      expect(reconnectSftpSession).toHaveBeenCalledTimes(2);
      act(() => tree.unmount());
    });

    // 보이는 목록은 끊기기 전의 것이다. 눌러도 되는 것처럼 두면 아무 일도 일어나지 않는다.
    it('does nothing with the old list until it is connected', async () => {
      const { tree, find } = await show(dropped);
      for (const label of ['상위 폴더', '새로고침', '업로드', '새 폴더']) {
        expect(find(label)[0].props.disabled).toBe(true);
      }
      expect(find('notes.txt 파일')[0].props.disabled).toBe(true);
      await act(async () => {
        await tree.root.findByType(RefreshControl).props.onRefresh();
      });
      expect(
        useMobileAppStore.getState().listSftpDirectory,
      ).not.toHaveBeenCalled();
      act(() => tree.unmount());
    });

    it('lets the screen turn off when nothing else is open', async () => {
      const { tree } = await show(dropped);
      expect(mockSetKeepAwake).toHaveBeenLastCalledWith(false);
      act(() => tree.unmount());
    });

    it('offers no reconnect when its host is gone', async () => {
      const { tree, find } = await show({ ...dropped, hostId: 'gone' });
      expect(find('Files 세션 재연결')).toHaveLength(0);
      act(() => tree.unmount());
    });

    it('offers no reconnect when only a folder could not be opened', async () => {
      const { tree, find } = await show(
        files({ status: 'connected', errorMessage: 'permission denied' }),
      );
      expect(collectText(tree.toJSON())).toContain('permission denied');
      expect(find('Files 세션 재연결')).toHaveLength(0);
      expect(find('업로드')[0].props.disabled).toBe(false);
      act(() => tree.unmount());
    });
  });

  it('cancels a running transfer from its row, and offers nothing on a failed one', async () => {
    const cancelSftpTransfer = jest.fn();
    const now = new Date().toISOString();
    const transfer = {
      sftpSessionId: 'sftp-1',
      direction: 'upload' as const,
      remotePath: '/home/a.bin',
      bytesTransferred: 10,
      createdAt: now,
      updatedAt: now,
    };
    act(() => {
      useMobileAppStore.setState({
        sftpSessions: [
          {
            id: 'sftp-1',
            hostId: 'host-1',
            title: 'Files',
            status: 'connected',
            currentPath: '/home',
            listing: { path: '/home', entries: [] },
            errorMessage: null,
            lastEventAt: now,
            lastConnectedAt: now,
            lastDisconnectedAt: null,
          },
        ],
        activeConnectionTab: { kind: 'sftp', id: 'sftp-1' },
        sftpTransfers: [
          {
            ...transfer,
            id: 'failed',
            localName: 'old.bin',
            status: 'error',
            errorMessage: 'no space',
          },
          {
            ...transfer,
            id: 'running',
            localName: 'a.bin',
            status: 'running',
          },
        ],
        uploadSftpFile: jest.fn(() => new Promise<void>(() => undefined)),
        cancelSftpTransfer,
      });
    });
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    await act(async () => {
      tree!.root.findByProps({ accessibilityLabel: '업로드' }).props.onPress();
    });

    const cancels = tree!.root.findAll(
      node =>
        node.props.accessibilityLabel === '전송 취소' &&
        typeof node.props.onPress === 'function',
      { deep: false },
    );
    expect(cancels).toHaveLength(1);
    expect(cancels[0].props.disabled).toBeFalsy();
    await act(async () => {
      cancels[0].props.onPress();
    });
    expect(cancelSftpTransfer).toHaveBeenCalledWith('running');

    await act(async () => {
      tree!.unmount();
    });
  });

  it('maps the keyboard dock shortcuts to terminal control sequences', async () => {
    const writeToSession = jest.fn(async () => undefined);
    act(() => {
      useMobileAppStore.setState({
        writeToSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    const expectedSequences = new Map<string, string>([
      ['ESC', '\u001b'],
      ['TAB', '\t'],
      ['Ctrl+C', '\u0003'],
      ['Left', '\u001b[D'],
      ['Right', '\u001b[C'],
      ['Up', '\u001b[A'],
      ['Down', '\u001b[B'],
      ['Enter', '\r'],
      ['Backspace', '\u007f'],
      ['Delete', '\u001b[3~'],
      ['Home', '\u001b[1~'],
      ['End', '\u001b[4~'],
      ['PageUp', '\u001b[5~'],
      ['PageDown', '\u001b[6~'],
      [':', ':'],
      ['!', '!'],
      ['/', '/'],
      ['?', '?'],
      ['Ctrl+D', '\u0004'],
      ['Ctrl+L', '\u000c'],
      ['Ctrl+Z', '\u001a'],
    ]);

    for (const item of TERMINAL_PRIMARY_SHORTCUTS) {
      const button = tree!.root.findByProps({
        accessibilityLabel: `${item.label} 제어키`,
      });
      await act(async () => {
        button.props.onPress();
        jest.runOnlyPendingTimers();
      });
      expect(writeToSession).toHaveBeenLastCalledWith(
        'session-1',
        expectedSequences.get(item.label),
      );
    }

    const expandButton = tree!.root.findByProps({
      accessibilityLabel: '추가 제어키 표시',
    });

    await act(async () => {
      expandButton.props.onPress();
    });

    for (const item of TERMINAL_SECONDARY_SHORTCUTS) {
      const button = tree!.root.findByProps({
        accessibilityLabel: `${item.label} 제어키`,
      });
      await act(async () => {
        button.props.onPress();
        jest.runOnlyPendingTimers();
      });
      expect(writeToSession).toHaveBeenLastCalledWith(
        'session-1',
        expectedSequences.get(item.label),
      );
    }

    await act(async () => {
      tree!.unmount();
    });
  });

  it('replays the last snapshot into the terminal when a connected tab becomes ready', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    expect(mockTerminalHandle!.write).toHaveBeenCalled();
    expect(
      mockTerminalHandle!.write.mock.calls.some(
        ([bytes]) => Buffer.from(bytes).toString('utf8') === 'prompt',
      ),
    ).toBe(true);

    await act(async () => {
      tree!.unmount();
    });
  });

  it('accepts Android hardware keyboard input from the xterm webview when the soft keyboard is closed', async () => {
    setPlatformOs('android');
    const writeToSession = jest.fn(async () => undefined);
    act(() => {
      useMobileAppStore.setState({
        writeToSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
      jest.runOnlyPendingTimers();
    });

    await act(async () => {
      (
        mockCapturedXtermProps?.onData as ((data: string) => void) | undefined
      )?.('ls');
    });

    expect(writeToSession).toHaveBeenLastCalledWith('session-1', 'ls');

    await act(async () => {
      tree!.unmount();
    });
  });

  it('ignores Android xterm webview input while the soft keyboard is open', async () => {
    setPlatformOs('android');
    const writeToSession = jest.fn(async () => undefined);
    act(() => {
      useMobileAppStore.setState({
        writeToSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
      jest.runOnlyPendingTimers();
    });

    const openKeyboardButton = tree!.root.findByProps({
      accessibilityLabel: '키보드 열기',
    });

    await act(async () => {
      openKeyboardButton.props.onPress();
      jest.runOnlyPendingTimers();
    });

    writeToSession.mockClear();

    await act(async () => {
      (
        mockCapturedXtermProps?.onData as ((data: string) => void) | undefined
      )?.('pwd');
    });

    expect(writeToSession).not.toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  // 아이폰 입력창은 Enter 를 누르면 스스로 비운다. 화면이 또 비우라고 시키면 다시 그린 뒤에야 닿아, 그 사이에 치기 시작한 한글이
  // 풀린다(글 → ㄱㅡㄹ). 안드로이드 입력창은 스스로 비우지 않는다.
  it.each([
    ['ios', 0],
    ['android', 1],
  ] as const)('clears the native input after Enter only where it does not clear itself (%s)', async (os, cleared) => {
    setPlatformOs(os);
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
      jest.runOnlyPendingTimers();
    });
    const input = () =>
      tree!.root.find(node => (node.type as unknown) === 'TerminalInputView');
    const before = input().props.clearToken;
    await act(async () => {
      input().props.onTerminalInput({
        nativeEvent: { kind: 'special-key', key: 'enter' },
      });
    });
    expect(input().props.clearToken - before).toBe(cleared);

    await act(async () => {
      tree!.unmount();
    });
  });

  // 키보드의 "복사한 글" 로 여러 줄을 붙여넣으면 글은 사라지고 Enter 만 눌렸다. 친 것으로 보내면 줄마다 실행된다.
  it('pastes several lines from the keyboard through xterm even while the keyboard is open', async () => {
    setPlatformOs('android');
    const writeToSession = jest.fn(async () => undefined);
    act(() => {
      useMobileAppStore.setState({ writeToSession });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
      jest.runOnlyPendingTimers();
    });
    await act(async () => {
      tree!.root
        .findByProps({ accessibilityLabel: '키보드 열기' })
        .props.onPress();
      jest.runOnlyPendingTimers();
    });
    const xtermSends = (data: string) =>
      act(async () => {
        (mockCapturedXtermProps?.onData as (data: string) => void)(data);
      });
    const clearToken = () =>
      tree!.root.find(node => (node.type as unknown) === 'TerminalInputView')
        .props.clearToken;
    const clearTokenBefore = clearToken();
    writeToSession.mockClear();
    mockTerminalHandle!.write.mockClear();

    await act(async () => {
      tree!.root
        .find(node => (node.type as unknown) === 'TerminalInputView')
        .props.onTerminalInput({
          nativeEvent: {
            kind: 'text-delta',
            deleteCount: 0,
            insertText: 'one\ntwo',
          },
        });
    });

    expect(writeToSession).not.toHaveBeenCalled();
    expect(clearToken()).toBe(clearTokenBefore + 1);
    const written = mockTerminalHandle!.write.mock.calls.map(([bytes]) =>
      Buffer.from(bytes).toString('utf8'),
    );
    expect(written).toContain(terminalPasteSequence('one\ntwo'));

    // xterm 이 감싸서 돌려준 것은 키보드가 떠 있어도 나간다. 그다음 것은 다시 막는다.
    const wrapped = '\u001b[200~one\rtwo\u001b[201~';
    await xtermSends(wrapped);
    expect(writeToSession).toHaveBeenLastCalledWith('session-1', wrapped);
    writeToSession.mockClear();
    await xtermSends('pwd');
    expect(writeToSession).not.toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  it('refocuses the Android input overlay when the terminal is touched', async () => {
    setPlatformOs('android');
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
      jest.runOnlyPendingTimers();
    });

    const terminalCard = tree!.root.findByProps({
      testID: 'session-terminal-card',
    });
    expect(typeof terminalCard.props.onTouchEnd).toBe('function');

    const initialFocusCalls =
      mockNativeTerminalInputHandle!.focus.mock.calls.length;

    await act(async () => {
      terminalCard.props.onTouchEnd();
      jest.runOnlyPendingTimers();
    });

    const nativeInput = tree!.root.find(
      node => (node.type as unknown) === 'TerminalInputView',
    );
    expect(nativeInput.props.softKeyboardEnabled).toBe(false);
    expect(
      mockNativeTerminalInputHandle!.focus.mock.calls.length,
    ).toBeGreaterThan(initialFocusCalls);

    await act(async () => {
      tree!.unmount();
    });
  });

  it('does not refocus the Android input overlay after each typed event', async () => {
    setPlatformOs('android');
    const writeToSession = jest.fn(async () => undefined);
    act(() => {
      useMobileAppStore.setState({
        writeToSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
      jest.runOnlyPendingTimers();
    });

    const nativeInput = tree!.root.find(
      node => (node.type as unknown) === 'TerminalInputView',
    );
    expect(nativeInput.props.focused).toBe(true);
    expect(nativeInput.props.softKeyboardEnabled).toBe(false);

    const initialFocusCalls =
      mockNativeTerminalInputHandle!.focus.mock.calls.length;

    await act(async () => {
      nativeInput.props.onTerminalInput({
        nativeEvent: {
          kind: 'text-delta',
          deleteCount: 0,
          insertText: 'a',
        },
      });
    });

    expect(writeToSession).toHaveBeenLastCalledWith('session-1', 'a');
    expect(mockNativeTerminalInputHandle!.focus.mock.calls.length).toBe(
      initialFocusCalls,
    );
    expect(mockNativeTerminalInputHandle!.blur).not.toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  it('uses the native terminal input overlay when toggling the keyboard on Android', async () => {
    setPlatformOs('android');
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
      jest.runOnlyPendingTimers();
    });

    await act(async () => {
      tree!.root
        .findByProps({ testID: 'session-toolbar-shell' })
        .props.onLayout({
          nativeEvent: {
            layout: {
              height: 72,
            },
          },
        });
    });

    const openKeyboardButton = tree!.root.findByProps({
      accessibilityLabel: '키보드 열기',
    });
    const terminalFocusCallsBeforeOpen =
      mockTerminalHandle!.focus.mock.calls.length;

    await act(async () => {
      openKeyboardButton.props.onPress();
      jest.runOnlyPendingTimers();
    });

    let nativeInput = tree!.root.find(
      node => (node.type as unknown) === 'TerminalInputView',
    );
    expect(nativeInput.props.softKeyboardEnabled).toBe(true);
    expect(
      mockNativeTerminalInputHandle!.focus.mock.calls.length,
    ).toBeGreaterThan(0);
    expect(mockTerminalHandle!.focus.mock.calls.length).toBe(
      terminalFocusCallsBeforeOpen,
    );

    await act(async () => {
      emitKeyboardEvent('keyboardDidShow', {
        endCoordinates: { height: 280 },
      });
    });

    const screenBody = tree!.root.findByProps({
      testID: 'session-screen-body',
    });
    const toolbarShell = tree!.root.findByProps({
      testID: 'session-toolbar-shell',
    });

    expect(StyleSheet.flatten(screenBody.props.style).paddingBottom).toBe(376);
    expect(StyleSheet.flatten(toolbarShell.props.style).bottom).toBe(304);

    const closeKeyboardButton = tree!.root.findByProps({
      accessibilityLabel: '키보드 닫기',
    });

    const focusCallCountBeforeClose =
      mockNativeTerminalInputHandle!.focus.mock.calls.length;

    await act(async () => {
      closeKeyboardButton.props.onPress();
      jest.runOnlyPendingTimers();
    });

    nativeInput = tree!.root.find(
      node => (node.type as unknown) === 'TerminalInputView',
    );
    expect(nativeInput.props.softKeyboardEnabled).toBe(false);
    expect(
      mockNativeTerminalInputHandle!.focus.mock.calls.length,
    ).toBeGreaterThan(focusCallCountBeforeClose);
    expect(mockNativeTerminalInputHandle!.blur).not.toHaveBeenCalled();
    expect(mockTerminalHandle!.blur).not.toHaveBeenCalled();

    await act(async () => {
      tree!.unmount();
    });
  });

  // 가로에서는 키보드 자리를 비우지 않는다. 그때 온 높이를 받아 두면 돌아왔을 때 화면이 한 번 더 움직인다.
  it('returns to portrait in one step when an Android phone is turned with the keyboard open', async () => {
    setPlatformOs('android');
    const original = {
      window: Dimensions.get('window'),
      screen: Dimensions.get('screen'),
    };
    const turn = (width: number, height: number) => {
      const window = { ...original.window, width, height };
      Dimensions.set({ window, screen: window });
    };
    const showKeyboard = (height: number) =>
      emitKeyboardEvent('keyboardDidShow', { endCoordinates: { height } });
    act(() => {
      turn(411, 914);
      useMobileAppStore.setState({
        remoteDesktopSessions: [
          {
            id: 'rd-turn',
            hostId: 'host-1',
            protocol: 'vnc',
            title: 'VNC',
            status: 'connected',
            inputMode: 'trackpad',
            scaleMode: 'fit',
            errorMessage: null,
            openedAt: '2024-01-01T00:00:02.000Z',
            lastEventAt: '2024-01-01T00:00:02.000Z',
            lastConnectedAt: null,
            lastDisconnectedAt: null,
          },
        ],
        activeConnectionTab: { kind: 'vnc', id: 'rd-turn' },
      });
    });
    let tree!: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    const readPaddingBottom = () =>
      StyleSheet.flatten(
        tree.root.findByProps({ testID: 'session-screen-body' }).props.style,
      ).paddingBottom;

    await act(async () => showKeyboard(288));
    const portrait = readPaddingBottom();

    await act(async () => turn(914, 411));
    const landscape = readPaddingBottom();
    expect(landscape).toBeLessThan(portrait);
    await act(async () => showKeyboard(213));
    expect(readPaddingBottom()).toBe(landscape);

    await act(async () => turn(411, 914));
    expect(readPaddingBottom()).toBe(portrait);
    await act(async () => showKeyboard(288));
    expect(readPaddingBottom()).toBe(portrait);

    await act(async () => tree.unmount());
    act(() => Dimensions.set(original));
  });

  it.each(['rdp', 'vnc'] as const)(
    'unlocks orientation only while the focused %s tab is active',
    async protocol => {
      const remoteSession: MobileRemoteDesktopSessionRecord = {
        id: `${protocol}-orientation`,
        hostId: 'host-1',
        protocol,
        title: `${protocol.toUpperCase()} orientation`,
        status: 'error',
        inputMode: 'trackpad',
        scaleMode: 'fit',
        errorMessage: 'Test session',
        openedAt: '2024-01-01T00:00:02.000Z',
        lastEventAt: '2024-01-01T00:00:02.000Z',
        lastConnectedAt: null,
        lastDisconnectedAt: null,
      };

      act(() => {
        useMobileAppStore.setState({
          remoteDesktopSessions: [remoteSession],
          activeConnectionTab: { kind: protocol, id: remoteSession.id },
        });
      });

      let tree: renderer.ReactTestRenderer;
      await act(async () => {
        tree = renderer.create(<SessionScreen />);
      });
      expect(mockSetOrientationUnlocked).toHaveBeenLastCalledWith(true);

      await act(async () => {
        useMobileAppStore.setState({
          activeConnectionTab: { kind: 'terminal', id: session.id },
        });
      });
      expect(mockSetOrientationUnlocked).toHaveBeenLastCalledWith(false);

      await act(async () => {
        useMobileAppStore.setState({
          activeConnectionTab: { kind: protocol, id: remoteSession.id },
        });
      });
      expect(mockSetOrientationUnlocked).toHaveBeenLastCalledWith(true);

      await act(async () => {
        mockScreenFocused = false;
        tree!.update(<SessionScreen />);
      });
      expect(mockSetOrientationUnlocked).toHaveBeenLastCalledWith(false);

      await act(async () => {
        mockScreenFocused = true;
        tree!.update(<SessionScreen />);
      });
      expect(mockSetOrientationUnlocked).toHaveBeenLastCalledWith(true);

      await act(async () => {
        tree!.unmount();
      });
      expect(mockSetOrientationUnlocked).toHaveBeenLastCalledWith(false);
    },
  );

  // ── 실패 화면의 '키 넣기'(작업 8-4b) ──────────────────────────────────────────────
  // 이 기기에 키가 없거나 AWS 가 이 기기의 키를 거절한 팀 정적 AWS 프로필로 붙다 실패했을 때만 단다. 넣으면 그 세션을
  // 알아서 다시 붙인다.
  const AWS_KEY = { accessKeyId: 'AKIAMINE', secretAccessKey: 'mine-secret' };

  function awsTeam(
    hosts: TeamVaultLists['hosts'],
    key?: typeof AWS_KEY,
  ): TeamVaultLists {
    return {
      id: 'team-acme',
      name: 'Acme Infra',
      hosts,
      awsProfiles: [
        {
          id: 'acme-aws',
          name: 'acme-static',
          kind: 'static',
          region: 'ap-northeast-2',
          accessKeyId: '',
          secretAccessKey: '',
          updatedAt: '2026-10-27T00:00:00.000Z',
        },
      ],
      awsKeys: key && { 'acme-aws': key },
    };
  }

  /** 저장하면 키가 생겨 '키 없음'이 풀린다 — 스토어가 하는 대로. */
  const savingKey = (host: HostRecord) =>
    jest.fn(async () => putTeamVault(awsTeam([host], AWS_KEY)));

  it('offers to add a team AWS key on the terminal failure banner and reconnects after saving', async () => {
    const ec2: AwsEc2HostRecord = {
      id: 'team-ec2',
      kind: 'aws-ec2',
      label: 'Team EC2',
      awsProfileId: 'acme-aws',
      awsProfileName: 'acme-static',
      awsRegion: 'ap-northeast-2',
      awsInstanceId: 'i-team',
      createdAt: '2026-10-27T00:00:00.000Z',
      updatedAt: '2026-10-27T00:00:00.000Z',
    };
    const saveTeamAwsKey = savingKey(ec2);
    const resumeSession = jest.fn(async () => 'session-ec2');
    act(() => {
      setAppState({
        sessions: [
          session,
          {
            ...session,
            id: 'session-ec2',
            sessionId: 'session-ec2',
            hostId: 'team-ec2',
            title: 'Team EC2',
            status: 'error',
            errorMessage: 'no key on this device',
          },
        ],
        activeSessionTabId: 'session-ec2',
        activeConnectionTab: { kind: 'terminal', id: 'session-ec2' },
        teams: [awsTeam([ec2])],
        saveTeamAwsKey,
        resumeSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    const addKey = () =>
      tree!.root.findAllByProps({
        accessibilityLabel: 'Team EC2 에 AWS 키 넣기',
      });
    const modal = () => tree!.root.findByType(AwsKeyModal);
    try {
      expect(modal().props.request).toBeNull();
      await act(async () => {
        addKey()[0].props.onPress();
      });
      expect(modal().props.request).toEqual({
        profileName: 'acme-static',
        teamName: 'Acme Infra',
      });

      await act(async () => {
        await modal().props.onSave(AWS_KEY);
      });
      expect(saveTeamAwsKey).toHaveBeenCalledWith('team-ec2', AWS_KEY);
      expect(resumeSession).toHaveBeenCalledWith('session-ec2');
      expect(modal().props.request).toBeNull();
      // 키가 생겼으니 더는 달지 않는다.
      expect(addKey()).toHaveLength(0);
    } finally {
      await act(async () => {
        tree!.unmount();
      });
    }
  });

  it("offers a new team AWS key on the terminal failure banner when AWS rejected this device's key", async () => {
    const ec2: AwsEc2HostRecord = {
      id: 'team-ec2',
      kind: 'aws-ec2',
      label: 'Team EC2',
      awsProfileId: 'acme-aws',
      awsProfileName: 'acme-static',
      awsRegion: 'ap-northeast-2',
      awsInstanceId: 'i-team',
      createdAt: '2026-10-27T00:00:00.000Z',
      updatedAt: '2026-10-27T00:00:00.000Z',
    };
    const oldKey = { accessKeyId: 'AKIAOLD', secretAccessKey: 'old-secret' };
    // 저장하면 키를 갈아 끼우고 거절 표시를 지운다 — 스토어가 하는 대로.
    const saveTeamAwsKey = jest.fn(async () => {
      putTeamVault(awsTeam([ec2], AWS_KEY));
      useMobileAppStore.setState({ teamAwsKeyRejections: {} });
    });
    const resumeSession = jest.fn(async () => 'session-ec2');
    act(() => {
      setAppState({
        sessions: [
          session,
          {
            ...session,
            id: 'session-ec2',
            sessionId: 'session-ec2',
            hostId: 'team-ec2',
            title: 'Team EC2',
            status: 'error',
            errorMessage: 'rejected key',
          },
        ],
        activeSessionTabId: 'session-ec2',
        activeConnectionTab: { kind: 'terminal', id: 'session-ec2' },
        teams: [awsTeam([ec2], oldKey)],
        teamAwsKeyRejections: {},
        saveTeamAwsKey,
        resumeSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    const addKey = () =>
      tree!.root.findAllByProps({
        accessibilityLabel: 'Team EC2 에 AWS 키 넣기',
      });
    const modal = () => tree!.root.findByType(AwsKeyModal);
    try {
      // 키가 있고 거절되지 않은 실패(다른 까닭)에는 달지 않는다.
      expect(addKey()).toHaveLength(0);

      act(() => {
        useMobileAppStore.setState({ teamAwsKeyRejections: { 'acme-aws': true } });
      });
      expect(addKey().length).toBeGreaterThan(0);
      await act(async () => {
        addKey()[0].props.onPress();
      });
      expect(modal().props.request).toEqual({
        profileName: 'acme-static',
        teamName: 'Acme Infra',
      });

      await act(async () => {
        await modal().props.onSave(AWS_KEY);
      });
      expect(saveTeamAwsKey).toHaveBeenCalledWith('team-ec2', AWS_KEY);
      expect(resumeSession).toHaveBeenCalledWith('session-ec2');
      expect(modal().props.request).toBeNull();
      expect(addKey()).toHaveLength(0);
    } finally {
      await act(async () => {
        tree!.unmount();
        useMobileAppStore.setState({
          teamAwsKeyRejections: {},
        });
      });
    }
  });

  it('offers to add a team AWS key on the remote desktop failure view, and only for a missing team key', async () => {
    const rdp = {
      id: 'team-rdp',
      kind: 'rdp',
      label: 'Team RDP',
      hostname: '10.0.0.5',
      port: 3389,
      awsSsm: {
        profileId: 'acme-aws',
        profileName: 'acme-static',
        region: 'ap-northeast-2',
        instanceId: 'i-win',
      },
      createdAt: '2026-10-27T00:00:00.000Z',
      updatedAt: '2026-10-27T00:00:00.000Z',
    } as HostRecord;
    const rdSession: MobileRemoteDesktopSessionRecord = {
      id: 'rd-team',
      hostId: 'team-rdp',
      protocol: 'rdp',
      title: 'Team RDP',
      status: 'error',
      inputMode: 'trackpad',
      scaleMode: 'fit',
      errorMessage: 'no key on this device',
      openedAt: '2024-01-01T00:00:02.000Z',
      lastEventAt: '2024-01-01T00:00:02.000Z',
      lastConnectedAt: null,
      lastDisconnectedAt: null,
    };
    const saveTeamAwsKey = savingKey(rdp);
    const reconnectRemoteDesktopSession = jest.fn(async () => undefined);
    act(() => {
      setAppState({
        remoteDesktopSessions: [
          rdSession,
          { ...rdSession, id: 'rd-mine', hostId: 'host-1', title: 'My RDP' },
        ],
        activeConnectionTab: { kind: 'rdp', id: 'rd-mine' },
        teams: [awsTeam([rdp])],
        saveTeamAwsKey,
        reconnectRemoteDesktopSession,
      });
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });
    const surface = () =>
      tree!.root.find(
        node =>
          typeof node.props.sessionId === 'string' &&
          node.props.onDisconnect !== undefined &&
          node.props.protocol === 'rdp',
      );
    try {
      // 개인 호스트의 실패에는 달지 않는다.
      expect(surface().props.onAddAwsKey).toBeUndefined();

      act(() => {
        useMobileAppStore.setState({
          activeConnectionTab: { kind: 'rdp', id: 'rd-team' },
        });
      });
      const addKey = tree!.root.findByProps({
        accessibilityLabel: 'Team RDP 에 AWS 키 넣기',
      });
      await act(async () => {
        addKey.props.onPress();
      });
      const modal = tree!.root.findByType(AwsKeyModal);
      expect(modal.props.request).toEqual({
        profileName: 'acme-static',
        teamName: 'Acme Infra',
      });
      await act(async () => {
        await modal.props.onSave(AWS_KEY);
      });
      expect(saveTeamAwsKey).toHaveBeenCalledWith('team-rdp', AWS_KEY);
      expect(reconnectRemoteDesktopSession).toHaveBeenCalledWith('rd-team');
      expect(surface().props.onAddAwsKey).toBeUndefined();

      // AWS 가 넣은 키를 거절하면 다시 단다.
      act(() => {
        useMobileAppStore.setState({ teamAwsKeyRejections: { 'acme-aws': true } });
      });
      expect(surface().props.onAddAwsKey).toEqual(expect.any(Function));
    } finally {
      await act(async () => {
        tree!.unmount();
        useMobileAppStore.setState({
          remoteDesktopSessions: [],
          teamAwsKeyRejections: {},
        });
      });
    }
  });

  it('renders RDP session tab and handles close', async () => {
    const rdSession: MobileRemoteDesktopSessionRecord = {
      id: 'rd-1',
      hostId: 'host-1',
      protocol: 'rdp',
      title: 'My RDP',
      status: 'error',
      inputMode: 'trackpad',
      scaleMode: 'fit',
      errorMessage: 'Native RDP engine is not available on this build.',
      openedAt: '2024-01-01T00:00:02.000Z',
      lastEventAt: '2024-01-01T00:00:02.000Z',
      lastConnectedAt: null,
      lastDisconnectedAt: null,
    };

    const disconnectRd = jest.fn(async () => undefined);
    act(() => {
      useMobileAppStore.setState(state => ({
        ...state,
        remoteDesktopSessions: [rdSession],
        activeConnectionTab: { kind: 'rdp', id: 'rd-1' },
        connectionViews: {
          'rd-1': {
            hostId: 'host-1',
            hasTailnet: false,
            hostKind: 'rdp',
            stage: 'ssm-tunnel',
            ssmTunnel: true,
            failureMessage: rdSession.errorMessage ?? undefined,
          },
        },
        disconnectRemoteDesktopSession: disconnectRd,
      }));
    });

    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<SessionScreen />);
    });

    // The RD surface should be rendered
    const surface = tree!.root.findByProps({
      testID: 'remote-desktop-surface-rd-1',
    });
    expect(surface).toBeTruthy();
    const rendered = collectText(tree!.toJSON());
    expect(rendered).toContain('My RDP');
    expect(rendered).toContain('RDP');
    expect(rendered).toContain('SSM 연결');
    expect(rendered).toContain(rdSession.errorMessage);

    const tabCloseButton = tree!.root.find(
      node => node.props.accessibilityLabel === 'My RDP 닫기',
    );
    const stopPropagation = jest.fn();
    await act(async () => {
      await tabCloseButton.props.onPress({ stopPropagation });
    });
    expect(stopPropagation).toHaveBeenCalled();
    expect(disconnectRd).toHaveBeenCalledWith('rd-1');

    await act(async () => {
      tree!.unmount();
    });
  });
});
