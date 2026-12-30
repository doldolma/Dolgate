import { describe, expect, it, vi } from "vitest";
import type { HostDraft, HostSecretInput } from "@shared";
import { vaultsWith } from "../vaults.test-support";
import { personalImportTarget } from "./import-target";

// 가져오기(Termius·OpenSSH·Xshell)는 개인 볼트로만 쓴다 — 팀에는 가져온 뒤 공유한다(2026-11-25 사용자 결정).

const draft: HostDraft = {
  kind: "ssh",
  label: "web",
  groupName: "Prod",
  tags: [],
  terminalThemeId: null,
  hostname: "web.example.test",
  port: 22,
  username: "deploy",
  authType: "privateKey",
};

describe("personalImportTarget", () => {
  it("writes groups, the secret and hosts into your own vault", async () => {
    const vaults = vaultsWith({ groups: [{ id: "g", name: "Mine", path: "Mine" }] }, { "team-1": {} });
    const persistImportedSecret = vi.fn(async (_label: string, _secrets: HostSecretInput): Promise<string | null> => "secret:personal");
    const target = personalImportTarget({ vaults, persistImportedSecret });

    expect(target.vaultId).toBe("personal");
    expect(target.listGroupPaths()).toEqual(["Mine"]);
    target.createGroup("Web", "Mine");
    expect(target.listGroupPaths()).toEqual(["Mine", "Mine/Web"]);
    const secret = await target.persistSecret("OpenSSH web", { privateKeyPem: "KEY" });
    expect(persistImportedSecret).toHaveBeenCalledWith("OpenSSH web", { privateKeyPem: "KEY" });
    expect(secret).toEqual({ secretRef: "secret:personal" });
    target.createHost("host-1", draft, secret);
    expect(vaults.personal.hosts.getById("host-1")).toMatchObject({ label: "web", groupName: "Prod", secretRef: "secret:personal" });
    expect([...vaults.getScope("team-1")!.vault.stored()]).toEqual([]);
  });

  it("makes no secret when nothing was stored", async () => {
    const vaults = vaultsWith();
    const target = personalImportTarget({ vaults, persistImportedSecret: async () => null });
    const secret = await target.persistSecret("OpenSSH web", {});
    expect(secret).toBeNull();
    target.createHost("host-1", draft, secret);
    expect(vaults.personal.hosts.getById("host-1")).toMatchObject({ secretRef: null });
  });
});
