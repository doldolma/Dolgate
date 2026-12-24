import { describe, expect, it } from "vitest";
import type { TerminalTab } from "@shared";
import { t } from "../../i18n";
import { resolveConnectionFailurePresentation } from "../../store/utils";
import {
  canReadHostMetrics,
  isConptyHostedTab,
  resolveAwsFailureNotice,
  resolveConnectionOverlayMessage,
  resolveConnectionOverlayTitle,
  resolveTailnetFailureGuidance,
  resolveTailnetLoginRejectedGuidance,
  resolveTailnetPhaseMessage,
  shouldShowSessionOverlay,
  cleanSshFailureReason,
  describeAwsTransport,
} from "./terminalSessionHelpers";

function createErrorTab(overrides: Partial<TerminalTab> = {}): TerminalTab {
  return {
    sessionId: "session-1",
    title: "nas",
    source: "host",
    status: "error",
    hostId: "host-1",
    shellKind: "ssh",
    errorMessage:
      "Error invoking remote method 'known-hosts:probe-host': Error: dial failed: dial tcp 192.168.1.201:22: connect: network is unreachable",
    connectionProgress: {
      stage: "connecting",
      message:
        "dial failed: dial tcp 192.168.1.201:22: connect: network is unreachable",
      blockingKind: "none",
      retryable: true,
    },
    hasReceivedOutput: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastEventAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as TerminalTab;
}

describe("shouldShowSessionOverlay", () => {
  it("folds the overlay once the server banner is on the terminal", () => {
    // 배너가 찍힌 시점엔 이 오버레이가 추적하는 것이 모두 끝나 있다(tailnet·TCP·키 교환·호스트 키).
    // 남은 것은 서버가 사람을 기다리는 일뿐인데, 카드가 덮으면 정작 그 안내를 가린다.
    const tab = createErrorTab({
      status: "connecting",
      errorMessage: undefined,
      serverBannerShown: true,
    });

    expect(shouldShowSessionOverlay(tab, null)).toBe(false);
  });

  it("still shows the overlay when the attempt failed after the banner", () => {
    const tab = createErrorTab({ serverBannerShown: true });

    expect(shouldShowSessionOverlay(tab, null)).toBe(true);
  });

  it("shows the overlay while connecting without a banner", () => {
    const tab = createErrorTab({ status: "connecting", errorMessage: undefined });

    expect(shouldShowSessionOverlay(tab, null)).toBe(true);
  });
});

describe("terminalSessionHelpers connection error presentation", () => {
  it("uses friendly connection failure copy for terminal error overlays", () => {
    const tab = createErrorTab();

    expect(resolveConnectionOverlayTitle(tab)).toBe("Connection Failed");
    expect(resolveConnectionOverlayMessage(tab)).toBe(
      "192.168.1.201:22에 연결할 수 없습니다. 현재 네트워크에서 해당 호스트로 가는 경로가 없습니다.",
    );
  });

  it("uses friendly AWS SSM exit copy for terminal error overlays", () => {
    const tab = createErrorTab({
      errorMessage: "AWS SSM session exited with code 254",
      connectionProgress: {
        stage: "connecting",
        message: "AWS SSM session exited with code 254",
        blockingKind: "none",
        retryable: true,
      },
    });

    expect(resolveConnectionOverlayMessage(tab)).toBe(
      "AWS SSM 세션이 종료되었습니다. (code 254)",
    );
  });

  // 브라우저 대기 문구가 실패 화면에 남으면, "로그인을 마쳐 주세요" 라고 하면서 실패로 앉아 있는
  // 화면이 된다 — 실패 이유가 그 문구에 덮여서 무엇이 잘못됐는지 알 수 없다.
  it("실패하면 브라우저 대기 문구 대신 실패 이유를 보여준다", () => {
    const tab = createErrorTab({
    errorMessage: "tailnet: could not reach the host through the tailnet",
    connectionProgress: {
      stage: "tailnet-connecting",
      message: "basket 브라우저에서 로그인을 마쳐 주세요.",
      blockingKind: "browser",
      retryable: true,
    },
  });

  expect(resolveConnectionOverlayMessage(tab)).not.toBe(
    "basket 브라우저에서 로그인을 마쳐 주세요.",
  );
  expect(resolveConnectionOverlayMessage(tab)).toBe(
    resolveConnectionFailurePresentation(tab.errorMessage as string).message,
  );
});

  it("keeps blocking progress messages for credential retry prompts", () => {
    const tab = createErrorTab({
      errorMessage: "permission denied",
      connectionProgress: {
        stage: "awaiting-credentials",
        message: "nas 인증 정보를 다시 확인해 주세요.",
        blockingKind: "dialog",
        retryable: true,
      },
    });

    expect(resolveConnectionOverlayMessage(tab)).toBe(
      "nas 인증 정보를 다시 확인해 주세요.",
    );
  });
});

// 만료는 Tailscale 계층이 판정해 알려 준 것만 온다. 여기서 정하는 것은 "무엇이 일어났고 무엇이
// 필요한가" 뿐이다 — 복구 동작은 코어가 하므로 화면이 대신 결정하지 않는다.
describe("resolveTailnetFailureGuidance", () => {
  it("브라우저 로그인 tailnet 은 인증부터 다시 진행한다고 말한다", () => {
    const guidance = resolveTailnetFailureGuidance(false);

    expect(guidance.message).toContain(t("connectFailure.tailnetExpired"));
    expect(guidance.message).toContain(t("connectFailure.tailnetReauthHint"));
  });

  // 만료는 키가 살아 있으면 다시 시도해서 풀린다. 안 풀릴 때 할 일이 새 키라는 것까지 말해야 한다.
  it("auth key tailnet 에는 안 되면 새 키를 넣으라고 말한다", () => {
    const guidance = resolveTailnetFailureGuidance(true);

    expect(guidance.message).toContain(t("connectFailure.tailnetAuthKeyHint"));
    expect(guidance.message).not.toContain(t("connectFailure.tailnetReauthHint"));
  });

  // 설정을 아직 못 읽었으면 브라우저 경로로 떨어진다 — 그쪽이 기본이다.
  it("인증 방식을 모르면 브라우저 경로로 떨어진다", () => {
    expect(resolveTailnetFailureGuidance(null).message).toContain(
      t("connectFailure.tailnetReauthHint"),
    );
  });
});

// 거부는 만료와 다른 사건이다 — 유효했던 등록이 수명을 다한 것이 아니라 애초에 받아들여지지
// 않은 것이다(없는 auth key). 만료라고 말하면 사용자는 멀쩡한 키를 의심하러 간다.
describe("resolveTailnetLoginRejectedGuidance", () => {
  // 키를 쓰는 네트워크에서 거부된 것은 로그인이 아니라 그 키다. 다시 시도해도 같은 답이라 새 키를 넣으라고만 한다.
  it("auth key tailnet 에는 키가 거부됐으니 새 키를 넣으라고만 한다", () => {
    expect(resolveTailnetLoginRejectedGuidance(true).message).toBe(
      t("connectFailure.tailnetAuthKeyRejected"),
    );
  });

  it("브라우저 로그인 tailnet 에는 로그인이 거부됐고 다시 시도하면 된다고 한다", () => {
    expect(resolveTailnetLoginRejectedGuidance(false).message).toBe(
      [
        t("connectFailure.tailnetLoginRejected"),
        t("connectFailure.tailnetReauthHint"),
      ].join("\n"),
    );
  });
});

// 진행 문구를 시도를 시작한 세션에만 흘리면, 나머지 화면은 "연결하는 중" 만 보다가 갑자기
// 브라우저가 뜬다. 공유 상태에서 직접 만들어야 누가 시작했는지와 무관하게 같은 말을 한다.
describe("resolveTailnetPhaseMessage", () => {
  it("무엇을 기다리는지 단계별로 말한다", () => {
    expect(resolveTailnetPhaseMessage("회사망", { state: "starting" })).toBe(
      t("connectProgress.tailnetConnecting", { label: "회사망" }),
    );
    expect(
      resolveTailnetPhaseMessage("회사망", {
        state: "needsAuth",
        authUrl: "https://login.example",
      }),
    ).toBe(t("connectProgress.tailnetNeedsAuth", { label: "회사망" }));
    expect(resolveTailnetPhaseMessage("회사망", { state: "needsApproval" })).toBe(
      t("connectProgress.tailnetNeedsApproval", { label: "회사망" }),
    );
  });

  // 링크가 오기까지 몇 초 걸린다. 그동안 "로그인하세요" 라고 하면 누를 것을 찾다가 없다는 것만
  // 확인하게 된다.
  it("링크가 아직 없으면 링크를 받는 중이라고 한다", () => {
    expect(resolveTailnetPhaseMessage("회사망", { state: "needsAuth" })).toBe(
      t("connectProgress.tailnetPreparingAuth", { label: "회사망" }),
    );
  });

  it("auth key 를 쓰면 키를 확인하는 중이라고 한다", () => {
    expect(
      resolveTailnetPhaseMessage("회사망", { state: "needsAuth", usesAuthKey: true }),
    ).toBe(t("connectProgress.tailnetCheckingAuthKey", { label: "회사망" }));
  });

  // 붙어 있으면 tailnet 이 할 말이 없다. 여기서 문구를 내면 세션 자신의 진행을 덮어버린다.
  it("붙어 있거나 상태를 모르면 아무 말도 하지 않는다", () => {
    expect(resolveTailnetPhaseMessage("회사망", { state: "running" })).toBeNull();
    expect(resolveTailnetPhaseMessage("회사망", { state: "stopped" })).toBeNull();
    expect(resolveTailnetPhaseMessage("회사망", undefined)).toBeNull();
  });
});

describe("resolveAwsFailureNotice", () => {
  it("판정된 실패가 없으면 아무것도 얹지 않는다", () => {
    expect(
      resolveAwsFailureNotice({ reasonCode: null, errorMessage: "boom" }),
    ).toBeNull();
    expect(
      resolveAwsFailureNotice({
        reasonCode: "not-managed-instance",
        errorMessage: "",
      }),
    ).toBeNull();
  });

  // 문구가 "무엇을 하라" 를 말하지 않던 실패다 — 조치 줄이 새로 붙는다.
  it("조치가 없던 실패에는 할 일을 붙인다", () => {
    const notice = resolveAwsFailureNotice({
      reasonCode: "not-managed-instance",
      errorMessage: "[SSM 상태 확인] 인스턴스가 SSM 관리 대상으로 확인되지 않습니다.",
    });
    expect(notice?.title).toBe(t("awsDiagnostic.title.notManagedInstance"));
    expect(notice?.action).toBe(t("awsDiagnostic.action.notManagedInstance"));
  });

  // 권한 거부는 실패 문구가 이미 액션 이름까지 말한다 — 같은 말을 두 번 하면 둘 다 안 읽힌다.
  it("실패 문구가 이미 같은 액션을 말했으면 조치 줄을 접는다", () => {
    const notice = resolveAwsFailureNotice({
      reasonCode: "ssm-access-denied",
      errorMessage:
        "[SSM 터널 열기] User: arn:aws:sts::123456789012:assumed-role/DevRole/dolma is not authorized to perform: ssm:StartSession on resource: arn:aws:ec2:ap-northeast-2:123456789012:instance/i-0abc",
    });
    expect(notice?.title).toBe(t("awsDiagnostic.title.ssmAccessDenied"));
    expect(notice?.action).toBeNull();
  });

  // 같은 코드라도 문구가 액션 이름을 말하지 않았으면(단계로 판정된 경우) 조치 줄이 그것을 말한다.
  it("문구가 액션을 말하지 않았으면 조치 줄로 알려 준다", () => {
    const notice = resolveAwsFailureNotice({
      reasonCode: "ssm-access-denied",
      errorMessage: "[SSM 터널 열기] AccessDeniedException",
    });
    expect(notice?.action).toContain("ssm:StartSession");
  });
});

/**
 * 지표는 대화형 PTY 가 아니라 보조 채널에서 읽는다 — 답은 늘 "그 채널이 사는 기계" 다.
 */
describe("canReadHostMetrics", () => {
  const connected = { source: "host", status: "connected" } as const;

  it("붙어 있는 원격·로컬 세션은 읽는다", () => {
    expect(canReadHostMetrics(connected)).toBe(true);
    expect(canReadHostMetrics({ source: "local", status: "connected" })).toBe(true);
  });

  /**
   * ECS exec 탭은 `호스트 · 서비스 · 컨테이너` 라는 이름을 **앱이** 붙여 만든 것인데,
   * 전송은 로컬이라 보조 채널도 이 기계다. 사용자가 아무 데도 가지 않았는데 탭 이름과
   * 자원 섹션이 서로 다른 기계를 가리키게 된다.
   */
  it("ECS exec 은 읽지 않는다 — 탭 이름이 가리키는 곳과 다른 기계가 나온다", () => {
    expect(
      canReadHostMetrics({
        source: "local",
        status: "connected",
        shellKind: "aws-ecs-exec",
      }),
    ).toBe(false);
  });

  // 로컬 터미널에서 사용자가 직접 ssh 로 옮겨간 것은 다르다 — 앱은 그 탭을 여전히 로컬
  // 터미널이라고 부르고 있고, 이 기계를 보여주는 것이 맞는 답이다.
  it("로컬 셸은 셸 종류와 무관하게 읽는다", () => {
    for (const shellKind of ["pwsh", "powershell", "cmd", "zsh", "shell"]) {
      expect(canReadHostMetrics({ source: "local", status: "connected", shellKind })).toBe(
        true,
      );
    }
  });

  it("붙지 않았거나 tmux pane 이면 읽지 않는다", () => {
    expect(canReadHostMetrics({ ...connected, status: "connecting" })).toBe(false);
    expect(canReadHostMetrics({ ...connected, tmux: { paneId: "%0" } })).toBe(false);
    expect(canReadHostMetrics(null)).toBe(false);
    expect(canReadHostMetrics({ source: "serial", status: "connected" })).toBe(false);
  });
});

/**
 * ConPTY 를 거치는 탭에만 xterm 의 windowsPty 와 리사이즈 뒤 블록 맞추기를 건다. 원격 PTY 를 쓰는
 * 세션에 걸면 행이 늘 때 스크롤백을 내리지 않는 등, 필요 없는 ConPTY 용 처리가 끼어든다.
 */
describe("isConptyHostedTab", () => {
  it("Windows 의 로컬 셸은 ConPTY 를 거친다", () => {
    for (const shellKind of [undefined, "pwsh", "powershell", "cmd"]) {
      expect(isConptyHostedTab({ source: "local", shellKind }, true)).toBe(true);
    }
  });

  // source 는 'local' 이지만 코어가 SSM 데이터 채널에 직접 붙는다.
  it("ECS exec 탭은 ConPTY 를 거치지 않는다", () => {
    expect(isConptyHostedTab({ source: "local", shellKind: "aws-ecs-exec" }, true)).toBe(false);
  });

  it("원격 세션과 Windows 가 아닌 로컬 셸은 해당 없다", () => {
    expect(isConptyHostedTab({ source: "host", shellKind: "ssh" }, true)).toBe(false);
    expect(isConptyHostedTab({ source: "local", shellKind: "zsh" }, false)).toBe(false);
    expect(isConptyHostedTab(null, true)).toBe(false);
  });
});

// 코어는 x/crypto/ssh 의 접두사 위에 자기 접두사를 한 번 더 얹는다. 원문은 재연결 판정이 보므로
// 그대로 두고, 사람에게 보여 줄 때만 벗긴다.
describe("cleanSshFailureReason", () => {
  it("strips the doubled handshake prefixes and keeps the tail", () => {
    expect(
      cleanSshFailureReason(
        "ssh handshake failed: ssh: handshake failed: ssh: unable to authenticate, attempted methods [none publickey], no supported methods remain",
      ),
    ).toBe("ssh: unable to authenticate, attempted methods [none publickey], no supported methods remain");
  });

  it("returns the original when there is nothing to strip", () => {
    expect(cleanSshFailureReason("sshd unreachable")).toBe("sshd unreachable");
    // 접두사만 있고 뒤가 비면 원문을 그대로 준다 — 빈 이유를 보여 주는 것보다 낫다.
    expect(cleanSshFailureReason("ssh handshake failed:")).toBe("ssh handshake failed:");
  });
});

// 전송 정보는 두 자리에 나눠 쓴다: 물러난 사건은 토스트 한 번, "지금 어느 길인가" 는 칩 툴팁.
describe("describeAwsTransport", () => {
  const translate = (key: string, options?: Record<string, string>) =>
    options ? `${key}:${JSON.stringify(options)}` : key;

  it("says nothing for sessions that are not EC2", () => {
    expect(describeAwsTransport(undefined, translate)).toEqual({ toast: null, tooltip: null });
    expect(describeAwsTransport({ awsTransport: undefined }, translate)).toEqual({
      toast: null,
      tooltip: null,
    });
  });

  it("describes SSH over SSM in the tooltip only — nothing happened worth a toast", () => {
    expect(describeAwsTransport({ awsTransport: "ssh-over-ssm" }, translate)).toEqual({
      toast: null,
      tooltip: "sessionPane.awsTransportSshOverSsm",
    });
  });

  it("a Windows instance is an SSM shell from the start — no fallback toast", () => {
    expect(describeAwsTransport({ awsTransport: "ssm-shell" }, translate)).toEqual({
      toast: null,
      tooltip: "sessionPane.awsTransportSsmShell",
    });
  });

  it("a fallback gets one toast and a tooltip with the cleaned reason", () => {
    const result = describeAwsTransport(
      {
        awsTransport: "ssm-shell",
        awsFallback: {
          reason: "ssh handshake failed: ssh: handshake failed: ssh: unable to authenticate",
          remembered: false,
          unverifiedUsername: null,
        },
      },
      translate,
    );
    expect(result.toast).toBe("sessionPane.awsFallbackToast");
    expect(result.tooltip).toBe(
      [
        "sessionPane.awsTransportSsmShell",
        'sessionPane.awsFallbackReason:{"reason":"ssh: unable to authenticate"}',
      ].join("\n"),
    );
  });

  it("names the remembered skip and the unverified username when they apply", () => {
    const result = describeAwsTransport(
      {
        awsTransport: "ssm-shell",
        awsFallback: { reason: "sshd unreachable", remembered: true, unverifiedUsername: "ec2-user" },
      },
      translate,
    );
    expect(result.toast).toBe("sessionPane.awsFallbackRememberedToast");
    expect(result.tooltip).toContain('sessionPane.awsFallbackUnverifiedUser:{"username":"ec2-user"}');
  });
});

