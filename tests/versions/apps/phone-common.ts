// @ts-nocheck — 이미 나간 폰 앱과 지금의 폰 앱이 함께 쓴다. 스토어의 동작 이름은 같고 타입은 다르다.
/*
 * 폰 앱. 로그인하고 볼트를 열어 둔 폰으로 만들고, 앱의 스토어를 그대로 켠다. 저장소와 키체인은 파일이라(apps/native) 껐다 켜면 저장한 것만
 * 남는다.
 */
import { serve, until, wait } from "./serve";
import { withSample } from "./samples";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Keychain from "react-native-keychain";
import { createDefaultMobileSettings } from "phone/lib/mobile";

const SETTINGS = "dolgate-mobile-store";

async function signIn({ session, serverUrl, userId, keyBase64, epoch }): Promise<void> {
  const keep = (service, value) => Keychain.setGenericPassword("dolgate", JSON.stringify(value), { service });
  await keep("dolgate.mobile.auth-session", { ...session, issuerServerUrl: serverUrl });
  await keep("dolgate.mobile.vault-cache-v2", { ...session.vaultBootstrap, version: 2, owner: { userId, serverUrl }, dekBase64: keyBase64, epoch });
  if ((await AsyncStorage.getItem(SETTINGS)) === null) {
    // 팀은 개발자 모드에서만 보인다.
    const settings = { ...createDefaultMobileSettings(), serverUrl, developerMode: true };
    await AsyncStorage.setItem(SETTINGS, JSON.stringify({ state: { settings }, version: 0 }));
  }
}

/** list 는 볼트 하나에서 화면이 보이는 기록들, host 는 그중 하나다. ready 는 저장해 둔 것을 다 읽었는가. */
export function servePhone({ load, list, host, ready, more }): void {
  let store = null;
  const get = () => store.getState();
  /** 할 일이 없을 때까지. */
  const settled = async () => {
    for (let quiet = 0, tries = 0; quiet < 6 && tries < 1_000; tries += 1) {
      await wait(8);
      const { status, pendingPush } = get().syncStatus;
      quiet = status !== "syncing" && (status !== "ready" || !pendingPush) ? quiet + 1 : 0;
    }
  };
  const draftOf = ({ id, label, hostname, port, username, authType, groupName }) => ({ hostId: id, label, hostname, port, username, authType, groupName: groupName ?? null });
  const groupPath = (vaultId, id) => list(get(), vaultId).groups.find((group) => group.id === id).path;
  /** 스토어가 새로 만든 것의 id. 그 사이 다른 기기의 것도 들어오므로 이름으로 찾는다. */
  const made = async (vaultId, kind, name, make) => {
    const known = new Set(list(get(), vaultId)[kind].map(({ id }) => id));
    await make();
    return list(get(), vaultId)[kind].find((record) => !known.has(record.id) && (record.label ?? record.name) === name).id;
  };
  const kinds = {
    hosts: {
      create: (vaultId, _id, { password, tags: _tags, kind: _kind, ...fields }) =>
        made(vaultId, "hosts", fields.label, () => get().saveHost({ ...fields, ...(password ? { credentials: { password } } : {}) })),
      async edit(vaultId, id, { favorite, password, ...fields }) {
        const current = host(get(), vaultId, id);
        if (favorite !== undefined && favorite !== (current.favorite === true)) await get().toggleHostFavorite(id);
        if (password !== undefined) await get().saveHost({ ...draftOf(current), credentialMode: "replace", credentials: { password } });
        else if (Object.keys(fields).length) await get().saveHost({ ...draftOf(current), ...fields });
      },
      remove: (_vaultId, id) => get().deleteHost(id),
    },
    groups: {
      create: (vaultId, _id, { name, parentPath }) => made(vaultId, "groups", name, () => get().createGroup(name, parentPath)),
      edit: (vaultId, id, { name }) => get().renameGroup(groupPath(vaultId, id), name),
      remove: (vaultId, id) => get().removeGroup(groupPath(vaultId, id), "reparent-descendants"),
    },
  };
  serve({
    async open(account) {
      await signIn(account);
      store = await load();
      await until(() => store.persist.hasHydrated(), "the saved settings");
      await get().initializeApp();
      await until(() => get().secureStateReady && get().vault.status === "unlocked" && (ready?.() ?? true), "the vault to open");
      await settled();
    },
    async sync() {
      await get().syncNow().catch(() => undefined);
      await settled();
    },
    status() {
      const { status, errorMessage, pendingPush } = get().syncStatus;
      return { status, error: errorMessage ?? null, pending: pendingPush === true };
    },
    records: (vaultId) => list(get(), vaultId),
    create: (vaultId, kind, id, fields) => kinds[kind].create(vaultId, id, withSample(kind, id, fields)),
    edit: (vaultId, kind, id, fields) => kinds[kind].edit(vaultId, id, fields),
    remove: (vaultId, kind, id) => kinds[kind].remove(vaultId, id),
    logout: () => get().logout(),
    async quit() {
      // 저장은 곧바로 하지 않고 모아서 하는 버전이 있다.
      await wait(400);
    },
    ...more,
  });
}
