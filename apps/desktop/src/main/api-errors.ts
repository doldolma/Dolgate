import { extractApiErrorMessage, normalizeAuthInvalidErrorMessage } from "./auth-error-message";
import { t } from "./i18n";

/** 로그인이 만료됐거나 권한이 없다. */
export class SyncAuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncAuthenticationError";
  }
}

/** 다른 기기에서 볼트 키가 바뀌었다. */
export class SyncVaultDekMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SyncVaultDekMismatchError";
  }
}

export async function toApiErrorMessage(response: Response, fallback: string): Promise<string> {
  const contentType = response.headers.get('content-type') ?? '';
  const text = (await response.text()).trim();
  const looksLikeHtml =
    contentType.includes('text/html') ||
    text.startsWith('<!DOCTYPE html') ||
    text.startsWith('<html') ||
    text.includes('<body>');

  if (looksLikeHtml) {
    return t("sync.htmlResponse", { fallback, status: response.status });
  }

  const extracted = extractApiErrorMessage(text);
  const normalizedAuthMessage = extracted
    ? normalizeAuthInvalidErrorMessage({
        status: response.status,
        message: extracted,
      })
    : null;

  return normalizedAuthMessage || extracted || `${fallback} (${response.status})`;
}

export function isLikelyAuthError(response: Response, message: string): boolean {
  if (response.status === 401 || response.status === 403) {
    return true;
  }

  // 들어오는 오류 메시지를 판정하는 패턴이라 한국어 문구를 지우면 안 된다 — 예전
  // 메시지와 서버가 보내는 문구까지 잡아야 하므로 두 언어를 모두 유지한다.
  return /token is expired|invalid claims|unauthorized|forbidden|jwt|로그인이 필요합니다|sign-in is required|세션이 만료|session has expired/i.test(message);
}
