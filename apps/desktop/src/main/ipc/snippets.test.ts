import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../common/ipc-channels";
import type { VaultScope } from "@shared";
import { addTeam, createTestVaults, seed, sshHost } from "../vaults.test-support";
import { registerSnippetsIpcHandlers } from "./snippets";

const electronMocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      electronMocks.handlers.set(channel, handler);
    }),
  },
}));

// 스니펫은 그것이 든 볼트로 쓴다. 목록은 모든 볼트 것이다.
function setup() {
  const vaults = createTestVaults();
  const startup = (id: string, snippetId: string) => sshHost(id, { startupCommand: { type: "snippet", snippetId } });
  seed(vaults.personal, { snippets: [{ id: "snip-p", label: "가", command: "echo p" }], hosts: [startup("host-p", "snip-p")] });
  const team = addTeam(vaults, "team-1");
  seed(team, { snippets: [{ id: "snip-t", label: "나", command: "echo t" }], hosts: [startup("host-t", "snip-t")] });
  registerSnippetsIpcHandlers({ vaults } as never);
  const call = (channel: string, ...args: unknown[]) => electronMocks.handlers.get(channel)?.({}, ...args);
  return { vaults, personal: vaults.personal, team, call };
}

describe("registerSnippetsIpcHandlers", () => {
  beforeEach(() => {
    electronMocks.handlers.clear();
  });

  it("lists every vault's snippets", async () => {
    const { call } = setup();
    const listed = (await call(ipcChannels.snippets.list)) as Array<{ id: string }>;
    expect(listed.map((snippet) => snippet.id)).toEqual(["snip-p", "snip-t"]);
  });

  it("creates in the vault the screen picked, or the personal vault", async () => {
    const { personal, team, call } = setup();
    const draft = { label: "Restart", command: "systemctl restart app" };
    const has = (scope: VaultScope) => scope.snippets.list().some(({ label }) => label === "Restart");

    await call(ipcChannels.snippets.create, draft, "team-1");
    expect([has(personal), has(team)]).toEqual([false, true]);
    await call(ipcChannels.snippets.create, draft);
    expect(has(personal)).toBe(true);
    await expect(call(ipcChannels.snippets.create, draft, "team-gone")).rejects.toThrow("이 기기에 없는 팀입니다.");
  });

  it("updates and removes a team snippet in the team vault, freeing that vault's startup commands", async () => {
    const { personal, team, call } = setup();

    // 폼을 열어 둔 사이 다른 기기가 고친 칸은 남는다.
    const opened = team.snippets.getById("snip-t")!;
    team.snippets.update("snip-t", { ...opened, keyword: "kw" });
    await call(ipcChannels.snippets.update, "snip-t", { label: "x", command: opened.command, keyword: null }, opened);
    expect(team.snippets.getById("snip-t")).toMatchObject({ label: "x", command: "echo t", keyword: "kw" });

    await call(ipcChannels.snippets.remove, "snip-t");
    expect(team.snippets.list()).toEqual([]);
    expect(team.hosts.getById("host-t")).toMatchObject({ startupCommand: null });
    expect(personal.hosts.getById("host-p")).toMatchObject({ startupCommand: { snippetId: "snip-p" } });

    await call(ipcChannels.snippets.remove, "snip-p");
    expect(personal.snippets.list()).toEqual([]);
    expect(personal.hosts.getById("host-p")).toMatchObject({ startupCommand: null });
  });

  it("says a read-only team cannot be changed", async () => {
    const { vaults, team, call } = setup();
    vaults.putTeam({ id: "team-1", name: "팀", role: "viewer", wrappedTeamDek: null });
    await expect(call(ipcChannels.snippets.remove, "snip-t")).rejects.toThrow("읽기 전용 팀입니다.");
    expect(team.snippets.list()).toHaveLength(1);
  });
});
