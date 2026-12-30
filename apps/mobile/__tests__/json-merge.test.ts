import { mergeJson } from '@dolssh/shared-core/src/vault-core/json-merge';
import { MERGE_PROPERTIES } from '@dolssh/shared-core/src/vault-core/json-merge.random.test-support';
import {
  MERGE_CASES,
  SEQUENCES,
} from '@dolssh/shared-core/src/vault-core/json-merge.test-support';
import {
  RECORD_SAMPLES,
  SAMPLE_CHECKS,
} from '@dolssh/shared-core/src/vault-core/record-samples.test-support';

// 공용 코드의 json-merge.test.ts 와 같은 것을 폰의 빌드(React Native 의 Babel 설정)로 돌린다. 자료와 성질은 공용 코드에 있다.

describe.each(MERGE_CASES)('JSON 병합 — $group', ({ cases }) => {
  it.each(cases.map(item => [item.name, item] as const))(
    '%s',
    (_name, { base, before, after, want, options }) => {
      const merged = mergeJson(base, before, after, {
        prefer: 'mine',
        ...options,
      });
      expect(JSON.stringify(merged)).toBe(JSON.stringify(want));
    },
  );
});

describe('JSON 병합 — 이어진 수정', () => {
  it.each(SEQUENCES.map(item => [item.name, item] as const))(
    '%s',
    (_name, { run, want }) => {
      expect(JSON.stringify(run())).toBe(JSON.stringify(want));
    },
  );
});

describe.each(SAMPLE_CHECKS)('JSON 병합 — 실제 기록: $name', ({ run }) => {
  it.each(RECORD_SAMPLES.map(item => [item.name, item] as const))(
    '%s',
    (_name, { record, rules }) => {
      expect(run(record, rules)).toBeGreaterThan(0);
    },
  );
});

describe('JSON 병합 — 무작위', () => {
  it.each(MERGE_PROPERTIES.map(item => [item.name, item] as const))(
    '%s',
    (_name, { check }) => {
      for (let seed = 1; seed <= 10_000; seed += 1) {
        check(seed);
      }
    },
    120_000,
  );
});
