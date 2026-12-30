import { isMcpHostAccess, mcpHostRuleId, normalizeMcpHostRuleRecord, type McpHostAccess, type McpHostRuleRecord, type McpHostRuleTarget } from "../../mcp-host-access";
import { isTerminalThemeId, PERSONAL_HISTORY_SETTINGS_ID, type GlobalTerminalThemeId, type PersonalHistorySettingsRecord } from "../../models";
import type { Vault } from "../vault";

const THEME_ID = "global-terminal";

/** 계정을 따라다니는 설정. 개인 볼트에만 있다. 고른 적이 없으면 기록이 없다. */
export class AccountSettings {
  constructor(private readonly vault: Vault) {}

  get terminalTheme(): GlobalTerminalThemeId {
    const theme = this.vault.get("preferences", THEME_ID)?.globalTerminalThemeId;
    return isTerminalThemeId(theme) ? theme : "system";
  }

  setTerminalTheme(globalTerminalThemeId: GlobalTerminalThemeId): void {
    if (globalTerminalThemeId !== this.terminalTheme) {
      const current = this.vault.get("preferences", THEME_ID);
      this.vault.put("preferences", THEME_ID, { ...current, id: THEME_ID, globalTerminalThemeId });
    }
  }

  /** 기록·리플레이 동기화. 고른 적이 없으면 null. */
  get history(): PersonalHistorySettingsRecord | null {
    const settings = this.vault.get("historySettings", PERSONAL_HISTORY_SETTINGS_ID);
    if (typeof settings?.enabled !== "boolean") {
      return null;
    }
    const excluded = Array.isArray(settings.excludedDeviceIds) ? settings.excludedDeviceIds : [];
    return {
      id: PERSONAL_HISTORY_SETTINGS_ID,
      enabled: settings.enabled,
      excludedDeviceIds: excluded.filter((id): id is string => typeof id === "string" && id !== ""),
      updatedAt: String(settings.updatedAt),
    };
  }

  setHistory(settings: Pick<PersonalHistorySettingsRecord, "enabled" | "excludedDeviceIds">): void {
    const current = this.vault.get("historySettings", PERSONAL_HISTORY_SETTINGS_ID);
    this.vault.put("historySettings", PERSONAL_HISTORY_SETTINGS_ID, { ...current, id: PERSONAL_HISTORY_SETTINGS_ID, ...settings });
  }

  /** 에이전트에게 정해 준 호스트 권한. 정하지 않은 호스트는 없다. */
  get mcpHostRules(): McpHostRuleRecord[] {
    return this.vault.list("mcpHostRules").flatMap((rule) => normalizeMcpHostRuleRecord(rule) ?? []);
  }

  /** access 가 null 이면 규칙을 지운다 — 그 대상은 위 그룹을 따른다. */
  setMcpHostRule(target: McpHostRuleTarget, targetId: string, access: McpHostAccess | null): void {
    const id = mcpHostRuleId(target, targetId);
    const current = this.vault.get("mcpHostRules", id);
    this.vault.put("mcpHostRules", id, isMcpHostAccess(access) ? { ...current, id, target, targetId, access } : null);
  }
}
