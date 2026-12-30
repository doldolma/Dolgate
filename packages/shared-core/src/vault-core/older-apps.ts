/*
 * 이미 나간 앱 때문에 하는 일을 여기 모은다. 그 앱들은 고칠 수 없으므로 새 앱이 올릴 때 맞춰 준다. 그 버전을 쓰는 사람이 없어지면 여기서
 * 지우면 된다.
 */
import type { JsonObject } from "./json-merge";
import type { Vault } from "./vault";

/** "이 볼트를 다루려면 앱이 이 수준은 되어야 한다"고 서버에 알리는 머리. 서버가 계정마다 가장 높은 것을 기억해, 못 미치는 앱을 막는다. */
const DATA_FLOOR_HEADER = "X-Dolgate-Sync-Data-Floor";

/**
 * 1.8.10 까지의 데스크톱이 알던 호스트 종류. 늘어나지 않는다 — 그 앱이 무엇을 알았는지의 기록이다. 그 앱은 모르는 종류를 SSH 로 고쳐 쓰거나
 * 빈 화면이 된다. 1.9.0 부터는 모르는 종류도 그대로 두므로 수준은 하나로 된다.
 */
const KINDS_KNOWN_TO_1_8_10 = new Set(["ssh", "aws-ec2", "aws-ecs", "warpgate-ssh", "serial"]);

/** 올릴 때 싣는 머리 — 1.8.10 까지의 앱이 이 볼트를 만지면 안 되면. 팀은 모두 그 뒤에 생겼다. */
export function dataFloorHeaders(vault: Vault, isTeam: boolean): Record<string, string> {
  const needsNewer = isTeam || vault.list("hosts").some(({ kind }) => !KINDS_KNOWN_TO_1_8_10.has(String(kind)));
  return needsNewer ? { [DATA_FLOOR_HEADER]: "1" } : {};
}

const CREATED_AT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3})\d*)?Z$/;

/**
 * 만든 시각의 밀리초 뒤에 고친 시각을 도장처럼 붙인다. 1.10.1 앱은 도장이 맞지 않는 호스트·그룹을 더 옛 앱이 고친 것으로 보고, 비운 메모
 * 같은 것을 제 것으로 되살린다.
 */
export function stamped(record: JsonObject): JsonObject {
  const [, seconds, millis = ""] = CREATED_AT.exec(String(record.createdAt)) ?? [];
  return seconds ? { ...record, createdAt: `${seconds}.${millis.padEnd(3, "0")}${Date.parse(String(record.updatedAt)) || 0}Z` } : record;
}
