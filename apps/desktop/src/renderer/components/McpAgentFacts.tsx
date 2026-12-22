// 프로그램(에이전트)을 허용하기 전에 보여 줄 것 — 서명·실행 경로(·사용 중인 호스트)와 주의. MCP 화면의 접근 권한
// 카드와 요청 창(처음 보는 프로그램의 승인)이 같이 쓴다. 무엇을 허용하는지 보고 누르게 한다.

import { useTranslation } from "react-i18next";
import { describeMcpAgent, mcpRuntime } from "../../common/mcp-name";

export function McpAgentDetails({
  agentKey,
  path,
  hosts = [],
}: {
  agentKey: string;
  path?: string;
  /** 이 프로그램이 지금 쓰는 호스트. */
  hosts?: string[];
}) {
  const { t: translate } = useTranslation();
  // Linux 키는 서명이 아니라 실행 경로다 — 서명 칸을 두지 않는다.
  const signer = describeMcpAgent(agentKey).signer;
  return (
    <dl className="m-0 grid select-text grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-[0.15rem] text-xs text-[var(--text-soft)]">
      {signer ? (
        <>
          <dt>{translate("mcp.agents.signer")}</dt>
          <dd className="m-0 break-all font-mono">{signer}</dd>
        </>
      ) : null}
      {path ? (
        <>
          <dt>{translate("mcp.agents.path")}</dt>
          <dd className="m-0 break-all font-mono">{path}</dd>
        </>
      ) : null}
      {hosts.length ? (
        <>
          <dt>{translate("mcp.agents.hosts")}</dt>
          <dd className="m-0 break-all">{hosts.join(", ")}</dd>
        </>
      ) : null}
    </dl>
  );
}

/** 허용하기 전에 알아야 할 것. 범용 실행기(node·python·셸 등)와 다른 사용자가 고칠 수 있는 실행 파일. */
export function McpAgentCautions({
  path,
  writable,
}: {
  path?: string;
  writable?: boolean;
}) {
  const { t: translate } = useTranslation();
  const runtime = mcpRuntime(path);
  const cautions = [
    ...(runtime
      ? [
          translate("mcp.approval.runtime", {
            name: path?.split(/[\\/]/).pop(),
          }),
        ]
      : []),
    ...(runtime?.startsWith("node")
      ? [translate("mcp.approval.runtimeNode")]
      : []),
    ...(writable ? [translate("mcp.approval.writable")] : []),
  ];
  return (
    <>
      {cautions.map((text) => (
        <p key={text} className="m-0 text-xs text-[var(--warning-text)]">
          {text}
        </p>
      ))}
    </>
  );
}
