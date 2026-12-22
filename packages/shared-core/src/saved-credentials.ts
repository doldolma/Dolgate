import { getHostSecretRef } from './models';
import type { HostDraft, HostRecord, SecretMetadataRecord } from './models';

// 저장된 자격증명(비밀번호·키)의 규칙. 화면(호스트 폼·호스트 삭제 창)과 MCP 가 같이 쓴다.

/**
 * 이 호스트 입력에 걸 수 있는 저장된 자격증명인지 — 호스트 폼의 '저장된 인증 정보' 목록에 나오는 것.
 *
 * SSH 는 인증 방식에 필요한 것이 있어야 한다: 비밀번호 인증은 비밀번호, 인증서 인증은 키와 인증서, 그 밖은 키.
 * RDP 자격증명은 나오지 않는다 — 계정이 자격증명에 딸려 있어 SSH 로는 쓸 수 없다. kind 가 없는 항목은 SSH 용이다
 * (이 필드가 생기기 전에 만든 것들이다).
 *
 * RDP·VNC 는 그 종류의 것 중 비밀번호가 있는 것만 쓴다. VNC 비밀번호는 8자만 유효해서 다른 프로토콜 것과 섞지 않는다.
 */
export function canUseSavedCredential(draft: HostDraft, entry: SecretMetadataRecord): boolean {
  if (draft.kind === 'ssh') {
    if (entry.kind === 'rdp') {
      return false;
    }
    if (draft.authType === 'password') {
      return entry.hasPassword;
    }
    if (draft.authType === 'certificate') {
      return entry.hasManagedPrivateKey && entry.hasCertificate;
    }
    return entry.hasManagedPrivateKey;
  }
  if (draft.kind === 'rdp' || draft.kind === 'vnc') {
    return entry.kind === draft.kind && entry.hasPassword;
  }
  return false;
}

/**
 * 호스트를 지운 뒤 더 이상 쓰는 호스트가 없게 되는 저장된 자격증명(지운 호스트가 쓰던 것 중). 호스트 삭제 창의
 * '함께 삭제'와 MCP 의 호스트 삭제가 같이 쓴다. hosts 는 지우기 전의 호스트 전부, keychainEntries 는 저장된 자격증명이다.
 */
export function getUnusedSavedCredentialsAfterHostDeletion(
  hosts: readonly HostRecord[],
  keychainEntries: readonly SecretMetadataRecord[],
  hostIds: readonly string[],
): string[] {
  if (hostIds.length === 0) {
    return [];
  }

  const removedHostIds = new Set(hostIds);
  const availableSecretRefs = new Set(
    keychainEntries.map((entry) => entry.secretRef),
  );

  const candidateSecretRefs = new Set<string>();
  const remainingUsageCounts = new Map<string, number>();

  for (const host of hosts) {
    const secretRef = getHostSecretRef(host);
    if (!secretRef || !availableSecretRefs.has(secretRef)) {
      continue;
    }

    if (removedHostIds.has(host.id)) {
      candidateSecretRefs.add(secretRef);
      continue;
    }

    remainingUsageCounts.set(secretRef, (remainingUsageCounts.get(secretRef) ?? 0) + 1);
  }

  return [...candidateSecretRefs].filter(
    (secretRef) => (remainingUsageCounts.get(secretRef) ?? 0) === 0,
  );
}
