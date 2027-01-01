import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../store/appStore';
import { isComposingKey } from '../lib/composing-key';
import type { PendingKeyInstallInteractiveAuth } from '../store/types';
import { formatInteractiveHop } from '../store/utils';
import { Button, Input, SectionLabel } from '../ui';

/**
 * 공개 키를 설치하는 도중 호스트가 묻는 인증(OTP·비밀번호)을 받는 카드. 설치하는 창 안에 둔다.
 *
 * 설치는 세션도 엔드포인트도 만들지 않아서 기존 오버레이가 붙을 자리가 없다. 카드가 없는 창에서는 물음이 보이지 않아,
 * 코어가 답을 기다리는 5분 동안 "설치 중"에 멈춰 있는다.
 *
 * 스토어를 직접 읽는다. 설치 창은 설정·호스트 화면 여러 곳에서 열리는데, 그 전부에 인증 props 를 뚫으면 경로마다 빠뜨릴
 * 자리가 생긴다(VncTunnelAuthOverlay 와 같은 이유).
 */
export function KeyInstallAuthCard({ hostId }: { hostId: string }) {
  const { t: translate } = useTranslation();
  const auth = useAppStore((state) =>
    state.pendingInteractiveAuths.find(
      (pending): pending is PendingKeyInstallInteractiveAuth =>
        pending.source === 'keyInstall' && pending.hostId === hostId,
    ) ?? null,
  );
  const hosts = useAppStore((state) => state.hosts);
  const respondInteractiveAuth = useAppStore((state) => state.respondInteractiveAuth);
  const clearPendingInteractiveAuth = useAppStore(
    (state) => state.clearPendingInteractiveAuth,
  );
  const [responses, setResponses] = useState<Record<number, string>>({});
  const [sending, setSending] = useState(false);

  // 새 물음이 오면 앞의 입력을 비운다 — 1 라운드 비밀번호가 2 라운드 코드 칸에 남으면 안 된다.
  const challengeId = auth?.challengeId ?? null;
  useEffect(() => {
    setResponses({});
  }, [challengeId]);

  // 설치가 끝나거나 창이 닫히면 남은 물음도 닫는다. 시간이 다 되어 끝난 물음은 코어가 알려 주지 않으므로, 두면 다음 설치 때
  // 답할 수 없는 옛 물음이 뜬다.
  useEffect(
    () => () => {
      if (challengeId) {
        clearPendingInteractiveAuth(challengeId);
      }
    },
    [challengeId, clearPendingInteractiveAuth],
  );

  if (!auth) {
    return null;
  }

  // 다른 인증 카드와 같은 형식이다 — 이름을 앞에, 주소를 뒤에.
  const hopLabel = formatInteractiveHop(auth.hop, hosts) || null;

  return (
    <div className="grid gap-[0.55rem] rounded-[10px] border border-[var(--accent)] p-3">
      <SectionLabel>{translate('authOverlay.extraAuthTitle')}</SectionLabel>
      {hopLabel ? (
        <p className="m-0 text-[0.8rem] text-[var(--text-muted)]">
          {translate('authOverlay.hopLabel')} · {hopLabel}
        </p>
      ) : null}
      {auth.instruction.trim() ? (
        <p className="m-0 whitespace-pre-wrap text-[0.8rem] text-[var(--text-muted)]">
          {auth.instruction.trim()}
        </p>
      ) : null}
      {auth.prompts.map((prompt, index) => (
        <label key={`${auth.challengeId}-${index}`} className="grid gap-1">
          <span className="text-[0.8rem] text-[var(--text)]">{prompt.label}</span>
          <Input
            // 마스킹 여부는 코어가 홉마다 판정해 보낸다 — 인증 코드는 가리지 않는다.
            type={prompt.masked ? 'password' : 'text'}
            value={responses[index] ?? ''}
            autoFocus={index === 0}
            onChange={(event) =>
              setResponses((current) => ({ ...current, [index]: event.target.value }))
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !isComposingKey(event)) {
                event.preventDefault();
                void submit();
              }
            }}
          />
        </label>
      ))}
      {auth.deliveryError ? (
        <p className="m-0 text-sm text-[var(--danger-text)]">{auth.deliveryError}</p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={sending}
          onClick={() => clearPendingInteractiveAuth(auth.challengeId)}
        >
          {translate('common.cancel')}
        </Button>
        <Button size="sm" disabled={sending} onClick={() => void submit()}>
          {translate('authOverlay.sendResponse')}
        </Button>
      </div>
    </div>
  );

  async function submit() {
    if (!auth || sending) {
      return;
    }
    setSending(true);
    try {
      await respondInteractiveAuth(
        auth.challengeId,
        auth.prompts.map((_, index) => responses[index] ?? ''),
      );
    } finally {
      setSending(false);
    }
  }
}
