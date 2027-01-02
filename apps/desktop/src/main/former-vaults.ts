/*
 * 1.10.1 까지의 앱이 상태 파일(state.json) 하나에 두던 볼트를 새 자리로 옮긴다. 상태 파일의 것은 그대로 둔다 — 옛 앱으로 되돌려도 볼트가
 * 있다. 되돌렸다가 다시 올리면 그 사이 옛 앱에서 고친 것을 또 옮긴다.
 */
import {
  FormerRecords,
  normalizeTeamRole,
  type FormerPosition,
  type JsonObject,
  type LocalValueName,
  type TeamInfo,
  type VaultContents,
  type VaultSet,
} from "@shared";
import { decodeSecretFromStorage } from "./secret-store";
import { isCredentialRef, type StoredEncryptedValue } from "./state-storage";

type Sealed = StoredEncryptedValue;

interface FormerVault {
  data?: Record<string, JsonObject[] | undefined>;
  secure?: Record<string, Record<string, Sealed> | undefined>;
}

/** 옛 상태 파일에서 볼트에 관한 것. */
export interface FormerState extends FormerVault {
  settings?: { personalHistory?: JsonObject | null; mcpHostRules?: JsonObject[] };
  terminal?: { globalThemeId?: string; globalThemeUpdatedAt?: string };
  sync?: { position?: FormerPosition };
  teams?: Record<string, FormerTeam>;
}

interface FormerTeam extends FormerVault {
  info: Omit<TeamInfo, "id">;
  private?: {
    hostPrefs?: JsonObject[];
    workspacePrefs?: JsonObject[];
    hostCredentials?: Array<{ id: string; value: Sealed; updatedAt: string }>;
    syncOutbox?: JsonObject[];
  };
  local?: { terminalThemeByHostId?: Record<string, string>; tailnetLoginNameById?: Record<string, string> };
  sync?: { records?: FormerPosition; mine?: FormerPosition };
}

/** 상태 파일의 칸 이름 → 볼트의 종류. 비밀이 든 것(자격 증명·프로필·tailnet)은 따로 옮긴다. */
const PLAIN_KINDS: Readonly<Record<string, string>> = {
  groups: "groups",
  hosts: "hosts",
  knownHosts: "knownHosts",
  portForwards: "portForwards",
  dnsOverrides: "dnsOverrides",
  snippets: "snippets",
  savedWorkspaces: "workspaces",
};

async function open(sealed: Sealed | undefined): Promise<unknown> {
  const text = sealed && (await decodeSecretFromStorage(sealed));
  return text ? (JSON.parse(text) as unknown) : null;
}

/** 개인과 팀이 같은 모양이던 것. */
async function readVault({ data = {}, secure = {} }: FormerVault, records: FormerRecords, local: VaultContents["local"], isTeam: boolean): Promise<void> {
  const note = (name: LocalValueName, id: unknown, value: unknown) => typeof id === "string" && value && local.set(name, id, value);
  for (const [field, kind] of Object.entries(PLAIN_KINDS)) {
    data[field]?.forEach((record) => records.add(kind, record.id, kind === "workspaces" ? { ...record, lastOpenedAt: null } : record, record.updatedAt));
  }
  if (!isTeam) {
    data.savedWorkspaces?.forEach(({ id, lastOpenedAt }) => note("workspaceOpenedAt", id, lastOpenedAt));
    data.knownHosts?.forEach(({ id, lastSeenAt }) => note("knownHostSeenAt", id, lastSeenAt));
  }
  // 폰이 만든 자격 증명을 앱 비밀값의 자리에 두던 버전이 있다.
  for (const [secretRef, sealed] of Object.entries({ ...secure.appSecretsByAccount, ...secure.managedSecretsByRef })) {
    const secret = isCredentialRef(secretRef) && ((await open(sealed)) as JsonObject | null);
    if (secret) {
      records.add("secrets", secret.secretRef, secret, secret.updatedAt);
    }
  }
  for (const { id, name } of data.awsProfiles ?? []) {
    const payload = (await open(secure.managedAwsProfilesById?.[String(id)])) as JsonObject | null;
    if (!payload) {
      continue;
    }
    const { accessKeyId, secretAccessKey, ...settings } = payload;
    if (isTeam) {
      // 팀에는 사람의 열쇠를 올리지 않는다.
      note("awsKey", id, (accessKeyId || secretAccessKey) && { accessKeyId, secretAccessKey });
    }
    records.add("awsProfiles", id, { ...(isTeam ? settings : payload), name }, payload.updatedAt);
  }
  for (const record of data.tailnets ?? []) {
    const authKey = secure.tailnetAuthKeysById?.[String(record.id)];
    const text = authKey && (await decodeSecretFromStorage(authKey));
    if (isTeam) {
      note("tailnetAuthKey", record.id, text);
    }
    records.add("tailnets", record.id, isTeam || !text ? record : { ...record, authKey: text }, record.updatedAt);
  }
  for (const { sealed, ...line } of data.changes ?? []) {
    records.add("changes", line.id, sealed ? { ...line, changes: (await open(sealed as Sealed)) ?? [] } : line, line.updatedAt);
  }
  readDeletions(data.syncOutbox, records);
}

function readDeletions(deletions: JsonObject[] | undefined, records: FormerRecords): void {
  deletions?.forEach(({ kind, recordId, deletedAt }) => records.add(String(kind), recordId, null, deletedAt));
}

async function adoptTeam(vaults: VaultSet, id: string, former: FormerTeam): Promise<void> {
  vaults.putTeam({ ...former.info, id, role: normalizeTeamRole(former.info.role) });
  const { vault, mine, local } = vaults.getTeam(id)!;
  const team = new FormerRecords(former.sync?.records);
  await readVault(former, team, local, true);
  vault.adopt(team.list);
  Object.entries(former.local?.terminalThemeByHostId ?? {}).forEach(([hostId, theme]) => local.set("hostTheme", hostId, theme));
  Object.entries(former.local?.tailnetLoginNameById ?? {}).forEach(([tailnetId, name]) => local.set("tailnetLogin", tailnetId, name));

  const own = new FormerRecords(former.sync?.mine);
  former.private?.hostPrefs?.forEach((record) => own.add("hostPrefs", record.id, record, record.updatedAt));
  former.private?.workspacePrefs?.forEach((record) => own.add("workspacePrefs", record.id, record, record.updatedAt));
  for (const { id: hostId, value, updatedAt } of former.private?.hostCredentials ?? []) {
    const credentials = (await open(value)) as JsonObject | null;
    own.add("hostCredentials", hostId, credentials && { id: hostId, credentials, updatedAt }, credentials && updatedAt);
  }
  readDeletions(former.private?.syncOutbox, own);
  mine.adopt(own.list);
}

/** 옛 상태 파일의 볼트를 옮긴다. */
export async function adoptFormerVaults(vaults: VaultSet, former: FormerState): Promise<void> {
  const personal = new FormerRecords(former.sync?.position);
  await readVault(former, personal, vaults.personal.local, false);
  const { globalThemeId, globalThemeUpdatedAt } = former.terminal ?? {};
  // 고른 적이 없으면 시각이 1970 년이다. 옮기면 이 기기의 기본값이 계정의 것을 덮는다.
  if (globalThemeId && globalThemeUpdatedAt && Date.parse(globalThemeUpdatedAt) > 0) {
    const id = "global-terminal";
    personal.add("preferences", id, { id, globalTerminalThemeId: globalThemeId, updatedAt: globalThemeUpdatedAt }, globalThemeUpdatedAt);
  }
  const history = former.settings?.personalHistory;
  personal.add("historySettings", history?.id, history ?? null, history?.updatedAt);
  former.settings?.mcpHostRules?.forEach((rule) => personal.add("mcpHostRules", rule.id, rule, rule.updatedAt));
  vaults.personal.vault.adopt(personal.list);
  for (const [id, team] of Object.entries(former.teams ?? {})) {
    await adoptTeam(vaults, id, team);
  }
}
