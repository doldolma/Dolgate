import type { AuthService } from "./auth-service";
import type { AwsSsmTunnelService } from "./aws-ssm-tunnel-service";
import type { AwsService } from "./aws-service";
import type { CoreManager } from "./core-manager";
import type { VaultLogs, VaultSet } from "@shared";
import type { ActivityLogRepository } from "./activity-log-repository";
import { LocalFileService } from "./file-service";
import type { HostsOverrideManager } from "./hosts-override-manager";
import type { OpenSshImportService } from "./openssh-import-service";
import { PortForwardLifecycleLogger } from "./port-forward-lifecycle-logger";
import type { SecretStore } from "./secret-store";
import type { SessionReplayService } from "./session-replay-service";
import type { SessionShareService } from "./session-share-service";
import type { SettingsRepository } from "./settings-repository";
import type { SyncService } from "./sync-service";
import type { TeamService } from "./team-service";
import type { TermiusImportService } from "./termius-import-service";
import type { UpdateService } from "./update-service";
import type { WarpgateService } from "./warpgate-service";
import type { XshellImportService } from "./xshell-import-service";
import type { AwsConnectionProgressEmitter, MainIpcContext } from "./ipc/context";
import { createAwsSftpCoordinator } from "./ipc/coordinators/aws-sftp-coordinator";
import { createContainerRuntimeCoordinator } from "./ipc/coordinators/container-runtime-coordinator";
import { createCoreEventBridge } from "./ipc/coordinators/core-event-bridge";
import { createDnsPortForwardCoordinator } from "./ipc/coordinators/dns-port-forward-coordinator";
import { createHostCoordinator } from "./ipc/coordinators/host-coordinator";
import { createSecretCoordinator } from "./ipc/coordinators/secret-coordinator";
import { createSnapshotCoordinator } from "./ipc/coordinators/snapshot-coordinator";
import { createSshKeyCoordinator } from "./ipc/coordinators/ssh-key-coordinator";
import { createTunnelRegistry } from "./ipc/coordinators/tunnel-registry";
import { AiService } from "./ai-service";
import { buildAiToolHelpers } from "./ai/host-exec-helpers";

export interface RegisterIpcDependencies {
  vaults: VaultSet;
  logs: VaultLogs;
  settings: SettingsRepository;
  activityLogs: ActivityLogRepository;
  teams: TeamService;
  secretStore: SecretStore;
  awsService: AwsService;
  awsSsmTunnelService: AwsSsmTunnelService;
  warpgateService: WarpgateService;
  coreManager: CoreManager;
  hostsOverrideManager: HostsOverrideManager;
  updater: UpdateService;
  authService: AuthService;
  syncService: SyncService;
  termiusImportService: TermiusImportService;
  opensshImportService: OpenSshImportService;
  xshellImportService: XshellImportService;
  sessionShareService: SessionShareService;
  sessionReplayService: SessionReplayService;
}

export function createMainIpcContext(
  deps: RegisterIpcDependencies,
): MainIpcContext {
  const {
    vaults,
    logs,
    settings,
    activityLogs,
    secretStore,
    awsService,
    awsSsmTunnelService,
    warpgateService,
    coreManager,
    hostsOverrideManager,
    updater,
    authService,
    termiusImportService,
    opensshImportService,
    xshellImportService,
    sessionShareService,
    sessionReplayService,
  } = deps;
  const localFiles = new LocalFileService();
  const aiService = new AiService(
    settings,
    secretStore,
    buildAiToolHelpers(coreManager),
  );
  const portForwardLifecycleLogger = new PortForwardLifecycleLogger(activityLogs, vaults);

  const secretCoordinator = createSecretCoordinator({
    vaults,
    activityLogs,
    inspectCertificate: (certificateText) =>
      coreManager.inspectCertificate(certificateText),
  });
  const tunnelRegistry = createTunnelRegistry({ awsSsmTunnelService });
  const dnsPortForwardCoordinator = createDnsPortForwardCoordinator({
    vaults,
    coreManager,
    hostsOverrideManager,
  });

  let emitSftpConnectionProgress: AwsConnectionProgressEmitter = () => undefined;
  const awsSftpCoordinator = createAwsSftpCoordinator({
    vaults,
    awsService,
    emitSftpConnectionProgress: (event) => emitSftpConnectionProgress(event),
    isLocalOnly: () => authService.getState().status === "local-only",
  });
  coreManager.setSsmPortForwardTokenIssuer(awsService.ssmPortForwardTokenIssuer);
  const coreEventBridge = createCoreEventBridge({
    coreManager,
    sessionShareService,
    sessionReplayService,
    portForwardLifecycleLogger,
    secretCoordinator,
    tunnelRegistry,
    awsSftpCoordinator,
  });
  emitSftpConnectionProgress = coreEventBridge.emitSftpConnectionProgress;

  const hostCoordinator = createHostCoordinator({
    vaults,
    coreManager,
    awsService,
    authService,
    awsSsmTunnelService,
    awsSftpCoordinator,
    resolveSshAuth: secretCoordinator.resolveSshAuth,
    ensureCertificateAuthReady: secretCoordinator.ensureCertificateAuthReady,
  });

  const containerRuntimeCoordinator = createContainerRuntimeCoordinator({
    coreManager,
    awsService,
    authService,
    awsSsmTunnelService,
    awsSftpCoordinator,
    tunnelRegistry,
    secretCoordinator,
    hostCoordinator,
    vaults,
    resolveJumpHostTarget: hostCoordinator.resolveJumpHostTarget,
    emitContainersConnectionProgress:
      coreEventBridge.emitContainersConnectionProgress,
  });
  const listActivityLogs = () => logs.withOthers(activityLogs.list());
  const snapshotCoordinator = createSnapshotCoordinator({
    vaults,
    settings,
    listActivityLogs,
    coreManager,
    localFiles,
    dnsPortForwardCoordinator,
  });
  const sshKeyCoordinator = createSshKeyCoordinator({
    vaults,
    persistSecret: secretCoordinator.persistSecret,
    loadSecrets: secretCoordinator.loadSecrets,
    resolveTrustedHostKeys: hostCoordinator.resolveTrustedHostKeys,
    resolveTailnetRoute: hostCoordinator.resolveTailnetRoute,
    resolveSshAuth: secretCoordinator.resolveSshAuth,
    resolveJumpHostTarget: hostCoordinator.resolveJumpHostTarget,
    ensureCertificateAuthReady: secretCoordinator.ensureCertificateAuthReady,
    generatePrivateKey: (payload) => coreManager.generatePrivateKey(payload),
    inspectPrivateKey: (privateKeyPem, passphrase) =>
      coreManager.inspectPrivateKey(privateKeyPem, passphrase),
    // 인자를 줄여 감싸지 말 것 — 타입 검사가 못 잡고, 상관 ID 가 사라지면 코어는 인증을
    // 시도조차 하지 않는다("responder is not configured"). 실제로 그렇게 깨졌다.
    installAuthorizedKey: (payload, correlationId) =>
      coreManager.installAuthorizedKey(payload, correlationId),
  });

  return {
    ...deps,
    resolveJumpHostTarget: hostCoordinator.resolveJumpHostTarget,
    localFiles,
    aiService,
    portForwardLifecycleLogger,
    listActivityLogs,
    getInitialBootstrapSnapshot:
      snapshotCoordinator.getInitialBootstrapSnapshot,
    getSyncedWorkspaceSnapshot: snapshotCoordinator.getSyncedWorkspaceSnapshot,
    listPortForwardSnapshot: dnsPortForwardCoordinator.listPortForwardSnapshot,
    listResolvedDnsOverrides:
      dnsPortForwardCoordinator.listResolvedDnsOverrides,
    emitSftpConnectionProgress: coreEventBridge.emitSftpConnectionProgress,
    emitSftpConnectionFailureProgress:
      awsSftpCoordinator.emitConnectionFailureProgress,
    emitContainersConnectionProgress:
      coreEventBridge.emitContainersConnectionProgress,
    pendingSessionSecrets: coreEventBridge.pendingSessionSecrets,
    trackAwsSftpTunnelRuntime: tunnelRegistry.trackSftpTunnelRuntime,
    trackAwsContainerShellTunnelRuntime:
      tunnelRegistry.trackContainerShellTunnelRuntime,
    stopAwsSftpTunnelForEndpoint: tunnelRegistry.stopSftpTunnelForEndpoint,
    buildContainersEndpointId:
      containerRuntimeCoordinator.buildContainersEndpointId,
    buildContainerPortForwardEndpointId:
      containerRuntimeCoordinator.buildContainerPortForwardEndpointId,
    stopAwsContainersTunnelForEndpoint:
      tunnelRegistry.stopContainersTunnelForEndpoint,
    moveAwsContainersTunnelRuntime: tunnelRegistry.moveContainersTunnelRuntime,
    stopAwsContainerShellTunnelForSession:
      tunnelRegistry.stopContainerShellTunnelForSession,
    storeAwsSftpPreflight: awsSftpCoordinator.storePreflight,
    clearAwsSftpPreflight: awsSftpCoordinator.clearPreflight,
    consumeAwsSftpPreflight: awsSftpCoordinator.consumePreflight,
    rewriteActiveDnsOverrides:
      dnsPortForwardCoordinator.rewriteActiveDnsOverrides,
    stopPortForwardWithDnsOverrideCleanup:
      dnsPortForwardCoordinator.stopPortForwardWithDnsOverrideCleanup,
    persistHostSpecificSecret: secretCoordinator.persistHostSpecificSecret,
    resolveAwsSftpPreflight: awsSftpCoordinator.resolvePreflight,
    ensureContainersEndpoint: containerRuntimeCoordinator.ensureContainersEndpoint,
    startContainerTunnelRuntime:
      containerRuntimeCoordinator.startContainerTunnelRuntime,
    resolveWindowFromSender: coreEventBridge.resolveWindowFromSender,
    buildWindowState: coreEventBridge.buildWindowState,
    emitWorkspaceChanged: coreEventBridge.emitWorkspaceChanged,
    persistSecret: secretCoordinator.persistSecret,
    persistImportedSecret: secretCoordinator.persistImportedSecret,
    loadSecrets: secretCoordinator.loadSecrets,
    loadHostSecrets: secretCoordinator.loadHostSecrets,
    hasSecretValue: secretCoordinator.hasSecretValue,
    mergeSecrets: secretCoordinator.mergeSecrets,
    resolveSshAuth: secretCoordinator.resolveSshAuth,
    resolveManagedPrivateKeyPem: secretCoordinator.resolveManagedPrivateKeyPem,
    resolveManagedCertificateText:
      secretCoordinator.resolveManagedCertificateText,
    inspectCertificate: secretCoordinator.inspectCertificate,
    generateSshKey: sshKeyCoordinator.generateSshKey,
    resolveSshPublicKey: sshKeyCoordinator.resolveSshPublicKey,
    installSshPublicKey: sshKeyCoordinator.installSshPublicKey,
    inspectStoredCertificate: secretCoordinator.inspectStoredCertificate,
    ensureCertificateAuthReady: secretCoordinator.ensureCertificateAuthReady,
    requireTrustedHostKey: hostCoordinator.requireTrustedHostKey,
    requireTrustedHostKeys: hostCoordinator.requireTrustedHostKeys,
    resolveTrustedHostKeys: hostCoordinator.resolveTrustedHostKeys,
    resolveTailnetRoute: hostCoordinator.resolveTailnetRoute,
    buildKnownSshDuplicateKeys: hostCoordinator.buildKnownSshDuplicateKeys,
    assertSshHost: hostCoordinator.assertSshHost,
    assertSftpCompatibleHost: hostCoordinator.assertSftpCompatibleHost,
    assertAwsEc2Host: hostCoordinator.assertAwsEc2Host,
    assertAwsEcsHost: hostCoordinator.assertAwsEcsHost,
    describeHostLabel: hostCoordinator.describeHostLabel,
    describeHostTarget: hostCoordinator.describeHostTarget,
    buildHostKeyProbeResult: hostCoordinator.buildHostKeyProbeResult,
    loadAwsHostSshMetadataRecord: awsSftpCoordinator.loadHostSshMetadataRecord,
    awsSshMetadataErrorOf: awsSftpCoordinator.sshMetadataErrorOf,
    normalizeEcsExecPermissionError:
      awsSftpCoordinator.normalizeEcsExecPermissionError,
    createEphemeralAwsSftpKeyPair:
      awsSftpCoordinator.createEphemeralAwsSftpKeyPair,
    reserveLoopbackPort: awsSftpCoordinator.reserveLoopbackPort,
    buildContainerShellCommand:
      containerRuntimeCoordinator.buildContainerShellCommand,
    formatSftpStageError: awsSftpCoordinator.formatSftpStageError,
  };
}
