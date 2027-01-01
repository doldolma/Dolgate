import { describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  DesktopApi,
  HostContainerLogsSnapshot,
  HostDraft,
  HostRecord,
  SftpConflictPolicy,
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

describe("createAppStore sftp", () => {
  it("keeps a fixed sftp workspace with local bootstrap and host connect", async () => {
    const api = createMockApi();
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().activateSftp();
    await store.getState().connectSftpHost("right", "host-1");

    expect(store.getState().activeWorkspaceTab).toBe("sftp");
    const connectInput = vi.mocked(api.sftp.connect).mock.calls[0]?.[0];
    expect(store.getState().sftp.rightPane.endpoint?.id).toBe(
      connectInput?.endpointId,
    );
    expect(store.getState().sftp.rightPane.currentPath).toBe("/home/ubuntu");
  });

  // 터미널과 같은 계약: 이미 신뢰된 호스트의 키가 바뀌면 pane 을 오류로 물들이는 대신 교체
  // 프롬프트를 띄우고, 수락하면 이 pane 연결을 이어간다.
  it("re-prompts to replace the key when a trusted host's key changed on sftp connect", async () => {
    const api = createMockApi();
    api.knownHosts.list = vi.fn().mockResolvedValue([
      {
        id: "known-1",
        host: "prod.example.com",
        port: 22,
        algorithm: "ssh-ed25519",
        publicKeyBase64: "AAAAOLD",
        fingerprintSha256: "SHA256:old",
        createdAt: "2025-01-01T00:00:00.000Z",
        lastSeenAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      },
    ]);
    api.sftp.connect = vi
      .fn()
      .mockRejectedValueOnce(new Error("ssh handshake failed: host key mismatch"))
      .mockImplementation(async (input) => ({
        id: input.endpointId ?? "endpoint-1",
        endpointId: input.endpointId ?? "endpoint-1",
        hostId: input.hostId,
        label: "Prod",
        homePath: "/home/ubuntu",
        connectedAt: "2025-01-01T00:00:00.000Z",
      }));
    api.knownHosts.probeHost = vi.fn().mockResolvedValue({
      hostId: "host-1",
      hostLabel: "Prod",
      host: "prod.example.com",
      port: 22,
      algorithm: "ssh-ed25519",
      publicKeyBase64: "AAAANEW",
      fingerprintSha256: "SHA256:new",
      status: "mismatch",
      existing: {
        id: "known-1",
        host: "prod.example.com",
        port: 22,
        algorithm: "ssh-ed25519",
        publicKeyBase64: "AAAAOLD",
        fingerprintSha256: "SHA256:old",
        createdAt: "2025-01-01T00:00:00.000Z",
        lastSeenAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      },
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().activateSftp();
    await store.getState().connectSftpHost("right", "host-1");

    expect(store.getState().pendingHostKeyPrompt?.probe.status).toBe("mismatch");
    expect(store.getState().pendingHostKeyPrompt?.action).toMatchObject({
      kind: "sftp",
      hostId: "host-1",
    });
    expect(store.getState().sftp.rightPane.errorMessage).toBeUndefined();
    expect(store.getState().sftp.rightPane.isLoading).toBe(false);

    await store.getState().acceptPendingHostKeyPrompt("replace");

    expect(api.knownHosts.replace).toHaveBeenCalled();
    expect(store.getState().pendingHostKeyPrompt).toBeNull();
    expect(store.getState().sftp.rightPane.currentPath).toBe("/home/ubuntu");
  });

  it("downloads selected remote folders and files into Downloads", async () => {
    const api = createMockApi();
    api.sftp.list = vi.fn().mockResolvedValue({
      path: "/home/ubuntu",
      entries: [
        {
          name: "logs",
          path: "/home/ubuntu/logs",
          isDirectory: true,
          size: 0,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "folder",
          permissions: "rwxr-xr-x",
        },
        {
          name: "report.txt",
          path: "/home/ubuntu/report.txt",
          isDirectory: false,
          size: 42,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "file",
          permissions: "rw-r--r--",
        },
      ],
    });
    api.files.list = vi.fn().mockResolvedValue({
      path: "/Users/tester/Downloads",
      entries: [],
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().activateSftp();
    await store.getState().connectSftpHost("right", "host-1");
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          selectedPaths: ["/home/ubuntu/logs", "/home/ubuntu/report.txt"],
          selectionAnchorPath: "/home/ubuntu/logs",
        },
      },
    }));

    await store.getState().downloadSftpSelection("right");

    expect(api.files.getDownloadsDirectory).toHaveBeenCalled();
    expect(api.files.list).toHaveBeenCalledWith("/Users/tester/Downloads");
    expect(api.sftp.startTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({
          kind: "remote",
          path: "/home/ubuntu",
        }),
        target: {
          kind: "local",
          path: "/Users/tester/Downloads",
        },
        items: [
          expect.objectContaining({
            name: "logs",
            path: "/home/ubuntu/logs",
            isDirectory: true,
          }),
          expect.objectContaining({
            name: "report.txt",
            path: "/home/ubuntu/report.txt",
            isDirectory: false,
          }),
        ],
      }),
    );
  });

  it("opens the existing conflict dialog when a folder download collides in Downloads", async () => {
    const api = createMockApi();
    api.sftp.list = vi.fn().mockResolvedValue({
      path: "/home/ubuntu",
      entries: [
        {
          name: "logs",
          path: "/home/ubuntu/logs",
          isDirectory: true,
          size: 0,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "folder",
          permissions: "rwxr-xr-x",
        },
      ],
    });
    api.files.list = vi.fn().mockResolvedValue({
      path: "/Users/tester/Downloads",
      entries: [
        {
          name: "logs",
          path: "/Users/tester/Downloads/logs",
          isDirectory: true,
          size: 0,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "folder",
          permissions: "rwxr-xr-x",
        },
      ],
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().activateSftp();
    await store.getState().connectSftpHost("right", "host-1");
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          selectedPaths: ["/home/ubuntu/logs"],
          selectionAnchorPath: "/home/ubuntu/logs",
        },
      },
    }));

    await store.getState().downloadSftpSelection("right");

    expect(api.sftp.startTransfer).not.toHaveBeenCalled();
    expect(store.getState().sftp.pendingConflictDialog).toMatchObject({
      names: ["logs"],
      input: {
        target: {
          kind: "local",
          path: "/Users/tester/Downloads",
        },
      },
    });
  });

  // 다른 이름으로 보고 그냥 받으면 그 컴퓨터의 디스크에서는 같은 파일이라 있던 것이 덮어써진다.
  it.each([
    ["MacIntel", ["B.TXT", "한글.txt"]],
    ["Win32", ["B.TXT", "한글.txt"]],
    ["Linux x86_64", null],
  ])("asks before a download lands on the same file under another spelling (%s)", async (platform, names) => {
    const platformSpy = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    onTestFinished(() => platformSpy.mockRestore());
    const files = (...fileNames: string[]) =>
      fileNames.map((name) => ({
        name,
        path: `/dir/${name}`,
        isDirectory: false,
        size: 1,
        mtime: "2025-01-01T00:00:00.000Z",
        kind: "file" as const,
      }));
    const remote = files("B.TXT", "한글.txt", "new.txt");
    const api = createMockApi();
    api.sftp.list = vi.fn().mockResolvedValue({ path: "/dir", entries: remote });
    api.files.list = vi.fn().mockResolvedValue({
      path: "/dir",
      entries: files("b.txt", "한글.txt".normalize("NFD")),
    });
    const store = createAppStore(api);
    await store.getState().bootstrap();
    await store.getState().connectSftpHost("right", "host-1");
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: { ...state.sftp.rightPane, selectedPaths: remote.map((file) => file.path) },
      },
    }));

    await store.getState().downloadSftpSelection("right");

    expect(store.getState().sftp.pendingConflictDialog?.names ?? null).toEqual(names);
    expect(api.sftp.startTransfer).toHaveBeenCalledTimes(names ? 0 : 1);
  });

  it("uses the saved SFTP conflict policy without opening the conflict dialog", async () => {
    const api = createMockApi();
    api.sftp.list = vi.fn().mockResolvedValue({
      path: "/home/ubuntu",
      entries: [
        {
          name: "logs",
          path: "/home/ubuntu/logs",
          isDirectory: true,
          size: 0,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "folder",
          permissions: "rwxr-xr-x",
        },
      ],
    });
    api.files.list = vi.fn().mockResolvedValue({
      path: "/Users/tester/Downloads",
      entries: [
        {
          name: "logs",
          path: "/Users/tester/Downloads/logs",
          isDirectory: true,
          size: 0,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "folder",
          permissions: "rwxr-xr-x",
        },
      ],
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.setState((state) => ({
      settings: {
        ...state.settings,
        sftpConflictPolicy: "keepBoth",
      },
    }));
    store.getState().activateSftp();
    await store.getState().connectSftpHost("right", "host-1");
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          selectedPaths: ["/home/ubuntu/logs"],
          selectionAnchorPath: "/home/ubuntu/logs",
        },
      },
    }));

    await store.getState().downloadSftpSelection("right");

    expect(store.getState().sftp.pendingConflictDialog).toBeNull();
    expect(api.sftp.startTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        conflictResolution: "keepBoth",
        preserveMetadata: {
          mtime: true,
          permissions: false,
        },
      }),
    );
  });

  it("matches dropped local files when macOS normalizes Korean filenames differently", async () => {
    const api = createMockApi();
    const fileName =
      "[붙임2] 전력시장운영규칙전문(260318)_PDF.pdf";
    const listedPath = `/Users/tester/Drop/${fileName}`;
    const droppedPath = `/Users/tester/Drop/${fileName.normalize("NFD")}`;
    api.files.getParentPath = vi
      .fn()
      .mockResolvedValue("/Users/tester/Drop");
    api.files.list = vi.fn().mockResolvedValue({
      path: "/Users/tester/Drop",
      entries: [
        {
          name: fileName,
          path: listedPath,
          isDirectory: false,
          size: 42,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "file",
          permissions: "rw-r--r--",
        },
      ],
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          sourceKind: "host",
          endpoint: {
            id: "endpoint-1",
            kind: "remote",
            hostId: "host-1",
            title: "Prod",
            path: "/remote",
            connectedAt: "2025-01-01T00:00:00.000Z",
          },
          currentPath: "/remote",
          history: ["/remote"],
          historyIndex: 0,
        },
      },
    }));

    await store
      .getState()
      .prepareSftpExternalTransfer("right", "/remote", [droppedPath]);

    expect(api.sftp.startTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          expect.objectContaining({
            name: fileName,
            path: listedPath,
          }),
        ],
      }),
    );
  });

  it("keeps dropped local file paths exact when resolving external SFTP transfers", async () => {
    const api = createMockApi();
    const fileName = " leading space .txt ";
    const droppedPath = `/Users/tester/Drop/${fileName}`;
    api.files.getParentPath = vi.fn().mockImplementation(async (targetPath: string) => {
      expect(targetPath).toBe(droppedPath);
      return "/Users/tester/Drop";
    });
    api.files.list = vi.fn().mockResolvedValue({
      path: "/Users/tester/Drop",
      entries: [
        {
          name: fileName,
          path: droppedPath,
          isDirectory: false,
          size: 42,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "file",
          permissions: "rw-r--r--",
        },
      ],
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          sourceKind: "host",
          endpoint: {
            id: "endpoint-1",
            kind: "remote",
            hostId: "host-1",
            title: "Prod",
            path: "/remote",
            connectedAt: "2025-01-01T00:00:00.000Z",
          },
          currentPath: "/remote",
          history: ["/remote"],
          historyIndex: 0,
        },
      },
    }));

    await store
      .getState()
      .prepareSftpExternalTransfer("right", "/remote", [droppedPath]);

    expect(api.sftp.startTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          expect.objectContaining({
            name: fileName,
            path: droppedPath,
          }),
        ],
      }),
    );
  });

  // 앞 드롭의 경고는 다음 드롭 결과로 바뀐다. 예전에는 다음에 잘 놓아도 폴더를 옮기거나 새로고침하기 전까지
  // "드롭한 항목 경로를 읽지 못했습니다" 가 그대로 떠 있었다.
  it("replaces the previous drop's warning with the next drop's result", async () => {
    const api = createMockApi();
    const droppedPath = "/Users/tester/Drop/report.txt";
    api.files.getParentPath = vi.fn().mockResolvedValue("/Users/tester/Drop");
    api.files.list = vi.fn().mockResolvedValue({
      path: "/Users/tester/Drop",
      entries: [
        {
          name: "report.txt",
          path: droppedPath,
          isDirectory: false,
          size: 42,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "file",
          permissions: "rw-r--r--",
        },
      ],
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          sourceKind: "host",
          endpoint: {
            id: "endpoint-1",
            kind: "remote",
            hostId: "host-1",
            title: "Prod",
            path: "/remote",
            connectedAt: "2025-01-01T00:00:00.000Z",
          },
          currentPath: "/remote",
          history: ["/remote"],
          historyIndex: 0,
          warningMessages: ["드롭한 항목 경로를 읽지 못했습니다."],
        },
      },
    }));

    await store
      .getState()
      .prepareSftpExternalTransfer("right", "/remote", [droppedPath]);

    expect(store.getState().sftp.rightPane.warningMessages).toEqual([]);
    expect(api.sftp.startTransfer).toHaveBeenCalled();
  });

  it("does not persist sudo password from SFTP owner changes into store state", async () => {
    const api = createMockApi();
    api.sftp.list = vi.fn().mockResolvedValue({
      path: "/home/ubuntu",
      entries: [
        {
          name: "app.txt",
          path: "/home/ubuntu/app.txt",
          isDirectory: false,
          size: 42,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "file",
          permissions: "rw-r--r--",
          owner: "ubuntu",
          group: "ubuntu",
        },
      ],
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          sourceKind: "host",
          endpoint: {
            id: "endpoint-1",
            kind: "remote",
            hostId: "host-1",
            title: "Prod",
            path: "/home/ubuntu",
            connectedAt: "2025-01-01T00:00:00.000Z",
            sudoStatus: "passwordRequired",
          },
          currentPath: "/home/ubuntu",
          entries: [
            {
              name: "app.txt",
              path: "/home/ubuntu/app.txt",
              isDirectory: false,
              size: 42,
              mtime: "2025-01-01T00:00:00.000Z",
              kind: "file",
              permissions: "rw-r--r--",
              owner: "ubuntu",
              group: "ubuntu",
            },
          ],
          selectedPaths: ["/home/ubuntu/app.txt"],
          selectionAnchorPath: "/home/ubuntu/app.txt",
        },
      },
    }));

    await store.getState().changeSftpSelectionOwner("right", {
      owner: "root",
      group: "root",
      sudoPassword: "sudo-secret",
    });

    expect(api.sftp.chown).toHaveBeenCalledWith({
      endpointId: "endpoint-1",
      path: "/home/ubuntu/app.txt",
      owner: "root",
      group: "root",
      sudoPassword: "sudo-secret",
    });
    expect(JSON.stringify(store.getState())).not.toContain("sudo-secret");
  });

  it("applies permission changes to every selected local SFTP path", async () => {
    const api = createMockApi();
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        leftPane: {
          ...state.sftp.leftPane,
          sourceKind: "local",
          selectedPaths: [
            "/Users/tester/app.log",
            "/Users/tester/scripts/deploy.sh",
          ],
          selectionAnchorPath: "/Users/tester/app.log",
        },
      },
    }));

    await store.getState().changeSftpSelectionPermissions("left", 0o744);

    expect(api.files.chmod).toHaveBeenNthCalledWith(
      1,
      "/Users/tester/app.log",
      0o744,
    );
    expect(api.files.chmod).toHaveBeenNthCalledWith(
      2,
      "/Users/tester/scripts/deploy.sh",
      0o744,
    );
  });

  it("applies permission changes to every selected remote SFTP path", async () => {
    const api = createMockApi();
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          sourceKind: "host",
          endpoint: {
            id: "endpoint-1",
            kind: "remote",
            hostId: "host-1",
            title: "Prod",
            path: "/home/ubuntu",
            connectedAt: "2025-01-01T00:00:00.000Z",
          },
          selectedPaths: [
            "/home/ubuntu/app.log",
            "/home/ubuntu/scripts/deploy.sh",
          ],
          selectionAnchorPath: "/home/ubuntu/app.log",
        },
      },
    }));

    await store.getState().changeSftpSelectionPermissions("right", 0o640);

    expect(api.sftp.chmod).toHaveBeenNthCalledWith(1, {
      endpointId: "endpoint-1",
      path: "/home/ubuntu/app.log",
      mode: 0o640,
    });
    expect(api.sftp.chmod).toHaveBeenNthCalledWith(2, {
      endpointId: "endpoint-1",
      path: "/home/ubuntu/scripts/deploy.sh",
      mode: 0o640,
    });
  });

  it("applies owner changes to every selected remote SFTP path without storing sudo password", async () => {
    const api = createMockApi();
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          sourceKind: "host",
          endpoint: {
            id: "endpoint-1",
            kind: "remote",
            hostId: "host-1",
            title: "Prod",
            path: "/home/ubuntu",
            connectedAt: "2025-01-01T00:00:00.000Z",
            sudoStatus: "passwordRequired",
          },
          selectedPaths: ["/home/ubuntu/app.log", "/home/ubuntu/logs"],
          selectionAnchorPath: "/home/ubuntu/app.log",
        },
      },
    }));

    await store.getState().changeSftpSelectionOwner("right", {
      owner: "root",
      group: "adm",
      recursive: true,
      sudoPassword: "sudo-secret",
    });

    expect(api.sftp.chown).toHaveBeenNthCalledWith(1, {
      endpointId: "endpoint-1",
      path: "/home/ubuntu/app.log",
      owner: "root",
      group: "adm",
      recursive: true,
      sudoPassword: "sudo-secret",
    });
    expect(api.sftp.chown).toHaveBeenNthCalledWith(2, {
      endpointId: "endpoint-1",
      path: "/home/ubuntu/logs",
      owner: "root",
      group: "adm",
      recursive: true,
      sudoPassword: "sudo-secret",
    });
    expect(JSON.stringify(store.getState())).not.toContain("sudo-secret");
  });

  it("stops multi-owner changes on the first failure and skips refresh", async () => {
    const api = createMockApi();
    api.sftp.chown = vi.fn().mockRejectedValueOnce(new Error("denied"));
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          sourceKind: "host",
          endpoint: {
            id: "endpoint-1",
            kind: "remote",
            hostId: "host-1",
            title: "Prod",
            path: "/home/ubuntu",
            connectedAt: "2025-01-01T00:00:00.000Z",
            sudoStatus: "passwordRequired",
          },
          selectedPaths: ["/home/ubuntu/app.log", "/home/ubuntu/logs"],
          selectionAnchorPath: "/home/ubuntu/app.log",
        },
      },
    }));
    const listCallsBefore = vi.mocked(api.sftp.list).mock.calls.length;

    await expect(
      store.getState().changeSftpSelectionOwner("right", {
        owner: "root",
        group: "adm",
        sudoPassword: "sudo-secret",
      }),
    ).rejects.toThrow("denied");

    expect(api.sftp.chown).toHaveBeenCalledTimes(1);
    expect(api.sftp.chown).toHaveBeenCalledWith({
      endpointId: "endpoint-1",
      path: "/home/ubuntu/app.log",
      owner: "root",
      group: "adm",
      sudoPassword: "sudo-secret",
    });
    expect(api.sftp.list).toHaveBeenCalledTimes(listCallsBefore);
    expect(JSON.stringify(store.getState())).not.toContain("sudo-secret");
  });

  it("asks for my own login when an SFTP login to a team host fails", async () => {
    const api = createMockApi();
    api.teams.getVaultIndex = vi.fn().mockResolvedValue({
        teams: [],
        teamIdByHostId: { "host-1": "team-1" },
        teamIdByWorkspaceId: {},
        teamIdByPortForwardId: {},
        teamIdByDnsOverrideId: {},
        teamIdBySnippetId: {},
        myUsernameByHostId: { "host-1": "deploy" },
        myAuthTypeByHostId: { "host-1": "privateKey" },
      });
    api.sftp.connect = vi.fn().mockRejectedValue(new Error("ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], no supported methods remain"));
    const store = createAppStore(api);

    await store.getState().bootstrap();
    await store.getState().refreshVaultIndex();
    store.getState().activateSftp();
    await store.getState().connectSftpHost("right", "host-1");

    expect(store.getState().pendingCredentialRetry).toMatchObject({
      hostId: "host-1",
      source: "sftp",
      initialUsername: "deploy",
      authType: "privateKey",
    });
  });

  it("prompts for a missing SSH username before starting an SFTP connection", async () => {
    const api = createMockApi();
    api.hosts.list = vi.fn().mockResolvedValue([
      {
        id: "host-1",
        kind: "ssh",
        label: "Prod",
        hostname: "prod.example.com",
        port: 22,
        username: "",
        authType: "password",
        privateKeyPath: null,
        secretRef: "host:host-1",
        groupName: "Servers",
        terminalThemeId: null,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      },
    ]);
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().activateSftp();
    await store.getState().connectSftpHost("right", "host-1");

    expect(api.sftp.connect).not.toHaveBeenCalled();
    expect(store.getState().pendingMissingUsernamePrompt).toMatchObject({
      hostId: "host-1",
      source: "sftp",
      paneId: "right",
    });
  });

  it("disconnects a connected SFTP pane back to the host picker", async () => {
    const api = createMockApi();
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().activateSftp();
    await store.getState().connectSftpHost("right", "host-1");

    const endpointId = store.getState().sftp.rightPane.endpoint?.id;
    expect(endpointId).toBeTruthy();

    await store.getState().disconnectSftpPane("right");

    expect(api.sftp.disconnect).toHaveBeenCalledWith(endpointId);
    expect(store.getState().sftp.rightPane.sourceKind).toBe("host");
    expect(store.getState().sftp.rightPane.endpoint).toBeNull();
    expect(store.getState().sftp.rightPane.currentPath).toBe("");
    expect(store.getState().sftp.rightPane.history).toEqual([]);
    expect(store.getState().sftp.rightPane.selectedHostId).toBe("host-1");
  });

  it("keeps the host picker in a connecting state until the first remote listing finishes", async () => {
    const api = createMockApi();
    const list = createDeferred<{ path: string; entries: [] }>();
    api.sftp.list = vi.fn().mockImplementation(() => list.promise);
    const store = createAppStore(api);

    await store.getState().bootstrap();
    store.getState().activateSftp();

    const connectPromise = store.getState().connectSftpHost("right", "host-1");
    await flushMicrotasks();

    const connectInput = vi.mocked(api.sftp.connect).mock.calls[0]?.[0];
    expect(store.getState().sftp.rightPane.endpoint?.id).toBe(
      connectInput?.endpointId,
    );
    expect(store.getState().sftp.rightPane.connectingHostId).toBe("host-1");
    expect(store.getState().sftp.rightPane.connectingEndpointId).toBe(
      connectInput?.endpointId,
    );
    expect(store.getState().sftp.rightPane.isLoading).toBe(true);

    list.resolve({
      path: "/home/ubuntu",
      entries: [],
    });
    await connectPromise;

    expect(store.getState().sftp.rightPane.connectingHostId).toBeNull();
    expect(store.getState().sftp.rightPane.isLoading).toBe(false);
  });

  // (삭제) "연결 전 프로브 실패" 테스트는 대상이 사라졌다 — 호스트 키 확인은 이제 연결 안에서
  // 하므로 연결 전 프로브라는 단계가 없다. 연결 실패 표시는 아래 자격증명·AWS 경로 테스트들이 덮는다.

  it("does not auto-load AWS SSH metadata immediately after saving a host", async () => {
    const api = createMockApi();
    api.hosts.create = vi.fn().mockResolvedValue({
      id: "aws-new",
      kind: "aws-ec2",
      label: "AWS New",
      awsProfileId: "profile-default",
      awsProfileName: "default",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-new",
      awsAvailabilityZone: "ap-northeast-2a",
      awsInstanceName: "new-host",
      awsPlatform: "Linux/UNIX",
      awsPrivateIp: "10.0.0.25",
      awsState: "running",
      awsSshUsername: null,
      awsSshPort: null,
      awsSshMetadataStatus: "idle",
      awsSshMetadataError: null,
      groupName: "Servers",
      tags: [],
      terminalThemeId: null,
      createdAt: "2025-01-02T00:00:00.000Z",
      updatedAt: "2025-01-02T00:00:00.000Z",
    });

    const store = createAppStore(api);
    await store.getState().bootstrap();

    await store.getState().saveHost(null, {
      kind: "aws-ec2",
      label: "AWS New",
      groupName: "Servers",
      terminalThemeId: null,
      awsProfileId: "profile-default",
      awsProfileName: "default",
      awsRegion: "ap-northeast-2",
      awsInstanceId: "i-new",
      awsAvailabilityZone: "ap-northeast-2a",
      awsInstanceName: "new-host",
      awsPlatform: "Linux/UNIX",
      awsPrivateIp: "10.0.0.25",
      awsState: "running",
      awsSshUsername: null,
      awsSshPort: null,
      awsSshMetadataStatus: "idle",
      awsSshMetadataError: null,
    });

    expect(api.aws.loadHostSshMetadata).not.toHaveBeenCalled();
  });

  it("connects AWS Linux hosts through the shared SFTP flow and tags probe requests with the endpoint id", async () => {
    const api = createMockApi();
    api.hosts.list = vi.fn().mockResolvedValue([
      {
        id: "aws-host-1",
        kind: "aws-ec2",
        label: "AWS Prod",
        awsProfileId: "profile-default",
        awsProfileName: "default",
        awsRegion: "ap-northeast-2",
        awsInstanceId: "i-aws-prod",
        awsAvailabilityZone: "ap-northeast-2a",
        awsInstanceName: "prod-web",
        awsPlatform: "Linux/UNIX",
        awsPrivateIp: "10.0.0.10",
        awsState: "running",
        awsSshUsername: "ubuntu",
        awsSshPort: 22,
        awsSshMetadataStatus: "ready",
        awsSshMetadataError: null,
        groupName: "Servers",
        tags: ["prod"],
        terminalThemeId: null,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      },
    ]);
    api.knownHosts.probeHost = vi.fn().mockResolvedValue({
      hostId: "aws-host-1",
      hostLabel: "AWS Prod",
      host: "aws-ssm:default:ap-northeast-2:i-aws-prod",
      port: 22,
      algorithm: "ssh-ed25519",
      publicKeyBase64: "AAAATEST",
      fingerprintSha256: "SHA256:test",
      status: "trusted",
      existing: null,
      targetDescription: "AWS SSM 쨌 i-aws-prod",
    });

    const store = createAppStore(api);
    await store.getState().bootstrap();
    store.getState().activateSftp();

    await store.getState().connectSftpHost("right", "aws-host-1");

    // AWS SSM 은 연결 전에 키를 읽는다(저장 이름이 dial 주소와 다르다 — trust-auth 참고).
    // 프로브와 연결이 같은 endpointId 를 써야 진행 표시가 한 판에 모인다.
    const probeInput = vi.mocked(api.knownHosts.probeHost).mock.calls[0]?.[0];
    const connectInput = vi.mocked(api.sftp.connect).mock.calls[0]?.[0];
    expect(probeInput?.hostId).toBe("aws-host-1");
    expect(probeInput?.endpointId).toBeTruthy();
    expect(connectInput?.hostId).toBe("aws-host-1");
    expect(connectInput?.endpointId).toBe(probeInput?.endpointId);
    expect(store.getState().sftp.rightPane.endpoint?.id).toBe(
      connectInput?.endpointId,
    );
    expect(api.aws.getProfileStatusById).not.toHaveBeenCalled();
    expect(api.aws.loadHostSshMetadata).not.toHaveBeenCalled();
  });

  it("skips the extra AWS host-key probe when the SSM target is already trusted", async () => {
    const api = createMockApi();
    const awsHost = createAwsEc2Host();
    api.hosts.list = vi.fn().mockResolvedValue([awsHost]);
    api.knownHosts.list = vi.fn().mockResolvedValue([
      {
        id: "known-aws",
        host: "aws-ssm:default:ap-northeast-2:i-aws",
        port: 22,
        algorithm: "ecdsa-sha2-nistp256",
        publicKeyBase64: "AAAATEST",
        fingerprintSha256: "SHA256:test",
        createdAt: "2025-01-01T00:00:00.000Z",
        lastSeenAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      },
    ]);
    api.knownHosts.probeHost = vi
      .fn()
      .mockRejectedValue(new Error("probe should not run"));

    const store = createAppStore(api);
    await store.getState().bootstrap();
    store.getState().activateSftp();

    await store.getState().connectSftpHost("right", "aws-host-1");

    expect(api.knownHosts.probeHost).not.toHaveBeenCalled();
    expect(api.sftp.connect).toHaveBeenCalledWith(
      expect.objectContaining({
        hostId: "aws-host-1",
        endpointId: expect.any(String),
      }),
    );
  });

  it("does not preload AWS SSH metadata before connecting SFTP when username is missing", async () => {
    const api = createMockApi();
    api.hosts.list = vi.fn().mockResolvedValue([
      {
        id: "aws-host-legacy",
        kind: "aws-ec2",
        label: "AWS Legacy",
        awsProfileId: "profile-default",
        awsProfileName: "default",
        awsRegion: "ap-northeast-2",
        awsInstanceId: "i-legacy",
        awsAvailabilityZone: "ap-northeast-2a",
        awsInstanceName: "legacy-web",
        awsPlatform: "Linux/UNIX",
        awsPrivateIp: "10.0.0.11",
        awsState: "running",
        awsSshUsername: null,
        awsSshPort: null,
        awsSshMetadataStatus: "idle",
        awsSshMetadataError: null,
        groupName: "Servers",
        tags: ["prod"],
        terminalThemeId: null,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      },
    ]);
    api.knownHosts.probeHost = vi.fn().mockResolvedValue({
      hostId: "aws-host-legacy",
      hostLabel: "AWS Legacy",
      host: "aws-ssm:default:ap-northeast-2:i-legacy",
      port: 22,
      algorithm: "ssh-ed25519",
      publicKeyBase64: "AAAATEST",
      fingerprintSha256: "SHA256:test",
      status: "trusted",
      existing: null,
      targetDescription: "AWS SSM 쨌 i-legacy",
    });

    const store = createAppStore(api);
    await store.getState().bootstrap();
    store.getState().activateSftp();

    await store.getState().connectSftpHost("right", "aws-host-legacy");

    expect(api.aws.getProfileStatusById).not.toHaveBeenCalled();
    expect(api.aws.loadHostSshMetadata).not.toHaveBeenCalled();
    expect(api.sftp.connect).toHaveBeenCalled();
  });

  // 터미널에 끌어다 놓으면 그 터미널의 연결 위에서 SFTP 를 연다 — 다시 로그인하지 않아 OTP 호스트도 된다. 그 위에서
  // 열 수 없는 연결(mosh·SSM 셸)은 예전처럼 따로 연결한다.
  it("opens drop uploads on the terminal's own connection and falls back to a separate one", async () => {
    const api = createMockApi();
    const droppedPath = "/Users/tester/Drop/app.log";
    api.files.getParentPath = vi.fn().mockResolvedValue("/Users/tester/Drop");
    api.files.list = vi.fn().mockResolvedValue({
      path: "/Users/tester/Drop",
      entries: [
        {
          name: "app.log",
          path: droppedPath,
          isDirectory: false,
          size: 42,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "file",
          permissions: "rw-r--r--",
        },
      ],
    });
    api.sftp.attach = vi.fn().mockResolvedValue({
      id: "attached",
      kind: "remote",
      hostId: "host-1",
      title: "Host",
      path: "/home/me",
      connectedAt: "2025-01-01T00:00:00.000Z",
      sudoStatus: "unknown",
    });
    const store = createAppStore(api);
    await store.getState().bootstrap();

    const drop = (sessionId: string) =>
      store.getState().uploadLocalFilesToHost({
        hostId: "host-1",
        sessionId,
        targetPath: "/srv/app",
        localPaths: [droppedPath],
      });
    expect(await drop("session-9")).toMatchObject({ ok: true });
    expect(api.sftp.attach).toHaveBeenCalledWith({
      sessionId: "session-9",
      endpointId: expect.any(String),
    });
    expect(api.sftp.connect).not.toHaveBeenCalled();
    expect(api.sftp.startTransfer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        target: { kind: "remote", endpointId: "attached", path: "/srv/app" },
      }),
    );
    // 같은 터미널에 또 놓으면 열어 둔 것을 쓴다.
    await drop("session-9");
    expect(api.sftp.attach).toHaveBeenCalledOnce();

    // 그 위에서 열 수 없는 연결이면 따로 연결한다.
    vi.mocked(api.sftp.attach).mockRejectedValueOnce(new Error("no SSH connection"));
    expect(await drop("mosh-1")).toMatchObject({ ok: true });
    expect(api.sftp.connect).toHaveBeenCalledWith({
      hostId: "host-1",
      endpointId: expect.any(String),
    });
  });

  // 설정이 "물어보기"(기본값)여도 터미널에서는 묻지 않고 서버의 파일을 덮어썼다.
  describe("a drop on the terminal where a file of the same name is already there", () => {
    const file = (folder: string, name: string) => ({
      name,
      path: `${folder}/${name}`,
      isDirectory: false,
      size: 1,
      mtime: "2025-01-01T00:00:00.000Z",
      kind: "file" as const,
    });

    async function drop(names: string[], policy?: SftpConflictPolicy) {
      const api = createMockApi();
      api.files.getParentPath = vi.fn().mockResolvedValue("/Drop");
      api.files.list = vi.fn().mockResolvedValue({
        path: "/Drop",
        entries: ["app.log", "new.txt"].map((name) => file("/Drop", name)),
      });
      api.sftp.list = vi.fn().mockResolvedValue({
        path: "/srv/app",
        entries: [file("/srv/app", "app.log")],
      });
      const store = createAppStore(api);
      await store.getState().bootstrap();
      if (policy) {
        store.setState((state) => ({ settings: { ...state.settings, sftpConflictPolicy: policy } }));
      }
      const tab = store.getState().activeWorkspaceTab;
      const result = store.getState().uploadLocalFilesToHost({
        hostId: "host-1",
        targetPath: "/srv/app",
        localPaths: names.map((name) => `/Drop/${name}`),
      });
      const started = () =>
        vi.mocked(api.sftp.startTransfer).mock.calls.map(([input]) => input.conflictResolution);
      const asked = () => store.getState().sftp.pendingConflictDialog?.names ?? null;
      return { store, result, started, asked, tab };
    }

    it("asks, then does what was chosen without leaving the terminal", async () => {
      const { store, result, started, asked, tab } = await drop(["app.log", "new.txt"]);
      await vi.waitFor(() => expect(asked()).toEqual(["app.log"]));
      expect(started()).toEqual([]);

      await store.getState().resolveSftpConflict("keepBoth");
      await expect(result).resolves.toMatchObject({ ok: true });
      expect(started()).toEqual(["keepBoth"]);
      expect(asked()).toBeNull();
      expect(store.getState().activeWorkspaceTab).toBe(tab);
    });

    it("uploads nothing when the question is dismissed", async () => {
      const { store, result, started, asked } = await drop(["app.log"]);
      await vi.waitFor(() => expect(asked()).not.toBeNull());

      store.getState().dismissSftpConflict();
      await expect(result).resolves.toEqual({ ok: false, reason: "cancelled" });
      expect(started()).toEqual([]);
      expect(asked()).toBeNull();
    });

    it.each([
      ["nothing clashes", ["new.txt"], undefined, "overwrite"],
      ["the setting already says what to do", ["app.log"], "skip", "skip"],
    ] as const)("does not ask when %s", async (_when, names, policy, resolution) => {
      const { result, started, asked } = await drop([...names], policy);
      await expect(result).resolves.toMatchObject({ ok: true });
      expect(started()).toEqual([resolution]);
      expect(asked()).toBeNull();
    });
  });

  it("prompts for AWS host-key trust before terminal SFTP upload and resumes after trust", async () => {
    const api = createMockApi();
    const awsHost = createAwsEc2Host();
    const droppedPath = "/Users/tester/Drop/app.log";
    api.hosts.list = vi.fn().mockResolvedValue([awsHost]);
    api.knownHosts.probeHost = vi.fn().mockResolvedValue({
      ...createUntrustedHostProbe(),
      hostId: awsHost.id,
      hostLabel: awsHost.label,
      host: "aws-ssm:default:ap-northeast-2:i-aws",
      targetDescription: "AWS SSM - i-aws",
    });
    api.files.getParentPath = vi.fn().mockResolvedValue("/Users/tester/Drop");
    api.files.list = vi.fn().mockResolvedValue({
      path: "/Users/tester/Drop",
      entries: [
        {
          name: "app.log",
          path: droppedPath,
          isDirectory: false,
          size: 42,
          mtime: "2025-01-01T00:00:00.000Z",
          kind: "file",
          permissions: "rw-r--r--",
        },
      ],
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();

    const result = await store.getState().uploadLocalFilesToHost({
      hostId: awsHost.id,
      targetPath: "/srv/app",
      localPaths: [droppedPath],
    });

    const probeInput = vi.mocked(api.knownHosts.probeHost).mock.calls[0]?.[0];
    expect(result).toMatchObject({
      ok: false,
      reason: "awaiting-host-trust",
    });
    expect(probeInput).toMatchObject({
      hostId: awsHost.id,
      endpointId: expect.any(String),
    });
    expect(store.getState().pendingHostKeyPrompt).toMatchObject({
      action: {
        kind: "terminalUpload",
        hostId: awsHost.id,
        endpointId: probeInput?.endpointId,
        targetPath: "/srv/app",
        localPaths: [droppedPath],
      },
    });
    expect(api.sftp.connect).not.toHaveBeenCalled();
    expect(api.sftp.startTransfer).not.toHaveBeenCalled();

    await store.getState().acceptPendingHostKeyPrompt("trust");

    expect(api.knownHosts.trust).toHaveBeenCalled();
    expect(api.knownHosts.probeHost).toHaveBeenCalledTimes(1);
    expect(api.sftp.connect).toHaveBeenCalledWith({
      hostId: awsHost.id,
      endpointId: probeInput?.endpointId,
    });
    expect(api.sftp.startTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        target: {
          kind: "remote",
          endpointId: probeInput?.endpointId,
          path: "/srv/app",
        },
        items: [
          expect.objectContaining({
            name: "app.log",
            path: droppedPath,
          }),
        ],
      }),
    );
    expect(store.getState().pendingHostKeyPrompt).toBeNull();
    expect(store.getState().sftp.transfers).toEqual([
      expect.objectContaining({ id: "job-1" }),
    ]);
  });

  it("does not start terminal SFTP upload when AWS host-key trust is dismissed", async () => {
    const api = createMockApi();
    const awsHost = createAwsEc2Host();
    api.hosts.list = vi.fn().mockResolvedValue([awsHost]);
    api.knownHosts.probeHost = vi.fn().mockResolvedValue({
      ...createUntrustedHostProbe(),
      hostId: awsHost.id,
      hostLabel: awsHost.label,
      host: "aws-ssm:default:ap-northeast-2:i-aws",
      targetDescription: "AWS SSM - i-aws",
    });
    const store = createAppStore(api);

    await store.getState().bootstrap();

    const result = await store.getState().uploadLocalFilesToHost({
      hostId: awsHost.id,
      targetPath: "/srv/app",
      localPaths: ["/Users/tester/Drop/app.log"],
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "awaiting-host-trust",
    });
    expect(store.getState().pendingHostKeyPrompt?.action.kind).toBe(
      "terminalUpload",
    );

    store.getState().dismissPendingHostKeyPrompt();

    expect(store.getState().pendingHostKeyPrompt).toBeNull();
    expect(api.sftp.connect).not.toHaveBeenCalled();
    expect(api.sftp.startTransfer).not.toHaveBeenCalled();
  });

  it("updates the SFTP pane progress from endpoint-scoped AWS progress events", async () => {
    const store = createAppStore(createMockApi());
    await store.getState().bootstrap();
    store.getState().activateSftp();

    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          sourceKind: "host",
          connectingHostId: "aws-host-1",
          connectingEndpointId: "endpoint-aws",
          isLoading: true,
        },
      },
    }));

    store.getState().handleSftpConnectionProgressEvent({
      endpointId: "endpoint-aws",
      hostId: "aws-host-1",
      stage: "browser-login",
      message: "釉뚮씪?곗??먯꽌 default AWS 濡쒓렇?몄쓣 吏꾪뻾?섎뒗 以묒엯?덈떎.",
    });

    expect(store.getState().sftp.rightPane.connectionProgress).toEqual({
      endpointId: "endpoint-aws",
      hostId: "aws-host-1",
      stage: "browser-login",
      message: "釉뚮씪?곗??먯꽌 default AWS 濡쒓렇?몄쓣 吏꾪뻾?섎뒗 以묒엯?덈떎.",
    });
  });

  it("keeps endpoint-scoped AWS SFTP diagnostics on the pane", async () => {
    const store = createAppStore(createMockApi());
    await store.getState().bootstrap();
    store.getState().activateSftp();

    store.setState((state) => ({
      sftp: {
        ...state.sftp,
        rightPane: {
          ...state.sftp.rightPane,
          sourceKind: "host",
          connectingHostId: "aws-host-1",
          connectingEndpointId: "endpoint-aws",
          isLoading: true,
        },
      },
    }));

    store.getState().handleSftpConnectionProgressEvent({
      endpointId: "endpoint-aws",
      hostId: "aws-host-1",
      stage: "sending-public-key",
      message: "AccessDeniedException: not authorized",
      reasonCode: "eic-access-denied",
      diagnosticId: "diag-aws",
      details: {
        profileName: "default",
        region: "ap-northeast-2",
      },
    });

    expect(store.getState().sftp.rightPane.connectionDiagnostic).toEqual(
      expect.objectContaining({
        reasonCode: "eic-access-denied",
        diagnosticId: "diag-aws",
      }),
    );
  });

  it("preserves the final AWS SFTP diagnostic after connect rejects", async () => {
    const api = createMockApi();
    api.hosts.list = vi.fn().mockResolvedValue([createAwsEc2Host()]);
    api.knownHosts.probeHost = vi.fn().mockResolvedValue({
      hostId: "aws-host-1",
      hostLabel: "AWS Linux",
      host: "aws-ssm:default:ap-northeast-2:i-aws",
      port: 22,
      algorithm: "ssh-ed25519",
      publicKeyBase64: "AAAATEST",
      fingerprintSha256: "SHA256:test",
      status: "trusted",
      existing: null,
    });
    const store = createAppStore(api);
    api.sftp.connect = vi.fn().mockImplementation(async (input) => {
      store.getState().handleSftpConnectionProgressEvent({
        endpointId: input.endpointId,
        hostId: input.hostId,
        stage: "connecting-sftp",
        message: "unable to authenticate",
        reasonCode: "ssh-auth-failed",
        diagnosticId: "diag-auth",
        details: {
          password: "must-not-copy",
          profileName: "default",
        },
      });
      throw new Error("[SFTP 연결] unable to authenticate");
    });

    await store.getState().bootstrap();
    store.getState().activateSftp();
    await store.getState().connectSftpHost("right", "aws-host-1");

    expect(store.getState().sftp.rightPane.connectionProgress).toBeNull();
    expect(store.getState().sftp.rightPane.connectionDiagnostic).toMatchObject({
      reasonCode: "ssh-auth-failed",
      diagnosticId: "diag-auth",
      message: "unable to authenticate",
    });
  });
});
