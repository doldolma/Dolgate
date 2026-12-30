/** 지금의 데스크톱. main.ts 가 잇는 대로 볼트·로그·팀·동기화를 잇는다. */
import { serve, wait, type AppAccount } from "./serve";
import { createRecordings, deed } from "./recording";
import { withSample } from "./samples";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { PERSONAL_VAULT_ID, VaultLogs, type ActivityLogRecord, type McpHostAccess, type McpHostRuleTarget, type VaultScope } from "@shared";
import { ActivityLogRepository } from "desktop/activity-log-repository";
import type { AuthService } from "desktop/auth-service";
import { adoptFormerLogs } from "desktop/former-logs";
import { initMainI18n } from "desktop/i18n";
import { resolveLocalHistoryScope } from "desktop/local-history-scope";
import { LogFiles } from "desktop/log-files";
import { SecretStore } from "desktop/secret-store";
import { createDesktopServerInfoReader } from "desktop/server-info";
import { getDesktopStateStorage } from "desktop/state-storage";
import { SyncService } from "desktop/sync-service";
import { TeamApi } from "desktop/team-api";
import { TeamService } from "desktop/team-service";
import { asOneSave, setChangeAuthor } from "desktop/vault-history";
import { createDesktopVaults } from "desktop/vaults";

initMainI18n("ko", "ko");
const { vaults, open } = createDesktopVaults();

/** 로그인과 볼트 잠금. 이 시험은 그 뒤부터 본다. */
let account: AppAccount | null = null;
const context = () => ({
  userId: account!.userId,
  serverUrl: account!.serverUrl,
  accessToken: account!.accessToken,
  vaultKeyBase64: account!.keyBase64,
  vaultEpoch: account!.epoch,
});
const auth = {
  getState: () => ({ status: account ? "authenticated" : "unauthenticated" }),
  getVaultStatus: () => "unlocked",
  isVaultReadyForSync: () => true,
  captureSyncContext: context,
  isSyncContextCurrent: (candidate: ReturnType<typeof context>) =>
    account !== null && candidate.userId === account.userId && candidate.vaultKeyBase64 === account.keyBase64 && candidate.vaultEpoch === account.epoch,
  getAccessToken: () => account?.accessToken,
  getServerUrl: () => account?.serverUrl,
  refreshSession: async () => ({ status: "authenticated" }),
  forceUnauthenticated: async () => undefined,
  handleVaultDekRejected: async () => undefined,
  noteServerVaultSupport: () => undefined,
  noteServerWebauthnSupport: () => undefined,
  getClientIdentificationHeaders: () => ({ "X-Dolgate-Client": "desktop", "X-Dolgate-Client-Version": process.env.APP_VERSION! }),
} as unknown as AuthService;

const serverInfo = createDesktopServerInfoReader();
const activityLogs = new ActivityLogRepository();
const logs = new VaultLogs({
  vaults,
  records: () => activityLogs.list(),
  device: { id: getDesktopStateStorage().getOrCreateClientInstallationId(randomUUID), name: process.env.DEVICE_NAME!, platform: process.platform },
  queueBytes: 4 * 1024 * 1024,
});
const sync: SyncService = new SyncService({
  auth,
  vaults,
  logs,
  serverInfo,
  finishJoin: (teamId) => teams.finishJoin(teamId),
  onTeamRemoved: () => undefined,
  onTeamsChanged: () => undefined,
  onIdle: () => undefined,
  // 다른 기기의 로그를 1분씩 기다리지 않는다.
  timing: { logPollMs: 0 },
});
const teams: TeamService = new TeamService({ auth, vaults, sync, secretStore: new SecretStore(), serverInfo });

activityLogs.setObserver((record) => logs.note(record));
const recordings = createRecordings({
  api: new TeamApi(auth),
  limits: (_access: unknown, vaultId: string) => sync.replayLimits(vaultId),
  uploadAccess: (vaultId: string) => (vaultId === PERSONAL_VAULT_ID && !logs.sendsPersonal ? null : sync.openVaultAccess(vaultId)),
  viewAccess: (vaultId: string) => sync.openVaultAccess(vaultId),
  act: (record: never) => activityLogs.upsert(record),
  sends: (vaultId: string) => vaultId !== PERSONAL_VAULT_ID || logs.sendsPersonal,
});

/** 이 계정의 기록 폴더를 연다(main.ts 의 openHistory). */
function openHistory({ userId, serverUrl }: AppAccount): void {
  const owner = { kind: "account" as const, userId, serverUrl };
  const { directoryPath } = resolveLocalHistoryScope(owner);
  activityLogs.activate(owner);
  const files = new LogFiles(path.join(directoryPath, "logs"));
  adoptFormerLogs(directoryPath, files, logs.device!.id);
  logs.open(files);
  recordings.uploads.activate(path.join(directoryPath, "team-history"));
  recordings.viewer.activate(path.join(directoryPath, "team-history"));
}

const scopeOf = (vaultId: string) => vaults.getScope(vaultId)!;
const groupPath = (scope: VaultScope, id: string) => scope.groups.getById(id)!.path;
const { settings } = vaults.personal;

interface Kind {
  list(scope: VaultScope): object[];
  create?(scope: VaultScope, id: string, fields: any): unknown;
  edit?(scope: VaultScope, id: string, fields: any): unknown;
  remove(scope: VaultScope, id: string): unknown;
}

/** 종류마다 화면이 부르는 것. */
const KINDS: Record<string, Kind> = {
  hosts: {
    list: ({ hosts }) => hosts.list(),
    create: ({ hosts }, id, fields) => hosts.create(id, fields, fields.secretRef).id,
    edit({ hosts }, id, { notes, favorite, ...fields }) {
      if (notes !== undefined) hosts.updateNotes(id, () => notes);
      if (favorite !== undefined) hosts.setFavorite(id, favorite);
      if (Object.keys(fields).length) hosts.update(id, { ...hosts.getById(id)!, ...fields }, fields.secretRef, hosts.getById(id)!);
    },
    remove: (_scope, id) => vaults.removeHosts([id]),
  },
  groups: {
    list: ({ groups }) => groups.list(),
    create: ({ groups }, id, { name, parentPath }) => groups.create(id, name, parentPath).id,
    edit: (scope, id, { name }) => scope.groups.rename(groupPath(scope, id), name),
    remove: (scope, id) => scope.groups.removeAt(groupPath(scope, id), "reparent-descendants"),
  },
  snippets: {
    list: ({ snippets }) => snippets.list(),
    create: ({ snippets }, _id, fields) => snippets.create(fields).id,
    edit: ({ snippets }, id, fields) => snippets.update(id, { ...snippets.getById(id)!, ...fields }),
    remove: ({ snippets }, id) => snippets.remove(id),
  },
  portForwards: {
    list: ({ portForwards }) => portForwards.list(),
    create: ({ portForwards }, _id, fields) => portForwards.create(fields).id,
    edit: ({ portForwards }, id, fields) => portForwards.update(id, { ...portForwards.getById(id)!, ...fields }),
    remove: ({ portForwards }, id) => portForwards.remove(id),
  },
  dnsOverrides: {
    list: ({ dnsOverrides }) => dnsOverrides.list(),
    create: ({ dnsOverrides }, _id, fields) => dnsOverrides.create(fields).id,
    edit: ({ dnsOverrides }, id, fields) => dnsOverrides.update(id, { ...dnsOverrides.getById(id)!, ...fields }),
    remove: ({ dnsOverrides }, id) => dnsOverrides.remove(id),
  },
  knownHosts: {
    list: ({ knownHosts }) => knownHosts.list(),
    create: ({ knownHosts }, _id, fields) => knownHosts.trust(fields).id,
    edit: ({ knownHosts }, id, fields) => knownHosts.trust({ ...knownHosts.getById(id)!, ...fields }),
    remove: ({ knownHosts }, id) => knownHosts.remove(id),
  },
  workspaces: {
    list: ({ workspaces }) => workspaces.list(),
    create: ({ workspaces }, _id, fields) => workspaces.create(fields).id,
    edit: ({ workspaces }, id, { name }) => workspaces.rename(id, name),
    remove: ({ workspaces }, id) => workspaces.remove(id),
  },
  secrets: {
    list: ({ credentials }) => credentials.list(),
    create: ({ credentials }, secretRef, fields) => credentials.save({ secretRef, ...fields }).secretRef,
    edit: ({ credentials }, secretRef, fields) => credentials.save({ ...credentials.getById(secretRef)!, ...fields }),
    remove: ({ credentials }, secretRef) => credentials.removeMany([secretRef]),
  },
  awsProfiles: {
    list: ({ awsProfiles }) => awsProfiles.list(),
    create: ({ awsProfiles }, id, fields) => awsProfiles.save({ id, ...fields }).id,
    edit: ({ awsProfiles }, id, fields) => awsProfiles.save({ ...awsProfiles.getById(id)!, ...fields }),
    remove: ({ awsProfiles }, id) => awsProfiles.removeMany([id]),
  },
  tailnets: {
    list: ({ tailnets }) => tailnets.list(),
    create: ({ tailnets }, id, { authKey, ...fields }) => tailnets.save({ id, ...fields }, authKey).id,
    edit: ({ tailnets }, id, { authKey, ...fields }) => tailnets.save({ ...tailnets.listRecords().find((net) => net.id === id)!, ...fields }, authKey),
    remove: ({ tailnets }, id) => tailnets.removeMany([id]),
  },
  preferences: {
    list: ({ vault }) => vault.list("preferences"),
    edit: (_scope, _id, { globalTerminalThemeId }) => settings.setTerminalTheme(globalTerminalThemeId),
    remove: () => undefined,
  },
  historySettings: {
    list: ({ vault }) => vault.list("historySettings"),
    edit: ({ vault }, id, fields) => settings.setHistory({ enabled: false, excludedDeviceIds: [], ...vault.get("historySettings", id), ...fields }),
    remove: () => undefined,
  },
  mcpHostRules: {
    list: ({ vault }) => vault.list("mcpHostRules"),
    create: (_scope, id, { access }) => setRule(id, access),
    edit: (_scope, id, { access }) => setRule(id, access),
    remove: (_scope, id) => setRule(id, null),
  },
};

function setRule(id: string, access: McpHostAccess | null): void {
  const [target, targetId] = id.split(":") as [McpHostRuleTarget, string];
  settings.setMcpHostRule(target, targetId, access);
}

serve({
  open(given) {
    account = given;
    const { userId, email, serverUrl } = given;
    getDesktopStateStorage().updateSyncDataOwner({ userId, serverUrl });
    setChangeAuthor(() => ({ userId, email }));
    open();
    openHistory(given);
    void sync.bootstrap();
  },
  sync: () => sync.bootstrap(),
  status() {
    const { status, errorMessage, pendingPush } = sync.getState();
    return { status, error: errorMessage ?? null, pending: pendingPush === true };
  },
  records(vaultId) {
    const scope = vaults.getScope(vaultId);
    return Object.fromEntries(Object.entries(KINDS).map(([kind, { list }]) => [kind, scope ? list(scope) : []])) as never;
  },
  create: (vaultId, kind, id, fields) => asOneSave(() => KINDS[kind].create!(scopeOf(vaultId), id, withSample(kind, id, fields))) ?? id,
  /** 가져오기처럼 한 번에 만든다. */
  createMany: (vaultId: string, kind: string, items: Array<[string, object]>) =>
    void asOneSave(() => scopeOf(vaultId).vault.batch(() => items.forEach(([id, fields]) => KINDS[kind].create!(scopeOf(vaultId), id, withSample(kind, id, fields))))),
  edit: (vaultId, kind, id, fields) => void asOneSave(() => KINDS[kind].edit!(scopeOf(vaultId), id, fields)),
  remove: (vaultId, kind, id) => void asOneSave(() => KINDS[kind].remove(scopeOf(vaultId), id)),
  /** 다음 버전이 하는 대로, 이 버전이 모르는 칸이나 종류를 기록 안에 바로 쓴다. */
  write(vaultId: string, kind: string, id: string, fields: object) {
    const { vault } = scopeOf(vaultId);
    asOneSave(() => vault.put(kind, id, { ...(vault.get(kind, id) ?? { id }), ...fields }));
  },
  raw: (vaultId: string, kind: string) => scopeOf(vaultId).vault.list(kind),
  logout() {
    account = null;
    logs.close({ forgetReceived: true });
    activityLogs.deactivate();
    recordings.uploads.deactivate();
    recordings.viewer.deactivate();
    sync.purge();
  },
  async quit() {
    await sync.flushLogs(1_000);
    sync.pause();
    logs.close();
    await wait(10);
  },
  createTeam: async (name: string) => (await teams.create(name)).id,
  inviteLink: async (teamId: string) => (await teams.createInvite(teamId)).link,
  leaveTeam: (teamId: string) => teams.leave(teamId),
  joinTeam: async (link: string) => (await teams.join(link)).id,
  act: (id: string, hostId: string) => void activityLogs.upsert(deed(id, hostId) as ActivityLogRecord),
  record: recordings.record,
  play: recordings.play,
  syncLogs: () => sync.flushLogs(5_000),
  /** 화면의 로그 목록 — 다른 기기의 것까지. */
  logs: () => logs.withOthers(activityLogs.list()).map(({ id }) => id),
  vaultLog: async (vaultId: string) => (await sync.readLog(vaultId)).flatMap(({ activity }) => activity?.record.id ?? []),
  teams: () => teams.list().map(({ id, name, role }) => ({ id, name, role })),
});
