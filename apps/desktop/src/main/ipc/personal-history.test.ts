import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcChannels } from '../../common/ipc-channels';

const electronMocks = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: any[]) => any>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      electronMocks.ipcHandlers.set(channel, handler);
    }),
  },
}));

import { registerPersonalHistoryIpcHandlers } from './personal-history';

const STATE = { available: true, enabled: true, uploading: true, currentDeviceId: 'device-a', devices: [] };

describe('registerPersonalHistoryIpcHandlers', () => {
  beforeEach(() => {
    electronMocks.ipcHandlers.clear();
  });

  it('reads the state and changes the account switch and a device switch', async () => {
    const service = {
      getState: vi.fn(async () => STATE),
      setEnabled: vi.fn(),
      setDeviceExcluded: vi.fn(),
    };
    registerPersonalHistoryIpcHandlers({ personalHistory: service as never, pullFirst: async () => undefined });
    const handler = (channel: string) => electronMocks.ipcHandlers.get(channel)!;

    await expect(handler(ipcChannels.personalHistory.getState)({})).resolves.toBe(STATE);
    await expect(handler(ipcChannels.personalHistory.setEnabled)({}, false)).resolves.toBe(STATE);
    expect(service.setEnabled).toHaveBeenCalledWith(false);
    await expect(handler(ipcChannels.personalHistory.setDeviceExcluded)({}, ' device-b ', true)).resolves.toBe(STATE);
    expect(service.setDeviceExcluded).toHaveBeenCalledWith('device-b', true);
  });

  it('rejects malformed arguments instead of writing a broken setting', async () => {
    const service = { getState: vi.fn(), setEnabled: vi.fn(), setDeviceExcluded: vi.fn() };
    registerPersonalHistoryIpcHandlers({ personalHistory: service as never, pullFirst: async () => undefined });
    const handler = (channel: string) => electronMocks.ipcHandlers.get(channel)!;

    await expect(handler(ipcChannels.personalHistory.setEnabled)({}, 'yes')).rejects.toThrow();
    await expect(handler(ipcChannels.personalHistory.setDeviceExcluded)({}, '', true)).rejects.toThrow();
    await expect(handler(ipcChannels.personalHistory.setDeviceExcluded)({}, 'device-b', 'no')).rejects.toThrow();
    expect(service.setEnabled).not.toHaveBeenCalled();
    expect(service.setDeviceExcluded).not.toHaveBeenCalled();
  });
});
