import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RdpCertificateInfo } from "@shared";
import { withVaults } from "../vault-catalog.test-support";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const listeners = new Map<string, (...args: unknown[]) => unknown>();

const displays = [
  { id: 1, label: "Built-in", bounds: { x: 0, y: 0, width: 3008, height: 1692 } },
  { id: 2, label: "LG", bounds: { x: 3008, y: 0, width: 1920, height: 1080 } },
];

// 펼치기 요청을 보낸 창. 기본은 없음(펼치기가 그냥 빠져나온다) — 그 경로를 쓰는 테스트만 채운다.
const { sender, monitorWindowsInstances } = vi.hoisted(() => ({
  sender: { window: null as unknown },
  monitorWindowsInstances: [] as Array<{
    onCollapseRequested: ((sessionId: string) => void) | null;
    close: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("../rdp-monitor-windows", () => {
  class MockRdpMonitorWindows {
    onGeometryChanged: ((sessionId: string) => void) | null = null;
    onCollapseRequested: ((sessionId: string) => void) | null = null;
    // 메인 창이 0번 모니터를 맡았다고 본다.
    open = vi.fn(async () => 0);
    close = vi.fn(async () => {});
    closeAll = vi.fn(async () => {});
    entries = vi.fn(() => []);
    isOpen = vi.fn(() => false);

    constructor() {
      monitorWindowsInstances.push(this as never);
    }
  }
  return { RdpMonitorWindows: MockRdpMonitorWindows };
});

// 클립보드·대화상자. 테스트마다 값을 바꿔 끼운다. Electron 44 부터 클립보드 읽기·쓰기는 Promise 다.
const { clipboardMock, dialogMock } = vi.hoisted(() => ({
  clipboardMock: {
    readText: vi.fn(async (): Promise<string> => ""),
    writeText: vi.fn(async (_text: string) => {}),
  },
  dialogMock: { showOpenDialog: vi.fn() },
}));

// 마이크 권한 API. 테스트마다 상태를 바꿔 끼운다.
const mediaAccess = {
  status: vi.fn((_type: string): string => "not-determined"),
  ask: vi.fn(async (_type: string) => true),
};

vi.mock("electron", () => ({
  app: { on: vi.fn() },
  BrowserWindow: { fromWebContents: () => sender.window },
  screen: {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getDisplayMatching: () => displays[0],
    on: vi.fn(),
  },
  dialog: dialogMock,
  clipboard: clipboardMock,
  systemPreferences: {
    getMediaAccessStatus: (type: string) => mediaAccess.status(type),
    askForMediaAccess: (type: string) => mediaAccess.ask(type),
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
    on: (channel: string, listener: (...args: unknown[]) => unknown) => {
      listeners.set(channel, listener);
    },
  },
}));

const { registerRdpIpcHandlers, createCertificatePromptBridge } = await import("./rdp");
const { RdpConnectError } = await import("../rdp-manager");
const { DesktopControl } = await import("../external-mcp/desktop/control");

/** 에이전트와 나눠 쓰는 규칙(진짜). 관리자의 알림은 이 시험에 없다. */
const createControl = () => {
  const silent = { subscribe: () => () => undefined, encode: () => [], send: vi.fn() };
  return new DesktopControl({ rdp: silent, vnc: silent } as never);
};

const CERT: RdpCertificateInfo = {
  fingerprint: "AA:BB:CC",
  subject: "CN=win-box",
  issuer: "CN=win-box",
  notAfter: "2027-01-01T00:00:00Z",
};

function createHarness(
  fingerprint: string | null,
  /** 이 기기에서 골라 둔 모니터. 호스트 레코드가 아니라 기기 로컬 설정에 있다. */
  monitors: Array<{ id: number; label: string; width: number; height: number }> | null = null,
  hostOverrides: Record<string, unknown> = {},
  /** 이 기기에서 공유해 둔 폴더. 모니터와 같이 기기 로컬 설정에 있다(null 이면 항목 없음). */
  localDrives: Array<{ path: string; readOnly: boolean | null }> | null = null,
) {
  const host = {
    id: "rdp-1",
    kind: "rdp" as const,
    label: "Win Box",
    hostname: "10.0.0.1",
    port: 3389,
    username: "user",
    domain: null,
    secretRef: "secret:1",
    certificateFingerprint: fingerprint,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...hostOverrides,
  };

  const ctx = {
    coreManager: {
      openTailnetForward: vi.fn(async () => "127.0.0.1:52341"),
      closeTailnetForward: vi.fn(),
      startSsmTunnel: vi.fn(async () => ({
        bindAddress: "127.0.0.1",
        bindPort: 61022,
      })),
      stopSsmTunnel: vi.fn(async () => {}),
    },
    settings: {
      get: vi.fn(() => ({
        rdpMonitorsByHostId: monitors ? { "rdp-1": monitors } : {},
        rdpDrivesByHostId: localDrives ? { "rdp-1": localDrives } : {},
      })),
    },
    hosts: {
      getById: vi.fn(() => host),
      updateRdpCertificateFingerprint: vi.fn((_id: string, next: string | null) => {
        host.certificateFingerprint = next;
        return host;
      }),
      fillRdpAwsSsmProfileId: vi.fn((_id: string, profileId: string) => {
        // 레코드 리터럴에 awsSsm 이 없어(테스트마다 override 로 얹는다) 인덱스로 읽는다.
        const target = host as unknown as Record<string, unknown>;
        const awsSsm = target.awsSsm as Record<string, unknown> | undefined;
        if (awsSsm) {
          target.awsSsm = { ...awsSsm, profileId };
        }
        return host;
      }),
    },
    awsService: {
      // 프로파일 이름은 설정에서 바뀔 수 있다. 접속 경로는 레코드의 id 로 **현재** 이름을 되찾아야
      // 하므로, 여기서는 이름이 바뀐 상황을 흉내 낸다.
      resolveManagedProfileName: vi.fn((profileId: string | null | undefined) =>
        profileId === "profile-1" ? "renamed-admin" : null,
      ),
      resolveManagedProfileId: vi.fn((profileName: string | null | undefined) =>
        profileName === "gw-prod" ? "profile-1" : null,
      ),
    },
    loadSecrets: vi.fn(async (_secretRef?: string | null) => ({ password: "secret" })),
    loadHostSecrets(host: { secretRef?: string | null }) {
      return this.loadSecrets(host.secretRef);
    },
    activityLogs: { append: vi.fn() },
    queueSync: vi.fn(),
    pullFirst: vi.fn(async () => undefined),
    persistHostSpecificSecret: vi.fn(async () => null as string | null),
  };

  let verifier:
    | ((sessionId: string, certificate: RdpCertificateInfo) => Promise<boolean>)
    | null = null;

  const rdpManager = {
    setCertificateVerifier: vi.fn((fn: typeof verifier) => {
      verifier = fn;
    }),
    connect: vi.fn(async () => ({
      monitors: [],
    })),
    setSessionOwner: vi.fn(),
    disconnect: vi.fn(),
    sendInput: vi.fn(),
    requestResize: vi.fn(),
    sendClipboardText: vi.fn(),
    onRemoteClipboardText: null as ((text: string, sessionId?: string) => void) | null,
  };

  const askCertificate = vi.fn(async () => true);
  const cancelCertificate = vi.fn();
  const control = createControl();

  registerRdpIpcHandlers(withVaults(ctx) as never, rdpManager as never, { askCertificate, cancelCertificate, control });

  return {
    ctx,
    rdpManager,
    control,
    askCertificate,
    cancelCertificate,
    handlers,
    host,
    // 인증서 판정은 connect 가 진행되는 도중에 불린다. 그 순서를 그대로 재현한다.
    async connectAndVerify() {
      const connect = handlers.get("rdp:connect")!;
      const pending = connect({ sender: { id: 1 } }, "sess-1", "rdp-1");
      // 시크릿 로딩이 한 틱 소비한다. 실제로는 TCP/TLS 뒤라 훨씬 늦게 오지만, 여기서는
      // 등록이 await 앞에 있는지를 이 한 틱으로 검증한다.
      await Promise.resolve();
      const accepted = await verifier!("sess-1", CERT);
      await pending;
      return accepted;
    },
  };
}

// 3단계(RDP) 찾은 것 ③ — 붙기 전에 세션이 끝나면(탭을 닫음·팀에서 빠짐) 떠 있던 인증서 물음을 거절로 닫는다. 두면 엔진이 판정을 3분까지
// 기다리며 남고, 화면에는 답할 곳 없는 물음이 남았다(실제 앱, 2026-11-02).
describe("a certificate prompt whose session ends", () => {
  it("is closed when the session closes", () => {
    const harness = createHarness("AA:BB:CC");
    (harness.rdpManager as unknown as { onSessionEvent: (event: unknown) => void }).onSessionEvent({
      type: "closed",
      sessionId: "sess-1",
      graceful: true,
      notice: "팀에서 빠져 이 연결을 닫았습니다.",
    });
    expect(harness.cancelCertificate).toHaveBeenCalledWith("sess-1");
  });

  // 탭을 닫으면 엔진의 닫힘은 판정을 기다리느라 늦게 온다 — 끊을 때 바로 닫는다. 끊기를 먼저 보내야 엔진이 조용히 접는다.
  it("is closed when its tab is closed, after the disconnect", async () => {
    const harness = createHarness("AA:BB:CC");
    await harness.handlers.get("rdp:disconnect")!({}, "sess-1");
    expect(harness.cancelCertificate).toHaveBeenCalledWith("sess-1");
    expect(harness.rdpManager.disconnect.mock.invocationCallOrder[0]).toBeLessThan(
      harness.cancelCertificate.mock.invocationCallOrder[0]!,
    );
  });

  it("answers no for that session only, and a late answer changes nothing", async () => {
    const broadcast = vi.fn();
    const bridge = createCertificatePromptBridge(broadcast);
    const prompt = (sessionId: string) =>
      ({ sessionId, hostId: "rdp-1", hostLabel: "Win Box", status: "unknown", certificate: CERT }) as never;
    const ended = bridge.ask(prompt("sess-1"));
    const other = bridge.ask(prompt("sess-2"));
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: "certificatePrompt", sessionId: "sess-1" }));

    bridge.cancel("sess-1");
    await expect(ended).resolves.toBe(false);

    // 닫힌 세션에 늦게 온 답은 버리고, 다른 세션의 물음은 그대로 답을 받는다.
    await handlers.get("rdp:trust-certificate")!({}, "sess-1", true);
    await handlers.get("rdp:trust-certificate")!({}, "sess-2", true);
    await expect(other).resolves.toBe(true);
  });
});

describe("registerRdpIpcHandlers certificate trust", () => {
  // 팀 호스트의 핀은 그 팀 레코드에 둔다(읽기 전용이면 내 칸에) — 카탈로그가 그 호스트의 볼트로 보낸다.
  it("pins the certificate through the vault that holds the host", async () => {
    const harness = createHarness(null);
    const vaults = (harness.ctx as unknown as {
      vaults: { setHostRdpCertificateFingerprint: (...args: unknown[]) => unknown };
    }).vaults;
    const pin = vi.spyOn(vaults, "setHostRdpCertificateFingerprint");

    await harness.connectAndVerify();

    expect(pin).toHaveBeenCalledWith("rdp-1", "AA:BB:CC");
  });

  it("queues a sync after pinning so the next pull cannot wipe it", async () => {
    const harness = createHarness(null);

    await expect(harness.connectAndVerify()).resolves.toBe(true);

    expect(harness.ctx.hosts.updateRdpCertificateFingerprint).toHaveBeenCalledWith(
      "rdp-1",
      "AA:BB:CC",
    );
    // sync pull 은 호스트 목록을 서버 사본으로 통째로 교체한다. 밀어 올리지 않으면 핀이
    // 로컬에만 남아 다음 실행에서 조용히 사라진다.
    expect(harness.ctx.queueSync).toHaveBeenCalled();
  });

  it("accepts a matching pin without prompting or re-syncing", async () => {
    const harness = createHarness("AA:BB:CC");

    await expect(harness.connectAndVerify()).resolves.toBe(true);

    expect(harness.askCertificate).not.toHaveBeenCalled();
    expect(harness.ctx.queueSync).not.toHaveBeenCalled();
  });

  it("does not pin anything when the user refuses", async () => {
    const harness = createHarness(null);
    harness.askCertificate.mockResolvedValueOnce(false);

    await expect(harness.connectAndVerify()).resolves.toBe(false);

    expect(harness.ctx.hosts.updateRdpCertificateFingerprint).not.toHaveBeenCalled();
    expect(harness.ctx.queueSync).not.toHaveBeenCalled();
  });
});

// 신뢰를 되돌리는 경로. 이게 없으면 잘못 신뢰한 인증서를 호스트를 지우고 다시 만드는 것 말고는
// 걷어낼 방법이 없었다(설정 › Security 목록이 SSH 키만 다뤘다).
describe("registerRdpIpcHandlers certificate trust revocation", () => {
  it("핀을 지우고 동기화를 큐에 넣는다", async () => {
    const harness = createHarness("AA:BB:CC");
    const revoke = harness.handlers.get("rdp:revoke-certificate-trust")!;

    const next = await revoke({}, "rdp-1");

    expect(harness.ctx.hosts.updateRdpCertificateFingerprint).toHaveBeenCalledWith(
      "rdp-1",
      null,
    );
    expect((next as { certificateFingerprint: string | null }).certificateFingerprint).toBeNull();
    // 핀을 적을 때와 같은 이유다 — 밀어 올리지 않으면 다음 pull 이 서버 사본에서 되살린다.
    expect(harness.ctx.queueSync).toHaveBeenCalled();
    // 무엇을 신뢰 해제했는지 남는다(지문 포함). 보안 관련 조작이라 감사 로그가 있어야 한다.
    expect(harness.ctx.activityLogs.append).toHaveBeenCalledWith(
      "warn",
      "audit",
      expect.anything(),
      expect.objectContaining({ hostId: "rdp-1", fingerprint: "AA:BB:CC" }),
    );
  });

  it("신뢰한 적이 없으면 아무것도 건드리지 않는다", async () => {
    const harness = createHarness(null);
    const revoke = harness.handlers.get("rdp:revoke-certificate-trust")!;

    await revoke({}, "rdp-1");

    expect(harness.ctx.hosts.updateRdpCertificateFingerprint).not.toHaveBeenCalled();
    // 빈 해제로 감사 로그를 늘리지 않는다.
    expect(harness.ctx.activityLogs.append).not.toHaveBeenCalled();
    expect(harness.ctx.queueSync).not.toHaveBeenCalled();
  });
});

describe("registerRdpIpcHandlers monitor layout", () => {
  it("uses the app resolution when a single monitor is chosen on this device", async () => {
    // 하나만 고른 건 "펼치지 않는다"는 뜻이다. 그 화면의 물리 해상도로 붙으면 창은 훨씬 작은데
    // 프레임만 큰 화면 기준으로 와서 낭비가 크다.
    const harness = createHarness("AA:BB:CC", [
      { id: 1, label: "Built-in", width: 3008, height: 1692 },
    ]);

    await harness.connectAndVerify();

    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        monitors: [{ width: 1920, height: 1080, primary: true }],
      }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  it("borrows the real layout once more than one monitor is chosen", async () => {
    const harness = createHarness("AA:BB:CC", [
      { id: 1, label: "Built-in", width: 3008, height: 1692 },
      { id: 2, label: "LG", width: 1920, height: 1080 },
    ]);

    await harness.connectAndVerify();

    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        monitors: expect.arrayContaining([
          expect.objectContaining({ width: 3008, height: 1692 }),
          expect.objectContaining({ width: 1920, height: 1080 }),
        ]),
      }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  it("uses every display when the host asks for all monitors", async () => {
    // 이 기기에서 따로 고른 것이 없으면 호스트의 "전체 모니터 사용"이 결정한다. 화면이 하나뿐인
    // 테스트 환경에서는 그 하나로 붙는 것이 맞다.
    const harness = createHarness("AA:BB:CC", null, { useAllMonitors: true });

    await harness.connectAndVerify();

    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ monitors: expect.any(Array) }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  it("passes the audio, clipboard and color options to the core", async () => {
    // 없거나 null 이 "켜짐"이다. 옛 호스트가 조용해지거나 클립보드를 잃으면 안 된다.
    const on = createHarness("AA:BB:CC");
    await on.connectAndVerify();
    expect(on.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ audio: true, clipboard: true, colorDepth: undefined }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );

    const off = createHarness("AA:BB:CC", null, {
      audioEnabled: false,
      clipboardEnabled: false,
      colorDepth: 16,
    });
    await off.connectAndVerify();
    expect(off.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ audio: false, clipboard: false, colorDepth: 16 }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  // 마이크는 소리와 기본값이 반대다 — **켠 호스트에서만** 채널을 붙여야 한다. 기본이 켜짐이면
  // 이 필드를 모르는 옛 레코드가 조용히 마이크를 연다.
  it("마이크는 켠 호스트에서만 코어에 요청한다", async () => {
    const off = createHarness("AA:BB:CC");
    await off.connectAndVerify();
    expect(off.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ microphone: false }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );

    const on = createHarness("AA:BB:CC", null, { microphoneEnabled: true });
    await on.connectAndVerify();
    expect(on.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ microphone: true }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  // 캡처 시작 시점에 물으면 대화상자가 원격 통화 위로 끼어들어 첫 몇 초를 놓친다. 그래서 접속
  // 시점에 미리 묻는다. **결과를 기다리지 않는다** — 기다리면 접속이 멈춘 것처럼 보인다.
  it("마이크를 켠 호스트면 접속할 때 권한을 미리 묻는다", async () => {
    const platform = process.platform;
    // 이 API 는 macOS 전용이다. 리눅스 CI 에서도 같은 것을 검사하려면 플랫폼을 고정해야 한다.
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try {
      mediaAccess.status.mockReturnValue("not-determined");
      mediaAccess.ask.mockClear();
      await createHarness("AA:BB:CC", null, { microphoneEnabled: true }).connectAndVerify();
      expect(mediaAccess.ask).toHaveBeenCalledWith("microphone");

      // 이미 허용돼 있으면 다시 묻지 않는다(macOS 도 대화상자를 안 띄우지만, 부를 이유가 없다).
      mediaAccess.status.mockReturnValue("granted");
      mediaAccess.ask.mockClear();
      await createHarness("AA:BB:CC", null, { microphoneEnabled: true }).connectAndVerify();
      expect(mediaAccess.ask).not.toHaveBeenCalled();

      // 마이크를 안 쓰는 호스트에는 묻지 않는다 — 쓰지도 않을 권한을 묻는 앱이 된다.
      mediaAccess.status.mockReturnValue("not-determined");
      await createHarness("AA:BB:CC").connectAndVerify();
      expect(mediaAccess.ask).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
    }
  });

  // macOS 전용 API 다. 다른 플랫폼에서 부르면 없는 함수를 부르게 된다.
  it("macOS 가 아니면 권한 API 를 부르지 않는다", async () => {
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      mediaAccess.status.mockClear();
      mediaAccess.ask.mockClear();
      await createHarness("AA:BB:CC", null, { microphoneEnabled: true }).connectAndVerify();
      expect(mediaAccess.status).not.toHaveBeenCalled();
      expect(mediaAccess.ask).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
    }
  });

  // 카메라도 마이크와 같은 규칙이다 — **켠 호스트에서만** 채널을 붙인다. 기본이 켜짐이면 이 필드를
  // 모르는 옛 레코드가 조용히 카메라를 연다.
  it("카메라는 켠 호스트에서만 코어에 요청한다", async () => {
    const off = createHarness("AA:BB:CC");
    await off.connectAndVerify();
    expect(off.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ camera: false }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );

    const on = createHarness("AA:BB:CC", null, { cameraEnabled: true });
    await on.connectAndVerify();
    expect(on.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ camera: true }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  it("카메라를 켠 호스트면 접속할 때 권한을 미리 묻는다", async () => {
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    try {
      mediaAccess.status.mockReturnValue("not-determined");
      mediaAccess.ask.mockClear();
      await createHarness("AA:BB:CC", null, { cameraEnabled: true }).connectAndVerify();
      expect(mediaAccess.ask).toHaveBeenCalledWith("camera");

      // 마이크와 카메라를 다 켰으면 둘 다 묻는다.
      mediaAccess.ask.mockClear();
      await createHarness("AA:BB:CC", null, {
        cameraEnabled: true,
        microphoneEnabled: true,
      }).connectAndVerify();
      expect(mediaAccess.ask.mock.calls.map(([kind]) => kind).sort()).toEqual([
        "camera",
        "microphone",
      ]);

      // 카메라를 안 쓰는 호스트에는 카메라를 묻지 않는다.
      mediaAccess.ask.mockClear();
      await createHarness("AA:BB:CC").connectAndVerify();
      expect(mediaAccess.ask).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
    }
  });

  it("sends every shared folder with the name the form shows", async () => {
    // 이름을 코어가 다시 만들면 편집 화면에 보여준 이름과 원격에 뜨는 이름이 갈린다.
    const harness = createHarness("AA:BB:CC", null, {
      drives: [
        { path: "/Users/me/docs", readOnly: null },
        { path: "/Volumes/backup/docs", readOnly: true },
      ],
    });

    await harness.connectAndVerify();

    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        drives: [
          { label: "docs", path: "/Users/me/docs", readOnly: false },
          // 이름이 겹치면 원격에서 하나가 안 보인다.
          { label: "docs 2", path: "/Volumes/backup/docs", readOnly: true },
        ],
      }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  it("uses this device's shared folders, not the ones on the synced record", async () => {
    // 드라이브는 기기 로컬 설정이다 — 경로가 이 기기의 것이라, 레코드에 두면 다른 기기까지
    // 따라가서 열 수 없는 경로가 된다(모바일에서 RDP 가 아예 안 붙던 원인).
    const harness = createHarness(
      "AA:BB:CC",
      null,
      { drives: [{ path: "C:\\Users\\other\\Downloads", readOnly: null }] },
      [{ path: "/Users/me/here", readOnly: true }],
    );

    await harness.connectAndVerify();

    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        drives: [{ label: "here", path: "/Users/me/here", readOnly: true }],
      }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  it("shares nothing when this device cleared the list, even if the record still has one", async () => {
    // 빈 목록도 이 기기의 결정이다. 레코드로 폴백하면 여기서 끈 것이 다시 살아난다.
    const harness = createHarness(
      "AA:BB:CC",
      null,
      { drives: [{ path: "/Users/me/docs", readOnly: null }] },
      [],
    );

    await harness.connectAndVerify();

    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ drives: [] }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  it("sends no drives when none are shared", async () => {
    const harness = createHarness("AA:BB:CC");
    await harness.connectAndVerify();
    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ drives: [] }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  it("takes the account from the credential", async () => {
    // 계정은 자격증명에 딸린다. 호스트 레코드에서 읽으면 자격증명을 바꿔도 안 따라온다.
    const harness = createHarness("AA:BB:CC", null, { username: undefined, domain: null });
    harness.ctx.loadSecrets = vi.fn(async () => ({
      username: "Administrator",
      domain: "CORP",
      password: "secret",
    }));

    await harness.connectAndVerify();

    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        username: "Administrator",
        domain: "CORP",
        password: "secret",
      }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  it("sends an empty account when the credential has none", async () => {
    // 계정은 자격증명에만 있다. 호스트 레코드에는 계정 필드가 없으므로 폴백도 없다 —
    // 계정 없는 자격증명이면 서버가 인증을 거절하고, 그게 맞는 결과다.
    const harness = createHarness("AA:BB:CC");
    harness.ctx.loadSecrets = vi.fn(async () => ({ password: "secret" }));

    await harness.connectAndVerify();

    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ username: "", domain: null }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  // 다듬기 3단계(RDP) — 요청 창에 넣은 값으로 붙고, 비밀번호가 없거나 거절되면 실패 대신 '자격 증명 필요'를 돌려준다.
  describe("the request dialog", () => {
    const typed = { rdpSecrets: { username: "alice", password: "typed", domain: "CORP" } };
    function harnessWithStored() {
      const harness = createHarness("AA:BB:CC");
      harness.ctx.loadSecrets = vi.fn(async () => ({ username: "Administrator", domain: "OLD", password: "stored" }));
      const connect = (attempt?: unknown) =>
        harness.handlers.get("rdp:connect")!({ sender: { id: 1 } }, "sess-1", "rdp-1", undefined, attempt);
      return { ...harness, connect };
    }

    it("connects with the typed account, password and domain before the stored ones", async () => {
      const harness = harnessWithStored();

      await harness.connect(typed);

      expect(harness.rdpManager.connect).toHaveBeenCalledWith(
        "sess-1",
        expect.objectContaining({ username: "alice", password: "typed", domain: "CORP" }),
        expect.objectContaining({ connectionDetails: "10.0.0.1 · 3389 · alice" }),
      );
    });

    it("connects without a domain when the typed one was emptied", async () => {
      const harness = harnessWithStored();

      await harness.connect({ rdpSecrets: { username: "alice", password: "typed", domain: "" } });

      expect(harness.rdpManager.connect).toHaveBeenCalledWith(
        "sess-1",
        expect.objectContaining({ username: "alice", domain: null }),
        expect.anything(),
      );
    });

    it("saves what was typed in the host's own place once connected", async () => {
      const harness = harnessWithStored();

      const result = await harness.connect(typed);

      expect(harness.ctx.persistHostSpecificSecret).toHaveBeenCalledWith("rdp-1", "Win Box", {
        kind: "rdp",
        username: "alice",
        domain: "CORP",
        password: "typed",
      });
      expect(result).toMatchObject({ username: "CORP\\alice" });
    });

    it("saves nothing when nothing was typed", async () => {
      const harness = harnessWithStored();

      await harness.connect();

      expect(harness.ctx.persistHostSpecificSecret).not.toHaveBeenCalled();
    });

    it("keeps the connection when saving fails", async () => {
      const harness = harnessWithStored();
      harness.ctx.persistHostSpecificSecret = vi.fn(async () => {
        throw new Error("keychain locked");
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      await expect(harness.connect(typed)).resolves.toMatchObject({ username: "CORP\\alice" });
      warn.mockRestore();
    });

    it("asks for the credentials when the core stopped for a missing password", async () => {
      const harness = harnessWithStored();
      harness.rdpManager.connect = vi.fn(async () => {
        throw new RdpConnectError("no password", "password-required", false);
      });

      await expect(harness.connect()).resolves.toEqual({
        credentialsNeeded: {
          hostId: "rdp-1",
          reason: "missing",
          message: "no password",
          failure: "password-required",
          username: "Administrator",
          domain: "OLD",
        },
      });
      expect(harness.ctx.persistHostSpecificSecret).not.toHaveBeenCalled();
    });

    it("asks again with the account it used when the server rejected the typed values", async () => {
      const harness = harnessWithStored();
      harness.rdpManager.connect = vi.fn(async () => {
        throw new RdpConnectError("rejected", "auth-rejected", false);
      });

      await expect(harness.connect(typed)).resolves.toMatchObject({
        credentialsNeeded: { reason: "rejected", failure: "auth-rejected", username: "alice", domain: "CORP" },
      });
      expect(harness.ctx.persistHostSpecificSecret).not.toHaveBeenCalled();
    });

    // 다시 넣어도 풀리지 않는 것은 코어가 화면에 이미 알렸다(실패 카드) — 오류로 다시 그리지 않게 '알렸음'으로 끝낸다.
    it("leaves what typing cannot fix to the failure the core showed", async () => {
      const harness = harnessWithStored();
      harness.rdpManager.connect = vi.fn(async () => {
        throw new RdpConnectError("locked out", "account-locked", true);
      });

      await expect(harness.connect(typed)).resolves.toEqual({ failureReported: true });
      expect(harness.ctx.persistHostSpecificSecret).not.toHaveBeenCalled();
    });

    // 3단계(RDP) 결함 ① — 닫힌 포트처럼 코어가 이미 알린 실패를 오류로 던지면 화면이 Retry 를 숨긴다.
    it("answers that the core already showed a failure it reported", async () => {
      const harness = harnessWithStored();
      harness.rdpManager.connect = vi.fn(async () => {
        throw new RdpConnectError("connection refused", "refused", true);
      });

      await expect(harness.connect()).resolves.toEqual({ failureReported: true });
    });

    it("still fails what the core did not show", async () => {
      const harness = harnessWithStored();
      harness.rdpManager.connect = vi.fn(async () => {
        throw new RdpConnectError("no session", null, false);
      });
      await expect(harness.connect()).rejects.toThrow("no session");

      harness.rdpManager.connect = vi.fn(async () => {
        throw new Error("RDP core exited (code 1)");
      });
      await expect(harness.connect()).rejects.toThrow("RDP core exited");
    });

    it("closes the tailnet forward it opened before asking", async () => {
      const harness = createHarness("AA:BB:CC", null, { tailnetId: "net-a" });
      harness.rdpManager.connect = vi.fn(async () => {
        throw new RdpConnectError("no password", "password-required", false);
      });

      await harness.handlers.get("rdp:connect")!({ sender: { id: 1 } }, "sess-1", "rdp-1");

      expect(harness.ctx.coreManager.closeTailnetForward).toHaveBeenCalledWith("sess-1");
    });
  });

  it("routes a tailnet host through a local forward", async () => {
    // rdp-core 는 Rust 라서 tailnet 을 직접 쓸 수 없다. ssh-core 가 연 로컬 주소로 붙는다.
    const harness = createHarness("AA:BB:CC", null, { tailnetId: "net-a" });

    await harness.connectAndVerify();

    expect(harness.ctx.coreManager.openTailnetForward).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "sess-1",
        tailnetId: "net-a",
        host: "10.0.0.1",
        port: 3389,
      }),
    );
    // 붙는 주소는 로컬 포워드지만 **호스트 이름은 그대로** 가야 한다 — TLS 서버 이름과 인증서
    // 지문 핀의 키가 그것이라, 여기서 로컬 주소로 바꾸면 서로 다른 tailnet 호스트가 모두 같은
    // 서버로 보인다.
    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        dialAddress: "127.0.0.1:52341",
        host: "10.0.0.1",
      }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  it("routes an EC2 Windows host through an SSM tunnel", async () => {
    // 보안그룹에 3389 를 열지 않아도 붙는 경로다 — SSM 에이전트가 인스턴스 안에서 localhost:3389
    // 로 연결한다.
    const harness = createHarness("AA:BB:CC", null, {
      awsSsm: {
        profileId: "profile-1",
        // 레코드에 적힌 이름은 낡을 수 있다(설정에서 바꾼 뒤). 터널은 id 로 되찾은 현재 이름을
        // 써야 한다 — 이 값을 그대로 쓰면 이름을 바꾼 뒤 이 경로만 조용히 끊긴다.
        profileName: "gw-prod",
        region: "ap-northeast-2",
        instanceId: "i-00c8d7296782e6ad5",
      },
    });

    await harness.connectAndVerify();

    expect(harness.ctx.awsService.resolveManagedProfileName).toHaveBeenCalledWith(
      "profile-1",
    );
    expect(harness.ctx.coreManager.startSsmTunnel).toHaveBeenCalledWith(
      expect.objectContaining({
        ruleId: "rdp:sess-1",
        profileName: "renamed-admin",
        region: "ap-northeast-2",
        targetId: "i-00c8d7296782e6ad5",
        targetPort: 3389,
        bindAddress: "127.0.0.1",
        // OS 가 빈 포트를 고른다. 고정 포트면 같은 인스턴스에 두 번 붙을 때 충돌한다.
        bindPort: 0,
      }),
    );
    // 붙는 주소는 로컬 터널이지만 **호스트 이름은 그대로** 다 — TLS 서버 이름과 인증서 지문 핀의
    // 키가 그것이다.
    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        dialAddress: "127.0.0.1:61022",
        host: "10.0.0.1",
      }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
    // 포트 포워딩 규칙으로 등록하면 사용자 화면에 유령 행이 생긴다. 세션 단위 터널을 써야 한다.
    expect(harness.ctx.coreManager.startSsmTunnel).toHaveBeenCalledTimes(1);
  });

  // 이름만 갖고 있던 옛 레코드는 접속할 때 id 를 채워 넣는다. 그래야 이름 폴백이 그 레코드들과
  // 함께 사라진다 — 폴백을 영구히 두면 이름을 바꾸는 순간 끊기는 경로가 계속 남는다.
  it("id 가 없던 레코드는 접속할 때 id 를 채워 넣는다", async () => {
    const harness = createHarness("AA:BB:CC", null, {
      awsSsm: {
        profileName: "gw-prod",
        region: "ap-northeast-2",
        instanceId: "i-legacy",
      },
    });

    await harness.connectAndVerify();

    expect(harness.ctx.hosts.fillRdpAwsSsmProfileId).toHaveBeenCalledWith(
      "rdp-1",
      "profile-1",
    );
    // 채워 넣은 값은 동기화돼야 한다 — 다른 기기의 같은 레코드도 이름에서 벗어난다.
    expect(harness.ctx.queueSync).toHaveBeenCalled();
    // 그리고 그 id 로 되찾은 현재 이름으로 터널을 연다.
    expect(harness.ctx.coreManager.startSsmTunnel).toHaveBeenCalledWith(
      expect.objectContaining({ profileName: "renamed-admin" }),
    );
  });

  // 내 개인 프로필의 id 를 팀 레코드에 적으면 팀원에게는 없는 프로필을 가리킨다(팀 AWS 프로필은 작업 3).
  it("팀 호스트에는 내 개인 프로필 id 를 채워 넣지 않는다", async () => {
    const harness = createHarness("AA:BB:CC", null, {
      awsSsm: {
        profileName: "gw-prod",
        region: "ap-northeast-2",
        instanceId: "i-legacy",
      },
    });
    const vaults = (harness.ctx as unknown as { vaults: { scopeOfHost: (id: string) => unknown } }).vaults;
    vi.spyOn(vaults, "scopeOfHost").mockReturnValue({ id: "team-1" });

    await harness.connectAndVerify();

    expect(harness.ctx.hosts.fillRdpAwsSsmProfileId).not.toHaveBeenCalled();
    // 접속은 그대로 된다 — 지금 찾은 이름으로 연다.
    expect(harness.ctx.coreManager.startSsmTunnel).toHaveBeenCalledWith(
      expect.objectContaining({ profileName: "renamed-admin" }),
    );
  });

  // 관리하지 않는 프로파일이면 채울 id 가 없다. 그때는 저장된 이름으로 붙는다.
  it("관리 대상이 아닌 프로파일은 저장된 이름으로 터널을 연다", async () => {
    const harness = createHarness("AA:BB:CC", null, {
      awsSsm: {
        profileName: "external-profile",
        region: "ap-northeast-2",
        instanceId: "i-legacy",
      },
    });

    await harness.connectAndVerify();

    expect(harness.ctx.hosts.fillRdpAwsSsmProfileId).not.toHaveBeenCalled();
    expect(harness.ctx.coreManager.startSsmTunnel).toHaveBeenCalledWith(
      expect.objectContaining({ profileName: "external-profile" }),
    );
  });

  it("closes the SSM tunnel when the session ends", async () => {
    const harness = createHarness("AA:BB:CC", null, {
      awsSsm: {
        profileName: "gw-prod",
        region: "ap-northeast-2",
        instanceId: "i-00c8d7296782e6ad5",
      },
    });
    await harness.connectAndVerify();

    await handlers.get("rdp:disconnect")!({}, "sess-1");

    expect(harness.ctx.coreManager.stopSsmTunnel).toHaveBeenCalledWith(
      "rdp:sess-1",
    );
  });

  it("prefers tailnet over SSM when a host somehow has both", async () => {
    // 둘 다 있으면 하나만 골라야 한다. 두 포워드를 열면 어느 쪽으로 붙었는지 알 수 없고 하나가 샌다.
    const harness = createHarness("AA:BB:CC", null, {
      tailnetId: "net-a",
      awsSsm: {
        profileName: "gw-prod",
        region: "ap-northeast-2",
        instanceId: "i-00c8d7296782e6ad5",
      },
    });

    await harness.connectAndVerify();

    expect(harness.ctx.coreManager.openTailnetForward).toHaveBeenCalled();
    expect(harness.ctx.coreManager.startSsmTunnel).not.toHaveBeenCalled();
  });

  it("does not open a forward for a plain host", async () => {
    const harness = createHarness("AA:BB:CC");

    await harness.connectAndVerify();

    expect(harness.ctx.coreManager.openTailnetForward).not.toHaveBeenCalled();
    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ dialAddress: undefined }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });

  it("falls back to the app resolution when nothing is chosen", async () => {
    const harness = createHarness("AA:BB:CC", null);

    await harness.connectAndVerify();

    expect(harness.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        monitors: [{ width: 1920, height: 1080, primary: true }],
      }),
      expect.objectContaining({ hostId: "rdp-1" }),
    );
  });
});

// 세션이 끝나는 길은 두 갈래다 — 사용자가 탭을 닫으면 disconnect IPC 가 오지만, 원격 로그오프나
// 서버가 끊은 경우는 코어의 closed 이벤트만 온다. 뒤쪽에서 정리하지 않으면 tailnet 포워드가 남아,
// 세션은 이미 없는데 그 loopback 포트에 붙는 아무 로컬 프로세스나 tailnet 호스트로 나갈 수 있다.
describe("registerRdpIpcHandlers session teardown", () => {
  /** 코어가 올린 세션 이벤트를 그대로 흘려보낸다. 등록은 registerRdpIpcHandlers 가 한다. */
  function emit(
    harness: ReturnType<typeof createHarness>,
    event: Record<string, unknown>,
  ) {
    (
      harness.rdpManager as unknown as {
        onSessionEvent: (event: Record<string, unknown>) => void;
      }
    ).onSessionEvent(event);
  }

  it("원격이 세션을 끝내면 tailnet 포워드를 닫는다", async () => {
    const harness = createHarness("AA:BB:CC", null, { tailnetId: "net-a" });
    await harness.connectAndVerify();

    emit(harness, { type: "closed", sessionId: "sess-1", graceful: true });

    expect(harness.ctx.coreManager.closeTailnetForward).toHaveBeenCalledWith(
      "sess-1",
    );
  });

  it("error 만으로는 닫지 않는다", async () => {
    // 코어는 error 뒤에 항상 closed 를 보낸다. 여기서도 닫으면 정리가 두 곳으로 갈린다.
    const harness = createHarness("AA:BB:CC", null, { tailnetId: "net-a" });
    await harness.connectAndVerify();

    emit(harness, { type: "closed", sessionId: "다른-세션" });
    emit(harness, { type: "error", sessionId: "sess-1", message: "boom" });

    expect(harness.ctx.coreManager.closeTailnetForward).not.toHaveBeenCalled();
  });

  it("disconnect 와 겹쳐도 포워드를 한 번만 닫는다", async () => {
    // 사용자가 탭을 닫는 순간 서버도 세션을 끊으면 두 경로가 같이 온다.
    const harness = createHarness("AA:BB:CC", null, { tailnetId: "net-a" });
    await harness.connectAndVerify();

    await handlers.get("rdp:disconnect")!({}, "sess-1");
    emit(harness, { type: "closed", sessionId: "sess-1" });

    expect(harness.ctx.coreManager.closeTailnetForward).toHaveBeenCalledTimes(1);
  });

  it("포워드를 쓰지 않은 세션은 코어를 부르지 않는다", async () => {
    const harness = createHarness("AA:BB:CC");
    await harness.connectAndVerify();

    emit(harness, { type: "closed", sessionId: "sess-1" });

    expect(harness.ctx.coreManager.closeTailnetForward).not.toHaveBeenCalled();
  });
});

// 펼침은 창 여러 개가 한 덩어리다. 보조 창 하나에서 빠져나왔는데 메인 창이 전체화면으로 남으면,
// 원격은 여전히 여러 모니터인데 보이는 화면은 하나뿐이라 되돌릴 곳이 없다.
describe("registerRdpIpcHandlers monitor spread", () => {
  function createSpreadHarness() {
    const mainWindow = {
      fullScreen: true,
      destroyed: false,
      setFullScreen: vi.fn(function (this: void, value: boolean) {
        mainWindow.fullScreen = value;
      }),
      isFullScreen: () => mainWindow.fullScreen,
      isDestroyed: () => mainWindow.destroyed,
      on: vi.fn(),
      removeListener: vi.fn(),
      getBounds: () => ({ x: 0, y: 0, width: 3008, height: 1692 }),
      getContentBounds: () => ({ x: 0, y: 0, width: 3008, height: 1692 }),
    };

    const host = {
      id: "rdp-1",
      kind: "rdp" as const,
      label: "Win Box",
      hostname: "10.0.0.1",
      port: 3389,
      username: "",
      secretRef: null,
      certificateFingerprint: "AA:BB:CC",
      useAllMonitors: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const monitors = [
      { width: 3008, height: 1692, left: 0, top: 0, primary: true },
      { width: 1920, height: 1080, left: 3008, top: 0, primary: false },
    ];

    const ctx = {
      coreManager: {
        openTailnetForward: vi.fn(),
        closeTailnetForward: vi.fn(),
        startSsmTunnel: vi.fn(),
        stopSsmTunnel: vi.fn(async () => {}),
      },
      settings: {
        get: vi.fn(() => ({ rdpMonitorsByHostId: {}, rdpDrivesByHostId: {} })),
      },
      hosts: {
        getById: vi.fn(() => host),
        updateRdpCertificateFingerprint: vi.fn(),
      },
      loadSecrets: vi.fn(async (_secretRef?: string | null) => ({ password: "secret" })),
      loadHostSecrets(host: { secretRef?: string | null }) {
        return this.loadSecrets(host.secretRef);
      },
      activityLogs: { append: vi.fn() },
      queueSync: vi.fn(),
      pullFirst: vi.fn(async () => undefined),
    };

    const rdpManager = {
      setCertificateVerifier: vi.fn(),
      connect: vi.fn(async () => ({ monitors })),
      setSessionOwner: vi.fn(),
      describeSession: vi.fn(() => ({ monitors })),
      emitMonitorRegion: vi.fn(),
      declareMonitorLayout: vi.fn(),
      disconnect: vi.fn(),
      sendInput: vi.fn(),
      requestResize: vi.fn(),
    };

    monitorWindowsInstances.length = 0;
    registerRdpIpcHandlers(withVaults(ctx) as never, rdpManager as never, {
      askCertificate: vi.fn(async () => true),
      cancelCertificate: vi.fn(),
      control: createControl(),
    });
    const monitorWindows = monitorWindowsInstances.at(-1)!;

    return {
      mainWindow,
      rdpManager,
      monitorWindows,
      async spread() {
        // 접속이 원격 모니터 ↔ 물리 화면 대응을 기록한다. 그것이 없으면 펼치기가 빈손으로 끝난다.
        await handlers.get("rdp:connect")!({ sender: { id: 1 } }, "sess-1", "rdp-1");
        sender.window = mainWindow;
        return handlers.get("rdp:spread-monitors")!({}, "sess-1");
      },
    };
  }

  it("보조 창에서 빠져나오면 메인 창의 전체화면도 끝낸다", async () => {
    const harness = createSpreadHarness();
    await harness.spread();

    harness.monitorWindows.onCollapseRequested?.("sess-1");

    expect(harness.mainWindow.setFullScreen).toHaveBeenCalledWith(false);
    // 남은 보조 창도 같이 닫고, 메인 창은 다시 전체 데스크톱을 그린다.
    expect(harness.monitorWindows.close).toHaveBeenCalledWith("sess-1");
    expect(harness.rdpManager.emitMonitorRegion).toHaveBeenLastCalledWith(
      "sess-1",
      null,
    );
  });

  it("메인 창이 이미 전체화면이 아니면 건드리지 않고 정리만 한다", async () => {
    // 이 경우 leave-full-screen 이 오지 않으므로, 그 이벤트만 믿으면 정리가 아예 안 된다.
    const harness = createSpreadHarness();
    await harness.spread();
    harness.mainWindow.fullScreen = false;
    harness.mainWindow.setFullScreen.mockClear();

    harness.monitorWindows.onCollapseRequested?.("sess-1");

    expect(harness.mainWindow.setFullScreen).not.toHaveBeenCalled();
    expect(harness.monitorWindows.close).toHaveBeenCalledWith("sess-1");
  });

  it("펼치지 않은 세션에 대한 요청은 무시한다", async () => {
    const harness = createSpreadHarness();

    harness.monitorWindows.onCollapseRequested?.("sess-없음");

    expect(harness.mainWindow.setFullScreen).not.toHaveBeenCalled();
  });
});

describe("registerRdpIpcHandlers clipboard", () => {
  beforeEach(() => {
    clipboardMock.readText.mockReset();
    clipboardMock.writeText.mockReset();
  });

  it("원격 값이 로컬 클립보드와 같으면 다시 쓰지 않는다", async () => {
    const harness = createHarness("AA:BB:CC");
    clipboardMock.readText.mockResolvedValue("same");

    harness.rdpManager.onRemoteClipboardText!("same");
    await vi.waitFor(() => expect(clipboardMock.readText).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(clipboardMock.writeText).not.toHaveBeenCalled();
  });

  it("원격 값이 다르면 로컬 클립보드에 쓴다", async () => {
    const harness = createHarness("AA:BB:CC");
    clipboardMock.readText.mockResolvedValue("old");

    harness.rdpManager.onRemoteClipboardText!("new");

    await vi.waitFor(() => expect(clipboardMock.writeText).toHaveBeenCalledWith("new"));
  });

  it("화면이 보낸 글을 원격 클립보드로 올린다", () => {
    const { rdpManager } = createHarness(null);
    listeners.get("rdp:clipboard")!({}, "sess-1", "글");
    expect(rdpManager.sendClipboardText).toHaveBeenCalledWith("sess-1", "글");
  });

  it("포커스 때 로컬 클립보드를 원격으로 올리고, 비어 있으면 보내지 않는다", async () => {
    const harness = createHarness("AA:BB:CC");
    const sync = listeners.get("rdp:sync-clipboard")!;

    clipboardMock.readText.mockResolvedValue("local text");
    sync({}, "sess-1");
    await vi.waitFor(() =>
      expect(harness.rdpManager.sendClipboardText).toHaveBeenCalledWith("sess-1", "local text"),
    );

    harness.rdpManager.sendClipboardText.mockClear();
    clipboardMock.readText.mockResolvedValue("");
    sync({}, "sess-1");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(harness.rdpManager.sendClipboardText).not.toHaveBeenCalled();
  });
});

describe("registerRdpIpcHandlers share folder picker", () => {
  it("다음 선택은 마지막으로 고른 폴더가 있던 곳에서 열고, 취소는 그 위치를 바꾸지 않는다", async () => {
    createHarness("AA:BB:CC");
    const pick = handlers.get("rdp:pick-share-folder")!;
    dialogMock.showOpenDialog.mockReset();

    dialogMock.showOpenDialog.mockResolvedValueOnce({
      canceled: false,
      filePaths: ["/Users/me/projects/shared"],
    });
    await expect(pick({})).resolves.toBe("/Users/me/projects/shared");
    expect(dialogMock.showOpenDialog.mock.calls[0][0]).toMatchObject({ defaultPath: undefined });

    dialogMock.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await expect(pick({})).resolves.toBeNull();
    expect(dialogMock.showOpenDialog.mock.calls[1][0]).toMatchObject({
      defaultPath: "/Users/me/projects",
    });

    dialogMock.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await pick({});
    expect(dialogMock.showOpenDialog.mock.calls[2][0]).toMatchObject({
      defaultPath: "/Users/me/projects",
    });
  });
});

// 비밀값·터널을 기다리는 사이 팀에서 빠지면(지우면) 그 세션은 아직 RDP 관리자에 적히지 않아 '팀 연결 닫기'가 닿지 않는다.
// 기다린 뒤 붙기 전에 호스트가 아직 있는지 본다 — 없으면 붙지 않고, 연 통로는 닫는다.
describe("registerRdpIpcHandlers when the host leaves its vault while connecting", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  function connect() {
    return handlers.get("rdp:connect")!({ sender: { id: 1 } }, "sess-1", "rdp-1") as Promise<unknown>;
  }

  it("does not open the forward when the host left while the credential was read", async () => {
    const harness = createHarness("AA:BB:CC", null, { tailnetId: "net-a" });
    const secrets = deferred<{ password: string }>();
    harness.ctx.loadSecrets.mockReturnValue(secrets.promise);

    const pending = connect();
    await vi.waitFor(() => expect(harness.ctx.loadSecrets).toHaveBeenCalled());
    harness.ctx.hosts.getById.mockReturnValue(null as never);
    secrets.resolve({ password: "secret" });

    await expect(pending).rejects.toThrow("Host not found");
    expect(harness.ctx.coreManager.openTailnetForward).not.toHaveBeenCalled();
    expect(harness.rdpManager.connect).not.toHaveBeenCalled();
  });

  it("does not dial, and closes the SSM tunnel, when the host left while the tunnel opened", async () => {
    const harness = createHarness("AA:BB:CC", null, {
      awsSsm: {
        profileId: "profile-1",
        profileName: "gw-prod",
        region: "ap-northeast-2",
        instanceId: "i-00c8d7296782e6ad5",
      },
    });
    const tunnel = deferred<{ bindAddress: string; bindPort: number }>();
    harness.ctx.coreManager.startSsmTunnel.mockReturnValue(tunnel.promise);

    const pending = connect();
    await vi.waitFor(() => expect(harness.ctx.coreManager.startSsmTunnel).toHaveBeenCalled());
    harness.ctx.hosts.getById.mockReturnValue(null as never);
    tunnel.resolve({ bindAddress: "127.0.0.1", bindPort: 61022 });

    await expect(pending).rejects.toThrow("Host not found");
    expect(harness.rdpManager.connect).not.toHaveBeenCalled();
    expect(harness.ctx.coreManager.stopSsmTunnel).toHaveBeenCalledWith("rdp:sess-1");
  });

  // 붙는 중(RDP 협상)에 팀에서 빠지면 관리자가 세션을 끊어 접속이 끊김 오류로 끝난다 — 그 오류 대신 까닭으로.
  it("ends with the reason, not the cut connect's error, when the host left while connecting", async () => {
    const harness = createHarness("AA:BB:CC");
    harness.rdpManager.connect.mockImplementation(async () => {
      harness.ctx.hosts.getById.mockReturnValue(null as never);
      throw new Error("RDP session closed");
    });

    await expect(connect()).rejects.toThrow("Host not found");
  });

  it("keeps the connect's own failure when the host is still there", async () => {
    const harness = createHarness("AA:BB:CC");
    harness.rdpManager.connect.mockRejectedValue(new Error("TLS handshake failed"));

    await expect(connect()).rejects.toThrow("TLS handshake failed");
  });

  it("does not dial, and closes the tailnet forward, when the host left while the forward opened", async () => {
    const harness = createHarness("AA:BB:CC", null, { tailnetId: "net-a" });
    const forward = deferred<string>();
    harness.ctx.coreManager.openTailnetForward.mockReturnValue(forward.promise);

    const pending = connect();
    await vi.waitFor(() => expect(harness.ctx.coreManager.openTailnetForward).toHaveBeenCalled());
    harness.ctx.hosts.getById.mockReturnValue(null as never);
    forward.resolve("127.0.0.1:52341");

    await expect(pending).rejects.toThrow("Host not found");
    expect(harness.rdpManager.connect).not.toHaveBeenCalled();
    expect(harness.ctx.coreManager.closeTailnetForward).toHaveBeenCalledWith("sess-1");
  });

  it("does not dial, and closes the forward, when the tab closes while the forward opened", async () => {
    const harness = createHarness("AA:BB:CC", null, { tailnetId: "net-a" });
    const forward = deferred<string>();
    harness.ctx.coreManager.openTailnetForward.mockReturnValue(forward.promise);
    const pending = connect();
    await vi.waitFor(() => expect(harness.ctx.coreManager.openTailnetForward).toHaveBeenCalled());

    await handlers.get("rdp:disconnect")!({}, "sess-1");
    forward.resolve("127.0.0.1:52341");
    await expect(pending).rejects.toThrow("cancelled");
    expect(harness.rdpManager.connect).not.toHaveBeenCalled();
    expect(harness.ctx.coreManager.closeTailnetForward).toHaveBeenCalledWith("sess-1");

    // 같은 번호로 다시 붙는 데에는 묻어나지 않는다.
    harness.ctx.coreManager.openTailnetForward.mockResolvedValue("127.0.0.1:52342");
    await connect();
    expect(harness.rdpManager.connect).toHaveBeenCalledOnce();
  });
});

describe("registerRdpIpcHandlers with an agent on the screen", () => {
  const press = { kind: "mouseButton", button: 0, pressed: true };

  it("opens one plain screen for an agent: no sound, microphone, camera, folders or extra monitors", async () => {
    const h = createHarness(
      "AA",
      [
        { id: 1, label: "Built-in", width: 3008, height: 1692 },
        { id: 2, label: "LG", width: 1920, height: 1080 },
      ],
      { microphoneEnabled: true, cameraEnabled: true, useAllMonitors: true },
      [{ path: "/Users/me/Documents", readOnly: false }],
    );
    mediaAccess.ask.mockClear();
    await h.handlers.get("rdp:connect")!({ sender: { id: 1 } }, "sess-1", "rdp-1", { width: 1500, height: 900 }, undefined, true);
    expect(h.rdpManager.connect).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({
        monitors: [{ width: 1280, height: 800, primary: true }],
        audio: false,
        microphone: false,
        camera: false,
        drives: [],
        clipboard: true,
      }),
      expect.anything(),
    );
    expect(mediaAccess.ask).not.toHaveBeenCalled();
    expect(h.control.isAgentOwned("sess-1")).toBe(true);
  });

  it("forgets a session that did not connect", async () => {
    const h = createHarness("AA");
    h.rdpManager.connect.mockRejectedValueOnce(new RdpConnectError("refused", "refused" as never, true));
    await h.handlers.get("rdp:connect")!({ sender: { id: 1 } }, "sess-1", "rdp-1", undefined, undefined, true);
    expect(h.control.isAgentOwned("sess-1")).toBe(false);
  });

  it("holds back the window's size and clipboard, and drops the remote's, until the user acts", async () => {
    const h = createHarness("AA");
    clipboardMock.readText.mockReset().mockResolvedValue("local text");
    clipboardMock.writeText.mockReset();
    h.control.openedByAgent("sess-1");
    listeners.get("rdp:resize")!({}, "sess-1", 900, 600);
    listeners.get("rdp:sync-clipboard")!({}, "sess-1");
    h.rdpManager.onRemoteClipboardText!("remote text", "sess-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.rdpManager.requestResize).not.toHaveBeenCalled();
    expect(clipboardMock.readText).not.toHaveBeenCalled();

    listeners.get("rdp:input")!({}, "sess-1", [press]);
    await vi.waitFor(() => expect(h.rdpManager.sendClipboardText).toHaveBeenCalledWith("sess-1", "local text"));
    expect(h.rdpManager.sendInput).toHaveBeenLastCalledWith("sess-1", [press]);
    expect(h.rdpManager.requestResize).toHaveBeenCalledWith("sess-1", 900, 600);
  });
});
