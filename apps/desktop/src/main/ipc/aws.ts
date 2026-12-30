import type {
  AwsProfileCreateInput,
  AwsProfileRenameInput,
  AwsProfileRegionUpdateInput,
  AwsSsoProfilePrepareInput,
  AwsProfileUpdateInput,
} from "@shared";
import { isAwsEcsHostRecord, PERSONAL_VAULT_ID, type VaultScope } from "@shared";
import { randomUUID } from "node:crypto";
import { ipcMain } from "electron";
import { ipcChannels } from "../../common/ipc-channels";
import type { AwsEc2HostRecord, AwsEcsHostRecord, MainIpcContext } from "./context";
import { handleSave } from "./handle-save";
import { resolveListedVault } from "./listed-vault";
import { runWithIpcSessionOwner } from "./session-owner";
import { t } from '../i18n';

/** 화면에서 고른 볼트. 고르지 않았으면 개인이다. 이 기기에 없는 팀이면 던진다(화면이 막 빠진 팀을 들고 있을 수 있다). */
function profileScope(ctx: MainIpcContext, vaultId: string | null | undefined): VaultScope {
  const scope = ctx.vaults.getScope(vaultId ?? PERSONAL_VAULT_ID);
  if (!scope) {
    throw new Error(t("teams.notOnDevice"));
  }
  return scope;
}

export function registerAwsIpcHandlers(ctx: MainIpcContext): void {
  const resolveHostProfileName = (host: {
    awsProfileId?: string | null;
    awsProfileName: string;
  }): string =>
    ctx.awsService.requireManagedProfileName(
      host.awsProfileId,
      host.awsProfileName,
    );

  const shouldRetryEcsExecSelectionError = (error: unknown): boolean => {
    const message = error instanceof Error ? error.message : "";
    return (
      message === t('awsIpc.runningTaskNotFound') ||
      message === t('aws.ecs.containerNotInTask') ||
      message === t('awsIpc.execDisabledShell')
    );
  };

  // 설정 화면이 볼트를 골라 본다. 팀 프로필은 이름·id 만 — 정적 프로필의 키는 이 기기에만 있다.
  ipcMain.handle(
    ipcChannels.aws.listProfiles,
    async (_event, vaultId?: string | null) =>
      resolveListedVault(ctx.vaults, vaultId)?.awsProfiles.listMetadata().map(({ id, name }) => ({ id, name })) ?? [],
  );

  ipcMain.handle(ipcChannels.aws.listExternalProfiles, async () =>
    ctx.awsService.listExternalProfiles(),
  );

  handleSave(ipcChannels.aws.createProfile, (_event, input: AwsProfileCreateInput) =>
    ctx.awsService.createProfile(input, profileScope(ctx, input.vaultId)),
  );

  ipcMain.handle(ipcChannels.aws.prepareSsoProfile, async (_event, input: AwsSsoProfilePrepareInput) =>
    ctx.awsService.prepareSsoProfile(input, profileScope(ctx, input.vaultId)),
  );

  ipcMain.handle(ipcChannels.aws.getProfileDetails, async (_event, profileName: string, vaultId?: string | null) =>
    ctx.awsService.getProfileDetails(profileName, profileScope(ctx, vaultId)),
  );

  ipcMain.handle(
    ipcChannels.aws.getExternalProfileDetails,
    async (_event, profileName: string) =>
      ctx.awsService.getExternalProfileDetails(profileName),
  );

  handleSave(ipcChannels.aws.importExternalProfiles, (_event, input: { profileNames: string[] }) =>
    ctx.awsService.importExternalProfiles(input),
  );

  handleSave(ipcChannels.aws.updateProfile, (_event, input: AwsProfileUpdateInput) =>
    ctx.awsService.updateProfile(input, profileScope(ctx, input.vaultId)),
  );

  handleSave(ipcChannels.aws.updateProfileRegion, (_event, input: AwsProfileRegionUpdateInput) =>
    ctx.awsService.updateProfileRegion(input, profileScope(ctx, input.vaultId)),
  );

  handleSave(ipcChannels.aws.renameProfile, (_event, input: AwsProfileRenameInput) =>
    ctx.awsService.renameProfile(input, profileScope(ctx, input.vaultId)),
  );

  handleSave(ipcChannels.aws.deleteProfile, (_event, profileName: string, vaultId?: string | null) =>
    ctx.awsService.deleteProfile(profileName, profileScope(ctx, vaultId)),
  );

  ipcMain.handle(ipcChannels.aws.getProfileStatus, async (_event, profileName: string, vaultId?: string | null) =>
    ctx.awsService.getProfileStatus(profileName, profileScope(ctx, vaultId)),
  );

  ipcMain.handle(
    ipcChannels.aws.getProfileStatusById,
    async (_event, profileId: string) =>
      ctx.awsService.getProfileStatus(
        ctx.awsService.requireManagedProfileName(profileId, null),
      ),
  );

  ipcMain.handle(ipcChannels.aws.login, async (_event, profileName: string, vaultId?: string | null) =>
    ctx.awsService.login(profileName, profileScope(ctx, vaultId)),
  );

  ipcMain.handle(ipcChannels.aws.loginById, async (_event, profileId: string) => {
    await ctx.awsService.login(
      ctx.awsService.requireManagedProfileName(profileId, null),
    );
  });

  // 가져오기 창의 찾기(지역·EC2·ECS·SSH 검사·Windows 비밀번호). vaultId 는 창에서 고른 볼트다 — 팀이면 그 팀의
  // 프로필로 찾는다.
  ipcMain.handle(ipcChannels.aws.listRegions, async (_event, profileName: string, vaultId?: string | null) =>
    ctx.awsService.listRegions(profileName, profileScope(ctx, vaultId)),
  );

  ipcMain.handle(
    ipcChannels.aws.listEc2Instances,
    async (_event, profileName: string, region: string, vaultId?: string | null) =>
      ctx.awsService.listEc2Instances(profileName, region, profileScope(ctx, vaultId)),
  );

  // 개인키가 렌더러에서 메인으로 한 번 건너온다. 복호화는 메인이 하고 결과 비밀번호만 돌려준다 —
  // 키를 저장하지도, 로그에 남기지도 않는다.
  ipcMain.handle(
    ipcChannels.aws.getWindowsPassword,
    async (
      _event,
      {
        vaultId,
        ...request
      }: {
        profileName: string;
        region: string;
        instanceId: string;
        privateKeyPem: string;
        vaultId?: string | null;
      },
    ) => ctx.awsService.getWindowsPassword(request, profileScope(ctx, vaultId)),
  );

  ipcMain.handle(
    ipcChannels.aws.listEcsClusters,
    async (_event, profileName: string, region: string, vaultId?: string | null) =>
      ctx.awsService.listEcsClusters(profileName, region, profileScope(ctx, vaultId)),
  );

  ipcMain.handle(
    ipcChannels.aws.loadEcsClusterSnapshot,
    async (_event, hostId: string) => {
      const host = ctx.vaults.getHost(hostId);
      if (!host || !isAwsEcsHostRecord(host)) {
        throw new Error(t('awsIpc.ecsOnly'));
      }
      const scopeId = ctx.buildContainersEndpointId(host.id);
      const { lifecycleId } = ctx.coreManager.beginContainerLifecycle({
        scopeId,
        hostId: host.id,
        hostLabel: host.label,
        workspaceKind: "ecs-cluster",
        transport: "aws-ecs",
      });
      ctx.coreManager.noteContainerLifecycleLoadStarted(scopeId, lifecycleId);
      try {
        const snapshot = await ctx.awsService.describeEcsClusterSnapshot(
          resolveHostProfileName(host),
          host.awsRegion,
          host.awsEcsClusterArn,
        );
        ctx.coreManager.markContainerLifecycleConnected({
          scopeId,
          lifecycleId,
          resourceCount: snapshot.services.length,
        });
        return snapshot;
      } catch (error) {
        ctx.coreManager.reportContainerLifecycleError({
          lifecycleId,
          message:
            error instanceof Error
              ? error.message
              : t('containersStore.ecsLoadFailed'),
        });
        throw error;
      }
    },
  );

  ipcMain.handle(
    ipcChannels.aws.loadEcsClusterUtilization,
    async (_event, hostId: string) => {
      const host = ctx.vaults.getHost(hostId);
      if (!host || !isAwsEcsHostRecord(host)) {
        throw new Error(t('awsIpc.ecsOnly'));
      }
      return ctx.awsService.describeEcsClusterUtilization(
        resolveHostProfileName(host),
        host.awsRegion,
        host.awsEcsClusterArn,
      );
    },
  );

  ipcMain.handle(
    ipcChannels.aws.loadEcsServiceActionContext,
    async (_event, hostId: string, serviceName: string) => {
      const host = ctx.vaults.getHost(hostId);
      ctx.assertAwsEcsHost(host);
      const ecsHost = host as AwsEcsHostRecord;
      return ctx.awsService.describeEcsServiceActionContext(
        resolveHostProfileName(ecsHost),
        ecsHost.awsRegion,
        ecsHost.awsEcsClusterArn,
        serviceName,
      );
    },
  );

  ipcMain.handle(
    ipcChannels.aws.loadEcsServiceLogs,
    async (_event, input: {
      hostId: string;
      serviceName: string;
      taskArn?: string | null;
      containerName?: string | null;
      followCursor?: string | null;
      startTime?: string | null;
      endTime?: string | null;
      limit?: number;
    }) => {
      const host = ctx.vaults.getHost(input.hostId);
      ctx.assertAwsEcsHost(host);
      const ecsHost = host as AwsEcsHostRecord;
      return ctx.awsService.loadEcsServiceLogs({
        profileName: resolveHostProfileName(ecsHost),
        region: ecsHost.awsRegion,
        clusterArn: ecsHost.awsEcsClusterArn,
        serviceName: input.serviceName,
        taskArn: input.taskArn ?? null,
        containerName: input.containerName ?? null,
        followCursor: input.followCursor ?? null,
        startTime: input.startTime ?? null,
        endTime: input.endTime ?? null,
        limit: input.limit,
      });
    },
  );

  ipcMain.handle(
    ipcChannels.aws.openEcsExecShell,
    async (event, input: {
      hostId: string;
      serviceName: string;
      taskArn: string;
      containerName: string;
      cols: number;
      rows: number;
      command?: string;
    }) => runWithIpcSessionOwner(ctx, event, async () => {
      try {
        const host = ctx.vaults.getHost(input.hostId);
        ctx.assertAwsEcsHost(host);
        const ecsHost = host as AwsEcsHostRecord;
        const profileName = resolveHostProfileName(ecsHost);
        const openShell = async () => {
          const actionContext = await ctx.awsService.describeEcsServiceActionContext(
            profileName,
            ecsHost.awsRegion,
            ecsHost.awsEcsClusterArn,
            input.serviceName,
          );
          const task = actionContext.runningTasks.find(
            (item) => item.taskArn === input.taskArn,
          );
          if (!task) {
            throw new Error(t('awsIpc.runningTaskNotFound'));
          }
          if (!task.enableExecuteCommand) {
            throw new Error(
              t('awsIpc.execDisabledShell'),
            );
          }
          const container = task.containers.find(
            (item) => item.containerName === input.containerName,
          );
          if (!container) {
            throw new Error(t('aws.ecs.containerNotInTask'));
          }
          const taskId =
            input.taskArn.split("/").filter(Boolean).at(-1) ?? input.taskArn;
          const title = `${ecsHost.label} · ${input.serviceName} · ${input.containerName}`;
          const connectionDetails = `${input.serviceName} · ${input.containerName} · ${taskId}`;
          const ssmSession = await ctx.awsService.startEcsExecSession({
            profileName,
            region: ecsHost.awsRegion,
            clusterArn: ecsHost.awsEcsClusterArn,
            taskArn: input.taskArn,
            containerName: input.containerName,
            command: "/bin/sh",
          });
          const connection = await ctx.coreManager.connectAwsSession({
            profileName,
            region: ecsHost.awsRegion,
            instanceId: input.taskArn,
            cols: input.cols,
            rows: input.rows,
            title,
            hostId: ecsHost.id,
            hostLabel: ecsHost.label,
            connectionKind: "aws-ecs-exec",
            connectionDetails,
            ssmSession,
          });
          ctx.sessionReplayService.noteSessionConfigured(
            connection.sessionId,
            input.cols,
            input.rows,
          );
          return connection;
        };

        try {
          return await openShell();
        } catch (error) {
          if (!shouldRetryEcsExecSelectionError(error)) {
            throw error;
          }
          ctx.awsService.invalidateEcsServiceActionContext(
            profileName,
            ecsHost.awsRegion,
            ecsHost.awsEcsClusterArn,
            input.serviceName,
          );
          return await openShell();
        }
      } catch (error) {
        throw ctx.normalizeEcsExecPermissionError(error);
      }
    }),
  );

  ipcMain.handle(
    ipcChannels.aws.startEcsServiceTunnel,
    async (_event, input: {
      hostId: string;
      serviceName: string;
      taskArn: string;
      containerName: string;
      targetPort: number;
      bindAddress: string;
      bindPort: number;
    }) => {
      const host = ctx.vaults.getHost(input.hostId);
      ctx.assertAwsEcsHost(host);
      const ecsHost = host as AwsEcsHostRecord;
      const profileName = resolveHostProfileName(ecsHost);
      const startTunnel = async () => {
        const targetId = await ctx.awsService.resolveEcsTaskTunnelTargetForTask({
          profileName,
          region: ecsHost.awsRegion,
          clusterArn: ecsHost.awsEcsClusterArn,
          taskArn: input.taskArn,
          containerName: input.containerName,
        });
        const runtimeId = `ecs-service-tunnel:${randomUUID()}`;
        return ctx.coreManager.startSsmPortForward({
          ruleId: runtimeId,
          hostId: ecsHost.id,
          transport: "ecs-task",
          profileName,
          region: ecsHost.awsRegion,
          targetType: "ecs-task",
          targetId,
          bindAddress: input.bindAddress,
          bindPort: input.bindPort,
          targetKind: "remote-host",
          targetPort: input.targetPort,
          remoteHost: "127.0.0.1",
        });
      };

      try {
        return await startTunnel();
      } catch (error) {
        ctx.awsService.invalidateEcsServiceActionContext(
          profileName,
          ecsHost.awsRegion,
          ecsHost.awsEcsClusterArn,
          input.serviceName,
        );
        return await startTunnel();
      }
    },
  );

  ipcMain.handle(
    ipcChannels.aws.stopEcsServiceTunnel,
    async (_event, runtimeId: string) => {
      await ctx.coreManager.stopPortForward(runtimeId);
    },
  );

  ipcMain.handle(
    ipcChannels.aws.listEcsTaskTunnelServices,
    async (_event, hostId: string) => {
      const host = ctx.vaults.getHost(hostId);
      ctx.assertAwsEcsHost(host);
      const ecsHost = host as AwsEcsHostRecord;
      return ctx.awsService.listEcsTaskTunnelServices(
        resolveHostProfileName(ecsHost),
        ecsHost.awsRegion,
        ecsHost.awsEcsClusterArn,
      );
    },
  );

  ipcMain.handle(
    ipcChannels.aws.loadEcsTaskTunnelService,
    async (_event, hostId: string, serviceName: string) => {
      const host = ctx.vaults.getHost(hostId);
      ctx.assertAwsEcsHost(host);
      const ecsHost = host as AwsEcsHostRecord;
      return ctx.awsService.describeEcsTaskTunnelService(
        resolveHostProfileName(ecsHost),
        ecsHost.awsRegion,
        ecsHost.awsEcsClusterArn,
        serviceName,
      );
    },
  );

  ipcMain.handle(
    ipcChannels.aws.inspectHostSshMetadata,
    async (
      _event,
      input: {
        profileName: string;
        region: string;
        instanceId: string;
        availabilityZone?: string | null;
        vaultId?: string | null;
      },
    ) => {
      const { vaultId, ...inspection } = input;
      return ctx.awsService.inspectHostSshMetadata(inspection, profileScope(ctx, vaultId));
    },
  );

  ipcMain.handle(
    ipcChannels.aws.loadHostSshMetadata,
    async (_event, hostId: string) => {
      const host = ctx.vaults.getHost(hostId);
      ctx.assertAwsEc2Host(host);
      return ctx.loadAwsHostSshMetadataRecord(host as AwsEc2HostRecord);
    },
  );

  ipcMain.handle(
    ipcChannels.warpgate.testConnection,
    async (_event, baseUrl: string, token: string) => {
      return ctx.warpgateService.testConnection(baseUrl, token);
    },
  );

  ipcMain.handle(
    ipcChannels.warpgate.getConnectionInfo,
    async (_event, baseUrl: string, token: string) => {
      return ctx.warpgateService.getConnectionInfo(baseUrl, token);
    },
  );

  ipcMain.handle(
    ipcChannels.warpgate.listSshTargets,
    async (_event, baseUrl: string, token: string) => {
      return ctx.warpgateService.listSshTargets(baseUrl, token);
    },
  );

  ipcMain.handle(
    ipcChannels.warpgate.startBrowserImport,
    async (event, baseUrl: string) => {
      return ctx.warpgateService.startBrowserImport(
        baseUrl,
        ctx.resolveWindowFromSender(event.sender),
      );
    },
  );

  ipcMain.handle(
    ipcChannels.warpgate.cancelBrowserImport,
    async (_event, attemptId: string) => {
      await ctx.warpgateService.cancelBrowserImport(attemptId);
    },
  );
}
