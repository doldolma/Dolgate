import type { ChangedKind, VaultChangeRef } from '@shared';
import { desktopApi } from '../desktopApi';

/** 볼트에서 바뀐 것, 새것부터. before 를 주면 그 묶음의 앞을 준다. */
export function listVaultChanges(vaultId: string, query?: { before?: string }) {
  return desktopApi.vaultHistory.list(vaultId, query);
}

/** 레코드 하나의 이력, 새것부터. */
export function listRecordChanges(vaultId: string, kind: ChangedKind, recordId: string) {
  return desktopApi.vaultHistory.listRecord(vaultId, kind, recordId);
}

/** 그 변경을 복원한다. 그 뒤에 바뀐 것을 덮게 되면 overwrite 없이는 묻기만 한다. */
export function restoreVaultChange(vaultId: string, change: VaultChangeRef, options?: { overwrite?: boolean }) {
  return desktopApi.vaultHistory.restore(vaultId, change, options);
}
