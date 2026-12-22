import { AppWindow, Bot } from "lucide-react";
import { useTranslation } from "react-i18next";
import { describeMcpAgent } from "../../common/mcp-name";
import { cn } from "../lib/cn";
import { McpBadge } from "./McpBadge";

/**
 * 프로그램 이름. 서명은 알아봤지만 그 제품이 설치되는 위치가 아닌 곳에서 실행됐으면 이름 옆에 그렇다고
 * 붙인다 — 키 끝의 "/unrecognized-path" 나 "disclaimer" 같은 내부 이름을 그대로 보이지 않는다. 앞에는 일반
 * 아이콘을 둔다: Dolgate 가 아는 AI 프로그램은 로봇, 그 밖의 프로그램은 창 모양(제품 로고는 쓰지 않는다).
 */
export function McpAgentName({
  agentKey,
  className,
}: {
  agentKey: string;
  className?: string;
}) {
  const { t: translate } = useTranslation();
  const agent = describeMcpAgent(agentKey);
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
      <span className="min-w-0 break-all">{agent.name}</span>
      {agent.unverified ? (
        // 상태 배지에 주의 색이 없어 색만 바꿔 쓴다.
        <McpBadge
          tone="neutral"
          className="border-[color-mix(in_srgb,var(--warning-text)_26%,var(--border))] bg-[var(--warning-bg)] text-[0.68rem] text-[var(--warning-text)]"
        >
          {translate("mcp.agent.unverified")}
        </McpBadge>
      ) : null}
    </span>
  );
}
