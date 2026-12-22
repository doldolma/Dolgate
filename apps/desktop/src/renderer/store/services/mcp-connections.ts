// MCP 가 부탁한 연결 탭을 지켜본다.
//
// 연결 과정은 사람이 호스트를 눌렀을 때와 같고(탭·인증·호스트 키·tailnet), 이 파일은 그 탭을 MCP 에 맞게 다루기만
// 한다.
// - 사람의 입력이 필요해지면(비밀번호·OTP·호스트 키·tailnet·AWS 로그인) 그 탭을 앞으로 꺼낸다. 메인은 그 알림을
//   받고 창을 앞으로 가져온다.
// - 붙으면 탭을 가린다(끊지 않는다 — 메인이 그 연결을 MCP 에 넘긴다). 꺼내 보던 중이면 보던 곳으로 돌아간다.
// - 실패하면 그 탭에 실패 화면을 남기고 MCP 표시를 뗀다(이제 사람의 탭이다). 사용자가 탭을 닫으면 그만둔 것이다.
// - MCP 탭은 사람의 탭이 아니다: 메인이 그만두게 해도 붙었을 때처럼 치우고(보던 화면을 지킨다), 돌아갈 화면은 다른
//   MCP 탭을 가리키지 않는다. 호스트 이름이 비었으면 사람 연결처럼 묻는다(묻는 동안 사람을 기다린다).

import type { McpConnectionWaiting } from "../../../common/external-mcp";
import type { TerminalTab } from "@shared";
import {
  reportMcpConnectionEnded,
  reportMcpConnectionState,
} from "../../services/desktop/external-mcp";
import type { AppState, SessionReturnTarget } from "../types";
import {
  asSessionTabId,
  captureSessionReturnTarget,
  removeSessionFromState,
  resolveSessionReturnTarget,
} from "../utils/workspaces";

type Setter = (
  partial: Partial<AppState> | ((state: AppState) => Partial<AppState>),
) => void;

/** 연결 탭이 사람을 기다리는 이유. 기다리지 않으면 null. */
export function mcpWaitingOf(
  state: Pick<
    AppState,
    | "pendingCredentialRetry"
    | "pendingHostKeyPrompt"
    | "pendingInteractiveAuths"
  >,
  tab: TerminalTab,
): McpConnectionWaiting | null {
  const id = tab.sessionId;
  if (state.pendingCredentialRetry?.sessionId === id)
    return "credentials_required";
  if (state.pendingHostKeyPrompt?.sessionId === id) return "host_key";
  if (
    state.pendingInteractiveAuths.some(
      (auth) => auth.source === "ssh" && auth.sessionId === id,
    )
  )
    return "keyboard_interactive";
  if (tab.status !== "pending" && tab.status !== "connecting") return null;
  const progress = tab.connectionProgress;
  switch (progress?.stage) {
    case "awaiting-credentials":
      return "credentials_required";
    case "awaiting-host-trust":
      return "host_key";
    case "waiting-interactive-auth":
      return "keyboard_interactive";
    case "browser-login":
      return "aws_sso";
    case "tailnet-connecting":
      if (progress.blockingKind !== "none") return "tailnet_login";
      break;
  }
  return progress && progress.blockingKind !== "none" ? "user_input" : null;
}

/**
 * 붙은 MCP 탭을 치운다. 보던 화면은 그대로 둔다 — 앞으로 나와 있던 탭이면 그 전에 보던 화면(returnTo)으로
 * 돌아간다. removeSessionFromState 는 남은 세션 탭이 있으면 그리로 옮기는데(Cmd+W 로 탭을 닫을 때의 규칙),
 * 이 탭은 사람이 닫은 것이 아니라 가리는 것이다.
 */
function hideConnectedTab(
  current: AppState,
  sessionId: string,
  returnTo: SessionReturnTarget | undefined,
): Partial<AppState> {
  const removed = removeSessionFromState(current, sessionId);
  const target =
    current.activeWorkspaceTab === asSessionTabId(sessionId)
      ? (returnTo ?? current.sessionReturnTargets[sessionId])
      : captureSessionReturnTarget(current);
  if (!target) return removed;
  const resolved = resolveSessionReturnTarget(
    {
      activeContainerHostId:
        removed.activeContainerHostId !== undefined
          ? removed.activeContainerHostId
          : current.activeContainerHostId,
      containerTabs: current.containerTabs,
      homeSection: removed.homeSection ?? current.homeSection,
      settingsSection: removed.settingsSection ?? current.settingsSection,
      tabStrip: removed.tabStrip ?? current.tabStrip,
      workspaces: removed.workspaces ?? current.workspaces,
      tmuxGroups: current.tmuxGroups,
    },
    target,
  );
  if (!resolved) return removed;
  return {
    ...removed,
    activeWorkspaceTab: resolved.activeWorkspaceTab,
    ...(resolved.homeSection ? { homeSection: resolved.homeSection } : {}),
    ...(resolved.settingsSection
      ? { settingsSection: resolved.settingsSection }
      : {}),
    ...("activeContainerHostId" in resolved
      ? { activeContainerHostId: resolved.activeContainerHostId ?? null }
      : {}),
  };
}

/**
 * 지켜보는 부탁. 탭은 sessionId 가 바뀌므로(대기 → 실제) 요청 번호로 찾는다. returnTo 는 그 탭이 앞에 없던 마지막
 * 순간에 사람이 보던 화면이다 — 입력을 물을 때 기존 흐름이 탭을 스스로 앞으로 꺼내기도 해서, 꺼낼 때가 아니라
 * 늘 적어 둔다. asked 는 탭을 열기 전에 사용자 이름을 묻고 있다는 뜻이다.
 */
const watched = new Map<
  string,
  {
    waiting: McpConnectionWaiting | null;
    seen: boolean;
    returnTo?: SessionReturnTarget;
    asked?: boolean;
  }
>();

/** 이 창이 맡은 부탁을 지켜보기 시작한다. */
export function watchMcpConnection(requestId: string) {
  if (!watched.has(requestId))
    watched.set(requestId, { waiting: null, seen: false });
}

/** 메인이 그만두게 한 부탁은 더 알리지 않는다. */
export function forgetMcpConnection(requestId: string) {
  watched.delete(requestId);
}

/** 사용자 이름을 넣었다 — 물음이 닫혀도 그만둔 것이 아니다(곧 탭을 연다). */
export function answerMcpUsername(requestId: string) {
  const entry = watched.get(requestId);
  if (entry) entry.asked = false;
}

/**
 * 메인이 그만두게 한 부탁의 탭을 치운다. 사람이 닫은 것이 아니니 붙었을 때 가리는 것과 같이 치운다 — 보던 화면은
 * 그대로 두고(앞에 꺼내 두었으면 보던 곳으로 돌아간다), 닫은 탭 기록에도 넣지 않는다. 세션은 부른 쪽이 끊는다.
 */
export function removeMcpTab(
  current: AppState,
  requestId: string,
): Partial<AppState> {
  const tab = current.tabs.find((item) => item.mcpRequestId === requestId);
  const returnTo = watched.get(requestId)?.returnTo;
  watched.delete(requestId);
  if (!tab) return {};
  if (current.activeWorkspaceTab === asSessionTabId(tab.sessionId))
    resurfaceWaiting();
  return hideConnectedTab(current, tab.sessionId, returnTo);
}

/**
 * 앞에 꺼내 두었던 MCP 탭이 물러났다. 사람을 기다리는 다른 MCP 탭이 남아 있으면 다음 동기화에서 그 탭을 다시 앞으로
 * 꺼낸다 — 보던 곳으로 돌아가 버리면 남은 물음이 뒤에 묻힌다. 그 탭도 끝나면 원래 보던 곳으로 돌아간다.
 */
function resurfaceWaiting() {
  for (const entry of watched.values()) if (entry.waiting) entry.waiting = null;
}

/**
 * 상태가 바뀔 때마다 부른다. 부탁마다 그 탭의 상태를 메인에 알리고, 필요하면 탭을 앞으로 꺼내거나 가린다.
 * 같은 상태로 다시 불러도 아무것도 하지 않는다.
 */
export function syncMcpConnections(state: AppState, set: Setter) {
  for (const [requestId, entry] of watched) {
    const tab = state.tabs.find((item) => item.mcpRequestId === requestId);
    if (!tab) {
      // 탭을 열기 전에 사용자 이름을 묻는 중이다 — 사람을 기다린다(메인이 창을 앞으로 가져온다).
      if (state.pendingMissingUsernamePrompt?.mcpRequestId === requestId) {
        entry.asked = true;
        if (entry.waiting !== "user_input") {
          entry.waiting = "user_input";
          reportMcpConnectionState({ requestId, waiting: "user_input" });
        }
        continue;
      }
      // 있던 탭이 사라졌거나 사용자 이름 물음을 닫았다 — 사용자가 그만뒀다. 아직 만들기 전이면 기다린다.
      if (entry.seen || entry.asked) {
        watched.delete(requestId);
        reportMcpConnectionEnded({ requestId, outcome: "cancelled" });
      }
      continue;
    }
    entry.seen = true;
    const active = state.activeWorkspaceTab;
    if (active !== asSessionTabId(tab.sessionId)) {
      // 다른 MCP 탭이 앞에 나와 있으면 그 탭이 아니라 그 탭이 돌아갈 화면을 적는다 — 서로를 가리키면 원래 보던
      // 화면을 잃는다.
      const front = state.tabs.find(
        (item) =>
          item.mcpRequestId &&
          item.mcpRequestId !== requestId &&
          asSessionTabId(item.sessionId) === active,
      );
      entry.returnTo = front
        ? (watched.get(front.mcpRequestId!)?.returnTo ?? entry.returnTo)
        : captureSessionReturnTarget(state);
    }
    if (tab.status === "connected") {
      // 붙었다. 메인이 이 연결을 MCP 에 넘기고 화면에서 가린다 — 여기서는 끊지 않고 탭만 치운다.
      watched.delete(requestId);
      const sessionId = tab.sessionId;
      const returnTo = entry.returnTo;
      if (active === asSessionTabId(sessionId)) resurfaceWaiting();
      set((current) => hideConnectedTab(current, sessionId, returnTo));
      continue;
    }
    const waiting = mcpWaitingOf(state, tab);
    if (tab.status === "error" && !waiting) {
      // 실패했다. 실패 화면은 그 탭에 남기고(다시 시도·닫기) MCP 표시를 뗀다 — 이제 사람의 탭이다.
      watched.delete(requestId);
      reportMcpConnectionEnded({
        requestId,
        outcome: "failed",
        message: tab.errorMessage,
      });
      set((current) => ({
        tabs: current.tabs.map((item) =>
          item.mcpRequestId === requestId
            ? { ...item, mcpRequestId: undefined }
            : item,
        ),
      }));
      continue;
    }
    if (waiting === entry.waiting) continue;
    entry.waiting = waiting;
    reportMcpConnectionState({ requestId, waiting });
    if (!waiting) continue;
    // 사람이 필요하다 — 그 탭을 앞으로 꺼낸다. 다 되면(붙어서 가리면) 보던 곳으로 돌아간다(returnTo).
    // 실패해서 사람의 탭으로 남으면, 그 탭을 닫을 때도 보던 곳으로 돌아가게 적어 둔다.
    const sessionId = tab.sessionId;
    const returnTo = entry.returnTo;
    set((current) => ({
      ...(current.activeWorkspaceTab === asSessionTabId(sessionId)
        ? {}
        : { activeWorkspaceTab: asSessionTabId(sessionId) }),
      ...(returnTo && !current.sessionReturnTargets[sessionId]
        ? {
            sessionReturnTargets: {
              ...current.sessionReturnTargets,
              [sessionId]: returnTo,
            },
          }
        : {}),
    }));
  }
}
