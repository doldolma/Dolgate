import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PersonalHistoryDeviceView, PersonalHistoryState } from '@shared';
import { useAppStore } from '../store/appStore';
import { normalizeErrorMessage } from '../store/utils/errors-and-prompts';
import { ToggleSwitch } from '../ui';
import { formatRelativeTime } from './teams/team-format';

/**
 * 개인 기록·리플레이 동기화 — 계정 단위 켜기와 기기마다 올리기 끄기. 서버가 이 기능을 모르면(옛 자체 호스팅 서버) 보이지
 * 않는다. 값은 개인 볼트로 동기화되는 계정 설정이라 어느 기기에서 바꿔도 모든 기기가 따른다.
 */
export function PersonalHistorySyncCard() {
  const { t: translate } = useTranslation();
  const getState = useAppStore((state) => state.getPersonalHistoryState);
  const setEnabled = useAppStore((state) => state.setPersonalHistoryEnabled);
  const setDeviceExcluded = useAppStore((state) => state.setPersonalHistoryDeviceExcluded);
  const subscribe = useAppStore((state) => state.subscribePersonalHistoryChanged);
  const [historyState, setHistoryState] = useState<PersonalHistoryState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setHistoryState(await getState());
    } catch {
      setHistoryState(null);
    }
  }, [getState]);

  useEffect(() => {
    void reload();
    // 다리가 없으면(옛 preload 와 새 렌더러가 섞인 개발 화면, 시험) 이 카드만 숨는다 — 설정 화면 전체를 깨뜨리지 않게.
    try {
      return subscribe(() => {
        void reload();
      });
    } catch {
      return undefined;
    }
  }, [reload, subscribe]);

  const run = async (action: () => Promise<PersonalHistoryState>) => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setHistoryState(await action());
    } catch (cause) {
      setError(normalizeErrorMessage(cause, translate('settings.personalHistory.saveFailed')));
    } finally {
      setBusy(false);
    }
  };

  if (!historyState?.available) {
    return null;
  }

  const deviceDescription = (device: PersonalHistoryDeviceView): string => {
    if (device.current) {
      return translate('settings.personalHistory.thisDevice');
    }
    if (device.lastSeenAt) {
      return translate('settings.personalHistory.lastSeen', { time: formatRelativeTime(device.lastSeenAt) });
    }
    return translate('settings.personalHistory.noLines');
  };

  return (
    <section
      className="mt-4 rounded-[12px] border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[var(--surface-elevated)] p-[1.6rem] shadow-[var(--shadow-soft)]"
      data-testid="personal-history-sync"
    >
      <div className="mb-4">
        <h3>{translate('settings.personalHistory.title')}</h3>
      </div>
      <p className="m-0 mb-4 text-[0.88rem] leading-[1.6] text-[var(--text-soft)]">
        {translate('settings.personalHistory.intro')}
      </p>
      <ToggleSwitch
        checked={historyState.enabled}
        disabled={busy}
        label={translate('settings.personalHistory.enable')}
        description={translate('settings.personalHistory.enableDescription')}
        onClick={() => void run(() => setEnabled(!historyState.enabled))}
      />
      {historyState.enabled ? (
        <div className="mt-4 border-t border-[var(--border)] pt-3">
          <p className="m-0 mb-2 text-[0.82rem] font-semibold text-[var(--text-soft)]">
            {translate('settings.personalHistory.devices')}
          </p>
          <p className="m-0 mb-3 text-[0.78rem] leading-[1.5] text-[var(--text-soft)]">
            {translate('settings.personalHistory.devicesDescription')}
          </p>
          <div className="grid gap-[0.35rem]">
            {historyState.devices.map((device) => (
              <ToggleSwitch
                key={device.id}
                checked={!device.excluded}
                disabled={busy}
                label={device.name ?? translate('settings.personalHistory.unknownDevice')}
                description={deviceDescription(device)}
                onClick={() => void run(() => setDeviceExcluded(device.id, !device.excluded))}
              />
            ))}
          </div>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="m-0 mt-3 text-sm text-[var(--danger-text)]">
          {error}
        </p>
      ) : null}
    </section>
  );
}
