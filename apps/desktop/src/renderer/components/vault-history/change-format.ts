import type { ChangeAuthor, ChangedKind, VaultChangedField, VaultChangeItem, VaultChangeSet } from '@shared';
import { terminalThemePresets } from '../../lib/terminal-presets';
import {
  ArrowLeftRight,
  Cloud,
  Folder,
  Globe,
  KeyRound,
  LayoutGrid,
  Network,
  Scissors,
  Server,
  ShieldCheck,
  type LucideIcon,
} from '../../ui/icons';

type Translate = (key: string, params?: Record<string, unknown>) => string;

/** 묶음 제목에 종류를 놓는 순서 — 앱이 올리는 순서(그룹이 호스트보다 먼저). */
const KIND_ORDER: readonly ChangedKind[] = [
  'groups',
  'hosts',
  'secrets',
  'portForwards',
  'dnsOverrides',
  'knownHosts',
  'snippets',
  'workspaces',
  'tailnets',
  'awsProfiles',
];

export const RECORD_KIND_ICONS: Record<ChangedKind, LucideIcon> = {
  groups: Folder,
  hosts: Server,
  secrets: KeyRound,
  portForwards: ArrowLeftRight,
  dnsOverrides: Globe,
  knownHosts: ShieldCheck,
  snippets: Scissors,
  workspaces: LayoutGrid,
  tailnets: Network,
  awsProfiles: Cloud,
};

/**
 * 한국어 받침이 있는지 — 조사(을/를·과/와)를 고른다. 조사는 늘 종류 이름("호스트")이나 "개" 뒤에 붙는다. 영어 종류
 * 이름은 읽는 소리로 어림한다(tailnet → 테일넷, Workspace → 워크스페이스).
 */
export function hasFinalConsonant(word: string): boolean {
  const trimmed = word.trim();
  const last = trimmed.slice(-1);
  const code = last.charCodeAt(0);
  if (code >= 0xac00 && code <= 0xd7a3) {
    return (code - 0xac00) % 28 !== 0;
  }
  if (/[0-9]/.test(last)) {
    return '013678'.includes(last);
  }
  const lower = trimmed.toLowerCase();
  return lower.endsWith('net') || /[lmnr]$/.test(lower);
}

function particle(word: string, withFinal: string, withoutFinal: string): string {
  return `${word}${hasFinalConsonant(word) ? withFinal : withoutFinal}`;
}

/**
 * 종류 하나의 말 — 하나면 이름과 종류("Staging 그룹"), 여럿이면 개수("호스트 2개"). 비밀번호는 호스트 이름을
 * 이름으로 가지므로, 같은 묶음의 호스트 것이면 이름을 되풀이하지 않는다("legacy-db 호스트와 비밀번호").
 */
function kindPhrase(
  kind: ChangedKind,
  items: readonly VaultChangeItem[],
  hostLabels: ReadonlySet<string>,
  translate: Translate,
): string {
  if (kind === 'secrets' && items.length === 1 && items[0].label && hostLabels.has(items[0].label)) {
    return translate('vaultChanges.kind.secrets');
  }
  if (items.length === 1 && items[0].label) {
    return translate('vaultChanges.one', { name: items[0].label, kind: translate(`vaultChanges.kind.${kind}`) });
  }
  return translate('vaultChanges.many', { count: items.length, kind: translate(`vaultChanges.kinds.${kind}`) });
}

/** 항목들을 한 말로 — "Staging 그룹과 호스트 2개". 조사 없이. */
export function formatChangeSubject(
  items: readonly VaultChangeItem[],
  translate: Translate,
  language: string,
): string {
  const hostLabels = new Set(
    items.flatMap((item) => (item.kind === 'hosts' && item.label ? [item.label] : [])),
  );
  const phrases = KIND_ORDER.flatMap((kind) => {
    const ofKind = items.filter((item) => item.kind === kind);
    return ofKind.length > 0 ? [kindPhrase(kind, ofKind, hostLabels, translate)] : [];
  });
  if (phrases.length <= 1) {
    return phrases[0] ?? '';
  }
  const head = phrases.slice(0, -1).join(', ');
  const last = phrases[phrases.length - 1];
  return language.startsWith('ko') ? `${particle(head, '과', '와')} ${last}` : `${head} and ${last}`;
}

/** 묶음 제목 — "Staging 그룹과 호스트 2개를 삭제했습니다." 고치고 지운 것이 섞이면 둘 다 말한다. */
export function formatChangeTitle(
  { items, isRestore }: Pick<VaultChangeSet, 'items' | 'isRestore'>,
  translate: Translate,
  language: string,
): string {
  const object = (subset: readonly VaultChangeItem[]) => {
    const subject = formatChangeSubject(subset, translate, language);
    return language.startsWith('ko') ? particle(subject, '을', '를') : subject;
  };
  if (isRestore) {
    return translate('vaultChanges.title.restored', { what: object(items) });
  }
  const deleted = items.filter((item) => item.deleted);
  const edited = items.filter((item) => !item.deleted);
  if (edited.length === 0) {
    return translate('vaultChanges.title.deleted', { what: object(deleted) });
  }
  if (deleted.length === 0) {
    return translate('vaultChanges.title.edited', { what: object(edited) });
  }
  return translate('vaultChanges.title.mixed', { edited: object(edited), deleted: object(deleted) });
}

/** 항목 하나의 이름 — 비밀번호는 호스트 이름을 이름으로 가지므로 종류를 붙인다. */
export function formatChangeItemLabel(
  item: Pick<VaultChangeItem, 'kind' | 'label'>,
  translate: Translate,
): string {
  if (!item.label) {
    return translate('vaultChanges.unreadable');
  }
  return item.kind === 'secrets' ? `${item.label} ${translate('vaultChanges.kind.secrets')}` : item.label;
}

/** 바꾼 사람 — 에이전트면 그 이름, 나면 '나', 다른 팀원이면 이메일이다. 개인 볼트에서 사람은 늘 나다. */
export function formatChangeAuthor(by: ChangeAuthor, teamUserId: string | null | undefined, translate: Translate): string {
  if (by.agent) {
    return by.agent;
  }
  const someoneElse = teamUserId !== undefined && by.userId !== undefined && by.userId !== teamUserId;
  return someoneElse && by.email ? by.email : translate('teamsPanel.members.you');
}

/** 필드의 이름. 상세 화면과 같은 말을 쓴다 — 규격·제품 이름이라 두 언어가 같은 것은 그대로, 나머지는 번역 키다. */
const FIELD_NAMES: Readonly<Record<string, string>> = {
  label: 'Name',
  name: 'Name',
  hostname: 'IP / Host',
  host: 'IP / Host',
  port: 'Port',
  username: 'Username',
  authType: 'Auth',
  secretRef: 'Credential',
  secret: 'Credential',
  path: 'Group',
  groupName: 'Group',
  tags: 'Tags',
  notes: 'Notes',
  tailnetId: 'Tailnet',
  jumpHostId: 'Jump Host',
  jumpHostIds: 'Jump Host',
  useMosh: 'Mosh',
  agentForwarding: 'Agent Forwarding',
  awsProfileId: 'Profile',
  awsProfileName: 'Profile',
  awsRegion: 'Region',
  region: 'Region',
  awsInstanceId: 'Instance',
  awsSshUsername: 'SSH User',
  awsSshPort: 'SSH Port',
  awsEcsClusterName: 'Cluster',
  warpgateBaseUrl: 'Base URL',
  warpgateTargetName: 'Target',
  warpgateUsername: 'Username',
  baudRate: 'Baud Rate',
  dataBits: 'Data Bits',
  parity: 'Parity',
  stopBits: 'Stop Bits',
  flowControl: 'Flow Control',
  transport: 'Transport',
  command: 'Command',
  keyword: 'Keyword',
  hostId: 'Host',
  bindAddress: 'Bind Address',
  bindPort: 'Bind Port',
  targetHost: 'Target Host',
  targetPort: 'Target Port',
  address: 'Address',
  controlUrl: 'Control URL',
  fingerprintSha256: 'Fingerprint',
  algorithm: 'Algorithm',
};
const TRANSLATED_FIELD_NAMES: Readonly<Record<string, string>> = {
  terminalThemeId: 'hostDetail.row.terminalTheme',
  startupCommand: 'hostDetail.row.startupCommand',
  awsSsmServerProxyEnabled: 'hostDetail.row.serverProxy',
  awsSsm: 'hostDetail.row.awsSsm',
  sshTunnelHostId: 'hostDetail.row.sshTunnel',
  adminSession: 'hostDetail.row.adminSession',
  colorDepth: 'hostDetail.row.colorQuality',
  useAllMonitors: 'hostDetail.row.allMonitors',
  audioEnabled: 'hostDetail.row.remoteAudio',
  microphoneEnabled: 'hostDetail.row.microphone',
  cameraEnabled: 'hostDetail.row.camera',
  clipboardEnabled: 'hostDetail.row.clipboard',
  drives: 'hostDetail.row.redirectedFolders',
  imageQuality: 'hostDetail.row.imageQuality',
  shared: 'hostDetail.row.screenSharing',
  viewOnly: 'hostDetail.row.viewOnly',
  agentEdit: 'notes.agentEdit',
  env: 'vaultChanges.field.env',
  root: 'vaultChanges.field.layout',
  certificateFingerprint: 'vaultChanges.field.certificate',
};

export function formatFieldName(name: string, translate: Translate): string {
  const key = TRANSLATED_FIELD_NAMES[name];
  return key ? translate(key) : (FIELD_NAMES[name] ?? name);
}

/** 바뀐 필드의 이전 값과 새 값. 보이지 않는 값이면 null. */
export function formatFieldValues(
  { name, was, now }: VaultChangedField,
  translate: Translate,
): { was: string; now: string } | null {
  if (was === undefined && now === undefined) {
    return null;
  }
  const text = (value: VaultChangedField['was']): string => {
    if (typeof value === 'boolean' || typeof was === 'boolean' || typeof now === 'boolean') {
      return translate(value ? 'hostDetail.row.enabled' : 'hostDetail.row.disabled');
    }
    if (value === null || value === undefined || value === '') {
      return translate('vaultChanges.none');
    }
    if (name === 'authType' && value === 'agent') {
      return 'SSH Agent';
    }
    return (name === 'terminalThemeId' && terminalThemePresets.find((preset) => preset.id === value)?.title) || String(value);
  };
  return { was: text(was), now: text(now) };
}
