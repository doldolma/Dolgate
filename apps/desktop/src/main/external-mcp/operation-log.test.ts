import { describe, expect, it } from "vitest";
import type { McpOperationLogMetadata } from "../../common/external-mcp";
import { initMainI18n } from "../i18n";
import {
  isOperationMetadata,
  operationLogId,
  operationLogRecord,
  operationStatus,
} from "./operation-log";

initMainI18n("ko");

const base: McpOperationLogMetadata = {
  operationId: "op1",
  tool: "run_command",
  agent: "claude",
  host: "stamp",
  hostId: "h1",
  label: "nas",
  vaultId: "personal",
  status: "running",
  state: "queued",
  command: "uptime",
  startedAt: Date.parse("2026-12-22T01:02:03.000Z"),
};

describe("MCP 작업 로그 줄", () => {
  it("끝나기 전은 열린 줄, 끝나면 잘 끝남(완료·취소)과 실패(실패·결과 미확인)로 가른다", () => {
    expect(operationStatus("running", false)).toBe("running");
    expect(operationStatus("succeeded", true)).toBe("closed");
    expect(operationStatus("cancelled", true)).toBe("closed");
    expect(operationStatus("failed", true)).toBe("error");
    expect(operationStatus("unknown", true)).toBe("error");
  });

  it("작업 id 로 같은 줄을 가리키고, 분류 mcp·종류 mcp-operation 으로 남긴다", () => {
    const start = operationLogRecord(base, "Claude Code", "2026-12-22T01:02:04.000Z");
    expect(start).toMatchObject({
      id: operationLogId("op1"),
      level: "info",
      category: "mcp",
      kind: "mcp-operation",
      messageKey: "mcp.log.operation",
      message: "Claude Code · 명령 · nas · 대기 중",
      createdAt: "2026-12-22T01:02:03.000Z",
      updatedAt: "2026-12-22T01:02:04.000Z",
      metadata: base,
    });
    const end = operationLogRecord(
      { ...base, status: "error", state: "failed", reason: "host_blocked", endedAt: base.startedAt + 10 },
      "Claude Code",
      "2026-12-22T01:02:05.000Z",
    );
    expect(end).toMatchObject({
      id: start.id,
      level: "warn",
      createdAt: start.createdAt,
      messageKey: "mcp.log.operationReason",
      message: "Claude Code · 명령 · nas · 실패 · 막은 호스트",
    });
    // 이유가 결과와 같은 말이면 두 번 쓰지 않는다.
    expect(
      operationLogRecord({ ...base, status: "closed", state: "cancelled", reason: "cancelled" }, "Codex", "t")
        .messageKey,
    ).toBe("mcp.log.operation");
    // 데이터 작업은 대상 이름 뒤에 무엇을 다뤘는지 붙인다.
    expect(
      operationLogRecord(
        { ...base, tool: "port_forward_save", label: "nas", subject: "db", status: "closed", state: "succeeded" },
        "Codex",
        "t",
      ).message,
    ).toBe("Codex · 포트포워딩 저장 · nas · db · 완료");
  });

  it("다른 버전이 쓴 이상한 metadata 는 MCP 작업으로 보지 않는다", () => {
    expect(isOperationMetadata(base)).toBe(true);
    expect(isOperationMetadata(null)).toBe(false);
    expect(isOperationMetadata({ ...base, startedAt: "어제" })).toBe(false);
    expect(isOperationMetadata({ operationId: "x" })).toBe(false);
  });
});
