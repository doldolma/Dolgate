import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { MainIpcContext } from "../ipc/context";
import type { Args } from "./operations";

vi.mock("electron", () => ({
  ipcMain: { handle: () => undefined },
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => process.env.DOLSSH_USER_DATA_DIR },
}));

// 조회 도구가 상태를 몇 번이나 통째로 복사하는지 본다. 상태에서 레코드 하나를 찾을 때마다 전체를 복사하던 때는 호스트 180개의
// list_hosts 가 1,393번 복사해 2초가 넘었고, 그동안 메인 프로세스(화면·터미널)가 멈췄다. 걸린 시간은 컴퓨터마다 달라
// 복사 횟수로 본다 — 호스트가 늘어도 늘지 않아야 한다. 저장소·볼트·권한은 실제 것을 쓴다.

const at = "2026-12-01T00:00:00.000Z";
const HOSTS = 60;
function state() {
  const groups = ["prod", "prod/web", "stage"].map((path_, i) => ({
    id: "g" + i,
    name: path_.split("/").pop(),
    path: path_,
    parentPath: path_.includes("/") ? "prod" : null,
    createdAt: at,
    updatedAt: at,
  }));
  return {
    schemaVersion: 1,
    settings: {
      theme: "light",
      language: "ko",
      updatedAt: at,
      // 권한 규칙이 있으면 호스트마다 볼트와 그룹을 찾는다.
      mcpHostRules: [
        { id: "group:g2", target: "group", targetId: "g2", access: "ask", updatedAt: at },
        { id: "host:h1", target: "host", targetId: "h1", access: "block", updatedAt: at },
      ],
    },
    data: {
      groups,
      hosts: Array.from({ length: HOSTS }, (_, i) => ({
        id: "h" + i,
        kind: "ssh",
        label: (i % 10 ? "web-" : "nas-") + i,
        hostname: "10.0.0." + i,
        port: 22,
        username: "deploy",
        authType: "password",
        groupName: groups[i % 3].path,
        tags: [],
        jumpHostIds: i % 7 === 6 ? ["h0"] : null,
        createdAt: at,
        updatedAt: at,
      })),
      portForwards: Array.from({ length: 5 }, (_, i) => ({
        id: "p" + i,
        label: "fw" + i,
        hostId: "h" + (i + 2),
        transport: "ssh",
        mode: "dynamic",
        bindAddress: "127.0.0.1",
        bindPort: 18000 + i,
        createdAt: at,
        updatedAt: at,
      })),
      snippets: [{ id: "s1", label: "up", command: "uptime", keyword: null, createdAt: at, updatedAt: at }],
    },
  };
}

let dir: string;
let copies = 0;
let backend: import("./backend").DesktopBackend;
let storage: typeof import("../state-storage");
let db: typeof import("../database");
const previous = process.env.DOLSSH_USER_DATA_DIR;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-read-cost-"));
  process.env.DOLSSH_USER_DATA_DIR = dir;
  fs.mkdirSync(path.join(dir, "storage"), { recursive: true });
  fs.writeFileSync(path.join(dir, "storage", "state.json"), JSON.stringify(state()));
  vi.resetModules();
  storage = await import("../state-storage");
  storage.resetDesktopStateStorageForTests();
  db = await import("../database");
  const { createVaultCatalog, pickVaultRepositories } = await import("../vault-catalog");
  const { createStoredTeamVaults } = await import("../team-vault-scope");
  const { McpHostRuleStore } = await import("../mcp-host-rules");
  const { DesktopBackend } = await import("./backend");
  const store = storage.getDesktopStateStorage();
  const syncOutbox = new db.SyncOutboxRepository();
  const groups = new db.GroupRepository();
  const vaults = createVaultCatalog(
    pickVaultRepositories(
      {
        hosts: new db.HostRepository(),
        groups,
        tailnets: new db.TailnetRepository(),
        portForwards: new db.PortForwardRepository(),
        dnsOverrides: new db.DnsOverrideRepository(),
        snippets: new db.SnippetRepository(),
        savedWorkspaces: new db.SavedWorkspaceRepository(),
        knownHosts: new db.KnownHostRepository(),
        secretMetadata: new db.SecretMetadataRepository(),
        awsProfiles: new db.AwsProfileRepository(),
        syncOutbox,
      },
      { load: async () => null, save: async (ref) => ref, remove: async () => undefined },
    ),
    createStoredTeamVaults(),
  );
  backend = new DesktopBackend({
    vaults,
    groups,
    syncOutbox,
    settings: new db.SettingsRepository(),
    mcpHostRules: new McpHostRuleStore(store, syncOutbox),
    authService: { getState: () => ({ status: "local-only" }) },
    teams: { list: () => [] },
    coreManager: { mcpSessionListeners: new Set(), listPortForwardRuntimes: () => [] },
    listPortForwardSnapshot: () => ({ rules: vaults.listPortForwards(), runtimes: [] }),
  } as unknown as MainIpcContext);
  const getState = store.getState.bind(store);
  store.getState = () => {
    copies++;
    return getState();
  };
});
afterAll(() => {
  if (previous === undefined) delete process.env.DOLSSH_USER_DATA_DIR;
  else process.env.DOLSSH_USER_DATA_DIR = previous;
  storage.resetDesktopStateStorageForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

it.each([
  ["list_hosts", { search: "nas" }],
  ["list_hosts", {}],
  ["get_host", { hostId: "h6" }],
  ["list_groups", {}],
  ["list_credentials", {}],
  ["list_port_forwards", {}],
  ["list_snippets", {}],
])("%s %j 는 호스트 수만큼 상태를 복사하지 않는다", (name, args) => {
  // 연결이 하나라도 열려 있으면 호스트마다 그 연결의 것인지도 본다.
  backend.links.set("other", { id: "session" } as never);
  try {
    copies = 0;
    backend.read(name, args as Args, "account");
    expect(copies).toBeLessThanOrEqual(3);
  } finally {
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

it("읽은 레코드를 고쳐도 저장된 상태는 바뀌지 않는다(골라 읽어도 복사본이다)", () => {
  const hosts = new db.HostRepository();
  hosts.getById("h2")!.label = "changed";
  const listed = hosts.list();
  listed[0].label = "changed";
  listed.length = 0;
  new db.GroupRepository().list()[0].path = "changed";
  expect(hosts.getById("h2")!.label).toBe("web-2");
  expect(hosts.list()).toHaveLength(HOSTS);
  expect(hosts.list().some((host) => host.label === "changed")).toBe(false);
  expect(new db.GroupRepository().list().map((group) => group.path)).toEqual(["prod", "prod/web", "stage"]);
  expect(hosts.getById("gone")).toBeNull();
  expect(storage.getDesktopStateStorage().read(() => undefined)).toBeUndefined();
});
