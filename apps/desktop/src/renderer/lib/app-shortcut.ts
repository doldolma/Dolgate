/**
 * 눌린 키가 앱 단축키인지 가르는 규칙. 새 탭·검색·명령 팔레트·AI 가 모두 이것을 쓴다.
 *
 * 조합 키는 맥이 ⌘, 윈도우·리눅스가 Ctrl 하나뿐이다. 맥에서 Ctrl 조합까지 가져가면 셸의 Ctrl+T(fzf)나 vim 의 Ctrl+F 를
 * 쓸 수 없다.
 */

export type KeyPress = Pick<
  KeyboardEvent,
  'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'
>;

export function isMac(): boolean {
  // 모니터별 원격 창처럼 이 표시를 심지 않는 창도 있다.
  const platform = document.documentElement.dataset.platform;
  return platform ? platform === 'darwin' : /mac/i.test(navigator.platform);
}

/** 그 영문자 키인지. 한글 상태에서는 key 가 자모로 오므로 그때는 자리로 본다. */
export function isLetterKey(event: Pick<KeyPress, 'key' | 'code'>, letter: string): boolean {
  const typed = event.key.toLowerCase();
  return /^[a-z]$/.test(typed)
    ? typed === letter
    : event.code === `Key${letter.toUpperCase()}`;
}

/** 앱 단축키(조합 키 + 그 글자)인지. Shift 를 가리는 것은 부르는 쪽이 한다. */
export function isAppShortcut(event: KeyPress, letter: string): boolean {
  const [ours, other] = isMac()
    ? [event.metaKey, event.ctrlKey]
    : [event.ctrlKey, event.metaKey];
  return ours && !other && !event.altKey && isLetterKey(event, letter);
}

/** 앱이 받은 키를 여기서 끝낸다. `preventDefault` 만으로는 xterm 까지 내려가 셸에도 들어간다. */
export function consumeKey(event: Pick<Event, 'preventDefault' | 'stopPropagation'>): void {
  event.preventDefault();
  event.stopPropagation();
}
