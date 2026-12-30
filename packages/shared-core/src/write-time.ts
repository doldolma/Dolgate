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
