import { it, expect, vi } from "vitest";
import { DesktopBackend, page } from "./backend";
import type { MainIpcContext } from "../ipc/context";
import type { Args } from "./operations";
vi.mock("electron", () => ({ ipcMain: {} }));
it("limits search to supported hosts and binds the page cursor to filters", () => {
  const base = {
    kind: "ssh",
    hostname: "server",
    port: 22,
    label: "prod",
    groupName: "AWS/Seoul",
    tags: ["db"],
    secretRef: "private",
    password: "secret",
  };
  const hosts = [
    { ...base, id: "b" },
    { ...base, id: "a" },
    { ...base, id: "c", kind: "vnc" },
    { ...base, id: "d", tags: [] },
  ];
  const backend = new DesktopBackend({
    settings: { get: () => ({ serverUrl: "local" }) },
    vaults: {
      getHost: (id: string) => hosts.find((h) => h.id === id),
      listHosts: () => hosts,
      scopeOfHost: () => ({ id: "team" }),
    },
  } as unknown as MainIpcContext);
  const args = { search: "SERV", tag: "db", group: "AWS", limit: 1 } as Args;
  const first = backend.hosts(args, "account");
  expect(first.items.map((r) => r.hostId)).toEqual(["a"]);
  expect(JSON.stringify(first)).not.toMatch(/secret|private/);
  const next = { ...args, cursor: first.nextCursor! };
  expect(backend.hosts(next, "account").items.map((r) => r.hostId)).toEqual([
    "b",
  ]);
  expect(() => backend.hosts(next, "other")).toThrow("invalid_cursor");
  expect(() => backend.hosts({ ...next, tag: "other" }, "account")).toThrow(
    "invalid_cursor",
  );
});
it("pages large directories in deterministic order", () => {
  const rows = Array.from({ length: 25000 }, (_, i) =>
    String(25000 - i).padStart(5, "0"),
  );
  const args = { remotePath: "/dir", limit: 500 } as Args;
  const first = page(rows, args, (x) => x, "host");
  expect(first.items[499]).toBe("00500");
  expect(
    page(rows, { ...args, cursor: first.nextCursor! }, (x) => x, "host")
      .items[0],
  ).toBe("00501");
});
