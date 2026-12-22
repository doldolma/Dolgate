// MCP 작업 하나의 로그 줄(분류 mcp, 종류 mcp-operation). 작업을 받을 때 쓰고 끝나면 같은 줄을 고친다 — 세션 로그와 같이
// metadata.status 가 running 이면 시작 줄, closed·error 면 끝 줄이라 개인 기록 동기화·팀 기록도 시작과 끝을 따로 올린다.

import type { ActivityLogRecord } from "@shared";
import { logMessage } from "../activity-log-message";
import type { McpOperationLogMetadata } from "../../common/external-mcp";

/** 줄의 id — 작업 id 에서 정해져 끝날 때 같은 줄을 고친다. */
export function operationLogId(operationId: string) {
  return "mcp-" + operationId;
}

/** 줄이 열렸는지(running)·잘 끝났는지(closed)·실패했는지(error). 취소는 사람이 한 것이라 실패가 아니다. */
export function operationStatus(state: string, ended: boolean): McpOperationLogMetadata["status"] {
  if (!ended) return "running";
  return state === "succeeded" || state === "cancelled" ? "closed" : "error";
}

/**
 * 줄의 문구 — 에이전트 · 작업 · 대상 · 결과(이유). 작업 이름·결과·이유는 화면이 그릴 때 그 언어로 다시 옮긴다(키를
 * 문구 안에 넣는다).
 */
export function operationMessage(params: {
  agent: string;
  tool: string;
  target: string;
  state: string;
  reason?: string;
}) {
  const { reason, ...rest } = params;
  return reason && reason !== params.state
    ? logMessage("mcp.log.operationReason", { ...rest, reason })
    : logMessage("mcp.log.operation", rest);
}

/** 작업의 로그 줄. agent 는 에이전트의 보일 이름이다. */
export function operationLogRecord(
  metadata: McpOperationLogMetadata,
  agent: string,
  updatedAt: string,
): ActivityLogRecord {
  return {
    id: operationLogId(metadata.operationId),
    level: metadata.status === "error" ? "warn" : "info",
    category: "mcp",
    kind: "mcp-operation",
    ...operationMessage({
      agent,
      tool: metadata.tool,
      target: metadata.subject ? `${metadata.label} · ${metadata.subject}` : metadata.label,
      state: metadata.state,
      reason: metadata.reason,
    }),
    metadata: metadata as unknown as Record<string, unknown>,
    createdAt: new Date(metadata.startedAt).toISOString(),
    updatedAt,
  };
}

/** 로그의 metadata 가 MCP 작업의 것인가(다른 버전이 쓴 이상한 값은 버린다). */
export function isOperationMetadata(value: unknown): value is McpOperationLogMetadata {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.operationId === "string" &&
    typeof v.tool === "string" &&
    typeof v.agent === "string" &&
    typeof v.label === "string" &&
    typeof v.state === "string" &&
    typeof v.startedAt === "number"
  );
}
