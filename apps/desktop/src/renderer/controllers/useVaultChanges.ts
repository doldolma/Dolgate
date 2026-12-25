import { useCallback, useEffect, useRef, useState } from 'react';
import type { VaultChangeSet } from '@shared';
import { listVaultChanges } from '../services/desktop/vault-history';

const NO_SETS: VaultChangeSet[] = [];

export interface VaultChangesState {
  /** 받은 묶음(새것부터). */
  sets: VaultChangeSet[];
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  /** 더 오래된 묶음을 받는다(목록 끝까지 내려왔을 때). */
  loadMore: () => void;
  /** 받은 만큼 처음부터 다시 받는다 — 복원한 뒤 "복원됨"과 새로 생긴 묶음을 보이게. 보던 자리는 그대로다. */
  reload: () => void;
}

/**
 * 볼트 하나에서 바뀐 것. 처음에 한 쪽을 받고, 내려가면 더 받는다.
 */
export function useVaultChanges(vaultId: string): VaultChangesState {
  const [sets, setSets] = useState<VaultChangeSet[]>(NO_SETS);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  // 볼트를 바꾸거나 다시 받으면 늦게 온 옛 응답을 버린다.
  const generationRef = useRef(0);
  const setsRef = useRef(sets);
  setsRef.current = sets;
  const nextBeforeRef = useRef(nextBefore);
  nextBeforeRef.current = nextBefore;
  const loadingMoreRef = useRef(false);

  /** 최신부터 적어도 count 묶음(또는 끝까지)을 받는다. */
  const fetchFromTop = useCallback(async (vault: string, count: number) => {
    const collected: VaultChangeSet[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await listVaultChanges(vault, before === undefined ? undefined : { before });
      collected.push(...page.sets);
      if (page.nextBefore === null || collected.length >= count) {
        return { sets: collected, nextBefore: page.nextBefore };
      }
      before = page.nextBefore;
    }
  }, []);

  const load = useCallback(
    (vault: string, count: number, keepShown: boolean) => {
      const generation = ++generationRef.current;
      loadingMoreRef.current = false;
      setError(null);
      if (!keepShown) {
        setSets(NO_SETS);
        setNextBefore(null);
      }
      setLoading(true);
      // 브리지가 없으면 동기적으로 던진다 — Promise 로 감싸야 .catch 가 잡는다.
      void Promise.resolve()
        .then(() => fetchFromTop(vault, count))
        .then((page) => {
          if (generation !== generationRef.current) {
            return;
          }
          setSets(page.sets);
          setNextBefore(page.nextBefore);
        })
        .catch((reason: unknown) => {
          if (generation === generationRef.current) {
            setError(reason instanceof Error ? reason.message : String(reason));
          }
        })
        .finally(() => {
          if (generation === generationRef.current) {
            setLoading(false);
          }
        });
    },
    [fetchFromTop],
  );

  useEffect(() => load(vaultId, 1, false), [load, vaultId]);

  const reload = useCallback(
    () => load(vaultId, Math.max(1, setsRef.current.length), true),
    [load, vaultId],
  );

  const loadMore = useCallback(() => {
    const before = nextBeforeRef.current;
    if (before === null || loadingMoreRef.current) {
      return;
    }
    const generation = generationRef.current;
    loadingMoreRef.current = true;
    setLoading(true);
    void Promise.resolve()
      .then(() => listVaultChanges(vaultId, { before }))
      .then((page) => {
        if (generation !== generationRef.current) {
          return;
        }
        setSets((current) => {
          const known = new Set(current.map((set) => set.set));
          return [...current, ...page.sets.filter((set) => !known.has(set.set))];
        });
        setNextBefore(page.nextBefore);
      })
      .catch((reason: unknown) => {
        if (generation === generationRef.current) {
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      })
      .finally(() => {
        if (generation === generationRef.current) {
          loadingMoreRef.current = false;
          setLoading(false);
        }
      });
  }, [vaultId]);

  return { sets, loading, error, hasMore: nextBefore !== null, loadMore, reload };
}
