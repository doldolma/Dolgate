// 호스트와 그룹의 메모(Notes) — 사람과 AI 에이전트(MCP)가 함께 쓰는 Markdown 글 하나와, 그것을 고친 이력.
//
// 호스트·그룹 레코드 안에 둔다. 그래서 암호화·동기화·삭제를 따로 만들지 않는다. 대신 레코드는 고칠 때마다 통째로
// 동기화되므로, 이력에는 글 전체가 아니라 바뀐 부분만 두고 개수를 제한한다.

/** 메모 글의 최대 길이. */
export const MAX_NOTES_LENGTH = 10_000;
/** 함께 두는 이력의 최대 개수. 넘으면 오래된 것부터 버린다. */
export const MAX_NOTES_CHANGES = 20;

/** 누가 고쳤나. 에이전트면 그 이름, 사람이면 그 계정이다(계정 없이 쓰는 중이면 비어 있다). */
export interface NotesAuthor {
  agent?: string;
  userId?: string;
  email?: string;
}

/** 이력 하나: at 자리에 있던 글 was 가 다른 글(length 글자)로 바뀌었다. 새 글은 고친 뒤의 글에 들어 있다. */
export interface NotesChange extends NotesAuthor {
  time: string;
  at: number;
  was: string;
  length: number;
}

export interface NotesRecord {
  text: string;
  /** 사람이 켜거나 끈 에이전트 수정 허용. 읽을 때는 agentsMayEditNotes 로 본다. */
  agentEdit?: boolean;
  /** 최근 것부터. */
  history?: NotesChange[];
}

/** 화면에서 저장하는 것 — 준 것만 바꾼다. */
export interface NotesInput {
  text?: string;
  agentEdit?: boolean;
}

/** 에이전트가 고쳐도 되는가. 켜져 있는 것이 기본이다 — 사람이 끈 메모만 읽기만 하고, 메모가 아직 없으면 새로 써도 된다. */
export function agentsMayEditNotes(notes: NotesRecord | null | undefined): boolean {
  return notes?.agentEdit !== false;
}

/** 저장된 메모를 읽는다(모양이 틀리면 없는 것으로 본다). */
export function normalizeNotes(value: unknown): NotesRecord | undefined {
  const notes = value as NotesRecord | null | undefined;
  return typeof notes?.text === 'string' ? notes : undefined;
}

/**
 * 글을 바꾼 메모. 지금 글과 견줘 바뀐 부분을 이력에 남긴다 — 그 사이 다른 사람이나 에이전트가 고친 글을 덮어써도 그 글이
 * 이력에 남는다. 달라진 것이 없으면 받은 메모를 그대로 돌려준다.
 */
export function editNotes(
  notes: NotesRecord | null,
  text: string,
  by: NotesAuthor,
  time: string,
): NotesRecord | null {
  const was = notes?.text ?? '';
  const next = text.replace(/\r\n?/g, '\n').trimEnd();
  if (next === was) return notes;
  const shorter = Math.min(was.length, next.length);
  let at = 0;
  while (at < shorter && was[at] === next[at]) at += 1;
  let tail = 0;
  while (tail < shorter - at && was[was.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1;
  const change: NotesChange = {
    ...by,
    time,
    at,
    was: was.slice(at, was.length - tail),
    length: next.length - tail - at,
  };
  return { ...notes, text: next, history: [change, ...(notes?.history ?? [])].slice(0, MAX_NOTES_CHANGES) };
}

/** 이력의 index 번째(0 이 가장 최근) 수정이 있기 전의 글. */
export function notesTextBefore(notes: NotesRecord, index: number): string {
  return (notes.history ?? [])
    .slice(0, index + 1)
    .reduce(
      (text, change) => text.slice(0, change.at) + change.was + text.slice(change.at + change.length),
      notes.text,
    );
}

/** 다른 볼트나 파일로 옮겨 갈 메모 — 글만 간다. 이력과 에이전트 수정 허용은 그 자리의 것이다. */
export function portableNotes(notes: NotesRecord | null | undefined): NotesRecord | undefined {
  return notes?.text ? { text: notes.text } : undefined;
}
