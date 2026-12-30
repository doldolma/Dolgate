/*
 * 볼트 — 데스크톱과 폰이 함께 쓰는 하나뿐인 코어. 볼트를 읽고 고치고 서버와 맞추는 것은 모두 여기를 거친다.
 *
 * vault.ts 가 기록을 든다. records/ 가 종류마다의 모양과 고치기, vault-set.ts 가 개인과 팀 볼트 묶음, account-sync.ts 가 동기화다. 새 종류는
 * kinds.ts 에 한 줄과 records/ 에 파일 하나를 더한다.
 */
export { AccountSync, type AccountSyncOptions, type SyncSession, type TeamSyncState, type TeamSyncStatus } from "./account-sync";
export { FormerRecords, type FormerPosition } from "./former";
export { recordedContent, type VaultSave } from "./history";
export {
  sendSyncRequest,
  SyncHttpError,
  SyncTimeoutError,
  type SyncHttpRequest,
  type SyncHttpResponse,
  type SyncTransport,
} from "./http";
export { isUuid, newId } from "./ids";
export { mergeJson, sameJson, type JsonObject } from "./json-merge";
export { VAULT_KINDS, type HistoryKind, type VaultKindName } from "./kinds";
export { LocalValues, type LocalValueName } from "./local-values";
export type { TeamActivityItem, TeamActivityQuery, TeamMemberChange, TeamReplayState, TeamReplayStatus } from "./log-lines";
export { utf8ByteLength } from "./push-batches";
export { openRecord, RecordCipherError, sealRecord } from "./record-cipher";
export { AwsProfiles, type AwsProfileInput } from "./records/aws-profiles";
export { Credentials } from "./records/credentials";
export { DnsOverrides, showDnsOverride } from "./records/dns-overrides";
export { Groups, type GroupRemoval } from "./records/groups";
export { Hosts, showHost, type ChangeNotes } from "./records/hosts";
export { KnownHosts, type KnownHostSlot } from "./records/known-hosts";
export { MyTeamValues } from "./records/my-team-values";
export { PortForwards, showPortForward } from "./records/port-forwards";
export { AccountSettings } from "./records/settings";
export { Snippets } from "./records/snippets";
export { Tailnets } from "./records/tailnets";
export { Workspaces } from "./records/workspaces";
export { PERSONAL_VAULT_ID, type PersonalScope, type TeamScope, type VaultScope } from "./scope";
export { describeTooLarge, type RefusedRecord, type SyncStop, type SyncTiming } from "./sync";
export {
  keyOf as vaultRecordKey,
  Vault,
  VaultReadOnlyError,
  type FormerRecord,
  type RecordId,
  type StoredRecord,
  type StoredVault,
  type VaultCursor,
  type VaultRecord,
} from "./vault";
export type { LogPart, OwnLog, ReceivedLog, StoredLog } from "./vault-log";
export { VaultLogs, type LogStore, type VaultLogsOptions } from "./vault-logs";
export {
  runAll,
  VaultSet,
  type StoredContents,
  type TeamInfo,
  type VaultContents,
  type VaultSetChange,
  type VaultSetOptions,
  type VaultStore,
} from "./vault-set";
