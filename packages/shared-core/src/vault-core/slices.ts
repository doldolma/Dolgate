/** 한 번에 이만큼 풀거나 잠갔으면 화면에 양보한다. */
const SLICE_MS = 50;

/** 하나씩 하다가 오래 걸리면 화면에 양보한다 — 폰은 큰 볼트를 처음 풀 때 수십 초가 걸린다. */
export async function inSlices<T, R>(items: readonly T[], run: (item: T) => R): Promise<R[]> {
  const results: R[] = [];
  let started = Date.now();
  for (const item of items) {
    results.push(run(item));
    if (Date.now() - started >= SLICE_MS) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      started = Date.now();
    }
  }
  return results;
}
