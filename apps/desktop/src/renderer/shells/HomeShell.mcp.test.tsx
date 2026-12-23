import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { HomeShell } from "./HomeShell";

/** MCP 화면은 어느 OS 에서나 같다. */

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

function home(desktopPlatform: "darwin" | "linux" | "win32") {
  return (
    <HomeShell
      active
      authState={stub({
        status: "authenticated",
        session: {},
        capabilities: {},
      })}
      offlineLeaseExpiryLabel={null}
      desktopPlatform={desktopPlatform}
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

describe("HomeShell MCP 화면", () => {
  it.each(["darwin", "linux", "win32"] as const)(
    "%s 에서도 제목 줄에는 뒤로 가기와 제목만 있다",
    (os) => {
      render(home(os));
      const title = screen.getByRole("heading", { name: "MCP", level: 2 });
      expect(title.parentElement!.textContent).toBe("HostsMCP");
      expect(screen.getByTestId("mcp-card")).toBeInTheDocument();
    },
  );
});
