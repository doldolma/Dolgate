import { describe, expect, it } from 'vitest';
import {
  MAX_NOTES_CHANGES,
  editNotes,
  notesTextBefore,
  portableNotes,
  type NotesRecord,
} from '@shared';

const me = { userId: 'u1', email: 'me@example.com' };
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

/** 차례로 저장한 것처럼 글을 바꿔 나간다. */
const save = (texts: string[]) =>
  texts.reduce<NotesRecord | null>((notes, text, index) => editNotes(notes, text, me, at(index)), null)!;

describe('메모', () => {
  it('고칠 때마다 누가 언제 무엇을 바꿨는지 남기고, 어느 수정 전으로도 되돌릴 수 있다', () => {
    const texts = [
      '개인 NAS 서버.\n재시작하지 말 것.',
      '개인 NAS 서버.\n재시작하지 말 것.\n- RAM 10GB 🚀',
      '개인 NAS 서버.\n재시작하지 말 것.\n- RAM 10GB 🎉',
      '집 NAS.\n- RAM 10GB 🎉\n- CPU 4 Core',
      '',
      '처음부터 다시',
    ];
    const notes = save(texts);

    expect(notes.text).toBe('처음부터 다시');
    expect(notes.history).toHaveLength(texts.length);
    expect(notes.history![0]).toMatchObject({ ...me, time: at(5) });
    // 0 이 가장 최근 수정이다 — 그 전의 글은 끝에서 두 번째 글이다.
    for (let index = 0; index < texts.length; index += 1)
      expect(notesTextBefore(notes, index)).toBe(texts[texts.length - 2 - index] ?? '');
  });

  it('이력에는 글 전체가 아니라 바뀐 부분만 둔다', () => {
    const long = Array.from({ length: 200 }, (_, line) => `- ${line}번째 줄`).join('\n');
    const notes = save([long, `${long}\n- 마지막 줄`, long.replace('- 100번째 줄', '- 바꾼 줄')]);

    // 바꾼 줄부터 지운 마지막 줄까지가 한 덩어리다. 더하기만 한 수정은 지운 글이 없다.
    expect(notes.history![1]).toMatchObject({ was: '', at: long.length, length: '\n- 마지막 줄'.length });
    expect(notes.history![0].was.length).toBeLessThan(long.length);
  });

  it('이력은 최근 것부터 정해진 수만 두고, 남은 것은 모두 되돌릴 수 있다', () => {
    const texts = Array.from({ length: MAX_NOTES_CHANGES + 5 }, (_, index) => `글 ${index}`);
    const notes = save(texts);

    expect(notes.history).toHaveLength(MAX_NOTES_CHANGES);
    expect(notesTextBefore(notes, MAX_NOTES_CHANGES - 1)).toBe('글 4');
  });

  it('달라진 것이 없으면 메모를 바꾸지 않는다', () => {
    const notes = save(['같은 글']);

    expect(editNotes(notes, '같은 글', me, at(1))).toBe(notes);
    expect(editNotes(notes, '같은 글\r\n\n', me, at(1))).toBe(notes);
    expect(editNotes(null, '  \n', me, at(1))).toBeNull();
  });

  it('편집하는 사이 에이전트가 더한 글을 덮어써도 그 글이 이력에 남는다', () => {
    const opened = save(['재시작하지 말 것.']);
    const added = editNotes(opened, '재시작하지 말 것.\n- vmstat 없음', { agent: 'Claude Code' }, at(1));
    const saved = editNotes(added, '재시작은 물어보고 할 것.', me, at(2))!;

    expect(saved.text).toBe('재시작은 물어보고 할 것.');
    expect(notesTextBefore(saved, 0)).toBe('재시작하지 말 것.\n- vmstat 없음');
    expect(saved.history![1]).toMatchObject({ agent: 'Claude Code' });
  });

  it('에이전트 수정 허용은 글을 고쳐도 남고, 다른 곳으로 옮길 때는 글만 간다', () => {
    const notes = { ...save(['글']), agentEdit: false };

    expect(editNotes(notes, '고친 글', me, at(1))!.agentEdit).toBe(false);
    expect(portableNotes(notes)).toEqual({ text: '글' });
    expect(portableNotes({ text: '', agentEdit: false })).toBeUndefined();
    expect(portableNotes(undefined)).toBeUndefined();
  });
});
