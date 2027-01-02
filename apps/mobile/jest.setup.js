require("react-native-gesture-handler/jestSetup");

// 시험은 바깥 인터넷에 나가지 않는다 — 인터넷이 없는 폰과 같다. 막지 않으면 기본 주소인 운영 서버로 요청이 나가고, 그때 인터넷이
// 느리면 시험이 실패한다. 이 컴퓨터에 띄운 시험 서버에는 나간다.
const localFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const { hostname } = new URL(String(input?.url ?? input));
  return ["localhost", "127.0.0.1"].includes(hostname)
    ? localFetch(input, init)
    : Promise.reject(new TypeError("Network request failed"));
};

// 앱 저장소와 키체인 — 메모리에 두는 가짜다. 시험마다 비운다(jest.each-test.js).
jest.mock("@react-native-async-storage/async-storage", () => require("./test-support/storage").asyncStorageModule);
jest.mock("react-native-keychain", () => require("./test-support/storage").keychainModule);

jest.mock("@react-native-documents/picker", () => ({
  pick: jest.fn(),
  keepLocalCopy: jest.fn(),
  isErrorWithCode: jest.fn(() => false),
  errorCodes: {
    OPERATION_CANCELED: "OPERATION_CANCELED",
  },
  types: {
    allFiles: "*/*",
    plainText: "text/plain",
  },
}));

// The SSH engine's native module. Every test needs it now that the store and the
// vault reach the engine directly — previously each file mocked the russh
// package instead. Individual tests override these with their own behaviour.
const { NativeModules } = require("react-native");

NativeModules.GoSshEngineModule = NativeModules.GoSshEngineModule ?? {
  getEngineVersion: jest.fn(async () => "go-engine/test"),
  probeHostKey: jest.fn(async () =>
    JSON.stringify({
      algorithm: "ssh-ed25519",
      publicKeyBase64: "dGVzdC1ob3N0LWtleQ==",
      fingerprintSha256: "SHA256:test",
    }),
  ),
  inspectPrivateKey: jest.fn(async () => JSON.stringify({ algorithm: "ssh-ed25519" })),
  inspectCertificate: jest.fn(async () => JSON.stringify({ status: "valid" })),
  connect: jest.fn(async () => JSON.stringify({ id: "test-connection" })),
  respondKeyboardInteractive: jest.fn(async () => undefined),
  respondHostKeyTrust: jest.fn(async () => undefined),
  cancelConnect: jest.fn(async () => undefined),
  disconnect: jest.fn(async () => undefined),
  startShell: jest.fn(async () => ({ shellId: "test-shell", info: "{}" })),
  generateEphemeralSshKey: jest.fn(async () =>
    JSON.stringify({ privateKeyPem: "TEST PRIVATE KEY", publicKey: "ssh-ed25519 AAAATEST" }),
  ),
  // SSM 셸도 SSH 셸과 같은 shellId 체계로 돌아온다 — 그래서 sendData/resize/followOutput 이
  // 그대로 쓰인다. 목도 같은 모양이어야 그 사실이 테스트로 검증된다.
  startAwsSsmShell: jest.fn(async () => ({ shellId: "test-ssm-shell", info: "{}" })),
  startSsmPortForward: jest.fn(async () => ({ forwardId: "test-forward", bindPort: 54321 })),
  stopSsmPortForward: jest.fn(async () => undefined),
  sendData: jest.fn(async () => undefined),
  resize: jest.fn(async () => undefined),
  closeShell: jest.fn(async () => undefined),
  readBuffer: jest.fn(async () => ({ dataBase64: "", nextSeq: 0, hasDropped: false })),
  getShellStats: jest.fn(async () => "{}"),
  getCurrentSeq: jest.fn(async () => 0),
  followOutput: jest.fn(async () => 1),
  ackOutput: jest.fn(async () => undefined),
  unfollowOutput: jest.fn(async () => undefined),
  startSftp: jest.fn(async () => "test-sftp"),
  sftpList: jest.fn(async () => JSON.stringify({ path: ".", entries: [] })),
  sftpTransfer: jest.fn(async () =>
    JSON.stringify({ status: "completed", bytesCompleted: 0 }),
  ),
  sftpCancelTransfer: jest.fn(async () => undefined),
  sftpMkdir: jest.fn(async () => undefined),
  sftpRename: jest.fn(async () => undefined),
  sftpChmod: jest.fn(async () => undefined),
  sftpRemove: jest.fn(async () => undefined),
  sftpStat: jest.fn(async () => "{}"),
  closeSftp: jest.fn(async () => undefined),
  configureTailnets: jest.fn(async () => undefined),
  startTailnet: jest.fn(async () => undefined),
  cancelTailnet: jest.fn(async () => undefined),
  disconnectTailnet: jest.fn(async () => undefined),
  snapshotTailnets: jest.fn(async () => undefined),
  forgetTailnet: jest.fn(async () => undefined),
  closeTailnets: jest.fn(async () => undefined),
  // Deterministic per (passphrase, salt) rather than a constant: the vault tests
  // distinguish a correct passphrase from a wrong one by whether the derived key
  // unwraps the DEK, so a fixed key would make both look identical.
  deriveArgon2idKey: jest.fn(async (passphraseBase64, saltBase64) => {
    const seed = Buffer.from(`${passphraseBase64}|${saltBase64}`, "utf8");
    const key = Buffer.alloc(32);
    for (let i = 0; i < key.length; i += 1) {
      let acc = i + 1;
      for (let j = 0; j < seed.length; j += 1) {
        acc = (acc * 31 + seed[j]) & 0xffffffff;
      }
      key[i] = acc & 0xff;
    }
    return key.toString("base64");
  }),
  addListener: jest.fn(),
  removeListeners: jest.fn(),
};

// UI 문구를 단정하는 테스트는 한국어 원문을 기대한다(한국어가 소스 언어). 초기화하지 않으면
// t() 가 번역 키를 그대로 돌려줘 문구 단정이 전부 깨진다.
require("./src/i18n").initMobileI18n("ko");

// 네이티브 클립보드는 JS 테스트에 네이티브 바이너리가 없어 TurboModule 조회가 실패한다.
jest.mock('@react-native-clipboard/clipboard', () => ({
  __esModule: true,
  default: { setString: jest.fn(), getString: jest.fn(async () => '') },
}));

// Remote Desktop native session module mock
NativeModules.RemoteDesktopSessionModule = NativeModules.RemoteDesktopSessionModule ?? {
  isAvailable: jest.fn(async () => true),
  connect: jest.fn(async () => undefined),
  disconnect: jest.fn(async () => undefined),
  setActive: jest.fn(async () => undefined),
  pointerMove: jest.fn(async () => undefined),
  pointerButton: jest.fn(async () => undefined),
  scroll: jest.fn(async () => undefined),
  keyEvent: jest.fn(async () => undefined),
  unicodeEvent: jest.fn(async () => undefined),
  trustCertificate: jest.fn(async () => undefined),
  sendClipboard: jest.fn(async () => undefined),
  refresh: jest.fn(async () => undefined),
  resize: jest.fn(async () => undefined),
  addListener: jest.fn(),
  removeListeners: jest.fn(),
};

// Mock the @dolssh/react-native-remote-desktop package exports for mobile tests
jest.mock('@dolssh/react-native-remote-desktop', () => {
  const React = require('react');
  return {
    __esModule: true,
    RemoteDesktopView: React.forwardRef((props, ref) =>
      React.createElement('RemoteDesktopSurface', { ...props, ref }),
    ),
    isNativeSessionAvailable: jest.fn(async () => true),
    nativeConnect: jest.fn(async () => undefined),
    nativeDisconnect: jest.fn(async () => undefined),
    nativeSetActive: jest.fn(async () => undefined),
    nativePointerMove: jest.fn(async () => undefined),
    nativePointerButton: jest.fn(async () => undefined),
    nativeScroll: jest.fn(async () => undefined),
    nativeKeyEvent: jest.fn(async () => undefined),
    nativeUnicodeEvent: jest.fn(async () => undefined),
    nativeTrustCertificate: jest.fn(async () => undefined),
    nativeSendClipboard: jest.fn(async () => undefined),
    nativeRefresh: jest.fn(async () => undefined),
    nativeResize: jest.fn(async () => undefined),
    subscribeToSessionEvents: jest.fn(() => jest.fn()),
    _resetEmitterForTests: jest.fn(),
  };
});
