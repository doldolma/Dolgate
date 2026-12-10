import { useRef } from "react";
import { useTranslation } from "react-i18next";

import { useAppStore } from "../store/appStore";
import { Badge, Button } from "../ui";

/*
 * 개발자 모드 — 켜진 기기에서만 아직 실험 중인 팀 기능이 보인다. 기기 로컬 설정이고, 메인이 바꾼 값을 받아 팀 동기화와
 * 화면을 바로 다시 맞춘다. 켜는 길은 업데이트 창의 버전을 잇달아 누르는 것뿐이다 — 알리지 않는다.
 */

/** 개발자 모드를 켜고 끄려고 버전을 잇달아 누르는 수. */
export const DEVELOPER_MODE_TAPS = 7;
/** 이어 누른 것으로 보는 간격. 이보다 오래 쉬면 처음부터 다시 센다. */
export const DEVELOPER_MODE_TAP_GAP_MS = 1_500;

/** 업데이트 창의 버전 뱃지. 겉모습은 그냥 버전이고, 잇달아 7번 누르면 개발자 모드를 켜고 끈다. */
export function DeveloperModeVersionBadge({ version }: { version: string }) {
  const developerMode = useAppStore((state) => state.settings.developerMode);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const taps = useRef({ count: 0, at: 0 });

  const onTap = () => {
    const now = Date.now();
    const count = now - taps.current.at <= DEVELOPER_MODE_TAP_GAP_MS ? taps.current.count + 1 : 1;
    taps.current = { count, at: now };
    if (count >= DEVELOPER_MODE_TAPS) {
      taps.current = { count: 0, at: 0 };
      void updateSettings({ developerMode: !developerMode });
    }
  };

  return (
    <button type="button" data-testid="update-version" className="shrink-0 rounded-full" onClick={onTap}>
      <Badge>{version}</Badge>
    </button>
  );
}

/** 개발자 모드가 켜져 있으면 업데이트 창에 그 사실과 끄기 단추를 둔다 — 켜 둔 것을 잊지 않게. */
export function DeveloperModeLine() {
  const { t: translate } = useTranslation();
  const developerMode = useAppStore((state) => state.settings.developerMode);
  const updateSettings = useAppStore((state) => state.updateSettings);
  if (!developerMode) {
    return null;
  }
  return (
    <div
      data-testid="developer-mode-line"
      className="mb-4 flex items-center justify-between gap-3 rounded-[10px] border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-2 text-[0.84rem] text-[var(--text-soft)]"
    >
      <span className="min-w-0">{translate("titleBar.developerMode.on")}</span>
      {/* 글이 길어도 단추는 줄지 않는다 — 줄면 '끄기'가 세로로 꺾인다. */}
      <Button
        size="sm"
        variant="secondary"
        className="shrink-0 whitespace-nowrap"
        onClick={() => void updateSettings({ developerMode: false })}
      >
        {translate("titleBar.developerMode.turnOff")}
      </Button>
    </div>
  );
}
