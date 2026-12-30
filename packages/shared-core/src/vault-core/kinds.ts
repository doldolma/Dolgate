/*
 * 볼트에 드는 종류의 표. 새 종류는 여기 한 줄을 더하면 저장·합치기·동기화·이력이 저절로 된다. 새 필드는 그 기록 안에 넣으면 끝이다.
 *
 * 차례가 곧 올리는 차례다 — 가리킴을 받는 것이 먼저다(호스트보다 그 자격 증명). 받는 기기가 없는 것을 가리키는 기록을 보지 않게 한다. 이력은
 * 맨 먼저다: 1.10.1 앱은 이력을 보고 호스트를 합치므로 호스트가 먼저 닿으면 안 된다.
 */
import type { JsonObject } from "./json-merge";

export interface VaultKind {
  /** 기록을 알아보는 칸. 적지 않으면 id. */
  idField?: string;
  /** 이 기기에 둘 때 잠가 두는가. 기록마다 다르면 함수로. */
  secret?: boolean | ((record: JsonObject) => boolean);
  /** 볼트 이력을 남기는가. 무엇이 바뀌었는지 보고 되돌릴 수 있다. */
  history?: boolean;
  /** 이력에 적지 않는 칸 — 이 기기에만 뜻이 있거나 비밀이다. */
  unrecorded?: readonly string[];
  /**
   * 만든 시각의 뒤에 고친 시각을 도장처럼 찍는가. 1.10.1 앱은 도장이 없는 호스트·그룹을 더 옛 앱이 쓴 것으로 보고, 비운 메모를 제
   * 것으로 되살린다.
   */
  stamped?: boolean;
  /** 하나가 바뀌면 함께 고르는 칸 — 짝이 어긋나면 안 되는 것. */
  together?: ReadonlyArray<readonly string[]>;
  /** 목록 칸의 이름 → 항목을 알아볼 칸. 적지 않은 목록은 항목의 id 로 알아본다. */
  itemKeys?: Readonly<Record<string, string>>;
}

export const VAULT_KINDS = {
  changes: { secret: (log) => log.kind === "secrets", itemKeys: { changes: "set" } },
  secrets: { idField: "secretRef", secret: true, history: true },
  tailnets: { secret: true, history: true, unrecorded: ["authKey", "hasAuthKey", "ephemeral", "loginName"] },
  awsProfiles: { secret: true, history: true, unrecorded: ["accessKeyId", "secretAccessKey"] },
  knownHosts: { history: true, unrecorded: ["lastSeenAt"] },
  groups: { history: true, stamped: true, together: [["name", "path", "parentPath"]] },
  snippets: { history: true },
  preferences: {},
  hosts: {
    history: true,
    stamped: true,
    together: [
      ["authType", "secretRef", "privateKeyPath", "certificatePath"],
      ["jumpHostId", "jumpHostIds"],
      ["awsProfileId", "awsProfileName"],
      ["drives", "drivePath", "driveReadOnly"],
      ["monitors", "useAllMonitors"],
      ["transport", "devicePath", "host"],
    ],
    itemKeys: { env: "key", drives: "path" },
  },
  portForwards: {
    history: true,
    together: [
      [
        "transport",
        "mode",
        "targetKind",
        "targetHost",
        "remoteHost",
        "serviceName",
        "containerId",
        "containerName",
        "containerRuntime",
        "networkName",
        "targetPort",
      ],
    ],
  },
  dnsOverrides: { history: true, together: [["type", "address", "portForwardRuleId"]] },
  workspaces: { history: true, unrecorded: ["lastOpenedAt"] },
  historySettings: {},
  mcpHostRules: {},
  // 팀 볼트의 내 칸.
  hostPrefs: {},
  workspacePrefs: {},
  hostCredentials: { secret: true },
} as const satisfies Readonly<Record<string, VaultKind>>;

export type VaultKindName = keyof typeof VAULT_KINDS;

/** 이력을 남기는 종류. */
export type HistoryKind = {
  [Name in VaultKindName]: (typeof VAULT_KINDS)[Name] extends { history: true } ? Name : never;
}[VaultKindName];

/** 이 앱이 모르는 종류 — 받은 그대로 들고 있는다. 비밀일 수 있어 잠가 둔다. */
const UNKNOWN_KIND: VaultKind = { secret: true };

export function vaultKind(name: string): VaultKind {
  return Object.prototype.hasOwnProperty.call(VAULT_KINDS, name) ? VAULT_KINDS[name as VaultKindName] : UNKNOWN_KIND;
}

export function hasHistory(name: string): name is HistoryKind {
  return vaultKind(name).history === true;
}

/** 이 기기에 둘 때 잠가 둘 기록인가. */
export function isSecretRecord(kind: string, record: JsonObject): boolean {
  const { secret = false } = vaultKind(kind);
  return typeof secret === "function" ? secret(record) : secret;
}
