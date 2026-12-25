import {
  buildAwsSsmKnownHostIdentity,
  getAwsEc2HostSshPort,
  isLinkedDnsOverrideDraft,
  isLinkedDnsOverrideRecord,
  isSshHostRecord,
  isStaticDnsOverrideRecord,
  type ConnectAttemptSecrets,
  type DnsOverrideDraft,
  type PortForwardDraft,
  type PortForwardRuntimeRecord,
} from "@shared";
import type { CredentialsNeededResult } from "../../shared/ipc";
import { ipcMain } from "electron";
import { ipcChannels } from "../../common/ipc-channels";
import {
  buildAwsServerProxyStartMessage,
  buildAwsWsProxyTarget,
  runWithAwsServerProxyAuthRetry,
} from "../aws-ws-proxy";
import { describeHostsOverrideFailure as describeHostsOverrideManagerFailure } from "../hosts-override-manager";
import type {
  AwsEc2HostRecord,
  AwsEcsHostRecord,
  MainIpcContext,
  SftpCompatibleHostRecord,
  SshHostRecord,
} from "./context";
import { handleSave } from "./handle-save";
import { resolveLocalAgentEndpoint } from "./agent-endpoint";
import {
  collectHopSecretsToPersist,
  credentialsNeededAfterFailure,
  CredentialsNeededError,
  findHostNeedingPassword,
  persistAttemptSecrets,
} from "./connect-credentials";
import { t } from "../i18n";
import { logMessage } from "../activity-log-message";
import { PERSONAL_VAULT_ID, type VaultScope } from "../vault-catalog";

/**
 * 포트포워딩 규칙의 저장·삭제·시작·중지. 화면(IPC)과 MCP 가 같은 함수를 쓴다 — 같은 검사·같은 감사 기록·같은 동기화.
 */
export function portForwardActions(ctx: MainIpcContext) {
  const resolveHostProfileName = (host: {
    awsProfileId?: string | null;
    awsProfileName: string;
  }): string =>
    ctx.awsService.requireManagedProfileName(
      host.awsProfileId,
      host.awsProfileName,
    );
  const create = async (draft: PortForwardDraft) => {
    const host = ctx.vaults.getHost(draft.hostId);
    if (draft.transport === "aws-ssm") {
      ctx.assertAwsEc2Host(host);
    } else if (draft.transport === "ecs-task") {
      ctx.assertAwsEcsHost(host);
    } else if (draft.transport === "container") {
      ctx.assertSftpCompatibleHost(host);
    } else {
      ctx.assertSshHost(host);
    }
    // 규칙은 호스트와 같은 볼트에 둔다.
    const record = ctx.vaults.scopeOfHost(draft.hostId).portForwards.create(draft);
    ctx.activityLogs.append("info", "audit", logMessage("pfIpc.ruleCreated"), {
      ruleId: record.id,
      label: record.label,
      hostId: record.hostId,
      transport: record.transport,
      mode:
        record.transport === "ssh"
          ? record.mode
          : record.transport === "aws-ssm"
            ? record.targetKind
            : record.transport === "ecs-task"
              ? "ecs-task"
              : "container",
    });
    ctx.queueSync();
    return record;
  };
  const update = async (id: string, draft: PortForwardDraft) => {
    const host = ctx.vaults.getHost(draft.hostId);
    if (draft.transport === "aws-ssm") {
      ctx.assertAwsEc2Host(host);
    } else if (draft.transport === "ecs-task") {
      ctx.assertAwsEcsHost(host);
    } else if (draft.transport === "container") {
      ctx.assertSftpCompatibleHost(host);
    } else {
      ctx.assertSshHost(host);
    }
    const scope = ctx.vaults.scopeOfPortForward(id);
    if (ctx.vaults.scopeOfHost(draft.hostId).id !== scope.id) {
      throw new Error(t("pfIpc.hostInOtherVault"));
    }
    const record = scope.portForwards.update(id, draft);
    ctx.activityLogs.append("info", "audit", logMessage("pfIpc.ruleUpdated"), {
      ruleId: record.id,
      label: record.label,
      hostId: record.hostId,
      transport: record.transport,
      mode:
        record.transport === "ssh"
          ? record.mode
          : record.transport === "aws-ssm"
            ? record.targetKind
            : record.transport === "ecs-task"
              ? "ecs-task"
              : "container",
    });
    ctx.queueSync();
    return record;
  };
  const remove = async (id: string) => {
    // 규칙과 거기 딸린 Linked DNS 는 같은 볼트에 있다 — 그 볼트에서 지우고 그 볼트의 삭제 기록에 올린다.
    const scope = ctx.vaults.scopeOfPortForward(id);
    // 고칠 수 없는 팀 볼트면 아무것도 하기 전에 거절한다 — 그대로 가면 포워딩을 멈추고 삭제 기록을 올린 뒤에야
    // 저장에서 거절당한다(규칙은 남는데 포워딩은 꺼지고, 남이 고칠 삭제가 동기화로 나간다).
    ctx.vaults.assertCanEditVault(scope.id);
    const current = scope.portForwards.getById(id);
    if (current) {
      await ctx.stopPortForwardWithDnsOverrideCleanup(id).catch(() => undefined);
    }
    const linkedOverrides = scope.dnsOverrides
      .list()
      .filter(
        (override) =>
          isLinkedDnsOverrideRecord(override) &&
          override.portForwardRuleId === id,
      );
    for (const override of linkedOverrides) {
      scope.dnsOverrides.remove(override.id);
      scope.syncOutbox.upsertDeletion("dnsOverrides", override.id);
    }
    scope.syncOutbox.upsertDeletion("portForwards", id);
    scope.portForwards.remove(id);
    if (current) {
      ctx.activityLogs.append("warn", "audit", logMessage("pfIpc.ruleDeleted"), {
        vaultId: scope.id,
        ruleId: current.id,
        label: current.label,
        hostId: current.hostId,
        transport: current.transport,
        mode:
          current.transport === "ssh"
            ? current.mode
            : current.transport === "aws-ssm"
              ? current.targetKind
              : current.transport === "ecs-task"
                ? "ecs-task"
                : "container",
      });
    }
    ctx.queueSync();
  };
  const start = async (
    ruleId: string,
    attempt?: ConnectAttemptSecrets,
  ): Promise<PortForwardRuntimeRecord | CredentialsNeededResult> => {
    // 팀 볼트의 규칙도 켠다 — 규칙 id 는 볼트를 넘어 겹치지 않는다.
    const rule = ctx.vaults.getPortForward(ruleId);
    if (!rule) {
      throw new Error("Port forward rule not found");
    }
    const host = ctx.vaults.getHost(rule.hostId);
    if (rule.transport === "container") {
      ctx.assertSftpCompatibleHost(host);
      // 쓸 비밀번호가 없는 홉이 있으면 코어를 부르지 않고 그 홉을 알린다(SSH 터미널·SFTP 와 같다).
      if (host && isSshHostRecord(host)) {
        const needsPasswordFor = await findHostNeedingPassword(ctx, host, attempt?.secrets, attempt?.jumpSecrets);
        if (needsPasswordFor) {
          return { credentialsNeeded: { hostId: needsPasswordFor, reason: "missing" as const } };
        }
      }
      try {
        // 컨테이너 터널도 코어의 포워드 시작(startPortForward)이 돌려준 실행 상태다(맥락 타입이 unknown 으로 넓다).
        return (await ctx.startContainerTunnelRuntime({
          ruleId: rule.id,
          host: host as SftpCompatibleHostRecord,
          containerId: rule.containerId,
          networkName: rule.networkName,
          targetPort: rule.targetPort,
          bindAddress: "127.0.0.1",
          bindPort: rule.bindPort,
          attempt,
        })) as PortForwardRuntimeRecord;
      } catch (error) {
        if (error instanceof CredentialsNeededError) {
          return { credentialsNeeded: error.needed };
        }
        throw error;
      }
    }
    if (rule.transport === "ecs-task") {
      ctx.assertAwsEcsHost(host);
      const ecsHost = host as AwsEcsHostRecord;
      const publishRuntime = (status: "starting" | "error", message?: string) =>
        ctx.coreManager.setPortForwardRuntime({
          ruleId: rule.id,
          hostId: ecsHost.id,
          transport: "ecs-task",
          mode: "local",
          bindAddress: "127.0.0.1",
          bindPort: rule.bindPort,
          status,
          updatedAt: new Date().toISOString(),
          message,
          startedAt:
            status === "starting"
              ? ctx.coreManager
                  .listPortForwardRuntimes()
                  .find((runtime) => runtime.ruleId === rule.id)?.startedAt
              : undefined,
        });

      try {
        publishRuntime("starting", "Checking AWS profile");
        const profileName = resolveHostProfileName(ecsHost);
        let profileStatus = await ctx.awsService.getProfileStatus(
          profileName,
        );
        if (!profileStatus.isAuthenticated) {
          if (!profileStatus.isSsoProfile) {
            throw new Error(
              profileStatus.errorMessage ||
                t("pfIpc.cliCredentialsNeeded"),
            );
          }
          publishRuntime("starting", "Opening AWS SSO login");
          await ctx.awsService.login(profileName);
          publishRuntime("starting", "Checking AWS profile");
          profileStatus = await ctx.awsService.getProfileStatus(
            profileName,
          );
          if (!profileStatus.isAuthenticated) {
            throw new Error(
              profileStatus.errorMessage ||
                t("pfIpc.ssoResultUnknown"),
            );
          }
        }

        publishRuntime("starting", "Resolving running ECS task");
        const targetId = await ctx.awsService.resolveEcsTaskTunnelTarget({
          profileName,
          region: ecsHost.awsRegion,
          clusterArn: ecsHost.awsEcsClusterArn,
          serviceName: rule.serviceName,
          containerName: rule.containerName,
        });

        publishRuntime("starting", "Starting ECS task tunnel");
        return ctx.coreManager.startSsmPortForward({
          ruleId: rule.id,
          hostId: ecsHost.id,
          profileName,
          region: ecsHost.awsRegion,
          targetType: "ecs-task",
          targetId,
          bindAddress: "127.0.0.1",
          bindPort: rule.bindPort,
          targetKind: "remote-host",
          targetPort: rule.targetPort,
          remoteHost: "127.0.0.1",
          transport: "ecs-task",
        });
      } catch (error) {
        publishRuntime(
          "error",
          error instanceof Error
            ? error.message
            : t("pfIpc.ecsTunnelStartFailed"),
        );
        throw error;
      }
    }
    if (rule.transport === "aws-ssm") {
      ctx.assertAwsEc2Host(host);
      const awsHost = host as AwsEc2HostRecord;
      const publishRuntime = (status: "starting" | "error", message?: string) =>
        ctx.coreManager.setPortForwardRuntime({
          ruleId: rule.id,
          hostId: awsHost.id,
          transport: "aws-ssm",
          mode: "local",
          bindAddress: rule.bindAddress,
          bindPort: rule.bindPort,
          status,
          updatedAt: new Date().toISOString(),
          message,
          startedAt:
            status === "starting"
              ? ctx.coreManager
                  .listPortForwardRuntimes()
                  .find((runtime) => runtime.ruleId === rule.id)?.startedAt
              : undefined,
        });

      try {
        publishRuntime("starting", "Checking AWS profile");
        const profileName = resolveHostProfileName(awsHost);
        let profileStatus = await ctx.awsService.getProfileStatus(
          profileName,
        );
        if (!profileStatus.isAuthenticated) {
          if (!profileStatus.isSsoProfile) {
            throw new Error(
              profileStatus.errorMessage ||
                t("pfIpc.cliCredentialsNeeded"),
            );
          }
          publishRuntime("starting", "Opening AWS SSO login");
          await ctx.awsService.login(profileName);
          publishRuntime("starting", "Checking AWS profile");
          profileStatus = await ctx.awsService.getProfileStatus(
            profileName,
          );
          if (!profileStatus.isAuthenticated) {
            throw new Error(
              profileStatus.errorMessage ||
                t("pfIpc.ssoResultUnknown"),
            );
          }
        }

        publishRuntime("starting", "Checking SSM managed instance");
        const isManaged = await ctx.awsService.isManagedInstance(
          profileName,
          awsHost.awsRegion,
          awsHost.awsInstanceId,
        );
        if (!isManaged) {
          throw new Error(t("pfIpc.checkSsmAgent"));
        }

        if (awsHost.awsSsmServerProxyEnabled === true) {
          // 서버 프록시(bastion): 네이티브 SSM 포워드 대신 sync-api WS 릴레이 위로 SSH를
          // 열고 그 SSH 연결에서 -L 포워딩한다(IP 제한 VPC에서 모든 AWS 접근을 서버 IP로).
          // 릴레이가 EIC 키를 서버에서 주입하므로 임시 키를 만들어 start message에 넣는다.
          // instance-port는 인스턴스 자신의 포트(localhost), remote-host는 인스턴스에서
          // 닿는 원격 호스트로 -L 매핑한다.
          publishRuntime("starting", "Resolving SSH access via server proxy");
          const hydratedHost = await ctx.resolveAwsSftpPreflight({
            endpointId: `aws-ssm-forward:${rule.id}`,
            host: awsHost,
            allowBrowserLogin: true,
          });
          const sshPort = getAwsEc2HostSshPort(hydratedHost);
          const proxyProfileName = resolveHostProfileName(hydratedHost);
          const trustedHostKeysBase64 = ctx.requireTrustedHostKeys({
            id: hydratedHost.id,
            hostname: buildAwsSsmKnownHostIdentity({
              profileName: proxyProfileName,
              region: hydratedHost.awsRegion,
              instanceId: hydratedHost.awsInstanceId,
            }),
            port: sshPort,
          });
          const sshUsername = hydratedHost.awsSshUsername?.trim();
          if (!sshUsername) {
            throw new Error(
              hydratedHost.awsSshMetadataError ||
                t("pfIpc.sshUsernameUnknown"),
            );
          }
          const availabilityZone = hydratedHost.awsAvailabilityZone?.trim();
          if (!availabilityZone) {
            throw new Error(t("pfIpc.azUnknown"));
          }
          const targetHost =
            rule.targetKind === "remote-host"
              ? (rule.remoteHost ?? "").trim()
              : "localhost";
          if (!targetHost) {
            throw new Error(t("pfIpc.remoteHostUnknown"));
          }
          const { privateKeyPem, publicKey } =
            ctx.createEphemeralAwsSftpKeyPair();
          const startMessage = await buildAwsServerProxyStartMessage(
            ctx.awsService,
            {
              region: hydratedHost.awsRegion,
              profileName: proxyProfileName,
              instanceId: hydratedHost.awsInstanceId,
              availabilityZone,
              sshUsername,
              sshPort,
              publicKey,
            },
          );
          publishRuntime("starting", "Starting port forward via server proxy");
          const runtime = await runWithAwsServerProxyAuthRetry(
            ctx.authService,
            (accessToken) =>
              ctx.coreManager.startPortForward({
                ruleId: rule.id,
                hostId: awsHost.id,
                transport: "aws-ssm",
                host: hydratedHost.awsInstanceId,
                port: sshPort,
                username: sshUsername,
                authType: "privateKey",
                privateKeyPem,
                trustedHostKeyBase64: trustedHostKeysBase64[0],
                trustedHostKeysBase64,
                mode: "local",
                bindAddress: rule.bindAddress,
                bindPort: rule.bindPort,
                targetHost,
                targetPort: rule.targetPort,
                wsProxy: buildAwsWsProxyTarget({
                  serverUrl: ctx.authService.getServerUrl(),
                  accessToken,
                  startMessage,
                }),
              }),
          );
          try {
            await ctx.rewriteActiveDnsOverrides();
          } catch (error) {
            await ctx.stopPortForwardWithDnsOverrideCleanup(rule.id).catch(
              () => undefined,
            );
            publishRuntime(
              "error",
              error instanceof Error
                ? error.message
                : t("pfIpc.hostsOverrideFailed"),
            );
            throw error;
          }
          return runtime;
        }

        publishRuntime("starting", "Starting SSM port forward");
        const runtime = await ctx.coreManager.startSsmPortForward({
          ruleId: rule.id,
          hostId: awsHost.id,
          profileName,
          region: awsHost.awsRegion,
          targetType: "instance",
          targetId: awsHost.awsInstanceId,
          bindAddress: rule.bindAddress,
          bindPort: rule.bindPort,
          targetKind: rule.targetKind,
          targetPort: rule.targetPort,
          remoteHost:
            rule.targetKind === "remote-host"
              ? (rule.remoteHost ?? undefined)
              : undefined,
        });
        try {
          await ctx.rewriteActiveDnsOverrides();
        } catch (error) {
          await ctx.stopPortForwardWithDnsOverrideCleanup(rule.id).catch(() => undefined);
          publishRuntime(
            "error",
            error instanceof Error
              ? error.message
              : t("pfIpc.hostsOverrideFailed"),
          );
          throw error;
        }
        return runtime;
      } catch (error) {
        publishRuntime(
          "error",
          error instanceof Error
            ? error.message
            : t("pfIpc.ssmForwardStartFailed"),
        );
        throw error;
      }
    }

    ctx.assertSshHost(host);
    const sshHost = host as SshHostRecord;
    // 쓸 비밀번호가 없는 홉이 있으면 코어를 부르지 않고 그 홉을 알린다 — 화면이 요청 창을 그 홉으로 띄운다
    // (점프 호스트면 베스천부터). 코어에 맡기면 붙기 전에 영어 원문으로 멈춘다.
    const needsPasswordFor = await findHostNeedingPassword(ctx, sshHost, attempt?.secrets, attempt?.jumpSecrets);
    if (needsPasswordFor) {
      return { credentialsNeeded: { hostId: needsPasswordFor, reason: "missing" as const } };
    }
    const trustedHostKeysBase64 = ctx.resolveTrustedHostKeys(sshHost);
    const auth = await ctx.resolveSshAuth(sshHost, attempt?.secrets);
    const { username, authType, secrets } = auth;
    await ctx.ensureCertificateAuthReady(sshHost, secrets, authType);
    const jump = await ctx.resolveJumpHostTarget(sshHost, attempt?.jumpSecrets);
    const hopSecretsToPersist = await collectHopSecretsToPersist(ctx, sshHost, attempt?.jumpSecrets);
    const authAgentEndpoint =
      authType === "agent" ? await resolveLocalAgentEndpoint() : null;

    const runtime = await ctx.coreManager.startPortForward({
      ruleId: rule.id,
      hostId: sshHost.id,
      host: sshHost.hostname,
      port: sshHost.port,
      username,
      authType,
      password: secrets.password,
      privateKeyPem: secrets.privateKeyPem,
      certificateText: secrets.certificateText,
      passphrase: secrets.passphrase,
      trustedHostKeyBase64: trustedHostKeysBase64[0],
      trustedHostKeysBase64,
      jump,
      // 셸과 같은 경로를 타야 한다. 안 넘기면 tailnet 호스트의 포워딩이 일반 네트워크로 나간다.
      ...ctx.resolveTailnetRoute(sshHost),
      authAgentEndpointKind: authAgentEndpoint?.kind,
      authAgentEndpoint: authAgentEndpoint?.endpoint,
      mode: rule.mode,
      bindAddress: rule.bindAddress,
      bindPort: rule.bindPort,
      targetHost: rule.targetHost ?? undefined,
      targetPort: rule.targetPort ?? undefined,
    }).catch((error: unknown) => {
      // 점프 홉이나 대상이 넣은 값을 거절했으면 오류 대신 그 홉을 알린다 — 화면이 그 홉을 다시 묻는다.
      const needed = credentialsNeededAfterFailure(ctx, sshHost, error);
      if (!needed) {
        throw error;
      }
      return { credentialsNeeded: needed };
    });
    if ("credentialsNeeded" in runtime) {
      return runtime;
    }
    // 코어는 SSH 인증을 마친 뒤에 '시작됨'을 알린다 — 이제 넣은 값을 제자리에(팀 호스트는 내 자격 증명).
    await persistAttemptSecrets(ctx, sshHost, auth, hopSecretsToPersist);
    try {
      await ctx.rewriteActiveDnsOverrides();
    } catch (error) {
      await ctx.stopPortForwardWithDnsOverrideCleanup(rule.id).catch(() => undefined);
      ctx.coreManager.setPortForwardRuntime({
        ruleId: rule.id,
        hostId: sshHost.id,
        transport: "ssh",
        mode: rule.mode,
        bindAddress: rule.bindAddress,
        bindPort: rule.bindPort,
        status: "error",
        updatedAt: new Date().toISOString(),
        message:
          error instanceof Error
            ? error.message
            : t("pfIpc.hostsOverrideFailed"),
      });
      throw error;
    }
    return runtime;
  };
  const stop = async (ruleId: string) => {
    await ctx.stopPortForwardWithDnsOverrideCleanup(ruleId);
  };
  return { create, update, remove, start, stop };
}

export function registerPortForwardAndDnsIpcHandlers(
  ctx: MainIpcContext,
): void {
  const actions = portForwardActions(ctx);
  // 볼트는 레코드가 정한다 — 규칙은 호스트의 볼트, Linked DNS 는 규칙의 볼트, Static DNS 는 화면이 고른 볼트.
  // 팀이 없으면 모두 개인 저장소다(지금과 같은 호출).
  const requireScope = (vaultId: string): VaultScope => {
    const scope = ctx.vaults.getScope(vaultId);
    if (!scope) {
      throw new Error(t("teams.notOnDevice"));
    }
    return scope;
  };
  /** 그 규칙이 이 볼트에 없고 다른 볼트에 있으면 던진다 — 팀 DNS 가 개인 규칙을(또는 그 반대를) 가리키지 않게. */
  const assertRuleInScope = (scope: VaultScope, ruleId: string) => {
    if (!scope.portForwards.getById(ruleId) && ctx.vaults.getPortForward(ruleId)) {
      throw new Error(t("pfIpc.ruleInOtherVault"));
    }
  };
  const scopeForNewDnsOverride = (draft: DnsOverrideDraft, vaultId?: string): VaultScope => {
    if (isLinkedDnsOverrideDraft(draft)) {
      const scope = ctx.vaults.scopeOfPortForward(draft.portForwardRuleId);
      if (vaultId !== undefined && vaultId !== scope.id) {
        throw new Error(t("pfIpc.ruleInOtherVault"));
      }
      return scope;
    }
    return requireScope(vaultId ?? PERSONAL_VAULT_ID);
  };

  const buildUserFacingDnsOverrideErrorMessage = (
    failure: ReturnType<typeof describeHostsOverrideManagerFailure>,
  ): string => {
    if (!failure.rawError) {
      return failure.message;
    }
    if (
      failure.stage === "helper-not-ready" ||
      failure.stage === "hosts-verification" ||
      failure.stage === "unknown"
    ) {
      return t("pfIpc.failureWithCause", { message: failure.message, cause: failure.rawError });
    }
    return failure.message;
  };

  ipcMain.handle(ipcChannels.portForwards.list, async () =>
    ctx.listPortForwardSnapshot(),
  );

  ipcMain.handle(
    ipcChannels.dnsOverrides.list,
    async () => ctx.listResolvedDnsOverrides(),
  );

  handleSave(
    ctx,
    ipcChannels.dnsOverrides.create,
    async (_event, draft: DnsOverrideDraft, vaultId?: string) => {
      const scope = scopeForNewDnsOverride(draft, vaultId);
      const record = scope.dnsOverrides.create(draft, scope.portForwards);
      try {
        await ctx.rewriteActiveDnsOverrides();
      } catch (error) {
        scope.dnsOverrides.remove(record.id);
        throw error;
      }
      ctx.activityLogs.append("info", "audit", logMessage("pfIpc.dnsCreated"), {
        dnsOverrideId: record.id,
        type: record.type,
        hostname: record.hostname,
        ...(isLinkedDnsOverrideRecord(record)
          ? { portForwardRuleId: record.portForwardRuleId }
          : { address: record.address }),
      });
      ctx.queueSync();
      const resolved = ctx
        .listResolvedDnsOverrides()
        .find((entry) => entry.id === record.id);
      if (!resolved) {
        throw new Error("Resolved DNS override was not found after create");
      }
      return resolved;
    },
  );

  handleSave(
    ctx,
    ipcChannels.dnsOverrides.update,
    async (_event, id: string, draft: DnsOverrideDraft) => {
      const scope = ctx.vaults.scopeOfDnsOverride(id);
      if (isLinkedDnsOverrideDraft(draft)) {
        assertRuleInScope(scope, draft.portForwardRuleId);
      }
      const previous = scope.dnsOverrides.list();
      const record = scope.dnsOverrides.update(id, draft, scope.portForwards);
      try {
        await ctx.rewriteActiveDnsOverrides();
      } catch (error) {
        scope.dnsOverrides.replaceAll(previous);
        throw error;
      }
      ctx.activityLogs.append("info", "audit", logMessage("pfIpc.dnsUpdated"), {
        dnsOverrideId: record.id,
        type: record.type,
        hostname: record.hostname,
        ...(isLinkedDnsOverrideRecord(record)
          ? { portForwardRuleId: record.portForwardRuleId }
          : { address: record.address }),
      });
      ctx.queueSync();
      const resolved = ctx
        .listResolvedDnsOverrides()
        .find((entry) => entry.id === record.id);
      if (!resolved) {
        throw new Error("Resolved DNS override was not found after update");
      }
      return resolved;
    },
  );

  ipcMain.handle(
    ipcChannels.dnsOverrides.setStaticActive,
    async (_event, id: string, active: boolean) => {
      const record = ctx.vaults.getDnsOverride(id);
      if (!record || !isStaticDnsOverrideRecord(record)) {
        throw new Error("Static DNS override not found");
      }

      const previousActive =
        ctx.hostsOverrideManager.getActiveStaticOverrideIds().has(id);
      ctx.hostsOverrideManager.setStaticOverrideActive(id, active);
      try {
        await ctx.rewriteActiveDnsOverrides();
      } catch (error) {
        ctx.hostsOverrideManager.setStaticOverrideActive(id, previousActive);
        const failure = describeHostsOverrideManagerFailure(
          error,
          active
            ? t("pfIpc.dnsEnableFailed")
            : t("pfIpc.dnsDisableFailed"),
        );
        const userFacingMessage = buildUserFacingDnsOverrideErrorMessage(failure);
        ctx.activityLogs.append(
          "error",
          "audit",
          userFacingMessage,
          {
            dnsOverrideId: record.id,
            type: record.type,
            hostname: record.hostname,
            address: record.address,
            active,
            stage: failure.stage,
            rawError: failure.rawError,
          },
        );
        throw new Error(userFacingMessage);
      }

      ctx.activityLogs.append(
        "info",
        "audit",
        active
          ? t("pfIpc.dnsEnabled")
          : t("pfIpc.dnsDisabled"),
        {
          dnsOverrideId: record.id,
          type: record.type,
          hostname: record.hostname,
          address: record.address,
          active,
        },
      );

      const resolved = ctx
        .listResolvedDnsOverrides()
        .find((entry) => entry.id === record.id);
      if (!resolved) {
        throw new Error("Resolved DNS override was not found after toggle");
      }
      return resolved;
    },
  );

  handleSave(
    ctx,
    ipcChannels.dnsOverrides.remove,
    async (_event, id: string) => {
      const scope = ctx.vaults.scopeOfDnsOverride(id);
      const previous = scope.dnsOverrides.list();
      const current = scope.dnsOverrides.getById(id);
      scope.dnsOverrides.remove(id);
      try {
        await ctx.rewriteActiveDnsOverrides();
      } catch (error) {
        scope.dnsOverrides.replaceAll(previous);
        throw error;
      }
      scope.syncOutbox.upsertDeletion("dnsOverrides", id);
      if (current) {
        ctx.hostsOverrideManager.removeStaticOverrideState(current.id);
        ctx.activityLogs.append("warn", "audit", logMessage("pfIpc.dnsDeleted"), {
          vaultId: scope.id,
          dnsOverrideId: current.id,
          type: current.type,
          hostname: current.hostname,
          ...(isLinkedDnsOverrideRecord(current)
            ? { portForwardRuleId: current.portForwardRuleId }
            : { address: current.address }),
        });
      }
      ctx.queueSync();
    },
  );

  handleSave(
    ctx,
    ipcChannels.portForwards.create,
    (_event, draft: PortForwardDraft) => actions.create(draft),
  );

  handleSave(
    ctx,
    ipcChannels.portForwards.update,
    (_event, id: string, draft: PortForwardDraft) => actions.update(id, draft),
  );

  handleSave(
    ctx,
    ipcChannels.portForwards.remove,
    (_event, id: string) => actions.remove(id),
  );

  ipcMain.handle(
    ipcChannels.portForwards.start,
    (_event, ruleId: string, attempt?: ConnectAttemptSecrets) => actions.start(ruleId, attempt),
  );

  ipcMain.handle(
    ipcChannels.portForwards.stop,
    (_event, ruleId: string) => actions.stop(ruleId),
  );
}
