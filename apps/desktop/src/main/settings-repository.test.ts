import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS, type AppSettings } from '@shared';
import { SettingsRepository } from './settings-repository';
import { resetDesktopStateStorageForTests } from './state-storage';
import { createTestVaults } from './vaults.test-support';

const config = {
  getConfig: () => ({
    sync: {
      serverUrl: 'https://bundled.example.com',
      desktopClientId: 'dolgate-desktop',
      redirectUri: 'dolgate://auth/callback',
    },
  }),
};

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'dolgate-settings-'));
  process.env.DOLSSH_USER_DATA_DIR = directory;
});
afterEach(() => {
  delete process.env.DOLSSH_USER_DATA_DIR;
  rmSync(directory, { recursive: true, force: true });
});

/** 저장된 파일(없으면 빈 것)로 앱을 켠다. */
function openSettings(stateFile?: object) {
  if (stateFile) {
    mkdirSync(path.join(directory, 'storage'), { recursive: true });
    writeFileSync(path.join(directory, 'storage', 'state.json'), JSON.stringify(stateFile), 'utf8');
  }
  resetDesktopStateStorageForTests();
  const vaults = createTestVaults();
  return { vaults, settings: new SettingsRepository(config as never, vaults.personal.settings) };
}

describe('SettingsRepository', () => {
  /**
   * 기본값과 다른 값 하나씩. 설정을 새로 만들면 여기에도 적어야 한다(타입 검사가 알린다).
   *
   * 읽기(get)·저장(update)·파일에서 다시 읽기(state-storage)가 저마다 필드를 하나하나 적는다. 한 곳이라도 빠뜨리면 화면에서 바꿔도
   * 말없이 되돌아간다 — 두 설정이 그렇게 처음부터 저장되지 않았다.
   */
  const CHANGED: { [name in Exclude<keyof AppSettings, 'updatedAt' | 'serverUrl'>]-?: NonNullable<AppSettings[name]> } = {
    theme: 'dark',
    language: 'en',
    homeHostViewMode: 'list',
    globalTerminalThemeId: 'dolssh-light',
    localTerminalThemeId: 'night-owl',
    // 기본 글꼴은 운영체제마다 다르다. 어느 쪽과도 다른 것을 쓴다.
    terminalFontFamily: 'fira-code',
    terminalFontSize: 16,
    terminalScrollbackLines: 8000,
    terminalLineHeight: 1.5,
    terminalLetterSpacing: 1,
    terminalMinimumContrastRatio: 7,
    terminalAltIsMeta: true,
    terminalWebglEnabled: false,
    terminalAutocompleteEnabled: false,
    sftpBrowserColumnWidths: { ...DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS, name: 420 },
    sftpConflictPolicy: 'overwrite',
    sftpPreserveMtime: false,
    sftpPreservePermissions: true,
    editorMaxFileSizeMB: 20,
    sessionReplayRetentionCount: 200,
    commandNotificationsEnabled: false,
    commandNotificationThresholdSeconds: 45,
    commandNotificationOnlyWhenUnfocused: false,
    commandNotificationOnFailure: true,
    commandNotificationSound: true,
    hostMetricsEnabled: false,
    autoReconnectEnabled: false,
    autoReconnectMaxAttempts: 25,
    autoReconnectBaseDelayMs: 2000,
    autoReconnectMaxDelayMs: 20000,
    tmuxPrefixKey: 'C-a',
    subshellReinjectEnabled: false,
    subshellReinjectPatterns: ['^enter-box'],
    ai: { enabled: true, providerId: 'anthropic', baseUrl: 'https://ai.example.com/v1', model: 'm', temperature: 0.5, contextTokens: 64000 },
    serverUrlOverride: 'https://sync.example.com',
    tailnetHostname: 'my-mac',
    rdpMonitorsByHostId: { h: [{ id: 1, label: 'A', width: 1920, height: 1080 }] },
    rdpDrivesByHostId: { h: [{ path: '/Users/me/docs', readOnly: true }] },
    // 배포판이 아니면 켜져 있다.
    developerMode: false,
    dismissedUpdateVersion: '9.9.9',
  };

  it.each(Object.entries(CHANGED))('%s — 바꾸면 저장되고, 앱을 다시 켜도 남는다', (name, value) => {
    const { settings, vaults } = openSettings();
    const read = (from: SettingsRepository) => from.get()[name as keyof AppSettings];
    expect(read(settings)).not.toEqual(value);
    settings.update({ [name]: value });
    expect(read(settings)).toEqual(value);
    resetDesktopStateStorageForTests();
    expect(read(new SettingsRepository(config as never, vaults.personal.settings))).toEqual(value);
  });

  it('UI 언어 선택을 저장한다', () => {
    const { settings } = openSettings();

    // 기본값은 시스템 언어 따르기.
    expect(settings.get().language).toBe('system');

    expect(settings.update({ language: 'en' }).language).toBe('en');
    expect(settings.get().language).toBe('en');

    expect(settings.update({ language: 'system' }).language).toBe('system');
    expect(settings.get().language).toBe('system');
  });

  it('persists a login server override and resolves the effective server URL', () => {
    const { settings } = openSettings();

    expect(settings.get().serverUrl).toBe('https://bundled.example.com');
    expect(settings.get().serverUrlOverride).toBeNull();
    expect(settings.get().terminalScrollbackLines).toBe(5000);
    expect(settings.get().terminalWebglEnabled).toBe(true);

    const updated = settings.update({
      serverUrlOverride: 'https://custom.example.com',
      terminalScrollbackLines: 99999,
      terminalLineHeight: 2.5,
      terminalLetterSpacing: -10,
      terminalMinimumContrastRatio: 99,
      terminalAltIsMeta: true,
      terminalWebglEnabled: false
    });

    expect(updated.serverUrl).toBe('https://custom.example.com');
    expect(updated.serverUrlOverride).toBe('https://custom.example.com');
    expect(updated.terminalScrollbackLines).toBe(25000);
    expect(updated.terminalLineHeight).toBe(2);
    expect(updated.terminalLetterSpacing).toBe(0);
    expect(updated.terminalMinimumContrastRatio).toBe(21);
    expect(updated.terminalAltIsMeta).toBe(true);
    expect(updated.terminalWebglEnabled).toBe(false);

    const reset = settings.update({
      serverUrlOverride: null,
      terminalScrollbackLines: 800,
      terminalLineHeight: 0.5,
      terminalLetterSpacing: 99,
      terminalMinimumContrastRatio: 0,
      terminalAltIsMeta: false,
      terminalWebglEnabled: true
    });

    expect(reset.serverUrl).toBe('https://bundled.example.com');
    expect(reset.serverUrlOverride).toBeNull();
    expect(reset.terminalScrollbackLines).toBe(1000);
    expect(reset.terminalLineHeight).toBe(1);
    expect(reset.terminalLetterSpacing).toBe(2);
    expect(reset.terminalMinimumContrastRatio).toBe(1);
    expect(reset.terminalAltIsMeta).toBe(false);
    expect(reset.terminalWebglEnabled).toBe(true);

    // 인위적 하한을 없앴으므로 작은 값도 그대로 저장된다(0/음수만 자연 하한 1로).
    const smallValue = settings.update({
      sessionReplayRetentionCount: 2,
    });
    expect(smallValue.sessionReplayRetentionCount).toBe(2);

    const clampedFloor = settings.update({
      sessionReplayRetentionCount: 0,
    });
    expect(clampedFloor.sessionReplayRetentionCount).toBe(1);

    // 상한은 안전상 유지된다.
    const clampedHigh = settings.update({
      sessionReplayRetentionCount: 50000,
    });
    expect(clampedHigh.sessionReplayRetentionCount).toBe(10000);
  });

  it('터미널 테마는 계정을 따라다닌다 — 개인 볼트에 두고, 받은 것도 보인다', () => {
    const { settings, vaults } = openSettings();
    expect(settings.update({ globalTerminalThemeId: 'system' }).globalTerminalThemeId).toBe('system');
    expect(vaults.personal.settings.terminalTheme).toBe('system');
    vaults.personal.settings.setTerminalTheme('night-owl');
    expect(settings.get().globalTerminalThemeId).toBe('night-owl');
  });

  it('로컬 터미널 팔레트를 저장하고 해제까지 구분한다', () => {
    const { settings } = openSettings();

    expect(settings.update({ localTerminalThemeId: 'kanagawa-wave' }).localTerminalThemeId).toBe(
      'kanagawa-wave'
    );
    expect(settings.get().localTerminalThemeId).toBe('kanagawa-wave');

    // 다른 설정을 건드려도 살아 있어야 한다 — 기기 로컬 값을 되돌리는 갈래가 이 필드를 빼먹으면
    // 여기서 null 로 돌아간다.
    settings.update({ theme: 'dark' });
    expect(settings.get().localTerminalThemeId).toBe('kanagawa-wave');

    // null 은 "전역을 따른다" 다.
    expect(settings.update({ localTerminalThemeId: null }).localTerminalThemeId).toBeNull();
  });

  it('persists shared SFTP browser column widths and clamps them to minimums', () => {
    const { settings } = openSettings();

    const updated = settings.update({
      sftpBrowserColumnWidths: {
        name: 420,
        dateModified: 120,
        size: 70,
        kind: 140
      }
    });

    expect(updated.sftpBrowserColumnWidths).toEqual({
      name: 420,
      dateModified: 140,
      size: 72,
      kind: 140
    });
    expect(settings.get().sftpBrowserColumnWidths).toEqual({
      name: 420,
      dateModified: 140,
      size: 72,
      kind: 140
    });
  });

  it('persists the home host view mode locally and ignores invalid updates', () => {
    const { settings } = openSettings();

    expect(settings.get().homeHostViewMode).toBe('grid');

    const updated = settings.update({ homeHostViewMode: 'list' });
    expect(updated.homeHostViewMode).toBe('list');
    expect(settings.get().homeHostViewMode).toBe('list');

    const invalid = settings.update({ homeHostViewMode: 'table' as never });
    expect(invalid.homeHostViewMode).toBe('list');
  });

  it('restores missing or invalid SFTP browser widths from the stored state file', () => {
    const { settings } = openSettings({
      schemaVersion: 1,
      settings: {
        theme: 'system',
        sftpBrowserColumnWidths: {
          name: 512,
          dateModified: 'bad',
          size: null,
          kind: 48
        },
        sessionReplayRetentionCount: 100,
        serverUrlOverride: null,
        updatedAt: '2026-03-26T00:00:00.000Z'
      }
    });

    expect(settings.get().sftpBrowserColumnWidths).toEqual({
      ...DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS,
      name: 512,
      kind: 72
    });
  });

  it('restores invalid persisted home host view mode to grid', () => {
    const { settings } = openSettings({
      schemaVersion: 1,
      settings: {
        theme: 'system',
        homeHostViewMode: 'table',
        sftpBrowserColumnWidths: { ...DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS },
        sessionReplayRetentionCount: 100,
        serverUrlOverride: null,
        updatedAt: '2026-03-26T00:00:00.000Z'
      }
    });

    expect(settings.get().homeHostViewMode).toBe('grid');
  });

  it('지운 호스트에 대해 이 기기에서 골라 둔 것만 버린다', () => {
    const { settings } = openSettings();
    const drive = { path: '/Users/me/docs', readOnly: null };
    settings.update({
      rdpDrivesByHostId: { gone: [drive], kept: [drive] },
      rdpMonitorsByHostId: { gone: [{ id: 1, label: 'A', width: 1, height: 1 }] } as never,
    });
    settings.forgetHosts(['gone', '없던 것']);
    expect(settings.get()).toMatchObject({ rdpDrivesByHostId: { kept: [drive] }, rdpMonitorsByHostId: {} });
    expect(settings.get().rdpDrivesByHostId).not.toHaveProperty('gone');
  });
});
