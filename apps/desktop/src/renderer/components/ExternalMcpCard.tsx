// 홈의 MCP 화면. 맨 위에 한 줄짜리 MCP 서버 카드(켜고 끄기)를 두고, 켜져 있으면 왼쪽에 활동, 오른쪽에 에이전트 연결과
// 접근 권한을 둔다. 탭은 없다.
//
// 홈이 숨어도(터미널 탭을 보는 동안) 이 화면은 붙어 있다. 그동안은 변경 알림을 받지 않는다(active).
// 활동의 호스트 거르기와 "어느 카드를 보여 줄지"는 mcp-state 가 들고 있어, 알림·제목 표시줄로 들어올 때 미리
// 바꿔 둘 수 있다.

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { McpAction, McpSettings } from "../../common/external-mcp";
import {
  mcpSettings,
  readMcpSummary,
  subscribeMcp,
} from "../services/desktop/external-mcp";
import { Button, Card, InfoHint, InfoHintPoints, StatusBadge } from "../ui";
import { McpAgentsTab } from "./McpAgentsTab";
import { McpSetupTab } from "./McpSetupTab";
import { McpTabs } from "./McpTabs";
import { showMcpView, useMcpSummary, useMcpView } from "./mcp-state";

export function ExternalMcpCard({ active = true }: { active?: boolean }) {
  const { t: translate } = useTranslation();
  const { tab } = useMcpView();
  const summary = useMcpSummary(active);
  const [data, setData] = useState<McpSettings | null>(null);
  const [failed, setFailed] = useState<"read" | "change" | null>(null);
  const setupCard = useRef<HTMLDivElement | null>(null);
  const accessCard = useRef<HTMLDivElement | null>(null);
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

  // 알림·제목 표시줄이 승인 대기(agents)나 연결 설정(setup)을 가리키면 그 카드를 보여 준다. 한 번 보여 주면
  // 활동으로 돌려 둔다 — 다음에 화면을 열 때 다시 그리로 끌려가지 않게.
  const enabled = !!data?.enabled;
  useEffect(() => {
    if (!active || !enabled || tab === "activity") return;
    (tab === "agents" ? accessCard : setupCard).current?.scrollIntoView?.({
      block: "start",
    });
    showMcpView({ tab: "activity" });
  }, [active, enabled, tab]);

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
          {data.enabled && pending ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                accessCard.current?.scrollIntoView?.({
                  behavior: "smooth",
                  block: "start",
                })
              }
            >
              {translate("mcp.server.pending", { count: pending })}
            </Button>
          ) : null}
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
        <div className="grid items-start gap-4 min-[1000px]:grid-cols-[minmax(0,1fr)_380px]">
          <McpTabs active={active} />
          <div className="grid gap-4 min-[1000px]:sticky min-[1000px]:top-0">
            <div ref={setupCard}>
              <McpSetupTab data={data} onAction={send} />
            </div>
            <div ref={accessCard}>
              <McpAgentsTab data={data} active={active} onAction={send} />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
