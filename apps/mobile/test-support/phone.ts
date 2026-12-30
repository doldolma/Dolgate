import { act } from 'react-test-renderer';
import {
  base64ToBytes,
  computeVaultDekVerifier,
  createVaultKdfDescriptor,
  type AuthSession,
} from '@dolssh/shared-core';
import { createDefaultMobileSettings } from '../src/lib/mobile';
import {
  resetMobileStoreRuntimeForTests,
  useMobileAppStore,
} from '../src/store/useMobileAppStore';
import { forgetVaults, vaultStorage } from '../src/store/vaults';
import { jsonResponse, type FakeRoute } from './fake-sync';
import { savedApp, savedKeychain } from './storage';

/*
 * 폰 한 대 — 앱 전체(스토어·볼트·동기화)를 저장소째 켜고 끈다. 로그인하고 볼트를 연 폰에서 시작한다.
 */

export const PHONE_KEY = 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=';
export const PHONE_SERVER = 'https://sync.example.com';
const EPOCH = 1;
const kdf = createVaultKdfDescriptor();

export const store = () => useMobileAppStore.getState();

export function phoneSession(userId = 'user-1'): AuthSession {
  return {
    user: { id: userId, email: `${userId}@example.com` },
    tokens: {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      expiresInSeconds: 900,
    },
    vaultBootstrap: {
      version: 2,
      wrappedDekBase64: 'wrapped',
      epoch: EPOCH,
      dekVerifierBase64: computeVaultDekVerifier(base64ToBytes(PHONE_KEY)),
      kdf,
    },
    offlineLease: {
      token: 'offline-token',
      issuedAt: '2026-12-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      verificationPublicKeyPem: 'public-key',
    },
    syncServerTime: '2026-12-01T00:00:00.000Z',
  };
}

/** 동기화 밖의 요청 — 토큰 갱신과 로그아웃. */
export const accountRoutes: FakeRoute = url => {
  if (url.pathname === '/auth/refresh') {
    return jsonResponse(phoneSession());
  }
  return url.pathname === '/auth/logout' ? jsonResponse({}) : undefined;
};

/** 앞서 로그인하고 볼트를 열어 둔 폰으로 만든다. 앱은 아직 꺼져 있다. */
export function signInPhone(): void {
  savedKeychain.set(
    'dolgate.mobile.auth-session',
    JSON.stringify({ ...phoneSession(), issuerServerUrl: PHONE_SERVER }),
  );
  savedKeychain.set(
    'dolgate.mobile.vault-cache-v2',
    JSON.stringify({
      version: 2,
      owner: { userId: 'user-1', serverUrl: PHONE_SERVER },
      dekBase64: PHONE_KEY,
      epoch: EPOCH,
      wrapRevision: 0,
      wrappedDekBase64: 'wrapped',
      kdf,
      dekVerifierBase64: computeVaultDekVerifier(base64ToBytes(PHONE_KEY)),
    }),
  );
  if (!savedApp.has('dolgate-mobile-store')) {
    savedApp.set(
      'dolgate-mobile-store',
      JSON.stringify({
        state: {
          settings: { ...createDefaultMobileSettings(), serverUrl: PHONE_SERVER },
        },
        version: 0,
      }),
    );
  }
}

/** 앱을 켠다. 폰에 저장된 것을 읽고 시작한다. */
export async function launchPhone(): Promise<void> {
  const saved = [new Map(savedApp), new Map(savedKeychain)];
  await act(async () => {
    useMobileAppStore.setState(useMobileAppStore.getInitialState(), true);
    await tick();
    restore(savedApp, saved[0]);
    restore(savedKeychain, saved[1]);
    await useMobileAppStore.persist.rehydrate();
    await store().initializeApp();
  });
}

/** 앱을 끈다. 저장한 것만 남는다. */
export async function quitPhone(): Promise<void> {
  await vaultStorage.flush();
  const saved = [new Map(savedApp), new Map(savedKeychain)];
  resetMobileStoreRuntimeForTests();
  await forgetVaults();
  restore(savedApp, saved[0]);
  restore(savedKeychain, saved[1]);
}

export async function restartPhone(): Promise<void> {
  await quitPhone();
  await launchPhone();
}

function restore(target: Map<string, string>, saved: Map<string, string>): void {
  target.clear();
  saved.forEach((value, key) => target.set(key, value));
}

const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 그렇게 될 때까지 기다린다. 끝내 안 되면 던진다. */
export async function until(
  what: string,
  check: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`기다려도 되지 않았다: ${what}`);
    }
    await act(() => tick(5));
  }
}

/** 다 맞출 때까지 기다린다. */
export const untilSynced = () =>
  until(
    '맞춤',
    () => store().syncStatus.status === 'ready' && !store().syncStatus.pendingPush,
  );
