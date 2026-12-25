/**
 * 동기화 레코드에 쓰는 시각 — candidate, 단 last 보다 늦지 않으면 last 의 1ms 뒤. last 가 없거나 읽을 수 없으면 candidate
 * 그대로다.
 *
 * 레코드는 레코드마다 "나중에 쓴 쪽"이 이긴다(서버도 앱의 받기도). 그런데 시각은 쓴 기기의 시계다. 다른 기기의 시계가 빠르면
 * 그 기기가 막 고친 레코드의 시각이 이 기기의 '지금'보다 뒤라서, 이 기기가 고치거나 지운 것이 "옛것"이 되어 서버가 받지 않고
 * 다음 받기에서 덮인다. 그래서 고치거나 지울 때는 그 레코드의 마지막 시각보다 뒤로 적는다. 데스크톱·폰, 개인·팀 볼트가 같은
 * 규칙을 쓴다.
 */
export function writeTimeAfter(candidate: string, last: string | null | undefined): string {
  const lastMs = last ? Date.parse(last) : Number.NaN;
  if (!Number.isFinite(lastMs)) {
    return candidate;
  }
  const candidateMs = Date.parse(candidate);
  return Number.isFinite(candidateMs) && candidateMs > lastMs ? candidate : new Date(lastMs + 1).toISOString();
}

/**
 * 시각(updatedAt)을 빼고 내용이 같은가. 없는 칸·null·빈 목록은 같다 — 옛 버전이 만든 레코드에는 뒤에 생긴 칸이 없다.
 *
 * 내용이 그대로인 저장은 시각도 그대로 둔다. 시각이 뒤로 가면 바뀐 것이 없는데도 올라가고, 그사이 다른 기기가 고친 것을 이긴다.
 */
export function sameRecordContent(left: object, right: object): boolean {
  return contentOf(left) === contentOf(right);
}

function contentOf(record: object): string {
  return JSON.stringify({ ...record, updatedAt: undefined }, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return value;
    }
    const filled = Object.entries(value).filter(
      ([, item]) => item !== null && item !== undefined && !(Array.isArray(item) && item.length === 0),
    );
    return Object.fromEntries(filled.sort(([a], [b]) => (a < b ? -1 : 1)));
  });
}
