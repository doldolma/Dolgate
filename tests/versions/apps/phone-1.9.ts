// @ts-nocheck — 이미 나간 앱의 코드에 붙는다.
/** 1.9.x 의 폰. 개인 볼트만 있고, 스토어의 상태 안에 있다. */
import { servePhone } from "./phone-common";

servePhone({
  load: async () => (await import("phone/store/useMobileAppStore")).useMobileAppStore,
  list: ({ hosts, groups, snippets, knownHosts, awsProfiles, tailnets, secretsByRef }) => ({ hosts, groups, snippets, knownHosts, awsProfiles, tailnets, secrets: Object.values(secretsByRef) }),
  host: ({ hosts }, _vaultId, id) => hosts.find((entry) => entry.id === id),
});
