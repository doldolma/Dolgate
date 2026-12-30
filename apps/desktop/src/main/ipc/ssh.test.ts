import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../common/ipc-channels";

const ipcHandlers = new Map<string, (...args: any[]) => any>();
const ipcListeners = new Map<string, (...args: any[]) => any>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      ipcHandlers.set(channel, handler);
    }),
    on: vi.fn((channel: string, listener: (...args: any[]) => any) => {
      ipcListeners.set(channel, listener);
    }),
  },
  shell: {
    openExternal: vi.fn(),
  },
}));

vi.mock("./aws-ec2-ssh-over-ssm", () => ({
  connectAwsEc2OverSsm: vi.fn(),
}));

import {
  registerSshIpcHandlers,
  resolveAgentForwardingEndpoint,
} from "./ssh";
import { connectAwsEc2OverSsm } from "./aws-ec2-ssh-over-ssm";
import type { VaultSet } from "@shared";
import { seed, vaultsWith } from "../vaults.test-support";
import { HostGoneError } from "../host-gone-error";

const connectAwsEc2OverSsmMock = vi.mocked(connectAwsEc2OverSsm);

function createContext() {
  // 신뢰 키 조회는 두 이름으로 불린다(엄격/관대). 테스트는 값 하나만 세우면 되도록 같은 mock 을
  // 공유한다 — ssh-core 가 붙는 경로는 관대한 쪽을, AWS SSM·키 설치는 엄격한 쪽을 쓴다.
  const trustedHostKeys = vi.fn();
  return {
    vaults: vaultsWith(),
    activityLogs: {
      append: vi.fn(),
    },
    awsService: {
      requireManagedProfileName: vi.fn(),
      buildManagedSessionEnvSpec: vi.fn(),
      buildServerProxySessionEnvSpec: vi.fn(),
      shouldUseInProcessSsm: vi.fn(() => false),
      startSsmShellSession: vi.fn(),
    },
    coreManager: {
      connect: vi.fn(),
      connectLocalSession: vi.fn(),
      connectAwsSession: vi.fn(),
      connectAwsServerProxySession: vi.fn(),
      flowStart: vi.fn(),
      flowAck: vi.fn(),
      flowStop: vi.fn(),
      flowVisibility: vi.fn(),
    },
    authService: {
      getServerUrl: vi.fn(() => "https://sync.example.com"),
      getAccessToken: vi.fn(() => "access-token"),
      refreshSession: vi.fn(),
    },
    sessionReplayService: {
      noteSessionConfigured: vi.fn(),
    },
    assertSshHost: vi.fn(),
    awsSshMetadataErrorOf: vi.fn((): string | null => null),
    requireTrustedHostKey: vi.fn(),
    resolveTailnetRoute: vi.fn(() => ({})),
    requireTrustedHostKeys: trustedHostKeys,
    resolveTrustedHostKeys: trustedHostKeys,
    resolveSshAuth: vi.fn(),
    resolveJumpHostTarget: vi.fn().mockResolvedValue(undefined),
    ensureCertificateAuthReady: vi.fn(),
    pendingSessionSecrets: new Map(),
  } as any;
}

/** 붙는 사이 호스트가 없어졌다(지웠거나 팀에서 빠졌다). */
function leave(ctx: { vaults: VaultSet }) {
  ctx.vaults.personal.hosts.removeMany(ctx.vaults.listHosts().map(({ id }) => id));
}

describe("registerSshIpcHandlers", () => {
  beforeEach(() => {
    ipcHandlers.clear();
    ipcListeners.clear();
    connectAwsEc2OverSsmMock.mockReset();
    // 기본값: SSH-over-SSM 실패 → 기존 테스트들은 SSM 셸 폴백 경로를 검증한다.
    connectAwsEc2OverSsmMock.mockRejectedValue(new Error("sshd unreachable"));
  });

  it("resolves agent endpoints: shell env override, macOS env, macOS launchctl, and Windows OpenSSH agent", async () => {
    // 셸 해석은 결정성을 위해 스텁(실제 셸을 띄우지 않음).
    const noShell = async () => null;

    // 셸 해석 실패 시 process.env.SSH_AUTH_SOCK 폴백.
    await expect(
      resolveAgentForwardingEndpoint(
        "darwin",
        { SSH_AUTH_SOCK: "/tmp/agent.sock" } as NodeJS.ProcessEnv,
        undefined,
        noShell,
      ),
    ).resolves.toEqual({
      kind: "unix",
      endpoint: "/tmp/agent.sock",
    });

    // env·셸 모두 없으면 macOS launchctl 폴백.
    await expect(
      resolveAgentForwardingEndpoint(
        "darwin",
        {} as NodeJS.ProcessEnv,
        async () => "/private/tmp/com.apple.launchd.agent/Listeners",
        noShell,
      ),
    ).resolves.toEqual({
      kind: "unix",
      endpoint: "/private/tmp/com.apple.launchd.agent/Listeners",
    });

    // 셸 프로필의 SSH_AUTH_SOCK(1Password 등)가 최우선 — env·launchctl보다 앞선다.
    await expect(
      resolveAgentForwardingEndpoint(
        "darwin",
        { SSH_AUTH_SOCK: "/tmp/default.sock" } as NodeJS.ProcessEnv,
        async () => "/tmp/launchctl.sock",
        async () => "/Users/me/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock",
      ),
    ).resolves.toEqual({
      kind: "unix",
      endpoint:
        "/Users/me/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock",
    });

    await expect(
      resolveAgentForwardingEndpoint("win32", {} as NodeJS.ProcessEnv),
    ).resolves.toEqual({
      kind: "windows-openssh-pipe",
      endpoint: "\\\\.\\pipe\\openssh-ssh-agent",
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("configures local terminal lifecycle metadata and replay dimensions", async () => {
    const ctx = createContext();
    ctx.coreManager.connectLocalSession.mockResolvedValue({
      sessionId: "local-session-1",
    });
    registerSshIpcHandlers(ctx);

    const connectLocalHandler = ipcHandlers.get(ipcChannels.ssh.connectLocal);
    await expect(
      connectLocalHandler?.(null, {
        title: "Terminal 2",
        cols: 132,
        rows: 44,
      }),
    ).resolves.toMatchObject({ sessionId: "local-session-1" });

    expect(ctx.coreManager.connectLocalSession).toHaveBeenCalledWith({
      cols: 132,
      rows: 44,
      title: "Terminal 2",
      shellKind: undefined,
      executable: undefined,
      args: undefined,
      env: undefined,
      workingDirectory: undefined,
      lifecycle: {
        hostId: "local-terminal",
        hostLabel: "Local Terminal",
        connectionKind: "local",
      },
    });
    expect(ctx.sessionReplayService.noteSessionConfigured).toHaveBeenCalledWith(
      "local-session-1",
      132,
      44,
    );
  });

  // 출력 흐름 제어 신호는 보내고 잊는다(ipcRenderer.send). 응답이 없으니 이상한 값은 코어로 넘기지 않고 버린다.
  it("forwards output flow control signals to the core and drops malformed ones", () => {
    const ctx = createContext();
    registerSshIpcHandlers(ctx);

    ipcListeners.get(ipcChannels.ssh.flowStart)?.(null, "session-1");
    ipcListeners.get(ipcChannels.ssh.flowAck)?.(null, "session-1", 131072.7);
    ipcListeners.get(ipcChannels.ssh.flowStop)?.(null, "session-1");
    expect(ctx.coreManager.flowStart).toHaveBeenCalledWith("session-1");
    expect(ctx.coreManager.flowAck).toHaveBeenCalledWith("session-1", 131072);
    expect(ctx.coreManager.flowStop).toHaveBeenCalledWith("session-1");

    ipcListeners.get(ipcChannels.ssh.flowVisibility)?.(null, "session-1", true);
    expect(ctx.coreManager.flowVisibility).toHaveBeenCalledWith("session-1", true);

    ipcListeners.get(ipcChannels.ssh.flowStart)?.(null, 42);
    ipcListeners.get(ipcChannels.ssh.flowAck)?.(null, "session-1", -1);
    ipcListeners.get(ipcChannels.ssh.flowAck)?.(null, "session-1", Number.NaN);
    ipcListeners.get(ipcChannels.ssh.flowAck)?.(null, "session-1", "131072");
    ipcListeners.get(ipcChannels.ssh.flowVisibility)?.(null, "session-1", "true");
    expect(ctx.coreManager.flowStart).toHaveBeenCalledTimes(1);
    expect(ctx.coreManager.flowAck).toHaveBeenCalledTimes(1);
    expect(ctx.coreManager.flowVisibility).toHaveBeenCalledTimes(1);
  });

  // 숨은 창의 세션은 코어가 안전망으로 풀지 않는다. 그 창이 닫히거나 렌더러가 죽으면 메인이 대신 끝낸다.
  it("stops output flow control for every session of a renderer that goes away", () => {
    const ctx = createContext();
    registerSshIpcHandlers(ctx);
    const handlers = new Map<string, Array<() => void>>();
    const sender = {
      on: vi.fn((name: string, handler: () => void) => {
        handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      }),
      once: vi.fn((name: string, handler: () => void) => {
        handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      }),
    };
    const event = { sender };

    ipcListeners.get(ipcChannels.ssh.flowStart)?.(event, "session-1");
    ipcListeners.get(ipcChannels.ssh.flowStart)?.(event, "session-2");
    ipcListeners.get(ipcChannels.ssh.flowStart)?.(event, "session-3");
    // 직접 끊은 구독은 다시 끊지 않는다.
    ipcListeners.get(ipcChannels.ssh.flowStop)?.(event, "session-3");
    expect(sender.on).toHaveBeenCalledTimes(1);
    expect(sender.once).toHaveBeenCalledTimes(1);
    ctx.coreManager.flowStop.mockClear();

    for (const handler of handlers.get("render-process-gone") ?? []) handler();
    expect(ctx.coreManager.flowStop.mock.calls).toEqual([["session-1"], ["session-2"]]);

    // 같은 창이 다시 구독한 뒤 닫히면 그 세션만 끝낸다.
    ctx.coreManager.flowStop.mockClear();
    ipcListeners.get(ipcChannels.ssh.flowStart)?.(event, "session-4");
    for (const handler of handlers.get("destroyed") ?? []) handler();
    expect(ctx.coreManager.flowStop.mock.calls).toEqual([["session-4"]]);
  });

  it("blocks certificate auth before connect when certificate inspection reports an error", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "host-1",
      kind: "ssh",
      label: "Prod",
      hostname: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "certificate",
      secretRef: "secret-1",
    }] });
    ctx.requireTrustedHostKey.mockReturnValue("trusted");
    ctx.requireTrustedHostKeys.mockReturnValue(["trusted"]);
    ctx.resolveSshAuth.mockImplementation(async (host: { authType: string }) => ({
      username: "ubuntu",
      authType: host.authType,
      secrets: {
        privateKeyPem: "PRIVATE KEY",
        certificateText: "CERTIFICATE",
      },
      shouldPersistHostSecret: false,
    }));
    ctx.ensureCertificateAuthReady.mockRejectedValue(
      new Error(
        "SSH 인증서가 만료되었습니다. 새 인증서를 가져와 다시 시도하세요.",
      ),
    );

    registerSshIpcHandlers(ctx);

    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);
    expect(connectHandler).toBeTypeOf("function");

    await expect(
      connectHandler?.(null, {
        hostId: "host-1",
        cols: 120,
        rows: 32,
      }),
    ).rejects.toThrow(
      "SSH 인증서가 만료되었습니다. 새 인증서를 가져와 다시 시도하세요.",
    );
    expect(ctx.coreManager.connect).not.toHaveBeenCalled();
  });

  // 요청 창에서 바꾼 사용자 이름은 이번 시도에 쓰고, 붙으면 저장하도록 세션에 걸어 둔다(코어 이벤트 다리가 저장).
  it("connects with the username typed into the prompt and keeps it until the session connects", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "host-1",
      kind: "ssh",
      label: "Prod",
      hostname: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "password",
    }] });
    ctx.requireTrustedHostKeys.mockReturnValue(["trusted"]);
    ctx.resolveSshAuth.mockResolvedValue({
      username: "bob",
      authType: "password",
      secrets: { password: "pw" },
      shouldPersistHostSecret: true,
      typedUsername: "bob",
    });
    ctx.coreManager.connect.mockResolvedValue({ sessionId: "session-ssh" });
    registerSshIpcHandlers(ctx);

    await ipcHandlers.get(ipcChannels.ssh.connect)?.(null, {
      hostId: "host-1",
      cols: 120,
      rows: 32,
      secrets: { username: "bob", password: "pw" },
    });

    expect(ctx.coreManager.connect).toHaveBeenCalledWith(expect.objectContaining({ username: "bob" }));
    expect(ctx.pendingSessionSecrets.get("session-ssh")).toEqual({
      hostId: "host-1",
      label: "Prod",
      secrets: { password: "pw" },
      username: "bob",
    });
  });

  // 비밀번호 빼고 공유한 팀 호스트가 점프를 거치면, 요청 창이 대상만 물어 베스천 비밀번호를 넣을 길이 없었다.
  // 붙기 전에 쓸 비밀번호가 없는 홉을 체인 순서대로 찾아 코어를 부르지 않고 알린다.
  describe("password checks along the jump chain", () => {
    const bastion = { id: "bastion", kind: "ssh", label: "Bastion", hostname: "b.example.com", port: 22, username: "jump", authType: "password" };
    const target = { id: "target", kind: "ssh", label: "Target", hostname: "t.internal", port: 22, username: "app", authType: "password", jumpHostIds: ["bastion"] };

    function chainContext() {
      const ctx = createContext();
      seed(ctx.vaults.personal, { hosts: [bastion, target] });
      ctx.requireTrustedHostKeys.mockReturnValue(["trusted"]);
      ctx.resolveSshAuth.mockImplementation(async (host: { username: string; authType: string }, provided?: { password?: string }) => ({
        username: host.username,
        authType: host.authType,
        secrets: provided?.password ? { password: provided.password } : {},
        shouldPersistHostSecret: Boolean(provided?.password),
        typedUsername: null,
      }));
      ctx.coreManager.connect.mockResolvedValue({ sessionId: "session-chain" });
      registerSshIpcHandlers(ctx);
      return ctx;
    }

    it("asks for the jump host first, then the target, without calling the core", async () => {
      const ctx = chainContext();
      const connect = ipcHandlers.get(ipcChannels.ssh.connect)!;

      await expect(connect(null, { hostId: "target", cols: 120, rows: 32 })).resolves.toEqual({
        credentialsNeeded: { hostId: "bastion", reason: "missing" },
      });
      await expect(
        connect(null, { hostId: "target", cols: 120, rows: 32, jumpSecrets: { bastion: { password: "jump-pw" } } }),
      ).resolves.toEqual({ credentialsNeeded: { hostId: "target", reason: "missing" } });
      expect(ctx.coreManager.connect).not.toHaveBeenCalled();
    });

    it("connects with this attempt's jump values and keeps them to save once the session connects", async () => {
      const ctx = chainContext();

      await ipcHandlers.get(ipcChannels.ssh.connect)?.(null, {
        hostId: "target",
        cols: 120,
        rows: 32,
        secrets: { password: "app-pw" },
        jumpSecrets: { bastion: { password: "jump-pw" } },
      });

      expect(ctx.resolveJumpHostTarget).toHaveBeenCalledWith(expect.objectContaining(target), { bastion: { password: "jump-pw" } });
      expect(ctx.pendingSessionSecrets.get("session-chain")).toEqual({
        hostId: "target",
        label: "Target",
        secrets: { password: "app-pw" },
        username: null,
        jumps: [{ hostId: "bastion", label: "Bastion", secrets: { password: "jump-pw" }, username: null }],
      });
    });
  });

  it("forwards startup commands for direct SSH sessions", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "host-1",
      kind: "ssh",
      label: "Prod",
      hostname: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "password",
    }] });
    ctx.requireTrustedHostKeys.mockReturnValue(["trusted"]);
    ctx.resolveSshAuth.mockImplementation(async (host: { authType: string }) => ({
      username: "ubuntu",
      authType: host.authType,
      secrets: { password: "secret" },
      shouldPersistHostSecret: false,
    }));
    ctx.coreManager.connect.mockResolvedValue({ sessionId: "session-ssh" });
    registerSshIpcHandlers(ctx);

    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);
    await connectHandler?.(null, {
      hostId: "host-1",
      cols: 120,
      rows: 32,
      startupCommand: "cd /srv/app",
    });

    expect(ctx.coreManager.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: "ssh",
        startupCommand: "cd /srv/app",
      }),
    );
  });

  it("forwards SSH agent forwarding settings for direct SSH sessions", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "host-1",
      kind: "ssh",
      label: "Prod",
      hostname: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "password",
      agentForwarding: true,
    }] });
    ctx.requireTrustedHostKeys.mockReturnValue(["trusted"]);
    ctx.resolveSshAuth.mockImplementation(async (host: { authType: string }) => ({
      username: "ubuntu",
      authType: host.authType,
      secrets: { password: "secret" },
      shouldPersistHostSecret: false,
    }));
    ctx.coreManager.connect.mockResolvedValue({ sessionId: "session-ssh" });
    vi.stubEnv("SSH_AUTH_SOCK", "/tmp/dolgate-agent.sock");
    registerSshIpcHandlers(ctx);

    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);
    await connectHandler?.(null, {
      hostId: "host-1",
      cols: 120,
      rows: 32,
    });

    const expectedEndpoint =
      process.platform === "win32"
        ? {
            agentForwardingEndpointKind: "windows-openssh-pipe",
            agentForwardingEndpoint: "\\\\.\\pipe\\openssh-ssh-agent",
          }
        : {
            agentForwardingEndpointKind: "unix",
            agentForwardingEndpoint: "/tmp/dolgate-agent.sock",
          };
    expect(ctx.coreManager.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        agentForwarding: true,
        ...expectedEndpoint,
      }),
    );
  });

  it("forwards startup commands for Warpgate SSH sessions", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "warpgate-1",
      kind: "warpgate-ssh",
      label: "Warpgate Prod",
      warpgateBaseUrl: "https://warpgate.example.com",
      warpgateSshHost: "warpgate.example.com",
      warpgateSshPort: 2222,
      warpgateTargetId: "target-1",
      warpgateTargetName: "prod",
      warpgateUsername: "operator",
    }] });
    ctx.requireTrustedHostKeys.mockReturnValue(["trusted"]);
    ctx.coreManager.connect.mockResolvedValue({ sessionId: "session-warpgate" });
    registerSshIpcHandlers(ctx);

    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);
    await connectHandler?.(null, {
      hostId: "warpgate-1",
      cols: 120,
      rows: 32,
      startupCommand: "tmux attach",
    });

    expect(ctx.coreManager.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: "warpgate",
        startupCommand: "tmux attach",
      }),
    );
  });

  it("uses the local AWS SSM session path when server proxy is disabled", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-1",
      kind: "aws-ec2",
      label: "AWS Prod",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-southeast-2",
      awsInstanceId: "i-123",
      awsSsmServerProxyEnabled: false,
    }] });
    ctx.awsService.requireManagedProfileName.mockReturnValue("managed-prod");
    ctx.awsService.buildManagedSessionEnvSpec.mockReturnValue({
      env: { AWS_CONFIG_FILE: "/managed/config" },
      unsetEnv: ["AWS_PROFILE"],
    });
    ctx.coreManager.connectAwsSession.mockResolvedValue({ sessionId: "session-local-aws" });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, {
        hostId: "aws-host-1",
        cols: 120,
        rows: 32,
        startupCommand: "sudo -i",
      }),
    ).resolves.toMatchObject({ sessionId: "session-local-aws" });

    expect(ctx.coreManager.connectAwsSession).toHaveBeenCalledWith(
      expect.objectContaining({
        profileName: "managed-prod",
        region: "ap-southeast-2",
        instanceId: "i-123",
        env: { AWS_CONFIG_FILE: "/managed/config" },
        unsetEnv: ["AWS_PROFILE"],
        startupCommand: "sudo -i",
      }),
    );
    expect(ctx.awsService.startSsmShellSession).not.toHaveBeenCalled();
    expect(ctx.coreManager.connectAwsServerProxySession).not.toHaveBeenCalled();
  });

  it("issues an in-process SSM session token and forwards it to the core", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-1",
      kind: "aws-ec2",
      label: "AWS Prod",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-southeast-2",
      awsInstanceId: "i-123",
      awsSsmServerProxyEnabled: false,
    }] });
    ctx.awsService.requireManagedProfileName.mockReturnValue("managed-prod");
    ctx.awsService.buildManagedSessionEnvSpec.mockReturnValue({
      env: { AWS_CONFIG_FILE: "/managed/config" },
      unsetEnv: ["AWS_PROFILE"],
    });
    ctx.awsService.shouldUseInProcessSsm.mockReturnValue(true);
    ctx.awsService.startSsmShellSession.mockResolvedValue({
      sessionId: "ssm-sess-1",
      streamUrl: "wss://ssmmessages.ap-southeast-2.amazonaws.com/v1/data-channel/ssm-sess-1",
      tokenValue: "token-1",
    });
    ctx.coreManager.connectAwsSession.mockResolvedValue({ sessionId: "session-local-aws" });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, {
        hostId: "aws-host-1",
        cols: 120,
        rows: 32,
      }),
    ).resolves.toMatchObject({ sessionId: "session-local-aws" });

    expect(ctx.awsService.startSsmShellSession).toHaveBeenCalledWith(
      "managed-prod",
      "ap-southeast-2",
      "i-123",
    );
    expect(ctx.coreManager.connectAwsSession).toHaveBeenCalledWith(
      expect.objectContaining({
        ssmSession: {
          sessionId: "ssm-sess-1",
          streamUrl:
            "wss://ssmmessages.ap-southeast-2.amazonaws.com/v1/data-channel/ssm-sess-1",
          tokenValue: "token-1",
        },
      }),
    );
  });

  // Windows 인스턴스에서 SSH-over-SSM 은 성공할 수가 없다 — EC2 Instance Connect 로 임시 공개키를
  // 밀어 넣어 인증하는데 EIC 는 Linux 전용이다. 시도하면 "공개키 전송 중"을 띄웠다가 EIC 오류로
  // 떨어지고, 폴백 기억은 10분이면 만료돼 같은 실패를 주기적으로 반복한다.
  it("skips the SSH-over-SSM attempt for Windows instances and goes straight to the SSM shell", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-win",
      kind: "aws-ec2",
      label: "AWS Win",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-southeast-2",
      awsInstanceId: "i-win",
      awsPlatform: "Windows",
      awsSsmServerProxyEnabled: false,
    }] });
    ctx.awsService.requireManagedProfileName.mockReturnValue("managed-prod");
    ctx.awsService.buildManagedSessionEnvSpec.mockReturnValue({
      env: {},
      unsetEnv: [],
    });
    ctx.awsService.shouldUseInProcessSsm.mockReturnValue(false);
    ctx.coreManager.connectAwsSession.mockResolvedValue({
      sessionId: "session-win",
    });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, { hostId: "aws-host-win", cols: 120, rows: 32 }),
    ).resolves.toMatchObject({ sessionId: "session-win" });

    expect(connectAwsEc2OverSsmMock).not.toHaveBeenCalled();
    expect(ctx.coreManager.connectAwsSession).toHaveBeenCalled();
    // 시도조차 안 했으니 "폴백했다"는 경고도 남기면 안 된다.
    expect(ctx.activityLogs.append).not.toHaveBeenCalled();
  });

  /**
   * 폴백은 **오류가 아니다** — 연결은 됐다. 그래서 지금까지 활동 로그 한 줄이 전부였고, 사용자는
   * 자기가 SSM 셸에 있다는 사실조차 몰랐다(자동완성도 도커 섹션도 없는 채로). 실제로 그 상태로
   * 한참을 헤맸다. 연결 결과에 한 줄을 실어 화면이 말하게 한다.
   */
  it("tells the session it fell back to the SSM shell, and why", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-fallback",
      kind: "aws-ec2",
      label: "AWS Linux",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-fallback",
      awsSshUsername: "ec2-user",
      awsSsmServerProxyEnabled: false,
    }] });
    ctx.awsService.requireManagedProfileName.mockReturnValue("managed-prod");
    ctx.awsService.buildManagedSessionEnvSpec.mockReturnValue({ env: {}, unsetEnv: [] });
    ctx.awsService.shouldUseInProcessSsm.mockReturnValue(false);
    connectAwsEc2OverSsmMock.mockRejectedValue(
      new Error("ssh handshake failed: unable to authenticate"),
    );
    ctx.coreManager.connectAwsSession.mockResolvedValue({ sessionId: "session-fb" });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);
    const result = (await connectHandler?.(null, {
      hostId: "aws-host-fallback",
      cols: 120,
      rows: 32,
    })) as {
      sessionId: string;
      awsTransport?: string;
      awsFallback?: { reason: string; remembered: boolean; unverifiedUsername: string | null };
    };

    expect(result.sessionId).toBe("session-fb");
    expect(result.awsTransport).toBe("ssm-shell");
    // 이유는 원격이 낸 원문 그대로 넘긴다 — 벗기는 것은 화면의 일이다.
    expect(result.awsFallback?.reason).toContain("unable to authenticate");
    expect(result.awsFallback?.remembered).toBe(false);
    // 사용자명 프로브가 막히지 않은 호스트라 그 얘기는 하지 않는다.
    expect(result.awsFallback?.unverifiedUsername).toBeNull();
  });

  /**
   * 사용자명 프로브(`ssm:SendCommand`)가 막힌 호스트는 앱이 저장된 값을 그대로 쓴다 — 그 값이
   * 기본 추정치일 수 있는데 그 사실이 어디에도 없었다. 없는 사용자에게 EIC 로 키를 밀면 AWS 는
   * 성공을 주고 sshd 만 거부해서, 실패가 엉뚱한 모습으로 나타난다.
   */
  it("names the unverified username when the metadata probe was denied", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-unverified",
      kind: "aws-ec2",
      label: "AWS Linux",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-unverified",
      awsSshUsername: "ec2-user",
      awsSsmServerProxyEnabled: false,
    }] });
    ctx.awsSshMetadataErrorOf.mockReturnValue(
      "[SSM 명령 전송] ... not authorized to perform: ssm:SendCommand ...",
    );
    ctx.awsService.requireManagedProfileName.mockReturnValue("managed-prod");
    ctx.awsService.buildManagedSessionEnvSpec.mockReturnValue({ env: {}, unsetEnv: [] });
    ctx.awsService.shouldUseInProcessSsm.mockReturnValue(false);
    connectAwsEc2OverSsmMock.mockRejectedValue(
      new Error("ssh handshake failed: unable to authenticate"),
    );
    ctx.coreManager.connectAwsSession.mockResolvedValue({ sessionId: "session-unv" });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);
    const result = (await connectHandler?.(null, {
      hostId: "aws-host-unverified",
      cols: 120,
      rows: 32,
    })) as { awsFallback?: { unverifiedUsername: string | null } };

    expect(result.awsFallback?.unverifiedUsername).toBe("ec2-user");
  });

  /**
   * 기억으로 SSH 를 건너뛰는 접속은 이번에는 아무것도 실패하지 않는다 — 그래서 실패 경로가
   * 만드는 알림이 없다. 사용자 입장에서는 제일 헷갈리는 자리다: 권한을 고쳤는데도 10분 동안
   * SSM 셸로 붙는다. 그때도 왜 그런지, 처음 실패한 이유가 무엇이었는지 말해야 한다.
   */
  it("still tells the session why when the fallback memo skips SSH", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-memo",
      kind: "aws-ec2",
      label: "AWS Linux",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-memo",
      awsSshUsername: "ubuntu",
      awsSsmServerProxyEnabled: false,
    }] });
    ctx.awsService.requireManagedProfileName.mockReturnValue("managed-prod");
    ctx.awsService.buildManagedSessionEnvSpec.mockReturnValue({ env: {}, unsetEnv: [] });
    ctx.awsService.shouldUseInProcessSsm.mockReturnValue(false);
    connectAwsEc2OverSsmMock.mockRejectedValue(new Error("sshd unreachable"));
    ctx.coreManager.connectAwsSession.mockResolvedValue({ sessionId: "session-memo" });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);
    const connect = () =>
      connectHandler?.(null, { hostId: "aws-host-memo", cols: 120, rows: 32 }) as Promise<{
        awsTransport?: string;
        awsFallback?: { reason: string; remembered: boolean };
      }>;

    // 1차: SSH 실패 → 폴백 + 기억.
    const first = await connect();
    expect(first.awsTransport).toBe("ssm-shell");
    expect(first.awsFallback).toMatchObject({ reason: "sshd unreachable", remembered: false });
    expect(connectAwsEc2OverSsmMock).toHaveBeenCalledTimes(1);

    // 2차(10분 안): SSH 를 시도조차 안 한다 — 그래도 사연은 있고, 처음 실패한 이유를 말한다.
    const second = await connect();
    expect(connectAwsEc2OverSsmMock).toHaveBeenCalledTimes(1);
    expect(second.awsTransport).toBe("ssm-shell");
    // 이번에는 실패한 것이 없으므로 "붙지 못해" 가 아니라 기억 때문임을 표시한다.
    expect(second.awsFallback).toMatchObject({ reason: "sshd unreachable", remembered: true });
  });

  it("still attempts SSH-over-SSM for non-Windows instances", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-linux",
      kind: "aws-ec2",
      label: "AWS Linux",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-southeast-2",
      awsInstanceId: "i-linux",
      awsPlatform: "Linux/UNIX",
      awsSsmServerProxyEnabled: false,
    }] });
    ctx.awsService.requireManagedProfileName.mockReturnValue("managed-prod");
    ctx.awsService.buildManagedSessionEnvSpec.mockReturnValue({
      env: {},
      unsetEnv: [],
    });
    ctx.awsService.shouldUseInProcessSsm.mockReturnValue(false);
    ctx.coreManager.connectAwsSession.mockResolvedValue({
      sessionId: "session-linux",
    });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, { hostId: "aws-host-linux", cols: 120, rows: 32 }),
    ).resolves.toMatchObject({ sessionId: "session-linux" });

    expect(connectAwsEc2OverSsmMock).toHaveBeenCalled();
  });

  it("rejects a tmux connect on Windows instead of silently opening a plain SSM shell", async () => {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-win",
      kind: "aws-ec2",
      label: "AWS Win",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-southeast-2",
      awsInstanceId: "i-win",
      awsPlatform: "Windows",
      awsSsmServerProxyEnabled: false,
    }] });
    ctx.awsService.requireManagedProfileName.mockReturnValue("managed-prod");
    ctx.awsService.buildManagedSessionEnvSpec.mockReturnValue({
      env: {},
      unsetEnv: [],
    });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, {
        hostId: "aws-host-win",
        cols: 120,
        rows: 32,
        tmux: true,
      }),
    ).rejects.toThrow(/tmux/i);

    expect(connectAwsEc2OverSsmMock).not.toHaveBeenCalled();
    expect(ctx.coreManager.connectAwsSession).not.toHaveBeenCalled();
  });

  it("uses the server proxy AWS SSM session path when enabled", async () => {
    const ctx = createContext();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            serverVersion: "test",
            capabilities: {
              sync: { awsProfiles: true },
              sessions: { awsSsm: true },
            },
          }),
          { status: 200 },
        ),
      ),
    );
    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-1",
      kind: "aws-ec2",
      label: "AWS Prod",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-southeast-2",
      awsInstanceId: "i-123",
      awsSsmServerProxyEnabled: true,
    }] });
    ctx.awsService.requireManagedProfileName.mockReturnValue("managed-prod");
    ctx.awsService.buildServerProxySessionEnvSpec.mockResolvedValue({
      env: {
        AWS_ACCESS_KEY_ID: "AKIATEST",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_REGION: "ap-southeast-2",
        AWS_DEFAULT_REGION: "ap-southeast-2",
      },
      unsetEnv: ["AWS_PROFILE", "AWS_DEFAULT_PROFILE"],
    });
    ctx.coreManager.connectAwsServerProxySession.mockResolvedValue({
      sessionId: "session-server-proxy",
    });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, {
        hostId: "aws-host-1",
        cols: 140,
        rows: 40,
        title: "AWS Prod",
        startupCommand: "sudo -i",
      }),
    ).resolves.toMatchObject({ sessionId: "session-server-proxy" });

    expect(ctx.awsService.buildServerProxySessionEnvSpec).toHaveBeenCalledWith(
      "managed-prod",
      "ap-southeast-2",
    );
    expect(ctx.coreManager.connectAwsServerProxySession).toHaveBeenCalledWith(
      expect.objectContaining({
        serverUrl: "https://sync.example.com",
        accessToken: "access-token",
        profileName: "managed-prod",
        region: "ap-southeast-2",
        instanceId: "i-123",
        env: expect.objectContaining({
          AWS_ACCESS_KEY_ID: "AKIATEST",
        }),
        unsetEnv: ["AWS_PROFILE", "AWS_DEFAULT_PROFILE"],
        startupCommand: "sudo -i",
      }),
    );
    expect(ctx.coreManager.connectAwsSession).not.toHaveBeenCalled();
  });

  function createAwsEc2Context(hostOverrides: Record<string, unknown> = {}) {
    const ctx = createContext();
    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-1",
      kind: "aws-ec2",
      label: "AWS Prod",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-southeast-2",
      awsInstanceId: "i-123",
      awsSsmServerProxyEnabled: false,
      ...hostOverrides,
    }] });
    ctx.awsService.requireManagedProfileName.mockReturnValue(
      "managed-prod",
    );
    ctx.awsService.buildManagedSessionEnvSpec.mockReturnValue({
      env: { AWS_CONFIG_FILE: "/managed/config" },
      unsetEnv: ["AWS_PROFILE"],
    });
    ctx.coreManager.connectAwsSession.mockResolvedValue({
      sessionId: "session-ssm-shell",
    });
    return ctx;
  }

  it("connects EC2 over SSH-over-SSM first and skips the SSM shell when it succeeds", async () => {
    const ctx = createAwsEc2Context();
    connectAwsEc2OverSsmMock.mockResolvedValue({ sessionId: "session-ssh" });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, {
        hostId: "aws-host-1",
        cols: 120,
        rows: 32,
        startupCommand: "sudo -i",
      }),
    ).resolves.toMatchObject({ sessionId: "session-ssh", sessionProtocol: 'ssh', awsTransport: 'ssh-over-ssm' });

    expect(connectAwsEc2OverSsmMock).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ id: "aws-host-1" }),
      expect.objectContaining({
        cols: 120,
        rows: 32,
        startupCommand: "sudo -i",
        awaitReady: true,
      }),
    );
    expect(ctx.coreManager.connectAwsSession).not.toHaveBeenCalled();
    expect(ctx.coreManager.connectAwsServerProxySession).not.toHaveBeenCalled();
    expect(ctx.activityLogs.append).not.toHaveBeenCalled();
  });

  it("connects server-proxy EC2 hosts over SSH-over-SSM first as well", async () => {
    const ctx = createAwsEc2Context({ awsSsmServerProxyEnabled: true });
    connectAwsEc2OverSsmMock.mockResolvedValue({
      sessionId: "session-ssh-proxy",
    });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 }),
    ).resolves.toMatchObject({ sessionId: "session-ssh-proxy", sessionProtocol: 'ssh', awsTransport: 'ssh-over-ssm' });

    // 프록시 모드도 SSH-over-SSM이 성공하면 SSM 셸(프록시 세션)을 열지 않는다.
    expect(connectAwsEc2OverSsmMock).toHaveBeenCalledTimes(1);
    expect(ctx.coreManager.connectAwsServerProxySession).not.toHaveBeenCalled();
    expect(ctx.coreManager.connectAwsSession).not.toHaveBeenCalled();
  });

  it("falls back to the server-proxy SSM session when proxy-mode SSH-over-SSM fails", async () => {
    const ctx = createAwsEc2Context({ awsSsmServerProxyEnabled: true });
    connectAwsEc2OverSsmMock.mockRejectedValue(new Error("sshd unreachable"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            serverVersion: "test",
            capabilities: { sessions: { awsSsm: true } },
          }),
          { status: 200 },
        ),
      ),
    );
    ctx.awsService.buildServerProxySessionEnvSpec.mockResolvedValue({
      env: { AWS_REGION: "ap-southeast-2" },
      unsetEnv: [],
    });
    ctx.coreManager.connectAwsServerProxySession.mockResolvedValue({
      sessionId: "session-server-proxy-fallback",
    });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 }),
    ).resolves.toMatchObject({ sessionId: "session-server-proxy-fallback", sessionProtocol: 'ssm-shell', awsTransport: 'ssm-shell' });

    expect(ctx.coreManager.connectAwsServerProxySession).toHaveBeenCalledTimes(1);
    expect(ctx.coreManager.connectAwsSession).not.toHaveBeenCalled();
    expect(ctx.activityLogs.append).toHaveBeenCalledWith(
      "warn",
      "session",
      expect.objectContaining({ messageKey: "sshIpc.fallbackNotice" }),
      expect.objectContaining({ hostId: "aws-host-1" }),
    );
  });

  it("falls back to the SSM shell and records an activity log when SSH-over-SSM fails", async () => {
    const ctx = createAwsEc2Context();
    connectAwsEc2OverSsmMock.mockRejectedValue(new Error("EIC not supported"));

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 }),
    ).resolves.toMatchObject({ sessionId: "session-ssm-shell", sessionProtocol: 'ssm-shell', awsTransport: 'ssm-shell' });

    expect(ctx.coreManager.connectAwsSession).toHaveBeenCalledTimes(1);
    expect(ctx.activityLogs.append).toHaveBeenCalledWith(
      "warn",
      "session",
      expect.objectContaining({ messageKey: "sshIpc.fallbackNotice" }),
      expect.objectContaining({
        hostId: "aws-host-1",
        reason: "EIC not supported",
      }),
    );
  });

  it("rethrows host-key trust errors without falling back to the SSM shell", async () => {
    const ctx = createAwsEc2Context();
    connectAwsEc2OverSsmMock.mockRejectedValue(
      new Error("Host key is not trusted yet."),
    );

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 }),
    ).rejects.toThrow("Host key is not trusted yet.");

    expect(ctx.coreManager.connectAwsSession).not.toHaveBeenCalled();
    expect(ctx.activityLogs.append).not.toHaveBeenCalled();
  });

  it.each([
    "host key mismatch",
    "Host key changed.",
    "trusted host key is required",
    "Host key trust is required.",
  ])(
    "rethrows host-key security errors without falling back: %s",
    async (message) => {
      const ctx = createAwsEc2Context();
      connectAwsEc2OverSsmMock.mockRejectedValue(new Error(message));

      registerSshIpcHandlers(ctx);
      const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

      await expect(
        connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 }),
      ).rejects.toThrow(message);

      expect(ctx.coreManager.connectAwsSession).not.toHaveBeenCalled();
      expect(ctx.activityLogs.append).not.toHaveBeenCalled();
    },
  );

  // 붙는 사이 호스트가 볼트에서 사라지면(팀에서 빠짐·지움) — 아직 탭이 없어 닫기가 닿지 않는다. SSM 셸로 물러나지 않고,
  // 물러나는 중이었으면 붙지 않는다(8-6 결함 ②의 데스크톱 쪽).
  it("does not fall back to the SSM shell when the host left during the SSH attempt", async () => {
    const ctx = createAwsEc2Context();
    connectAwsEc2OverSsmMock.mockRejectedValue(new HostGoneError("팀에서 빠져 이 연결을 닫았습니다."));

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 }),
    ).rejects.toThrow(new HostGoneError("팀에서 빠져 이 연결을 닫았습니다."));
    expect(ctx.coreManager.connectAwsSession).not.toHaveBeenCalled();
    expect(ctx.activityLogs.append).not.toHaveBeenCalled();
  });

  it("does not open the SSM shell when the host left after the SSH attempt failed", async () => {
    const ctx = createAwsEc2Context();
    // 앱 안에서 SSM 세션을 여는 길 — 열면 AWS 쪽에 세션이 생긴다. 빠진 호스트에는 열지도 않는다.
    ctx.awsService.shouldUseInProcessSsm.mockReturnValue(true);
    connectAwsEc2OverSsmMock.mockImplementation(async () => {
      leave(ctx);
      throw new Error("EIC not supported");
    });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 }),
    ).rejects.toThrow(new HostGoneError("Host not found"));
    expect(ctx.awsService.startSsmShellSession).not.toHaveBeenCalled();
    expect(ctx.coreManager.connectAwsSession).not.toHaveBeenCalled();
  });

  it("does not dial the SSM shell when the host left while its session was opening", async () => {
    const ctx = createAwsEc2Context({ awsPlatform: "Windows" });
    ctx.awsService.shouldUseInProcessSsm.mockReturnValue(true);
    let opened!: (token: unknown) => void;
    ctx.awsService.startSsmShellSession.mockReturnValue(
      new Promise((resolve) => {
        opened = resolve;
      }),
    );

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);
    const result = connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 });
    await vi.waitFor(() => expect(ctx.awsService.startSsmShellSession).toHaveBeenCalled());
    leave(ctx);
    opened({ sessionId: "ssm-1", streamUrl: "wss://ssm", tokenValue: "t" });

    await expect(result).rejects.toThrow(new HostGoneError("Host not found"));
    expect(ctx.coreManager.connectAwsSession).not.toHaveBeenCalled();
  });

  it("does not dial the server-proxy SSM session, nor refresh the login, when the host left meanwhile", async () => {
    const ctx = createAwsEc2Context({ awsPlatform: "Windows", awsSsmServerProxyEnabled: true });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ serverVersion: "test", capabilities: { sync: { awsProfiles: true }, sessions: { awsSsm: true } } }),
          { status: 200 },
        ),
      ),
    );
    let envReady!: (spec: unknown) => void;
    ctx.awsService.buildServerProxySessionEnvSpec.mockReturnValue(
      new Promise((resolve) => {
        envReady = resolve;
      }),
    );

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);
    const result = connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 });
    await vi.waitFor(() => expect(ctx.awsService.buildServerProxySessionEnvSpec).toHaveBeenCalled());
    leave(ctx);
    envReady({ env: {}, unsetEnv: [] });

    await expect(result).rejects.toThrow(new HostGoneError("Host not found"));
    expect(ctx.coreManager.connectAwsServerProxySession).not.toHaveBeenCalled();
    expect(ctx.authService.refreshSession).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("skips the SSH-over-SSM attempt on the next connect after a fallback", async () => {
    const ctx = createAwsEc2Context();
    connectAwsEc2OverSsmMock.mockRejectedValue(new Error("sshd unreachable"));

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 });
    await connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 });

    // 첫 연결만 SSH를 시도하고, 두 번째는 기억된 폴백으로 곧장 SSM 셸.
    expect(connectAwsEc2OverSsmMock).toHaveBeenCalledTimes(1);
    expect(ctx.coreManager.connectAwsSession).toHaveBeenCalledTimes(2);
  });

  it("retries SSH-over-SSM after a fallback when the host connection settings change", async () => {
    const ctx = createAwsEc2Context();
    connectAwsEc2OverSsmMock.mockRejectedValue(new Error("sshd unreachable"));

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 });

    // 호스트의 SSH 포트가 바뀌면 시그니처가 달라져 SSH부터 다시 시도한다.
    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-1",
      kind: "aws-ec2",
      label: "AWS Prod",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-southeast-2",
      awsInstanceId: "i-123",
      awsSsmServerProxyEnabled: false,
      awsSshPort: 2222,
    }] });
    await connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 });

    expect(connectAwsEc2OverSsmMock).toHaveBeenCalledTimes(2);
  });

  it("retries SSH-over-SSM after a fallback when the SSH username changes", async () => {
    const ctx = createAwsEc2Context({ awsSshUsername: "ubuntu" });
    connectAwsEc2OverSsmMock.mockRejectedValue(new Error("sshd unreachable"));

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 });

    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-1",
      kind: "aws-ec2",
      label: "AWS Prod",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-southeast-2",
      awsInstanceId: "i-123",
      awsSsmServerProxyEnabled: false,
      awsSshUsername: "ec2-user",
    }] });
    await connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 });

    expect(connectAwsEc2OverSsmMock).toHaveBeenCalledTimes(2);
  });

  it("retries SSH-over-SSM after a fallback when the availability zone changes", async () => {
    const ctx = createAwsEc2Context({ awsAvailabilityZone: "ap-southeast-2a" });
    connectAwsEc2OverSsmMock.mockRejectedValue(new Error("sshd unreachable"));

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 });

    seed(ctx.vaults.personal, { hosts: [{
      id: "aws-host-1",
      kind: "aws-ec2",
      label: "AWS Prod",
      awsProfileId: "profile-1",
      awsProfileName: "default",
      awsRegion: "ap-southeast-2",
      awsInstanceId: "i-123",
      awsSsmServerProxyEnabled: false,
      awsAvailabilityZone: "ap-southeast-2b",
    }] });
    await connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 });

    expect(connectAwsEc2OverSsmMock).toHaveBeenCalledTimes(2);
  });

  it("does not memoize the SSH-over-SSM failure when the SSM shell fallback also fails", async () => {
    const ctx = createAwsEc2Context();
    connectAwsEc2OverSsmMock.mockRejectedValue(new Error("sshd unreachable"));
    ctx.coreManager.connectAwsSession
      .mockRejectedValueOnce(new Error("ssm denied"))
      .mockResolvedValueOnce({ sessionId: "session-ssm-shell" });

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 }),
    ).rejects.toThrow(
      "SSH-over-SSM 연결 실패 후 SSM 셸 폴백도 실패했습니다.",
    );

    await expect(
      connectHandler?.(null, { hostId: "aws-host-1", cols: 120, rows: 32 }),
    ).resolves.toMatchObject({ sessionId: "session-ssm-shell" });

    expect(connectAwsEc2OverSsmMock).toHaveBeenCalledTimes(2);
    expect(ctx.activityLogs.append).toHaveBeenCalledTimes(1);
  });

  // 두 경로가 결국 같은 액션을 부른다 — 그 권한이 없으면 둘 다 같은 이유로 실패한다. 원문을
  // 이어 붙이면 원인은 하나인데 화면에는 같은 말이 두 번 나온다.
  it("folds the fallback failure into one message when both paths hit the same permission", async () => {
    const ctx = createAwsEc2Context();
    const denied =
      "User: arn:aws:sts::123456789012:assumed-role/DevRole/dolma is not authorized to perform: ssm:StartSession on resource: arn:aws:ec2:ap-northeast-2:123456789012:instance/i-0abc";
    connectAwsEc2OverSsmMock.mockRejectedValue(new Error(`[SSM 터널 열기] ${denied}`));
    ctx.coreManager.connectAwsSession.mockRejectedValue(new Error(denied));

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    const failure = await connectHandler?.(null, {
      hostId: "aws-host-1",
      cols: 120,
      rows: 32,
    }).then(
      () => null,
      (error: unknown) => error as Error,
    );

    expect(failure?.message).toBe(`[SSM 터널 열기] ${denied}`);
    expect(failure?.message).not.toContain("폴백도 실패");
  });

  // 거부된 액션이 서로 다르면 각각이 알려 주는 사실이 달라 둘 다 남겨야 한다.
  it("keeps both failures when the two paths are denied different actions", async () => {
    const ctx = createAwsEc2Context();
    connectAwsEc2OverSsmMock.mockRejectedValue(
      new Error("is not authorized to perform: ec2-instance-connect:SendSSHPublicKey"),
    );
    ctx.coreManager.connectAwsSession.mockRejectedValue(
      new Error("is not authorized to perform: ssm:StartSession"),
    );

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    const failure = await connectHandler?.(null, {
      hostId: "aws-host-1",
      cols: 120,
      rows: 32,
    }).then(
      () => null,
      (error: unknown) => error as Error,
    );

    expect(failure?.message).toContain("ec2-instance-connect:SendSSHPublicKey");
    expect(failure?.message).toContain("ssm:StartSession");
  });

  it("does not fall back for tmux connections when SSH-over-SSM fails", async () => {
    const ctx = createAwsEc2Context();
    connectAwsEc2OverSsmMock.mockRejectedValue(new Error("sshd unreachable"));

    registerSshIpcHandlers(ctx);
    const connectHandler = ipcHandlers.get(ipcChannels.ssh.connect);

    await expect(
      connectHandler?.(null, {
        hostId: "aws-host-1",
        cols: 120,
        rows: 32,
        tmux: true,
      }),
    ).rejects.toThrow("sshd unreachable");

    expect(ctx.coreManager.connectAwsSession).not.toHaveBeenCalled();
  });
});

/**
 * 완성 질의의 실패는 IPC 의 실패가 아니다. 거부로 보내면 렌더러가 제대로 받아 물러나는
 * 경우까지 Electron 이 메인 로그에 "Error occurred in handler for 'ssh:completion-query'" 로
 * 찍는다 — 보조 채널을 세션 패널의 폴링들이 나눠 쓰는 이상 차례를 놓치는 일은 정상적으로
 * 생기고, 그때마다 오류가 쌓이면 진짜 문제를 덮는다.
 */
describe("ssh:completion-query", () => {
  it("성공하면 stdout 을 담아 돌려준다", async () => {
    const ctx = createContext();
    ctx.coreManager.queryCompletion = vi
      .fn()
      .mockResolvedValue({ stdout: "one\ntwo\n", exitCode: 0, stderr: "" });
    registerSshIpcHandlers(ctx);

    const handler = ipcHandlers.get(ipcChannels.ssh.completionQuery);
    await expect(
      handler?.(null, "session-1", "docker ps -a", { background: true }),
    ).resolves.toEqual({ stdout: "one\ntwo\n", exitCode: 0, stderr: "" });
    expect(ctx.coreManager.queryCompletion).toHaveBeenCalledWith(
      "session-1",
      "docker ps -a",
      { background: true },
    );
  });

  it("실패해도 거부하지 않고 결과에 담아 알린다", async () => {
    const ctx = createContext();
    ctx.coreManager.queryCompletion = vi
      .fn()
      .mockRejectedValue(new Error("completion lane busy"));
    registerSshIpcHandlers(ctx);

    const handler = ipcHandlers.get(ipcChannels.ssh.completionQuery);
    const result = await handler?.(null, "session-1", "docker ps -a", {
      background: true,
    });
    expect(result).toMatchObject({ stdout: "", failed: true });
    expect(result.message).toContain("completion lane busy");
  });
});
