import { beforeEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../common/ipc-channels";

const electronMocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (...args: unknown[]) => unknown) => {
        electronMocks.handlers.set(channel, handler);
      },
    ),
  },
}));

import { registerSavedWorkspacesIpcHandlers } from "./saved-workspaces";
import type { VaultScope } from "@shared";
import { addTeam, createTestVaults, seed, sshHost } from "../vaults.test-support";

let nodes = 0;
const node = (value: object) => ({ id: `node-${(nodes += 1)}`, ...value });
const leaf = (hostId: string | null) =>
  node({ kind: "leaf", target: hostId ? { kind: "host", hostId, label: hostId } : { kind: "local", label: "Local" } });
const split = (first: object, second: object) => node({ kind: "split", axis: "horizontal", ratio: 0.5, first, second });

function setup() {
  const vaults = createTestVaults();
  const [team, other] = [addTeam(vaults, "team-1"), addTeam(vaults, "team-2")];
  seed(vaults.personal, { hosts: [sshHost("p1")] });
  seed(team, { hosts: [sshHost("t1"), sshHost("t2")] });
  seed(other, { hosts: [sshHost("o1")] });
  const emitWorkspaceChanged = vi.fn();
  registerSavedWorkspacesIpcHandlers({ vaults, emitWorkspaceChanged } as never);
  const sender = { id: 7 };
  const call = (channel: string, ...args: unknown[]) => electronMocks.handlers.get(channel)?.({ sender }, ...args);
  const names = (scope: VaultScope) => scope.workspaces.list().map(({ name }) => name);
  return { vaults, personal: vaults.personal, team, other, emitWorkspaceChanged, sender, call, names };
}

describe("saved workspace IPC", () => {
  beforeEach(() => {
    electronMocks.handlers.clear();
  });

  it("renames, moves, stars and removes a Workspace in the vault it lives in", async () => {
    const { personal, team, call } = setup();
    for (const scope of [personal, team]) {
      const { id } = scope.workspaces.create({ name: "W", root: split(leaf(null), leaf(null)) as never });
      await expect(call(ipcChannels.savedWorkspaces.rename, id, "Deploy")).resolves.toMatchObject({ id, name: "Deploy" });
      await expect(call(ipcChannels.savedWorkspaces.moveToGroup, id, "Clients")).resolves.toMatchObject({ groupName: "Clients" });
      await expect(call(ipcChannels.savedWorkspaces.setFavorite, id, true)).resolves.toMatchObject({ favorite: true });
      expect(((await call(ipcChannels.savedWorkspaces.list)) as Array<{ id: string }>).map((record) => record.id)).toEqual([id]);
      await call(ipcChannels.savedWorkspaces.remove, id);
      expect(scope.workspaces.list()).toEqual([]);
    }
  });

  // 알리지 않던 동안 다른 창은 지운 카드를 계속 보여주고, 거기서 이름을 바꾸면 "Saved workspace not found" 로 거절했다.
  it("모든 변경을 다른 창에 알린다. 목록 조회는 알리지 않는다", async () => {
    const { call, emitWorkspaceChanged, sender } = setup();
    const { id } = (await call(ipcChannels.savedWorkspaces.create, { name: "W", root: split(leaf(null), leaf(null)) })) as { id: string };
    await call(ipcChannels.savedWorkspaces.rename, id, "W2");
    await call(ipcChannels.savedWorkspaces.moveToGroup, id, "Clients");
    await call(ipcChannels.savedWorkspaces.setFavorite, id, true);
    await call(ipcChannels.savedWorkspaces.touchOpened, id);
    await call(ipcChannels.savedWorkspaces.remove, id);
    await call(ipcChannels.savedWorkspaces.list);
    // 보낸 창은 이미 자기 store 를 고쳤으므로 제외한다.
    expect(emitWorkspaceChanged.mock.calls).toEqual(Array.from({ length: 6 }, () => [sender]));
  });

  // 새 워크스페이스는 창의 호스트가 든 볼트에 만든다. 섞이면 저장하지 않는다.
  describe("creating a Workspace", () => {
    const openCreate = () => {
      const opened = setup();
      const create = (root: object, vaultId?: string) => opened.call(ipcChannels.savedWorkspaces.create, { name: "W", root }, vaultId);
      return { ...opened, create };
    };

    it("goes to the vault of its panes' hosts — local panes don't count", async () => {
      const { personal, team, names, create } = openCreate();
      await create(split(leaf("t1"), split(leaf(null), leaf("t2"))));
      expect([names(personal), names(team)]).toEqual([[], ["W"]]);
      await create(split(leaf("p1"), leaf(null)));
      expect([names(personal), names(team)]).toEqual([["W"], ["W"]]);
    });

    it("refuses personal and team hosts together, and two teams together", async () => {
      const { personal, team, other, names, create } = openCreate();
      await expect(create(split(leaf("p1"), leaf("t1")))).rejects.toThrow("개인 호스트와 팀 호스트가 섞여 있어");
      await expect(create(split(leaf("t1"), leaf("o1")))).rejects.toThrow("여러 팀의 호스트가 섞여 있어");
      expect([personal, team, other].map(names)).toEqual([[], [], []]);
    });

    // 복제는 원본 볼트를 넘긴다 — 로컬 창만 있거나 호스트가 지워졌어도 원본 볼트에 남는다.
    it("uses the given vault when no pane names a host that still exists, and refuses a different one", async () => {
      const { personal, team, names, create } = openCreate();
      await create(split(leaf(null), leaf("gone")), "team-1");
      await create(split(leaf("t2"), leaf(null)), "team-1");
      expect(names(team)).toEqual(["W", "W"]);
      await expect(create(split(leaf("p1"), leaf(null)), "team-1")).rejects.toThrow("개인 호스트와 팀 호스트가 섞여 있어");
      await expect(create(split(leaf(null), leaf(null)), "team-gone")).rejects.toThrow("이 기기에 없는 팀입니다.");
      expect(names(personal)).toEqual([]);
    });
  });
});
