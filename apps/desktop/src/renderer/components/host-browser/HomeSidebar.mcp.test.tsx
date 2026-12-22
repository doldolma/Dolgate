// 사이드바 MCP 배지. 지금 Dolgate 에 붙어 있는 에이전트 수를 포트 포워딩 배지와 같은 자리·모양(오른쪽 위,
// 강조색, 9+)으로 얹고, 개수는 이름(화면 낭독·툴팁)에 싣는다.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpSummary } from "../../../common/external-mcp";
import { showMcpView } from "../mcp-state";
import { HomeSidebar } from "./HomeSidebar";
import type { HostBrowserModel } from "./useHostBrowser";

vi.mock("../../store/utils/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../store/utils/settings")>()),
  detectRendererPlatform: () => "darwin",
}));
const api = vi.hoisted(() => ({ summary: vi.fn() }));
vi.mock("../../services/desktop/external-mcp", () => ({
  readMcpSummary: api.summary,
  subscribeMcp: () => () => undefined,
}));

const select = vi.fn();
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
    onSelectSection: select,
    groupSortKey: "manual",
    setGroupSortKey: vi.fn(),
    hideEmptyGroups: false,
    setHideEmptyGroups: vi.fn(),
    expandAllGroups: vi.fn(),
    collapseAllGroups: vi.fn(),
    isReadOnlyVault: () => false,
    isReadOnlyAsset: () => false,
  }) as unknown as HostBrowserModel;

function summary(overrides: Partial<McpSummary>): McpSummary {
  return {
    enabled: true,
    running: 0,
    waiting: [],
    pending: [],
    agents: 0,
    connections: [],
    commands: {},
    ...overrides,
  };
}

async function renderSidebar() {
  render(
    <>
      <HomeSidebar hb={model()} workspaceCount={0} favoriteWorkspaceCount={0} />
    </>,
  );
  await act(async () => {});
}

beforeEach(() => {
  api.summary.mockReset();
  select.mockReset();
  showMcpView({ tab: "setup", host: "other" });
});

describe("사이드바 MCP 배지", () => {
  it("붙어 있는 에이전트 수를 포트 포워딩과 같은 강조색 배지로 얹고 이름에 싣는다", async () => {
    api.summary.mockResolvedValue(
      summary({
        agents: 2,
        // 기다리는 작업·실행 중인 작업은 배지가 세지 않는다.
        running: 3,
        waiting: [
          { id: "j", host: "h", label: "db", reason: "credentials_required" },
        ],
        pending: [{ key: "Example/app" }],
      }),
    );
    await renderSidebar();
    const button = screen.getByRole("button", {
      name: "MCP (에이전트 2개 연결됨)",
    });
    const badge = button.querySelector("span[aria-hidden]")!;
    expect(badge.textContent).toBe("2");
    expect(badge.className).toContain("bg-[var(--accent-strong)]");
    // 아이콘을 밀지 않고 오른쪽 위에 겹친다.
    expect(badge.className).toContain("absolute");
    // 누르면 MCP 화면을 연다 — 보던 탭 그대로.
    fireEvent.click(button);
    expect(select).toHaveBeenCalledWith("mcp");
  });

  it("두 자리를 넘으면 9+ 로 줄인다", async () => {
    api.summary.mockResolvedValue(summary({ agents: 12 }));
    await renderSidebar();
    const button = screen.getByRole("button", {
      name: "MCP (에이전트 12개 연결됨)",
    });
    expect(button.querySelector("span[aria-hidden]")!.textContent).toBe("9+");
  });

  it("붙은 에이전트가 없으면 실행 중인 작업이 있어도 배지가 없다", async () => {
    api.summary.mockResolvedValue(summary({ running: 2 }));
    await renderSidebar();
    expect(screen.getByRole("button", { name: "MCP" }).textContent).toBe("");
  });

  it("MCP 가 꺼져 있으면 붙어 있던 수도 보이지 않는다", async () => {
    api.summary.mockResolvedValue(summary({ enabled: false, agents: 1 }));
    await renderSidebar();
    expect(screen.getByRole("button", { name: "MCP" }).textContent).toBe("");
  });
});
