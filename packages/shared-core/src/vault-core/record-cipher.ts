/*
 * 기록 하나를 잠그고 푼다. 서버는 이 글자만 보고 안은 못 본다. 데스크톱과 폰, 개인과 팀이 같은 모양을 쓴다 — 이미 나간 앱이 읽는
 * 모양이라 바꿀 수 없다.
 */
import { gcm } from "@noble/ciphers/aes.js";
import { randomBytes, utf8ToBytes } from "@noble/ciphers/utils.js";
import { base64ToBytes, bytesToBase64 } from "../base64";

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** 이 열쇠로 풀 수 없다 — 다른 기기에서 동기화 암호를 바꿨거나 데이터가 깨졌다. */
export class RecordCipherError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "RecordCipherError";
  }
}

export function sealRecord(value: unknown, keyBase64: string): string {
  const iv = randomBytes(IV_BYTES);
  const sealed = gcm(base64ToBytes(keyBase64), iv).encrypt(utf8ToBytes(JSON.stringify(value)));
  const split = sealed.length - TAG_BYTES;
  return JSON.stringify({
    v: 1,
    iv: bytesToBase64(iv),
    tag: bytesToBase64(sealed.subarray(split)),
    ciphertext: bytesToBase64(sealed.subarray(0, split)),
  });
}

export function openRecord(payload: string, keyBase64: string): unknown {
  try {
    const { iv, tag, ciphertext } = JSON.parse(payload) as Record<"iv" | "tag" | "ciphertext", string>;
    const body = base64ToBytes(ciphertext);
    const sealed = new Uint8Array(body.length + TAG_BYTES);
    sealed.set(body);
    sealed.set(base64ToBytes(tag), body.length);
    return JSON.parse(new TextDecoder().decode(gcm(base64ToBytes(keyBase64), base64ToBytes(iv)).decrypt(sealed)));
  } catch (error) {
    throw new RecordCipherError(error);
  }
}

/** 같은 암호문인지 알아볼 앞부분 — 잠글 때마다 새로 뽑는 iv 가 여기 든다. 같으면 다시 풀지 않는다. */
export function cipherMark(payload: string): string {
  return payload.slice(0, 48);
}
