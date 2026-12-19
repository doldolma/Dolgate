import { execFileSync } from "node:child_process";
import path from "node:path";
import { it, expect } from "vitest";

it.skipIf(process.platform !== "darwin")(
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
      path.resolve(".tmp/mcp/dolgate-mcp"),
      ["--socket", "/dev/null/dolgate.sock"],
      { input, encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .sort((a, b) => a.id - b.id)
      .map((r) => r.result);
    expect(results[0].protocolVersion).toBe("2025-06-18");
    expect(results[1].tools).toHaveLength(8);
    expect(results[2].isError).toBe(false);
    expect(JSON.parse(results[2].content[0].text)).toMatchObject({
      ready: false,
      reason: "app_unreachable",
    });
    expect(results[3].isError).toBe(true);
  },
);
