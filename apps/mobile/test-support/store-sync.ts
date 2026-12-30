import type { MobileVaultSync, VaultSyncOptions } from '../src/store/vault-sync';

/*
 * 스토어가 만든 동기화를 시험에서 쓴다 — 진짜 동기화 그대로이고, 만든 것을 잡아 둘 뿐이다. 시험 파일에서 이렇게 끼운다.
 *
 *   jest.mock('../src/store/vault-sync', () => require('../test-support/store-sync').capturingVaultSync());
 */
type VaultSyncModule = typeof import('../src/store/vault-sync');

let created: MobileVaultSync | null = null;

export function capturingVaultSync(): VaultSyncModule {
  const actual = jest.requireActual<VaultSyncModule>('../src/store/vault-sync');
  return {
    ...actual,
    MobileVaultSync: class extends actual.MobileVaultSync {
      constructor(options: VaultSyncOptions) {
        super(options);
        created = this;
      }
    },
  };
}

/** 팀에서 빠졌다 — 동기화가 서버의 팀 목록에서 빠진 팀을 지울 때와 같은 길이다. */
export function leaveTeam(teamId: string): void {
  if (!created) {
    throw new Error('the store did not create its sync');
  }
  created.removeTeam(teamId);
}
