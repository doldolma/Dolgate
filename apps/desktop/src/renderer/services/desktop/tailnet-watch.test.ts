import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TailnetStatus } from '@shared';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    onTailnetStatus: vi.fn(),
    snapshotTailnets: vi.fn(),
  },
}));

vi.mock('./tailnet', () => mocks);

import { appStore } from '../../store/appStore';
import {
  acquireTailnetWatch,
  forgetTailnetStatus,
  startTailnetStatusStream,
} from './tailnet-watch';

function emit(status: TailnetStatus) {
  for (const [listener] of mocks.onTailnetStatus.mock.calls) {
    (listener as (value: TailnetStatus) => void)(status);
  }
}

describe('tailnet 상태 공유', () => {
  beforeEach(() => {
    mocks.onTailnetStatus.mockReset().mockReturnValue(() => {});
    mocks.snapshotTailnets.mockReset().mockResolvedValue({ statuses: [] });
    appStore.setState({ tailnetStatuses: {}, localTailnetNodeName: null });
  });

  // 화면마다 따로 읽으면 설정과 터미널이 서로 다른 말을 한다. 노드는 tailnet 단위로 공유되므로
  // 상태도 한곳에 모여야 한다.
  it('코어가 밀어 준 상태를 스토어에 모은다', () => {
    const stop = startTailnetStatusStream();

    emit({ id: 'net-1', state: 'needsAuth', authUrl: 'https://login', ready: false });

    expect(appStore.getState().tailnetStatuses['net-1']).toMatchObject({
      state: 'needsAuth',
      authUrl: 'https://login',
    });
    stop();
  });

  // 여러 화면이 동시에 볼 수 있다. 각자 타이머를 돌리면 같은 조회가 겹친다.
  it('보는 화면이 여러 개여도 조회는 한 번만 돈다', async () => {
    const releaseA = acquireTailnetWatch();
    const releaseB = acquireTailnetWatch();

    await Promise.resolve();
    expect(mocks.snapshotTailnets).toHaveBeenCalledTimes(1);

    releaseA();
    releaseB();
  });

  // 실제 앱에서 잡은 것: 코어는 거부된 노드를 내리면서 이유를 실어 보내는데, 내려가는 순간에 읽은 스냅샷("멈춤")이
  // 뒤늦게 도착해 그 이유를 지웠다. 등록된 네트워크 카드에는 "중지됨" 만 남아 키를 고쳐야 하는 줄 알 수 없었다.
  it('뒤늦게 읽힌 "멈춤" 이 멈춘 이유를 지우지 않는다', () => {
    const stop = startTailnetStatusStream();
    const state = () => appStore.getState().tailnetStatuses['net-1'];

    for (const reason of [{ loginError: 'invalid key', error: 'rejected: invalid key' }, { error: '답이 없음' }]) {
      emit({ id: 'net-1', state: 'starting' });
      emit({ id: 'net-1', state: 'stopped', ...reason });
      emit({ id: 'net-1', state: 'stopped' });
      expect(state()).toMatchObject({ state: 'stopped', ...reason });
    }
    stop();
  });

  // 이유를 지켜 주는 것은 노드가 멈춰 있는 동안뿐이다. 다시 연결하거나 사용자가 접었으면 지난 이유는 틀린 말이 된다.
  it('다시 연결하거나 취소하면 지난 이유를 남기지 않는다', () => {
    const stop = startTailnetStatusStream();
    const state = () => appStore.getState().tailnetStatuses['net-1'];
    const rejected = { id: 'net-1', state: 'stopped', loginError: 'invalid key' } as const;

    emit(rejected);
    emit({ id: 'net-1', state: 'starting' });
    expect(state()?.loginError).toBeUndefined();

    emit(rejected);
    emit({ id: 'net-1', state: 'stopped', cancelled: true });
    expect(state()?.loginError).toBeUndefined();

    // 다른 이유로 다시 멈췄으면 그 이유를 말한다.
    emit(rejected);
    emit({ id: 'net-1', state: 'stopped', error: '답이 없음' });
    expect(state()).toEqual({ id: 'net-1', state: 'stopped', error: '답이 없음' });

    // 붙어 있던 것을 끊은 것은 그냥 멈춤이다.
    emit({ id: 'net-1', state: 'running', ready: true });
    emit({ id: 'net-1', state: 'stopped' });
    expect(state()).toEqual({ id: 'net-1', state: 'stopped' });
    stop();
  });

  it('노드가 사라진 tailnet 의 상태는 지운다', () => {
    appStore.setState({
      tailnetStatuses: { 'net-1': { id: 'net-1', state: 'running' } as TailnetStatus },
    });

    forgetTailnetStatus('net-1');

    expect(appStore.getState().tailnetStatuses['net-1']).toBeUndefined();
  });
});
