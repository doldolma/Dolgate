import { newId, PERSONAL_VAULT_ID, type GroupRecord, type HostDraft, type HostRecord, type HostSecretInput, type VaultSet } from "@shared";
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

/** 가져오기가 쓰는 곳 — 개인 볼트. */
export function personalImportTarget({
  vaults,
  persistImportedSecret,
}: Pick<MainIpcContext, "persistImportedSecret"> & { vaults: Pick<VaultSet, "personal"> }): ImportTarget {
  const { groups, hosts } = vaults.personal;
  return {
    vaultId: PERSONAL_VAULT_ID,
    listGroupPaths: () => groups.list().map((group) => group.path),
    createGroup: (name, parentPath) => groups.create(newId(), name, parentPath),
    persistSecret: async (label, secrets) => {
      const secretRef = await persistImportedSecret(label, secrets);
      return secretRef ? { secretRef } : null;
    },
    createHost: (id, draft, secret) => hosts.create(id, draft, secret?.secretRef),
  };
}
