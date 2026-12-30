import { useMemo, useState } from 'react';
import {
  getHostSearchText,
  getHostSecretRef,
  isAwsEc2HostRecord,
  isSshHostRecord,
} from '@shared';
import type {
  AwsEc2HostRecord,
  HostRecord,
  SecretMetadataRecord,
  SshHostRecord,
  SshKeyGenerateInput,
  SshKeyInstallInput,
  SshKeyInstallResult,
  SshKeyMaterialResult,
} from '@shared';
import {
  Badge,
  Button,
  Card,
  CardActions,
  CardMain,
  CardMeta,
  CardTitleRow,
  EmptyState,
  Input,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalShell,
  PanelSection,
  InfoHint,
  InfoHintPoints,
  SectionLabel,
  SelectField,
} from '../ui';
import { DialogBackdrop } from './DialogBackdrop';
import { KeyInstallAuthCard } from './KeyInstallAuthCard';
import { SshKeyGenerateDialog } from './SshKeyGenerateDialog';
import { describeSecretType, getSecretKindLabel } from '../lib/secret-display';
import { matchesKeyboardLayoutQuery } from '../lib/keyboard-layout-search';
import { copySavedCredentialPassword, listTeamSavedCredentials } from '../services/desktop/settings';
import { useTranslation } from 'react-i18next';
import { getFormatLocale, t } from '../i18n';
import { useAppStore } from '../store/appStore';
import { useTeamVaultLists } from '../controllers/useTeamVaultLists';
import { isReadOnlyVault, sectionsByVault, vaultIdOf } from '../lib/vault-groups';
import { PERSONAL_VAULT_ID } from '../store/utils/vaults';
import { VaultEmptyLine, VaultSectionHeader } from './teams/VaultMark';

interface KeychainPanelProps {
  entries: SecretMetadataRecord[];
  hosts: HostRecord[];
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  /** 팀 볼트의 것이면 그 항목을 함께 준다 — 개인 목록(스토어)에는 없어서 부르는 쪽이 찾지 못한다. */
  onRemoveSecret: (secretRef: string, teamEntry?: SecretMetadataRecord) => Promise<void>;
  onEditSecret: (secretRef: string, teamEntry?: SecretMetadataRecord) => void;
  /** 그 볼트에서 연결된 호스트가 없는 것을 한 번에 지운다. 팀 것이면 그 팀을 함께 준다(확인 문구가 다르다). */
  onRemoveUnusedSecrets?: (
    entries: SecretMetadataRecord[],
    team: { id: string; name: string } | null,
  ) => Promise<void>;
  onGenerateSshKey: (input: SshKeyGenerateInput) => Promise<SshKeyMaterialResult>;
  onCopySshPublicKey: (secretRef: string) => Promise<void>;
  onInstallSshPublicKey: (input: SshKeyInstallInput) => Promise<SshKeyInstallResult>;
}

function getCopyErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return t('keychain.copyFailed');
}

function buildKeychainEntrySearchText(
  entry: SecretMetadataRecord,
  linkedHosts: HostRecord[],
): string {
  return [
    entry.label,
    describeSecretType(entry),
    getSecretKindLabel(entry),
    entry.secretRef,
    ...linkedHosts.flatMap((host) => getHostSearchText(host)),
  ].join(' ');
}

export function KeychainPanel({
  entries,
  hosts,
  searchQuery,
  onSearchQueryChange,
  onRemoveSecret,
  onEditSecret,
  onRemoveUnusedSecrets,
  onGenerateSshKey,
  onCopySshPublicKey,
  onInstallSshPublicKey,
}: KeychainPanelProps) {
  const { t: translate } = useTranslation();
  const vaultIndex = useAppStore((state) => state.vaultIndex);
  // 팀이 있으면 팀 볼트의 것도 읽어 볼트별로 묶는다. 고치거나 지운 뒤 스토어가 개인 목록을 다시 읽으면 팀 것도 다시 읽는다.
  const { listsByTeamId } = useTeamVaultLists((teamId) => listTeamSavedCredentials(teamId), entries);
  const [copyingSecretRef, setCopyingSecretRef] = useState<string | null>(null);
  const [copyingPublicKeyRef, setCopyingPublicKeyRef] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<{
    tone: 'success' | 'danger';
    message: string;
  } | null>(null);
  const [generateOpen, setGenerateOpen] = useState(false);
  const [generateBusy, setGenerateBusy] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [installTargetRef, setInstallTargetRef] = useState<string | null>(null);
  const [installMode, setInstallMode] = useState<SshKeyInstallInput['mode']>('installOnly');
  const [selectedInstallHostIds, setSelectedInstallHostIds] = useState<string[]>([]);
  const [installHostSearchQuery, setInstallHostSearchQuery] = useState('');
  const [installPassphrase, setInstallPassphrase] = useState('');
  // 지금 설치하고 있는 호스트들. 물음은 고른 것이 아니라 이 목록을 따라 보인다 — 설치하는 사이에도 선택은 바꿀 수 있다.
  const [installingHostIds, setInstallingHostIds] = useState<string[]>([]);
  const installBusy = installingHostIds.length > 0;
  const [installError, setInstallError] = useState<string | null>(null);
  const [installResult, setInstallResult] = useState<SshKeyInstallResult | null>(null);

  const handleCopyPassword = async (secretRef: string) => {
    setCopyingSecretRef(secretRef);
    setCopyStatus(null);
    try {
      await copySavedCredentialPassword(secretRef);
      setCopyStatus({
        tone: 'success',
        message: translate('keychain.copied'),
      });
    } catch (error) {
      setCopyStatus({
        tone: 'danger',
        message: getCopyErrorMessage(error),
      });
    } finally {
      setCopyingSecretRef(null);
    }
  };

  const handleCopyPublicKey = async (secretRef: string) => {
    setCopyingPublicKeyRef(secretRef);
    setCopyStatus(null);
    try {
      await onCopySshPublicKey(secretRef);
      setCopyStatus({
        tone: 'success',
        message: translate('keychain.publicKeyCopied'),
      });
    } catch (error) {
      setCopyStatus({
        tone: 'danger',
        message:
          error instanceof Error && error.message.trim()
            ? error.message
            : translate('keychain.publicKeyCopyFailed'),
      });
    } finally {
      setCopyingPublicKeyRef(null);
    }
  };

  const hostsBySecretRef = useMemo(() => {
    const nextHostsBySecretRef = new Map<string, HostRecord[]>();
    hosts.forEach((host) => {
      const secretRef = getHostSecretRef(host);
      if (!secretRef) {
        return;
      }
      const linkedHosts = nextHostsBySecretRef.get(secretRef) ?? [];
      linkedHosts.push(host);
      nextHostsBySecretRef.set(secretRef, linkedHosts);
    });
    return nextHostsBySecretRef;
  }, [hosts]);

  const filterEntries = useMemo(() => {
    const query = searchQuery.trim();
    return (list: SecretMetadataRecord[]) =>
      query.length === 0
        ? list
        : list.filter((entry) =>
            matchesKeyboardLayoutQuery(
              buildKeychainEntrySearchText(entry, hostsBySecretRef.get(entry.secretRef) ?? []),
              searchQuery,
            ),
          );
  }, [hostsBySecretRef, searchQuery]);
  const visibleEntries = useMemo(() => filterEntries(entries), [entries, filterEntries]);
  const sections = useMemo(
    () =>
      sectionsByVault(
        visibleEntries,
        Object.fromEntries(
          Object.entries(listsByTeamId).map(([teamId, list]) => [teamId, filterEntries(list)]),
        ),
        vaultIndex,
      ),
    [filterEntries, listsByTeamId, vaultIndex, visibleEntries],
  );
  const teamEntries = useMemo(() => Object.values(listsByTeamId).flat(), [listsByTeamId]);
  // 그 자격 증명이 든 볼트(팀 것만 표에 있다). 팀 것은 개인 목록에 없어서 부르는 쪽에 항목을 함께 준다.
  const teamIdBySecretRef = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(listsByTeamId).flatMap(([teamId, list]) =>
          list.map((entry) => [entry.secretRef, teamId] as const),
        ),
      ),
    [listsByTeamId],
  );
  const teamEntryOf = (entry: SecretMetadataRecord) =>
    teamIdBySecretRef[entry.secretRef] ? entry : undefined;
  const editSecret = (entry: SecretMetadataRecord) => {
    const teamEntry = teamEntryOf(entry);
    if (teamEntry) {
      onEditSecret(entry.secretRef, teamEntry);
    } else {
      onEditSecret(entry.secretRef);
    }
  };
  const removeSecret = (entry: SecretMetadataRecord) => {
    const teamEntry = teamEntryOf(entry);
    return teamEntry ? onRemoveSecret(entry.secretRef, teamEntry) : onRemoveSecret(entry.secretRef);
  };
  // 연결된 호스트가 없는 것을 한 번에 지운다 — 호스트를 지우다 끊기면 수십 개가 남는다(하나씩 지우면 그만큼 누른다).
  // 검색으로 가려진 것도 센다. 버튼에 적힌 수가 지울 수다.
  const renderRemoveUnused = (
    list: readonly SecretMetadataRecord[],
    team: { id: string; name: string } | null,
    size: 'sm' | 'md',
  ) => {
    const unused = list.filter((entry) => entry.linkedHostCount === 0);
    if (!onRemoveUnusedSecrets || unused.length === 0) {
      return null;
    }
    return (
      <Button
        variant="danger"
        size={size}
        onClick={() => {
          setCopyStatus(null);
          onRemoveUnusedSecrets(unused, team).catch((error: unknown) => {
            setCopyStatus({
              tone: 'danger',
              message:
                error instanceof Error && error.message.trim()
                  ? error.message
                  : translate('keychain.removeUnusedFailed'),
            });
          });
        }}
      >
        {translate('keychain.action.removeUnused', { count: unused.length })}
      </Button>
    );
  };

  const installTarget =
    [...entries, ...teamEntries].find((entry) => entry.secretRef === installTargetRef) ?? null;
  // 키를 설치하고 쓰게 할 호스트는 그 키가 든 볼트 안에서만 고른다 — 볼트를 넘는 참조는 메인이 거절한다.
  const installVaultId = installTargetRef
    ? (teamIdBySecretRef[installTargetRef] ?? PERSONAL_VAULT_ID)
    : PERSONAL_VAULT_ID;
  const installableHosts = useMemo(
    () =>
      hosts.filter(
        (host): host is SshHostRecord | AwsEc2HostRecord =>
          (isSshHostRecord(host) || isAwsEc2HostRecord(host)) &&
          (!sections || vaultIdOf(vaultIndex?.teamIdByHostId, host.id) === installVaultId),
      ),
    [hosts, installVaultId, sections, vaultIndex],
  );
  const visibleInstallHosts = useMemo(() => {
    const query = installHostSearchQuery.trim();
    if (!query) {
      return installableHosts;
    }
    return installableHosts.filter((host) =>
      matchesKeyboardLayoutQuery(getHostSearchText(host).join(' '), query),
    );
  }, [installHostSearchQuery, installableHosts]);
  const selectedInstallHosts = useMemo(
    () => installableHosts.filter((host) => selectedInstallHostIds.includes(host.id)),
    [selectedInstallHostIds, installableHosts],
  );

  const openInstallDialog = (secretRef: string) => {
    setInstallTargetRef(secretRef);
    setInstallMode('installOnly');
    setSelectedInstallHostIds([]);
    setInstallHostSearchQuery('');
    setInstallPassphrase('');
    setInstallError(null);
    setInstallResult(null);
  };

  const toggleInstallHost = (hostId: string) => {
    setSelectedInstallHostIds((current) =>
      current.includes(hostId)
        ? current.filter((id) => id !== hostId)
        : [...current, hostId],
    );
  };

  const closeGenerateDialog = () => {
    if (generateBusy) {
      return;
    }
    setGenerateOpen(false);
    setGenerateError(null);
  };

  const closeInstallDialog = () => {
    if (installBusy) {
      return;
    }
    setInstallTargetRef(null);
    setInstallPassphrase('');
    setInstallHostSearchQuery('');
    setInstallError(null);
    setInstallResult(null);
    setSelectedInstallHostIds([]);
  };

  // 읽기 전용 팀의 것은 쓰기만(복사·공개 키 올리기) — 고치기·지우기는 닫는다.
  const isReadOnlyEntry = (entry: SecretMetadataRecord) => {
    const teamId = teamIdBySecretRef[entry.secretRef];
    return teamId ? isReadOnlyVault(vaultIndex, teamId) : false;
  };

  const renderEntry = (entry: SecretMetadataRecord) => (
    <Card key={entry.secretRef}>
      <CardMain>
        <CardTitleRow>
          <strong>{entry.label}</strong>
          {/* 프로토콜 태그. 색이 있는 tone 들은 다른 화면에서 상태(running 등)를
              뜻하므로, 상태가 아닌 분류에는 neutral 을 쓴다 — 목록 전체가 초록 알약으로
              덮이면 상태처럼 읽힌다. */}
          <Badge tone="neutral">{getSecretKindLabel(entry)}</Badge>
        </CardTitleRow>
        <CardMeta>
          <span>{describeSecretType(entry)}</span>
          {entry.keyAlgorithm ? <span>{entry.keyAlgorithm}</span> : null}
          {entry.privateKeyEncrypted ? (
            <span>
              {entry.passphraseSaved ? 'Encrypted · passphrase saved' : 'Encrypted'}
            </span>
          ) : null}
          {entry.privateKeyCipher ? (
            <span>
              {entry.privateKeyCipher}
              {entry.privateKeyKdfRounds
                ? ` · ${entry.privateKeyKdfRounds} rounds`
                : ''}
            </span>
          ) : null}
          <span>{translate('keychain.linkedHosts', { count: entry.linkedHostCount })}</span>
          <span>{new Date(entry.updatedAt).toLocaleString(getFormatLocale())}</span>
        </CardMeta>
      </CardMain>
      <CardActions>
        {entry.hasPassword ? (
          <Button
            variant="secondary"
            disabled={copyingSecretRef === entry.secretRef}
            onClick={() => void handleCopyPassword(entry.secretRef)}
          >
            {translate(copyingSecretRef === entry.secretRef ? 'keychain.action.copying' : 'keychain.action.copyPassword')}
          </Button>
        ) : null}
        {isReadOnlyEntry(entry) ? null : (
          <Button variant="secondary" onClick={() => editSecret(entry)}>
            {translate('keychain.action.edit')}
          </Button>
        )}
        {entry.hasManagedPrivateKey ? (
          <>
            <Button
              variant="secondary"
              disabled={copyingPublicKeyRef === entry.secretRef}
              onClick={() => void handleCopyPublicKey(entry.secretRef)}
            >
              {translate(copyingPublicKeyRef === entry.secretRef ? 'keychain.action.copying' : 'keychain.action.copyPublicKey')}
            </Button>
            <Button variant="secondary" onClick={() => openInstallDialog(entry.secretRef)}>
              {translate('keychain.action.installOnHost')}
            </Button>
          </>
        ) : null}
        {isReadOnlyEntry(entry) ? null : (
          <Button variant="danger" onClick={() => void removeSecret(entry)}>
            {translate('common.delete')}
          </Button>
        )}
      </CardActions>
    </Card>
  );

  return (
    <div className="flex flex-col gap-[1.1rem]">
      <div className="flex items-end justify-between gap-4 px-0 pt-1 pb-2">
        <div>
          {/* 저장·전송 방식은 사용자가 실제로 불안해하는 지점인데 화면 어디에도 답이 없었다.
              평소에는 자리를 차지하지 않게 말풍선으로 둔다. */}
          <p className="m-0 flex max-w-[48rem] items-start gap-1.5 text-[var(--text-soft)]">
            <span>{translate('keychain.intro')}</span>
            <InfoHint label={translate('keychain.aboutToggle')} widthClassName="w-[26rem]">
              <InfoHintPoints
                items={[
                  translate('keychain.aboutStorage'),
                  translate('keychain.aboutSync'),
                ]}
              />
            </InfoHint>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {/* 볼트별 묶음이 있으면 묶음 머리에 둔다. */}
          {/* 옆 버튼과 키를 맞춘다. */}
          {sections ? null : renderRemoveUnused(entries, null, 'md')}
          <Button variant="secondary" onClick={() => setGenerateOpen(true)}>
            Generate SSH Key
          </Button>
        </div>
      </div>

      {entries.length > 0 || teamEntries.length > 0 ? (
        <Input
          type="search"
          aria-label="Search saved credentials"
          placeholder="Search saved credentials"
          value={searchQuery}
          onChange={(event) => onSearchQueryChange(event.target.value)}
        />
      ) : null}

      {copyStatus ? (
        <div
          role={copyStatus.tone === 'danger' ? 'alert' : 'status'}
          className={
            copyStatus.tone === 'danger'
              ? 'rounded-[10px] border border-[color-mix(in_srgb,var(--danger-text)_24%,var(--border))] bg-[var(--danger-bg)] px-4 py-3 text-sm font-semibold text-[var(--danger-text)]'
              : 'rounded-[10px] border border-[color-mix(in_srgb,var(--success-text)_24%,var(--border))] bg-[var(--success-bg)] px-4 py-3 text-sm font-semibold text-[var(--success-text)]'
          }
        >
          {copyStatus.message}
        </div>
      ) : null}

      <PanelSection>
        {sections ? (
          <div className="flex flex-col gap-[1.4rem]">
            {sections.map((section) => (
              <section key={section.vaultId} className="flex flex-col gap-[0.9rem]">
                <VaultSectionHeader
                  team={section.team}
                  count={section.items.length}
                  addLabel={null}
                  // 다시 들어와야 하는 팀은 쓸 수 없다.
                  action={
                    section.blocked || section.readOnly
                      ? null
                      : renderRemoveUnused(
                          section.team ? (listsByTeamId[section.team.id] ?? []) : entries,
                          section.team,
                          'sm',
                        )
                  }
                  hint={
                    // 팀 것은 함께 쓴다 — 바꾸거나 지우면 멤버 모두에게 간다(후보 S1).
                    section.team ? (
                      <InfoHint label={translate('keychain.team.aboutToggle')} widthClassName="w-[24rem]">
                        <InfoHintPoints
                          items={[
                            translate('keychain.team.shared', { team: section.team.name }),
                            translate('keychain.team.changesReachAll'),
                          ]}
                        />
                      </InfoHint>
                    ) : undefined
                  }
                />
                {section.items.length > 0 ? (
                  section.items.map(renderEntry)
                ) : (
                  <VaultEmptyLine>
                    {translate(searchQuery.trim() ? 'keychain.empty.searchTitle' : 'keychain.empty.title')}
                  </VaultEmptyLine>
                )}
              </section>
            ))}
          </div>
        ) : entries.length === 0 ? (
          <EmptyState
            title={translate('keychain.empty.title')}
            description={translate('keychain.empty.description')}
          />
        ) : visibleEntries.length === 0 ? (
          <EmptyState
            title={translate('keychain.empty.searchTitle')}
            description={translate('keychain.empty.searchDescription')}
          />
        ) : (
          visibleEntries.map(renderEntry)
        )}
      </PanelSection>

      {generateOpen ? (
        <SshKeyGenerateDialog
          busy={generateBusy}
          error={generateError}
          onDismiss={closeGenerateDialog}
          onSubmit={async (input) => {
            setGenerateBusy(true);
            setGenerateError(null);
            setCopyStatus(null);
            try {
              const result = await onGenerateSshKey(input);
              setCopyStatus({
                tone: 'success',
                message: translate('keychain.keyCreated', { label: result.label }),
              });
              setGenerateOpen(false);
            } catch (error) {
              setGenerateError(
                error instanceof Error && error.message.trim()
                  ? error.message
                  : translate('keychain.keyCreateFailed'),
              );
            } finally {
              setGenerateBusy(false);
            }
          }}
        />
      ) : null}

      {installTarget ? (
        <DialogBackdrop onDismiss={closeInstallDialog}>
          <ModalShell role="dialog" aria-modal="true" aria-labelledby="install-ssh-key-title" size="lg">
            <ModalHeader className="block">
              <SectionLabel>SSH Key</SectionLabel>
              <h3 id="install-ssh-key-title">Install to Hosts</h3>
            </ModalHeader>
            <ModalBody className="grid gap-4">
              <label className="grid gap-2">
                <span className="text-sm font-semibold">Mode</span>
                <SelectField
                  value={installMode}
                  onChange={(event) =>
                    setInstallMode(event.target.value === 'installAndUse' ? 'installAndUse' : 'installOnly')
                  }
                >
                  <option value="installOnly">Install public key only</option>
                  <option value="installAndUse">Install and use this key</option>
                </SelectField>
              </label>
              {installTarget.privateKeyEncrypted && !installTarget.passphraseSaved ? (
                <label className="grid gap-2">
                  <span className="text-sm font-semibold">Key passphrase</span>
                  <Input
                    type="password"
                    value={installPassphrase}
                    onChange={(event) => setInstallPassphrase(event.target.value)}
                    placeholder="Required for encrypted private key"
                  />
                </label>
              ) : null}
              <div className="grid gap-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm font-semibold">Hosts</span>
                  <span className="text-sm text-[var(--text-soft)]">
                    {selectedInstallHostIds.length} selected
                  </span>
                </div>
                <Input
                  type="search"
                  aria-label="Search install hosts"
                  placeholder="Search hosts"
                  value={installHostSearchQuery}
                  onChange={(event) => setInstallHostSearchQuery(event.target.value)}
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    disabled={visibleInstallHosts.length === 0}
                    onClick={() =>
                      setSelectedInstallHostIds((current) => [
                        ...new Set([
                          ...current,
                          ...visibleInstallHosts.map((host) => host.id),
                        ]),
                      ])
                    }
                  >
                    Select visible
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={selectedInstallHostIds.length === 0}
                    onClick={() => setSelectedInstallHostIds([])}
                  >
                    Clear
                  </Button>
                </div>
                <div className="grid max-h-[18rem] gap-2 overflow-y-auto rounded-[10px] border border-[var(--border)] bg-[var(--surface-muted)] p-2">
                  {installableHosts.length === 0 ? (
                    <p className="m-0 rounded-[10px] border border-dashed border-[var(--border)] px-3 py-3 text-sm text-[var(--text-soft)]">
                      {translate('keychain.install.noHosts')}
                    </p>
                  ) : visibleInstallHosts.length === 0 ? (
                    <p className="m-0 rounded-[10px] border border-dashed border-[var(--border)] px-3 py-3 text-sm text-[var(--text-soft)]">
                      {translate('keychain.install.noResults')}
                    </p>
                  ) : (
                    visibleInstallHosts.map((host) => {
                      const checked = selectedInstallHostIds.includes(host.id);
                      return (
                        <label
                          key={host.id}
                          className={[
                            'grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-center gap-3 rounded-[10px] border px-3 py-2 text-sm transition-[border-color,background] duration-150',
                            checked
                              ? 'border-[color-mix(in_srgb,var(--accent-strong)_36%,var(--border))] bg-[color-mix(in_srgb,var(--accent-strong)_12%,var(--surface-elevated))]'
                              : 'border-[var(--border)] bg-[var(--surface-elevated)] hover:border-[color-mix(in_srgb,var(--accent-strong)_24%,var(--border))]',
                          ].join(' ')}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleInstallHost(host.id)}
                            className="h-4 w-4"
                          />
                          <span className="grid min-w-0 gap-1">
                            <strong className="truncate">{host.label}</strong>
                            <span className="truncate text-[var(--text-soft)]">
                              {isSshHostRecord(host)
                                ? `${host.username}@${host.hostname}:${host.port}`
                                : `EC2 · ${host.awsRegion} · ${host.awsInstanceId}`}
                            </span>
                          </span>
                        </label>
                      );
                    })
                  )}
                </div>
                {selectedInstallHosts.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {selectedInstallHosts.slice(0, 6).map((host) => (
                      <span
                        key={host.id}
                        className="rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] px-3 py-1 text-xs font-semibold text-[var(--text-soft)]"
                      >
                        {host.label}
                      </span>
                    ))}
                    {selectedInstallHosts.length > 6 ? (
                      <span className="rounded-full border border-[var(--border)] bg-[var(--surface-elevated)] px-3 py-1 text-xs font-semibold text-[var(--text-soft)]">
                        +{selectedInstallHosts.length - 6}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </div>
              {installingHostIds.map((hostId) => (
                <KeyInstallAuthCard key={hostId} hostId={hostId} />
              ))}
              {installError ? (
                <div role="alert" className="text-sm font-semibold text-[var(--danger-text)]">
                  {installError}
                </div>
              ) : null}
              {installResult ? (
                <div className="grid gap-2 rounded-[10px] border border-[var(--border)] p-3 text-sm">
                  {installResult.results.map((result) => (
                    <div key={result.hostId} className="flex justify-between gap-3">
                      <span>{result.hostLabel}</span>
                      <span className={result.status === 'failed' ? 'text-[var(--danger-text)]' : 'text-[var(--success-text)]'}>
                        {result.status === 'already-present'
                          ? 'already present'
                          : result.status === 'installed'
                            ? 'installed'
                            : result.message ?? 'failed'}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </ModalBody>
            <ModalFooter>
              <Button variant="secondary" disabled={installBusy} onClick={closeInstallDialog}>
                Close
              </Button>
              <Button
                variant="primary"
                disabled={
                  installBusy ||
                  selectedInstallHostIds.length === 0 ||
                  (installTarget.privateKeyEncrypted &&
                    !installTarget.passphraseSaved &&
                    installPassphrase.trim().length === 0)
                }
                onClick={async () => {
                  setInstallingHostIds(selectedInstallHostIds);
                  setInstallError(null);
                  setInstallResult(null);
                  try {
                    const result = await onInstallSshPublicKey({
                      secretRef: installTarget.secretRef,
                      hostIds: selectedInstallHostIds,
                      mode: installMode,
                      passphraseOverride:
                        installTarget.privateKeyEncrypted && !installTarget.passphraseSaved
                          ? installPassphrase
                          : undefined,
                    });
                    setInstallResult(result);
                  } catch (error) {
                    setInstallError(
                      error instanceof Error && error.message.trim()
                        ? error.message
                        : translate('keychain.install.failed'),
                    );
                  } finally {
                    setInstallingHostIds([]);
                  }
                }}
              >
                {installBusy ? translate('keychain.install.busy') : 'Install'}
              </Button>
            </ModalFooter>
          </ModalShell>
        </DialogBackdrop>
      ) : null}
    </div>
  );
}
