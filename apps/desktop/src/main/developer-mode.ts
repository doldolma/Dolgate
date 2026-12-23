import { app } from 'electron';

import { getDesktopStateStorage } from './state-storage';

/*
 * 개발자 모드 — 켜진 기기에서만 아직 실험 중인 팀 기능이 보인다. 기기 로컬 설정이라 동기화하지 않는다.
 *
 * 사용자가 고른 적이 없으면(상태의 값이 null) 빌드에 따른다: 개발 빌드는 켬(개발·시험은 지금처럼 팀이 보인다),
 * 배포판은 꺼짐. 꺼진 기기는 팀을 모르는 옛 서버를 대할 때와 같다 — 팀 목록·감시를 묻지 않고, 기기에 있는 팀 데이터는
 * 지우지 않고 보이지 않게만 한다(팀 볼트 출처가 빈 목록을 준다).
 */

/** 고른 적이 없을 때의 값 — 배포판(패키지)만 꺼짐. 시험처럼 Electron 이 없으면 개발로 본다. */
export function defaultDeveloperMode(): boolean {
  const packaged = (app as { isPackaged?: unknown } | undefined)?.isPackaged;
  return packaged !== true;
}

/** 상태에 적힌 값(null 이면 기본값)으로 정한 개발자 모드. */
export function resolveDeveloperMode(stored: boolean | null | undefined): boolean {
  return typeof stored === 'boolean' ? stored : defaultDeveloperMode();
}

/** 이 기기에서 개발자 모드가 켜졌는가 — 켜져 있어야 팀 기능을 쓴다. 부를 때마다 상태를 읽는다(호스트를 찾을 때마다 부른다). */
export function isDeveloperModeOn(): boolean {
  return resolveDeveloperMode(getDesktopStateStorage().read((state) => state.settings.developerMode));
}
