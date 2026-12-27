// 메인이 부탁하는 MCP 연결을 이 창에서 연다. 연결은 사람이 호스트를 눌렀을 때와 같은 과정을 타고(탭), 그 탭을
// 지켜보며 입력이 필요하면 앞으로 꺼내고 붙으면 가린다(store/services/mcp-connections).

import { useEffect } from "react";
import {
  reportMcpPortForwardFailed,
  subscribeMcpConnections,
  subscribeMcpPortForwardStarts,
} from "../services/desktop/external-mcp";
import { appStore } from "../store/appStore";
import { syncMcpConnections } from "../store/services/mcp-connections";

export function useMcpConnections() {
  useEffect(() => {
    const off = subscribeMcpConnections({
      open: (request) => void appStore.getState().openMcpConnection(request),
      cancel: (requestId) =>
        void appStore.getState().cancelMcpConnection(requestId),
      screenChanged: (change) => appStore.getState().changeAgentScreen(change),
    });
    // 메인이 켜 달라는 포트포워딩. 사람이 시작을 누른 것과 같은 동작이라 비밀번호·사용자 이름 등을 이 창에서 묻는다.
    // 켜졌는지는 메인이 규칙 상태로 본다 — 여기서는 켜지 못한 이유만 알린다.
    const offForwards = subscribeMcpPortForwardStarts((ruleId) => {
      void appStore
        .getState()
        .startPortForward(ruleId)
        .catch((error: unknown) =>
          reportMcpPortForwardFailed(
            ruleId,
            error instanceof Error ? error.message : String(error),
          ),
        );
    });
    const unsubscribe = appStore.subscribe((state) =>
      syncMcpConnections(state, appStore.setState),
    );
    return () => {
      off();
      offForwards?.();
      unsubscribe();
    };
  }, []);
}
