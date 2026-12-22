import {
  getParentGroupPath,
  hostRecordToDraft,
  isGroupWithinPath,
  isSshHostRecord,
  normalizeGroupPath,
  rebaseGroupPath,
  stripRemovedGroupSegment,
} from "@shared";
import type { GroupRemoveMode, HostDraft, HostRecord, HostSecretInput } from "@shared";

/**
 * 저장된 호스트를 수정용 입력으로(복제·그룹 이동 등). 공용 변환을 쓴다 — 필드를 나열해 옮기던 때는 새 필드를 빠뜨려
 * 그 동작에서 설정이 조용히 사라졌다(@shared 의 hostRecordToDraft).
 */
export function toHostDraft(record: HostRecord, label: string): HostDraft {
  return hostRecordToDraft(record, label);
}

export function findSshHostMissingUsername(
  hosts: HostRecord[],
  hostId: string,
): Extract<HostRecord, { kind: "ssh" }> | null {
  const host = hosts.find((item) => item.id === hostId);
  return host && isSshHostRecord(host) && !host.username.trim() ? host : null;
}

export function getDuplicateHostBaseLabel(label: string): string {
  const match = label.match(/^(.*?)(?: Copy(?: (\d+))?)?$/);
  const base = match?.[1]?.trim();
  return base && base.length > 0 ? base : label;
}

export function buildDuplicateHostLabel(
  record: HostRecord,
  hosts: HostRecord[],
): string {
  const baseLabel = getDuplicateHostBaseLabel(record.label);
  const groupPath = normalizeGroupPath(record.groupName);
  const labelsInGroup = new Set(
    hosts
      .filter((host) => normalizeGroupPath(host.groupName) === groupPath)
      .map((host) => host.label),
  );

  const firstCopyLabel = `${baseLabel} Copy`;
  if (!labelsInGroup.has(firstCopyLabel)) {
    return firstCopyLabel;
  }

  let suffix = 2;
  while (labelsInGroup.has(`${baseLabel} Copy ${suffix}`)) {
    suffix += 1;
  }
  return `${baseLabel} Copy ${suffix}`;
}

export function normalizeTagValue(tag: string): string {
  return tag.trim().toLocaleLowerCase();
}

export function matchesSelectedTags(
  host: HostRecord,
  selectedTags: string[],
): boolean {
  if (selectedTags.length === 0) {
    return true;
  }
  const hostTags = host.tags ?? [];
  if (hostTags.length === 0) {
    return false;
  }
  const normalizedHostTags = new Set(hostTags.map(normalizeTagValue));
  return selectedTags.some((tag) =>
    normalizedHostTags.has(normalizeTagValue(tag)),
  );
}

export function hasProvidedSecrets(secrets?: HostSecretInput): boolean {
  return Boolean(
    secrets?.password || secrets?.passphrase || secrets?.privateKeyPem,
  );
}

export function parentPath(targetPath: string): string {
  if (!targetPath || targetPath === "/") {
    return targetPath || "/";
  }
  const normalized =
    targetPath.length > 1 && targetPath.endsWith("/")
      ? targetPath.slice(0, -1)
      : targetPath;
  const index = normalized.lastIndexOf("/");
  if (index <= 0) {
    return "/";
  }
  return normalized.slice(0, index) || "/";
}

export function resolveCurrentGroupPathAfterGroupRemoval(
  currentGroupPath: string | null,
  removedGroupPath: string,
  mode: GroupRemoveMode,
): string | null {
  const normalizedCurrentPath = normalizeGroupPath(currentGroupPath);
  const normalizedRemovedPath = normalizeGroupPath(removedGroupPath);
  if (
    !normalizedCurrentPath ||
    !normalizedRemovedPath ||
    !isGroupWithinPath(normalizedCurrentPath, normalizedRemovedPath)
  ) {
    return normalizedCurrentPath;
  }

  if (mode === "delete-subtree") {
    return getParentGroupPath(normalizedRemovedPath);
  }

  return stripRemovedGroupSegment(normalizedCurrentPath, normalizedRemovedPath);
}

export function resolveCurrentGroupPathAfterGroupMutation(
  currentGroupPath: string | null,
  previousGroupPath: string,
  nextGroupPath: string,
): string | null {
  return rebaseGroupPath(currentGroupPath, previousGroupPath, nextGroupPath);
}
