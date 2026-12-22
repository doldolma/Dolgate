import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { McpExperimentalBadge } from "./McpBadge";

const platform = vi.hoisted(() => ({ value: "darwin" }));
vi.mock("../store/utils/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/utils/settings")>()),
  detectRendererPlatform: () => platform.value,
}));

beforeEach(() => {
  platform.value = "darwin";
});

describe("MCP 실험적 표시", () => {
  it("macOS 에는 붙이지 않는다", () => {
    const { container } = render(<McpExperimentalBadge />);
    expect(container.textContent).toBe("");
  });

  it.each(["linux", "win32"])("%s 에는 제목 옆에 붙인다", (os) => {
    platform.value = os;
    render(<McpExperimentalBadge />);
    expect(screen.getByText("실험적")).toBeVisible();
  });

  it("사용자를 기다리는 표시(강조색)가 아니라 중립색이다", () => {
    platform.value = "linux";
    render(<McpExperimentalBadge />);
    const badge = screen.getByText("실험적");
    expect(badge.className).not.toContain("--accent-strong");
    expect(badge.className).toContain("text-[var(--text-soft)]");
  });
});
