const net = require("node:net");

/**
 * 시험용 VNC 서버(RFB 3.8, 인증 없음, 640x400). 받은 키와 포인터를 적어 두고, Enter 를 받을 때마다 오른쪽 아래의 큰 칸
 * 색을 바꾼다 — 에이전트가 '화면이 바뀔 때까지' 기다릴 수 있게.
 */
const WIDTH = 640;
const HEIGHT = 400;
const PANEL = { x: 320, y: 200, width: 320, height: 200 };
const ENTER = 0xff0d;

/** 클라이언트가 보낸 메시지의 길이. 아직 알 수 없으면 Infinity. */
function lengthOf(bytes) {
  switch (bytes[0]) {
    case 0: // SetPixelFormat
      return 20;
    case 2: // SetEncodings
      return bytes.length < 4 ? Infinity : 4 + 4 * bytes.readUInt16BE(2);
    case 3: // FramebufferUpdateRequest
      return 10;
    case 4: // KeyEvent
      return 8;
    case 5: // PointerEvent
      return 6;
    case 6: // ClientCutText
      return bytes.length < 8 ? Infinity : 8 + Math.abs(bytes.readInt32BE(4));
    default:
      throw new Error(`fake VNC server: unexpected message ${bytes[0]}`);
  }
}

/** 사각형 하나짜리 갱신(raw, 빨강·초록·파랑·빈칸 순서의 32비트). */
function update({ x, y, width, height }, colorAt) {
  const head = Buffer.alloc(16);
  head.writeUInt16BE(1, 2);
  [x, y, width, height].forEach((value, index) => head.writeUInt16BE(value, 4 + index * 2));
  const pixels = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row += 1)
    for (let column = 0; column < width; column += 1)
      pixels.set(colorAt(x + column, y + row), (row * width + column) * 4);
  return Buffer.concat([head, pixels]);
}

async function startFakeVncServer() {
  /** 누른 키(keysym)와 누른 자리([버튼, x, y]). */
  const heard = { keys: [], clicks: [] };
  const sockets = new Set();
  let connections = 0;
  let turns = 0;
  const colorAt = (x, y) =>
    x >= PANEL.x && y >= PANEL.y
      ? [(turns * 90 + 60) % 256, 160, 90]
      : [40 + (x >> 3), 90, 150];

  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    let buffered = Buffer.alloc(0);
    let shown = 0;
    let asked = false;
    let buttons = 0;
    const show = (area) => {
      asked = false;
      shown = turns;
      socket.write(update(area, colorAt));
    };
    const init = Buffer.alloc(24);
    init.writeUInt16BE(WIDTH, 0);
    init.writeUInt16BE(HEIGHT, 2);
    init.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16], 4);
    // 인사: 버전 → 인증 방식(없음 하나) → 결과 → 화면 크기.
    const greetings = [
      [12, Buffer.from([1, 1])],
      [1, Buffer.alloc(4)],
      [1, init],
    ];
    socket.write("RFB 003.008\n");
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length) {
        const [length, reply] = greetings[0] ?? [lengthOf(buffered)];
        if (buffered.length < length) return;
        const message = buffered.subarray(0, length);
        buffered = buffered.subarray(length);
        if (reply) {
          greetings.shift();
          socket.write(reply);
        } else if (message[0] === 3) {
          if (!message[1]) show({ x: 0, y: 0, width: WIDTH, height: HEIGHT });
          else if (shown !== turns) show(PANEL);
          else asked = true;
        } else if (message[0] === 4 && message[1]) {
          const key = message.readUInt32BE(4);
          heard.keys.push(key);
          if (key === ENTER) {
            turns += 1;
            if (asked) show(PANEL);
          }
        } else if (message[0] === 5) {
          if (message[1] & ~buttons)
            heard.clicks.push([message[1], message.readUInt16BE(2), message.readUInt16BE(4)]);
          buttons = message[1];
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    heard,
    connections: () => connections,
    /** 받은 글자. 보조 키는 뺀다. */
    typed: () =>
      heard.keys
        .filter((key) => key < 0xff00 || key === ENTER || key >= 0x01000000)
        .map((key) => (key === ENTER ? "\n" : String.fromCodePoint(key & 0xffffff)))
        .join(""),
    /** 서버가 꺼진 것처럼 모두 끊는다. 다시 붙는 것은 받는다. */
    drop: () => sockets.forEach((socket) => socket.destroy()),
    close: () =>
      new Promise((resolve) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(resolve);
      }),
  };
}

module.exports = { startFakeVncServer };
