import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../store/appStore', async () =>
  (await import('../store/appStore.test-support')).createAppStoreModuleMock(),
);

import { appStore } from '../store/appStore';
import { DEVELOPER_MODE_TAP_GAP_MS, DeveloperModeLine, DeveloperModeVersionBadge } from './DeveloperModeControl';

// 개발자 모드 — 업데이트 창의 버전을 잇달아 7번 누르면 켜고 끈다. 켜져 있으면 그 사실과 끄기 단추가 보인다.
// 7번은 사용자에게 한 약속이라 상수를 읽지 않고 그대로 적는다.
const DEVELOPER_MODE_TAPS = 7;

const updateSettings = vi.fn(async () => undefined);

function setDeveloperMode(on: boolean) {
  appStore.setState({ settings: { ...appStore.getState().settings, developerMode: on }, updateSettings });
}

function tap(times: number, gapMs = 100) {
  const badge = screen.getByTestId('update-version');
  for (let index = 0; index < times; index += 1) {
    fireEvent.click(badge);
    vi.setSystemTime(Date.now() + gapMs);
  }
}

beforeEach(() => {
  appStore.setState(appStore.getInitialState(), true);
  updateSettings.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('DeveloperModeVersionBadge', () => {
  it('looks like the version and turns developer mode on only on the seventh quick tap', () => {
    setDeveloperMode(false);
    render(<DeveloperModeVersionBadge version="1.9.15" />);
    expect(screen.getByText('1.9.15')).toBeInTheDocument();
    tap(DEVELOPER_MODE_TAPS - 1);
    expect(updateSettings).not.toHaveBeenCalled();
    tap(1);
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ developerMode: true });
  });

  it('starts counting again after a pause', () => {
    setDeveloperMode(false);
    render(<DeveloperModeVersionBadge version="1.9.15" />);
    tap(DEVELOPER_MODE_TAPS - 1);
    vi.setSystemTime(Date.now() + DEVELOPER_MODE_TAP_GAP_MS + 1);
    tap(DEVELOPER_MODE_TAPS - 1);
    expect(updateSettings).not.toHaveBeenCalled();
    tap(1);
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ developerMode: true });
  });

  it('turns it off when it is on', () => {
    setDeveloperMode(true);
    render(<DeveloperModeVersionBadge version="1.9.15" />);
    tap(DEVELOPER_MODE_TAPS);
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ developerMode: false });
  });
});

describe('DeveloperModeLine', () => {
  it('shows nothing while developer mode is off', () => {
    setDeveloperMode(false);
    render(<DeveloperModeLine />);
    expect(screen.queryByTestId('developer-mode-line')).toBeNull();
  });

  it('says developer mode is on and turns it off from the line', () => {
    setDeveloperMode(true);
    render(<DeveloperModeLine />);
    expect(screen.getByText('개발자 모드가 켜져 있습니다. 실험 중인 팀 기능이 보입니다.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '끄기' }));
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ developerMode: false });
  });
});
