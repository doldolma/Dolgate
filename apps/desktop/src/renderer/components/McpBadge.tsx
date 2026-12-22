// MCP 화면의 상태 표시. 앱의 상태 배지(StatusBadge)를 목록 줄에 들어가게 작게 쓴다.
//
// 상태마다 어떤 색을 쓰는지는 여기 한곳에서 정한다 — 화면마다 따로 만들면 같은 뜻이 다른 색이 되고, 어떤 것은
// 다크 테마에서 배경에 묻힌다. 사용자를 기다리는 것은 강조색, 실패·차단·충돌은 위험색, 완료·허용·등록은
// 성공색, 나머지는 중립이다.

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { McpSettings } from "../../common/external-mcp";
import { cn } from "../lib/cn";
import { detectRendererPlatform } from "../store/utils/settings";
import { Badge, StatusBadge, type StatusBadgeTone } from "../ui";

export function McpBadge({
  tone,
  className,
  children,
}: {
  tone: StatusBadgeTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <StatusBadge
      tone={tone}
      className={cn(
        "min-h-0 whitespace-nowrap px-2 py-[0.1rem] text-xs",
        className,
      )}
    >
      {children}
    </StatusBadge>
  );
}

/** 작업 상태(McpRow.state). */
export function jobTone(state: string): StatusBadgeTone {
  if (state === "waiting_auth") return "starting";
  if (state === "failed" || state === "unknown") return "error";
  if (state === "succeeded") return "running";
  return "neutral";
}

export type McpAgentState = "pending" | "blocked" | "automatic" | "allowed";

/** 프로그램 권한. */
export function agentTone(state: McpAgentState): StatusBadgeTone {
  if (state === "pending") return "starting";
  if (state === "blocked") return "error";
  return "running";
}

/** 클라이언트 등록 상태. */
export function setupTone(
  client: McpSettings["clients"][number],
): StatusBadgeTone {
  if (client.error || client.state === "conflict" || client.state === "repair")
    return "error";
  if (client.state === "registered") return "running";
  return "neutral";
}

/**
 * MCP 화면 제목 옆의 "실험적" 표시. Windows·Linux 지원은 실험적으로 먼저 낸다 — macOS 에는 붙이지 않는다.
 * 사용자를 기다리는 것이 아니라 중립색이다(강조색이면 목록의 "승인 대기" 와 같아 보인다).
 */
export function McpExperimentalBadge() {
  const { t: translate } = useTranslation();
  if (detectRendererPlatform() === "darwin") return null;
  return (
    <Badge
      tone="neutral"
      className="min-h-0 whitespace-nowrap px-2 py-[0.1rem] text-xs"
    >
      {translate("mcp.experimental")}
    </Badge>
  );
}
