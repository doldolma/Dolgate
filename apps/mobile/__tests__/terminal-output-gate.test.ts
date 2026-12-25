import { createTerminalOutputGate } from "../src/lib/terminal-output-gate";

const KB = 1024;

/** 화면이 그린 척할 때까지 쓰기를 붙들어 둔다. */
function screen(visible: boolean) {
  const undrawn: Array<() => void> = [];
  const written: number[] = [];
  const gate = createTerminalOutputGate((chunk, onDrawn) => {
    written.push(chunk.length);
    undrawn.push(onDrawn);
  }, visible);
  return {
    gate,
    written,
    drawAll: () => undrawn.splice(0).forEach((done) => done()),
    /** 넣은 것을 화면이 다 처리했다고 알렸는가. */
    push: (bytes: number) => {
      const state = { done: false };
      void gate.push(new Uint8Array(bytes)).then(() => {
        state.done = true;
      });
      return state;
    },
  };
}

const settle = async () => {
  for (let index = 0; index < 5; index += 1) {
    await Promise.resolve();
  }
};

describe("terminal output gate", () => {
  it("counts output as done only once it is drawn, while the terminal is in view", async () => {
    const { push, drawAll } = screen(true);
    const chunk = push(10);
    await settle();
    expect(chunk.done).toBe(false);
    drawAll();
    await settle();
    expect(chunk.done).toBe(true);
  });

  // 안 보이는 WebView 는 그리지 않는다. 기다리면 서버에서 돌던 명령까지 멈춘다.
  it("stops waiting the moment the terminal goes out of view", async () => {
    const { gate, push } = screen(true);
    const before = push(10);
    gate.setVisible(false);
    const after = push(10);
    await settle();
    expect([before.done, after.done]).toEqual([true, true]);
  });

  it("needs no redraw when little came in while it was out of view", async () => {
    const { gate, push, written } = screen(true);
    gate.setVisible(false);
    push(10);
    push(20);
    expect(written).toEqual([10, 20]);
    expect(gate.setVisible(true)).toBe(false);
  });

  it("stops piling output up for a hidden terminal, and asks for a redraw when it is back", async () => {
    const { gate, push, written, drawAll } = screen(true);
    gate.setVisible(false);
    for (let index = 0; index < 50; index += 1) {
      push(64 * KB);
    }
    await settle();
    expect(written.reduce((total, bytes) => total + bytes, 0)).toBe(256 * KB);

    // 가운데가 빈 채로 이어 그리지 않는다 — 밀린 것을 다 그린 뒤에도.
    drawAll();
    push(10);
    expect(written).toHaveLength(4);
    expect(gate.setVisible(true)).toBe(true);
  });
});
