import type { JsonObject } from "../json-merge";
import { LocalValues } from "../local-values";
import { openPersonalScope, openTeamScope } from "../scope";
import { Vault, type VaultOptions } from "../vault";

/** 서버에서 받은 것으로 연 개인 볼트. */
export function personalScope(records: Record<string, object[]> = {}, options: VaultOptions = {}) {
  const vault = new Vault(options);
  give(vault, records);
  return openPersonalScope(vault, new LocalValues({}, () => undefined));
}

export function teamScope(records: Record<string, object[]> = {}, options: VaultOptions = {}) {
  const [vault, mineVault] = [new Vault(options), new Vault()];
  give(vault, records);
  return { mineVault, ...openTeamScope("팀", vault, mineVault, new LocalValues({}, () => undefined)) };
}

let minute = 0;
/** 서버에서 받는다. 부를 때마다 시각이 뒤로 간다. */
export function give(vault: Vault, records: Record<string, object[]>): void {
  minute += 1;
  const at = new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  vault.receive({
    records: Object.entries(records).flatMap(([kind, list]) =>
      list.map((record) => {
        const value = JSON.parse(JSON.stringify({ createdAt: at, updatedAt: at, ...record })) as JsonObject;
        return { kind, id: String(value.id ?? value.secretRef), at, value };
      }),
    ),
    full: false,
    cursor: null,
  });
}
