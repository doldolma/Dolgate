import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import renderer, { act } from 'react-test-renderer';
import { RemoteDesktopKeyboardInput } from '../src/components/RemoteDesktopKeyboardInput';
import type { NativeTerminalInputEvent } from '../src/lib/terminal-input';

// 네이티브 입력 뷰를 대신 세워 두고, 그 뷰가 주는 이벤트가 원격 키 이벤트로 옮겨지는지 본다.
let capturedOnInput:
  | ((event: { nativeEvent: NativeTerminalInputEvent }) => void)
  | null = null;

let capturedClearToken: number | undefined;

jest.mock('../src/components/TerminalInputView', () => {
  const mockReact = require('react') as typeof React;
  return {
    TerminalInputView: mockReact.forwardRef((props: any, _ref: unknown) => {
      capturedOnInput = props.onTerminalInput;
      capturedClearToken = props.clearToken;
      return mockReact.createElement('TerminalInputView', props);
    }),
  };
});

function render(protocol: 'rdp' | 'vnc') {
  const onKeyEvent = jest.fn();
  const onUnicodeEvent = jest.fn();
  const tree = renderer.create(
    <RemoteDesktopKeyboardInput
      protocol={protocol}
      visible
      onDismiss={jest.fn()}
      onKeyEvent={onKeyEvent}
      onUnicodeEvent={onUnicodeEvent}
    />,
  );
  return { tree, onKeyEvent, onUnicodeEvent };
}

function pressBarKey(tree: renderer.ReactTestRenderer, label: string) {
  const button = tree.root.findAll(
    node =>
      node.props?.accessibilityLabel === label &&
      typeof node.props?.onPress === 'function',
    { deep: true },
  )[0];
  button.props.onPress();
}

/** 원격으로 나간 것을 순서대로. 키는 16진수, 글자(유니코드)는 그대로 적는다. 예: ["↓1d", "↑1d", "↓가"] */
function sent({ onKeyEvent, onUnicodeEvent }: ReturnType<typeof render>) {
  const calls = [
    ...onKeyEvent.mock.calls.map(([keysym, pressed, keycode], index) => ({
      at: onKeyEvent.mock.invocationCallOrder[index],
      text: `${pressed ? '↓' : '↑'}${(keysym || keycode).toString(16)}`,
    })),
    ...onUnicodeEvent.mock.calls.map(([codepoint, pressed], index) => ({
      at: onUnicodeEvent.mock.invocationCallOrder[index],
      text: `${pressed ? '↓' : '↑'}${String.fromCodePoint(codepoint)}`,
    })),
  ];
  onKeyEvent.mockClear();
  onUnicodeEvent.mockClear();
  return calls.sort((a, b) => a.at - b.at).map(({ text }) => text);
}

const tap = (key: string) => [`↓${key}`, `↑${key}`];

/** 화면을 띄우고, 글을 치거나 조합 키를 켜고 끄는 도구를 준다. */
async function open(protocol: 'rdp' | 'vnc') {
  let ctx!: ReturnType<typeof render>;
  await act(async () => {
    ctx = render(protocol);
  });
  return {
    ctx,
    type: async (insertText: string, deleteCount = 0) => {
      await act(async () =>
        capturedOnInput!({
          nativeEvent: { kind: 'text-delta', deleteCount, insertText },
        }),
      );
      return sent(ctx);
    },
    toggle: async (modifier: string) => {
      await act(async () => pressBarKey(ctx.tree, `${modifier} modifier`));
      return sent(ctx);
    },
    close: () => act(async () => ctx.tree.unmount()),
  };
}

describe('RemoteDesktopKeyboardInput', () => {
  beforeEach(() => {
    capturedOnInput = null;
  });

  it('바가 열리면 네이티브 입력 뷰를 붙인다', async () => {
    let ctx: ReturnType<typeof render>;
    await act(async () => {
      ctx = render('rdp');
    });
    expect(capturedOnInput).toBeInstanceOf(Function);
    await act(async () => ctx!.tree.unmount());
  });

  // 겹쳐 놓으면 원격 그림의 아래쪽이 가린다. 가로로 누운 폰에서는 자리가 없어 겹친다.
  it('세로에서는 원격 화면 아래에 이어 놓이고, 가로로 누운 폰에서만 겹친다', async () => {
    const original = { window: Dimensions.get('window'), screen: Dimensions.get('screen') };
    for (const [width, height, position] of [
      [411, 914, undefined],
      [914, 411, 'absolute'],
    ] as const) {
      const window = { ...original.window, width, height };
      act(() => Dimensions.set({ window, screen: window }));
      const rdp = await open('rdp');
      const bar = rdp.ctx.tree.root.findAll(node => typeof node.props.onTouchEnd === 'function')[0];
      expect(StyleSheet.flatten(bar.props.style).position).toBe(position);
      await rdp.close();
    }
    act(() => Dimensions.set(original));
  });

  // 바 버튼과 네이티브 special-key 가 같은 경로를 쓴다 — 하나만 고쳐져 어긋나지 않게.
  it('바의 Tab 은 RDP 스캔코드로 나간다', async () => {
    let ctx: ReturnType<typeof render>;
    await act(async () => {
      ctx = render('rdp');
    });
    await act(async () => pressBarKey(ctx!.tree, 'Tab'));
    expect(ctx!.onKeyEvent).toHaveBeenCalledWith(0, true, 0x0f);
    expect(ctx!.onKeyEvent).toHaveBeenCalledWith(0, false, 0x0f);
    await act(async () => ctx!.tree.unmount());
  });

  /**
   * 조합 입력의 결과는 네이티브가 "몇 글자 지우고 무엇을 넣어라" 로 준다. 그걸 그대로 옮기면
   * 원격에는 최종 글자만 남는다 — 예전에는 JS 가 텍스트 상태를 비교하다 `ㄱ가간가나` 를 만들었다.
   */
  it('text-delta 를 백스페이스 + 글자로 옮긴다', async () => {
    const rdp = await open('rdp');
    expect(await rdp.type('한', 1)).toEqual([...tap('e'), ...tap('한')]);
    await rdp.close();

    const vnc = await open('vnc');
    expect(await vnc.type('한', 1)).toEqual([...tap('ff08'), ...tap('100d55c')]);
    await vnc.close();
  });

  // 키로 보내면 원격이 한글 상태일 때 영문이 `ㅗ디ㅣㅐ` 로 조합된다.
  it('RDP 는 글자를 글자로 보내고, 스페이스만 키로 보낸다', async () => {
    const rdp = await open('rdp');
    expect(await rdp.type('aB1?')).toEqual([
      ...tap('a'),
      ...tap('B'),
      ...tap('1'),
      ...tap('?'),
    ]);
    // 단추를 누르거나 화면을 넘기는 데도 쓰는 키다.
    expect(await rdp.type(' ')).toEqual(tap('39'));
    await rdp.close();
  });

  // 한글 자판이면 Ctrl+ㅊ 이 가서 복사가 안 됐다.
  it('조합 키를 켜 두면 글자가 아니라 키를 누른다', async () => {
    const rdp = await open('rdp');
    expect(await rdp.toggle('ctrl')).toEqual(['↓1d']);
    expect(await rdp.type('ㅊ')).toEqual(tap('2e'));
    expect(await rdp.type('c')).toEqual(tap('2e'));
    expect(await rdp.toggle('ctrl')).toEqual(['↑1d']);
    expect(await rdp.type('ㅊ')).toEqual(tap('ㅊ'));
    await rdp.close();

    const vnc = await open('vnc');
    await vnc.toggle('ctrl');
    expect(await vnc.type('ㅊ')).toEqual(tap('63'));
    await vnc.close();
  });

  // 이어서 조합되면 다음에 누른 키가 앞 글자를 고치는 것으로 온다(ㅊ 다음 ㅏ → 차).
  it('조합 키·단축키·특수 키를 누르면 조합하던 글자를 끝낸다', async () => {
    const rdp = await open('rdp');
    await rdp.type('하');
    expect(capturedClearToken).toBe(0);
    await rdp.toggle('ctrl');
    expect(capturedClearToken).toBe(1);
    await rdp.type('ㅊ');
    expect(capturedClearToken).toBe(2);
    await act(async () => pressBarKey(rdp.ctx.tree, '←'));
    expect(capturedClearToken).toBe(3);
    await rdp.close();
  });

  it('Shift 를 켜 두면 대문자와 윗글자가 들어간다', async () => {
    const rdp = await open('rdp');
    await rdp.toggle('shift');
    // Shift 는 이미 눌려 있다. 또 감싸면 뗄 때 그것까지 풀린다.
    expect(await rdp.type('a')).toEqual(tap('1e'));
    expect(await rdp.type('A')).toEqual(tap('1e'));
    await rdp.close();

    const vnc = await open('vnc');
    await vnc.toggle('shift');
    expect(await vnc.type('a1')).toEqual([...tap('41'), ...tap('21')]);
    await vnc.close();
  });

  it('Shift 가 필요한 단축키는 Shift 로 감싼다', async () => {
    const rdp = await open('rdp');
    await rdp.toggle('ctrl');
    expect(await rdp.type('?')).toEqual(['↓2a', ...tap('35'), '↑2a']);
    await rdp.close();
  });

  // 폰 VNC 에서 이모지와 줄바꿈·탭이 빠졌다. 여러 줄을 붙여넣으면 줄바꿈이 섞여 온다.
  it('이모지와 줄바꿈·탭을 빠뜨리지 않는다', async () => {
    const vnc = await open('vnc');
    expect(await vnc.type('a\r\nb\t😀')).toEqual([
      ...tap('61'),
      ...tap('ff0d'),
      ...tap('62'),
      ...tap('ff09'),
      ...tap('101f600'),
    ]);
    await vnc.close();

    const rdp = await open('rdp');
    expect(await rdp.type('가\n😀')).toEqual([
      ...tap('가'),
      ...tap('1c'),
      ...tap('😀'),
    ]);
    await rdp.close();
  });

  it('special-key 의 ctrl 은 Ctrl 로 감싼다', async () => {
    let ctx: ReturnType<typeof render>;
    await act(async () => {
      ctx = render('rdp');
    });
    await act(async () =>
      capturedOnInput!({
        nativeEvent: { kind: 'special-key', key: 'c', ctrl: true },
      }),
    );
    const calls = ctx!.onKeyEvent.mock.calls;
    expect(calls[0]).toEqual([0, true, 0x1d]); // ctrl down
    expect(calls[1]).toEqual([0, true, 0x2e]); // c down
    expect(calls[3]).toEqual([0, false, 0x1d]); // ctrl up
    await act(async () => ctx!.tree.unmount());
  });
});

/**
 * 바의 배치.
 *
 * 감싸는 상자에 안전영역 패딩을 주면 상자의 프레임과 그려지는 내용이 어긋나고, iOS 는 부모
 * 프레임 밖의 자식을 보여만 주고 터치는 주지 않는다 — 실제로 둘째 줄과 숨기기 버튼이 눌리지
 * 않았다. 상자를 하나로 두고 인셋을 그 안쪽 패딩으로 넣는 것이 그 어긋남을 없앤다.
 */
describe('RemoteDesktopKeyboardInput 배치', () => {
  function flatten(style: unknown): Array<Record<string, unknown>> {
    if (Array.isArray(style)) return style.flatMap(flatten);
    return style && typeof style === 'object'
      ? [style as Record<string, unknown>]
      : [];
  }

  it('안전영역을 바 자신의 패딩으로 넣는다', async () => {
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <RemoteDesktopKeyboardInput
          protocol="rdp"
          visible
          insets={{ bottom: 21, left: 44, right: 44 }}
          onDismiss={jest.fn()}
          onKeyEvent={jest.fn()}
          onUnicodeEvent={jest.fn()}
        />,
      );
    });

    // 바깥 상자가 하나뿐이어야 한다 — 그 상자가 인셋을 들고 있다.
    const root = tree!.root.findAll(node => typeof node.type === 'string', {
      deep: true,
    })[0];
    const style = Object.assign({}, ...flatten(root.props.style));
    expect(style.paddingBottom).toBe(27);
    expect(style.paddingLeft).toBe(44);
    expect(style.paddingRight).toBe(44);

    await act(async () => tree!.unmount());
  });

  it('숨기기 버튼이 onDismiss 를 부른다', async () => {
    const onDismiss = jest.fn();
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(
        <RemoteDesktopKeyboardInput
          protocol="rdp"
          visible
          onDismiss={onDismiss}
          onKeyEvent={jest.fn()}
          onUnicodeEvent={jest.fn()}
        />,
      );
    });

    await act(async () => pressBarKey(tree!, '키보드 닫기'));
    expect(onDismiss).toHaveBeenCalled();

    await act(async () => tree!.unmount());
  });
});

/**
 * 한 번 눌러 떼는 Win 키.
 *
 * 수정키 줄의 Meta 는 누른 상태를 유지하는 토글이라(Win+R 같은 조합을 위해) 시작 메뉴를 열려면
 * 두 번 눌러야 했다 — 윈도우는 키를 **놓을 때** 시작 메뉴를 연다. 그래서 두 동작을 다른 키로
 * 나눴다.
 */
describe('RemoteDesktopKeyboardInput Win 키', () => {
  it('RDP 는 Win 스캔코드를 눌렀다 뗀다', async () => {
    let ctx: ReturnType<typeof render>;
    await act(async () => {
      ctx = render('rdp');
    });

    await act(async () => pressBarKey(ctx!.tree, 'Win'));

    expect(ctx!.onKeyEvent.mock.calls).toEqual([
      [0, true, 0xe05b],
      [0, false, 0xe05b],
    ]);
    await act(async () => ctx!.tree.unmount());
  });

  // 리눅스 데스크톱의 단축키는 Meta_L(0xffe7) 이 아니라 Super_L(0xffeb) 에 걸려 있다.
  it('VNC 는 Super_L 을 보낸다', async () => {
    let ctx: ReturnType<typeof render>;
    await act(async () => {
      ctx = render('vnc');
    });

    await act(async () => pressBarKey(ctx!.tree, 'Super'));

    expect(ctx!.onKeyEvent.mock.calls).toEqual([
      [0xffeb, true, 0],
      [0xffeb, false, 0],
    ]);
    await act(async () => ctx!.tree.unmount());
  });
});
