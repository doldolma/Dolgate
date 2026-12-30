// @ts-nocheck — 이미 나간 앱의 코드에 붙는다.
/** 1.10.1 의 폰. 볼트는 스토어의 상태 안에 있고, 팀 호스트에는 나만의 값을 얹어 보인다. */
import { servePhone } from "./phone-common";
import { findHost, listHosts, teamIdOfHost } from "phone/store/vault-catalog";

const NOTHING = { groups: [] };

servePhone({
  load: async () => (await import("phone/store/useMobileAppStore")).useMobileAppStore,
  list(state, vaultId) {
    const isPersonal = vaultId === "personal";
    const vault = isPersonal ? state : (state.teamVaults?.find(({ id }) => id === vaultId) ?? NOTHING);
    const { groups, snippets = [], knownHosts = [], awsProfiles = [], tailnets = [], secretsByRef } = vault;
    const hosts = listHosts(state).filter(({ id }) => (teamIdOfHost(state, id) ?? "personal") === vaultId);
    // 팀의 비밀값은 상태에 없고 키체인에서 바로 읽는다.
    return { hosts, groups, snippets, knownHosts, awsProfiles, tailnets, secrets: secretsByRef && Object.values(secretsByRef) };
  },
  host: (state, _vaultId, id) => findHost(state, id),
});
