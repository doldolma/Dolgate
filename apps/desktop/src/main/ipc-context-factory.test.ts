import { describe, expect, it, vi } from "vitest";
import { createMainIpcContext } from "./ipc-context-factory";
import type { RegisterIpcDependencies } from "./ipc-context-factory";

vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
    fromWebContents: vi.fn(() => null),
  },
}));

function createDependencies(): RegisterIpcDependencies {
  return {
    tailnets: {
      list: vi.fn(() => []),
      save: vi.fn(),
      remove: vi.fn(),
      readAuthKey: vi.fn(() => null),
    } as unknown as RegisterIpcDependencies["tailnets"],
    hosts: {
      list: vi.fn(() => []),
      getById: vi.fn(() => null),
      updateSshAuthSecret: vi.fn(),
      updateSecretRef: vi.fn(),
    } as any,
    groups: {
      list: vi.fn(() => []),
    } as any,
    settings: {
      get: vi.fn(() => ({ theme: "system" })),
    } as any,
    portForwards: {
      list: vi.fn(() => []),
    } as any,
    dnsOverrides: {
      list: vi.fn(() => []),
    } as any,
    snippets: {
      list: vi.fn(() => []),
    } as any,
    savedWorkspaces: {
      list: vi.fn(() => []),
    } as any,
    knownHosts: {
      list: vi.fn(() => []),
      // 신뢰된 키가 없어도 설치는 진행된다 — 처음 보는 키는 코어가 연결 안에서 묻는다.
      listByHostPort: vi.fn(() => []),
      touch: vi.fn(),
    } as any,
    activityLogs: {
      list: vi.fn(() => []),
      append: vi.fn(),
    } as any,
    secretMetadata: {
      list: vi.fn(() => []),
      upsert: vi.fn(),
    } as any,
    syncOutbox: {} as any,
    awsProfiles: {} as any,
    teamSync: { pushDirty: vi.fn() } as any,
    teams: {} as any,
    secretStore: {
      save: vi.fn(),
      load: vi.fn(),
    } as any,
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
    syncService: {
      pushDirty: vi.fn().mockResolvedValue(undefined),
      pullFirst: vi.fn().mockResolvedValue(undefined),
    } as any,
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
    const local = [{ id: "local-1" }] as any;
    vi.mocked(deps.activityLogs.list).mockReturnValue(local);
    expect(createMainIpcContext(deps).listActivityLogs()).toBe(local);

    const personalHistory = { listForDisplay: vi.fn((records: unknown[]) => [...records, { id: "remote-1" }]) } as any;
    expect(createMainIpcContext({ ...deps, personalHistory }).listActivityLogs()).toEqual([
      { id: "local-1" },
      { id: "remote-1" },
    ]);
  });

  it("builds synced workspace snapshots through the coordinator context", async () => {
    const deps = createDependencies();
    vi.mocked(deps.hosts.list).mockReturnValueOnce([
      {
        id: "host-1",
        kind: "ssh",
        label: "Prod",
        hostname: "prod.example.com",
        port: 22,
        username: "ubuntu",
        authType: "password",
        privateKeyPath: null,
        secretRef: null,
        groupName: null,
        terminalThemeId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ] as any);
    vi.mocked(deps.groups.list).mockReturnValueOnce([
      {
        id: "group-1",
        path: "Servers",
        name: "Servers",
        parentPath: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ] as any);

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
    vi.mocked(deps.hosts.getById).mockReturnValue({
      id: "host-1",
      kind: "ssh",
      label: "Prod",
      hostname: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "password",
      secretRef: "host-1-secret",
    } as never);
    vi.mocked(deps.secretStore.load).mockReturnValue(
      JSON.stringify({
        password: "pw",
        publicKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGX8pbiVYy3HVD1jfhKrzjs3b7ZgoE4BdAvAYMM7Ka8b prod",
        publicKeyFingerprintSha256: "SHA256:stored",
        keyAlgorithm: "ssh-ed25519",
        privateKeyPem:
          "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----",
      }) as never,
    );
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

    expect(deps.secretStore.save).toHaveBeenCalledTimes(1);
    expect(deps.hosts.updateSecretRef).toHaveBeenCalledWith(
      "host-1",
      expect.stringMatching(/^secret:/),
    );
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
