import { describe, expect, it, vi } from "vitest";
import { createMainIpcContext } from "./ipc-context-factory";
import type { RegisterIpcDependencies } from "./ipc-context-factory";
import type { SshHostRecord } from "@shared";
import { createTestLogs, sshHost, vaultsWith } from "./vaults.test-support";

const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGX8pbiVYy3HVD1jfhKrzjs3b7ZgoE4BdAvAYMM7Ka8b prod";

vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
    fromWebContents: vi.fn(() => null),
  },
}));

function createDependencies(): RegisterIpcDependencies {
  const vaults = vaultsWith({
    hosts: [sshHost("host-1", { label: "Prod" })],
    groups: [{ id: "group-1", path: "Servers", name: "Servers" }],
    secrets: [{ secretRef: "key-ref", label: "key", publicKey: PUBLIC_KEY, publicKeyFingerprintSha256: "SHA256:stored", keyAlgorithm: "ssh-ed25519", privateKeyPem: "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----" }],
  });
  return {
    vaults,
    logs: createTestLogs(vaults),
    settings: {
      get: vi.fn(() => ({ theme: "system" })),
    } as any,
    activityLogs: {
      list: vi.fn(() => []),
      append: vi.fn(),
    } as any,
    teams: {} as any,
    secretStore: {} as any,
    awsService: {} as any,
    awsSsmTunnelService: {
      stop: vi.fn().mockResolvedValue(undefined),
    } as any,
    warpgateService: {} as any,
    coreManager: {
      listTabs: vi.fn(() => []),
      listPortForwardRuntimes: vi.fn(() => []),
      setTerminalEventHandler: vi.fn(),
      setPortForwardEventHandler: vi.fn(),
      setSsmPortForwardTokenIssuer: vi.fn(),
      setTerminalStreamHandler: vi.fn(),
      isTmuxSession: vi.fn(() => false),
      installAuthorizedKey: vi.fn().mockResolvedValue({ status: "installed" }),
    } as any,
    hostsOverrideManager: {
      pruneStaticOverrideStates: vi.fn(),
      getActiveStaticOverrideIds: vi.fn(() => new Set<string>()),
    } as any,
    updater: {} as any,
    authService: {} as any,
    syncService: {} as any,
    termiusImportService: {} as any,
    opensshImportService: {} as any,
    xshellImportService: {} as any,
    sessionShareService: {
      handleTerminalEvent: vi.fn(),
      handleTerminalStream: vi.fn(),
    } as any,
    sessionReplayService: {
      handleTerminalEvent: vi.fn(),
      handleTerminalStream: vi.fn(),
    } as any,
  };
}

describe("createMainIpcContext", () => {
  // 앱을 켤 때 받는 목록에 이 기기의 줄만 들어 있어, 다른 기기에 새 줄이 생기기 전까지 그것만 보였다.
  it("lists this device's activity together with what other devices sent", () => {
    const deps = createDependencies();
    vi.mocked(deps.activityLogs.list).mockReturnValue([{ id: "local-1" }] as any);
    expect(createMainIpcContext(deps).listActivityLogs()).toEqual([{ id: "local-1" }]);

    vi.spyOn(deps.logs, "withOthers").mockImplementation((records) => [...records, { id: "remote-1" } as any]);
    expect(createMainIpcContext(deps).listActivityLogs()).toEqual([{ id: "local-1" }, { id: "remote-1" }]);
  });

  it("builds synced workspace snapshots through the coordinator context", async () => {
    const deps = createDependencies();
    const ctx = createMainIpcContext(deps);
    const snapshot = await ctx.getSyncedWorkspaceSnapshot();

    expect(snapshot.hosts).toHaveLength(1);
    expect(snapshot.groups).toHaveLength(1);
    expect(snapshot.portForwardSnapshot).toEqual({ rules: [], runtimes: [] });
    expect(snapshot.dnsOverrides).toEqual([]);
    expect(
      deps.hostsOverrideManager.pruneStaticOverrideStates,
    ).toHaveBeenCalled();
  });

  // 감싸는 함수가 인자를 줄이면 타입 검사가 잡아 주지 않는다 — 인자가 적은 함수는 많은 쪽에
  // 그대로 대입되기 때문이다. 실제로 그 한 줄 때문에 상관 ID 가 사라졌고, 코어는 물을 곳이
  // 없다고 보고 인증을 시도조차 하지 않았다("responder is not configured").
  it("공개 키 설치의 상관 ID 를 코어까지 그대로 넘긴다", async () => {
    const deps = createDependencies();
    const ctx = createMainIpcContext(deps);

    await ctx.installSshPublicKey({
      secretRef: "key-ref",
      hostIds: ["host-1"],
      mode: "installOnly",
    });

    expect(deps.coreManager.installAuthorizedKey).toHaveBeenCalledWith(
      expect.anything(),
      "keyinstall:host-1",
    );
  });

  it("persists pending session secrets after the core connection event", async () => {
    const deps = createDependencies();
    const ctx = createMainIpcContext(deps);
    const handler = vi.mocked(deps.coreManager.setTerminalEventHandler).mock
      .calls[0]?.[0] as (event: any) => Promise<void>;

    ctx.pendingSessionSecrets.set("session-1", {
      hostId: "host-1",
      label: "Prod",
      secrets: { password: "secret" },
    });
    await handler({ type: "connected", sessionId: "session-1" });

    const { secretRef } = deps.vaults.getHost("host-1") as SshHostRecord;
    expect(deps.vaults.getCredential(secretRef!)).toMatchObject({ label: "Prod", password: "secret" });
    expect(ctx.pendingSessionSecrets.has("session-1")).toBe(false);
  });

  it("stops endpoint-scoped AWS SFTP tunnels when the core endpoint closes", async () => {
    const deps = createDependencies();
    const ctx = createMainIpcContext(deps);
    const handler = vi.mocked(deps.coreManager.setTerminalEventHandler).mock
      .calls[0]?.[0] as (event: any) => Promise<void>;

    ctx.trackAwsSftpTunnelRuntime("endpoint-1", "runtime-1");
    await handler({ type: "sftpDisconnected", endpointId: "endpoint-1" });

    expect(deps.awsSsmTunnelService.stop).toHaveBeenCalledWith("runtime-1");
  });
});
