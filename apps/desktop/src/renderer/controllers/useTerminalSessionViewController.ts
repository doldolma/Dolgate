import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type React from 'react';
import type {
  HostDetectedOs,
  SessionShareSnapshotInput,
  TerminalTab,
} from '@shared';
import { classifyCommandExit } from '@shared';
import type { Terminal } from '@xterm/xterm';
import {
  CONPTY_WINDOWS_PTY,
  createTerminalRuntime,
  type TerminalRuntime,
} from '../lib/terminal-runtime';
import { createTerminalResizeScheduler } from '../components/terminal-resize';
import { consumeKey, isAppShortcut } from '../lib/app-shortcut';
import { isComposingKey } from '../lib/composing-key';
import { getSessionCapabilities } from '../lib/session-capabilities';
import {
  loadScrollbackFromSession,
  registerTerminalHooks,
  saveScrollbackSnapshot,
  writeTerminalNotice,
  takeScrollbackSnapshot,
  unregisterTerminalHooks,
  type TerminalHooks,
} from '../lib/terminal-write-registry';
import {
  clearSessionCwd,
  getSessionCwd,
  markSessionConnected,
  setSessionCwd,
  setSessionLastCommandAt,
} from '../lib/terminal-cwd-registry';
import {
  beginCommandBlock,
  clearCommandBlocks,
  createConptyBlockRealigner,
  getCommandCount,
  finishCommandBlock,
  getCommandBlocks,
  jumpToAdjacentCommandBlock,
  noteContinuationPrompt,
  notePromptCommandStart,
  noteReportedCommand,
  noteScreenErased,
  readBlockOutput,
  type ConptyBlockRealigner,
} from '../lib/terminal-command-blocks';
import { useTerminalBlockOverlay } from './useTerminalBlockOverlay';
import type { TerminalCommandPaletteItem } from '../components/terminal-workspace/TerminalCommandPalette';
import {
  registerTerminalFocus,
  unregisterTerminalFocus,
} from '../lib/terminal-focus-registry';
import { createZmodemController } from '../lib/zmodem/zmodem-controller';
import { createOutputFlowControl, type OutputFlowControl } from '../lib/output-flow-control';
import {
  ackTerminalOutput,
  installTerminalShellIntegration,
  noteTerminalCommandCount,
  reinjectTerminalShellIntegration,
  setTerminalOutputHidden,
  startTerminalOutputFlow,
  stopTerminalOutputFlow,
  writeTerminalBinaryInput,
  tmuxSplitPane,
  tmuxNewWindow,
  tmuxKillPane,
  tmuxDetach,
  tmuxCommand,
} from '../services/desktop/terminal';
import {
  createEmptyCommandBuffer,
} from '../lib/terminal-autocomplete';
import { reinjectShellIntegrationIfSubshell } from '../lib/subshell-reinject';
import {
  isLayoutTransitionActive,
  subscribeToLayoutTransitionEnd,
} from '../lib/layout-transition';
import { redactAiContext } from '../lib/ai-context-redact';
import {
  mapPrefixKey,
  resolveSiblingWindowId,
  tmuxPrefixByteFromKey,
  type TmuxPrefixResolverContext,
} from '../lib/tmux-prefix';
import { saveZmodemDownload } from '../services/desktop/files';
import { appStore } from '../store/appStore';
import {
  clearZmodemAbort,
  registerZmodemAbort,
} from '../store/slices/zmodemSlice';
import type { TerminalSessionPaneProps } from '../components/terminal-workspace/types';
import {
  SESSION_SHARE_CHAT_TOAST_TTL_MS,
  canShareSessionTab,
  didTerminalSessionJustConnect,
  getVisibleSessionShareChatNotifications,
  isConptyHostedTab,
  isPendingConnectionSessionId,
  mergeSessionShareSnapshotKinds,
  resolveConnectionOverlayMessage,
  resolveConnectionOverlayTitle,
  resolveTerminalRuntimeWebglEnabled,
  shouldShowSessionOverlay,
} from '../components/terminal-workspace/terminalSessionHelpers';
import {
  parseCwdFromOsc7,
  useTerminalAutocomplete,
} from './useTerminalAutocomplete';
import type { CommandFinishedInfo } from '../lib/command-notification';
import { t } from '../i18n';

// tmux 윈도우 전환(Ctrl-b n/p/숫자/l): 로컬 뷰를 즉시 전환(selectTmuxWindow)하고
// select-window 도 함께 보낸다. 'last'(l)는 직전 윈도우를 로컬에서 추적하지 않으므로
// last-window 명령으로 서버에 맡기고, 포커스는 %window-pane-changed 가 따라온다.
function dispatchTmuxWindowNav(
  paneSessionId: string,
  pane: { controlSessionId: string; windowId: string },
  context: TmuxPrefixResolverContext,
  target: 'next' | 'prev' | 'last' | number,
): void {
  if (target === 'last') {
    void tmuxCommand(paneSessionId, 'last-window');
    return;
  }
  const state = appStore.getState();
  const groupWorkspaces = state.workspaces.filter(
    (w) => w.tmux?.controlSessionId === pane.controlSessionId,
  );
  const targetWorkspace =
    typeof target === 'number'
      ? groupWorkspaces.find((w) => w.tmux?.index === target)
      : (() => {
          const windowId = resolveSiblingWindowId(
            context.orderedWindowIds,
            pane.windowId,
            target === 'next' ? 1 : -1,
          );
          return windowId
            ? groupWorkspaces.find((w) => w.tmux?.windowId === windowId)
            : undefined;
        })();
  if (targetWorkspace) {
    state.selectTmuxWindow(targetWorkspace.id);
  }
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }

  return /mac/i.test(navigator.userAgent) || /mac/i.test(navigator.platform);
}

function isWindowsPlatform(): boolean {
  if (typeof navigator === 'undefined') {
    return false;
  }

  return /^win/i.test(navigator.platform);
}

function debugSessionShareRenderer(
  message: string,
  payload?: Record<string, unknown>,
): void {
  if (!import.meta.env.DEV) {
    return;
  }

  if (payload) {
    console.debug(`[session-share] ${message}`, payload);
    return;
  }

  console.debug(`[session-share] ${message}`);
}

function hasE2ETerminalHook(): boolean {
  return Boolean((window as Window & { __dolsshE2E?: unknown }).__dolsshE2E);
}

function publishTerminalE2EState(
  sessionId: string,
  state: Record<string, unknown> | null,
): void {
  if (!hasE2ETerminalHook()) {
    return;
  }

  window.dispatchEvent(
    new CustomEvent('dolssh:e2e-terminal-state', {
      detail: {
        sessionId,
        state,
      },
    }),
  );
}

export function useTerminalSessionViewController({
  sessionId,
  title,
  visible,
  active,
  viewActivationKey,
  layoutKey,
  appearance,
  terminalWebglEnabled,
  terminalAutocompleteEnabled,
  tmuxPrefixKey,
  tmuxCell,
  interactiveAuth,
  onFocus,
  onStartSessionShare,
  onUpdateSessionShareSnapshot,
  onSetSessionShareInputEnabled,
  onStopSessionShare,
  onOpenSessionShareChatWindow,
  onSendInput,
  onSendBinaryInput,
  host,
  tab,
  sessionShareChatNotifications,
  onDismissSessionShareChatNotification,
  onRespondInteractiveAuth,
  onReopenInteractiveAuthUrl,
  onClearPendingInteractiveAuth,
  onSessionData,
  onResizeSession,
  snippets,
  onCommandFinished,
}: TerminalSessionPaneProps & {
  snippets?: readonly { label: string; command: string; keyword?: string | null }[];
  onCommandFinished?: (info: CommandFinishedInfo) => void;
}) {
  // 재연결로 sessionId가 바뀌어도 불변인 안정 식별자. 터미널(xterm) 인스턴스 생성/해제를
  // 이 값에 묶어, 재연결 시 dispose/recreate 없이 스크롤백을 보존한다(입력·resize·데이터
  // 구독은 계속 sessionId 기준으로 동작 — liveSessionIdRef/데이터 구독 effect 참고).
  const stableId = tab?.stableId ?? sessionId;
  const sessionCapabilities = getSessionCapabilities(tab);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const runtimeRef = useRef<TerminalRuntime | null>(null);
  const resizeSchedulerRef = useRef<ReturnType<
    typeof createTerminalResizeScheduler
  > | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const sharePopoverRef = useRef<HTMLDivElement | null>(null);
  const previousSessionStatusRef = useRef<TerminalTab['status'] | null>(null);
  const liveSessionIdRef = useRef(sessionId);
  const liveSessionStatusRef = useRef<TerminalTab['status'] | null>(
    tab?.status ?? null,
  );
  const liveSessionShareStatusRef = useRef(
    tab?.sessionShare?.status ?? 'inactive',
  );
  const liveAppearanceRef = useRef(appearance);
  const liveOnFocusRef = useRef(onFocus);
  const liveUpdateSessionShareSnapshotRef = useRef(onUpdateSessionShareSnapshot);
  const liveOnSendInputRef = useRef(onSendInput);
  const liveOnSendBinaryInputRef = useRef(onSendBinaryInput);
  const liveOnResizeSessionRef = useRef(onResizeSession);
  // tmux prefix(Ctrl-b) 상태머신. control mode pane + 토글 on 일 때만 동작한다.
  // tab.tmux 정보(controlSessionId/windowId)와 토글 값을 live ref 로 들고, onData 에서
  // prefix 다음 키 한 개를 가로채 네이티브 tmux 동작으로 매핑한다.
  const liveTmuxPaneRef = useRef(tab?.tmux ?? null);
  const liveTmuxPrefixByteRef = useRef(tmuxPrefixByteFromKey(tmuxPrefixKey));
  const tmuxPrefixArmedRef = useRef(false);
  // onData(터미널 init effect) 에서 최신 핸들러를 쓰기 위한 live ref. 초기값은 no-op.
  const liveHandleTmuxPrefixInputRef = useRef<(data: string) => boolean>(
    () => false,
  );
  const liveHasOutputRef = useRef(tab?.hasReceivedOutput ?? false);
  // tmux control mode pane 여부 + tmux 레이아웃 칸 수. pane 의 xterm 을 컨테이너에 fit 하지
  // 않고 이 칸 수로 고정해 tmux pane 크기와 1:1 일치시킨다(분할 셰이크 제거). 개별 resize
  // 보고도 막는다(워크스페이스가 control-client total 을 1회 보고).
  const liveIsTmuxPaneRef = useRef(Boolean(tab?.tmux));
  const liveTmuxCellRef = useRef<{ cols: number; rows: number } | null>(
    tmuxCell ?? null,
  );
  // 출력이 Windows ConPTY 를 거쳐 오는가. xterm 을 만들 때 windowsPty 를 정하고, 리사이즈 뒤
  // ConPTY 가 다시 그린 화면에 명령 블록 위치를 맞출지 정한다(isConptyHostedTab).
  const conptyHosted = isConptyHostedTab(tab, isWindowsPlatform());
  const liveConptyHostedRef = useRef(conptyHosted);
  // xterm 이 생기기 전에 도착한 출력. tmux pane 은 레이아웃을 알기 전엔 xterm 을 만들지 않는데,
  // 백로그(재연결 복원 포함)는 구독 즉시 흘러오므로 그 사이 온 바이트를 여기 들고 있다.
  const pendingWritesRef = useRef<Uint8Array[]>([]);
  // 지금 구독 중인 세션의 출력 흐름 제어. 런타임은 재연결(sessionId 변경)을 넘어 살아남으므로, 런타임의
  // "쓰기 끝남" 알림은 이 ref 로 그때의 세션에 닿는다.
  const outputFlowRef = useRef<OutputFlowControl | null>(null);
  const shareSnapshotDirtyRef = useRef(false);
  const pendingShareSnapshotKindRef =
    useRef<SessionShareSnapshotInput['kind'] | null>(null);
  const shareSnapshotInFlightRef = useRef(false);
  const chatNotificationTimeoutsRef = useRef<Map<string, number>>(new Map());
  const e2eTerminalHookEnabledRef = useRef(hasE2ETerminalHook());
  const [promptResponses, setPromptResponses] = useState<string[]>([]);
  /**
   * 칸별로 "저장된 비밀번호를 쓴다" 표시.
   *
   * 비밀번호 값은 렌더러로 내려오지 않는다. 어느 칸에 넣을지는 **사용자가** 버튼으로 지목하고,
   * 우리는 그 인덱스만 코어에 넘긴다 — 라벨을 해석해 우리가 고르면, 서버가 `Password:` 라고 써 놓고
   * 두 번째 요소를 묻는 경우에 비밀번호를 그 칸으로 보낸다.
   */
  const [storedPasswordPrompts, setStoredPasswordPrompts] = useState<boolean[]>(
    [],
  );
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [sharePopoverOpen, setSharePopoverOpen] = useState(false);
  const [shareCopyStatus, setShareCopyStatus] = useState<string | null>(null);
  const [terminalInitError, setTerminalInitError] = useState<string | null>(
    null,
  );
  const [autocompleteAnchor, setAutocompleteAnchor] = useState({
    left: 8,
    top: 32,
    openAbove: false,
  });
  const [terminalAlternateScreen, setTerminalAlternateScreen] = useState(false);

  /**
   * 연결이 살아 있을 때만 입력을 보낸다. 끊겼거나 재연결 중이면 조용히 버린다 —
   * 죽은 세션 id 로 쓰면 IPC 가 거부만 하고 사용자에겐 아무 반응도 없다.
   */
  const sendInputIfConnected = useCallback((data: string) => {
    const currentSessionId = liveSessionIdRef.current;
    const currentStatus = liveSessionStatusRef.current;
    if (
      isPendingConnectionSessionId(currentSessionId) ||
      currentStatus === 'pending' ||
      currentStatus === 'error' ||
      currentStatus === 'disconnecting' ||
      currentStatus === 'closed'
    ) {
      return;
    }
    liveOnSendInputRef.current?.(currentSessionId, data);
  }, []);

  const sendAutocompleteInput = sendInputIfConnected;

  // 같은 control 세션의 window id 목록을 tabStrip(워크스페이스 탭) 순서대로 모은다.
  // n/p(다음/이전 window) 전환의 순서 기준이다.
  const resolveTmuxWindowOrder = useCallback(
    (controlSessionId: string): string[] => {
      // tmux 윈도우는 top-level tabStrip 이 아니라 그룹 안의 workspace 들이다.
      // controlSessionId 로 묶어 tmux index 순으로 정렬해 윈도우 id 순서를 만든다(n/p 전환).
      const state = appStore.getState();
      return state.workspaces
        .filter(
          (w) => w.tmux?.controlSessionId === controlSessionId && w.tmux.windowId,
        )
        .slice()
        .sort((a, b) => (a.tmux?.index ?? 0) - (b.tmux?.index ?? 0))
        .map((w) => w.tmux!.windowId);
    },
    [],
  );

  // prefix(Ctrl-b) 직후 키를 네이티브 tmux 동작으로 실행한다. control 명령은 pane 의
  // 가상 sessionId 로 보내며(Go 가 controlSessionId 로 라우팅), passthrough 면 그대로 send-keys 한다.
  const dispatchTmuxPrefixData = useCallback(
    (data: string): boolean => {
      const pane = liveTmuxPaneRef.current;
      if (!pane) {
        return false;
      }
      const paneSessionId = liveSessionIdRef.current;
      const context: TmuxPrefixResolverContext = {
        orderedWindowIds: resolveTmuxWindowOrder(pane.controlSessionId),
        currentWindowId: pane.windowId,
        currentPaneId: pane.paneId,
        prefixByte: liveTmuxPrefixByteRef.current,
      };
      const mapped = mapPrefixKey(data, context);
      if (!mapped) {
        return false;
      }
      const { action } = mapped;
      switch (action.kind) {
        case 'newWindow':
          void tmuxNewWindow(paneSessionId);
          break;
        case 'splitPane':
          void tmuxSplitPane(paneSessionId, action.direction);
          break;
        case 'command':
          // 타깃까지 포함한 완전한 tmux 명령(select-pane/resize-pane/...)을 그대로 보낸다.
          void tmuxCommand(paneSessionId, action.command);
          break;
        case 'windowNav':
          dispatchTmuxWindowNav(paneSessionId, pane, context, action.target);
          break;
        case 'prompt': {
          // 텍스트 입력이 필요한 명령(rename/명령 프롬프트) → 하단 입력 오버레이를 연다.
          const state = appStore.getState();
          const currentName =
            action.mode === 'rename-window'
              ? (state.workspaces.find(
                  (w) =>
                    w.tmux?.controlSessionId === pane.controlSessionId &&
                    w.tmux?.windowId === pane.windowId,
                )?.tmux?.name ?? '')
              : '';
          state.openTmuxCommandPrompt({
            sessionId: paneSessionId,
            mode: action.mode,
            windowId:
              action.mode === 'rename-window' ? pane.windowId : undefined,
            initialValue: currentName,
          });
          break;
        }
        case 'killWindow': {
          const state = appStore.getState();
          const ws = state.workspaces.find(
            (w) =>
              w.tmux?.controlSessionId === pane.controlSessionId &&
              w.tmux?.windowId === pane.windowId,
          );
          if (ws) {
            void state.closeWorkspace(ws.id);
          }
          break;
        }
        case 'detach': {
          // 탭 × detach 와 동일한 정리 경로(로컬 그룹/워크스페이스 제거 + 탭 전환)를 탄다.
          // raw tmuxDetach 만 보내면 control 채널은 끊겨도 UI 가 죽은 pane 을 남겨 화면이 멈춘다.
          const state = appStore.getState();
          const ws = state.workspaces.find(
            (w) => w.tmux?.controlSessionId === pane.controlSessionId,
          );
          if (ws) {
            void state.detachTmuxWorkspace(ws.id);
          } else {
            void tmuxDetach(paneSessionId);
          }
          break;
        }
        case 'killPane':
          void tmuxKillPane(paneSessionId);
          break;
        case 'passthrough':
          // 미매핑 키나 리터럴 Ctrl-b 는 그대로 send-keys 로 전달한다.
          sendAutocompleteInput(action.data);
          break;
      }
      // 첫 문자만 소비했고 뒤에 더 있으면(붙여넣기 등) 일반 입력으로 다시 처리한다.
      const rest = data.slice(mapped.consumed);
      if (rest.length > 0) {
        liveAutocompleteInputRef.current(rest);
      }
      return true;
    },
    [resolveTmuxWindowOrder, sendAutocompleteInput],
  );

  // onData 진입점. tmux prefix 토글이 켜진 control mode pane 에서 Ctrl-b 시퀀스를
  // 가로채 네이티브 동작으로 매핑하고, 그 외에는 false 를 돌려 평소 경로로 흘린다.
  const handleTmuxPrefixInput = useCallback(
    (data: string): boolean => {
      if (!liveTmuxPaneRef.current || data.length === 0) {
        tmuxPrefixArmedRef.current = false;
        return false;
      }
      if (tmuxPrefixArmedRef.current) {
        tmuxPrefixArmedRef.current = false;
        return dispatchTmuxPrefixData(data);
      }
      const prefixByte = liveTmuxPrefixByteRef.current;
      if (data === prefixByte) {
        // prefix 단독 청크 → arm 하고 키 입력을 보류한다(다음 청크에서 매핑).
        tmuxPrefixArmedRef.current = true;
        return true;
      }
      const prefixIndex = data.indexOf(prefixByte);
      if (prefixIndex < 0) {
        return false;
      }
      // 한 청크 안에 Ctrl-b 와 다음 키가 함께 온 경우(빠른 타이핑/붙여넣기). 앞부분은
      // 평소대로 보내고, Ctrl-b 다음 키부터 매핑한다.
      const before = data.slice(0, prefixIndex);
      const after = data.slice(prefixIndex + 1);
      if (before.length > 0) {
        liveAutocompleteInputRef.current(before);
      }
      if (after.length === 0) {
        tmuxPrefixArmedRef.current = true;
        return true;
      }
      dispatchTmuxPrefixData(after);
      return true;
    },
    [dispatchTmuxPrefixData],
  );

  useEffect(() => {
    liveHandleTmuxPrefixInputRef.current = handleTmuxPrefixInput;
  }, [handleTmuxPrefixInput]);

  /**
   * 감지한 OS 를 호스트 레코드에 남긴다(아이콘용).
   *
   * 호스트가 없는 세션(로컬 터미널)에서는 쓸 데가 없고, 컨테이너 세션에서는 잡히는 것이 그
   * 이미지의 OS 라 호스트를 잘못 표시하게 된다 — 둘 다 건너뛴다.
   */
  const recordHostOs = useCallback(
    (detectedOs: HostDetectedOs) => {
      const hostId = host?.id;
      // 판정은 탭의 containerId 로 한다. 예전 조건(`shellKind === 'container-exec'`)은 코어가
      // 그 값을 보내지 않아 한 번도 참이 아니었고, 그래서 컨테이너 셸에서 잡힌 **이미지의 OS** 가
      // 호스트 레코드에 그대로 저장돼 호스트 아이콘이 틀어졌다.
      if (!hostId || tab?.containerId) {
        return;
      }
      void appStore.getState().setHostDetectedOs(hostId, detectedOs);
    },
    [host?.id, tab?.containerId],
  );

  const autocomplete = useTerminalAutocomplete({
    sessionId,
    enabled:
      terminalAutocompleteEnabled &&
      host?.kind !== 'serial' &&
      tab?.shellKind !== 'aws-ecs-exec',
    connected: tab?.status === 'connected',
    // AWS SSM도 Go manager가 연결 직후 shell integration을 1회 설치하고,
    // autocomplete probe는 첫 OSC 133 prompt marker 이후에만 보내므로 eager prepare가 안전하다.
    lazyPrepare: false,
    sendInput: sendAutocompleteInput,
    snippets,
    onCommandFinished,
    onHostOsDetected: recordHostOs,
  });
  const liveAutocompleteInputRef = useRef(autocomplete.handleInput);
  const liveAutocompleteVisibleRef = useRef(false);
  const liveAutocompleteShellMarkerRef = useRef(autocomplete.handleShellMarker);
  const liveAutocompleteCwdRef = useRef(autocomplete.handleCwd);
  // 서브셸 진입 감지용 명령줄 버퍼. autocomplete 훅과 독립적으로(설정 off 여도) 실행돼
  // 사용자가 방금 실행한 명령을 재구성한다. \r 마다 리셋되므로 세션 간 오염은 없다.

  useEffect(() => {
    liveAutocompleteInputRef.current = terminalAlternateScreen
      ? sendAutocompleteInput
      : autocomplete.handleInput;
    liveAutocompleteVisibleRef.current =
      !terminalAlternateScreen && autocomplete.suggestions.length > 0;
    liveAutocompleteShellMarkerRef.current = autocomplete.handleShellMarker;
    liveAutocompleteCwdRef.current = autocomplete.handleCwd;
  }, [
    autocomplete.handleCwd,
    autocomplete.handleInput,
    autocomplete.handleShellMarker,
    autocomplete.suggestions.length,
    sendAutocompleteInput,
    terminalAlternateScreen,
  ]);

  // 셸 통합(OSC 7 cwd / OSC 133)은 평소 autocomplete prepare 안에서 설치되지만,
  // autocomplete를 꺼도 파일 드롭 업로드의 cwd 인식·명령 알림이 동작하도록,
  // 실제 SSH 연결 세션에서는 probe 없는 전용 경로로
  // 한 번 보장한다. autocomplete가 켜져 있으면 그 훅이 이미 설치하므로 생략한다.
  const shellIntegrationEnsuredRef = useRef(false);
  const shellIntegrationSessionRef = useRef(sessionId);
  useEffect(() => {
    if (shellIntegrationSessionRef.current !== sessionId) {
      shellIntegrationSessionRef.current = sessionId;
      shellIntegrationEnsuredRef.current = false;
    }
    if (tab?.status !== 'connected') {
      shellIntegrationEnsuredRef.current = false;
      return;
    }
    // control mode tmux pane(가상 세션)은 자동완성 prepare 경로가 OSC 133 통합을 깔아주지
    // 않는다. 명시적으로 1회 설치해 pane 셸에서도 마커가 흐르게 한다(→ integrationReady →
    // 자동완성 동작). 설치 명령의 에코는 Go(tmux Manager)의 pane 핸드셰이크가 숨긴다.
    if (tab?.tmux) {
      if (shellIntegrationEnsuredRef.current) {
        return;
      }
      shellIntegrationEnsuredRef.current = true;
      void installTerminalShellIntegration(sessionId).catch(() => undefined);
      return;
    }
    const autocompleteActive =
      terminalAutocompleteEnabled &&
      host?.kind !== 'serial' &&
      tab?.shellKind !== 'aws-ecs-exec';
    // 실제 SSH 채널이 없는 SSM 셸 폴백에서는 설치하지 않는다.
    // (코어도 같은 판단으로 거절하지만, 되지도 않을 설치를 요청할 이유가 없다.)
    if (
      autocompleteActive ||
      !sessionCapabilities.shellIntegration ||
      shellIntegrationEnsuredRef.current
    ) {
      return;
    }
    shellIntegrationEnsuredRef.current = true;
    void installTerminalShellIntegration(sessionId).catch(() => undefined);
  }, [
    host?.kind,
    sessionId,
    tab?.shellKind,
    tab?.status,
    tab?.tmux,
    terminalAutocompleteEnabled,
    sessionCapabilities.shellIntegration,
  ]);

  useEffect(() => {
    if (!interactiveAuth || interactiveAuth.sessionId !== sessionId) {
      setPromptResponses([]);
      setStoredPasswordPrompts([]);
      return;
    }

    setPromptResponses(interactiveAuth.prompts.map(() => ''));
    setStoredPasswordPrompts(interactiveAuth.prompts.map(() => false));
  }, [interactiveAuth, sessionId]);

  // 인증을 묻는 동안 커서는 그 카드의 것이다.
  const isAnsweringAuthRef = useRef(false);
  useEffect(() => {
    isAnsweringAuthRef.current = Boolean(interactiveAuth?.prompts.length);
  }, [interactiveAuth]);

  useEffect(() => {
    setTerminalInitError(null);
    setSearchOpen(false);
    setSearchQuery('');
    previousSessionStatusRef.current = null;
  }, [sessionId]);

  const liveSourceLabelRef = useRef('');
  useEffect(() => {
    liveSessionIdRef.current = sessionId;
    liveSessionStatusRef.current = tab?.status ?? null;
    liveSessionShareStatusRef.current = tab?.sessionShare?.status ?? 'inactive';
    liveSourceLabelRef.current = host?.label ?? title;
    // 연결 경과시간 표시용: 처음 connected 된 시각을 1회 기록(hover 카드가 동기 조회).
    if (tab?.status === 'connected') {
      markSessionConnected(sessionId);
    }
  }, [host?.label, sessionId, tab?.sessionShare?.status, tab?.status, title]);

  /**
   * 서버 배너를 찍어 둔 화면을 연결이 되면 지운다.
   *
   * 배너는 "이 주소에서 승인하라"처럼 **연결되기 전에** 할 일을 알리는 글이다. 승인이 끝나 셸이
   * 열리면 그 글은 역할을 다했고, 그대로 남기면 프롬프트가 안내문 아래에서 시작해 스크롤백이
   * 어긋난 것처럼 보인다.
   *
   * 한 번만 지운다 — 재렌더마다 지우면 셸이 이미 그린 화면을 날린다.
   */
  const bannerClearedRef = useRef(false);
  useEffect(() => {
    if (tab?.status !== 'connected' || tab?.serverBannerShown !== true) {
      return;
    }
    if (bannerClearedRef.current) {
      return;
    }
    bannerClearedRef.current = true;
    // 화면 + 스크롤백을 지우고 커서를 원점으로. 셸 통합(OSC 133)은 코어 쪽 필터가 담당하므로
    // 이 쓰기와 무관하다.
    writeTerminalNotice(stableId, '\x1b[2J\x1b[3J\x1b[H');
  }, [stableId, tab?.serverBannerShown, tab?.status]);

  useEffect(() => {
    liveAppearanceRef.current = appearance;
  }, [appearance]);

  useEffect(() => {
    liveOnFocusRef.current = onFocus;
  }, [onFocus]);

  useEffect(() => {
    liveUpdateSessionShareSnapshotRef.current = onUpdateSessionShareSnapshot;
  }, [onUpdateSessionShareSnapshot]);

  useEffect(() => {
    liveOnSendInputRef.current = onSendInput;
  }, [onSendInput]);

  useEffect(() => {
    liveOnSendBinaryInputRef.current = onSendBinaryInput;
  }, [onSendBinaryInput]);

  useEffect(() => {
    liveTmuxPaneRef.current = tab?.tmux ?? null;
    liveIsTmuxPaneRef.current = Boolean(tab?.tmux);
    liveTmuxPrefixByteRef.current = tmuxPrefixByteFromKey(tmuxPrefixKey);
    // pane/세션이 바뀌면 미완 prefix 상태는 폐기한다(다른 pane 으로 키가 새지 않도록).
    tmuxPrefixArmedRef.current = false;
  }, [tab?.tmux, tmuxPrefixKey, sessionId]);

  // 만든 뒤에 바뀐 경우만 xterm 에 반영한다 — 만들 때는 createTerminalRuntime 이 넣는다.
  useEffect(() => {
    if (liveConptyHostedRef.current === conptyHosted) {
      return;
    }
    liveConptyHostedRef.current = conptyHosted;
    runtimeRef.current?.setWindowsPty(conptyHosted ? CONPTY_WINDOWS_PTY : undefined);
  }, [conptyHosted]);

  // tmux 레이아웃 칸 수가 바뀌면(분할/리사이즈로 %layout-change) xterm 을 그 크기로 다시 고정한다.
  //
  // **스케줄러를 기다리지 않고 즉시 적용한다.** 원격 출력(%output)은 xterm 에 곧바로 쓰이는데 격자
  // 변경만 스케줄러(rAF 두 번 + 드래그 중이면 100ms 정착)를 거치면, 그 사이에 도착한 재그리기가 옛
  // 격자에 들어간다. **pane 을 넓힐 때** 그것이 치명적이다 — 새 폭으로 그려진 줄이 아직 좁은 격자에서
  // 감기며 행이 늘어나 화면이 위로 밀리고, 뒤늦게 격자를 넓혀도 감긴 줄은 돌아오지 않는다(vi 는 스스로
  // 다시 그리지 않는다). 실측: pane 을 44→52 로 넓히면 +50ms 시점에 tmux 는 52, xterm 은 아직 44 였고
  // 첫 줄이 스크롤로 사라졌다. 줄일 때는 감김이 없어 무사해서 "특정 크기에서만" 깨지는 것처럼 보였다.
  //
  // 여기서 재는 것은 없다(칸 수는 tmux 가 준 값 그대로다). 그래서 컨테이너 fit 처럼 미룰 이유가 없다.
  // 숨겨진 pane 은 건드리지 않는다 — 측정 불가 상태의 렌더러에 resize 를 강제하면 크래시한다(fit 주석).
  useEffect(() => {
    liveTmuxCellRef.current = tmuxCell ?? null;
    if (!tmuxCell) {
      return;
    }
    const terminal = terminalRef.current;
    const element = containerRef.current;
    if (
      terminal &&
      element &&
      element.clientWidth > 0 &&
      element.clientHeight > 0 &&
      (terminal.cols !== tmuxCell.cols || terminal.rows !== tmuxCell.rows)
    ) {
      terminal.resize(tmuxCell.cols, tmuxCell.rows);
    }
    // 스케줄러에도 알려 뒤따르는 뷰포트 갱신·공유 스냅샷 등이 돌게 한다(크기가 같으면 스스로 접는다).
    resizeSchedulerRef.current?.request();
  }, [tmuxCell?.cols, tmuxCell?.rows]);

  // 세션이 붙었거나 세션 id 가 바뀌면 크기를 한 번 다시 보낸다.
  //
  // 보내는 대상이 바뀌었는데 스케줄러는 그것을 모르기 때문이다. 연결 전 보고는 pending 세션 id
  // 로 가고(updatePendingConnectionSize), 붙은 뒤에는 실제 id 로 가야 하는데, 스케줄러는 마지막
  // 으로 보낸 **크기**만 기억한다(lastSentSize) — 크기가 그대로면 새 id 로는 한 번도 보내지 않는다.
  //
  // 실제로 이렇게 깨졌다: 로컬 터미널이 씨앗 크기(120x32)로 열린 뒤 아무도 정정하지 않아,
  // PowerShell 은 120 칸 기준으로 줄바꿈·커서를 계산하는데 화면은 그보다 넓어서 새 출력이 옛
  // 내용을 덮어썼다. 창을 한 번 조절하면 크기가 달라져 보고가 나가고 정상으로 돌아왔다.
  //
  // 재연결(같은 pane, 새 세션 id)도 같은 구멍이라 id 도 함께 본다.
  useEffect(() => {
    if (tab?.status !== 'connected') {
      return;
    }
    resizeSchedulerRef.current?.reset();
    resizeSchedulerRef.current?.request();
  }, [tab?.status, sessionId]);

  useEffect(() => {
    liveOnResizeSessionRef.current = onResizeSession;
  }, [onResizeSession]);

  useEffect(() => {
    liveHasOutputRef.current = tab?.hasReceivedOutput ?? false;
  }, [tab?.hasReceivedOutput]);

  useEffect(() => {
    setSharePopoverOpen(false);
    setShareCopyStatus(null);
    shareSnapshotDirtyRef.current = false;
    pendingShareSnapshotKindRef.current = null;
    shareSnapshotInFlightRef.current = false;

    for (const timeoutId of chatNotificationTimeoutsRef.current.values()) {
      window.clearTimeout(timeoutId);
    }
    chatNotificationTimeoutsRef.current.clear();
  }, [sessionId]);

  useEffect(
    () => () => {
      for (const timeoutId of chatNotificationTimeoutsRef.current.values()) {
        window.clearTimeout(timeoutId);
      }
      chatNotificationTimeoutsRef.current.clear();
    },
    [],
  );

  useEffect(() => {
    const activeNotificationIds = new Set(
      sessionShareChatNotifications.map((notification) => notification.id),
    );

    for (const notification of sessionShareChatNotifications) {
      if (chatNotificationTimeoutsRef.current.has(notification.id)) {
        continue;
      }

      const timeoutId = window.setTimeout(() => {
        chatNotificationTimeoutsRef.current.delete(notification.id);
        onDismissSessionShareChatNotification(sessionId, notification.id);
      }, SESSION_SHARE_CHAT_TOAST_TTL_MS);
      chatNotificationTimeoutsRef.current.set(notification.id, timeoutId);
    }

    for (const [notificationId, timeoutId] of chatNotificationTimeoutsRef.current.entries()) {
      if (activeNotificationIds.has(notificationId)) {
        continue;
      }

      window.clearTimeout(timeoutId);
      chatNotificationTimeoutsRef.current.delete(notificationId);
    }
  }, [
    onDismissSessionShareChatNotification,
    sessionId,
    sessionShareChatNotifications,
  ]);

  useEffect(() => {
    if (tab?.sessionShare?.status === 'active') {
      return;
    }

    shareSnapshotDirtyRef.current = false;
    pendingShareSnapshotKindRef.current = null;
    shareSnapshotInFlightRef.current = false;
  }, [tab?.sessionShare?.status]);

  useEffect(() => {
    if (!sharePopoverOpen) {
      return;
    }

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (sharePopoverRef.current?.contains(target)) {
        return;
      }
      setSharePopoverOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSharePopoverOpen(false);
      }
    };

    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [sharePopoverOpen]);

  const refreshViewport = useCallback(() => {
    const terminal = terminalRef.current;
    if (!terminal || terminal.rows <= 0) {
      return;
    }
    terminal.refresh(0, terminal.rows - 1);
  }, []);

  const publishCurrentTerminalE2EState = useCallback(() => {
    if (!hasE2ETerminalHook()) {
      return;
    }

    const runtime = runtimeRef.current;
    if (!runtime) {
      publishTerminalE2EState(liveSessionIdRef.current, null);
      return;
    }

    publishTerminalE2EState(liveSessionIdRef.current, {
      snapshot: runtime.captureSnapshot(),
      cols: runtime.terminal.cols,
      rows: runtime.terminal.rows,
      hasOutput: liveHasOutputRef.current,
    });
  }, []);

  const captureShareSnapshot = useCallback(() => {
    const runtime = runtimeRef.current;
    const container = containerRef.current;
    if (!runtime || !container) {
      return null;
    }

    const bounds = container.getBoundingClientRect();
    const viewportWidth = Math.max(0, Math.floor(bounds.width));
    const viewportHeight = Math.max(0, Math.floor(bounds.height));

    return {
      snapshot: runtime.captureSnapshot(),
      cols: runtime.terminal.cols,
      rows: runtime.terminal.rows,
      terminalAppearance: {
        fontFamily: liveAppearanceRef.current.fontFamily,
        fontSize: liveAppearanceRef.current.fontSize,
        lineHeight: liveAppearanceRef.current.lineHeight,
        letterSpacing: liveAppearanceRef.current.letterSpacing,
      },
      viewportPx:
        viewportWidth > 0 && viewportHeight > 0
          ? {
              width: viewportWidth,
              height: viewportHeight,
            }
          : null,
    };
  }, []);

  // 훅 등록은 effect 안에서 한 번만 하므로, 최신 캡처 함수를 ref 로 물려 준다(닫힌 값이 굳지
  // 않게).
  const captureShareSnapshotRef = useRef(captureShareSnapshot);
  useEffect(() => {
    captureShareSnapshotRef.current = captureShareSnapshot;
  }, [captureShareSnapshot]);

  const flushRequestedShareSnapshot = useCallback(async () => {
    const runtime = runtimeRef.current;
    const updateSnapshot = liveUpdateSessionShareSnapshotRef.current;
    const kind = pendingShareSnapshotKindRef.current;

    if (
      !runtime ||
      !updateSnapshot ||
      !kind ||
      liveSessionShareStatusRef.current !== 'active'
    ) {
      return;
    }

    if (kind === 'refresh' && !shareSnapshotDirtyRef.current) {
      pendingShareSnapshotKindRef.current = null;
      return;
    }

    pendingShareSnapshotKindRef.current = null;
    shareSnapshotInFlightRef.current = true;
    debugSessionShareRenderer('snapshot flushed', {
      sessionId: liveSessionIdRef.current,
      kind,
    });

    const payload = captureShareSnapshot();
    try {
      if (!payload) {
        return;
      }

      shareSnapshotDirtyRef.current = false;
      await updateSnapshot({
        sessionId: liveSessionIdRef.current,
        ...payload,
        kind,
      });
    } finally {
      shareSnapshotInFlightRef.current = false;
      if (pendingShareSnapshotKindRef.current) {
        runtime.scheduleAfterWriteDrain(() => {
          debugSessionShareRenderer('owner runtime write drain reached', {
            sessionId: liveSessionIdRef.current,
            kind: pendingShareSnapshotKindRef.current,
          });
          if (shareSnapshotInFlightRef.current) {
            return;
          }
          void flushRequestedShareSnapshot();
        });
      }
    }
  }, [captureShareSnapshot]);

  const requestShareSnapshot = useCallback(
    (kind: 'refresh' | 'resync' = 'refresh') => {
      if (liveSessionShareStatusRef.current !== 'active') {
        return;
      }

      if (kind === 'refresh' && !shareSnapshotDirtyRef.current) {
        return;
      }

      pendingShareSnapshotKindRef.current = mergeSessionShareSnapshotKinds(
        pendingShareSnapshotKindRef.current,
        kind,
      );
      debugSessionShareRenderer('snapshot requested', {
        sessionId: liveSessionIdRef.current,
        kind: pendingShareSnapshotKindRef.current,
      });

      runtimeRef.current?.scheduleAfterWriteDrain(() => {
        debugSessionShareRenderer('owner runtime write drain reached', {
          sessionId: liveSessionIdRef.current,
          kind: pendingShareSnapshotKindRef.current,
        });
        if (shareSnapshotInFlightRef.current) {
          return;
        }
        void flushRequestedShareSnapshot();
      });
    },
    [flushRequestedShareSnapshot],
  );

  // tmux pane 은 tmux 가 레이아웃 칸 수를 알려주기 전에는 xterm 을 만들지 않는다.
  //
  // 새 attach 에서는 pane 이 %layout-change 보다 **먼저** 마운트된다. 그때 만들면 xterm.js 기본
  // 80x24 이고, 재연결 복원 바이트(백로그)는 마운트 즉시 그 위에 재생된다 — 대체화면(vi·htop)은
  // 스크롤백이 없어 24행을 넘은 줄이 영영 사라지고, 뒤에 셀 크기로 늘려도 돌아오지 않는다
  // (실기기: vi 1행이 `~`, 위쪽 절반 소실). 칸 수를 알 때 만들면 처음부터 제 크기다. 이것은
  // "기억"이 아니다 — 값은 지금 도착한 레이아웃이고 어디에도 저장하지 않는다.
  //
  // deps 에는 값이 아니라 **알게 됐다는 사실**(boolean)만 넣는다. 셀 값을 넣으면 이후 분할·리사이즈
  // 때마다 effect 가 다시 돌아 xterm 을 지우고 새로 만든다(스크롤백 소실).
  const tmuxCellKnown = !tab?.tmux || Boolean(tmuxCell);
  // **한 번 알게 되면 되돌리지 않는다(latch).**
  //
  // tmuxCell 은 활성 창의 레이아웃에서만 온다(TerminalWorkspace 의 tmuxCellBySessionId). 그래서 창을
  // 전환해 이 pane 이 숨는 순간 tmuxCell 이 undefined 가 되고, 위 boolean 을 그대로 아래 effect 의
  // dep 으로 쓰면 그때 cleanup 이 돌아 **xterm 을 없앤다**. tmux pane 은 dispose 때 스크롤백을 저장
  // 하지 않으므로(서버가 권위) 다시 그 창으로 돌아오면 새 xterm 이 빈 화면으로 만들어진다 — 복원은
  // 연결당 1회라 다시 오지 않고, 대체화면(vi·htop)은 스크롤백조차 없어 되살릴 것이 없다. 실기기에서
  // "먼저 뜨는 창은 멀쩡한데 눌러서 전환한 창은 개판" 이었던 것이 이것이다.
  //
  // 그래서 마운트 게이트는 **처음 알게 된 순간에만** 열고, 그 뒤로는 숨든 보이든 유지한다.
  const [tmuxCellEverKnown, setTmuxCellEverKnown] = useState(tmuxCellKnown);
  useEffect(() => {
    if (tmuxCellKnown && !tmuxCellEverKnown) {
      setTmuxCellEverKnown(true);
    }
  }, [tmuxCellEverKnown, tmuxCellKnown]);
  useEffect(() => {
    if (!containerRef.current || terminalRef.current) {
      return;
    }
    if (!tmuxCellEverKnown) {
      return;
    }

    let runtime: TerminalRuntime;
    try {
      // tmux pane 은 tmux 가 정한 칸 수 그대로 만든다(위 주석). 여기 오면 tmuxCellKnown 이라
      // liveTmuxCellRef 는 채워져 있다(그 ref 를 세우는 effect 가 이 effect 보다 위에 있다).
      const tmuxCellAtMount = liveIsTmuxPaneRef.current ? liveTmuxCellRef.current : null;
      runtime = createTerminalRuntime({
        container: containerRef.current,
        appearance,
        initialSize: tmuxCellAtMount ?? undefined,
        windowsPty: liveConptyHostedRef.current ? CONPTY_WINDOWS_PTY : undefined,
        onData: (data) => {
          const currentSessionId = liveSessionIdRef.current;
          const currentStatus = liveSessionStatusRef.current;
          if (
            isPendingConnectionSessionId(currentSessionId) ||
            currentStatus === 'pending' ||
            currentStatus === 'error' ||
            currentStatus === 'disconnecting'
          ) {
            return;
          }
          // tmux prefix(Ctrl-b) 토글이 켜진 control mode pane 이면 prefix 시퀀스를 먼저
          // 가로챈다. 소비했으면(true) 평소 입력 경로로 흘리지 않는다.
          if (liveHandleTmuxPrefixInputRef.current(data)) {
            return;
          }
          liveAutocompleteInputRef.current(data);
          // 서브셸 진입 판정은 여기(키 입력)가 아니라 명령 블록이 시작될 때 한다 — ↑ 로 부른
          // 명령이나 붙여넣기는 글자가 입력으로 오지 않아 여기서는 보이지 않는다.
        },
        onBinary: (data) => {
          const currentSessionId = liveSessionIdRef.current;
          const currentStatus = liveSessionStatusRef.current;
          if (
            isPendingConnectionSessionId(currentSessionId) ||
            currentStatus === 'pending' ||
            currentStatus === 'error' ||
            currentStatus === 'disconnecting'
          ) {
            return;
          }
          const bytes = Uint8Array.from(data, (char) => char.charCodeAt(0));
          liveOnSendBinaryInputRef.current?.(currentSessionId, bytes);
        },
        onShellIntegration: (marker) => {
          liveAutocompleteShellMarkerRef.current(marker);
          // 명령 블록 오버레이용 마커 기록. 터미널 인스턴스는 런타임 생성 직후 채워지고
          // OSC 는 그 이후에 도착하므로 여기서는 항상 준비돼 있다(안전하게 null 가드).
          const blockTerminal = terminalRef.current;
          // 탭 상태 점(하이브리드)용 명령 상태: C=명령 실행 시작, D;<exit>=완료(성공/실패).
          // A/B(프롬프트/입력)는 직전 결과를 유지한다.
          if (marker === 'B') {
            if (blockTerminal) {
              notePromptCommandStart(liveSessionIdRef.current, blockTerminal);
            }
          } else if (marker === 'B;2') {
            // 이어지는 줄(PS2)의 프롬프트 폭. bash 에서 `> ` 가 명령에 섞이지 않게 한다.
            if (blockTerminal) {
              noteContinuationPrompt(liveSessionIdRef.current, blockTerminal);
            }
          } else if (marker.startsWith('E;')) {
            // 셸이 알려 준 명령 원문(zsh). C 보다 먼저 오고, 있으면 화면에서 읽지 않는다.
            noteReportedCommand(liveSessionIdRef.current, marker.slice(2));
          } else if (marker === 'C') {
            if (blockTerminal) {
              const started = beginCommandBlock(
                liveSessionIdRef.current,
                blockTerminal,
                getSessionCwd(liveSessionIdRef.current),
              );
              // 서브셸 진입 판정은 **화면에서 읽은 명령**으로 한다. 키 입력을 모아 재구성하면
              // ↑ 로 부른 명령이나 붙여넣기를 놓친다(그때는 글자가 입력으로 오지 않는다).
              if (started) {
                reinjectShellIntegrationIfSubshell(
                  liveSessionIdRef.current,
                  started,
                );
              }
              /**
               * 명령 수를 메인에 올린다(최근 로그에 적을 값).
               *
               * 세는 것은 여기밖에 못 한다 — OSC 133 블록을 아는 자리가 렌더러뿐이다. 끝나는
               * 순간을 잡으려 하지 않고 **명령마다** 보내는 이유는, 세션이 어떻게 닫히든
               * (정상 종료·오류·탭 닫기) 마지막 값이 이미 메인에 가 있게 하기 위해서다.
               * 사람이 치는 속도라 왕복이 잦지도 않다.
               */
              const commandCount = getCommandCount(liveSessionIdRef.current);
              if (commandCount !== null) {
                void noteTerminalCommandCount(
                  liveSessionIdRef.current,
                  commandCount,
                ).catch(() => undefined);
              }
            }
            appStore
              .getState()
              .applyTabCommandState(liveSessionIdRef.current, 'running');
          } else if (marker === 'D' || marker.startsWith('D;')) {
            const code =
              marker === 'D' ? 0 : Number(marker.slice(2).split(';')[0]);
            const exitCode = Number.isFinite(code) ? code : null;
            if (blockTerminal) {
              finishCommandBlock(
                liveSessionIdRef.current,
                blockTerminal,
                exitCode,
              );
            }
            /**
             * 탭 점과 "마지막 명령" 은 **실행된 명령**의 결과만 받는다.
             *
             * 셸 통합은 프롬프트를 그릴 때마다 직전 $? 를 D 로 보낸다. C(명령 시작) 없이 온 D 는
             * 프롬프트를 다시 그린 것뿐이다(빈 Enter, 프롬프트에서 누른 Ctrl+C). 그 값을 받으면
             * macOS 기본 bash(3.2)에서는 프롬프트에서 Ctrl+C 만 눌러도 $? 가 1 이라 아무것도
             * 안 했는데 점이 빨개졌다. 블록도 C 에서만 열리므로 같은 기준이다.
             *
             * 렌더된 prop 이 아니라 스토어에서 바로 읽는다 — 빠른 명령은 C 와 D 가 한 청크로
             * 와서, 그 사이에 렌더가 없다.
             */
            const finishedSessionId = liveSessionIdRef.current;
            const store = appStore.getState();
            const commandState = store.tabs.find(
              (entry) => entry.sessionId === finishedSessionId,
            )?.commandState;
            if (commandState === 'running') {
              store.applyTabCommandState(
                finishedSessionId,
                // Ctrl+C 로 끊은 명령(130)은 실패가 아니다 — 탭 점을 빨갛게 하지 않는다.
                classifyCommandExit(exitCode) === 'failed' ? 'failed' : 'ok',
              );
              setSessionLastCommandAt(finishedSessionId);
            }
          }
        },
        onCwd: (data) => {
          liveAutocompleteCwdRef.current(data);
          // 터미널 파일 드롭(SFTP 업로드) 핸들러가 드롭 시점에 읽을 수 있도록
          // 세션 cwd를 모듈 레지스트리에 보관한다.
          setSessionCwd(liveSessionIdRef.current, parseCwdFromOsc7(data));
        },
        onScreenErase: () => {
          // Ctrl+L·clear·cls 로 화면이 지워지기 직전이다. 명령 블록이 지워질 줄을 계속 자기 범위로
          // 잡으면 빈 화면 위에 블록 강조와 툴바가 뜬다.
          const blockTerminal = terminalRef.current;
          if (blockTerminal) {
            noteScreenErased(liveSessionIdRef.current, blockTerminal);
          }
        },
        onWriteSettled: () => {
          outputFlowRef.current?.settle();
        },
      });
      setTerminalInitError(null);
    } catch (error) {
      console.error('Failed to initialize terminal runtime.', error);
      setTerminalInitError(
        t('termView.initFailed'),
      );
      return;
    }

    terminalRef.current = runtime.terminal;
    // Cmd/Ctrl + ↑/↓ = 이전/다음 명령, Shift 를 더하면 실패한 명령만 건너뛴다.
    // 점프할 대상이 없거나 대체화면(vim 등)이면 true 를 돌려 키를 그대로 셸로 흘려보낸다
    // — TUI 에서 방향키가 죽지 않도록 하기 위함이다.
    runtime.terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') {
        return true;
      }
      if (event.altKey || !(event.metaKey || event.ctrlKey)) {
        return true;
      }
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
        return true;
      }
      const jumped = jumpToAdjacentCommandBlock(
        liveSessionIdRef.current,
        runtime.terminal,
        event.key === 'ArrowUp' ? 'previous' : 'next',
        { failedOnly: event.shiftKey },
      );
      return !jumped;
    });
    runtimeRef.current = runtime;
    // 자동 재연결 안내선 출력(write) + 절전 복귀 시 강제 재렌더(refresh)를 위해
    // stableId 기준으로 훅을 등록한다.
    const terminalHooks: TerminalHooks = {
      write: (text: string) => {
        runtime.write(text);
      },
      refresh: () => {
        runtime.repaint();
        resizeSchedulerRef.current?.request();
      },
      serialize: () => runtime.captureRestoreSnapshot(),
      getSessionId: () => liveSessionIdRef.current,
      getCellSize: () => runtime.getCellSize(),
      getSelection: () => runtime.getSelection(),
      captureRecentText: (maxLines: number) => runtime.captureRecentText(maxLines),
      captureTextSnapshot: () => runtime.captureTextSnapshot(),
      // 세션 패널의 공유 섹션이 첫 화면을 뜨는 경로(패널은 pane 밖이라 런타임에 못 닿는다).
      captureShareSnapshot: () => captureShareSnapshotRef.current(),
      // 세션 패널(워크스페이스 레벨)이 이 pane 의 셸에 입력을 보내는 경로. 연결이 죽어 있으면
      // sendInputIfConnected 가 조용히 버린다.
      sendInput: (data: string) => {
        sendInputIfConnected(data);
      },
      // 여러 줄을 "실행하지 않고 넣기" 가 되는지는 셸이 켜 준 모드로만 알 수 있다.
      isBracketedPasteEnabled: () => runtime.terminal.modes.bracketedPasteMode,
      scrollToLine: (line: number) => {
        runtime.terminal.scrollToLine(line);
      },
    };
    registerTerminalHooks(stableId, terminalHooks);
    // 안전망: 이전 터미널이 남긴 스크롤백이 있으면 복원한다.
    //  1) 같은 세션 내 재생성: 모듈 Map(stableId 키) — B1b로 보존되면 비어 있어 no-op.
    //  2) 페이지 리로드(dev vite 등): sessionStorage(sessionId 키) — 리로드에도 살아남는다.
    const restoredSnapshot =
      takeScrollbackSnapshot(stableId) ??
      loadScrollbackFromSession(liveSessionIdRef.current);
    if (restoredSnapshot) {
      runtime.write(restoredSnapshot);
    }
    // xterm 이 생기기 전에 도착해 들고 있던 바이트(백로그·복원)를 순서대로 쓴다. 버리면 재연결
    // 직후 화면이 비고, 셀 크기 xterm 이 생긴 지금이 그것을 받을 유일하게 옳은 순간이다.
    // 스냅샷 **뒤**에 쓴다 — 스냅샷은 이전 터미널이 남긴 과거이고 이 바이트는 그 뒤에 온 것이다.
    // 순서를 바꾸면 방금 복원한 화면 위에 옛 화면이 덧그려진다.
    if (pendingWritesRef.current.length > 0) {
      const pending = pendingWritesRef.current;
      pendingWritesRef.current = [];
      for (const bytes of pending) {
        runtime.write(bytes);
      }
      runtime.scheduleAfterWriteDrain(() => {
        const buffer = runtimeRef.current?.terminal.buffer?.active;
        if (buffer) {
          setTerminalAlternateScreen(buffer.type === 'alternate');
        }
        if (e2eTerminalHookEnabledRef.current) {
          publishCurrentTerminalE2EState();
        }
      });
    }
    // ConPTY 세션에서만, 처음 리사이즈를 보낼 때 만든다.
    let conptyRealigner: ConptyBlockRealigner | null = null;
    resizeSchedulerRef.current = createTerminalResizeScheduler({
      // 세션 패널이 여닫히는 0.15초 동안은 재지 않는다 — 프레임마다 격자가 바뀌면 PTY·tmux 로
      // 리사이즈가 쏟아진다. 전환이 끝나면 아래 구독이 한 번 요청한다.
      isHeld: isLayoutTransitionActive,
      fit: () => {
        if (liveIsTmuxPaneRef.current) {
          // tmux pane: 컨테이너에 fit 하지 않고 tmux 레이아웃 칸 수로 고정한다(셰이크 방지).
          // 칸 수를 모르는 동안(창이 숨어 있어 tmuxCell 이 없다)도 컨테이너에 맞추지 않는다 —
          // 컨테이너 픽셀로 잰 격자는 tmux 와 한두 칸 어긋나고, 그 격자로 다시 흐른 내용은
          // 칸 수가 돌아와도 되돌아오지 않는다. 보이게 되면 tmuxCell 이 와서 그때 맞춘다.
          const cell = liveTmuxCellRef.current;
          if (!cell) {
            return;
          }
          // 숨겨진(display:none → clientWidth/Height 0) pane 에는 resize 하지 않는다.
          // 측정 불가 상태의 xterm 렌더러에 resize 를 강제하면 IdleTaskQueue 의
          // handleResize 가 undefined 렌더러를 건드려 크래시한다(fitAddon.fit 은 0 크기에서
          // 스스로 bail 하지만 terminal.resize 는 무조건 적용되므로 직접 가드한다). 다시
          // 보이면 컨테이너 ResizeObserver(0→N) 가 재요청해 그때 resize 된다.
          const el = containerRef.current;
          if (!el || el.clientWidth === 0 || el.clientHeight === 0) {
            return;
          }
          runtime.terminal.resize(cell.cols, cell.rows);
        } else {
          runtime.fitAddon.fit();
        }
      },
      readSize: () => ({
        cols: runtime.terminal.cols,
        rows: runtime.terminal.rows,
      }),
      afterResize: () => {
        refreshViewport();
        publishCurrentTerminalE2EState();
        if (liveSessionShareStatusRef.current !== 'active') {
          return;
        }
        requestShareSnapshot('resync');
      },
      sendResize: ({ cols, rows }) => {
        // tmux pane 은 개별 크기를 보고하지 않는다(여러 pane 이 단일 control-client 크기를
        // 공유 → pane 별 보고가 서로 덮어써 셰이크). 대신 워크스페이스가 total 을 1회 보고.
        if (liveIsTmuxPaneRef.current) {
          return;
        }
        // ConPTY 는 이 크기를 받고 화면을 다시 그린다 — 그것이 들어오면 블록 위치를 맞춘다.
        if (liveConptyHostedRef.current) {
          conptyRealigner ??= createConptyBlockRealigner(
            runtime.terminal,
            () => liveSessionIdRef.current,
          );
          conptyRealigner.noteResize();
        }
        return liveOnResizeSessionRef.current(liveSessionIdRef.current, cols, rows);
      },
    });

    const handlePointerActivate = () => {
      liveOnFocusRef.current?.();
      resizeSchedulerRef.current?.request();
    };
    // mousedown 에서는 refreshViewport() 를 부르지 않는다. refresh 는 DOM 렌더러의 행 요소를
    // 다시 만드는데, 그것이 mousedown 과 click 사이에 끼면 xterm 링크 처리기가 잡고 있던 현재
    // 링크가 무효화돼 activate 가 끝내 불리지 않는다 — hover 밑줄은 보이는데 클릭이 먹지 않는
    // 증상이 이것이었다. 포커스 전환(focusin/focusout)에서는 그대로 다시 그린다.
    const handleFocusIn = () => {
      handlePointerActivate();
      requestAnimationFrame(() => {
        refreshViewport();
      });
    };
    const handleFocusOut = () => {
      requestAnimationFrame(() => {
        refreshViewport();
      });
    };

    containerRef.current.addEventListener('mousedown', handlePointerActivate);
    containerRef.current.addEventListener('focusin', handleFocusIn);
    containerRef.current.addEventListener('focusout', handleFocusOut);

    const resizeObserver = new ResizeObserver(() => {
      resizeSchedulerRef.current?.request();
    });
    resizeObserver.observe(containerRef.current);
    // 전환이 끝나면(패널 폭이 확정되면) 그때 한 번 맞춘다.
    const unsubscribeLayoutTransition = subscribeToLayoutTransitionEnd(() => {
      resizeSchedulerRef.current?.request();
    });

    resizeSchedulerRef.current.request();
    publishCurrentTerminalE2EState();

    return () => {
      resizeObserver.disconnect();
      unsubscribeLayoutTransition();
      containerRef.current?.removeEventListener('mousedown', handlePointerActivate);
      containerRef.current?.removeEventListener('focusin', handleFocusIn);
      containerRef.current?.removeEventListener('focusout', handleFocusOut);
      resizeSchedulerRef.current?.reset();
      resizeSchedulerRef.current = null;
      conptyRealigner?.dispose();
      unregisterTerminalHooks(stableId, terminalHooks);
      clearSessionCwd(liveSessionIdRef.current);
      clearCommandBlocks(liveSessionIdRef.current);
      // 안전망: 파괴 직전 스크롤백을 저장해, 같은 stableId로 재생성되면 복원한다.
      // 단 tmux pane 은 제외한다 — 내용이 서버(tmux) 권위라 재attach 시 %output 으로
      // 전체 화면을 다시 replay 한다. 스냅샷까지 복원하면 그 위에 replay 가 덧그려져
      // 프롬프트가 누적된다(탭 닫았다 재연결할 때마다 "$ $ $"). 네트워크 끊김 자동
      // 재연결은 pane 을 unmount 하지 않아(같은 stableId 유지) 이 경로를 타지 않으므로
      // 스크롤백 보존에는 영향이 없다.
      if (!liveIsTmuxPaneRef.current) {
        saveScrollbackSnapshot(stableId, runtime.captureRestoreSnapshot());
      }
      runtime.dispose();
      publishTerminalE2EState(liveSessionIdRef.current, null);
      runtimeRef.current = null;
      terminalRef.current = null;
    };
  }, [
    publishCurrentTerminalE2EState,
    refreshViewport,
    requestShareSnapshot,
    // sessionId가 아닌 stableId에 묶는다 — 재연결로 sessionId가 바뀌어도 터미널을
    // dispose/recreate 하지 않아 스크롤백이 보존된다.
    stableId,
    // tmux pane 이 레이아웃을 알게 된 순간 한 번 다시 돈다. latch 라 false 로 돌아가지 않으므로
    // 창 전환(숨김)에 xterm 이 dispose·재생성되지 않는다(위 주석).
    tmuxCellEverKnown,
  ]);

  useEffect(() => {
    if (!runtimeRef.current) {
      return;
    }
    runtimeRef.current.setAppearance(appearance);
    resizeSchedulerRef.current?.request();
    refreshViewport();
    publishCurrentTerminalE2EState();
  }, [appearance, publishCurrentTerminalE2EState, refreshViewport]);

  const refreshAutocompleteAnchor = useCallback(() => {
    const terminal = terminalRef.current;
    const container = containerRef.current;
    const screen = terminal?.element?.querySelector<HTMLElement>('.xterm-screen');
    if (!terminal || !container || !screen || terminal.cols <= 0 || terminal.rows <= 0) {
      return;
    }
    const containerBounds = container.getBoundingClientRect();
    const screenBounds = screen.getBoundingClientRect();
    const cellWidth = screenBounds.width / terminal.cols;
    const cellHeight = screenBounds.height / terminal.rows;
    const cursor = terminal.buffer.active;
    const left =
      screenBounds.left - containerBounds.left +
      Math.min(terminal.cols - 1, cursor.cursorX) * cellWidth;
    const top =
      screenBounds.top - containerBounds.top +
      (Math.min(terminal.rows - 1, cursor.cursorY) + 1) * cellHeight + 4;
    setAutocompleteAnchor({
      left: Math.min(Math.max(4, left), Math.max(4, containerBounds.width - 288)),
      top,
      openAbove: containerBounds.height - top < 190,
    });
  }, []);

  useEffect(() => {
    if (autocomplete.suggestions.length === 0) {
      return;
    }
    const frame = requestAnimationFrame(refreshAutocompleteAnchor);
    return () => cancelAnimationFrame(frame);
  }, [
    autocomplete.command.cursor,
    autocomplete.command.value,
    autocomplete.suggestions.length,
    refreshAutocompleteAnchor,
  ]);

  // 명령 블록 오버레이(hover 하이라이트 + 액션 툴바). 대체화면에서는 블록 개념이 없어 끈다.
  const {
    overlay: blockOverlay,
    sticky: blockSticky,
    handlePointerMove: handleBlockPointerMove,
    clearHover: clearBlockHover,
    scrollToStickyBlock,
  } = useTerminalBlockOverlay({
    terminalRef,
    containerRef,
    sessionIdRef: liveSessionIdRef,
    enabled: !terminalAlternateScreen,
  });

  const findHoveredBlock = useCallback(() => {
    if (!blockOverlay) {
      return null;
    }
    return (
      getCommandBlocks(liveSessionIdRef.current).find(
        (candidate) => candidate.id === blockOverlay.blockId,
      ) ?? null
    );
  }, [blockOverlay]);

  const handleBlockCopyOutput = useCallback(() => {
    const terminal = terminalRef.current;
    const block = findHoveredBlock();
    if (!terminal || !block) {
      return;
    }
    void navigator.clipboard.writeText(
      readBlockOutput(liveSessionIdRef.current, terminal, block),
    );
  }, [findHoveredBlock]);

  const handleBlockCopyCommand = useCallback(() => {
    const command = findHoveredBlock()?.command;
    if (command) {
      void navigator.clipboard.writeText(command);
    }
  }, [findHoveredBlock]);

  const handleBlockRerun = useCallback(() => {
    const block = findHoveredBlock();
    // 실행 중이면 보내지 않는다 — 실행 중인 프로그램의 stdin 으로 들어가 버린다.
    // 화면에서 읽은 값이 실제 입력과 다를 수 있으면(잘림·여러 줄) 아예 보내지 않는다.
    if (
      !block ||
      block.state === 'running' ||
      !block.command ||
      block.commandUnreliable
    ) {
      return;
    }
    sendInputIfConnected(`${block.command}\r`);
  }, [findHoveredBlock, sendInputIfConnected]);

  // 명령 팔레트(⌘/Ctrl+Shift+P). 목록은 열 때 스냅샷으로 떠서 렌더 중 블록이 바뀌어도 흔들리지 않는다.
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [commandPaletteItems, setCommandPaletteItems] = useState<
    TerminalCommandPaletteItem[]
  >([]);

  const openCommandPalette = useCallback(() => {
    setCommandPaletteItems(
      getCommandBlocks(liveSessionIdRef.current).map((block) => ({
        id: block.id,
        command: block.command,
        commandUnreliable: block.commandUnreliable,
        state: block.state,
        exitCode: block.exitCode,
        durationMs: block.durationMs,
        cwd: block.cwd,
        startedAt: block.startedAt,
      })),
    );
    setCommandPaletteOpen(true);
  }, []);

  const closeCommandPalette = useCallback(() => {
    setCommandPaletteOpen(false);
    // 팔레트를 닫으면 터미널로 입력 포커스를 돌려준다.
    runtimeRef.current?.focus();
  }, []);

  const findBlockById = useCallback(
    (id: number) =>
      getCommandBlocks(liveSessionIdRef.current).find(
        (block) => block.id === id,
      ) ?? null,
    [],
  );

  const handleCommandPaletteJump = useCallback(
    (id: number) => {
      const block = findBlockById(id);
      if (block && block.marker.line >= 0) {
        terminalRef.current?.scrollToLine(block.marker.line);
      }
      closeCommandPalette();
    },
    [closeCommandPalette, findBlockById],
  );

  const handleCommandPaletteRerun = useCallback(
    (id: number) => {
      const block = findBlockById(id);
      // 실행 중인 명령은 다시 보내지 않는다(실행 중인 프로그램의 stdin 으로 들어간다).
      if (
        block &&
        block.state !== 'running' &&
        block.command &&
        !block.commandUnreliable
      ) {
        sendInputIfConnected(`${block.command}\r`);
      }
      closeCommandPalette();
    },
    [closeCommandPalette, findBlockById, sendInputIfConnected],
  );

  const handleBlockAskAi = useCallback(() => {
    const terminal = terminalRef.current;
    const block = findHoveredBlock();
    if (!terminal || !block) {
      return;
    }
    const output = readBlockOutput(liveSessionIdRef.current, terminal, block);
    // 요청이 비대해지지 않도록 출력은 뒤쪽만 싣는다(에러는 대개 끝에 나온다).
    const trimmedOutput =
      output.length > 4000 ? `${t('termView.truncated')}\n${output.slice(-4000)}` : output;
    const contextLines = [
      t('termView.command', { command: block.command ?? t('termView.commandUnknown') }),
      block.cwd ? t('termView.cwd', { cwd: block.cwd }) : null,
      block.exitCode !== null ? t('termView.exitCode', { code: block.exitCode }) : null,
      '',
      t('termView.output'),
      trimmedOutput,
    ].filter((line) => line !== null);
    const question =
      block.state === 'failed'
        ? t('termView.askFailed')
        : t('termView.askExplain');
    const store = appStore.getState();
    // AI 는 세션 패널의 섹션이다 — 물어보려면 그 섹션을 띄운다(패널이 닫혀 있으면 함께 열린다).
    store.selectSessionPanelSection(liveSessionIdRef.current, 'ai');
    void store.sendAiMessage(
      liveSessionIdRef.current,
      question,
      // 명령줄·출력 모두 시크릿이 그대로 찍혀 있을 수 있다(`aws sts …`, `env | grep TOKEN`,
      // `AWS_SECRET_ACCESS_KEY=… terraform apply`). 다른 AI 유입 경로와 같게 egress 직전에 가린다.
      redactAiContext(contextLines.join('\n')),
    );
  }, [findHoveredBlock]);

  useEffect(() => {
    const nextWebglEnabled = resolveTerminalRuntimeWebglEnabled({
      isMac: isMacPlatform(),
      terminalWebglEnabled,
      sessionSource: tab?.source,
      shareStatus: tab?.sessionShare?.status,
    });
    if (!runtimeRef.current) {
      return;
    }

    debugSessionShareRenderer(
      nextWebglEnabled
        ? 'restoring owner WebGL renderer'
        : 'disabling owner WebGL renderer',
      {
        sessionId,
        isMac: isMacPlatform(),
        shareStatus: tab?.sessionShare?.status ?? 'inactive',
      },
    );
    void runtimeRef.current.setWebglEnabled(nextWebglEnabled);
  }, [
    sessionId,
    tab?.sessionShare?.status,
    tab?.source,
    terminalWebglEnabled,
  ]);

  useEffect(() => {
    // Sentry의 to_terminal(ZMODEM이 아닌 일반 출력)만 기존 소비자(화면/공유/E2E)에게
    // 흘린다. ZMODEM 프로토콜 바이트는 sentry가 가로채 화면/공유/E2E에 도달하지 않는다.
    const writeToTerminal = (bytes: Uint8Array) => {
      if (
        bytes.byteLength > 0 &&
        liveSessionShareStatusRef.current === 'active'
      ) {
        shareSnapshotDirtyRef.current = true;
      }
      if (!runtimeRef.current) {
        // xterm 이 아직 없다(tmux pane 이 레이아웃을 기다리는 중). 버리지 말고 들고 있다가
        // 마운트 effect 가 셀 크기 xterm 을 만든 직후 순서대로 쓴다.
        pendingWritesRef.current.push(bytes);
        return;
      }
      runtimeRef.current.write(bytes);
      runtimeRef.current?.scheduleAfterWriteDrain(() => {
        const terminal = runtimeRef.current?.terminal;
        if (!terminal) {
          return;
        }
        const buffer = terminal.buffer?.active;
        if (!buffer) {
          return;
        }
        // Prompt boundaries now come from OSC 133 markers (onShellIntegration),
        // so the only thing tracked from raw output here is alternate-screen
        // state (vim/less/htop) to suspend the autocomplete overlay.
        setTerminalAlternateScreen(buffer.type === 'alternate');
      });
      if (liveAutocompleteVisibleRef.current) {
        runtimeRef.current?.scheduleAfterWriteDrain(refreshAutocompleteAnchor);
      }
      if (e2eTerminalHookEnabledRef.current) {
        runtimeRef.current?.scheduleAfterWriteDrain(() => {
          publishCurrentTerminalE2EState();
        });
      }
    };

    // 세션당 ZMODEM Sentry. sessionId 키잉이라 재연결(effect 재실행) 시 dispose되어
    // 진행 중 전송이 abort된다(스크롤백은 stableId 보존이라 유지).
    const zmodem = createZmodemController({
      sessionId,
      hostLabel: liveSourceLabelRef.current || 'ZMODEM',
      // 스토어에서 읽어 연결 결과 반영 직후의 첫 바이트도 새 프로토콜로 처리한다.
      // 메타데이터 갱신 때문에 진행 중인 Sentry를 dispose하지 않는다.
      enabled: () => getSessionCapabilities(
        appStore.getState().tabs.find((entry) => entry.sessionId === sessionId),
      ).zmodem,
      writeToTerminal,
      // ZMODEM 회신은 활성 세션에만 보낸다(브로드캐스트 팬아웃 금지).
      sendToRemote: (bytes) => {
        void writeTerminalBinaryInput(liveSessionIdRef.current, bytes);
      },
      saveDownload: saveZmodemDownload,
      upsertJob: (job) => appStore.getState().upsertZmodemTransfer(job),
      registerAbort: registerZmodemAbort,
      clearAbort: clearZmodemAbort,
    });

    // 화면이 처리한 만큼만 더 받는다(출력 흐름 제어). 구독보다 먼저 켠다 — 구독하면서 받는 백로그는 켜기
    // 전에 나간 것이라 코어가 세지 않았지만, 더 알리는 것은 코어가 0 에서 멈추므로 해가 없다.
    const outputFlow = createOutputFlowControl({
      start: () => startTerminalOutputFlow(sessionId),
      ack: (bytes) => ackTerminalOutput(sessionId, bytes),
      stop: () => stopTerminalOutputFlow(sessionId),
      pendingBytes: () => {
        let pending = runtimeRef.current?.pendingOutputSize() ?? 0;
        for (const bytes of pendingWritesRef.current) {
          pending += bytes.byteLength;
        }
        return pending;
      },
      isVisible: () => document.visibilityState !== 'hidden',
      setHidden: (hidden) => setTerminalOutputHidden(sessionId, hidden),
    });
    outputFlowRef.current = outputFlow;
    const settleOutputFlow = () => outputFlow.settle();
    document.addEventListener('visibilitychange', settleOutputFlow);

    const unsubscribe = onSessionData(sessionId, (chunk) => {
      outputFlow.received(chunk.byteLength);
      zmodem.consume(chunk);
      outputFlow.settle();
    });

    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', settleOutputFlow);
      if (outputFlowRef.current === outputFlow) {
        outputFlowRef.current = null;
      }
      outputFlow.dispose();
      zmodem.dispose();
      clearSessionCwd(sessionId);
      clearCommandBlocks(sessionId);
    };
  }, [
    onSessionData,
    publishCurrentTerminalE2EState,
    refreshAutocompleteAnchor,
    sessionId,
  ]);

  useEffect(() => {
    if (!searchOpen) {
      return;
    }

    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, [searchOpen]);

  // 탭이 보이게 되거나 활성화되면 다시 재고 한 번 그린다. 숨어 있던 동안에는 xterm 이 크기를
  // 알 수 없었으므로 이때는 즉시 해야 한다.
  useEffect(() => {
    if (!visible) {
      return;
    }
    runtimeRef.current?.syncDisplayMetrics();
    resizeSchedulerRef.current?.request();
    requestAnimationFrame(() => {
      runtimeRef.current?.syncDisplayMetrics();
      resizeSchedulerRef.current?.request();
      requestAnimationFrame(() => {
        refreshViewport();
      });
      if (liveSessionShareStatusRef.current === 'active') {
        requestShareSnapshot('refresh');
      }
    });
  }, [refreshViewport, requestShareSnapshot, tab?.sessionShare?.status, viewActivationKey, visible]);

  // pane 이 놓인 자리(layoutKey)가 바뀌면 **리사이즈 요청만** 한다.
  //
  // layoutKey 는 pane 사각형을 그대로 적은 문자열이라 분할선을 끄는 동안 mousemove 마다
  // 달라진다. 여기서 refreshViewport() 를 부르던 때는 그 드래그 동안 초당 60번 뷰포트 전체가
  // 다시 그려졌다 — 격자가 그대로여서 크기는 안 바뀌는데도 화면이 깜빡인 것이 이것이었다.
  //
  // 자리만 옮기는 것은 CSS 가 하는 일이라 xterm 이 다시 그릴 이유가 없다. 격자가 실제로 바뀌면
  // 스케줄러가 정착 뒤 한 번 맞추고, 그 경로의 afterResize 가 그때 뷰포트를 다시 그린다.
  useEffect(() => {
    if (!visible) {
      return;
    }
    resizeSchedulerRef.current?.request();
  }, [layoutKey, visible]);

  useEffect(() => {
    const previousStatus = previousSessionStatusRef.current;
    previousSessionStatusRef.current = tab?.status ?? null;

    if (!didTerminalSessionJustConnect(previousStatus, tab?.status)) {
      return;
    }

    runtimeRef.current?.syncDisplayMetrics();
    resizeSchedulerRef.current?.request();
    requestAnimationFrame(() => {
      refreshViewport();
    });
    // 인증 카드가 닫히면 커서가 갈 곳을 잃는다. 바로 칠 수 있게 터미널에 둔다.
    if (active && visible && document.activeElement === document.body) {
      runtimeRef.current?.focus();
    }
  }, [active, refreshViewport, tab?.status, visible]);

  useEffect(() => {
    if (active && visible) {
      runtimeRef.current?.syncDisplayMetrics();
      if (!isAnsweringAuthRef.current) {
        runtimeRef.current?.focus();
      }
      resizeSchedulerRef.current?.request();
      requestAnimationFrame(() => {
        refreshViewport();
      });
    }
  }, [active, refreshViewport, viewActivationKey, visible]);

  // tmux 명령 프롬프트가 닫힌 뒤 이 pane 의 xterm 으로 포커스를 되돌릴 수 있게 등록한다.
  useEffect(() => {
    const focus = () => runtimeRef.current?.focus();
    registerTerminalFocus(sessionId, focus);
    return () => unregisterTerminalFocus(sessionId, focus);
  }, [sessionId]);

  useEffect(() => {
    if (tab?.sessionShare?.status !== 'active') {
      return;
    }

    const timer = window.setInterval(() => {
      requestShareSnapshot('refresh');
    }, 2000);

    return () => {
      window.clearInterval(timer);
    };
  }, [requestShareSnapshot, sessionId, tab?.sessionShare?.status]);

  useEffect(() => {
    const handleWindowResize = () => {
      runtimeRef.current?.syncDisplayMetrics();
    };

    window.addEventListener('resize', handleWindowResize);
    return () => {
      window.removeEventListener('resize', handleWindowResize);
    };
  }, []);

  const closeSearchOverlay = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery('');
    runtimeRef.current?.clearSearch();
    runtimeRef.current?.focus();
  }, []);

  const shareState = tab?.sessionShare ?? null;
  // 판정은 세션 패널의 `공유` 섹션과 **같은 함수**를 쓴다 — 한쪽만 열리면 "버튼은 있는데
  // 눌러도 아무 일이 없다" 가 된다.
  const canShareSession = canShareSessionTab(tab);
  const canStartShare =
    canShareSession && tab?.status === 'connected' && shareState?.status !== 'starting';
  const visibleSessionShareChatNotifications = useMemo(
    () =>
      getVisibleSessionShareChatNotifications(sessionShareChatNotifications),
    [sessionShareChatNotifications],
  );

  const shouldShowConnectionOverlay = shouldShowSessionOverlay(
    tab,
    terminalInitError,
  );
  const connectionOverlayTitle = resolveConnectionOverlayTitle(tab);
  const connectionOverlayMessage = resolveConnectionOverlayMessage(tab);

  const handleStartShare = useCallback(async () => {
    const payload = captureShareSnapshot();
    if (!payload || !canShareSession) {
      return;
    }
    // SSM 셸도 공유한다. main의 실제 전송 재검증은 방어선으로 유지한다.
    const transport = sessionCapabilities.shareTransport;
    await onStartSessionShare?.({
      sessionId,
      title,
      transport,
      ...payload,
    });
    setSharePopoverOpen(true);
    setShareCopyStatus(null);
  }, [canShareSession, captureShareSnapshot, sessionCapabilities.shareTransport, onStartSessionShare, sessionId, title]);

  const handleCopyShareUrl = useCallback(async () => {
    if (!shareState?.shareUrl) {
      return;
    }

    try {
      await navigator.clipboard.writeText(shareState.shareUrl);
      setShareCopyStatus(t('termView.linkCopied'));
    } catch {
      setShareCopyStatus(t('termView.linkCopyFailed'));
    }
  }, [shareState?.shareUrl]);

  const handleSearchQueryChange = useCallback((nextQuery: string) => {
    setSearchQuery(nextQuery);
    if (!nextQuery.trim()) {
      runtimeRef.current?.clearSearch();
      return;
    }
    runtimeRef.current?.findNext(nextQuery);
  }, []);

  const handleSearchInputKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (isComposingKey(event)) {
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        if (event.shiftKey) {
          runtimeRef.current?.findPrevious(searchQuery);
          return;
        }
        runtimeRef.current?.findNext(searchQuery);
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        closeSearchOverlay();
      }
    },
    [closeSearchOverlay, searchQuery],
  );

  const handlePaneKeyDownCapture = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!active || !visible) {
        return;
      }

      if (isAppShortcut(event, 'f')) {
        consumeKey(event);
        setSearchOpen(true);
        return;
      }

      if (searchOpen && event.key === 'Escape') {
        consumeKey(event);
        closeSearchOverlay();
      }
    },
    [active, closeSearchOverlay, searchOpen, visible],
  );

  const handlePaneMouseDown = useCallback(() => {
    liveOnFocusRef.current?.();
  }, []);

  const handleInteractiveAuthPromptChange = useCallback(
    (index: number, value: string) => {
      setPromptResponses((current) => {
        const nextResponses = [...current];
        nextResponses[index] = value;
        return nextResponses;
      });
      // 직접 타이핑하면 저장된 비밀번호 지목을 거둔다. 안 그러면 코어가 그 값을 덮어써서,
      // 화면에 보이는 것과 보내는 것이 달라진다.
      setStoredPasswordPrompts((current) => {
        if (!current[index]) {
          return current;
        }
        const next = [...current];
        next[index] = false;
        return next;
      });
    },
    [],
  );

  const handleInteractiveAuthStoredPasswordToggle = useCallback(
    (index: number) => {
      setStoredPasswordPrompts((current) => {
        const next = [...current];
        next[index] = !next[index];
        return next;
      });
      // 지목한 칸의 입력값은 비운다 — 어차피 코어가 채우고, 남겨 두면 무엇이 나가는지 헷갈린다.
      setPromptResponses((current) => {
        const next = [...current];
        next[index] = '';
        return next;
      });
    },
    [],
  );

  const handleInteractiveAuthSubmit = useCallback(() => {
    if (!interactiveAuth) {
      return Promise.resolve();
    }

    const storedPasswordIndexes = storedPasswordPrompts.reduce<number[]>(
      (indexes, useStored, index) =>
        useStored ? [...indexes, index] : indexes,
      [],
    );

    return onRespondInteractiveAuth(
      interactiveAuth.challengeId,
      promptResponses,
      storedPasswordIndexes,
    );
  }, [
    interactiveAuth,
    onRespondInteractiveAuth,
    promptResponses,
    storedPasswordPrompts,
  ]);

  const handleCopyInteractiveAuthApprovalUrl = useCallback(async () => {
    await navigator.clipboard.writeText(interactiveAuth?.approvalUrl ?? '');
  }, [interactiveAuth?.approvalUrl]);

  const handleOpenShareChatWindow = useCallback(() => {
    void onOpenSessionShareChatWindow?.(sessionId);
  }, [onOpenSessionShareChatWindow, sessionId]);

  const handleStopShare = useCallback(() => {
    void onStopSessionShare?.(sessionId);
    setSharePopoverOpen(false);
  }, [onStopSessionShare, sessionId]);

  const handleSetSessionShareInputMode = useCallback(
    (inputEnabled: boolean) => {
      void onSetSessionShareInputEnabled?.(sessionId, inputEnabled);
    },
    [onSetSessionShareInputEnabled, sessionId],
  );

  const toggleSharePopover = useCallback(() => {
    setSharePopoverOpen((open) => !open);
    setShareCopyStatus(null);
  }, []);

  return {
    containerRef,
    searchInputRef,
    sharePopoverRef,
    promptResponses,
    searchOpen,
    searchQuery,
    sharePopoverOpen,
    shareCopyStatus,
    terminalInitError,
    autocompleteSuggestions: terminalAlternateScreen
      ? []
      : autocomplete.suggestions,
    autocompleteCommand: autocomplete.command.value,
    autocompleteSelectedIndex: autocomplete.selectedIndex,
    autocompleteAnchor,
    blockOverlay,
    // 끊긴 세션에서 재실행 버튼이 눌리기만 하고 아무 일도 안 하는 것을 막는다.
    blockRerunEnabled: tab?.status === 'connected',
    blockSticky,
    commandPaletteOpen,
    commandPaletteItems,
    openCommandPalette,
    closeCommandPalette,
    handleCommandPaletteJump,
    handleCommandPaletteRerun,
    scrollToStickyBlock,
    handleBlockPointerMove,
    clearBlockHover,
    handleBlockCopyOutput,
    handleBlockCopyCommand,
    handleBlockRerun,
    handleBlockAskAi,
    acceptAutocompleteSuggestion: autocomplete.acceptSuggestion,
    autocompletePendingSnippet: autocomplete.pendingSnippet,
    confirmAutocompleteSnippet: autocomplete.confirmSnippet,
    cancelAutocompleteSnippet: autocomplete.cancelSnippet,
    shareState,
    canShareSession,
    canStartShare,
    visibleSessionShareChatNotifications,
    shouldShowConnectionOverlay,
    connectionOverlayTitle,
    connectionOverlayMessage,
    handlePaneKeyDownCapture,
    handlePaneMouseDown,
    toggleSharePopover,
    closeSearchOverlay,
    handleSearchQueryChange,
    handleSearchInputKeyDown,
    handleStartShare,
    handleCopyShareUrl,
    handleSetSessionShareInputMode,
    handleOpenShareChatWindow,
    handleStopShare,
    storedPasswordPrompts,
    handleInteractiveAuthPromptChange,
    handleInteractiveAuthStoredPasswordToggle,
    handleInteractiveAuthSubmit,
    handleCopyInteractiveAuthApprovalUrl,
    findPreviousSearchMatch: () => {
      runtimeRef.current?.findPrevious(searchQuery);
    },
    findNextSearchMatch: () => {
      runtimeRef.current?.findNext(searchQuery);
    },
    blurSearch: () => {
      runtimeRef.current?.blurSearch();
    },
    clearSearch: () => {
      runtimeRef.current?.clearSearch();
    },
    focusTerminal: () => {
      runtimeRef.current?.focus();
    },
  };
}
