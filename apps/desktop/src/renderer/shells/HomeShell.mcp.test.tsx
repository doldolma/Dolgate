import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HomeShell } from "./HomeShell";

/**
 * MCP 화면 제목 옆의 "실험적" 표시가 홈의 제목 줄에 실제로 붙는지 본다. 표시 자체의 시험(McpBadge.test)은 홈이
 * 그것을 그리지 않아도 초록이다.
 */

// 렌더러가 보는 OS. 따로 정하지 않으면 macOS 다(jsdom 은 시험을 돌린 OS 를 따라가 CI 에서 달라진다).
const platform = vi.hoisted(() => ({ value: "darwin" }));
vi.mock("../store/utils/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/utils/settings")>()),
  detectRendererPlatform: () => platform.value,
}));

vi.mock("../components/ExternalMcpCard", () => ({
  ExternalMcpCard: () => <div data-testid="mcp-card" />,
}));

vi.mock("../view-models/settings", () => ({
  useSettingsViewModel: () =>
    stub({ keychainEntries: [], activityLogs: [], settings: {} }),
}));

vi.mock("../services/desktop/tailnet", () => ({
  listTailnets: vi.fn().mockResolvedValue([]),
}));

function stub(overrides: Record<string, unknown>) {
  return new Proxy(overrides, {
    get: (target, key: string) => (key in target ? target[key] : vi.fn()),
  }) as never;
}

function home() {
  return (
    <HomeShell
      active
      authState={stub({
        status: "authenticated",
        session: {},
        capabilities: {},
      })}
      offlineLeaseExpiryLabel={null}
      desktopPlatform="darwin"
      homeViewModel={stub({
        hosts: [],
        groups: [],
        snippets: [],
        portForwards: [],
        portForwardRuntimes: [],
        dnsOverrides: [],
        sessions: [],
        currentGroupPath: null,
        homeSection: "mcp",
        hostDrawer: { mode: "closed" },
      })}
      containersViewModel={stub({ tabs: [] })}
      modalViewModel={stub({})}
      loginController={stub({})}
      onRequestLogin={vi.fn()}
      onRequestSecretEditor={vi.fn()}
    />
  );
}

beforeEach(() => {
  platform.value = "darwin";
});

describe("HomeShell MCP 화면", () => {
  it.each(["linux", "win32"])(
    "%s 에서는 제목 MCP 옆에 실험적 표시를 붙인다",
    (os) => {
      platform.value = os;
      render(home());
      const title = screen.getByRole("heading", { name: "MCP", level: 2 });
      expect(title.parentElement).toContainElement(screen.getByText("실험적"));
      expect(screen.getByTestId("mcp-card")).toBeInTheDocument();
    },
  );

  it("macOS 에서는 붙이지 않는다", () => {
    render(home());
    expect(
      screen.getByRole("heading", { name: "MCP", level: 2 }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("mcp-card")).toBeInTheDocument();
    expect(screen.queryByText("실험적")).toBeNull();
  });
});
