import { PERSONAL_VAULT_ID, type VaultScope, type VaultSet } from "@shared";

/**
 * 설정 화면이 골라 읽는 볼트(AWS Profiles·Tailscale·Saved Credentials·known hosts). 고르지 않았으면 개인이다. 이 기기에 없는 팀이면
 * null 이고 빈 목록을 돌려준다(화면이 막 빠진 팀을 아직 들고 있을 수 있다).
 */
export function resolveListedVault(vaults: VaultSet, vaultId: string | null | undefined): VaultScope | null {
  return vaults.getScope(vaultId ?? PERSONAL_VAULT_ID);
}
