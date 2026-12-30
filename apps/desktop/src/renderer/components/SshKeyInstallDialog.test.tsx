import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { keyInstallCorrelationId } from '@shared';
import type { SecretMetadataRecord, SshHostRecord } from '@shared';
import { appStore } from '../store/appStore';
import { SshKeyInstallDialog } from './SshKeyInstallDialog';

const HOST = { id: 'otp-host', kind: 'ssh', label: 'otp-host', hostname: 'otp.example.com', port: 22, username: 'ubuntu' } as SshHostRecord;
const KEY = { secretRef: 'secret:key', label: 'deploy key', hasManagedPrivateKey: true } as SecretMetadataRecord;

describe('SshKeyInstallDialog 설치 중 호스트가 묻는 인증', () => {
  // 코어로 나가는 답. 스토어는 진짜를 쓴다.
  const respondKeyboardInteractive = vi.fn();

  beforeEach(() => {
    appStore.setState(appStore.getInitialState(), true);
    respondKeyboardInteractive.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('dolssh', { ssh: { respondKeyboardInteractive } });
    // 코어 이벤트는 잠시 뒤 기록을 다시 읽는 타이머를 건다. 시험이 끝난 뒤에 울리지 않게 한다.
    vi.useFakeTimers();
    return () => {
      cleanup();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    };
  });

  /** 코어가 올린 물음. */
  const ask = () =>
    act(() => {
      appStore.getState().handleCoreEvent({
        type: 'keyboardInteractiveChallenge',
        sessionId: keyInstallCorrelationId(HOST.id),
        payload: {
          challengeId: 'challenge-1',
          instruction: '',
          prompts: [{ label: 'Verification code:', echo: false, masked: false }],
          hop: { host: HOST.hostname, port: 22, username: HOST.username },
        },
      } as never);
    });

  /** 창을 연다. 설치는 fail 을 부를 때까지 끝나지 않는다. */
  function open() {
    let fail!: (error: Error) => void;
    const install = vi.fn(() => new Promise<never>((_, reject) => { fail = reject; }));
    render(
      <SshKeyInstallDialog
        host={HOST}
        keychainEntries={[KEY]}
        onGenerateAndInstallSshKey={install}
        onInstallSshPublicKey={install}
        onClose={vi.fn()}
      />,
    );
    return { install, fail: (message: string) => act(async () => fail(new Error(message))) };
  }

  const generateAndInstall = () => {
    fireEvent.click(screen.getByRole('button', { name: '생성' }));
    fireEvent.click(screen.getByRole('button', { name: '생성 후 설치' }));
  };

  it.each([
    ['새 키를 만들어 설치할 때', generateAndInstall],
    ['있는 키를 설치할 때', () => fireEvent.click(screen.getByRole('button', { name: '설치' }))],
  ])('%s 물음을 창 안에 보이고, 답을 그 물음에 보낸다', async (_when, start) => {
    const { install } = open();
    start();
    expect(install).toHaveBeenCalledOnce();

    ask();
    fireEvent.change(screen.getByLabelText('Verification code:'), { target: { value: '123456' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '응답 보내기' }));
    });

    expect(respondKeyboardInteractive).toHaveBeenCalledExactlyOnceWith({
      sessionId: keyInstallCorrelationId(HOST.id),
      challengeId: 'challenge-1',
      responses: ['123456'],
    });
  });

  it('새 키를 설치하다 물음을 취소하면 코어에 알리고, 까닭을 보인 창을 다시 쓸 수 있다', async () => {
    const { fail } = open();
    generateAndInstall();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    ask();
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    expect(respondKeyboardInteractive).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ challengeId: 'challenge-1', cancelled: true }),
    );

    await fail('cancelled by user');
    expect(screen.getByRole('alert')).toHaveTextContent('cancelled by user');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    expect(screen.queryByLabelText('Verification code:')).not.toBeInTheDocument();
  });
});
