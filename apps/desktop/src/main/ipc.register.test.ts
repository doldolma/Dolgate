import { beforeEach, describe, expect, it, vi } from "vitest";

const moduleSpies = vi.hoisted(() => ({
  auth: vi.fn(),
  sync: vi.fn(),
  sessionShares: vi.fn(),
  hostsGroups: vi.fn(),
  aws: vi.fn(),
  imports: vi.fn(),
  ssh: vi.fn(),
  serial: vi.fn(),
  containers: vi.fn(),
  sftp: vi.fn(),
  portForwardsDns: vi.fn(),
  knownHostsLogsKeychain: vi.fn(),
  sshKeys: vi.fn(),
  windowUpdaterSettingsFiles: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => "/tmp"),
    on: vi.fn(),
  },
  screen: {
    getAllDisplays: vi.fn(() => []),
    getPrimaryDisplay: vi.fn(() => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1, height: 1 },
    })),
    getDisplayMatching: vi.fn(() => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1, height: 1 },
    })),
    on: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
    fromWebContents: vi.fn(() => null),
  },
  dialog: {
    showOpenDialog: vi.fn(),
  },
  ipcMain: {
    handle: vi.fn(),
    // RDP 입력처럼 응답이 필요 없는 채널은 handle 이 아니라 on 을 쓴다.
    on: vi.fn(),
  },
  shell: {
    openExternal: vi.fn(),
  },
}));

vi.mock("./ipc/auth", () => ({
  registerAuthIpcHandlers: moduleSpies.auth,
}));
vi.mock("./ipc/sync", () => ({
  registerSyncIpcHandlers: moduleSpies.sync,
}));
vi.mock("./ipc/session-shares", () => ({
  registerSessionShareIpcHandlers: moduleSpies.sessionShares,
}));
vi.mock("./ipc/hosts-groups", () => ({
  registerHostsGroupsIpcHandlers: moduleSpies.hostsGroups,
}));
vi.mock("./ipc/aws", () => ({
  registerAwsIpcHandlers: moduleSpies.aws,
}));
vi.mock("./ipc/imports", () => ({
  registerImportIpcHandlers: moduleSpies.imports,
}));
vi.mock("./ipc/ssh", () => ({
  registerSshIpcHandlers: moduleSpies.ssh,
}));
vi.mock("./ipc/serial", () => ({
  registerSerialIpcHandlers: moduleSpies.serial,
}));
vi.mock("./ipc/containers", () => ({
  registerContainersIpcHandlers: moduleSpies.containers,
}));
vi.mock("./ipc/sftp", () => ({
  registerSftpIpcHandlers: moduleSpies.sftp,
}));
vi.mock("./ipc/port-forwards-dns", () => ({
  registerPortForwardAndDnsIpcHandlers: moduleSpies.portForwardsDns,
}));
vi.mock("./ipc/known-hosts-logs-keychain", () => ({
  registerKnownHostsLogsKeychainIpcHandlers: moduleSpies.knownHostsLogsKeychain,
}));
vi.mock("./ipc/ssh-keys", () => ({
  registerSshKeyIpcHandlers: moduleSpies.sshKeys,
}));
vi.mock("./ipc/window-updater-settings-files", () => ({
  registerWindowUpdaterSettingsFilesIpcHandlers:
    moduleSpies.windowUpdaterSettingsFiles,
}));

import type { TailnetRepository } from "./database";
import { registerIpcHandlers } from "./ipc";

function createDependencySet() {
  const tailnets = {
    list: vi.fn(() => []),
    listPayloads: vi.fn(() => []),
    save: vi.fn(),
    remove: vi.fn(),
    readAuthKey: vi.fn(() => null),
  } as unknown as TailnetRepository;
  const coreManager = {
    setTerminalEventHandler: vi.fn(),
    setPortForwardEventHandler: vi.fn(),
    setSsmPortForwardTokenIssuer: vi.fn(),
    setTerminalStreamHandler: vi.fn(),
    listPortForwardRuntimes: vi.fn(() => []),
    inspectPrivateKey: vi.fn(),
    installAuthorizedKey: vi.fn(),
    setTailnetConfigProvider: vi.fn(),
    pushTailnetConfigs: vi.fn(),
    setHostPresence: vi.fn(),
  };

  return {
    hosts: { getById: vi.fn((id: string) => (id === "present-host" ? { id } : null)) } as any,
    groups: {} as any,
    settings: {} as any,
    portForwards: {} as any,
    dnsOverrides: {} as any,
    snippets: {} as any,
    savedWorkspaces: {} as any,
    knownHosts: {} as any,
    activityLogs: {} as any,
    secretMetadata: {} as any,
    syncOutbox: {} as any,
    awsProfiles: {} as any,
    teamSync: { pushDirty: vi.fn() } as any,
    secretStore: {} as any,
    awsService: {} as any,
    awsSsmTunnelService: {} as any,
    warpgateService: {} as any,
    coreManager,
    tailnets,
    hostsOverrideManager: {} as any,
    updater: {} as any,
    authService: {} as any,
    syncService: {} as any,
    termiusImportService: {} as any,
    opensshImportService: {} as any,
    xshellImportService: {} as any,
    sessionShareService: {} as any,
    sessionReplayService: { setTeamOfHost: vi.fn() } as any,
    rdpManager: {
      setCertificateVerifier: vi.fn(),
      emitSessionEvent: vi.fn(),
      screenListeners: new Set(),
    } as any,
    vncManager: {
      watchSession: vi.fn(),
      unwatchSession: vi.fn(),
      describeSession: vi.fn(),
      screenListeners: new Set(),
    } as any,
  };
}

describe("registerIpcHandlers", () => {
  beforeEach(() => {
    Object.values(moduleSpies).forEach((spy) => spy.mockReset());
  });

  it("builds the IPC composition root by delegating to every feature module", () => {
    const deps = createDependencySet();

    registerIpcHandlers(
      deps.hosts,
      deps.groups,
      deps.settings,
      deps.portForwards,
      deps.dnsOverrides,
      deps.snippets,
      deps.savedWorkspaces,
      deps.knownHosts,
      deps.activityLogs,
      deps.secretMetadata,
      deps.syncOutbox,
      deps.secretStore,
      deps.awsService,
      deps.awsSsmTunnelService,
      deps.warpgateService,
      deps.coreManager as any,
      deps.hostsOverrideManager,
      deps.updater,
      deps.authService,
      deps.syncService,
      deps.termiusImportService,
      deps.opensshImportService,
      deps.xshellImportService,
      deps.sessionShareService,
      deps.sessionReplayService,
      deps.tailnets,
      deps.rdpManager,
      deps.vncManager,
      deps.awsProfiles,
      deps.teamSync,
    );

    expect(deps.coreManager.setTerminalEventHandler).toHaveBeenCalledTimes(1);
    expect(deps.coreManager.setPortForwardEventHandler).toHaveBeenCalledTimes(
      1,
    );
    expect(deps.coreManager.setTerminalStreamHandler).toHaveBeenCalledTimes(1);
    // 다이얼 직전 확인은 볼트 목록으로 답한다 — 어느 볼트에도 없는 호스트는 '없다'.
    expect(deps.coreManager.setHostPresence).toHaveBeenCalledTimes(1);
    const isHostPresent = deps.coreManager.setHostPresence.mock.calls[0][0] as (hostId: string) => boolean;
    expect(isHostPresent("gone-host")).toBe(false);
    expect(isHostPresent("present-host")).toBe(true);

    expect(moduleSpies.auth).toHaveBeenCalledTimes(1);
    expect(moduleSpies.sync).toHaveBeenCalledTimes(1);
    expect(moduleSpies.sessionShares).toHaveBeenCalledTimes(1);
    expect(moduleSpies.hostsGroups).toHaveBeenCalledTimes(1);
    expect(moduleSpies.aws).toHaveBeenCalledTimes(1);
    expect(moduleSpies.imports).toHaveBeenCalledTimes(1);
    expect(moduleSpies.ssh).toHaveBeenCalledTimes(1);
    expect(moduleSpies.serial).toHaveBeenCalledTimes(1);
    expect(moduleSpies.containers).toHaveBeenCalledTimes(1);
    expect(moduleSpies.sftp).toHaveBeenCalledTimes(1);
    expect(moduleSpies.portForwardsDns).toHaveBeenCalledTimes(1);
    expect(moduleSpies.knownHostsLogsKeychain).toHaveBeenCalledTimes(1);
    expect(moduleSpies.sshKeys).toHaveBeenCalledTimes(1);
    expect(moduleSpies.windowUpdaterSettingsFiles).toHaveBeenCalledTimes(1);
  });
});
