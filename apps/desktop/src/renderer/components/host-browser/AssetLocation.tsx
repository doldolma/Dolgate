import { VaultMark } from '../teams/VaultMark';

/** 섞인 목록에서 항목이 든 팀. 개인 것이거나 볼트가 섞이지 않은 목록이면 null 이다. */
export interface AssetTeam {
  id: string;
  name: string;
}

function joinGroupPath(group: string | null): string | null {
  return group ? group.split('/').join(' / ') : null;
}

/**
 * 카드 아래 줄의 위치(K2). 팀 것이면 "[팀 표시] 팀 이름 / 그룹" — 목록 머리(Acme Infra / Prod)와 같은 문법이다.
 * 개인 것은 지금처럼 그룹만.
 */
export function CardLocation({
  team,
  group,
  ungroupedLabel,
}: {
  team: AssetTeam | null;
  group: string | null;
  ungroupedLabel: string;
}) {
  const path = joinGroupPath(group);
  if (!team) {
    return <span className="min-w-0 flex-1 truncate">{path ?? ungroupedLabel}</span>;
  }
  return (
    <span className="flex min-w-0 flex-1 items-center gap-[0.35rem]">
      <VaultMark kind="team" size="xs" />
      <span className="min-w-0 truncate">{path ? `${team.name} / ${path}` : team.name}</span>
    </span>
  );
}

/**
 * 표 그룹 칸의 위치. 카드 아래 줄과 같다 — 팀 것이면 "[팀 표시] 팀 이름 / 그룹", 개인 것은 그룹만. 팀 이름을
 * 툴팁으로만 두면 개인과 팀에 같은 이름·같은 그룹의 호스트가 있을 때 어느 쪽인지 읽히지 않는다.
 */
export function TableLocation({
  team,
  group,
  ungroupedLabel,
}: {
  team: AssetTeam | null;
  group: string | null;
  ungroupedLabel: string;
}) {
  const path = joinGroupPath(group);
  if (!team) {
    return <span className="min-w-0 truncate text-[var(--text-soft)]">{path ?? ungroupedLabel}</span>;
  }
  return (
    <span className="flex min-w-0 items-center gap-[0.35rem] text-[var(--text-soft)]">
      <VaultMark kind="team" size="xs" />
      <span className="min-w-0 truncate">{path ? `${team.name} / ${path}` : team.name}</span>
    </span>
  );
}
