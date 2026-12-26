import { isLetterKey, isMac, type KeyPress } from './app-shortcut';

/**
 * 원격 화면(RDP·VNC)에 눌러 둔 키를 기억한다.
 *
 * 원격은 우리가 "눌렀다" 와 "뗐다" 를 알려 주는 대로만 안다. 알려 주지 않으면 떼지 않은 키가 남고, 누를 때와 다른 키를
 * 떼면 누른 키가 남는다. 그래서 보낸 것을 자리마다 적어 두고 그대로 뗀다.
 */

export type RemoteKeyPress = KeyPress & { repeat?: boolean };

type Sent<K> = K & { pressed: boolean };

const MODIFIER_CODES: ReadonlySet<string> = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
]);

const isMetaCode = (code: string) => code === 'MetaLeft' || code === 'MetaRight';

const isSameKey = (left: object, right: object) =>
  JSON.stringify(left) === JSON.stringify(right);

/**
 * 원격이 아니라 이 컴퓨터가 받을 키인지. 맥의 종료·숨기기·최소화·창 닫기·전체 화면이다.
 *
 * 참이면 보내지도 막지도 않는다 — 막으면 메뉴까지 가지 못한다.
 */
export function staysOnThisComputer(event: KeyPress): boolean {
  if (!isMac() || !event.metaKey) {
    return false;
  }
  if (event.ctrlKey) {
    return isLetterKey(event, 'f');
  }
  if (event.altKey) {
    return isLetterKey(event, 'h');
  }
  if (event.shiftKey) {
    return isLetterKey(event, 'w');
  }
  return ['q', 'h', 'm'].some((letter) => isLetterKey(event, letter));
}

/** `K` 는 원격으로 보낼 키 하나다. RDP 는 스캔코드를, VNC 는 keysym 을 담는다. */
export class RemoteKeyboard<K extends object> {
  /** 원격에 눌렀다고 알린 키. 자리(code)별로 보낸 그대로 적는다. */
  private readonly held = new Map<string, K>();
  /** 눌렸지만 아직 보내지 않은 윈도우 키. */
  private waiting: { code: string; key: K } | null = null;

  /** `leftControl` 은 떠날 때 끼워 넣을 왼쪽 Ctrl 이다(releaseAll). */
  constructor(private readonly leftControl: K) {}

  isHeld(code: string): boolean {
    return this.held.has(code);
  }

  /** 키를 눌렀다. 원격으로 보낼 것을 순서대로 준다. */
  press(event: RemoteKeyPress, key: K): Sent<K>[] {
    const modifier = MODIFIER_CODES.has(event.code);
    // 윈도우는 조합 키를 누르고만 있어도 눌림이 되풀이해서 온다. 그대로 보내면 원격은 Shift 를 여러 번 누른 줄 알고
    // "고정 키" 창을 띄운다.
    if (modifier && event.repeat) {
      return [];
    }
    // 윈도우 키는 이 컴퓨터의 시작 메뉴도 연다. 원격에는 다른 키와 같이 눌렀을 때만 보낸다 — 혼자 누른 것까지 보내면
    // 시작 메뉴가 두 군데서 열린다.
    if (!isMac() && isMetaCode(event.code)) {
      this.waiting = { code: event.code, key };
      return [];
    }

    const sent: Sent<K>[] = [];
    if (this.waiting && event.metaKey && !modifier) {
      const { code, key: metaKey } = this.waiting;
      this.waiting = null;
      this.held.set(code, metaKey);
      sent.push({ ...metaKey, pressed: true });
    }
    // 누르고 있는 동안 Shift 가 바뀌면 같은 자리에서 다른 키가 온다(a → A). 먼저 것을 뗀다.
    const before = this.held.get(event.code);
    if (before && !isSameKey(before, key)) {
      sent.push({ ...before, pressed: false });
    }
    sent.push({ ...key, pressed: true });
    if (isMac() && event.metaKey && !modifier) {
      // 맥은 Cmd 를 누르고 있는 동안 다른 키를 떼도 알려 주지 않는다. 그래서 누르자마자 떼어 준다.
      this.held.delete(event.code);
      sent.push({ ...key, pressed: false });
    } else {
      this.held.set(event.code, key);
    }
    return sent;
  }

  /** 키를 뗐다. 누를 때 보낸 것을 뗀다. 보낸 적이 없으면 아무것도 보내지 않는다. */
  release(event: Pick<RemoteKeyPress, 'code'>): Sent<K>[] {
    if (this.waiting?.code === event.code) {
      this.waiting = null;
      return [];
    }
    // Cmd 를 누르기 전부터 누르고 있던 키도 뗀 것을 알려 주지 않는다. Cmd 를 뗄 때 같이 뗀다.
    const codes =
      isMac() && isMetaCode(event.code)
        ? [...this.held.keys()].filter((code) => !MODIFIER_CODES.has(code))
        : [];
    return this.take([...codes, event.code]);
  }

  /** 화면을 떠난다. 눌러 둔 것을 모두 뗀다. */
  releaseAll(): Sent<K>[] {
    this.waiting = null;
    // Alt 나 윈도우 키가 혼자 눌렸다 떨어지면 원격이 메뉴를 연다. Alt+Tab 으로 다녀오면 첫 글자를 그 메뉴가 먹었다.
    // 사이에 Ctrl 을 한 번 끼우면 혼자 누른 것이 아니게 되어 열리지 않는다. (맥의 RDP 는 Cmd 를 Ctrl 로 보내므로 해당 없다.)
    const opensMenu = [...this.held].some(
      ([code, key]) =>
        (code.startsWith('Alt') || isMetaCode(code)) && !isSameKey(key, this.leftControl),
    );
    const codes = [...this.held.keys()];
    return [
      ...this.take(codes.filter((code) => !MODIFIER_CODES.has(code))),
      ...(opensMenu
        ? [
            { ...this.leftControl, pressed: true },
            { ...this.leftControl, pressed: false },
          ]
        : []),
      ...this.take(codes),
    ];
  }

  private take(codes: string[]): Sent<K>[] {
    return codes.flatMap((code) => {
      const key = this.held.get(code);
      this.held.delete(code);
      return key ? [{ ...key, pressed: false }] : [];
    });
  }
}
