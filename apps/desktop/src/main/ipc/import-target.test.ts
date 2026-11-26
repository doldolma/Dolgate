import { describe, expect, it, vi } from "vitest";
import type { GroupRecord, HostDraft, HostSecretInput } from "@shared";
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

function group(name: string, parentPath: string | null): GroupRecord {
  return {
    id: `group:${name}`,
    name,
    path: parentPath ? `${parentPath}/${name}` : name,
    parentPath,
  } as GroupRecord;
}

describe("personalImportTarget", () => {
  it("writes groups, the secret and hosts into your own vault", async () => {
    const ctx = {
      groups: {
        list: vi.fn(() => [group("Mine", null)]),
        create: vi.fn((_id: string, name: string, parent: string | null) => group(name, parent)),
      },
      hosts: { create: vi.fn((id: string, value: HostDraft, secretRef?: string | null) => ({ id, ...value, secretRef })) },
      persistImportedSecret: vi.fn(async (_label: string, _secrets: HostSecretInput) => "secret:personal"),
    };
    const target = personalImportTarget(ctx as never);

    expect(target.vaultId).toBe("personal");
    expect(target.listGroupPaths()).toEqual(["Mine"]);
    target.createGroup("Web", "Mine");
    expect(ctx.groups.create).toHaveBeenCalledWith(expect.any(String), "Web", "Mine");
    const secret = await target.persistSecret("OpenSSH web", { privateKeyPem: "KEY" });
    expect(ctx.persistImportedSecret).toHaveBeenCalledWith("OpenSSH web", { privateKeyPem: "KEY" });
    expect(secret).toEqual({ secretRef: "secret:personal" });
    target.createHost("host-1", draft, secret);
    expect(ctx.hosts.create).toHaveBeenCalledWith("host-1", draft, "secret:personal");
  });

  it("makes no secret when nothing was stored", async () => {
    const ctx = {
      groups: { list: vi.fn(() => []), create: vi.fn() },
      hosts: { create: vi.fn((id: string, value: HostDraft, secretRef?: string | null) => ({ id, ...value, secretRef })) },
      persistImportedSecret: vi.fn(async () => null),
    };
    const target = personalImportTarget(ctx as never);

    const secret = await target.persistSecret("OpenSSH web", {});
    expect(secret).toBeNull();
    target.createHost("host-1", draft, secret);
    expect(ctx.hosts.create).toHaveBeenCalledWith("host-1", draft, null);
  });
});
