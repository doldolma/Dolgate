import { describe, expect, it } from "vitest";
import type { ActivityLogRecord } from "@shared";
import { t } from "../i18n";
import { groupMcpLogs, mcpLogJobLine, mcpLogJobName, type LogEntry } from "./mcp-log-groups";

const CLAUDE = "Q6L2SF6YDW/com.anthropic.claude-code";
const CODEX = "2DC432GLL2/codex";
const at = (minute: number) => Date.parse("2026-12-31T05:00:00.000Z") + minute * 60_000;

function job(
  id: string,
  minute: number,
  { deviceName, minutes = 0, ...metadata }: Record<string, unknown> & { deviceName?: string; minutes?: number } = {},
): ActivityLogRecord {
  return {
    id,
    level: "info",
    category: "mcp",
    kind: "mcp-operation",
    message: id,
    metadata: {
      operationId: id,
      tool: "run_command",
      agent: CLAUDE,
      host: "stamp",
      hostId: "web",
      label: "web-01",
      status: "closed",
      state: "succeeded",
      startedAt: at(minute),
      endedAt: at(minute + minutes),
      ...metadata,
    },
    createdAt: new Date(at(minute)).toISOString(),
    ...(deviceName ? { deviceName } : {}),
  } as ActivityLogRecord;
}

const attempt = (id: string, minute: number): ActivityLogRecord => ({
  id,
  level: "info",
  category: "mcp",
  kind: "generic",
  message: "Claude Code 연결 시도 · web-01",
  messageKey: "mcp.log.connectAttempt",
  messageParams: { agent: "Claude Code", host: "web-01" },
  metadata: { hostId: "web", actor: CLAUDE },
  createdAt: new Date(at(minute)).toISOString(),
});

const session = (id: string, minute: number): ActivityLogRecord => ({
  id,
  level: "info",
  category: "session",
  kind: "session-lifecycle",
  message: id,
  metadata: null,
  createdAt: new Date(at(minute)).toISOString(),
});

/** 화면 순서(최근 것부터)로 놓고 묶어, 칸마다 줄의 id 를 준다. */
function grouped(logs: ActivityLogRecord[], authorOf: (log: ActivityLogRecord) => string | null = () => null) {
  const sorted = [...logs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return groupMcpLogs(sorted, authorOf).map((entry: LogEntry) =>
    entry.jobs ? entry.jobs.map(({ log }) => log.id) : entry.log.id,
  );
}

describe("로그의 MCP 줄 묶기", () => {
  it("같은 에이전트가 같은 호스트에서 이어서 한 일을 최근 것부터 한 칸에 모으고, 가장 최근 일의 자리에 둔다", () => {
    expect(
      grouped([attempt("first", 0), job("a", 1), session("mine", 4), job("b", 5), job("c", 9), session("later", 12)]),
    ).toEqual(["later", ["c", "b", "a", "first"], "mine"]);
  });

  it("호스트나 에이전트가 다르면 번갈아 해도 따로 묶는다", () => {
    expect(
      grouped([
        job("web1", 1),
        job("db1", 2, { hostId: "db", label: "db-01" }),
        job("codex1", 3, { agent: CODEX }),
        job("web2", 4),
        job("db2", 5, { hostId: "db", label: "db-01" }),
      ]),
    ).toEqual([["db2", "db1"], ["web2", "web1"], ["codex1"]]);
  });

  it("앞의 일이 끝나고 10분이 넘게 쉬었으면 따로 묶는다 — 오래 걸린 일은 끝난 때부터 잰다", () => {
    expect(grouped([job("a", 0), job("b", 10), job("c", 20.1)])).toEqual([["c"], ["b", "a"]]);
    expect(grouped([job("long", 0, { minutes: 30 }), job("short", 2), job("after", 39)])).toEqual([
      ["after", "short", "long"],
    ]);
  });

  it("저장된 데이터를 다룬 일은 호스트가 없어 에이전트끼리 묶고, 무엇을 다뤘는지 줄 앞에 적는다", () => {
    const data = (id: string, minute: number, more: Record<string, unknown>) =>
      job(id, minute, { host: undefined, hostId: undefined, ...more });
    const logs = [
      data("rule", 2, { tool: "port_forward_save", label: "web-01", subject: "DB 터널", change: "create" }),
      data("host", 1, { tool: "save_host", label: "web-02", change: "update" }),
      job("command", 0, { command: "df -h", exitCode: 1 }),
    ];
    expect(grouped(logs)).toEqual([["rule", "host"], ["command"]]);
    const lines = groupMcpLogs(logs, () => null).flatMap(({ jobs }) => jobs!.map((one) => mcpLogJobLine(one, t)));
    expect(lines.map(({ code, text }) => code + text)).toEqual([
      "web-01 · DB 터널 포트포워딩 저장 · 새로 만듦",
      "web-02 · 호스트 저장 · 고침",
      "$ df -h · 종료 코드 1",
    ]);
  });

  it("남긴 사람이나 컴퓨터가 다르면 따로 묶는다", () => {
    const logs = [job("a1", 1), job("b1", 2), job("a2", 3), job("b2", 4)];
    expect(grouped(logs, (log) => (log.id.startsWith("a") ? "a@example.com" : "b@example.com"))).toEqual([
      ["b2", "b1"],
      ["a2", "a1"],
    ]);
    expect(grouped([job("here", 1), job("there", 2, { deviceName: "office" })])).toEqual([["there"], ["here"]]);
  });

  it("알아보지 못하는 MCP 줄은 묶지 않고 그대로 둔다", () => {
    const strange = { ...job("strange", 1), metadata: { operationId: "x" } } as ActivityLogRecord;
    const bare = { ...attempt("bare", 2), metadata: null } as ActivityLogRecord;
    expect(grouped([strange, bare, job("a", 3)])).toEqual([["a"], "bare", "strange"]);
  });

  it("연결 시도 줄에도 이름이 있다", () => {
    const [{ jobs }] = groupMcpLogs([attempt("first", 0)], () => null);
    expect(mcpLogJobName(jobs![0], t)).toBe("연결 시도");
  });
});
