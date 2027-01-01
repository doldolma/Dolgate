import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS } from "@shared";
import type {
  AppSettings,
  FileEntry,
  GroupRecord,
  HostRecord,
  TransferJob,
} from "@shared";
import type {
  PendingSftpInteractiveAuth,
  SftpPaneState,
  SftpState,
} from "../store/createAppStore";
import { resolveResponsiveCardGridLayout } from "../lib/responsive-card-grid";
import { SftpWorkspace } from "./SftpWorkspace";

const resizeObserverInstances: MockResizeObserver[] = [];

function getObservedWidth(element: Element): number {
  const width = Number((element as HTMLElement).dataset.testWidth ?? "0");
  return Number.isFinite(width) ? width : 0;
}

function createObservedRect(element: Element): DOMRectReadOnly {
  const width = getObservedWidth(element);
  return {
    width,
    height: 0,
    top: 0,
    right: width,
    bottom: 0,
    left: 0,
    x: 0,
    y: 0,
    toJSON() {
      return {};
    },
  } as DOMRectReadOnly;
}

class MockResizeObserver {
  observedElements = new Set<Element>();

  constructor(private readonly callback: ResizeObserverCallback) {
    resizeObserverInstances.push(this);
  }

  observe = (element: Element) => {
    this.observedElements.add(element);
    this.callback(
      [{ target: element, contentRect: createObservedRect(element) } as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  };

  unobserve = (element: Element) => {
    this.observedElements.delete(element);
  };

  disconnect = () => {
    this.observedElements.clear();
  };

  notify(element: Element) {
    this.callback(
      [{ target: element, contentRect: createObservedRect(element) } as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
  }
}

function setObservedWidth(element: HTMLElement, width: number) {
  element.dataset.testWidth = String(width);
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => createObservedRect(element),
  });
}

function triggerResize(element: HTMLElement) {
  resizeObserverInstances.forEach((instance) => {
    if (instance.observedElements.has(element)) {
      instance.notify(element);
    }
  });
}

const baseSettings: AppSettings = {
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
  sftpBrowserColumnWidths: { ...DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS },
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
  serverUrl: "https://ssh.doldolma.com",
  serverUrlOverride: null,
  dismissedUpdateVersion: null,
  updatedAt: "2026-03-26T00:00:00.000Z",
};

beforeEach(() => {
  resizeObserverInstances.length = 0;
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
});

afterEach(() => {
  resizeObserverInstances.length = 0;
  vi.unstubAllGlobals();
});

function createEntry(name: string, pathPrefix: string): FileEntry {
  return {
    name,
    path: `${pathPrefix}/${name}`,
    isDirectory: false,
    size: 128,
    mtime: "2026-03-26T10:00:00.000Z",
    kind: "file",
    permissions: "rw-r--r--",
  };
}

const hostGroups: GroupRecord[] = [
  {
    id: "group-1",
    name: "Production",
    path: "Production",
    parentPath: null,
    createdAt: "2026-03-26T00:00:00.000Z",
    updatedAt: "2026-03-26T00:00:00.000Z",
  },
];

const connectableHosts: HostRecord[] = [
  {
    id: "ssh-1",
    kind: "ssh",
    label: "Prod SSH",
    hostname: "prod.example.com",
    port: 22,
    username: "ubuntu",
    authType: "password",
    privateKeyPath: null,
    secretRef: null,
    groupName: "Production",
    tags: ["prod"],
    terminalThemeId: null,
    createdAt: "2026-03-26T00:00:00.000Z",
    updatedAt: "2026-03-26T00:00:00.000Z",
  },
  {
    id: "ssh-2",
    kind: "ssh",
    label: "Batch SSH",
    hostname: "batch.example.com",
    port: 22,
    username: "ubuntu",
    authType: "password",
    privateKeyPath: null,
    secretRef: null,
    groupName: "Production",
    tags: ["prod"],
    terminalThemeId: null,
    createdAt: "2026-03-26T00:00:00.000Z",
    updatedAt: "2026-03-26T00:00:00.000Z",
  },
  {
    id: "warpgate-1",
    kind: "warpgate-ssh",
    label: "Warpgate Prod",
    warpgateBaseUrl: "https://warpgate.example.com",
    warpgateSshHost: "warpgate.example.com",
    warpgateSshPort: 2222,
    warpgateTargetId: "target-1",
    warpgateTargetName: "prod-db",
    warpgateUsername: "example.user",
    groupName: "Production",
    tags: ["prod"],
    terminalThemeId: null,
    createdAt: "2026-03-26T00:00:00.000Z",
    updatedAt: "2026-03-26T00:00:00.000Z",
  },
];

function createAwsHost(
  overrides: Partial<Extract<HostRecord, { kind: "aws-ec2" }>> = {},
): Extract<HostRecord, { kind: "aws-ec2" }> {
  return {
    id: "aws-1",
    kind: "aws-ec2",
    label: "AWS Linux",
    awsProfileName: "default",
    awsRegion: "ap-northeast-2",
    awsInstanceId: "i-abc",
    awsAvailabilityZone: "ap-northeast-2a",
    awsInstanceName: "web-1",
    awsPlatform: "Linux/UNIX",
    awsPrivateIp: "10.0.0.10",
    awsState: "running",
    awsSshUsername: "ubuntu",
    awsSshPort: 22,
    awsSshMetadataStatus: "ready",
    awsSshMetadataError: null,
    groupName: "Production",
    tags: ["prod"],
    terminalThemeId: null,
    createdAt: "2026-03-26T00:00:00.000Z",
    updatedAt: "2026-03-26T00:00:00.000Z",
    ...overrides,
  };
}

function createPane(id: "left" | "right", entry: FileEntry): SftpPaneState {
  const currentPath = id === "left" ? "/left" : "/right";
  return {
    id,
    sourceKind: "local",
    endpoint: null,
    connectingHostId: null,
    connectingEndpointId: null,
    hostGroupPath: null,
    currentPath,
    lastLocalPath: currentPath,
    history: [currentPath],
    historyIndex: 0,
    entries: [entry],
    selectedPaths: [],
    selectionAnchorPath: null,
    filterQuery: "",
    selectedHostId: null,
    hostSearchQuery: "",
    isLoading: false,
    warningMessages: [],
  };
}

function createHostPickerPane(
  overrides: Partial<SftpPaneState> = {},
): SftpPaneState {
  return {
    id: "right",
    sourceKind: "host",
    endpoint: null,
    connectingHostId: null,
    connectingEndpointId: null,
    hostGroupPath: null,
    currentPath: "",
    lastLocalPath: "",
    history: [],
    historyIndex: -1,
    entries: [],
    selectedPaths: [],
    selectionAnchorPath: null,
    filterQuery: "",
    selectedHostId: null,
    hostSearchQuery: "",
    isLoading: false,
    warningMessages: [],
    ...overrides,
  };
}

function createSftpState(): SftpState {
  return {
    localHomePath: "/Users/tester",
    leftPane: createPane("left", createEntry("left-alpha.txt", "/left")),
    rightPane: createPane("right", createEntry("right-beta.txt", "/right")),
    transfers: [],
    pendingConflictDialog: null,
    terminalUploadEndpoints: {},
  };
}

function renderWorkspace(
  overrides: Partial<Parameters<typeof SftpWorkspace>[0]> = {},
) {
  const sftp = overrides.sftp ?? createSftpState();
  const transfers: SftpState["transfers"] =
    overrides.transfers ??
    ("transfers" in sftp ? (sftp as SftpState).transfers : []);
  const onUpdateSettings = vi.fn().mockResolvedValue(undefined);
  const onDisconnectPane = vi.fn().mockResolvedValue(undefined);
  const onSelectEntry = vi.fn();
  const onDeleteSelection = vi.fn().mockResolvedValue(undefined);
  const onChangeSelectionOwner = vi.fn().mockResolvedValue(undefined);
  const onNavigateBreadcrumb = vi.fn().mockResolvedValue(undefined);
  const onListLocalRoots = vi
    .fn()
    .mockResolvedValue([{ label: "/", path: "/" }]);
  const onGetPathForDroppedFile = vi
    .fn()
    .mockImplementation((file: File) => `/Users/tester/Drop/${file.name}`);
  const onPrepareExternalTransfer = vi.fn().mockResolvedValue(undefined);
  const result = render(
    <SftpWorkspace
      desktopPlatform="darwin"
      hosts={[]}
      groups={[]}
      sftp={sftp}
      transfers={transfers}
      settings={baseSettings}
      interactiveAuths={[]}
      onActivatePaneSource={vi.fn().mockResolvedValue(undefined)}
      onDisconnectPane={onDisconnectPane}
      onPaneFilterChange={vi.fn()}
      onHostSearchChange={vi.fn()}
      onNavigateHostGroup={vi.fn()}
      onSelectHost={vi.fn()}
      onConnectHost={vi.fn().mockResolvedValue(undefined)}
      onOpenEntry={vi.fn().mockResolvedValue(undefined)}
      onRefreshPane={vi.fn().mockResolvedValue(undefined)}
      onNavigateBack={vi.fn().mockResolvedValue(undefined)}
      onNavigateForward={vi.fn().mockResolvedValue(undefined)}
      onNavigateParent={vi.fn().mockResolvedValue(undefined)}
      onNavigateBreadcrumb={onNavigateBreadcrumb}
      onListLocalRoots={onListLocalRoots}
      onGetPathForDroppedFile={onGetPathForDroppedFile}
      onSelectEntry={onSelectEntry}
      onCreateDirectory={vi.fn().mockResolvedValue(undefined)}
      onRenameSelection={vi.fn().mockResolvedValue(undefined)}
      onChangeSelectionPermissions={vi.fn().mockResolvedValue(undefined)}
      onChangeSelectionOwner={onChangeSelectionOwner}
      onDeleteSelection={onDeleteSelection}
      onDownloadSelection={vi.fn().mockResolvedValue(undefined)}
      onPrepareTransfer={vi.fn().mockResolvedValue(undefined)}
      onPrepareExternalTransfer={onPrepareExternalTransfer}
      onTransferSelectionToPane={vi.fn().mockResolvedValue(undefined)}
      onCancelTransfer={vi.fn().mockResolvedValue(undefined)}
      onPauseTransfer={vi.fn().mockResolvedValue(undefined)}
      onResumeTransfer={vi.fn().mockResolvedValue(undefined)}
      onRetryTransfer={vi.fn().mockResolvedValue(undefined)}
      onDismissTransfer={vi.fn()}
      onRespondInteractiveAuth={vi.fn().mockResolvedValue(undefined)}
      onReopenInteractiveAuthUrl={vi.fn().mockResolvedValue(undefined)}
      onClearInteractiveAuth={vi.fn()}
      onUpdateSettings={onUpdateSettings}
      {...overrides}
    />,
  );

  return {
    ...result,
    onDisconnectPane,
    onListLocalRoots,
    onNavigateBreadcrumb,
    onUpdateSettings,
    onSelectEntry,
    onDeleteSelection,
    onChangeSelectionOwner,
    onGetPathForDroppedFile,
    onPrepareExternalTransfer,
  };
}

function openEntryContextMenu(entryName: string) {
  fireEvent.contextMenu(screen.getByText(entryName), {
    clientX: 120,
    clientY: 160,
  });
  return screen.getByRole("menu");
}

function queryColumnWidths(
  container: HTMLElement,
  columnKey: string,
): string[] {
  return Array.from(
    container.querySelectorAll(`col[data-column-key="${columnKey}"]`),
  ).map((element) => (element as HTMLTableColElement).style.width);
}

describe("SFTP pull to refresh", () => {
  it("retracts a short pull and keeps a fast refresh visible through completion", async () => {
    vi.useFakeTimers();
    try {
      renderWorkspace();
      const pane = screen.getByLabelText("SFTP browser left");
      const state = () => pane.querySelector("[data-refresh-state]")?.getAttribute("data-refresh-state");
      fireEvent.wheel(pane, { deltaY: -90 });
      expect(state()).toBe("pull");
      act(() => { vi.advanceTimersByTime(250); });
      expect(state()).toBe("idle");
      fireEvent.wheel(pane, { deltaY: -120 });
      fireEvent.wheel(pane, { deltaY: -120 });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(state()).toBe("spin");
      act(() => { vi.advanceTimersByTime(350); });
      expect(state()).toBe("done");
      act(() => { vi.advanceTimersByTime(700); });
      expect(state()).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not show a check when listing the folder fails", async () => {
    vi.useFakeTimers();
    try {
      const sftp = createSftpState();
      sftp.leftPane.errorMessage = "Permission denied";
      renderWorkspace({ sftp });
      const pane = screen.getByLabelText("SFTP browser left");
      fireEvent.wheel(pane, { deltaY: -100 });
      fireEvent.wheel(pane, { deltaY: -100 });
      expect(pane.querySelector('[data-refresh-state="spin"]')).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(pane.querySelector('[data-refresh-state="idle"]')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes only the pulled pane once per wheel gesture", async () => {
    const onRefreshPane = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ onRefreshPane });
    const pane = screen.getByLabelText("SFTP browser right");
    fireEvent.wheel(pane, { deltaY: -100 });
    expect(onRefreshPane).not.toHaveBeenCalled();
    fireEvent.wheel(pane, { deltaY: -100 });
    await Promise.resolve();
    fireEvent.wheel(pane, { deltaY: -120 });
    fireEvent.wheel(pane, { deltaY: -120 });
    expect(onRefreshPane).toHaveBeenCalledExactlyOnceWith("right");
  });

  it("ignores momentum but accepts another pull while the check is visible", async () => {
    vi.useFakeTimers();
    try {
      const onRefreshPane = vi.fn().mockResolvedValue(undefined);
      renderWorkspace({ onRefreshPane });
      const pane = screen.getByLabelText("SFTP browser right");
      const burst = () => {
        for (let i = 0; i < 2; i++) {
          const event = new WheelEvent("wheel", { deltaY: -110, bubbles: true });
          Object.defineProperty(event, "timeStamp", { value: performance.now() });
          fireEvent(pane, event);
        }
      };
      burst();
      for (const gap of [270, 110, 100, 90]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(gap); });
        burst();
      }
      expect(onRefreshPane).toHaveBeenCalledExactlyOnceWith("right");
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(pane.querySelector('[data-refresh-state="done"]')).toBeTruthy();
      fireEvent.wheel(pane, { deltaY: 0, deltaX: 1 });
      burst();
      expect(onRefreshPane).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      burst();
      expect(onRefreshPane).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts a second pull after a fading tail without waiting for complete silence", async () => {
    vi.useFakeTimers();
    try {
      const onRefreshPane = vi.fn().mockResolvedValue(undefined);
      renderWorkspace({ onRefreshPane });
      const pane = screen.getByLabelText("SFTP browser left");
      const scroll = (deltas: number[]) => {
        for (const delta of deltas) fireEvent.wheel(pane, { deltaY: -delta });
      };
      scroll([1, 7, 24, 60, 85, 66]);
      for (const delta of [60, 45, 35, 20, 10, 6, 1]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(20); });
        scroll([delta]);
      }
      expect(onRefreshPane).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(130); });
      scroll([10, 60, 80, 60, 30, 20, 10, 5, 1]);
      expect(onRefreshPane).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
      scroll([330]);
      expect(onRefreshPane).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores momentum reaching the top and horizontal scrolling", () => {
    const onRefreshPane = vi.fn();
    renderWorkspace({ onRefreshPane });
    const pane = screen.getByLabelText("SFTP browser left");
    pane.scrollTop = 30;
    fireEvent.wheel(pane, { deltaY: -120 });
    pane.scrollTop = 0;
    for (let i = 0; i < 3; i++) {
      fireEvent.wheel(pane, { deltaY: -120 });
      fireEvent.wheel(screen.getByLabelText("SFTP browser right"), { deltaY: -100, deltaX: 150 });
    }
    expect(onRefreshPane).not.toHaveBeenCalled();
  });

  it("refreshes an empty folder on touch release and ignores pulls while loading", () => {
    const sftp = createSftpState();
    sftp.leftPane.entries = [];
    sftp.rightPane.isLoading = true;
    const onRefreshPane = vi.fn().mockResolvedValue(undefined);
    renderWorkspace({ sftp, onRefreshPane });
    for (const side of ["left", "right"]) {
      const pane = screen.getByLabelText(`SFTP browser ${side}`);
      fireEvent.touchStart(pane, { touches: [{ clientX: 10, clientY: 10 }] });
      fireEvent.touchEnd(pane, { changedTouches: [{ clientX: 10, clientY: 110 }] });
    }
    expect(onRefreshPane).toHaveBeenCalledExactlyOnceWith("left");
  });
});

describe("SftpWorkspace column resizing", () => {
  it("applies the default shared column widths to both panes", () => {
    const { container } = renderWorkspace();

    expect(queryColumnWidths(container, "name")).toEqual(["360px", "360px"]);
    expect(queryColumnWidths(container, "dateModified")).toEqual([
      "168px",
      "168px",
    ]);
    expect(queryColumnWidths(container, "size")).toEqual(["96px", "96px"]);
    expect(queryColumnWidths(container, "kind")).toEqual(["96px", "96px"]);
  });

  it("updates the shared width live and persists once on mouseup", async () => {
    const { container, onUpdateSettings } = renderWorkspace();
    const [nameHandle] = screen.getAllByRole("separator", {
      name: "Resize Name column",
    });

    fireEvent.mouseDown(nameHandle, { clientX: 100 });
    fireEvent.mouseMove(window, { clientX: 220 });

    expect(queryColumnWidths(container, "name")).toEqual(["480px", "480px"]);
    expect(onUpdateSettings).not.toHaveBeenCalled();

    fireEvent.mouseUp(window);

    await waitFor(() =>
      expect(onUpdateSettings).toHaveBeenCalledWith({
        sftpBrowserColumnWidths: {
          ...DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS,
          name: 480,
        },
      }),
    );
  });

  it("clamps resized widths to the per-column minimums", async () => {
    const { container, onUpdateSettings } = renderWorkspace();
    const [sizeHandle] = screen.getAllByRole("separator", {
      name: "Resize Size column",
    });

    fireEvent.mouseDown(sizeHandle, { clientX: 100 });
    fireEvent.mouseMove(window, { clientX: -1000 });

    expect(queryColumnWidths(container, "size")).toEqual(["72px", "72px"]);

    fireEvent.mouseUp(window);

    await waitFor(() =>
      expect(onUpdateSettings).toHaveBeenCalledWith({
        sftpBrowserColumnWidths: {
          ...DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS,
          size: 72,
        },
      }),
    );
  });

  it("does not re-enter a render loop when equivalent column widths arrive in a new settings object", () => {
    const { container, rerender } = renderWorkspace();

    rerender(
      <SftpWorkspace
        desktopPlatform="darwin"
        hosts={[]}
        groups={[]}
        sftp={createSftpState()}
        transfers={[]}
        settings={{
          ...baseSettings,
          sftpBrowserColumnWidths: { ...DEFAULT_SFTP_BROWSER_COLUMN_WIDTHS },
        }}
        interactiveAuths={[]}
        onActivatePaneSource={vi.fn().mockResolvedValue(undefined)}
        onDisconnectPane={vi.fn().mockResolvedValue(undefined)}
        onPaneFilterChange={vi.fn()}
        onHostSearchChange={vi.fn()}
        onNavigateHostGroup={vi.fn()}
        onSelectHost={vi.fn()}
        onConnectHost={vi.fn().mockResolvedValue(undefined)}
        onOpenEntry={vi.fn().mockResolvedValue(undefined)}
        onRefreshPane={vi.fn().mockResolvedValue(undefined)}
        onNavigateBack={vi.fn().mockResolvedValue(undefined)}
        onNavigateForward={vi.fn().mockResolvedValue(undefined)}
        onNavigateParent={vi.fn().mockResolvedValue(undefined)}
        onNavigateBreadcrumb={vi.fn().mockResolvedValue(undefined)}
        onListLocalRoots={vi.fn().mockResolvedValue([{ label: "/", path: "/" }])}
        onGetPathForDroppedFile={vi.fn().mockReturnValue(null)}
        onSelectEntry={vi.fn()}
        onCreateDirectory={vi.fn().mockResolvedValue(undefined)}
        onRenameSelection={vi.fn().mockResolvedValue(undefined)}
        onChangeSelectionPermissions={vi.fn().mockResolvedValue(undefined)}
        onDeleteSelection={vi.fn().mockResolvedValue(undefined)}
        onDownloadSelection={vi.fn().mockResolvedValue(undefined)}
        onPrepareTransfer={vi.fn().mockResolvedValue(undefined)}
        onPrepareExternalTransfer={vi.fn().mockResolvedValue(undefined)}
        onTransferSelectionToPane={vi.fn().mockResolvedValue(undefined)}
        onCancelTransfer={vi.fn().mockResolvedValue(undefined)}
        onPauseTransfer={vi.fn().mockResolvedValue(undefined)}
        onResumeTransfer={vi.fn().mockResolvedValue(undefined)}
        onRetryTransfer={vi.fn().mockResolvedValue(undefined)}
        onDismissTransfer={vi.fn()}
        onRespondInteractiveAuth={vi.fn().mockResolvedValue(undefined)}
        onReopenInteractiveAuthUrl={vi.fn().mockResolvedValue(undefined)}
        onClearInteractiveAuth={vi.fn()}
        onUpdateSettings={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(queryColumnWidths(container, "name")).toEqual(["360px", "360px"]);
    expect(queryColumnWidths(container, "dateModified")).toEqual([
      "168px",
      "168px",
    ]);
    expect(queryColumnWidths(container, "size")).toEqual(["96px", "96px"]);
    expect(queryColumnWidths(container, "kind")).toEqual(["96px", "96px"]);
  });

  it("keeps row selection working after adding resize handles", () => {
    const { onSelectEntry } = renderWorkspace();

    fireEvent.click(screen.getByText("left-alpha.txt"));

    expect(onSelectEntry).toHaveBeenCalledWith("left", {
      entryPath: "/left/left-alpha.txt",
      visibleEntryPaths: ["/left/left-alpha.txt"],
      toggle: false,
      range: false,
    });
  });

  it("uploads Finder-style dropped files to the connected host pane", async () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane({
      sourceKind: "host",
      endpoint: {
        id: "endpoint-1",
        kind: "remote",
        hostId: "ssh-1",
        title: "Prod SSH",
        path: "/remote",
        connectedAt: "2026-03-26T10:00:00.000Z",
      },
      currentPath: "/remote",
      history: ["/remote"],
      historyIndex: 0,
      entries: [],
      selectedHostId: "ssh-1",
    });
    const uploadFile = new File(["payload"], "upload.txt");
    const { container, onGetPathForDroppedFile, onPrepareExternalTransfer } =
      renderWorkspace({ sftp });
    const rightPane = container.querySelector(
      '[data-pane-id="right"]',
    ) as HTMLElement;
    const dataTransfer = {
      types: ["Files"],
      files: [uploadFile],
      getData: vi.fn().mockReturnValue(""),
      dropEffect: "none",
    };

    fireEvent.dragOver(rightPane, { dataTransfer });
    fireEvent.drop(rightPane, { dataTransfer });

    await waitFor(() => {
      expect(onGetPathForDroppedFile).toHaveBeenCalledWith(uploadFile);
      expect(onPrepareExternalTransfer).toHaveBeenCalledWith("right", "/remote", [
        "/Users/tester/Drop/upload.txt",
      ]);
    });
  });

  it("enables downloads for remote folders and multiple selected entries", () => {
    const sftp = createSftpState();
    sftp.rightPane = {
      ...createPane("right", createEntry("report.txt", "/remote")),
      sourceKind: "host",
      endpoint: {
        id: "endpoint-1",
        kind: "remote",
        hostId: "ssh-1",
        title: "Prod SSH",
        path: "/remote",
        connectedAt: "2026-03-26T10:00:00.000Z",
      },
      currentPath: "/remote",
      history: ["/remote"],
      entries: [
        {
          name: "logs",
          path: "/remote/logs",
          isDirectory: true,
          size: 0,
          mtime: "2026-03-26T10:00:00.000Z",
          kind: "folder",
          permissions: "rwxr-xr-x",
        },
        {
          name: "report.txt",
          path: "/remote/report.txt",
          isDirectory: false,
          size: 128,
          mtime: "2026-03-26T10:00:00.000Z",
          kind: "file",
          permissions: "rw-r--r--",
        },
      ],
      selectedPaths: ["/remote/logs", "/remote/report.txt"],
    };

    renderWorkspace({ sftp });

    fireEvent.contextMenu(screen.getByText("logs"), {
      clientX: 120,
      clientY: 160,
    });

    expect(screen.getByRole("button", { name: "다운로드" })).not.toBeDisabled();
  });

  it("keeps download disabled for local pane selections", () => {
    const sftp = createSftpState();
    sftp.leftPane.entries = [
      {
        name: "local-folder",
        path: "/left/local-folder",
        isDirectory: true,
        size: 0,
        mtime: "2026-03-26T10:00:00.000Z",
        kind: "folder",
        permissions: "rwxr-xr-x",
      },
    ];
    sftp.leftPane.selectedPaths = ["/left/local-folder"];

    renderWorkspace({ sftp });

    fireEvent.contextMenu(screen.getByText("local-folder"), {
      clientX: 120,
      clientY: 160,
    });

    expect(screen.getByRole("button", { name: "다운로드" })).toBeDisabled();
  });

  it("replaces D/F badges with file icons and readable kind labels in both panes", () => {
    const sftp = createSftpState();
    sftp.leftPane.entries = [
      {
        name: "photos",
        path: "/left/photos",
        isDirectory: true,
        size: 0,
        mtime: "2026-03-26T10:00:00.000Z",
        kind: "folder",
        permissions: "drwxr-xr-x",
      },
      {
        name: "report.PDF",
        path: "/left/report.PDF",
        isDirectory: false,
        size: 128,
        mtime: "2026-03-26T10:00:00.000Z",
        kind: "file",
        permissions: "rw-r--r--",
      },
      {
        name: "cover.png",
        path: "/left/cover.png",
        isDirectory: false,
        size: 128,
        mtime: "2026-03-26T10:00:00.000Z",
        kind: "file",
        permissions: "rw-r--r--",
      },
      {
        name: "backup.tar.gz",
        path: "/left/backup.tar.gz",
        isDirectory: false,
        size: 128,
        mtime: "2026-03-26T10:00:00.000Z",
        kind: "file",
        permissions: "rw-r--r--",
      },
    ];
    sftp.rightPane = {
      ...createPane("right", createEntry("deploy.ts", "/remote")),
      sourceKind: "host",
      endpoint: {
        id: "endpoint-1",
        kind: "remote",
        hostId: "ssh-1",
        title: "Prod SSH",
        path: "/remote",
        connectedAt: "2026-03-26T10:00:00.000Z",
      },
      currentPath: "/remote",
      history: ["/remote"],
      entries: [
        {
          name: "deploy.ts",
          path: "/remote/deploy.ts",
          isDirectory: false,
          size: 128,
          mtime: "2026-03-26T10:00:00.000Z",
          kind: "file",
          permissions: "rw-r--r--",
        },
        {
          name: "latest",
          path: "/remote/latest",
          isDirectory: false,
          size: 0,
          mtime: "2026-03-26T10:00:00.000Z",
          kind: "symlink",
          permissions: "rwxr-xr-x",
        },
      ],
    };

    renderWorkspace({ sftp });

    expect(screen.queryByText(/^D$/)).toBeNull();
    expect(screen.queryByText(/^F$/)).toBeNull();

    const folderRow = screen.getByText("photos").closest("tr") as HTMLElement;
    expect(
      folderRow.querySelector('[data-file-icon="folder"][data-file-kind="folder"]'),
    ).toBeTruthy();
    expect(within(folderRow).getByText("Folder")).toBeTruthy();

    const pdfRow = screen.getByText("report.PDF").closest("tr") as HTMLElement;
    expect(
      pdfRow.querySelector('[data-file-icon="pdf"][data-file-kind="file"]'),
    ).toBeTruthy();
    expect(within(pdfRow).getByText("File")).toBeTruthy();

    const imageRow = screen.getByText("cover.png").closest("tr") as HTMLElement;
    expect(
      imageRow.querySelector('[data-file-icon="image"][data-file-kind="file"]'),
    ).toBeTruthy();

    const archiveRow = screen.getByText("backup.tar.gz").closest("tr") as HTMLElement;
    expect(
      archiveRow.querySelector('[data-file-icon="archive"][data-file-kind="file"]'),
    ).toBeTruthy();

    const codeRow = screen.getByText("deploy.ts").closest("tr") as HTMLElement;
    expect(
      codeRow.querySelector('[data-file-icon="code"][data-file-kind="file"]'),
    ).toBeTruthy();
    expect(within(codeRow).getByText("File")).toBeTruthy();

    const symlinkRow = screen.getByText("latest").closest("tr") as HTMLElement;
    expect(
      symlinkRow.querySelector('[data-file-icon="symlink"][data-file-kind="symlink"]'),
    ).toBeTruthy();
    expect(within(symlinkRow).getByText("Link")).toBeTruthy();
  });

  it("renders host picker results in a dedicated scroll container", () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane();

    renderWorkspace({
      hosts: connectableHosts,
      groups: hostGroups,
      sftp,
    });

    const results = screen.getByLabelText("Available hosts for right pane");

    expect(results).toBeTruthy();
    expect(within(results).queryByText("Groups")).toBeNull();
    expect(within(results).getByText("Hosts")).toBeTruthy();
    expect(results.querySelector('[data-group-grid="true"]')).toBeTruthy();
    const groupCard = results.querySelector(
      '[data-group-card="true"][data-host-card="true"]',
    ) as HTMLElement | null;
    expect(groupCard).toBeTruthy();
    expect(
      groupCard?.querySelector('[data-host-card-badge="folder"] svg'),
    ).toBeTruthy();
    expect(within(groupCard as HTMLElement).queryByText("DIR")).toBeNull();
    expect(within(groupCard as HTMLElement).getByText("Group")).toBeTruthy();
    expect(results.querySelector('[data-host-grid="true"]')).toBeTruthy();
    expect(results.contains(screen.getByLabelText("Search hosts"))).toBe(false);
  });

  it("leaves only the matching groups while searching, and says when nothing matches", () => {
    const sftp = createSftpState();
    const show = (hostSearchQuery: string) => {
      sftp.rightPane = { ...createHostPickerPane(), hostSearchQuery };
      renderWorkspace({ hosts: connectableHosts, groups: hostGroups, sftp });
      const results = screen.getByLabelText("Available hosts for right pane");
      const groups = results.querySelectorAll('[data-group-card="true"]').length;
      const empty = within(results).queryByText("검색 결과가 없습니다.") !== null;
      cleanup();
      return { groups, empty };
    };

    expect(show("").groups).toBeGreaterThan(0);
    expect(show(hostGroups[0]!.name).groups).toBe(1);
    expect(show("zzzz")).toEqual({ groups: 0, empty: true });
  });

  // 감지한 OS 는 홈 목록에만 나오고 이 화면에는 안 나왔다 — 뱃지를 각 화면이 따로 그린 탓이다.
  it("shows the detected OS mark on host picker cards", () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane();

    renderWorkspace({
      hosts: [
        {
          ...connectableHosts[0],
          detectedOs: {
            id: "ubuntu",
            like: null,
            prettyName: "Ubuntu 24.04.1 LTS",
          },
        },
        connectableHosts[1],
      ],
      groups: hostGroups,
      sftp,
    });

    const results = screen.getByLabelText("Available hosts for right pane");
    const cards = [
      ...results.querySelectorAll('[data-host-grid="true"] [data-host-card="true"]'),
    ] as HTMLElement[];
    const detected = cards.find((card) =>
      card.textContent?.includes("Prod SSH"),
    );
    const undetected = cards.find((card) =>
      card.textContent?.includes("Batch SSH"),
    );

    expect(
      detected?.querySelector('[data-host-os-mark="true"] svg'),
    ).toBeTruthy();
    expect(
      detected?.querySelector('[role="img"][aria-label="Ubuntu 24.04.1 LTS"]'),
    ).toBeTruthy();
    // 감지 못한 호스트는 예전처럼 글자 뱃지를 유지한다.
    expect(
      undetected?.querySelector('[data-host-os-mark="true"]'),
    ).toBeNull();
    // password 인증 SSH 의 글자 뱃지는 "S" 다(getHostBadgeLabel).
    expect(within(undetected as HTMLElement).getByText("S")).toBeTruthy();
  });

  it("renders the current host group as a compact breadcrumb with a clear root label", () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane({
      hostGroupPath: "Production/API",
    });
    const onNavigateHostGroup = vi.fn();

    renderWorkspace({
      hosts: [
        ...connectableHosts,
        {
          ...connectableHosts[0],
          id: "ssh-api",
          label: "API SSH",
          groupName: "Production/API",
        },
      ],
      groups: [
        ...hostGroups,
        {
          id: "group-2",
          name: "API",
          path: "Production/API",
          parentPath: "Production",
          createdAt: "2026-03-26T00:00:00.000Z",
          updatedAt: "2026-03-26T00:00:00.000Z",
        },
      ],
      sftp,
      onNavigateHostGroup,
    });

    const breadcrumb = screen.getByLabelText("Host group path for right pane");
    expect(
      within(breadcrumb).getByRole("button", { name: "All Groups" }),
    ).toBeTruthy();
    expect(
      within(breadcrumb).getByRole("button", { name: "Production" }),
    ).toBeTruthy();
    expect(within(breadcrumb).getByText("API")).toBeTruthy();

    fireEvent.click(
      within(breadcrumb).getByRole("button", { name: "All Groups" }),
    );
    fireEvent.click(
      within(breadcrumb).getByRole("button", { name: "Production" }),
    );

    expect(onNavigateHostGroup).toHaveBeenNthCalledWith(1, "right", null);
    expect(onNavigateHostGroup).toHaveBeenNthCalledWith(
      2,
      "right",
      "Production",
    );
  });

  it("renders Windows local breadcrumbs without a fake slash root", async () => {
    const sftp = createSftpState();
    sftp.leftPane = createPane("left", createEntry("report.txt", "D:\\work\\repo"));
    sftp.leftPane.currentPath = "D:\\work\\repo";
    sftp.leftPane.lastLocalPath = "D:\\work\\repo";
    sftp.leftPane.history = ["D:\\work\\repo"];
    sftp.leftPane.entries = [
      {
        name: "report.txt",
        path: "D:\\work\\repo\\report.txt",
        isDirectory: false,
        size: 128,
        mtime: "2026-03-26T10:00:00.000Z",
        kind: "file",
        permissions: "rw-r--r--",
      },
    ];
    const onNavigateBreadcrumb = vi.fn().mockResolvedValue(undefined);

    renderWorkspace({
      desktopPlatform: "win32",
      sftp,
      onNavigateBreadcrumb,
    });

    const breadcrumb = screen.getByLabelText("Local path for left pane");
    expect(within(breadcrumb).queryByRole("button", { name: "/" })).toBeNull();
    expect(within(breadcrumb).getByRole("button", { name: "D:" })).toBeTruthy();
    expect(within(breadcrumb).getByRole("button", { name: "work" })).toBeTruthy();
    expect(within(breadcrumb).getByText("repo")).toBeTruthy();

    fireEvent.click(within(breadcrumb).getByRole("button", { name: "work" }));

    await waitFor(() =>
      expect(onNavigateBreadcrumb).toHaveBeenCalledWith("left", "D:\\work"),
    );
  });

  it("opens a Windows drive picker from the drive breadcrumb and navigates to the selected root", async () => {
    const sftp = createSftpState();
    sftp.leftPane = createPane("left", createEntry("report.txt", "D:\\work\\repo"));
    sftp.leftPane.currentPath = "D:\\work\\repo";
    sftp.leftPane.lastLocalPath = "D:\\work\\repo";
    sftp.leftPane.history = ["D:\\work\\repo"];
    sftp.leftPane.entries = [
      {
        name: "report.txt",
        path: "D:\\work\\repo\\report.txt",
        isDirectory: false,
        size: 128,
        mtime: "2026-03-26T10:00:00.000Z",
        kind: "file",
        permissions: "rw-r--r--",
      },
    ];
    const onListLocalRoots = vi.fn().mockResolvedValue([
      { label: "C:", path: "C:\\" },
      { label: "D:", path: "D:\\" },
    ]);
    const onNavigateBreadcrumb = vi.fn().mockResolvedValue(undefined);

    renderWorkspace({
      desktopPlatform: "win32",
      sftp,
      onListLocalRoots,
      onNavigateBreadcrumb,
    });

    const breadcrumb = screen.getByLabelText("Local path for left pane");
    fireEvent.click(within(breadcrumb).getByRole("button", { name: "D:" }));

    // 메뉴 컨테이너는 먼저 뜨고 항목은 onListLocalRoots 가 resolve 된 뒤에 채워진다 —
    // 호출만 기다리면 빈 메뉴에서 항목을 찾게 된다.
    const driveMenu = await screen.findByLabelText(
      "Local drive selector for left pane",
    );
    expect(
      await within(driveMenu).findByRole("menuitem", { name: "C:" }),
    ).toBeTruthy();
    expect(within(driveMenu).getByRole("menuitem", { name: "D:" })).toBeTruthy();
    expect(onListLocalRoots).toHaveBeenCalledTimes(1);

    fireEvent.click(within(driveMenu).getByRole("menuitem", { name: "C:" }));

    await waitFor(() =>
      expect(onNavigateBreadcrumb).toHaveBeenCalledWith("left", "C:\\"),
    );
  });

  it("allows reselecting the current Windows drive to jump back to the drive root", async () => {
    const sftp = createSftpState();
    sftp.leftPane = createPane("left", createEntry("report.txt", "D:\\work\\repo"));
    sftp.leftPane.currentPath = "D:\\work\\repo";
    sftp.leftPane.lastLocalPath = "D:\\work\\repo";
    sftp.leftPane.history = ["D:\\work\\repo"];
    sftp.leftPane.entries = [
      {
        name: "report.txt",
        path: "D:\\work\\repo\\report.txt",
        isDirectory: false,
        size: 128,
        mtime: "2026-03-26T10:00:00.000Z",
        kind: "file",
        permissions: "rw-r--r--",
      },
    ];
    const onListLocalRoots = vi.fn().mockResolvedValue([
      { label: "C:", path: "C:\\" },
      { label: "D:", path: "D:\\" },
    ]);
    const onNavigateBreadcrumb = vi.fn().mockResolvedValue(undefined);

    renderWorkspace({
      desktopPlatform: "win32",
      sftp,
      onListLocalRoots,
      onNavigateBreadcrumb,
    });

    const breadcrumb = screen.getByLabelText("Local path for left pane");
    fireEvent.click(within(breadcrumb).getByRole("button", { name: "D:" }));

    const driveMenu = await screen.findByLabelText(
      "Local drive selector for left pane",
    );
    // 컨테이너만 기다리면 항목이 아직 없다 — 항목 자체를 기다려야 한다.
    fireEvent.click(
      await within(driveMenu).findByRole("menuitem", { name: "D:" }),
    );

    await waitFor(() =>
      expect(onNavigateBreadcrumb).toHaveBeenCalledWith("left", "D:\\"),
    );
  });

  it("keeps rename, permissions, and delete actions out of the top toolbar", () => {
    renderWorkspace();

    expect(screen.queryByRole("button", { name: "이름 변경" })).toBeNull();
    expect(screen.queryByRole("button", { name: "권한" })).toBeNull();
    expect(screen.queryByLabelText("Delete selected items")).toBeNull();
    expect(screen.getAllByRole("button", { name: "새 폴더" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "새로고침" })).toHaveLength(2);
  });

  it("shows Warpgate hosts in the SFTP host picker", () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane();

    renderWorkspace({
      hosts: connectableHosts,
      groups: hostGroups,
      sftp,
    });

    expect(screen.getByText("Warpgate Prod")).toBeTruthy();
    expect(screen.getByText(/example\.user/)).toBeTruthy();
  });

  it("shows AWS Linux hosts in the SFTP host picker and allows connecting them", async () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane();
    const onConnectHost = vi.fn().mockResolvedValue(undefined);

    renderWorkspace({
      hosts: [...connectableHosts, createAwsHost()],
      groups: hostGroups,
      sftp,
      onConnectHost,
    });

    const awsCard = screen.getByText("AWS Linux").closest('[data-host-card="true"]');
    expect(awsCard).toBeTruthy();

    fireEvent.doubleClick(awsCard as HTMLElement);

    await waitFor(() =>
      expect(onConnectHost).toHaveBeenCalledWith("right", "aws-1"),
    );
  });

  it("applies the shared responsive card grid sizing in the host picker", async () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane();

    renderWorkspace({
      hosts: connectableHosts,
      groups: hostGroups,
      sftp,
    });

    const results = screen.getByLabelText("Available hosts for right pane");
    const groupGrid = results.querySelector('[data-group-grid="true"]') as HTMLElement;
    const hostGrid = results.querySelector('[data-host-grid="true"]') as HTMLElement;

    setObservedWidth(groupGrid, 1200);
    triggerResize(groupGrid);
    setObservedWidth(hostGrid, 1200);
    triggerResize(hostGrid);

    const expectedGroupLayout = resolveResponsiveCardGridLayout({
      containerWidth: 1200,
      itemCount: 1,
      minWidth: 220,
      maxWidth: 460,
      gap: 12,
    });
    const expectedHostLayout = resolveResponsiveCardGridLayout({
      containerWidth: 1200,
      itemCount: 3,
      minWidth: 220,
      maxWidth: 460,
      gap: 12,
    });

    await waitFor(() => {
      expect(groupGrid.style.gridTemplateColumns).toBe(
        expectedGroupLayout.gridTemplateColumns,
      );
      expect(groupGrid.style.justifyContent).toBe("start");
      expect(hostGrid.style.gridTemplateColumns).toBe(
        expectedHostLayout.gridTemplateColumns,
      );
    });

    expect(screen.getByText("Prod SSH")).toBeTruthy();
    expect(screen.getByText("Warpgate Prod")).toBeTruthy();
  });

  it("navigates SFTP host groups only on double click, matching Home", () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane();
    const onNavigateHostGroup = vi.fn();

    const { container } = renderWorkspace({
      hosts: connectableHosts,
      groups: hostGroups,
      sftp,
      onNavigateHostGroup,
    });

    const groupCard = container.querySelector('[data-group-grid="true"] [data-group-card="true"]');
    expect(groupCard).toBeTruthy();

    fireEvent.click(groupCard as HTMLElement);
    expect(onNavigateHostGroup).not.toHaveBeenCalled();

    fireEvent.doubleClick(groupCard as HTMLElement);
    expect(onNavigateHostGroup).toHaveBeenCalledWith("right", "Production");
  });

  // 예전에는 비활성 카드로 남겨 사유를 힌트로 보여줬다. 고칠 수 있는 상태가 아니라(EIC 가
  // Linux 전용이어서 SSH-over-SSM 자체가 성립하지 않는다) 목록에서 아예 뺀다 — 홈 카드·명령
  // 팔레트가 이미 그렇게 하고 있어, 목록 규칙이 화면마다 달랐던 것을 맞춘 것이다.
  it("leaves unsupported AWS Windows hosts out of the picker", () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane();

    renderWorkspace({
      hosts: [
        ...connectableHosts,
        createAwsHost({
          id: "aws-win",
          label: "AWS Windows",
          awsPlatform: "Windows",
        }),
      ],
      groups: hostGroups,
      sftp,
    });

    expect(screen.queryByText("AWS Windows")).toBeNull();
    // 붙을 수 있는 호스트는 그대로 남는다 — 필터가 목록을 통째로 비우지 않는지 확인한다.
    expect(screen.getByText("Prod SSH")).toBeTruthy();
  });

  it("offers a settings shortcut when an AWS host is missing SSH username", async () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane();
    const onOpenHostSettings = vi.fn();

    renderWorkspace({
      hosts: [
        ...connectableHosts,
        createAwsHost({
          id: "aws-missing-user",
          label: "AWS Missing User",
          awsSshUsername: null,
        }),
      ],
      groups: hostGroups,
      sftp,
      onOpenHostSettings,
    });

    fireEvent.click(screen.getByRole("button", { name: "설정 열기" }));

    expect(onOpenHostSettings).toHaveBeenCalledWith("aws-missing-user");
  });

  it("shows a disconnect button for connected host panes and returns control through the callback", async () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane({
      sourceKind: "host",
      endpoint: {
        id: "endpoint-1",
        kind: "remote",
        hostId: "ssh-1",
        title: "synology",
        path: "/home/ubuntu",
        connectedAt: "2026-03-26T10:00:00.000Z",
      },
      currentPath: "/home/ubuntu",
      history: ["/home/ubuntu"],
      historyIndex: 0,
      entries: [createEntry("notes.txt", "/home/ubuntu")],
      selectedHostId: "ssh-1",
    });

    const { onDisconnectPane } = renderWorkspace({ sftp });

    expect(screen.getByText("synology")).toBeTruthy();
    const disconnectButton = screen.getByLabelText("연결 종료");

    expect(disconnectButton.querySelector("svg")).toBeTruthy();
    fireEvent.click(disconnectButton);

    await waitFor(() => expect(onDisconnectPane).toHaveBeenCalledWith("right"));
  });

  it("shows a connecting overlay and disables host picker controls while connecting", () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane({
      connectingHostId: "ssh-1",
      connectingEndpointId: "endpoint-1",
      selectedHostId: "ssh-1",
      isLoading: true,
    });

    const { container } = renderWorkspace({
      hosts: connectableHosts,
      groups: hostGroups,
      sftp,
    });

    // 진행 화면의 접근성 이름은 이제 제목(=어느 호스트에 붙는 중인지)이다. 고정 문구였을 때는
    // 화면 낭독이 "SFTP host connection in progress" 만 읽어서 어느 연결인지 알 수 없었다.
    expect(
      screen.getByRole("status", { name: "Prod SSH 연결 중..." }),
    ).toBeTruthy();
    expect(
      screen.getByLabelText("Available hosts for right pane"),
    ).toBeTruthy();
    expect(screen.getByLabelText("Search hosts")).toBeDisabled();
    expect(screen.getByLabelText("Connecting selected host")).toBeTruthy();
    expect(screen.getByText("Prod SSH 연결 중...")).toBeTruthy();
    expect(container.querySelector('[data-host-card-state="busy"]')).toBeTruthy();
  });

  it("renders AWS SFTP progress details inside the connecting overlay", () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane({
      connectingHostId: "aws-1",
      connectingEndpointId: "endpoint-aws",
      selectedHostId: "aws-1",
      isLoading: true,
      connectionProgress: {
        endpointId: "endpoint-aws",
        hostId: "aws-1",
        stage: "sending-public-key",
        message: "EC2 Instance Connect로 공개 키를 전송하는 중입니다.",
      },
    });

    renderWorkspace({
      hosts: [...connectableHosts, createAwsHost()],
      groups: hostGroups,
      sftp,
    });

    expect(screen.getByText("공개 키 전송")).toBeTruthy();
    expect(
      screen.getByText("EC2 Instance Connect로 공개 키를 전송하는 중입니다."),
    ).toBeTruthy();
  });

  it("renders an AWS SFTP diagnostic card and copies sanitized diagnostics", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const onConnectHost = vi.fn().mockResolvedValue(undefined);
    const onOpenHostSettings = vi.fn();
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane({
      selectedHostId: "aws-1",
      connectionDiagnostic: {
        endpointId: "endpoint-aws",
        hostId: "aws-1",
        stage: "sending-public-key",
        message: "AccessDeniedException: not authorized",
        reasonCode: "eic-access-denied",
        diagnosticId: "diag-aws",
        details: {
          profileName: "default",
          password: "must-not-copy",
        },
      },
    });

    renderWorkspace({
      hosts: [...connectableHosts, createAwsHost()],
      groups: hostGroups,
      sftp,
      onConnectHost,
      onOpenHostSettings,
    });

    expect(screen.getByText("Instance Connect 권한이 부족합니다.")).toBeTruthy();
    expect(
      screen.getByText(
        "IAM 권한에 ec2-instance-connect:SendSSHPublicKey가 허용되어 있는지 확인하세요.",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "진단 정보 복사" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const payload = writeText.mock.calls[0]?.[0] as string;
    expect(payload).toContain('"reasonCode": "eic-access-denied"');
    expect(payload).toContain('"profileName": "default"');
    expect(payload).not.toContain("must-not-copy");

    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(onConnectHost).toHaveBeenCalledWith("right", "aws-1");
    expect(onOpenHostSettings).not.toHaveBeenCalled();
  });

  it("renders browser warnings, errors, and loading state without legacy table wrappers", () => {
    const sftp = createSftpState();
    sftp.leftPane.warningMessages = ["권한이 제한된 항목은 숨겨집니다."];
    sftp.leftPane.errorMessage = "read failed";
    sftp.leftPane.isLoading = true;

    const { container } = renderWorkspace({ sftp });

    expect(
      screen.getByText("권한이 제한된 항목은 숨겨집니다."),
    ).toBeTruthy();
    expect(screen.getByText("read failed")).toBeTruthy();
    expect(screen.getByText("목록을 새로 읽는 중...")).toBeTruthy();
    expect(container.querySelector(".sftp-table-shell")).toBeNull();
    expect(container.querySelector(".terminal-warning-banner")).toBeNull();
  });

  it("renders endpoint-scoped Warpgate approval UI for SFTP panes", async () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane({
      connectingHostId: "warpgate-1",
      connectingEndpointId: "endpoint-warp",
      selectedHostId: "warpgate-1",
      isLoading: true,
    });
    const onReopenInteractiveAuthUrl = vi.fn().mockResolvedValue(undefined);
    const onClearInteractiveAuth = vi.fn();

    renderWorkspace({
      hosts: connectableHosts,
      groups: hostGroups,
      sftp,
      interactiveAuths: [{
        source: "sftp",
        paneId: "right",
        endpointId: "endpoint-warp",
        hostId: "warpgate-1",
        challengeId: "challenge-1",
        name: "warpgate",
        instruction:
          "Open https://warpgate.example.com/authorize and approve this request.",
        prompts: [],
        provider: "warpgate",
        approvalUrl: "https://warpgate.example.com/authorize",
        authCode: "ABCD-1234",
        autoSubmitted: true,
      }] satisfies PendingSftpInteractiveAuth[],
      onReopenInteractiveAuthUrl,
      onClearInteractiveAuth,
    });

    expect(
      screen.getByLabelText("SFTP interactive authentication required"),
    ).toBeTruthy();
    expect(screen.getByText("Warpgate 승인을 기다리는 중입니다.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "브라우저 다시 열기" }));
    await waitFor(() =>
      expect(onReopenInteractiveAuthUrl).toHaveBeenCalledTimes(1),
    );

    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    expect(onClearInteractiveAuth).toHaveBeenCalledTimes(1);
  });

  it("shows host picker errors when connection setup fails before browsing", () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane({
      errorMessage: "Timed out waiting for SSH core response: probeHostKey",
    });

    renderWorkspace({
      hosts: connectableHosts,
      groups: hostGroups,
      sftp,
    });

    expect(
      screen.getByText("Timed out waiting for SSH core response: probeHostKey"),
    ).toBeTruthy();
  });

  it("renders transfer cards and routes transfer actions without legacy transfer classes", async () => {
    const sftp = createSftpState();
    sftp.transfers = [
      {
        id: "transfer-running",
        sourceLabel: "left-alpha.txt",
        targetLabel: "/remote/left-alpha.txt",
        itemCount: 1,
        bytesCompleted: 64,
        bytesTotal: 128,
        speedBytesPerSecond: 1024,
        etaSeconds: 1,
        status: "running",
        startedAt: "2026-03-26T10:00:00.000Z",
        updatedAt: "2026-03-26T10:00:01.000Z",
      },
      {
        id: "transfer-failed",
        sourceLabel: "/remote/right-beta.txt",
        targetLabel: "/right/right-beta.txt",
        itemCount: 1,
        bytesCompleted: 10,
        bytesTotal: 128,
        speedBytesPerSecond: null,
        etaSeconds: null,
        status: "failed",
        startedAt: "2026-03-26T10:00:00.000Z",
        updatedAt: "2026-03-26T10:00:01.000Z",
      },
      {
        id: "transfer-complete",
        sourceLabel: "/remote/archive.log",
        targetLabel: "/right/archive.log",
        itemCount: 1,
        bytesCompleted: 128,
        bytesTotal: 128,
        speedBytesPerSecond: null,
        etaSeconds: null,
        status: "completed",
        startedAt: "2026-03-26T10:00:00.000Z",
        updatedAt: "2026-03-26T10:00:01.000Z",
      },
    ];
    const onCancelTransfer = vi.fn().mockResolvedValue(undefined);
    const onRetryTransfer = vi.fn().mockResolvedValue(undefined);
    const onDismissTransfer = vi.fn();

    const { container } = renderWorkspace({
      sftp,
      onCancelTransfer,
      onRetryTransfer,
      onDismissTransfer,
    });

    fireEvent.click(screen.getByRole("button", { name: "취소" }));
    fireEvent.click(screen.getByRole("button", { name: "재시도" }));
    const dismissButtons = screen.getAllByRole("button", { name: "닫기" });
    dismissButtons.forEach((button) => fireEvent.click(button));

    await waitFor(() =>
      expect(onCancelTransfer).toHaveBeenCalledWith("transfer-running"),
    );
    await waitFor(() =>
      expect(onRetryTransfer).toHaveBeenCalledWith("transfer-failed"),
    );
    expect(onDismissTransfer).toHaveBeenCalledWith("transfer-failed");
    expect(onDismissTransfer).toHaveBeenCalledWith("transfer-complete");
    expect(container.querySelector(".transfer-card")).toBeNull();
  });

  it("keeps retry and close side by side and shows the whole reason of a failed transfer", () => {
    const reason =
      "remove C:\\Users\\someone\\Downloads\\a rather long folder name\\doc.bin: The process cannot access the file because it is being used by another process.";
    const sftp = createSftpState();
    sftp.transfers = [
      {
        id: "transfer-failed",
        sourceLabel: "/remote/doc.bin",
        targetLabel: "Local",
        itemCount: 1,
        bytesCompleted: 0,
        bytesTotal: 128,
        speedBytesPerSecond: null,
        etaSeconds: null,
        status: "failed",
        startedAt: "2026-03-26T10:00:00.000Z",
        updatedAt: "2026-03-26T10:00:01.000Z",
        errorMessage: "1개 항목 전송에 실패했습니다.",
        failedItems: [
          {
            item: { name: "doc.bin", path: "/remote/doc.bin", isDirectory: false, size: 128 },
            errorMessage: reason,
          },
        ],
      },
    ];
    renderWorkspace({ sftp });

    // 같은 격자 칸에 따로 놓으면 "닫기"가 재시도 단추를 덮는다 — 한 줄로 묶여 있어야 한다.
    const retry = screen.getByRole("button", { name: "실패 항목 재시도" });
    const row = retry.parentElement as HTMLElement;
    expect(within(row).getByRole("button", { name: "닫기" })).toBeTruthy();
    expect(row).toHaveClass("inline-flex");

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const line = screen.getByText(`doc.bin: ${reason}`);
    expect(line).not.toHaveClass("whitespace-nowrap");
    expect(line).not.toHaveClass("text-ellipsis");
  });

  it("shows cancelling transfers as disabled until the cancelled event arrives", () => {
    const sftp = createSftpState();
    sftp.transfers = [
      {
        id: "transfer-cancelling",
        sourceLabel: "large.bin",
        targetLabel: "/remote/large.bin",
        itemCount: 1,
        bytesCompleted: 512,
        bytesTotal: 1024,
        speedBytesPerSecond: 2048,
        etaSeconds: 1,
        status: "cancelling",
        startedAt: "2026-03-26T10:00:00.000Z",
        updatedAt: "2026-03-26T10:00:01.000Z",
      },
    ];
    const onCancelTransfer = vi.fn().mockResolvedValue(undefined);
    const onDismissTransfer = vi.fn();

    renderWorkspace({
      sftp,
      onCancelTransfer,
      onDismissTransfer,
    });

    expect(screen.getAllByText("취소 중")).toHaveLength(2);
    expect(screen.getByText("취소 요청을 처리하는 중입니다.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "취소 중" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "닫기" })).toBeNull();
    expect(onCancelTransfer).not.toHaveBeenCalled();
    expect(onDismissTransfer).not.toHaveBeenCalled();
  });

  // 실패해도 창에 아무 말이 없어 단추가 먹통으로 보였다.
  describe("new folder and rename", () => {
    function openRename(props: Partial<Parameters<typeof SftpWorkspace>[0]>) {
      const sftp = createSftpState();
      sftp.leftPane.entries = [
        { ...sftp.leftPane.entries[0]!, name: "a.txt", path: "/left/a.txt" },
        { ...sftp.leftPane.entries[0]!, name: "한글.txt".normalize("NFD"), path: "/left/한글.txt" },
      ];
      sftp.leftPane.selectedPaths = ["/left/a.txt"];
      sftp.rightPane = createHostPickerPane();
      renderWorkspace({ sftp, ...props });
      fireEvent.click(
        within(openEntryContextMenu("a.txt")).getByRole("button", { name: "이름 변경" }),
      );
      return (value: string) => {
        fireEvent.change(screen.getByPlaceholderText("새 이름"), { target: { value } });
        fireEvent.click(screen.getByRole("button", { name: "변경" }));
      };
    }

    it("refuses a name that is taken, even when it is spelled with separate letters", () => {
      const onRenameSelection = vi.fn();
      const rename = openRename({ onRenameSelection });

      rename("한글.txt");

      expect(screen.getByRole("alert")).toHaveTextContent("같은 이름의 항목이 이미 있습니다.");
      expect(onRenameSelection).not.toHaveBeenCalled();
    });

    // 이름이 아니라 경로로 쓰여, 파일이 말없이 docs 폴더로 옮겨졌다.
    it("refuses a name with a slash", () => {
      const onRenameSelection = vi.fn();
      const rename = openRename({ onRenameSelection });

      rename("docs/a.txt");

      expect(screen.getByRole("alert")).toHaveTextContent("이름에 /를 쓸 수 없습니다.");
      expect(onRenameSelection).not.toHaveBeenCalled();
    });

    it("closes without doing anything when the name was not changed", () => {
      const onRenameSelection = vi.fn();
      const rename = openRename({ onRenameSelection });

      rename("a.txt");

      expect(screen.queryByPlaceholderText("새 이름")).toBeNull();
      expect(onRenameSelection).not.toHaveBeenCalled();
    });

    it("keeps the window open with the reason when the server refuses", async () => {
      const onRenameSelection = vi.fn().mockRejectedValue(new Error("permission denied"));
      const rename = openRename({ onRenameSelection });

      rename("b.txt");

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "이름을 바꾸지 못했습니다. permission denied",
      );
      expect(screen.getByPlaceholderText("새 이름")).toHaveValue("b.txt");
      expect(screen.getByRole("button", { name: "변경" })).toBeEnabled();
    });
  });

  it("shows the permissions dialog preview and applies the updated mode", async () => {
    const sftp = createSftpState();
    sftp.leftPane.selectedPaths = ["/left/left-alpha.txt"];
    sftp.rightPane = createHostPickerPane();
    const onChangeSelectionPermissions = vi.fn().mockResolvedValue(undefined);

    renderWorkspace({
      sftp,
      onChangeSelectionPermissions,
    });

    const contextMenu = openEntryContextMenu("left-alpha.txt");
    fireEvent.click(
      within(contextMenu).getByRole("button", { name: "권한 수정" }),
    );

    expect(screen.getByText(/0644/)).toBeTruthy();

    const checkboxes = screen.getAllByRole("checkbox");
    fireEvent.click(checkboxes[2] as HTMLElement);

    expect(screen.getByText(/0744/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "적용" }));

    await waitFor(() =>
      expect(onChangeSelectionPermissions).toHaveBeenCalledWith("left", 0o744),
    );
  });

  it("enables permission changes for multiple selected entries", () => {
    const sftp = createSftpState();
    sftp.leftPane.entries = [
      createEntry("left-alpha.txt", "/left"),
      createEntry("left-beta.txt", "/left"),
    ];
    sftp.leftPane.selectedPaths = [
      "/left/left-alpha.txt",
      "/left/left-beta.txt",
    ];
    sftp.rightPane = createHostPickerPane();

    renderWorkspace({ sftp });

    const contextMenu = openEntryContextMenu("left-alpha.txt");
    fireEvent.click(
      within(contextMenu).getByRole("button", { name: "권한 수정" }),
    );

    expect(screen.getByText("선택한 2개 항목 권한 수정")).toBeTruthy();
  });

  it("enables owner changes for multiple remote entries only when sudo is available", () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane({
      sourceKind: "host",
      endpoint: {
        id: "endpoint-1",
        kind: "remote",
        hostId: "ssh-1",
        title: "Prod SSH",
        path: "/remote",
        connectedAt: "2026-03-26T10:00:00.000Z",
        sudoStatus: "passwordless",
      },
      currentPath: "/remote",
      history: ["/remote"],
      historyIndex: 0,
      entries: [
        {
          name: "app.txt",
          path: "/remote/app.txt",
          isDirectory: false,
          size: 128,
          mtime: "2026-03-26T10:00:00.000Z",
          kind: "file",
          permissions: "rw-r--r--",
          owner: "ubuntu",
          group: "ubuntu",
        },
        {
          name: "logs",
          path: "/remote/logs",
          isDirectory: true,
          size: 0,
          mtime: "2026-03-26T10:00:00.000Z",
          kind: "folder",
          permissions: "rwxr-xr-x",
          owner: "ubuntu",
          group: "ubuntu",
        },
      ],
      selectedPaths: ["/remote/app.txt", "/remote/logs"],
    });

    renderWorkspace({ sftp });

    const contextMenu = openEntryContextMenu("app.txt");

    expect(
      within(contextMenu).getByRole("button", { name: "소유권 변경" }),
    ).not.toBeDisabled();
  });

  it("keeps owner changes disabled for multiple remote entries without sudo", () => {
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane({
      sourceKind: "host",
      endpoint: {
        id: "endpoint-1",
        kind: "remote",
        hostId: "ssh-1",
        title: "Prod SSH",
        path: "/remote",
        connectedAt: "2026-03-26T10:00:00.000Z",
        sudoStatus: "unavailable",
      },
      currentPath: "/remote",
      history: ["/remote"],
      historyIndex: 0,
      entries: [
        createEntry("app.txt", "/remote"),
        createEntry("logs", "/remote"),
      ],
      selectedPaths: ["/remote/app.txt", "/remote/logs"],
    });

    renderWorkspace({ sftp });

    const contextMenu = openEntryContextMenu("app.txt");

    expect(
      within(contextMenu).getByRole("button", { name: "소유권 변경" }),
    ).toBeDisabled();
  });

  it("opens a styled delete dialog and waits for confirmation before deleting", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const sftp = createSftpState();
    sftp.leftPane.selectedPaths = ["/left/left-alpha.txt"];
    sftp.rightPane = createHostPickerPane();
    const onDeleteSelection = vi.fn().mockResolvedValue(undefined);

    renderWorkspace({
      sftp,
      onDeleteSelection,
    });

    const contextMenu = openEntryContextMenu("left-alpha.txt");
    fireEvent.click(within(contextMenu).getByRole("button", { name: "삭제" }));

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByLabelText("SFTP delete confirmation")).toBeTruthy();
    expect(screen.getByText('"left-alpha.txt"을 삭제할까요?')).toBeTruthy();
    expect(onDeleteSelection).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "삭제" }));

    await waitFor(() => expect(onDeleteSelection).toHaveBeenCalledWith("left"));
    confirmSpy.mockRestore();
  });

  it("treats delete dialog backdrop clicks as cancel", () => {
    const sftp = createSftpState();
    sftp.leftPane.selectedPaths = ["/left/left-alpha.txt"];
    sftp.rightPane = createHostPickerPane();
    const onDeleteSelection = vi.fn().mockResolvedValue(undefined);

    const { container } = renderWorkspace({
      sftp,
      onDeleteSelection,
    });

    const contextMenu = openEntryContextMenu("left-alpha.txt");
    fireEvent.click(within(contextMenu).getByRole("button", { name: "삭제" }));
    const backdrop = container.querySelector(".modal-backdrop") as HTMLElement;
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);

    expect(onDeleteSelection).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("SFTP delete confirmation")).toBeNull();
  });

  it("shows folder warnings and keeps the delete dialog open on failure", async () => {
    const onDeleteSelection = vi
      .fn()
      .mockRejectedValue(new Error("Delete failed"));
    const sftp = createSftpState();
    sftp.rightPane = createHostPickerPane();
    sftp.leftPane.entries = [
      {
        name: "logs",
        path: "/left/logs",
        isDirectory: true,
        size: 0,
        mtime: "2026-03-26T10:00:00.000Z",
        kind: "folder",
        permissions: "drwxr-xr-x",
      },
    ];
    sftp.leftPane.selectedPaths = ["/left/logs"];

    renderWorkspace({
      sftp,
      onDeleteSelection,
    });

    const contextMenu = openEntryContextMenu("logs");
    fireEvent.click(within(contextMenu).getByRole("button", { name: "삭제" }));

    expect(
      screen.getByText("폴더를 삭제하면 하위 항목도 함께 삭제됩니다."),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "삭제" }));

    await screen.findByText("Delete failed");
    expect(screen.getByLabelText("SFTP delete confirmation")).toBeTruthy();
  });
});

// 끌어 놓는 대상은 Finder·탐색기처럼: 폴더 줄 위면 그 폴더, 그 밖이면 열린 폴더. 끄는 동안 강조가 그 대상과
// 맞아야 한다 — 예전에는 폴더 줄 위에서도 창 테두리를 켜서, 열린 폴더에 놓는 줄 알았는데 그 폴더 안으로 들어갔다.
describe("SftpWorkspace drop targets", () => {
  function setup() {
    const sftp = createSftpState();
    sftp.leftPane = {
      ...sftp.leftPane,
      entries: [
        { ...createEntry("abc", "/left"), isDirectory: true, kind: "folder" } as FileEntry,
        createEntry("note.txt", "/left"),
      ],
    };
    sftp.rightPane = createHostPickerPane({
      sourceKind: "host",
      endpoint: {
        id: "endpoint-1",
        kind: "remote",
        hostId: "ssh-1",
        title: "nas",
        path: "/remote",
        connectedAt: "2026-03-26T10:00:00.000Z",
      },
      currentPath: "/remote",
      history: ["/remote"],
      historyIndex: 0,
      entries: [createEntry("doc.pdf", "/remote")],
      selectedHostId: "ssh-1",
    });
    const onPrepareTransfer = vi.fn().mockResolvedValue(undefined);
    const view = renderWorkspace({ sftp, onPrepareTransfer });
    const leftPane = view.container.querySelector('[data-pane-id="left"]') as HTMLElement;
    const rightPane = view.container.querySelector('[data-pane-id="right"]') as HTMLElement;
    const rowOf = (pane: HTMLElement, name: string) => within(pane).getByText(name).closest("tr") as HTMLElement;
    return { ...view, onPrepareTransfer, leftPane, rightPane, rowOf };
  }

  // 이 창들에서 시작한 끌기. dragStart 가 실어 보내는 값을 그대로 담는다.
  function startDrag(row: HTMLElement) {
    const data = new Map<string, string>();
    const dataTransfer = {
      types: [] as string[],
      files: [] as File[],
      setData: (type: string, value: string) => {
        data.set(type, value);
        dataTransfer.types = [...data.keys()];
      },
      getData: (type: string) => data.get(type) ?? "",
      dropEffect: "none",
      effectAllowed: "all",
    };
    fireEvent.dragStart(row, { dataTransfer });
    return dataTransfer;
  }

  const paneHighlighted = (pane: HTMLElement) => pane.className.includes("shadow-[inset");

  it("highlights only the folder row under the cursor and drops into that folder", () => {
    const { leftPane, rightPane, rowOf, onPrepareTransfer } = setup();
    const source = rowOf(rightPane, "doc.pdf");
    const dataTransfer = startDrag(source);
    const folderRow = rowOf(leftPane, "abc");

    fireEvent.dragOver(folderRow, { dataTransfer });
    expect(folderRow).toHaveAttribute("data-drop-target");
    expect(paneHighlighted(leftPane)).toBe(false);

    fireEvent.drop(folderRow, { dataTransfer });
    fireEvent.dragEnd(source);
    expect(onPrepareTransfer).toHaveBeenCalledWith("right", "left", "/left/abc", "/remote/doc.pdf");
    expect(folderRow).not.toHaveAttribute("data-drop-target");
  });

  it("targets the open folder anywhere outside a folder row", () => {
    const { leftPane, rightPane, rowOf, onPrepareTransfer } = setup();
    const source = rowOf(rightPane, "doc.pdf");
    const dataTransfer = startDrag(source);
    const fileRow = rowOf(leftPane, "note.txt");

    fireEvent.dragOver(fileRow, { dataTransfer });
    expect(paneHighlighted(leftPane)).toBe(true);
    expect(leftPane.querySelector("[data-drop-target]")).toBeNull();

    fireEvent.drop(fileRow, { dataTransfer });
    fireEvent.dragEnd(source);
    expect(onPrepareTransfer).toHaveBeenCalledWith("right", "left", "/left", "/remote/doc.pdf");
  });

  it("never offers the dragged folder itself or the folder it already sits in", () => {
    const { leftPane, rowOf, onPrepareTransfer, onPrepareExternalTransfer } = setup();
    const folderRow = rowOf(leftPane, "abc");
    const dataTransfer = startDrag(folderRow);

    fireEvent.dragOver(folderRow, { dataTransfer });
    expect(folderRow).not.toHaveAttribute("data-drop-target");
    expect(paneHighlighted(leftPane)).toBe(false);

    fireEvent.drop(leftPane, { dataTransfer });
    fireEvent.dragEnd(folderRow);
    expect(onPrepareTransfer).not.toHaveBeenCalled();
    expect(onPrepareExternalTransfer).not.toHaveBeenCalled();
  });

  // 자기 창에 도로 놓으면 할 일이 없다. 예전에는 OS 파일 드롭으로 넘어가 "드롭한 항목 경로를 읽지 못했습니다" 가
  // 떴고, 그 경고는 폴더를 옮기거나 새로고침할 때까지 남았다.
  it("does nothing when a file is dropped back on its own pane", async () => {
    const { rightPane, rowOf, onPrepareTransfer, onPrepareExternalTransfer } = setup();
    const source = rowOf(rightPane, "doc.pdf");
    const dataTransfer = startDrag(source);

    fireEvent.dragOver(rightPane, { dataTransfer });
    expect(paneHighlighted(rightPane)).toBe(false);
    fireEvent.drop(rightPane, { dataTransfer });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onPrepareTransfer).not.toHaveBeenCalled();
    expect(onPrepareExternalTransfer).not.toHaveBeenCalled();

    // 끌기가 끝났다는 알림(dragEnd)을 놓쳐도 Finder 에서 놓는 파일은 그대로 받는다.
    const uploadFile = new File(["payload"], "upload.txt");
    const finderDrop = { types: ["Files"], files: [uploadFile], getData: () => "", dropEffect: "none" };
    fireEvent.dragOver(rightPane, { dataTransfer: finderDrop });
    expect(paneHighlighted(rightPane)).toBe(true);
    fireEvent.drop(rightPane, { dataTransfer: finderDrop });
    await waitFor(() => {
      expect(onPrepareExternalTransfer).toHaveBeenCalledWith("right", "/remote", ["/Users/tester/Drop/upload.txt"]);
    });
    fireEvent.dragEnd(source);
  });
});

// 전송 카드에 받는 폴더를 보이고, 커서를 올리면 보낸 곳·받는 곳 전체 경로를 보인다.
describe("SftpWorkspace transfer card paths", () => {
  function createTransfer(overrides: Partial<TransferJob> = {}): TransferJob {
    return {
      id: "transfer-1",
      sourceLabel: "nas",
      targetLabel: "Local",
      itemCount: 1,
      bytesTotal: 100,
      bytesCompleted: 100,
      status: "completed",
      startedAt: "2026-10-15T00:00:00.000Z",
      updatedAt: "2026-10-15T00:00:01.000Z",
      request: {
        source: { kind: "remote", path: "/home/Drive/스터디/최적화", endpointId: "endpoint-1" },
        target: { kind: "local", path: "/Users/tester/Downloads/abc" },
        items: [{ name: "파이썬 최적화 자료.pdf", path: "/home/Drive/스터디/최적화/파이썬 최적화 자료.pdf", isDirectory: false, size: 100 }],
        conflictResolution: "overwrite",
      },
      ...overrides,
    };
  }

  it("shows the destination folder, and both full paths on hover", () => {
    renderWorkspace({ transfers: [createTransfer()] });

    expect(screen.getByText("~/Downloads/abc")).toBeInTheDocument();
    fireEvent.mouseEnter(screen.getByText("nas -> Local"));
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("보낸 곳 nas:/home/Drive/스터디/최적화");
    expect(tooltip).toHaveTextContent("받는 곳 /Users/tester/Downloads/abc");
  });

  it("keeps the old card for a job without its request", () => {
    renderWorkspace({ transfers: [createTransfer({ request: undefined, activeItemName: "old.bin" })] });

    expect(screen.getByText("nas -> Local")).toBeInTheDocument();
    expect(screen.queryByText(/~\/Downloads/)).toBeNull();
  });
});
