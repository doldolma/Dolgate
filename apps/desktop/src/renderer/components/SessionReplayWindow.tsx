import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type {
  AppTheme,
  SessionReplayRecording,
  TerminalThemeId,
} from "@shared";
import type { SessionReplayView, TeamReplayState } from "@shared";
import { useSessionReplayController } from "../controllers/useSessionReplayController";
import {
  SessionReplayCommandPanel,
  findActiveBlockId,
} from "./SessionReplayCommandPanel";
import { SessionReplayScrubberMarkers } from "./SessionReplayScrubberMarkers";
import {
  scanReplayCommands,
  type ReplayCommandBlock,
  type ReplayCommandScanResult,
} from "../lib/replay-command-scan";
import {
  REPLAY_PENDING_LIMIT_BYTES,
  ReplayPlayer,
  ReplaySnapshotRefs,
  ReplaySnapshotStore,
  type ReplaySnapshotIndex,
} from "../lib/replay-player";
import { createTerminalRuntime, type TerminalRuntime } from "../lib/terminal-runtime";
import { normalizeErrorMessage } from "../store/utils/errors-and-prompts";
import {
  getTerminalFontOption,
  getTerminalThemePreset,
  resolveGlobalTerminalThemeId,
} from "../lib/terminal-presets";
import { Badge, Button, EmptyState, Tooltip } from '../ui';
import { ChevronDown, ChevronLeft, ChevronRight, User } from '../ui/icons';
import { useTranslation } from "react-i18next";
import { getFormatLocale, t } from '../i18n';

/** 스캔 전에도 자식 memo 가 깨지지 않도록 빈 목록은 고정 참조를 쓴다. */
const NO_COMMAND_BLOCKS: readonly ReplayCommandBlock[] = [];

const MIN_REPLAY_ZOOM_PERCENT = 60;
const MAX_REPLAY_ZOOM_PERCENT = 180;
const REPLAY_ZOOM_STEP_PERCENT = 10;
const REPLAY_SPEED_OPTIONS = [0.5, 1, 2, 4] as const;
const FALLBACK_TERMINAL_SETTINGS = {
  fontFamily: getTerminalFontOption("sf-mono").stack,
  fontSize: 13,
  scrollbackLines: 5000,
  lineHeight: 1,
  letterSpacing: 0,
  minimumContrastRatio: 1,
  terminalThemeId: "dolssh-dark" as TerminalThemeId,
  altIsMeta: false,
};

function detectDesktopPlatform(): "darwin" | "win32" | "linux" | "unknown" {
  const userAgent = navigator.userAgent.toLowerCase();
  const userAgentData = navigator as Navigator & {
    userAgentData?: {
      platform?: string;
    };
  };
  const platform = (
    userAgentData.userAgentData?.platform ??
    navigator.platform ??
    ""
  ).toLowerCase();

  if (platform.includes("mac") || userAgent.includes("mac os")) {
    return "darwin";
  }
  if (platform.includes("win") || userAgent.includes("windows")) {
    return "win32";
  }
  if (platform.includes("linux") || userAgent.includes("linux")) {
    return "linux";
  }
  return "unknown";
}

function resolveTheme(theme: AppTheme, prefersDark: boolean): "light" | "dark" {
  if (theme === "light" || theme === "dark") {
    return theme;
  }
  return prefersDark ? "dark" : "light";
}

function formatPlaybackDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleString(getFormatLocale());
}

function getConnectionKindLabel(kind: SessionReplayRecording["connectionKind"]): string {
  if (kind === "local") {
    return "Local";
  }
  if (kind === "aws-ssm") {
    return "AWS SSM";
  }
  if (kind === "aws-ecs-exec") {
    return "AWS ECS Exec";
  }
  if (kind === "serial") {
    return "Serial";
  }
  if (kind === "warpgate") {
    return "Warpgate";
  }
  return "SSH";
}

/** 팀 녹화의 상태 표시. 끝난 녹화는 표시하지 않는다. */
function describeTeamReplayState(
  state: TeamReplayState,
): { label: string; tone: 'running' | 'error' | 'starting'; tooltip: string } | null {
  if (state === 'live') {
    return { label: 'Live', tone: 'running', tooltip: t('teamReplay.stateLive') };
  }
  if (state === 'cut') {
    return { label: 'Cut off', tone: 'error', tooltip: t('teamReplay.stateCut') };
  }
  if (state === 'truncated') {
    return { label: 'Partial', tone: 'starting', tooltip: t('teamReplay.statePartial') };
  }
  return null;
}

/**
 * detail 을 즉시 값이 아니라 팩토리로 받는다. 이 상태는 재생 중 매 프레임 갱신되는데,
 * detail 에 terminalText(captureSnapshot = 화면 전체 직렬화)가 들어 있어 값으로 받으면
 * E2E 가 꺼진 프로덕션에서도 프레임마다 직렬화가 돌아간다. 팩토리면 E2E 일 때만 만든다.
 */
function publishReplayE2EState(
  buildDetail: () => Record<string, unknown> | null,
): void {
  const maybeE2EWindow = window as Window & {
    __dolsshE2E?: unknown;
  };
  if (!maybeE2EWindow.__dolsshE2E) {
    return;
  }

  window.dispatchEvent(
    new CustomEvent("dolssh:e2e-replay-state", {
      detail: buildDetail(),
    }),
  );
}

export function SessionReplayWindow({
  recordingId,
  teamId = null,
}: {
  recordingId: string;
  /** 팀 녹화(서버)면 그 팀. 없으면 이 기기의 녹화다. */
  teamId?: string | null;
}) {
  const { t: translate } = useTranslation();
  const {
    getDesktopSettings,
    loadSessionReplay,
    readSessionReplaySegment,
    readSessionReplaySnapshot,
  } = useSessionReplayController();
  // 녹화 정보와 구간 목록. 출력은 재생기가 구간 단위로 필요한 만큼만 받는다.
  const [recording, setRecording] = useState<SessionReplayView | null>(null);
  // 명령 목록은 녹화 로드 직후 한 번의 사전 스캔으로 채운다(재생을 기다리지 않는다).
  const [commandScan, setCommandScan] = useState<ReplayCommandScanResult | null>(
    null,
  );
  // 스크럽바 hover 로 "그 시점의 명령"을 미리 보여주기 위한 감지 대상.
  const scrubberWrapperRef = useRef<HTMLDivElement>(null);
  // 명령 목록은 기본으로 열어 두되, 터미널을 넓게 보고 싶을 때 접을 수 있다.
  const [commandPanelOpen, setCommandPanelOpen] = useState(true);
  const [settingsTheme, setSettingsTheme] = useState<AppTheme>("system");
  const [prefersDark, setPrefersDark] = useState(() => {
    if (typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  });
  const [terminalSettings, setTerminalSettings] = useState<{
    fontFamily: string;
    fontSize: number;
    scrollbackLines: number;
    lineHeight: number;
    letterSpacing: number;
    minimumContrastRatio: number;
    terminalThemeId: TerminalThemeId;
    altIsMeta: boolean;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [positionMs, setPositionMs] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [runtime, setRuntime] = useState<TerminalRuntime | null>(null);
  const [terminalContainer, setTerminalContainer] = useState<HTMLDivElement | null>(null);
  const [terminalViewport, setTerminalViewport] = useState<{
    cols: number;
    rows: number;
  } | null>(null);
  const [runtimeErrorMessage, setRuntimeErrorMessage] = useState<string | null>(null);
  const runtimeRef = useRef<TerminalRuntime | null>(null);
  const playerRef = useRef<ReplayPlayer | null>(null);
  const isPlayingRef = useRef(false);
  const playbackSpeedRef = useRef(playbackSpeed);
  playbackSpeedRef.current = playbackSpeed;
  // 재생 위치(ms). 스크럽바가 보여 주는 값이고, 재생기는 터미널을 여기까지 맞춘다.
  const goalRef = useRef(0);
  // 재생 시계의 기준: 이 위치(ms)에서 이 시각(performance.now)에 재생이 (다시) 흘러가기 시작했다. 재생
  // 루프는 매 프레임 이것으로 위치를 계산한다. 예전에는 React 상태(positionMs)로 루프를 다시 걸었는데, 그
  // 상태가 이미 적용한 위치보다 늦게 반영되면 위치가 뒤로 가서 터미널을 지우고 처음부터 다시 쓰기를
  // 되풀이했다(출력 77MB 녹화가 16초에 1.8GB 를 다시 씀, 실측).
  const playbackOriginRef = useRef({ positionMs: 0, startedAt: 0 });
  // 예약한 프레임의 표. 새로 예약하면 바뀌어서, 늦게 도는 옛 프레임은 아무것도 하지 않는다.
  const frameTokenRef = useRef(0);
  const runFrameRef = useRef<() => void>(() => undefined);
  const appliedViewportRef = useRef<{
    cols: number;
    rows: number;
  } | null>(null);
  const desktopPlatform = useMemo(() => detectDesktopPlatform(), []);

  const totalDurationMs = recording?.durationMs ?? 0;
  const teamState = recording?.team ? describeTeamReplayState(recording.team.state) : null;
  const progressPercent =
    totalDurationMs > 0
      ? Math.max(0, Math.min(100, (Math.min(positionMs, totalDurationMs) / totalDurationMs) * 100))
      : 0;
  const resolvedTheme = useMemo(
    () => resolveTheme(settingsTheme, prefersDark),
    [prefersDark, settingsTheme],
  );
  const zoomScale = zoomPercent / 100;
  const effectiveTerminalSettings = useMemo(() => {
    if (!terminalSettings) {
      return null;
    }
    return {
      ...terminalSettings,
      fontSize: Math.max(8, Math.round(terminalSettings.fontSize * zoomScale * 10) / 10),
    };
  }, [terminalSettings, zoomScale]);
  const hasTerminalSettings = Boolean(effectiveTerminalSettings);
  const effectiveTerminalSettingsRef = useRef(effectiveTerminalSettings);
  effectiveTerminalSettingsRef.current = effectiveTerminalSettings;
  const terminalRef = useCallback((node: HTMLDivElement | null) => {
    setTerminalContainer(node);
  }, []);
  const terminalSurfaceStyle = useMemo<CSSProperties | undefined>(() => {
    if (!terminalViewport || !effectiveTerminalSettings) {
      return undefined;
    }

    const approximateCellWidth =
      effectiveTerminalSettings.fontSize * (desktopPlatform === "darwin" ? 0.61 : 0.6) +
      Math.max(0, effectiveTerminalSettings.letterSpacing);
    const approximateCellHeight =
      effectiveTerminalSettings.fontSize * effectiveTerminalSettings.lineHeight;

    return {
      width: `${Math.ceil(terminalViewport.cols * approximateCellWidth + 32)}px`,
      height: `${Math.ceil(terminalViewport.rows * approximateCellHeight + 32)}px`,
    };
  }, [desktopPlatform, effectiveTerminalSettings, terminalViewport]);

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.dataset.themeMode = settingsTheme;
    document.documentElement.dataset.platform = desktopPlatform;
  }, [desktopPlatform, resolvedTheme, settingsTheme]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") {
      return;
    }
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = (event: MediaQueryListEvent) => {
      setPrefersDark(event.matches);
    };
    media.addEventListener("change", handleChange);
    return () => {
      media.removeEventListener("change", handleChange);
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    void getDesktopSettings()
      .then((settings) => {
        if (disposed) {
          return;
        }
        setSettingsTheme(settings.theme);
        const themeId = resolveGlobalTerminalThemeId(
          settings.globalTerminalThemeId,
          prefersDark,
        );
        setTerminalSettings({
          fontFamily: getTerminalFontOption(settings.terminalFontFamily).stack,
          fontSize: settings.terminalFontSize,
          scrollbackLines: settings.terminalScrollbackLines,
          lineHeight: settings.terminalLineHeight,
          letterSpacing: settings.terminalLetterSpacing,
          minimumContrastRatio: settings.terminalMinimumContrastRatio,
          terminalThemeId: themeId,
          altIsMeta: settings.terminalAltIsMeta,
        });
      })
      .catch(() => {
        if (disposed) {
          return;
        }
        setTerminalSettings(FALLBACK_TERMINAL_SETTINGS);
      });
    return () => {
      disposed = true;
    };
  }, [prefersDark]);

  // 명령 스캔이 떠 두는 화면. 재생기가 되감거나 멀리 건너뛸 때 여기서부터 그린다. 팀 녹화는 녹화한 쪽 앱이 떠
  // 올린 스냅샷의 자리만 알고, 화면은 거기서 다시 그릴 때 받는다.
  const snapshotStore = useMemo<ReplaySnapshotIndex | null>(() => {
    if (!recording) {
      return null;
    }
    return recording.team
      ? new ReplaySnapshotRefs(recording.team.snapshots)
      : new ReplaySnapshotStore();
  }, [recording]);
  const commandBlocks = commandScan?.blocks ?? NO_COMMAND_BLOCKS;
  // 재생 위치로 "지금 그 명령"을 정하는 건 숫자 비교라 프레임마다 돌아도 싸다. 대신 결과가
  // 바뀔 때만 패널이 리렌더되도록 id 만 내려보낸다.
  const activeCommandBlockId = useMemo(
    () => findActiveBlockId(commandBlocks, positionMs),
    [commandBlocks, positionMs],
  );

  // 패널을 접거나 펼치면 터미널 컨테이너 폭이 바뀐다. 리플레이는 녹화 원본 크기를 유지하려고
  // 컨테이너에 맞춘 fit() 을 하지 않기 때문에, 레이아웃만 바뀌고 재렌더가 안 걸리면 화면이
  // 깨진 채로 남는다. 셀 크기는 cols/rows 로 정해져 컨테이너 폭과 무관하므로 레이아웃 측정을
  // 기다릴 필요 없이 바로 다시 그린다(rAF 를 쓰면 재생 루프의 프레임 큐와 섞인다).
  // useEffect 는 페인트 이후라 한 프레임 동안 깨진 화면이 보인다 → useLayoutEffect.
  useLayoutEffect(() => {
    runtimeRef.current?.repaint();
  }, [commandPanelOpen]);

  // 녹화가 준비되면 명령 블록을 한 번 스캔한다(스냅샷도 이때 뜬다). 실패해도 재생 자체는 계속
  // 가능해야 하므로 결과가 없으면 목록만 비워 둔다.
  useEffect(() => {
    if (!recording || !snapshotStore) {
      setCommandScan(null);
      return;
    }
    if (recording.team || !(snapshotStore instanceof ReplaySnapshotStore)) {
      // 팀 녹화는 녹화한 쪽 앱이 세션 동안 만들어 올린 목록을 쓴다 — 훑으려면 녹화를 다 받아야 한다.
      setCommandScan(
        recording.team?.commands ?? { blocks: [], shellIntegrationDetected: false },
      );
      return;
    }
    let disposed = false;
    // 언마운트/녹화 교체 시 스캔 루프도 멈춘다(수 초짜리 작업이라 그냥 두면 CPU 와 메모리를
    // 계속 문다). 실패해도 재생은 되어야 하므로 catch 로 목록만 비운다.
    void scanReplayCommands(
      {
        initialCols: recording.initialCols,
        initialRows: recording.initialRows,
        segments: recording.segments,
        readSegment: (segmentIndex) =>
          readSessionReplaySegment(recording.recordingId, segmentIndex),
      },
      {
        isCancelled: () => disposed,
        snapshots: snapshotStore,
        snapshotScrollback: () =>
          effectiveTerminalSettingsRef.current?.scrollbackLines ??
          FALLBACK_TERMINAL_SETTINGS.scrollbackLines,
      },
    )
      .then((result) => {
        if (!disposed) {
          setCommandScan(result);
        }
      })
      .catch((error: unknown) => {
        console.error('[replay]', t('replay.scanFailed'), error);
        if (!disposed) {
          setCommandScan({ blocks: [], shellIntegrationDetected: false });
        }
      });
    return () => {
      disposed = true;
    };
  }, [recording, snapshotStore]);

  useEffect(() => {
    let disposed = false;
    void loadSessionReplay(recordingId, teamId)
      .then((nextRecording) => {
        if (disposed) {
          return;
        }
        setRecording(nextRecording);
        setErrorMessage(null);
        setRuntimeErrorMessage(null);
      })
      .catch((error: unknown) => {
        if (disposed) {
          return;
        }
        setErrorMessage(normalizeErrorMessage(error, translate('replay.loadFailed')));
      })
      .finally(() => {
        if (!disposed) {
          setLoading(false);
        }
      });
    return () => {
      disposed = true;
    };
  }, [recordingId, teamId]);

  useEffect(() => {
    const initialSettings = effectiveTerminalSettingsRef.current;
    if (!recording || !terminalContainer || runtimeRef.current || !initialSettings) {
      return;
    }
    try {
      const themePreset = getTerminalThemePreset(initialSettings.terminalThemeId);
      const nextRuntime = createTerminalRuntime({
        container: terminalContainer,
        appearance: {
          theme: themePreset.theme,
          fontFamily: initialSettings.fontFamily,
          fontSize: initialSettings.fontSize,
          scrollbackLines: initialSettings.scrollbackLines,
          lineHeight: initialSettings.lineHeight,
          letterSpacing: initialSettings.letterSpacing,
          minimumContrastRatio: initialSettings.minimumContrastRatio,
          macOptionIsMeta: initialSettings.altIsMeta,
        },
        onData: () => undefined,
        onBinary: () => undefined,
      });
      runtimeRef.current = nextRuntime;
      setRuntime(nextRuntime);
      setRuntimeErrorMessage(null);
      nextRuntime.terminal.options.disableStdin = true;
      return () => {
        nextRuntime.dispose();
        runtimeRef.current = null;
        setRuntime(null);
      };
    } catch (error) {
      runtimeRef.current = null;
      setRuntime(null);
      setRuntimeErrorMessage(
        error instanceof Error
          ? translate('replay.terminalInitFailedWith', { message: error.message })
          : translate('replay.terminalInitFailed'),
      );
      return undefined;
    }
  }, [hasTerminalSettings, recording, terminalContainer]);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    if (!runtime || !effectiveTerminalSettings) {
      return;
    }
    const themePreset = getTerminalThemePreset(effectiveTerminalSettings.terminalThemeId);
    runtime.setAppearance({
      theme: themePreset.theme,
      fontFamily: effectiveTerminalSettings.fontFamily,
      fontSize: effectiveTerminalSettings.fontSize,
      scrollbackLines: effectiveTerminalSettings.scrollbackLines,
      lineHeight: effectiveTerminalSettings.lineHeight,
      letterSpacing: effectiveTerminalSettings.letterSpacing,
      minimumContrastRatio: effectiveTerminalSettings.minimumContrastRatio,
      macOptionIsMeta: effectiveTerminalSettings.altIsMeta,
    });
  }, [effectiveTerminalSettings, runtime]);

  const syncTerminalViewport = useCallback((cols: number, rows: number) => {
    const current = appliedViewportRef.current;
    if (current && current.cols === cols && current.rows === rows) {
      return;
    }
    const nextViewport = { cols, rows };
    appliedViewportRef.current = nextViewport;
    setTerminalViewport(nextViewport);
  }, []);

  // 녹화와 재생 터미널이 준비되면 재생기를 만들고, 첫 구간을 받는 대로 처음부터 재생한다.
  useEffect(() => {
    if (!recording || !runtime || !snapshotStore) {
      return;
    }
    const team = recording.team;
    const player = new ReplayPlayer({
      segments: recording.segments,
      readSegment: (segmentIndex) =>
        readSessionReplaySegment(recording.recordingId, segmentIndex, team?.teamId),
      snapshots: snapshotStore,
      loadSnapshot: team
        ? (ref) => readSessionReplaySnapshot(recording.recordingId, ref.segment, team.teamId)
        : undefined,
      terminal: {
        write: (data) => runtime.write(data),
        resize: (cols, rows) => runtime.terminal.resize(cols, rows),
        reset: () => {
          runtime.terminal.reset();
          // reset() 은 파서를 되돌리지 않는다. 이스케이프나 UTF-8 글자 중간에서 멈춘 채 되감으면 다시 그리는
          // 출력의 앞부분이 그 나머지로 먹혔다(실측: OSC 중간이면 처음 12줄이 사라짐). CAN 은 어느 상태든
          // 바닥으로 돌리고 바닥에서는 아무것도 그리지 않는다. 바이트로 넣어야 UTF-8 해독기도 비운다.
          runtime.write(Uint8Array.of(0x18));
          runtime.terminal.resize(recording.initialCols, recording.initialRows);
          runtime.terminal.clear();
          syncTerminalViewport(recording.initialCols, recording.initialRows);
        },
        pendingOutputSize: () => runtime.pendingOutputSize(),
        afterWrites: (callback) => runtime.scheduleAfterWriteDrain(callback),
      },
      onViewport: syncTerminalViewport,
      onWritesDrained: () => runFrameRef.current(),
    });
    playerRef.current = player;
    goalRef.current = 0;
    let disposed = false;
    void player.whenReady().then(() => {
      if (disposed) {
        return;
      }
      player.advance(0);
      setPositionMs(0);
      setIsPlaying(true);
    });
    return () => {
      disposed = true;
      player.dispose();
      if (playerRef.current === player) {
        playerRef.current = null;
      }
    };
  }, [recording, runtime, snapshotStore, syncTerminalViewport]);

  const requestFrame = useCallback(() => {
    frameTokenRef.current += 1;
    const token = frameTokenRef.current;
    window.requestAnimationFrame(() => {
      if (token === frameTokenRef.current) {
        runFrameRef.current();
      }
    });
  }, []);

  // 한 프레임. 재생기가 지금 위치까지 따라왔고 터미널에 밀린 출력이 적으면 재생 시계를 흘리고, 아니면
  // 세운다 — 구간을 받거나 밀린 출력을 그리는 동안 기다렸다가 멈춘 자리에서 잇는다(건너뛰지 않는다).
  // 재생 중이거나 아직 따라오는 중이면 다음 프레임을 예약한다.
  runFrameRef.current = () => {
    const player = playerRef.current;
    if (!player || !recording) {
      return;
    }
    const now = performance.now();
    let goal = goalRef.current;
    let caughtUp = player.advance(goal);
    if (isPlayingRef.current) {
      if (
        caughtUp &&
        (runtimeRef.current?.pendingOutputSize() ?? 0) <= REPLAY_PENDING_LIMIT_BYTES
      ) {
        const origin = playbackOriginRef.current;
        // 재생 중에는 지금 위치 뒤로 가지 않는다. 뒤로 가는 것은 사용자가 되감을 때(handleSeek)뿐이다.
        const next = Math.min(
          recording.durationMs,
          Math.max(
            goal,
            origin.positionMs + (now - origin.startedAt) * playbackSpeedRef.current,
          ),
        );
        if (next > goal) {
          goal = next;
          goalRef.current = goal;
          caughtUp = player.advance(goal);
        }
      } else {
        playbackOriginRef.current = { positionMs: goal, startedAt: now };
      }
    }
    setPositionMs(goal);
    if (isPlayingRef.current && caughtUp && goal >= recording.durationMs) {
      setIsPlaying(false);
      return;
    }
    if (isPlayingRef.current || !caughtUp) {
      requestFrame();
    }
  };

  useEffect(() => {
    if (!isPlaying || !recording) {
      return;
    }
    // 재생을 시작하거나 속도를 바꾸면 지금 위치에서 다시 잰다.
    playbackOriginRef.current = {
      positionMs: goalRef.current,
      startedAt: performance.now(),
    };
    requestFrame();
  }, [isPlaying, playbackSpeed, recording, requestFrame]);

  useEffect(
    () => () => {
      // 창을 닫으면 예약해 둔 프레임이 아무것도 하지 않게 한다.
      frameTokenRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (!recording) {
      document.title = translate('replay.windowTitle');
      return;
    }
    document.title = recording.title
      ? translate('replay.windowTitleWith', { title: recording.title })
      : translate('replay.windowTitle');
  }, [recording]);

  useEffect(() => {
    publishReplayE2EState(() => ({
      recordingId,
      loading,
      isPlaying,
      positionMs,
      durationMs: totalDurationMs,
      zoomPercent,
      errorMessage,
      runtimeErrorMessage,
      terminalText: runtime ? runtime.captureSnapshot() : "",
    }));

    return () => {
      publishReplayE2EState(() => null);
    };
  }, [
    errorMessage,
    isPlaying,
    loading,
    positionMs,
    recordingId,
    runtime,
    runtimeErrorMessage,
    totalDurationMs,
    zoomPercent,
  ]);

  const handleSeek = useCallback(
    (nextPosition: number) => {
      const clamped = Math.max(0, Math.min(totalDurationMs, nextPosition));
      goalRef.current = clamped;
      setPositionMs(clamped);
      // 재생 중이면 옮긴 자리에서 이어서 재생한다.
      playbackOriginRef.current = { positionMs: clamped, startedAt: performance.now() };
      const player = playerRef.current;
      if (!player) {
        return;
      }
      player.seek(clamped);
      // 그 자리까지 바로 그리지 못하면(구간을 받는 중, 되감기 전에 밀린 출력을 그리는 중) 프레임마다 마저 그린다.
      if (!player.advance(clamped)) {
        requestFrame();
      }
    },
    [requestFrame, totalDurationMs],
  );

  const togglePlayback = useCallback(() => {
    if (!recording) {
      return;
    }
    if (positionMs >= totalDurationMs) {
      handleSeek(0);
    }
    setIsPlaying((current) => !current);
  }, [handleSeek, positionMs, recording, totalDurationMs]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.code !== "Space") {
        return;
      }

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (((target.tagName === "INPUT" &&
          (target as HTMLInputElement).type !== "range") ||
          target.tagName === "SELECT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "BUTTON" ||
          target.isContentEditable))
      ) {
        return;
      }

      event.preventDefault();
      togglePlayback();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [togglePlayback]);

  const handleZoomChange = useCallback((delta: number) => {
    setZoomPercent((current) =>
      Math.max(
        MIN_REPLAY_ZOOM_PERCENT,
        Math.min(MAX_REPLAY_ZOOM_PERCENT, current + delta),
      ),
    );
  }, []);

  return (
    <div className="grid h-full min-h-0 grid-rows-[auto_auto_auto_minmax(0,1fr)] gap-[0.9rem] bg-[linear-gradient(180deg,color-mix(in_srgb,var(--surface-elevated)_97%,white_3%),color-mix(in_srgb,var(--surface)_96%,var(--app-bg)_4%))] p-[0.7rem] text-[var(--text)]">
      <header className="flex items-start justify-between gap-4">
        {/* 호스트명은 창 타이틀바("세션 Replay · <호스트>")에 이미 있어 중복이라 뺀다. */}
        <div className="min-w-0">
          {recording?.connectionDetails ? (
            <div className="truncate text-[0.85rem] text-[var(--text-soft)]">
              {recording.connectionDetails}
            </div>
          ) : null}
          {/* 팀 녹화 — 녹화한 멤버. 개인 기록 동기화로 연 내 다른 기기의 녹화('personal')는 늘 나라 보이지 않는다. */}
          {recording?.team && recording.team.teamId !== 'personal' ? (
            <div className="mt-[0.15rem] flex min-w-0 items-center gap-[0.3rem] text-[0.82rem] text-[var(--text-soft)]">
              <User className="h-[0.8rem] w-[0.8rem] shrink-0" aria-hidden />
              <span className="truncate">{recording.team.authorEmail}</span>
            </div>
          ) : null}
        </div>
        {recording ? (
          <div className="inline-flex flex-wrap items-center gap-2">
            {teamState ? (
              <Tooltip label={teamState.tooltip}>
                <Badge tone={teamState.tone}>{teamState.label}</Badge>
              </Tooltip>
            ) : null}
            <Badge tone="paused">
              {getConnectionKindLabel(recording.connectionKind)}
            </Badge>
            <Badge tone="stopped">Replay</Badge>
          </div>
        ) : null}
      </header>

      {loading ? (
        <EmptyState title={translate('replay.loading')} />
      ) : null}

      {errorMessage ? (
        <EmptyState title={errorMessage} />
      ) : null}

      {runtimeErrorMessage ? (
        <EmptyState title={runtimeErrorMessage} />
      ) : null}

      {recording ? (
        <>
          {/* 터미널에 세로 공간을 주려고 여백을 줄였다. 총 재생 길이는 재생바의
              "00:01 / 03:36" 과 중복이라 카드로 두지 않는다. */}
          <section className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-[0.6rem]">
            {[
              { label: translate('replay.connectStarted'), value: formatTimestamp(recording.connectedAt) },
              {
                label: translate('replay.connectEnded'),
                value:
                  recording.team?.state === 'live'
                    ? translate('teamReplay.inProgress')
                    : formatTimestamp(recording.disconnectedAt),
              },
            ].map((stat) => (
              <div
                key={stat.label}
                className="flex min-w-0 flex-col gap-[0.1rem] rounded-[10px] border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[color-mix(in_srgb,var(--surface-muted)_88%,transparent_12%)] px-[0.9rem] py-[0.5rem]"
              >
                <span className="text-[0.74rem] text-[var(--text-soft)]">
                  {stat.label}
                </span>
                <strong className="min-w-0 truncate text-[0.92rem] tabular-nums">
                  {stat.value}
                </strong>
              </div>
            ))}
          </section>

          <section className="flex flex-wrap items-center gap-3 rounded-[12px] border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[linear-gradient(180deg,color-mix(in_srgb,var(--surface-muted)_96%,white_4%),color-mix(in_srgb,var(--surface)_94%,transparent_6%))] px-[0.9rem] py-[0.5rem] shadow-[inset_0_1px_0_color-mix(in_srgb,white_8%,transparent_92%),0_14px_30px_color-mix(in_srgb,black_10%,transparent_90%)]">
            <Button
              variant="secondary"
              size="sm"
              className="w-[5rem] shrink-0 justify-center px-0 font-bold"
              onClick={togglePlayback}
            >
              {isPlaying ? "Pause" : "Play"}
            </Button>
            <div
              ref={scrubberWrapperRef}
              className="relative min-w-[14rem] flex-[1_1_18rem]"
            >
              <SessionReplayScrubberMarkers
                blocks={commandBlocks}
                durationMs={totalDurationMs}
                hoverTargetRef={scrubberWrapperRef}
              />
              <input
                aria-label="Replay scrubber"
                data-replay-scrubber="true"
                className="w-full"
                style={
                  {
                    "--session-replay-progress": `${progressPercent}%`,
                  } as CSSProperties
                }
                type="range"
                min={0}
                max={Math.max(0, totalDurationMs)}
                step={100}
                value={Math.min(positionMs, totalDurationMs)}
                onChange={(event) => {
                  handleSeek(Number(event.target.value));
                }}
              />
            </div>
            <div className="inline-flex shrink-0 items-center gap-[0.4rem] whitespace-nowrap rounded-full border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[color-mix(in_srgb,var(--surface-strong)_90%,transparent_10%)] px-[0.9rem] py-[0.55rem] text-[0.82rem] text-[var(--text-soft)] [font-variant-numeric:tabular-nums]">
              <span>{formatPlaybackDuration(positionMs)}</span>
              <span>/</span>
              <span>{formatPlaybackDuration(totalDurationMs)}</span>
            </div>
            <div className="inline-flex shrink-0 items-center gap-[0.4rem] rounded-full border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[color-mix(in_srgb,var(--surface-strong)_90%,transparent_10%)] px-[0.4rem] py-[0.4rem]" aria-label="Replay zoom controls">
              <button
                type="button"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--surface-muted)_94%,transparent_6%)] text-base font-bold leading-none text-[var(--text)] disabled:cursor-default disabled:opacity-45"
                aria-label="Zoom out"
                disabled={zoomPercent <= MIN_REPLAY_ZOOM_PERCENT}
                onClick={() => handleZoomChange(-REPLAY_ZOOM_STEP_PERCENT)}
              >
                -
              </button>
              <span className="min-w-[3.1rem] text-center text-[0.82rem] font-bold text-[var(--text-soft)] [font-variant-numeric:tabular-nums]">{zoomPercent}%</span>
              <button
                type="button"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--surface-muted)_94%,transparent_6%)] text-base font-bold leading-none text-[var(--text)] disabled:cursor-default disabled:opacity-45"
                aria-label="Zoom in"
                disabled={zoomPercent >= MAX_REPLAY_ZOOM_PERCENT}
                onClick={() => handleZoomChange(REPLAY_ZOOM_STEP_PERCENT)}
              >
                +
              </button>
            </div>
            <label className="inline-flex shrink-0 items-center gap-[0.55rem] text-[0.82rem] text-[var(--text-soft)]">
              <span className="whitespace-nowrap text-[0.82rem] font-semibold tracking-[0.01em]">{translate('replay.speed')}</span>
              <span className="relative inline-flex focus-within:rounded-full focus-within:ring-4 focus-within:ring-[color-mix(in_srgb,var(--accent-strong)_16%,transparent)] focus-within:ring-offset-2 focus-within:ring-offset-[var(--app-bg)]">
                <select
                  aria-label="Replay speed"
                  className="absolute inset-0 z-[1] h-[2.8rem] min-w-[5.35rem] cursor-pointer appearance-none rounded-full opacity-0"
                  value={String(playbackSpeed)}
                  onChange={(event) =>
                    setPlaybackSpeed(Number(event.target.value))
                  }
                >
                  {REPLAY_SPEED_OPTIONS.map((speed) => (
                    <option key={speed} value={speed}>
                      {speed}x
                    </option>
                  ))}
                </select>
                <span
                  aria-hidden="true"
                  className="inline-flex h-[2.8rem] min-w-[5.35rem] items-center justify-between gap-[0.55rem] rounded-full border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[color-mix(in_srgb,var(--surface-strong)_90%,transparent_10%)] px-[0.9rem] pr-[0.9rem] text-[0.9rem] font-semibold text-[var(--text)] shadow-[inset_0_1px_0_color-mix(in_srgb,white_5%,transparent_95%)]"
                >
                  <span>{playbackSpeed}x</span>
                  <ChevronDown className="h-[0.7rem] w-[0.7rem] text-[var(--text-soft)]" aria-hidden="true" />
                </span>
              </span>
            </label>
          </section>

          {/* 접기 버튼은 터미널과 목록 사이에 둔다 — 그 자리에서 무엇을 접는지가 바로 읽힌다.
              헤더에 두면 배지들과 섞여 버튼인지조차 알기 어렵다. */}
          <div
            className={
              commandPanelOpen
                ? "grid min-h-0 grid-cols-[minmax(0,1fr)_auto_19rem] gap-[0.25rem] max-[900px]:grid-cols-[minmax(0,1fr)_auto]"
                : "grid min-h-0 grid-cols-[minmax(0,1fr)_auto] gap-[0.25rem]"
            }
          >
            <div className="min-h-0 overflow-auto rounded-[12px] border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[color-mix(in_srgb,var(--surface-strong)_94%,transparent_6%)] p-4">
              <div
                data-testid="session-replay-terminal"
                className="min-h-full min-w-full [&_.xterm]:min-h-full [&_.xterm]:h-full [&_.xterm]:w-full [&_.xterm-viewport]:min-h-full [&_.xterm-viewport]:h-full [&_.xterm-viewport]:w-full [&_.xterm-viewport]:bg-transparent"
                ref={terminalRef}
                style={terminalSurfaceStyle}
              />
            </div>
            <button
              type="button"
              onClick={() => setCommandPanelOpen((current) => !current)}
              aria-expanded={commandPanelOpen}
              aria-label={translate(commandPanelOpen ? 'replay.collapseCommands' : 'replay.expandCommands')}
              title={translate(commandPanelOpen ? 'replay.collapseCommands' : 'replay.expandCommands')}
              className="flex h-12 w-[16px] shrink-0 items-center justify-center self-center rounded-[6px] border border-transparent text-[var(--text-soft)] transition-colors duration-150 hover:border-[var(--border)] hover:bg-[color-mix(in_srgb,var(--surface-muted)_88%,transparent_12%)] hover:text-[var(--text)]"
            >
              {commandPanelOpen ? (
                <ChevronRight className="h-3.5 w-3.5" />
              ) : (
                <ChevronLeft className="h-3.5 w-3.5" />
              )}
            </button>
            {commandPanelOpen ? (
              <SessionReplayCommandPanel
                blocks={commandBlocks}
                scanning={commandScan === null}
                shellIntegrationDetected={
                  commandScan?.shellIntegrationDetected ?? false
                }
                notice={
                  recording.team && recording.team.commands === null
                    ? translate('teamReplay.unsupported')
                    : null
                }
                activeBlockId={activeCommandBlockId}
                onSeek={handleSeek}
                className="max-[900px]:hidden"
              />
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
