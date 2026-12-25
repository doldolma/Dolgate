import { describe, expect, it } from 'vitest';
import { editNotes, normalizeNotes, portableNotes } from '@shared';

describe('메모', () => {
  it('달라진 것이 없으면 메모를 바꾸지 않는다', () => {
    const notes = editNotes(null, '같은 글')!;

    expect(notes).toEqual({ text: '같은 글' });
    expect(editNotes(notes, '같은 글')).toBe(notes);
    expect(editNotes(notes, '같은 글\r\n\n')).toBe(notes);
    expect(editNotes(null, '  \n')).toBeNull();
  });

  it('에이전트 수정 허용은 글을 고쳐도 남고, 다른 곳으로 옮길 때는 글만 간다', () => {
    const notes = { text: '글', agentEdit: false };

    expect(editNotes(notes, '고친 글')).toEqual({ text: '고친 글', agentEdit: false });
    expect(portableNotes(notes)).toEqual({ text: '글' });
    expect(portableNotes({ text: '', agentEdit: false })).toBeUndefined();
    expect(portableNotes(undefined)).toBeUndefined();
  });

  it('저장된 메모에서 글과 스위치만 읽는다', () => {
    expect(normalizeNotes({ text: '글', agentEdit: false, history: [{ was: '옛 글' }] })).toEqual({ text: '글', agentEdit: false });
    expect(normalizeNotes({ text: 1 })).toBeUndefined();
    expect(normalizeNotes(null)).toBeUndefined();
  });
});
