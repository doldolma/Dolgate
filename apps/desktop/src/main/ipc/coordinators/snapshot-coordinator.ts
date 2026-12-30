import type {
  ActivityLogRecord,
  DesktopBootstrapSnapshot,
  DesktopSyncedWorkspaceSnapshot,
  VaultSet,
} from "@shared";
import type { LocalFileService } from "../../file-service";
import type { CoreManager } from "../../core-manager";
import type { SettingsRepository } from "../../settings-repository";
import type { DnsPortForwardCoordinator } from "./dns-port-forward-coordinator";

export interface SnapshotCoordinator {
  getInitialBootstrapSnapshot: (
    ownerWebContentsId?: number,
  ) => Promise<DesktopBootstrapSnapshot>;
  getSyncedWorkspaceSnapshot: () => Promise<DesktopSyncedWorkspaceSnapshot>;
}

export function createSnapshotCoordinator(deps: {
  vaults: VaultSet;
  settings: SettingsRepository;
  listActivityLogs: () => ActivityLogRecord[];
  coreManager: CoreManager;
  localFiles: LocalFileService;
  dnsPortForwardCoordinator: DnsPortForwardCoordinator;
}): SnapshotCoordinator {
  const { vaults, settings, listActivityLogs, coreManager, localFiles, dnsPortForwardCoordinator } = deps;

  // 호스트·포워딩·DNS 는 모든 볼트의 것이고, 그룹·호스트 키·자격 증명은 개인 것이다(팀 것은 볼트를 골라 따로 읽는다).
  const getSyncedWorkspaceSnapshot = async (): Promise<DesktopSyncedWorkspaceSnapshot> => ({
    hosts: vaults.listHosts(),
    groups: vaults.personal.groups.list(),
    settings: settings.get(),
    portForwardSnapshot: dnsPortForwardCoordinator.listPortForwardSnapshot(),
    dnsOverrides: dnsPortForwardCoordinator.listResolvedDnsOverrides(),
    knownHosts: vaults.personal.knownHosts.list(),
    keychainEntries: vaults.personal.credentials.listMetadata(),
  });

  const getInitialBootstrapSnapshot = async (ownerWebContentsId?: number): Promise<DesktopBootstrapSnapshot> => {
    const localHomePath = await localFiles.getHomeDirectory();
    const [tabs, localHomeListing, snapshot] = await Promise.all([
      coreManager.listTabs(ownerWebContentsId),
      localFiles.list(localHomePath),
      getSyncedWorkspaceSnapshot(),
    ]);
    return { ...snapshot, tabs, localHomePath, localHomeListing, activityLogs: listActivityLogs() };
  };

  return {
    getInitialBootstrapSnapshot,
    getSyncedWorkspaceSnapshot,
  };
}
