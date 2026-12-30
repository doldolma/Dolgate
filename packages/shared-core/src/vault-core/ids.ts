import { randomBytes } from "@noble/ciphers/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";

/** 새 기록의 이름표 — 표준형 UUID(v4). */
export function newId(): string {
  return uuidOf(randomBytes(16));
}

/** 글에서 뽑은 이름표. 같은 글이면 늘 같다. */
export function idFrom(text: string): string {
  return uuidOf(sha256(utf8ToBytes(text)).slice(0, 16));
}

function uuidOf(bytes: Uint8Array): string {
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

/** 표준형 UUID 인가 — 서버는 이 모양의 이름표만 받는다. */
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}
