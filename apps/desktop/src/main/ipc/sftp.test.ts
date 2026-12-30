import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inferAwsSftpDiagnosticReasonCode } from "@shared";
import { ipcChannels } from "../../common/ipc-channels";

const ipcHandlers = new Map<string, (...args: any[]) => any>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      ipcHandlers.set(channel, handler);
    }),
  },
}));

import { connectSftpEndpoint, registerSftpIpcHandlers } from "./sftp";
import type { VaultSet } from "@shared";
import { vaultsWith } from "../vaults.test-support";
import { withCoreErrorCodes } from "../core-manager";
import { HostGoneError } from "../host-gone-error";

function createAwsHost(overrides = {}) {
  return {
    id: "aws-host-1",
    kind: "aws-ec2" as const,
    label: "AWS Linux",
    awsProfileName: "default",
    awsRegion: "ap-northeast-2",
    awsInstanceId: "i-aws",
    awsAvailabilityZone: "ap-northeast-2a",
    awsInstanceName: "aws-linux",
    awsPlatform: "Linux/UNIX",
    awsPrivateIp: "10.0.0.20",
    awsState: "running",
    awsSshUsername: "ubuntu",
    awsSshPort: 22,
    awsSshMetadataStatus: "ready" as const,
    awsSshMetadataError: null,
    groupName: "Servers",
    tags: [],
    terminalThemeId: null,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function createContext(host = createAwsHost()) {
  const emitSftpConnectionProgress = vi.fn();
  return {
    vaults: vaultsWith({ hosts: [host] }),
    assertSftpCompatibleHost: vi.fn(),
    consumeAwsSftpPreflight: vi.fn().mockReturnValue(host),
    resolveAwsSftpPreflight: vi.fn(),
    awsService: {
      requireManagedProfileName: vi.fn().mockReturnValue("default"),
      sendSshPublicKey: vi.fn().mockResolvedValue(undefined),
    },
    requireTrustedHostKey: vi.fn().mockReturnValue("AAAATEST"),
    requireTrustedHostKeys: vi.fn().mockReturnValue(["AAAATEST"]),
    resolveTrustedHostKeys: vi.fn().mockReturnValue(["AAAATEST"]),
    emitSftpConnectionProgress,
    emitSftpConnectionFailureProgress: vi.fn((input) => {
      const message =
        input.error instanceof Error ? input.error.message : "failed";
      emitSftpConnectionProgress({
        endpointId: input.endpointId,
        hostId: input.host.id,
        stage: input.stage,
        message,
        reasonCode:
          input.reasonCode ??
          inferAwsSftpDiagnosticReasonCode(input.stage, message),
        diagnosticId: "diag-test",
        details: {
          profileName: "default",
          region: input.host.awsRegion,
          instanceId: input.host.awsInstanceId,
        },
      });
      return new Error(`[${input.stage}] ${message}`);
    }),
    createEphemeralAwsSftpKeyPair: vi.fn().mockReturnValue({
      privateKeyPem: "PRIVATE KEY",
      publicKey: "PUBLIC KEY",
    }),
    reserveLoopbackPort: vi.fn().mockResolvedValue(2222),
    awsSsmTunnelService: {
      start: vi.fn().mockResolvedValue({
        runtimeId: "aws-sftp-runtime",
        bindAddress: "127.0.0.1",
        bindPort: 2222,
      }),
      stop: vi.fn().mockResolvedValue(undefined),
    },
    coreManager: {
      registerSftpEndpointOwner: vi.fn(),
      releaseSftpEndpointOwner: vi.fn(),
      assertSftpEndpointOwner: vi.fn(),
      assertSftpTransferOwner: vi.fn(),
      runWithSessionOwner: vi.fn(
        (_ownerWebContentsId: number, action: () => Promise<unknown>) =>
          action(),
      ),
      sftpConnect: vi.fn().mockResolvedValue({
        id: "endpoint-aws",
        kind: "remote",
        hostId: host.id,
        title: host.label,
        path: "/home/ubuntu",
        connectedAt: "2025-01-01T00:00:00.000Z",
      }),
      startSftpTransfer: vi.fn().mockResolvedValue({ id: "transfer-1" }),
    },
    trackAwsSftpTunnelRuntime: vi.fn(),
    clearAwsSftpPreflight: vi.fn(),
  } as any;
}

/** 붙는 사이 호스트가 없어졌다(지웠거나 팀에서 빠졌다). */
function leave(ctx: { vaults: VaultSet }) {
  ctx.vaults.personal.hosts.removeMany(ctx.vaults.listHosts().map(({ id }) => id));
}

describe("registerSftpIpcHandlers", () => {
  beforeEach(() => {
    ipcHandlers.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // SFTP 는 붙은 뒤 바로 저장한다 — 요청 창에서 바꾼 사용자 이름도 함께(개인=레코드, 팀=내 칸).
  it("saves the username typed into the prompt once an SSH host's SFTP connects", async () => {
    const sshHost = {
      id: "ssh-host-1",
      kind: "ssh",
      label: "Files",
      hostname: "files.example.com",
      port: 22,
      username: "ubuntu",
      authType: "password",
    };
    const ctx = createContext(sshHost as never);
    ctx.resolveSshAuth = vi.fn().mockResolvedValue({
      username: "bob",
      authType: "password",
      secrets: { password: "pw" },
      shouldPersistHostSecret: true,
      typedUsername: "bob",
    });
    ctx.ensureCertificateAuthReady = vi.fn();
    ctx.resolveJumpHostTarget = vi.fn().mockResolvedValue(undefined);
    ctx.resolveTailnetRoute = vi.fn(() => ({}));
    ctx.persistHostSpecificSecret = vi.fn().mockResolvedValue(null);
    ctx.emitWorkspaceChanged = vi.fn();
    registerSftpIpcHandlers(ctx);

    await ipcHandlers.get(ipcChannels.sftp.connect)?.(
      { sender: { id: 41 } },
      { hostId: "ssh-host-1", endpointId: "endpoint-ssh", secrets: { username: "bob", password: "pw" } },
    );

    expect(ctx.coreManager.sftpConnect).toHaveBeenCalledWith(expect.objectContaining({ username: "bob" }));
    expect(ctx.persistHostSpecificSecret).toHaveBeenCalledWith("ssh-host-1", "Files", { password: "pw" }, "bob");
    expect(ctx.emitWorkspaceChanged).toHaveBeenCalled();
  });

  // 원문("file does not exist")은 어느 폴더인지 말하지 않는다. 홈이 없는 계정이나 보던 중 지워진 폴더에서 그 폴더를 알려 준다.
  it("names the folder when it does not exist, and leaves other listing errors as they are", async () => {
    const ctx = createContext({ id: "ssh-host-1", kind: "ssh", label: "Files" } as never);
    const missing = withCoreErrorCodes(new Error("file does not exist"), { errorCode: "not_found" });
    const denied = withCoreErrorCodes(new Error("permission denied"), { errorCode: "permission_denied" });
    ctx.coreManager.sftpList = vi.fn().mockRejectedValueOnce(missing).mockRejectedValueOnce(denied);
    registerSftpIpcHandlers(ctx);
    const list = () =>
      ipcHandlers.get(ipcChannels.sftp.list)?.({ sender: { id: 41 } }, { endpointId: "e1", path: "/home/gone" });

    await expect(list()).rejects.toThrow("/home/gone");
    await expect(list()).rejects.toThrow("permission denied");
  });

  describe("jump chains", () => {
    const bastion = { id: "bastion", kind: "ssh", label: "Bastion", hostname: "b.example.com", port: 22, username: "jump", authType: "password" };
    const target = { id: "target", kind: "ssh", label: "Target", hostname: "t.internal", port: 22, username: "app", authType: "password", jumpHostIds: ["bastion"] };

    function chainContext() {
      const ctx = createContext(target as never);
      ctx.vaults = vaultsWith({ hosts: [bastion, target] });
      ctx.resolveSshAuth = vi.fn(async (host: { username: string; authType: string }, provided?: { password?: string }) => ({
        username: host.username,
        authType: host.authType,
        secrets: provided?.password ? { password: provided.password } : {},
        shouldPersistHostSecret: Boolean(provided?.password),
        typedUsername: null,
      }));
      ctx.ensureCertificateAuthReady = vi.fn();
      ctx.resolveJumpHostTarget = vi.fn().mockResolvedValue(undefined);
      ctx.resolveTailnetRoute = vi.fn(() => ({}));
      ctx.persistHostSpecificSecret = vi.fn().mockResolvedValue(null);
      ctx.emitWorkspaceChanged = vi.fn();
      registerSftpIpcHandlers(ctx);
      return ctx;
    }

    it("asks for the jump host's password before calling the core", async () => {
      const ctx = chainContext();
      await expect(
        ipcHandlers.get(ipcChannels.sftp.connect)?.({ sender: { id: 41 } }, { hostId: "target", endpointId: "endpoint-chain" }),
      ).resolves.toEqual({ credentialsNeeded: { hostId: "bastion", reason: "missing" } });
      expect(ctx.coreManager.sftpConnect).not.toHaveBeenCalled();
    });

    // 점프 홉이 거절하면 코어가 깊이를 싣는다 — 대상이 아니라 그 홉을 묻게 알린다.
    it("names the jump host that rejected the login instead of failing", async () => {
      const ctx = chainContext();
      ctx.coreManager.sftpConnect.mockRejectedValueOnce(
        Object.assign(new Error("jump host: ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password]"), { jumpDepth: 1 }),
      );

      await expect(
        ipcHandlers.get(ipcChannels.sftp.connect)?.(
          { sender: { id: 41 } },
          { hostId: "target", endpointId: "endpoint-chain", secrets: { password: "app-pw" }, jumpSecrets: { bastion: { password: "wrong" } } },
        ),
      ).resolves.toEqual({
        credentialsNeeded: {
          hostId: "bastion",
          reason: "rejected",
          message: "jump host: ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password]",
        },
      });
      expect(ctx.persistHostSpecificSecret).not.toHaveBeenCalled();
    });

    it("saves the jump host's prompt value once connected", async () => {
      const ctx = chainContext();
      await ipcHandlers.get(ipcChannels.sftp.connect)?.(
        { sender: { id: 41 } },
        { hostId: "target", endpointId: "endpoint-chain", secrets: { password: "app-pw" }, jumpSecrets: { bastion: { password: "jump-pw" } } },
      );

      expect(ctx.resolveJumpHostTarget).toHaveBeenCalledWith(expect.objectContaining(target), { bastion: { password: "jump-pw" } });
      expect(ctx.persistHostSpecificSecret).toHaveBeenCalledWith("target", "Target", { password: "app-pw" }, null);
      expect(ctx.persistHostSpecificSecret).toHaveBeenCalledWith("bastion", "Bastion", { password: "jump-pw" }, null);
    });
  });

  it("registers endpoint ownership before emitting connection progress", async () => {
    const ctx = createContext(createAwsHost({ awsSshUsername: null }));
    registerSftpIpcHandlers(ctx);

    const handler = ipcHandlers.get(ipcChannels.sftp.connect);
    await expect(
      handler?.(
        { sender: { id: 41 } },
        {
          hostId: "aws-host-1",
          endpointId: "endpoint-owned",
        },
      ),
    ).rejects.toThrow("자동으로 SSH 사용자명을 확인하지 못했습니다.");

    expect(ctx.coreManager.registerSftpEndpointOwner).toHaveBeenCalledWith(
      "endpoint-owned",
      41,
    );
    expect(ctx.coreManager.runWithSessionOwner).toHaveBeenCalledWith(
      41,
      expect.any(Function),
    );
    expect(
      ctx.coreManager.registerSftpEndpointOwner.mock.invocationCallOrder[0],
    ).toBeLessThan(ctx.emitSftpConnectionProgress.mock.invocationCallOrder[0]);
    expect(ctx.coreManager.releaseSftpEndpointOwner).toHaveBeenCalledWith(
      "endpoint-owned",
      41,
    );
  });

  it("binds new transfers to the requesting window and validates remote endpoints", async () => {
    const ctx = createContext();
    registerSftpIpcHandlers(ctx);

    const input = {
      source: { kind: "local" as const, path: "/tmp/local" },
      target: {
        kind: "remote" as const,
        endpointId: "endpoint-owned",
        path: "/tmp/remote",
      },
      items: [
        {
          name: "file.txt",
          path: "/tmp/local/file.txt",
          isDirectory: false,
          size: 10,
        },
      ],
      conflictResolution: "overwrite" as const,
    };
    const handler = ipcHandlers.get(ipcChannels.sftp.startTransfer);

    await expect(handler?.({ sender: { id: 41 } }, input)).resolves.toEqual({
      id: "transfer-1",
    });

    expect(ctx.coreManager.assertSftpEndpointOwner).toHaveBeenCalledWith(
      "endpoint-owned",
      41,
    );
    expect(ctx.coreManager.runWithSessionOwner).toHaveBeenCalledWith(
      41,
      expect.any(Function),
    );
    expect(ctx.coreManager.startSftpTransfer).toHaveBeenCalledWith(input);
  });

  it("emits a missing-username diagnostic when AWS SSH metadata has no username", async () => {
    const ctx = createContext(createAwsHost({ awsSshUsername: null }));
    registerSftpIpcHandlers(ctx);

    const handler = ipcHandlers.get(ipcChannels.sftp.connect);
    expect(handler).toBeTypeOf("function");

    await expect(
      handler?.(null, {
        hostId: "aws-host-1",
        endpointId: "endpoint-aws",
      }),
    ).rejects.toThrow("자동으로 SSH 사용자명을 확인하지 못했습니다.");

    expect(ctx.emitSftpConnectionFailureProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        endpointId: "endpoint-aws",
        stage: "loading-instance-metadata",
        reasonCode: "missing-username",
      }),
    );
    expect(ctx.coreManager.sftpConnect).not.toHaveBeenCalled();
  });

  it("classifies EC2 Instance Connect access errors without passing secrets into diagnostics", async () => {
    const ctx = createContext();
    ctx.awsService.sendSshPublicKey.mockRejectedValue(
      new Error("AccessDeniedException: not authorized"),
    );
    registerSftpIpcHandlers(ctx);

    const handler = ipcHandlers.get(ipcChannels.sftp.connect);
    await expect(
      handler?.(null, {
        hostId: "aws-host-1",
        endpointId: "endpoint-aws",
      }),
    ).rejects.toThrow("AccessDeniedException");

    expect(ctx.emitSftpConnectionFailureProgress).toHaveBeenCalledWith(
      expect.not.objectContaining({
        privateKeyPem: "PRIVATE KEY",
        publicKey: "PUBLIC KEY",
      }),
    );
    expect(ctx.emitSftpConnectionProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "sending-public-key",
        reasonCode: "eic-access-denied",
      }),
    );
  });

  it("emits a tunnel diagnostic and keeps SFTP connect from running when SSM tunnel startup fails", async () => {
    const ctx = createContext();
    ctx.awsSsmTunnelService.start.mockRejectedValue(
      new Error("opening SSM data channel: websocket: bad handshake"),
    );
    registerSftpIpcHandlers(ctx);

    const handler = ipcHandlers.get(ipcChannels.sftp.connect);
    await expect(
      handler?.(null, {
        hostId: "aws-host-1",
        endpointId: "endpoint-aws",
      }),
    ).rejects.toThrow("opening SSM data channel: websocket: bad handshake");

    expect(ctx.emitSftpConnectionFailureProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        endpointId: "endpoint-aws",
        stage: "opening-tunnel",
      }),
    );
    expect(ctx.coreManager.sftpConnect).not.toHaveBeenCalled();
  });

  it("retries AWS SFTP connect once after a transient SSH handshake failure", async () => {
    vi.useFakeTimers();
    const ctx = createContext();
    ctx.coreManager.sftpConnect
      .mockRejectedValueOnce(new Error("ssh handshake failed: EOF"))
      .mockResolvedValueOnce({
        id: "endpoint-aws",
        kind: "remote",
        hostId: "aws-host-1",
        title: "AWS Linux",
        path: "/home/ubuntu",
        connectedAt: "2025-01-01T00:00:00.000Z",
      });
    registerSftpIpcHandlers(ctx);

    const handler = ipcHandlers.get(ipcChannels.sftp.connect);
    const connectPromise = handler?.(null, {
      hostId: "aws-host-1",
      endpointId: "endpoint-aws",
    });
    await vi.advanceTimersByTimeAsync(500);

    await expect(connectPromise).resolves.toMatchObject({
      id: "endpoint-aws",
    });
    expect(ctx.coreManager.sftpConnect).toHaveBeenCalledTimes(2);
    expect(ctx.trackAwsSftpTunnelRuntime).toHaveBeenCalledWith(
      "endpoint-aws",
      "aws-sftp-runtime",
    );
  });

  it("does not retry AWS SFTP connect after an explicit SSH auth failure", async () => {
    const ctx = createContext();
    ctx.coreManager.sftpConnect.mockRejectedValue(
      new Error(
        "ssh handshake failed: ssh: unable to authenticate, attempted methods [none publickey], no supported methods remain",
      ),
    );
    registerSftpIpcHandlers(ctx);

    const handler = ipcHandlers.get(ipcChannels.sftp.connect);
    await expect(
      handler?.(null, {
        hostId: "aws-host-1",
        endpointId: "endpoint-aws",
      }),
    ).rejects.toThrow("unable to authenticate");

    expect(ctx.coreManager.sftpConnect).toHaveBeenCalledTimes(1);
    expect(ctx.emitSftpConnectionProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "connecting-sftp",
        reasonCode: "ssh-auth-failed",
      }),
    );
  });

  // 붙는 사이 호스트가 볼트에서 사라지면(팀에서 빠짐·지움) — 끝점이 아직 없어 닫기가 닿지 않는다. 기다림마다 뒤에서 보고,
  // 없으면 AWS 에 더 손대지 않고 붙지도 않는다. 그 까닭은 단계 문구를 붙이지 않고 그대로 낸다(8-6 결함 ②의 데스크톱 쪽).
  describe("when the host leaves its vault while connecting", () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }

    function connect(ctx: any) {
      registerSftpIpcHandlers(ctx);
      return ipcHandlers.get(ipcChannels.sftp.connect)?.(null, { hostId: "aws-host-1", endpointId: "endpoint-aws" });
    }

    it("does not push the EIC key when the host left during the preflight", async () => {
      const ctx = createContext();
      ctx.consumeAwsSftpPreflight.mockReturnValue(null);
      const preflight = deferred<unknown>();
      ctx.resolveAwsSftpPreflight.mockReturnValue(preflight.promise);

      const result = connect(ctx);
      await vi.waitFor(() => expect(ctx.resolveAwsSftpPreflight).toHaveBeenCalled());
      leave(ctx);
      preflight.resolve(createAwsHost());

      await expect(result).rejects.toThrow(new HostGoneError("Host not found"));
      expect(ctx.awsService.sendSshPublicKey).not.toHaveBeenCalled();
      expect(ctx.coreManager.sftpConnect).not.toHaveBeenCalled();
    });

    it("does not open the tunnel when the host left during the key push", async () => {
      const ctx = createContext();
      const keyPush = deferred<void>();
      ctx.awsService.sendSshPublicKey.mockReturnValue(keyPush.promise);

      const result = connect(ctx);
      await vi.waitFor(() => expect(ctx.awsService.sendSshPublicKey).toHaveBeenCalled());
      leave(ctx);
      keyPush.resolve();

      await expect(result).rejects.toThrow(new HostGoneError("Host not found"));
      expect(ctx.awsSsmTunnelService.start).not.toHaveBeenCalled();
      expect(ctx.coreManager.sftpConnect).not.toHaveBeenCalled();
    });

    it("closes the tunnel without connecting when the host left while it opened", async () => {
      const ctx = createContext();
      const opening = deferred<{ runtimeId: string; bindAddress: string; bindPort: number }>();
      ctx.awsSsmTunnelService.start.mockReturnValue(opening.promise);

      const result = connect(ctx);
      await vi.waitFor(() => expect(ctx.awsSsmTunnelService.start).toHaveBeenCalled());
      leave(ctx);
      opening.resolve({ runtimeId: "aws-sftp-runtime", bindAddress: "127.0.0.1", bindPort: 2222 });

      await expect(result).rejects.toThrow(new HostGoneError("Host not found"));
      expect(ctx.coreManager.sftpConnect).not.toHaveBeenCalled();
      expect(ctx.awsSsmTunnelService.stop).toHaveBeenCalledWith("aws-sftp-runtime");
    });

    it("does not connect through the server proxy, nor refresh the login, when the host left meanwhile", async () => {
      const ctx = createContext(createAwsHost({ awsSsmServerProxyEnabled: true }));
      const envSpec = deferred<{ env: Record<string, string>; unsetEnv: string[] }>();
      ctx.awsService.buildServerProxySessionEnvSpec = vi.fn(() => envSpec.promise);
      ctx.authService = {
        getServerUrl: vi.fn(() => "https://sync.example.test"),
        getAccessToken: vi.fn(() => "token"),
        refreshSession: vi.fn().mockResolvedValue({ status: "authenticated" }),
      };

      const result = connect(ctx);
      await vi.waitFor(() => expect(ctx.awsService.buildServerProxySessionEnvSpec).toHaveBeenCalled());
      leave(ctx);
      envSpec.resolve({ env: {}, unsetEnv: [] });

      await expect(result).rejects.toThrow(new HostGoneError("Host not found"));
      expect(ctx.coreManager.sftpConnect).not.toHaveBeenCalled();
      expect(ctx.authService.refreshSession).not.toHaveBeenCalled();
    });

    // 붙는 중에 팀에서 빠져 코어 매니저가 끊은 것 — 그 까닭을 단계 문구 없이 그대로 낸다.
    it("passes the reason of a connect cut by leaving the team through as is", async () => {
      const ctx = createContext();
      ctx.coreManager.sftpConnect.mockRejectedValue(new HostGoneError("팀에서 빠져 이 연결을 닫았습니다."));

      await expect(connect(ctx)).rejects.toThrow(new HostGoneError("팀에서 빠져 이 연결을 닫았습니다."));
      expect(ctx.coreManager.sftpConnect).toHaveBeenCalledTimes(1);
      expect(ctx.awsSsmTunnelService.stop).toHaveBeenCalledWith("aws-sftp-runtime");
    });
  });

  it("classifies local SSM listener connection refused as a tunnel failure", async () => {
    vi.useFakeTimers();
    const ctx = createContext();
    ctx.coreManager.sftpConnect.mockRejectedValue(
      new Error(
        "dial failed: dial tcp 127.0.0.1:60050: connect: connection refused",
      ),
    );
    registerSftpIpcHandlers(ctx);

    const handler = ipcHandlers.get(ipcChannels.sftp.connect);
    const connectPromise = handler?.(null, {
      hostId: "aws-host-1",
      endpointId: "endpoint-aws",
    });
    const expectation = expect(connectPromise).rejects.toThrow(
      "connection refused",
    );
    await vi.advanceTimersByTimeAsync(500);

    await expectation;
    expect(ctx.coreManager.sftpConnect).toHaveBeenCalledTimes(2);
    expect(ctx.emitSftpConnectionProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "connecting-sftp",
        reasonCode: "tunnel-open-failed",
      }),
    );
  });
});

describe("connectSftpEndpoint", () => {
  // 그만두면 코어의 연결 시도도 끊는다 — MCP 가 따로 연 SFTP 는 OTP 를 물으면 바로 그만두는데, 코어가 답할 사람이 없는
  // 물음을 몇 분이고 기다리면 그 작업이 파일 자리를 쥔 채 멈춘다.
  it("tells the core to stop connecting when the caller gives up", async () => {
    let fail!: (error: Error) => void;
    const coreManager = {
      sftpConnect: vi.fn(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          }),
      ),
      sftpDisconnect: vi.fn(async () => fail(new Error("cancelled"))),
    };
    const host = {
      id: "w",
      kind: "warpgate-ssh",
      label: "nas",
      warpgateSshHost: "nas",
      warpgateSshPort: 2222,
      warpgateUsername: "me",
      warpgateTargetName: "nas",
    };
    const ctx = {
      coreManager,
      vaults: { getHost: () => host },
      assertSftpCompatibleHost: () => undefined,
      resolveTrustedHostKeys: () => ["key"],
    } as never;
    const controller = new AbortController();
    const connecting = connectSftpEndpoint(
      ctx,
      { endpointId: "e1", hostId: "w" } as never,
      { signal: controller.signal, onLogin: () => undefined, ephemeral: true },
    );
    await vi.waitFor(() => expect(coreManager.sftpConnect).toHaveBeenCalled());
    controller.abort();
    await expect(connecting).rejects.toThrow("cancelled");
    expect(coreManager.sftpDisconnect).toHaveBeenCalledWith("e1");
  });
});
