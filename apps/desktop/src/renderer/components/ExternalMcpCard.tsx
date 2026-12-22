// 홈의 MCP 화면. 맨 위에 한 줄짜리 MCP 서버 카드(켜고 끄기)를 두고, 켜져 있으면 그 아래를 탭 세 개로 나눈다 —
// 에이전트 연결(앱 등록과 에이전트 허용, 처음 보이는 탭) · 호스트 권한 · 활동. 탭마다 화면 전체 폭을 쓴다(예전에는
// 오른쪽 열이 고정돼 아래 카드가 잘렸다). 사용자를 기다리는 것(허용 대기·연결 확인 대기)은 그 탭에 배지로 보인다.
//
// 홈이 숨어도(터미널 탭을 보는 동안) 이 화면은 붙어 있다. 그동안은 변경 알림을 받지 않는다(active).
// 활동의 호스트 거르기와 고른 탭은 mcp-state 가 들고 있어, 알림·제목 표시줄로 들어올 때 미리 바꿔 둘 수 있다.

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { McpAction, McpSettings } from "../../common/external-mcp";
import {
  mcpSettings,
  readMcpSummary,
  subscribeMcp,
} from "../services/desktop/external-mcp";
import { cn } from "../lib/cn";
import { Button, Card, InfoHint, InfoHintPoints, StatusBadge } from "../ui";
import { McpAgentsTab } from "./McpAgentsTab";
import { McpBadge } from "./McpBadge";
import { McpHostAccessTab, type McpHostVault } from "./McpHostAccessTab";
import { McpSetupTab } from "./McpSetupTab";
import { McpTabs } from "./McpTabs";
import {
  showMcpView,
  useMcpSummary,
  useMcpView,
  type McpTab,
} from "./mcp-state";

const NO_VAULTS: readonly McpHostVault[] = [];

export function ExternalMcpCard({
  active = true,
  vaults = NO_VAULTS,
}: {
  active?: boolean;
  /** 호스트 권한 탭에 보일 볼트(개인과 팀). */
  vaults?: readonly McpHostVault[];
}) {
  const { t: translate } = useTranslation();
  const { tab } = useMcpView();
  const summary = useMcpSummary(active);
  const [data, setData] = useState<McpSettings | null>(null);
  const [failed, setFailed] = useState<"read" | "change" | null>(null);
  // 읽기는 나중에 보낸 요청의 답만 쓴다. 화면을 떠나면 늘려 늦게 온 답을 버린다. 사용자 조작(허용·등록·경로
  // 선택 등)의 답은 그 뒤에 나간 읽기보다 앞선다 — 경로 선택은 대화상자를 기다리는 동안 나간 읽기가 먼저
  // 돌아오는데, 그 읽기는 조작 전 상태다. 조작끼리는 마지막 것만 쓴다.
  const sequence = useRef(0);
  const lastAction = useRef(0);
  const send = useCallback(async (action: McpAction) => {
    const mine = ++sequence.current;
    const user = action.type !== "read";
    if (user) lastAction.current = mine;
    try {
      const next = await mcpSettings(action);
      if (user ? mine !== lastAction.current : mine !== sequence.current)
        return;
      // 이 답보다 먼저 나간 읽기가 늦게 와 덮어쓰지 않게 한다.
      if (user) sequence.current++;
      setData(next ?? null);
      setFailed(null);
    } catch {
      // 바꾸기 실패는 뒤따른 읽기가 있어도 알린다.
      if (action.type !== "read") setFailed("change");
      else if (mine === sequence.current) setFailed("read");
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    const refresh = () => void send({ type: "read" });
    refresh();
    const off = subscribeMcp(refresh);
    return () => {
      off?.();
      sequence.current++;
    };
  }, [active, send]);

  const toggle = async () => {
    if (!data) return;
    if (data.enabled) {
      // 끄면 진행 중인 작업이 모두 멈춘다. 몇 개인지 메인에 물어 보여 준다.
      const current = await readMcpSummary().catch(() => null);
      const count = current ? current.running + current.waiting.length : 0;
      if (
        count > 0 &&
        !window.confirm(translate("mcp.card.disableConfirm", { count }))
      )
        return;
    }
    await send({ type: "enable", enabled: !data.enabled });
  };

  if (!data)
    return failed ? (
      <p role="alert" className="m-0 text-[var(--danger-text)]">
        {translate("mcp.card.readFailed")}
      </p>
    ) : null;
  const pending = data.agents.filter((agent) => agent.allowed === null).length;
  const allowed = data.agents.filter((agent) => agent.allowed).length;
  const apps = data.clients.filter((client) => client.connected).length;
  const confirming = summary?.confirming?.length ?? 0;
  // 사용자를 기다리는 것은 그 탭에 배지로 — 허용 대기는 에이전트 연결, 연결 확인 대기는 호스트 권한.
  const tabs: Array<{ id: McpTab; label: string; badge?: string }> = [
    {
      id: "setup",
      label: "mcp.tabs.setup",
      badge: pending ? translate("mcp.tabs.waitingAllow", { count: pending }) : undefined,
    },
    {
      id: "hosts",
      label: "mcp.tabs.hosts",
      badge: confirming
        ? translate("mcp.tabs.waitingConfirm", { count: confirming })
        : undefined,
    },
    { id: "activity", label: "mcp.tabs.activity" },
  ];
  return (
    <div className="grid gap-4 text-sm">
      <Card className="py-[0.45rem] pl-[0.9rem] pr-[0.55rem]">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-[0.7rem]">
          <strong className="whitespace-nowrap text-[0.92rem] text-[var(--text)]">
            {translate("mcp.server.title")}
          </strong>
          <InfoHint label={translate("mcp.server.about")}>
            <InfoHintPoints
              items={[
                translate("mcp.server.aboutUse"),
                translate("mcp.server.aboutAuth"),
              ]}
            />
          </InfoHint>
          <StatusBadge tone={data.enabled ? "running" : "stopped"}>
            {translate(data.enabled ? "mcp.server.on" : "mcp.server.off")}
          </StatusBadge>
          <span className="text-[0.82rem] text-[var(--text-soft)]">
            {data.enabled
              ? translate("mcp.server.summary", {
                  apps,
                  allowed,
                  running: summary?.running ?? 0,
                })
              : translate("mcp.server.offHint")}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap gap-[0.55rem]">
          <Button
            size="sm"
            variant={data.enabled ? "secondary" : "primary"}
            onClick={() => void toggle()}
          >
            {translate(
              data.enabled ? "mcp.server.turnOff" : "mcp.server.turnOn",
            )}
          </Button>
        </div>
      </Card>
      {data.issue ? (
        <p role="alert" className="m-0 select-text text-[var(--danger-text)]">
          {translate("mcp.issue." + data.issue, { defaultValue: data.issue })}
        </p>
      ) : null}
      {failed === "change" ? (
        <p role="alert" className="m-0 text-[var(--danger-text)]">
          {translate("mcp.card.changeFailed")}
        </p>
      ) : null}
      {data.enabled ? (
        <>
          <nav
            role="tablist"
            aria-label="MCP"
            className="flex gap-1 border-b border-[var(--border)]"
          >
            {tabs.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => showMcpView({ tab: item.id })}
                className={cn(
                  "-mb-px flex h-9 items-center gap-2 border-b-2 border-transparent px-3 text-[0.86rem] text-[var(--text-soft)] hover:text-[var(--text)]",
                  tab === item.id &&
                    "border-[var(--accent-strong)] font-semibold text-[var(--text)]",
                )}
              >
                {translate(item.label)}
                {item.badge ? <McpBadge tone="starting">{item.badge}</McpBadge> : null}
              </button>
            ))}
          </nav>
          {tab === "setup" ? (
            <div className="grid items-start gap-4 min-[1000px]:grid-cols-2">
              <McpSetupTab data={data} onAction={send} />
              <McpAgentsTab data={data} active={active} onAction={send} />
            </div>
          ) : tab === "hosts" ? (
            <McpHostAccessTab vaults={vaults} active={active} />
          ) : (
            <McpTabs active={active} />
          )}
        </>
      ) : null}
    </div>
  );
}
