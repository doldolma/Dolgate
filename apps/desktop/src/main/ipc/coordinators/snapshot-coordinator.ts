import type {
  ActivityLogRecord,
  DesktopBootstrapSnapshot,
  DesktopSyncedWorkspaceSnapshot,
} from "@shared";
import type {
  GroupRepository,
  KnownHostRepository,
  SecretMetadataRepository,
  SettingsRepository,
} from "../../database";
import type { LocalFileService } from "../../file-service";
import type { CoreManager } from "../../core-manager";
import type { VaultCatalog } from "../../vault-catalog";
import type { DnsPortForwardCoordinator } from "./dns-port-forward-coordinator";

export interface SnapshotCoordinator {
  getInitialBootstrapSnapshot: (
    ownerWebContentsId?: number,
  ) => Promise<DesktopBootstrapSnapshot>;
  getSyncedWorkspaceSnapshot: () => Promise<DesktopSyncedWorkspaceSnapshot>;
}

export function createSnapshotCoordinator(deps: {
  vaults: VaultCatalog;
  groups: GroupRepository;
  settings: SettingsRepository;
  knownHosts: KnownHostRepository;
  listActivityLogs: () => ActivityLogRecord[];
  secretMetadata: SecretMetadataRepository;
  coreManager: CoreManager;
  localFiles: LocalFileService;
  dnsPortForwardCoordinator: DnsPortForwardCoordinator;
}): SnapshotCoordinator {
  const {
    vaults,
    groups,
    settings,
    knownHosts,
    listActivityLogs,
    secretMetadata,
    coreManager,
    localFiles,
    dnsPortForwardCoordinator,
  } = deps;

  const getInitialBootstrapSnapshot =
    async (ownerWebContentsId?: number): Promise<DesktopBootstrapSnapshot> => {
      const [
        nextHosts,
        nextGroups,
        tabs,
        nextSettings,
        localHomePath,
        portForwardSnapshot,
        resolvedDnsOverrides,
        nextKnownHosts,
        nextActivityLogs,
        nextKeychainEntries,
      ] = await Promise.all([
        vaults.listHosts(),
        groups.list(),
        coreManager.listTabs(ownerWebContentsId),
        settings.get(),
        localFiles.getHomeDirectory(),
        Promise.resolve(dnsPortForwardCoordinator.listPortForwardSnapshot()),
        Promise.resolve(dnsPortForwardCoordinator.listResolvedDnsOverrides()),
        knownHosts.list(),
        listActivityLogs(),
        secretMetadata.list(),
      ]);
      const localHomeListing = await localFiles.list(localHomePath);
      return {
        hosts: nextHosts,
        groups: nextGroups,
        tabs,
        settings: nextSettings,
        localHomePath,
        localHomeListing,
        portForwardSnapshot,
        dnsOverrides: resolvedDnsOverrides,
        knownHosts: nextKnownHosts,
        activityLogs: nextActivityLogs,
        keychainEntries: nextKeychainEntries,
      };
    };

  const getSyncedWorkspaceSnapshot =
    async (): Promise<DesktopSyncedWorkspaceSnapshot> => ({
      hosts: vaults.listHosts(),
      groups: groups.list(),
      settings: settings.get(),
      portForwardSnapshot: dnsPortForwardCoordinator.listPortForwardSnapshot(),
      dnsOverrides: dnsPortForwardCoordinator.listResolvedDnsOverrides(),
      knownHosts: knownHosts.list(),
      keychainEntries: secretMetadata.list(),
    });

  return {
    getInitialBootstrapSnapshot,
    getSyncedWorkspaceSnapshot,
  };
}
