import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

/**
 * 한글을 조합하는 중에 눌린 키인지. 글자를 확정하는 키이므로 화면은 받지 않는다.
 *
 * 맥은 조합 중에 Enter 를 한 번 누르면 keydown 을 두 번 보낸다(조합 중에 한 번, 글자가 확정된 뒤에 한 번). 가리지 않으면 Enter
 * 한 번에 같은 일이 두 번 일어난다.
 */
export function isComposingKey(event: KeyboardEvent | ReactKeyboardEvent): boolean {
  const { isComposing, keyCode } = 'nativeEvent' in event ? event.nativeEvent : event;
  return isComposing || keyCode === 229;
}
