import { describe, expect, it, vi } from "vitest";
import { currentSave } from "../../vault-history";
import { createAwsSftpCoordinator } from "./aws-sftp-coordinator";
import { withVaults } from "../../vault-catalog.test-support";
import { Fault } from "../../external-mcp/operations";

function createAwsHost(overrides: Record<string, unknown> = {}) {
  return {
    id: "host-1",
    kind: "aws-ec2",
    label: "Prod EC2",
    groupName: null,
    tags: [],
    terminalThemeId: null,
    awsProfileId: null,
    awsProfileName: "prod",
    awsRegion: "ap-northeast-2",
    awsInstanceId: "i-123",
    awsAvailabilityZone: "ap-northeast-2a",
    awsInstanceName: "prod",
    awsPlatform: "linux",
    awsPrivateIp: "10.0.0.10",
    awsState: "running",
    awsSshUsername: "ubuntu",
    awsSshPort: 22,
    awsSshMetadataStatus: "ready",
    awsSshMetadataError: null,
    ...overrides,
  } as any;
}

function createCoordinator(
  overrides: Record<string, unknown> = {},
  hostOverrides: Record<string, unknown> = {},
) {
  const host = createAwsHost(hostOverrides);
  // 팀이 없는 카탈로그를 붙인다 — 호스트 쓰기는 이 hosts 목으로 간다.
  const deps = withVaults({
    hosts: {
      update: vi.fn((_id, draft) => ({ ...host, ...draft })),
      getById: vi.fn(() => host),
    },
    awsService: {
      requireManagedProfileName: vi.fn((_id, name) => name),
      getProfileStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
      login: vi.fn().mockResolvedValue(undefined),
      shouldUseInProcessSsm: vi.fn(() => false),
      describeEc2Instance: vi.fn().mockResolvedValue(null),
      isManagedInstance: vi.fn().mockResolvedValue(true),
      loadHostSshMetadata: vi.fn().mockResolvedValue({
        recommendedUsername: "ubuntu",
        sshPort: 22,
      }),
    },
    queueSync: vi.fn(),
    pullFirst: vi.fn(async () => undefined),
    emitSftpConnectionProgress: vi.fn(),
    isLocalOnly: () => false,
    ...overrides,
  } as any);

  return {
    deps,
    host,
    coordinator: createAwsSftpCoordinator(deps),
  };
}

describe("AWS SFTP coordinator", () => {
  it("performs browser login for unauthenticated SSO profiles before preflight", async () => {
    const { deps, coordinator, host } = createCoordinator();
    deps.awsService.getProfileStatus
      .mockResolvedValueOnce({ isAuthenticated: false, isSsoProfile: true })
      .mockResolvedValueOnce({ isAuthenticated: true, isSsoProfile: true });

    await expect(
      coordinator.resolvePreflight({
        endpointId: "endpoint-1",
        host,
        allowBrowserLogin: true,
      }),
    ).resolves.toMatchObject({ id: "host-1" });

    expect(deps.awsService.login).toHaveBeenCalledWith("prod");
  });

  it("emits a sanitized diagnostic when an instance is not managed by SSM", async () => {
    const progress = vi.fn();
    const { deps, coordinator, host } = createCoordinator({
      emitSftpConnectionProgress: progress,
    });
    deps.awsService.isManagedInstance.mockResolvedValue(false);

    await expect(
      coordinator.resolvePreflight({
        endpointId: "endpoint-1",
        host,
        allowBrowserLogin: true,
      }),
    ).rejects.toThrow("[SSM 확인]");

    expect(progress).toHaveBeenLastCalledWith(
      expect.objectContaining({
        endpointId: "endpoint-1",
        hostId: "host-1",
        reasonCode: "not-managed-instance",
      }),
    );
  });

  // 팀 EC2 호스트의 메타데이터는 그 팀 레코드에 쓴다 — 카탈로그가 그 호스트의 볼트로 보낸다.
  it("writes refreshed SSH metadata through the vault that holds the host", async () => {
    const { deps, coordinator, host } = createCoordinator({}, { awsSshUsername: null, awsSshMetadataStatus: "idle" });
    const original = deps.vaults.updateHost;
    const savedBy: unknown[] = [];
    const updateHost = vi.spyOn(deps.vaults, "updateHost").mockImplementation((...args) => {
      savedBy.push(currentSave("team-1").by);
      return original(...args);
    });

    await coordinator.resolvePreflight({ endpointId: "endpoint-1", host, allowBrowserLogin: true });

    expect(updateHost).toHaveBeenCalledWith("host-1", expect.objectContaining({ awsSshMetadataStatus: "ready" }));
    // 앱이 알아낸 값이다 — 볼트 이력 화면에 사람이 고친 것으로 보이지 않는다.
    expect(new Set(savedBy)).toEqual(new Set([{ app: true }]));
  });

  it("preserves the AWS SSM server proxy flag while refreshing SSH metadata", async () => {
    const { deps, coordinator, host } = createCoordinator(
      {},
      {
        awsSsmServerProxyEnabled: true,
        awsSshUsername: null,
        awsSshMetadataStatus: "idle",
      },
    );

    await expect(
      coordinator.resolvePreflight({
        endpointId: "endpoint-1",
        host,
        allowBrowserLogin: true,
      }),
    ).resolves.toMatchObject({
      awsSsmServerProxyEnabled: true,
      awsSshUsername: "ubuntu",
    });

    expect(deps.hosts.update).toHaveBeenCalledOnce();
    expect(deps.hosts.update).toHaveBeenCalledWith(
      "host-1",
      expect.objectContaining({
        awsSsmServerProxyEnabled: true,
        awsSshMetadataStatus: "ready",
        awsSshUsername: "ubuntu",
      }),
    );
  });

  // 붙을 때마다 도는 자동 저장이다. 묻는 데 몇 초가 걸려서, 묻기 전에 읽은 사본을 통째로 쓰면 그사이 고친 것이 되돌아간다.
  it("puts only what AWS answered on the record as it is now, not on the copy it started from", async () => {
    const { deps, coordinator, host } = createCoordinator({}, { awsPrivateIp: null, awsSshUsername: null });
    let current = { ...host };
    deps.hosts.getById.mockImplementation(() => current);
    deps.hosts.update.mockImplementation((_id: string, draft: object) => (current = { ...current, ...draft }));
    deps.awsService.describeEc2Instance.mockImplementation(async () => {
      current = { ...current, label: "renamed on another device" };
      return { availabilityZone: "ap-northeast-2a", name: "prod", platform: "linux", privateIp: "10.0.0.99", state: "running" };
    });
    deps.awsService.loadHostSshMetadata.mockImplementation(async () => {
      current = { ...current, tags: ["edited meanwhile"] };
      return { recommendedUsername: "ubuntu", sshPort: 2222 };
    });

    await expect(
      coordinator.resolvePreflight({ endpointId: "endpoint-1", host, allowBrowserLogin: true }),
    ).resolves.toMatchObject({ awsPrivateIp: "10.0.0.99", awsSshUsername: "ubuntu", awsSshPort: 2222 });

    expect(current).toMatchObject({
      label: "renamed on another device",
      tags: ["edited meanwhile"],
      awsPrivateIp: "10.0.0.99",
      awsSshUsername: "ubuntu",
      awsSshPort: 2222,
    });
    expect(deps.pullFirst.mock.invocationCallOrder[0]).toBeLessThan(deps.hosts.update.mock.invocationCallOrder[0]);
  });

  // 확인하지 못한 것은 이 기기의 이번 일이다 — 적어 두면 그 기록이 다른 기기까지 올라간다.
  it("tells this connection why the SSH check failed without saving it", async () => {
    const { deps, coordinator, host } = createCoordinator();
    deps.awsService.loadHostSshMetadata.mockRejectedValue(new Error("not authorized to perform: ssm:SendCommand"));
    expect(coordinator.sshMetadataErrorOf("host-1")).toBeNull();

    await expect(
      coordinator.resolvePreflight({ endpointId: "endpoint-1", host, allowBrowserLogin: true }),
    ).resolves.toMatchObject({
      awsSshUsername: "ubuntu",
      awsSshMetadataStatus: "error",
      awsSshMetadataError: "not authorized to perform: ssm:SendCommand",
    });
    expect(deps.hosts.update).not.toHaveBeenCalled();
    expect(deps.queueSync).not.toHaveBeenCalled();
    expect(coordinator.sshMetadataErrorOf("host-1")).toBe("not authorized to perform: ssm:SendCommand");

    deps.awsService.loadHostSshMetadata.mockResolvedValue({ recommendedUsername: "ubuntu", sshPort: 22 });
    await coordinator.resolvePreflight({ endpointId: "endpoint-1", host, allowBrowserLogin: true });
    expect(coordinator.sshMetadataErrorOf("host-1")).toBeNull();
  });

  it("saves the port it found and explains when no username could be found", async () => {
    const { deps, coordinator, host } = createCoordinator({}, { awsSshUsername: null, awsSshMetadataStatus: "idle" });
    deps.awsService.loadHostSshMetadata.mockResolvedValue({ recommendedUsername: null, sshPort: 2222 });

    const result = await coordinator.resolvePreflight({ endpointId: "endpoint-1", host, allowBrowserLogin: true });

    expect(result).toMatchObject({ awsSshPort: 2222, awsSshMetadataStatus: "error" });
    expect(result.awsSshMetadataError).toBeTruthy();
    expect(deps.hosts.update).toHaveBeenCalledOnce();
    expect(deps.hosts.update).toHaveBeenCalledWith(
      "host-1",
      expect.objectContaining({ awsSshPort: 2222, awsSshMetadataStatus: "idle", awsSshMetadataError: null }),
    );
  });

  // AWS 정보를 새로 읽어 호스트를 고칠 때 화면에서 정한 설정이 지워지면 안 된다. 예전에는 입력을 만들 때 필드를 나열하다
  // 시작 명령과 에이전트 포워딩을 빠뜨려, 새로 읽을 때마다 그 두 설정이 사라졌다.
  it("keeps the startup command and agent forwarding while refreshing SSH metadata", async () => {
    const startupCommand = { type: "command", command: "cd /srv" };
    const { deps, coordinator, host } = createCoordinator(
      {},
      {
        awsSshUsername: null,
        awsSshMetadataStatus: "idle",
        startupCommand,
        agentForwarding: true,
      },
    );

    await coordinator.resolvePreflight({ endpointId: "endpoint-1", host, allowBrowserLogin: true });

    for (const [, draft] of (deps.hosts.update as ReturnType<typeof vi.fn>).mock.calls)
      expect(draft).toMatchObject({ startupCommand, agentForwarding: true });
    expect(deps.hosts.update).toHaveBeenCalledWith(
      "host-1",
      expect.objectContaining({ awsSshMetadataStatus: "ready" }),
    );
  });

  it("prunes stale preflight cache entries before consuming", () => {
    const { coordinator, host } = createCoordinator();
    const now = 1_800_000;
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(now)
      .mockReturnValueOnce(now + 121_000);

    coordinator.storePreflight("endpoint-1", host);

    expect(coordinator.consumePreflight("endpoint-1", host.id)).toBeNull();
  });

  it("removes secret-looking diagnostic fields", () => {
    const { coordinator, host } = createCoordinator();

    const error = coordinator.formatSftpStageError(
      "checking-profile",
      new Error("boom"),
      {
        details: coordinator.buildDiagnosticDetails(host, {
          password: "hidden",
          accessToken: "hidden",
          safe: "visible",
        }),
      },
    ) as Error & {
      awsSftpDiagnostic?: { details?: Record<string, unknown> };
    };

    expect(error.awsSftpDiagnostic?.details).toMatchObject({ safe: "visible" });
    expect(error.awsSftpDiagnostic?.details).not.toHaveProperty("password");
    expect(error.awsSftpDiagnostic?.details).not.toHaveProperty("accessToken");
  });

  // 서버 프록시로 설정된 호스트는 우리 서버를 거친다. 계정이 없으면 그 길이 없으므로 **AWS 를
  // 부르기 전에** 끝낸다 — 프리플라이트를 다 돌고 나서 실패하면 프로필 확인·인스턴스 조회를
  // 기다린 뒤에야 이유를 듣는다.
  it("계정 없이 쓰는 중이면 서버 프록시 호스트는 AWS 를 부르기 전에 거절한다", async () => {
    const { coordinator, deps, host } = createCoordinator({
      isLocalOnly: () => true,
    });
    const proxyHost = { ...host, awsSsmServerProxyEnabled: true };

    await expect(
      coordinator.resolvePreflight({
        endpointId: "endpoint-1",
        host: proxyHost as never,
        allowBrowserLogin: false,
      }),
    ).rejects.toThrow();

    expect(deps.awsService.getProfileStatus).not.toHaveBeenCalled();
    expect(deps.awsService.describeEc2Instance).not.toHaveBeenCalled();
  });

  // MCP 가 정한 이유(호스트 키 거절 등)는 일반 Error 로 감싸지 않는다 — 감싸면 에이전트는 execution_failed 만 받는다.
  it("passes an MCP fault through while still reporting the failed stage", () => {
    const progress = vi.fn();
    const { coordinator, host } = createCoordinator({
      emitSftpConnectionProgress: progress,
    });
    const fault = new Fault("host_key_rejected");

    expect(
      coordinator.emitConnectionFailureProgress({
        endpointId: "endpoint-1",
        host,
        stage: "probing-host-key",
        error: fault,
        reasonCode: "host-key-missing",
      }),
    ).toBe(fault);
    expect(progress).toHaveBeenLastCalledWith(
      expect.objectContaining({
        endpointId: "endpoint-1",
        stage: "probing-host-key",
        reasonCode: "host-key-missing",
      }),
    );
    const plain = coordinator.emitConnectionFailureProgress({
      endpointId: "endpoint-1",
      host,
      stage: "connecting-sftp",
      error: new Error("ssh: subsystem request failed"),
    });
    expect(plain).not.toBeInstanceOf(Fault);
    expect(plain.message).toMatch(/^\[.+\] ssh: subsystem request failed$/);
  });
});
