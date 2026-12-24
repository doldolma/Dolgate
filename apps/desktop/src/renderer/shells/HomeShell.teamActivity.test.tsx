import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HomeShell } from './HomeShell';

/**
 * 홈이 보이는지가 팀 기록을 묻는 화면까지 가는지 — 홈은 다른 탭(터미널·SFTP 등)을 보는 동안에도 붙어 있다. 기록 화면·
 * 호스트 목록이 그 값을 못 받으면 '보일 때만 묻기'의 시험이 모두 초록이어도 앱을 켜 둔 내내 30초마다 묻는다.
 */

let logsPanelProps: Record<string, unknown> = {};
let hostBrowserProps: Record<string, unknown> = {};

vi.mock('../components/LogsPanel', () => ({
  LogsPanel: (props: Record<string, unknown>) => {
    logsPanelProps = props;
    return <div data-testid="logs-panel" />;
  },
}));

vi.mock('../components/HostBrowser', () => ({
  HostBrowser: (props: Record<string, unknown>) => {
    hostBrowserProps = props;
    return <div data-testid="host-browser" />;
  },
}));

vi.mock('../view-models/settings', () => ({
  useSettingsViewModel: () => stub({ keychainEntries: [], activityLogs: [], settings: {} }),
}));

vi.mock('../services/desktop/tailnet', () => ({
  listTailnets: vi.fn().mockResolvedValue([]),
}));

function stub(overrides: Record<string, unknown>) {
  return new Proxy(overrides, {
    get: (target, key: string) => (key in target ? target[key] : vi.fn()),
  }) as never;
}

function home(active: boolean, homeSection: 'logs' | 'hosts') {
  return (
    <HomeShell
      active={active}
      authState={stub({ status: 'authenticated', session: { user: { id: 'me', email: 'me@example.com' } }, capabilities: {} })}
      offlineLeaseExpiryLabel={null}
      desktopPlatform="darwin"
      homeViewModel={stub({
        hosts: [],
        groups: [],
        snippets: [],
        portForwards: [],
        portForwardRuntimes: [],
        dnsOverrides: [],
        sessions: [],
        currentGroupPath: null,
        homeSection,
        hostDrawer: { mode: 'closed' },
      })}
      containersViewModel={stub({ tabs: [] })}
      modalViewModel={stub({})}
      loginController={stub({})}
      onRequestLogin={vi.fn()}
      onRequestSecretEditor={vi.fn()}
    />
  );
}

describe('HomeShell — whether the home is shown reaches the team activity screens', () => {
  it('tells the logs screen when the home is behind another tab and when it comes back', () => {
    const view = render(home(false, 'logs'));
    expect(screen.getByTestId('logs-panel')).toBeInTheDocument();
    expect(logsPanelProps.active).toBe(false);

    view.rerender(home(true, 'logs'));
    expect(logsPanelProps.active).toBe(true);
  });

  it('tells the host list (and so the recent log in its detail) when the home is behind another tab', () => {
    const view = render(home(false, 'hosts'));
    expect(screen.getByTestId('host-browser')).toBeInTheDocument();
    expect(hostBrowserProps.active).toBe(false);

    view.rerender(home(true, 'hosts'));
    expect(hostBrowserProps.active).toBe(true);
  });
});
