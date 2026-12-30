// @ts-nocheck — phone-common.ts 와 같다.
/** 지금의 폰. 볼트는 스토어 밖에 있다. */
import { servePhone } from "./phone-common";
import { vaults, vaultStorage } from "phone/store/vaults";

servePhone({
  load: async () => (await import("phone/store/useMobileAppStore")).useMobileAppStore,
  list(_state, vaultId) {
    const scope = vaults.getScope(vaultId);
    const { hosts, groups, snippets, knownHosts, awsProfiles, tailnets, portForwards, dnsOverrides, workspaces, credentials } = scope ?? {};
    const all = { hosts, groups, snippets, knownHosts, awsProfiles, tailnets, portForwards, dnsOverrides, workspaces, secrets: credentials };
    return Object.fromEntries(Object.entries(all).map(([kind, records]) => [kind, records?.list() ?? []]));
  },
  host: (_state, vaultId, id) => vaults.getScope(vaultId).hosts.getById(id),
  more: {
    raw: (vaultId, kind) => vaults.getScope(vaultId).vault.list(kind),
    write(vaultId, kind, id, fields) {
      const { vault } = vaults.getScope(vaultId);
      vault.put(kind, id, { ...(vault.get(kind, id) ?? { id }), ...fields });
    },
    async quit() {
      await vaultStorage.flush();
    },
  },
});
