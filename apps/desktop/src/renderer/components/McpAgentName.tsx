import { AppWindow, Bot, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { describeMcpAgent } from "../../common/mcp-name";
import { cn } from "../lib/cn";
import { McpBadge } from "./McpBadge";

/**
 * 프로그램 이름. 서명은 알아봤지만 그 제품이 설치되는 위치가 아닌 곳에서 실행됐으면 이름 옆에 그렇다고
 * 붙인다 — 키 끝의 "/unrecognized-path" 나 "disclaimer" 같은 내부 이름을 그대로 보이지 않는다. 앞에는 일반
 * 아이콘을 둔다: Dolgate 가 아는 AI 프로그램은 로봇, 그 밖의 프로그램은 창 모양(제품 로고는 쓰지 않는다).
 *
 * compact: 폭이 정해진 좁은 칸. 이름이 넘치면 …로 줄이고, 확인되지 않은 위치는 글자 대신 주의 아이콘으로 표시한다(글자는
 * 툴팁과 스크린 리더에). 배지를 그대로 두면 칸 끝에서 잘린다.
 */
export function McpAgentName({
  agentKey,
  className,
  compact = false,
}: {
  agentKey: string;
  className?: string;
  compact?: boolean;
}) {
  const { t: translate } = useTranslation();
  const agent = describeMcpAgent(agentKey);
  const unverified = translate("mcp.agent.unverified");
  return (
    <span
      className={cn("inline-flex min-w-0 items-center gap-[0.4rem]", className)}
    >
      {agent.known ? (
        <Bot
          aria-hidden="true"
          data-agent-icon="known"
          className="h-[0.95rem] w-[0.95rem] shrink-0 text-[var(--text-soft)]"
        />
      ) : (
        <AppWindow
          aria-hidden="true"
          data-agent-icon="program"
          className="h-[0.95rem] w-[0.95rem] shrink-0 text-[var(--text-soft)]"
        />
      )}
      <span
        className={cn("min-w-0", compact ? "truncate" : "break-all")}
        title={compact ? agent.name : undefined}
      >
        {agent.name}
      </span>
      {!agent.unverified ? null : compact ? (
        <span
          className="shrink-0 text-[var(--warning-text)]"
          title={unverified}
        >
          <TriangleAlert
            aria-hidden="true"
            className="h-[0.95rem] w-[0.95rem]"
          />
          <span className="sr-only">{unverified}</span>
        </span>
      ) : (
        // 상태 배지에 주의 색이 없어 색만 바꿔 쓴다.
        <McpBadge
          tone="neutral"
          className="border-[color-mix(in_srgb,var(--warning-text)_26%,var(--border))] bg-[var(--warning-bg)] text-[0.68rem] text-[var(--warning-text)]"
        >
          {unverified}
        </McpBadge>
      )}
    </span>
  );
}
