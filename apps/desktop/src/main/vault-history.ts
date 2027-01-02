import { AsyncLocalStorage } from "node:async_hooks";
import { newId, PERSONAL_VAULT_ID, type ChangeAuthor, type VaultSave } from "@shared";
import { localDeviceName } from "./local-device-name";

/*
 * 볼트 이력에 적을 "누가, 어느 저장에서". 무엇을 어떻게 고쳤는지는 볼트가 저절로 적는다(shared-core vault-core). 보고 복원하는 것은
 * vault-history-service.ts 다.
 */

const saves = new AsyncLocalStorage<VaultSave>();
let readAuthor: () => ChangeAuthor | undefined = () => undefined;
let waitUntilSaved: () => Promise<void> = async () => undefined;

/** 이력에 적을 사람(지금 로그인한 계정)을 읽는 곳을 붙인다. */
export function setChangeAuthor(read: () => ChangeAuthor | undefined): void {
  readAuthor = read;
}

/** 고친 것이 파일에 적히기를 기다리는 것을 붙인다(vaults.ts). */
export function setVaultsSaved(wait: () => Promise<void>): void {
  waitUntilSaved = wait;
}

/** 여태 고친 것이 파일에 다 적힐 때까지 기다린다. 적지 못하면 던진다. */
export function vaultsSaved(): Promise<void> {
  return waitUntilSaved();
}

/** run 안에서 고친 것을 저장 하나로 묶는다. by 를 주지 않으면 지금 로그인한 사람이다. */
export function asOneSave<T>(run: () => T, by?: ChangeAuthor): T {
  return saves.run({ set: newId(), by: by ?? readAuthor() }, run);
}

/** run 안에서 고친 것을 이력에서 복원한 것으로 묶는다 — 누가 복원했는지 남는다. */
export function asOneRestore<T>(run: () => T): T {
  return saves.run({ set: newId(), by: readAuthor(), restore: true }, run);
}

/** 그 볼트에 적을 지금 저장. 개인 볼트에는 어느 컴퓨터에서 고쳤는지도 적는다. */
export function currentSave(vaultId: string): Partial<VaultSave> {
  const save = saves.getStore() ?? { by: readAuthor() };
  return vaultId === PERSONAL_VAULT_ID ? { ...save, by: { ...save.by, device: localDeviceName() } } : save;
}
