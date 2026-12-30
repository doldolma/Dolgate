// 에이전트가 메모를 읽고(get_host) 덧붙이거나 고치는(save_notes) 길. 저장소·볼트·권한은 실제 것을 쓴다.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangeLog, NotesRecord, VaultSet } from "@shared";
import type { MainIpcContext } from "../ipc/context";
import { addTeam, seed, vaultsWith } from "../vaults.test-support";
import { DesktopBackend } from "./backend";
import { validate, type Args, type Job } from "./operations";

vi.mock("electron", () => ({ ipcMain: {} }));

const at = "2026-12-01T00:00:00.000Z";
const group = (id: string, groupPath: string, notes?: NotesRecord) => ({
  id,
  name: groupPath.split("/").pop(),
  path: groupPath,
  parentPath: groupPath.includes("/") ? groupPath.slice(0, groupPath.lastIndexOf("/")) : null,
  createdAt: at,
  updatedAt: at,
  ...(notes ? { notes } : {}),
});
const ssh = (id: string, groupName: string | null, notes?: NotesRecord) => ({
  id,
  kind: "ssh",
  label: id,
  hostname: id + ".internal",
  port: 22,
  username: "deploy",
  authType: "password",
  groupName,
  tags: [],
  createdAt: at,
  updatedAt: at,
  ...(notes ? { notes } : {}),
});

let vaults: VaultSet;
let backend: DesktopBackend;

/** prod(메모) 안에 prod/web(메모, 에이전트는 읽기만). secret 은 막은 그룹, stage 는 매번 확인, path-only 는 기록이 없다. */
beforeEach(() => {
  vaults = vaultsWith({
    groups: [
      group("g-prod", "prod", { text: "배포는 금요일에 하지 않습니다." }),
      group("g-web", "prod/web", { text: "nginx 뒤에 있습니다.", agentEdit: false }),
      group("g-secret", "secret", { text: "막은 그룹의 메모" }),
      group("g-stage", "stage"),
    ],
    hosts: [
      ssh("web", "prod/web", { text: "- 로그: /var/log/app\n- 포트: 8080" }),
      ssh("api", "prod/web", { text: "", agentEdit: false }),
      ssh("hidden", "secret", { text: "막은 호스트의 메모" }),
      ssh("shown", "secret"),
      ssh("asked", "stage"),
      ssh("loose", "path-only"),
    ],
  });
  const { settings } = vaults.personal;
  settings.setMcpHostRule("group", "g-secret", "block");
  settings.setMcpHostRule("host", "shown", "allow");
  settings.setMcpHostRule("group", "g-stage", "ask");
  backend = new DesktopBackend({
    vaults,
    settings: { get: () => ({ serverUrl: "https://sync.example.test" }) },
    authService: { getState: () => ({ status: "local-only" }) },
    teams: { list: () => [] },
    coreManager: { mcpSessionListeners: new Set(), listPortForwardRuntimes: () => [] },
    activityLogs: { append: vi.fn() },
    emitWorkspaceChanged: vi.fn(),
  } as unknown as MainIpcContext);
});

const read = (name: string, args: Partial<Args> = {}) => backend.read(name, args as Args, "acct") as never;
const notesOf = (hostId: string) => (read("get_host", { hostId }) as { notes: unknown }).notes;
/** 작업을 받는 길 그대로: 인자 검사 → 권한 → 실행. */
async function save(args: Partial<Args>) {
  const full = { requestId: "r", ...args } as Args;
  validate("save_notes", full);
  const target = backend.target("save_notes", full);
  backend.admit("save_notes", full);
  const job = {
    ...target,
    operationId: "op",
    name: "save_notes",
    args: full,
    state: "queued",
    start: Date.now(),
    controller: new AbortController(),
    caller: { program: "2DC432GLL2/codex", account: "a", owner: "o", valid: () => true },
  } as Job;
  return { result: await backend.run(job), job };
}
const refused = (args: Partial<Args>) => save(args).then(() => null, (error: unknown) => error);

describe("읽기", () => {
  it("get_host 는 호스트와 위 그룹의 메모를 가까운 것부터 주고, 고쳐도 되는지 알린다 — 끈 메모만 안 된다", () => {
    expect(notesOf("web")).toEqual({
      host: { text: "- 로그: /var/log/app\n- 포트: 8080", canEdit: true },
      groups: [
        { path: "prod/web", text: "nginx 뒤에 있습니다.", canEdit: false },
        { path: "prod", text: "배포는 금요일에 하지 않습니다.", canEdit: true },
      ],
    });
    expect(notesOf("api")).toMatchObject({ host: { text: "", canEdit: false } });
    expect(notesOf("loose")).toEqual({
      host: { text: "", canEdit: true },
      groups: [{ path: "path-only", text: "", canEdit: true }],
    });
  });

  it("보기만 하는 팀의 메모는 고칠 수 없다고 알린다", async () => {
    seed(addTeam(vaults, "team-1", { name: "Acme", role: "viewer" }), { hosts: [ssh("shared", null, { text: "팀 메모" })] });
    expect(notesOf("shared")).toEqual({ host: { text: "팀 메모", canEdit: false }, groups: [] });
    expect(await refused({ hostId: "shared", append: "x" })).toMatchObject({ message: "permission_denied" });
  });

  it("막은 그룹의 메모는 그 안에서 따로 허용한 호스트로도 보이지 않는다", () => {
    expect(notesOf("shown")).toEqual({ host: { text: "", canEdit: true }, groups: [] });
    expect(() => read("get_host", { hostId: "hidden" })).toThrow("host_blocked");
  });

  it("목록은 내용 없이 읽을 메모가 있다고만 알린다", () => {
    const hosts = (read("list_hosts") as { items: Array<{ hostId: string; hasNotes?: true }> }).items;
    expect(hosts.filter((row) => row.hasNotes).map((row) => row.hostId).sort()).toEqual(["api", "web"]);
    const { groups } = read("list_groups") as { groups: Array<{ path: string; hasNotes?: true }> };
    expect(groups.filter((row) => row.hasNotes).map((row) => row.path)).toEqual(["prod", "prod/web"]);
    expect(JSON.stringify([hosts, groups])).not.toMatch(/nginx|금요일|막은/);
  });
});

describe("쓰기", () => {
  it("끝에 덧붙이고 한 부분을 바꾸며, 누가 고쳤는지 이력에 남긴다", async () => {
    const added = await save({ hostId: "web", append: "- 재시작: systemctl restart app" });
    const text = "- 로그: /var/log/app\n- 포트: 8080\n- 재시작: systemctl restart app";
    expect(notesOf("web")).toMatchObject({ host: { text } });
    expect(added.result).toEqual({ saved: true, length: text.length, maxLength: 10000 });
    expect(added.job).toMatchObject({
      change: "update",
      changes: [{ field: "notes", after: "- 재시작: systemctl restart app" }],
    });
    const changed = await save({ hostId: "web", oldText: "포트: 8080", newText: "포트: 9090" });
    expect(changed.job.changes).toEqual([{ field: "notes", before: "포트: 8080", after: "포트: 9090" }]);
    await save({ hostId: "web", oldText: "- 로그: /var/log/app\n", newText: "" });
    const { notes } = vaults.getHost("web")!;
    expect(notes).toMatchObject({ text: "- 포트: 9090\n- 재시작: systemctl restart app" });
    const log = vaults.personal.vault.list("changes").find((entry) => entry.recordId === "web") as unknown as ChangeLog;
    expect(log.changes.map((change) => change.by?.agent)).toEqual(["Codex", "Codex", "Codex"]);
    expect(log.changes[0].fields!.notes[1]).toEqual(notes);
  });

  it("그룹 메모는 경로로 고치고, 메모가 없던 호스트와 그룹에는 첫 메모를 쓴다", async () => {
    await save({ path: "prod", append: "점검은 새벽 2시입니다." });
    await save({ path: "path-only", append: "첫 그룹 메모" });
    const texts = Object.fromEntries(vaults.personal.groups.list().map((entry) => [entry.path, entry.notes?.text]));
    expect(texts).toMatchObject({
      prod: "배포는 금요일에 하지 않습니다.\n점검은 새벽 2시입니다.",
      "path-only": "첫 그룹 메모",
    });
    // 매번 확인 호스트도 메모는 그 메모의 스위치를 따른다.
    await save({ hostId: "asked", append: "첫 메모" });
    expect(notesOf("asked")).toMatchObject({ host: { text: "첫 메모", canEdit: true } });
  });

  it("수정 허용을 끈 메모, 막은 대상, 없는 대상은 고치지 못한다", async () => {
    expect(await refused({ hostId: "api", append: "x" })).toMatchObject({ message: "permission_denied" });
    expect(await refused({ path: "prod/web", append: "x" })).toMatchObject({ message: "permission_denied" });
    expect(await refused({ hostId: "hidden", append: "x" })).toMatchObject({ message: "host_blocked" });
    expect(await refused({ path: "secret", append: "x" })).toMatchObject({ message: "host_blocked" });
    expect(await refused({ hostId: "gone", append: "x" })).toMatchObject({ message: "host_unavailable" });
    expect(await refused({ path: "gone", append: "x" })).toMatchObject({ message: "not_found" });
    expect(notesOf("api")).toMatchObject({ host: { text: "" } });
    expect(notesOf("web")).toMatchObject({ groups: [{ text: "nginx 뒤에 있습니다." }, {}] });
  });

  it("바꿀 부분이 없거나 여럿이면, 또는 한도를 넘으면 저장하지 않고 이유를 알린다", async () => {
    const field = (error: unknown) => (error as { detail: { field: string; message: string } }).detail;
    expect(field(await refused({ hostId: "web", oldText: "없는 글", newText: "x" }))).toMatchObject({
      field: "oldText",
      message: expect.stringContaining("is not in these notes"),
    });
    expect(field(await refused({ hostId: "web", oldText: "- ", newText: "* " }))).toMatchObject({
      field: "oldText",
      message: expect.stringContaining("more than once"),
    });
    expect(field(await refused({ hostId: "web", append: "가".repeat(9990) }))).toMatchObject({
      field: "append",
      message: expect.stringContaining("10000"),
    });
    expect(notesOf("web")).toMatchObject({ host: { text: "- 로그: /var/log/app\n- 포트: 8080" } });
  });

  it("인자는 대상 하나와, 덧붙일 글이나 바꿀 두 글이다", () => {
    const problem = (args: Partial<Args>) => {
      try {
        validate("save_notes", { requestId: "r", ...args } as Args);
      } catch (error) {
        return (error as { detail: { message: string } }).detail.message;
      }
      return null;
    };
    expect(problem({ hostId: "web", append: "x" })).toBeNull();
    expect(problem({ path: "prod", vaultId: "personal", oldText: "x", newText: "" })).toBeNull();
    expect(problem({ append: "x" })).toContain("exactly one of hostId and path");
    expect(problem({ hostId: "web", path: "prod", append: "x" })).toContain("exactly one of hostId and path");
    for (const args of [{}, { oldText: "x" }, { newText: "x" }, { append: "x", newText: "y" }, { append: "x", oldText: "x", newText: "y" }])
      expect(problem({ hostId: "web", ...args })).toContain("either append, or oldText and newText");
    expect(problem({ hostId: "web", append: "가".repeat(10001) })).toContain("at most 10000 characters");
    expect(problem({ hostId: "web", append: "x", agentEdit: true } as never)).toContain("not an argument");
  });
});
