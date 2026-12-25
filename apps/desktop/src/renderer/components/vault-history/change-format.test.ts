import i18next from 'i18next';
import { describe, expect, it } from 'vitest';
import type { VaultChangeItem } from '@shared';
import {
  formatChangeAuthor,
  formatChangeItemLabel,
  formatChangeSubject,
  formatChangeTitle,
  formatFieldName,
  formatFieldValues,
  hasFinalConsonant,
} from './change-format';

const ko = i18next.getFixedT('ko') as unknown as (key: string, params?: Record<string, unknown>) => string;
const en = i18next.getFixedT('en') as unknown as (key: string, params?: Record<string, unknown>) => string;

function item(kind: VaultChangeItem['kind'], label: string | null, deleted = true): VaultChangeItem {
  return { kind, recordId: `${kind}:${label}`, label, deleted, currentLabel: null, fields: [] };
}

const title = (items: VaultChangeItem[], translate: typeof ko, language: string, isRestore = false) =>
  formatChangeTitle({ items, isRestore }, translate, language);

describe('vault change titles', () => {
  it('reads like the activity cards, picking Korean particles by the last sound', () => {
    expect(title([item('hosts', 'web-1'), item('hosts', 'web-2')], ko, 'ko')).toBe(
      '호스트 2개를 삭제했습니다.',
    );
    expect(
      title([item('groups', 'Staging'), item('hosts', 'stg-api'), item('hosts', 'stg-worker')], ko, 'ko'),
    ).toBe('Staging 그룹과 호스트 2개를 삭제했습니다.');
    expect(title([item('hosts', 'legacy-db'), item('secrets', 'legacy-db')], ko, 'ko')).toBe(
      'legacy-db 호스트와 비밀번호를 삭제했습니다.',
    );
    expect(title([item('hosts', 'bastion', false)], ko, 'ko')).toBe('bastion 호스트를 수정했습니다.');
    expect(title([item('snippets', 'deploy', false)], ko, 'ko')).toBe('deploy 스니펫을 수정했습니다.');
    expect(title([item('tailnets', 'corp', false)], ko, 'ko')).toBe('corp tailnet을 수정했습니다.');
    expect(title([item('workspaces', 'Ops', false)], ko, 'ko')).toBe('Ops Workspace를 수정했습니다.');
  });

  it('says both when one push edited some and deleted others, and counts what it cannot name', () => {
    expect(
      title([item('hosts', 'a', false), item('hosts', 'b', false), item('groups', 'Old')], ko, 'ko'),
    ).toBe('호스트 2개를 수정하고 Old 그룹을 삭제했습니다.');
    expect(title([item('hosts', null)], ko, 'ko')).toBe('호스트 1개를 삭제했습니다.');
    expect(
      formatChangeSubject([item('groups', 'A'), item('hosts', 'h'), item('secrets', 's'), item('snippets', 'x')], ko, 'ko'),
    ).toBe('A 그룹, h 호스트, s 비밀번호와 x 스니펫');
  });

  it('says restored for a restore, whether it brought items back or undid edits', () => {
    const items = [item('hosts', 'legacy-db', false), item('secrets', 'legacy-db', false)];
    expect(title(items, ko, 'ko', true)).toBe('legacy-db 호스트와 비밀번호를 복원했습니다.');
    expect(title(items, en, 'en', true)).toBe('Restored the legacy-db host and password.');
  });

  it('writes English with articles and plurals', () => {
    expect(title([item('hosts', 'db'), item('secrets', 'db')], en, 'en')).toBe(
      'Deleted the db host and password.',
    );
    expect(title([item('groups', 'Staging'), item('hosts', 'a'), item('hosts', 'b')], en, 'en')).toBe(
      'Deleted the Staging group and 2 hosts.',
    );
    expect(title([item('hosts', 'a', false), item('portForwards', 'pf')], en, 'en')).toBe(
      'Edited the a host and deleted the pf port forward.',
    );
  });

  it('names a password by its host and marks what it cannot open', () => {
    expect(formatChangeItemLabel({ kind: 'secrets', label: 'legacy-db' }, ko)).toBe('legacy-db 비밀번호');
    expect(formatChangeItemLabel({ kind: 'hosts', label: 'web' }, ko)).toBe('web');
    expect(formatChangeItemLabel({ kind: 'hosts', label: null }, ko)).toBe('(열 수 없음)');
  });

  it('hears final consonants in Hangul, digits and the English nouns the titles use', () => {
    expect(['그룹', '스니펫', '포워딩', 'AWS 프로필', '3', 'tailnet'].map(hasFinalConsonant)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(['호스트', '비밀번호', '2개', '2', 'Workspace', 'DNS 덮어쓰기'].map(hasFinalConsonant)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});

describe('바뀐 필드', () => {
  it('필드 이름은 상세 화면과 같은 말을 쓰고, 모르는 필드는 이름 그대로 보인다', () => {
    expect(['port', 'hostname', 'secretRef', 'env', 'startupCommand', 'somethingNew'].map((name) => formatFieldName(name, ko))).toEqual([
      'Port',
      'IP / Host',
      'Credential',
      '환경 변수',
      '시작 명령',
      'somethingNew',
    ]);
  });

  it('비운 값은 없음, 켜고 끄는 값은 사용 여부, 테마는 이름으로 보이고, 값이 오지 않은 필드는 null 이다', () => {
    expect(formatFieldValues({ name: 'groupName', was: null, now: 'prod' }, ko)).toEqual({ was: '없음', now: 'prod' });
    expect(formatFieldValues({ name: 'useMosh', was: null, now: true }, ko)).toEqual({ was: '사용 안 함', now: '사용' });
    expect(formatFieldValues({ name: 'authType', was: 'password', now: 'agent' }, ko)).toEqual({ was: 'password', now: 'SSH Agent' });
    expect(formatFieldValues({ name: 'env' }, ko)).toBeNull();
  });

  it('사람은 나이거나 다른 팀원의 이메일, 에이전트는 그 이름이다. 개인 볼트에서 사람은 늘 나다', () => {
    const sora = { userId: 'sora', email: 'sora@acme.dev' };
    expect(formatChangeAuthor({ agent: 'Codex' }, undefined, ko)).toBe('Codex');
    expect(formatChangeAuthor(sora, undefined, ko)).toBe('나');
    expect(formatChangeAuthor(sora, 'sora', ko)).toBe('나');
    expect(formatChangeAuthor(sora, 'me', ko)).toBe('sora@acme.dev');
    expect(formatChangeAuthor({}, 'me', ko)).toBe('나');
  });
});
