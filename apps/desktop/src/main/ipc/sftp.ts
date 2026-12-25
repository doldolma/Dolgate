import {
  buildAwsSsmKnownHostIdentity,
  getAwsEc2HostSshPort,
  isAwsEc2HostRecord,
  isWarpgateSshHostRecord,
  type DesktopSftpConnectInput,
  type SftpChmodInput,
  type SftpChownInput,
  type SftpDeleteInput,
  type SftpListPrincipalsInput,
  type SftpListInput,
  type SftpMkdirInput,
  type SftpReadFileInput,
  type SftpRenameInput,
  type SftpWriteFileInput,
  type TransferStartInput,
} from "@shared";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { ipcChannels } from "../../common/ipc-channels";
import type {
  AwsEc2HostRecord,
  MainIpcContext,
  SftpCompatibleHostRecord,
  SshHostRecord,
} from "./context";
import { resolveLocalAgentEndpoint } from "./agent-endpoint";
import { retryAwsSsmSshOperation } from "./coordinators/aws-ssm-ssh-retry";
import { coreErrorCodesOf } from "../core-manager";
import { HostGoneError } from "../host-gone-error";
import { hostPresenceGuard } from "./host-presence";
import {
  buildAwsServerProxyStartMessage,
  buildAwsWsProxyTarget,
  runWithAwsServerProxyAuthRetry,
} from "../aws-ws-proxy";
import { runWithIpcSessionOwner } from "./session-owner";
import { collectHopSecretsToPersist, findHostNeedingPassword, jumpHostRejectingAuth } from "./connect-credentials";
import { t } from '../i18n';
import { logMessage } from "../activity-log-message";

function resolveOwnerWebContentsId(
  event: IpcMainInvokeEvent | null,
): number | undefined {
  return event?.sender?.id;
}

async function runWithSftpEndpointOwner<T>(
  ctx: MainIpcContext,
  event: IpcMainInvokeEvent | null,
  endpointId: string,
  action: () => Promise<T>,
): Promise<T> {
  const ownerWebContentsId = resolveOwnerWebContentsId(event);
  if (ownerWebContentsId === undefined) {
    return action();
  }
  ctx.coreManager.registerSftpEndpointOwner(
    endpointId,
    ownerWebContentsId,
  );
  try {
    return await ctx.coreManager.runWithSessionOwner(
      ownerWebContentsId,
      action,
    );
  } catch (error) {
    ctx.coreManager.releaseSftpEndpointOwner(endpointId, ownerWebContentsId);
    throw error;
  }
}

function assertSftpEndpointAccess(
  ctx: MainIpcContext,
  event: IpcMainInvokeEvent | null,
  endpointId: string,
): void {
  const ownerWebContentsId = resolveOwnerWebContentsId(event);
  if (ownerWebContentsId !== undefined) {
    ctx.coreManager.assertSftpEndpointOwner(endpointId, ownerWebContentsId);
  }
}

function assertSftpTransferAccess(
  ctx: MainIpcContext,
  event: IpcMainInvokeEvent | null,
  jobId: string,
): void {
  const ownerWebContentsId = resolveOwnerWebContentsId(event);
  if (ownerWebContentsId !== undefined) {
    ctx.coreManager.assertSftpTransferOwner(jobId, ownerWebContentsId);
  }
}

function assertTransferEndpointAccess(
  ctx: MainIpcContext,
  event: IpcMainInvokeEvent | null,
  input: TransferStartInput,
): void {
  if (input.source.kind === "remote") {
    assertSftpEndpointAccess(ctx, event, input.source.endpointId);
  }
  if (input.target.kind === "remote") {
    assertSftpEndpointAccess(ctx, event, input.target.endpointId);
  }
  if (input.retryOfJobId) {
    assertSftpTransferAccess(ctx, event, input.retryOfJobId);
  }
}

export async function connectSftpEndpoint(ctx: MainIpcContext, input: DesktopSftpConnectInput, options?: { confirmKey?: (identity: string, port: number) => Promise<string>; ephemeral?: boolean; signal: AbortSignal; onLogin: (active: boolean) => void }) {
      const connect = (payload: Parameters<typeof ctx.coreManager.sftpConnect>[0]) => {
        const signal = options?.signal;
        signal?.throwIfAborted();
        const connecting = ctx.coreManager.sftpConnect(payload);
        if (!signal) return connecting;
        // 그만두면 코어의 연결 시도도 끊는다 — 남겨 두면 코어가 답할 사람이 없는 물음(OTP 등)을 몇 분이고 기다린다.
        const stop = () =>
          void ctx.coreManager.sftpDisconnect(payload.endpointId).catch(() => undefined);
        signal.addEventListener("abort", stop, { once: true });
        return connecting.finally(() => signal.removeEventListener("abort", stop));
      };
      const host = ctx.vaults.getHost(input.hostId);
      ctx.assertSftpCompatibleHost(host);
      const typedHost = host as SftpCompatibleHostRecord;

      if (isAwsEc2HostRecord(typedHost)) {
        const endpointId = input.endpointId;
        // AWS 를 기다리는 사이 팀에서 빠지면 끝점이 아직 없어 닫기가 닿지 않는다 — 기다림 뒤 손대기 전마다 본다.
        const ensureHostPresent = hostPresenceGuard(ctx, typedHost.id);
        const hydratedHost =
          ctx.consumeAwsSftpPreflight(endpointId, typedHost.id) ??
          (await ctx.resolveAwsSftpPreflight({
            endpointId,
            host: typedHost as AwsEc2HostRecord,
            allowBrowserLogin: true, ...options,
          }));
        const sshPort = getAwsEc2HostSshPort(hydratedHost);
        const profileName = ctx.awsService.requireManagedProfileName(
          hydratedHost.awsProfileId,
          hydratedHost.awsProfileName,
        );
        let trustedHostKeysBase64: string[];
        try {
          const keyTarget = {
            id: hydratedHost.id,
            hostname: buildAwsSsmKnownHostIdentity({
              profileName,
              region: hydratedHost.awsRegion,
              instanceId: hydratedHost.awsInstanceId,
            }),
            port: sshPort,
          };
          trustedHostKeysBase64 = options?.confirmKey
            ? ctx.resolveTrustedHostKeys(keyTarget)
            : ctx.requireTrustedHostKeys(keyTarget);
          if (!trustedHostKeysBase64.length && options?.confirmKey) {
            trustedHostKeysBase64.push(await options.confirmKey(keyTarget.hostname, sshPort));
            options.signal.throwIfAborted();
            ensureHostPresent();
          }
        } catch (error) {
          throw ctx.emitSftpConnectionFailureProgress({
            endpointId,
            host: hydratedHost,
            stage: "probing-host-key",
            error,
            reasonCode: "host-key-missing",
          });
        }
        const sshUsername = hydratedHost.awsSshUsername?.trim();
        if (!sshUsername) {
          throw ctx.emitSftpConnectionFailureProgress({
            endpointId,
            host: hydratedHost,
            stage: "loading-instance-metadata",
            error: new Error(
              hydratedHost.awsSshMetadataError ||
                t('pfIpc.sshUsernameUnknown'),
            ),
            reasonCode: "missing-username",
          });
        }
        const availabilityZone = hydratedHost.awsAvailabilityZone?.trim();
        if (!availabilityZone) {
          throw ctx.emitSftpConnectionFailureProgress({
            endpointId,
            host: hydratedHost,
            stage: "checking-ssm",
            error: new Error(t('pfIpc.azUnknown')),
            reasonCode: "missing-availability-zone",
          });
        }

        ctx.emitSftpConnectionProgress({
          endpointId,
          hostId: hydratedHost.id,
          stage: "generating-key",
          message: t('sftpIpc.generatingTempKey'),
        });
        const { privateKeyPem, publicKey } = ctx.createEphemeralAwsSftpKeyPair();
        options?.signal.throwIfAborted();
        ensureHostPresent();

        if (hydratedHost.awsSsmServerProxyEnabled === true) {
          // Server-proxy (bastion): sync-api opens the SSM tunnel and pushes the EIC
          // key on its allowlisted IP; ssh-core rides plain SFTP-over-SSH over a
          // WebSocket to it. No local tunnel and no desktop-side EIC — the server
          // owns every AWS call, which is the whole point for IP-restricted VPCs.
          ctx.emitSftpConnectionProgress({
            endpointId,
            hostId: hydratedHost.id,
            stage: "connecting-sftp",
            message: t('sftpIpc.proxyOpening'),
          });
          const startMessage = await buildAwsServerProxyStartMessage(
            ctx.awsService,
            {
              region: hydratedHost.awsRegion,
              profileName,
              instanceId: hydratedHost.awsInstanceId,
              availabilityZone,
              sshUsername,
              sshPort,
              publicKey,
            },
          );
          try {
            return await runWithAwsServerProxyAuthRetry(
              ctx.authService,
              (accessToken) => {
                options?.signal.throwIfAborted();
                ensureHostPresent();
                return connect({
                  endpointId,
                  host: hydratedHost.awsInstanceId,
                  port: sshPort,
                  username: sshUsername,
                  authType: "privateKey",
                  privateKeyPem,
                  trustedHostKeyBase64: trustedHostKeysBase64[0],
                  trustedHostKeysBase64,
                  hostId: hydratedHost.id,
                  title: hydratedHost.label,
                  wsProxy: buildAwsWsProxyTarget({
                    serverUrl: ctx.authService.getServerUrl(),
                    accessToken,
                    startMessage,
                  }),
                });
              },
            );
          } catch (error) {
            if (
              error instanceof HostGoneError ||
              (error instanceof Error && /^\[/.test(error.message))
            ) {
              throw error;
            }
            throw ctx.emitSftpConnectionFailureProgress({
              endpointId,
              host: hydratedHost,
              stage: "connecting-sftp",
              error,
            });
          }
        }

        ctx.emitSftpConnectionProgress({
          endpointId,
          hostId: hydratedHost.id,
          stage: "sending-public-key",
          message: t('sftpIpc.pushingKey'),
        });
        try {
          options?.signal.throwIfAborted();
          await ctx.awsService.sendSshPublicKey({
            profileName,
            region: hydratedHost.awsRegion,
            instanceId: hydratedHost.awsInstanceId,
            availabilityZone,
            osUser: sshUsername,
            publicKey,
          });
        } catch (error) {
          throw ctx.emitSftpConnectionFailureProgress({
            endpointId,
            host: hydratedHost,
            stage: "sending-public-key",
            error,
          });
        }

        ctx.emitSftpConnectionProgress({
          endpointId,
          hostId: hydratedHost.id,
          stage: "opening-tunnel",
          message: t('sftpIpc.openingTunnel'),
        });
        const bindPort = await ctx.reserveLoopbackPort();
        let tunnelRuntimeId = "";
        try {
          options?.signal.throwIfAborted();
          ensureHostPresent();
          const tunnel = await ctx.awsSsmTunnelService.start({
            runtimeId: `aws-sftp:${endpointId}`,
            profileName,
            region: hydratedHost.awsRegion,
            instanceId: hydratedHost.awsInstanceId,
            bindAddress: "127.0.0.1",
            bindPort,
            targetPort: sshPort,
          });
          tunnelRuntimeId = tunnel.runtimeId;

          ctx.emitSftpConnectionProgress({
            endpointId,
            hostId: hydratedHost.id,
            stage: "connecting-sftp",
            message: t('sftpIpc.startingSession'),
          });
          const endpoint = await retryAwsSsmSshOperation(async () => {
            // 터널이 열리는 사이 빠졌을 수 있다 — 붙지 않고, 아래에서 터널을 닫는다.
            options?.signal.throwIfAborted();
            ensureHostPresent();
            return connect({
              endpointId,
              host: tunnel.bindAddress,
              port: tunnel.bindPort,
              username: sshUsername,
              authType: "privateKey",
              privateKeyPem,
              trustedHostKeyBase64: trustedHostKeysBase64[0],
              trustedHostKeysBase64,
              hostId: hydratedHost.id,
              title: hydratedHost.label,
            });
          });
          ctx.trackAwsSftpTunnelRuntime(endpoint.id, tunnel.runtimeId);
          return endpoint;
        } catch (error) {
          ctx.clearAwsSftpPreflight(endpointId);
          if (tunnelRuntimeId) {
            await ctx.awsSsmTunnelService.stop(tunnelRuntimeId).catch(() => undefined);
          }
          if (
            error instanceof HostGoneError ||
            (error instanceof Error && /^\[/.test(error.message))
          ) {
            throw error;
          }
          throw ctx.emitSftpConnectionFailureProgress({
            endpointId,
            host: hydratedHost,
            stage: tunnelRuntimeId ? "connecting-sftp" : "opening-tunnel",
            error,
          });
        }
      }

      if (isWarpgateSshHostRecord(typedHost)) {
        const trustedHostKeysBase64 = ctx.resolveTrustedHostKeys({
          id: typedHost.id,
          hostname: typedHost.warpgateSshHost,
          port: typedHost.warpgateSshPort,
        });
        return connect({
          endpointId: input.endpointId,
          host: typedHost.warpgateSshHost,
          port: typedHost.warpgateSshPort,
          username: `${typedHost.warpgateUsername}:${typedHost.warpgateTargetName}`,
          authType: "keyboardInteractive",
          trustedHostKeyBase64: trustedHostKeysBase64[0],
          trustedHostKeysBase64,
          hostId: typedHost.id,
          title: typedHost.label,
        });
      }

      const sshHost = typedHost as SshHostRecord;
      // 쓸 비밀번호가 없는 홉이 있으면 코어를 부르지 않고 그 홉을 알린다(세션과 같다 — ipc/ssh.ts).
      const needsPasswordFor = await findHostNeedingPassword(ctx, sshHost, input.secrets, input.jumpSecrets);
      if (needsPasswordFor) {
        return { credentialsNeeded: { hostId: needsPasswordFor, reason: "missing" as const } };
      }
      const trustedHostKeysBase64 = ctx.resolveTrustedHostKeys(sshHost);
      const { username, authType, secrets, shouldPersistHostSecret, typedUsername } =
        await ctx.resolveSshAuth(sshHost, input.secrets);
      await ctx.ensureCertificateAuthReady(sshHost, secrets, authType);
      const jump = await ctx.resolveJumpHostTarget(sshHost, input.jumpSecrets);
      const hopSecretsToPersist = await collectHopSecretsToPersist(ctx, sshHost, input.jumpSecrets);
      const authAgentEndpoint =
        authType === "agent" ? await resolveLocalAgentEndpoint() : null;

      const endpoint = await connect({
        endpointId: input.endpointId,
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
        // 셸과 같은 경로를 타야 한다. 안 넘기면 tailnet 호스트의 SFTP 가 일반 네트워크로 나간다.
        ...ctx.resolveTailnetRoute(sshHost),
        authAgentEndpointKind: authAgentEndpoint?.kind,
        authAgentEndpoint: authAgentEndpoint?.endpoint,
        hostId: sshHost.id,
        title: sshHost.label,
      }).catch((error: unknown) => {
        // 점프 홉이 인증을 거절했으면 오류 대신 그 홉을 알린다 — 화면이 요청 창을 대상이 아니라 그 홉으로 띄운다.
        const rejectingHop = jumpHostRejectingAuth(ctx, sshHost, error);
        if (!rejectingHop) {
          throw error;
        }
        return {
          credentialsNeeded: {
            hostId: rejectingHop.id,
            reason: "rejected" as const,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      });
      if ("credentialsNeeded" in endpoint) {
        return endpoint;
      }

      if (options?.ephemeral) return endpoint;
      if (shouldPersistHostSecret) {
        await ctx.persistHostSpecificSecret(sshHost.id, sshHost.label, secrets, typedUsername);
      }
      // 요청 창에 넣은 점프 호스트의 값도 그 홉 제자리에(팀 호스트는 내 자격 증명).
      for (const hop of hopSecretsToPersist) {
        await ctx.persistHostSpecificSecret(hop.hostId, hop.label, hop.secrets, hop.username);
      }
      if ((shouldPersistHostSecret && typedUsername) || hopSecretsToPersist.some((hop) => hop.username)) {
        // 개인 호스트면 레코드의 사용자 이름이 바뀌었다 — 화면이 호스트 목록을 다시 읽게 한다.
        ctx.emitWorkspaceChanged?.();
      }

      return endpoint;
}

export function registerSftpIpcHandlers(ctx: MainIpcContext): void {
  ipcMain.handle(
    ipcChannels.sftp.connect,
    async (event, input: DesktopSftpConnectInput) => runWithSftpEndpointOwner(ctx, event, input.endpointId, async () => {
      return connectSftpEndpoint(ctx, input);
    }),
  );

  // 열린 터미널 세션의 SSH 연결 위에 SFTP 를 연다(터미널 끌어다 놓기). 다시 로그인하지 않는다 — 접속할 때마다
  // OTP 를 묻는 호스트도 되는 이유다. 화면에서 가린 세션(MCP 가 쓰는 연결)에는 붙이지 않는다.
  ipcMain.handle(
    ipcChannels.sftp.attach,
    async (event, input: { sessionId?: unknown; endpointId?: unknown }) => {
      const sessionId = typeof input?.sessionId === "string" ? input.sessionId : "";
      const endpointId = typeof input?.endpointId === "string" ? input.endpointId : "";
      if (!sessionId || !endpointId || ctx.coreManager.isSessionHidden(sessionId)) {
        throw new Error(t("core.sftpAttachUnavailable"));
      }
      return runWithSftpEndpointOwner(ctx, event, endpointId, () =>
        ctx.coreManager.sftpAttach({
          sessionId,
          endpointId,
          title: ctx.vaults.getHost(ctx.coreManager.listTabs().find((tab) => tab.sessionId === sessionId)?.hostId ?? "")?.label ?? sessionId,
        }),
      );
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.disconnect,
    async (event, endpointId: string) => {
      assertSftpEndpointAccess(ctx, event, endpointId);
      try {
        await ctx.coreManager.sftpDisconnect(endpointId);
      } finally {
        await ctx.stopAwsSftpTunnelForEndpoint(endpointId);
      }
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.list,
    async (event, input: SftpListInput) => {
      assertSftpEndpointAccess(ctx, event, input.endpointId);
      try {
        return await ctx.coreManager.sftpList(input);
      } catch (error) {
        // 없는 폴더(홈이 없는 계정, 보던 중 지워진 폴더)는 원문("file does not exist")에 어느 폴더인지가 없다.
        if (coreErrorCodesOf(error).errorCode === "not_found") {
          throw new Error(t("core.sftpFolderNotFound", { path: input.path }));
        }
        throw error;
      }
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.mkdir,
    async (event, input: SftpMkdirInput) => {
      assertSftpEndpointAccess(ctx, event, input.endpointId);
      await ctx.coreManager.sftpMkdir(input);
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.rename,
    async (event, input: SftpRenameInput) => {
      assertSftpEndpointAccess(ctx, event, input.endpointId);
      await ctx.coreManager.sftpRename(input);
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.chmod,
    async (event, input: SftpChmodInput) => {
      assertSftpEndpointAccess(ctx, event, input.endpointId);
      await ctx.coreManager.sftpChmod(input);
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.chown,
    async (event, input: SftpChownInput) => {
      assertSftpEndpointAccess(ctx, event, input.endpointId);
      await ctx.coreManager.sftpChown(input);
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.listPrincipals,
    async (event, input: SftpListPrincipalsInput) => {
      assertSftpEndpointAccess(ctx, event, input.endpointId);
      return ctx.coreManager.sftpListPrincipals(input);
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.delete,
    async (event, input: SftpDeleteInput) => {
      assertSftpEndpointAccess(ctx, event, input.endpointId);
      await ctx.coreManager.sftpDelete(input);
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.readFile,
    async (event, input: SftpReadFileInput) => {
      assertSftpEndpointAccess(ctx, event, input.endpointId);
      return ctx.coreManager.sftpReadFile(input);
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.writeFile,
    async (event, input: SftpWriteFileInput) => {
      assertSftpEndpointAccess(ctx, event, input.endpointId);
      await ctx.coreManager.sftpWriteFile(input);
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.startTransfer,
    async (event, input: TransferStartInput) => {
      assertTransferEndpointAccess(ctx, event, input);
      return runWithIpcSessionOwner(ctx, event, () =>
        ctx.coreManager.startSftpTransfer(input),
      );
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.cancelTransfer,
    async (event, jobId: string) => {
      assertSftpTransferAccess(ctx, event, jobId);
      await ctx.coreManager.cancelSftpTransfer(jobId);
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.pauseTransfer,
    async (event, jobId: string) => {
      assertSftpTransferAccess(ctx, event, jobId);
      await ctx.coreManager.pauseSftpTransfer(jobId);
    },
  );

  ipcMain.handle(
    ipcChannels.sftp.resumeTransfer,
    async (event, jobId: string) => {
      assertSftpTransferAccess(ctx, event, jobId);
      await ctx.coreManager.resumeSftpTransfer(jobId);
    },
  );
}
