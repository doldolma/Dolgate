import { beforeAll, expect, it, vi } from "vitest";
import type { VaultSet } from "@shared";
import type { MainIpcContext } from "../ipc/context";
import { sshHost, vaultsWith } from "../vaults.test-support";
import { DesktopBackend } from "./backend";
import type { Args } from "./operations";

vi.mock("electron", () => ({ ipcMain: {} }));

// 조회 도구가 볼트의 목록을 몇 번이나 처음부터 읽는지 본다. 호스트마다 목록을 다시 읽으면 호스트가 180개일 때 list_hosts 가 2초를
// 넘고, 그동안 메인 프로세스(화면·터미널)가 멈춘다. 걸린 시간은 컴퓨터마다 달라 횟수로 본다 — 호스트가 늘어도 늘지 않아야 한다.

const HOSTS = 60;
const GROUPS = ["prod", "prod/web", "stage"];
let vaults: VaultSet;
let backend: DesktopBackend;

beforeAll(() => {
  vaults = vaultsWith({
    groups: GROUPS.map((path, i) => ({ id: "g" + i, name: path.split("/").pop(), path })),
    hosts: Array.from({ length: HOSTS }, (_, i) =>
      sshHost("h" + i, {
        label: (i % 10 ? "web-" : "nas-") + i,
        hostname: "10.0.0." + i,
        groupName: GROUPS[i % 3],
        jumpHostIds: i % 7 === 6 ? ["h0"] : null,
      }),
    ),
    portForwards: Array.from({ length: 5 }, (_, i) => ({
      id: "p" + i,
      label: "fw" + i,
      hostId: "h" + (i + 2),
      transport: "ssh",
      mode: "dynamic",
      bindAddress: "127.0.0.1",
      bindPort: 18000 + i,
    })),
    snippets: [{ id: "s1", label: "up", command: "uptime" }],
  });
  // 권한 규칙이 있으면 호스트마다 볼트와 그룹을 찾는다.
  vaults.personal.settings.setMcpHostRule("group", "g2", "ask");
  vaults.personal.settings.setMcpHostRule("host", "h1", "block");
  backend = new DesktopBackend({
    vaults,
    settings: { get: () => ({ serverUrl: "https://sync.example.test" }) },
    authService: { getState: () => ({ status: "local-only" }) },
    teams: { list: () => [] },
    coreManager: { mcpSessionListeners: new Set(), listPortForwardRuntimes: () => [] },
    listPortForwardSnapshot: () => ({ rules: vaults.personal.portForwards.list(), runtimes: [] }),
  } as unknown as MainIpcContext);
});

it.each([
  ["list_hosts", { search: "nas" }],
  ["list_hosts", {}],
  ["get_host", { hostId: "h6" }],
  ["list_groups", {}],
  ["list_credentials", {}],
  ["list_port_forwards", {}],
  ["list_snippets", {}],
])("%s %j 는 호스트 수만큼 목록을 다시 읽지 않는다", (name, args) => {
  // 연결이 하나라도 열려 있으면 호스트마다 그 연결의 것인지도 본다.
  backend.links.set("other", { id: "session" } as never);
  const list = vi.spyOn(vaults.personal.vault, "list");
  try {
    backend.read(name, args as Args, "account");
    expect(list.mock.calls.length).toBeGreaterThan(0);
    expect(list.mock.calls.length).toBeLessThanOrEqual(8);
  } finally {
    list.mockRestore();
    backend.links.clear();
  }
});

it("목록의 내용은 그대로다: 막은 호스트는 빠지고, 매번 확인은 표시되고, 거르기와 쪽 나누기가 된다", () => {
  const read = (args: Partial<Args>) =>
    backend.read("list_hosts", args as Args, "account") as {
      items: Array<{ hostId: string; group: string; access?: string; address: string }>;
      nextCursor: string | null;
    };
  const all = read({ limit: 500 }).items;
  expect(all).toHaveLength(HOSTS - 1);
  expect(all.some((row) => row.hostId === "h1")).toBe(false);
  expect(all.filter((row) => row.access === "ask").every((row) => row.group === "stage")).toBe(true);
  expect(read({ search: "nas" }).items.map((row) => row.hostId)).toEqual(["h0", "h10", "h20", "h30", "h40", "h50"]);
  const first = read({ limit: 40 });
  const second = read({ limit: 40, cursor: first.nextCursor! });
  expect([...first.items, ...second.items].map((row) => row.hostId)).toEqual(all.map((row) => row.hostId));
  expect(second.nextCursor).toBeNull();
});
