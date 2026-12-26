import { Platform } from 'react-native';
import { hasMobileDeveloperMode, isMobileDeveloperModeOn } from '../src/lib/developer-mode';

// 개발자 모드 — 고른 적이 없으면 빌드를 따른다(개발 빌드 켬, 배포판 꺼짐). 고르면 그 값이다. 아이폰 배포판에는 없다.

type DevGlobal = { __DEV__?: boolean };
const original = (globalThis as DevGlobal).__DEV__;

beforeEach(() => {
  jest.replaceProperty(Platform, 'OS', 'android');
});

afterEach(() => {
  (globalThis as DevGlobal).__DEV__ = original;
  jest.restoreAllMocks();
});

describe('isMobileDeveloperModeOn', () => {
  it('follows the build when it was never chosen — on in development, off in a release build', () => {
    (globalThis as DevGlobal).__DEV__ = true;
    expect(isMobileDeveloperModeOn({})).toBe(true);
    (globalThis as DevGlobal).__DEV__ = false;
    expect(isMobileDeveloperModeOn({})).toBe(false);
    expect(isMobileDeveloperModeOn(undefined)).toBe(false);
  });

  it('keeps what was chosen, whatever the build', () => {
    (globalThis as DevGlobal).__DEV__ = false;
    expect(isMobileDeveloperModeOn({ developerMode: true })).toBe(true);
    (globalThis as DevGlobal).__DEV__ = true;
    expect(isMobileDeveloperModeOn({ developerMode: false })).toBe(false);
  });

  it('is not in an iPhone release build, even when the setting says on', () => {
    jest.replaceProperty(Platform, 'OS', 'ios');
    (globalThis as DevGlobal).__DEV__ = false;
    expect(hasMobileDeveloperMode()).toBe(false);
    expect(isMobileDeveloperModeOn({ developerMode: true })).toBe(false);
    (globalThis as DevGlobal).__DEV__ = true;
    expect(hasMobileDeveloperMode()).toBe(true);
    expect(isMobileDeveloperModeOn({ developerMode: true })).toBe(true);
  });
});
