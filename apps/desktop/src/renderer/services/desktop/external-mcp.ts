import type {
  McpAction,
  McpAgentScreenChange,
  McpConfigFormat,
  McpConnectionEnded,
  McpConnectionRequest,
  McpConnectionState,
  McpHostRuleInput,
  McpRequestAnswer,
  McpRequestItem,
  McpRow,
  McpSaveConfigResult,
  McpSettings,
  McpSummary,
} from "../../../common/external-mcp";

// MCP 는 macOS·Linux 에서만 켜지고 메인이 늦게 붙을 수 있어 window.dolssh 를 직접 확인한다(테스트·다른 OS 에서는 없다).
const api = () => window.dolssh?.settings;

export const mcpSettings = (action: McpAction) => api()?.mcp?.(action);
export const subscribeMcp = (fn: () => void) => api()?.onMcpChanged?.(fn);
export const mcpJobApi = () => api()?.mcpJobs;

/**
 * 메인이 부탁하는 MCP 연결을 받는다. 부탁은 메인이 들고 있다가 받을 준비가 된 화면이 가져간다 — 지금(이 화면이 막
 * 떴다) 한 번, 그 뒤로는 '가져갈 부탁이 있다' 알림을 받을 때마다. 그만두라는 알림도 받는다.
 */
export function subscribeMcpConnections(handlers: {
  open: (request: McpConnectionRequest) => void;
  cancel: (requestId: string) => void;
  /** 에이전트가 연 원격 화면 탭에 생긴 일. */
  screenChanged: (change: McpAgentScreenChange) => void;
}): () => void {
  const settings = api();
  const take = () =>
    void Promise.resolve(settings?.mcpPendingConnections?.())
      .then((pending) => {
        for (const request of pending ?? []) handlers.open(request);
      })
      .catch(() => undefined);
  const offWaiting = settings?.onMcpConnectionsWaiting?.(take);
  // 예전 메인은 부탁을 곧바로 보낸다(개발 중 화면만 새로 바뀐 경우).
  const offOpen = settings?.onMcpOpenConnection?.(handlers.open);
  const offCancel = settings?.onMcpCancelConnection?.(handlers.cancel);
  const offScreen = settings?.onMcpAgentScreen?.(handlers.screenChanged);
  take();
  return () => {
    offWaiting?.();
    offOpen?.();
    offCancel?.();
    offScreen?.();
  };
}

/** 메인이 켜 달라는 포트포워딩 규칙을 받는다. */
export const subscribeMcpPortForwardStarts = (fn: (ruleId: string) => void) =>
  api()?.onMcpStartPortForward?.(fn);
export const reportMcpPortForwardFailed = (ruleId: string, message: string) =>
  api()?.mcpPortForwardFailed?.({ ruleId, message });

export const reportMcpConnectionState = (state: McpConnectionState) =>
  api()?.mcpConnectionState?.(state);
export const reportMcpConnectionEnded = (ended: McpConnectionEnded) =>
  api()?.mcpConnectionEnded?.(ended);

/** 요청 창: 지금 묻는 것. */
export const readMcpRequest = async (): Promise<McpRequestItem | null> =>
  (await api()?.mcpRequestCurrent?.()) ?? null;
export const answerMcpRequest = (id: string, answer: McpRequestAnswer | null) =>
  api()?.mcpRequestAnswer?.(id, answer);
export const subscribeMcpRequest = (fn: () => void) =>
  api()?.onMcpRequestChanged?.(fn);
export const fitMcpRequestWindow = (height: number) =>
  api()?.mcpRequestFit?.(height);

/** MCP 호스트 권한 — 직접 정한 규칙(정하지 않은 호스트는 허용). */
export const readMcpHostRules = async () =>
  (await api()?.mcpHostRules?.()) ?? [];
/** 규칙을 정하거나(access) 지운다(null). 정한 뒤의 규칙 목록을 돌려준다. */
export const setMcpHostRule = async (input: McpHostRuleInput) =>
  (await api()?.mcpSetHostRule?.(input)) ?? [];
/** 매번 확인에 MCP 화면에서 답한다. */
export const answerMcpConfirm = (id: string, decision: "allow" | "deny") =>
  api()?.mcpConfirmAnswer?.(id, decision);

/** 수동 등록용 설정 파일 저장. 저장 창은 메인이 띄우고 내용도 메인이 만든다. */
export async function saveMcpConfig(
  format: McpConfigFormat,
): Promise<McpSaveConfigResult> {
  const save = api()?.mcpSaveConfig;
  if (!save) throw new Error("unsupported");
  return save(format);
}

// 예전 메인(요약 통로가 없는 것)이면 설정과 작업 목록으로 같은 요약을 만든다. 개발 중 렌더러만 새로
// 바뀌어 메인이 옛 코드일 때가 그렇다.
let summaryChannel = true;
export async function readMcpSummary(): Promise<McpSummary | null> {
  const settings = api();
  if (!settings) return null;
  if (summaryChannel && settings.mcpSummary)
    try {
      return await settings.mcpSummary();
    } catch {
      summaryChannel = false;
    }
  const state = await settings.mcp?.({ type: "read" });
  if (!state) return null;
  const rows = state.enabled ? ((await settings.mcpJobs?.()) ?? []) : [];
  return summarizeMcp(state, rows);
}

export function summarizeMcp(state: McpSettings, rows: McpRow[]): McpSummary {
  const live = rows.filter((row) => !row.done);
  const commands: Record<string, number> = {};
  for (const row of live)
    if (row.name === "run_command")
      commands[row.host] = (commands[row.host] ?? 0) + 1;
  return {
    enabled: state.enabled,
    running: live.filter((row) => row.state !== "waiting_auth").length,
    waiting: live
      .filter((row) => row.state === "waiting_auth")
      .map((row) => ({
        id: row.id,
        host: row.host,
        label: row.label,
        reason: row.reason ?? "",
      })),
    pending: state.enabled
      ? state.agents
          .filter((agent) => agent.allowed === null)
          .map((agent) => ({ key: agent.key }))
      : [],
    agents: state.enabled ? (state.online ?? 0) : 0,
    connections: [
      ...new Set(rows.filter((row) => row.connected).map((row) => row.host)),
    ],
    commands,
  };
}
