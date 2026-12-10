import { randomUUID } from "node:crypto";
import type { GroupRecord, HostDraft, HostRecord, HostSecretInput } from "@shared";
import type { GroupRepository, HostRepository } from "../database";
import { PERSONAL_VAULT_ID } from "../vault-root";
import type { MainIpcContext } from "./context";

/** 가져온 비밀번호·SSH 키를 둔 자리. */
export interface ImportedSecret {
  secretRef: string | null;
}

/**
 * 가져오기(Termius·OpenSSH·Xshell)가 쓰는 볼트 — 그룹·비밀값·호스트를 만든다. 가져오기는 개인 볼트로만 한다: 팀에는 가져온
 * 뒤 공유(볼트로 복사)한다. 창이 깔끔하고, 팀으로 바로 쓰는 갈래의 결함 자리가 없어진다(2026-11-25 사용자 결정).
 */
export interface ImportTarget {
  readonly vaultId: string;
  listGroupPaths(): string[];
  createGroup(name: string, parentPath: string | null): GroupRecord;
  persistSecret(label: string, secrets: HostSecretInput): Promise<ImportedSecret | null>;
  createHost(id: string, draft: HostDraft, secret: ImportedSecret | null): HostRecord;
}

/** 개인 볼트 — 지금까지와 같은 저장소 쓰기. */
export function createPersonalImportTarget(deps: {
  groups: Pick<GroupRepository, "list" | "create">;
  hosts: Pick<HostRepository, "create">;
  persistSecret: (label: string, secrets: HostSecretInput) => Promise<string | null>;
}): ImportTarget {
  return {
    vaultId: PERSONAL_VAULT_ID,
    listGroupPaths: () => deps.groups.list().map((group) => group.path),
    createGroup: (name, parentPath) => deps.groups.create(randomUUID(), name, parentPath),
    persistSecret: async (label, secrets) => {
      const secretRef = await deps.persistSecret(label, secrets);
      return secretRef ? { secretRef } : null;
    },
    createHost: (id, draft, secret) => deps.hosts.create(id, draft, secret?.secretRef ?? null),
  };
}

/** 가져오기가 쓰는 곳 — 개인 볼트. */
export function personalImportTarget(
  ctx: Pick<MainIpcContext, "groups" | "hosts" | "persistImportedSecret">,
): ImportTarget {
  return createPersonalImportTarget({
    groups: ctx.groups,
    hosts: ctx.hosts,
    persistSecret: ctx.persistImportedSecret,
  });
}
