import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  powerMonitor,
  screen,
  type MenuItemConstructorOptions,
} from 'electron';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { registerExternalMcp } from './ipc/external-mcp';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { PERSONAL_VAULT_ID, VaultLogs, type DesktopWindowLaunchIntent } from '@shared';
import { ActivityLogRepository } from './activity-log-repository';
import { AI_STORED_KEY_SECRET_ACCOUNTS } from './ai-service';
import { prepareWindowZoom, stepAppZoom } from './app-zoom';
import {
  migrateLocalOnlyHistoryInto,
  resolveLocalHistoryScope,
} from './local-history-scope';
import { DesktopConfigService } from './app-config';
import { AuthService } from './auth-service';
import { AwsService } from './aws-service';
import { AwsSsmTunnelService } from './aws-ssm-tunnel-service';
import { ipcChannels } from '../common/ipc-channels';
import { wireWindowStateEvents } from './window-state';
import { APP_LOCALE_QUERY_PARAM } from '../common/i18n/locale';
import { CoreManager } from './core-manager';
import { getMainLocale, initMainI18n, onMainLocaleChanged, t } from './i18n';
import { registerIpcHandlers } from './ipc';
import { RdpManager } from './rdp-manager';
import { VncManager } from './vnc-manager';
import {
  collectActiveDnsOverrideEntriesAcrossVaults,
  HostsOverrideManager,
  listStaticDnsOverrideIds,
} from './hosts-override-manager';
import { OpenSshImportService } from './openssh-import-service';
import { isSecureStorageUsable, SecretStore } from './secret-store';
import { SessionShareService } from './session-share-service';
import { SessionReplayService } from './session-replay-service';
import { SettingsRepository } from './settings-repository';
import { SyncService } from './sync-service';
import { createDesktopServerInfoReader } from './server-info';
import { TeamApi } from './team-api';
import { TeamService } from './team-service';
import { adoptFormerLogs } from './former-logs';
import { localDeviceName } from './local-device-name';
import { LogFiles } from './log-files';
import { ReplayBackfill } from './replay-backfill';
import { getDesktopStateStorage } from './state-storage';
import { TeamReplayUploads } from './team-replay-uploads';
import { TeamReplayCache } from './team-replay-cache';
import { TeamReplayViewer } from './team-replay-viewer';
import { createWorkerScanHost, resolveReplayScanWorkerPath } from './replay-scan-host';
import { getTeamInviteInbox } from './team-invite-inbox';
import { downloadCodexAhead } from './ai/codex-app-server';
import { classifyProtocolUrl, findProtocolUrl } from './protocol-links';
import { vaultsSaved } from './vault-history';
import { createDesktopVaults } from './vaults';
import { matchCloseActiveTab, matchTabCommand } from './tab-shortcuts';
import {
  forgetRdpKeyboardCapture,
  isRdpKeyboardCaptureActive,
} from './rdp-keyboard-capture';
import { TermiusImportService } from './termius-import-service';
import { UpdateService } from './update-service';
import { NotificationService } from './notification-service';
import { registerNotificationsIpcHandlers } from './ipc/notifications';
import { WarpgateService } from './warpgate-service';
import { XshellImportService } from './xshell-import-service';
import { openedByAgent, refusedDebugSwitch, shouldRequestSingleInstanceLock } from './app-runtime-policy';
import { termiusHelperArgs } from './termius-helper-args';
import { installRendererRecovery } from './renderer-recovery';
import { logMessage, type ActivityLogMessage } from './activity-log-message';
import { createActivityLogObserver, createActivityLogsChangedNotifier } from './activity-log-observer';
import { closeTeamConnections } from './team-connections';
import { closeInterruptedSessions } from './interrupted-sessions';

// electron-builder.config.cjs 의 appId 와 반드시 같아야 한다 —
// main.app-user-model-id.test.ts 가 두 값을 비교해 고정한다.
const WINDOWS_APP_USER_MODEL_ID = 'com.doldolma.dolgate';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const TERMIUS_HELPER_FLAG = '--dolssh-termius-helper';
/** 서버에 오래 닿지 못할 때 볼트마다 쌓아 두는 로그의 크기. 넘으면 오래된 것부터 버린다. */
const LOG_QUEUE_BYTES = 4 * 1024 * 1024;

// 배포한 앱은 디버깅 스위치(--remote-debugging-port 등)로 띄우면 아무것도 하지 않고 끝낸다 — 같은 사용자의
// 아무 프로그램이나 그것으로 붙어 Dolgate 를 부릴 수 있다(app-runtime-policy.ts).
const refusedSwitch = refusedDebugSwitch({
  isPackaged: app.isPackaged,
  smokePackage: __DOLSSH_SMOKE_PACKAGE__,
  hasSwitch: (name) => app.commandLine.hasSwitch(name)
});
if (refusedSwitch) {
  process.stderr.write(`Dolgate does not start with --${refusedSwitch}.\n`);
  app.exit(1);
  process.exit(1);
}

const userDataOverride = process.env.DOLSSH_USER_DATA_DIR?.trim();
if (userDataOverride) {
  app.setPath('userData', path.resolve(userDataOverride));
}

// dev 전용: vite 가 `?v=` 버전 쿼리 모듈을 immutable(1년) 캐시로 내려주는데, Electron 의
// 디스크 캐시가 이를 앱 재시작 후에도 재사용해 "코드는 고쳤는데 창은 옛 모듈" 상태가
// 될 수 있다(모듈 로드 크래시가 캐시되면 빈 화면으로 고착). dev 에서는 HTTP 캐시를
// 통째로 꺼서 이 클래스의 문제를 원천 차단한다. 패키징 앱에는 영향이 없다.
if (!app.isPackaged) {
  app.commandLine.appendSwitch('disable-http-cache');
}

// 탭을 가진 워크스페이스 창들. Cmd+W 가 "탭 닫기"인 건 여기서만이고, 리플레이처럼 탭이
// 없는 보조 창에서는 창 자체를 닫아야 한다(안 그러면 아무 일도 일어나지 않는다 — 보조 창의
// 렌더러는 closeActiveTab 을 처리하지 않는다).
const workspaceWindowIds = new Set<number>();

// Cmd+W 를 "창 닫기"가 아니라 "현재 탭 닫기"(크롬식)로 바꾸기 위해 커스텀 메뉴를 쓴다.
// 기본 메뉴엔 Window>Close(Cmd+W, 창 닫기)가 있어 이를 대체해야 한다. 표준 역할
// (앱/편집/보기 — 복사·붙여넣기·종료 등)은 그대로 유지한다. Cmd+Shift+W 가 창 닫기.
function installApplicationMenu(openNewWindow: () => void): void {
  const isMac = process.platform === 'darwin';
  const sendTabCommand = (payload: import('@shared').TabCommandPayload) => {
    BrowserWindow.getFocusedWindow()?.webContents.send(
      ipcChannels.window.tabCommand,
      payload,
    );
  };
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: t('menu.file'),
      submenu: [
        {
          // id 는 RDP 화면이 키보드를 쥔 동안 비활성화하기 위한 것이다
          // (rdp-keyboard-capture.ts). macOS 는 Cmd 를 원격 Ctrl 로 옮기므로 Cmd+N 이 원격의
          // 새 문서/창이 되어야 한다.
          id: 'window-new',
          label: t('menu.newWindow'),
          accelerator: 'CmdOrCtrl+N',
          click: openNewWindow,
        },
        ...(!isMac
          ? [{ type: 'separator' as const }, { role: 'quit' as const }]
          : []),
      ],
    },
    { role: 'editMenu' },
    {
      label: t('menu.view'),
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        // 배율은 기본 롤(zoomIn/zoomOut/resetZoom)을 쓰지 않는다 — 단계를 제한하고, 바뀐 값을
        // 상단바에 알려 줘야 하기 때문이다(app-zoom.ts). id 는 RDP 가 키보드를 쥔 동안
        // 비활성화하기 위한 것이다.
        {
          id: 'view-zoom-reset',
          label: t('menu.actualSize'),
          accelerator: 'CmdOrCtrl+0',
          click: () => stepAppZoom(0),
        },
        {
          id: 'view-zoom-in',
          label: t('menu.zoomIn'),
          accelerator: 'CmdOrCtrl+Plus',
          click: () => stepAppZoom(1),
        },
        // 시프트 없이 누르는 `Cmd+=` 도 확대다. 메뉴에 같은 항목을 두 번 보일 수는 없으니
        // 감춰 두고 단축키만 받는다(감춘 항목도 accelerator 는 살아 있다).
        {
          id: 'view-zoom-in-equal',
          label: t('menu.zoomIn'),
          accelerator: 'CmdOrCtrl+=',
          visible: false,
          click: () => stepAppZoom(1),
        },
        {
          id: 'view-zoom-out',
          label: t('menu.zoomOut'),
          accelerator: 'CmdOrCtrl+-',
          click: () => stepAppZoom(-1),
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: t('menu.tabs'),
      submenu: [
        // 이 묶음의 id 는 전부 rdp-keyboard-capture.ts 가 비활성화 대상으로 쓴다.
        {
          id: 'tab-next',
          label: t('menu.nextTab'),
          accelerator: isMac ? 'Cmd+Alt+Right' : 'Ctrl+Tab',
          click: () => sendTabCommand({ kind: 'next' }),
        },
        {
          id: 'tab-prev',
          label: t('menu.prevTab'),
          accelerator: isMac ? 'Cmd+Alt+Left' : 'Ctrl+Shift+Tab',
          click: () => sendTabCommand({ kind: 'prev' }),
        },
        { type: 'separator' as const },
        ...Array.from({ length: 8 }, (_unused, i) => ({
          id: `tab-index-${i}`,
          label: t('menu.nthTab', { index: i + 1 }),
          accelerator: `CmdOrCtrl+${i + 1}`,
          click: () => sendTabCommand({ kind: 'index' as const, index: i + 1 }),
        })),
        {
          id: 'tab-last',
          label: t('menu.lastTab'),
          accelerator: 'CmdOrCtrl+9',
          click: () => sendTabCommand({ kind: 'last' }),
        },
        { type: 'separator' as const },
        {
          id: 'tab-reopen',
          label: t('menu.reopenClosedTab'),
          accelerator: 'CmdOrCtrl+Shift+T',
          click: () => sendTabCommand({ kind: 'reopen' }),
        },
      ],
    },
    {
      label: t('menu.window'),
      submenu: [
        { role: 'minimize' },
        ...(isMac ? [{ role: 'zoom' as const }] : []),
        { type: 'separator' as const },
        {
          id: 'tab-close',
          label: t('menu.closeTab'),
          accelerator: 'CmdOrCtrl+W',
          click: () => {
            const focused = BrowserWindow.getFocusedWindow();
            if (!focused) {
              return;
            }
            if (!workspaceWindowIds.has(focused.id)) {
              focused.close();
              return;
            }
            focused.webContents.send(ipcChannels.window.closeActiveTab);
          },
        },
        { label: t('menu.closeWindow'), accelerator: 'CmdOrCtrl+Shift+W', role: 'close' },
        ...(isMac
          ? [{ type: 'separator' as const }, { role: 'front' as const }]
          : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// 창 아이콘. AppUserModelID 로 바로가기를 찾지 못하면 작업표시줄이 이 창 아이콘을 쓰는데,
// 지정하지 않으면 Electron 기본 아이콘이 뜬다.
//
// build/icons 는 패키징에 포함되지 않으므로 assets/icons 의 사본을 쓴다 — assets 는 forge
// extraResources 이고, 릴리스는 electron-builder --prepackaged 로 그 산출물을 감싼다.
function resolveAppIconPath(): string {
  const filename = process.platform === 'win32' ? 'dolssh.ico' : 'dolssh-256.png';
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'assets', 'icons', filename);
  }

  return path.resolve(__dirname, '../../assets/icons', filename);
}

function resolveTermiusHelperAssetPath(filename: string): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'assets', 'termius', filename);
  }

  return path.resolve(__dirname, '../../assets/termius', filename);
}

async function runTermiusHelperProcess(argv: string[]): Promise<void> {
  // 결과 파일과 앱에 든 탐색 페이지만 받는다(termius-helper-args.ts).
  const helperArgv = termiusHelperArgs(argv, resolveTermiusHelperAssetPath('termius-probe.html'));
  const helperScript = resolveTermiusHelperAssetPath('termius-helper.cjs');
  const helperModule = require(helperScript) as {
    runTermiusHelper?: (helperArgv?: string[]) => Promise<void>;
  };

  if (typeof helperModule.runTermiusHelper !== 'function') {
    throw new Error(`Termius helper entrypoint was not found: ${helperScript}`);
  }

  await helperModule.runTermiusHelper(helperArgv);
}

// main 프로세스에서 공유하는 런타임 인스턴스들이다.
const termiusHelperArgIndex = process.argv.indexOf(TERMIUS_HELPER_FLAG);

if (termiusHelperArgIndex >= 0) {
  void runTermiusHelperProcess(process.argv.slice(termiusHelperArgIndex + 1)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    app.exit(1);
  });
} else {
  // 볼트 — 비어 있는 채로 만들고, 앱이 준비되면 저장해 둔 것을 연다(아래 whenReady).
  const { vaults, open: openVaults } = createDesktopVaults();
  const desktopConfigService = new DesktopConfigService();
  const settingsRepository = new SettingsRepository(desktopConfigService, vaults.personal.settings);
  const activityLogRepository = new ActivityLogRepository();
  const secretStore = new SecretStore();
  const awsService = new AwsService(vaults);
  const awsSsmTunnelService = new AwsSsmTunnelService();
  const warpgateService = new WarpgateService(secretStore);
  const termiusImportService = new TermiusImportService();
  const opensshImportService = new OpenSshImportService();
  const xshellImportService = new XshellImportService(() => app.getPath('documents'));
  const appendActivityLog = (entry: {
    level: 'info' | 'warn' | 'error';
    category: 'session' | 'audit';
    message: string;
    messageKey?: string;
    messageParams?: Record<string, unknown> | null;
    metadata?: Record<string, unknown> | null;
  }) => {
    // 키가 실려 온 로그는 키까지 저장해 화면이 현재 언어로 다시 그릴 수 있게 한다.
    const message: string | ActivityLogMessage = entry.messageKey
      ? {
          message: entry.message,
          messageKey: entry.messageKey,
          messageParams: entry.messageParams ?? null
        }
      : entry.message;
    activityLogRepository.append(entry.level, entry.category, message, entry.metadata ?? null);
  };
  const upsertActivityLog = (record: import('@shared').ActivityLogRecord) => {
    activityLogRepository.upsert(record);
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(ipcChannels.logs.changed);
      }
    }
  };
  const authService = new AuthService(secretStore, desktopConfigService, settingsRepository, appendActivityLog);
  // 서버 정보(/api/info)는 앱에서 한 곳이 읽는다 — 로그인과 동기화를 시작할 때 새로 읽고, 팀 동기화·팀 기록이 그 값을 함께 쓴다.
  const serverInfo = createDesktopServerInfoReader();
  authService.setServerInfoReader(serverInfo);
  const coreManager = new CoreManager(
    (entry) => {
      appendActivityLog(entry);
    },
    upsertActivityLog,
  );
  // RDP 는 별도 사이드카(services/rdp-core)를 쓰므로 CoreManager 와 독립적이다.
  const rdpManager = new RdpManager({
    getWindows: () => BrowserWindow.getAllWindows(),
    // SSH 세션과 같은 로그 저장소를 쓴다 — RDP 연결도 로그 화면·최근 접속에 함께 보인다.
    upsertLogRecord: upsertActivityLog,
  });

  // VNC 도 별도 사이드카(services/vnc-core)다. RDP 와 같은 이유로 CoreManager 와 독립적이다.
  const vncManager = new VncManager({
    getWindows: () => BrowserWindow.getAllWindows(),
    // RDP·SSH 와 같은 로그 저장소를 쓴다 — VNC 연결도 로그 화면과 **최근 접속 시각**에 함께 보인다.
    upsertLogRecord: upsertActivityLog,
  });

  // 화면 프로세스가 죽은 창은 그 자리에서 다시 불러온다 — 까만 창에 갇히지 않게(renderer-recovery.ts). 재생·공유 채팅·
  // 모니터 창도 같다. 새 화면이 되찾지 못하는 것(RDP·VNC 세션, SFTP, 컨테이너)은 먼저 놓는다. 터미널 세션은 남겨 둔다 —
  // 새 화면이 탭으로 되찾는다.
  app.on('browser-window-created', (_event, window) => {
    const windowId = window.id;
    // 창을 새로고침해도 RDP·VNC 세션은 놓는다 — 탭만 사라지고 창을 닫을 때까지 원격에 붙어 있었다.
    const releaseRemoteScreens = (webContentsId: number) => {
      rdpManager.forgetWatcher(webContentsId);
      rdpManager.disconnectSessionsOwnedBy(webContentsId);
      vncManager.forgetWatcher(webContentsId);
      vncManager.disconnectSessionsOwnedBy(webContentsId);
      // 원격 화면에 포커스를 둔 채였으면 blur 가 오지 않는다. 지우지 않으면 앱 단축키가 죽은 채로 남는다.
      forgetRdpKeyboardCapture(windowId);
    };
    installRendererRecovery(window, {
      release: (webContentsId) => {
        releaseRemoteScreens(webContentsId);
        coreManager.releaseRendererResources(webContentsId);
      },
      releaseOnReload: releaseRemoteScreens,
      onGone: ({ reason, exitCode }, outcome) => {
        appendActivityLog({
          level: outcome === 'reloaded' ? 'warn' : 'error',
          category: 'audit',
          ...logMessage(outcome === 'reloaded' ? 'mainApp.rendererReloaded' : 'mainApp.rendererGaveUp'),
          metadata: { reason, exitCode },
        });
      },
    });
  });

  awsSsmTunnelService.setInProcessBackend({
    shouldUse: () => awsService.shouldUseInProcessSsm(),
    start: (input) =>
      coreManager.startSsmTunnel({
        ruleId: input.runtimeId,
        profileName: input.profileName,
        region: input.region,
        targetType: "instance",
        targetId: input.instanceId,
        bindAddress: input.bindAddress,
        bindPort: input.bindPort,
        targetKind: "instance-port",
        targetPort: input.targetPort,
      }),
    stop: (runtimeId) => coreManager.stopSsmTunnel(runtimeId),
  });
  const hostsOverrideManager = new HostsOverrideManager();
  const sessionShareService = new SessionShareService(authService, coreManager);
  const sessionReplayService = new SessionReplayService(settingsRepository, coreManager);
  // 녹화가 보존 한도로 prune되거나(또는 로그인 시 재조정) 하면, 더 이상 파일이 없는 세션 로그의
  // hasReplay를 꺼서 "Replay 버튼은 뜨는데 눌러도 무반응"이던 문제를 막는다. 변경분은 렌더러에
  // 통지해 버튼이 즉시 사라지게 한다.
  const reconcileReplayLogFlags = () => {
    const changed = activityLogRepository.reconcileReplayFlags(
      sessionReplayService.listExistingRecordingIds(),
    );
    if (changed === 0) {
      return;
    }
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(ipcChannels.logs.changed);
      }
    }
  };
  sessionReplayService.setOnRecordingsPruned(reconcileReplayLogFlags);
  const updateService = new UpdateService(settingsRepository);
  const notificationService = new NotificationService();
  let isQuitting = false;
  let pendingAuthCallbackUrl: string | null = null;
  const launchIntentsByWindowId = new Map<number, DesktopWindowLaunchIntent>();

  const broadcast = (channel: string) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(channel);
      }
    }
  };
  const broadcastWorkspaceChanged = () => broadcast(ipcChannels.bootstrap.workspaceChanged);

  const teamApi = new TeamApi(authService);
  // 볼트의 로그 — 이 기기의 활동 기록에 쓰인 것이 그 볼트의 로그에도 들어가 동기화된다.
  const vaultLogs = new VaultLogs({
    vaults,
    device: {
      id: getDesktopStateStorage().getOrCreateClientInstallationId(randomUUID),
      name: localDeviceName(),
      platform: process.platform,
    },
    records: () => activityLogRepository.list(),
    queueBytes: LOG_QUEUE_BYTES,
  });
  vaultLogs.onChange((vaultId, part) => {
    if (vaultId === PERSONAL_VAULT_ID && part === 'received') {
      broadcast(ipcChannels.logs.changed);
      broadcast(ipcChannels.personalHistory.changed);
    }
  });
  // 쓴 기록마다 — 화면에 알리고(잇따라 쓰면 모아 한 번), 그 볼트의 로그에 넣는다.
  const activityLogsChanged = createActivityLogsChangedNotifier(() => broadcast(ipcChannels.logs.changed));
  activityLogRepository.setObserver(
    createActivityLogObserver({
      notifyChanged: () => activityLogsChanged.notify(),
      mirror: (record) => vaultLogs.note(record),
    }),
  );
  // 녹화 올리기 — 팀 호스트 세션의 녹화를 세션 동안 구간마다 팀에, 켜 두었으면 개인 녹화를 개인 볼트에 보낸다. 명령 목록·스냅샷 훑기는 작업
  // 스레드에서 돈다. 둘이 한 길로 가, 세션과 나눠 쓰는 대역폭이 요청 하나 몫이다.
  const teamReplayUploads: TeamReplayUploads = new TeamReplayUploads({
    api: teamApi,
    getHistoryLimits: (_access, vaultId) => syncService.replayLimits(vaultId),
    openTeamAccess: (vaultId) =>
      vaultId === PERSONAL_VAULT_ID && !vaultLogs.sendsPersonal ? null : syncService.openVaultAccess(vaultId),
    scanHost: createWorkerScanHost(resolveReplayScanWorkerPath(__dirname)),
    isRecordingActive: (recordingId) => sessionReplayService.isRecordingActive(recordingId),
    onTruncated: ({ recordingId, teamId, startMeta }) => {
      activityLogRepository.append(
        'warn',
        'session',
        logMessage(teamId === PERSONAL_VAULT_ID ? 'personalHistory.replayTruncated' : 'teamReplay.truncated', {
          host: startMeta.hostLabel,
        }),
        { hostId: startMeta.hostId, sessionId: startMeta.sessionId, recordingId },
      );
    },
    onFinished: ({ backfill }) => backfill && advanceReplayBackfill(),
  });
  sessionReplayService.attachTeamUploads(teamReplayUploads);
  sessionReplayService.setPersonalUploads(() => vaultLogs.sendsPersonal);
  const replayBackfill: ReplayBackfill = new ReplayBackfill({
    uploads: teamReplayUploads,
    recordings: () => sessionReplayService.listFinishedRecordings(),
    isPersonal: (hostId) => vaults.scopeOfHost(hostId).id === PERSONAL_VAULT_ID,
    epoch: () => (vaultLogs.sendsPersonal ? (syncService.openVaultAccess(PERSONAL_VAULT_ID)?.lease.vaultEpoch ?? null) : null),
    limits: () => syncService.replayLimits(PERSONAL_VAULT_ID),
    statuses: (recordingIds) => syncService.replayStatuses(PERSONAL_VAULT_ID, recordingIds),
  });
  const advanceReplayBackfill = () => {
    void replayBackfill.advance().catch((error: unknown) => console.warn('[replays] could not upload earlier recordings; trying again later', error));
  };
  // 서버의 녹화 보기 — 보는 만큼만 받고, 받은 것은 잠긴 채 캐시에 둔다.
  const teamReplayViewer = new TeamReplayViewer({
    api: teamApi,
    openTeamAccess: (vaultId) => syncService.openVaultAccess(vaultId),
    cache: new TeamReplayCache(),
  });
  sessionReplayService.attachTeamViewer(teamReplayViewer);
  // 계정의 로그와 녹화는 그 계정의 기록 폴더에 둔다. 계정 없이 쓰는 자리의 기록은 이 기기에만 있어 열 것이 없다.
  let historyDirectory: string | null = null;
  const closeHistory = ({ forgetReceived = false, purge = false } = {}) => {
    vaultLogs.close({ forgetReceived });
    replayBackfill.close();
    teamReplayUploads.deactivate();
    teamReplayViewer.deactivate();
    if (purge && historyDirectory) {
      for (const name of ['logs', 'team-history']) {
        rmSync(path.join(historyDirectory, name), { recursive: true, force: true });
      }
    }
    historyDirectory = null;
  };
  const openHistory = (directoryPath: string) => {
    if (directoryPath === historyDirectory) {
      return;
    }
    closeHistory();
    historyDirectory = directoryPath;
    const logFiles = new LogFiles(path.join(directoryPath, 'logs'));
    const uploadedEpoch = adoptFormerLogs(directoryPath, logFiles, vaultLogs.device!.id);
    vaultLogs.open(logFiles);
    const replayDirectory = path.join(directoryPath, 'team-history');
    teamReplayUploads.activate(replayDirectory);
    teamReplayViewer.activate(replayDirectory);
    replayBackfill.open(replayDirectory, uploadedEpoch);
  };

  const refreshVaultFiles = () => {
    // 볼트의 것을 펼쳐 둔 곳 — 코어의 tailnet, AWS 설정 파일, hosts 파일 — 을 지금 볼트에 맞춘다.
    coreManager.pushTailnetConfigs();
    void awsService.materializeManagedProfiles().catch(() => undefined);
    void rewriteDnsOverridesForCurrentState().catch(() => undefined);
  };
  const syncService: SyncService = new SyncService({
    auth: authService,
    vaults,
    logs: vaultLogs,
    serverInfo,
    finishJoin: (teamId) => teamService.finishJoin(teamId),
    onTeamRemoved: (teamId, hostIds) => {
      // 팀 볼트를 지우기 직전이다 — 그 팀 호스트의 열린 연결을 닫는다(빠진 사람의 접근을 바로 끊는다). 로그아웃이면 이미
      // 다 닫혀 닫을 것이 없다.
      closeTeamConnections(
        vaults.getTeam(teamId)?.team.name ?? teamId,
        hostIds,
        [
          { close: (hostIds, notice) => coreManager.closeHostConnections(hostIds, notice) },
          { close: (hostIds, notice) => rdpManager.closeHostSessions(hostIds, notice) },
          { close: (hostIds, notice) => vncManager.closeHostSessions(hostIds, notice) },
        ],
        (message, metadata) => activityLogRepository.append('warn', 'audit', message, metadata),
      );
      teamReplayUploads.forgetTeam(teamId);
      teamReplayViewer.forgetTeam(teamId);
      void teamService.forgetJoin(teamId);
    },
    onTeamsChanged: () => {
      // 팀이 열렸을 수 있다 — 기다리던 녹화를 보내 본다.
      teamReplayUploads.kick();
      refreshVaultFiles();
      broadcastWorkspaceChanged();
      broadcast(ipcChannels.teams.changed);
    },
    onIdle: advanceReplayBackfill,
  });
  const teamService: TeamService = new TeamService({
    auth: authService,
    vaults,
    sync: syncService,
    secretStore,
    serverInfo,
    api: teamApi,
    serverUrl: () => authService.getServerUrl(),
  });
  vaults.onChange(({ records, from }) => {
    const changed = (...kinds: string[]) => records.some(({ kind }) => kinds.includes(kind));
    if (changed('historySettings')) {
      if (vaultLogs.sendsPersonal) {
        teamReplayUploads.kick();
      } else {
        teamReplayUploads.forgetTeam(PERSONAL_VAULT_ID);
        replayBackfill.reset();
      }
      broadcast(ipcChannels.personalHistory.changed);
    }
    if (from === 'device') {
      // 이 기기에서 고친 것은 고친 곳이 나머지를 맞추고 알린다. 지운 호스트의 이 기기 설정만 여기서 버린다.
      settingsRepository.forgetHosts(
        records.flatMap(({ kind, id }) => (kind === 'hosts' && !vaults.getHost(id) ? id : [])),
      );
      return;
    }
    if (changed('tailnets', 'awsProfiles', 'dnsOverrides', 'portForwards')) {
      refreshVaultFiles();
    }
    // 이력만 바뀐 것은 화면에 보일 것이 없다.
    if (records.some(({ kind }) => kind !== 'changes')) {
      broadcastWorkspaceChanged();
    }
  });

  // 브라우저의 링크 페이지가 넘긴 초대 링크 — 작업 창 하나에 알리고 앞으로 가져온다. 그 창이 가져가 참여 카드를
  // 띄운다. 여럿에 알리면 뒤에 있는 창이 먼저 가져가 카드가 안 보이는 곳에 뜰 수 있고, 재생·채팅 창은 카드를
  // 띄우지 않는다. 작업 창이 없으면 다음에 열리는 작업 창이 켤 때 가져간다.
  getTeamInviteInbox().setNotifier(() => {
    const focused = BrowserWindow.getFocusedWindow();
    const target =
      focused && !focused.isDestroyed() && workspaceWindowIds.has(focused.id)
        ? focused
        : BrowserWindow.getAllWindows().find(
            (window) => !window.isDestroyed() && workspaceWindowIds.has(window.id),
          );
    if (!target) {
      return;
    }
    target.webContents.send(ipcChannels.teams.inviteLink);
    if (target.isMinimized()) {
      target.restore();
    }
    target.focus();
  });

  const rewriteDnsOverridesForCurrentState = async () => {
    // 팀 볼트의 덮어쓰기도 함께 적용한다(같은 이름이면 개인 것). 켜 둔 팀 정적 덮어쓰기를 지우지 않는다.
    const dnsVaults = vaults
      .listScopes()
      .map(({ dnsOverrides, portForwards }) => ({ overrides: dnsOverrides.list(), rules: portForwards.list() }));
    hostsOverrideManager.pruneStaticOverrideStates(listStaticDnsOverrideIds(dnsVaults));
    await hostsOverrideManager.rewrite(
      collectActiveDnsOverrideEntriesAcrossVaults(
        dnsVaults,
        coreManager.listPortForwardRuntimes(),
        hostsOverrideManager.getActiveStaticOverrideIds(),
      )
    );
  };
  const restoreDnsOverridesForStartup = async () => {
    const hasStaleManagedBlock = await hostsOverrideManager.hasManagedHostsBlock();
    if (!hasStaleManagedBlock) {
      return;
    }
    hostsOverrideManager.clearStaticOverrideStates();
    await hostsOverrideManager.clear();
  };
  // 로그인 상태로 들어올 때(오프라인·서버 기다리기에서 돌아올 때 포함) 동기화 루프를 다시 띄운다 — 끊긴 동안 멈춰 있었다.
  authService.setOnAuthenticated(() => {
    void syncService.bootstrap();
  });

  authService.setOnSessionActivated((owner) => {
    // 계정으로 들어오는 길이면, 계정 없이 쌓아 둔 기록을 이 계정 자리로 먼저 옮긴다.
    // **범위를 열기 전에** 해야 한다 — 열고 나서 옮기면 이미 읽어 둔 목록에 반영되지 않아
    // 앱을 다시 켤 때까지 보이지 않는다.
    if (owner.kind !== 'local-only') {
      try {
        migrateLocalOnlyHistoryInto(resolveLocalHistoryScope(owner));
      } catch {
        // 옮기지 못해도 로그인은 막지 않는다 — 기록은 로컬 전용 자리에 그대로 남는다.
      }
    }
    activityLogRepository.activate(owner);
    sessionReplayService.activate(owner);
    if (owner.kind === 'local-only') {
      closeHistory();
    } else {
      openHistory(resolveLocalHistoryScope(owner).directoryPath);
    }
    // 앱이 꺼져 끝나지 못한 줄을 닫는다. 로그를 연 뒤라 볼트의 로그에도 끝이 가고, 녹화 올리기를 연 뒤라 다 보내지 않은 녹화를 보존
    // 정리가 지우지 않는다.
    try {
      const { recoveredRecordings } = closeInterruptedSessions({
        logs: activityLogRepository,
        recordings: sessionReplayService,
        startedBeforeMs: Date.now() - process.uptime() * 1000,
      });
      if (recoveredRecordings > 0) {
        // 메타를 채운 녹화도 이제 보존 한도 안에서 센다.
        sessionReplayService.prune();
      }
    } catch (error) {
      console.warn('[activity-log] could not close interrupted sessions', error);
    }
  });

  type PatchedWriteStream = NodeJS.WriteStream & {
    __dolsshWriteGuardInstalled?: boolean;
  };

  function isBrokenPipeError(error: unknown): error is NodeJS.ErrnoException {
    return error instanceof Error && 'code' in error && ((error as NodeJS.ErrnoException).code === 'EIO' || (error as NodeJS.ErrnoException).code === 'EPIPE');
  }

  function installDevStdioWriteGuard(): void {
    if (app.isPackaged) {
      return;
    }

    for (const candidate of [process.stdout, process.stderr] as PatchedWriteStream[]) {
      if (candidate.__dolsshWriteGuardInstalled) {
        continue;
      }
      candidate.__dolsshWriteGuardInstalled = true;

      const originalWrite = candidate.write.bind(candidate);
      candidate.write = ((chunk: unknown, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
        try {
          return originalWrite(chunk as never, encoding as never, callback as never);
        } catch (error) {
          if (isBrokenPipeError(error)) {
            if (typeof encoding === 'function') {
              encoding(null);
            }
            if (typeof callback === 'function') {
              callback(null);
            }
            return false;
          }
          throw error;
        }
      }) as typeof candidate.write;

      candidate.on('error', (error) => {
        if (isBrokenPipeError(error)) {
          return;
        }
        setImmediate(() => {
          throw error;
        });
      });
    }
  }

  async function handleAuthCallbackUrl(rawUrl: string): Promise<void> {
    try {
      await authService.handleCallbackUrl(rawUrl);
    } catch (error) {
      await authService.forceUnauthenticated(error instanceof Error ? error.message : t('auth.browserExchangeFailed'));
    }
  }

  // 에이전트가 앱을 켜며 뒤에 연 창(openedByAgent). 사용자가 한 번 보면 비운다.
  let unseenWindow: BrowserWindow | null = null;
  /**
   * 앞에 있는 프로그램의 입력을 가져가지도, 그 창을 가리지도 않게 창을 보인다. showInactive 는 입력만 그대로 두고 맨 위에
   * 띄우므로(실측), macOS 는 맨 뒤로 보내고(blur 가 그렇게 한다) Windows 는 작업 표시줄로 내린다 — 보인 적 없는 창을 바로
   * 내리면 입력을 가져간다. Linux 는 창 관리자가 입력이 없는 새 창을 뒤에 놓는다.
   */
  const showBehind = (window: BrowserWindow) => {
    window.showInactive();
    if (process.platform === 'darwin') {
      window.blur();
    } else if (process.platform === 'win32') {
      window.minimize();
    }
  };

  async function createWindow(
    launchIntent?: DesktopWindowLaunchIntent,
    inBackground = false,
  ): Promise<BrowserWindow> {
    const sourceWindow = BrowserWindow.getFocusedWindow();
    const sourceBounds = sourceWindow?.getNormalBounds();
    const defaultBounds = { width: 1440, height: 900 };
    const nextBounds = sourceBounds
      ? (() => {
          const display = screen.getDisplayMatching(sourceBounds);
          const width = Math.min(sourceBounds.width, display.workArea.width);
          const height = Math.min(sourceBounds.height, display.workArea.height);
          const x = Math.min(
            Math.max(display.workArea.x, sourceBounds.x + 24),
            display.workArea.x + display.workArea.width - width,
          );
          const y = Math.min(
            Math.max(display.workArea.y, sourceBounds.y + 24),
            display.workArea.y + display.workArea.height - height,
          );
          return { width, height, x, y };
        })()
      : defaultBounds;
    // renderer는 항상 preload를 거쳐서만 시스템 기능을 사용하게 강제한다.
    const window = new BrowserWindow({
      ...nextBounds,
      icon: resolveAppIconPath(),
      minWidth: 1080,
      minHeight: 700,
      show: false,
      // macOS 는 비활성 창의 첫 클릭을 창 활성화에만 쓰고 내용에는 주지 않는다. RDP 세션에서는
      // 그것이 "한 번은 포커스, 한 번은 실제 클릭" 이라는 두 번 클릭으로 나타난다. 창 단위
      // 옵션이라 캔버스만 골라 켤 수 없어서 창 전체에 켠다 — 비활성 상태의 첫 클릭이 버튼에도
      // 그대로 먹는다는 뜻이다(그래서 기본값이 false 다). Windows·Linux 에서는 무시된다.
      acceptFirstMouse: true,
      backgroundColor: '#0d141a',
      ...(process.platform === 'win32' || process.platform === 'linux' ? { frame: false } : {}),
      ...(process.platform === 'darwin'
        ? {
            titleBarStyle: 'hiddenInset' as const,
            // 타이틀바(~48px)에 맞춰 신호등을 세로 중앙으로 내린다.
            trafficLightPosition: { x: 18, y: 16 },
          }
        : {}),
      webPreferences: {
        // forge + vite 출력에서는 main.js와 preload.js가 같은 build 디렉터리에 놓인다.
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        // 창을 내리거나 가려도(macOS) 타이머를 늦추지 않는다. 늦추면 터미널 처리가 초당 1MB 아래로 떨어져
        // 출력 흐름 제어가 그 속도에 묶이고, 백그라운드 빌드와 공유 뷰어가 함께 멈춘다. 숨은 창도 보이는
        // 창과 같은 규칙으로 돈다 — 대가는 숨은 동안의 출력도 그린다는 것(숨겨 둔 창은 보통 출력이 없다).
        backgroundThrottling: false
      }
    });

    workspaceWindowIds.add(window.id);
    // 배율은 기억하지 않는다 — 실수로 눌린 확대가 재시작 뒤까지 남지 않도록(app-zoom.ts).
    prepareWindowZoom(window);
    if (launchIntent) {
      launchIntentsByWindowId.set(window.id, launchIntent);
    }
    window.on('closed', () => {
      workspaceWindowIds.delete(window.id);
      launchIntentsByWindowId.delete(window.id);
      // 캡처를 쥔 채 닫히면 blur 가 오지 않는다. 지우지 않으면 앱 단축키가 영구히 죽는다.
      forgetRdpKeyboardCapture(window.id);
    });

    if (process.platform !== 'darwin') {
      window.setMenuBarVisibility(false);
    }

    // Win/Linux 탭 단축키는 메뉴 accelerator 만으론 안 된다: accelerator 가 렌더러가
    // 소비하지 않은 키에만 발동하는데 xterm 이 Ctrl+Tab 등을 먼저 삼킨다(홈 탭에서만
    // 동작하던 원인). 렌더러 도달 전 단계에서 가로채 탭 명령(이동·재열기·닫기)으로
    // 보낸다. preventDefault 로 이벤트가 소비되므로 남겨둔 메뉴 accelerator 와 이중
    // 발동은 없다.
    if (process.platform !== 'darwin') {
      window.webContents.on('before-input-event', (event, input) => {
        // 원격 화면이 키보드를 쥐고 있으면 아무것도 가로채지 않는다 — 이 단계에서 가져가면 캔버스는
        // 그 키를 아예 못 본다. 메뉴 accelerator 는 캔버스의 preventDefault 가 알아서 막으므로
        // (Win/Linux 는 렌더러가 소비하지 않은 키에만 발동) 여기만 비켜 주면 된다.
        if (isRdpKeyboardCaptureActive(window.id)) {
          return;
        }
        const command = matchTabCommand(input);
        if (command) {
          event.preventDefault();
          window.webContents.send(ipcChannels.window.tabCommand, command);
          return;
        }
        if (matchCloseActiveTab(input)) {
          event.preventDefault();
          window.webContents.send(ipcChannels.window.closeActiveTab);
        }
      });
    }

    wireWindowStateEvents(window);

    coreManager.registerWindow(window);
    authService.registerWindow(window);
    warpgateService.registerWindow(window);
    sessionShareService.registerWindow(window);
    updateService.registerWindow(window);
    notificationService.registerWindow(window);

    if (inBackground) {
      unseenWindow = window;
      const seen = () => {
        if (unseenWindow === window) {
          unseenWindow = null;
        }
      };
      window.once('focus', seen);
      window.once('closed', seen);
    }

    window.once('ready-to-show', () => {
      if (inBackground) {
        showBehind(window);
        return;
      }
      window.show();
      if (window.isMinimized()) {
        window.restore();
      }
      window.focus();
      app.focus();
    });

    // 첫 프레임부터 올바른 언어로 그리도록 메인이 정한 로케일을 URL 로 넘긴다.
    if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
      // 개발 모드에서는 Vite dev server를 로드한다.
      const devUrl = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
      devUrl.searchParams.set(APP_LOCALE_QUERY_PARAM, getMainLocale());
      await window.loadURL(devUrl.toString());
    } else {
      // 패키징 이후에는 번들된 정적 파일을 로드한다.
      await window.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), {
        query: { [APP_LOCALE_QUERY_PARAM]: getMainLocale() },
      });
    }

    if (inBackground) {
      if (!window.isVisible() && !window.isMinimized()) {
        showBehind(window);
      }
      return window;
    }
    if (!window.isVisible()) {
      window.show();
    }
    window.focus();
    return window;
  }

  const hasSingleInstanceLock = shouldRequestSingleInstanceLock({
    isPackaged: app.isPackaged,
    allowMultiInstanceEnv: process.env.DOLSSH_E2E_ALLOW_MULTI_INSTANCE,
  })
    ? app.requestSingleInstanceLock()
    : true;
  if (!hasSingleInstanceLock) {
    app.quit();
  }

  installDevStdioWriteGuard();

  /** 볼트를 열고 창구까지 등록했는가. 그 전에 온 로그인 답은 켜진 뒤에 처리하고, 새 창은 그때 열리는 것으로 충분하다. */
  let opened = false;

  app.on('second-instance', (_event, argv) => {
    // 에이전트 둘이 거의 함께 켰다. 이미 켜지는 중이니 새 창을 열지 않는다.
    if (openedByAgent(argv)) {
      return;
    }
    const focusExistingWindow = () => {
      const window =
        BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      if (window) {
        if (window.isMinimized()) {
          window.restore();
        }
        window.focus();
      }
    };

    const protocolUrl = findProtocolUrl(argv);
    if (protocolUrl) {
      const link = classifyProtocolUrl(protocolUrl);
      if (link.kind !== 'auth-callback') {
        // 팀 초대는 화면이 가져갈 때까지 둔다 — 받으면 알림이 작업 창을 앞으로 가져온다(여기서 또 앞으로 가져오면
        // 그 사이 앞에 있던 재생 창이 다시 올라올 수 있다). 모르는 주소는 받지 않는다.
        if (link.kind === 'team-invite') {
          getTeamInviteInbox().receive(link.link);
        } else {
          focusExistingWindow();
        }
        return;
      }
      // OS 가 dolgate:// 인증 콜백을 전달하려고 앱을 다시 띄운 경우다. 새 창을 열지
      // 않고 콜백만 처리한 뒤 기존 창을 앞으로 가져온다.
      pendingAuthCallbackUrl = protocolUrl;
      if (opened) {
        void handleAuthCallbackUrl(protocolUrl);
      }
      focusExistingWindow();
      return;
    }

    // 에이전트가 뒤에서 켜 둔 것을 모르고 앱을 연 경우다. 창을 하나 더 열지 않고 그 창을 보여 준다.
    if (unseenWindow && !argv.includes('--new-window')) {
      focusExistingWindow();
      return;
    }

    // 크롬처럼 앱을 다시 실행하면(바로가기·시작 메뉴·작업 표시줄 점프리스트·exe 재실행)
    // 새 창을 연다. 단일 인스턴스 구조는 그대로다 — 두 번째 프로세스는 이 이벤트만
    // 넘기고 종료되고, 창 생성과 상태 공유는 이 메인 프로세스가 담당한다.
    if (opened) {
      void createWindow();
      return;
    }

    focusExistingWindow();
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    const link = classifyProtocolUrl(url);
    if (link.kind === 'team-invite') {
      getTeamInviteInbox().receive(link.link);
      return;
    }
    if (link.kind === 'ignored') {
      return;
    }
    pendingAuthCallbackUrl = url;
    if (opened) {
      void handleAuthCallbackUrl(url);
    }
  });

  authService.setOnSessionInvalidated(async (context) => {
    const steps: Array<() => unknown> = [
      // 인증 세션이 사라지면 SSH/SFTP/포워딩 런타임도 함께 정리해서 로그인 게이트 뒤에 연결이 남지 않게 한다.
      () => sessionReplayService.shutdown(),
      () => rdpManager.shutdown(),
      () => vncManager.shutdown(),
      () => sessionShareService.shutdown(),
      () => awsSsmTunnelService.shutdown(),
      () => coreManager.shutdown({ finalizePortForwardsAsStopped: true }),
      () => hostsOverrideManager.clearStaticOverrideStates(),
      () => rewriteDnsOverridesForCurrentState(),
    ];
    if (context.purgeLocalData) {
      // 회원 탈퇴 — 이 기기의 로컬 흔적까지 지운다: 세션 리플레이 파일(scope 가 살아 있는
      // deactivate 이전에), 활동 로그, AI 자격증명 키. 호스트/시크릿/known hosts 등은
      // 아래 syncService.purge 가 지운다.
      steps.push(
        () => sessionReplayService.purgeAllRecordings(),
        () => activityLogRepository.clear(),
        ...AI_STORED_KEY_SECRET_ACCOUNTS.map((account) => () => secretStore.remove(account)),
      );
    }
    steps.push(
      () => sessionReplayService.deactivate(),
      () => activityLogRepository.deactivate(),
      // 아직 안 올린 로그와 녹화는 다시 로그인하면 올라간다. 회원 탈퇴면 그것도 지운다.
      () => closeHistory({ forgetReceived: context.purgeSyncedCache, purge: context.purgeLocalData }),
    );
    if (context.purgeSyncedCache) {
      steps.push(
        // 개인과 모든 팀의 볼트를 이 기기에서 지운다. 원본은 서버에 있다.
        () => syncService.purge(),
        // 펼쳐 둔 AWS 설정 파일. 지우지 못하면 다음에 펼칠 때 다시 정리된다.
        () => awsService.purgeManagedProfileArtifacts(),
      );
    } else {
      steps.push(() => syncService.pause());
    }
    // 로그인은 이미 풀려 되돌릴 수 없다. 하나가 막히면(윈도우에서 다른 프로그램이 파일을 잡고 있다) 넘어가고 나머지를 마저 한다 —
    // 멈추면 앞 계정의 볼트가 남는다.
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        console.error('[auth] could not finish a sign-out step', error);
      }
    }
  });

  app.whenReady().then(async () => {
    // 단일 실행 잠금을 못 얻은 두 번째 실행은 곧 끝난다(위의 app.quit). 아무것도 시작하지 않는다 — 켜 둔 앱의 것(MCP
    // 소켓 등)을 건드리면 그 앱이 망가진다.
    if (!hasSingleInstanceLock) return;
    initMainI18n(settingsRepository.get().language, app.getLocale());
    // OS 키체인(보안 저장소)을 못 쓰면 저장된 시크릿 복호화가 전부 실패해 호스트/로그인이
    // 빈 상태로 뜬다(대표: 우분투 자동 로그인 → 키링 잠김 → basic_text 폴백, macOS 에서 키체인
    // 접근을 허용하지 않음). 조용히 빈 화면을 보여주는 대신 원인을 안내하고 종료한다.
    if (!(await isSecureStorageUsable())) {
      dialog.showMessageBoxSync({
        type: 'error',
        title: t('mainApp.keychainTitle'),
        message:
          t('mainApp.keychainMessage'),
        detail:
          t(process.platform === 'darwin' ? 'mainApp.keychainDetailMac' : 'mainApp.keychainDetail'),
        buttons: [t('mainApp.ok')],
      });
      app.exit(1);
      return;
    }
    try {
      await openVaults();
    } catch (error) {
      console.error('[vaults] could not open', error);
      dialog.showMessageBoxSync({
        type: 'error',
        title: 'Dolgate',
        message: t('mainApp.vaultsMessage'),
        detail: `${t('mainApp.vaultsDetail')}\n\n${error instanceof Error ? error.message : String(error)}`,
        buttons: [t('mainApp.ok')],
        // 윈도우에서 단추가 화살표 붙은 넓은 줄이 되지 않게.
        noLink: true,
      });
      app.exit(1);
      return;
    }
    // 앱 준비 이후에만 IPC와 창 생성을 시작한다.
    if (process.platform === 'win32') {
      // Windows 는 창을 AppUserModelID 로 설치된 바로가기에 묶는다. 이 값이 설치 프로그램이
      // 심은 것과 어긋나면 짝이 되는 바로가기를 찾지 못해 작업표시줄 아이콘이 창 아이콘으로
      // 떨어지고, 토스트 알림도 앱에 귀속되지 않는다.
      //
      // 설치 프로그램은 electron-builder NSIS 이고 바로가기 AUMID 로 appId 를 쓴다. 예전에
      // 여기 있던 'com.squirrel.dolgate.dolgate' 는 Squirrel.Windows 규약인데 forge 의
      // makers 가 비어 있어 Squirrel 은 더 이상 쓰이지 않는다 — 그래서 값이 어긋나 있었다.
      // 바꿀 때는 electron-builder.config.cjs 의 appId 와 함께 봐야 한다(테스트가 고정한다).
      app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
    }
    authService.registerProtocolClient();
    const { ctx: mcpContext, screens } = registerIpcHandlers({
      vaults,
      settings: settingsRepository,
      activityLogs: activityLogRepository,
      secretStore,
      awsService,
      awsSsmTunnelService,
      warpgateService,
      coreManager,
      hostsOverrideManager,
      updater: updateService,
      authService,
      syncService,
      teams: teamService,
      termiusImportService,
      opensshImportService,
      xshellImportService,
      sessionShareService,
      sessionReplayService,
      rdpManager,
      vncManager,
      windowRuntime: {
        openWindow: async (intent) => {
          await createWindow(intent);
        },
        consumeLaunchIntent: (windowId) => {
          const intent = launchIntentsByWindowId.get(windowId) ?? null;
          launchIntentsByWindowId.delete(windowId);
          return intent;
        },
      },
      logs: vaultLogs,
    });
    registerNotificationsIpcHandlers(notificationService);
    registerExternalMcp(mcpContext, { openWindow: () => createWindow() }, screens);
    opened = true;
    await awsService.initializeManagedProfiles();
    const openNewWindow = () => {
      void createWindow();
    };
    installApplicationMenu(openNewWindow);
    // 설정에서 언어를 바꾸면 메뉴 문구도 새 언어로 다시 만든다(라벨은 빌드 시점에 굽는다).
    onMainLocaleChanged(() => installApplicationMenu(openNewWindow));
    if (process.platform === 'win32') {
      // 작업 표시줄 아이콘 우클릭(점프리스트)에서 새 창을 열 수 있게 한다. 실행 중이면
      // --new-window 인자가 second-instance 로 전달돼 새 창이 열리고, 꺼져 있으면 앱이
      // 새로 시작된다. (아이콘 좌클릭은 OS 가 기존 창을 활성화하므로 여기서 잡히지 않는다.)
      app.setUserTasks([
        {
          program: process.execPath,
          arguments: '--new-window',
          title: t('mainApp.newWindow'),
          description: t('mainApp.newWindowDescription'),
          iconPath: process.execPath,
          iconIndex: 0,
        },
      ]);
    }
    if (process.platform === 'darwin') {
      app.dock?.setMenu(
        Menu.buildFromTemplate([
          {
            label: t('mainApp.newWindow'),
            click: openNewWindow,
          },
        ]),
      );
    }
    await createWindow(undefined, openedByAgent(process.argv));
    // 윈도·리눅스는 앱이 꺼져 있을 때 누른 초대 링크를 처음 실행 인자로 준다(macOS 는 open-url 로 온다).
    const startupUrl = findProtocolUrl(process.argv);
    const startupLink = startupUrl ? classifyProtocolUrl(startupUrl) : null;
    if (startupLink?.kind === 'team-invite') {
      getTeamInviteInbox().receive(startupLink.link);
    }
    void restoreDnsOverridesForStartup()
      .then(() => rewriteDnsOverridesForCurrentState())
      .catch(() => undefined);
    if (pendingAuthCallbackUrl) {
      const nextUrl = pendingAuthCallbackUrl;
      pendingAuthCallbackUrl = null;
      await handleAuthCallbackUrl(nextUrl);
    }
    updateService.scheduleInitialCheck();
    // 켜지는 동안 방해하지 않게 조금 뒤에 받는다.
    setTimeout(() => void downloadCodexAhead(settingsRepository.get().ai), 5_000);

    app.on('activate', async () => {
      // macOS에서는 모든 창이 닫혀도 앱이 살아 있으므로 다시 창을 열 수 있게 한다.
      if (BrowserWindow.getAllWindows().length === 0) {
        await createWindow();
      }
      // 창만 닫았다 여는 동안에는 부팅 시 예약한 초기 확인이 다시 돌지 않는다.
      // 마지막 확인이 오래됐으면 이 시점에 업데이트를 다시 확인한다.
      updateService.checkIfStale();
    });

    // 절전/화면잠금에서 복귀하면 navigator.onLine이 true여도 SSH 소켓이 죽어
    // 있을 수 있다. 렌더러에 알려 자동 재연결이 모든 세션을 즉시 재검증하게 한다.
    // 동기화 변경 대기도 같은 이유로 끊는다 — 죽은 연결을 45초 타임아웃까지 붙들지 않고
    // 바로 다시 붙어, 잠든 사이 다른 기기에서 바뀐 것을 곧장 받는다.
    const notifyResume = () => {
      syncService.wake();
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send(ipcChannels.system.resume);
        }
      }
    };
    powerMonitor.on('resume', notifyResume);
    powerMonitor.on('unlock-screen', notifyResume);
  });

  app.on('before-quit', (event) => {
    // 창 닫기와 앱 종료를 구분하되, 실제 Quit 시에는 SSH 코어를 정리한다.
    if (isQuitting) {
      return;
    }
    event.preventDefault();
    isQuitting = true;
    // 녹화를 끝낸다. 압축된 녹화 파일이 다 쓰일 때까지 아래 체인이 기다린다(안 그러면 끝부분을 잃는다).
    // 로그도 남은 것을 올려 본다(못 올린 것은 다음 실행 때 간다).
    // 팀 녹화는 녹화 파일이 다 쓰인 뒤(마지막 구간이 색인에 오른 뒤) 남은 구간과 끝을 보낸다.
    const recordingsClosed = Promise.all([
      sessionReplayService.shutdown().then(() => teamReplayUploads.flushBeforeQuit(3000)),
      syncService.flushLogs(3000),
    ]);
    // 사이드카는 동기 종료라 비동기 정리 체인에 끼울 필요가 없다.
    rdpManager.shutdown();
    vncManager.shutdown();
    void Promise.all([recordingsClosed, sessionShareService.shutdown()]).finally(() => {
      void awsSsmTunnelService.shutdown().finally(() => {
        void coreManager
          .shutdown({ finalizePortForwardsAsStopped: true })
          .finally(() => {
            void Promise.allSettled([hostsOverrideManager.shutdown(), vaultsSaved()]).finally(() => {
              if (updateService.consumePendingInstall()) {
                updateService.quitAndInstall();
                return;
              }
              app.quit();
            });
          });
      });
    });
  });

  app.on('window-all-closed', () => {
    // macOS 관례를 따라 darwin 외 플랫폼에서만 앱을 완전히 종료한다.
    if (process.platform !== 'darwin') {
      app.quit();
      return;
    }
    // macOS: 창을 닫아도(Cmd+W) 앱은 살아 있다. 종료가 아니라면 모든 터미널 세션을
    // 정리해 다시 열 때 깨끗하게 시작한다(어중간한 복원으로 tmux 이름/세션 목록만
    // 비는 문제 방지). 실제 Quit(isQuitting)이면 before-quit 의 shutdown 이 처리한다.
    if (!isQuitting) {
      coreManager.disconnectAllSessions();
    }
  });
}
