import { describe, expect, it, vi } from "vitest";
import type {
  DesktopApi,
  HostContainerLogsSnapshot,
  HostDraft,
  HostRecord,
} from "@shared";
import { DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS, isSshHostRecord } from "@shared";
import type { HostContainersTabState } from "./createAppStore";
import { createAppStore, upsertTransferJob } from "./createAppStore";
import {
  createAwsEc2Host,
  createContainerDetails,
  createContainerSummary,
  createContainerTab,
  createDeferred,
  createEcsHost,
  createMockApi,
  createUntrustedHostProbe,
  flushMicrotasks,
} from "./createAppStore.test-support";

describe("createAppStore catalog and settings", () => {
  // 세션 패널의 터미널 테마 섹션이 쓰는 경로. saveHost 는 드래프트 전체를 요구해서 패널에서
  // 재구성하면 드래프트에 없는 필드가 날아간다 — 그래서 좁은 setter 를 쓴다.
  it("writes only the terminal theme and folds the returned host back in", async () => {
    const api = createMockApi();
    const store = createAppStore(api);
    await store.getState().bootstrap();

    const before = store.getState().hosts[0];
    expect(before).toBeDefined();
    const updated = { ...before, terminalThemeId: "kanagawa-wave" as const };
    (api.hosts.setTerminalTheme as ReturnType<typeof vi.fn>).mockResolvedValue(
      updated,
    );

    await store.getState().setHostTerminalTheme(before.id, "kanagawa-wave");

    expect(api.hosts.setTerminalTheme).toHaveBeenCalledWith(
      before.id,
      "kanagawa-wave",
    );
    expect(api.hosts.update).not.toHaveBeenCalled();
    expect(
      store.getState().hosts.find((host) => host.id === before.id)
        ?.terminalThemeId,
    ).toBe("kanagawa-wave");
  });

  // 여러 개를 지우는 확인 창이 하나씩 지우면, 지울 때마다 메인 왕복·목록 새로 읽기·화면 다시 그리기가 한 바퀴씩
  // 돈다. 호스트 169개에 1분이 걸렸고, 개발 빌드는 다시 그린 기록이 쌓여 렌더러가 메모리 부족으로 죽었다.
  // 옮기기는 화면이 호스트를 통째로 만들어 저장한다. 화면의 사본으로 만들면 막 받은 다른 기기의 수정이 되돌아간다.
  it("moves a host to a group on top of what other devices just changed", async () => {
    const api = createMockApi();
    const store = createAppStore(api);
    await store.getState().bootstrap();
    const shown = store.getState().hosts.find((host) => host.kind === "ssh")!;
    const received = { ...shown, label: "renamed on another device", port: 2222 };
    const steps: string[] = [];
    api.sync.pullFirst = vi.fn(async () => {
      steps.push("pull");
    });
    api.hosts.list = vi.fn(async () => {
      steps.push("list");
      return [received];
    });
    api.hosts.update = vi.fn(async (_id: string, draft: object) => {
      steps.push("save");
      return { ...received, ...draft };
    }) as never;

    await store.getState().moveHostToGroup(shown.id, "Moved");

    expect(steps.slice(0, 3)).toEqual(["pull", "list", "save"]);
    expect(api.hosts.update).toHaveBeenCalledWith(
      shown.id,
      expect.objectContaining({ label: "renamed on another device", port: 2222, groupName: "Moved" }),
    );
  });

  it("removes several hosts with one call and reads the lists back once", async () => {
    const api = createMockApi();
    const store = createAppStore(api);
    await store.getState().bootstrap();
    vi.mocked(api.logs.list).mockClear();
    store.getState().openEditHostDrawer("host-1");
    // 메인은 지우면서 남은 호스트도 고친다(지운 호스트를 점프 호스트 목록에서 뺀다). 화면은 그 결과를 다시 읽어야 한다 —
    // 지운 것만 빼면 고치기 전 것이 남아, 그 호스트를 열어 저장하면 지운 점프 호스트가 다시 들어간다.
    const kept = store.getState().hosts.find((host) => host.id === "host-1")!;
    vi.mocked(api.hosts.list).mockResolvedValueOnce([
      { ...kept, id: "host-2", label: "App (from main)", jumpHostIds: null, jumpHostId: null } as never,
    ]);

    await store.getState().removeHosts(["host-1", "rdp-host-1"]);

    expect(api.hosts.remove).toHaveBeenCalledTimes(1);
    expect(api.hosts.remove).toHaveBeenCalledWith(["host-1", "rdp-host-1"]);
    expect(api.logs.list).toHaveBeenCalledTimes(1);
    expect(store.getState().hosts.map((host) => host.id)).not.toContain("host-1");
    expect(store.getState().hosts.map((host) => host.id)).not.toContain("rdp-host-1");
    expect(store.getState().hosts.map((host) => host.label)).toEqual(["App (from main)"]);
    expect(store.getState().hostDrawer).toEqual({ mode: "closed" });
  });

  it("removes several saved credentials with one call and reads the lists back once", async () => {
    const api = createMockApi();
    const store = createAppStore(api);
    await store.getState().bootstrap();
    vi.mocked(api.keychain.list).mockClear();

    await store.getState().removeKeychainSecrets(["secret:a", "secret:b"]);

    expect(api.keychain.remove).toHaveBeenCalledTimes(1);
    expect(api.keychain.remove).toHaveBeenCalledWith(["secret:a", "secret:b"]);
    expect(api.keychain.list).toHaveBeenCalledTimes(1);
  });

  it("leaves hosts alone when the write finds no such host", async () => {
    const api = createMockApi();
    const store = createAppStore(api);
    await store.getState().bootstrap();
    const before = store.getState().hosts;

    await store.getState().setHostTerminalTheme("missing", null);

    expect(store.getState().hosts).toEqual(before);
  });

  it("bootstraps home workspace and settings from desktop api", async () => {
    const api = createMockApi();
    const store = createAppStore(api);

    await store.getState().bootstrap();

    expect(api.bootstrap.getInitialSnapshot).toHaveBeenCalledTimes(1);
    // 목 카탈로그는 SSH 호스트 하나와 RDP 호스트 하나를 담고 있다.
    expect(store.getState().hosts).toHaveLength(2);
    expect(store.getState().groups).toHaveLength(1);
    expect(store.getState().activeWorkspaceTab).toBe("home");
    expect(store.getState().homeSection).toBe("hosts");
    expect(store.getState().settingsSection).toBe("general");
    expect(store.getState().savedCredentialsSearchQuery).toBe("");
    expect(store.getState().currentGroupPath).toBeNull();
    expect(store.getState().settings.theme).toBe("system");
    expect(store.getState().sftp.leftPane.currentPath).toBe("/Users/tester");
    expect(store.getState().sftp.rightPane.sourceKind).toBe("host");
    expect(store.getState().portForwards).toHaveLength(0);
    expect(store.getState().dnsOverrides).toHaveLength(0);
    expect(store.getState().knownHosts).toHaveLength(0);
  });

  it("refreshes synced workspace data without resetting tabs or sftp state", async () => {
    const api = createMockApi();
    vi.mocked(api.hosts.list)
      .mockResolvedValueOnce([
        {
          id: "host-1",
          kind: "ssh",
          label: "Prod",
          hostname: "prod.example.com",
          port: 22,
          username: "ubuntu",
          authType: "password",
          privateKeyPath: null,
          secretRef: "host:host-1",
          groupName: "Servers",
          terminalThemeId: null,
          createdAt: "2025-01-01T00:00:00.000Z",
          updatedAt: "2025-01-01T00:00:00.000Z",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "host-2",
          kind: "ssh",
          label: "Next",
          hostname: "next.example.com",
          port: 2202,
          username: "dol",
          authType: "password",
          privateKeyPath: null,
          secretRef: "host:host-2",
          groupName: "Synced",
          terminalThemeId: null,
          createdAt: "2025-01-02T00:00:00.000Z",
          updatedAt: "2025-01-02T00:00:00.000Z",
        },
      ]);
    vi.mocked(api.groups.list)
      .mockResolvedValueOnce([
        {
          id: "group-1",
          name: "Servers",
          path: "Servers",
          parentPath: null,
          createdAt: "2025-01-01T00:00:00.000Z",
          updatedAt: "2025-01-01T00:00:00.000Z",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "group-2",
          name: "Synced",
          path: "Synced",
          parentPath: null,
          createdAt: "2025-01-02T00:00:00.000Z",
          updatedAt: "2025-01-02T00:00:00.000Z",
        },
      ]);
    vi.mocked(api.portForwards.list)
      .mockResolvedValueOnce({
        rules: [],
        runtimes: [],
      })
      .mockResolvedValueOnce({
        rules: [
          {
            id: "forward-2",
            label: "Synced forward",
            transport: "ssh",
            mode: "local",
            hostId: "host-2",
            bindAddress: "127.0.0.1",
            bindPort: 8080,
            targetHost: "127.0.0.1",
            targetPort: 80,
            createdAt: "2025-01-02T00:00:00.000Z",
            updatedAt: "2025-01-02T00:00:00.000Z",
          },
        ],
        runtimes: [],
      });
    vi.mocked(api.dnsOverrides.list)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "dns-2",
          type: "static",
          hostname: "basket",
          address: "10.0.1.15",
          status: "inactive",
          createdAt: "2025-01-02T00:00:00.000Z",
          updatedAt: "2025-01-02T00:00:00.000Z",
        },
      ]);
    vi.mocked(api.knownHosts.list)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "known-2",
          host: "next.example.com",
          port: 2202,
          algorithm: "ssh-ed25519",
          publicKeyBase64: "AAAATESTNEXT",
          fingerprintSha256: "SHA256:next",
          createdAt: "2025-01-02T00:00:00.000Z",
          lastSeenAt: "2025-01-02T00:00:00.000Z",
          updatedAt: "2025-01-02T00:00:00.000Z",
        },
      ]);
    vi.mocked(api.keychain.list)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          secretRef: "secret:host-2",
          label: "Next Secret",
          hasPassword: true,
          hasPassphrase: false,
          hasManagedPrivateKey: false,
          hasCertificate: false,
          linkedHostCount: 1,
          updatedAt: "2025-01-02T00:00:00.000Z",
        },
      ]);
    vi.mocked(api.settings.get)
      .mockResolvedValueOnce({
        theme: "system",
        tailnetHostname: null,
        rdpMonitorsByHostId: {},
        rdpDrivesByHostId: {},
        developerMode: false,
        globalTerminalThemeId: "dolssh-dark",
        terminalFontFamily: "sf-mono",
        terminalFontSize: 13,
        terminalScrollbackLines: 5000,
        terminalLineHeight: 1,
        terminalLetterSpacing: 0,
        terminalMinimumContrastRatio: 1,
        terminalAltIsMeta: false,
        terminalWebglEnabled: true,
        terminalAutocompleteEnabled: false,
        sftpBrowserColumnWidths: DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS,
        serverUrl: "https://ssh.doldolma.com",
        serverUrlOverride: null,
        dismissedUpdateVersion: null,
        sessionReplayRetentionCount: 100,
        commandNotificationsEnabled: true,
        commandNotificationThresholdSeconds: 30,
        commandNotificationOnlyWhenUnfocused: true,
        commandNotificationOnFailure: true,
        commandNotificationSound: false,
        hostMetricsEnabled: false,
        autoReconnectEnabled: true,
        autoReconnectMaxAttempts: 10,
        autoReconnectBaseDelayMs: 1000,
        autoReconnectMaxDelayMs: 30000,
        updatedAt: "2025-01-01T00:00:00.000Z",
      })
      .mockResolvedValueOnce({
        theme: "dark",
        tailnetHostname: null,
        rdpMonitorsByHostId: {},
        rdpDrivesByHostId: {},
        developerMode: false,
        globalTerminalThemeId: "dolssh-dark",
        terminalFontFamily: "sf-mono",
        terminalFontSize: 13,
        terminalScrollbackLines: 5000,
        terminalLineHeight: 1,
        terminalLetterSpacing: 0,
        terminalMinimumContrastRatio: 1,
        terminalAltIsMeta: false,
        terminalWebglEnabled: true,
        terminalAutocompleteEnabled: false,
        sftpBrowserColumnWidths: DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS,
        serverUrl: "https://ssh.doldolma.com",
        serverUrlOverride: null,
        dismissedUpdateVersion: null,
        sessionReplayRetentionCount: 100,
        commandNotificationsEnabled: true,
        commandNotificationThresholdSeconds: 30,
        commandNotificationOnlyWhenUnfocused: true,
        commandNotificationOnFailure: true,
        commandNotificationSound: false,
        hostMetricsEnabled: false,
        autoReconnectEnabled: true,
        autoReconnectMaxAttempts: 10,
        autoReconnectBaseDelayMs: 1000,
        autoReconnectMaxDelayMs: 30000,
        updatedAt: "2025-01-02T00:00:00.000Z",
      });

    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.setState({
      activeWorkspaceTab: "session:session-1",
      sftp: {
        ...store.getState().sftp,
        leftPane: {
          ...store.getState().sftp.leftPane,
          currentPath: "/Users/tester/Documents",
        },
      },
    });

    await store.getState().refreshSyncedWorkspaceData();

    expect(api.bootstrap.getSyncedWorkspaceSnapshot).toHaveBeenCalledTimes(1);
    expect(store.getState().hosts.map((host) => host.id)).toEqual(["host-2"]);
    expect(store.getState().groups.map((group) => group.id)).toEqual([
      "group-2",
    ]);
    expect(store.getState().portForwards.map((rule) => rule.id)).toEqual([
      "forward-2",
    ]);
    expect(
      store.getState().dnsOverrides.map((override) => override.id),
    ).toEqual(["dns-2"]);
    expect(store.getState().knownHosts.map((record) => record.id)).toEqual([
      "known-2",
    ]);
    expect(
      store.getState().keychainEntries.map((entry) => entry.secretRef),
    ).toEqual(["secret:host-2"]);
    expect(store.getState().settings.theme).toBe("dark");
    expect(store.getState().activeWorkspaceTab).toBe("session:session-1");
    expect(store.getState().sftp.leftPane.currentPath).toBe(
      "/Users/tester/Documents",
    );
  });

  it("clears synced workspace slices without touching local workspace state", async () => {
    const store = createAppStore(createMockApi());

    await store.getState().bootstrap();
    store.setState({
      activeWorkspaceTab: "session:session-1",
      activityLogs: [
        {
          id: "log-1",
          level: "info",
          category: "audit",
          message: "local account log",
          metadata: null,
          createdAt: "2025-01-01T00:00:00.000Z",
        },
      ],
      dnsOverrides: [
        {
          id: "dns-1",
          type: "static",
          hostname: "basket",
          address: "10.0.1.15",
          status: "active",
          createdAt: "2025-01-01T00:00:00.000Z",
          updatedAt: "2025-01-01T00:00:00.000Z",
        },
      ],
    });

    store.getState().clearSyncedWorkspaceData();

    expect(store.getState().hosts).toEqual([]);
    expect(store.getState().groups).toEqual([]);
    expect(store.getState().dnsOverrides).toEqual([]);
    expect(store.getState().activityLogs).toEqual([]);
    expect(store.getState().activeWorkspaceTab).toBe("session:session-1");
  });

  it("opens create and edit drawers from home", async () => {
    const store = createAppStore(createMockApi());

    await store.getState().bootstrap();
    // 종류별 입구는 하나로 합쳤다 — 스토어는 기본값(ssh)만 정하고, Serial·RDP 선택은
    // 드로어 안의 종류 셀렉터가 맡는다.
    store.getState().openCreateHostDrawer();
    expect(store.getState().hostDrawer).toEqual({
      mode: "create",
      defaultGroupPath: null,
      kind: "ssh",
      vaultId: "personal",
    });

    store.getState().openEditHostDrawer("host-1");
    expect(store.getState().hostDrawer).toEqual({
      mode: "edit",
      hostId: "host-1",
    });
  });

  it("normalizes legacy Home sections into their current destinations", async () => {
    const store = createAppStore(createMockApi());

    await store.getState().bootstrap();

    store.getState().openHomeSection("knownHosts" as never);
    expect(store.getState().homeSection).toBe("settings");
    expect(store.getState().settingsSection).toBe("security");

    store.getState().openHomeSection("keychain" as never);
    expect(store.getState().homeSection).toBe("settings");
    expect(store.getState().settingsSection).toBe("secrets");

    store.getState().openHomeSection("workspaces" as never);
    expect(store.getState().homeSection).toBe("hosts");

    store.getState().openSettingsSection("general");
    expect(store.getState().homeSection).toBe("settings");
    expect(store.getState().settingsSection).toBe("general");
  });

  // 호스트를 편집하다 TAILNET·SAVED CREDENTIALS 옆 "Manage" 로 설정을 다녀오는 것이 정상
  // 흐름이다. 드로어를 닫아 버리면 돌아왔을 때 편집하던 호스트를 다시 찾아 들어가야 한다.
  //
  // 열어 둬도 설정 화면을 가리지 않는다 — 드로어는 HostBrowser 안에 렌더되고 그건
  // homeSection === "hosts" 일 때만 마운트된다.
  it("keeps the host editor open while visiting settings", async () => {
    const store = createAppStore(createMockApi());

    await store.getState().bootstrap();
    store.getState().openEditHostDrawer("host-1");
    expect(store.getState().hostDrawer).toEqual({
      mode: "edit",
      hostId: "host-1",
    });

    store.getState().openSettingsSection("tailnet");
    expect(store.getState().homeSection).toBe("settings");
    expect(store.getState().settingsSection).toBe("tailnet");
    // 편집 중이던 호스트가 그대로 남아야 한다.
    expect(store.getState().hostDrawer).toEqual({
      mode: "edit",
      hostId: "host-1",
    });

    store.getState().openHomeSection("hosts");
    expect(store.getState().hostDrawer).toEqual({
      mode: "edit",
      hostId: "host-1",
    });
  });

  it("preserves saved credentials search while navigating settings", async () => {
    const store = createAppStore(createMockApi());

    await store.getState().bootstrap();
    expect(store.getState().savedCredentialsSearchQuery).toBe("");

    store.getState().setSavedCredentialsSearchQuery("backup");
    store.getState().openHomeSection("hosts");
    expect(store.getState().savedCredentialsSearchQuery).toBe("backup");

    store.getState().openSettingsSection("general");
    expect(store.getState().savedCredentialsSearchQuery).toBe("backup");

    store.getState().openSettingsSection("secrets");
    expect(store.getState().savedCredentialsSearchQuery).toBe("backup");
  });

  it("clears the SFTP filter only when the pane path changes", async () => {
    const api = createMockApi();
    api.files.list = vi.fn().mockImplementation(async (targetPath: string) => {
      if (targetPath === "/Users/tester/Desktop") {
        return {
          path: "/Users/tester/Desktop",
          entries: [
            {
              name: "notes.txt",
              path: "/Users/tester/Desktop/notes.txt",
              isDirectory: false,
              size: 12,
              mtime: "2025-01-01T00:00:00.000Z",
              kind: "file",
              permissions: "rw-r--r--",
            },
          ],
        };
      }
      return {
        path: "/Users/tester",
        entries: [
          {
            name: "Desktop",
            path: "/Users/tester/Desktop",
            isDirectory: true,
            size: 0,
            mtime: "2025-01-01T00:00:00.000Z",
            kind: "folder",
            permissions: "rwxr-xr-x",
          },
        ],
      };
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().setSftpPaneFilter("left", "desk");
    expect(store.getState().sftp.leftPane.filterQuery).toBe("desk");

    await store.getState().refreshSftpPane("left");
    expect(store.getState().sftp.leftPane.filterQuery).toBe("desk");

    await store.getState().openSftpEntry("left", "/Users/tester/Desktop");
    expect(store.getState().sftp.leftPane.currentPath).toBe(
      "/Users/tester/Desktop",
    );
    expect(store.getState().sftp.leftPane.filterQuery).toBe("");
  });

  it("navigates groups and creates a group at the current location", async () => {
    const api = createMockApi();
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().navigateGroup("Servers");
    store.getState().openCreateHostDrawer();

    expect(store.getState().currentGroupPath).toBe("Servers");
    expect(store.getState().hostDrawer).toEqual({
      mode: "create",
      defaultGroupPath: "Servers",
      kind: "ssh",
      vaultId: "personal",
    });

    await store.getState().createGroup("Production");

    expect(api.groups.create).toHaveBeenCalledWith("Production", "Servers");
    expect(
      store
        .getState()
        .groups.some((group) => group.path === "Servers/Production"),
    ).toBe(true);
  });

  it("replaces hosts and groups after removing a group subtree", async () => {
    const api = createMockApi();
    api.groups.remove = vi.fn().mockResolvedValue({
      groups: [],
      hosts: [],
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().navigateGroup("Servers");
    await store.getState().removeGroup("Servers", "delete-subtree");

    expect(api.groups.remove).toHaveBeenCalledWith("Servers", "delete-subtree");
    expect(store.getState().groups).toEqual([]);
    expect(store.getState().hosts).toEqual([]);
    expect(store.getState().currentGroupPath).toBeNull();
  });

  it("rebases the current group path and create drawer default path when moving a group", async () => {
    const api = createMockApi();
    api.groups.move = vi.fn().mockResolvedValue({
      groups: [
        {
          id: "group-1",
          name: "Nested",
          path: "Clients/Nested",
          parentPath: "Clients",
          createdAt: "2025-01-01T00:00:00.000Z",
          updatedAt: "2025-01-04T00:00:00.000Z",
        },
      ],
      hosts: [
        {
          id: "host-1",
          kind: "ssh",
          label: "Prod",
          hostname: "prod.example.com",
          port: 22,
          username: "ubuntu",
          authType: "password",
          privateKeyPath: null,
          secretRef: "host:host-1",
          groupName: "Clients/Nested",
          terminalThemeId: null,
          createdAt: "2025-01-01T00:00:00.000Z",
          updatedAt: "2025-01-04T00:00:00.000Z",
        },
      ],
      nextPath: "Clients/Nested",
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().navigateGroup("Servers/Nested");
    store.setState({
      hostDrawer: {
        mode: "create",
        defaultGroupPath: "Servers/Nested",
        kind: "ssh",
        vaultId: "personal",
      },
    });

    await store.getState().moveGroup("Servers/Nested", "Clients");

    expect(api.groups.move).toHaveBeenCalledWith("Servers/Nested", "Clients");
    expect(store.getState().currentGroupPath).toBe("Clients/Nested");
    expect(store.getState().hostDrawer).toEqual({
      mode: "create",
      defaultGroupPath: "Clients/Nested",
      kind: "ssh",
      vaultId: "personal",
    });
    expect(store.getState().hosts[0]?.groupName).toBe("Clients/Nested");
  });

  it("rebases the current group path and create drawer default path when renaming a group", async () => {
    const api = createMockApi();
    api.groups.rename = vi.fn().mockResolvedValue({
      groups: [
        {
          id: "group-1",
          name: "API",
          path: "Servers/API",
          parentPath: "Servers",
          createdAt: "2025-01-01T00:00:00.000Z",
          updatedAt: "2025-01-04T00:00:00.000Z",
        },
      ],
      hosts: [
        {
          id: "host-1",
          kind: "ssh",
          label: "Prod",
          hostname: "prod.example.com",
          port: 22,
          username: "ubuntu",
          authType: "password",
          privateKeyPath: null,
          secretRef: "host:host-1",
          groupName: "Servers/API",
          terminalThemeId: null,
          createdAt: "2025-01-01T00:00:00.000Z",
          updatedAt: "2025-01-04T00:00:00.000Z",
        },
      ],
      nextPath: "Servers/API",
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().navigateGroup("Servers");
    store.setState({
      hostDrawer: {
        mode: "create",
        defaultGroupPath: "Servers/Nested",
        kind: "ssh",
        vaultId: "personal",
      },
    });

    await store.getState().renameGroup("Servers/Nested", "API");

    expect(api.groups.rename).toHaveBeenCalledWith("Servers/Nested", "API");
    expect(store.getState().currentGroupPath).toBe("Servers");
    expect(store.getState().hostDrawer).toEqual({
      mode: "create",
      defaultGroupPath: "Servers/API",
      kind: "ssh",
      vaultId: "personal",
    });
    expect(store.getState().hosts[0]?.groupName).toBe("Servers/API");
  });

  it("duplicates hosts with copy suffixes and reuses existing auth references", async () => {
    const api = createMockApi();
    api.hosts.list = vi.fn().mockResolvedValue([
      {
        id: "host-1",
        kind: "ssh",
        label: "Prod",
        hostname: "prod.example.com",
        port: 22,
        username: "ubuntu",
        authType: "privateKey",
        privateKeyPath: "C:/keys/prod",
        secretRef: "host:shared",
        groupName: "Servers",
        terminalThemeId: null,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      },
      {
        id: "host-2",
        kind: "ssh",
        label: "Prod Copy",
        hostname: "prod-copy.example.com",
        port: 22,
        username: "ubuntu",
        authType: "privateKey",
        privateKeyPath: "C:/keys/prod",
        secretRef: "host:shared",
        groupName: "Servers",
        terminalThemeId: null,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      },
      {
        id: "host-3",
        kind: "aws-ec2",
        label: "Bastion",
        groupName: null,
        tags: ["ops"],
        terminalThemeId: null,
        awsProfileName: "default",
        awsRegion: "ap-northeast-2",
        awsInstanceId: "i-1234",
        awsInstanceName: "bastion",
        awsPlatform: "linux",
        awsPrivateIp: "10.0.0.10",
        awsState: "running",
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      },
      {
        id: "host-4",
        kind: "warpgate-ssh",
        label: "Gateway",
        groupName: null,
        tags: [],
        terminalThemeId: null,
        warpgateBaseUrl: "https://warpgate.example.com",
        warpgateSshHost: "warpgate.example.com",
        warpgateSshPort: 2222,
        warpgateTargetId: "target-1",
        warpgateTargetName: "db-admin",
        warpgateUsername: "alice",
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      },
    ]);
    vi.mocked(api.hosts.create).mockImplementation(async (draft: HostDraft) => {
      const createdAt = "2025-01-05T00:00:00.000Z";
      const recordBase = {
        id: `copy-${vi.mocked(api.hosts.create).mock.calls.length}`,
        label: draft.label,
        groupName: draft.groupName ?? null,
        tags: draft.tags ?? [],
        terminalThemeId: draft.terminalThemeId ?? null,
        createdAt,
        updatedAt: createdAt,
      };

      if (draft.kind === "aws-ec2") {
        return {
          ...recordBase,
          kind: "aws-ec2",
          awsProfileName: draft.awsProfileName,
          awsRegion: draft.awsRegion,
          awsInstanceId: draft.awsInstanceId,
          awsInstanceName: draft.awsInstanceName ?? null,
          awsPlatform: draft.awsPlatform ?? null,
          awsPrivateIp: draft.awsPrivateIp ?? null,
          awsState: draft.awsState ?? null,
        } satisfies HostRecord;
      }
      if (draft.kind === "warpgate-ssh") {
        return {
          ...recordBase,
          kind: "warpgate-ssh",
          warpgateBaseUrl: draft.warpgateBaseUrl,
          warpgateSshHost: draft.warpgateSshHost,
          warpgateSshPort: draft.warpgateSshPort,
          warpgateTargetId: draft.warpgateTargetId,
          warpgateTargetName: draft.warpgateTargetName,
          warpgateUsername: draft.warpgateUsername,
        } satisfies HostRecord;
      }
      if (draft.kind === "aws-ecs") {
        return {
          ...recordBase,
          kind: "aws-ecs",
          awsProfileName: draft.awsProfileName,
          awsRegion: draft.awsRegion,
          awsEcsClusterArn: draft.awsEcsClusterArn,
          awsEcsClusterName: draft.awsEcsClusterName,
        } satisfies HostRecord;
      }
      if (draft.kind === "serial") {
        return {
          ...recordBase,
          kind: "serial",
          transport: draft.transport,
          devicePath: draft.devicePath ?? null,
          host: draft.host ?? null,
          port: draft.port ?? null,
          baudRate: draft.baudRate,
          dataBits: draft.dataBits,
          parity: draft.parity,
          stopBits: draft.stopBits,
          flowControl: draft.flowControl,
          transmitLineEnding: draft.transmitLineEnding,
          localEcho: draft.localEcho,
          localLineEditing: draft.localLineEditing,
        } satisfies HostRecord;
      }
      if (draft.kind === "rdp") {
        return {
          ...recordBase,
          kind: "rdp",
          hostname: draft.hostname,
          port: draft.port,
          secretRef: draft.secretRef ?? null,
        } satisfies HostRecord;
      }
      if (draft.kind === "vnc") {
        return {
          ...recordBase,
          kind: "vnc",
          hostname: draft.hostname,
          port: draft.port,
          secretRef: draft.secretRef ?? null,
        } satisfies HostRecord;
      }
      return {
        ...recordBase,
        kind: "ssh",
        hostname: draft.hostname,
        port: draft.port ?? 22,
        username: draft.username,
        authType: draft.authType,
        privateKeyPath: draft.privateKeyPath ?? null,
        certificatePath: draft.certificatePath ?? null,
        secretRef: draft.secretRef ?? null,
      } satisfies HostRecord;
    });

    const store = createAppStore(api);
    await store.getState().bootstrap();
    await store.getState().duplicateHosts(["host-1", "host-3", "host-4"]);

    expect(api.hosts.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        kind: "ssh",
        label: "Prod Copy 2",
        secretRef: "host:shared",
        privateKeyPath: null,
      }),
    );
    expect(api.hosts.create).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        kind: "aws-ec2",
        label: "Bastion Copy",
        awsInstanceId: "i-1234",
      }),
    );
    expect(api.hosts.create).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        kind: "warpgate-ssh",
        label: "Gateway Copy",
        warpgateTargetId: "target-1",
        warpgateUsername: "alice",
      }),
    );
  });

  it("레코드에 남은 옛 공유 폴더를 복제본이 다시 동기화하지 않는다", async () => {
    // 공유 폴더의 주인은 기기 로컬 설정이다. 마이그레이션 전에 저장된 호스트는 레코드에 아직
    // 경로를 들고 있는데, 그것을 복제본 초안에 실어 보내면 `/Users/...` 가 다시 서버로 올라가
    // 다른 기기까지 흘러간다.
    const api = createMockApi();
    vi.mocked(api.hosts.list).mockResolvedValue([
      {
        id: "rdp-old",
        kind: "rdp",
        label: "Legacy PC",
        hostname: "10.0.0.9",
        port: 3389,
        groupName: null,
        secretRef: null,
        // 마이그레이션 전 데이터 — 레코드에 기기 경로가 남아 있다.
        drives: [{ path: "/Users/me/legacy", readOnly: false }],
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      } as HostRecord,
    ]);
    vi.mocked(api.hosts.create).mockImplementation(
      async (draft) =>
        ({
          id: "rdp-old-copy",
          kind: "rdp",
          label: draft.label,
          hostname: "10.0.0.9",
          port: 3389,
          groupName: null,
          secretRef: null,
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        }) as never,
    );

    const store = createAppStore(api);
    await store.getState().bootstrap();
    await store.getState().duplicateHosts(["rdp-old"]);

    expect(api.hosts.create).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "rdp", drives: null }),
    );
    // 그러면서도 이 기기에서는 그대로 열린다 — 로컬 설정으로 옮겨 담는다.
    expect(api.settings.update).toHaveBeenCalledWith({
      rdpDrivesByHostId: {
        "rdp-old-copy": [{ path: "/Users/me/legacy", readOnly: false }],
      },
    });
  });

  it("복제본이 이 기기의 공유 폴더를 그대로 물려받는다", async () => {
    // 드라이브는 기기 로컬 설정이라 레코드를 복사하는 것만으로는 따라오지 않는다. 복제는 같은
    // 기기 안에서 일어나므로 경로가 그대로 유효한데, 조용히 사라지면 복제본에서 왜 파일이 안
    // 보이는지 알 수 없다.
    const api = createMockApi();
    vi.mocked(api.hosts.list).mockResolvedValue([
      {
        id: "rdp-1",
        kind: "rdp",
        label: "Office PC",
        hostname: "10.0.0.5",
        port: 3389,
        groupName: null,
        secretRef: null,
        // 레코드는 비어 있다 — 이 호스트는 이미 새 방식으로 한 번 저장됐다.
        drives: null,
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
      } as HostRecord,
    ]);
    vi.mocked(api.hosts.create).mockImplementation(
      async (draft) =>
        ({
          id: "rdp-2",
          kind: "rdp",
          label: draft.label,
          hostname: "10.0.0.5",
          port: 3389,
          groupName: null,
          secretRef: null,
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        }) as never,
    );

    const store = createAppStore(api);
    await store.getState().bootstrap();
    store.setState((state) => ({
      settings: {
        ...state.settings!,
        rdpDrivesByHostId: {
          "rdp-1": [{ path: "/Users/me/here", readOnly: true }],
        },
      },
    }));

    await store.getState().duplicateHosts(["rdp-1"]);

    expect(api.settings.update).toHaveBeenCalledWith({
      rdpDrivesByHostId: {
        "rdp-1": [{ path: "/Users/me/here", readOnly: true }],
        "rdp-2": [{ path: "/Users/me/here", readOnly: true }],
      },
    });
  });
});
