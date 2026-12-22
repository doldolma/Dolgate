// inspect_command 출력 등 원격 호스트에서 온 텍스트를 모델(egress)로 보내기 전 흔한 시크릿을 가린다.
// MCP run_command 출력과 실패 문구에도 쓴다.
// 정규식 기반이라 완벽하지 않다(방어적 심층방어). 렌더러 lib/ai-context-redact.ts 및 main
// provider-errors.ts 의 redact 패턴과 동일 계열 — 잘 알려진 키 형식 + 자격증명 대입/URL/PEM 위주.

// key=value / key: value 의 시크릿류 키. 키 앞 경계는 보지 않는다 — 환경 변수처럼 앞에 다른 말이 붙은
// 키(DB_PASSWORD, PGPASSWORD, MYSQL_ROOT_PASSWORD, GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY, API_KEY)도 가린다.
// 대신 키가 시크릿 낱말로 끝나야 한다(바로 뒤에 구분자). MAX_TOKENS·PASSWORD_MIN_LENGTH·TOKEN_EXPIRES_IN
// 처럼 뒤에 말이 더 붙은 것은 설정값이라 둔다. pass 는 키의 마지막 마디일 때만(DB_PASS, smtp.pass) — 홀로
// 쓰인 PASS(go test 의 "--- PASS: TestX")·BYPASS·ASKPASS 는 아니다. no 가 붙은 NOPASSWD(sudo -l·sudoers)·
// nopassword 는 "비밀번호 없이" 라는 설정이고, NextToken·nextPageToken·ContinuationToken 은 페이지 커서다 —
// 가리면 에이전트가 sudo 규칙을 못 보고 다음 페이지를 못 읽는다. 값이 3자보다 짧으면 두는 것은 예전 그대로다.
const SECRET_ASSIGNMENT =
  /(aws_secret_access_key|secret[_-]?key[_-]?base|(?<!no)password|(?<!no)passwd|passphrase|(?<=[_.-])pass|pwd|secret[_-]?key|private[_-]?key|access[_-]?key|api[_-]?key|auth[_-]?token|secret|(?<!next[_-]?(?:page[_-]?)?|continuation[_-]?)token)(["']?\s*[=:]\s*["']?)([^\s"']{3,})/gi;

// 참·거짓·빈 값은 시크릿이 아니라 설정이다(use_token: true, has_secret: false, password: null). 따옴표 없는
// 값은 뒤의 JSON 구분자까지 붙어 온다.
const LITERAL_VALUE = /^(?:true|false|yes|no|on|off|null|nil|none)[,;)\]}]*$/i;
// 숫자 값은 가린다(숫자 비밀번호·PIN 이 있다). 뒤에 붙은 구분자는 숫자의 일부가 아니라 남긴다 —
// {"total_token": 1234} 가 {"total_token": *** 로 깨지지 않게.
const NUMBER_VALUE = /^\d+([,;)\]}]+)$/;

/** offset 바로 앞에 붙은 낱말(영문·숫자·밑줄). */
function wordBefore(text: string, offset: number) {
  let start = offset;
  while (start > 0 && /\w/.test(text[start - 1])) start--;
  return text.slice(start, offset);
}

function hideAssignment(
  match: string,
  key: string,
  separator: string,
  value: string,
  offset: number,
  text: string,
) {
  // 셸의 작업 폴더 변수 PWD·OLDPWD 는 경로라 둔다(env 출력마다 있다). 값이 경로가 아니면 ODBC 접속
  // 문자열(UID=sa;PWD=…)의 비밀번호다. MYSQL_PWD·db_pwd 는 비밀번호다.
  if (
    key === "PWD" &&
    value.startsWith("/") &&
    ["", "OLD"].includes(wordBefore(text, offset))
  )
    return match;
  if (LITERAL_VALUE.test(value)) return match;
  return key + separator + "***" + (NUMBER_VALUE.exec(value)?.[1] ?? "");
}

export function redactSecrets(text: string): string {
  if (!text) {
    return text;
  }
  return (
    text
      // PEM 개인키 블록 전체 (여러 줄, 가장 먼저).
      .replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
        "[REDACTED PRIVATE KEY]",
      )
      // URL 인라인 자격증명: scheme://user:pass@host → 비밀번호만 가림.
      .replace(/\b([a-z][a-z0-9+.\-]*:\/\/)([^\s:@/]+):[^\s@/]+@/gi, "$1$2:***@")
      // OpenAI / Anthropic 키.
      .replace(/\bsk-(?:ant-)?[A-Za-z0-9_\-]{6,}/g, "sk-***")
      // AWS access key id.
      .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "AWS_ACCESS_KEY_***")
      // GitHub 토큰.
      .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "ghp_***")
      // Google API 키.
      .replace(/\bAIza[A-Za-z0-9_\-]{20,}\b/g, "AIza***")
      // Slack 토큰.
      .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "xox***")
      // Authorization: Bearer <token>.
      .replace(/\bBearer\s+[A-Za-z0-9._\-]+/gi, "Bearer ***")
      // x-api-key 헤더.
      .replace(/\bx-api-key\b(["'\s:=]+)\S+/gi, "x-api-key$1***")
      // DB CLI 등 따옴표 붙은 -p'비밀번호'.
      .replace(/(\s-p)(['"])[^'"]+\2/g, "$1$2***$2")
      // key=value / key: value (시크릿류 키만) — 키·구분자는 두고 값만 가림.
      .replace(SECRET_ASSIGNMENT, hideAssignment)
  );
}
