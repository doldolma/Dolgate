// 팀 기록 따라가기 — 화면은 맨 위 한 쪽을 한 번 받고, 보이는 동안 새 줄만(after) 받아 앞에 붙인다. 녹화 상태는 진행 중인
// 것만 다시 묻는다. 받는 일은 화면마다 따로다.

interface Sequenced {
  /** 서버가 팀마다 매기는 순번 — 받은 차례로 커진다. */
  seq: number;
}

/** after 로 받은 새 줄(오래된 것부터)을 최신부터인 한 벌 앞에 붙이고 limit 줄로 자른다. 이미 있는 순번은 빼고 붙인다. */
export function prependNewerActivity<T extends Sequenced>(newestFirst: readonly T[], ascending: readonly T[], limit: number): T[] {
  const known = new Set(newestFirst.map((item) => item.seq));
  const fresh = ascending.filter((item) => !known.has(item.seq)).sort((left, right) => right.seq - left.seq);
  return [...fresh, ...newestFirst].slice(0, limit);
}

/** after 로 받은 답이 한 쪽을 꽉 채웠다 — 그 뒤에 더 있을 수 있으니 맨 위 한 쪽을 다시 받는다(오래 안 봤을 때). */
export function activityFollowHasGap(received: number, limit: number): boolean {
  return received >= limit;
}

/** 다시 물어도 바뀌지 않는 녹화 상태(끝났거나 지워짐). 진행 중이거나 아직 서버에 없는 녹화는 다시 묻는다. */
export function isTeamReplaySettled(status: { state: string } | undefined): boolean {
  return status !== undefined && status.state !== "live";
}
