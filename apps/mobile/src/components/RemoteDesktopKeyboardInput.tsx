/**
 * 원격 화면(RDP·VNC)의 키보드. 무엇을 보낼지의 규칙은 데스크톱과 같다(shared-core 의 remote-keys.ts) — 그냥 치면 글자,
 * 조합 키를 켜고 치면 키다.
 */

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import {
  shiftedCharacterFor,
  shortcutCharacterFor,
  usKeystrokeFor,
  type RemoteDesktopProtocol,
} from '@dolssh/shared-core';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { useTranslation } from 'react-i18next';
import {
  characterKey,
  MODIFIER_KEYS,
  sendRemoteKey,
  specialKey,
  type ModifierKey,
  type RemoteKey,
} from '../lib/remote-key';
import {
  TerminalInputView,
  type TerminalInputViewHandle,
} from './TerminalInputView';
import type { NativeTerminalInputEvent } from '../lib/terminal-input';

export interface RemoteDesktopKeyboardInputProps {
  protocol: RemoteDesktopProtocol;
  /** VNC consumes keysym; RDP consumes keycode. */
  onKeyEvent: (keysym: number, pressed: boolean, keycode?: number) => void;
  /** RDP Unicode input. VNC does not call this path. */
  onUnicodeEvent: (codepoint: number, pressed: boolean) => void;
  visible: boolean;
  onDismiss: () => void;
  /** 홈 인디케이터·노치 만큼의 여백. 바 **안쪽** 패딩으로 넣는다(아래 주석 참고). */
  insets?: { bottom: number; left: number; right: number };
}

/** 바의 특수키 버튼. `key` 는 네이티브 입력 뷰가 쓰는 이름이다(remote-key.ts). */
const SPECIAL_KEYS: Array<{ label: string; key: string }> = [
  { label: 'Esc', key: 'escape' },
  { label: 'Tab', key: 'tab' },
  { label: '←', key: 'arrowLeft' },
  { label: '↑', key: 'arrowUp' },
  { label: '↓', key: 'arrowDown' },
  { label: '→', key: 'arrowRight' },
  { label: 'Del', key: 'delete' },
  { label: 'Home', key: 'home' },
  { label: 'End', key: 'end' },
  { label: 'PgUp', key: 'pageUp' },
  { label: 'PgDn', key: 'pageDown' },
];

const EMPTY_MODIFIERS: Record<ModifierKey, boolean> = {
  ctrl: false,
  shift: false,
  alt: false,
  meta: false,
};

export function RemoteDesktopKeyboardInput({
  protocol,
  onKeyEvent,
  onUnicodeEvent,
  visible,
  onDismiss,
  insets,
}: RemoteDesktopKeyboardInputProps) {
  const { t } = useTranslation();
  const nativeInputRef = useRef<TerminalInputViewHandle | null>(null);
  /** 값이 바뀔 때마다 네이티브 뷰가 포커스를 다시 잡는다. */
  const [focusToken, setFocusToken] = useState(0);
  /**
   * 값이 바뀔 때마다 네이티브 뷰가 글을 비우고 조합하던 한글을 끝낸다. 글자가 아닌 키를 보낼 때 부른다 — 조합이 이어지면
   * 다음에 누른 키가 앞 글자를 고치는 것으로 온다. (`setBuffer` 명령은 아이폰 네이티브까지 가지 않는다.)
   */
  const [clearToken, setClearToken] = useState(0);
  const endComposition = useCallback(
    () => setClearToken(value => value + 1),
    [],
  );
  const [modifiers, setModifiers] = useState(EMPTY_MODIFIERS);
  /** 지금 켜 둔 조합 키. 화면이 다시 그려지기 전에 다음 글자가 올 수 있어 여기서 바로 바꾼다. */
  const modifiersRef = useRef(EMPTY_MODIFIERS);
  const protocolRef = useRef(protocol);
  const onKeyEventRef = useRef(onKeyEvent);

  /**
   * 네이티브 입력에 포커스를 요청한다.
   *
   * **토큰만 올리는 것으로는 부족하다.** 뷰가 붙기 전에 올린 값은 초기값으로 들어가 "변화"가
   * 아니게 되어 네이티브가 아무것도 하지 않는다. 터미널도 같은 이유로 `requestAnimationFrame`
   * 안에서 토큰 증가와 명령형 `focus()` 를 **함께** 부른다(SessionScreen 의
   * focusRequestedTerminalInput). 그 순서를 그대로 따른다.
   *
   * blur 에서는 되찾지 않는다 — focus↔blur 가 서로를 불러 IME 세션이 끊겼고 입력이 하나도
   * 들어오지 않았다.
   */
  const focusFrameRef = useRef<number | null>(null);
  const requestFocus = useCallback(() => {
    if (focusFrameRef.current !== null) {
      cancelAnimationFrame(focusFrameRef.current);
    }
    focusFrameRef.current = requestAnimationFrame(() => {
      focusFrameRef.current = null;
      setFocusToken(value => value + 1);
      nativeInputRef.current?.focus();
    });
  }, []);

  // 예약해 둔 프레임은 사라질 때 취소한다. 언마운트 직후에 깨어나면 없는 뷰에 포커스를
  // 요청하며 state 를 건드린다 — 테스트에서는 정리된 환경을 건드려 잡을 실패시켰다.
  useEffect(
    () => () => {
      if (focusFrameRef.current !== null) {
        cancelAnimationFrame(focusFrameRef.current);
        focusFrameRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    if (!visible) return;
    requestFocus();
  }, [requestFocus, visible]);

  useEffect(() => {
    protocolRef.current = protocol;
  }, [protocol]);

  useEffect(() => {
    onKeyEventRef.current = onKeyEvent;
  }, [onKeyEvent]);

  const sendKey = useCallback(
    (key: RemoteKey, pressed: boolean) => {
      sendRemoteKey(protocol, onKeyEvent, key, pressed);
    },
    [onKeyEvent, protocol],
  );

  useEffect(
    () => () => {
      for (const mod of Object.keys(modifiersRef.current) as ModifierKey[]) {
        if (!modifiersRef.current[mod]) continue;
        sendRemoteKey(
          protocolRef.current,
          onKeyEventRef.current,
          MODIFIER_KEYS[mod],
          false,
        );
      }
    },
    [],
  );

  const applyModifiers = useCallback(
    (next: Record<ModifierKey, boolean>) => {
      const before = modifiersRef.current;
      modifiersRef.current = next;
      setModifiers(next);
      for (const mod of Object.keys(next) as ModifierKey[]) {
        if (next[mod] !== before[mod]) sendKey(MODIFIER_KEYS[mod], next[mod]);
      }
    },
    [sendKey],
  );

  const toggleModifier = useCallback(
    (mod: ModifierKey) => {
      endComposition();
      applyModifiers({
        ...modifiersRef.current,
        [mod]: !modifiersRef.current[mod],
      });
    },
    [applyModifiers, endComposition],
  );

  const releaseAllModifiers = useCallback(
    () => applyModifiers(EMPTY_MODIFIERS),
    [applyModifiers],
  );

  useEffect(() => {
    if (!visible) releaseAllModifiers();
  }, [releaseAllModifiers, visible]);

  const handleDismiss = useCallback(() => {
    releaseAllModifiers();
    onDismiss();
  }, [onDismiss, releaseAllModifiers]);

  /** 키 하나를 눌렀다 뗀다. `wrap` 은 그동안 같이 눌러 둘 조합 키다. */
  const tapKey = useCallback(
    (key: RemoteKey, wrap?: ModifierKey) => {
      // **이미 켜 둔 조합 키로는 감싸지 않는다.** 감싸면 우리가 뗄 때 그것까지 풀려서, 화면에는 켜져 있는데 원격은 놓은
      // 상태가 된다.
      const modifier =
        wrap && !modifiersRef.current[wrap] ? MODIFIER_KEYS[wrap] : null;
      if (modifier) sendKey(modifier, true);
      sendKey(key, true);
      sendKey(key, false);
      if (modifier) sendKey(modifier, false);
    },
    [sendKey],
  );

  /** 원격에 글자 하나를 넣는다. 조합 키를 켜 두었으면 글자가 아니라 그 키를 누른다. */
  const sendCharacter = useCallback(
    (character: string) => {
      if (character === '\n' || character === '\t') {
        tapKey(specialKey(character === '\n' ? 'enter' : 'tab'));
        return;
      }
      const held = modifiersRef.current;
      const shortcut = held.ctrl || held.alt || held.meta;
      // 한글 자판이면 그 자리의 영문 키다(ㅊ → c).
      const typed = shortcut ? shortcutCharacterFor(character) : character;

      if (protocol === 'vnc') {
        tapKey(characterKey(held.shift ? shiftedCharacterFor(typed) : typed));
      } else {
        // 글자로 보내야 원격이 한글 상태여도 영문이 그대로 들어간다. 스페이스는 단추를 누르거나 화면을 넘기는 데도 쓰는
        // 키라 키로 보낸다.
        const keystroke =
          shortcut || held.shift || typed === ' ' ? usKeystrokeFor(typed) : null;
        if (keystroke) {
          tapKey(characterKey(typed), keystroke.shift ? 'shift' : undefined);
        } else {
          const codepoint = character.codePointAt(0)!;
          onUnicodeEvent(codepoint, true);
          onUnicodeEvent(codepoint, false);
        }
      }

      if (shortcut) {
        // 다음에 누른 키와 한 글자로 조합되지 않게 한다(ㅊ 다음 ㅏ 가 차 로 온다).
        endComposition();
      }
    },
    [endComposition, onUnicodeEvent, protocol, tapKey],
  );

  /**
   * 네이티브 입력 뷰가 주는 두 가지를 그대로 원격 키 이벤트로 옮긴다.
   *
   * **여기서 추측하는 것이 없다는 점이 핵심이다.** 조합을 아는 쪽(IME)이 이미 "몇 글자 지우고
   * 무엇을 넣어라" 로 정리해서 준다. 예전에는 그것을 JS 에서 텍스트 상태 비교로 복원하려 했고,
   * 한글 조합·비우기 실패·포커스 루프가 겹쳐 매번 다르게 깨졌다.
   */
  const handleNativeInput = useCallback(
    (event: NativeTerminalInputEvent) => {
      if (event.kind === 'text-delta') {
        for (let index = 0; index < event.deleteCount; index += 1) {
          tapKey(specialKey('backspace'));
        }
        // 여러 줄을 붙여넣으면 줄바꿈이 섞여 온다.
        for (const character of event.insertText.replace(/\r\n?/g, '\n')) {
          sendCharacter(character);
        }
        return;
      }
      tapKey(specialKey(event.key), event.ctrl === true ? 'ctrl' : undefined);
    },
    [sendCharacter, tapKey],
  );

  /** 바의 특수키 버튼. 네이티브 special-key 와 같은 경로를 쓴다. */
  /**
   * 특수키 줄. 맨 앞은 한 번 눌러 떼는 Win(리눅스는 Super) 키다.
   *
   * 수정키 줄의 Meta 와 **다른 동작**이다 — 그쪽은 누른 상태를 유지해 Win+R 같은 조합을 만들고,
   * 이쪽은 눌렀다 떼서 시작 메뉴를 연다. 윈도우가 시작 메뉴를 여는 시점이 키를 **놓을 때**라서
   * 토글로는 두 번 눌러야 했다.
   */
  const specialKeys = useMemo(
    () => [
      { label: protocol === 'rdp' ? 'Win' : 'Super', key: 'meta' },
      ...SPECIAL_KEYS,
    ],
    [protocol],
  );

  const handleSpecialKey = useCallback(
    (key: string) => {
      endComposition();
      tapKey(specialKey(key));
      releaseAllModifiers();
    },
    [endComposition, releaseAllModifiers, tapKey],
  );

  // 폰을 가로로 눕히면 글자판과 이 줄이 화면을 거의 다 쓴다. 남은 자리에 맞추면 원격 그림이 너무 작아지므로 그때만 겹쳐 둔다.
  const overlaid = useWindowDimensions().height < 500;

  if (!visible) return null;

  return (
    <View
      // 인셋을 **바 안쪽 패딩으로** 넣는다.
      //
      // 감싸는 상자에 패딩을 주면 상자의 프레임과 그려지는 내용이 어긋날 수 있고, iOS 는
      // 부모 프레임 밖의 자식을 **보여는 주지만 터치는 주지 않는다** — 둘째 줄과 숨기기
      // 버튼이 눌리지 않던 모습이 정확히 그것이다. 상자를 하나로 두면 그 어긋남 자체가
      // 생기지 않고, 배경도 인셋까지 덮어 바가 바닥에 붙어 보인다.
      style={[
        styles.container,
        overlaid && styles.overlaid,
        {
          paddingBottom: 6 + (insets?.bottom ?? 0),
          paddingLeft: insets?.left ?? 0,
          paddingRight: insets?.right ?? 0,
        },
      ]}
      // 포커스를 놓쳤을 때의 복구 경로. blur 에서 되찾으면 루프가 되므로, **사용자가 바를
      // 만지는 순간**에만 잡는다. 여기서 잡아 두면 modifier·특수키를 누른 뒤에도 타이핑이
      // 이어진다(그 버튼들이 포커스를 가져가기 때문).
      onTouchEnd={() => {
        if (visible) requestFocus();
      }}
    >
      <View style={styles.modifierRow}>
        {(Object.keys(MODIFIER_KEYS) as ModifierKey[]).map(mod => (
          <Pressable
            key={mod}
            style={[styles.modKey, modifiers[mod] && styles.modKeyActive]}
            onPress={() => toggleModifier(mod)}
            accessibilityLabel={`${mod} modifier`}
            accessibilityState={{ selected: modifiers[mod] }}
          >
            <Text
              style={[
                styles.modKeyText,
                modifiers[mod] && styles.modKeyTextActive,
              ]}
            >
              {mod.charAt(0).toUpperCase() + mod.slice(1)}
            </Text>
          </Pressable>
        ))}
        <Pressable
          style={styles.dismissButton}
          onPress={handleDismiss}
          accessibilityLabel={t('session.rdKeyboardDismiss', {
            defaultValue: 'Dismiss keyboard',
          })}
        >
          <Ionicons name="chevron-down" size={18} color="#a0a0b8" />
        </Pressable>
      </View>

      <View style={styles.specialRow}>
        {specialKeys.map(item => (
          <Pressable
            key={item.key}
            style={styles.specialKey}
            onPress={() => handleSpecialKey(item.key)}
            accessibilityLabel={item.label}
          >
            <Text style={styles.specialKeyText}>{item.label}</Text>
          </Pressable>
        ))}
      </View>

      {/**
        * **네이티브 입력 뷰를 쓴다.**
        *
        * 숨은 `TextInput` 은 "키를 눌렀다" 가 아니라 "텍스트가 이렇다" 만 준다. 그래서 눌린 키를
        * 텍스트 변화에서 역추적해야 하고, 한글 조합은 한 글자에 상태가 여러 번 바뀌어 그 추적이
        * 무너진다(`ㄱ가간가나`). 비우기(`setNativeProps`)도 이 RN 버전에서 듣지 않아 입력이
        * 누적됐고(`ASDD`), 포커스를 되찾으려 blur 에서 focus 를 부르면 IME 세션이 끊겨 아무것도
        * 안 들어왔다.
        *
        * 이 프로젝트는 터미널에서 같은 벽을 만나 네이티브 뷰로 해결해 두었다. 그 뷰는 조합 상태를
        * 아는 쪽에서 **델타(지울 개수 + 넣을 문자)** 와 **특수키**를 그대로 준다 — 우리가 추측할
        * 것이 없다. 소프트 키보드 띄우기도 그쪽이 담당한다(안드로이드 `showSoftInput`).
        */}
      <TerminalInputView
        ref={nativeInputRef}
        focused={visible}
        focusToken={focusToken}
        clearToken={clearToken}
        softKeyboardEnabled={Platform.OS === 'android' ? visible : undefined}
        onTerminalInput={event => handleNativeInput(event.nativeEvent)}
        style={styles.hiddenInput}
      />

    </View>
  );
}

const styles = StyleSheet.create({
  // 원격 화면 아래에 이어 놓인다. 겹쳐 놓으면 원격 그림의 아래쪽(작업 표시줄)이 이 줄에 가린다.
  container: {
    // 겹칠 때만 주면 안 된다. 이 값이 생기거나 없어질 때 안의 입력 뷰가 다시 붙어, 폰을 돌리면 키보드가 닫힌다.
    zIndex: 6,
    backgroundColor: 'rgba(20, 20, 40, 0.95)',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#3a3a5a',
    paddingTop: 6,
  },
  overlaid: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
  },
  modifierRow: {
    flexDirection: 'row',
    // 수정키는 왼쪽, 숨기기는 오른쪽(marginLeft: 'auto'). center 를 주면 그 둘이 싸운다.
    justifyContent: 'flex-start',
    gap: 6,
    paddingHorizontal: 8,
    paddingBottom: 6,
  },
  modKey: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: '#2a2a4a',
    borderWidth: 1,
    borderColor: '#3a3a5a',
  },
  modKeyActive: {
    backgroundColor: '#4a4a8a',
    borderColor: '#6a6aaa',
  },
  modKeyText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#a0a0b8',
  },
  modKeyTextActive: {
    color: '#e0e0f0',
  },
  dismissButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginLeft: 'auto',
  },
  specialRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingBottom: 6,
  },
  specialKey: {
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 4,
    backgroundColor: '#2a2a4a',
    minWidth: 34,
    alignItems: 'center',
  },
  specialKeyText: {
    fontSize: 11,
    color: '#c0c0d8',
    fontWeight: '500',
  },
  /**
   * 키 입력을 받는 네이티브 뷰. 보이지 않지만 **포커스를 받을 수 있어야** 한다.
   *
   * `opacity: 0` 이나 크기 0 은 안 된다 — 그 상태에서는 포커스가 잡히지 않아 키 입력이 앱 레벨
   * 단축키로 흘렀고(시뮬레이터에서 타이핑하면 RN Dev Menu 가 떴다), 안드로이드에서는 IME 가
   * 붙지 않는다. 0 이 아닌 투명도와 실제 크기를 준다. 터미널 쪽도 같은 이유로 이렇게 둔다.
   */
  hiddenInput: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    width: 2,
    height: 2,
    opacity: 0.01,
  },
});
