import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PersonalHistoryState } from '@shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { storeState, listeners } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    listeners,
    storeState: {
      getPersonalHistoryState: vi.fn(),
      setPersonalHistoryEnabled: vi.fn(),
      setPersonalHistoryDeviceExcluded: vi.fn(),
      subscribePersonalHistoryChanged: vi.fn((listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    },
  };
});

vi.mock('../store/appStore', () => ({
  useAppStore: (selector: (state: unknown) => unknown) => selector(storeState),
}));

import { PersonalHistorySyncCard } from './PersonalHistorySyncCard';

function state(overrides: Partial<PersonalHistoryState> = {}): PersonalHistoryState {
  return {
    available: true,
    enabled: true,
    uploading: true,
    currentDeviceId: 'device-a',
    devices: [
      { id: 'device-a', name: 'work-mac', platform: 'darwin', lastSeenAt: null, current: true, excluded: false },
      { id: 'device-b', name: 'home-pc', platform: 'win32', lastSeenAt: '2026-12-18T09:00:00.000Z', current: false, excluded: true },
    ],
    ...overrides,
  };
}

describe('PersonalHistorySyncCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
  });

  it('hides itself when the server does not know personal history sync', async () => {
    storeState.getPersonalHistoryState.mockResolvedValue(state({ available: false }));
    const { container } = render(<PersonalHistorySyncCard />);

    await waitFor(() => expect(storeState.getPersonalHistoryState).toHaveBeenCalled());
    expect(container.querySelector('[data-testid="personal-history-sync"]')).toBeNull();
  });

  it('turns the account switch off and shows no device list while it is off', async () => {
    storeState.getPersonalHistoryState.mockResolvedValue(state());
    storeState.setPersonalHistoryEnabled.mockResolvedValue(state({ enabled: false, uploading: false }));
    render(<PersonalHistorySyncCard />);

    const accountSwitch = await screen.findByRole('switch', { name: '모든 기기에서 동기화' });
    expect(accountSwitch.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('switch', { name: 'home-pc' }).getAttribute('aria-checked')).toBe('false');

    fireEvent.click(accountSwitch);

    await waitFor(() => expect(storeState.setPersonalHistoryEnabled).toHaveBeenCalledWith(false));
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'home-pc' })).toBeNull());
  });

  it('turns one device back on from any device', async () => {
    storeState.getPersonalHistoryState.mockResolvedValue(state());
    storeState.setPersonalHistoryDeviceExcluded.mockResolvedValue(state());
    render(<PersonalHistorySyncCard />);

    fireEvent.click(await screen.findByRole('switch', { name: 'home-pc' }));

    await waitFor(() => expect(storeState.setPersonalHistoryDeviceExcluded).toHaveBeenCalledWith('device-b', false));
    expect(screen.getByText('이 기기')).toBeTruthy();
  });

  it('reloads when another device changes the setting', async () => {
    storeState.getPersonalHistoryState.mockResolvedValueOnce(state({ enabled: false })).mockResolvedValueOnce(state());
    render(<PersonalHistorySyncCard />);
    const accountSwitch = await screen.findByRole('switch', { name: '모든 기기에서 동기화' });
    expect(accountSwitch.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      for (const listener of listeners) listener();
    });

    await waitFor(() =>
      expect(screen.getByRole('switch', { name: '모든 기기에서 동기화' }).getAttribute('aria-checked')).toBe('true'),
    );
  });

  it('says so when the change fails', async () => {
    storeState.getPersonalHistoryState.mockResolvedValue(state());
    storeState.setPersonalHistoryEnabled.mockRejectedValue(new Error('offline'));
    render(<PersonalHistorySyncCard />);

    fireEvent.click(await screen.findByRole('switch', { name: '모든 기기에서 동기화' }));

    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
