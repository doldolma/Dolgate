import {
  normalizeTeamHostCredentials,
  normalizeTeamHostPrefsRecord,
  normalizeTeamWorkspacePrefsRecord,
  type TeamHostCredentials,
  type TeamHostPrefsRecord,
  type TeamWorkspacePrefsRecord,
} from "../../team-member-prefs";
import type { JsonObject } from "../json-merge";
import type { Vault } from "../vault";

type HostValues = Omit<TeamHostPrefsRecord, "id" | "updatedAt">;
type WorkspaceValues = Omit<TeamWorkspacePrefsRecord, "id" | "updatedAt">;

const NO_HOST_VALUES: HostValues = { favorite: null, agentForwarding: null, rdpCertificateFingerprint: null, knownHosts: [] };
const NO_WORKSPACE_VALUES: WorkspaceValues = { favorite: false, lastOpenedAt: null };

/**
 * 팀 볼트에서 나만의 값 — 별표, agent forwarding, 내가 신뢰한 열쇠, 내 자격 증명. 팀 기록에 적으면 팀원 모두의 것이 되므로 내 개인
 * 열쇠로 잠근 볼트(내 칸)에 따로 둔다. 내 기기끼리만 맞춰진다.
 */
export class MyTeamValues {
  constructor(private readonly vault: Vault) {}

  get version(): number {
    return this.vault.version;
  }

  hostValues(hostId: string): HostValues {
    return normalizeTeamHostPrefsRecord(this.vault.get("hostPrefs", hostId)) ?? NO_HOST_VALUES;
  }

  /** 모든 호스트의 값. */
  allHostValues(): TeamHostPrefsRecord[] {
    return this.vault.list("hostPrefs").flatMap((values) => normalizeTeamHostPrefsRecord(values) ?? []);
  }

  setHostValues(hostId: string, values: Partial<HostValues>): void {
    this.set("hostPrefs", hostId, { ...this.hostValues(hostId), ...values });
  }

  workspaceValues(workspaceId: string): WorkspaceValues {
    return normalizeTeamWorkspacePrefsRecord(this.vault.get("workspacePrefs", workspaceId)) ?? NO_WORKSPACE_VALUES;
  }

  setWorkspaceValues(workspaceId: string, values: Partial<WorkspaceValues>): void {
    this.set("workspacePrefs", workspaceId, { ...this.workspaceValues(workspaceId), ...values });
  }

  /** 팀 호스트에 쓰는 내 자격 증명. 비운 칸은 팀 것을 쓴다. */
  credentials(hostId: string): TeamHostCredentials | null {
    return normalizeTeamHostCredentials(this.vault.get("hostCredentials", hostId)?.credentials);
  }

  setCredentials(hostId: string, credentials: TeamHostCredentials | null): void {
    const mine = normalizeTeamHostCredentials(credentials);
    if (mine) {
      this.set("hostCredentials", hostId, { credentials: mine });
    } else {
      this.vault.put("hostCredentials", hostId, null);
    }
  }

  private set(kind: string, id: string, values: object): void {
    const current: JsonObject | null = this.vault.get(kind, id);
    this.vault.put(kind, id, { ...current, id, ...values });
  }
}
