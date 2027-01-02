import { describe, expect, it, vi } from "vitest";
import type { ChangeLog } from "@shared";
import { setChangeAuthor, setVaultsSaved } from "../vault-history";
import { addTeam, seed, sshHost, vaultsWith } from "../vaults.test-support";

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => unknown>() }));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler) },
}));

import { handleSave } from "./handle-save";

const call = (...args: unknown[]) => handlers.get("save")!({ sender: "window" }, ...args);

describe("handleSave", () => {
  it("받은 인자로 저장하고 결과를 돌려준다", async () => {
    const save = vi.fn((_event: unknown, id: string, favorite: boolean) => ({ id, favorite }));
    handleSave("save", save);
    await expect(call("h1", true)).resolves.toEqual({ id: "h1", favorite: true });
    expect(save).toHaveBeenCalledWith({ sender: "window" }, "h1", true);
  });

  // 호스트와 그 비밀번호처럼 여러 번 쓰는 저장도 이력에는 한 번의 저장으로 보인다.
  it("한 번 부른 것은 이력에 한 묶음이고, 누가 했는지 남는다", async () => {
    setChangeAuthor(() => ({ email: "me@example.test" }));
    const { personal } = vaultsWith({ hosts: [sshHost("a"), sshHost("b")] });
    handleSave("save", async (_event, username: string) => {
      personal.hosts.setLoginUsername("a", username);
      await Promise.resolve();
      personal.hosts.setLoginUsername("b", username);
    });
    await call("bob");
    personal.hosts.setLoginUsername("a", "carol");
    const lines = personal.vault.list("changes") as unknown as ChangeLog[];
    const [a, b] = ["a", "b"].map((id) => lines.find(({ recordId }) => recordId === id)!.changes);
    expect(b).toHaveLength(1);
    expect(a.map(({ set }) => set === b[0].set)).toEqual([false, true]);
    expect(b[0].by).toMatchObject({ email: "me@example.test" });
    setChangeAuthor(() => undefined);
  });

  it("고칠 수 없는 팀이면 알아들을 글로 알리고, 다른 오류는 그대로 낸다", async () => {
    const vaults = vaultsWith();
    const team = addTeam(vaults, "team-1");
    seed(team, { hosts: [sshHost("t")] });
    vaults.putTeam({ id: "team-1", name: "팀", role: "viewer", wrappedTeamDek: null });
    handleSave("save", () => team.hosts.remove("t"));
    await expect(call()).rejects.toThrow("읽기 전용 팀입니다. 이 팀의 것은 고칠 수 없습니다.");
    handleSave("save", () => Promise.reject(new Error("그대로")));
    await expect(call()).rejects.toThrow("그대로");
  });

  it("고친 것이 파일에 적힌 뒤에 답한다. 적지 못하면 알린다", async () => {
    const steps: string[] = [];
    setVaultsSaved(async () => void steps.push("적음"));
    handleSave("save", () => steps.push("고침"));
    await call();
    expect(steps).toEqual(["고침", "적음"]);
    setVaultsSaved(() => Promise.reject(new Error("디스크가 꽉 찼다")));
    await expect(call()).rejects.toThrow("디스크가 꽉 찼다");
    setVaultsSaved(async () => undefined);
  });

  it("이름이 겹친 그룹은 화면에 보일 말로 알린다", async () => {
    const { personal } = vaultsWith();
    handleSave("save", (_event, id: string) => personal.groups.create(id, "Prod", null));
    await call("g1");
    await expect(call("g2")).rejects.toThrow("같은 이름의 그룹이 이미 있습니다.");
  });
});
