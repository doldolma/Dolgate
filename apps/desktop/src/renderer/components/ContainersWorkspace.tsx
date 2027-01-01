import {
  Component,
  type ErrorInfo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { getHostBadgeLabel, isAwsEc2HostRecord, isAwsEcsHostRecord, isPort } from "@shared";
import type { HostContainerDetails, HostRecord } from "@shared";
import { cn } from "../lib/cn";
import { resolveHostTailnetId } from "../lib/host-tailnet";
import { RefreshCw } from "../ui/icons";
import { getHostBadgeTone, getHostTypeLabel } from "./host-browser/hostDisplay";
import { formatConnectionProgressStageLabel } from "../lib/connection-progress";
import type {
  ContainerTunnelTabState,
  ContainersWorkspacePanel,
  HostContainerLogsRefreshOptions,
  HostContainersTabState,
  LogsAbsoluteRangeValue,
  LogsRangeMode,
  LogsRelativeRangeValue,
  PendingContainersInteractiveAuth,
} from "../store/createAppStore";
import { connectFailureCopy, resolveConnectionFailurePresentation } from "../store/utils";
import { useContainersWorkspaceController } from "../controllers/useContainersWorkspaceController";
import { DialogBackdrop } from "./DialogBackdrop";
import {
  Button,
  Card,
  EmptyState,
  FieldGroup,
  FilterRow,
  Input,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalShell,
  NoticeCard,
  PanelSection,
  SelectField,
  SectionLabel,
  StatusBadge,
  TabButton,
  Tabs,
  ToggleSwitch,
  Toolbar,
} from "../ui";
import {
  UPlotMetricChart,
  type MetricChartSeriesDefinition,
} from "./UPlotMetricChart";
import { ConnectionStatusOverlay } from "./ConnectionStatusOverlay";
import { AwsKeyDialog } from "./teams/AwsKeyDialog";
import { resolveConnectionStages } from "./terminal-workspace/connectionStages";
import { useAppStore } from "../store/appStore";
import { ConnectionHopSteps } from "./ConnectionHopSteps";
import { TerminalInteractiveAuthOverlay } from "./terminal-workspace/TerminalInteractiveAuthOverlay";
import {
  countLocalFindMatches,
  LogLocalFindBar,
  renderLocalFindHighlightedText,
  shouldOpenLogLocalFind,
  type LocalFindHighlightOptions,
} from "./LogLocalFind";
import { LogsRangePickerDialog } from "./LogsRangePickerDialog";
import {
  createDefaultLogsRelativeRange,
  formatLogsRangeLabel,
  normalizeLogsAbsoluteRange,
  normalizeLogsRelativeRange,
} from "../lib/log-range";
import { Trans, useTranslation } from "react-i18next";
import { getFormatLocale, t } from '../i18n';

interface ContainersWorkspaceProps {
  host: HostRecord;
  tab: HostContainersTabState;
  isActive: boolean;
  /** 답을 기다리는 컨테이너 인증들. 탭마다 자기 호스트의 것을 고른다. */
  interactiveAuths: PendingContainersInteractiveAuth[];
  onRefresh: (hostId: string) => Promise<void>;
  onRetryConnection: (hostId: string) => Promise<void>;
  onClose: (hostId: string) => Promise<void>;
  onSelectContainer: (
    hostId: string,
    containerId: string | null,
  ) => Promise<void>;
  onSetPanel: (hostId: string, panel: ContainersWorkspacePanel) => void;
  onSetTunnelState: (
    hostId: string,
    containerId: string,
    state: ContainerTunnelTabState | null,
  ) => void;
  onRefreshLogs: (
    hostId: string,
    options?: HostContainerLogsRefreshOptions,
  ) => Promise<void>;
  onLoadMoreLogs: (hostId: string) => Promise<void>;
  onSetLogsFollow: (hostId: string, enabled: boolean) => void;
  onSetLogsSearchQuery: (hostId: string, query: string) => void;
  onSearchLogs: (hostId: string) => Promise<void>;
  onClearLogsSearch: (hostId: string) => void;
  onRefreshMetrics: (hostId: string) => Promise<void>;
  onRunAction: (
    hostId: string,
    action: "start" | "stop" | "restart" | "remove",
  ) => Promise<void>;
  onOpenShell: (hostId: string, containerId: string) => Promise<void>;
  onRespondInteractiveAuth: (
    challengeId: string,
    responses: string[],
  ) => Promise<void>;
  onReopenInteractiveAuthUrl: () => Promise<void>;
  /** 카드를 내린다. 어느 것인지 반드시 지목한다 — 인자가 없으면 스토어가 전부 비운다. */
  onClearInteractiveAuth: (challengeId?: string) => void;
}

type ContainerStatusTone = "running" | "starting" | "paused" | "stopped";

interface ContainerStatusPresentation {
  label: string;
  tone: ContainerStatusTone;
  uptime: string | null;
}

interface DerivedContainerMetricsPoint {
  recordedAtMs: number;
  cpuPercent: number;
  memoryPercent: number;
  memoryUsedBytes: number;
  memoryLimitBytes: number;
  networkRxRate: number;
  networkTxRate: number;
  blockReadRate: number;
  blockWriteRate: number;
}

interface ParsedContainerLogLine {
  raw: string;
  message: string;
  timestampRaw: string | null;
  timestampLabel: string | null;
}

type AnsiForegroundTone =
  | "black"
  | "red"
  | "green"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan"
  | "white"
  | "brightBlack"
  | "brightRed"
  | "brightGreen"
  | "brightYellow"
  | "brightBlue"
  | "brightMagenta"
  | "brightCyan"
  | "brightWhite";

interface AnsiStyledSegment {
  text: string;
  foreground: AnsiForegroundTone | null;
  bold: boolean;
}

const containerLogTimestampPattern =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))(?:\s(.*))?$/;
const ansiControlSequencePattern =
  // Strip common ANSI CSI/OSC escape sequences from container log display text.
  /\u001B(?:\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\[[0-?]*[ -/]*[@-~])/g;
const ansiSgrPattern = /\u001B\[([0-9;]*)m/g;

const ansiForegroundCodeMap = new Map<number, AnsiForegroundTone>([
  [30, "black"],
  [31, "red"],
  [32, "green"],
  [33, "yellow"],
  [34, "blue"],
  [35, "magenta"],
  [36, "cyan"],
  [37, "white"],
  [90, "brightBlack"],
  [91, "brightRed"],
  [92, "brightGreen"],
  [93, "brightYellow"],
  [94, "brightBlue"],
  [95, "brightMagenta"],
  [96, "brightCyan"],
  [97, "brightWhite"],
]);

const ansiToneClasses: Record<AnsiForegroundTone, string> = {
  black: "text-[var(--ansi-black)]",
  red: "text-[var(--ansi-red)]",
  green: "text-[var(--ansi-green)]",
  yellow: "text-[var(--ansi-yellow)]",
  blue: "text-[var(--ansi-blue)]",
  magenta: "text-[var(--ansi-magenta)]",
  cyan: "text-[var(--ansi-cyan)]",
  white: "text-[var(--ansi-white)]",
  brightBlack: "text-[var(--ansi-bright-black)]",
  brightRed: "text-[var(--ansi-bright-red)]",
  brightGreen: "text-[var(--ansi-bright-green)]",
  brightYellow: "text-[var(--ansi-bright-yellow)]",
  brightBlue: "text-[var(--ansi-bright-blue)]",
  brightMagenta: "text-[var(--ansi-bright-magenta)]",
  brightCyan: "text-[var(--ansi-bright-cyan)]",
  brightWhite: "text-[var(--ansi-bright-white)]",
};

const detailCardClass =
  "grid gap-[0.9rem] rounded-[12px] border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[color-mix(in_srgb,var(--surface-strong)_90%,transparent_10%)] px-[0.9rem] py-[0.9rem]";
const summaryGridClass =
  "grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-[0.9rem]";
const summaryCardClass =
  "grid min-w-0 gap-[0.4rem] rounded-[12px] border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[color-mix(in_srgb,var(--surface-strong)_90%,transparent_10%)] px-[0.9rem] py-[0.9rem]";
const emptyDetailClass =
  "rounded-[10px] bg-[color-mix(in_srgb,var(--surface)_82%,transparent_18%)] px-4 py-4 text-[var(--text-soft)]";
const logsOutputClass =
  "select-text grid min-h-0 flex-1 content-start gap-[0.4rem] overflow-auto rounded-[12px] border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[rgba(7,13,24,0.88)] px-[1.1rem] py-4 text-[rgba(226,234,255,0.92)]";
const detailPanelTabsClass =
  "gap-[0.55rem] rounded-[12px] border border-[var(--border)] bg-[color-mix(in_srgb,var(--surface-muted)_86%,transparent_14%)] p-[0.4rem] shadow-none";
const detailPanelTabButtonBaseClass =
  "min-w-[5.75rem] border border-transparent bg-[color-mix(in_srgb,var(--surface)_18%,transparent_82%)] text-[color-mix(in_srgb,var(--text-soft)_90%,black_10%)] shadow-none";
const detailPanelTabButtonActiveClass =
  "border-[var(--selection-border)] bg-[var(--selection-tint)] text-[var(--accent-strong)] shadow-none";
const detailPanelTabButtonInactiveClass =
  "hover:border-[color-mix(in_srgb,var(--border)_80%,white_20%)] hover:bg-[color-mix(in_srgb,var(--surface)_56%,transparent_44%)] hover:text-[var(--text)] disabled:border-transparent disabled:bg-transparent disabled:text-[color-mix(in_srgb,var(--text-soft)_70%,transparent_30%)] disabled:opacity-70";

function formatCreatedAt(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return parsed.toLocaleString(getFormatLocale());
}

function formatKeyValuePairs(
  pairs: Array<{ key: string; value: string }>,
  emptyMessage: string,
) {
  if (pairs.length === 0) {
    return <div className={emptyDetailClass}>{emptyMessage}</div>;
  }

  return (
    <div className="grid gap-3">
      {pairs.map((pair) => (
        <div
          key={`${pair.key}:${pair.value}`}
          className="grid gap-[0.25rem] rounded-[10px] bg-[color-mix(in_srgb,var(--surface)_72%,transparent_28%)] px-[0.9rem] py-[0.9rem]"
        >
          <dt className="text-[0.82rem] text-[var(--text-soft)]">{pair.key}</dt>
          <dd className="m-0 break-words whitespace-pre-wrap">
            {pair.value || "-"}
          </dd>
        </div>
      ))}
    </div>
  );
}

export function shortenContainerImage(image: string): string {
  const trimmed = image.trim();
  if (!trimmed) {
    return "-";
  }

  const segments = trimmed.split("/").filter(Boolean);
  return segments.at(-1) ?? trimmed;
}

function titleCase(value: string): string {
  if (!value) {
    return value;
  }
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

export function formatContainerLogTimestamp(value: string): string | null {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return new Intl.DateTimeFormat(getFormatLocale(), {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(parsed);
}

export function stripAnsiControlSequences(value: string): string {
  return value.replace(ansiControlSequencePattern, "");
}

export function parseAnsiStyledSegments(value: string): AnsiStyledSegment[] {
  if (!value) {
    return [];
  }

  const segments: AnsiStyledSegment[] = [];
  let foreground: AnsiForegroundTone | null = null;
  let bold = false;
  let lastIndex = 0;

  function pushText(text: string) {
    const cleaned = stripAnsiControlSequences(text);
    if (!cleaned) {
      return;
    }
    segments.push({
      text: cleaned,
      foreground,
      bold,
    });
  }

  for (const match of value.matchAll(ansiSgrPattern)) {
    const matchIndex = match.index ?? 0;
    pushText(value.slice(lastIndex, matchIndex));
    lastIndex = matchIndex + match[0].length;

    const codes =
      match[1]?.length
        ? match[1]
            .split(";")
            .map((part) => Number.parseInt(part, 10))
            .filter((code) => Number.isFinite(code))
        : [0];

    for (let index = 0; index < codes.length; index += 1) {
      const code = codes[index];
      if (code === 0) {
        foreground = null;
        bold = false;
        continue;
      }
      if (code === 1) {
        bold = true;
        continue;
      }
      if (code === 22) {
        bold = false;
        continue;
      }
      if (code === 39) {
        foreground = null;
        continue;
      }
      const mappedForeground = ansiForegroundCodeMap.get(code);
      if (mappedForeground) {
        foreground = mappedForeground;
        continue;
      }
      if (code === 38 || code === 48) {
        const mode = codes[index + 1];
        if (mode === 5) {
          index += 2;
        } else if (mode === 2) {
          index += 4;
        }
      }
    }
  }

  pushText(value.slice(lastIndex));

  return segments;
}

export function parseContainerLogLine(line: string): ParsedContainerLogLine {
  const match = line.match(containerLogTimestampPattern);
  if (!match) {
    return {
      raw: line,
      message: line,
      timestampRaw: null,
      timestampLabel: null,
    };
  }

  const timestampRaw = match[1];
  const timestampLabel = formatContainerLogTimestamp(timestampRaw);
  if (!timestampLabel) {
    return {
      raw: line,
      message: line,
      timestampRaw: null,
      timestampLabel: null,
    };
  }

  return {
    raw: line,
    message: match[2] ?? "",
    timestampRaw,
    timestampLabel,
  };
}

function countAnsiStyledLocalFindMatches(value: string, query: string): number {
  const segments = parseAnsiStyledSegments(value);
  if (segments.length === 0) {
    return countLocalFindMatches(stripAnsiControlSequences(value), query);
  }
  return segments.reduce(
    (sum, segment) => sum + countLocalFindMatches(segment.text, query),
    0,
  );
}

function renderAnsiStyledMessage(
  value: string,
  localFindQuery = "",
  localFind?: LocalFindHighlightOptions,
) {
  const segments = parseAnsiStyledSegments(value);
  if (segments.length === 0) {
    const cleaned = stripAnsiControlSequences(value) || "\u00A0";
    if (!localFind || !localFindQuery.trim()) {
      return cleaned;
    }
    return renderLocalFindHighlightedText(cleaned, localFindQuery, localFind).nodes;
  }

  let matchIndexOffset = localFind?.matchIndexOffset ?? 0;
  return segments.map((segment, index) => {
    const highlighted =
      localFind && localFindQuery.trim()
        ? renderLocalFindHighlightedText(segment.text, localFindQuery, {
            ...localFind,
            matchIndexOffset,
            keyPrefix: `${localFind.keyPrefix ?? "container"}:${index}`,
          })
        : null;
    matchIndexOffset += highlighted?.matchCount ?? 0;

    return (
      <span
        key={`${index}:${segment.text}:${segment.foreground ?? "plain"}:${segment.bold ? "bold" : "normal"}`}
        className={cn(
          segment.bold ? "font-bold" : "",
          segment.foreground ? ansiToneClasses[segment.foreground] : "",
        )}
        data-ansi-tone={segment.foreground ?? undefined}
        data-ansi-bold={segment.bold ? "true" : undefined}
      >
        {highlighted?.nodes ?? segment.text}
      </span>
    );
  });
}

export function getContainerStatusPresentation(
  rawStatus: string,
): ContainerStatusPresentation {
  const normalized = rawStatus.trim();
  const lowered = normalized.toLowerCase();

  if (lowered.startsWith("up ")) {
    return {
      label: "Running",
      tone: "running",
      uptime: normalized.slice(3).trim() || null,
    };
  }

  if (lowered.includes("restarting")) {
    return {
      label: "Restarting",
      tone: "starting",
      uptime: null,
    };
  }

  if (lowered.includes("paused")) {
    return {
      label: "Paused",
      tone: "paused",
      uptime: null,
    };
  }

  if (
    lowered.includes("exited") ||
    lowered.includes("stopped") ||
    lowered.includes("dead")
  ) {
    return {
      label: "Stopped",
      tone: "stopped",
      uptime: null,
    };
  }

  if (lowered.includes("created")) {
    return {
      label: "Created",
      tone: "stopped",
      uptime: null,
    };
  }

  return {
    label: titleCase(normalized || "Unknown"),
    tone: "stopped",
    uptime: null,
  };
}

function canStartContainer(rawStatus: string): boolean {
  const lowered = rawStatus.trim().toLowerCase();
  return (
    lowered === "exited" ||
    lowered === "stopped" ||
    lowered === "dead" ||
    lowered === "created" ||
    lowered.includes("exited") ||
    lowered.includes("stopped") ||
    lowered.includes("dead") ||
    lowered.includes("created")
  );
}

function canStopContainer(rawStatus: string): boolean {
  const lowered = rawStatus.trim().toLowerCase();
  return (
    lowered === "running" ||
    lowered === "paused" ||
    lowered === "restarting" ||
    lowered.startsWith("up ") ||
    lowered.includes("restarting") ||
    lowered.includes("paused")
  );
}

function canRestartContainer(rawStatus: string): boolean {
  return canStopContainer(rawStatus);
}

function canRemoveContainer(rawStatus: string): boolean {
  return !canStopContainer(rawStatus);
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  const digits = size >= 100 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${units[unitIndex]}`;
}

function formatBytesPerSecond(value: number): string {
  return `${formatBytes(value)}/s`;
}

function formatPercentValue(value: number): string {
  if (!Number.isFinite(value)) {
    return "0%";
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)}%`;
}

function deriveContainerMetricsPoints(
  samples: HostContainersTabState["metricsSamples"],
): DerivedContainerMetricsPoint[] {
  return samples.map((sample, index) => {
    const previous = index > 0 ? samples[index - 1] : null;
    const deltaSeconds = previous
      ? Math.max(
          (new Date(sample.recordedAt).getTime() -
            new Date(previous.recordedAt).getTime()) /
            1000,
          1,
        )
      : 1;
    return {
      recordedAtMs: new Date(sample.recordedAt).getTime(),
      cpuPercent: sample.cpuPercent,
      memoryPercent: sample.memoryPercent,
      memoryUsedBytes: sample.memoryUsedBytes,
      memoryLimitBytes: sample.memoryLimitBytes,
      networkRxRate: previous
        ? Math.max(sample.networkRxBytes - previous.networkRxBytes, 0) /
          deltaSeconds
        : 0,
      networkTxRate: previous
        ? Math.max(sample.networkTxBytes - previous.networkTxBytes, 0) /
          deltaSeconds
        : 0,
      blockReadRate: previous
        ? Math.max(sample.blockReadBytes - previous.blockReadBytes, 0) /
          deltaSeconds
        : 0,
      blockWriteRate: previous
        ? Math.max(sample.blockWriteBytes - previous.blockWriteBytes, 0) /
          deltaSeconds
        : 0,
    };
  });
}

function resolveCpuMetricChartRange(
  cpuValues: number[],
): readonly [number, number] {
  const validValues = cpuValues.filter((value) => Number.isFinite(value));
  if (validValues.length === 0) {
    return [0, 100];
  }

  const maxCpu = Math.max(0, ...validValues);
  const paddedUpperBound = Math.ceil((maxCpu * 1.05) / 10) * 10;
  return [0, Math.max(100, paddedUpperBound)];
}

function matchesContainerLogQuery(line: string, query: string): boolean {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return true;
  }
  return line.toLowerCase().includes(normalizedQuery);
}

function createEmptyContainerTunnelState(): ContainerTunnelTabState {
  return {
    containerId: "",
    containerName: "",
    networkName: "",
    targetPort: "",
    bindPort: "0",
    autoLocalPort: true,
    loading: false,
    error: null,
    runtime: null,
  };
}

function arePortForwardRuntimeRecordsEqual(
  left: ContainerTunnelTabState["runtime"],
  right: ContainerTunnelTabState["runtime"],
): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return (
    left.ruleId === right.ruleId &&
    left.hostId === right.hostId &&
    left.transport === right.transport &&
    left.bindAddress === right.bindAddress &&
    left.bindPort === right.bindPort &&
    left.status === right.status &&
    left.updatedAt === right.updatedAt &&
    left.startedAt === right.startedAt &&
    left.mode === right.mode &&
    left.method === right.method &&
    left.message === right.message
  );
}

function areContainerTunnelTabStatesEqual(
  left: ContainerTunnelTabState | null | undefined,
  right: ContainerTunnelTabState | null | undefined,
): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return (
    left.containerId === right.containerId &&
    left.containerName === right.containerName &&
    left.networkName === right.networkName &&
    left.targetPort === right.targetPort &&
    left.bindPort === right.bindPort &&
    left.autoLocalPort === right.autoLocalPort &&
    left.loading === right.loading &&
    left.error === right.error &&
    arePortForwardRuntimeRecordsEqual(left.runtime, right.runtime)
  );
}

function getTunnelEligibleNetworks(details: HostContainerDetails | null) {
  const networks = Array.isArray(details?.networks) ? details.networks : [];
  return networks.filter((network) => Boolean(network.ipAddress?.trim()));
}

function getTunnelEligiblePorts(details: HostContainerDetails | null) {
  const ports = Array.isArray(details?.ports) ? details.ports : [];
  return ports.filter(
    (port) => port.protocol === "tcp" && port.containerPort > 0,
  );
}

function resolveDefaultTunnelNetworkName(
  details: HostContainerDetails | null,
  currentValue: string,
): string {
  const eligibleNetworks = getTunnelEligibleNetworks(details);
  if (eligibleNetworks.length === 0) {
    return "";
  }
  if (eligibleNetworks.some((network) => network.name === currentValue)) {
    return currentValue;
  }
  return eligibleNetworks[0]?.name ?? "";
}

function resolveDefaultTunnelTargetPort(
  details: HostContainerDetails | null,
  currentValue: string,
): string {
  const eligiblePorts = getTunnelEligiblePorts(details);
  if (eligiblePorts.length === 0) {
    return "";
  }
  if (
    eligiblePorts.some((port) => String(port.containerPort) === currentValue)
  ) {
    return currentValue;
  }
  return eligiblePorts[0] ? String(eligiblePorts[0].containerPort) : "";
}

function buildDefaultContainerTunnelState(
  containerId: string,
  containerName: string,
  details: HostContainerDetails | null,
): ContainerTunnelTabState {
  return {
    ...createEmptyContainerTunnelState(),
    containerId,
    containerName,
    networkName: resolveDefaultTunnelNetworkName(details, ""),
    targetPort: resolveDefaultTunnelTargetPort(details, ""),
  };
}

function hydrateContainerTunnelState(
  containerId: string,
  containerName: string,
  details: HostContainerDetails | null,
  tunnelState: ContainerTunnelTabState | null | undefined,
): ContainerTunnelTabState {
  if (!tunnelState) {
    return buildDefaultContainerTunnelState(containerId, containerName, details);
  }

  return {
    ...tunnelState,
    containerId,
    containerName,
    networkName: details
      ? resolveDefaultTunnelNetworkName(details, tunnelState.networkName)
      : tunnelState.networkName,
    targetPort: details
      ? resolveDefaultTunnelTargetPort(details, tunnelState.targetPort)
      : tunnelState.targetPort,
    loading: false,
    error: null,
  };
}

function normalizePersistedContainerTunnelState(
  tunnelState: ContainerTunnelTabState,
): ContainerTunnelTabState | null {
  const nextState: ContainerTunnelTabState = {
    ...tunnelState,
    loading: false,
    error: null,
  };
  const shouldClear =
    !nextState.runtime &&
    !nextState.networkName &&
    !nextState.targetPort &&
    nextState.autoLocalPort &&
    (nextState.bindPort === "" || nextState.bindPort === "0");
  return shouldClear ? null : nextState;
}

export class ContainerTunnelErrorBoundary extends Component<
  { resetKey: string; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Failed to render container tunnel panel.", error, info);
  }

  componentDidUpdate(prevProps: Readonly<{ resetKey: string }>) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <NoticeCard tone="danger" title={t("containers.tunnel.errorTitle")}>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              this.setState({ hasError: false });
            }}
          >
            {t("containers.tunnel.retry")}
          </Button>
        </NoticeCard>
      );
    }
    return this.props.children;
  }
}

interface ContainerTunnelPanelProps {
  selectedContainer: HostContainersTabState["items"][number] | null;
  selectedContainerDetails: HostContainerDetails | null;
  detailsLoading: boolean;
  tunnelState: ContainerTunnelTabState;
  onUpdateTunnelState: (
    updater: (previous: ContainerTunnelTabState) => ContainerTunnelTabState,
  ) => void;
  onStartTunnel: () => void;
  onStopTunnel: () => void;
}

function ContainerTunnelPanel({
  selectedContainer,
  selectedContainerDetails,
  detailsLoading,
  tunnelState,
  onUpdateTunnelState,
  onStartTunnel,
  onStopTunnel,
}: ContainerTunnelPanelProps) {
  const { t: translate } = useTranslation();
  const tunnelNetworks = useMemo(
    () => getTunnelEligibleNetworks(selectedContainerDetails),
    [selectedContainerDetails],
  );
  const tunnelPorts = useMemo(
    () => getTunnelEligiblePorts(selectedContainerDetails),
    [selectedContainerDetails],
  );
  const isSelectedContainerRunning =
    selectedContainerDetails?.status.trim().toLowerCase() === "running";
  const canStartTunnel =
    !!selectedContainer &&
    !!selectedContainerDetails &&
    isSelectedContainerRunning &&
    !tunnelState.runtime &&
    !tunnelState.loading &&
    !!tunnelState.networkName &&
    !!tunnelState.targetPort &&
    (tunnelState.autoLocalPort ||
      (!!tunnelState.bindPort && Number(tunnelState.bindPort) > 0));
  const isTunnelFormDisabled =
    !selectedContainer ||
    !selectedContainerDetails ||
    detailsLoading ||
    tunnelState.loading ||
    !!tunnelState.runtime;
  const tunnelRuntimeLocalEndpoint = tunnelState.runtime
    ? `${tunnelState.runtime.bindAddress}:${tunnelState.runtime.bindPort || "auto"}`
    : null;
  const tunnelRuntimeRemoteEndpoint =
    tunnelState.networkName && tunnelState.targetPort
      ? `${tunnelState.networkName}:${tunnelState.targetPort}`
      : null;

  if (!selectedContainer) {
    return (
      <EmptyState
        title={translate("containers.tunnel.emptyTitle")}
        description={translate("containers.tunnel.emptyDescription")}
      />
    );
  }

  if (detailsLoading && !selectedContainerDetails) {
    return (
      <div className={emptyDetailClass}>{translate("containers.tunnel.preparing")}</div>
    );
  }

  return (
    <PanelSection className="min-h-0 overflow-y-auto pr-px">
      <div className="grid gap-[0.9rem] md:grid-cols-2">
        <FieldGroup label="Network">
          <SelectField
            value={tunnelState.networkName}
            disabled={isTunnelFormDisabled}
            onChange={(event) => {
              onUpdateTunnelState((previous) => ({
                ...previous,
                networkName: event.target.value,
              }));
            }}
          >
            {tunnelNetworks.length === 0 ? (
              <option value="">{translate("containers.tunnel.noNetwork")}</option>
            ) : null}
            {tunnelNetworks.map((network) => (
              <option key={network.name} value={network.name}>
                {network.name}
              </option>
            ))}
          </SelectField>
        </FieldGroup>
        <FieldGroup label="Port">
          <SelectField
            value={tunnelState.targetPort}
            disabled={isTunnelFormDisabled || tunnelPorts.length === 0}
            onChange={(event) => {
              onUpdateTunnelState((previous) => ({
                ...previous,
                targetPort: event.target.value,
              }));
            }}
          >
            {tunnelPorts.length === 0 ? (
              <option value="">{translate("containers.tunnel.noPort")}</option>
            ) : null}
            {tunnelPorts.map((port) => (
              <option
                key={`${port.containerPort}/${port.protocol}`}
                value={String(port.containerPort)}
              >
                {port.containerPort}/{port.protocol}
              </option>
            ))}
          </SelectField>
        </FieldGroup>
        <FieldGroup label="Local port" className="md:col-span-2">
          <div className="grid gap-3">
            <ToggleSwitch
              checked={tunnelState.autoLocalPort}
              aria-label="Auto (random)"
              label="Auto (random)"
              description={translate("containers.tunnel.autoPortDescription")}
              disabled={isTunnelFormDisabled}
              onClick={() => {
                onUpdateTunnelState((previous) => ({
                  ...previous,
                  autoLocalPort: !previous.autoLocalPort,
                  bindPort: previous.autoLocalPort
                    ? previous.bindPort || "9000"
                    : "0",
                }));
              }}
            />
            <Input
              type="number"
              className="min-h-[2.35rem] rounded-[10px] bg-[var(--surface)] px-[0.7rem] py-[0.4rem]"
              value={tunnelState.bindPort}
              placeholder="0"
              disabled={isTunnelFormDisabled || tunnelState.autoLocalPort}
              onChange={(event) => {
                onUpdateTunnelState((previous) => ({
                  ...previous,
                  bindPort: event.target.value,
                }));
              }}
            />
          </div>
        </FieldGroup>
      </div>

      {tunnelState.runtime ? (
        <div className="grid gap-[0.9rem] rounded-[12px] border border-[var(--selection-border)] bg-[var(--selection-tint)] px-4 py-[0.9rem] shadow-none">
          <div className="flex items-center justify-between gap-3">
            <strong>{translate("containers.tunnel.statusTitle")}</strong>
            <StatusBadge tone={tunnelState.runtime.status === "running" ? "running" : "stopped"}>
              {tunnelState.runtime.status === "running"
                ? "Running"
                : tunnelState.runtime.status}
            </StatusBadge>
          </div>
          <div className="grid gap-[0.9rem] md:grid-cols-2">
            <div className="grid gap-[0.25rem]">
              <span className="text-[0.76rem] font-semibold uppercase tracking-[0.02em] text-[var(--text-soft)]">
                Local
              </span>
              <strong className="break-words text-[1rem] leading-[1.35]">
                {tunnelRuntimeLocalEndpoint}
              </strong>
            </div>
            <div className="grid gap-[0.25rem]">
              <span className="text-[0.76rem] font-semibold uppercase tracking-[0.02em] text-[var(--text-soft)]">
                Remote
              </span>
              <strong className="break-words text-[1rem] leading-[1.35]">
                {tunnelRuntimeRemoteEndpoint}
              </strong>
            </div>
          </div>
        </div>
      ) : null}

      {tunnelState.error ? (
        <NoticeCard tone="danger" role="alert">
          {tunnelState.error}
        </NoticeCard>
      ) : null}

      <div className="flex justify-end gap-[0.55rem]">
        {tunnelState.runtime ? (
          <Button type="button" variant="secondary" disabled={tunnelState.loading} onClick={onStopTunnel}>
            {tunnelState.loading ? translate("containers.tunnel.stopping") : "Stop"}
          </Button>
        ) : (
          <Button type="button" variant="primary" disabled={!canStartTunnel} onClick={onStartTunnel}>
            {tunnelState.loading ? translate("containers.tunnel.starting") : "Start tunnel"}
          </Button>
        )}
      </div>
    </PanelSection>
  );
}

function OverviewSection({
  details,
  statusSummary,
}: {
  details: HostContainerDetails | null;
  statusSummary?: string | null;
}) {
  const { t: translate } = useTranslation();
  if (!details) {
    return (
      <EmptyState
        title={translate("containers.overview.emptyTitle")}
        description={translate("containers.overview.emptyDescription")}
      />
    );
  }

  const statusPresentation = getContainerStatusPresentation(
    statusSummary || details.status,
  );
  const shortImage = shortenContainerImage(details.image);

  return (
    <PanelSection className="min-h-0 overflow-y-auto pr-px">
      <div className={summaryGridClass} data-testid="containers-overview-summary-grid">
        <div className={summaryCardClass}>
          <span className="text-[0.82rem] text-[var(--text-soft)]">ID</span>
          <strong
            title={details.id}
            data-testid="containers-overview-summary-id"
            className="min-w-0 leading-[1.35] [overflow-wrap:anywhere]"
          >
            {details.id}
          </strong>
        </div>
        <div className={summaryCardClass}>
          <span className="text-[0.82rem] text-[var(--text-soft)]">{translate("containers.overview.image")}</span>
          <strong
            title={details.image}
            data-testid="containers-overview-summary-image"
            className="min-w-0 leading-[1.35] [overflow-wrap:anywhere]"
          >
            {shortImage}
          </strong>
        </div>
        <div className={summaryCardClass}>
          <span className="text-[0.82rem] text-[var(--text-soft)]">{translate("containers.overview.status")}</span>
          <strong className="min-w-0 leading-[1.35]">{details.status}</strong>
        </div>
        <div className={summaryCardClass}>
          <span className="text-[0.82rem] text-[var(--text-soft)]">Uptime</span>
          <strong className="min-w-0 leading-[1.35]">
            {statusPresentation.uptime || "-"}
          </strong>
        </div>
        <div className={summaryCardClass}>
          <span className="text-[0.82rem] text-[var(--text-soft)]">{translate("containers.overview.createdAt")}</span>
          <strong className="min-w-0 leading-[1.35] [overflow-wrap:anywhere]">
            {formatCreatedAt(details.createdAt)}
          </strong>
        </div>
      </div>

      <div className={detailCardClass}>
        <div className="flex items-center justify-between gap-3">
          <h3>{translate("containers.overview.runtimeInfo")}</h3>
        </div>
        <dl className="grid gap-[0.9rem]">
          <div className="grid gap-[0.25rem]">
            <dt className="text-[0.82rem] text-[var(--text-soft)]">Entrypoint</dt>
            <dd className="m-0 break-words whitespace-pre-wrap">{details.entrypoint || "-"}</dd>
          </div>
          <div className="grid gap-[0.25rem]">
            <dt className="text-[0.82rem] text-[var(--text-soft)]">Command</dt>
            <dd className="m-0 break-words whitespace-pre-wrap">{details.command || "-"}</dd>
          </div>
        </dl>
      </div>

      <div className={detailCardClass}>
        <div className="flex items-center justify-between gap-3">
          <h3>{translate("containers.overview.mounts")}</h3>
        </div>
        {details.mounts.length === 0 ? (
          <div className={emptyDetailClass}>{translate("containers.overview.noMounts")}</div>
        ) : (
          <div className="grid gap-[0.7rem]">
            {details.mounts.map((mount) => (
              <div
                key={`${mount.source}:${mount.destination}`}
                className="grid gap-[0.25rem] rounded-[10px] bg-[color-mix(in_srgb,var(--surface)_72%,transparent_28%)] px-[0.9rem] py-[0.9rem]"
              >
                <strong className="break-words">{mount.destination}</strong>
                <span className="text-[var(--text-soft)]">{mount.source}</span>
                <small className="text-[var(--text-soft)]">
                  {mount.type}
                  {mount.mode ? ` · ${mount.mode}` : ""}
                  {mount.readOnly ? " · read-only" : ""}
                </small>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className={detailCardClass}>
        <div className="flex items-center justify-between gap-3">
          <h3>{translate("containers.overview.networks")}</h3>
        </div>
        {details.networks.length === 0 ? (
          <div className={emptyDetailClass}>{translate("containers.overview.noNetworks")}</div>
        ) : (
          <div className="grid gap-[0.7rem]">
            {details.networks.map((network) => (
              <div
                key={network.name}
                className="grid gap-[0.25rem] rounded-[10px] bg-[color-mix(in_srgb,var(--surface)_72%,transparent_28%)] px-[0.9rem] py-[0.9rem]"
              >
                <strong className="break-words">{network.name}</strong>
                <span className="text-[var(--text-soft)]">{network.ipAddress || translate("containers.overview.noIp")}</span>
                {network.aliases.length > 0 ? (
                  <small className="text-[var(--text-soft)]">{network.aliases.join(", ")}</small>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className={detailCardClass}>
        <div className="flex items-center justify-between gap-3">
          <h3>{translate("containers.overview.environment")}</h3>
        </div>
        {formatKeyValuePairs(details.environment, translate("containers.overview.noEnvironment"))}
      </div>

      <div className={detailCardClass}>
        <div className="flex items-center justify-between gap-3">
          <h3>{translate("containers.overview.labels")}</h3>
        </div>
        {formatKeyValuePairs(details.labels, translate("containers.overview.noLabels"))}
      </div>
    </PanelSection>
  );
}

function MetricsSection({ tab }: { tab: HostContainersTabState }) {
  const { t: translate } = useTranslation();
  const points = useMemo(
    () => deriveContainerMetricsPoints(tab.metricsSamples),
    [tab.metricsSamples],
  );
  const latest = points.at(-1) ?? null;
  const timestamps = useMemo(
    () => points.map((point) => point.recordedAtMs),
    [points],
  );
  const cpuSeries = useMemo<MetricChartSeriesDefinition[]>(
    () => [
      {
        label: "CPU",
        values: points.map((point) => point.cpuPercent),
        tone: "primary",
        format: "percent",
      },
    ],
    [points],
  );
  const cpuChartRange = useMemo(
    () => resolveCpuMetricChartRange(points.map((point) => point.cpuPercent)),
    [points],
  );
  const memorySeries = useMemo<MetricChartSeriesDefinition[]>(
    () => [
      {
        label: "Memory",
        values: points.map((point) => point.memoryPercent),
        tone: "primary",
        format: "percent",
      },
    ],
    [points],
  );
  const networkSeries = useMemo<MetricChartSeriesDefinition[]>(
    () => [
      {
        label: "Rx",
        values: points.map((point) => point.networkRxRate),
        tone: "primary",
        format: "bytesPerSecond",
      },
      {
        label: "Tx",
        values: points.map((point) => point.networkTxRate),
        tone: "secondary",
        format: "bytesPerSecond",
      },
    ],
    [points],
  );
  const blockSeries = useMemo<MetricChartSeriesDefinition[]>(
    () => [
      {
        label: "Read",
        values: points.map((point) => point.blockReadRate),
        tone: "primary",
        format: "bytesPerSecond",
      },
      {
        label: "Write",
        values: points.map((point) => point.blockWriteRate),
        tone: "secondary",
        format: "bytesPerSecond",
      },
    ],
    [points],
  );

  if (tab.metricsError && points.length === 0) {
    return (
      <NoticeCard tone="danger" role="alert">
        {tab.metricsError}
      </NoticeCard>
    );
  }

  if (tab.metricsLoading && points.length === 0) {
    return (
      <div className={emptyDetailClass}>{translate("containers.metrics.loading")}</div>
    );
  }

  if (!latest) {
    return (
      <EmptyState
        title={translate("containers.metrics.emptyTitle")}
        description={translate("containers.metrics.emptyDescription")}
      />
    );
  }

  return (
    <PanelSection className="min-h-0 overflow-y-auto pr-px">
      {tab.metricsError ? (
        <NoticeCard tone="danger" role="alert">
          {tab.metricsError}
        </NoticeCard>
      ) : null}
      <div className={summaryGridClass}>
        <div className={summaryCardClass}>
          <span className="text-[0.82rem] text-[var(--text-soft)]">CPU</span>
          <strong>{formatPercentValue(latest.cpuPercent)}</strong>
        </div>
        <div className={summaryCardClass}>
          <span className="text-[0.82rem] text-[var(--text-soft)]">Memory</span>
          <strong>
            {formatBytes(latest.memoryUsedBytes)} /{" "}
            {formatBytes(latest.memoryLimitBytes)}
          </strong>
        </div>
        <div className={summaryCardClass}>
          <span className="text-[0.82rem] text-[var(--text-soft)]">Network</span>
          <strong>
            {formatBytesPerSecond(latest.networkRxRate)} /{" "}
            {formatBytesPerSecond(latest.networkTxRate)}
          </strong>
        </div>
        <div className={summaryCardClass}>
          <span className="text-[0.82rem] text-[var(--text-soft)]">Block I/O</span>
          <strong>
            {formatBytesPerSecond(latest.blockReadRate)} /{" "}
            {formatBytesPerSecond(latest.blockWriteRate)}
          </strong>
        </div>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-[0.9rem]">
        <UPlotMetricChart
          title="CPU"
          currentLabel={formatPercentValue(latest.cpuPercent)}
          timestamps={timestamps}
          series={cpuSeries}
          yFormat="percent"
          fixedRange={cpuChartRange}
        />
        <UPlotMetricChart
          title="Memory"
          currentLabel={formatPercentValue(latest.memoryPercent)}
          timestamps={timestamps}
          series={memorySeries}
          yFormat="percent"
          fixedRange={[0, 100]}
        />
        <UPlotMetricChart
          title="Network I/O"
          currentLabel={`${formatBytesPerSecond(latest.networkRxRate)} / ${formatBytesPerSecond(latest.networkTxRate)}`}
          timestamps={timestamps}
          series={networkSeries}
          yFormat="bytesPerSecond"
        />
        <UPlotMetricChart
          title="Block I/O"
          currentLabel={`${formatBytesPerSecond(latest.blockReadRate)} / ${formatBytesPerSecond(latest.blockWriteRate)}`}
          timestamps={timestamps}
          series={blockSeries}
          yFormat="bytesPerSecond"
        />
      </div>
    </PanelSection>
  );
}

export function ContainersWorkspace({
  host,
  tab,
  isActive,
  interactiveAuths,
  onRefresh,
  onRetryConnection,
  onClose,
  onSelectContainer,
  onSetPanel,
  onSetTunnelState,
  onRefreshLogs,
  onLoadMoreLogs,
  onSetLogsFollow,
  onSetLogsSearchQuery,
  onSearchLogs,
  onClearLogsSearch,
  onRefreshMetrics,
  onRunAction,
  onOpenShell,
  onRespondInteractiveAuth,
  onReopenInteractiveAuthUrl,
  onClearInteractiveAuth,
}: ContainersWorkspaceProps) {
  const { t: translate } = useTranslation();
  const { startContainerTunnel, stopContainerTunnel } =
    useContainersWorkspaceController();
  const [promptResponses, setPromptResponses] = useState<string[]>([]);
  const [pendingConfirmAction, setPendingConfirmAction] = useState<
    "start" | "stop" | "restart" | "remove" | null
  >(null);
  const [tunnelState, setTunnelState] = useState<ContainerTunnelTabState>(
    createEmptyContainerTunnelState,
  );
  const [logsFocusMode, setLogsFocusMode] = useState(false);
  const [logsTimestampsVisible, setLogsTimestampsVisible] = useState(true);
  const [logsRangePickerOpen, setLogsRangePickerOpen] = useState(false);
  const [localFindOpen, setLocalFindOpen] = useState(false);
  const [localFindQuery, setLocalFindQuery] = useState("");
  const [activeLocalFindMatchIndex, setActiveLocalFindMatchIndex] = useState(0);
  const tunnelStateRef = useRef<ContainerTunnelTabState>(
    createEmptyContainerTunnelState(),
  );
  const logsOutputRef = useRef<HTMLDivElement | null>(null);
  const logsBottomRef = useRef<HTMLDivElement | null>(null);
  const localFindInputRef = useRef<HTMLInputElement | null>(null);
  const localFindMatchRefs = useRef<Map<number, HTMLElement>>(new Map());
  const previousPanelRef = useRef<ContainersWorkspacePanel>(tab.activePanel);
  const previousLogsContainerIdRef = useRef<string | null>(
    tab.selectedContainerId,
  );
  const hasInitializedLogsViewRef = useRef(false);
  const suppressFollowScrollRef = useRef(false);
  const releaseFollowScrollFrameRef = useRef<number | null>(null);
  const selectedContainer = useMemo(
    () => tab.items.find((item) => item.id === tab.selectedContainerId) ?? null,
    [tab.items, tab.selectedContainerId],
  );
  const isLogsPanel = tab.activePanel === "logs";
  const logsFocusModeActive =
    logsFocusMode && isLogsPanel && Boolean(selectedContainer);
  const matchingInteractiveAuth =
    interactiveAuths.find((auth) => auth.hostId === host.id) ?? null;
  const shouldShowConnectingOverlay = tab.isLoading && !matchingInteractiveAuth;
  // 이 연결의 공통 진행 뷰. 배너(승인 링크)가 여기 실려 온다 — 엔드포인트 ID 규칙은 메인과의 약속이다.
  const connectionView = useAppStore(
    (state) => state.connectionViews[`containers:${host.id}`] ?? null,
  );
  const connectionBanner = connectionView?.banner ?? null;
  const tailnetStatuses = useAppStore((state) => state.tailnetStatuses);
  // 첫 홉을 찾는 데 쓴다(점프 체인에서 tailnet 을 타는 것은 그 홉이다).
  const containersHosts = useAppStore((state) => state.hosts);
  // 셸·목록이 같은 tailnet 을 타므로 판정도 하나여야 한다 — 대상의 tailnetId 만 읽으면
  // "점프 호스트에만 tailnet" 구성에서 tailnet 계층이 통째로 안 그려진다.
  const containersTailnetId = resolveHostTailnetId(host, containersHosts) ?? null;
  // 내 키가 없는 팀 정적 AWS 프로필로 막혔으면 넣을 곳(연결 흐름이 남긴다) — 실패 화면이 "내 키 넣기"를 낸다.
  const awsProfileIdOfHost =
    isAwsEcsHostRecord(host) || isAwsEc2HostRecord(host) ? (host.awsProfileId ?? null) : null;
  const awsMissingKey = useAppStore((state) =>
    awsProfileIdOfHost ? state.awsMissingKeyByProfileId[awsProfileIdOfHost] : undefined,
  );
  const clearAwsMissingKey = useAppStore((state) => state.clearAwsMissingKey);
  const [myAwsKeyOpen, setAwsKeyOpen] = useState(false);
  const connectionFailurePresentation = useMemo(
    () =>
      tab.errorMessage
        ? resolveConnectionFailurePresentation(tab.errorMessage)
        : null,
    [tab.errorMessage],
  );
  // 단계는 터미널과 같은 빌더가 만든다. 컨테이너 탭에는 tailnet·호스트 키 관문이 통째로 없었다.
  const connectionStages = useMemo(
    () =>
      resolveConnectionStages({
        subject: {
          status: tab.errorMessage ? "error" : tab.isLoading ? "connecting" : "connected",
          stage: connectionView?.stage ?? tab.connectionProgress?.stage,
        },
        tailnetStatus: containersTailnetId
          ? tailnetStatuses[containersTailnetId]
          : undefined,
        hasTailscale: Boolean(containersTailnetId),
        hostKind: host.kind,
        failureLayer: connectionFailurePresentation?.layer ?? null,
        // 원문이 아니라 정규화된 문구를 넘긴다 — 원문에는 IPC 래퍼 문자열이 붙어 있다.
        failureMessage: connectionFailurePresentation?.message,
      }),
    [
      tab.errorMessage,
      tab.isLoading,
      tab.connectionProgress?.stage,
      connectionView?.stage,
      containersTailnetId,
      tailnetStatuses,
      host.kind,
      connectionFailurePresentation?.layer,
      connectionFailurePresentation?.message,
    ],
  );
  const shouldShowConnectionFailureOverlay =
    Boolean(connectionFailurePresentation) &&
    !tab.isLoading &&
    !matchingInteractiveAuth;
  const selectedContainerDetails =
    tab.details && tab.details.id === tab.selectedContainerId ? tab.details : null;
  const selectedContainerStatusSummary = useMemo(
    () =>
      tab.items.find((item) => item.id === tab.selectedContainerId)?.status ??
      null,
    [tab.items, tab.selectedContainerId],
  );
  const persistedContainerTunnelStates =
    tab.containerTunnelStatesByContainerId ?? {};
  const trimmedLogsSearchQuery = tab.logsSearchQuery.trim();
  const effectiveLogLines = useMemo(() => {
    if (tab.logsSearchMode === "remote") {
      return tab.logsSearchResult?.lines ?? [];
    }
    const lines = tab.logs?.lines ?? [];
    if (!trimmedLogsSearchQuery) {
      return lines;
    }
    return lines.filter((line) =>
      matchesContainerLogQuery(line, trimmedLogsSearchQuery),
    );
  }, [
    tab.logs?.lines,
    tab.logsSearchMode,
    tab.logsSearchResult?.lines,
    trimmedLogsSearchQuery,
  ]);
  const logMatchCount = useMemo(() => {
    if (tab.logsSearchMode === "remote") {
      return tab.logsSearchResult?.matchCount ?? 0;
    }
    if (!trimmedLogsSearchQuery) {
      return 0;
    }
    return effectiveLogLines.length;
  }, [
    effectiveLogLines.length,
    tab.logsSearchMode,
    tab.logsSearchResult?.matchCount,
    trimmedLogsSearchQuery,
  ]);
  const logsRangeLabel = useMemo(
    () =>
      formatLogsRangeLabel(
        tab.logsRangeMode,
        tab.logsAbsoluteRange,
        tab.logsRelativeRange,
      ),
    [tab.logsAbsoluteRange, tab.logsRangeMode, tab.logsRelativeRange],
  );
  const canLoadMoreLogs =
    !!tab.selectedContainerId &&
    !tab.logsLoading &&
    tab.logsTailWindow < 20000 &&
    tab.logsSearchMode !== "remote";
  const canSearchRemoteLogs =
    !!tab.selectedContainerId &&
    !tab.logsSearchLoading &&
    trimmedLogsSearchQuery.length > 0;
  const buildLogsRangeArgs = useCallback(
    (followCursor?: string | null) => {
      if (tab.logsFollowEnabled) {
        return {
          startTime: null,
          endTime: null,
          followCursor: followCursor ?? null,
        };
      }
      if (tab.logsRangeMode === "absolute") {
        const normalizedRange = normalizeLogsAbsoluteRange(tab.logsAbsoluteRange);
        if (normalizedRange) {
          return {
            startTime: normalizedRange.startTime,
            endTime: normalizedRange.endTime,
            followCursor: null,
          };
        }
      }
      const normalizedRelativeRange = normalizeLogsRelativeRange(tab.logsRelativeRange);
      if (normalizedRelativeRange) {
        return {
          startTime: normalizedRelativeRange.startTime,
          endTime: normalizedRelativeRange.endTime,
          followCursor: null,
        };
      }
      return {
        startTime: null,
        endTime: null,
        followCursor: followCursor ?? null,
      };
    },
    [
      tab.logsAbsoluteRange,
      tab.logsFollowEnabled,
      tab.logsRangeMode,
      tab.logsRelativeRange,
    ],
  );
  const trimmedLocalFindQuery = localFindOpen ? localFindQuery.trim() : "";
  const containerLocalFind = useMemo(() => {
    let nextMatchIndex = 0;
    const rows = effectiveLogLines.map((line, index) => {
      const parsedLine = parseContainerLogLine(line);
      const timestampText = logsTimestampsVisible
        ? parsedLine.timestampLabel ?? ""
        : "";
      const timestampMatchCount =
        timestampText && trimmedLocalFindQuery
          ? countLocalFindMatches(timestampText, trimmedLocalFindQuery)
          : 0;
      const messageMatchCount = trimmedLocalFindQuery
        ? countAnsiStyledLocalFindMatches(parsedLine.message, trimmedLocalFindQuery)
        : 0;
      const matchIndexOffset = nextMatchIndex;
      nextMatchIndex += timestampMatchCount + messageMatchCount;
      return {
        key: `${index}:${parsedLine.raw}`,
        line,
        parsedLine,
        timestampMatchCount,
        messageMatchCount,
        matchIndexOffset,
      };
    });
    return {
      rows,
      matchCount: nextMatchIndex,
    };
  }, [effectiveLogLines, logsTimestampsVisible, trimmedLocalFindQuery]);
  const canStart = selectedContainer
    ? canStartContainer(selectedContainer.status)
    : false;
  const canStop = selectedContainer
    ? canStopContainer(selectedContainer.status)
    : false;
  const canRestart = selectedContainer
    ? canRestartContainer(selectedContainer.status)
    : false;
  const canRemove = selectedContainer
    ? canRemoveContainer(selectedContainer.status)
    : false;
  const persistedTunnelState = selectedContainer
    ? persistedContainerTunnelStates[selectedContainer.id] ?? null
    : null;

  useEffect(() => {
    tunnelStateRef.current = tunnelState;
  }, [tunnelState]);

  const registerLocalFindMatchRef = useCallback(
    (matchIndex: number) => (node: HTMLElement | null) => {
      if (node) {
        localFindMatchRefs.current.set(matchIndex, node);
        return;
      }
      localFindMatchRefs.current.delete(matchIndex);
    },
    [],
  );

  const closeLocalFind = useCallback(() => {
    setLocalFindOpen(false);
    setLocalFindQuery("");
    setActiveLocalFindMatchIndex(0);
    localFindMatchRefs.current.clear();
  }, []);

  const handleToggleLogsFollow = useCallback(() => {
    const nextFollow = !tab.logsFollowEnabled;
    onSetLogsFollow(host.id, nextFollow);
    if (nextFollow && tab.selectedContainerId) {
      void onRefreshLogs(host.id, {
        tail: tab.logsTailWindow,
        followCursor: null,
        startTime: null,
        endTime: null,
      });
    }
  }, [
    host.id,
    onRefreshLogs,
    onSetLogsFollow,
    tab.logsFollowEnabled,
    tab.logsTailWindow,
    tab.selectedContainerId,
  ]);

  const handleApplyLogsRange = useCallback(
    (
      nextMode: LogsRangeMode,
      nextAbsoluteValue: LogsAbsoluteRangeValue | null,
      nextRelativeValue: LogsRelativeRangeValue | null,
    ) => {
      setLogsRangePickerOpen(false);
      const normalizedRange =
        nextMode === "absolute"
          ? normalizeLogsAbsoluteRange(nextAbsoluteValue)
          : normalizeLogsRelativeRange(
              nextRelativeValue ?? createDefaultLogsRelativeRange(),
            );
      void onRefreshLogs(host.id, {
        tail: tab.logsTailWindow,
        followCursor: null,
        startTime: normalizedRange?.startTime ?? null,
        endTime: normalizedRange?.endTime ?? null,
        rangeMode: nextMode,
        relativeRange:
          nextMode === "recent"
            ? nextRelativeValue ?? createDefaultLogsRelativeRange()
            : null,
        absoluteRange: nextMode === "absolute" ? nextAbsoluteValue : null,
      });
    },
    [host.id, onRefreshLogs, tab.logsTailWindow],
  );

  useEffect(() => {
    setLogsFocusMode(false);
    setLogsRangePickerOpen(false);
  }, [host.id]);

  useEffect(() => {
    if (!isLogsPanel) {
      setLogsFocusMode(false);
    }
  }, [isLogsPanel]);

  const moveLocalFindMatch = useCallback(
    (direction: 1 | -1) => {
      if (containerLocalFind.matchCount === 0) {
        return;
      }
      setActiveLocalFindMatchIndex((current) => {
        const next = current + direction;
        if (next < 0) {
          return containerLocalFind.matchCount - 1;
        }
        return next % containerLocalFind.matchCount;
      });
    },
    [containerLocalFind.matchCount],
  );

  useEffect(() => {
    if (!localFindOpen) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      localFindInputRef.current?.focus();
      localFindInputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [localFindOpen]);

  useEffect(() => {
    if (!isActive || tab.activePanel !== "logs") {
      closeLocalFind();
    }
  }, [closeLocalFind, isActive, tab.activePanel]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        !shouldOpenLogLocalFind({
          active: isActive,
          visible: tab.activePanel === "logs",
          key: event.key,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          altKey: event.altKey,
          defaultPrevented: event.defaultPrevented,
        })
      ) {
        return;
      }
      event.preventDefault();
      setLocalFindOpen(true);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isActive, tab.activePanel]);

  useEffect(() => {
    setActiveLocalFindMatchIndex((current) => {
      if (containerLocalFind.matchCount === 0) {
        return 0;
      }
      return Math.min(current, containerLocalFind.matchCount - 1);
    });
  }, [containerLocalFind.matchCount]);

  useEffect(() => {
    if (!selectedContainer) {
      const emptyState = createEmptyContainerTunnelState();
      setTunnelState((previous) =>
        areContainerTunnelTabStatesEqual(previous, emptyState)
          ? previous
          : emptyState,
      );
      return;
    }

    const nextState = hydrateContainerTunnelState(
      selectedContainer.id,
      selectedContainer.name,
      selectedContainerDetails,
      persistedTunnelState,
    );
    setTunnelState((previous) =>
      areContainerTunnelTabStatesEqual(previous, nextState)
        ? previous
        : nextState,
    );
  }, [
    selectedContainer,
    selectedContainerDetails,
    persistedTunnelState,
  ]);

  const persistTunnelState = useCallback(
    (
      container: NonNullable<typeof selectedContainer>,
      nextState: ContainerTunnelTabState,
    ) => {
      if (!onSetTunnelState) {
        return;
      }
      onSetTunnelState(
        host.id,
        container.id,
        normalizePersistedContainerTunnelState({
          ...nextState,
          containerId: container.id,
          containerName: container.name,
        }),
      );
    },
    [host.id, onSetTunnelState],
  );

  const updateTunnelDraft = useCallback(
    (
      updater: (previous: ContainerTunnelTabState) => ContainerTunnelTabState,
    ) => {
      if (!selectedContainer) {
        return;
      }
      const previous =
        tunnelStateRef.current.containerId === selectedContainer.id
          ? tunnelStateRef.current
          : hydrateContainerTunnelState(
              selectedContainer.id,
              selectedContainer.name,
              selectedContainerDetails,
              persistedTunnelState,
            );
      const nextState = updater(previous);
      setTunnelState(nextState);
      persistTunnelState(selectedContainer, nextState);
    },
    [
      persistTunnelState,
      persistedTunnelState,
      selectedContainer,
      selectedContainerDetails,
    ],
  );

  useEffect(() => {
    const enteredLogs =
      previousPanelRef.current !== "logs" && tab.activePanel === "logs";
    previousPanelRef.current = tab.activePanel;

    if (!isActive || tab.activePanel !== "logs" || !tab.selectedContainerId) {
      return;
    }
    if (
      tab.logsLoading ||
      tab.logsState === "ready" ||
      tab.logsState === "error" ||
      tab.logsState === "malformed"
    ) {
      return;
    }
    if (tab.logsState === "empty" && !enteredLogs) {
      return;
    }
    void onRefreshLogs(host.id, {
      tail: tab.logsTailWindow,
      ...buildLogsRangeArgs(),
    });
  }, [
    host.id,
    isActive,
    buildLogsRangeArgs,
    onRefreshLogs,
    tab.activePanel,
    tab.logsLoading,
    tab.logsState,
    tab.logsTailWindow,
    tab.selectedContainerId,
  ]);

  useEffect(() => {
    if (
      !isActive ||
      tab.activePanel !== "metrics" ||
      !tab.selectedContainerId ||
      tab.metricsLoading ||
      tab.metricsState === "ready"
    ) {
      return;
    }
    void onRefreshMetrics(host.id);
  }, [
    host.id,
    isActive,
    onRefreshMetrics,
    tab.activePanel,
    tab.metricsLoading,
    tab.metricsState,
    tab.selectedContainerId,
  ]);

  useEffect(() => {
    if (
      !isActive ||
      tab.activePanel !== "metrics" ||
      !tab.selectedContainerId
    ) {
      return;
    }

    const interval = window.setInterval(() => {
      void onRefreshMetrics(host.id);
    }, 5000);

    return () => {
      window.clearInterval(interval);
    };
  }, [host.id, isActive, onRefreshMetrics, tab.activePanel, tab.selectedContainerId]);

  useEffect(() => {
    if (
      !isActive ||
      tab.activePanel !== "logs" ||
      !tab.selectedContainerId ||
      !tab.logsFollowEnabled
    ) {
      return;
    }
    if (!tab.logs?.cursor) {
      return;
    }

    const interval = window.setInterval(() => {
      void onRefreshLogs(host.id, {
        tail: tab.logsTailWindow,
        ...buildLogsRangeArgs(tab.logs?.cursor ?? null),
      });
    }, 2500);

    return () => {
      window.clearInterval(interval);
    };
  }, [
    host.id,
    isActive,
    buildLogsRangeArgs,
    onRefreshLogs,
    tab.activePanel,
    tab.logs?.cursor,
    tab.logsFollowEnabled,
    tab.logsTailWindow,
    tab.selectedContainerId,
  ]);

  useEffect(() => {
    setPromptResponses(
      matchingInteractiveAuth
        ? new Array(matchingInteractiveAuth.prompts.length).fill("")
        : [],
    );
  }, [
    matchingInteractiveAuth?.challengeId,
    matchingInteractiveAuth?.prompts.length,
  ]);

  useEffect(() => {
    return () => {
      if (releaseFollowScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(releaseFollowScrollFrameRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!isActive || tab.activePanel !== "logs") {
      return;
    }
    const enteredLogs =
      previousPanelRef.current !== "logs" && tab.activePanel === "logs";
    const selectedContainerChanged =
      previousLogsContainerIdRef.current !== tab.selectedContainerId;
    const isInitialLogsRender = !hasInitializedLogsViewRef.current;
    const shouldAutoScroll =
      isInitialLogsRender ||
      enteredLogs ||
      selectedContainerChanged ||
      tab.logsFollowEnabled ||
      tab.logsSearchMode === "remote";
    hasInitializedLogsViewRef.current = true;
    previousLogsContainerIdRef.current = tab.selectedContainerId;
    if (!shouldAutoScroll) {
      return;
    }
    const logNode = logsOutputRef.current;
    if (!logNode) {
      return;
    }
    suppressFollowScrollRef.current = true;
    if (releaseFollowScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(releaseFollowScrollFrameRef.current);
    }
    logNode.scrollTop = logNode.scrollHeight;
    if (typeof logsBottomRef.current?.scrollIntoView === "function") {
      logsBottomRef.current.scrollIntoView({ block: "end" });
    }
    releaseFollowScrollFrameRef.current = window.requestAnimationFrame(() => {
      suppressFollowScrollRef.current = false;
      releaseFollowScrollFrameRef.current = null;
    });
  }, [
    isActive,
    tab.activePanel,
    effectiveLogLines.length,
    tab.logsFollowEnabled,
    tab.logsSearchMode,
  ]);

  useLayoutEffect(() => {
    if (
      !localFindOpen ||
      !trimmedLocalFindQuery ||
      containerLocalFind.matchCount === 0
    ) {
      return;
    }
    const matchNode = localFindMatchRefs.current.get(activeLocalFindMatchIndex);
    if (!matchNode || typeof matchNode.scrollIntoView !== "function") {
      return;
    }
    suppressFollowScrollRef.current = true;
    if (releaseFollowScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(releaseFollowScrollFrameRef.current);
    }
    matchNode.scrollIntoView({
      block: "center",
      inline: "nearest",
    });
    releaseFollowScrollFrameRef.current = window.requestAnimationFrame(() => {
      suppressFollowScrollRef.current = false;
      releaseFollowScrollFrameRef.current = null;
    });
  }, [
    activeLocalFindMatchIndex,
    containerLocalFind.matchCount,
    localFindOpen,
    trimmedLocalFindQuery,
  ]);

  function handleLogsScroll() {
    if (!tab.logsFollowEnabled || suppressFollowScrollRef.current) {
      return;
    }
    const logNode = logsOutputRef.current;
    if (!logNode) {
      return;
    }
    const distanceFromBottom =
      logNode.scrollHeight - logNode.scrollTop - logNode.clientHeight;
    if (distanceFromBottom > 24) {
      onSetLogsFollow(host.id, false);
    }
  }

  async function handleStartTunnel() {
    if (!selectedContainer || !selectedContainerDetails) {
      return;
    }
    const currentContainer = selectedContainer;
    const currentDetails = selectedContainerDetails;
    const currentTunnelState =
      tunnelStateRef.current.containerId === currentContainer.id
        ? tunnelStateRef.current
        : hydrateContainerTunnelState(
            currentContainer.id,
            currentContainer.name,
            currentDetails,
            persistedTunnelState,
          );
    const isSelectedContainerRunning =
      currentDetails.status.trim().toLowerCase() === "running";

    if (!isSelectedContainerRunning) {
      setTunnelState((previous) => ({
        ...previous,
        error: translate("containers.tunnel.runningOnly"),
      }));
      return;
    }

    const targetPort = Number(currentTunnelState.targetPort);
    const bindPort = currentTunnelState.autoLocalPort
      ? 0
      : Number(currentTunnelState.bindPort);
    if (!currentTunnelState.networkName) {
      setTunnelState((previous) => ({
        ...previous,
        error: translate("containers.tunnel.networkRequired"),
      }));
      return;
    }
    if (!Number.isFinite(targetPort) || targetPort <= 0) {
      setTunnelState((previous) => ({
        ...previous,
        error: translate("containers.tunnel.portRequired"),
      }));
      return;
    }
    if (!currentTunnelState.autoLocalPort && !isPort(bindPort)) {
      setTunnelState((previous) => ({
        ...previous,
        error: translate("containers.tunnel.localPortInvalid"),
      }));
      return;
    }

    setTunnelState((previous) => ({
      ...previous,
      containerId: currentContainer.id,
      containerName: currentContainer.name,
      loading: true,
      error: null,
    }));
    try {
      const runtime = await startContainerTunnel({
        hostId: host.id,
        containerId: currentContainer.id,
        containerName: currentContainer.name,
        networkName: currentTunnelState.networkName,
        targetPort,
        bindAddress: "127.0.0.1",
        bindPort,
      });
      const nextState = {
        ...currentTunnelState,
        containerId: currentContainer.id,
        containerName: currentContainer.name,
        loading: false,
        runtime,
        error: null,
      };
      persistTunnelState(currentContainer, nextState);
      setTunnelState((previous) =>
        previous.containerId === currentContainer.id ? nextState : previous,
      );
    } catch (error) {
      setTunnelState((previous) =>
        previous.containerId === currentContainer.id
          ? {
              ...previous,
              loading: false,
              error: connectFailureCopy(error) || translate("containers.tunnel.startFailed"),
            }
          : previous,
      );
    }
  }

  async function handleStopTunnel() {
    if (!selectedContainer || !tunnelStateRef.current.runtime?.ruleId) {
      return;
    }
    const currentContainer = selectedContainer;
    const currentTunnelState =
      tunnelStateRef.current.containerId === currentContainer.id
        ? tunnelStateRef.current
        : hydrateContainerTunnelState(
            currentContainer.id,
            currentContainer.name,
            selectedContainerDetails,
            persistedTunnelState,
          );
    const runtimeId = currentTunnelState.runtime?.ruleId;
    if (!runtimeId) {
      return;
    }
    setTunnelState((previous) => ({
      ...previous,
      loading: true,
      error: null,
    }));
    try {
      await stopContainerTunnel(runtimeId);
      const nextState = {
        ...currentTunnelState,
        loading: false,
        error: null,
        runtime: null,
      };
      persistTunnelState(currentContainer, nextState);
      setTunnelState((previous) =>
        previous.containerId === currentContainer.id ? nextState : previous,
      );
    } catch (error) {
      setTunnelState((previous) =>
        previous.containerId === currentContainer.id
          ? {
              ...previous,
              loading: false,
              error:
                error instanceof Error
                  ? error.message
                  : translate("containers.tunnel.stopFailed"),
            }
          : previous,
      );
    }
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col gap-4">
      {!logsFocusModeActive ? (
        <Toolbar className="justify-between gap-4 rounded-[12px] border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[var(--surface-elevated)] px-[1.1rem] py-[1.1rem]">
          <div className="flex min-w-0 items-center gap-[0.85rem]">
            <span
              aria-hidden="true"
              className={cn(
                "inline-grid h-[2.7rem] min-w-[3.1rem] shrink-0 place-items-center rounded-[11px] px-[0.4rem] text-[0.9rem] font-bold tracking-[-0.01em]",
                getHostBadgeTone(host),
              )}
            >
              {getHostBadgeLabel(host)}
            </span>
            <div className="min-w-0">
              <SectionLabel>Host Containers</SectionLabel>
              <h2 className="truncate text-[1.1rem] font-bold leading-tight text-[var(--text)]">
                {host.label}
              </h2>
              <div className="mt-[0.3rem] flex flex-wrap items-center gap-[0.4rem] text-[0.78rem] text-[var(--text-soft)]">
                <span className="font-medium">{getHostTypeLabel(host)}</span>
                {tab.runtime ? (
                  <span className="inline-flex items-center rounded-full border border-[var(--border)] bg-[color-mix(in_srgb,var(--surface-muted)_80%,transparent_20%)] px-[0.5rem] py-[0.08rem] text-[0.72rem] font-semibold text-[var(--text-soft)]">
                    {tab.runtime === "docker" ? "Docker" : "Podman"}
                  </span>
                ) : null}
              </div>
            </div>
          </div>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              void onRefresh(host.id);
            }}
            disabled={tab.isLoading}
            className="inline-flex shrink-0 items-center gap-[0.4rem]"
          >
            <RefreshCw
              className={cn("h-[0.95rem] w-[0.95rem]", tab.isLoading && "animate-spin")}
              aria-hidden="true"
            />
            {translate(tab.isLoading ? "containers.list.refreshing" : "containers.list.refresh")}
          </Button>
        </Toolbar>
      ) : null}

      {tab.unsupportedReason ? (
        <NoticeCard
          title={translate("containers.list.noRuntimeTitle")}
          className="grid h-full content-center gap-2"
        >
          <SectionLabel className="mb-1">Runtime Unavailable</SectionLabel>
          <p>{tab.unsupportedReason}</p>
        </NoticeCard>
      ) : (
        <div
          className={cn(
            "grid min-h-0 flex-1",
            logsFocusModeActive
              ? "gap-0"
              : "gap-4 lg:grid-cols-[minmax(280px,340px)_minmax(0,1fr)]",
          )}
          data-testid={logsFocusModeActive ? "containers-logs-focus-layout" : undefined}
        >
          {!logsFocusModeActive ? (
            <aside
              className="flex min-h-0 flex-col gap-4 rounded-[12px] border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[var(--surface-elevated)] p-[1.1rem]"
              data-testid="containers-sidebar"
            >
              <div className="flex items-center justify-between gap-3">
                <span className="text-[0.82rem] font-bold text-[var(--text)]">{translate("containers.list.heading")}</span>
                <span className="inline-flex min-w-[1.6rem] items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--surface-muted)_80%,transparent_20%)] px-[0.45rem] py-[0.1rem] text-[0.72rem] font-semibold tabular-nums text-[var(--text-soft)]">
                  {tab.items.length}
                </span>
              </div>
              {tab.errorMessage ? (
                <NoticeCard tone="danger" role="alert">
                  {connectionFailurePresentation?.message ?? tab.errorMessage}
                </NoticeCard>
              ) : null}
              <div className="flex min-h-0 flex-col gap-[0.7rem] overflow-y-auto pr-px">
                {tab.items.length === 0 && !tab.isLoading ? (
                  <div className={emptyDetailClass}>{translate("containers.list.empty")}</div>
                ) : null}
                {tab.items.map((item) => (
                  <ContainerListItem
                    key={item.id}
                    id={item.id}
                    name={item.name}
                    image={item.image}
                    status={item.status}
                    isActive={item.id === tab.selectedContainerId}
                    onSelect={() => {
                      void onSelectContainer(host.id, item.id);
                    }}
                  />
                ))}
              </div>
            </aside>
          ) : null}

          <section
            className={cn(
              "flex min-h-0 flex-col border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[var(--surface-elevated)]",
              logsFocusModeActive
                ? "gap-2 rounded-[12px] p-[0.9rem]"
                : isLogsPanel
                  ? "gap-3 rounded-[12px] p-[0.9rem]"
                  : "gap-4 rounded-[12px] p-[1.1rem]",
            )}
          >
            <div
              className={cn(
                logsFocusModeActive
                  ? "flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[color-mix(in_srgb,var(--surface-muted)_70%,transparent_30%)] px-3 py-2"
                  : "flex flex-wrap items-start justify-between gap-4",
              )}
            >
              <div
                className={cn(
                  logsFocusModeActive
                    ? "flex min-w-0 flex-wrap items-center gap-2"
                    : "",
                )}
              >
                <h3 className="text-[1rem] font-bold text-[var(--text)]">
                  {selectedContainer?.name ?? translate("containers.list.selectPrompt")}
                </h3>
                {selectedContainer && !logsFocusModeActive ? (
                  <p className="mt-[0.15rem] text-[0.8rem] text-[var(--text-soft)]">
                    {selectedContainer.image}
                  </p>
                ) : null}
              </div>
              <div
                className={cn(
                  "flex items-start gap-3",
                  logsFocusModeActive
                    ? "flex-wrap self-auto"
                    : "flex-col items-end self-stretch max-[980px]:items-start",
                )}
              >
                {logsFocusModeActive ? (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        if (!tab.selectedContainerId) {
                          return;
                        }
                        void onOpenShell(host.id, tab.selectedContainerId);
                      }}
                      disabled={!tab.selectedContainerId}
                    >
                      {translate("containers.action.shell")}
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      onClick={() => {
                        setLogsFocusMode((current) => !current);
                      }}
                      disabled={!tab.selectedContainerId}
                    >
                      {translate("containers.action.plainView")}
                    </Button>
                  </>
                ) : (
                  <>
                    <div
                      className="flex flex-wrap justify-end gap-2 max-[980px]:justify-start"
                      data-testid="container-action-controls"
                    >
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        onClick={() => {
                          if (!tab.selectedContainerId) {
                            return;
                          }
                          void onOpenShell(host.id, tab.selectedContainerId);
                        }}
                        disabled={!tab.selectedContainerId}
                      >
                        {translate("containers.action.shell")}
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => setPendingConfirmAction("start")}
                        disabled={!selectedContainer || !canStart || !!tab.pendingAction}
                      >
                        Start
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => setPendingConfirmAction("stop")}
                        disabled={!selectedContainer || !canStop || !!tab.pendingAction}
                      >
                        Stop
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => setPendingConfirmAction("restart")}
                        disabled={!selectedContainer || !canRestart || !!tab.pendingAction}
                      >
                        Restart
                      </Button>
                      <Button
                        type="button"
                        variant="danger"
                        size="sm"
                        onClick={() => setPendingConfirmAction("remove")}
                        disabled={!selectedContainer || !canRemove || !!tab.pendingAction}
                      >
                        Remove
                      </Button>
                    </div>
                    <div
                      className="flex w-full flex-wrap items-center justify-end gap-3 max-[980px]:justify-start"
                      data-testid="container-panel-switcher-row"
                    >
                      <Tabs
                        role="tablist"
                        aria-label={translate("containers.action.detailPanel")}
                        className={detailPanelTabsClass}
                      >
                        <TabButton
                          type="button"
                          role="tab"
                          aria-selected={tab.activePanel === "overview"}
                          active={tab.activePanel === "overview"}
                          className={cn(
                            detailPanelTabButtonBaseClass,
                            tab.activePanel === "overview"
                              ? detailPanelTabButtonActiveClass
                              : detailPanelTabButtonInactiveClass,
                          )}
                          onClick={() => onSetPanel(host.id, "overview")}
                        >
                          Overview
                        </TabButton>
                        <TabButton
                          type="button"
                          role="tab"
                          aria-selected={tab.activePanel === "logs"}
                          active={tab.activePanel === "logs"}
                          className={cn(
                            detailPanelTabButtonBaseClass,
                            tab.activePanel === "logs"
                              ? detailPanelTabButtonActiveClass
                              : detailPanelTabButtonInactiveClass,
                          )}
                          onClick={() => onSetPanel(host.id, "logs")}
                          disabled={!tab.selectedContainerId}
                        >
                          Logs
                        </TabButton>
                        <TabButton
                          type="button"
                          role="tab"
                          aria-selected={tab.activePanel === "metrics"}
                          active={tab.activePanel === "metrics"}
                          className={cn(
                            detailPanelTabButtonBaseClass,
                            tab.activePanel === "metrics"
                              ? detailPanelTabButtonActiveClass
                              : detailPanelTabButtonInactiveClass,
                          )}
                          onClick={() => onSetPanel(host.id, "metrics")}
                          disabled={!tab.selectedContainerId}
                        >
                          Metrics
                        </TabButton>
                        <TabButton
                          type="button"
                          role="tab"
                          aria-selected={tab.activePanel === "tunnel"}
                          active={tab.activePanel === "tunnel"}
                          className={cn(
                            detailPanelTabButtonBaseClass,
                            tab.activePanel === "tunnel"
                              ? detailPanelTabButtonActiveClass
                              : detailPanelTabButtonInactiveClass,
                          )}
                          onClick={() => onSetPanel(host.id, "tunnel")}
                          disabled={!tab.selectedContainerId}
                        >
                          Tunnel
                        </TabButton>
                      </Tabs>
                      {isLogsPanel ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            setLogsFocusMode((current) => !current);
                          }}
                          disabled={!tab.selectedContainerId}
                        >
                          {translate("containers.action.expandLogs")}
                        </Button>
                      ) : null}
                    </div>
                  </>
                )}
              </div>
            </div>
            {tab.actionError ? (
              <NoticeCard tone="danger" role="alert">
                {tab.actionError}
              </NoticeCard>
            ) : null}

            {tab.activePanel === "overview" ? (
              <>
                {tab.detailsError ? (
                  <NoticeCard tone="danger" role="alert">
                    {tab.detailsError}
                  </NoticeCard>
                ) : null}
                {tab.detailsLoading ? (
                  <div className={emptyDetailClass}>{translate("containers.action.detailLoading")}</div>
                ) : (
                  <OverviewSection
                    details={tab.details}
                    statusSummary={selectedContainerStatusSummary}
                  />
                )}
              </>
            ) : tab.activePanel === "metrics" ? (
              <MetricsSection tab={tab} />
            ) : tab.activePanel === "tunnel" ? (
              <ContainerTunnelErrorBoundary
                resetKey={`${selectedContainer?.id ?? "none"}:${tunnelState.runtime?.ruleId ?? "idle"}`}
              >
                <ContainerTunnelPanel
                  selectedContainer={selectedContainer}
                  selectedContainerDetails={selectedContainerDetails}
                  detailsLoading={tab.detailsLoading}
                  tunnelState={tunnelState}
                  onUpdateTunnelState={updateTunnelDraft}
                  onStartTunnel={() => {
                    void handleStartTunnel();
                  }}
                  onStopTunnel={() => {
                    void handleStopTunnel();
                  }}
                />
              </ContainerTunnelErrorBoundary>
            ) : (
              <PanelSection
                className={cn("min-h-0", logsFocusModeActive ? "gap-[0.4rem]" : "")}
              >
                <FilterRow
                  className={cn(
                    "items-center justify-between",
                    logsFocusModeActive ? "gap-2 rounded-[10px]" : "",
                  )}
                  style={logsFocusModeActive ? { padding: "0.55rem" } : undefined}
                >
                  <ToggleSwitch
                    checked={tab.logsFollowEnabled}
                    aria-label="Follow"
                    className="max-w-[15rem]"
                    label="Follow"
                    onClick={handleToggleLogsFollow}
                  />
                  <ToggleSwitch
                    checked={logsTimestampsVisible}
                    className="w-auto max-w-max"
                    label={translate("containers.logs.showTime")}
                    onClick={() => {
                      setLogsTimestampsVisible((current) => !current);
                    }}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    active={tab.logsRangeMode === "absolute"}
                    aria-label={translate("containers.logs.rangeLabel")}
                    className="max-w-[min(360px,100%)] overflow-hidden text-ellipsis whitespace-nowrap"
                    onClick={() => {
                      setLogsRangePickerOpen(true);
                    }}
                    disabled={tab.logsLoading}
                  >
                    {logsRangeLabel}
                  </Button>
                  <div className="flex min-w-[18rem] flex-1 flex-wrap items-center gap-3">
                    <Input
                      type="search"
                      className="min-w-[14rem] flex-1"
                      value={tab.logsSearchQuery}
                      placeholder={translate("containers.logs.searchPlaceholder")}
                      onChange={(event) =>
                        onSetLogsSearchQuery(host.id, event.target.value)
                      }
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        void onSearchLogs(host.id);
                      }}
                      disabled={!canSearchRemoteLogs}
                    >
                      {translate(tab.logsSearchLoading ? "containers.logs.searching" : "containers.logs.remoteSearch")}
                    </Button>
                    {(tab.logsSearchMode || tab.logsSearchQuery) ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => onClearLogsSearch(host.id)}
                      >
                        {translate("containers.logs.clearSearch")}
                      </Button>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      void onLoadMoreLogs(host.id);
                    }}
                    disabled={!canLoadMoreLogs}
                  >
                    {translate("containers.logs.loadMore")}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      void onRefreshLogs(host.id, {
                        tail: tab.logsTailWindow,
                        ...buildLogsRangeArgs(),
                      });
                    }}
                    disabled={!tab.selectedContainerId || tab.logsLoading}
                  >
                    {translate(tab.logsLoading ? "containers.logs.loading" : "containers.logs.reload")}
                  </Button>
                </FilterRow>
                {trimmedLogsSearchQuery ? (
                  <div className="text-[0.82rem] text-[var(--text-soft)]">
                    {tab.logsSearchMode === "remote"
                      ? translate("containers.logs.remoteMatches", { count: logMatchCount })
                      : translate("containers.logs.bufferMatches", { count: logMatchCount })}
                  </div>
                ) : null}
                {tab.logsSearchError ? (
                  <NoticeCard tone="danger" role="alert">
                    {tab.logsSearchError}
                  </NoticeCard>
                ) : null}
                {tab.logsError ? (
                  <NoticeCard tone="danger" role="alert">
                    {tab.logsError}
                  </NoticeCard>
                ) : null}
                {tab.logs && tab.logsState === "ready" ? (
                  <div className="mt-[-0.2rem] flex flex-wrap gap-3 text-[0.82rem] text-[var(--text-soft)]">
                    <span>{logsRangeLabel}</span>
                    <span>{effectiveLogLines.length} lines</span>
                  </div>
                ) : null}
                {localFindOpen ? (
                  <LogLocalFindBar
                    inputRef={localFindInputRef}
                    query={localFindQuery}
                    matchCount={containerLocalFind.matchCount}
                    activeMatchIndex={activeLocalFindMatchIndex}
                    onQueryChange={(query) => {
                      setLocalFindQuery(query);
                      setActiveLocalFindMatchIndex(0);
                    }}
                    onPrevious={() => moveLocalFindMatch(-1)}
                    onNext={() => moveLocalFindMatch(1)}
                    onClose={closeLocalFind}
                  />
                ) : null}
                <div
                  ref={logsOutputRef}
                  className={logsOutputClass}
                  data-testid="containers-logs-output"
                  onScroll={handleLogsScroll}
                  style={{
                    fontFamily:
                      "var(--terminal-font-family, 'SFMono-Regular', Consolas, monospace)",
                    fontSize: "0.83rem",
                    lineHeight: "1.55",
                  }}
                >
                  {tab.logsState === "loading" || tab.logsState === "idle" ? (
                    <div className={emptyDetailClass}>{translate("containers.logs.loadingBody")}</div>
                  ) : tab.logsState === "empty" ? (
                    <div className={emptyDetailClass}>
                      {translate("containers.logs.emptyForRange", { range: logsRangeLabel })}
                    </div>
                  ) : tab.logsState === "error" ||
                    tab.logsState === "malformed" ? (
                    <div className={emptyDetailClass}>
                      {translate("containers.logs.retryHint")}
                    </div>
                  ) : containerLocalFind.rows.length ? (
                    containerLocalFind.rows.map((row) => {
                      const parsedLine = row.parsedLine;
                      const isMatch =
                        !!trimmedLogsSearchQuery &&
                        matchesContainerLogQuery(row.line, trimmedLogsSearchQuery);
                      if (
                        !logsTimestampsVisible ||
                        !parsedLine.timestampRaw ||
                        !parsedLine.timestampLabel
                      ) {
                        return (
                          <div
                            key={row.key}
                            className={cn(
                              "grid grid-cols-[minmax(0,1fr)] items-start gap-[0.9rem]",
                              isMatch
                                ? "mx-[-0.35rem] rounded-[10px] bg-[color-mix(in_srgb,var(--accent-strong)_16%,transparent_84%)] px-[0.4rem] py-[0.25rem]"
                                : "",
                            )}
                            data-log-match={isMatch ? "true" : undefined}
                          >
                            <span className="min-w-0 break-words whitespace-pre-wrap">
                              {renderAnsiStyledMessage(
                                parsedLine.message,
                                trimmedLocalFindQuery,
                                {
                                  activeMatchIndex: activeLocalFindMatchIndex,
                                  matchIndexOffset: row.matchIndexOffset,
                                  registerMatchRef: registerLocalFindMatchRef,
                                  keyPrefix: `container-log:${row.key}:message`,
                                },
                              )}
                            </span>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={row.key}
                          className={cn(
                            "grid grid-cols-[max-content_minmax(0,1fr)] items-start gap-[0.9rem]",
                            isMatch
                              ? "mx-[-0.35rem] rounded-[10px] bg-[color-mix(in_srgb,var(--accent-strong)_16%,transparent_84%)] px-[0.4rem] py-[0.25rem]"
                              : "",
                          )}
                          data-log-match={isMatch ? "true" : undefined}
                        >
                          <span
                            className="whitespace-nowrap text-[rgba(163,181,214,0.82)]"
                            title={parsedLine.timestampRaw}
                          >
                            {
                              renderLocalFindHighlightedText(
                                parsedLine.timestampLabel,
                                trimmedLocalFindQuery,
                                {
                                  activeMatchIndex: activeLocalFindMatchIndex,
                                  matchIndexOffset: row.matchIndexOffset,
                                  registerMatchRef: registerLocalFindMatchRef,
                                  keyPrefix: `container-log:${row.key}:timestamp`,
                                },
                              ).nodes
                            }
                          </span>
                          <span className="min-w-0 break-words whitespace-pre-wrap">
                            {renderAnsiStyledMessage(
                              parsedLine.message,
                              trimmedLocalFindQuery,
                              {
                                activeMatchIndex: activeLocalFindMatchIndex,
                                matchIndexOffset:
                                  row.matchIndexOffset + row.timestampMatchCount,
                                registerMatchRef: registerLocalFindMatchRef,
                                keyPrefix: `container-log:${row.key}:message`,
                              },
                            )}
                          </span>
                        </div>
                      );
                    })
                  ) : trimmedLogsSearchQuery ? (
                    <div className={emptyDetailClass}>{translate("containers.logs.noSearchResults")}</div>
                  ) : null}
                  <div
                    ref={logsBottomRef}
                    className="h-px w-full"
                    aria-hidden="true"
                  />
                </div>
              </PanelSection>
            )}
          </section>
        </div>
      )}

      <LogsRangePickerDialog
        open={logsRangePickerOpen}
        mode={tab.logsRangeMode}
        absoluteValue={tab.logsAbsoluteRange}
        relativeValue={tab.logsRelativeRange}
        onClose={() => {
          setLogsRangePickerOpen(false);
        }}
        onApply={handleApplyLogsRange}
      />

      {matchingInteractiveAuth ? (
        <div
          className="absolute inset-0 z-[3] grid place-items-center rounded-[12px] bg-[rgba(12,20,32,0.18)]"
          role="status"
          aria-live="polite"
          aria-label="Container interactive authentication required"
        >
          <TerminalInteractiveAuthOverlay
            interactiveAuth={matchingInteractiveAuth}
            promptResponses={promptResponses}
            onPromptResponseChange={(index, value) => {
              const nextResponses = [...promptResponses];
              nextResponses[index] = value;
              setPromptResponses(nextResponses);
            }}
            onSubmit={() => {
              void onRespondInteractiveAuth(
                matchingInteractiveAuth.challengeId,
                promptResponses,
              );
            }}
            onCopyApprovalUrl={async () => {
              await navigator.clipboard.writeText(
                matchingInteractiveAuth.approvalUrl ?? "",
              );
            }}
            onReopenApprovalUrl={() => {
              void onReopenInteractiveAuthUrl();
            }}
            onClose={() => {
              onClearInteractiveAuth(matchingInteractiveAuth.challengeId);
            }}
          />
        </div>
      ) : shouldShowConnectionFailureOverlay && connectionFailurePresentation ? (
        <ConnectionStatusOverlay
          error
          title={connectionFailurePresentation.title}
          message={connectionFailurePresentation.message}
          stages={connectionStages}
          steps={tab.connectionHops}
          onRetry={() => {
            void onRetryConnection(host.id);
          }}
          onClose={() => {
            void onClose(host.id);
          }}
          // 내 키가 없는 팀 정적 AWS 프로필이면 그 자리에서 넣고 다시 붙는다(M3).
          secondaryActionLabel={awsMissingKey ? translate("teams.awsKey.add") : undefined}
          onSecondaryAction={awsMissingKey ? () => setAwsKeyOpen(true) : undefined}
        />
      ) : shouldShowConnectingOverlay ? (
        // 터미널과 같은 화면을 쓴다 — 예전에는 여기만 자기 카드를 그려서, tailnet 관문도 호스트 키
        // 확인도 보이지 않았다. 단계·홉·배너는 공용 빌더가 채운다.
        <ConnectionStatusOverlay
          error={false}
          title={translate("containers.connecting.withHost", { label: host.label })}
          message={
            tab.connectionProgress?.message ??
            translate("containers.connecting.preparing")
          }
          stages={connectionStages}
          steps={tab.connectionHops}
          notes={connectionBanner ? [connectionBanner] : null}
        />
      ) : null}

      {myAwsKeyOpen && awsMissingKey && awsProfileIdOfHost ? (
        <AwsKeyDialog
          missing={awsMissingKey}
          onClose={() => setAwsKeyOpen(false)}
          onSaved={() => {
            setAwsKeyOpen(false);
            clearAwsMissingKey(awsProfileIdOfHost);
            void onRetryConnection(host.id);
          }}
        />
      ) : null}

      {pendingConfirmAction && selectedContainer ? (
        <DialogBackdrop
          dismissOnBackdrop={false}
          dismissDisabled={!!tab.pendingAction}
          onDismiss={() => setPendingConfirmAction(null)}
        >
          <ModalShell
            role="dialog"
            aria-modal="true"
            aria-labelledby="container-action-confirm-title"
          >
            <ModalHeader>
              <h3 id="container-action-confirm-title">
                {pendingConfirmAction === "remove"
                  ? translate("containers.confirm.removeTitle")
                  : translate("containers.confirm.actionTitle", {
                      action: pendingConfirmAction,
                    })}
              </h3>
            </ModalHeader>
            <ModalBody>
              <p>
                <Trans
                  i18nKey="containers.confirm.body"
                  values={{
                    name: selectedContainer.name,
                    action: pendingConfirmAction,
                  }}
                  components={{ name: <strong />, action: <code /> }}
                />
              </p>
            </ModalBody>
            <ModalFooter>
              <Button type="button" variant="secondary" onClick={() => setPendingConfirmAction(null)}>
                {translate("common.cancel")}
              </Button>
              <Button
                type="button"
                variant={pendingConfirmAction === "remove" ? "danger" : "primary"}
                onClick={() => {
                  void onRunAction(host.id, pendingConfirmAction).finally(() => {
                    setPendingConfirmAction(null);
                  });
                }}
                disabled={!!tab.pendingAction}
              >
                {translate(tab.pendingAction ? "containers.confirm.running" : "containers.confirm.confirm")}
              </Button>
            </ModalFooter>
          </ModalShell>
        </DialogBackdrop>
      ) : null}
    </div>
  );
}

function ContainerListItem({
  id,
  name,
  image,
  status,
  isActive,
  onSelect,
}: {
  id: string;
  name: string;
  image: string;
  status: string;
  isActive: boolean;
  onSelect: () => void;
}) {
  const statusPresentation = getContainerStatusPresentation(status);
  const shortImage = shortenContainerImage(image);

  return (
    <button
      type="button"
      className={cn(
        "flex w-full flex-col items-stretch gap-2 rounded-[12px] border border-[var(--border)] bg-[color-mix(in_srgb,var(--surface-strong)_84%,transparent_16%)] px-4 py-[0.9rem] text-left text-[var(--text)] transition-[border-color,background-color] duration-150 hover:border-[color-mix(in_srgb,var(--accent-strong)_22%,var(--border)_78%)] hover:bg-[color-mix(in_srgb,var(--surface-strong)_88%,var(--accent-strong)_12%)] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[color-mix(in_srgb,var(--accent-strong)_12%,transparent)]",
        isActive
          ? "border-[var(--selection-border)] bg-[var(--selection-tint)]"
          : "",
      )}
      onClick={onSelect}
      title={name}
      data-container-id={id}
    >
      <div className="flex items-center justify-between gap-3">
        <strong className="min-w-0 truncate" title={name}>
          {name}
        </strong>
        <StatusBadge
          tone={statusPresentation.tone}
          className="min-h-[1.55rem] shrink-0 px-[0.55rem] py-[0.25rem] text-[0.76rem]"
          title={status}
        >
          {statusPresentation.label}
        </StatusBadge>
      </div>
      <div
        className="min-w-0 truncate text-[var(--text-soft)]"
        title={image}
      >
        {shortImage}
      </div>
    </button>
  );
}
