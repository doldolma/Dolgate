import assert from "node:assert/strict";
import { PERSONAL, type Device } from "./device.ts";

export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 종류마다 어느 버전이나 보이는 칸. 볼 때 비어 있는 것은 어떻게 적혀 있든 같다. */
const FIELDS: Record<string, readonly string[]> = {
  hosts: ["label", "hostname", "port", "username", "authType", "secretRef", "groupName", "favorite", "tags"],
  groups: ["name", "path", "parentPath"],
  snippets: ["label", "command", "keyword"],
  portForwards: ["label", "hostId", "transport", "mode", "bindAddress", "bindPort", "targetHost", "targetPort"],
  dnsOverrides: ["type", "hostname", "address"],
  knownHosts: ["host", "port", "algorithm", "publicKeyBase64", "fingerprintSha256"],
  workspaces: ["name", "groupName"],
  secrets: ["label", "username", "password", "passphrase"],
  awsProfiles: ["name", "kind", "region", "accessKeyId", "secretAccessKey"],
  tailnets: ["label", "controlUrl", "authKey"],
  preferences: ["globalTerminalThemeId"],
  historySettings: ["enabled", "excludedDeviceIds"],
  mcpHostRules: ["target", "targetId", "access"],
};

export const KINDS = Object.keys(FIELDS);
export const idOf = (kind: string, record: Record<string, any>): string => (kind === "secrets" ? record.secretRef : record.id);

const isEmpty = (value: unknown) => value === undefined || value === null || value === "" || value === false || (Array.isArray(value) && value.length === 0);

/** 팀 볼트에서는 나만의 것이거나 이 기기에만 두는 칸. */
const NOT_SHARED = new Set(["favorite", "accessKeyId", "secretAccessKey", "authKey"]);

export function shown(kind: string, record: Record<string, any>, vaultId = PERSONAL): Record<string, unknown> {
  const fields = FIELDS[kind].filter((field) => vaultId === PERSONAL || !NOT_SHARED.has(field));
  return Object.fromEntries(fields.map((field) => [field, record[field]]).filter(([, value]) => !isEmpty(value)));
}

/** 1.9.x 는 고르지 않은 테마도 기본값으로 적어 보인다. */
const isDefault = (kind: string, record: Record<string, unknown>) => kind === "preferences" && record.globalTerminalThemeId === "system";

/** 기기가 보이는 것을 종류와 id 로 펼친다. */
export async function view(device: Device, vaultId = PERSONAL): Promise<Record<string, Record<string, Record<string, unknown>>>> {
  const records = await device.records(vaultId);
  return Object.fromEntries(
    Object.entries(records).map(([kind, list]) => [
      kind,
      Object.fromEntries(list.filter((record) => !isDefault(kind, record)).map((record) => [idOf(kind, record), shown(kind, record, vaultId)] as const).sort(([left], [right]) => (left < right ? -1 : 1))),
    ]),
  );
}

/** 모두 서로 받고 올릴 것이 없을 때까지 맞춘다. 끝나지 않으면 — 두 앱이 같은 기록을 두고 서로 고쳐 쓰면 — 던진다. */
export async function settle(devices: readonly Device[]): Promise<void> {
  const pushes = async () => (await Promise.all(devices.map((device) => device.pushCount()))).join();
  let before = "";
  for (let round = 0; round < 40; round += 1) {
    await Promise.all(devices.map((device) => device.sync()));
    const waiting = (await Promise.all(devices.map((device) => device.status()))).some(({ status, pending }) => pending || status === "error");
    const after = await pushes();
    if (after === before && !waiting) {
      return;
    }
    before = after;
    // 실패한 요청은 앱이 잠깐 쉬었다가 다시 한다.
    await wait(waiting ? 100 : 0);
  }
  const states = await Promise.all(devices.map(async (device) => `${device.label}: ${JSON.stringify(await device.status())}`));
  throw new Error(`the devices never settle\n${states.join("\n")}`);
}

/** 모든 기기가 같은 것을 보인다. 그 종류를 모르는 버전은 뺀다. */
export async function assertSame(devices: readonly Device[], vaultId = PERSONAL): Promise<void> {
  const views = await Promise.all(devices.map(async (device) => ({ device, records: await view(device, vaultId) })));
  const [first] = views;
  for (const { device, records } of views.slice(1)) {
    for (const kind of KINDS.filter((name) => records[name] && first.records[name])) {
      assert.deepEqual(records[kind], first.records[kind], `${device.label} shows other ${kind} than ${first.device.label}`);
    }
  }
}
