// MCP 호스트 권한을 도구에 거는 데 쓰는 것 — 거절 이유와 매번 확인을 기다리는 시간. 규칙 자체는 shared-core 의
// mcp-host-access.ts, 저장은 main/mcp-host-rules.ts 에 있다.

import type { McpHostAccess } from "@shared";
import { Fault } from "./operations";

/** 매번 확인 — 사람이 답하기를 기다리는 시간. 넘으면 거부로 끝낸다(연결 도구가 인증을 기다리는 시간과 같다). */
export const CONFIRM_MS = 300000;

/** 매번 확인에 사람이 답한 것. 시간 안에 답이 없으면 timeout. */
export type ConnectConfirmAnswer = "allow" | "deny" | "timeout";

export interface ConnectConfirmRequest {
  hostId: string;
  /** 호스트 이름(보이는 것). */
  host: string;
  /** 에이전트(프로그램 키). */
  program: string;
}

/** 사용자가 이 호스트를 에이전트에게 막았다 — 목록에서도 빠진다. */
export function hostBlocked() {
  return new Fault("host_blocked", {
    message: "The user blocked this host for AI agents in Dolgate.",
    nextStep:
      "Do not use this host. If the user wants you to, ask them to change its host permission in Dolgate (MCP > Host permissions).",
  });
}

/** 매번 확인이나 막음이 걸린 호스트·그룹을 고치거나 옮기거나 지우려 했다 — 그렇게 확인을 피하지 못하게 거절한다. */
export function hostRestricted() {
  return new Fault("host_restricted", {
    message:
      "The user set a host permission on this host or group in Dolgate, so AI agents cannot change, move or delete it.",
    nextStep: "Ask the user to make this change in Dolgate.",
  });
}

/** 매번 확인 호스트에 연결하려 했는데 사용자가 허용하지 않았다(거부했거나 5분 안에 답하지 않았다). */
export function connectionDenied(answer: ConnectConfirmAnswer) {
  return new Fault("connection_denied", {
    source: "connection",
    message:
      answer === "timeout"
        ? "Nobody answered Dolgate's request to connect to this host within 5 minutes."
        : "The user did not allow connecting to this host.",
    nextStep:
      "Do not retry on your own. Ask the user whether to try again; Dolgate asks them again on the next request.",
  });
}

/** 호스트·그룹을 고치거나 지울 수 있는 단계인가. 막음은 보이지 않는 것처럼, 매번 확인은 바꾸지 못하게 거절한다. */
export function refuseChange(access: McpHostAccess) {
  if (access === "block") throw hostBlocked();
  if (access === "ask") throw hostRestricted();
}
