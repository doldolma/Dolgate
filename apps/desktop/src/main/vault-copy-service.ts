import {
  PERSONAL_VAULT_ID,
  type VaultCopyCounts,
  type VaultCopyRequest,
  type VaultCopyResult,
  type VaultKindName,
  type VaultScope,
  type VaultSet,
} from "@shared";
import { t } from "./i18n";
import { planVaultCopy, type VaultCopyPlan } from "./vault-copy";
import { listVault } from "./vault-listing";

export interface VaultCopyServiceDeps {
  vaults: VaultSet;
  /** 쓴 뒤에 부른다 — 기록을 남긴다. */
  onCopied: (copied: { request: VaultCopyRequest; counts: VaultCopyCounts }) => void;
}

/** 볼트 사이 복사(개인 ↔ 팀). 계획은 vault-copy.ts 가 세우고, 여기서 대상 볼트에 한 번에 쓴다. */
export class VaultCopyService {
  constructor(private readonly deps: VaultCopyServiceDeps) {}

  /** 무엇이 몇 개 오는지. 쓰지 않는다. */
  preview(request: VaultCopyRequest): VaultCopyCounts {
    return this.plan(request).counts;
  }

  copy(request: VaultCopyRequest): VaultCopyResult {
    const plan = this.plan(request);
    writePlan(this.scopeOf(request.targetVaultId), plan);
    this.deps.onCopied({ request, counts: plan.counts });
    return { hostIds: plan.hostIdMap, workspaceIds: plan.workspaceIdMap, counts: plan.counts };
  }

  private plan(request: VaultCopyRequest): VaultCopyPlan {
    if (request.sourceVaultId === request.targetVaultId) {
      throw new Error("vault copy needs two different vaults");
    }
    const source = this.scopeOf(request.sourceVaultId);
    return planVaultCopy(listVault(source), listVault(this.scopeOf(request.targetVaultId)), request.selection, {
      targetGroupPath: request.targetGroupPath ?? null,
      targetIsTeam: request.targetVaultId !== PERSONAL_VAULT_ID,
      shareSecrets: request.shareSecrets !== false,
      sourceMyCredentials: source.mine,
    });
  }

  private scopeOf(vaultId: string): VaultScope {
    const scope = this.deps.vaults.getScope(vaultId);
    if (!scope) {
      throw new Error(t("teams.notOnDevice"));
    }
    return scope;
  }
}

/** 새 id 라 있던 것과 겹치지 않는다. 팀이면 복사한 사람의 값과 열쇠는 내 칸과 이 기기에 둔다. */
function writePlan({ vault, awsProfiles, tailnets, mine, local }: VaultScope, plan: VaultCopyPlan): void {
  const add = (kind: VaultKindName, records: ReadonlyArray<{ id: string }>) =>
    records.forEach((record) => vault.put(kind, record.id, record));
  vault.batch(() => {
    add("groups", plan.groups);
    add("hosts", plan.hosts);
    add("knownHosts", plan.knownHosts);
    add("portForwards", plan.portForwards);
    add("dnsOverrides", plan.dnsOverrides);
    add("snippets", plan.snippets);
    add("workspaces", plan.savedWorkspaces);
    plan.secrets.forEach((secret) => vault.put("secrets", secret.secretRef, secret));
    plan.awsProfiles.forEach((profile) => awsProfiles.save(profile));
    plan.tailnets.forEach(({ authKey, ...tailnet }) => tailnets.save(tailnet, authKey));
  });
  for (const { hostId, favorite, agentForwarding, terminalThemeId } of plan.memberValues) {
    mine!.setHostValues(hostId, { favorite, agentForwarding });
    local.set("hostTheme", hostId, terminalThemeId);
  }
  plan.memberCredentials.hostCredentials.forEach(({ id, credentials }) => mine!.setCredentials(id, credentials));
}
