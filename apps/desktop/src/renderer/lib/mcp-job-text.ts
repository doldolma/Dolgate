// MCP 작업 하나를 글로 — 활동 화면의 접은 줄과 로그 화면의 줄이 같은 문구를 쓴다.

import type { McpRow } from "../../common/external-mcp";
import { formatFileSize } from "./file-size";

type Translate = (key: string, params?: Record<string, unknown>) => string;

/** 한 줄에 쓰는 것. 활동의 줄(McpRow)과 로그의 metadata 가 같이 갖고 있다. */
export type McpJobFacts = Pick<
  McpRow,
  "name" | "command" | "exitCode" | "subject" | "remotePath" | "change" | "bytes" | "total" | "steps"
>;

export function mcpJobName(name: string, translate: Translate): string {
  return translate("mcp.operation." + name, { defaultValue: name });
}

/** 원격 화면에 한 조작들(WIN+R · 변경 대기 · 글자 7자 · ENTER). 친 글자는 몇 자인지만 안다. */
export function mcpStepsText(steps: McpJobFacts["steps"], translate: Translate): string {
  return (steps ?? [])
    .map(({ type, keys, chars }) => {
      if (chars !== undefined) return translate("mcp.step.typed", { count: chars });
      if (keys && (type === "key_press" || type === "hotkey")) return keys;
      return translate("mcp.step." + type, { keys, defaultValue: type });
    })
    .join(" · ");
}

/**
 * 작업 한 줄: 명령(0 이 아닌 종료 코드) 또는 경로와 작업·크기. 고정폭 글꼴로 쓰는 명령과 경로는 code 로 가른다 — 작업
 * 이름까지 고정폭이면 Windows 에서 한글이 거친 글꼴로 나온다. text 는 code 바로 뒤에 붙는다.
 */
export function mcpJobLine(job: McpJobFacts, translate: Translate): { code: string; text: string } {
  if (job.command)
    return {
      code: `$ ${job.command}`,
      text: job.exitCode ? " · " + translate("mcp.activity.exitCode", { code: job.exitCode }) : "",
    };
  const size = job.total ?? job.bytes;
  const text = [
    mcpJobName(job.name, translate),
    // 저장은 새로 만든 것인지 고친 것인지 붙인다(지우기는 작업 이름이 이미 말한다).
    job.change && job.change !== "delete" ? translate("mcp.change.kind." + job.change) : "",
    size ? formatFileSize(size) : "",
    mcpStepsText(job.steps, translate),
  ]
    .filter(Boolean)
    .join(" · ");
  if (job.subject) return { code: "", text: `${job.subject} ${text}` };
  return job.remotePath ? { code: `${job.remotePath}`, text: ` ${text}` } : { code: "", text };
}
