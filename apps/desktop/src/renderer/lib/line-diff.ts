/** 줄 하나 — 그대로(' ')이거나 더했거나('+') 뺐다('-'). */
export interface DiffLine {
  mark: ' ' | '+' | '-';
  text: string;
}

/** 두 글을 줄로 견준다(가장 긴 공통 줄을 남긴다). */
export function diffLines(before: string, after: string): DiffLine[] {
  const from = before ? before.split('\n') : [];
  const to = after ? after.split('\n') : [];
  // common[i][j]: from 의 i 번째부터와 to 의 j 번째부터가 함께 가진 줄 수.
  const common = Array.from({ length: from.length + 1 }, () => new Uint16Array(to.length + 1));
  for (let i = from.length - 1; i >= 0; i -= 1)
    for (let j = to.length - 1; j >= 0; j -= 1)
      common[i][j] =
        from[i] === to[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < from.length || j < to.length) {
    if (i < from.length && j < to.length && from[i] === to[j]) {
      lines.push({ mark: ' ', text: from[i] });
      i += 1;
      j += 1;
    } else if (j === to.length || (i < from.length && common[i + 1][j] >= common[i][j + 1])) {
      lines.push({ mark: '-', text: from[i] });
      i += 1;
    } else {
      lines.push({ mark: '+', text: to[j] });
      j += 1;
    }
  }
  return lines;
}

/** 바뀐 줄과 그 바로 앞뒤 한 줄만 — 떨어져 있는 덩어리마다 하나씩. */
export function changedHunks(lines: readonly DiffLine[]): DiffLine[][] {
  const changed = (index: number) => (lines[index]?.mark ?? ' ') !== ' ';
  const hunks: DiffLine[][] = [];
  let last = -2;
  lines.forEach((line, index) => {
    if (!changed(index - 1) && !changed(index) && !changed(index + 1)) return;
    if (index !== last + 1) hunks.push([]);
    hunks[hunks.length - 1].push(line);
    last = index;
  });
  return hunks;
}
