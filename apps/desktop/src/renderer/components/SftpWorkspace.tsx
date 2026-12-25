import {
  Fragment,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  CSSProperties,
  DragEvent,
  MouseEvent as ReactMouseEvent,
  WheelEvent as ReactWheelEvent,
} from "react";
import { Check, RefreshCw } from "lucide-react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  buildVisibleGroups,
  filterHostsInGroupTree,
  getHostSearchText,
  getHostSubtitle,
  isAwsEc2HostRecord,
  isSshHostRecord,
  isWarpgateSshHostRecord,
  MIN_SFTP_BROWSER_COLUMN_WIDTHS,
  normalizeSftpBrowserColumnWidths,
  normalizeGroupPath,
} from "@shared";
import { isEditableEntry } from "../lib/file-detection";
import type {
  AppSettings,
  FileEntry,
  FileSystemRoot,
  GroupRecord,
  HostRecord,
  SftpBrowserColumnKey,
  SftpBrowserColumnWidths,
  SftpConnectionProgressEvent,
  SftpPaneId,
  SftpPrincipal,
  TransferJob,
} from "@shared";
import type {
  PendingConflictDialog,
  PendingSftpInteractiveAuth,
  SftpEntrySelectionInput,
  SftpPaneState,
  SftpSourceKind,
  SftpState,
} from "../store/createAppStore";
import { formatConnectionProgressStageLabel } from "../lib/connection-progress";
import { matchesKeyboardLayoutQuery } from "../lib/keyboard-layout-search";
import { useResponsiveCardGrid } from "../lib/useResponsiveCardGrid";
import {
  buildTransferCardTitle,
  buildTransferDirection,
  buildTransferPathTooltip,
  formatEta,
  formatSize,
  formatTransferFolderPath,
  formatTransferSpeed,
  getTransferFailureDisplayMessage,
  getTransferTargetFolder,
} from "../lib/transfer-format";
import {
  extractDroppedAbsolutePaths,
  hasExternalFileDrop,
} from "../lib/file-drop";
// 헬퍼를 lib로 이전했지만 기존 import 경로(테스트 포함)를 보존하기 위해 재-export한다.
export {
  buildTransferCardTitle,
  formatEta,
  formatTransferSpeed,
  getTransferFailureDisplayMessage,
} from "../lib/transfer-format";
export {
  extractDroppedAbsolutePaths,
  hasExternalFileDrop,
} from "../lib/file-drop";
import { DialogBackdrop } from "./DialogBackdrop";
import { HostCard } from "./HostCard";
import { HostBadge } from "./host-browser/HostBadge";
import { ConnectionHopSteps } from "./ConnectionHopSteps";
import { ConnectionStatusOverlay } from "./ConnectionStatusOverlay";
import { useAppStore } from "../store/appStore";
import { resolveConnectionStages } from "./terminal-workspace/connectionStages";
import { ArrowLeft, ArrowRight, ArrowUp, Folder } from "../ui/icons";
import { VaultMark } from "./teams/VaultMark";
import type { BrowserVault } from "./host-browser/browserVaults";
import { withMyUsername } from "./host-browser/hostDisplay";
import { CardLocation } from "./host-browser/AssetLocation";
import { TerminalInteractiveAuthOverlay } from "./terminal-workspace/TerminalInteractiveAuthOverlay";
import {
  Button,
  Card,
  EmptyState,
  FilterRow,
  IconButton,
  Input,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalShell,
  NoticeCard,
  SectionLabel,
  StatusBadge,
  TabButton,
  Tabs,
  Toolbar,
  Tooltip,
} from "../ui";
import { cn } from "../lib/cn";
import { resolveHostTailnetId } from "../lib/host-tailnet";
import { getFormatLocale, t } from '../i18n';
import { getAwsSftpDiagnosticAction, getAwsSftpDiagnosticTitle } from "../../common/aws-diagnostics";
import { hostSubtitleLabels } from '../../common/shared-messages';
import { hostSupportsSftp } from './host-browser/hostCapabilities';

const SFTP_HOST_PICKER_HOST_CARD_MIN_WIDTH_PX = 220;
const SFTP_HOST_PICKER_HOST_CARD_MAX_WIDTH_PX = 460;
const SFTP_HOST_PICKER_CARD_GAP_PX = 12;
const WINDOWS_DRIVE_PATH_PATTERN = /^[a-zA-Z]:(?:[\\/].*)?$/;
const WINDOWS_DRIVE_ROOT_PATTERN = /^[a-zA-Z]:\\$/;

type DesktopPlatform = "darwin" | "win32" | "linux" | "unknown";

interface SftpWorkspaceProps {
  desktopPlatform: DesktopPlatform;
  hosts: HostRecord[];
  groups: GroupRecord[];
  /**
   * 볼트들(개인 + 이 기기의 팀, buildBrowserVaults). 팀이 있으면 호스트 고르기의 맨 위가 볼트 고르기다 — 홈
   * 사이드바와 같은 층. 비어 있으면(팀 없음) 지금 그대로다.
   */
  vaults?: readonly BrowserVault[];
  /** 팀 호스트에 둔 내 사용자 이름 — 고르기 카드 부제에 쓴다(표시만). */
  myUsernameByHostId?: Readonly<Record<string, string>>;
  sftp: Pick<
    SftpState,
    "localHomePath" | "leftPane" | "rightPane" | "pendingConflictDialog"
  >;
  transfers: TransferJob[];
  settings: AppSettings;
  /** 답을 기다리는 SFTP 인증들. 판마다 자기 엔드포인트의 것을 고른다. */
  interactiveAuths: PendingSftpInteractiveAuth[];
  onActivatePaneSource: (
    paneId: SftpPaneId,
    sourceKind: SftpSourceKind,
  ) => Promise<void>;
  onDisconnectPane: (paneId: SftpPaneId) => Promise<void>;
  onPaneFilterChange: (paneId: SftpPaneId, query: string) => void;
  onHostSearchChange: (paneId: SftpPaneId, query: string) => void;
  onNavigateHostGroup: (
    paneId: SftpPaneId,
    path: string | null,
    vaultId?: string | null,
  ) => void;
  onSelectHost: (paneId: SftpPaneId, hostId: string) => void;
  onConnectHost: (paneId: SftpPaneId, hostId: string) => Promise<void>;
  onOpenHostSettings?: (hostId: string) => void;
  onOpenEntry: (paneId: SftpPaneId, entryPath: string) => Promise<void>;
  onRefreshPane: (paneId: SftpPaneId) => Promise<void>;
  onNavigateBack: (paneId: SftpPaneId) => Promise<void>;
  onNavigateForward: (paneId: SftpPaneId) => Promise<void>;
  onNavigateParent: (paneId: SftpPaneId) => Promise<void>;
  onNavigateBreadcrumb: (paneId: SftpPaneId, nextPath: string) => Promise<void>;
  onListLocalRoots: () => Promise<FileSystemRoot[]>;
  onGetPathForDroppedFile: (file: File) => string | null;
  onSelectEntry: (paneId: SftpPaneId, input: SftpEntrySelectionInput) => void;
  onCreateDirectory: (paneId: SftpPaneId, name: string) => Promise<void>;
  onRenameSelection: (paneId: SftpPaneId, nextName: string) => Promise<void>;
  onChangeSelectionPermissions: (
    paneId: SftpPaneId,
    mode: number,
  ) => Promise<void>;
  onChangeSelectionOwner?: (
    paneId: SftpPaneId,
    input: {
      owner?: string;
      group?: string;
      uid?: number;
      gid?: number;
      recursive?: boolean;
      sudoPassword?: string;
    },
  ) => Promise<void>;
  onListPrincipals?: (
    paneId: SftpPaneId,
    kind: "user" | "group",
    query?: string,
  ) => Promise<SftpPrincipal[]>;
  onDeleteSelection: (paneId: SftpPaneId) => Promise<void>;
  onDownloadSelection: (paneId: SftpPaneId) => Promise<void>;
  onPrepareTransfer: (
    sourcePaneId: SftpPaneId,
    targetPaneId: SftpPaneId,
    targetPath: string,
    draggedPath?: string | null,
  ) => Promise<void>;
  onPrepareExternalTransfer: (
    targetPaneId: SftpPaneId,
    targetPath: string,
    droppedPaths: string[],
  ) => Promise<void>;
  onTransferSelectionToPane: (
    sourcePaneId: SftpPaneId,
    targetPaneId: SftpPaneId,
  ) => Promise<void>;
  onResolveConflict: (
    resolution: "overwrite" | "skip" | "keepBoth",
    remember?: boolean,
  ) => Promise<void>;
  onDismissConflict: () => void;
  onCancelTransfer: (jobId: string) => Promise<void>;
  onPauseTransfer: (jobId: string) => Promise<void>;
  onResumeTransfer: (jobId: string) => Promise<void>;
  onRetryTransfer: (jobId: string) => Promise<void>;
  onDismissTransfer: (jobId: string) => void;
  onRespondInteractiveAuth: (
    challengeId: string,
    responses: string[],
  ) => Promise<void>;
  onReopenInteractiveAuthUrl: () => Promise<void>;
  /** 카드를 내린다. 어느 것인지 반드시 지목한다 — 인자가 없으면 스토어가 전부 비운다. */
  onClearInteractiveAuth: (challengeId?: string) => void;
  onUpdateSettings: (input: Partial<AppSettings>) => Promise<void>;
}

type SftpConnectableHostRecord = Extract<
  HostRecord,
  { kind: "ssh" | "warpgate-ssh" | "aws-ec2" }
>;

type ActionDialogState =
  | {
      paneId: SftpPaneId;
      mode: "mkdir";
      title: string;
      placeholder: string;
      submitLabel: string;
      value: string;
      isSubmitting: boolean;
    }
  | {
      paneId: SftpPaneId;
      mode: "rename";
      title: string;
      placeholder: string;
      submitLabel: string;
      value: string;
      isSubmitting: boolean;
    };

type PermissionSection = "owner" | "group" | "other";
type PermissionKey = "read" | "write" | "execute";

export interface PermissionMatrixState {
  owner: Record<PermissionKey, boolean>;
  group: Record<PermissionKey, boolean>;
  other: Record<PermissionKey, boolean>;
}

interface PermissionDialogState {
  paneId: SftpPaneId;
  path: string;
  name: string;
  selectedCount: number;
  matrix: PermissionMatrixState;
  isSubmitting: boolean;
}

interface OwnerDialogState {
  paneId: SftpPaneId;
  path: string;
  name: string;
  selectedCount: number;
  owner: string;
  group: string;
  recursive: boolean;
  sudoPassword: string;
  requiresPassword: boolean;
  allowManualEntry: boolean;
  userQuery: string;
  groupQuery: string;
  users: SftpPrincipal[];
  groups: SftpPrincipal[];
  isLoadingUsers: boolean;
  isLoadingGroups: boolean;
  isSubmitting: boolean;
  errorMessage: string | null;
}

interface ContextMenuState {
  paneId: SftpPaneId;
  entryPath: string;
  x: number;
  y: number;
}

interface DeleteDialogState {
  paneId: SftpPaneId;
  itemCount: number;
  primaryLabel: string | null;
  includesDirectory: boolean;
  errorMessage: string | null;
  isSubmitting: boolean;
}

export function groupHosts(
  hosts: SftpConnectableHostRecord[],
): Array<[string, SftpConnectableHostRecord[]]> {
  const grouped = new Map<string, SftpConnectableHostRecord[]>();
  for (const host of hosts) {
    const key = host.groupName || "Ungrouped";
    const bucket = grouped.get(key) ?? [];
    bucket.push(host);
    grouped.set(key, bucket);
  }
  return Array.from(grouped.entries()).sort(([a], [b]) => a.localeCompare(b));
}

export function hostPickerBreadcrumbs(
  groupPath: string | null,
): Array<{ label: string; path: string | null }> {
  const normalizedPath = normalizeGroupPath(groupPath);
  if (!normalizedPath) {
    return [{ label: "Hosts", path: null }];
  }
  const segments = normalizedPath.split("/");
  return [
    { label: "Hosts", path: null },
    ...segments.map((segment, index) => ({
      label: segment,
      path: segments.slice(0, index + 1).join("/"),
    })),
  ];
}

function sanitizeDiagnosticDetails(
  details: SftpConnectionProgressEvent["details"] | undefined,
): Record<string, string | number | boolean | null> {
  if (!details) {
    return {};
  }
  const sanitized: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(details)) {
    if (/password|passphrase|secret|token|credential|privatekey|private_key/i.test(key)) {
      continue;
    }
    if (
      typeof value === "string" &&
      /-----BEGIN|aws_secret_access_key|sessionToken|accessToken/i.test(value)
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

function buildAwsSftpDiagnosticCopyText(input: {
  host: Extract<HostRecord, { kind: "aws-ec2" }>;
  diagnostic: SftpConnectionProgressEvent;
}): string {
  return JSON.stringify(
    {
      source: "dolgate-aws-sftp",
      timestamp: new Date().toISOString(),
      hostLabel: input.host.label,
      hostId: input.host.id,
      instanceId: input.host.awsInstanceId,
      region: input.host.awsRegion,
      profileName: input.host.awsProfileName,
      stage: input.diagnostic.stage,
      reasonCode: input.diagnostic.reasonCode ?? "unknown",
      message: input.diagnostic.message,
      diagnosticId: input.diagnostic.diagnosticId ?? null,
      details: sanitizeDiagnosticDetails(input.diagnostic.details),
    },
    null,
    2,
  );
}

export function visibleHostPickerHosts(
  hosts: SftpConnectableHostRecord[],
  groupPath: string | null,
  query: string,
): SftpConnectableHostRecord[] {
  const scopedHosts = filterHostsInGroupTree(hosts, groupPath);
  if (query.trim()) {
    return scopedHosts.filter((host) =>
      matchesKeyboardLayoutQuery(getHostSearchText(host).join(" "), query),
    );
  }
  return scopedHosts;
}

/**
 * SFTP 피커에 올릴 호스트만 고른다.
 *
 * 종류 판정은 홈 카드·상세·명령 팔레트가 쓰는 `hostSupportsSftp` 로 한다. 여기서만 따로
 * 나열했더니 Windows EC2 가 목록에 들어와 **영구히 비활성인 카드**로 남았다 — SSH-over-SSM 은
 * EC2 Instance Connect 로 임시 키를 밀어 넣는데 EIC 가 Linux 전용이라, sshd 를 띄워 놨든
 * 아니든 이 경로 자체가 성립하지 않는다. 고칠 수 있는 상태가 아니므로 RDP·serial 처럼 아예
 * 보이지 않는 것이 맞다.
 *
 * 접속 시도 경로의 가드(sftpSlice)는 그대로 둔다 — 메타데이터가 나중에 Windows 로 바뀌거나
 * 저장된 pane 을 복원하는 경우가 있어, 목록에서 빠지는 것과 붙지 못하게 막는 것은 다른 일이다.
 */
export function sftpConnectableHosts(hosts: HostRecord[]): SftpConnectableHostRecord[] {
  return hosts.filter(
    (host): host is SftpConnectableHostRecord =>
      hostSupportsSftp(host) &&
      (isSshHostRecord(host) ||
        isWarpgateSshHostRecord(host) ||
        isAwsEc2HostRecord(host)),
  );
}

function fallbackEntryLabel(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  return parts.at(-1) ?? path;
}

function buildDeleteDialogState(pane: SftpPaneState): DeleteDialogState | null {
  if (pane.selectedPaths.length === 0) {
    return null;
  }

  const selectedEntries = pane.selectedPaths.map((selectedPath) => {
    const existingEntry = pane.entries.find(
      (entry) => entry.path === selectedPath,
    );
    if (existingEntry) {
      return existingEntry;
    }
    return {
      name: fallbackEntryLabel(selectedPath),
      path: selectedPath,
      isDirectory: false,
      size: 0,
      mtime: "",
      kind: "unknown" as const,
      permissions: undefined,
    };
  });

  return {
    paneId: pane.id,
    itemCount: selectedEntries.length,
    primaryLabel:
      selectedEntries.length === 1 ? (selectedEntries[0]?.name ?? null) : null,
    includesDirectory: selectedEntries.some((entry) => entry.isDirectory),
    errorMessage: null,
    isSubmitting: false,
  };
}

export function getSftpPaneTitle(
  pane: Pick<SftpPaneState, "sourceKind" | "endpoint">,
): string {
  return pane.sourceKind === "local"
    ? "Local"
    : (pane.endpoint?.title ?? "Host");
}

export function visibleEntries(pane: SftpPaneState): FileEntry[] {
  if (!pane.filterQuery.trim()) {
    return pane.entries;
  }
  const query = pane.filterQuery.trim().toLowerCase();
  return pane.entries.filter((entry) =>
    entry.name.toLowerCase().includes(query),
  );
}

export type FileEntryVisualKind =
  | "folder"
  | "symlink"
  | "image"
  | "document"
  | "pdf"
  | "spreadsheet"
  | "presentation"
  | "code"
  | "archive"
  | "media"
  | "file"
  | "unknown";

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "ico",
]);
const DOCUMENT_EXTENSIONS = new Set(["txt", "md", "doc", "docx", "rtf"]);
const PDF_EXTENSIONS = new Set(["pdf"]);
const SPREADSHEET_EXTENSIONS = new Set(["csv", "tsv", "xls", "xlsx"]);
const PRESENTATION_EXTENSIONS = new Set(["ppt", "pptx", "key"]);
const CODE_EXTENSIONS = new Set([
  "js",
  "ts",
  "tsx",
  "jsx",
  "json",
  "yaml",
  "yml",
  "xml",
  "sh",
  "ps1",
  "py",
  "java",
  "c",
  "cpp",
  "go",
  "rs",
]);
const ARCHIVE_EXTENSIONS = new Set(["zip", "7z", "rar", "tar", "gz", "bz2", "xz"]);
const MEDIA_EXTENSIONS = new Set([
  "mp3",
  "wav",
  "flac",
  "mp4",
  "mov",
  "mkv",
  "avi",
]);
const COMPOUND_FILE_SUFFIXES: Array<[string, FileEntryVisualKind]> = [
  [".tar.gz", "archive"],
  [".tar.bz2", "archive"],
  [".tar.xz", "archive"],
];
const CODE_FILE_NAMES = new Set([
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  "dockerfile",
  "makefile",
]);

function getFileExtension(name: string): string | null {
  const normalizedName = name.trim().toLowerCase();
  if (!normalizedName) {
    return null;
  }
  for (const [suffix, visualKind] of COMPOUND_FILE_SUFFIXES) {
    if (visualKind && normalizedName.endsWith(suffix)) {
      return suffix.slice(1);
    }
  }
  const lastDotIndex = normalizedName.lastIndexOf(".");
  if (
    lastDotIndex <= 0 ||
    lastDotIndex === normalizedName.length - 1
  ) {
    return null;
  }
  return normalizedName.slice(lastDotIndex + 1);
}

export function getFileEntryVisualKind(
  entry: Pick<FileEntry, "name" | "kind">,
): FileEntryVisualKind {
  if (entry.kind === "folder") {
    return "folder";
  }
  if (entry.kind === "symlink") {
    return "symlink";
  }
  if (entry.kind === "unknown") {
    return "unknown";
  }

  const normalizedName = entry.name.trim().toLowerCase();
  if (!normalizedName) {
    return "file";
  }
  if (normalizedName === ".env" || normalizedName.startsWith(".env.")) {
    return "code";
  }
  if (CODE_FILE_NAMES.has(normalizedName)) {
    return "code";
  }
  for (const [suffix, visualKind] of COMPOUND_FILE_SUFFIXES) {
    if (normalizedName.endsWith(suffix)) {
      return visualKind;
    }
  }

  const extension = getFileExtension(normalizedName);
  if (!extension) {
    return "file";
  }
  if (IMAGE_EXTENSIONS.has(extension)) {
    return "image";
  }
  if (DOCUMENT_EXTENSIONS.has(extension)) {
    return "document";
  }
  if (PDF_EXTENSIONS.has(extension)) {
    return "pdf";
  }
  if (SPREADSHEET_EXTENSIONS.has(extension)) {
    return "spreadsheet";
  }
  if (PRESENTATION_EXTENSIONS.has(extension)) {
    return "presentation";
  }
  if (CODE_EXTENSIONS.has(extension)) {
    return "code";
  }
  if (ARCHIVE_EXTENSIONS.has(extension)) {
    return "archive";
  }
  if (MEDIA_EXTENSIONS.has(extension)) {
    return "media";
  }
  return "file";
}

export function getFileEntryKindLabel(kind: FileEntry["kind"]): string {
  switch (kind) {
    case "folder":
      return "Folder";
    case "file":
      return "File";
    case "symlink":
      return "Link";
    default:
      return "Unknown";
  }
}

function FileEntryIcon({
  visualKind,
  fileKind,
}: {
  visualKind: FileEntryVisualKind;
  fileKind: FileEntry["kind"];
}) {
  const toneClassName = (() => {
    switch (visualKind) {
      case "folder":
        return "border-[color-mix(in_srgb,var(--accent-strong)_24%,transparent_76%)] bg-[color-mix(in_srgb,var(--accent-strong)_10%,transparent_90%)] text-[var(--accent-strong)]";
      case "pdf":
        return "border-[color-mix(in_srgb,#d92d20_28%,transparent_72%)] bg-[color-mix(in_srgb,#d92d20_12%,transparent_88%)] text-[#b42318]";
      case "spreadsheet":
        return "border-[color-mix(in_srgb,#15803d_28%,transparent_72%)] bg-[color-mix(in_srgb,#15803d_12%,transparent_88%)] text-[#15803d]";
      case "presentation":
        return "border-[color-mix(in_srgb,#ea580c_28%,transparent_72%)] bg-[color-mix(in_srgb,#ea580c_12%,transparent_88%)] text-[#c2410c]";
      case "image":
        return "border-[color-mix(in_srgb,#0f766e_28%,transparent_72%)] bg-[color-mix(in_srgb,#0f766e_12%,transparent_88%)] text-[#0f766e]";
      case "code":
        return "border-[color-mix(in_srgb,#155eef_28%,transparent_72%)] bg-[color-mix(in_srgb,#155eef_12%,transparent_88%)] text-[#155eef]";
      case "archive":
        return "border-[color-mix(in_srgb,#6b7280_28%,transparent_72%)] bg-[color-mix(in_srgb,#6b7280_12%,transparent_88%)] text-[#4b5563]";
      case "media":
        return "border-[color-mix(in_srgb,#7c2d12_28%,transparent_72%)] bg-[color-mix(in_srgb,#7c2d12_12%,transparent_88%)] text-[#9a3412]";
      case "symlink":
        return "border-[color-mix(in_srgb,#8b5cf6_24%,transparent_76%)] bg-[color-mix(in_srgb,#8b5cf6_10%,transparent_90%)] text-[#7c3aed]";
      case "unknown":
        return "border-[color-mix(in_srgb,var(--border)_92%,transparent_8%)] bg-[color-mix(in_srgb,var(--surface-muted)_90%,transparent_10%)] text-[var(--text-muted)]";
      default:
        return "border-[color-mix(in_srgb,var(--accent)_24%,transparent_76%)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent_90%)] text-[var(--accent)]";
    }
  })();

  return (
    <span
      aria-hidden="true"
      data-file-icon={visualKind}
      data-file-kind={fileKind}
      className={cn(
        "inline-flex h-[1.8rem] w-[1.8rem] shrink-0 items-center justify-center rounded-[10px] border",
        toneClassName,
      )}
    >
      <svg
        viewBox="0 0 20 20"
        className="h-[1rem] w-[1rem]"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {visualKind === "folder" ? (
          <>
            <path d="M2.75 6.5a2 2 0 0 1 2-2h3.25l1.4 1.5h5.85a2 2 0 0 1 2 2v5.75a2 2 0 0 1-2 2H4.75a2 2 0 0 1-2-2V6.5Z" />
            <path d="M2.75 7.25h14.5" />
          </>
        ) : visualKind === "symlink" ? (
          <>
            <path d="M7.1 12.9 4.8 10.6a2.15 2.15 0 1 1 3.04-3.04L9.2 8.9" />
            <path d="m12.9 7.1 2.3 2.3a2.15 2.15 0 0 1-3.04 3.04L10.8 11.1" />
            <path d="M7.4 12.6 12.6 7.4" />
          </>
        ) : (
          <>
            <path d="M6 2.75h5.15L15 6.6v9.15a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5v-11.5A1.5 1.5 0 0 1 6 2.75Z" />
            <path d="M11.15 2.75V6.6H15" />
            {visualKind === "image" ? (
              <>
                <circle cx="8.2" cy="9" r="1.1" />
                <path d="m6.7 14.1 2.25-2.25 1.5 1.45 1.95-2.15 1.25 2.95" />
              </>
            ) : null}
            {visualKind === "document" ? (
              <>
                <path d="M6.8 9h5.2" />
                <path d="M6.8 11.4h5.8" />
                <path d="M6.8 13.8h4.4" />
              </>
            ) : null}
            {visualKind === "pdf" ? (
              <>
                <path d="M6.8 13.8h6.4" />
                <path d="M7.2 9.1h1.35a1.05 1.05 0 1 1 0 2.1H7.2Z" />
                <path d="M10 11.2V9.1h1.1a1.05 1.05 0 0 1 0 2.1H10" />
                <path d="M13 11.2V9.1" />
                <path d="M13 9.1h1.35" />
                <path d="M13 10.15h1.1" />
              </>
            ) : null}
            {visualKind === "spreadsheet" ? (
              <>
                <path d="M6.8 8.4h6.4v6.2H6.8Z" />
                <path d="M6.8 10.5h6.4" />
                <path d="M9 8.4v6.2" />
                <path d="M11.1 8.4v6.2" />
              </>
            ) : null}
            {visualKind === "presentation" ? (
              <>
                <path d="M6.8 8.2h6.4v4.4H6.8Z" />
                <path d="M10 12.6v2" />
                <path d="M8.4 14.8h3.2" />
              </>
            ) : null}
            {visualKind === "code" ? (
              <>
                <path d="m8.4 8.6-2.2 2.2 2.2 2.2" />
                <path d="m11.6 8.6 2.2 2.2-2.2 2.2" />
                <path d="m10.7 7.6-1.4 6.4" />
              </>
            ) : null}
            {visualKind === "archive" ? (
              <>
                <path d="M8 8.2h4" />
                <path d="M10 8.2v6" />
                <path d="M10 9.7h.01" />
                <path d="M10 11.4h.01" />
                <path d="M10 13.1h.01" />
              </>
            ) : null}
            {visualKind === "media" ? (
              <>
                <path d="M8 8v4.8a1.4 1.4 0 1 0 1.4 1.4V9.3l4-1.1v3.1a1.4 1.4 0 1 0 1.4 1.4V6.4L8 8Z" />
              </>
            ) : null}
            {visualKind === "unknown" ? (
              <>
                <path d="M8.7 9.1a1.45 1.45 0 1 1 2.6.88c-.37.45-.92.8-1.3 1.2-.22.24-.37.5-.37.87" />
                <path d="M10 14.25h.01" />
              </>
            ) : null}
            {visualKind === "file" ? (
              <>
                <path d="M6.8 9h5.2" />
                <path d="M6.8 11.4h5.2" />
                <path d="M6.8 13.8h3.6" />
              </>
            ) : null}
          </>
        )}
      </svg>
    </span>
  );
}

function HostPickerSectionHeader({
  label,
  count,
}: {
  label?: string;
  count: number;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-3",
        label ? "justify-between" : "justify-end",
      )}
    >
      {label ? <SectionLabel className="mb-0">{label}</SectionLabel> : null}
      <span className="inline-flex min-w-[2rem] items-center justify-center rounded-full border border-[color-mix(in_srgb,var(--border)_80%,white_20%)] bg-[color-mix(in_srgb,var(--surface-muted)_88%,transparent_12%)] px-[0.55rem] py-[0.25rem] text-[0.7rem] font-semibold text-[var(--text-soft)]">
        {count}
      </span>
    </div>
  );
}

function GroupFolderBadge() {
  return (
    <svg
      viewBox="0 0 20 20"
      className="h-[1rem] w-[1rem]"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.75 6.5a2 2 0 0 1 2-2h3.25l1.4 1.5h5.85a2 2 0 0 1 2 2v5.75a2 2 0 0 1-2 2H4.75a2 2 0 0 1-2-2V6.5Z" />
      <path d="M2.75 7.25h14.5" />
    </svg>
  );
}

export function breadcrumbParts(
  targetPath: string,
  desktopPlatform: DesktopPlatform = "unknown",
): Array<{ label: string; path: string }> {
  const normalizedTargetPath = targetPath.trim();
  const shouldUseWindowsBreadcrumbs =
    desktopPlatform === "win32" || WINDOWS_DRIVE_PATH_PATTERN.test(normalizedTargetPath);

  if (shouldUseWindowsBreadcrumbs) {
    const windowsPath = normalizedTargetPath.replace(/\//g, "\\");
    const driveMatch = windowsPath.match(/^([a-zA-Z]:)(\\.*)?$/);
    if (driveMatch) {
      const driveLabel = driveMatch[1].toUpperCase();
      const drivePath = `${driveLabel}\\`;
      const segments = (driveMatch[2] ?? "").split("\\").filter(Boolean);
      const result: Array<{ label: string; path: string }> = [
        { label: driveLabel, path: drivePath },
      ];
      let currentPath = drivePath;
      for (const segment of segments) {
        currentPath = currentPath.endsWith("\\")
          ? `${currentPath}${segment}`
          : `${currentPath}\\${segment}`;
        result.push({
          label: segment,
          path: currentPath,
        });
      }
      return result;
    }
  }

  if (!targetPath || targetPath === "/") {
    return [{ label: "/", path: "/" }];
  }
  const parts = targetPath.split("/").filter(Boolean);
  const result: Array<{ label: string; path: string }> = [
    { label: "/", path: "/" },
  ];
  let current = "";
  for (const part of parts) {
    current += `/${part}`;
    result.push({
      label: part,
      path: current,
    });
  }
  return result;
}

function normalizePermissionString(value?: string | null): string {
  const normalized = (value ?? "---------").trim();
  if (normalized.length >= 9) {
    return normalized.slice(-9);
  }
  return normalized.padEnd(9, "-").slice(0, 9);
}

export function permissionMatrixFromString(
  value?: string | null,
): PermissionMatrixState {
  const normalized = normalizePermissionString(value);
  return {
    owner: {
      read: normalized[0] === "r",
      write: normalized[1] === "w",
      execute: normalized[2] === "x",
    },
    group: {
      read: normalized[3] === "r",
      write: normalized[4] === "w",
      execute: normalized[5] === "x",
    },
    other: {
      read: normalized[6] === "r",
      write: normalized[7] === "w",
      execute: normalized[8] === "x",
    },
  };
}

export function permissionMatrixToMode(matrix: PermissionMatrixState): number {
  const sections: PermissionSection[] = ["owner", "group", "other"];
  return sections.reduce((mode, section, index) => {
    const value =
      (matrix[section].read ? 4 : 0) +
      (matrix[section].write ? 2 : 0) +
      (matrix[section].execute ? 1 : 0);
    return mode | (value << ((2 - index) * 3));
  }, 0);
}

function formatPermissionMode(mode: number): string {
  return `0${mode.toString(8).padStart(3, "0")}`;
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "--";
  }
  return new Intl.DateTimeFormat(getFormatLocale(), {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

export function buildTransferFailureDetailLines(job: TransferJob): string[] {
  const lines: string[] = [];
  if (job.failedItems && job.failedItems.length > 0) {
    for (const failed of job.failedItems.slice(0, 5)) {
      lines.push(
        `${failed.item.name}: ${failed.errorMessage}${
          failed.errorPath ? ` (${failed.errorPath})` : ""
        }`,
      );
    }
    if (job.failedItems.length > 5) {
      lines.push(t('sftp.failureDetail.more', { count: job.failedItems.length - 5 }));
    }
    return lines;
  }
  if (job.errorItemName?.trim()) {
    lines.push(t('sftp.failureDetail.item', { name: job.errorItemName.trim() }));
  }
  if (job.errorPath?.trim()) {
    lines.push(t('sftp.failureDetail.path', { path: job.errorPath.trim() }));
  }
  if (job.detailMessage?.trim()) {
    lines.push(t('sftp.failureDetail.originalError', { message: job.detailMessage.trim() }));
  } else if (job.errorMessage?.trim()) {
    lines.push(t('sftp.failureDetail.error', { message: job.errorMessage.trim() }));
  }
  return lines;
}

function isBrowsablePane(pane: SftpPaneState): boolean {
  return (
    pane.sourceKind === "local" ||
    (Boolean(pane.endpoint) && !pane.connectingHostId)
  );
}

export function canTransferBetweenSftpPanes(
  leftPane: SftpPaneState,
  rightPane: SftpPaneState,
): boolean {
  return isBrowsablePane(leftPane) && isBrowsablePane(rightPane);
}

export function isSftpTransferArrowDisabled(
  sourcePane: SftpPaneState,
  targetPane: SftpPaneState,
): boolean {
  return (
    !canTransferBetweenSftpPanes(sourcePane, targetPane) ||
    sourcePane.selectedPaths.length === 0
  );
}

interface InternalTransferPayload {
  sourcePaneId: SftpPaneId;
  draggedPath: string;
}

export function encodeInternalTransferPayload(
  payload: InternalTransferPayload,
): string {
  return `dolssh-transfer:${JSON.stringify(payload)}`;
}

export function parseInternalTransferPayload(
  dataTransfer: Pick<DataTransfer, "getData">,
): InternalTransferPayload | null {
  const directPayload = dataTransfer.getData("application/x-dolssh-transfer");
  if (directPayload) {
    try {
      return JSON.parse(directPayload) as InternalTransferPayload;
    } catch {
      return null;
    }
  }

  const textPayload = dataTransfer.getData("text/plain");
  if (!textPayload.startsWith("dolssh-transfer:")) {
    return null;
  }
  try {
    return JSON.parse(
      textPayload.slice("dolssh-transfer:".length),
    ) as InternalTransferPayload;
  } catch {
    return null;
  }
}

/**
 * 지금 이 창들에서 끌고 있는 항목. dragover 에서는 dataTransfer 의 내용을 읽을 수 없어(보안상 getData 가 빈 값)
 * 끌기를 시작할 때 적어 두고 끝나면 지운다. 끄는 항목 자신이나 같은 폴더를 대상으로 삼지 않는 데 쓴다.
 */
let activeInternalDrag: InternalTransferPayload | null = null;

/** 다른 앱이 아니라 이 창들에서 시작한 끌기인가(우리 형식이 실려 있다). */
function carriesOwnTransfer(dataTransfer: Pick<DataTransfer, "types">): boolean {
  return Array.from(dataTransfer.types ?? []).includes("application/x-dolssh-transfer");
}

export function hasInternalTransferData(
  dataTransfer: Pick<DataTransfer, "types">,
): boolean {
  const types = Array.from(dataTransfer.types ?? []);
  return (
    types.includes("application/x-dolssh-transfer") ||
    types.includes("text/plain")
  );
}

const SFTP_BROWSER_COLUMNS: Array<{
  key: SftpBrowserColumnKey;
  label: string;
}> = [
  { key: "name", label: "Name" },
  { key: "dateModified", label: "Date Modified" },
  { key: "size", label: "Size" },
  { key: "kind", label: "Kind" },
];

function areSftpBrowserColumnWidthsEqual(
  left: SftpBrowserColumnWidths,
  right: SftpBrowserColumnWidths,
): boolean {
  return SFTP_BROWSER_COLUMNS.every(
    (column) => left[column.key] === right[column.key],
  );
}

const SFTP_BROWSER_RESIZE_BODY_CLASS = "sftp-column-resizing";

interface ColumnResizeState {
  key: SftpBrowserColumnKey;
  startClientX: number;
  startWidth: number;
  originalWidths: SftpBrowserColumnWidths;
}

interface PaneBrowserProps {
  desktopPlatform: DesktopPlatform;
  pane: SftpPaneState;
  columnWidths: SftpBrowserColumnWidths;
  resizingColumnKey: SftpBrowserColumnKey | null;
  onStartColumnResize: (
    columnKey: SftpBrowserColumnKey,
    event: ReactMouseEvent<HTMLDivElement>,
  ) => void;
  onActivatePaneSource: (sourceKind: SftpSourceKind) => Promise<void>;
  onFilterChange: (query: string) => void;
  onNavigateBack: () => Promise<void>;
  onNavigateForward: () => Promise<void>;
  onNavigateParent: () => Promise<void>;
  onNavigateBreadcrumb: (nextPath: string) => Promise<void>;
  onListLocalRoots: () => Promise<FileSystemRoot[]>;
  onGetPathForDroppedFile: (file: File) => string | null;
  onRefresh: () => Promise<void>;
  onSelectEntry: (input: SftpEntrySelectionInput) => void;
  onOpenEntry: (entryPath: string) => Promise<void>;
  editorMaxFileSizeBytes: number;
  onOpenCreateDirectoryDialog: () => void;
  onOpenRenameDialog: () => void;
  onOpenPermissionsDialog: () => void;
  onOpenOwnerDialog: () => void;
  onDeleteSelection: () => void;
  onDownloadSelection: () => Promise<void>;
  onPrepareTransfer: (
    sourcePaneId: SftpPaneId,
    targetPath: string,
    draggedPath?: string | null,
  ) => Promise<void>;
  onPrepareExternalTransfer: (
    targetPath: string,
    droppedPaths: string[],
  ) => Promise<void>;
}

function PaneBrowser({
  desktopPlatform,
  pane,
  columnWidths,
  resizingColumnKey,
  onStartColumnResize,
  onActivatePaneSource,
  onFilterChange,
  onNavigateBack,
  onNavigateForward,
  onNavigateParent,
  onNavigateBreadcrumb,
  onListLocalRoots,
  onGetPathForDroppedFile,
  onRefresh,
  onSelectEntry,
  onOpenEntry,
  editorMaxFileSizeBytes,
  onOpenCreateDirectoryDialog,
  onOpenRenameDialog,
  onOpenPermissionsDialog,
  onOpenOwnerDialog,
  onDeleteSelection,
  onDownloadSelection,
  onPrepareTransfer,
  onPrepareExternalTransfer,
}: PaneBrowserProps) {
  const { t: translate } = useTranslation();
  const entries = useMemo(() => visibleEntries(pane), [pane]);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  // 끄는 동안 놓을 곳. 폴더 줄 위면 그 폴더, 그 밖이면 열린 폴더(창 테두리를 켠다). 예전에는 폴더 줄 위에서도
  // 창 테두리를 켜서 열린 폴더에 놓는 것처럼 보였는데, 놓으면 그 폴더 안으로 들어갔다.
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);
  const [isLocalRootsMenuOpen, setIsLocalRootsMenuOpen] = useState(false);
  const [localRoots, setLocalRoots] = useState<FileSystemRoot[] | null>(null);
  const [isLoadingLocalRoots, setIsLoadingLocalRoots] = useState(false);
  const [localRootsErrorMessage, setLocalRootsErrorMessage] = useState<string | null>(
    null,
  );
  const wheelPull = useRef({ distance: 0, blocked: false, lastDelta: 0 });
  const wheelEndTimer = useRef<number | undefined>(undefined);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const refreshing = useRef(false);
  const [feedback, setFeedback] = useState<"idle" | "pull" | "spin" | "done">("idle");
  const [progress, setProgress] = useState(0);
  const feedbackTimer = useRef<number | undefined>(undefined);
  const request = useRef(0);
  useEffect(() => {
    setFeedback("idle");
    wheelPull.current = { distance: 0, blocked: false, lastDelta: 0 };
    touchStart.current = null;
    return () => {
      window.clearTimeout(wheelEndTimer.current);
      request.current++;
      refreshing.current = false;
      window.clearTimeout(feedbackTimer.current);
    };
  }, [pane.currentPath, pane.endpoint?.id, pane.sourceKind]);

  const showPull = (fraction: number) => {
    window.clearTimeout(feedbackTimer.current);
    setProgress(Math.min(1, fraction));
    setFeedback("pull");
  };

  const refresh = async () => {
    if (pane.isLoading || refreshing.current) return;
    const id = ++request.current;
    const started = performance.now();
    refreshing.current = true;
    window.clearTimeout(feedbackTimer.current);
    setFeedback("spin");
    try {
      await onRefresh();
      if (request.current !== id) return;
      // 캐시나 로컬 폴더도 회전이 보이도록 표시 시간만 늘린다.
      feedbackTimer.current = window.setTimeout(() => {
        setFeedback("done");
        feedbackTimer.current = window.setTimeout(() => setFeedback("idle"), 650);
      }, Math.max(0, 420 - (performance.now() - started)));
    } catch (error) {
      if (request.current === id) setFeedback("idle");
      throw error;
    } finally {
      if (request.current === id) refreshing.current = false;
    }
  };
  // 목록 조회 실패는 스토어에서 오류 메시지로 전달한다.
  const indicator = feedback === "done" && (pane.errorMessage || pane.isLoading) ? "idle" : feedback;
  const canPull = (wheel = false) =>
    (wheel || feedback !== "spin") &&
    !pane.isLoading && !refreshing.current && !activeInternalDrag &&
    dropTargetPath === null && !resizingColumnKey && !contextMenu;

  // 목록 중간에서 시작한 스크롤과 새로고침 뒤 남은 관성은 같은 동작이 끝날 때까지 무시한다.
  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const pull = wheelPull.current;
    // 수직 입력이 끊기면 제스처를 끝낸다. 완료 표시와 미세한 가로 흔들림은 다음 당기기를 막지 않는다.
    if (event.deltaY === 0) return;
    window.clearTimeout(wheelEndTimer.current);
    wheelEndTimer.current = window.setTimeout(() => {
      pull.distance = 0;
      pull.lastDelta = 0;
      pull.blocked = false;
      setFeedback(current => current === "pull" ? "idle" : current);
    }, 200);
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? event.currentTarget.clientHeight : 1;
    const delta = -event.deltaY * unit;
    const previous = pull.lastDelta;
    pull.lastDelta = Math.max(0, delta);
    if (event.currentTarget.scrollTop > 0 || (feedback === "spin" && !pull.blocked && pull.distance === 0)) {
      pull.blocked = true;
      return;
    }
    if (!canPull(true)) return;
    if (event.ctrlKey || event.shiftKey || delta <= 0 || Math.abs(event.deltaX) >= -event.deltaY) {
      pull.distance = 0;
      if (feedback === "pull") setFeedback("idle");
      return;
    }
    if (pull.blocked) {
      // 관성 꼬리가 끝나기 전에 다시 당겨도 약해진 입력이 뚜렷하게 커지면 새 동작이다.
      if (previous === 0 || previous > 12 || delta < Math.max(8, previous * 2)) return;
      pull.blocked = false;
      pull.distance = 0;
    }
    pull.distance += delta;
    if (pull.distance >= 180) {
      pull.blocked = true;
      void refresh();
    } else {
      showPull(pull.distance / 180);
    }
  };

  const localBreadcrumbRef = useRef<HTMLDivElement | null>(null);
  const tableStyle = useMemo<CSSProperties>(
    () => ({
      width: `${Object.values(columnWidths).reduce((total, width) => total + width, 0)}px`,
      minWidth: "100%",
    }),
    [columnWidths],
  );
  const isWindowsLocalPane =
    pane.sourceKind === "local" && desktopPlatform === "win32";
  const breadcrumbs = useMemo(
    () => breadcrumbParts(pane.currentPath, desktopPlatform),
    [desktopPlatform, pane.currentPath],
  );
  const currentWindowsDriveRoot = useMemo(() => {
    if (!isWindowsLocalPane) {
      return null;
    }
    const rootPath = breadcrumbs[0]?.path ?? null;
    if (!rootPath) {
      return null;
    }
    const normalizedPath = rootPath.replace(/\//g, "\\");
    return WINDOWS_DRIVE_ROOT_PATTERN.test(normalizedPath) ? normalizedPath : null;
  }, [breadcrumbs, isWindowsLocalPane]);

  useEffect(() => {
    if (!contextMenu) {
      return;
    }
    const close = () => setContextMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [contextMenu]);

  useEffect(() => {
    setIsLocalRootsMenuOpen(false);
  }, [desktopPlatform, pane.currentPath, pane.sourceKind]);

  useEffect(() => {
    if (!isLocalRootsMenuOpen) {
      return;
    }
    const handlePointerDown = (event: PointerEvent) => {
      const nextTarget = event.target;
      if (
        nextTarget instanceof Node &&
        localBreadcrumbRef.current?.contains(nextTarget)
      ) {
        return;
      }
      setIsLocalRootsMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsLocalRootsMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isLocalRootsMenuOpen]);

  const selectedEntry =
    pane.selectedPaths.length === 1
      ? (pane.entries.find((entry) => entry.path === pane.selectedPaths[0]) ??
        null)
      : null;
  const canDownloadSelection =
    pane.sourceKind === "host" &&
    Boolean(pane.endpoint) &&
    pane.selectedPaths.length > 0;
  const canChangeOwner =
    pane.sourceKind === "host" &&
    Boolean(pane.endpoint) &&
    pane.selectedPaths.length > 0 &&
    (pane.endpoint?.sudoStatus === "root" ||
      pane.endpoint?.sudoStatus === "passwordless" ||
      pane.endpoint?.sudoStatus === "passwordRequired");
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [contextMenuStyle, setContextMenuStyle] = useState<{
    left: number;
    top: number;
  } | null>(null);

  // 메뉴가 뜨면 실제로 렌더된 크기를 재서 뷰포트 안으로 클램핑한다.
  // 항목 수(조건부 "편집" 등)에 따라 높이가 가변이라 상수 추정 대신 실측한다.
  // useLayoutEffect라 paint 전에 보정 위치가 적용돼 깜빡임이 없다.
  useLayoutEffect(() => {
    if (!contextMenu) {
      setContextMenuStyle(null);
      return;
    }
    const el = contextMenuRef.current;
    const width = el?.offsetWidth ?? 196;
    const height = el?.offsetHeight ?? 220;
    const margin = 12;
    setContextMenuStyle({
      left: Math.max(
        margin,
        Math.min(contextMenu.x, window.innerWidth - width - margin),
      ),
      top: Math.max(
        margin,
        Math.min(contextMenu.y, window.innerHeight - height - margin),
      ),
    });
  }, [contextMenu]);

  const contextMenuEntry = contextMenu
    ? pane.entries.find((item) => item.path === contextMenu.entryPath)
    : undefined;
  const canEditContextEntry =
    pane.sourceKind === "host" &&
    !!contextMenuEntry &&
    isEditableEntry(contextMenuEntry, editorMaxFileSizeBytes);

  const handleInternalDrop = (event: DragEvent, targetPath: string) => {
    const parsed = parseInternalTransferPayload(event.dataTransfer);
    if (!parsed) {
      return false;
    }
    // 같은 창에서 끌어 같은 폴더나 끌던 폴더 자신에 놓으면 할 일이 없다. 처리한 것으로 끝낸다 — 예전에는 여기서
    // OS 파일 드롭으로 넘어가, 실려 온 파일이 없으니 "드롭한 항목 경로를 읽지 못했습니다" 가 떴다.
    if (
      parsed.sourcePaneId === pane.id &&
      (targetPath === pane.currentPath || targetPath === parsed.draggedPath)
    ) {
      return true;
    }
    void onPrepareTransfer(parsed.sourcePaneId, targetPath, parsed.draggedPath);
    return true;
  };

  const handleExternalDrop = (event: DragEvent, targetPath: string) => {
    if (
      pane.sourceKind !== "host" ||
      !pane.endpoint ||
      !hasExternalFileDrop(event.dataTransfer)
    ) {
      return false;
    }
    const droppedFiles = Array.from(event.dataTransfer.files);
    void (async () => {
      const droppedPaths = await extractDroppedAbsolutePaths(
        droppedFiles,
        onGetPathForDroppedFile,
      );
      await onPrepareExternalTransfer(targetPath, droppedPaths);
    })();
    return true;
  };

  async function toggleLocalRootsMenu() {
    if (!isWindowsLocalPane) {
      return;
    }
    if (isLocalRootsMenuOpen) {
      setIsLocalRootsMenuOpen(false);
      return;
    }
    setIsLocalRootsMenuOpen(true);
    if (localRoots !== null || isLoadingLocalRoots) {
      return;
    }
    setIsLoadingLocalRoots(true);
    setLocalRootsErrorMessage(null);
    try {
      setLocalRoots(await onListLocalRoots());
    } catch (error) {
      setLocalRootsErrorMessage(
        error instanceof Error
          ? error.message
          : translate("sftp.drives.loadFailed"),
      );
    } finally {
      setIsLoadingLocalRoots(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-[0.9rem] px-4 pb-4">
      <Toolbar className="justify-between">
        <Tabs
          className="shrink-0 border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[color-mix(in_srgb,var(--surface-strong)_92%,transparent_8%)] p-1"
          role="tablist"
          aria-label="SFTP source kind"
        >
          <TabButton active={pane.sourceKind === "local"} role="tab" aria-selected={pane.sourceKind === "local"} onClick={() => void onActivatePaneSource("local")}>
            Local
          </TabButton>
          <TabButton active={pane.sourceKind === "host"} role="tab" aria-selected={pane.sourceKind === "host"} onClick={() => void onActivatePaneSource("host")}>
            Host
          </TabButton>
        </Tabs>
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
          <IconButton
            size="sm"
            className="h-[2.3rem] w-[2.3rem] flex-none rounded-[10px]"
            onClick={() => void onNavigateBack()}
            disabled={pane.historyIndex <= 0}
          >
            <ArrowLeft className="h-4 w-4" />
          </IconButton>
          <IconButton
            size="sm"
            className="h-[2.3rem] w-[2.3rem] flex-none rounded-[10px]"
            onClick={() => void onNavigateForward()}
            disabled={pane.historyIndex >= pane.history.length - 1}
          >
            <ArrowRight className="h-4 w-4" />
          </IconButton>
          <IconButton
            size="sm"
            className="h-[2.3rem] w-[2.3rem] flex-none rounded-[10px]"
            onClick={() => void onNavigateParent()}
          >
            <ArrowUp className="h-4 w-4" />
          </IconButton>
          <Button
            variant="secondary"
            size="sm"
            className="flex-none rounded-[10px]"
            onClick={onOpenCreateDirectoryDialog}
            disabled={pane.isLoading}
          >
            {translate("sftp.toolbar.newFolder")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            className="flex-none rounded-[10px]"
            onClick={() => void refresh()}
            disabled={pane.isLoading}
          >
            {translate(pane.isLoading ? "sftp.toolbar.refreshing" : "sftp.toolbar.refresh")}
          </Button>
        </div>
      </Toolbar>

      <div ref={localBreadcrumbRef} className="relative">
        <nav
          aria-label={`Local path for ${pane.id} pane`}
          className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[0.9rem] text-[var(--text-muted)]"
        >
          {breadcrumbs.map((part, index) => {
            const isWindowsDrivePart =
              isWindowsLocalPane &&
              WINDOWS_DRIVE_ROOT_PATTERN.test(part.path.replace(/\//g, "\\"));
            const isCurrent = part.path === pane.currentPath;
            const isInteractive = isWindowsDrivePart || !isCurrent;

            return (
              <Fragment key={part.path}>
                {index > 0 ? (
                  <span
                    aria-hidden="true"
                    className="text-[0.82rem] text-[var(--text-dim)]"
                  >
                    ›
                  </span>
                ) : null}
                {isInteractive ? (
                  <button
                    type="button"
                    className={cn(
                      "rounded-[8px] px-[0.25rem] py-[0.25rem] text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-strong)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--surface-panel)] disabled:cursor-default disabled:opacity-60",
                      isCurrent
                        ? "font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:text-[var(--accent-strong)]",
                      isWindowsDrivePart &&
                        isLocalRootsMenuOpen &&
                        "text-[var(--accent-strong)]",
                    )}
                    aria-haspopup={isWindowsDrivePart ? "menu" : undefined}
                    aria-expanded={isWindowsDrivePart ? isLocalRootsMenuOpen : undefined}
                    aria-controls={
                      isWindowsDrivePart ? `${pane.id}-local-root-menu` : undefined
                    }
                    onClick={() => {
                      if (isWindowsDrivePart) {
                        void toggleLocalRootsMenu();
                        return;
                      }
                      void onNavigateBreadcrumb(part.path);
                    }}
                    disabled={pane.isLoading}
                  >
                    {part.label}
                  </button>
                ) : (
                  <span className="font-medium text-[var(--text-primary)]">
                    {part.label}
                  </span>
                )}
              </Fragment>
            );
          })}
        </nav>

        {isWindowsLocalPane && isLocalRootsMenuOpen ? (
          <div
            id={`${pane.id}-local-root-menu`}
            role="menu"
            aria-label={`Local drive selector for ${pane.id} pane`}
            className="absolute left-0 top-[calc(100%+0.45rem)] z-20 min-w-[8.5rem] rounded-[10px] border border-[var(--border)] bg-[var(--surface-elevated)] p-[0.4rem] shadow-[var(--shadow)]"
          >
            {isLoadingLocalRoots ? (
              <div className="px-[0.55rem] py-[0.4rem] text-[0.82rem] text-[var(--text-muted)]">
                {translate("sftp.drives.loading")}
              </div>
            ) : localRootsErrorMessage ? (
              <div className="px-[0.55rem] py-[0.4rem] text-[0.82rem] text-[var(--danger)]">
                {localRootsErrorMessage}
              </div>
            ) : localRoots && localRoots.length > 0 ? (
              <div className="flex flex-col gap-[0.25rem]">
                {localRoots.map((root) => {
                  const isCurrentRoot =
                    currentWindowsDriveRoot !== null &&
                    root.path.replace(/\//g, "\\").toUpperCase() ===
                      currentWindowsDriveRoot.toUpperCase();
                  return (
                    <button
                      key={root.path}
                      type="button"
                      role="menuitem"
                      className={cn(
                        "rounded-[10px] px-[0.55rem] py-[0.4rem] text-left text-[0.9rem] transition-colors duration-150",
                        isCurrentRoot
                          ? "bg-[color-mix(in_srgb,var(--accent-strong)_14%,var(--surface-elevated)_86%)] font-medium text-[var(--accent-strong)] hover:bg-[color-mix(in_srgb,var(--accent-strong)_18%,var(--surface-elevated)_82%)]"
                          : "text-[var(--text-secondary)] hover:bg-[color-mix(in_srgb,var(--surface-muted)_82%,transparent_18%)] hover:text-[var(--text-primary)]",
                      )}
                      onClick={() => {
                        setIsLocalRootsMenuOpen(false);
                        void onNavigateBreadcrumb(root.path);
                      }}
                    >
                      {root.label}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="px-[0.55rem] py-[0.4rem] text-[0.82rem] text-[var(--text-muted)]">
                {translate("sftp.drives.empty")}
              </div>
            )}
          </div>
        ) : null}
      </div>

      <FilterRow className="p-0 border-0 bg-transparent">
        <Input
          className="flex-1"
          value={pane.filterQuery}
          onChange={(event) => onFilterChange(event.target.value)}
          placeholder="Filter"
          aria-label="Filter files"
        />
      </FilterRow>

      {pane.warningMessages && pane.warningMessages.length > 0 ? (
        <div className="grid gap-[0.55rem]">
          {pane.warningMessages.map((warning) => (
            <NoticeCard
              key={warning}
              tone="warning"
              className="rounded-[10px] px-[0.9rem] py-[0.55rem] shadow-none"
            >
              <span className="text-[0.9rem] leading-[1.6]">{warning}</span>
            </NoticeCard>
          ))}
        </div>
      ) : null}

      {pane.errorMessage ? (
        <NoticeCard
          tone="danger"
          className="rounded-[10px] px-[0.9rem] py-[0.55rem] shadow-none"
        >
          <span className="text-[0.9rem] leading-[1.6]">
            {pane.errorMessage}
          </span>
        </NoticeCard>
      ) : null}

      <div
        className={cn(
          "relative min-h-0 flex-1 overflow-auto rounded-[12px] border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[color-mix(in_srgb,var(--surface-strong)_95%,transparent_5%)] transition-[opacity,border-color,box-shadow]",
          pane.isLoading && "opacity-[0.82]",
          dropTargetPath !== null &&
            dropTargetPath === pane.currentPath &&
            "border-[color-mix(in_srgb,var(--accent-strong)_62%,var(--border)_38%)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--accent-strong)_38%,transparent_62%)]",
        )}
        data-pane-id={pane.id}
        aria-label={`SFTP browser ${pane.id}`}
        onWheel={handleWheel}
        onTouchStart={(event) => {
          const touch = event.touches[0];
          touchStart.current = event.touches.length === 1 && event.currentTarget.scrollTop <= 0 && canPull()
            ? { x: touch.clientX, y: touch.clientY } : null;
        }}
        onTouchMove={(event) => {
          const start = touchStart.current;
          if (!start) return;
          const touch = event.touches[0];
          const distance = touch.clientY - start.y;
          if (!canPull() || distance <= Math.abs(touch.clientX - start.x)) {
            if (feedback === "pull") setFeedback("idle");
            return;
          }
          showPull(distance / 80);
        }}
        onTouchCancel={() => {
          touchStart.current = null;
          if (feedback === "pull") setFeedback("idle");
        }}
        onTouchEnd={(event) => {
          const start = touchStart.current;
          touchStart.current = null;
          if (feedback === "pull") setFeedback("idle");
          if (!start || !canPull() || event.currentTarget.scrollTop > 0) return;
          const touch = event.changedTouches[0];
          const distance = touch.clientY - start.y;
          if (distance >= 80 && distance > Math.abs(touch.clientX - start.x)) void refresh();
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            onSelectEntry({ entryPath: null });
          }
        }}
        onDragOver={(event) => {
          const hasInternal = hasInternalTransferData(event.dataTransfer);
          const hasExternalFiles =
            hasExternalFileDrop(event.dataTransfer) &&
            pane.sourceKind === "host" &&
            Boolean(pane.endpoint);
          if (!hasInternal && !hasExternalFiles) {
            return;
          }
          // 같은 창에서 끈 항목을 열린 폴더(이미 있는 곳)에 놓을 수는 없다. 받지 않으면 놓기도 일어나지 않는다.
          if (
            carriesOwnTransfer(event.dataTransfer) &&
            activeInternalDrag?.sourcePaneId === pane.id
          ) {
            setDropTargetPath(null);
            return;
          }
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setDropTargetPath(pane.currentPath);
        }}
        onDragLeave={(event) => {
          if (
            event.currentTarget.contains(event.relatedTarget as Node | null)
          ) {
            return;
          }
          setDropTargetPath(null);
        }}
        onDrop={(event) => {
          setDropTargetPath(null);
          const hasInternal = handleInternalDrop(event, pane.currentPath);
          if (!hasInternal) {
            const handledExternal = handleExternalDrop(event, pane.currentPath);
            if (!handledExternal) {
              return;
            }
          }
          event.preventDefault();
        }}
        onContextMenu={(event) => {
          if (event.target === event.currentTarget) {
            event.preventDefault();
            onSelectEntry({ entryPath: null });
            setContextMenu(null);
          }
        }}
      >
        <div aria-hidden="true" className="pointer-events-none sticky left-0 top-0 z-[3] flex h-0 justify-center">
          <div
            data-refresh-state={indicator}
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface-strong)] shadow-md transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none",
              indicator === "done" ? "text-[var(--success-text)]" : "text-[var(--accent-strong)]",
            )}
            style={{
              opacity: indicator === "idle" ? 0 : indicator === "pull" ? 0.4 + progress * 0.6 : 1,
              transform: `translateY(${indicator === "idle" ? -40 : indicator === "pull" ? progress * 44 - 32 : 12}px)`,
            }}
          >
            {indicator === "done" ? (
              <Check size={19} strokeWidth={2.5} />
            ) : (
              <RefreshCw
                size={17}
                className={indicator === "spin" ? "motion-safe:animate-spin" : "transition-transform duration-100"}
                style={{ transform: indicator === "pull" ? `rotate(${progress * 270}deg)` : undefined }}
              />
            )}
          </div>
        </div>
        <table className="w-full table-fixed border-collapse" style={tableStyle}>
          <colgroup>
            {SFTP_BROWSER_COLUMNS.map((column) => (
              <col
                key={column.key}
                data-column-key={column.key}
                style={{ width: `${columnWidths[column.key]}px` }}
              />
            ))}
          </colgroup>
          <thead>
            <tr>
              {SFTP_BROWSER_COLUMNS.map((column) => (
                <th
                  key={column.key}
                  className="group/header sticky top-0 z-[1] border-b border-[color-mix(in_srgb,var(--border)_90%,transparent_10%)] bg-[color-mix(in_srgb,var(--surface-muted)_92%,transparent_8%)] px-[0.9rem] py-[0.9rem] text-left text-[0.82rem] font-semibold text-[var(--text-soft)]"
                >
                  <div className="relative flex min-h-[1.4rem] items-center">
                    <span
                      className="min-w-0 overflow-hidden text-ellipsis"
                      title={column.label}
                    >
                      {column.label}
                    </span>
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={`Resize ${column.label} column`}
                      className={cn(
                        "absolute inset-y-[-0.8rem] right-[-0.95rem] z-[2] w-[14px] cursor-col-resize touch-none after:absolute after:top-[0.85rem] after:bottom-[0.85rem] after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-[color-mix(in_srgb,var(--accent-strong)_42%,var(--border)_58%)] after:opacity-0 after:transition-opacity group-hover/header:after:opacity-100",
                        resizingColumnKey === column.key && "after:opacity-100",
                      )}
                      onMouseDown={(event) =>
                        onStartColumnResize(column.key, event)
                      }
                    />
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr
                key={entry.path}
                className={cn(
                  "cursor-default transition-colors hover:bg-[color-mix(in_srgb,var(--accent-strong)_10%,transparent_90%)]",
                  pane.selectedPaths.includes(entry.path) &&
                    "bg-[color-mix(in_srgb,var(--accent-strong)_10%,transparent_90%)]",
                  dropTargetPath === entry.path &&
                    "bg-[color-mix(in_srgb,var(--accent-strong)_24%,transparent_76%)] hover:bg-[color-mix(in_srgb,var(--accent-strong)_24%,transparent_76%)]",
                )}
                data-drop-target={dropTargetPath === entry.path ? "" : undefined}
                draggable
                onDragStart={(event) => {
                  activeInternalDrag = {
                    sourcePaneId: pane.id,
                    draggedPath: entry.path,
                  };
                  const payload = JSON.stringify({
                    sourcePaneId: pane.id,
                    draggedPath: entry.path,
                  });
                  event.dataTransfer.setData(
                    "application/x-dolssh-transfer",
                    payload,
                  );
                  event.dataTransfer.setData(
                    "text/plain",
                    encodeInternalTransferPayload({
                      sourcePaneId: pane.id,
                      draggedPath: entry.path,
                    }),
                  );
                  event.dataTransfer.effectAllowed = "copyMove";
                }}
                onDragEnd={() => {
                  activeInternalDrag = null;
                }}
                onClick={(event) =>
                  onSelectEntry({
                    entryPath: entry.path,
                    visibleEntryPaths: entries.map((item) => item.path),
                    toggle: event.metaKey || event.ctrlKey,
                    range: event.shiftKey,
                  })
                }
                onContextMenu={(event) => {
                  event.preventDefault();
                  if (!pane.selectedPaths.includes(entry.path)) {
                    onSelectEntry({
                      entryPath: entry.path,
                      visibleEntryPaths: entries.map((item) => item.path),
                    });
                  }
                  setContextMenu({
                    paneId: pane.id,
                    entryPath: entry.path,
                    x: event.clientX,
                    y: event.clientY,
                  });
                }}
                onDoubleClick={() => void onOpenEntry(entry.path)}
                onDragOver={(event) => {
                  const hasInternal = hasInternalTransferData(
                    event.dataTransfer,
                  );
                  const hasExternalFiles =
                    hasExternalFileDrop(event.dataTransfer) &&
                    pane.sourceKind === "host" &&
                    Boolean(pane.endpoint);
                  // 끄는 폴더 자기 자신은 대상이 아니다(자기 안으로 넣지 않는다). 받지 않으면 창으로 올라간다.
                  const isDraggedEntry =
                    carriesOwnTransfer(event.dataTransfer) &&
                    activeInternalDrag?.sourcePaneId === pane.id &&
                    activeInternalDrag.draggedPath === entry.path;
                  if (
                    !entry.isDirectory ||
                    (!hasInternal && !hasExternalFiles) ||
                    isDraggedEntry
                  ) {
                    return;
                  }
                  event.preventDefault();
                  // 창이 대상을 열린 폴더로 덮어쓰지 않게 한다.
                  event.stopPropagation();
                  event.dataTransfer.dropEffect = "copy";
                  setDropTargetPath(entry.path);
                }}
                onDrop={(event) => {
                  setDropTargetPath(null);
                  if (!entry.isDirectory) {
                    return;
                  }
                  const hasInternal = handleInternalDrop(event, entry.path);
                  if (!hasInternal) {
                    const handledExternal = handleExternalDrop(
                      event,
                      entry.path,
                    );
                    if (!handledExternal) {
                      return;
                    }
                  }
                  event.preventDefault();
                  event.stopPropagation();
                }}
              >
                <td
                  title={entry.name}
                  className="border-b border-[color-mix(in_srgb,var(--border)_90%,transparent_10%)] px-[0.9rem] py-[0.9rem] text-left whitespace-nowrap"
                >
                  <div className="flex min-w-0 items-center gap-[0.55rem]">
                    <FileEntryIcon
                      visualKind={getFileEntryVisualKind(entry)}
                      fileKind={entry.kind}
                    />
                    <span className="min-w-0 overflow-hidden text-ellipsis">
                      {entry.name}
                    </span>
                  </div>
                </td>
                <td
                  title={formatDate(entry.mtime)}
                  className="border-b border-[color-mix(in_srgb,var(--border)_90%,transparent_10%)] px-[0.9rem] py-[0.9rem] text-left overflow-hidden text-ellipsis whitespace-nowrap"
                >
                  {formatDate(entry.mtime)}
                </td>
                <td
                  title={entry.isDirectory ? "--" : formatSize(entry.size)}
                  className="border-b border-[color-mix(in_srgb,var(--border)_90%,transparent_10%)] px-[0.9rem] py-[0.9rem] text-left overflow-hidden text-ellipsis whitespace-nowrap"
                >
                  {entry.isDirectory ? "--" : formatSize(entry.size)}
                </td>
                <td
                  title={getFileEntryKindLabel(entry.kind)}
                  className="border-b border-[color-mix(in_srgb,var(--border)_90%,transparent_10%)] px-[0.9rem] py-[0.9rem] text-left overflow-hidden text-ellipsis whitespace-nowrap text-[var(--text-muted)]"
                >
                  {getFileEntryKindLabel(entry.kind)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {pane.isLoading ? (
          <div className="pointer-events-none absolute bottom-4 right-4 rounded-full bg-[color-mix(in_srgb,var(--accent-strong)_12%,var(--surface-strong))] px-[0.7rem] py-[0.4rem] text-[0.82rem] font-semibold text-[var(--accent-strong)]">
            {translate("sftp.toolbar.reloading")}
          </div>
        ) : null}
      </div>

      {contextMenu
        ? createPortal(
            <div
              ref={contextMenuRef}
              className="fixed z-[24] min-w-[148px] rounded-[10px] border border-[var(--border)] bg-[var(--surface-strong)] p-[0.4rem] shadow-[0_20px_60px_rgba(18,30,44,0.24)]"
              style={{
                left: contextMenuStyle?.left ?? contextMenu.x,
                top: contextMenuStyle?.top ?? contextMenu.y,
                visibility: contextMenuStyle ? "visible" : "hidden",
              }}
              role="menu"
            >
              <button
                type="button"
                className="flex w-full items-center rounded-[10px] px-[0.9rem] py-[0.7rem] text-left text-[var(--text)] transition-colors duration-150 hover:bg-[color-mix(in_srgb,var(--surface-muted)_92%,transparent_8%)] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                disabled={pane.selectedPaths.length !== 1}
                onClick={() => {
                  setContextMenu(null);
                  onOpenRenameDialog();
                }}
              >
                {translate("sftp.entryMenu.rename")}
              </button>
              <button
                type="button"
                className="flex w-full items-center rounded-[10px] px-[0.9rem] py-[0.7rem] text-left text-[var(--text)] transition-colors duration-150 hover:bg-[color-mix(in_srgb,var(--surface-muted)_92%,transparent_8%)] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                disabled={pane.selectedPaths.length === 0}
                onClick={() => {
                  setContextMenu(null);
                  onOpenPermissionsDialog();
                }}
              >
                {translate("sftp.entryMenu.permissions")}
              </button>
              <button
                type="button"
                className="flex w-full items-center rounded-[10px] px-[0.9rem] py-[0.7rem] text-left text-[var(--text)] transition-colors duration-150 hover:bg-[color-mix(in_srgb,var(--surface-muted)_92%,transparent_8%)] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                disabled={!canChangeOwner}
                onClick={() => {
                  setContextMenu(null);
                  onOpenOwnerDialog();
                }}
              >
                {translate("sftp.entryMenu.ownership")}
              </button>
              {canEditContextEntry ? (
                <button
                  type="button"
                  className="flex w-full items-center rounded-[10px] px-[0.9rem] py-[0.7rem] text-left text-[var(--text)] transition-colors duration-150 hover:bg-[color-mix(in_srgb,var(--surface-muted)_92%,transparent_8%)]"
                  onClick={() => {
                    const target = contextMenu.entryPath;
                    setContextMenu(null);
                    void onOpenEntry(target);
                  }}
                >
                  {translate("sftp.entryMenu.edit")}
                </button>
              ) : null}
              <button
                type="button"
                className="flex w-full items-center rounded-[10px] px-[0.9rem] py-[0.7rem] text-left text-[var(--text)] transition-colors duration-150 hover:bg-[color-mix(in_srgb,var(--surface-muted)_92%,transparent_8%)] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                disabled={!canDownloadSelection}
                onClick={() => {
                  setContextMenu(null);
                  void onDownloadSelection();
                }}
              >
                {translate("sftp.entryMenu.download")}
              </button>
              <button
                type="button"
                className="flex w-full items-center rounded-[10px] px-[0.9rem] py-[0.7rem] text-left text-[var(--danger-text)] transition-colors duration-150 hover:bg-[var(--danger-bg)] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                disabled={pane.selectedPaths.length === 0}
                onClick={() => {
                  setContextMenu(null);
                  onDeleteSelection();
                }}
              >
                {translate("sftp.entryMenu.delete")}
              </button>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

interface HostPickerProps {
  pane: SftpPaneState;
  groups: GroupRecord[];
  hosts: SftpConnectableHostRecord[];
  vaults?: readonly BrowserVault[];
  /** 팀 호스트에 둔 내 사용자 이름 — 고르기 카드 부제에 쓴다(표시만). */
  myUsernameByHostId?: Readonly<Record<string, string>>;
  /** 이 판이 답을 기다리는 인증(호출부가 골라 준다). */
  interactiveAuth: PendingSftpInteractiveAuth | null;
  onActivatePaneSource: (sourceKind: SftpSourceKind) => Promise<void>;
  onHostSearchChange: (query: string) => void;
  /** vaultId 는 팀이 있을 때만 준다(맨 위면 null). */
  onNavigateHostGroup: (path: string | null, vaultId?: string | null) => void;
  onSelectHost: (hostId: string) => void;
  onConnectHost: (hostId: string) => Promise<void>;
  onOpenHostSettings?: (hostId: string) => void;
  onRespondInteractiveAuth: (
    challengeId: string,
    responses: string[],
  ) => Promise<void>;
  onReopenInteractiveAuthUrl: () => Promise<void>;
  /** 카드를 내린다. 어느 것인지 반드시 지목한다 — 인자가 없으면 스토어가 전부 비운다. */
  onClearInteractiveAuth: (challengeId?: string) => void;
}

function AwsSftpFailureDiagnosticCard({
  host,
  diagnostic,
  onRetry,
  onOpenHostSettings,
}: {
  host: Extract<HostRecord, { kind: "aws-ec2" }>;
  diagnostic: SftpConnectionProgressEvent;
  onRetry: () => Promise<void>;
  onOpenHostSettings?: () => void;
}) {
  const { t: translate } = useTranslation();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">(
    "idle",
  );
  const title = getAwsSftpDiagnosticTitle(diagnostic.reasonCode);
  const action = getAwsSftpDiagnosticAction(diagnostic.reasonCode);
  const canOpenSettings =
    diagnostic.reasonCode === "missing-username" ||
    diagnostic.reasonCode === "ssh-auth-failed" ||
    diagnostic.reasonCode === "eic-invalid-os-user";

  return (
    <NoticeCard
      tone="danger"
      className="grid gap-[0.7rem] rounded-[10px] px-[0.9rem] py-[0.9rem] shadow-none"
      role="alert"
    >
      <div className="grid gap-[0.25rem]">
        <div className="flex flex-wrap items-center gap-x-[0.55rem] gap-y-[0.25rem]">
          <strong className="text-[0.9rem] text-[var(--text)]">
            {title}
          </strong>
          <span className="rounded-[999px] border border-[color-mix(in_srgb,var(--danger-text)_24%,var(--border)_76%)] px-[0.4rem] py-[0.25rem] text-[0.76rem] font-semibold uppercase text-[var(--danger-text)]">
            {diagnostic.reasonCode ?? "unknown"}
          </span>
        </div>
        <span className="text-[0.82rem] font-semibold text-[var(--text)]">
          {formatConnectionProgressStageLabel(diagnostic.stage)}
        </span>
        <span className="text-[0.9rem] leading-[1.5] text-[var(--text-soft)]">
          {diagnostic.message}
        </span>
        <span className="text-[0.9rem] leading-[1.5] text-[var(--text-soft)]">
          {action}
        </span>
      </div>
      <div className="flex flex-wrap gap-[0.55rem]">
        <Button
          type="button"
          variant="primary"
          size="sm"
          onClick={() => void onRetry()}
        >
          {translate("sftp.failure.retry")}
        </Button>
        {canOpenSettings && onOpenHostSettings ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onOpenHostSettings}
          >
            {translate("sftp.failure.editSshConfig")}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(
                buildAwsSftpDiagnosticCopyText({ host, diagnostic }),
              );
              setCopyState("copied");
            } catch {
              setCopyState("error");
            }
          }}
        >
          {translate("sftp.failure.copyDiagnostics")}
        </Button>
      </div>
      {copyState === "copied" ? (
        <span className="text-[0.82rem] text-[var(--text-soft)]">
          {translate("sftp.failure.diagnosticsCopied")}
        </span>
      ) : copyState === "error" ? (
        <span className="text-[0.82rem] text-[var(--danger-text)]">
          {translate("sftp.failure.diagnosticsCopyFailed")}
        </span>
      ) : null}
    </NoticeCard>
  );
}

function HostPicker({
  pane,
  groups,
  hosts,
  vaults = [],
  myUsernameByHostId,
  interactiveAuth,
  onActivatePaneSource,
  onHostSearchChange,
  onNavigateHostGroup,
  onSelectHost,
  onConnectHost,
  onOpenHostSettings,
  onRespondInteractiveAuth,
  onReopenInteractiveAuthUrl,
  onClearInteractiveAuth,
}: HostPickerProps) {
  const { t: translate } = useTranslation();
  // 팀이 있으면 맨 위는 볼트 고르기다 — 같은 경로(Prod)가 개인과 팀에 있어도 한 폴더로 합쳐지지 않는다. 볼트 안에서는
  // 그 볼트의 그룹·호스트만으로 지금의 그룹 탐색을 그대로 한다. 팀이 없으면 지금 그대로다.
  const vaultMode = vaults.length > 0;
  const currentVault = vaultMode && pane.hostVaultId
    ? (vaults.find((vault) => vault.id === pane.hostVaultId) ?? null)
    : null;
  const atVaultTop = vaultMode && !currentVault;
  const vaultByHostId = useMemo(() => {
    const map = new Map<string, BrowserVault>();
    for (const vault of vaults) {
      for (const host of vault.hosts) {
        map.set(host.id, vault);
      }
    }
    return map;
  }, [vaults]);
  const scopeHosts = useMemo(
    () =>
      currentVault
        ? hosts.filter((host) => vaultByHostId.get(host.id)?.id === currentVault.id)
        : hosts,
    [currentVault, hosts, vaultByHostId],
  );
  const scopeGroups = currentVault ? currentVault.groups : groups;
  const groupPath = atVaultTop ? null : pane.hostGroupPath;
  const scopedHosts = useMemo(
    () => filterHostsInGroupTree(scopeHosts, groupPath),
    [scopeHosts, groupPath],
  );
  const visibleGroups = useMemo(
    () => (atVaultTop ? [] : buildVisibleGroups(scopeGroups, scopedHosts, groupPath)),
    [atVaultTop, scopeGroups, groupPath, scopedHosts],
  );
  const visibleHosts = useMemo(
    () => visibleHostPickerHosts(scopeHosts, groupPath, pane.hostSearchQuery),
    [scopeHosts, groupPath, pane.hostSearchQuery],
  );
  const vaultCards = useMemo(
    () =>
      atVaultTop
        ? vaults.map((vault) => ({
            vault,
            hostCount: hosts.filter((host) => vaultByHostId.get(host.id)?.id === vault.id).length,
          }))
        : [],
    [atVaultTop, hosts, vaultByHostId, vaults],
  );
  const breadcrumbs = useMemo(() => {
    const crumbs: Array<{ label: string; path: string | null; vaultId?: string | null }> =
      hostPickerBreadcrumbs(groupPath);
    if (!vaultMode) {
      return crumbs;
    }
    const [top, ...segments] = crumbs;
    return currentVault
      ? [
          { ...top!, vaultId: null },
          { label: currentVault.name, path: null, vaultId: currentVault.id },
          ...segments.map((crumb) => ({ ...crumb, vaultId: currentVault.id })),
        ]
      : [{ ...top!, vaultId: null }];
  }, [currentVault, groupPath, vaultMode]);
  const navigateHostGroup = (path: string | null, vaultId: string | null) => {
    if (vaultMode) {
      onNavigateHostGroup(path, vaultId);
    } else {
      onNavigateHostGroup(path);
    }
  };
  const [promptResponses, setPromptResponses] = useState<string[]>([]);
  const [dismissedInteractiveEndpointId, setDismissedInteractiveEndpointId] =
    useState<string | null>(null);
  const isConnecting =
    pane.sourceKind === "host" &&
    Boolean(pane.connectingHostId) &&
    pane.isLoading;
  const activeEndpointId =
    pane.connectingEndpointId ?? pane.endpoint?.id ?? null;
  // 호출부가 이 판의 것을 골라 준다. 여기서는 지금 붙는 중인 엔드포인트의 것인지, 사용자가 이미
  // 닫은 것은 아닌지만 확인한다.
  const matchingInteractiveAuth =
    interactiveAuth &&
    interactiveAuth.endpointId === activeEndpointId &&
    interactiveAuth.endpointId !== dismissedInteractiveEndpointId
      ? interactiveAuth
      : null;
  const selectedHostId = pane.connectingHostId ?? pane.selectedHostId;
  const selectedHost = selectedHostId
    ? (hosts.find((host) => host.id === selectedHostId) ?? null)
    : null;
  const awsFailureDiagnostic =
    pane.connectionDiagnostic &&
    selectedHost &&
    isAwsEc2HostRecord(selectedHost)
      ? {
          host: selectedHost,
          diagnostic: pane.connectionDiagnostic,
        }
      : null;
  const isEmpty = visibleGroups.length === 0 && visibleHosts.length === 0;
  const shouldShowConnectingOverlay =
    isConnecting &&
    !matchingInteractiveAuth &&
    pane.connectingEndpointId !== dismissedInteractiveEndpointId;
  // 이 연결의 공통 진행 뷰(배너). 엔드포인트 ID 는 코어가 이벤트에 다는 값과 같다.
  const sftpConnectionView = useAppStore((state) =>
    pane.connectingEndpointId
      ? (state.connectionViews[pane.connectingEndpointId] ?? null)
      : null,
  );
  const sftpConnectionBanner = sftpConnectionView?.banner ?? null;
  const sftpTailnetStatuses = useAppStore((state) => state.tailnetStatuses);
  // 첫 홉을 찾는 데 쓴다(점프 체인에서 tailnet 을 타는 것은 그 홉이다).
  const sftpHosts = useAppStore((state) => state.hosts);
  // 세션·셸과 같은 판정을 쓴다 — 대상의 tailnetId 만 읽으면 "점프 호스트에만 tailnet" 구성에서
  // tailnet 계층이 통째로 안 그려진다.
  const sftpTailnetId = resolveHostTailnetId(selectedHost ?? undefined, sftpHosts) ?? null;
  // 단계는 터미널과 같은 빌더가 만든다.
  const sftpConnectionStages = useMemo(
    () =>
      resolveConnectionStages({
        subject: {
          status: isConnecting ? "connecting" : "connected",
          stage: sftpConnectionView?.stage ?? pane.connectionProgress?.stage,
        },
        tailnetStatus: sftpTailnetId
          ? sftpTailnetStatuses[sftpTailnetId]
          : undefined,
        hasTailscale: Boolean(sftpTailnetId),
        hostKind: selectedHost?.kind,
        failureLayer: null,
      }),
    [
      isConnecting,
      sftpConnectionView?.stage,
      pane.connectionProgress?.stage,
      sftpTailnetId,
      sftpTailnetStatuses,
      selectedHost?.kind,
    ],
  );
  const sftpConnectingNotes = useMemo(() => {
    const stageLabel = formatConnectionProgressStageLabel(
      pane.connectionProgress?.stage,
    );
    return [stageLabel, sftpConnectionBanner].filter(
      (note): note is string => Boolean(note),
    );
  }, [pane.connectionProgress?.stage, sftpConnectionBanner]);
  const { ref: groupGridRef, style: groupGridStyle } = useResponsiveCardGrid({
    itemCount: visibleGroups.length,
    minWidth: SFTP_HOST_PICKER_HOST_CARD_MIN_WIDTH_PX,
    maxWidth: SFTP_HOST_PICKER_HOST_CARD_MAX_WIDTH_PX,
    gap: SFTP_HOST_PICKER_CARD_GAP_PX,
  });
  const { ref: hostGridRef, style: hostGridStyle } = useResponsiveCardGrid({
    itemCount: visibleHosts.length,
    minWidth: SFTP_HOST_PICKER_HOST_CARD_MIN_WIDTH_PX,
    maxWidth: SFTP_HOST_PICKER_HOST_CARD_MAX_WIDTH_PX,
    gap: SFTP_HOST_PICKER_CARD_GAP_PX,
  });

  useEffect(() => {
    setPromptResponses(matchingInteractiveAuth?.prompts.map(() => "") ?? []);
  }, [matchingInteractiveAuth?.challengeId]);

  useEffect(() => {
    if (
      !dismissedInteractiveEndpointId ||
      (isConnecting && activeEndpointId === dismissedInteractiveEndpointId)
    ) {
      return;
    }
    setDismissedInteractiveEndpointId(null);
  }, [activeEndpointId, dismissedInteractiveEndpointId, isConnecting]);

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col gap-[0.9rem] px-4 pb-4"
      aria-busy={isConnecting}
    >
      <Toolbar className="justify-start">
        <Tabs
          className="border border-[color-mix(in_srgb,var(--border)_82%,white_18%)] bg-[color-mix(in_srgb,var(--surface-strong)_92%,transparent_8%)] p-1"
          role="tablist"
          aria-label="SFTP source kind"
        >
          <TabButton
            type="button"
            active={pane.sourceKind === "local"}
            role="tab"
            aria-selected={pane.sourceKind === "local"}
            onClick={() => void onActivatePaneSource("local")}
            disabled={isConnecting}
          >
            Local
          </TabButton>
          <TabButton
            type="button"
            active={pane.sourceKind === "host"}
            role="tab"
            aria-selected={pane.sourceKind === "host"}
            onClick={() => void onActivatePaneSource("host")}
            disabled={isConnecting}
          >
            Host
          </TabButton>
        </Tabs>
      </Toolbar>

      <FilterRow className="p-0 border-0 bg-transparent">
        <Input
          id={`${pane.id}-host-search`}
          value={pane.hostSearchQuery}
          onChange={(event) => onHostSearchChange(event.target.value)}
          aria-label="Search hosts"
          placeholder="Search hosts..."
          disabled={isConnecting}
        />
      </FilterRow>

      {breadcrumbs.length > 0 ? (
        <nav
          aria-label={`Host group path for ${pane.id} pane`}
          className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[0.9rem] text-[var(--text-muted)]"
        >
          {breadcrumbs.map((crumb, index) => {
            const isCurrent =
              crumb.path === groupPath &&
              (!vaultMode || (crumb.vaultId ?? null) === (currentVault?.id ?? null));
            const displayLabel =
              crumb.path === null && !crumb.vaultId ? "All Groups" : crumb.label;

            return (
              <Fragment key={`${crumb.vaultId ?? ""}:${crumb.path ?? "root"}`}>
                {index > 0 ? (
                  <span
                    aria-hidden="true"
                    className="text-[0.82rem] text-[var(--text-dim)]"
                  >
                    ›
                  </span>
                ) : null}
                {isCurrent ? (
                  <span className="font-medium text-[var(--text-primary)]">
                    {displayLabel}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="rounded-[8px] px-[0.25rem] py-[0.25rem] text-left text-[var(--text-secondary)] transition-colors duration-150 hover:text-[var(--accent-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-strong)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--surface-panel)] disabled:cursor-default disabled:opacity-60"
                    onClick={() => navigateHostGroup(crumb.path, crumb.vaultId ?? null)}
                    disabled={isConnecting}
                  >
                    {displayLabel}
                  </button>
                )}
              </Fragment>
            );
          })}
        </nav>
      ) : null}

      {awsFailureDiagnostic ? (
        <AwsSftpFailureDiagnosticCard
          host={awsFailureDiagnostic.host}
          diagnostic={awsFailureDiagnostic.diagnostic}
          onRetry={() => onConnectHost(awsFailureDiagnostic.host.id)}
          // 읽기 전용 팀의 호스트는 고칠 수 없다 — 설정 고치기를 내밀지 않는다(다시 시도·복사는 그대로).
          onOpenHostSettings={
            onOpenHostSettings && !vaultByHostId.get(awsFailureDiagnostic.host.id)?.readOnly
              ? () => onOpenHostSettings(awsFailureDiagnostic.host.id)
              : undefined
          }
        />
      ) : pane.errorMessage ? (
        <NoticeCard
          tone="danger"
          className="rounded-[10px] px-[0.9rem] py-[0.55rem] shadow-none"
        >
          <span className="text-[0.9rem] leading-[1.6]">
            {pane.errorMessage}
          </span>
        </NoticeCard>
      ) : null}

      <div
        className="flex min-h-0 flex-1 flex-col gap-[0.9rem] overflow-y-auto pr-[0.25rem]"
        aria-label={`Available hosts for ${pane.id} pane`}
      >
        {vaultCards.length > 0 ? (
          <section aria-label={`Vaults for ${pane.id} pane`}>
            <HostPickerSectionHeader label="Vaults" count={vaultCards.length} />
            <div
              data-group-grid="true"
              className="mt-[0.7rem] grid content-start gap-[0.7rem]"
              ref={groupGridRef}
              style={groupGridStyle}
            >
              {vaultCards.map(({ vault, hostCount }) => (
                <HostCard
                  key={vault.id}
                  data-vault-card={vault.id}
                  // 그룹 카드의 폴더처럼 카드 칸에 선 아이콘을 넣는다.
                  badgeLabel={<VaultMark kind={vault.kind} />}
                  badgeMarker="vault"
                  title={vault.name}
                  subtitle={translate("sftp.hostPicker.hostCount", { count: hostCount })}
                  groupLabel={vault.kind === "team" ? "Team" : "Vault"}
                  disabled={isConnecting}
                  onDoubleClick={() => {
                    if (isConnecting) {
                      return;
                    }
                    navigateHostGroup(null, vault.id);
                  }}
                  role="button"
                  aria-disabled={isConnecting}
                  tabIndex={isConnecting ? -1 : 0}
                  onKeyDown={(event) => {
                    if (isConnecting) {
                      return;
                    }
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      navigateHostGroup(null, vault.id);
                    }
                  }}
                />
              ))}
            </div>
          </section>
        ) : null}

        {visibleGroups.length > 0 ? (
          <section aria-label={`Visible groups for ${pane.id} pane`}>
            <HostPickerSectionHeader count={visibleGroups.length} />
            <div
              data-group-grid="true"
              className="mt-[0.7rem] grid content-start gap-[0.7rem]"
              ref={groupGridRef}
              style={groupGridStyle}
            >
              {visibleGroups.map((group) => (
                <HostCard
                  key={group.path}
                  data-group-card="true"
                  badgeLabel={<GroupFolderBadge />}
                  badgeMarker="folder"
                  title={group.name}
                  subtitle={translate("sftp.hostPicker.hostCount", { count: group.hostCount })}
                  groupLabel="Group"
                  disabled={isConnecting}
                  onDoubleClick={() => {
                    if (isConnecting) {
                      return;
                    }
                    navigateHostGroup(group.path, currentVault?.id ?? null);
                  }}
                  role="button"
                  aria-disabled={isConnecting}
                  tabIndex={isConnecting ? -1 : 0}
                  onKeyDown={(event) => {
                    if (isConnecting) {
                      return;
                    }
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      navigateHostGroup(group.path, currentVault?.id ?? null);
                    }
                  }}
                />
              ))}
            </div>
          </section>
        ) : null}

        <section aria-label={`Visible hosts for ${pane.id} pane`}>
          <HostPickerSectionHeader label="Hosts" count={visibleHosts.length} />
          <div
            data-host-grid="true"
            className="mt-[0.7rem] grid content-start gap-[0.7rem]"
            ref={hostGridRef}
            style={hostGridStyle}
          >
            {isEmpty ? (
              <EmptyState
                title={
                  hosts.length === 0
                    ? translate("sftp.hostPicker.emptyNoHosts")
                    : pane.hostSearchQuery
                      ? translate("sftp.hostPicker.emptySearch")
                      : translate("sftp.hostPicker.emptyGroup")
                }
                description={
                  hosts.length === 0
                    ? translate("sftp.hostPicker.hintNoHosts")
                    : pane.hostSearchQuery
                      ? translate("sftp.hostPicker.hintSearch")
                      : translate("sftp.hostPicker.hintGroup")
                }
              />
            ) : (
              visibleHosts.map((host) => {
                const awsHost = isAwsEc2HostRecord(host) ? host : null;
                const canOpenHostSettings = awsHost
                  ? !awsHost.awsSshUsername?.trim() || awsHost.awsSshMetadataStatus === "error"
                  : false;
                const isSelected = pane.selectedHostId === host.id;
                const isBusy = isConnecting && isSelected;
                return (
                  <HostCard
                    key={host.id}
                    selected={isSelected}
                    busy={isBusy}
                    // 홈 목록과 같은 뱃지를 쓴다 — 감지한 OS 가 있으면 그 마크가, 없으면
                    // 예전처럼 글자가 나온다. 칸 크기는 이 카드의 것(2.3rem)에 맞춘다.
                    badge={
                      <HostBadge
                        host={host}
                        className="h-[2.3rem] w-[2.3rem] rounded-[10px]"
                      />
                    }
                    title={host.label}
                    subtitle={getHostSubtitle(withMyUsername(host, myUsernameByHostId), hostSubtitleLabels())}
                    groupLabel={
                      // 맨 위는 볼트가 섞인 목록이다 — 팀 것은 "[팀 표시] 팀 이름 / 그룹"(홈 카드와 같은 문법).
                      atVaultTop ? (
                        <CardLocation
                          team={
                            vaultByHostId.get(host.id)?.kind === "team"
                              ? vaultByHostId.get(host.id)!
                              : null
                          }
                          group={normalizeGroupPath(host.groupName)}
                          ungroupedLabel="Ungrouped"
                        />
                      ) : (
                        host.groupName || "Ungrouped"
                      )
                    }
                    onClick={() => {
                      if (isConnecting) {
                        return;
                      }
                      onSelectHost(host.id);
                    }}
                    onDoubleClick={() => {
                      if (isConnecting) {
                        return;
                      }
                      void onConnectHost(host.id);
                    }}
                    actions={
                      isBusy ? (
                        <StatusBadge
                          tone="starting"
                          aria-label="Connecting selected host"
                        >
                          {translate("sftp.hostPicker.connecting")}
                        </StatusBadge>
                      ) : canOpenHostSettings && onOpenHostSettings ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="rounded-[10px] whitespace-nowrap"
                          onClick={(event) => {
                            event.stopPropagation();
                            onOpenHostSettings(host.id);
                          }}
                        >
                          {translate("sftp.hostPicker.openSettings")}
                        </Button>
                      ) : null
                    }
                  />
                );
              })
            )}
          </div>
        </section>
      </div>

      {matchingInteractiveAuth ? (
        <div
          className="absolute inset-0 z-[3] grid place-items-center rounded-[12px] bg-[rgba(12,20,32,0.18)]"
          role="status"
          aria-live="polite"
          aria-label="SFTP interactive authentication required"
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
              setDismissedInteractiveEndpointId(
                matchingInteractiveAuth.endpointId,
              );
              onClearInteractiveAuth(matchingInteractiveAuth.challengeId);
            }}
          />
        </div>
      ) : shouldShowConnectingOverlay ? (
        // 터미널과 같은 화면을 쓴다 — 여기만 자기 카드를 그려서 tailnet 관문도 호스트 키 확인도
        // 보이지 않았다. 단계·홉·배너는 공용 빌더가 채운다.
        <ConnectionStatusOverlay
          error={false}
          title={
            selectedHost
              ? translate("sftp.connecting.withHost", {
                  label: selectedHost.label,
                })
              : translate("sftp.connecting.generic")
          }
          message={
            pane.connectionProgress?.message ??
            translate("sftp.connecting.preparing")
          }
          stages={sftpConnectionStages}
          steps={pane.connectionHops}
          // 진행 단계 문구를 남긴다 — AWS(SSM·EIC) 경로는 공통 관문으로 표현되지 않아서
          // 이 줄이 사라지면 "무엇을 하는 중인지" 를 말할 방법이 없다.
          notes={sftpConnectingNotes}
        />
      ) : null}
    </div>
  );
}

function TransferBar({
  transfers,
  localHomePath,
  onCancelTransfer,
  onPauseTransfer,
  onResumeTransfer,
  onRetryTransfer,
  onDismissTransfer,
}: {
  transfers: TransferJob[];
  /** 받는 폴더를 `~` 로 줄여 보일 때 쓴다. */
  localHomePath: string;
  onCancelTransfer: (jobId: string) => Promise<void>;
  onPauseTransfer: (jobId: string) => Promise<void>;
  onResumeTransfer: (jobId: string) => Promise<void>;
  onRetryTransfer: (jobId: string) => Promise<void>;
  onDismissTransfer: (jobId: string) => void;
}) {
  const { t: translate } = useTranslation();
  const [expandedFailureDetails, setExpandedFailureDetails] = useState<
    Record<string, boolean>
  >({});

  if (transfers.length === 0) {
    return null;
  }

  const getTransferStatusLabel = (status: TransferJob["status"]): string => {
    switch (status) {
      case "queued":
        return translate("sftp.jobStatus.queued");
      case "running":
        return translate("sftp.jobStatus.running");
      case "paused":
        return translate("sftp.jobStatus.paused");
      case "cancelling":
        return translate("sftp.jobStatus.cancelling");
      case "completed":
        return translate("sftp.jobStatus.completed");
      case "failed":
        return translate("sftp.jobStatus.failed");
      case "cancelled":
        return translate("sftp.jobStatus.cancelled");
      default:
        return status;
    }
  };

  return (
    <div className="flex items-stretch gap-2 overflow-x-auto pb-[0.25rem]">
      {transfers.slice(0, 6).map((job) => {
        const progress =
          job.bytesTotal > 0
            ? Math.min(
                100,
                Math.round((job.bytesCompleted / job.bytesTotal) * 100),
              )
            : 0;
        const failureDetailLines = buildTransferFailureDetailLines(job);
        const isFailureDetailOpen = Boolean(expandedFailureDetails[job.id]);
        const targetFolder = getTransferTargetFolder(job);
        return (
          <Card
            key={job.id}
            as="article"
            className={cn(
              "min-w-[360px] max-w-[360px] flex-none flex-col items-stretch justify-start gap-[0.4rem] rounded-[12px] px-[0.9rem] py-[0.9rem]",
              job.status === "failed" &&
                "border-[color-mix(in_srgb,var(--danger-text)_22%,var(--border))]",
              job.status === "completed" &&
                "border-[color-mix(in_srgb,var(--success-text)_24%,var(--border))]",
            )}
          >
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-[0.7rem]">
              <strong
                className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap"
                title={buildTransferCardTitle(job)}
              >
                {buildTransferCardTitle(job)}
              </strong>
              <span
                className="min-w-0 justify-self-end whitespace-nowrap text-right"
                title={getTransferStatusLabel(job.status)}
              >
                {getTransferStatusLabel(job.status)}
              </span>
            </div>
            <Tooltip
              label={buildTransferPathTooltip(job) ?? buildTransferDirection(job)}
              multiline
              className="mt-[0.4rem] flex min-w-0 flex-col gap-[0.15rem] text-[0.82rem] text-[var(--text-soft)]"
            >
              <span className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-[0.7rem]">
                <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                  {buildTransferDirection(job)}
                </span>
                <span className="min-w-0 justify-self-end whitespace-nowrap text-right">
                  {job.bytesTotal > 0 ? `${progress}%` : "--"}
                </span>
              </span>
              {targetFolder ? (
                <span className="flex min-w-0 items-center gap-[0.35rem]">
                  <Folder className="h-[0.85rem] w-[0.85rem] flex-none" aria-hidden="true" />
                  <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                    {formatTransferFolderPath(targetFolder, localHomePath)}
                  </span>
                </span>
              ) : null}
            </Tooltip>
            <div className="mt-[0.55rem] h-2 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--surface-muted)_90%,transparent_10%)]">
              <div
                className="h-full rounded-full"
                style={{
                  width: `${progress}%`,
                  background:
                    "linear-gradient(90deg, var(--accent-strong), color-mix(in srgb, var(--accent-strong) 60%, white 40%))",
                }}
              />
            </div>
            {job.status === "failed" ? (
              <div className="mt-[0.4rem] rounded-[10px] border border-[color-mix(in_srgb,var(--danger-text)_24%,var(--border)_76%)] bg-[color-mix(in_srgb,var(--danger-text)_7%,transparent_93%)] px-[0.7rem] py-[0.55rem] text-[0.82rem]">
                <p className="m-0 font-semibold text-[var(--danger-text)]">
                  {getTransferFailureDisplayMessage(job)}
                </p>
                {job.errorItemName || job.errorPath ? (
                  <p className="m-0 mt-[0.25rem] overflow-hidden text-ellipsis whitespace-nowrap text-[var(--text-soft)]">
                    {[job.errorItemName, job.errorPath]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                ) : null}
                {failureDetailLines.length > 0 ? (
                  <div className="mt-[0.4rem]">
                    <button
                      type="button"
                      className="rounded-[8px] text-[0.82rem] font-semibold text-[var(--text-secondary)] underline-offset-2 hover:text-[var(--text-primary)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-strong)]"
                      aria-expanded={isFailureDetailOpen}
                      onClick={() =>
                        setExpandedFailureDetails((current) => ({
                          ...current,
                          [job.id]: !current[job.id],
                        }))
                      }
                    >
                      {translate(isFailureDetailOpen ? "sftp.transfer.hideDetails" : "sftp.transfer.details")}
                    </button>
                    {isFailureDetailOpen ? (
                      <div className="mt-[0.4rem] grid max-h-[9rem] gap-[0.25rem] overflow-y-auto rounded-[10px] bg-[color-mix(in_srgb,var(--surface-muted)_72%,transparent_28%)] px-[0.55rem] py-[0.4rem] text-[0.76rem] leading-[1.45] text-[var(--text-soft)]">
                        {failureDetailLines.map((line) => (
                          <span
                            key={line}
                            className="min-w-0 [overflow-wrap:anywhere]"
                          >
                            {line}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
            <div className="mt-[0.4rem] grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-[0.9rem] gap-y-[0.4rem] text-[0.82rem] text-[var(--text-soft)]">
              <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                {formatSize(job.bytesCompleted)} / {formatSize(job.bytesTotal)}
              </span>
              {job.status === "running" ? (
                <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                  {formatTransferSpeed(job.speedBytesPerSecond) ??
                    translate("sftp.transfer.calculatingSpeed")}
                  {formatEta(job.etaSeconds)
                    ? ` · ${formatEta(job.etaSeconds)}`
                    : ""}
                </span>
              ) : null}
              {job.status === "cancelling" ? (
                <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                  {translate("sftp.transfer.cancelPending")}
                </span>
              ) : null}
              {job.status === "paused" ? (
                <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
                  {translate("sftp.transfer.pausedNotice")}
                </span>
              ) : null}
              {job.status === "running" ? (
                <div className="col-start-2 row-span-2 row-start-1 inline-flex justify-self-end gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    className="rounded-[10px] whitespace-nowrap"
                    onClick={() => void onPauseTransfer(job.id)}
                  >
                    {translate("sftp.transfer.pause")}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="rounded-[10px] whitespace-nowrap"
                    onClick={() => void onCancelTransfer(job.id)}
                  >
                    {translate("common.cancel")}
                  </Button>
                </div>
              ) : null}
              {job.status === "paused" ? (
                <div className="col-start-2 row-span-2 row-start-1 inline-flex justify-self-end gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    className="rounded-[10px] whitespace-nowrap"
                    onClick={() => void onResumeTransfer(job.id)}
                  >
                    {translate("sftp.transfer.resume")}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="rounded-[10px] whitespace-nowrap"
                    onClick={() => void onCancelTransfer(job.id)}
                  >
                    {translate("common.cancel")}
                  </Button>
                </div>
              ) : null}
              {job.status === "cancelling" ? (
                <Button
                  variant="secondary"
                  size="sm"
                  className="col-start-2 row-span-2 row-start-1 justify-self-end rounded-[10px] whitespace-nowrap"
                  disabled
                >
                  {translate("sftp.jobStatus.cancelling")}
                </Button>
              ) : null}
              {job.status !== "running" &&
              job.status !== "paused" &&
              job.status !== "queued" &&
              job.status !== "cancelling" ? (
                <div className="col-start-2 row-span-2 row-start-1 inline-flex justify-self-end gap-2">
                  {job.status === "failed" ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="rounded-[10px] whitespace-nowrap"
                      onClick={() => void onRetryTransfer(job.id)}
                    >
                      {job.failedItems && job.failedItems.length > 0
                        ? translate("sftp.transfer.retryFailedItems")
                        : translate("sftp.transfer.retry")}
                    </Button>
                  ) : null}
                  <Button
                    variant="secondary"
                    size="sm"
                    className="rounded-[10px] whitespace-nowrap"
                    onClick={() => onDismissTransfer(job.id)}
                  >
                    {translate("common.close")}
                  </Button>
                </div>
              ) : null}
            </div>
          </Card>
        );
      })}
    </div>
  );
}

function ConflictDialog({
  pendingConflictDialog,
  onResolveConflict,
  onDismissConflict,
}: {
  pendingConflictDialog: PendingConflictDialog | null;
  onResolveConflict: (
    resolution: "overwrite" | "skip" | "keepBoth",
    remember?: boolean,
  ) => Promise<void>;
  onDismissConflict: () => void;
}) {
  const { t: translate } = useTranslation();
  const [rememberChoice, setRememberChoice] = useState(false);

  if (!pendingConflictDialog) {
    return null;
  }

  return (
    <DialogBackdrop dismissOnBackdrop={false}>
      <ModalShell size="md">
        <ModalHeader>
          <div>
            <SectionLabel>Conflict</SectionLabel>
            <h3 className="m-0">{translate("sftp.conflict.title")}</h3>
          </div>
        </ModalHeader>
        <ModalBody>
          <p>{pendingConflictDialog.names.join(", ")}</p>
          <label className="mt-3 inline-flex items-center gap-2 text-[0.82rem] text-[var(--text-soft)]">
            <input
              type="checkbox"
              checked={rememberChoice}
              onChange={(event) => setRememberChoice(event.target.checked)}
            />
            {translate("sftp.conflict.remember")}
          </label>
        </ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={onDismissConflict}>
            {translate("common.cancel")}
          </Button>
          <Button variant="secondary" onClick={() => void onResolveConflict("skip", rememberChoice)}>
            {translate("sftp.conflict.skip")}
          </Button>
          <Button variant="secondary" onClick={() => void onResolveConflict("keepBoth", rememberChoice)}>
            {translate("sftp.conflict.rename")}
          </Button>
          <Button variant="primary" onClick={() => void onResolveConflict("overwrite", rememberChoice)}>
            {translate("sftp.conflict.overwrite")}
          </Button>
        </ModalFooter>
      </ModalShell>
    </DialogBackdrop>
  );
}

function ActionDialog({
  dialog,
  onChange,
  onClose,
  onSubmit,
}: {
  dialog: ActionDialogState | null;
  onChange: (value: string) => void;
  onClose: () => void;
  onSubmit: () => Promise<void>;
}) {
  const { t: translate } = useTranslation();
  if (!dialog) {
    return null;
  }

  return (
    <DialogBackdrop onDismiss={onClose} dismissDisabled={dialog.isSubmitting}>
      <ModalShell size="md">
        <ModalHeader>
          <div>
            <SectionLabel>
              {dialog.mode === "mkdir" ? "New Folder" : "Rename"}
            </SectionLabel>
            <h3 className="m-0">{dialog.title}</h3>
          </div>
        </ModalHeader>
        <ModalBody>
          <Input
            value={dialog.value}
            onChange={(event) => onChange(event.target.value)}
            placeholder={dialog.placeholder}
            autoFocus
            disabled={dialog.isSubmitting}
          />
        </ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={onClose} disabled={dialog.isSubmitting}>
            {translate("common.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={() => void onSubmit()}
            disabled={!dialog.value.trim() || dialog.isSubmitting}
          >
            {dialog.submitLabel}
          </Button>
        </ModalFooter>
      </ModalShell>
    </DialogBackdrop>
  );
}

function PermissionDialog({
  dialog,
  onToggle,
  onClose,
  onSubmit,
}: {
  dialog: PermissionDialogState | null;
  onToggle: (section: PermissionSection, key: PermissionKey) => void;
  onClose: () => void;
  onSubmit: () => Promise<void>;
}) {
  const { t: translate } = useTranslation();
  if (!dialog) {
    return null;
  }

  const mode = permissionMatrixToMode(dialog.matrix);
  const rows: Array<{ section: PermissionSection; label: string }> = [
    { section: "owner", label: "Owner" },
    { section: "group", label: "Group" },
    { section: "other", label: "Other" },
  ];
  const columns: Array<{ key: PermissionKey; label: string }> = [
    { key: "read", label: "Read" },
    { key: "write", label: "Write" },
    { key: "execute", label: "Execute" },
  ];
  const title =
    dialog.selectedCount > 1
      ? translate("sftp.permissions.titleMultiple", {
          count: dialog.selectedCount,
        })
      : translate("sftp.permissions.titleSingle", { name: dialog.name });

  return (
    <DialogBackdrop onDismiss={onClose} dismissDisabled={dialog.isSubmitting}>
      <ModalShell size="md">
        <ModalHeader>
          <div>
            <SectionLabel>Permissions</SectionLabel>
            <h3 className="m-0">{title}</h3>
          </div>
        </ModalHeader>
        <ModalBody>
          <div className="mt-4 grid grid-cols-[minmax(72px,auto)_repeat(3,minmax(54px,1fr))] items-center gap-x-[0.9rem] gap-y-[0.7rem]">
            <div />
            {columns.map((column) => (
              <strong key={column.key} className="text-center">
                {column.label}
              </strong>
            ))}
            {rows.map((row) => (
              <Fragment key={row.section}>
                <span>{row.label}</span>
                {columns.map((column) => (
                  <label
                    key={`${row.section}-${column.key}`}
                    className="grid place-items-center"
                  >
                    <input
                      type="checkbox"
                      className="m-0 h-4 w-4"
                      checked={dialog.matrix[row.section][column.key]}
                      onChange={() => onToggle(row.section, column.key)}
                      disabled={dialog.isSubmitting}
                    />
                  </label>
                ))}
              </Fragment>
            ))}
          </div>
          <div className="mt-[0.9rem] text-[0.9rem] text-[var(--text-soft)]">
            Mode {formatPermissionMode(mode)}
          </div>
        </ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={onClose} disabled={dialog.isSubmitting}>
            {translate("common.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={() => void onSubmit()}
            disabled={dialog.isSubmitting}
          >
            {translate("common.apply")}
          </Button>
        </ModalFooter>
      </ModalShell>
    </DialogBackdrop>
  );
}

function formatPrincipalLabel(principal: SftpPrincipal): string {
  const display = principal.displayName ? ` · ${principal.displayName}` : "";
  return `${principal.name} (${principal.id})${display}`;
}

function PrincipalPicker({
  label,
  value,
  query,
  principals,
  isLoading,
  allowManualEntry,
  onQueryChange,
  onValueChange,
}: {
  label: string;
  value: string;
  query: string;
  principals: SftpPrincipal[];
  isLoading: boolean;
  allowManualEntry: boolean;
  onQueryChange: (value: string) => void;
  onValueChange: (value: string) => void;
}) {
  const { t: translate } = useTranslation();
  return (
    <div className="grid gap-[0.55rem]">
      <label className="text-[0.82rem] font-medium text-[var(--text-soft)]">
        {label}
      </label>
      <Input
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        placeholder={translate("sftp.principal.searchPlaceholder", { label })}
      />
      {allowManualEntry ? (
        <Input
          value={value}
          onChange={(event) => onValueChange(event.target.value)}
          placeholder={translate("sftp.principal.manualPlaceholder", { label })}
        />
      ) : null}
      <div className="max-h-[9.5rem] overflow-auto rounded-[10px] border border-[var(--border)] bg-[var(--surface-strong)] p-[0.25rem]">
        {isLoading ? (
          <div className="px-[0.55rem] py-[0.4rem] text-[0.82rem] text-[var(--text-muted)]">
            {translate("sftp.principal.loading")}
          </div>
        ) : principals.length > 0 ? (
          <div className="grid gap-[0.25rem]">
            {principals.map((principal) => (
              <button
                key={`${principal.kind}:${principal.id}:${principal.name}`}
                type="button"
                className={cn(
                  "rounded-[10px] px-[0.55rem] py-[0.4rem] text-left text-[0.9rem] transition-colors duration-150",
                  value === principal.name || value === String(principal.id)
                    ? "bg-[color-mix(in_srgb,var(--accent-strong)_14%,var(--surface-elevated)_86%)] font-medium text-[var(--accent-strong)]"
                    : "text-[var(--text-secondary)] hover:bg-[color-mix(in_srgb,var(--surface-muted)_82%,transparent_18%)] hover:text-[var(--text-primary)]",
                )}
                onClick={() => onValueChange(principal.name)}
              >
                {formatPrincipalLabel(principal)}
              </button>
            ))}
          </div>
        ) : (
          <div className="px-[0.55rem] py-[0.4rem] text-[0.82rem] text-[var(--text-muted)]">
            {translate("sftp.principal.empty")}
          </div>
        )}
      </div>
    </div>
  );
}

function OwnerDialog({
  dialog,
  onChange,
  onClose,
  onSubmit,
}: {
  dialog: OwnerDialogState | null;
  onChange: (patch: Partial<OwnerDialogState>) => void;
  onClose: () => void;
  onSubmit: () => Promise<void>;
}) {
  const { t: translate } = useTranslation();
  if (!dialog) {
    return null;
  }
  const title =
    dialog.selectedCount > 1
      ? translate("sftp.ownership.titleMultiple", {
          count: dialog.selectedCount,
        })
      : translate("sftp.ownership.titleSingle", { name: dialog.name });

  return (
    <DialogBackdrop onDismiss={onClose} dismissDisabled={dialog.isSubmitting}>
      <ModalShell size="md">
        <ModalHeader>
          <div>
            <SectionLabel>Ownership</SectionLabel>
            <h3 className="m-0">{title}</h3>
          </div>
        </ModalHeader>
        <ModalBody>
          <div className="grid gap-[0.9rem]">
            <PrincipalPicker
              label={translate("sftp.ownership.user")}
              value={dialog.owner}
              query={dialog.userQuery}
              principals={dialog.users}
              isLoading={dialog.isLoadingUsers}
              allowManualEntry={dialog.allowManualEntry}
              onQueryChange={(userQuery) => onChange({ userQuery })}
              onValueChange={(owner) => onChange({ owner })}
            />
            <PrincipalPicker
              label={translate("sftp.ownership.group")}
              value={dialog.group}
              query={dialog.groupQuery}
              principals={dialog.groups}
              isLoading={dialog.isLoadingGroups}
              allowManualEntry={dialog.allowManualEntry}
              onQueryChange={(groupQuery) => onChange({ groupQuery })}
              onValueChange={(group) => onChange({ group })}
            />
            {dialog.requiresPassword ? (
              <Input
                type="password"
                value={dialog.sudoPassword}
                onChange={(event) =>
                  onChange({ sudoPassword: event.target.value })
                }
                placeholder="sudo password"
                disabled={dialog.isSubmitting}
              />
            ) : null}
            <label className="flex items-start gap-[0.7rem] rounded-[10px] border border-[var(--border)] bg-[color-mix(in_srgb,var(--surface-muted)_68%,transparent_32%)] px-[0.7rem] py-[0.7rem] text-[0.9rem] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                className="mt-[0.25rem] h-4 w-4"
                checked={dialog.recursive}
                onChange={(event) =>
                  onChange({ recursive: event.target.checked })
                }
                disabled={dialog.isSubmitting}
              />
              <span>
                {translate("sftp.ownership.recursive")}
                <span className="mt-[0.25rem] block text-[0.82rem] text-[var(--text-muted)]">
                  {translate("sftp.ownership.recursiveHint")}
                </span>
              </span>
            </label>
            {dialog.errorMessage ? (
              <p className="m-0 text-[0.9rem] text-[var(--danger-text)]">
                {dialog.errorMessage}
              </p>
            ) : null}
          </div>
        </ModalBody>
        <ModalFooter>
          <Button
            variant="secondary"
            onClick={onClose}
            disabled={dialog.isSubmitting}
          >
            {translate("common.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={() => void onSubmit()}
            disabled={
              dialog.isSubmitting ||
              (!dialog.owner.trim() && !dialog.group.trim()) ||
              (dialog.requiresPassword && !dialog.sudoPassword)
            }
          >
            {translate("common.apply")}
          </Button>
        </ModalFooter>
      </ModalShell>
    </DialogBackdrop>
  );
}

function DeleteDialog({
  dialog,
  onClose,
  onSubmit,
}: {
  dialog: DeleteDialogState | null;
  onClose: () => void;
  onSubmit: () => Promise<void>;
}) {
  const { t: translate } = useTranslation();
  if (!dialog) {
    return null;
  }

  const title = dialog.primaryLabel
    ? translate("sftp.delete.confirmSingle", { name: dialog.primaryLabel })
    : translate("sftp.delete.confirmMultiple", { count: dialog.itemCount });

  return (
    <DialogBackdrop onDismiss={onClose} dismissDisabled={dialog.isSubmitting}>
      <ModalShell
        size="md"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sftp-delete-title"
        aria-label="SFTP delete confirmation"
      >
        <ModalHeader>
          <div>
            <SectionLabel>Delete</SectionLabel>
            <h3 id="sftp-delete-title" className="m-0">{title}</h3>
          </div>
        </ModalHeader>
        <ModalBody>
          {dialog.includesDirectory ? (
            <p className="rounded-[10px] border border-[color-mix(in_srgb,var(--danger-text)_22%,var(--border)_78%)] bg-[color-mix(in_srgb,var(--danger-bg)_72%,transparent_28%)] px-[0.9rem] py-[0.9rem] leading-[1.6]">
              {translate("sftp.delete.folderWarning")}
            </p>
          ) : null}
          {dialog.errorMessage ? (
            <p className="text-[var(--danger-text)]">{dialog.errorMessage}</p>
          ) : null}
        </ModalBody>
        <ModalFooter>
          <Button
            variant="secondary"
            onClick={onClose}
            disabled={dialog.isSubmitting}
          >
            {translate("common.cancel")}
          </Button>
          <Button
            variant="danger"
            onClick={() => void onSubmit()}
            disabled={dialog.isSubmitting}
          >
            {translate("common.delete")}
          </Button>
        </ModalFooter>
      </ModalShell>
    </DialogBackdrop>
  );
}

const SftpWorkspacePanes = memo(function SftpWorkspacePanes({
  desktopPlatform,
  hosts,
  groups,
  vaults,
  myUsernameByHostId,
  sftp,
  settings,
  interactiveAuths,
  onActivatePaneSource,
  onDisconnectPane,
  onPaneFilterChange,
  onHostSearchChange,
  onNavigateHostGroup,
  onSelectHost,
  onConnectHost,
  onOpenHostSettings,
  onOpenEntry,
  onRefreshPane,
  onNavigateBack,
  onNavigateForward,
  onNavigateParent,
  onNavigateBreadcrumb,
  onListLocalRoots,
  onGetPathForDroppedFile,
  onSelectEntry,
  onCreateDirectory,
  onRenameSelection,
  onChangeSelectionPermissions,
  onChangeSelectionOwner = async () => undefined,
  onListPrincipals = async () => [],
  onDeleteSelection,
  onDownloadSelection,
  onPrepareTransfer,
  onPrepareExternalTransfer,
  onTransferSelectionToPane,
  onRespondInteractiveAuth,
  onReopenInteractiveAuthUrl,
  onClearInteractiveAuth,
  onUpdateSettings,
}: Omit<
  SftpWorkspaceProps,
  "transfers" | "onResolveConflict" | "onDismissConflict" | "onCancelTransfer" | "onPauseTransfer" | "onResumeTransfer" | "onRetryTransfer" | "onDismissTransfer"
>) {
  const { t: translate } = useTranslation();

  const [actionDialog, setActionDialog] = useState<ActionDialogState | null>(
    null,
  );
  const [permissionDialog, setPermissionDialog] =
    useState<PermissionDialogState | null>(null);
  const [ownerDialog, setOwnerDialog] = useState<OwnerDialogState | null>(null);
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialogState | null>(
    null,
  );
  const [columnWidths, setColumnWidths] = useState<SftpBrowserColumnWidths>(
    () => normalizeSftpBrowserColumnWidths(settings.sftpBrowserColumnWidths),
  );
  const [columnResize, setColumnResize] = useState<ColumnResizeState | null>(
    null,
  );
  const columnWidthsRef = useRef(columnWidths);
  const panes = [sftp.leftPane, sftp.rightPane] as const;
  const connectableHosts = useMemo(() => sftpConnectableHosts(hosts), [hosts]);

  useEffect(() => {
    if (!ownerDialog) {
      return;
    }
    let cancelled = false;
    const load = async (kind: "user" | "group", query: string) => {
      setOwnerDialog((current) =>
        current && current.path === ownerDialog.path
          ? {
              ...current,
              isLoadingUsers: kind === "user" ? true : current.isLoadingUsers,
              isLoadingGroups:
                kind === "group" ? true : current.isLoadingGroups,
              errorMessage: null,
            }
          : current,
      );
      try {
        const principals = await onListPrincipals(
          ownerDialog.paneId,
          kind,
          query,
        );
        if (cancelled) {
          return;
        }
        setOwnerDialog((current) =>
          current && current.path === ownerDialog.path
            ? {
                ...current,
                users: kind === "user" ? principals : current.users,
                groups: kind === "group" ? principals : current.groups,
                isLoadingUsers:
                  kind === "user" ? false : current.isLoadingUsers,
                isLoadingGroups:
                  kind === "group" ? false : current.isLoadingGroups,
              }
            : current,
        );
      } catch (error) {
        if (cancelled) {
          return;
        }
        setOwnerDialog((current) =>
          current && current.path === ownerDialog.path
            ? {
                ...current,
                allowManualEntry: true,
                isLoadingUsers:
                  kind === "user" ? false : current.isLoadingUsers,
                isLoadingGroups:
                  kind === "group" ? false : current.isLoadingGroups,
                errorMessage:
                  error instanceof Error
                    ? error.message
                    : translate("sftp.principal.loadFailed"),
              }
            : current,
        );
      }
    };
    void load("user", ownerDialog.userQuery);
    void load("group", ownerDialog.groupQuery);
    return () => {
      cancelled = true;
    };
  }, [
    ownerDialog?.paneId,
    ownerDialog?.path,
    ownerDialog?.userQuery,
    ownerDialog?.groupQuery,
    onListPrincipals,
  ]);
  const leftPane = sftp.leftPane;
  const rightPane = sftp.rightPane;
  const canTransferBetweenPanes = canTransferBetweenSftpPanes(
    leftPane,
    rightPane,
  );

  useEffect(() => {
    columnWidthsRef.current = columnWidths;
  }, [columnWidths]);

  useEffect(() => {
    if (columnResize) {
      return;
    }
    const normalizedWidths = normalizeSftpBrowserColumnWidths(
      settings.sftpBrowserColumnWidths,
    );
    setColumnWidths((current) => {
      if (areSftpBrowserColumnWidthsEqual(current, normalizedWidths)) {
        return current;
      }
      columnWidthsRef.current = normalizedWidths;
      return normalizedWidths;
    });
  }, [columnResize, settings.sftpBrowserColumnWidths]);

  useEffect(() => {
    if (!columnResize) {
      document.body.classList.remove(SFTP_BROWSER_RESIZE_BODY_CLASS);
      return;
    }

    document.body.classList.add(SFTP_BROWSER_RESIZE_BODY_CLASS);
    const handlePointerMove = (event: MouseEvent) => {
      const nextWidth = Math.max(
        MIN_SFTP_BROWSER_COLUMN_WIDTHS[columnResize.key],
        Math.round(
          columnResize.startWidth + (event.clientX - columnResize.startClientX),
        ),
      );
      const nextWidths =
        columnWidthsRef.current[columnResize.key] === nextWidth
          ? columnWidthsRef.current
          : {
              ...columnWidthsRef.current,
              [columnResize.key]: nextWidth,
            };
      columnWidthsRef.current = nextWidths;
      setColumnWidths((current) =>
        current[columnResize.key] === nextWidth ? current : nextWidths,
      );
    };

    const handlePointerUp = () => {
      document.body.classList.remove(SFTP_BROWSER_RESIZE_BODY_CLASS);
      const nextWidths = columnWidthsRef.current;
      const changed = SFTP_BROWSER_COLUMNS.some(
        (column) =>
          nextWidths[column.key] !== columnResize.originalWidths[column.key],
      );
      setColumnResize(null);
      if (changed) {
        void onUpdateSettings({
          sftpBrowserColumnWidths: nextWidths,
        });
      }
    };

    window.addEventListener("mousemove", handlePointerMove);
    window.addEventListener("mouseup", handlePointerUp);
    return () => {
      document.body.classList.remove(SFTP_BROWSER_RESIZE_BODY_CLASS);
      window.removeEventListener("mousemove", handlePointerMove);
      window.removeEventListener("mouseup", handlePointerUp);
    };
  }, [columnResize, onUpdateSettings]);

  const handleStartColumnResize = (
    columnKey: SftpBrowserColumnKey,
    event: ReactMouseEvent<HTMLDivElement>,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    setColumnResize({
      key: columnKey,
      startClientX: event.clientX,
      startWidth: columnWidthsRef.current[columnKey],
      originalWidths: { ...columnWidthsRef.current },
    });
  };

  const handleConfirmDelete = async () => {
    if (!deleteDialog) {
      return;
    }

    setDeleteDialog((current) =>
      current
        ? {
            ...current,
            isSubmitting: true,
            errorMessage: null,
          }
        : current,
    );

    try {
      await onDeleteSelection(deleteDialog.paneId);
      setDeleteDialog(null);
    } catch (error) {
      setDeleteDialog((current) =>
        current
          ? {
              ...current,
              isSubmitting: false,
              errorMessage:
                error instanceof Error
                  ? error.message
                  : translate("sftp.delete.failed"),
            }
          : current,
      );
    }
  };

  const handleConfirmOwnerChange = async () => {
    if (!ownerDialog || ownerDialog.isSubmitting) {
      return;
    }

    setOwnerDialog((current) =>
      current
        ? {
            ...current,
            isSubmitting: true,
            errorMessage: null,
          }
        : current,
    );

    try {
      await onChangeSelectionOwner(ownerDialog.paneId, {
        owner: ownerDialog.owner.trim() || undefined,
        group: ownerDialog.group.trim() || undefined,
        recursive: ownerDialog.recursive,
        sudoPassword: ownerDialog.sudoPassword || undefined,
      });
      setOwnerDialog(null);
    } catch (error) {
      setOwnerDialog((current) =>
        current
          ? {
              ...current,
              isSubmitting: false,
              requiresPassword: true,
              errorMessage:
                error instanceof Error
                  ? error.message
                  : translate("sftp.ownership.failed"),
            }
          : current,
      );
    }
  };

  return (
    <>
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-4 max-[1040px]:grid-cols-1">
        {panes.map((pane, index) => {
          const connectActions = {
            onActivatePaneSource: (sourceKind: SftpSourceKind) =>
              onActivatePaneSource(pane.id, sourceKind),
          };

          const section = (
            <section
              key={pane.id}
              className="flex min-h-0 flex-col overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow)]"
            >
              <header className="flex items-center justify-between px-[1.1rem] pb-[0.7rem] pt-[0.9rem]">
                <div className="min-w-0 flex-1">
                  <h2>{getSftpPaneTitle(pane)}</h2>
                </div>
                {pane.sourceKind === "host" && pane.endpoint ? (
                  <IconButton
                    aria-label={translate("sftp.toolbar.disconnect")}
                    title={translate("sftp.toolbar.disconnect")}
                    size="sm"
                    className="h-[2.35rem] w-[2.35rem] rounded-[10px] p-0"
                    onClick={() => void onDisconnectPane(pane.id)}
                  >
                    <svg
                      aria-hidden="true"
                      viewBox="0 0 16 16"
                      className="h-[1rem] w-[1rem]"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                    >
                      <path d="M4 4 12 12" />
                      <path d="M12 4 4 12" />
                    </svg>
                  </IconButton>
                ) : null}
              </header>

              {pane.sourceKind === "host" &&
              (!pane.endpoint || pane.connectingHostId) ? (
                <HostPicker
                  pane={pane}
                  groups={groups}
                  hosts={connectableHosts}
                  vaults={vaults}
                  myUsernameByHostId={myUsernameByHostId}
                  interactiveAuth={
                    interactiveAuths.find((auth) => auth.paneId === pane.id) ?? null
                  }
                  onActivatePaneSource={connectActions.onActivatePaneSource}
                  onHostSearchChange={(query) =>
                    onHostSearchChange(pane.id, query)
                  }
                  onNavigateHostGroup={(path, vaultId) =>
                    // 볼트는 팀이 있을 때만 준다 — 팀이 없으면 지금처럼 경로만.
                    vaultId === undefined
                      ? onNavigateHostGroup(pane.id, path)
                      : onNavigateHostGroup(pane.id, path, vaultId)
                  }
                  onSelectHost={(hostId) => onSelectHost(pane.id, hostId)}
                  onConnectHost={(hostId) => onConnectHost(pane.id, hostId)}
                  onOpenHostSettings={onOpenHostSettings}
                  onRespondInteractiveAuth={onRespondInteractiveAuth}
                  onReopenInteractiveAuthUrl={onReopenInteractiveAuthUrl}
                  onClearInteractiveAuth={onClearInteractiveAuth}
                />
              ) : (
                <PaneBrowser
                  desktopPlatform={desktopPlatform}
                  pane={pane}
                  columnWidths={columnWidths}
                  resizingColumnKey={columnResize?.key ?? null}
                  onStartColumnResize={handleStartColumnResize}
                  onActivatePaneSource={connectActions.onActivatePaneSource}
                  onFilterChange={(query) => onPaneFilterChange(pane.id, query)}
                  onNavigateBack={() => onNavigateBack(pane.id)}
                  onNavigateForward={() => onNavigateForward(pane.id)}
                  onNavigateParent={() => onNavigateParent(pane.id)}
                  onNavigateBreadcrumb={(nextPath) =>
                    onNavigateBreadcrumb(pane.id, nextPath)
                  }
                  onListLocalRoots={onListLocalRoots}
                  onGetPathForDroppedFile={onGetPathForDroppedFile}
                  onRefresh={() => onRefreshPane(pane.id)}
                  onSelectEntry={(input) => onSelectEntry(pane.id, input)}
                  onOpenEntry={(entryPath) => onOpenEntry(pane.id, entryPath)}
                  editorMaxFileSizeBytes={
                    (settings.editorMaxFileSizeMB ?? 5) * 1024 * 1024
                  }
                  onOpenCreateDirectoryDialog={() => {
                    setActionDialog({
                      paneId: pane.id,
                      mode: "mkdir",
                      title: translate("sftp.prompt.newFolderTitle"),
                      placeholder: translate("sftp.prompt.newFolderPlaceholder"),
                      submitLabel: translate("sftp.prompt.newFolderSubmit"),
                      value: "",
                      isSubmitting: false,
                    });
                  }}
                  onOpenRenameDialog={() => {
                    const selected = pane.entries.find((entry) =>
                      pane.selectedPaths.includes(entry.path),
                    );
                    if (!selected) {
                      return;
                    }
                    setActionDialog({
                      paneId: pane.id,
                      mode: "rename",
                      title: translate("sftp.prompt.renameTitle"),
                      placeholder: translate("sftp.prompt.renamePlaceholder"),
                      submitLabel: translate("sftp.prompt.renameSubmit"),
                      value: selected.name,
                      isSubmitting: false,
                    });
                  }}
                  onOpenPermissionsDialog={() => {
                    const selected = pane.entries.find((entry) =>
                      pane.selectedPaths.includes(entry.path),
                    );
                    if (!selected) {
                      return;
                    }
                    setPermissionDialog({
                      paneId: pane.id,
                      path: selected.path,
                      name: selected.name,
                      selectedCount: pane.selectedPaths.length,
                      matrix: permissionMatrixFromString(selected.permissions),
                      isSubmitting: false,
                    });
                  }}
                  onOpenOwnerDialog={() => {
                    const selected = pane.entries.find((entry) =>
                      pane.selectedPaths.includes(entry.path),
                    );
                    if (!selected || !pane.endpoint) {
                      return;
                    }
                    setOwnerDialog({
                      paneId: pane.id,
                      path: selected.path,
                      name: selected.name,
                      selectedCount: pane.selectedPaths.length,
                      owner:
                        selected.owner ??
                        (typeof selected.uid === "number"
                          ? String(selected.uid)
                          : ""),
                      group:
                        selected.group ??
                        (typeof selected.gid === "number"
                          ? String(selected.gid)
                          : ""),
                      recursive: false,
                      sudoPassword: "",
                      requiresPassword:
                        pane.endpoint.sudoStatus === "passwordRequired",
                      allowManualEntry: false,
                      userQuery: "",
                      groupQuery: "",
                      users: [],
                      groups: [],
                      isLoadingUsers: true,
                      isLoadingGroups: true,
                      isSubmitting: false,
                      errorMessage: null,
                    });
                  }}
                  onDeleteSelection={async () => {
                    const nextDialog = buildDeleteDialogState(pane);
                    if (!nextDialog) {
                      return;
                    }
                    setDeleteDialog(nextDialog);
                    return;
                    if (pane.selectedPaths.length === 0) {
                      return;
                    }
                    const selectedEntries = pane.entries.filter((entry) =>
                      pane.selectedPaths.includes(entry.path),
                    );
                    const message =
                      selectedEntries.length === 1 && selectedEntries[0]
                        ? translate("sftp.delete.confirmSingle", {
                            name: selectedEntries[0].name,
                          })
                        : translate("sftp.delete.confirmMultiple", {
                            count: pane.selectedPaths.length,
                          });
                    if (!window.confirm(message)) {
                      return;
                    }
                    return;
                  }}
                  onDownloadSelection={() => onDownloadSelection(pane.id)}
                  onPrepareTransfer={(sourcePaneId, targetPath, draggedPath) =>
                    onPrepareTransfer(
                      sourcePaneId,
                      pane.id,
                      targetPath,
                      draggedPath,
                    )
                  }
                  onPrepareExternalTransfer={(targetPath, droppedPaths) =>
                    onPrepareExternalTransfer(pane.id, targetPath, droppedPaths)
                  }
                />
              )}
            </section>
          );

          if (index === 0) {
            return (
              <Fragment key={pane.id}>
                {section}
                <div
                  className="flex min-h-0 w-14 flex-col items-center justify-center gap-[0.7rem] max-[1040px]:hidden"
                  aria-label="Pane transfer controls"
                >
                  <Button
                    variant="secondary"
                    size="sm"
                    className="h-12 w-12 rounded-[10px] p-0 text-[1.15rem] font-bold whitespace-nowrap"
                    aria-label="Transfer selection from left pane to right pane"
                    onClick={() =>
                      void onTransferSelectionToPane("left", "right")
                    }
                    disabled={isSftpTransferArrowDisabled(leftPane, rightPane)}
                    title={
                      canTransferBetweenPanes
                        ? translate("sftp.transfer.toRight")
                        : translate("sftp.transfer.bothPanesRequired")
                    }
                  >
                    →
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="h-12 w-12 rounded-[10px] p-0 text-[1.15rem] font-bold whitespace-nowrap"
                    aria-label="Transfer selection from right pane to left pane"
                    onClick={() =>
                      void onTransferSelectionToPane("right", "left")
                    }
                    disabled={isSftpTransferArrowDisabled(rightPane, leftPane)}
                    title={
                      canTransferBetweenPanes
                        ? translate("sftp.transfer.toLeft")
                        : translate("sftp.transfer.bothPanesRequired")
                    }
                  >
                    ←
                  </Button>
                </div>
              </Fragment>
            );
          }

          return <Fragment key={pane.id}>{section}</Fragment>;
        })}
      </div>

      <ActionDialog
        dialog={actionDialog}
        onChange={(value) => {
          setActionDialog((current) =>
            current ? { ...current, value } : current,
          );
        }}
        onClose={() => {
          setActionDialog((current) =>
            current?.isSubmitting ? current : null,
          );
        }}
        onSubmit={async () => {
          if (!actionDialog?.value.trim() || actionDialog.isSubmitting) {
            return;
          }
          setActionDialog((current) =>
            current ? { ...current, isSubmitting: true } : current,
          );
          try {
            if (actionDialog.mode === "mkdir") {
              await onCreateDirectory(
                actionDialog.paneId,
                actionDialog.value.trim(),
              );
            } else {
              await onRenameSelection(
                actionDialog.paneId,
                actionDialog.value.trim(),
              );
            }
            setActionDialog(null);
          } catch (error) {
            setActionDialog((current) =>
              current ? { ...current, isSubmitting: false } : current,
            );
            throw error;
          }
        }}
      />

      <PermissionDialog
        dialog={permissionDialog}
        onToggle={(section, key) => {
          setPermissionDialog((current) =>
            current
              ? {
                  ...current,
                  matrix: {
                    ...current.matrix,
                    [section]: {
                      ...current.matrix[section],
                      [key]: !current.matrix[section][key],
                    },
                  },
                }
              : current,
          );
        }}
        onClose={() => {
          setPermissionDialog((current) =>
            current?.isSubmitting ? current : null,
          );
        }}
        onSubmit={async () => {
          if (!permissionDialog || permissionDialog.isSubmitting) {
            return;
          }
          setPermissionDialog((current) =>
            current ? { ...current, isSubmitting: true } : current,
          );
          try {
            await onChangeSelectionPermissions(
              permissionDialog.paneId,
              permissionMatrixToMode(permissionDialog.matrix),
            );
            setPermissionDialog(null);
          } catch (error) {
            setPermissionDialog((current) =>
              current ? { ...current, isSubmitting: false } : current,
            );
            throw error;
          }
        }}
      />

      <OwnerDialog
        dialog={ownerDialog}
        onChange={(patch) =>
          setOwnerDialog((current) =>
            current ? { ...current, ...patch } : current,
          )
        }
        onClose={() => {
          setOwnerDialog((current) =>
            current?.isSubmitting ? current : null,
          );
        }}
        onSubmit={handleConfirmOwnerChange}
      />

      <DeleteDialog
        dialog={deleteDialog}
        onClose={() => {
          if (deleteDialog?.isSubmitting) {
            return;
          }
          setDeleteDialog(null);
        }}
        onSubmit={handleConfirmDelete}
      />
    </>
  );
});

export function SftpWorkspace({
  transfers,
  onResolveConflict,
  onDismissConflict,
  onCancelTransfer,
  onPauseTransfer,
  onResumeTransfer,
  onRetryTransfer,
  onDismissTransfer,
  ...props
}: SftpWorkspaceProps) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <SftpWorkspacePanes {...props} />

      <TransferBar
        transfers={transfers}
        localHomePath={props.sftp.localHomePath}
        onCancelTransfer={onCancelTransfer}
        onPauseTransfer={onPauseTransfer}
        onResumeTransfer={onResumeTransfer}
        onRetryTransfer={onRetryTransfer}
        onDismissTransfer={onDismissTransfer}
      />

      <ConflictDialog
        pendingConflictDialog={props.sftp.pendingConflictDialog}
        onResolveConflict={onResolveConflict}
        onDismissConflict={onDismissConflict}
      />
    </div>
  );
}
