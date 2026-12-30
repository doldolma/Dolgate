import {
  CreateTokenCommand,
  RegisterClientCommand,
  SSOOIDCClient,
  type CreateTokenCommandOutput,
} from '@aws-sdk/client-sso-oidc';
import { GetRoleCredentialsCommand, SSOClient } from '@aws-sdk/client-sso';
import { randomBytes } from '@noble/ciphers/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { Buffer } from 'buffer';
import * as Keychain from 'react-native-keychain';

import { t } from '../i18n';
import { keepAnswersOffDisk } from './aws-runtime';
import {
  closeAwsSsoBrowser,
  openAwsSsoBrowser,
  startAwsSsoLoopback,
  stopAwsSsoLoopback,
} from './aws-sso-bridge';

// 폰이 AWS SSO 에 직접 로그인한다 — 데스크톱(aws-sso-login.ts)과 같은 PKCE·루프백 흐름이다. 로그인 토큰은
// 키체인에 두고, 임시 키는 두지 않고 연결할 때마다 새로 받는다.

const LOGIN_TOKENS_SERVICE = 'dolgate.mobile.aws-sso-tokens';
const SCOPE = 'sso:account:access';
const LOGIN_TIMEOUT_MS = 10 * 60_000;
/** 기다리는 화면이 이만큼 지나도 뜨지 않으면(다른 창이 막고 있으면) 브라우저를 그냥 연다. */
const VIEW_TIMEOUT_MS = 1_500;
/** 곧 끝날 토큰은 쓰지 않는다 — 받아 든 사이에 끝날 수 있다. */
const EXPIRY_MARGIN_MS = 60_000;

/** 로그인하는 곳. 계정·역할이 달라도 여기가 같으면 로그인 한 번을 같이 쓴다. */
interface Portal {
  startUrl: string;
  region: string;
}

export interface AwsSsoRole extends Portal {
  accountId: string;
  roleName: string;
}

export interface AwsSsoRoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** 브라우저 로그인을 기다리는 동안의 화면. 다 뜨면 `shown` 을 부른다. */
export interface AwsSsoLoginView {
  show(login: { browserUrl: string; cancel: () => void; shown: () => void }): void;
  hide(): void;
}

interface SavedLogin {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
  clientId: string;
  clientSecret: string;
}

export async function getAwsSsoRoleCredentials(
  role: AwsSsoRole,
  view: AwsSsoLoginView,
): Promise<AwsSsoRoleCredentials> {
  const accessToken = await getAccessToken(role, view);
  try {
    return await fetchRoleCredentials(role, accessToken);
  } catch (error) {
    if ((error as Error | null)?.name !== 'UnauthorizedException') {
      throw error;
    }
  }
  // AWS 가 저장된 로그인을 받지 않는다(AWS 에서 로그아웃했거나 관리자가 끊었다). 한 번만 다시 얻는다.
  return fetchRoleCredentials(role, await getAccessToken(role, view, accessToken));
}

async function fetchRoleCredentials(
  role: AwsSsoRole,
  accessToken: string,
): Promise<AwsSsoRoleCredentials> {
  const { roleCredentials } = await keepAnswersOffDisk(new SSOClient({ region: role.region })).send(
    new GetRoleCredentialsCommand({
      accountId: role.accountId,
      roleName: role.roleName,
      accessToken,
    }),
  );
  if (!roleCredentials?.accessKeyId || !roleCredentials.secretAccessKey) {
    throw new Error(t('aws.ssoRoleCredentialFailed'));
  }
  return {
    accessKeyId: roleCredentials.accessKeyId,
    secretAccessKey: roleCredentials.secretAccessKey,
    sessionToken: roleCredentials.sessionToken,
  };
}

/** 지금 얻고 있는 토큰. 브라우저와 루프백은 한 벌뿐이라 한 번에 하나만 얻는다. */
let obtaining: { portal: string; accessToken: Promise<string> } | null = null;

/** `rejected` 는 AWS 가 받지 않은 토큰이다. 저장된 것이 그것이면 쓰지 않는다. */
async function getAccessToken(
  portal: Portal,
  view: AwsSsoLoginView,
  rejected?: string,
): Promise<string> {
  const key = portalKey(portal);
  while (obtaining && obtaining.portal !== key) {
    await obtaining.accessToken.catch(() => undefined);
  }
  // 같은 곳에 함께 붙는 호스트들은 로그인 한 번을 같이 기다린다.
  if (!obtaining) {
    obtaining = {
      portal: key,
      accessToken: obtainAccessToken(key, portal, view, rejected).finally(() => {
        obtaining = null;
      }),
    };
  }
  return obtaining.accessToken;
}

async function obtainAccessToken(
  key: string,
  portal: Portal,
  view: AwsSsoLoginView,
  rejected?: string,
): Promise<string> {
  const startedIn = accountEpoch;
  const saved = (await loadLogins())[key];
  if (
    saved &&
    saved.accessToken !== rejected &&
    saved.expiresAt - EXPIRY_MARGIN_MS > Date.now()
  ) {
    return saved.accessToken;
  }
  const login =
    (saved && (await refreshLogin(portal, saved))) ||
    (await signInWithBrowser(portal, view));
  if (startedIn !== accountEpoch) {
    throw new Error(t('aws.ssoCancelled'));
  }
  // 저장하지 못해도 이번 연결은 된다. 다음에 다시 로그인할 뿐이다.
  await changeLogins((logins) => ({ ...logins, [key]: login })).catch((error) =>
    console.warn('[aws-sso] could not save the login', error),
  );
  return login.accessToken;
}

/** 갱신한다. AWS 가 거절하면 null — 다시 로그인해야 한다. 닿지 못한 것은 오류로 올린다. */
async function refreshLogin(
  portal: Portal,
  saved: SavedLogin,
): Promise<SavedLogin | null> {
  if (!saved.refreshToken) {
    return null;
  }
  try {
    const token = await oidcClient(portal).send(
      new CreateTokenCommand({
        clientId: saved.clientId,
        clientSecret: saved.clientSecret,
        grantType: 'refresh_token',
        refreshToken: saved.refreshToken,
      }),
    );
    return toSavedLogin(token, saved, saved.refreshToken);
  } catch (error) {
    if ((error as { $fault?: string } | null)?.$fault === 'client') {
      return null;
    }
    throw error;
  }
}

async function signInWithBrowser(
  portal: Portal,
  view: AwsSsoLoginView,
): Promise<SavedLogin> {
  const { redirectUri } = await startAwsSsoLoopback();
  try {
    const oidc = oidcClient(portal);
    const { clientId, clientSecret } = await oidc.send(
      new RegisterClientCommand({
        clientName: 'Dolgate Mobile',
        clientType: 'public',
        issuerUrl: portal.startUrl,
        redirectUris: [redirectUri],
        grantTypes: ['authorization_code', 'refresh_token'],
        scopes: [SCOPE],
      }),
    );
    if (!clientId || !clientSecret) {
      throw new Error(t('aws.ssoBrowserFailed'));
    }

    const state = base64Url(randomBytes(24));
    const codeVerifier = base64Url(randomBytes(32));
    const browserUrl = buildAuthorizeUrl({
      region: portal.region,
      clientId,
      redirectUri,
      state,
      codeChallenge: base64Url(sha256(new TextEncoder().encode(codeVerifier))),
    });

    const code = waitForCode(state);
    // iOS 는 화면 둘을 한꺼번에 띄우면 하나를 버린다. 기다리는 화면이 다 뜬 뒤에 그 위로 브라우저를 연다 —
    // 그래야 브라우저를 닫았을 때 취소할 곳이 있다.
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const shown = new Promise<void>((resolve) => {
      giveUp = setTimeout(resolve, VIEW_TIMEOUT_MS);
      view.show({ browserUrl, cancel: cancelWaiting, shown: resolve });
    });
    await Promise.race([shown, code]).finally(() => clearTimeout(giveUp));
    await openAwsSsoBrowser(browserUrl);
    const token = await oidc.send(
      new CreateTokenCommand({
        clientId,
        clientSecret,
        grantType: 'authorization_code',
        code: await code,
        redirectUri,
        codeVerifier,
      }),
    );
    return toSavedLogin(token, { clientId, clientSecret });
  } catch (error) {
    throw withAwsReason(error);
  } finally {
    cancelWaiting();
    await closeAwsSsoBrowser().catch(() => undefined);
    await stopAwsSsoLoopback().catch(() => undefined);
    view.hide();
  }
}

/** 브라우저가 돌려줄 답을 기다리는 로그인. */
let waiting: {
  state: string;
  resolve: (code: string) => void;
  reject: (error: Error) => void;
} | null = null;

function waitForCode(state: string): Promise<string> {
  const code = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => settle(() => reject(new Error(t('aws.ssoTimeout')))),
      LOGIN_TIMEOUT_MS,
    );
    const settle = (done: () => void) => {
      clearTimeout(timer);
      waiting = null;
      done();
    };
    waiting = {
      state,
      resolve: (value) => settle(() => resolve(value)),
      reject: (error) => settle(() => reject(error)),
    };
  });
  // 브라우저를 여는 사이 취소될 수 있다. 부른 쪽이 기다리기 전이라도 처리되지 않은 거절로 남기지 않는다.
  code.catch(() => undefined);
  return code;
}

function cancelWaiting(): void {
  waiting?.reject(new Error(t('aws.ssoCancelled')));
}

/**
 * 앱으로 들어온 딥링크(`dolgate://aws-sso/callback?…`)를 받는다. 지금 열어 둔 로그인의 답이 아니면 버린다 —
 * 앞 로그인의 답이거나 다른 곳에서 만든 것이다.
 */
export function receiveAwsSsoCallback(rawUrl: string): void {
  if (!waiting || !rawUrl.startsWith('dolgate://aws-sso/callback')) {
    return;
  }
  const params = new URL(rawUrl).searchParams;
  const refusal = params.get('error_description')?.trim() || params.get('error')?.trim();
  if (refusal) {
    waiting.reject(new Error(refusal));
    return;
  }
  const code = params.get('code');
  if (code && params.get('state') === waiting.state) {
    waiting.resolve(code);
  }
}

/** 로그아웃·서버 바꾸기로 계정이 바뀐 횟수. 그 전에 시작한 로그인은 저장하지 않는다. */
let accountEpoch = 0;

/** 이 폰의 AWS 로그인을 모두 지운다. 로그아웃하거나 서버를 바꿀 때 부른다. */
export async function forgetAwsSsoLogins(): Promise<void> {
  accountEpoch += 1;
  cancelWaiting();
  await changeLogins(() => ({}));
}

type SavedLogins = Record<string, SavedLogin>;

async function loadLogins(): Promise<SavedLogins> {
  const found = await Keychain.getGenericPassword({ service: LOGIN_TOKENS_SERVICE });
  try {
    return found ? (JSON.parse(found.password) as SavedLogins) : {};
  } catch {
    return {};
  }
}

let changing: Promise<unknown> = Promise.resolve();

/** 읽고 고쳐 쓰는 일이 겹쳐 서로 덮지 않게 차례로 한다. */
function changeLogins(change: (logins: SavedLogins) => SavedLogins): Promise<void> {
  const next = changing.then(async () => {
    const logins = change(await loadLogins());
    if (Object.keys(logins).length === 0) {
      await Keychain.resetGenericPassword({ service: LOGIN_TOKENS_SERVICE });
      return;
    }
    await Keychain.setGenericPassword('dolgate', JSON.stringify(logins), {
      service: LOGIN_TOKENS_SERVICE,
      accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  });
  changing = next.catch(() => undefined);
  return next;
}

function toSavedLogin(
  token: CreateTokenCommandOutput,
  client: { clientId: string; clientSecret: string },
  previousRefreshToken?: string,
): SavedLogin {
  if (!token.accessToken) {
    throw new Error(t('aws.ssoIncomplete'));
  }
  return {
    accessToken: token.accessToken,
    expiresAt: Date.now() + (token.expiresIn ?? 3600) * 1000,
    refreshToken: token.refreshToken ?? previousRefreshToken,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
  };
}

/** 같은 곳을 `…/start`, `…/start/`, `…/start#/` 로 적기도 한다. */
function portalKey(portal: Portal): string {
  const startUrl = portal.startUrl.trim().replace(/[#/]+$/, '').toLowerCase();
  return `${portal.region.trim().toLowerCase()} ${startUrl}`;
}

function oidcClient(portal: Portal): SSOOIDCClient {
  return keepAnswersOffDisk(new SSOOIDCClient({ region: portal.region }));
}

function buildAuthorizeUrl(input: {
  region: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(`https://oidc.${input.region}.amazonaws.com/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('scopes', SCOPE);
  return url.toString();
}

/** SSO 는 거절한 까닭을 message 가 아니라 error_description 에 담아 보낸다. */
function withAwsReason(error: unknown): unknown {
  const reason = (error as { error_description?: string } | null)?.error_description?.trim();
  return reason ? new Error(reason) : error;
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
