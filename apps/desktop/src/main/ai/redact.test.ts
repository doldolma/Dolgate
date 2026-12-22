import { describe, expect, it } from "vitest";
import { redactSecrets } from "./redact";

describe("redactSecrets", () => {
  it.each([
    ["DB_PASSWORD=hunter2", "DB_PASSWORD=***"],
    ["MYSQL_ROOT_PASSWORD: hunter2", "MYSQL_ROOT_PASSWORD: ***"],
    ["export GITHUB_TOKEN=abc123def", "export GITHUB_TOKEN=***"],
    [
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG",
      "AWS_SECRET_ACCESS_KEY=***",
    ],
    ["PGPASSWORD=hunter2 psql -h db", "PGPASSWORD=*** psql -h db"],
    ["API_KEY=abc123", "API_KEY=***"],
    ["OPENAI_API_KEY='abc123'", "OPENAI_API_KEY='***'"],
    ['  "db_password": "hunter2",', '  "db_password": "***",'],
    ["spring.datasource.password=hunter2", "spring.datasource.password=***"],
    ["MYSQL_PWD=hunter2", "MYSQL_PWD=***"],
    ["Server=db;Uid=sa;Pwd=hunter2", "Server=db;Uid=sa;Pwd=***"],
    ["SMTP_PASS=hunter2", "SMTP_PASS=***"],
    ["CLIENT_SECRET=abcdef", "CLIENT_SECRET=***"],
    ["SECRET_KEY_BASE=abcdef", "SECRET_KEY_BASE=***"],
    ["VAULT_TOKEN=hvs.abcdef", "VAULT_TOKEN=***"],
    ["KEY_PASSPHRASE=correct-horse", "KEY_PASSPHRASE=***"],
    // 경계 없이도 잡는다 — 잘린 출력의 앞이 다른 글자여도 값이 새지 않는다.
    ["xxxxpassword=hunter2", "xxxxpassword=***"],
    // PWD 라도 값이 경로가 아니면 ODBC 접속 문자열의 비밀번호다.
    ["UID=sa;PWD=hunter2", "UID=sa;PWD=***"],
    [
      "Driver={ODBC Driver 18 for SQL Server};Server=db;UID=sa;PWD=hunter22;",
      "Driver={ODBC Driver 18 for SQL Server};Server=db;UID=sa;PWD=***",
    ],
    ["PWD=hunter22", "PWD=***"],
    ['"PWD": "hunter22"', '"PWD": "***"'],
    // 숫자 비밀번호도 가린다. 따옴표 없는 숫자 뒤의 JSON 구분자는 남긴다.
    ["DB_PASSWORD=123456", "DB_PASSWORD=***"],
    ['{"total_token": 1234}', '{"total_token": ***}'],
    // 페이지 커서가 아닌 토큰(STS 세션 토큰)은 가린다.
    ['{"SessionToken": "FQoGZXIvYXdzEJr"}', '{"SessionToken": "***"}'],
  ])("시크릿 키의 값을 가린다: %s", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });

  it.each([
    // 키가 시크릿 낱말로 끝나지 않으면 설정값이다.
    "MAX_TOKENS=4096",
    "max_tokens: 4096",
    "PASSWORD_MIN_LENGTH=8",
    "TOKEN_EXPIRES_IN=3600",
    "SECRETS_DIR=/run/secrets",
    "PASSWORD_STORE_DIR=/home/u/.password-store",
    // pass 는 키의 마지막 마디일 때만 — askpass 는 프로그램 경로, 홀로 쓰인 PASS 는 시험 결과다.
    "SSH_ASKPASS=/usr/lib/ssh/x11-ssh-askpass",
    "GIT_ASKPASS=/usr/bin/ksshaskpass",
    "BYPASS=enabled",
    "--- PASS: TestRedact (0.00s)",
    "PASS: 120 FAIL: 0",
    // 셸의 작업 폴더 변수는 경로다.
    "PWD=/home/u/project",
    "OLDPWD=/home/u",
    "declare -x PWD=/srv/app",
    "export PWD=/srv/app",
    // sudo 의 NOPASSWD 는 "비밀번호 없이" 다 — 가리면 에이전트가 무엇을 sudo 할 수 있는지 모른다.
    "    (ALL : ALL) NOPASSWD: ALL",
    "%wheel ALL=(ALL) NOPASSWD: /usr/bin/systemctl",
    // 참·거짓·빈 값은 설정이다.
    "use_token: true",
    "has_secret: false",
    "require_password: yes",
    '{"password": null}',
    "PASSWORD=none",
    // 페이지 커서다(AWS·Google·S3). 가리면 다음 페이지를 못 읽는다.
    '{"NextToken": "eyJhbGciOiJIUzI1NiJ9"}',
    '"nextPageToken": "CAoQAA"',
    "NextContinuationToken: 1ueGcxLPRx1Tr",
    // 3자보다 짧은 값은 예전처럼 둔다.
    "NO_PASSWORD=1",
    // 구분자가 없으면 키·값이 아니다.
    "PasswordAuthentication yes",
  ])("시크릿처럼 보이지만 아닌 것은 둔다: %s", (input) => {
    expect(redactSecrets(input)).toBe(input);
  });

  it("env 출력 여러 줄에서 시크릿만 가린다", () => {
    const env = [
      "HOME=/home/u",
      "PWD=/home/u",
      "DB_PASSWORD=hunter2",
      "MAX_TOKENS=4096",
      "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123",
    ].join("\n");
    expect(redactSecrets(env)).toBe(
      [
        "HOME=/home/u",
        "PWD=/home/u",
        "DB_PASSWORD=***",
        "MAX_TOKENS=4096",
        "GITHUB_TOKEN=***",
      ].join("\n"),
    );
  });

  it("예전 규칙(키 형식·URL·PEM·Bearer)은 그대로다", () => {
    expect(redactSecrets("password=hunter2 rest")).toBe("password=*** rest");
    expect(redactSecrets("token=hunter2")).toBe("token=***");
    expect(redactSecrets("postgres://app:hunter2@db/x")).toBe(
      "postgres://app:***@db/x",
    );
    expect(redactSecrets("Authorization: Bearer abc.def")).toBe(
      "Authorization: Bearer ***",
    );
    expect(redactSecrets("key AKIAIOSFODNN7EXAMPLE")).toBe(
      "key AWS_ACCESS_KEY_***",
    );
    expect(
      redactSecrets(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
      ),
    ).toBe("[REDACTED PRIVATE KEY]");
    expect(redactSecrets("mysql -p'hunter2'")).toBe("mysql -p'***'");
  });

  it("아주 긴 한 낱말에서도 금방 끝난다", () => {
    const blob = "a".repeat(200_000) + " DB_PASSWORD=hunter2";
    const started = performance.now();
    expect(redactSecrets(blob).endsWith("DB_PASSWORD=***")).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
