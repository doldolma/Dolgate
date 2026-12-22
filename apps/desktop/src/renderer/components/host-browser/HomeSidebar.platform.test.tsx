// 사이드바의 MCP 항목은 MCP 가 켜지는 OS(macOS·Linux)에만 있다. Windows 는 그 자리에 Snippets 를 둔다.
// 항목은 모듈을 읽을 때 정하므로 OS 마다 새로 읽는다.

import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostBrowserModel } from "./useHostBrowser";

// 모듈을 새로 읽으면 i18n 도 새로 읽혀 설정이 없다 — 이 시험은 이름표(영어 그대로)만 본다.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
const platform = vi.hoisted(() => ({ value: "darwin" }));
vi.mock("../../store/utils/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../store/utils/settings")>()),
  detectRendererPlatform: () => platform.value,
}));
const api = vi.hoisted(() => ({ summary: vi.fn() }));
vi.mock("../../services/desktop/external-mcp", () => ({
  readMcpSummary: api.summary,
  subscribeMcp: () => () => undefined,
}));

const model = () =>
  ({
    hosts: [],
    groupTreeRows: [],
    visibleGroupTreeRows: [],
    collapsedTreeGroupPathSet: new Set<string>(),
    currentGroupPath: [],
    selectedGroupPathSet: new Set<string>(),
    selectedGroupPaths: [],
    favoriteHostIds: [] as string[],
    favoritesFilterActive: false,
    toggleFavoritesFilter: vi.fn(),
    tagCounts: [],
    activeTagFilter: [],
    toggleTagFilter: vi.fn(),
    isRootDragTarget: false,
    dragTargetGroupPath: null,
    draggedGroupPath: null,
    onSelectSection: vi.fn(),
    groupSortKey: "manual",
    setGroupSortKey: vi.fn(),
    hideEmptyGroups: false,
    setHideEmptyGroups: vi.fn(),
    expandAllGroups: vi.fn(),
    collapseAllGroups: vi.fn(),
    isReadOnlyVault: () => false,
    isReadOnlyAsset: () => false,
  }) as unknown as HostBrowserModel;

async function renderOn(os: string) {
  platform.value = os;
  vi.resetModules();
  const { HomeSidebar } = await import("./HomeSidebar");
  render(
    <HomeSidebar hb={model()} workspaceCount={0} favoriteWorkspaceCount={0} />,
  );
  await act(async () => {});
}

beforeEach(() => {
  api.summary.mockReset().mockResolvedValue(null);
});

describe("사이드바 MCP 항목", () => {
  it.each(["darwin", "linux", "win32"])("%s 에는 MCP 가 있다", async (os) => {
    await renderOn(os);
    expect(screen.getByRole("button", { name: "MCP" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Snippets" })).toBeNull();
    // MCP 요약을 구독해 배지를 센다.
    expect(api.summary).toHaveBeenCalled();
  });

  it("OS 를 알 수 없으면 Snippets 를 두고 MCP 요약을 읽지 않는다", async () => {
    await renderOn("unknown");
    expect(
      screen.getByRole("button", { name: "Snippets" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "MCP" })).toBeNull();
    expect(api.summary).not.toHaveBeenCalled();
  });
});
