// 로그의 MCP 줄을 묶는다. 에이전트는 한 번 일하면 수십 줄을 남겨 다른 기록을 밀어낸다 — 같은 에이전트가 같은 호스트에서
// 이어서 한 일은 화면에서 한 줄로 보인다. 저장된 기록과 찾기·거르기·내보내기는 줄마다 그대로다.

import type { ActivityLogRecord } from "@shared";
import { isOperationMetadata, type McpOperationLogMetadata } from "../../common/external-mcp";
import { mcpJobLine, mcpJobName } from "./mcp-job-text";

type Translate = (key: string, params?: Record<string, unknown>) => string;

/** 앞의 일이 끝나고 이 시간 안에 시작했으면 이어서 한 일이다. */
const GAP_MS = 10 * 60_000;

/** 로그 한 줄이 말하는 에이전트의 일. */
export interface McpLogJob {
  log: ActivityLogRecord;
  /** 에이전트(프로그램 키). */
  agent: string;
  /** 호스트에서 한 일이면 그 호스트. 저장된 데이터를 다룬 일이면 없다. */
  host?: { id: string; label: string };
  start: number;
  end: number;
  /** 없으면 호스트를 처음 쓸 때 남는 연결 시도 줄이다. */
  operation?: McpOperationLogMetadata;
}

/** 화면의 한 칸 — 로그 한 줄이거나, 이어서 한 일(최근 것부터). */
export type LogEntry = { log: ActivityLogRecord; jobs?: undefined } | { log?: undefined; jobs: McpLogJob[] };

export function mcpJobOfLog(log: ActivityLogRecord): McpLogJob | null {
  const { metadata } = log;
  if (log.category !== "mcp" || !metadata) return null;
  if (isOperationMetadata(metadata)) {
    const { agent, label, startedAt, endedAt } = metadata;
    const id = metadata.hostId ?? metadata.host;
    return {
      log,
      agent,
      host: id ? { id, label } : undefined,
      start: startedAt,
      end: Math.max(startedAt, endedAt ?? startedAt),
      operation: metadata,
    };
  }
  const { actor, hostId } = metadata;
  const label = log.messageParams?.host;
  const at = Date.parse(log.createdAt);
  if (typeof actor !== "string" || typeof hostId !== "string" || typeof label !== "string" || Number.isNaN(at))
    return null;
  return { log, agent: actor, host: { id: hostId, label }, start: at, end: at };
}

/**
 * 줄(최근 것부터)을 화면의 칸으로. 묶음은 가장 최근 일의 자리에 둔다. 팀 기록은 남긴 사람이, 개인 기록은 남긴 컴퓨터가
 * 다르면 따로 묶는다.
 */
export function groupMcpLogs(
  logs: readonly ActivityLogRecord[],
  authorOf: (log: ActivityLogRecord) => string | null | undefined,
): LogEntry[] {
  const latest = new Map<string, { jobs: McpLogJob[]; end: number }>();
  const jobsOf = new Map<ActivityLogRecord, McpLogJob[]>();
  // 오래된 것부터 본다 — 앞의 일이 언제 끝났는지 알아야 이어졌는지 안다.
  for (let index = logs.length - 1; index >= 0; index -= 1) {
    const job = mcpJobOfLog(logs[index]);
    if (!job) continue;
    const key = JSON.stringify([authorOf(job.log), job.log.deviceName, job.agent, job.host?.id]);
    let group = latest.get(key);
    if (!group || job.start - group.end > GAP_MS) {
      group = { jobs: [], end: job.end };
      latest.set(key, group);
    }
    group.jobs.push(job);
    group.end = Math.max(group.end, job.end);
    jobsOf.set(job.log, group.jobs);
  }
  const placed = new Set<McpLogJob[]>();
  return logs.flatMap((log): LogEntry[] => {
    const jobs = jobsOf.get(log);
    if (!jobs) return [{ log }];
    if (placed.has(jobs)) return [];
    placed.add(jobs);
    return [{ jobs: jobs.reverse() }];
  });
}

/** 잘 끝나지 않았다 — 활동 화면의 '실패' 와 같게 센다(결과를 모르는 것도). */
export function isFailedMcpJob({ operation }: McpLogJob): boolean {
  return operation?.state === "failed" || operation?.state === "unknown";
}

export function mcpLogJobName(job: McpLogJob, translate: Translate): string {
  return job.operation ? mcpJobName(job.operation.tool, translate) : translate("logs.mcpJobs.connectAttempt");
}

/** 묶음 안의 한 줄. 묶음 이름에 호스트가 없으면 무엇을 다뤘는지 앞에 적는다. */
export function mcpLogJobLine(job: McpLogJob, translate: Translate): { code: string; text: string } {
  const { operation } = job;
  if (!operation) return { code: "", text: mcpLogJobName(job, translate) };
  const line = mcpJobLine({ ...operation, name: operation.tool }, translate);
  return !job.host && operation.label ? { ...line, text: `${operation.label} · ${line.text}` } : line;
}
