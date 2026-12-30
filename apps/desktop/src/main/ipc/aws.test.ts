import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../common/ipc-channels";
import { registerAwsIpcHandlers } from "./aws";
import { ecsHost, seed, vaultsWith } from "../vaults.test-support";

const electronSpies = vi.hoisted(() => ({
  ipcMainHandle: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: electronSpies.ipcMainHandle,
  },
}));

describe("registerAwsIpcHandlers", () => {
  beforeEach(() => {
    electronSpies.ipcMainHandle.mockReset();
  });

  function open(awsService: object, records: Record<string, object[]> = {}) {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    electronSpies.ipcMainHandle.mockImplementation((channel, handler) => {
      handlers.set(channel, handler);
    });
    const vaults = vaultsWith(records, { "team-1": {} });
    registerAwsIpcHandlers({ vaults, awsService } as any);
    return { vaults, team: vaults.getScope("team-1")!, call: (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args) };
  }

  it("lists the AWS profiles of the vault the settings screen picks — names only, no keys", async () => {
    const profile = (id: string, name: string) => ({ id, name, kind: "static", region: "ap-northeast-2", accessKeyId: "AK", secretAccessKey: "secret" });
    const { call, team } = open({}, { awsProfiles: [profile("p-1", "personal")] });
    seed(team, { awsProfiles: [profile("t-1", "team-static")] });
    await expect(call(ipcChannels.aws.listProfiles)).resolves.toEqual([{ id: "p-1", name: "personal" }]);
    await expect(call(ipcChannels.aws.listProfiles, "personal")).resolves.toEqual([{ id: "p-1", name: "personal" }]);
    await expect(call(ipcChannels.aws.listProfiles, "team-1")).resolves.toEqual([{ id: "t-1", name: "team-static" }]);
    await expect(call(ipcChannels.aws.listProfiles, "team-gone")).resolves.toEqual([]);
  });

  it("resolves host authentication operations by managed profile ID", async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    electronSpies.ipcMainHandle.mockImplementation((channel, handler) => {
      handlers.set(channel, handler);
    });
    const requireManagedProfileName = vi.fn().mockReturnValue("prod-admin");
    const getProfileStatus = vi.fn().mockResolvedValue({
      profileName: "prod-admin",
      available: true,
      isSsoProfile: true,
      isAuthenticated: false,
    });
    const login = vi.fn().mockResolvedValue(undefined);

    registerAwsIpcHandlers({
      awsService: {
        requireManagedProfileName,
        getProfileStatus,
        login,
      },
    } as any);

    await handlers.get(ipcChannels.aws.getProfileStatusById)?.(
      {},
      "profile-prod",
    );
    await handlers.get(ipcChannels.aws.loginById)?.({}, "profile-prod");

    expect(requireManagedProfileName).toHaveBeenNthCalledWith(
      1,
      "profile-prod",
      null,
    );
    expect(requireManagedProfileName).toHaveBeenNthCalledWith(
      2,
      "profile-prod",
      null,
    );
    expect(getProfileStatus).toHaveBeenCalledWith("prod-admin");
    expect(login).toHaveBeenCalledWith("prod-admin");
  });

  // 설정과 가져오기 창에서 고른 볼트로 간다. 고르지 않았으면 개인이다.
  it.each([
    ["createProfile", (vaultId?: string) => [{ kind: "static", profileName: "prod", accessKeyId: "A", secretAccessKey: "S", vaultId }]],
    ["prepareSsoProfile", (vaultId?: string) => [{ profileName: "corp", ssoStartUrl: "u", ssoRegion: "r", vaultId }]],
    ["getProfileDetails", (vaultId?: string) => ["prod", vaultId]],
    ["updateProfile", (vaultId?: string) => [{ profileName: "prod", accessKeyId: "A", secretAccessKey: "S", vaultId }]],
    ["updateProfileRegion", (vaultId?: string) => [{ profileName: "prod", region: "us-east-1", vaultId }]],
    ["renameProfile", (vaultId?: string) => [{ profileName: "prod", nextProfileName: "prod-2", vaultId }]],
    ["deleteProfile", (vaultId?: string) => ["prod", vaultId]],
    ["getProfileStatus", (vaultId?: string) => ["prod", vaultId]],
    ["login", (vaultId?: string) => ["corp", vaultId]],
    ["listRegions", (vaultId?: string) => ["prod", vaultId]],
    ["listEc2Instances", (vaultId?: string) => ["prod", "us-east-1", vaultId]],
    ["listEcsClusters", (vaultId?: string) => ["prod", "us-east-1", vaultId]],
    ["getWindowsPassword", (vaultId?: string) => [{ profileName: "prod", region: "r", instanceId: "i-win", privateKeyPem: "pem", vaultId }]],
    ["inspectHostSshMetadata", (vaultId?: string) => [{ profileName: "prod", region: "r", instanceId: "i-1", vaultId }]],
  ] as const)("%s goes to the vault the screen picked", async (name, argsFor) => {
    const method = vi.fn().mockResolvedValue(undefined);
    const { call, team, vaults } = open({ [name]: method });
    const scopeOfLastCall = () => method.mock.lastCall!.at(-1);

    await call(ipcChannels.aws[name], ...argsFor("team-1"));
    expect(scopeOfLastCall()).toBe(team);
    await call(ipcChannels.aws[name], ...argsFor());
    expect(scopeOfLastCall()).toBe(vaults.personal);
    await call(ipcChannels.aws[name], ...argsFor("personal"));
    expect(scopeOfLastCall()).toBe(vaults.personal);

    // 이 기기에 없는 팀이면 부르지 않는다(막 빠진 팀을 창이 들고 있을 수 있다).
    method.mockClear();
    await expect(call(ipcChannels.aws[name], ...argsFor("team-gone"))).rejects.toThrow("이 기기에 없는 팀입니다.");
    expect(method).not.toHaveBeenCalled();
  });

  it("retries ECS exec shell setup once with a fresh action context when the cached task selection is stale", async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    electronSpies.ipcMainHandle.mockImplementation((channel, handler) => {
      handlers.set(channel, handler);
    });

    const describeEcsServiceActionContext = vi
      .fn()
      .mockResolvedValueOnce({
        runningTasks: [],
      })
      .mockResolvedValueOnce({
        runningTasks: [
          {
            taskArn: "arn:aws:ecs:ap-northeast-2:123456789012:task/prod/task-1",
            enableExecuteCommand: true,
            containers: [{ containerName: "api" }],
          },
        ],
      });
    const invalidateEcsServiceActionContext = vi.fn();
    const connectAwsSession = vi.fn().mockResolvedValue({ sessionId: "session-1" });
    const startEcsExecSession = vi.fn().mockResolvedValue({
      sessionId: "ecs-sess-1",
      streamUrl: "wss://ssmmessages.ap-northeast-2.amazonaws.com/v1/data-channel/ecs-sess-1",
      tokenValue: "token-ecs-1",
    });
    const noteSessionConfigured = vi.fn();
    const runWithSessionOwner = vi.fn(
      (_ownerWebContentsId: number, action: () => Promise<unknown>) => action(),
    );

    registerAwsIpcHandlers({
      awsService: {
        requireManagedProfileName: vi.fn().mockReturnValue("default"),
        startEcsExecSession,
        describeEcsServiceActionContext,
        invalidateEcsServiceActionContext,
      },
      vaults: vaultsWith({ hosts: [ecsHost("host-1")] }),
      assertAwsEcsHost: vi.fn(),
      coreManager: {
        connectAwsSession,
        runWithSessionOwner,
      },
      sessionReplayService: {
        noteSessionConfigured,
      },
      normalizeEcsExecPermissionError: vi.fn((error) => error as Error),
    } as any);

    const handler = handlers.get(ipcChannels.aws.openEcsExecShell);
    expect(handler).toBeTypeOf("function");
    if (!handler) {
      throw new Error("expected aws.openEcsExecShell handler to be registered");
    }

    await expect(
      handler({ sender: { id: 73 } }, {
        hostId: "host-1",
        serviceName: "api",
        taskArn: "arn:aws:ecs:ap-northeast-2:123456789012:task/prod/task-1",
        containerName: "api",
        cols: 120,
        rows: 40,
      }),
    ).resolves.toEqual({ sessionId: "session-1" });

    expect(runWithSessionOwner).toHaveBeenCalledWith(73, expect.any(Function));
    expect(invalidateEcsServiceActionContext).toHaveBeenCalledWith(
      "default",
      "ap-northeast-2",
      "arn:aws:ecs:ap-northeast-2:123456789012:cluster/prod",
      "api",
    );
    expect(describeEcsServiceActionContext).toHaveBeenCalledTimes(2);
    expect(connectAwsSession).toHaveBeenCalledTimes(1);
    expect(connectAwsSession).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionKind: "aws-ecs-exec",
        connectionDetails: "api · api · task-1",
        ssmSession: {
          sessionId: "ecs-sess-1",
          streamUrl:
            "wss://ssmmessages.ap-northeast-2.amazonaws.com/v1/data-channel/ecs-sess-1",
          tokenValue: "token-ecs-1",
        },
      }),
    );
    expect(noteSessionConfigured).toHaveBeenCalledWith("session-1", 120, 40);
  });

  it("opens the ECS Exec shell over an in-process SSM session when enabled", async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    electronSpies.ipcMainHandle.mockImplementation((channel, handler) => {
      handlers.set(channel, handler);
    });

    const describeEcsServiceActionContext = vi.fn().mockResolvedValue({
      runningTasks: [
        {
          taskArn: "arn:aws:ecs:ap-northeast-2:123456789012:task/prod/task-1",
          enableExecuteCommand: true,
          containers: [{ containerName: "api" }],
        },
      ],
    });
    const startEcsExecSession = vi.fn().mockResolvedValue({
      sessionId: "ecs-sess-1",
      streamUrl: "wss://ssmmessages.ap-northeast-2.amazonaws.com/v1/data-channel/ecs-sess-1",
      tokenValue: "token-ecs-1",
    });
    const ensureAwsCliAvailable = vi.fn().mockResolvedValue(undefined);
    const connectAwsSession = vi.fn().mockResolvedValue({ sessionId: "session-1" });
    const noteSessionConfigured = vi.fn();

    registerAwsIpcHandlers({
      awsService: {
        requireManagedProfileName: vi.fn().mockReturnValue("default"),
        ensureAwsCliAvailable,
        shouldUseInProcessSsm: vi.fn().mockReturnValue(true),
        startEcsExecSession,
        describeEcsServiceActionContext,
        invalidateEcsServiceActionContext: vi.fn(),
      },
      vaults: vaultsWith({ hosts: [ecsHost("host-1")] }),
      assertAwsEcsHost: vi.fn(),
      coreManager: {
        connectAwsSession,
      },
      sessionReplayService: {
        noteSessionConfigured,
      },
      normalizeEcsExecPermissionError: vi.fn((error) => error as Error),
    } as any);

    const handler = handlers.get(ipcChannels.aws.openEcsExecShell);
    if (!handler) {
      throw new Error("expected aws.openEcsExecShell handler to be registered");
    }

    await expect(
      handler({}, {
        hostId: "host-1",
        serviceName: "api",
        taskArn: "arn:aws:ecs:ap-northeast-2:123456789012:task/prod/task-1",
        containerName: "api",
        cols: 120,
        rows: 40,
      }),
    ).resolves.toEqual({ sessionId: "session-1" });

    // No CLI/plugin preflight when running in-process.
    expect(ensureAwsCliAvailable).not.toHaveBeenCalled();
    expect(startEcsExecSession).toHaveBeenCalledWith({
      profileName: "default",
      region: "ap-northeast-2",
      clusterArn: "arn:aws:ecs:ap-northeast-2:123456789012:cluster/prod",
      taskArn: "arn:aws:ecs:ap-northeast-2:123456789012:task/prod/task-1",
      containerName: "api",
      command: "/bin/sh",
    });
    expect(connectAwsSession).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionKind: "aws-ecs-exec",
        connectionDetails: "api · api · task-1",
        ssmSession: {
          sessionId: "ecs-sess-1",
          streamUrl:
            "wss://ssmmessages.ap-northeast-2.amazonaws.com/v1/data-channel/ecs-sess-1",
          tokenValue: "token-ecs-1",
        },
      }),
    );
    expect(noteSessionConfigured).toHaveBeenCalledWith("session-1", 120, 40);
  });

  it("retries ECS tunnel startup once after invalidating the cached action context", async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    electronSpies.ipcMainHandle.mockImplementation((channel, handler) => {
      handlers.set(channel, handler);
    });

    const invalidateEcsServiceActionContext = vi.fn();
    const resolveEcsTaskTunnelTargetForTask = vi
      .fn()
      .mockResolvedValueOnce("ecs:prod_task-1_runtime-old")
      .mockResolvedValueOnce("ecs:prod_task-1_runtime-new");
    const startSsmPortForward = vi
      .fn()
      .mockRejectedValueOnce(new Error("stale target"))
      .mockResolvedValueOnce({ ruleId: "runtime-1" });

    registerAwsIpcHandlers({
      awsService: {
        requireManagedProfileName: vi.fn().mockReturnValue("default"),
        ensureAwsCliAvailable: vi.fn().mockResolvedValue(undefined),
        resolveEcsTaskTunnelTargetForTask,
        invalidateEcsServiceActionContext,
      },
      vaults: vaultsWith({ hosts: [ecsHost("host-1")] }),
      assertAwsEcsHost: vi.fn(),
      coreManager: {
        startSsmPortForward,
      },
    } as any);

    const handler = handlers.get(ipcChannels.aws.startEcsServiceTunnel);
    expect(handler).toBeTypeOf("function");
    if (!handler) {
      throw new Error("expected aws.startEcsServiceTunnel handler to be registered");
    }

    await expect(
      handler({}, {
        hostId: "host-1",
        serviceName: "api",
        taskArn: "arn:aws:ecs:ap-northeast-2:123456789012:task/prod/task-1",
        containerName: "api",
        targetPort: 8080,
        bindAddress: "127.0.0.1",
        bindPort: 18080,
      }),
    ).resolves.toEqual({ ruleId: "runtime-1" });

    expect(invalidateEcsServiceActionContext).toHaveBeenCalledWith(
      "default",
      "ap-northeast-2",
      "arn:aws:ecs:ap-northeast-2:123456789012:cluster/prod",
      "api",
    );
    expect(resolveEcsTaskTunnelTargetForTask).toHaveBeenCalledTimes(2);
    expect(startSsmPortForward).toHaveBeenCalledTimes(2);
  });
});
