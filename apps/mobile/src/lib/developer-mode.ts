import { Platform } from 'react-native';

/*
 * 개발자 모드 — 켜진 기기에서만 아직 실험 중인 팀 기능이 보인다(데스크톱과 같다). 이 기기의 설정에만 둔다.
 *
 * 고른 적이 없으면 빌드를 따른다: 개발 빌드(Metro)는 켬, 배포판은 꺼짐. 꺼진 폰은 팀을 모르는 옛 서버를 대할 때와 같다 —
 * 팀 목록·감시를 묻지 않고, 받아 둔 팀 데이터는 지우지 않고 볼트 묶음(store/vaults.ts)에서만 보이지 않게 한다.
 *
 * 아이폰 배포판에는 없다 — 앱스토어는 숨긴 기능을 받지 않는다(심사 규정 2.5.19).
 */

/** 개발자 모드를 켜고 끄려고 설정의 버전을 잇달아 누르는 수. */
export const DEVELOPER_MODE_TAPS = 7;
/** 이어 누른 것으로 보는 간격. 이보다 오래 쉬면 처음부터 다시 센다. */
export const DEVELOPER_MODE_TAP_GAP_MS = 1_500;

/** 이 빌드에 개발자 모드가 있는가. 없으면 켜는 길도 없고, 설정에 켬으로 적혀 있어도 꺼진 것으로 본다. */
export function hasMobileDeveloperMode(): boolean {
  return __DEV__ || Platform.OS !== 'ios';
}

/** 설정에 적힌 값(없으면 빌드 기본값)으로 정한 개발자 모드. */
export function isMobileDeveloperModeOn(settings: { developerMode?: boolean } | null | undefined): boolean {
  if (!hasMobileDeveloperMode()) {
    return false;
  }
  return typeof settings?.developerMode === 'boolean' ? settings.developerMode : __DEV__;
}
