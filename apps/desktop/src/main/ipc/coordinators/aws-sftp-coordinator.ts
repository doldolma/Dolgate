import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import {
  getAwsEc2HostSshPort,
  hostRecordToDraft,
  inferAwsSftpDiagnosticReasonCode,
  isAwsEc2HostRecord,
} from "@shared";
import type {
  AwsSftpDiagnosticDetails,
  AwsSftpDiagnosticReasonCode,
  HostDraft,
  HostRecord,
} from "@shared";
import type { AwsService } from "../../aws-service";
import type { HostRepository } from "../../database";
import type { VaultCatalog } from "../../vault-catalog";
import { asOneSave } from "../../vault-history";
import { createEd25519SshKeyPair } from "../../ssh-key-material";
import type {
  AwsConnectionProgressEmitter,
  AwsEc2HostRecord,
  AwsSftpProgressStage,
} from "../context";
import { t } from "../../i18n";
import { getAwsSftpDiagnosticMessage } from "../../../common/aws-diagnostics";
import { logMessage } from "../../activity-log-message";
import { getAwsEc2SftpDisabledMessage } from '../../../common/shared-messages';
import { Fault } from "../../external-mcp/operations";

type AwsSftpStageErrorOptions = {
  reasonCode?: AwsSftpDiagnosticReasonCode;
  diagnosticId?: string;
  details?: AwsSftpDiagnosticDetails;
};

type AwsSftpStageErrorDiagnostic = Required<
  Pick<AwsSftpStageErrorOptions, "reasonCode" | "diagnosticId">
> & {
  stage: AwsSftpProgressStage;
  message: string;
  details: AwsSftpDiagnosticDetails;
};

interface AwsSftpPreflightCacheEntry {
  endpointId: string;
  hostId: string;
  hydratedHost: AwsEc2HostRecord;
  createdAt: number;
}

const AWS_SFTP_PREFLIGHT_CACHE_TTL_MS = 2 * 60_000;

export interface AwsSftpCoordinator {
  emitConnectionFailureProgress: (input: {
    endpointId: string;
    host: AwsEc2HostRecord;
    stage: AwsSftpProgressStage;
    error: unknown;
    reasonCode?: AwsSftpDiagnosticReasonCode;
    details?: AwsSftpDiagnosticDetails;
    emitProgress?: AwsConnectionProgressEmitter;
  }) => Error;
  resolvePreflight: (input: {
    endpointId: string;
    host: AwsEc2HostRecord;
    allowBrowserLogin: boolean;
    signal?: AbortSignal;
    onLogin?: (active: boolean) => void;
    emitProgress?: AwsConnectionProgressEmitter;
  }) => Promise<AwsEc2HostRecord>;
  storePreflight: (endpointId: string, hydratedHost: AwsEc2HostRecord) => void;
  clearPreflight: (endpointId: string) => void;
  consumePreflight: (
    endpointId: string,
    hostId: string,
  ) => AwsEc2HostRecord | null;
  loadHostSshMetadataRecord: (host: AwsEc2HostRecord) => Promise<AwsEc2HostRecord>;
  /** 이번 실행에서 마지막으로 SSH 설정을 확인하지 못한 이유. 확인했거나 해 본 적 없으면 null. */
  sshMetadataErrorOf: (hostId: string) => string | null;
  normalizeEcsExecPermissionError: (error: unknown) => Error;
  createEphemeralAwsSftpKeyPair: () => {
    privateKeyPem: string;
    publicKey: string;
  };
  reserveLoopbackPort: () => Promise<number>;
  formatSftpStageError: (
    stage: AwsSftpProgressStage,
    error: unknown,
    options?: AwsSftpStageErrorOptions,
  ) => Error;
  buildDiagnosticDetails: (
    host: AwsEc2HostRecord,
    extra?: AwsSftpDiagnosticDetails,
  ) => AwsSftpDiagnosticDetails;
}

export function createAwsSftpCoordinator(deps: {
  hosts: HostRepository;
  vaults: VaultCatalog;
  awsService: AwsService;
  queueSync: () => void;
  pullFirst: () => Promise<void>;
  emitSftpConnectionProgress: AwsConnectionProgressEmitter;
  /** 계정 없이 쓰는 중인지 보기 위한 것. 서버 프록시 경로는 계정이 있어야 열린다. */
  isLocalOnly: () => boolean;
}): AwsSftpCoordinator {
  const {
    hosts,
    vaults,
    awsService,
    queueSync,
    pullFirst,
    emitSftpConnectionProgress,
    isLocalOnly,
  } = deps;
  /** SSH 설정을 확인하지 못한 호스트와 그 이유. 이 기기의 이번 일이라 레코드에 적지 않는다(다른 기기까지 올라간다). */
  const sshMetadataErrors = new Map<string, string>();
  const awsSftpPreflightByEndpointId = new Map<
    string,
    AwsSftpPreflightCacheEntry
  >();

  // 지금 레코드를 그대로 옮긴 입력에 바꿀 값만 덮는다(공용 변환). 필드를 나열해 옮기던 때는 시작 명령·에이전트 포워딩을
  // 빠뜨려서, AWS 정보를 새로 읽을 때마다 그 설정이 지워졌다.
  const toAwsHostDraft = (
    host: AwsEc2HostRecord,
    overrides: Partial<Extract<HostDraft, { kind: "aws-ec2" }>> = {},
  ): Extract<HostDraft, { kind: "aws-ec2" }> => ({
    ...(hostRecordToDraft(host) as Extract<HostDraft, { kind: "aws-ec2" }>),
    ...overrides,
  });

  const normalizeEcsExecPermissionError = (error: unknown): Error => {
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : t("awsSftp.ecsShellFailed");
    const normalized = message.trim();

    if (normalized.includes("cloudshell:ApproveCommand")) {
      return new Error(
        t("awsSftp.cloudShellHint"),
      );
    }
    if (normalized.includes("ecs:ExecuteCommand")) {
      return new Error(
        t("awsSftp.ecsExecDenied", { error: normalized }),
      );
    }
    if (normalized.includes("ecs:DescribeTasks")) {
      return new Error(
        t("awsSftp.ecsDescribeDenied", { error: normalized }),
      );
    }
    if (normalized.includes("ssm:StartSession")) {
      return new Error(
        t("awsSftp.ssmDenied", { error: normalized }),
      );
    }
    return new Error(normalized);
  };

  const createEphemeralAwsSftpKeyPair = () => {
    const keyPair = createEd25519SshKeyPair();
    return {
      privateKeyPem: keyPair.privateKeyPem,
      publicKey: keyPair.publicKey,
    };
  };

  const reserveLoopbackPort = async (): Promise<number> =>
    new Promise((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close(() =>
            reject(new Error(t("awsSftp.localPortFailed"))),
          );
          return;
        }
        const port = address.port;
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(port);
        });
      });
    });

  const getSftpStageLabel = (stage: AwsSftpProgressStage): string => {
    switch (stage) {
      case "loading-instance-metadata":
        return t("awsSftp.stage.sshConfig");
      case "checking-profile":
        return t("awsSftp.stage.profile");
      case "browser-login":
        return t("awsSftp.stage.awsLogin");
      case "checking-ssm":
        return t("awsSftp.stage.ssm");
      case "probing-host-key":
        return t("awsSftp.stage.hostKey");
      case "generating-key":
        return t("awsSftp.stage.tempKey");
      case "sending-public-key":
        return t("awsSftp.stage.pushKey");
      case "opening-tunnel":
        return t("awsSftp.stage.tunnel");
      case "connecting-sftp":
        return t("awsSftp.stage.sftp");
      default:
        return "AWS SFTP";
    }
  };

  const sanitizeDiagnosticDetails = (
    details: AwsSftpDiagnosticDetails = {},
  ): AwsSftpDiagnosticDetails => {
    const sanitized: AwsSftpDiagnosticDetails = {};
    for (const [key, value] of Object.entries(details)) {
      if (/password|passphrase|secret|token|credential|privatekey|private_key/i.test(key)) {
        continue;
      }
      if (
        typeof value === "string" &&
        /-----BEGIN|aws_secret_access_key|sessionToken|accessToken/i.test(value)
      ) {
        continue;
      }
      sanitized[key] = value;
    }
    return sanitized;
  };

  const errorMessageOf = (error: unknown): string =>
    error instanceof Error ? error.message : t("aws.error.unknown");

  const formatSftpStageError = (
    stage: AwsSftpProgressStage,
    error: unknown,
    options: AwsSftpStageErrorOptions = {},
  ): Error => {
    const message = errorMessageOf(error);
    const reasonCode =
      options.reasonCode ?? inferAwsSftpDiagnosticReasonCode(stage, message);
    const diagnosticId = options.diagnosticId ?? `aws-sftp-${randomUUID()}`;
    const details = sanitizeDiagnosticDetails(options.details);
    const formatted = new Error(`[${getSftpStageLabel(stage)}] ${message}`);
    Object.assign(formatted, {
      awsSftpDiagnostic: {
        stage,
        reasonCode,
        diagnosticId,
        message,
        details,
      } satisfies AwsSftpStageErrorDiagnostic,
    });
    return formatted;
  };

  const buildDiagnosticDetails = (
    host: AwsEc2HostRecord,
    extra: AwsSftpDiagnosticDetails = {},
  ): AwsSftpDiagnosticDetails =>
    sanitizeDiagnosticDetails({
      hostId: host.id,
      hostLabel: host.label,
      profileName: awsService.requireManagedProfileName(
        host.awsProfileId,
        host.awsProfileName,
      ),
      region: host.awsRegion,
      instanceId: host.awsInstanceId,
      availabilityZone: host.awsAvailabilityZone ?? null,
      sshUsername: host.awsSshUsername ?? null,
      sshPort: getAwsEc2HostSshPort(host),
      ...extra,
    });

  const emitConnectionFailureProgress = (input: {
    endpointId: string;
    host: AwsEc2HostRecord;
    stage: AwsSftpProgressStage;
    error: unknown;
    reasonCode?: AwsSftpDiagnosticReasonCode;
    details?: AwsSftpDiagnosticDetails;
    emitProgress?: AwsConnectionProgressEmitter;
  }): Error => {
    const formatted = formatSftpStageError(input.stage, input.error, {
      reasonCode: input.reasonCode,
      details: buildDiagnosticDetails(input.host, input.details),
    });
    const diagnostic = (formatted as Error & {
      awsSftpDiagnostic?: AwsSftpStageErrorDiagnostic;
    }).awsSftpDiagnostic;
    const emitProgress = input.emitProgress ?? emitSftpConnectionProgress;
    emitProgress({
      endpointId: input.endpointId,
      hostId: input.host.id,
      stage: input.stage,
      message: getAwsSftpDiagnosticMessage(diagnostic?.reasonCode),
      reasonCode: diagnostic?.reasonCode ?? "unknown",
      diagnosticId: diagnostic?.diagnosticId,
      details: diagnostic?.details,
    });
    // MCP 가 정한 이유(호스트 키 거절 등)는 감싸지 않고 돌려준다. 일반 Error 로 감싸면 에이전트는
    // execution_failed 만 받는다 — 명령 실행 쪽(aws-ec2-ssh-over-ssm)은 이미 그대로 넘긴다.
    return input.error instanceof Fault ? input.error : formatted;
  };

  /**
   * AWS 에서 찾은 값만 지금 레코드에 얹어 저장한다. 묻는 데 몇 초가 걸리므로, 묻기 전에 읽은 사본을 통째로 쓰면 그사이 고친
   * 것(이 기기든 다른 기기든)을 덮는다. 사람이 고친 것이 아니라서 볼트 이력 화면에는 보이지 않는다.
   */
  const saveFound = async (
    hostId: string,
    found: (latest: AwsEc2HostRecord) => Partial<Extract<HostDraft, { kind: "aws-ec2" }>>,
  ): Promise<AwsEc2HostRecord> => {
    await pullFirst();
    const latest = requireLatestHost(hostId);
    const saved = asOneSave(() => vaults.updateHost(hostId, toAwsHostDraft(latest, found(latest))), { app: true });
    queueSync();
    return saved as AwsEc2HostRecord;
  };

  const requireLatestHost = (hostId: string): AwsEc2HostRecord => {
    const latest = vaults.getHost(hostId);
    if (!latest || !isAwsEc2HostRecord(latest)) {
      throw new Error("Host not found");
    }
    return latest;
  };

  const hydrateHostForSftp = async (
    host: AwsEc2HostRecord,
  ): Promise<AwsEc2HostRecord> => {
    const needsRefresh =
      !host.awsAvailabilityZone ||
      !host.awsPlatform ||
      !host.awsPrivateIp ||
      !host.awsState;
    if (!needsRefresh) {
      return host;
    }

    const summary = await awsService.describeEc2Instance(
      awsService.requireManagedProfileName(
        host.awsProfileId,
        host.awsProfileName,
      ),
      host.awsRegion,
      host.awsInstanceId,
    );
    if (!summary) {
      return host;
    }

    return saveFound(host.id, (latest) => ({
      awsAvailabilityZone:
        summary.availabilityZone ?? latest.awsAvailabilityZone ?? null,
      awsInstanceName:
        summary.name || latest.awsInstanceName || latest.awsInstanceId,
      awsPlatform: summary.platform ?? latest.awsPlatform ?? null,
      awsPrivateIp: summary.privateIp ?? latest.awsPrivateIp ?? null,
      awsState: summary.state ?? latest.awsState ?? null,
    }));
  };

  // 찾은 값만 저장한다. 확인하지 못한 것은 이번 연결에만 알린다(돌려주는 레코드와 sshMetadataErrorOf).
  const loadHostSshMetadataRecord = async (
    host: AwsEc2HostRecord,
  ): Promise<AwsEc2HostRecord> => {
    const failed = (latest: AwsEc2HostRecord, message: string): AwsEc2HostRecord => {
      sshMetadataErrors.set(host.id, message);
      return { ...latest, awsSshMetadataStatus: "error", awsSshMetadataError: message };
    };
    try {
      const hydratedHost = await hydrateHostForSftp(host);
      const metadata = await awsService.loadHostSshMetadata({
        profileName: awsService.requireManagedProfileName(
          hydratedHost.awsProfileId,
          hydratedHost.awsProfileName,
        ),
        region: hydratedHost.awsRegion,
        instanceId: hydratedHost.awsInstanceId,
      });
      const saved = await saveFound(host.id, (latest) => {
        const username =
          metadata.recommendedUsername?.trim() || latest.awsSshUsername?.trim();
        return {
          awsSshPort: metadata.sshPort,
          ...(username
            ? {
                awsSshUsername: username,
                awsSshMetadataStatus: "ready",
                awsSshMetadataError: null,
              }
            : {}),
        };
      });
      if (!saved.awsSshUsername?.trim()) {
        return failed(saved, t("aws.ssh.noUserCandidates"));
      }
      sshMetadataErrors.delete(host.id);
      return saved;
    } catch (error) {
      return failed(
        requireLatestHost(host.id),
        error instanceof Error ? error.message : t("aws.ssh.configCheckFailed"),
      );
    }
  };

  const prunePreflightCache = () => {
    const now = Date.now();
    for (const [endpointId, entry] of awsSftpPreflightByEndpointId.entries()) {
      if (now - entry.createdAt > AWS_SFTP_PREFLIGHT_CACHE_TTL_MS) {
        awsSftpPreflightByEndpointId.delete(endpointId);
      }
    }
  };

  const storePreflight = (
    endpointId: string,
    hydratedHost: AwsEc2HostRecord,
  ) => {
    const normalizedEndpointId = endpointId.trim();
    if (!normalizedEndpointId) {
      return;
    }
    prunePreflightCache();
    awsSftpPreflightByEndpointId.set(normalizedEndpointId, {
      endpointId: normalizedEndpointId,
      hostId: hydratedHost.id,
      hydratedHost,
      createdAt: Date.now(),
    });
  };

  const clearPreflight = (endpointId: string) => {
    const normalizedEndpointId = endpointId.trim();
    if (!normalizedEndpointId) {
      return;
    }
    awsSftpPreflightByEndpointId.delete(normalizedEndpointId);
  };

  const consumePreflight = (
    endpointId: string,
    hostId: string,
  ): AwsEc2HostRecord | null => {
    const normalizedEndpointId = endpointId.trim();
    if (!normalizedEndpointId) {
      return null;
    }
    prunePreflightCache();
    const cached = awsSftpPreflightByEndpointId.get(normalizedEndpointId);
    if (!cached || cached.hostId !== hostId) {
      return null;
    }
    awsSftpPreflightByEndpointId.delete(normalizedEndpointId);
    return cached.hydratedHost;
  };

  const logins = new Map<string, Promise<unknown>>();
  const resolvePreflight = async (input: {
    endpointId: string;
    host: AwsEc2HostRecord;
    allowBrowserLogin: boolean;
    signal?: AbortSignal;
    onLogin?: (active: boolean) => void;
    emitProgress?: AwsConnectionProgressEmitter;
  }): Promise<AwsEc2HostRecord> => {
    const {
      endpointId,
      host,
      allowBrowserLogin,
      emitProgress = emitSftpConnectionProgress,
    } = input;
    // **AWS 를 부르기 전에 막는다.** 서버 프록시로 설정된 호스트는 우리 서버를 거치는데,
    // 계정이 없으면 그 길이 없다. 프리플라이트를 다 돌고 나서야 토큰이 없다는 것을 알면
    // 프로필 확인·인스턴스 조회·메타데이터까지 기다린 뒤에 실패한다.
    //
    // EC2 경로는 전부 이 함수를 지나므로(프로브·SSH·SFTP·컨테이너·포트포워딩) 여기 한 곳이면
    // 된다 — 분기마다 막으면 하나를 빠뜨린다.
    if (host.awsSsmServerProxyEnabled === true && isLocalOnly()) {
      throw new Error(t("auth.featureNeedsAccount"));
    }

    let currentStage: AwsSftpProgressStage = "checking-profile";

    try {
      const resolvedProfileName = awsService.requireManagedProfileName(
        host.awsProfileId,
        host.awsProfileName,
      );
      emitProgress({
        endpointId,
        hostId: host.id,
        stage: "checking-profile",
        message: t("awsSftp.progress.checkingProfile", { profile: resolvedProfileName }),
      });
      let status = await awsService.getProfileStatus(resolvedProfileName);
      if (!status.isAuthenticated) {
        if (!status.isSsoProfile || !allowBrowserLogin) {
          throw new Error(
            status.errorMessage ||
              t("awsSftp.progress.cliAuthNeeded", { profile: resolvedProfileName }),
          );
        }

        currentStage = "browser-login";
        emitProgress({
          endpointId,
          hostId: host.id,
          stage: "browser-login",
          message: t("awsSftp.progress.browserLogin", { profile: resolvedProfileName }),
        });
        input.signal?.throwIfAborted();
        input.onLogin?.(true);
        try {
          const loginKey = JSON.stringify([host.awsProfileId, resolvedProfileName, vaults.scopeOfHost?.(host.id)?.id]);
          let login = logins.get(loginKey);
          if (!login) {
            login = awsService.login(resolvedProfileName).finally(() => logins.delete(loginKey));
            logins.set(loginKey, login);
          }
          await login;
          input.signal?.throwIfAborted();
        } finally {
          input.onLogin?.(false);
        }

        currentStage = "checking-profile";
        emitProgress({
          endpointId,
          hostId: host.id,
          stage: "checking-profile",
          message: t("awsSftp.progress.checkingLoginResult", { profile: resolvedProfileName }),
        });
        status = await awsService.getProfileStatus(resolvedProfileName);
        if (!status.isAuthenticated) {
          throw new Error(
            status.errorMessage ||
              t("awsSftp.progress.ssoNotVerified"),
          );
        }
      }

      currentStage = "checking-ssm";
      emitProgress({
        endpointId,
        hostId: host.id,
        stage: "checking-ssm",
        message: t("awsSftp.progress.checkingSsm", { label: host.label }),
      });
      input.signal?.throwIfAborted();
      const refreshedHost = await hydrateHostForSftp(host);
      const isManaged = await awsService.isManagedInstance(
        awsService.requireManagedProfileName(
          refreshedHost.awsProfileId,
          refreshedHost.awsProfileName,
        ),
        refreshedHost.awsRegion,
        refreshedHost.awsInstanceId,
      );
      if (!isManaged) {
        throw new Error(t("awsSftp.progress.notManaged"));
      }

      // 지원하지 않는 플랫폼은 SSH 설정을 읽기 전에 걸러낸다. 아래 metadata 로드는
      // AWS-RunShellScript(Linux 전용)를 보내므로 Windows 에서는 "unsupported platform type"
      // 으로 실패한다 — 되지도 않는 호출을 할 이유가 없다.
      // (platform 은 위 hydrateHostForSftp 가 이미 채워 놨다.)
      const disabledReason = getAwsEc2SftpDisabledMessage(refreshedHost);
      if (disabledReason) {
        throw new Error(disabledReason);
      }

      currentStage = "loading-instance-metadata";
      emitProgress({
        endpointId,
        hostId: refreshedHost.id,
        stage: "loading-instance-metadata",
        message: t("awsSftp.progress.checkingSshConfig"),
      });
      input.signal?.throwIfAborted();
      return await loadHostSshMetadataRecord(refreshedHost);
    } catch (error) {
      if (error instanceof Error && /^\[/.test(error.message)) {
        throw error;
      }
      throw emitConnectionFailureProgress({
        endpointId,
        host,
        stage: currentStage,
        error,
        emitProgress,
      });
    }
  };

  return {
    emitConnectionFailureProgress,
    resolvePreflight,
    storePreflight,
    clearPreflight,
    consumePreflight,
    loadHostSshMetadataRecord,
    sshMetadataErrorOf: (hostId) => sshMetadataErrors.get(hostId) ?? null,
    normalizeEcsExecPermissionError,
    createEphemeralAwsSftpKeyPair,
    reserveLoopbackPort,
    formatSftpStageError,
    buildDiagnosticDetails,
  };
}
