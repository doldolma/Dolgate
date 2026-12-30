import * as Keychain from 'react-native-keychain';
import { ensureAwsRuntimeGlobals } from '../src/lib/aws-runtime';
import {
  forgetAwsSsoLogins,
  getAwsSsoRoleCredentials,
  receiveAwsSsoCallback,
  type AwsSsoLoginView,
} from '../src/lib/aws-sso-login';

// PKCE 값은 앱이 쓰는 것과 다른 구현으로 검사한다.
const mockSha256Base64Url = (text: string): string =>
  jest.requireActual('crypto').createHash('sha256').update(text).digest('base64url');

const ROLE = {
  startUrl: 'https://acme.awsapps.com/start',
  region: 'ap-northeast-2',
  accountId: '111111111111',
  roleName: 'Admin',
};
const REDIRECT_URI = 'http://127.0.0.1:43111/oauth/callback';

/** AWS 가 거절한 오류. SDK 와 같은 모양이다 — 까닭은 message 가 아니라 error_description 에 온다. */
const mockRefusal = (name: string, description?: string) =>
  Object.assign(new Error(name), { name, $fault: 'client', error_description: description });

/** 가짜 AWS. 받은 요청을 적고, 준 토큰만 받아들인다. */
const mockAws = {
  calls: [] as string[],
  headers: [] as Array<Record<string, string>>,
  registered: null as Record<string, unknown> | null,
  challenge: '',
  access: new Set<string>(),
  refresh: new Set<string>(),
  issued: 0,
  /** 토큰을 주는 곳에만 닿지 못한다. */
  unreachable: false,

  handle(kind: string, input: Record<string, string>) {
    if (kind === 'token' && mockAws.unreachable) {
      throw new TypeError('Network request failed');
    }
    if (kind === 'register') {
      mockAws.calls.push('등록');
      mockAws.registered = input;
      return { clientId: 'client', clientSecret: 'secret' };
    }
    if (kind === 'token') {
      const refreshing = input.grantType === 'refresh_token';
      mockAws.calls.push(refreshing ? '갱신' : '코드 교환');
      if (refreshing) {
        if (!mockAws.refresh.delete(input.refreshToken)) {
          throw mockRefusal('InvalidGrantException', 'refresh token expired');
        }
      } else if (
        input.code !== 'good-code' ||
        input.redirectUri !== REDIRECT_URI ||
        mockSha256Base64Url(input.codeVerifier) !== mockAws.challenge
      ) {
        throw mockRefusal('InvalidGrantException', 'code rejected');
      }
      mockAws.issued += 1;
      const accessToken = `access-${mockAws.issued}`;
      const refreshToken = `refresh-${mockAws.issued}`;
      mockAws.access.add(accessToken);
      mockAws.refresh.add(refreshToken);
      return { accessToken, refreshToken, expiresIn: 3600 };
    }
    mockAws.calls.push(`키 ${input.accountId}/${input.roleName}`);
    if (!mockAws.access.has(input.accessToken)) {
      throw mockRefusal('UnauthorizedException');
    }
    return {
      roleCredentials: {
        accessKeyId: `ASIA-${input.roleName}`,
        secretAccessKey: 'secret-key',
        sessionToken: `session-for-${input.accessToken}`,
      },
    };
  },
};

type MockCommand = { kind: string; input: Record<string, string> };
type MockArgs = { request: { headers: Record<string, string> } };
type MockMiddleware = (next: (args: MockArgs) => unknown) => (args: MockArgs) => unknown;
/** SDK 처럼, 붙인 손질을 요청마다 거친다. */
const mockStack = () => {
  const added: MockMiddleware[] = [];
  return {
    add: (middleware: MockMiddleware) => added.push(middleware),
    headersOfNextRequest: async () => {
      const args: MockArgs = { request: { headers: {} } };
      await added.reduceRight((next, middleware) => middleware(next), (_args: MockArgs): unknown => undefined)(args);
      return args.request.headers;
    },
  };
};
jest.mock('@aws-sdk/client-sso-oidc', () => ({
  SSOOIDCClient: class {
    middlewareStack = mockStack();
    send = async ({ kind, input }: MockCommand) => {
      mockAws.headers.push(await this.middlewareStack.headersOfNextRequest());
      return mockAws.handle(kind, input);
    };
  },
  RegisterClientCommand: jest.fn((input: unknown) => ({ kind: 'register', input })),
  CreateTokenCommand: jest.fn((input: unknown) => ({ kind: 'token', input })),
}));
jest.mock('@aws-sdk/client-sso', () => ({
  SSOClient: class {
    middlewareStack = mockStack();
    send = async ({ kind, input }: MockCommand) => {
      mockAws.headers.push(await this.middlewareStack.headersOfNextRequest());
      return mockAws.handle(kind, input);
    };
  },
  GetRoleCredentialsCommand: jest.fn((input: unknown) => ({ kind: 'credentials', input })),
}));

/** 이 폰에 저장된 로그인(키체인은 메모리에 두는 가짜다). */
const savedLogins = () => Keychain.getGenericPassword({ service: 'dolgate.mobile.aws-sso-tokens' });

const mockBrowser = {
  opened: [] as URL[],
  loopbacks: 0,
  /** 로그인 화면이 열렸을 때 사용자가 하는 일. */
  user: (_url: URL): void => undefined,
};
jest.mock('../src/lib/aws-sso-bridge', () => ({
  startAwsSsoLoopback: async () => {
    mockBrowser.loopbacks += 1;
    return { redirectUri: 'http://127.0.0.1:43111/oauth/callback' };
  },
  stopAwsSsoLoopback: async () => {
    mockBrowser.loopbacks -= 1;
  },
  openAwsSsoBrowser: async (url: string) => {
    const parsed = new URL(url);
    mockBrowser.opened.push(parsed);
    mockAws.challenge = parsed.searchParams.get('code_challenge') ?? '';
    mockBrowser.user(parsed);
  },
  closeAwsSsoBrowser: async () => undefined,
}));

const answer = (params: Record<string, string>) =>
  receiveAwsSsoCallback(`dolgate://aws-sso/callback?${new URLSearchParams(params)}`);
const allow = (url: URL) => answer({ code: 'good-code', state: url.searchParams.get('state')! });

let view: jest.Mocked<AwsSsoLoginView>;
const connect = (role: Partial<typeof ROLE> = {}) => getAwsSsoRoleCredentials({ ...ROLE, ...role }, view);
/** 다음에 확인할 것만 남긴다. */
const settle = () => {
  mockAws.calls = [];
  mockBrowser.opened = [];
};
const browserOpened = async () => {
  for (let turn = 0; turn < 50 && mockBrowser.opened.length === 0; turn += 1) {
    await Promise.resolve();
  }
  expect(mockBrowser.opened).toHaveLength(1);
};

beforeEach(async () => {
  ensureAwsRuntimeGlobals();
  await forgetAwsSsoLogins();
  Object.assign(mockAws, { calls: [], headers: [], registered: null, issued: 0, unreachable: false });
  mockAws.access.clear();
  mockAws.refresh.clear();
  Object.assign(mockBrowser, { opened: [], loopbacks: 0, user: allow });
  view = { show: jest.fn(({ shown }) => shown()), hide: jest.fn() };
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  expect(mockBrowser.loopbacks).toBe(0);
});

describe('로그인과 저장', () => {
  it('처음에는 브라우저로 로그인하고, 다음부터는 저장된 로그인으로 키만 새로 받는다', async () => {
    await expect(connect()).resolves.toEqual({
      accessKeyId: 'ASIA-Admin',
      secretAccessKey: 'secret-key',
      sessionToken: 'session-for-access-1',
    });
    expect(mockAws.calls).toEqual(['등록', '코드 교환', '키 111111111111/Admin']);
    expect(mockAws.registered).toMatchObject({
      issuerUrl: ROLE.startUrl,
      redirectUris: [REDIRECT_URI],
      grantTypes: ['authorization_code', 'refresh_token'],
    });
    expect(mockBrowser.opened[0].origin).toBe('https://oidc.ap-northeast-2.amazonaws.com');
    expect(view.show).toHaveBeenCalledTimes(1);
    expect(view.hide).toHaveBeenCalledTimes(1);

    settle();
    await connect();
    expect(mockAws.calls).toEqual(['키 111111111111/Admin']);
    expect(mockBrowser.opened).toHaveLength(0);
  });

  it('토큰과 임시 키가 든 답을 기기의 웹 캐시에 남기지 않는다', async () => {
    await connect();
    mockAws.access.clear();
    await connect();

    expect(mockAws.calls).toEqual(expect.arrayContaining(['등록', '코드 교환', '갱신', '키 111111111111/Admin']));
    expect(mockAws.headers).toHaveLength(mockAws.calls.length);
    mockAws.headers.forEach((headers) => expect(headers).toEqual({ 'cache-control': 'no-store' }));
  });

  it('로그인 주소가 같으면 계정·역할이 달라도 로그인을 같이 쓴다', async () => {
    await connect();
    settle();

    await connect({ startUrl: 'https://ACME.awsapps.com/start#/', accountId: '222222222222', roleName: 'ReadOnly' });

    expect(mockAws.calls).toEqual(['키 222222222222/ReadOnly']);
  });

  it('로그인 주소나 리전이 다르면 따로 로그인한다', async () => {
    await connect();
    settle();

    await connect({ startUrl: 'https://other.awsapps.com/start' });
    await connect({ region: 'us-west-2' });

    expect(mockBrowser.opened).toHaveLength(2);
  });

  it('저장하지 못해도 이번 연결은 된다', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Keychain, 'setGenericPassword').mockRejectedValueOnce(new Error('keychain is locked'));

    await expect(connect()).resolves.toMatchObject({ accessKeyId: 'ASIA-Admin' });
  });
});

describe('동시에 붙을 때', () => {
  it('같은 곳이면 로그인 한 번을 같이 기다린다', async () => {
    await Promise.all([connect(), connect({ roleName: 'ReadOnly' }), connect()]);

    expect(mockBrowser.opened).toHaveLength(1);
    expect(mockAws.calls.filter((call) => call.startsWith('키'))).toHaveLength(3);
  });

  it('같이 기다리던 로그인을 취소하면 함께 끝난다 — 브라우저가 또 열리지 않는다', async () => {
    mockBrowser.user = () => undefined;
    const connecting = Promise.allSettled([connect(), connect()]);
    await browserOpened();

    view.show.mock.calls[0][0].cancel();

    expect((await connecting).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(mockBrowser.opened).toHaveLength(1);
  });

  it('다른 곳이면 앞 로그인이 끝난 뒤에 브라우저를 연다', async () => {
    mockBrowser.user = () => undefined;
    const first = connect();
    const second = connect({ startUrl: 'https://other.awsapps.com/start' });
    await browserOpened();
    expect(mockBrowser.loopbacks).toBe(1);

    mockBrowser.user = allow;
    allow(mockBrowser.opened[0]);
    await Promise.all([first, second]);
    expect(mockBrowser.opened).toHaveLength(2);
  });
});

describe('토큰이 끝났거나 거절될 때', () => {
  const anHourLater = () => {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 3600_000);
  };

  it('끝난 토큰은 브라우저 없이 갱신하고, 갱신한 것을 저장한다', async () => {
    await connect();
    settle();
    anHourLater();

    await connect();
    expect(mockAws.calls).toEqual(['갱신', '키 111111111111/Admin']);
    settle();
    await connect();
    expect(mockAws.calls).toEqual(['키 111111111111/Admin']);

    // 갱신 토큰은 쓸 때마다 새것으로 바뀐다. 새것을 저장했어야 다음에도 갱신된다.
    settle();
    anHourLater();
    await connect();
    expect(mockAws.calls).toEqual(['갱신', '키 111111111111/Admin']);
    expect(mockBrowser.opened).toHaveLength(0);
  });

  it('갱신이 거절되면 다시 로그인한다', async () => {
    await connect();
    settle();
    anHourLater();
    mockAws.refresh.clear();

    await connect();

    expect(mockAws.calls).toEqual(['갱신', '등록', '코드 교환', '키 111111111111/Admin']);
  });

  it('갱신하러 AWS 에 닿지 못하면 로그인을 버리지 않는다', async () => {
    await connect();
    settle();
    anHourLater();
    mockAws.unreachable = true;

    await expect(connect()).rejects.toThrow('Network request failed');
    expect(mockBrowser.opened).toHaveLength(0);

    mockAws.unreachable = false;
    await connect();
    expect(mockAws.calls).toEqual(['갱신', '키 111111111111/Admin']);
  });

  it('AWS 가 저장된 로그인을 거절하면 다시 로그인한다', async () => {
    await connect();
    settle();
    mockAws.access.clear();
    mockAws.refresh.clear();

    await expect(connect()).resolves.toMatchObject({ sessionToken: 'session-for-access-2' });

    expect(mockBrowser.opened).toHaveLength(1);
  });

  it('새로 로그인해도 거절하면 되풀이하지 않고 오류를 낸다', async () => {
    jest.spyOn(mockAws.access, 'has').mockReturnValue(false);

    await expect(connect()).rejects.toThrow('UnauthorizedException');

    expect(mockAws.calls.filter((call) => call.startsWith('키'))).toHaveLength(2);
  });
});

describe('브라우저에서 돌아온 답', () => {
  it('내가 연 로그인의 답이 아니면 버리고 계속 기다린다', async () => {
    mockBrowser.user = () => undefined;
    const connecting = connect();
    await browserOpened();

    answer({ code: 'good-code', state: 'someone-else' });
    answer({ code: 'good-code' });
    receiveAwsSsoCallback('dolgate://auth/callback?code=good-code');
    await new Promise<void>((resolve) => setImmediate(() => resolve()));
    expect(mockAws.calls).toEqual(['등록']);

    allow(mockBrowser.opened[0]);
    await expect(connecting).resolves.toMatchObject({ accessKeyId: 'ASIA-Admin' });
  });

  it('앞 로그인에 늦게 온 답은 다음 로그인에 쓰지 않는다', async () => {
    await connect();
    const stale = mockBrowser.opened[0];
    allow(stale);
    await forgetAwsSsoLogins();
    settle();

    await connect();

    expect(mockAws.calls).toEqual(['등록', '코드 교환', '키 111111111111/Admin']);
  });

  it('거절하면 그 까닭을 보인다', async () => {
    mockBrowser.user = () => answer({ error: 'access_denied', error_description: 'User denied access' });

    await expect(connect()).rejects.toThrow('User denied access');
  });

  it('코드가 거절되면 AWS 가 말한 까닭을 보인다', async () => {
    mockBrowser.user = (url) => answer({ code: 'bad-code', state: url.searchParams.get('state')! });

    await expect(connect()).rejects.toThrow('code rejected');
  });

  it('취소하면 바로 끝나고 기다리는 화면을 닫는다', async () => {
    mockBrowser.user = () => undefined;
    const connecting = connect();
    await browserOpened();

    view.show.mock.calls[0][0].cancel();

    await expect(connecting).rejects.toThrow('AWS SSO 로그인이 취소되었습니다.');
    expect(view.hide).toHaveBeenCalledTimes(1);
    expect(mockAws.calls).toEqual(['등록']);
  });

  it('기다리는 화면이 다 뜬 뒤에 브라우저를 연다', async () => {
    view.show.mockImplementation(() => undefined);
    const connecting = connect();
    await new Promise<void>((resolve) => setImmediate(() => resolve()));
    expect(view.show).toHaveBeenCalledTimes(1);
    expect(mockBrowser.opened).toHaveLength(0);

    view.show.mock.calls[0][0].shown();

    await expect(connecting).resolves.toMatchObject({ accessKeyId: 'ASIA-Admin' });
  });

  it('화면이 뜨기 전에 취소하면 브라우저를 열지 않는다', async () => {
    view.show.mockImplementation(({ cancel }) => cancel());

    await expect(connect()).rejects.toThrow('AWS SSO 로그인이 취소되었습니다.');

    expect(mockBrowser.opened).toHaveLength(0);
  });

  it('다른 창에 막혀 화면이 뜨지 않으면 잠시 뒤 그냥 연다', async () => {
    jest.useFakeTimers();
    view.show.mockImplementation(() => undefined);
    const connecting = connect();

    await jest.advanceTimersByTimeAsync(1_500);

    await expect(connecting).resolves.toMatchObject({ accessKeyId: 'ASIA-Admin' });
  });

  it('답이 오지 않으면 10분 뒤 끝난다', async () => {
    jest.useFakeTimers();
    mockBrowser.user = () => undefined;
    const connecting = connect();
    const failed = expect(connecting).rejects.toThrow('AWS SSO 로그인 시간이 초과되었습니다.');
    await browserOpened();

    await jest.advanceTimersByTimeAsync(10 * 60_000);

    await failed;
  });
});

describe('로그아웃', () => {
  it('저장된 로그인을 지운다', async () => {
    await connect();
    await expect(savedLogins()).resolves.toBeTruthy();

    await forgetAwsSsoLogins();

    await expect(savedLogins()).resolves.toBe(false);
  });

  it('기다리던 로그인을 끝내고 남기지 않는다', async () => {
    mockBrowser.user = () => undefined;
    const connecting = connect();
    await browserOpened();

    await forgetAwsSsoLogins();

    await expect(connecting).rejects.toThrow('AWS SSO 로그인이 취소되었습니다.');
    await expect(savedLogins()).resolves.toBe(false);
  });

  it('로그아웃하기 전에 시작한 갱신을 뒤늦게 저장하지 않는다', async () => {
    await connect();
    mockAws.access.clear();
    const handle = mockAws.handle;
    jest.spyOn(mockAws, 'handle').mockImplementation((kind, input) => {
      const result = handle(kind, input);
      // 갱신이 끝나는 순간에 로그아웃한다.
      if (input.grantType === 'refresh_token') {
        forgetAwsSsoLogins().catch(() => undefined);
      }
      return result;
    });

    await expect(connect()).rejects.toThrow('AWS SSO 로그인이 취소되었습니다.');
    await expect(savedLogins()).resolves.toBe(false);
  });
});
