import React from 'react';
import { StyleSheet } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import renderer, { act } from 'react-test-renderer';
import { RemoteDesktopSurface } from '../src/components/RemoteDesktopSurface';

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => null),
  removeItem: jest.fn(async () => null),
  clear: jest.fn(async () => null),
}));

/** 화면 맨 위에서 그 이름의 것까지의 거리. 위에서부터 놓인 자리를 준 바깥 뷰에서 읽는다. */
function topOf(root: renderer.ReactTestInstance, accessibilityLabel: string): number {
  let node: renderer.ReactTestInstance | null = root.findAllByProps({ accessibilityLabel })[0];
  while (node) {
    const style = StyleSheet.flatten(node.props.style) as { position?: string; top?: number } | undefined;
    if (style?.position === 'absolute' && style.top !== undefined) {
      return style.top;
    }
    node = node.parent;
  }
  throw new Error(`${accessibilityLabel} 의 자리를 찾지 못했다`);
}

// 접으면 남는 손잡이는 카메라 구멍보다 작다. 그 밑에 놓이면 보이지 않아 전체화면에서 나갈 수 없다.
describe('원격 데스크톱 전체화면', () => {
  it.each([
    ['전체화면이면 카메라 아래에', true, 48 + 8],
    ['전체화면이 아니면 화면 바로 위에', false, 8],
  ])('%s 툴바와 손잡이를 놓는다', async (_name, immersive, expected) => {
    let tree!: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <SafeAreaInsetsContext.Provider value={{ top: 48, right: 0, bottom: 24, left: 0 }}>
          <RemoteDesktopSurface
            sessionId="rd-1"
            protocol="rdp"
            status="connected"
            inputMode="trackpad"
            scaleMode="fit"
            immersive={immersive}
          />
        </SafeAreaInsetsContext.Provider>,
      );
    });
    expect(topOf(tree.root, '원격 데스크톱 도구 모음')).toBe(expected);

    await act(async () =>
      tree.root.findAllByProps({ accessibilityLabel: '툴바 접기' })[0].props.onPress(),
    );
    expect(topOf(tree.root, '툴바 펼치기')).toBe(expected);

    await act(async () => tree.unmount());
  });
});
