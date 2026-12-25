import { useEffect, useState } from 'react';
import type { ChangedKind, VaultChangeSet } from '@shared';
import { listRecordChanges } from '../services/desktop/vault-history';
import { useAppStore } from '../store/appStore';

const NO_SETS: VaultChangeSet[] = [];

/** 레코드 하나의 이력, 새것부터. 레코드가 없으면(호스트의 경로로만 있는 그룹) 비어 있고, 아직 읽는 중이면 null 이다. */
export function useRecordChanges(vaultId: string, kind: ChangedKind, recordId: string | null): VaultChangeSet[] | null {
  const key = `${vaultId}/${kind}/${recordId}`;
  const [loaded, setLoaded] = useState<{ key: string; sets: VaultChangeSet[] } | null>(null);
  // 저장하거나 동기화로 받을 때마다 새로 온다 — 그때 이력도 다시 읽는다.
  const syncedHosts = useAppStore((state) => state.hosts);
  const syncedGroups = useAppStore((state) => state.groups);
  useEffect(() => {
    if (!recordId) {
      return undefined;
    }
    let cancelled = false;
    // 브리지가 없으면 동기적으로 던진다 — Promise 로 감싸야 .catch 가 잡는다.
    void Promise.resolve()
      .then(() => listRecordChanges(vaultId, kind, recordId))
      .catch(() => NO_SETS)
      .then((sets) => {
        if (!cancelled) {
          setLoaded({ key, sets });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [key, kind, recordId, syncedGroups, syncedHosts, vaultId]);
  return recordId ? (loaded?.key === key ? loaded.sets : null) : NO_SETS;
}
