import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../lib/cn';
import type { VaultSectionTeam } from '../../lib/vault-groups';
import { IconButton, SearchableSelect, ToggleSwitch, Tooltip } from '../../ui';
import { Info, Plus, User, Users } from '../../ui/icons';

/**
 * 볼트 표시 — 개인은 사람, 팀은 사람들 선 아이콘. 사이드바의 폴더 아이콘과 같은 결이다.
 *
 * 볼트가 섞여 보이는 곳(사이드바 볼트 줄·섞인 목록의 위치·Vault 고르기)에만 단다. 이름이 바로 옆에 있는 곳(묶음 머리·
 * 편집 창 칩·팀 화면)에는 달지 않는다. 색은 둘레 글자를 따른다.
 */
export function VaultMark({
  kind,
  size = 'sm',
  className,
}: {
  kind: 'personal' | 'team';
  size?: 'xs' | 'sm';
  className?: string;
}) {
  const Icon = kind === 'team' ? Users : User;
  return (
    <Icon
      aria-hidden="true"
      className={cn('shrink-0', size === 'xs' ? 'h-[0.8rem] w-[0.8rem]' : 'h-[1.05rem] w-[1.05rem]', className)}
    />
  );
}

/** 팀 표시와 팀 이름(작게) — 볼트가 섞인 기록에서 그 줄이 어느 팀 것인지. 오른쪽 최근 로그와 Logs 가 같은 것을 쓴다. */
export function TeamNameTag({ name, className }: { name: string; className?: string }) {
  return (
    <span
      data-team-tag={name}
      className={cn('inline-flex min-w-0 items-center gap-[0.25rem] text-[0.72rem] font-normal text-[var(--text-soft)]', className)}
    >
      <VaultMark kind="team" size="xs" />
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
}

/** 만들 곳으로 고를 수 있는 볼트. 팀이 아니면 개인이다. */
export interface VaultChoice {
  id: string;
  team: VaultSectionTeam | null;
}

/** "어느 볼트에" 고르는 칸 — 새 호스트 서랍과 가져오기 창이 같은 것을 쓴다. */
export function VaultSelect({
  choices,
  value,
  onChange,
  disabled,
  className,
}: {
  choices: VaultChoice[];
  value: string;
  onChange: (vaultId: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const { t: translate } = useTranslation();
  return (
    <SearchableSelect
      ariaLabel={translate('hostDrawer.vault')}
      placeholder={translate('hostDrawer.vault')}
      searchable={false}
      value={value}
      options={choices.map((choice) => ({
        value: choice.id,
        label: choice.team?.name ?? translate('sidebar.personalVault'),
        icon: <VaultMark kind={choice.team ? 'team' : 'personal'} className="text-[var(--text-soft)]" />,
      }))}
      onChange={onChange}
      disabled={disabled}
      className={className}
    />
  );
}

/**
 * 팀으로 보낼 때 '비밀번호·SSH 키 N개도 함께 공유'(기본 켬) — 볼트 사이 복사와 가져오기가 같은 것을 쓴다. 끄면 팀에는
 * 넣지 않고 내 것은 내 자격 증명에 둔다(ⓘ 가 그렇게 말한다).
 */
export function ShareSecretsToggle({
  count,
  checked,
  onChange,
  disabled,
}: {
  count: number;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const { t: translate } = useTranslation();
  const label = translate('teams.copy.shareSecrets', { count });
  return (
    <ToggleSwitch
      checked={checked}
      aria-label={label}
      disabled={disabled}
      label={
        <span className="inline-flex items-center gap-[0.3rem]">
          {label}
          <Tooltip label={translate('teams.copy.shareSecretsHint')} multiline>
            <Info className="h-4 w-4 text-[var(--text-soft)]" aria-hidden />
          </Tooltip>
        </span>
      }
      onClick={() => onChange(!checked)}
    />
  );
}

/** 편집 창 머리에 붙는 "어느 볼트에" 칩(후보 N2). 이름만 — 표시는 달지 않는다. */
export function VaultChip({ team }: { team: VaultSectionTeam | null }) {
  const { t: translate } = useTranslation();
  return (
    <span
      data-vault-chip={team?.id ?? 'personal'}
      className="inline-flex min-h-[1.85rem] items-center rounded-[8px] border border-[var(--border)] bg-[color-mix(in_srgb,var(--surface-muted)_94%,transparent_6%)] px-[0.6rem] py-[0.2rem] align-middle text-[0.82rem] font-semibold text-[var(--text-soft)]"
    >
      {team?.name ?? translate('sidebar.personalVault')}
    </span>
  );
}

interface VaultSectionHeaderProps {
  team: VaultSectionTeam | null;
  count: number;
  /** + 의 이름(툴팁·스크린리더). null 이면(막힌 팀, 만들 것이 없는 목록) + 를 그리지 않는다. */
  addLabel: string | null;
  onAdd?: () => void;
  /** 개수 옆 ⓘ — 그 묶음에만 해당하는 설명(팀 Saved Credentials 의 "멤버 모두에게" 등). */
  hint?: ReactNode;
  /** 오른쪽, + 앞에 두는 그 볼트의 일(Saved Credentials 의 "사용하지 않는 것 삭제" 등). */
  action?: ReactNode;
}

/** 볼트별 목록의 묶음 머리(후보 L2) — 이름·개수, 오른쪽 + 가 그 볼트에 만든다. */
export function VaultSectionHeader({ team, count, addLabel, onAdd, hint, action }: VaultSectionHeaderProps) {
  const { t: translate } = useTranslation();
  return (
    <div data-vault-section={team?.id ?? 'personal'} className="flex items-center justify-between gap-4">
      <span className="inline-flex min-w-0 items-center gap-2">
        <strong className="truncate text-[0.95rem] text-[var(--text)]">
          {team?.name ?? translate('sidebar.personalVault')}
        </strong>
        <span className="text-[0.82rem] text-[var(--text-soft)]">{count}</span>
        {hint}
      </span>
      {action || (addLabel && onAdd) ? (
        <span className="inline-flex shrink-0 items-center gap-2">
          {action}
          {addLabel && onAdd ? (
            <Tooltip label={addLabel}>
              <IconButton size="sm" aria-label={addLabel} onClick={onAdd}>
                <Plus className="h-4 w-4" aria-hidden />
              </IconButton>
            </Tooltip>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

/** 빈 볼트의 점선 한 줄(L2e). EmptyState 와 같은 테두리. */
export function VaultEmptyLine({ children }: { children: string }) {
  return (
    <div className="rounded-[12px] border border-dashed border-[color-mix(in_srgb,var(--accent-strong)_22%,var(--border)_78%)] bg-[color-mix(in_srgb,var(--surface-muted)_94%,transparent_6%)] px-[0.9rem] py-[0.9rem] text-[0.9rem] text-[var(--text-soft)] shadow-none">
      {children}
    </div>
  );
}
