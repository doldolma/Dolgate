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
import { Slots } from "./queue";
import type { Job } from "./operations";
const connect = vi.hoisted(() => vi.fn());
vi.mock("../ipc/aws-ec2-ssh-over-ssm", () => ({
  connectAwsEc2OverSsm: connect,
}));
it("survives EC2 hydration and blocking the first client while another owns a channel", async () => {
  const host = {
    id: "i",
    label: "server",
    kind: "aws-ec2",
    awsInstanceId: "i-1",
    awsRegion: "seoul",
    awsSshMetadataStatus: "idle",
  };
  const disconnect = vi.fn();
  const core = {
    disconnect,
    hasExecSession: () => true,
    runCommand: vi.fn(async () => ({ exitCode: 0, stdout: "ok", stderr: "" })),
  };
  const backend = new DesktopBackend({
    coreManager: core,
    settings: { get: () => ({ serverUrl: "s" }) },
    vaults: { getHost: () => host, scopeOfHost: () => ({ id: "team" }) },
  } as unknown as MainIpcContext);
  connect.mockImplementation(async () => {
    Object.assign(host, {
      awsSshMetadataStatus: "ready",
      awsSshUsername: "ubuntu",
      awsSshPort: 22,
    });
    return { sessionId: "session" };
  });
  let allowed = true;
  const run = (valid: () => boolean) =>
    backend.run({
      ...backend.describe("i"),
      name: "run_command",
      args: { hostId: "i", command: "test" },
      controller: new AbortController(),
      caller: { valid },
    } as Job);
  await run(() => allowed);
  allowed = false;
  backend.sweep();
  await run(() => true);
  expect(disconnect).not.toHaveBeenCalled();
  expect(connect).toHaveBeenCalledOnce();
  host.awsInstanceId = "i-2";
  backend.sweep();
  expect(disconnect).toHaveBeenCalledOnce();
});
it.each([3, 10, 20])(
  "caps and orders work at %i slots while removing cancelled requests",
  async (size) => {
    const slots = new Slots(size),
      signal = new AbortController().signal,
      stop = new AbortController();
    const held = await Promise.all(
      Array.from({ length: size }, () => slots.acquire(signal)),
    );
    const order: number[] = [];
    const queue = [0, 1, 2, 3].map((i) =>
      slots.acquire(i === 1 ? stop.signal : signal).then(
        (f) => {
          order.push(i);
          f();
        },
        () => {},
      ),
    );
    stop.abort();
    expect(order).toEqual([]);
    held[0]();
    await Promise.all(queue);
    expect(order).toEqual([0, 2, 3]);
  },
);

it("limits the pool to 20 sessions and 10 commands, then evicts an idle session", async () => {
  const hosts = Array.from({ length: 21 }, (_, n) => ({
    id: String(n),
    label: "host",
    kind: "aws-ec2",
    awsInstanceId: String(n),
  }));
  const releases: Array<() => void> = [];
  let active = 0,
    peak = 0;
  const core = {
    disconnect: vi.fn(),
    hasExecSession: () => true,
    runCommand: async () => {
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active--;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const backend = new DesktopBackend({
    coreManager: core,
    settings: { get: () => ({ serverUrl: "test" }) },
    vaults: {
      getHost: (id: string) => hosts[Number(id)],
      scopeOfHost: () => ({ id: "vault" }),
    },
  } as unknown as MainIpcContext);
  connect
    .mockReset()
    .mockImplementation(async (_, h) => ({ sessionId: "session-" + h.id }));
  const jobs = hosts.map((h) =>
    backend.run({
      ...backend.describe(h.id),
      controller: new AbortController(),
      start: Date.now(),
      caller: { valid: () => true },
      args: { hostId: h.id, command: "probe" },
      name: "run_command",
    } as Job),
  );
  await vi.waitFor(() => expect(releases).toHaveLength(10));
  expect(connect).toHaveBeenCalledTimes(20);
  releases.shift()!();
  await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(21));
  expect(core.disconnect).toHaveBeenCalledTimes(1);
  expect(backend.links.size).toBe(20);
  for (let i = 0; i < 2; i++) {
    await vi.waitFor(() => expect(releases).toHaveLength(10));
    releases.splice(0).forEach((f) => f());
  }
  await Promise.all(jobs);
  expect(peak).toBe(10);
});
