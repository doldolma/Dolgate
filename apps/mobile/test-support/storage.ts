/*
 * 앱 저장소(AsyncStorage)와 키체인의 가짜 — 메모리에 두고, 쓰고 읽는 길은 실제와 같다. jest.setup.js 가 모든 시험에 끼우고 시험마다 비운다.
 * 읽기·쓰기가 실패하는 경우는 시험이 그 함수만 바꿔 흉내 낸다(다음 시험에서 되돌아온다).
 */

/** 앱 저장소에 있는 것. */
export const savedApp = new Map<string, string>();
/** 키체인에 있는 것 — 서비스 이름마다 하나. */
export const savedKeychain = new Map<string, string>();

const appStorage = {
  getItem: async (key: string) => savedApp.get(key) ?? null,
  setItem: async (key: string, value: string) => void savedApp.set(key, value),
  removeItem: async (key: string) => void savedApp.delete(key),
  getAllKeys: async () => [...savedApp.keys()],
  getMany: async (keys: string[]) =>
    Object.fromEntries(keys.map(key => [key, savedApp.get(key) ?? null])),
  setMany: async (entries: Record<string, string>) =>
    Object.entries(entries).forEach(([key, value]) => savedApp.set(key, value)),
  removeMany: async (keys: string[]) =>
    keys.forEach(key => savedApp.delete(key)),
  clear: async () => savedApp.clear(),
};

type KeychainOptions = { service?: string };
const serviceOf = (options?: KeychainOptions) => options?.service ?? 'default';

const keychain = {
  getGenericPassword: async (options?: KeychainOptions) => {
    const password = savedKeychain.get(serviceOf(options));
    return password === undefined ? false : { username: 'dolgate', password };
  },
  setGenericPassword: async (
    _username: string,
    password: string,
    options?: KeychainOptions,
  ) => {
    savedKeychain.set(serviceOf(options), password);
    return { service: serviceOf(options), storage: 'memory' };
  },
  resetGenericPassword: async (options?: KeychainOptions) => {
    savedKeychain.delete(serviceOf(options));
    return true;
  },
};

type Fakes = Record<string, jest.Mock>;
const asMocks = (functions: object): Fakes =>
  Object.fromEntries(Object.keys(functions).map(name => [name, jest.fn()]));

export const asyncStorageModule = asMocks(appStorage);
export const keychainMocks = asMocks(keychain);
export const keychainModule = {
  ACCESSIBLE: {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  },
  ...keychainMocks,
};

/** 비우고, 시험이 바꾼 함수를 되돌린다. */
export function resetStorage(): void {
  savedApp.clear();
  savedKeychain.clear();
  for (const [mocks, functions] of [
    [asyncStorageModule, appStorage],
    [keychainMocks, keychain],
  ] as const) {
    for (const [name, run] of Object.entries(functions)) {
      mocks[name].mockReset().mockImplementation(run as never);
    }
  }
}

resetStorage();
