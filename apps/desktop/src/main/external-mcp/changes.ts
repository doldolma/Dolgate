// 데이터 작업이 무엇을 바꿨는지(로그와 활동에 보인다). 값은 사람이 읽을 글로 줄이고, 비밀값은 적지 않는다.

import { redactSecrets } from "../ai/redact";
import type { McpChange } from "../../common/external-mcp";

/** 한 작업에 적는 칸 수와 값 길이의 한도 — 로그 한 줄이 너무 커지지 않게. */
export const CHANGE_LIMIT = 40;
const VALUE_LIMIT = 240;

/** 칸 값을 보일 글로(빈 값은 null). */
export type FieldView = (value: unknown) => string | null;

function clip(text: string) {
  const masked = redactSecrets(text);
  return masked.length > VALUE_LIMIT ? masked.slice(0, VALUE_LIMIT - 1) + "…" : masked;
}

/** 값을 사람이 읽을 글로(비밀값처럼 보이는 것은 가린다). 빈 값은 null. */
export function textOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value.trim() === "" ? null : clip(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const parts = value.map(textOf).filter((part): part is string => part !== null);
    return parts.length ? clip(parts.join(", ")) : null;
  }
  return clip(JSON.stringify(value));
}

function same(a: unknown, b: unknown) {
  const empty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length);
  if (empty(a) && empty(b)) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 두 모양 사이에 바뀐 칸(만들 때는 before 가, 지울 때는 after 가 null). keys 를 주면 그 칸만 그 순서로 본다. views 는
 * 칸마다 보일 글(호스트 id → 이름 등), secrets 는 값을 적지 않고 바뀐 것만 적는 칸이다. 값은 다른데 보일 글이 같으면
 * (가려진 부분만 바뀌었다) 값 없이 바뀐 것만 적는다.
 */
export function changesOf(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  options: {
    keys?: readonly string[];
    views?: Record<string, FieldView>;
    secrets?: ReadonlySet<string>;
  } = {},
): McpChange[] {
  const keys =
    options.keys ?? [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])];
  const changes: McpChange[] = [];
  for (const field of keys) {
    if (changes.length >= CHANGE_LIMIT) break;
    const was = before?.[field];
    const now = after?.[field];
    if (same(was, now)) continue;
    if (options.secrets?.has(field)) {
      changes.push({ field, secret: true });
      continue;
    }
    const view = options.views?.[field] ?? textOf;
    const shownBefore = before ? view(was) : null;
    const shownAfter = after ? view(now) : null;
    if (shownBefore === shownAfter) {
      changes.push({ field, secret: true });
      continue;
    }
    changes.push({
      field,
      ...(shownBefore !== null ? { before: shownBefore } : {}),
      ...(shownAfter !== null ? { after: shownAfter } : {}),
    });
  }
  return changes;
}

/** 목록 칸 하나(지운 것들의 이름 등). 너무 길면 줄인다. 없으면 빈 배열. */
export function listChange(field: string, names: readonly string[], side: "before" | "after"): McpChange[] {
  const shown = textOf(names);
  return shown === null ? [] : [{ field, [side]: shown }];
}
