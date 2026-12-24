import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { TailnetStatus } from "@shared";

const mocks = vi.hoisted(() => ({ state: {} as Record<string, any> }));

vi.mock("../appStore", () => ({
  appStore: {
    getState: () => mocks.state,
    setState: (update: any) => {
      const next = typeof update === "function" ? update(mocks.state) : update;
      mocks.state = { ...mocks.state, ...next };
    },
  },
}));

import { t } from "../../i18n";
import { registerReconnectHandlers } from "./reconnect-handlers";
import {
  cancelAllReconnects,
  isReconnecting,
  scheduleReconnect,
  type ReconnectKind,
  type ReconnectMeta,
} from "./reconnect-orchestrator";

const FIVE_MINUTES = 5 * 60_000;

// 코어는 거부된 노드를 내린다. 서버에 닿지 못한 노드는 살려 둔다 — 같은 loginError 지만 네트워크가 돌아오면 붙는다.
const REFUSED = { state: "stopped", error: "rejected", loginError: "invalid key" } as const;
const UNREACHABLE = {
  state: "starting",
  loginError: "fetch control key: connection refused",
} as const;

function setStatus(status: Omit<TailnetStatus, "id">): void {
  mocks.state = {
    ...mocks.state,
    tailnetStatuses: { "net-1": { id: "net-1", ...status } },
  };
}

interface Target {
  kind: ReconnectKind;
  key: string;
  meta?: ReconnectMeta;
  /** 이 종류가 다시 붙을 때 부르는 스토어 동작. */
  action: string;
  /** 사용자가 보게 되는 문구. */
  shown: () => unknown;
}

const tabMessage = () => mocks.state.tabs[0].errorMessage;
const meta = { hostId: "host-1" };
// session·portForward 는 실제로 meta 없이 예약된다(runtimeEventSlice). 여기서 넣어 주면 그 빈틈을 못 본다.
const targets: Target[] = [
  { kind: "session", key: "stable-1", action: "retrySessionConnection", shown: tabMessage },
  { kind: "rdp", key: "stable-1", meta, action: "retryRdpConnection", shown: tabMessage },
  { kind: "vnc", key: "stable-1", meta, action: "retryVncConnection", shown: tabMessage },
  {
    kind: "sftp",
    key: "left",
    meta,
    action: "connectSftpHost",
    shown: () => mocks.state.sftp.leftPane.errorMessage,
  },
  {
    kind: "portForward",
    key: "rule-1",
    action: "startPortForward",
    shown: () => mocks.state.portForwardRuntimes[0].message,
  },
  {
    kind: "tmux",
    key: "group-1",
    meta,
    action: "connectHost",
    shown: () => mocks.state.applyTmuxGroupReconnectGaveUp.mock.calls.at(-1)?.[1],
  },
];

function attempts(target: Target): Mock {
  return mocks.state[target.action];
}

/** 시도가 끝날 때 네트워크가 이 상태가 되게 한다. 포워딩만 실패를 던지고, 나머지는 화면에 쓰고 끝낸다. */
function failWith(target: Target, status: Omit<TailnetStatus, "id"> | null): void {
  mocks.state[target.action] = vi.fn(async () => {
    if (status) {
      setStatus(status);
    }
    if (target.kind === "portForward") {
      throw new Error("tailnet: failed");
    }
  });
}

describe("로그인이 거부된 네트워크의 재연결", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    registerReconnectHandlers();
    mocks.state = {
      hosts: [{ id: "host-1", kind: "ssh", tailnetId: "net-1" }],
      tabs: [
        { stableId: "stable-1", sessionId: "session-1", hostId: "host-1", status: "connected" },
      ],
      portForwards: [{ id: "rule-1", hostId: "host-1" }],
      portForwardRuntimes: [{ ruleId: "rule-1", status: "running" }],
      sftp: { leftPane: { id: "left" }, rightPane: { id: "right" } },
      tmuxGroups: [{ id: "group-1", hostId: "host-1" }],
      pendingConnectionAttempts: [],
      tailnetStatuses: {},
      applyTmuxGroupReconnecting: vi.fn(),
      applyTmuxGroupReconnectGaveUp: vi.fn(),
    };
  });

  afterEach(() => {
    cancelAllReconnects("test");
    vi.useRealTimers();
  });

  // 같은 키로는 몇 번을 물어도 같은 답이다. 예전에는 터미널이 30초마다, 포워딩이 몇 초마다 열 번까지 다시 물었다.
  it.each(targets)("$kind: 거부된 시도로 끝내고 이유를 보인다", async (target) => {
    failWith(target, REFUSED);

    scheduleReconnect(target);
    // 첫 시도가 도는 1초 뒤에 바로 끝난다. 감시 시간(30초)까지 끌면 그사이 키를 고쳐 누른 Retry 를 끊고 다시 붙는다.
    await vi.advanceTimersByTimeAsync(1500);

    expect(isReconnecting(target.key)).toBe(false);
    expect(target.shown()).toBe(t("connectFailure.tailnetLoginRejected"));
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    expect(attempts(target)).toHaveBeenCalledTimes(1);
  });

  // 탭 여러 개가 함께 끊기면 뒤쪽은 자기 차례가 오기 전에 이미 거부된 것을 안다.
  it.each(targets)("$kind: 이미 거부됐으면 서버에 묻지 않고 끝낸다", async (target) => {
    failWith(target, REFUSED);
    setStatus(REFUSED);

    scheduleReconnect(target);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);

    expect(attempts(target)).not.toHaveBeenCalled();
    expect(isReconnecting(target.key)).toBe(false);
    expect(target.shown()).toBe(t("connectFailure.tailnetLoginRejected"));
  });

  // 노트북을 깨운 직후가 그렇다. 여기서 끝내면 인터넷이 돌아와도 세션이 돌아오지 않는다.
  it.each(targets)("$kind: 서버에 닿지 못한 것이면 계속 시도한다", async (target) => {
    failWith(target, UNREACHABLE);

    scheduleReconnect(target);
    await vi.advanceTimersByTimeAsync(65_000);

    expect(attempts(target).mock.calls.length).toBeGreaterThan(1);
  });

  it("답이 없어 내려간 네트워크면 계속 시도한다", async () => {
    failWith(targets[0], { state: "stopped", error: "the server did not answer" });

    scheduleReconnect(targets[0]);
    await vi.advanceTimersByTimeAsync(65_000);

    expect(attempts(targets[0]).mock.calls.length).toBeGreaterThan(1);
  });

  it("점프 호스트가 쓰는 네트워크가 거부된 것도 안다", async () => {
    mocks.state.hosts = [
      { id: "host-1", kind: "ssh", jumpHostIds: ["bastion"] },
      { id: "bastion", kind: "ssh", tailnetId: "net-1" },
    ];
    failWith(targets[0], REFUSED);

    scheduleReconnect(targets[0]);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);

    expect(attempts(targets[0])).toHaveBeenCalledTimes(1);
  });

  it("횟수를 다 써서 그만둘 때는 횟수를 말한다", async () => {
    const forward = targets[4];
    failWith(forward, null);

    scheduleReconnect(forward);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);

    expect(attempts(forward)).toHaveBeenCalledTimes(10);
    expect(forward.shown()).toBe(t("reconnect.failedBadge", { attempts: 10 }));
  });
});
