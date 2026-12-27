import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreEvent, HostRecord, TerminalTab } from "@shared";
import { createAppStore } from "./createAppStore";
import { createMockApi } from "./createAppStore.test-support";
import { createConnectionProgress } from "./utils";
import {
  __resetReconnectOrchestratorForTest,
  initReconnectOrchestrator,
  isReconnecting,
  registerReconnectHandler,
} from "./services/reconnect-orchestrator";

const SSH_HOST: HostRecord = {
  id: "h1",
  kind: "ssh",
  label: "Prod",
  hostname: "prod.example.com",
  port: 22,
  username: "ubuntu",
  authType: "password",
  privateKeyPath: null,
  secretRef: null,
  jumpHostId: null,
  startupCommand: null,
  groupName: null,
  tags: [],
  terminalThemeId: null,
  createdAt: "2025-01-01T00:00:00.000Z",
  updatedAt: "2025-01-01T00:00:00.000Z",
};

function connectedTab(overrides: Partial<TerminalTab> = {}): TerminalTab {
  return {
    id: "s1",
    stableId: "stable-1",
    sessionId: "s1",
    source: "host",
    hostId: "h1",
    title: "Prod",
    status: "connected",
    hasReceivedOutput: true,
    sessionShare: null,
    lastEventAt: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function seedStore(tab: TerminalTab) {
  const store = createAppStore(createMockApi());
  store.setState({
    hosts: [SSH_HOST],
    tabs: [tab],
    tabStrip: [{ kind: "session", sessionId: tab.sessionId }],
  });
  return store;
}

function closedEvent(
  payload: Record<string, unknown>,
  sessionId = "s1",
): CoreEvent {
  return { type: "closed", sessionId, payload } as CoreEvent;
}

const AWS_HOST: HostRecord = {
  id: "aws1",
  kind: "aws-ec2",
  label: "EC2 Prod",
  awsProfileName: "default",
  awsRegion: "ap-northeast-2",
  awsInstanceId: "i-123",
  createdAt: "2025-01-01T00:00:00.000Z",
  updatedAt: "2025-01-01T00:00:00.000Z",
};

function seedAwsStore(tab: TerminalTab) {
  const store = createAppStore(createMockApi());
  store.setState({
    hosts: [AWS_HOST],
    tabs: [tab],
    tabStrip: [{ kind: "session", sessionId: tab.sessionId }],
  });
  return store;
}

describe("auto-reconnect trigger (runtimeEventSlice)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetReconnectOrchestratorForTest();
    initReconnectOrchestrator(() => ({
      autoReconnectEnabled: true,
      autoReconnectMaxAttempts: 10,
      autoReconnectBaseDelayMs: 1000,
      autoReconnectMaxDelayMs: 30000,
    }));
    // store 인스턴스가 아닌 orchestrator 동작만 검증하므로 no-op 핸들러를 등록한다.
    registerReconnectHandler("session", {
      renderScheduled: () => undefined,
      perform: async () => undefined,
      renderGaveUp: () => undefined,
      isStillPresent: () => true,
    });
  });

  afterEach(() => {
    __resetReconnectOrchestratorForTest();
    vi.useRealTimers();
  });

  it("schedules reconnect on a transport drop of a connected session (keeps tab)", () => {
    const store = seedStore(connectedTab());
    store
      .getState()
      .handleCoreEvent(
        closedEvent({ reason: "transport", message: "connection reset" }),
      );

    expect(isReconnecting("stable-1")).toBe(true);
    const tab = store.getState().tabs.find((item) => item.stableId === "stable-1");
    expect(tab).toBeTruthy();
    expect(tab?.status).toBe("connecting");
    expect(tab?.connectionProgress?.stage).toBe("reconnecting");
  });

  it("does NOT reconnect a cleanly exited shell (reason remote-exit)", () => {
    const store = seedStore(connectedTab());
    store.getState().handleCoreEvent(closedEvent({ reason: "remote-exit" }));

    expect(isReconnecting("stable-1")).toBe(false);
    expect(
      store.getState().tabs.find((item) => item.stableId === "stable-1"),
    ).toBeUndefined();
  });

  it("does NOT reconnect an intentional disconnect (status disconnecting)", () => {
    const store = seedStore(connectedTab({ status: "disconnecting" }));
    store
      .getState()
      .handleCoreEvent(closedEvent({ reason: "transport", message: "reset" }));

    expect(isReconnecting("stable-1")).toBe(false);
  });

  it("does NOT reconnect when auto-reconnect is disabled", () => {
    __resetReconnectOrchestratorForTest();
    initReconnectOrchestrator(() => ({
      autoReconnectEnabled: false,
      autoReconnectMaxAttempts: 10,
      autoReconnectBaseDelayMs: 1000,
      autoReconnectMaxDelayMs: 30000,
    }));
    registerReconnectHandler("session", {
      renderScheduled: () => undefined,
      perform: async () => undefined,
      renderGaveUp: () => undefined,
      isStillPresent: () => true,
    });
    const store = seedStore(connectedTab());
    // 비활성 상태에서도 store는 끊김을 OFF로 읽어야 한다.
    store.setState({
      settings: { ...store.getState().settings, autoReconnectEnabled: false },
    });
    store
      .getState()
      .handleCoreEvent(closedEvent({ reason: "transport", message: "reset" }));

    expect(isReconnecting("stable-1")).toBe(false);
  });

  it("reconnects an aws-ec2 SSM session on a non-zero exit (drop)", () => {
    const store = seedAwsStore(
      connectedTab({ stableId: "stable-aws", sessionId: "a1", hostId: "aws1" }),
    );
    store
      .getState()
      .handleCoreEvent(
        closedEvent(
          { message: "AWS SSM session exited with code 1" },
          "a1",
        ),
      );

    expect(isReconnecting("stable-aws")).toBe(true);
    const tab = store
      .getState()
      .tabs.find((item) => item.stableId === "stable-aws");
    expect(tab?.status).toBe("connecting");
  });

  it("does NOT reconnect an aws-ec2 SSM session on a clean exit (code 0)", () => {
    const store = seedAwsStore(
      connectedTab({ stableId: "stable-aws", sessionId: "a1", hostId: "aws1" }),
    );
    store
      .getState()
      .handleCoreEvent(
        closedEvent(
          { message: "AWS SSM session exited with code 0" },
          "a1",
        ),
      );

    expect(isReconnecting("stable-aws")).toBe(false);
  });

  // 서버 프록시 SSM 세션의 X 닫기: core-manager가 reason="client"를 실어주므로
  // 메시지가 비어있지 않아도("client requested disconnect") 재연결하지 않는다.
  it("does NOT reconnect an aws-ec2 server-proxy session closed by the user (reason client)", () => {
    const store = seedAwsStore(
      connectedTab({ stableId: "stable-aws", sessionId: "a1", hostId: "aws1" }),
    );
    store
      .getState()
      .handleCoreEvent(
        closedEvent(
          { reason: "client", message: "client requested disconnect" },
          "a1",
        ),
      );

    expect(isReconnecting("stable-aws")).toBe(false);
    expect(
      store.getState().tabs.find((item) => item.stableId === "stable-aws"),
    ).toBeUndefined();
  });

  it("reconnects an aws-ec2 server-proxy session on a websocket drop (reason transport)", () => {
    const store = seedAwsStore(
      connectedTab({ stableId: "stable-aws", sessionId: "a1", hostId: "aws1" }),
    );
    store
      .getState()
      .handleCoreEvent(
        closedEvent(
          {
            reason: "transport",
            message: "서버 AWS SSM 프록시 연결이 종료되었습니다.",
          },
          "a1",
        ),
      );

    expect(isReconnecting("stable-aws")).toBe(true);
    const tab = store
      .getState()
      .tabs.find((item) => item.stableId === "stable-aws");
    expect(tab?.status).toBe("connecting");
  });

  it("does NOT reconnect a session that never produced output", () => {
    const store = seedStore(connectedTab({ hasReceivedOutput: false }));
    store
      .getState()
      .handleCoreEvent(closedEvent({ reason: "transport", message: "reset" }));

    expect(isReconnecting("stable-1")).toBe(false);
  });
});

// Plan B: 자동 재연결을 안 거는 경우에도 비정상 드롭이면 탭을 없애지 말고 끊김(error+Retry)
// 상태로 유지한다. 정상 exit/client만 탭을 닫는다.
describe("hold-on-abnormal-drop (runtimeEventSlice, Plan B)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetReconnectOrchestratorForTest();
    // 자동 재연결 OFF로 초기화 — 이 상태에서도 탭이 사라지지 않아야 함.
    initReconnectOrchestrator(() => ({
      autoReconnectEnabled: false,
      autoReconnectMaxAttempts: 10,
      autoReconnectBaseDelayMs: 1000,
      autoReconnectMaxDelayMs: 30000,
    }));
    registerReconnectHandler("session", {
      renderScheduled: () => undefined,
      perform: async () => undefined,
      renderGaveUp: () => undefined,
      isStillPresent: () => true,
    });
  });

  afterEach(() => {
    __resetReconnectOrchestratorForTest();
    vi.useRealTimers();
  });

  function seedDisabledStore(tab: TerminalTab) {
    const store = seedStore(tab);
    store.setState({
      settings: { ...store.getState().settings, autoReconnectEnabled: false },
    });
    return store;
  }

  it("holds the tab as error+retryable on a transport drop when auto-reconnect is OFF", () => {
    const store = seedDisabledStore(connectedTab());
    store
      .getState()
      .handleCoreEvent(
        closedEvent({ reason: "transport", message: "connection reset" }),
      );

    expect(isReconnecting("stable-1")).toBe(false);
    const tab = store
      .getState()
      .tabs.find((item) => item.stableId === "stable-1");
    expect(tab).toBeTruthy(); // 탭이 사라지지 않음
    expect(tab?.status).toBe("error");
    expect(tab?.connectionProgress?.retryable).toBe(true); // 수동 재연결(Retry) 노출
    expect(tab?.errorMessage).toBe("connection reset");
  });

  it("holds the tab on a keepalive drop when auto-reconnect is OFF", () => {
    const store = seedDisabledStore(connectedTab());
    store.getState().handleCoreEvent(closedEvent({ reason: "keepalive" }));

    const tab = store
      .getState()
      .tabs.find((item) => item.stableId === "stable-1");
    expect(tab).toBeTruthy();
    expect(tab?.status).toBe("error");
    expect(tab?.connectionProgress?.retryable).toBe(true);
  });

  it("still removes the tab on a clean remote-exit when auto-reconnect is OFF", () => {
    const store = seedDisabledStore(connectedTab());
    store.getState().handleCoreEvent(closedEvent({ reason: "remote-exit" }));

    expect(
      store.getState().tabs.find((item) => item.stableId === "stable-1"),
    ).toBeUndefined();
  });

  it("still removes the tab on a client-requested disconnect when auto-reconnect is OFF", () => {
    const store = seedDisabledStore(connectedTab());
    store.getState().handleCoreEvent(closedEvent({ reason: "client" }));

    expect(
      store.getState().tabs.find((item) => item.stableId === "stable-1"),
    ).toBeUndefined();
  });
});

// tmux control 세션은 그룹 형성 시 탭이 사라져 일반 세션 재연결(shouldAutoReconnectSession)을
// 못 탄다. closed 이벤트를 controlSessionId 로 그룹에 매핑해 그룹 단위로 재연결을 거는지 검증.
describe("tmux auto-reconnect trigger (runtimeEventSlice)", () => {
  const CTL = "tmux-ctl-1";

  beforeEach(() => {
    vi.useFakeTimers();
    __resetReconnectOrchestratorForTest();
    initReconnectOrchestrator(() => ({
      autoReconnectEnabled: true,
      autoReconnectMaxAttempts: 10,
      autoReconnectBaseDelayMs: 1000,
      autoReconnectMaxDelayMs: 30000,
    }));
    registerReconnectHandler("tmux", {
      renderScheduled: () => undefined,
      perform: async () => undefined,
      renderGaveUp: () => undefined,
      isStillPresent: () => true,
    });
  });

  afterEach(() => {
    __resetReconnectOrchestratorForTest();
    vi.useRealTimers();
  });

  function seedTmuxStore() {
    const store = createAppStore(createMockApi());
    store.setState({ hosts: [SSH_HOST] });
    store
      .getState()
      .handleTmuxLayoutChange(CTL, "@0", "bd5e,80x24,0,0,0", { index: 0 });
    // 그룹 hostId 는 control 탭에서 캡처되는데 테스트엔 control 탭이 없으므로 명시 세팅.
    store.setState((state) => ({
      tmuxGroups: state.tmuxGroups.map((g) => ({ ...g, hostId: "h1" })),
    }));
    return store;
  }

  it("schedules a tmux reconnect (key = group.id) on a transport drop of the control session", () => {
    const store = seedTmuxStore();
    const groupId = store.getState().tmuxGroups[0]!.id;

    store.getState().handleCoreEvent(closedEvent({ reason: "transport" }, CTL));

    expect(isReconnecting(groupId)).toBe(true);
  });

  it("schedules a tmux reconnect on a keepalive-failure drop (app-level probe)", () => {
    const store = seedTmuxStore();
    const groupId = store.getState().tmuxGroups[0]!.id;

    store.getState().handleCoreEvent(closedEvent({ reason: "keepalive" }, CTL));

    expect(isReconnecting(groupId)).toBe(true);
  });

  it("does NOT reconnect (and cleans up the group) on a clean control-session close", () => {
    const store = seedTmuxStore();
    const groupId = store.getState().tmuxGroups[0]!.id;

    store.getState().handleCoreEvent(closedEvent({ reason: "remote-exit" }, CTL));

    expect(isReconnecting(groupId)).toBe(false);
    expect(store.getState().tmuxGroups).toHaveLength(0);
  });

  it("does NOT reconnect on a client-requested detach (reason=client)", () => {
    const store = seedTmuxStore();
    const groupId = store.getState().tmuxGroups[0]!.id;

    store.getState().handleCoreEvent(closedEvent({ reason: "client" }, CTL));

    expect(isReconnecting(groupId)).toBe(false);
    expect(store.getState().tmuxGroups).toHaveLength(0);
  });

  it("marks the group dropped (error, no reconnect) on a transport drop when auto-reconnect is OFF", () => {
    const store = seedTmuxStore();
    store.setState((state) => ({
      settings: { ...state.settings, autoReconnectEnabled: false },
    }));
    const groupId = store.getState().tmuxGroups[0]!.id;

    store.getState().handleCoreEvent(closedEvent({ reason: "transport" }, CTL));

    expect(isReconnecting(groupId)).toBe(false);
    expect(store.getState().tmuxGroups[0]?.reconnect ?? null).toBeNull();
    const pane = store.getState().tabs.find((t) => t.tmux?.windowId === "@0");
    expect(pane?.status).toBe("error");
    expect(pane?.connectionProgress?.retryable).toBe(true);
  });
});

// keepalive round-trip 이벤트가 탭 인디게이터용 RTT 로 기록되는지(SSH 세션 탭).
describe("keepalive latency → tab RTT", () => {
  it("records RTT on the session tab from a latency event", () => {
    const store = seedStore(connectedTab());

    store.getState().handleCoreEvent({
      type: "latency",
      sessionId: "s1",
      payload: { roundTripMs: 9 },
    } as CoreEvent);

    expect(
      store.getState().tabs.find((item) => item.stableId === "stable-1")
        ?.lastRttMs,
    ).toBe(9);
  });
});

// 셸 통합(OSC133) 기반 명령 상태가 탭에 기록되는지(탭 점 하이브리드용).
describe("shell-integration command state → tab", () => {
  it("records running then ok/failed on the session tab", () => {
    const store = seedStore(connectedTab());
    const rttTab = () =>
      store.getState().tabs.find((item) => item.stableId === "stable-1");

    store.getState().applyTabCommandState("s1", "running");
    expect(rttTab()?.commandState).toBe("running");

    store.getState().applyTabCommandState("s1", "failed");
    expect(rttTab()?.commandState).toBe("failed");

    store.getState().applyTabCommandState("s1", null);
    expect(rttTab()?.commandState ?? null).toBeNull();
  });
});

describe("connection hop progress (runtimeEventSlice)", () => {
  // 대상 h1은 [jump-db, jump-gw]를 경유(첫 홉=jump-db … 최종=h1). 핸들러가 각 홉 index를
  // 이 체인의 호스트 라벨로 매핑해 name을 채운다.
  const JUMP_DB = {
    ...SSH_HOST,
    id: "jump-db",
    label: "Lime-DB",
    hostname: "db.internal",
  } as HostRecord;
  const JUMP_GW = {
    ...SSH_HOST,
    id: "jump-gw",
    label: "Lime-GW",
    hostname: "gw.public",
  } as HostRecord;
  const TARGET = {
    ...SSH_HOST,
    id: "h1",
    label: "lime-dev",
    hostname: "dev.internal",
    jumpHostId: "jump-db",
    jumpHostIds: ["jump-db", "jump-gw"],
  } as HostRecord;

  function seedHopStore(tab: TerminalTab) {
    const store = createAppStore(createMockApi());
    store.setState({
      hosts: [JUMP_DB, JUMP_GW, TARGET],
      tabs: [tab],
      tabStrip: [{ kind: "session", sessionId: tab.sessionId }],
    });
    return store;
  }

  function hopEvent(
    payload: {
      hopIndex: number;
      hopCount: number;
      hopLabel: string;
      stage: "connecting" | "connected" | "failed";
    },
    sessionId = "s1",
  ): CoreEvent {
    return { type: "connectionHopProgress", sessionId, payload } as CoreEvent;
  }

  it("upserts each hop and labels it with the friendly host name", () => {
    const store = seedHopStore(connectedTab({ status: "connecting" }));
    const hops = () => store.getState().tabs[0]?.connectionHops;

    store
      .getState()
      .handleCoreEvent(
        hopEvent({ hopIndex: 1, hopCount: 3, hopLabel: "me@db.internal:22", stage: "connected" }),
      );
    store
      .getState()
      .handleCoreEvent(
        hopEvent({ hopIndex: 2, hopCount: 3, hopLabel: "me@gw.public:22", stage: "connected" }),
      );
    store
      .getState()
      .handleCoreEvent(
        hopEvent({ hopIndex: 3, hopCount: 3, hopLabel: "me@dev.internal:22", stage: "connecting" }),
      );

    // 홉 인덱스별로 체인의 호스트 라벨(name)이 채워진다.
    expect(hops()).toEqual([
      { index: 1, count: 3, label: "me@db.internal:22", stage: "connected", name: "Lime-DB" },
      { index: 2, count: 3, label: "me@gw.public:22", stage: "connected", name: "Lime-GW" },
      { index: 3, count: 3, label: "me@dev.internal:22", stage: "connecting", name: "lime-dev" },
    ]);
  });

  it("resets the chain when a fresh attempt starts at hop 1", () => {
    const store = seedHopStore(
      connectedTab({
        status: "connecting",
        connectionHops: [
          { index: 1, count: 3, label: "stale", stage: "failed" },
          { index: 2, count: 3, label: "stale", stage: "connecting" },
        ],
      }),
    );
    const hops = () => store.getState().tabs[0]?.connectionHops;

    // hopIndex 1 + connecting은 새 연결 시도의 시작 → 이전 체인을 버린다.
    store
      .getState()
      .handleCoreEvent(
        hopEvent({ hopIndex: 1, hopCount: 3, hopLabel: "me@db.internal:22", stage: "connecting" }),
      );

    expect(hops()).toEqual([
      { index: 1, count: 3, label: "me@db.internal:22", stage: "connecting", name: "Lime-DB" },
    ]);
  });

  it("ignores hop events with a non-positive index", () => {
    const store = seedHopStore(connectedTab({ status: "connecting" }));
    store
      .getState()
      .handleCoreEvent(
        hopEvent({ hopIndex: 0, hopCount: 0, hopLabel: "", stage: "connecting" }),
      );
    expect(store.getState().tabs[0]?.connectionHops ?? null).toBeNull();
  });
});

// VNC 도 RDP 와 같은 엔진에 핸들러만 따로 등록한다. 판정만 여기서 검증한다.
//
// 이 배선이 없던 동안에는 VNC 이벤트가 스토어에 오지 않아서, 붙어 있던 세션이 끊기면 화면만 멈추고
// 탭은 초록색으로 남았다(재연결도, 다시 시도할 방법도 없었다).
describe("VNC auto-reconnect trigger", () => {
  const VNC_HOST: HostRecord = {
    id: "vnc1",
    kind: "vnc",
    label: "Lab VNC",
    hostname: "10.0.2.90",
    port: 5900,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
  } as HostRecord;

  const vncScheduled = vi.fn();

  function seedVncStore(status: string = "connected") {
    const store = createAppStore(createMockApi());
    const tab = {
      sessionId: "vnc-s1",
      stableId: "vnc-stable-1",
      title: "Lab VNC",
      status,
      source: "host",
      hostId: "vnc1",
      paneKind: "vnc",
      lastEventAt: "2025-01-01T00:00:00.000Z",
    } as unknown as TerminalTab;
    store.setState({
      hosts: [VNC_HOST],
      tabs: [tab],
      tabStrip: [{ kind: "session", sessionId: tab.sessionId }],
    });
    return store;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    __resetReconnectOrchestratorForTest();
    initReconnectOrchestrator(() => ({
      autoReconnectEnabled: true,
      autoReconnectMaxAttempts: 10,
      autoReconnectBaseDelayMs: 1000,
      autoReconnectMaxDelayMs: 30000,
    }));
    vncScheduled.mockClear();
    registerReconnectHandler("vnc", {
      // 예약마다 불린다 — 예약이 실제로 일어났는지 세는 데 쓴다.
      renderScheduled: () => vncScheduled(),
      perform: async () => undefined,
      renderGaveUp: () => undefined,
      isStillPresent: () => true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("붙어 있던 세션이 끊기면 되살린다", () => {
    // 서버 재부팅·네트워크 끊김·다른 클라이언트의 독점 접속. 탭을 지우면 사용자는 이유도 모른 채
    // 창이 사라진 것만 본다.
    const store = seedVncStore();

    store.getState().handleVncEvent({ type: "closed", sessionId: "vnc-s1" });

    expect(isReconnecting("vnc-stable-1")).toBe(true);
    expect(
      store.getState().tabs.find((tab) => tab.sessionId === "vnc-s1"),
    ).toBeDefined();
  });

  it("인증 실패는 재시도하지 않는다", () => {
    // 반복하면 서버 계정이 잠긴다 — VeNCrypt Plain 은 PAM 을 타므로 실제로 잠긴다.
    const store = seedVncStore();

    store.getState().handleVncEvent({
      type: "error",
      sessionId: "vnc-s1",
      message: "Authentication failed (계정 또는 비밀번호를 확인하세요)",
    });

    expect(isReconnecting("vnc-stable-1")).toBe(false);
    expect(
      store.getState().tabs.find((tab) => tab.sessionId === "vnc-s1")?.status,
    ).toBe("error");
  });

  it("네트워크 오류는 재시도한다", () => {
    // 모르는 오류는 재시도하는 쪽이다 — 확실히 영구인 것만 제외한다.
    const store = seedVncStore();

    store.getState().handleVncEvent({
      type: "error",
      sessionId: "vnc-s1",
      message: "10.0.2.90:5900 에 연결할 수 없습니다",
    });

    expect(isReconnecting("vnc-stable-1")).toBe(true);
  });

  // 첫 연결 실패는 되살리지 않는다 — SSH 와 같은 규칙이다(shouldAutoReconnectSession 의
  // status 게이트). 흔한 이유는 설정이 틀린 것이고(포트 오타가 실제로 그랬다), 그것을 열 번
  // 반복하면 사용자는 자기 오타를 볼 기회를 잃는다.
  it("붙어 본 적 없는 연결은 되살리지 않는다", () => {
    const store = seedVncStore("pending");

    store.getState().handleVncEvent({
      type: "error",
      sessionId: "vnc-s1",
      message: "connect: TCP connect: connection refused",
    });

    expect(isReconnecting("vnc-stable-1")).toBe(false);
    expect(vncScheduled).not.toHaveBeenCalled();
    // 탭은 남는다 — 실패한 자리에서 재시도할 수 있어야 한다.
    const tab = store.getState().tabs.find((item) => item.sessionId === "vnc-s1");
    expect(tab?.status).toBe("error");
  });

  // 재연결 주기 안의 실패는 이어 가야 한다(서버 재부팅은 여러 번 거절한다). 재시도는 세션 id 를
  // 새로 만들고 그때 탭의 status 가 connecting 이라, 상태만 보면 시도 1회에서 멈춘다.
  it("재연결 주기 안에서는 상태가 connecting 이어도 이어 간다", () => {
    const store = seedVncStore();
    store.getState().handleVncEvent({ type: "closed", sessionId: "vnc-s1" });
    expect(vncScheduled).toHaveBeenCalledTimes(1);

    store.setState({
      tabs: store
        .getState()
        .tabs.map((item) =>
          item.sessionId === "vnc-s1"
            ? ({ ...item, status: "connecting" } as typeof item)
            : item,
        ),
    });
    store.getState().handleVncEvent({
      type: "error",
      sessionId: "vnc-s1",
      message: "connect: TCP connect: connection refused",
    });

    expect(vncScheduled).toHaveBeenCalledTimes(2);
  });
});

// RDP 는 터미널과 다른 코어를 쓰므로 재연결 핸들러가 따로 등록돼 있다. 판정만 여기서 검증한다.
describe("RDP auto-reconnect trigger", () => {
  const RDP_HOST: HostRecord = {
    id: "rdp1",
    kind: "rdp",
    label: "Win Box",
    hostname: "10.0.2.181",
    port: 3389,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
  } as HostRecord;

  function seedRdpStore(status: string = "connected") {
    const store = createAppStore(createMockApi());
    const tab = {
      sessionId: "rdp-s1",
      stableId: "rdp-stable-1",
      title: "Win Box",
      status,
      source: "host",
      hostId: "rdp1",
      paneKind: "rdp",
      lastEventAt: "2025-01-01T00:00:00.000Z",
    } as unknown as TerminalTab;
    store.setState({
      hosts: [RDP_HOST],
      tabs: [tab],
      tabStrip: [{ kind: "session", sessionId: tab.sessionId }],
    });
    return store;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    __resetReconnectOrchestratorForTest();
    initReconnectOrchestrator(() => ({
      autoReconnectEnabled: true,
      autoReconnectMaxAttempts: 10,
      autoReconnectBaseDelayMs: 1000,
      autoReconnectMaxDelayMs: 30000,
    }));
    registerReconnectHandler("rdp", {
      renderScheduled: () => undefined,
      perform: async () => undefined,
      renderGaveUp: () => undefined,
      isStillPresent: () => true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reconnects when a connected session drops", () => {
    // 서버 재부팅·네트워크 끊김·tailnet 만료. 탭을 지우면 사용자는 이유도 모른 채 창이
    // 사라진 것만 본다.
    const store = seedRdpStore();

    store.getState().handleRdpEvent({ type: "closed", sessionId: "rdp-s1" });

    expect(isReconnecting("rdp-stable-1")).toBe(true);
    expect(
      store.getState().tabs.find((tab) => tab.sessionId === "rdp-s1"),
    ).toBeDefined();
  });

  it("does not reconnect a graceful end", () => {
    // 원격에서 로그오프했거나 서버가 끊었다. 되살리면 사용자가 끝낸 세션이 다시 열린다.
    const store = seedRdpStore();

    store.getState().handleRdpEvent({
      type: "closed",
      sessionId: "rdp-s1",
      graceful: true,
      reason: "user initiated disconnect",
    });

    expect(isReconnecting("rdp-stable-1")).toBe(false);
    expect(
      store.getState().tabs.find((tab) => tab.sessionId === "rdp-s1"),
    ).toBeUndefined();
  });

  it("does not reconnect an authentication failure", () => {
    // 반복하면 계정이 잠긴다.
    const store = seedRdpStore();

    store.getState().handleRdpEvent({
      type: "error",
      sessionId: "rdp-s1",
      message: "CredSSP failed: STATUS_LOGON_FAILURE",
    });

    expect(isReconnecting("rdp-stable-1")).toBe(false);
  });

  it("reconnects an unknown error", () => {
    // 모르는 오류는 재시도한다 — 일시적인 것일 수 있고, 영구 오류만 골라 제외한다.
    const store = seedRdpStore();

    store.getState().handleRdpEvent({
      type: "error",
      sessionId: "rdp-s1",
      message: "connect: TCP connect: Connection refused (os error 61)",
    });

    expect(isReconnecting("rdp-stable-1")).toBe(true);
  });

  // VNC 와 같은 규칙이다. 붙어 본 적 없는 연결을 열 번 되살리면 사용자는 자기 설정이 틀렸다는
  // 것을 알 수 없다 — 포트를 잘못 넣은 첫 시도가 실제로 그랬다.
  it("붙어 본 적 없는 연결은 되살리지 않는다", () => {
    const store = seedRdpStore("pending");

    store.getState().handleRdpEvent({
      type: "error",
      sessionId: "rdp-s1",
      message: "connect: TCP connect: 연결이 끊어졌습니다. (os error 10060)",
    } as never);

    expect(isReconnecting("rdp-stable-1")).toBe(false);
    const tab = store.getState().tabs.find((item) => item.sessionId === "rdp-s1");
    expect(tab?.status).toBe("error");
  });
});

// 위 시험들의 처리기는 예약만 하고 탭을 그리지 않는다. 실제 처리기는 탭을 '다시 붙는 중' 으로 그리는데, rdp-core 가 실패 뒤에 늘 보내는
// closed 가 그 탭을 지웠다 — 끊긴 RDP 탭이 다시 붙지 않고 사라졌다. 여기서는 실제처럼 그린다.
describe.each(["rdp", "vnc"] as const)("%s 탭이 다시 붙는 동안", (kind) => {
  const REFUSED = "connect: TCP connect: Connection refused (os error 61)";
  const scheduled = vi.fn();

  function seed() {
    const store = createAppStore(createMockApi());
    const patch = (changes: Partial<TerminalTab>) =>
      store.setState((state) => ({
        tabs: state.tabs.map((tab) => ({ ...tab, ...changes })),
      }));
    store.setState({
      hosts: [{ id: "h", kind, label: "Box", hostname: "10.0.0.2", port: 1 } as unknown as HostRecord],
      tabs: [
        {
          sessionId: "s1", stableId: "stable-1", title: "Box", status: "connected", source: "host", hostId: "h", paneKind: kind,
        } as unknown as TerminalTab,
      ],
      tabStrip: [{ kind: "session", sessionId: "s1" }],
    });
    registerReconnectHandler(kind, {
      renderScheduled: (_key, info) => {
        scheduled(info.attempt);
        patch({ status: "connecting", connectionProgress: createConnectionProgress("reconnecting", "") });
      },
      // 다시 붙을 때는 세션을 새로 만든다.
      perform: async () =>
        patch({ sessionId: "s2", status: "connecting", connectionProgress: createConnectionProgress("connecting", "") }),
      renderGaveUp: () => undefined,
    });
    const emit = (event: { type: "error"; message: string } | { type: "closed" }, sessionId: string) => {
      const { handleRdpEvent, handleVncEvent } = store.getState();
      (kind === "rdp" ? handleRdpEvent : handleVncEvent)({ ...event, sessionId } as never);
    };
    return { emit, tab: () => store.getState().tabs[0] };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    __resetReconnectOrchestratorForTest();
    scheduled.mockClear();
  });
  afterEach(() => {
    __resetReconnectOrchestratorForTest();
    vi.useRealTimers();
  });

  it("오류 뒤에 온 닫힘이 탭을 지우지 않고, 재시도도 한 번만 건다", () => {
    const { emit, tab } = seed();
    emit({ type: "error", message: "connection reset by peer" }, "s1");
    emit({ type: "closed" }, "s1");
    expect(tab()).toMatchObject({ stableId: "stable-1", status: "connecting" });
    expect(scheduled.mock.calls).toEqual([[1]]);
  });

  it.each([
    ["거절되면", [{ type: "error", message: REFUSED }, { type: "closed" }]],
    ["코어가 죽으면", [{ type: "closed" }]],
  ] as const)("시도하던 중에 %s 다음 시도로 이어진다", async (_name, events) => {
    const { emit, tab } = seed();
    emit({ type: "error", message: "connection reset by peer" }, "s1");
    emit({ type: "closed" }, "s1");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(tab()?.sessionId).toBe("s2");
    for (const event of events) emit(event, "s2");
    expect(tab()).toMatchObject({ sessionId: "s2", status: "connecting" });
    expect(scheduled.mock.calls).toEqual([[1], [2]]);
  });
});
