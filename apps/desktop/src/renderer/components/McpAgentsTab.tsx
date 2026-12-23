// MCP 화면의 에이전트 허용 카드. Dolgate 에 접근한 적 있는 프로그램과 그 권한.
//
// 허용을 기다리는 프로그램은 맨 위에, 서명과 실행 경로와 주의를 펼친 채로 허용 버튼 옆에 둔다 — 무엇을
// 허용하는지 보고 누르게. 나머지는 한 줄씩(서명이나 실행 경로, 사용 중인 호스트를 이름 아래 한 줄로)이고, 펼치면
// 서명·경로·사용 중인 호스트와 차단·기록 지우기가 나온다.
// Linux 는 서명이 없어 실행 경로만 보이고, 프로그램마다 한 번 묻는다고 알린다.

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { McpAction, McpRow, McpSettings } from "../../common/external-mcp";
import { mcpJobApi, subscribeMcp } from "../services/desktop/external-mcp";
import { detectRendererPlatform } from "../store/utils/settings";
import { describeMcpAgent } from "../../common/mcp-name";
import { Button, InfoHint, InfoHintPoints } from "../ui";
import { McpAgentCautions, McpAgentDetails } from "./McpAgentFacts";
import { McpAgentName } from "./McpAgentName";
import { McpBadge, type McpAgentState } from "./McpBadge";
import { formatRelativeTime } from "./teams/team-format";

type Agent = McpSettings["agents"][number];

function stateKey(agent: Agent): McpAgentState {
  return agent.allowed === null
    ? "pending"
    : !agent.allowed
      ? "blocked"
      : agent.automatic
        ? "automatic"
        : "allowed";
}

export function McpAgentsTab({
  data,
  active = true,
  onAction,
}: {
  data: McpSettings;
  active?: boolean;
  onAction: (action: McpAction) => void;
}) {
  const { t: translate } = useTranslation();
  const jobs = mcpJobApi();
  const [rows, setRows] = useState<McpRow[]>([]);
  useEffect(() => {
    if (!active || !jobs) return;
    let live = true;
    const load = async () => {
      try {
        const next = await jobs();
        if (live) setRows(next);
      } catch {
        if (live) setRows([]);
      }
    };
    void load();
    const off = subscribeMcp(() => void load());
    return () => {
      live = false;
      off?.();
    };
  }, [active, jobs]);

  const agents = [...data.agents].sort(
    (a, b) =>
      Number(b.allowed === null) - Number(a.allowed === null) ||
      Date.parse(b.seen) - Date.parse(a.seen),
  );
  const button = (
    label: string,
    action: McpAction,
    variant: "primary" | "secondary" | "ghost",
  ) => (
    <Button size="sm" variant={variant} onClick={() => onAction(action)}>
      {label}
    </Button>
  );
  // 이 프로그램이 지금 쓰는 호스트.
  const hostsOf = (agent: Agent) => [
    ...new Set(
      rows
        .filter(
          (row) => row.program === agent.key && (row.connected || !row.done),
        )
        .map((row) => row.label),
    ),
  ];
  // 서명·실행 경로·사용 중인 호스트. 허용 대기는 늘 보이고, 나머지는 펼쳤을 때만 보인다.
  const details = (agent: Agent) => (
    <McpAgentDetails
      agentKey={agent.key}
      path={agent.path}
      hosts={hostsOf(agent)}
    />
  );
  // 접었을 때 이름 아래 한 줄 — 서명(없으면 실행 경로)과 사용 중인 호스트.
  const facts = (agent: Agent) => {
    const signer = describeMcpAgent(agent.key).signer;
    const hosts = hostsOf(agent);
    const parts = [
      signer
        ? `${translate("mcp.agents.signer")} ${signer}`
        : (agent.path ?? ""),
      hosts.length ? `${translate("mcp.agents.hosts")} ${hosts.join(", ")}` : "",
    ].filter(Boolean);
    return parts.length ? (
      <span className="block truncate text-xs text-[var(--text-soft)]">
        {parts.join(" · ")}
      </span>
    ) : null;
  };

  return (
    <section className="grid gap-3 rounded-[12px] border border-[var(--border)] bg-[var(--surface-elevated)] p-[1.1rem]">
      <div className="flex items-center gap-1">
        <h3 className="m-0 text-[0.95rem] font-semibold text-[var(--text)]">
          {translate("mcp.agents.title")}
        </h3>
        <InfoHint label={translate("mcp.agents.about")}>
          <InfoHintPoints
            items={[
              translate("mcp.agents.aboutList"),
              translate("mcp.agents.aboutAllow"),
              translate("mcp.agents.aboutLimit"),
            ]}
          />
        </InfoHint>
      </div>
      {detectRendererPlatform() === "linux" ? (
        <p className="m-0 text-xs text-[var(--text-soft)]">
          {translate("mcp.agents.linuxNotice")}
        </p>
      ) : null}
      {agents.length === 0 ? (
        <p className="m-0 text-[var(--text-soft)]">
          {translate("mcp.agents.empty")}
        </p>
      ) : null}
      {agents.map((agent) => {
        const state = stateKey(agent);
        // 연결된 점은 글자(●)가 아니라 동그라미로 그려 이름과 가운데를 맞춘다. 글자로 두면 앞 아이콘의 아래 끝에
        // 맞춰져 이름보다 처지고, 글꼴마다 자리가 다르다. 이름은 줄 가운데보다 조금 위에 놓여 점도 1px 올린다.
        const name = (
          <span className="inline-flex min-w-0 max-w-full items-center gap-[0.4rem]">
            <McpAgentName agentKey={agent.key} />
            {agent.connected ? (
              <span
                role="img"
                aria-label={translate("mcp.agents.connected")}
                className="relative -top-px h-[0.6rem] w-[0.6rem] shrink-0 rounded-full bg-[var(--success-text)]"
              />
            ) : null}
          </span>
        );
        // 허용 버튼이 있는 줄(승인 대기·차단됨)에는 승인 창과 같은 주의를 적는다 — 여기서 허용해도 무엇이
        // 들어오는지 알고 누르게.
        const cautions = agent.allowed ? null : (
          <McpAgentCautions path={agent.path} writable={agent.writable} />
        );
        if (state === "pending") {
          return (
            <div
              key={agent.key}
              className="grid gap-1 rounded-[10px] border border-[var(--selection-border)] bg-[var(--selection-tint)] p-3"
            >
              <div className="flex flex-wrap items-center gap-2">
                <strong className="text-[var(--text)]">
                  {name}
                </strong>
                <McpBadge tone="starting">
                  {translate("mcp.agents.state.pending")}
                </McpBadge>
              </div>
              {details(agent)}
              {cautions}
              <div className="mt-1 flex flex-wrap gap-2">
                {button(
                  translate("mcp.agents.allow"),
                  { type: "allow", key: agent.key },
                  "primary",
                )}
                {button(
                  translate("mcp.agents.block"),
                  { type: "block", key: agent.key },
                  "secondary",
                )}
              </div>
            </div>
          );
        }
        return (
          <details
            key={agent.key}
            className="border-t border-[var(--border)] pt-3"
          >
            <summary className="flex cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
              <span className="min-w-0 flex-1 text-[var(--text)]">
                {name}
                {facts(agent)}
              </span>
              <span className="text-xs text-[var(--text-soft)]">
                <span>{translate("mcp.agents.state." + state)}</span> ·{" "}
                <time dateTime={agent.seen}>
                  {formatRelativeTime(agent.seen)}
                </time>
              </span>
              <span aria-hidden="true" className="text-[var(--text-soft)]">
                ⋯
              </span>
            </summary>
            <div className="mt-2 grid gap-2">
              {details(agent)}
              {cautions}
              <div className="flex flex-wrap gap-2">
                {agent.allowed
                  ? button(
                      translate("mcp.agents.block"),
                      { type: "block", key: agent.key },
                      "secondary",
                    )
                  : button(
                      translate("mcp.agents.allow"),
                      { type: "allow", key: agent.key },
                      "secondary",
                    )}
                {button(
                  translate("mcp.agents.forget"),
                  { type: "forget", key: agent.key },
                  "ghost",
                )}
              </div>
            </div>
          </details>
        );
      })}
      <p className="m-0 border-t border-[var(--border)] pt-3 text-xs text-[var(--text-soft)]">
        {translate("mcp.agents.footer")}
      </p>
    </section>
  );
}
