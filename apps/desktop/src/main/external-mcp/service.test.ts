import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { registration } from "./registration";
import { status, negotiate } from "./service";

describe("External MCP", () => {
  const peer = { id: "codex", team: "2DC432GLL2", productPath: true };
  const allowed = { enabled: true, agents: [] };
  it("hides account state from unknown and disabled clients", () => {
    for (const value of [
      status({ status: "authenticated" }, allowed),
      status({ status: "authenticated" }, { enabled: false, agents: [] }, peer),
    ])
      expect(value).toMatchObject({
        authenticated: null,
        vaultUnlocked: null,
        ready: false,
      });
  });
  it("checks local, locked and blocked states", () => {
    expect(status({ status: "local-only" }, allowed, peer).ready).toBe(true);
    expect(
      status(
        { status: "authenticated", vault: { status: "locked" } },
        allowed,
        peer,
      ).reason,
    ).toBe("vault_locked");
    expect(
      status(
        { status: "authenticated" },
        {
          enabled: true,
          agents: [{ key: "2DC432GLL2/codex", allowed: false, seen: "" }],
        },
        peer,
      ).reason,
    ).toBe("access_denied");
  });
  it.each(["config.toml", "config.json"])(
    "registers, repairs and removes only its own entry in %s",
    (name) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-"));
      try {
        const file = path.join(root, name),
          bin = path.join(root, "dolgate-mcp");
        const initial = name.endsWith("toml")
          ? '# note\nmodel = "test"\n'
          : '{"custom":"ok"}';
        fs.writeFileSync(file, initial);
        fs.writeFileSync(bin, "");
        expect(registration(file, bin, "socket", "register")).toBe(
          "registered",
        );
        expect(registration(file, bin, "other", "remove")).toBe("conflict");
        const moved = path.join(root, "new", "dolgate-mcp");
        fs.mkdirSync(path.dirname(moved));
        fs.renameSync(bin, moved);
        expect(registration(file, moved, "socket", "read")).toBe("repair");
        expect(registration(file, moved, "socket", "register")).toBe(
          "registered",
        );
        expect(registration(file, moved, "socket", "remove")).toBe("absent");
        const final = fs.readFileSync(file, "utf8");
        if (name.endsWith("toml")) expect(final.trim()).toBe(initial.trim());
        else expect(JSON.parse(final)).toEqual(JSON.parse(initial));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

it("negotiates overlap and rejects mismatched products", () => {
  expect(negotiate(1, 3)).toBe(1);
  expect(negotiate(2, 3)).toBeNull();
  expect(
    status(
      { status: "local-only" },
      {
        enabled: true,
        agents: [{ key: "2DC432GLL2/codex", allowed: true, seen: "" }],
      },
      { team: "2DC432GLL2", id: "codex", productPath: false },
    ).reason,
  ).toBe("approval_required");
});
