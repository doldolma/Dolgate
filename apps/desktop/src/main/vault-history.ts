import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  withChange,
  writeTimeAfter,
  type ChangeAuthor,
  type ChangedKind,
  type ChangeLog,
  type RecordChange,
} from "@shared";
import { localDeviceName } from "./local-device-name";
import type { DesktopVaultData, StoredChangeLog } from "./state-storage";
import { PERSONAL_VAULT_ID } from "./vault-root";

/*
 * 볼트 이력을 적는다. 규칙은 shared-core vault-changes.ts 에 있고 개인·팀 볼트가 같은 것을 쓴다. 받은 것과 합치는 것은
 * vault-history-sync.ts, 보고 복원하는 것은 vault-history-service.ts 다.
 *
 * - 레코드는 볼트 뿌리의 edit() 를 거친 쓰기가 끝날 때 적는다(vault-write-times.ts settle). 지운 것은 지움 대기열에 넣을 때 적는다
 *   (SyncOutboxRepository) — 서버로 가는 지움과 시각이 같아야 받은 쪽이 같은 것으로 본다.
 * - 비밀번호와 AWS 프로필은 내용이 잠근 값에 있어 저장하는 곳(SecretStore·TeamSecretStore·AwsProfileRepository)이 적는다.
 */

/** 저장 하나. 그 안에서 바뀐 것은 이력에 한 묶음으로 보인다. */
type Save = Pick<RecordChange, "set" | "by" | "restore">;

const saves = new AsyncLocalStorage<Save>();
let readAuthor: () => ChangeAuthor | undefined = () => undefined;

/** 이력에 적을 사람(지금 로그인한 계정)을 읽는 곳을 붙인다. */
export function setChangeAuthor(read: () => ChangeAuthor | undefined): void {
  readAuthor = read;
}

/** run 안에서 고친 것을 저장 하나로 묶는다. by 를 주지 않으면 지금 로그인한 사람이다. */
export function asOneSave<T>(run: () => T, by?: ChangeAuthor): T {
  return saves.run({ set: randomUUID(), by: by ?? readAuthor() }, run);
}

/** run 안에서 고친 것을 이력에서 복원한 것으로 묶는다 — 누가 복원했는지 남는다. */
export function asOneRestore<T>(run: () => T): T {
  return saves.run({ set: randomUUID(), by: readAuthor(), restore: true }, run);
}

/**
 * 그 볼트에 적을 지금 저장. asOneSave 밖에서 쓴 것은 그 쓰기 하나가 묶음이다. 개인 볼트에는 어느 컴퓨터에서 고쳤는지도 적는다.
 */
export function currentSave(vaultId: string): Save {
  const save = saves.getStore() ?? { set: randomUUID(), by: readAuthor() };
  return vaultId === PERSONAL_VAULT_ID ? { ...save, by: { ...save.by, device: localDeviceName() } } : save;
}

/** 줄의 내용을 여닫는 법 — 비밀번호의 이력은 이 기기에서도 잠가 둔다(secret-store.ts). */
export interface ChangeLogSeal {
  open(log: StoredChangeLog): RecordChange[];
  close(log: ChangeLog): StoredChangeLog;
}

const PLAIN: ChangeLogSeal = { open: (log) => log.changes, close: (log) => log };

/** 이 기기의 줄에 변경 하나를 적는다. */
export function writeChange(
  data: DesktopVaultData,
  deviceId: string,
  kind: ChangedKind,
  recordId: string,
  change: RecordChange,
  seal: ChangeLogSeal = PLAIN,
): void {
  const index = data.changes.findIndex(
    (log) => log.kind === kind && log.recordId === recordId && log.deviceId === deviceId,
  );
  const current = data.changes[index];
  const next = seal.close({
    id: current?.id ?? randomUUID(),
    kind,
    recordId,
    deviceId,
    changes: withChange(kind, current ? seal.open(current) : [], change),
    updatedAt: writeTimeAfter(new Date().toISOString(), current?.updatedAt),
  });
  if (current) {
    data.changes[index] = next;
  } else {
    data.changes.push(next);
  }
}
