// 호스트와 그룹의 메모(Notes) — 사람과 AI 에이전트(MCP)가 함께 쓰는 Markdown 글 하나.
//
// 호스트·그룹 레코드 안에 둔다. 그래서 암호화·동기화·삭제를 따로 만들지 않는다. 고친 이력은 다른 필드와 함께 볼트 이력에
// 남는다(vault-changes.ts).

/** 메모 글의 최대 길이. */
export const MAX_NOTES_LENGTH = 10_000;

export interface NotesRecord {
  text: string;
  /** 사람이 켜거나 끈 에이전트 수정 허용. 읽을 때는 agentsMayEditNotes 로 본다. */
  agentEdit?: boolean;
}

/** 화면에서 저장하는 것 — 준 것만 바꾼다. */
export interface NotesInput {
  text?: string;
  agentEdit?: boolean;
  /** 이력에서 복원한 글이다 — 이력에도 복원으로 남는다. */
  restore?: true;
}

/** 에이전트가 고쳐도 되는가. 켜져 있는 것이 기본이다 — 사람이 끈 메모만 읽기만 하고, 메모가 아직 없으면 새로 써도 된다. */
export function agentsMayEditNotes(notes: NotesRecord | null | undefined): boolean {
  return notes?.agentEdit !== false;
}

/** 저장된 메모를 읽는다(모양이 틀리면 없는 것으로 본다). */
export function normalizeNotes(value: unknown): NotesRecord | undefined {
  const notes = value as NotesRecord | null | undefined;
  return typeof notes?.text === 'string'
    ? { text: notes.text, ...(typeof notes.agentEdit === 'boolean' ? { agentEdit: notes.agentEdit } : {}) }
    : undefined;
}

/** 글을 바꾼 메모. 달라진 것이 없으면 받은 메모를 그대로 돌려준다. */
export function editNotes(notes: NotesRecord | null, text: string): NotesRecord | null {
  const next = text.replace(/\r\n?/g, '\n').trimEnd();
  return next === (notes?.text ?? '') ? notes : { ...notes, text: next };
}

/** 다른 볼트나 파일로 옮겨 갈 메모 — 글만 간다. 에이전트 수정 허용은 그 자리의 것이다. */
export function portableNotes(notes: NotesRecord | null | undefined): NotesRecord | undefined {
  return notes?.text ? { text: notes.text } : undefined;
}
