// @ts-nocheck — 이미 나간 앱의 코드에 붙는다. 그 타입은 지금의 것과 다르다.
/*
 * 1.10.1 까지의 데스크톱. 저장소 묶음과 동기화를 그 앱의 main 과 IPC 가 하던 대로 부른다: 고치면 바로 올리고, 지우면 지움 기록을 남긴다.
 */
import { serve, wait } from "./serve";
import { withSample } from "./samples";
import * as shared from "@shared";
import * as database from "desktop/database";
import { initMainI18n } from "desktop/i18n";
import { SecretStore } from "desktop/secret-store";
import { getDesktopStateStorage } from "desktop/state-storage";
import { SyncService } from "desktop/sync-service";

initMainI18n("ko", "ko");
export const storage = getDesktopStateStorage();
storage.getState();

export const secretStore = new SecretStore();
export const repositories = {
  hosts: new database.HostRepository(),
  groups: new database.GroupRepository(),
  portForwards: new database.PortForwardRepository(),
  dnsOverrides: new database.DnsOverrideRepository(),
  snippets: new database.SnippetRepository(),
  savedWorkspaces: database.SavedWorkspaceRepository && new database.SavedWorkspaceRepository(),
  knownHosts: new database.KnownHostRepository(),
  secretMetadata: new database.SecretMetadataRepository(),
  awsProfiles: new database.AwsProfileRepository(),
  tailnets: new database.TailnetRepository(),
  syncOutbox: new database.SyncOutboxRepository(),
};
const settings = new database.SettingsRepository();

/** 로그인과 볼트 잠금. 이 시험은 그 뒤부터 본다. */
let account = null;
const context = () => ({
  userId: account.userId,
  serverUrl: account.serverUrl,
  accessToken: account.accessToken,
  vaultKeyBase64: account.keyBase64,
  vaultEpoch: account.epoch,
});
const known = {
  getState: () => ({ status: account ? "authenticated" : "unauthenticated" }),
  getVaultStatus: () => "unlocked",
  isVaultReadyForSync: () => true,
  captureSyncContext: context,
  isSyncContextCurrent: (candidate) => account !== null && candidate.vaultKeyBase64 === account.keyBase64 && candidate.vaultEpoch === account.epoch,
  getAccessToken: () => account.accessToken,
  getServerUrl: () => account.serverUrl,
  refreshSession: async () => ({ status: "authenticated" }),
  getClientIdentificationHeaders: () => ({ "X-Dolgate-Client": "desktop", "X-Dolgate-Client-Version": process.env.APP_VERSION }),
};
export const auth = new Proxy(known, { get: (target, name) => target[name] ?? (() => undefined) });

export const service = new SyncService(
  auth,
  repositories.hosts,
  repositories.groups,
  repositories.portForwards,
  repositories.dnsOverrides,
  repositories.snippets,
  repositories.knownHosts,
  repositories.secretMetadata,
  repositories.awsProfiles,
  settings,
  secretStore,
  repositories.syncOutbox,
  repositories.tailnets,
  repositories.savedWorkspaces,
);

const { randomUUID } = await import("node:crypto");
const now = () => new Date().toISOString();
const listSecrets = async (scope) =>
  (await Promise.all(scope.secretMetadata.list().map(({ secretRef }) => scope.secrets.load(secretRef)))).filter(Boolean).map(JSON.parse);

/** 종류마다 화면이 부르던 것. scope 는 볼트 하나의 저장소들이다. */
export const KINDS = {
  hosts: {
    list: (scope) => scope.hosts.list(),
    create: (scope, id, fields) => scope.hosts.create(id, fields, fields.secretRef ?? null),
    edit(scope, id, { notes, favorite, ...fields }) {
      if (notes !== undefined) scope.hosts.updateNotes(id, () => notes);
      if (favorite !== undefined) scope.hosts.setFavorite(id, favorite);
      if (Object.keys(fields).length) {
        const host = scope.hosts.getById(id);
        const draft = shared.hostRecordToDraft ? shared.hostRecordToDraft(host) : host;
        scope.hosts.update(id, { ...draft, ...fields }, fields.secretRef !== undefined ? fields.secretRef : (host.secretRef ?? null));
      }
    },
    remove(scope, id) {
      scope.syncOutbox.upsertDeletion("hosts", id);
      scope.hosts.remove(id);
    },
  },
  groups: {
    list: (scope) => scope.groups.list(),
    create: (scope, id, { name, parentPath }) => scope.groups.create(id, name, parentPath),
    edit(scope, id, { name }) {
      const { removedGroupIds = [] } = scope.groups.rename(scope.groups.list().find((group) => group.id === id).path, name);
      removedGroupIds.forEach((removed) => scope.syncOutbox.upsertDeletion("groups", removed));
    },
    remove(scope, id) {
      const { removedGroupIds, removedHostIds } = scope.groups.remove(scope.groups.list().find((group) => group.id === id).path, "reparent-descendants");
      removedGroupIds.forEach((removed) => scope.syncOutbox.upsertDeletion("groups", removed));
      removedHostIds.forEach((removed) => scope.syncOutbox.upsertDeletion("hosts", removed));
    },
  },
  snippets: {
    list: (scope) => scope.snippets.list(),
    create: (scope, _id, fields) => scope.snippets.create(fields).id,
    edit: (scope, id, fields) => scope.snippets.update(id, { ...scope.snippets.getById(id), ...fields }),
    remove(scope, id) {
      scope.snippets.remove(id);
      scope.hosts.clearStartupSnippetRef(id);
      scope.syncOutbox.upsertDeletion("snippets", id);
    },
  },
  portForwards: {
    list: (scope) => scope.portForwards.list(),
    create: (scope, _id, fields) => scope.portForwards.create(fields).id,
    edit: (scope, id, fields) => scope.portForwards.update(id, { ...scope.portForwards.getById(id), ...fields }),
    remove(scope, id) {
      scope.portForwards.remove(id);
      scope.syncOutbox.upsertDeletion("portForwards", id);
    },
  },
  dnsOverrides: {
    list: (scope) => scope.dnsOverrides.list(),
    create: (scope, _id, fields) => scope.dnsOverrides.create(fields, scope.portForwards).id,
    edit: (scope, id, fields) => scope.dnsOverrides.update(id, { ...scope.dnsOverrides.getById(id), ...fields }, scope.portForwards),
    remove(scope, id) {
      scope.dnsOverrides.remove(id);
      scope.syncOutbox.upsertDeletion("dnsOverrides", id);
    },
  },
  knownHosts: {
    list: (scope) => scope.knownHosts.list(),
    create: (scope, _id, fields) => scope.knownHosts.trust(fields).id,
    edit: (scope, id, fields) => scope.knownHosts.trust({ ...scope.knownHosts.list().find((entry) => entry.id === id), ...fields }),
    remove(scope, id) {
      scope.knownHosts.remove(id);
      scope.syncOutbox.upsertDeletion("knownHosts", id);
    },
  },
  workspaces: {
    list: (scope) => scope.savedWorkspaces?.list(),
    create: (scope, _id, fields) => scope.savedWorkspaces.create(fields).id,
    edit: (scope, id, { name }) => scope.savedWorkspaces.rename(id, name),
    remove(scope, id) {
      scope.savedWorkspaces.remove(id);
      scope.syncOutbox.upsertDeletion("workspaces", id);
    },
  },
  secrets: {
    list: (scope) => listSecrets(scope),
    create: (scope, id, fields) => saveSecret(scope, { secretRef: id, ...fields }),
    async edit(scope, id, fields) {
      await saveSecret(scope, { ...JSON.parse(await scope.secrets.load(id)), ...fields });
    },
    async remove(scope, id) {
      await scope.secrets.remove(id);
      scope.secretMetadata.remove(id);
      scope.hosts.clearSecretRef(id);
      scope.syncOutbox.upsertDeletion("secrets", id);
    },
  },
  awsProfiles: {
    list: (scope) => scope.awsProfiles.listPayloads(),
    create: (scope, id, fields) => void scope.awsProfiles.upsert({ id, ...fields, updatedAt: now() }),
    edit: (scope, id, fields) => void scope.awsProfiles.upsert({ ...scope.awsProfiles.getPayloadById(id), ...fields, updatedAt: now() }),
    remove(scope, id) {
      scope.awsProfiles.remove(id);
      scope.syncOutbox.upsertDeletion("awsProfiles", id);
    },
  },
  tailnets: {
    list: (scope) => scope.tailnets.listPayloads(),
    create: (scope, id, { authKey, ...fields }) => void scope.tailnets.save({ id, createdAt: now(), updatedAt: now(), ...fields }, authKey),
    edit: (scope, id, { authKey, ...fields }) => void scope.tailnets.save({ ...scope.tailnets.list().find((net) => net.id === id), ...fields }, authKey),
    remove(scope, id) {
      scope.tailnets.remove(id);
      scope.syncOutbox.upsertDeletion("tailnets", id);
    },
  },
  preferences: {
    list: () => [settings.getSyncedTerminalPreferences()].filter(Boolean),
    edit: (_scope, _id, fields) => void settings.update(fields),
  },
};

async function saveSecret(scope, payload): Promise<void> {
  await scope.secrets.save(payload.secretRef, JSON.stringify({ ...payload, updatedAt: now() }));
  scope.secretMetadata.upsert({
    secretRef: payload.secretRef,
    label: payload.label,
    hasPassword: Boolean(payload.password),
    hasPassphrase: Boolean(payload.passphrase),
    hasManagedPrivateKey: Boolean(payload.privateKeyPem),
    source: "local_keychain",
  });
}

/** 앱을 부모에게 내준다. more 는 그 버전에만 있는 것이다. */
export function serveFormerDesktop(more = {}): void {
  const kinds = { ...KINDS, ...more.kinds };
  const scopeOf = more.scopeOf ?? (() => ({ ...repositories, secrets: secretStore }));
  // 1.10.1 은 못 받은 것을 먼저 받고 저장한다. 그 앞은 바로 저장한다.
  const save = async (run) => {
    const result = await (more.save ?? ((now) => now()))(run);
    void Promise.resolve(service.pushDirty()).catch(() => undefined);
    return result;
  };
  /** 올릴 것이 없고 상태가 가라앉을 때까지. 실패했으면 그 상태로 돌아간다. */
  const settled = async () => {
    for (let quiet = 0, tries = 0; quiet < 5 && tries < 1_000; tries += 1) {
      await wait(8);
      const { status, pendingPush } = service.getState();
      quiet = status !== "syncing" && (status !== "ready" || !pendingPush) ? quiet + 1 : 0;
    }
  };
  serve({
    async open(given) {
      account = given;
      storage.getOrCreateClientInstallationId?.(randomUUID);
      await more.opened?.(given);
    },
    async sync() {
      // 끊겼으면 던지는 버전이 있다. 앱은 상태로만 알린다.
      await (more.sync ?? (() => service.bootstrap()))().catch(() => undefined);
      await settled();
    },
    status() {
      const { status, errorMessage, pendingPush } = service.getState();
      return { status, error: errorMessage ?? null, pending: pendingPush === true };
    },
    async records(vaultId) {
      const scope = scopeOf(vaultId);
      return Object.fromEntries(await Promise.all(Object.entries(kinds).map(async ([kind, { list }]) => [kind, scope ? await list(scope) : []])));
    },
    async create(vaultId, kind, id, fields) {
      const made = await save(() => kinds[kind].create(scopeOf(vaultId), id, withSample(kind, id, fields)));
      return typeof made === "string" ? made : id;
    },
    async edit(vaultId, kind, id, fields) {
      await save(() => kinds[kind].edit(scopeOf(vaultId), id, fields));
    },
    async remove(vaultId, kind, id) {
      await save(() => kinds[kind].remove(scopeOf(vaultId), id));
    },
    async logout() {
      await more.closing?.();
      await service.purgeSyncedCache();
      account = null;
    },
    async quit() {
      await more.closing?.();
      service.pause();
      await wait(20);
      storage.flush?.();
    },
    ...more.commands,
  });
}
