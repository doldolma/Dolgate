import { Terminal } from '@xterm/headless';
import { SHOW_CURSOR } from '../../../packages/fressh-react-native-xtermjs-webview/src-internal/cursor';

// 커서를 그릴지는 xterm 안쪽 값이 정하고 밖에서 볼 방법이 없다. xterm 을 올리다 이 명령이 통하지 않게 되면 커서가 통째로
// 사라지므로, 그 값을 직접 본다.
type Internals = {
  _core: { coreService: { isCursorInitialized: boolean } };
};

describe('터미널 커서', () => {
  it('포커스 없이도 켜지고, 화면과 커서 자리는 그대로다', async () => {
    const terminal = new Terminal({ cols: 20, rows: 5, allowProposedApi: true });
    const { coreService } = (terminal as unknown as Internals)._core;
    const write = (data: string) =>
      new Promise<void>(resolve => terminal.write(data, resolve));
    try {
      await write('$ 한글');
      expect(coreService.isCursorInitialized).toBe(false);

      await write(SHOW_CURSOR);
      expect(coreService.isCursorInitialized).toBe(true);
      const buffer = terminal.buffer.active;
      expect(buffer.type).toBe('normal');
      expect(buffer.cursorX).toBe(6);
      expect(buffer.getLine(0)?.translateToString(true)).toBe('$ 한글');
    } finally {
      terminal.dispose();
    }
  });
});
