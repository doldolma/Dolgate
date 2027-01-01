import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  BackHandler,
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  type TextInputInstance,
  View,
} from "react-native";
import {
  buildVisibleGroups,
  collectGroupPaths,
  compareText,
  getGroupLabel,
  getHostSearchText,
  getHostSubtitle,
  type HostRecord,
  isDirectHostChild,
  normalizeGroupPath,
  formatQuickSshHostLabel,
  type GroupCardView,
  type GroupRemoveMode,
  parseQuickSshInput,
  type ParsedQuickSshCommand,
} from "@dolssh/shared-core";
import {
  useFocusEffect,
  useNavigation,
  useScrollToTop,
} from "@react-navigation/native";
import type { NavigationProp } from "@react-navigation/native";
import Ionicons from "react-native-vector-icons/Ionicons";
import type { SettingsSectionKey } from "../navigation/RootNavigator";
import { GroupActionSheet } from "../components/GroupActionSheet";
import { GroupNamePromptModal } from "../components/GroupNamePromptModal";
import { HostActionSheet } from "../components/HostActionSheet";
import { closeOpenSwipeableRow, SwipeableRow } from "../components/SwipeableRow";
import { IosEdgeSwipeBack } from "../components/IosEdgeSwipeBack";
import { formatRelativeTime } from "../lib/mobile";
import type {
  MainTabParamList,
  RootStackParamList,
} from "../navigation/RootNavigator";
import { useScreenPadding, useTopRowLayout } from "../lib/screen-layout";
import { useMobileAppStore } from "../store/useMobileAppStore";
import {
  listHosts,
  listVaults,
  teamNamesByHostId,
  type VaultView,
} from "../store/vault-lookup";
import { useVaults } from "../store/vaults";
import { useMobilePalette, type MobilePalette } from "../theme";
import { hostSubtitleLabels } from '../i18n/shared-messages';
import { useTranslation } from "react-i18next";

// 즐겨찾기는 데스크톱과 같이 최상단에 고정된 하나의 그룹으로 다룬다 — 누르면 일반 그룹처럼
// 호스트 목록으로 들어간다. 실제 그룹 경로와 겹칠 수 없는 값이어야 해서 NUL 을 앞에 붙인다
// (사용자가 만드는 그룹 이름에는 들어갈 수 없는 문자다).
const FAVORITES_GROUP_PATH = "\u0000favorites";

// 팀이 있으면 맨 윗단은 볼트 목록이다(데스크톱 사이드바의 볼트 줄 — 8-3 후보 C1). 볼트 카드를 누르면 그 볼트의
// 그룹·호스트로 들어간다. 볼트 안의 자리도 그룹 경로처럼 문자열 하나로 두어 뒤로 가기 기록과 아래 정리 로직이
// 그대로 쓴다. 개인 볼트의 그룹은 지금 경로 그대로라 팀이 없을 때의 길은 바뀌지 않는다 — 개인 볼트의 뿌리와 팀
// 안의 자리에만 즐겨찾기처럼 NUL 로 시작하는 표식을 붙인다.
const PERSONAL_VAULT_PATH = "\u0000personal";
const TEAM_VAULT_PREFIX = "\u0000team:";

function teamVaultPath(teamId: string, groupPath: string | null): string {
  return `${TEAM_VAULT_PREFIX}${teamId}${groupPath === null ? "" : `\u0000${groupPath}`}`;
}

/** 자리 → 볼트(개인 null·팀 id)와 그 안의 그룹 경로. 맨 윗단(null)·즐겨찾기는 볼트 밖이라 없다. */
function readVaultPlace(
  path: string | null,
): { vaultId: string | null; groupPath: string | null } | undefined {
  if (path === null || path === FAVORITES_GROUP_PATH) {
    return undefined;
  }
  if (path === PERSONAL_VAULT_PATH) {
    return { vaultId: null, groupPath: null };
  }
  if (!path.startsWith(TEAM_VAULT_PREFIX)) {
    return { vaultId: null, groupPath: path };
  }
  const rest = path.slice(TEAM_VAULT_PREFIX.length);
  const split = rest.indexOf("\u0000");
  return split < 0
    ? { vaultId: rest, groupPath: null }
    : { vaultId: rest.slice(0, split), groupPath: rest.slice(split + 1) };
}

type HomeListItem =
  | {
      kind: "favorites";
      hostCount: number;
    }
  | {
      /** 맨 윗단의 볼트 카드 — 팀이 있을 때만. 누르면 그 볼트의 뿌리로 들어간다. */
      kind: "vault";
      vault: VaultView;
    }
  | {
      kind: "group";
      group: GroupCardView;
    }
  | {
      kind: "host";
      host: HostRecord;
      /** 볼트를 가리지 않는 목록(검색·즐겨찾기)이라 어디에 있는지 단다 — 그룹 줄과, 팀 호스트면 팀 이름. */
      showLocation: boolean;
    }
  | {
      /** 그룹 목록을 닫는 "새 그룹" 줄. 지금 보고 있는 경로의 하위로 만든다. */
      kind: "new-group";
    }
  | {
      /**
       * 검색 중에만 나오는 동작 항목. 데스크톱 명령 팔레트에서 **카드가 못 하는 것**만
       * 가져왔다 — 주소를 치면 즉석 접속, 섹션 이름을 치면 설정 직행.
       */
      kind: "action";
      action: HomeAction;
    };

type HomeAction =
  | { type: "quick-connect"; target: ParsedQuickSshCommand }
  | { type: "settings"; section: SettingsSectionKey };

const SETTINGS_SECTION_ALIASES: Record<SettingsSectionKey, string[]> = {
  account: ["account", "계정", "로그인"],
  server: ["server", "서버", "동기화", "sync"],
  security: ["security", "보안", "볼트", "vault"],
  app: ["app", "앱", "설정", "settings", "테마", "theme"],
};

function matchSettingsSections(query: string): SettingsSectionKey[] {
  const needle = query.trim().toLowerCase();
  // **앞부분 일치**다. 부분 일치로 두면 "nas" 를 치는 첫 글자 "n" 에서 account·server·app
  // 이 한꺼번에 걸려(각각 account·sync·settings 안의 n) 설정 줄 셋이 목록 맨 위로 튀었다가
  // 두 번째 글자에서 사라진다. 데스크톱은 점수로 밀어내지만 여기는 순서가 고정이라 못 밀어낸다.
  // 알파벳 한 글자도 같은 이유로 무시한다("s" → server·security·app). 한글 한 글자는
  // 담는 정보가 달라서(예: "앱") 남긴다.
  if (!needle || /^[a-z0-9]$/.test(needle)) {
    return [];
  }
  return (
    Object.keys(SETTINGS_SECTION_ALIASES) as SettingsSectionKey[]
  ).filter((section) =>
    SETTINGS_SECTION_ALIASES[section].some((alias) =>
      alias.toLowerCase().startsWith(needle),
    ),
  );
}

function actionKey(action: HomeAction): string {
  if (action.type === "settings") {
    return `action:settings:${action.section}`;
  }
  return "action:quick-connect";
}

/** 호스트 목록을 이름 오름차순으로 — 아래 searchableHosts 주석 참고. */
function sortHostsByLabel(hosts: HostRecord[]): HostRecord[] {
  return [...hosts].sort((left, right) => compareText(left.label, right.label));
}

function homeListItemKey(item: HomeListItem): string {
  switch (item.kind) {
    case "favorites":
      return "favorites";
    case "vault":
      return `vault:${item.vault.id ?? ""}`;
    case "group":
      return `group:${item.group.path}`;
    case "new-group":
      return "new-group";
    case "action":
      return actionKey(item.action);
    default:
      return `host:${item.host.id}`;
  }
}

/**
 * 스와이프 액션의 삭제 배경.
 *
 * 팔레트의 `danger` 는 이 앱에서 **글자색**으로만 쓴다(연한 살구색이라 면으로 칠하면 물 빠져
 * 보인다). 채운 판이 필요한 자리는 여기뿐이라 상수로 둔다 — iOS 다크 모드의 시스템 빨강이다.
 */
const DESTRUCTIVE_ACTION_BG = "#FF453A";

/** 홈 목록의 줄 사이 — FlatList 의 ItemSeparatorComponent 주석 참고. */
function HomeListSeparator(): React.JSX.Element {
  return <View style={styles.listSeparator} />;
}

function getHomeHostBadgeLabel(host: HostRecord): string {
  switch (host.kind) {
    case "aws-ec2":
      return "AWS SSM";
    case "aws-ecs":
      return "ECS";
    case "warpgate-ssh":
      return "WARP";
    case "serial":
      return "SER";
    case "rdp":
      return "RDP";
    case "vnc":
      return "VNC";
    default:
      return "SSH";
  }
}

interface HomeHostCardProps {
  host: HostRecord;
  /** 스크린리더가 읽는 '누르면 무엇을 하는지'. */
  connectLabel: string;
  /** 검색 결과에서 단 그룹 줄. 없으면 null. */
  groupMeta: string | null;
  /** 주소·최근 사용 줄. */
  meta: string;
  /** 볼트가 섞인 목록에서 팀 호스트에 다는 '팀 · 주소' 줄. 달지 않으면 null(그때는 meta 를 쓴다). */
  teamMeta: string | null;
  /** 팀 호스트는 폰에서 고치지 않는다 — 밀어도 수정·삭제가 없다. */
  editable: boolean;
  editLabel: string;
  deleteLabel: string;
  palette: MobilePalette;
  onConnect: (host: HostRecord) => unknown;
  /** 길게 누르기 — 액션 시트. */
  onOpenActions: (host: HostRecord) => void;
  onEdit: (host: HostRecord) => void;
  onDelete: (host: HostRecord) => void;
}

/**
 * 홈 목록의 호스트 카드. 화면이 카드에 쓸 글자와 값을 만들어 넘기고, 같으면 다시 그리지 않는다(memo).
 *
 * 검색은 글자마다 목록을 다시 만든다. 카드를 화면 안에서 그리면 화면에 붙은 카드(밀기 제스처·애니메이션 포함)가 글자마다
 * 전부 다시 그려졌다 — 호스트가 5,000개면 글자마다 0.5~2초씩 멈췄다(안드로이드 개발 빌드). 그래서
 * 카드가 쓰는 것은 모두 props 로 받는다: 바뀌면(호스트·글자·팔레트·번역) 다시 그리고, 아니면 건너뛴다.
 */
const HomeHostCard = React.memo(function HomeHostCard({
  host,
  connectLabel,
  groupMeta,
  meta,
  teamMeta,
  editable,
  editLabel,
  deleteLabel,
  palette,
  onConnect,
  onOpenActions,
  onEdit,
  onDelete,
}: HomeHostCardProps): React.JSX.Element {
  const card = (
    <Pressable
      accessibilityRole="button"
      // 그룹 카드에는 라벨이 있는데 호스트 카드에는 없었다. 스크린리더가 카드 안의
      // 글자를 죄다 읽어 주는 대신 무엇을 누르는 것인지 먼저 알려 준다.
      accessibilityLabel={connectLabel}
      onPress={() => void onConnect(host)}
      onLongPress={() => onOpenActions(host)}
      style={[
        styles.hostCard,
        {
          backgroundColor: palette.surface,
          borderColor: palette.border,
        },
      ]}
    >
      <View style={styles.hostRow}>
        <Text
          numberOfLines={1}
          style={[styles.hostTitle, { color: palette.text }]}
        >
          {host.label}
        </Text>
        <View
          style={[
            styles.badge,
            {
              backgroundColor: palette.accentSoft,
            },
          ]}
        >
          <Text style={[styles.badgeText, { color: palette.accent }]}>
            {getHomeHostBadgeLabel(host)}
          </Text>
        </View>
      </View>
      {groupMeta ? (
        <Text
          numberOfLines={1}
          style={[styles.hostGroupMeta, { color: palette.mutedText }]}
        >
          {groupMeta}
        </Text>
      ) : null}
      {/* 볼트가 섞인 목록에서는 팀 호스트의 주소 줄 앞에 팀을 단다 — 데스크톱 명령 팔레트와 같은 표시이고
          카드 높이가 개인 호스트와 같다(8-3 후보 M1b). 팀 볼트 안에서는 어디인지 아니까 달지 않는다. */}
      {teamMeta ? (
        <View style={styles.teamMetaLine}>
          <Ionicons name="people-outline" size={11} color={palette.mutedText} />
          <Text
            numberOfLines={1}
            style={[
              styles.hostMeta,
              styles.teamMetaText,
              { color: palette.mutedText },
            ]}
          >
            {teamMeta}
          </Text>
        </View>
      ) : (
        <Text
          numberOfLines={1}
          style={[styles.hostMeta, { color: palette.mutedText }]}
        >
          {meta}
        </Text>
      )}
    </Pressable>
  );

  return (
    // 밀어서 수정·삭제. 길게 누르기(액션 시트)는 그대로 둔다 — 거기에는 연결·SFTP·
    // 즐겨찾기까지 들어 있어서 스와이프가 대신할 수 없다.
    //
    // 팀 호스트는 폰에서 고치지 않으므로 액션이 없다. 그래도 밀기 줄로 감싼다 — 감싸지 않으면
    // 카드를 밀다 손을 뗀 것이 누르기로 읽혀 접속이 시작된다(8-3c 에서 찾음).
    <SwipeableRow
      actions={
        editable
          ? [
              {
                key: "edit",
                label: editLabel,
                icon: "pencil-outline",
                background: palette.tabInactive,
                onPress: () => onEdit(host),
              },
              {
                key: "delete",
                label: deleteLabel,
                icon: "trash-outline",
                // 화면에 빨강은 이것 하나뿐이다. 수정까지 색을 주면 둘 다 "눌러 주세요" 로
                // 보여서, 지우려던 게 아닌데 빨강을 누를 확률이 올라간다.
                background: DESTRUCTIVE_ACTION_BG,
                onPress: () => onDelete(host),
              },
            ]
          : []
      }
    >
      {card}
    </SwipeableRow>
  );
});

export function HomeScreen(): React.JSX.Element {
  const { t: translate } = useTranslation();
  const palette = useMobilePalette();
  const screenPadding = useScreenPadding();
  const topRow = useTopRowLayout({
    rowHeight: 48,
    paddingRight: screenPadding.paddingRight,
    gapBelow: 12,
  });
  const navigation =
    useNavigation<NavigationProp<MainTabParamList & RootStackParamList>>();
  const listRef = useRef<FlatList<HomeListItem> | null>(null);
  const searchInputRef = useRef<TextInputInstance | null>(null);
  const scrollToTopRef = useRef<{ scrollToTop: () => void }>({
    scrollToTop: () => undefined,
  });
  const [query, setQuery] = useState("");
  const [currentGroupPath, setCurrentGroupPath] = useState<string | null>(null);
  const [groupHistory, setGroupHistory] = useState<Array<string | null>>([]);
  const auth = useMobileAppStore((state) => state.auth);
  const teamSyncStatuses = useMobileAppStore((state) => state.teamSyncStatuses);
  const vaults = useVaults(() => listVaults(teamSyncStatuses), [teamSyncStatuses]);
  // 볼트를 가리지 않는 목록(검색·즐겨찾기)은 모든 볼트의 호스트를 본다. 볼트 안의 목록은 그 볼트 것만.
  const hosts = useVaults(listHosts);
  const teamNameByHostId = useVaults(teamNamesByHostId);
  const sessions = useMobileAppStore((state) => state.sessions);
  const syncStatus = useMobileAppStore((state) => state.syncStatus);
  const connectToHost = useMobileAppStore((state) => state.connectToHost);
  const openSftpForHost = useMobileAppStore(
    (state) => state.openSftpForHost,
  );
  const deleteHost = useMobileAppStore((state) => state.deleteHost);
  const createGroup = useMobileAppStore((state) => state.createGroup);
  const renameGroup = useMobileAppStore((state) => state.renameGroup);
  const removeGroup = useMobileAppStore((state) => state.removeGroup);
  const quickConnectSsh = useMobileAppStore((state) => state.quickConnectSsh);
  const toggleHostFavorite = useMobileAppStore(
    (state) => state.toggleHostFavorite,
  );
  const [actionSheetGroup, setActionSheetGroup] = useState<GroupCardView | null>(
    null,
  );
  /** 이름 입력 모달. 새로 만들기와 이름 변경이 같은 모달을 쓴다. */
  const [groupPrompt, setGroupPrompt] = useState<
    { mode: "create" } | { mode: "rename"; group: GroupCardView } | null
  >(null);
  const [groupBusy, setGroupBusy] = useState(false);
  /** 시트가 닫히기를 기다리는 입력 모달(iOS). 위 onRename 주석 참고. */
  const [pendingGroupPrompt, setPendingGroupPrompt] = useState<
    { mode: "rename"; group: GroupCardView } | null
  >(null);
  const [actionSheetHost, setActionSheetHost] = useState<HostRecord | null>(
    null,
  );
  const isSearching = query.trim().length > 0;
  useScrollToTop(scrollToTopRef);

  const recentActivityByHostId = useMemo(() => {
    // 호스트별 "가장 최근" 활동. sessions 는 탭 순서(추가된 순서)라 최근순이
    // 아니므로, 첫 항목을 취하지 않고 더 큰 타임스탬프를 고른다.
    const map = new Map<string, string>();
    for (const session of sessions) {
      const known = map.get(session.hostId);
      if (!known || session.lastEventAt > known) {
        map.set(session.hostId, session.lastEventAt);
      }
    }
    return map;
  }, [sessions]);

  // 팀이 있을 때만 맨 윗단에 볼트 목록을 둔다. 없으면 맨 윗단이 곧 개인 볼트의 뿌리다 — 지금 홈 그대로.
  const showVaultList = vaults.length > 1;
  const isFavoritesView = currentGroupPath === FAVORITES_GROUP_PATH;
  const isVaultList = showVaultList && currentGroupPath === null;
  const vaultPlace = readVaultPlace(currentGroupPath);
  // 지금 그 안을 보고 있는 볼트와 그 안의 경로. 볼트 목록과 즐겨찾기는 볼트 밖이다. 사라진 팀의 자리면 없다 —
  // 아래 정리 로직이 곧 되돌려 보낸다.
  const currentVault =
    isFavoritesView || isVaultList
      ? null
      : (vaults.find((vault) => vault.id === (vaultPlace?.vaultId ?? null)) ??
        null);
  const vaultGroupPath = vaultPlace?.groupPath ?? null;
  // 팀 것은 폰에서 고치지 않는다(작업 8 정할 것 1) — 개인 볼트 안에서만 만들기·고치기 길을 둔다.
  const inPersonalVault = currentVault !== null && currentVault.id === null;
  const inTeamVault = currentVault !== null && currentVault.id !== null;

  /** 그 볼트 안의 자리. 개인 볼트의 뿌리는 볼트 목록이 있을 때만 맨 윗단과 갈린다. */
  const pathInVault = useCallback(
    (vaultId: string | null, groupPath: string | null): string | null => {
      if (vaultId !== null) {
        return teamVaultPath(vaultId, groupPath);
      }
      return groupPath ?? (showVaultList ? PERSONAL_VAULT_PATH : null);
    },
    [showVaultList],
  );

  const groupNameByPath = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of currentVault?.groups ?? []) {
      const normalizedPath = normalizeGroupPath(group.path);
      if (!normalizedPath) {
        continue;
      }
      map.set(normalizedPath, group.name?.trim() || getGroupLabel(normalizedPath));
    }
    return map;
  }, [currentVault]);

  // 이 값은 정렬(sortHostsByLabel)에 의존하지 않으므로 앞에서 구한다 — 아래 경로 정리 로직이
  // 즐겨찾기 목적지를 모르면 화면을 되돌려 보낸다.
  const hasFavorites = useMemo(
    () => hosts.some((host) => host.favorite === true),
    [hosts],
  );

  // 갈 수 있는 자리 — 볼트마다의 그룹 경로, 볼트의 뿌리, 즐겨찾기. 아래 정리 로직이 모르는 자리를 되돌려 보낸다
  // (지운 그룹, 빠진 팀).
  const availableGroupPathSet = useMemo(() => {
    const paths = new Set<string>();
    for (const vault of vaults) {
      const groupPaths = collectGroupPaths(vault.groups, vault.hosts);
      const teamId = vault.id;
      if (teamId === null) {
        groupPaths.forEach((path) => paths.add(path));
        if (showVaultList) {
          paths.add(PERSONAL_VAULT_PATH);
        }
        continue;
      }
      paths.add(teamVaultPath(teamId, null));
      groupPaths.forEach((path) => paths.add(teamVaultPath(teamId, path)));
    }
    if (hasFavorites) {
      paths.add(FAVORITES_GROUP_PATH);
    }
    return paths;
  }, [hasFavorites, showVaultList, vaults]);

  useEffect(() => {
    const sanitizedHistory = groupHistory.filter(
      (path) => path === null || availableGroupPathSet.has(path),
    );
    if (
      sanitizedHistory.length !== groupHistory.length ||
      sanitizedHistory.some((path, index) => path !== groupHistory[index])
    ) {
      setGroupHistory(sanitizedHistory);
    }

    if (currentGroupPath && !availableGroupPathSet.has(currentGroupPath)) {
      const nextGroupPath = sanitizedHistory.at(-1) ?? null;
      setCurrentGroupPath(nextGroupPath);
      setGroupHistory(sanitizedHistory.slice(0, -1));
    }
  }, [availableGroupPathSet, currentGroupPath, groupHistory]);

  const scrollHomeListToTop = useCallback(() => {
    requestAnimationFrame(() => {
      listRef.current?.scrollToOffset({ offset: 0, animated: true });
    });
  }, []);

  const resetHomeView = useCallback(() => {
    searchInputRef.current?.blur();
    setQuery("");
    setCurrentGroupPath(null);
    setGroupHistory([]);
    scrollHomeListToTop();
  }, [scrollHomeListToTop]);

  scrollToTopRef.current.scrollToTop = resetHomeView;

  const openGroup = useCallback(
    (groupPath: string) => {
      setGroupHistory((previous) => [...previous, currentGroupPath]);
      setCurrentGroupPath(groupPath);
      scrollHomeListToTop();
    },
    [currentGroupPath, scrollHomeListToTop],
  );

  const goBackInHome = useCallback(() => {
    if (query.trim().length > 0) {
      searchInputRef.current?.blur();
      setQuery("");
      return true;
    }

    const previousGroupPath = groupHistory.at(-1);
    if (previousGroupPath === undefined) {
      return false;
    }

    setGroupHistory((previous) => previous.slice(0, -1));
    setCurrentGroupPath(previousGroupPath);
    scrollHomeListToTop();
    return true;
  }, [groupHistory, query, scrollHomeListToTop]);

  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener(
        "hardwareBackPress",
        () => goBackInHome(),
      );
      return () => {
        subscription.remove();
        // 밀어 둔 줄은 화면을 떠날 때 닫는다. 목록은 살아 있으므로 그냥 두면 다른 화면에
        // 갔다 왔을 때 그 줄만 열린 채로 남는다.
        closeOpenSwipeableRow();
      };
    }, [goBackInHome]),
  );

  // **이름 오름차순 하나로 고정한다.** 예전에는 "활동이 있는 호스트 먼저(lastEventAt 내림차순)"
  // 를 앞에 뒀는데, lastEventAt 은 원격 출력마다 갱신된다. 그래서 세션이 출력을 뿜는 동안 그
  // 호스트가 목록에서 계속 위로 튀었고, 탭을 닫으면 활동 그룹에서 빠지며 또 순서가 바뀌었다 —
  // 같은 호스트를 두 번 찾게 만드는 움직임이라 정렬 기준으로 쓸 수 없다. 세션 탭이 같은 이유로
  // 정렬하지 않는다는 것은 이미 적혀 있다(useMobileAppStore 의 sortSessionsByRecency 주석:
  // "타이핑하는 중에 탭이 손가락 밑에서 맨 왼쪽으로 튄다") — 이 목록도 같은 함정이었다.
  // 최근 사용 시각은 부제(getCompactHostMeta)에 그대로 남으니 정보가 사라지는 것은 아니다.
  //
  // 검색은 글자마다 다시 거르는데, 그때마다 다시 정렬하면 호스트가 5,000개일 때 글자마다 몇 초씩 멈췄다.
  // 검색하는 동안은 한 번 정렬해 둔 목록을 그 순서대로 걸러 쓴다.
  const searchableHosts = useMemo(
    () => (isSearching ? sortHostsByLabel(hosts) : []),
    [hosts, isSearching],
  );

  // 그룹 트리는 볼트마다 따로 돈다 — 같은 경로(`Prod`)가 개인과 팀에 다 있어도 섞이지 않는다.
  const visibleGroups = useMemo(() => {
    if (isSearching || !currentVault) {
      return [];
    }
    return buildVisibleGroups(
      currentVault.groups,
      currentVault.hosts,
      vaultGroupPath,
    );
  }, [currentVault, isSearching, vaultGroupPath]);

  // 즐겨찾기는 호스트 레코드의 favorite 필드에서 파생된다 — 데스크톱과 같은 출처이고
  // 동기화로 넘어온다. 팀 호스트의 별표는 내 개인 칸의 것이다(찾기 입구가 얹어 준다).
  const favoriteHosts = useMemo(
    () => sortHostsByLabel(hosts.filter((host) => host.favorite === true)),
    [hosts],
  );

  const filteredHosts = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (isFavoritesView) {
      return favoriteHosts;
    }
    if (isSearching) {
      return searchableHosts.filter((host) =>
        getHostSearchText(host)
          .join(" ")
          .toLowerCase()
          .includes(normalizedQuery),
      );
    }
    return sortHostsByLabel(
      (currentVault?.hosts ?? []).filter((host) =>
        isDirectHostChild(host.groupName ?? null, vaultGroupPath),
      ),
    );
  }, [
    currentVault,
    favoriteHosts,
    isFavoritesView,
    isSearching,
    query,
    searchableHosts,
    vaultGroupPath,
  ]);

  const listData = useMemo<HomeListItem[]>(() => {
    if (isSearching) {
      const items: HomeListItem[] = [];

      // 주소로 읽히면 맨 위. 이름만 쳐도 뜨면 검색할 때마다 이 줄을 지나쳐야 한다.
      const quickTarget = parseQuickSshInput(query);
      if (quickTarget) {
        items.push({
          kind: "action",
          action: { type: "quick-connect", target: quickTarget },
        });
      }

      for (const section of matchSettingsSections(query)) {
        items.push({ kind: "action", action: { type: "settings", section } });
      }

      // 호스트는 **카드 그대로** 둔다. 카드를 동작 줄로 바꿔 봤더니 탭 하나(접속)를 얻고
      // 길게 누르기(수정·SFTP·즐겨찾기·삭제)를 통째로 잃었다 — 검색해서 호스트를 고치는
      // 길이 사라졌다. 카드는 이미 탭이 접속이라 "바로 접속" 도 원래 되고 있었다.
      // 그래서 동작 줄은 **카드가 못 하는 것**(즉석 SSH·설정 섹션)만 맡는다.
      for (const host of filteredHosts) {
        items.push({ kind: "host", host, showLocation: true });
      }

      return items;
    }

    // 즐겨찾기 카드는 맨 윗단에서만 고정한다 — 그룹 안(즐겨찾기 화면 포함)에 또 띄우면 자기 자신으로
    // 들어가는 카드가 남는다. 볼트를 가리지 않으므로 볼트 목록 위에 둔다.
    const favoritesCard =
      currentGroupPath === null && favoriteHosts.length > 0
        ? [{ kind: "favorites" as const, hostCount: favoriteHosts.length }]
        : [];

    if (isVaultList) {
      return [
        ...favoritesCard,
        ...vaults.map((vault) => ({ kind: "vault" as const, vault })),
      ];
    }

    return [
      ...favoritesCard,
      ...visibleGroups.map((group) => ({
        kind: "group" as const,
        group,
      })),
      // 그룹 목록의 마지막 줄로 둔다 — 그룹을 만드는 일은 그룹을 보고 있을 때 생각난다.
      //
      // 카드가 아니라 조용한 한 줄이다. 처음에는 그룹 카드와 같은 크기의 점선 상자로
      // 만들었는데, 진짜 그룹처럼 보이면서 그룹·호스트 이음새에 끼어 어색했다.
      //
      // 개인 볼트 안에만 둔다(팀 것은 폰에서 고치지 않는다). 거기서도 넣지 않는 경우가 있다:
      //  - 즐겨찾기 화면 — 경로가 없는 가상 목록이라 "어디에 만들지" 가 안 정해진다(볼트 밖이다)
      //  - 뿌리에 아무것도 없을 때 — 이 줄이 있으면 목록이 비지 않아 **빈 화면 안내가 영영
      //    안 뜬다.** 처음 쓰는 사람에게 필요한 것은 호스트를 추가하라는 안내다.
      //    (그룹 안에서는 비어 있어도 남긴다 — 방금 만든 그룹에 하위 그룹을 만들 수 있어야 한다.)
      ...(!inPersonalVault ||
      (vaultGroupPath === null &&
        visibleGroups.length === 0 &&
        filteredHosts.length === 0)
        ? []
        : [{ kind: "new-group" as const }]),
      ...filteredHosts.map((host) => ({
        kind: "host" as const,
        host,
        showLocation: isFavoritesView,
      })),
    ];
  }, [
    currentGroupPath,
    favoriteHosts,
    filteredHosts,
    inPersonalVault,
    isFavoritesView,
    isSearching,
    isVaultList,
    query,
    vaultGroupPath,
    vaults,
    visibleGroups,
  ]);

  // 영어는 1개일 때 문구가 달라진다("1 host"). i18next 복수형 규칙은 Intl.PluralRules
  // 가 없는 런타임이 있어 쓰지 않으므로, 데스크톱처럼 경우별 키를 골라 쓴다.
  const countLabel = useCallback(
    (
      key: "home.groupHostCount" | "home.folderCount" | "home.vaultCount",
      count: number,
    ): string => translate(count === 1 ? `${key}One` : key, { count }),
    [translate],
  );

  const vaultTitle = useCallback(
    (vault: VaultView): string =>
      vault.name ?? translate("home.personalVault"),
    [translate],
  );

  // 볼트의 뿌리는 볼트 목록에서 들어왔을 때만 따로 있다(팀이 없으면 맨 윗단이 곧 개인 볼트의 뿌리다).
  const atVaultRoot =
    currentVault !== null && currentGroupPath !== null && vaultGroupPath === null;
  const currentGroupTitle = isFavoritesView
    ? translate("home.favorites")
    : vaultGroupPath
      ? groupNameByPath.get(vaultGroupPath) ?? getGroupLabel(vaultGroupPath)
      : atVaultRoot
        ? vaultTitle(currentVault)
        : "All Hosts";
  const currentGroupSubtitle = isFavoritesView
    ? countLabel("home.groupHostCount", filteredHosts.length)
    : vaultGroupPath
      ? vaultGroupPath
      : isVaultList
        ? countLabel("home.vaultCount", vaults.length)
        : atVaultRoot
          ? countLabel("home.groupHostCount", currentVault.hosts.length)
          : countLabel("home.folderCount", visibleGroups.length);

  const emptyState = useMemo(() => {
    if (isSearching) {
      return {
        title: translate("home.emptySearchTitle"),
        body: translate("home.emptySearchBody"),
      };
    }
    if (vaultGroupPath || isFavoritesView) {
      return {
        title: translate("home.emptyGroupTitle"),
        body: translate("home.emptyGroupBody"),
      };
    }
    return {
      title: translate("home.emptyTitle"),
      body: translate("home.emptyBody"),
    };
  }, [isFavoritesView, isSearching, translate, vaultGroupPath]);

  const handleConnect = useCallback(
    async (host: HostRecord) => {
      setActionSheetHost(null);
      const sessionId = await connectToHost(host.id);
      if (sessionId) {
        navigation.navigate("Sessions");
      }
    },
    [connectToHost, navigation],
  );

  // SFTP 만 열고 터미널 탭은 만들지 않는다 — SFTP 세션은 자기 연결을 따로 열기 때문에
  // 터미널을 먼저 띄울 이유가 없었다(예전에는 그래서 탭이 둘 생겼다).
  const handleConnectSftp = useCallback(
    async (host: HostRecord) => {
      setActionSheetHost(null);
      const sftpSessionId = await openSftpForHost(host.id);
      if (!sftpSessionId) {
        return;
      }
      navigation.navigate("Sessions");
    },
    [navigation, openSftpForHost],
  );

  const handleEditHost = useCallback(
    (host: HostRecord) => {
      setActionSheetHost(null);
      navigation.navigate("HostForm", { hostId: host.id });
    },
    [navigation],
  );

  const handleToggleFavorite = useCallback(
    (host: HostRecord) => {
      setActionSheetHost(null);
      void toggleHostFavorite(host.id).catch((error) => {
        Alert.alert(
          translate("hostActions.favoriteFailedTitle"),
          error instanceof Error && error.message.trim()
            ? error.message
            : translate("hostActions.favoriteFailed"),
        );
      });
    },
    [toggleHostFavorite, translate],
  );

  /**
   * 그룹 편집 결과를 화면에 반영한다.
   *
   * 지운 그룹 안에 들어와 있으면 그 자리에 남을 수 없다. 이름이 바뀐 경우도 마찬가지다 —
   * 옛 경로는 더 이상 없다. 뒤로 가기 기록에도 그 경로가 남아 있으므로 같이 정리한다.
   * 고치는 그룹은 늘 개인 볼트의 것이라 개인 볼트의 뿌리로 나온다.
   */
  const leaveGroupPath = useCallback(
    (removedPath: string) => {
      const isGone = (path: string | null) =>
        path !== null &&
        (path === removedPath || path.startsWith(`${removedPath}/`));
      setCurrentGroupPath((current) =>
        isGone(current) ? pathInVault(null, null) : current,
      );
      setGroupHistory((history) => history.filter((path) => !isGone(path)));
    },
    [pathInVault],
  );

  const runGroupMutation = useCallback(
    async (run: () => Promise<void>) => {
      setGroupBusy(true);
      try {
        await run();
        setGroupPrompt(null);
        setActionSheetGroup(null);
      } catch (error) {
        Alert.alert(
          translate("groupActions.failedTitle"),
          error instanceof Error && error.message.trim()
            ? error.message
            : translate("groupActions.failed"),
        );
      } finally {
        setGroupBusy(false);
      }
    },
    [translate],
  );

  const handleDeleteGroup = useCallback(
    (group: GroupCardView) => {
      const childGroupCount = visibleGroups.filter((candidate) =>
        candidate.path.startsWith(`${group.path}/`),
      ).length;
      const isEmpty = childGroupCount === 0 && group.hostCount === 0;

      const remove = (mode: GroupRemoveMode) => {
        void runGroupMutation(async () => {
          await removeGroup(group.path, mode);
          leaveGroupPath(group.path);
        });
      };

      Alert.alert(
        translate("groupActions.deleteTitle", { name: group.name }),
        isEmpty
          ? translate("groupActions.deleteEmptyBody")
          : translate("groupActions.deleteBody", {
              groups: childGroupCount,
              hosts: group.hostCount,
            }),
        isEmpty
          ? [
              { text: translate("common.cancel"), style: "cancel" },
              {
                text: translate("groupActions.delete"),
                style: "destructive",
                onPress: () => remove("delete-subtree"),
              },
            ]
          : [
              { text: translate("common.cancel"), style: "cancel" },
              {
                text: translate("groupActions.keepChildren"),
                onPress: () => remove("reparent-descendants"),
              },
              {
                text: translate("groupActions.deleteChildren"),
                style: "destructive",
                onPress: () => remove("delete-subtree"),
              },
            ],
      );
    },
    [leaveGroupPath, removeGroup, runGroupMutation, translate, visibleGroups],
  );

  /** 검색 결과의 동작을 실행한다. 데스크톱 팔레트의 run 콜백에 해당한다. */
  const runHomeAction = useCallback(
    async (action: HomeAction) => {
      if (action.type === "settings") {
        navigation.navigate("Settings", { section: action.section });
        return;
      }
      try {
        const sessionId = await quickConnectSsh(action.target);
        if (sessionId) {
          navigation.navigate("Sessions");
        }
      } catch (error) {
        Alert.alert(
          translate("home.action.quickConnectFailedTitle"),
          error instanceof Error && error.message.trim()
            ? error.message
            : translate("home.action.quickConnectFailed"),
        );
      }
    },
    [navigation, quickConnectSsh, translate],
  );

  const handleDeleteHost = useCallback(
    (host: HostRecord) => {
      Alert.alert(
        translate("home.deleteTitle"),
        translate("home.deleteBody", { label: host.label }),
        [
          { text: translate("common.cancel"), style: "cancel" },
          {
            text: translate("home.delete"),
            style: "destructive",
            onPress: () => {
              setActionSheetHost(null);
              void deleteHost(host.id).catch((error) => {
                Alert.alert(
                  translate("home.deleteFailedTitle"),
                  error instanceof Error && error.message.trim()
                    ? error.message
                    : translate("home.deleteFailed"),
                );
              });
            },
          },
        ],
      );
    },
    [deleteHost],
  );

  const statusBanner = useMemo(() => {
    // 막힌 팀 안에서는 무엇을 하면 되는지를 그 자리에서 말한다. 카드에는 상태 칩 하나만 단다.
    if (currentVault?.blocked) {
      const reason =
        currentVault.blocked === "needs-rejoin" ? "needsRejoin" : "outdated";
      return {
        title: translate(`home.teamBlocked.${reason}Title`),
        body: translate(`home.teamBlocked.${reason}Body`),
        borderColor: palette.warning,
      };
    }

    if (auth.status === "offline-authenticated") {
      return {
        title: translate("home.offlineTitle"),
        body:
          syncStatus.errorMessage ??
          translate("home.offlineBody"),
        borderColor: palette.warning,
      };
    }

    if (syncStatus.status === "error" && syncStatus.errorMessage) {
      return {
        title: translate("home.staleTitle"),
        body: syncStatus.errorMessage,
        borderColor: palette.danger,
      };
    }

    return null;
  }, [
    auth.status,
    currentVault?.blocked,
    palette.danger,
    palette.warning,
    syncStatus,
    translate,
  ]);

  const getSearchGroupMeta = (host: HostRecord): string | null => {
    const groupPath = normalizeGroupPath(host.groupName);
    if (!groupPath) {
      return null;
    }

    if (groupNameByPath.has(groupPath)) {
      return groupPath;
    }
    return groupPath;
  };

  const getCompactHostMeta = (host: HostRecord): string => {
    const subtitle = getHostSubtitle(host, hostSubtitleLabels());
    const recentActivity = recentActivityByHostId.get(host.id);
    const activityLabel = recentActivity
      ? translate("home.recentUse", { time: formatRelativeTime(recentActivity) })
      : translate("home.noSession");
    return `${subtitle} • ${activityLabel}`;
  };

  return (
    <IosEdgeSwipeBack onBack={() => void goBackInHome()}>
      <View
        style={[
          styles.screen,
          {
            backgroundColor: palette.background,
            paddingLeft: screenPadding.paddingLeft,
            paddingRight: screenPadding.paddingRight,
            paddingTop: topRow?.paddingTop ?? screenPadding.paddingTop,
          },
        ]}
      >
        <View style={[styles.searchRow, topRow?.row]}>
          <TextInput
            ref={searchInputRef}
            value={query}
            onChangeText={setQuery}
            autoCapitalize="none"
            // 켜 두면 iOS 가 키보드를 닫으면서 검색어를 고쳐(Vn → Van) 누르던 결과가 사라진다.
            autoCorrect={false}
            placeholder={translate("home.searchPlaceholder")}
            placeholderTextColor={palette.mutedText}
            style={[
              styles.searchInput,
              styles.searchRowInput,
              {
                color: palette.text,
                borderColor: palette.border,
                backgroundColor: palette.input,
              },
            ]}
          />
          {/* 팀 볼트 안에서는 숨긴다 — 폰은 팀에 만들지 않는다. 닫는 길은 흐리게 두지 않고 숨긴다. */}
          {inTeamVault ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={translate("home.addHost")}
              // 한 탭으로 폼까지 간다. 종류(SSH·RDP·VNC)는 폼 맨 위에서 고르고 SSH 가 기본이라,
              // 흔한 길에는 손이 더 들지 않으면서 나머지도 눈에 보인다.
              onPress={() =>
                // 그룹을 열어 둔 채 추가하면 그 그룹에 넣으려는 것이다. 즐겨찾기는 진짜
                // 그룹이 아니라 호스트의 플래그라 넘기지 않는다. 새 호스트는 늘 개인 볼트에 든다.
                navigation.navigate(
                  "HostForm",
                  inPersonalVault && vaultGroupPath
                    ? { defaultGroupPath: vaultGroupPath }
                    : undefined,
                )
              }
              style={[
                styles.addHostButton,
                {
                  backgroundColor: palette.accentSoft,
                  borderColor: palette.accent,
                },
              ]}
            >
              <Ionicons name="add" size={24} color={palette.accent} />
            </Pressable>
          )}
        </View>

        {statusBanner ? (
          <View
            style={[
              styles.statusCard,
              {
                backgroundColor: palette.surface,
                borderColor: statusBanner.borderColor,
              },
            ]}
          >
            <Text style={[styles.statusTitle, { color: palette.text }]}>
              {statusBanner.title}
            </Text>
            <Text style={[styles.statusBody, { color: palette.mutedText }]}>
              {statusBanner.body}
            </Text>
          </View>
        ) : null}

        {!isSearching ? (
          <View style={styles.groupHeader}>
            {groupHistory.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={translate("home.goToParentGroup")}
                onPress={() => void goBackInHome()}
                style={[
                  styles.groupBackButton,
                  {
                    borderColor: palette.border,
                    backgroundColor: palette.surface,
                  },
                ]}
              >
                <Ionicons name="chevron-back" size={18} color={palette.text} />
              </Pressable>
            ) : null}
            <View style={styles.groupHeaderCopy}>
              <Text style={[styles.groupTitle, { color: palette.text }]}>
                {currentGroupTitle}
              </Text>
              <Text
                style={[styles.groupSubtitle, { color: palette.mutedText }]}
              >
                {currentGroupSubtitle}
              </Text>
            </View>
          </View>
        ) : null}

        <FlatList
          ref={listRef}
          style={styles.list}
          data={listData}
          keyExtractor={homeListItemKey}
          // 목록을 넘기기 시작하면 열린 줄을 닫는다. 스크롤 중에 열린 줄이 따라다니면 다른
          // 호스트의 삭제를 누르게 된다.
          onScrollBeginDrag={closeOpenSwipeableRow}
          // 키보드가 열려 있어도 한 번에 눌리게 한다 — RN 기본값은 첫 번째 누름을 키보드 닫기에 쓴다. 키보드는 목록에
          // 손이 닿는 대로 닫는다. 남겨 두면 아래쪽 결과가 가려지고, 길게 눌러 띄운 시트를 닫을 때 다시 올라온다(iOS).
          keyboardShouldPersistTaps="handled"
          onTouchStart={() => searchInputRef.current?.blur()}
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={5}
          removeClippedSubviews
          // 줄 사이는 구분자로 띄운다 — 담는 칸에 gap 을 주면 안 된다. 목록은 줄이 빈틈없이 이어진다고 보고 그릴
          // 범위의 끝 줄을 찾는데, 그 자리가 줄 사이 틈에 떨어지면 끝을 못 찾고 목록 끝까지 그린다(업데이트마다
          // 12줄씩 더). 호스트 5,000개에서 검색하면 카드가 수백 장 붙으며 글자마다 멈췄다.
          ItemSeparatorComponent={HomeListSeparator}
          contentContainerStyle={{ paddingBottom: screenPadding.paddingBottom }}
          ListEmptyComponent={
            <View
              style={[
                styles.emptyCard,
                {
                  backgroundColor: palette.surface,
                  borderColor: palette.border,
                },
              ]}
            >
              <Text style={[styles.emptyTitle, { color: palette.text }]}>
                {emptyState.title}
              </Text>
              <Text style={[styles.emptyBody, { color: palette.mutedText }]}>
                {emptyState.body}
              </Text>
            </View>
          }
          renderItem={({ item }) => {
            if (item.kind === "favorites") {
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={translate("home.openFavorites")}
                  onPress={() => {
                    openGroup(FAVORITES_GROUP_PATH);
                  }}
                  style={[
                    styles.groupCard,
                    {
                      backgroundColor: palette.surface,
                      borderColor: palette.border,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.groupIcon,
                      { backgroundColor: palette.accentSoft },
                    ]}
                  >
                    <Ionicons name="star" size={17} color={palette.accent} />
                  </View>
                  <View style={styles.groupCardCopy}>
                    <Text
                      numberOfLines={1}
                      style={[styles.groupCardTitle, { color: palette.text }]}
                    >
                      {translate("home.favorites")}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[styles.groupCardMeta, { color: palette.mutedText }]}
                    >
                      {countLabel("home.groupHostCount", item.hostCount)}
                    </Text>
                  </View>
                  <Ionicons
                    name="chevron-forward"
                    size={16}
                    color={palette.tabInactive}
                  />
                </Pressable>
              );
            }
            if (item.kind === "vault") {
              const vault = item.vault;
              const name = vaultTitle(vault);
              return (
                // 그룹 카드와 같은 모양이다 — 누르면 그 볼트 안으로 들어간다. 역할은 달지 않는다: 폰은 역할과
                // 상관없이 팀 것을 보고 접속만 한다(8-3 후보 R3). 막힌 팀만 상태 칩을 단다(데스크톱의 경고와 같다).
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={translate("home.openVault", { name })}
                  onPress={() => {
                    openGroup(pathInVault(vault.id, null) ?? PERSONAL_VAULT_PATH);
                  }}
                  style={[
                    styles.groupCard,
                    {
                      backgroundColor: palette.surface,
                      borderColor: palette.border,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.groupIcon,
                      { backgroundColor: palette.accentSoft },
                    ]}
                  >
                    <Ionicons
                      name={vault.id === null ? "person-outline" : "people-outline"}
                      size={18}
                      color={vault.blocked ? palette.mutedText : palette.accent}
                    />
                  </View>
                  <View style={styles.groupCardCopy}>
                    <Text
                      numberOfLines={1}
                      style={[styles.groupCardTitle, { color: palette.text }]}
                    >
                      {name}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[styles.groupCardMeta, { color: palette.mutedText }]}
                    >
                      {countLabel("home.groupHostCount", vault.hosts.length)}
                    </Text>
                  </View>
                  {vault.blocked ? (
                    <View
                      style={[
                        styles.stateChip,
                        {
                          borderColor: palette.border,
                          backgroundColor: palette.surface,
                        },
                      ]}
                    >
                      <Ionicons
                        name="warning-outline"
                        size={12}
                        color={palette.warning}
                      />
                      <Text
                        style={[styles.stateChipText, { color: palette.mutedText }]}
                      >
                        {translate(
                          vault.blocked === "needs-rejoin"
                            ? "home.teamState.needsRejoin"
                            : "home.teamState.outdated",
                        )}
                      </Text>
                    </View>
                  ) : null}
                  <Ionicons
                    name="chevron-forward"
                    size={18}
                    color={palette.mutedText}
                  />
                </Pressable>
              );
            }
            if (item.kind === "new-group") {
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={translate("groupActions.create")}
                  onPress={() => setGroupPrompt({ mode: "create" })}
                  style={[
                    styles.newGroupRow,
                    { borderColor: palette.accentBorder },
                  ]}
                >
                  <View
                    style={[
                      styles.newGroupIcon,
                      { backgroundColor: palette.accentSoft },
                    ]}
                  >
                    <Ionicons name="add" size={16} color={palette.accent} />
                  </View>
                  <Text
                    style={[styles.newGroupLabel, { color: palette.accent }]}
                  >
                    {translate("groupActions.create")}
                  </Text>
                </Pressable>
              );
            }

            if (item.kind === "group") {
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={translate("home.openGroup", { name: item.group.name })}
                  onPress={() => {
                    openGroup(
                      pathInVault(currentVault?.id ?? null, item.group.path) ??
                        item.group.path,
                    );
                  }}
                  // 그룹 편집(이름 바꾸기·지우기)은 개인 볼트의 그룹만. 팀 그룹은 폰에서 고치지 않는다.
                  onLongPress={
                    inPersonalVault
                      ? () => setActionSheetGroup(item.group)
                      : undefined
                  }
                  style={[
                    styles.groupCard,
                    {
                      backgroundColor: palette.surface,
                      borderColor: palette.border,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.groupIcon,
                      {
                        backgroundColor: palette.accentSoft,
                      },
                    ]}
                  >
                    <Ionicons
                      name="folder-open-outline"
                      size={18}
                      color={palette.accent}
                    />
                  </View>
                  <View style={styles.groupCardCopy}>
                    <Text
                      style={[styles.groupCardTitle, { color: palette.text }]}
                    >
                      {item.group.name}
                    </Text>
                    <Text
                      style={[
                        styles.groupCardMeta,
                        { color: palette.mutedText },
                      ]}
                    >
                      {countLabel("home.groupHostCount", item.group.hostCount)}
                    </Text>
                  </View>
                  <Ionicons
                    name="chevron-forward"
                    size={18}
                    color={palette.mutedText}
                  />
                </Pressable>
              );
            }

            if (item.kind === "action") {
              const action = item.action;
              const label =
                action.type === "quick-connect"
                  ? translate("home.action.quickConnect", {
                      target: formatQuickSshHostLabel(action.target),
                    })
                  : translate("home.action.settings", {
                      section: translate(`settings.sections.${action.section}`),
                    });
              const icon =
                action.type === "quick-connect"
                  ? "flash-outline"
                  : "settings-outline";
              // 즉석 접속은 무엇을 만들며 붙는지 아래 줄에 남긴다 — 오타 난 주소로 호스트가
              // 생기는 것을 누르기 전에 알아야 한다.
              const actionMeta =
                action.type === "quick-connect"
                  ? translate("home.action.quickConnectMeta")
                  : null;
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  onPress={() => void runHomeAction(action)}
                  style={[
                    styles.actionRow,
                    {
                      backgroundColor: palette.surface,
                      borderColor: palette.border,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.groupIcon,
                      { backgroundColor: palette.accentSoft },
                    ]}
                  >
                    <Ionicons name={icon} size={18} color={palette.accent} />
                  </View>
                  <View style={styles.actionText}>
                    <Text
                      numberOfLines={1}
                      style={[styles.actionLabel, { color: palette.text }]}
                    >
                      {label}
                    </Text>
                    {actionMeta ? (
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.actionMeta,
                          { color: palette.mutedText },
                        ]}
                      >
                        {actionMeta}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              );
            }


            // 카드에 쓸 글자는 여기서 만들어 넘긴다 — 같으면 카드는 다시 그리지 않는다(HomeHostCard 주석).
            const searchGroupMeta = item.showLocation
              ? getSearchGroupMeta(item.host)
              : null;
            const compactMeta = getCompactHostMeta(item.host);
            const teamName = teamNameByHostId.get(item.host.id);
            return (
              <HomeHostCard
                host={item.host}
                connectLabel={translate("home.connectHost", {
                  name: item.host.label,
                })}
                groupMeta={
                  searchGroupMeta
                    ? translate("home.groupMeta", { meta: searchGroupMeta })
                    : null
                }
                meta={compactMeta}
                teamMeta={
                  item.showLocation && teamName
                    ? `${teamName} · ${compactMeta}`
                    : null
                }
                editable={!teamName}
                editLabel={translate("common.edit")}
                deleteLabel={translate("common.delete")}
                palette={palette}
                onConnect={handleConnect}
                onOpenActions={setActionSheetHost}
                onEdit={handleEditHost}
                onDelete={handleDeleteHost}
              />
            );
          }}
        />

        <GroupActionSheet
          group={actionSheetGroup}
          onClose={() => setActionSheetGroup(null)}
          onRename={(group) => {
            // 시트를 **반드시 먼저 닫는다.** Modal 두 개가 겹치면 시트가 위를 덮어 입력
            // 모달의 탭이 전부 시트로 간다(눌러도 아무 일이 없는 것처럼 보인다).
            setActionSheetGroup(null);
            const next = { mode: "rename" as const, group };
            if (Platform.OS === "ios") {
              // iOS 는 닫히는 도중에 띄우면 무시한다 — onDismissed 를 기다린다.
              setPendingGroupPrompt(next);
              return;
            }
            setGroupPrompt(next);
          }}
          onDismissed={() => {
            if (pendingGroupPrompt) {
              setGroupPrompt(pendingGroupPrompt);
              setPendingGroupPrompt(null);
            }
          }}
          onDelete={handleDeleteGroup}
        />

        <GroupNamePromptModal
          visible={groupPrompt !== null}
          busy={groupBusy}
          title={
            groupPrompt?.mode === "rename"
              ? translate("groupActions.renameTitle")
              : translate("groupActions.createTitle")
          }
          initialValue={
            groupPrompt?.mode === "rename" ? groupPrompt.group.name : ""
          }
          hint={
            groupPrompt?.mode === "create" && vaultGroupPath
              ? translate("groupActions.createHint", { path: vaultGroupPath })
              : null
          }
          submitLabel={
            groupPrompt?.mode === "rename"
              ? translate("groupActions.rename")
              : translate("groupActions.create")
          }
          onClose={() => setGroupPrompt(null)}
          onSubmit={(name) => {
            if (!groupPrompt) {
              return;
            }
            void runGroupMutation(async () => {
              if (groupPrompt.mode === "rename") {
                await renameGroup(groupPrompt.group.path, name);
                // 이름이 바뀌면 옛 경로는 사라진다. 그 안에 들어와 있었다면 나와야 한다.
                leaveGroupPath(groupPrompt.group.path);
                return;
              }
              // 새 그룹 줄은 개인 볼트 안에만 있다 — 그 볼트 안의 경로에 만든다.
              await createGroup(name, vaultGroupPath);
            });
          }}
        />

        <HostActionSheet
          host={actionSheetHost}
          editable={
            actionSheetHost === null ||
            !teamNameByHostId.has(actionSheetHost.id)
          }
          onClose={() => setActionSheetHost(null)}
          onConnect={(host) => void handleConnect(host)}
          onConnectSftp={(host) => void handleConnectSftp(host)}
          onEdit={handleEditHost}
          onDelete={handleDeleteHost}
          onToggleFavorite={handleToggleFavorite}
        />
      </View>
    </IosEdgeSwipeBack>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  searchRowInput: {
    flex: 1,
  },
  addHostButton: {
    width: 48,
    height: 48,
    borderRadius: 18,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  searchInput: {
    borderWidth: 1,
    borderRadius: 18,
    paddingHorizontal: 16,
    paddingVertical: 13,
    fontSize: 15,
  },
  statusCard: {
    marginTop: 14,
    borderWidth: 1,
    borderRadius: 18,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 4,
  },
  statusTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  statusBody: {
    fontSize: 12,
    lineHeight: 17,
  },
  groupHeader: {
    marginTop: 14,
    marginBottom: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  groupBackButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  groupHeaderCopy: {
    flex: 1,
    gap: 2,
  },
  groupTitle: {
    fontSize: 17,
    fontWeight: "800",
  },
  groupSubtitle: {
    fontSize: 12,
  },
  list: {
    flex: 1,
    marginTop: 12,
  },
  listSeparator: {
    height: 12,
  },
  groupCard: {
    borderWidth: 1,
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 15,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
  },
  // 검색 결과의 동작 줄. 호스트 카드와 같은 크기라 목록의 리듬이 유지된다.
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    borderWidth: 1,
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  actionText: {
    flex: 1,
    gap: 2,
  },
  actionLabel: {
    fontSize: 15,
    fontWeight: "700",
  },
  actionMeta: {
    fontSize: 12,
  },
  // 그룹 카드와 같은 알약 모양이되 **높이를 낮추고 점선**으로 둔다 — 채워진 카드가 아니라
  // "여기에 하나 만들 수 있다" 는 자리로 읽혀야 한다. 아이콘 타일도 40 이 아니라 28 이다.
  //
  // 참고: 안드로이드는 borderRadius 가 있으면 점선을 실선으로 그린다(RN 제약). 그때는
  // 연한 실선 테두리 알약으로 보이며, 그래도 카드와는 구분된다.
  newGroupRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    borderWidth: 1,
    borderStyle: "dashed",
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 11,
  },
  newGroupIcon: {
    width: 28,
    height: 28,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  newGroupLabel: {
    fontSize: 14,
    fontWeight: "700",
  },
  groupIcon: {
    width: 40,
    height: 40,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  groupCardCopy: {
    flex: 1,
    gap: 4,
  },
  groupCardTitle: {
    fontSize: 16,
    fontWeight: "700",
  },
  groupCardMeta: {
    fontSize: 13,
  },
  hostCard: {
    borderWidth: 1,
    borderRadius: 18,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 5,
  },
  hostRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  hostTitle: {
    flex: 1,
    fontSize: 16,
    fontWeight: "700",
  },
  hostGroupMeta: {
    fontSize: 11,
    lineHeight: 15,
  },
  hostMeta: {
    fontSize: 11,
    lineHeight: 15,
  },
  // 섞인 목록의 팀 호스트 — 주소 줄 앞에 팀 아이콘과 이름.
  teamMetaLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  teamMetaText: {
    flex: 1,
  },
  // 막힌 팀의 상태(다시 들어와야 함·업데이트 필요). 누르는 것이 아니라 표식이다.
  stateChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  stateChipText: {
    fontSize: 10,
    fontWeight: "700",
  },
  badge: {
    borderRadius: 999,
    minWidth: 40,
    paddingHorizontal: 8,
    paddingVertical: 4,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.2,
    flexShrink: 0,
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 18,
    padding: 18,
    gap: 8,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: "800",
  },
  emptyBody: {
    fontSize: 14,
    lineHeight: 20,
  },
});
