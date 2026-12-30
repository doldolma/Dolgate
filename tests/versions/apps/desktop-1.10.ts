// @ts-nocheck — 이미 나간 앱의 코드에 붙는다.
/** 1.10.1 데스크톱. 팀 볼트·이력·로그가 있고, 동기화가 스스로 돈다. */
import { auth, KINDS, repositories, secretStore, serveFormerDesktop, service, storage } from "./former-desktop";
import { McpHostRuleStore } from "desktop/mcp-host-rules";
import { TeamService } from "desktop/team-service";
import { TeamSyncService } from "desktop/team-sync-service";
import { createStoredTeamVaults } from "desktop/team-vault-scope";
import { createVaultCatalog, pickVaultRepositories } from "desktop/vault-catalog";
import { asOneSave, setChangeAuthor } from "desktop/vault-history";
import { ActivityLogRepository } from "desktop/database";
import { resolveLocalHistoryScope } from "desktop/local-history-scope";
import { describeThisDevice, PersonalHistoryService } from "desktop/personal-history-service";
import { TeamApi } from "desktop/team-api";
import { resolveLogTeamId, TeamHistoryService } from "desktop/team-history-service";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createRecordings, deed } from "./recording";

const catalog = createVaultCatalog(pickVaultRepositories(repositories, secretStore), createStoredTeamVaults());
const teamSync = new TeamSyncService({ auth, secretStore });
service.setTeams(teamSync);
teamSync.setLoop(service);
const teams = new TeamService({ auth, teamSync });
const rules = new McpHostRuleStore(storage, repositories.syncOutbox);

// 기록과 녹화 — main.ts 의 연결 그대로다.
const api = new TeamApi(auth);
const activityLogs = new ActivityLogRepository();
const teamLogs = new TeamHistoryService({ api, openTeamAccess: (teamId) => teamSync.openTeamAccess(teamId) });
const personalLogs = new PersonalHistoryService({
  api,
  auth,
  getSettings: () => storage.getState().settings.personalHistory,
  saveSettings(next) {
    storage.updateState((state) => void (state.settings.personalHistory = next));
    void service.pushDirty();
  },
  device: { ...describeThisDevice(storage.getOrCreateClientInstallationId(randomUUID)), name: process.env.DEVICE_NAME },
  listLocalLogs: () => activityLogs.list(),
  onChanged: () => undefined,
});
teamLogs.setTeamResolver((metadata) => resolveLogTeamId(catalog, metadata));
personalLogs.setTeamResolver((metadata) => resolveLogTeamId(catalog, metadata));
service.setHistorySettingsChangedHandler(() => personalLogs.onSettingsChanged());
service.setOnSyncIdle(() => personalLogs.kick());
activityLogs.setObserver((record) => {
  teamLogs.mirror(record);
  personalLogs.mirror(record);
});
const isPersonal = (vaultId) => vaultId === "personal";
const recordings = createRecordings({
  api,
  limits: (access, vaultId) => (isPersonal(vaultId) ? personalLogs.getReplayLimits(access.lease) : teamLogs.getHistoryLimits(access.lease)),
  uploadAccess: (vaultId) => (isPersonal(vaultId) ? personalLogs.openUploadAccess() : teamSync.openTeamAccess(vaultId)),
  viewAccess: (vaultId) => (isPersonal(vaultId) ? personalLogs.openAccess() : teamSync.openTeamAccess(vaultId)),
  act: (record) => activityLogs.upsert(record),
  sends: (vaultId) => !isPersonal(vaultId) || personalLogs.isUploading(),
});

const historySettings = () => storage.getState().settings.personalHistory;

serveFormerDesktop({
  scopeOf: (vaultId) => catalog.getScope(vaultId),
  opened({ userId, email, serverUrl }) {
    setChangeAuthor(() => ({ userId, email }));
    const owner = { kind: "account", userId, serverUrl };
    const { directoryPath } = resolveLocalHistoryScope(owner);
    activityLogs.activate(owner);
    teamLogs.activate(directoryPath);
    recordings.uploads.activate(teamLogs.stateDirectoryPath);
    recordings.viewer.activate(teamLogs.stateDirectoryPath);
    personalLogs.activate(directoryPath);
  },
  async closing() {
    await Promise.all([teamLogs.flushBeforeQuit(1_000), personalLogs.flushBeforeQuit(1_000)]);
    [personalLogs, teamLogs, recordings.uploads, recordings.viewer].forEach((part) => part.deactivate());
    activityLogs.deactivate();
  },
  save: async (run) => {
    await service.pullFirst();
    return asOneSave(run);
  },
  sync: () => service.refreshTeams(),
  kinds: {
    hosts: {
      ...KINDS.hosts,
      // 팀 호스트의 즐겨찾기 같은 것은 기록이 아니라 내 칸에 둔다.
      list: (scope) => catalog.listHosts().filter(({ id }) => catalog.scopeOfHost(id).id === scope.id),
      edit(scope, id, { favorite, ...fields }) {
        if (favorite !== undefined) catalog.setHostFavorite(id, favorite);
        KINDS.hosts.edit(scope, id, fields);
      },
    },
    historySettings: {
      list: () => [historySettings()].filter(Boolean),
      edit(_scope, _id, { enabled, excludedDeviceIds }) {
        if (enabled !== undefined) personalLogs.setEnabled(enabled);
        excludedDeviceIds?.forEach((deviceId) => personalLogs.setDeviceExcluded(deviceId, true));
      },
    },
    mcpHostRules: {
      list: () => rules.list(),
      create: (_scope, id, { access }) => void rules.set(...id.split(":"), access),
      edit: (_scope, id, { access }) => void rules.set(...id.split(":"), access),
      remove: (_scope, id) => void rules.set(...id.split(":"), null),
    },
  },
  commands: {
    act: (id, hostId) => void activityLogs.upsert(deed(id, hostId)),
    record: recordings.record,
    play: recordings.play,
    async syncLogs() {
      await Promise.all([teamLogs.flushBeforeQuit(5_000), personalLogs.flushBeforeQuit(5_000)]);
      await personalLogs.pull();
    },
    logs: () => personalLogs.listForDisplay(activityLogs.list()).map(({ id }) => id),
    vaultLog: async (teamId) => (await teamLogs.listActivity(teamId)).flatMap(({ activity }) => activity?.record.id ?? []),
    createTeam: async (name) => (await teams.create(name)).id,
    inviteLink: async (teamId) => (await teams.createInvite(teamId)).link,
    leaveTeam: (teamId) => teams.leave(teamId),
    joinTeam: async (link) => (await teams.join(link)).id,
    teams: () => teams.list().map(({ id, name, role }) => ({ id, name, role })),
  },
});
