/** 화면이 안 보이는 동안 이만큼은 그대로 보내 둔다. 대개는 이 안이라, 돌아와도 다시 그릴 일이 없다. */
const HIDDEN_BACKLOG_BYTES = 256 * 1024;

export interface TerminalOutputGate {
  /** 화면에 쓴다. 다 그리면 풀리는 약속을 돌려준다 — 그만큼만 서버에서 더 읽는다. */
  push: (chunk: Uint8Array) => Promise<void>;
  /** 보이는지 알린다. 다시 보이게 됐는데 그동안 건너뛴 출력이 있으면 true — 처음부터 다시 그려야 한다. */
  setVisible: (visible: boolean) => boolean;
}

/**
 * 터미널 화면으로 가는 출력의 문.
 *
 * 보이는 동안은 화면이 다 그리기를 기다린다. 안 기다리면 끝없는 출력이 화면까지 가는 길에 쌓여 앱이 메모리로 꺼진다.
 *
 * 앱 안의 다른 화면(Home 등)에 있는 동안은 기다리지 않는다. 안 보이는 WebView 는 그리기를 멈추므로, 기다리면 서버에서 돌던 명령까지
 * 함께 멈춘다. 대신 밀린 것이 많아지면 더 보내지 않고, 돌아왔을 때 엔진이 보관한 출력으로 다시 그린다.
 */
export function createTerminalOutputGate(
  write: (chunk: Uint8Array, onDrawn: () => void) => void,
  initiallyVisible: boolean,
): TerminalOutputGate {
  let visible = initiallyVisible;
  let undrawnBytes = 0;
  let skipped = false;
  const waiting = new Set<() => void>();

  return {
    push: async chunk => {
      if (skipped || (!visible && undrawnBytes >= HIDDEN_BACKLOG_BYTES)) {
        // 한 번 건너뛰면 그 뒤도 건너뛴다. 가운데가 빈 채로 이어 그리면 화면이 깨진다.
        skipped = true;
        return;
      }
      undrawnBytes += chunk.length;
      const drawn = new Promise<void>(resolve => {
        waiting.add(resolve);
        write(chunk, () => {
          undrawnBytes -= chunk.length;
          waiting.delete(resolve);
          resolve();
        });
      });
      if (visible) {
        await drawn;
      }
    },
    setVisible: next => {
      visible = next;
      if (visible) {
        return skipped;
      }
      waiting.forEach(release => release());
      waiting.clear();
      return false;
    },
  };
}
