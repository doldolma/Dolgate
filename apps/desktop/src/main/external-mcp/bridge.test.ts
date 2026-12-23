import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { it, expect } from "vitest";
import { status } from "./service";

function supportedTools() {
  return [
    ...status({ status: "local-only" }, { enabled: true, agents: [] })
      .supportedTools,
  ].sort();
}

// Needs no bridge build, so it runs on every OS: the bridge offers exactly
// the tools Dolgate handles.
it("offers exactly the tools Dolgate handles", () => {
  const catalog: { tools: { name: string }[] } = JSON.parse(
    fs.readFileSync(
      path.resolve("../../services/ssh-core/cmd/dolgate-mcp/tools.json"),
      "utf8",
    ),
  );
  expect(catalog.tools.map((tool) => tool.name).sort()).toEqual(
    supportedTools(),
  );
});

// scripts/build-mcp.cjs builds the bridge on macOS, Linux and Windows.
const windows = process.platform === "win32";
it.skipIf(!windows && process.platform !== "darwin" && process.platform !== "linux")(
  "initializes without the app and returns valid boolean MCP results",
  () => {
    execFileSync(process.execPath, ["scripts/build-mcp.cjs"]);
    const input =
      ["initialize", "tools/list", "tools/call", "tools/call"]
        .map((method, id) =>
          JSON.stringify({
            id,
            method,
            jsonrpc: "2.0",
            params: {
              name: id === 2 ? "get_status" : "list_hosts",
              protocolVersion: "2025-06-18",
            },
          }),
        )
        .join("\n") + "\n";
    const results = execFileSync(
      path.resolve(".tmp/mcp", windows ? "dolgate-mcp.exe" : "dolgate-mcp"),
      // Nothing listens there.
      [
        "--socket",
        windows ? "\\\\.\\pipe\\dolgate-test-none" : "/dev/null/dolgate.sock",
      ],
      { input, encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .sort((a, b) => a.id - b.id)
      .map((r) => r.result);
    expect(results[0].protocolVersion).toBe("2025-06-18");
    expect(results[0].instructions).toContain("get_operation");
    expect(results[0].instructions).toContain("requestId");
    expect(results[0].instructions).toContain("truncated");
    const tools: { name: string }[] = results[1].tools;
    expect(tools.map((tool) => tool.name).sort()).toEqual(supportedTools());
    expect(results[2].isError).toBe(false);
    expect(JSON.parse(results[2].content[0].text)).toMatchObject({
      ready: false,
      reason: "app_unreachable",
      nextStep: expect.stringContaining("Open Dolgate"),
    });
    expect(results[3].isError).toBe(true);
  },
  // The first build compiles the Go bridge (with cgo on macOS).
  180000,
);
