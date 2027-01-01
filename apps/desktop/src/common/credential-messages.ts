import type { CredentialField } from "@shared";

/** 자격증명에 빠진 필드 → 까닭을 알리는 글(번역 키). 화면과 메인이 같은 글을 쓴다. */
export const MISSING_FIELD_MESSAGES = {
  username: "secretEdit.validation.account",
  password: "secretEdit.validation.password",
  privateKeyPem: "secretEdit.validation.privateKey",
  certificateText: "secretEdit.validation.certificate",
} as const satisfies Record<CredentialField, string>;
