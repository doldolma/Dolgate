import { useMemo, useSyncExternalStore } from 'react';
import {
  normalizeServerUrl,
  PERSONAL_VAULT_ID,
  VaultLogs,
  VaultSet,
  type ChangeAuthor,
  type VaultContents,
} from '@dolssh/shared-core';
import { AsyncStorage, getOrCreateClientInstallationId, vaultKeychain } from '../lib/mobile';
import { adoptFormerVaults, dropFormerVaults } from './former-vaults';
import { LOG_QUEUE_BYTES, LogStorage } from './log-storage';
import { VaultStorage } from './vault-storage';

/*
 * 이 앱의 볼트 묶음 — 앱에 하나다. 스토어와 화면은 호스트·자격 증명 등을 이것으로만 읽고 고친다.
 *
 * 비어 있는 채로 만들고, 앱을 켤 때 둘로 나눠 담는다. 앱 저장소의 것으로 목록을 바로 보이고(loadVaults), 키체인의 것을 더한다
 * (unsealVaults). 동기화와 고치기는 키체인의 것까지 담은 뒤에 한다.
 */

/** 볼트가 스토어에서 읽는 것. */
interface VaultContext {
  /** 이 폰에서 팀을 쓰는가. */
  teamsEnabled(): boolean;
  /** 이력에 적을, 지금 로그인한 사람. */
  author(): ChangeAuthor;
}

let context: VaultContext = { teamsEnabled: () => false, author: () => ({}) };
let deviceId = '';

export const vaultStorage = new VaultStorage(AsyncStorage, vaultKeychain);

export const vaults = new VaultSet({
  store: vaultStorage,
  deviceId: () => deviceId,
  // 개인 볼트의 이력에는 폰에서 고쳤다고도 적는다.
  currentSave: vaultId => ({ by: { ...context.author(), ...(vaultId === PERSONAL_VAULT_ID ? { device: 'Mobile' } : {}) } }),
  teamsEnabled: () => context.teamsEnabled(),
});

const logStorage = new LogStorage(AsyncStorage);

/** 볼트의 로그. 폰은 로그를 보이지 않는다 — 팀 호스트에서 한 일(session-log.ts)을 올리기만 한다. */
export const logs = new VaultLogs({ vaults, client: 'mobile', queueBytes: LOG_QUEUE_BYTES });

export function bindVaults(next: VaultContext): void {
  context = next;
}

// ── 여닫기 ────────────────────────────────────────────────────────────────

export async function loadVaults(): Promise<void> {
  const [stored] = await Promise.all([vaultStorage.load(), logStorage.read()]);
  vaults.load(stored);
  logs.open(logStorage);
  noteVaultsChanged();
}

/** 이 계정의 볼트로 연다. 폰에 남아 있던 것이 다른 계정의 것이면 비우고, 옛 앱이 두던 것이 있으면 옮긴다. */
export async function unsealVaults(userId: string, serverUrl: string): Promise<void> {
  const owner = `${userId}@${normalizeServerUrl(serverUrl)}`;
  if (!vaultStorage.isOpen(owner)) {
    if (vaultStorage.owner !== null && vaultStorage.owner !== owner) {
      await forgetVaults();
    }
    vaultStorage.owner = owner;
    deviceId = await getOrCreateClientInstallationId();
    await vaultStorage.loadSealed(contents(), stored => vaults.load(stored));
  }
  // 읽는 사이 계정을 나갔으면 담지 않는다.
  const adopted = await adoptFormerVaults(vaults, () => vaultStorage.isOpen(owner));
  noteVaultsChanged();
  if (adopted && (await vaultStorage.flush())) {
    await dropFormerVaults();
  }
}

/** 아직 안 올린 로그까지 모두 지우고, 폰에서 지워질 때까지 기다린다 — 로그아웃했거나 다른 계정으로 들어왔다. */
export async function forgetVaults(): Promise<void> {
  vaultStorage.forgetOwner();
  vaults.clear();
  logs.close();
  logStorage.list().forEach(vaultId => logStorage.remove(vaultId));
  logs.open(logStorage);
  noteVaultsChanged();
  await Promise.all([dropFormerVaults(), vaultStorage.flush(), logStorage.flush()]);
}

function contents(): VaultContents[] {
  const { vault, local } = vaults.personal;
  return [{ id: PERSONAL_VAULT_ID, team: null, vault, mine: null, local }, ...vaults.listTeams().map(({ id }) => vaults.getTeam(id)!)];
}

// ── 화면 ─────────────────────────────────────────────────────────────────

let revision = 0;
const watchers = new Set<() => void>();
vaults.onChange(noteVaultsChanged);

/** 화면이 볼트를 다시 읽게 한다. 기록이 바뀌면 저절로 부르고, 팀이 생기거나 빠졌을 때처럼 기록 밖의 것이 바뀌면 직접 부른다. */
export function noteVaultsChanged(): void {
  revision += 1;
  watchers.forEach(watcher => watcher());
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}

/** 볼트에서 고른 것. 볼트가 바뀌거나 deps 가 바뀔 때만 다시 고른다. */
export function useVaults<T>(pick: () => T, deps: readonly unknown[] = []): T {
  const current = useSyncExternalStore(watch, () => revision);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(pick, [current, ...deps]);
}
