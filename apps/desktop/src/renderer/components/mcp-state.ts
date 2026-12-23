// MCP 화면들이 함께 쓰는 상태.
//
// 요약: 사이드바 배지와 MCP 화면이 같은 값을 본다. 화면마다 따로 읽으면 변경 알림(전송 중 0.35초마다)
// 하나에 요청이 여러 번 나가고, 서로 다른 순간의 값을 보여 준다. 보는 곳이 있을 때만 메인 알림을 구독한다.
//
// 보기: MCP 화면의 탭과 활동의 호스트 거르기. 화면이 다시 그려지기 전에 바꿔 둘 수 있게 여기 둔다 — 전역
// 이벤트로 "그 탭으로 가라" 를 흘리면 화면이 아직 없을 때 그 말이 사라진다.

import { useSyncExternalStore } from "react";
import type { McpSummary } from "../../common/external-mcp";
import { readMcpSummary, subscribeMcp } from "../services/desktop/external-mcp";

let summary: McpSummary | null = null;
const summaryListeners = new Set<() => void>();
let stopSummary: (() => void) | undefined;
// 구독이 끊겼다 다시 붙으면 늘어난다. 그 전에 나간 요청의 답은 버린다.
let generation = 0;
let loading = false;
let again = false;

function emitSummary() {
  for (const listener of summaryListeners) listener();
}

async function refreshSummary() {
  if (loading) {
    // 읽는 중에 또 바뀌었다. 끝나면 한 번 더 읽는다(쌓아 두지 않는다).
    again = true;
    return;
  }
  loading = true;
  const mine = generation;
  try {
    const next = await readMcpSummary();
    if (mine === generation) summary = next ?? null;
  } catch {
    if (mine === generation) summary = null;
  } finally {
    loading = false;
    if (mine === generation) emitSummary();
    if (again && summaryListeners.size) {
      again = false;
      void refreshSummary();
    }
  }
}

function subscribeSummary(listener: () => void) {
  summaryListeners.add(listener);
  if (summaryListeners.size === 1) {
    stopSummary = subscribeMcp(() => void refreshSummary()) ?? undefined;
    void refreshSummary();
  }
  return () => {
    summaryListeners.delete(listener);
    if (!summaryListeners.size) {
      // 아무도 보지 않으면 값도 버린다 — 다음에 볼 때는 이미 낡았다.
      stopSummary?.();
      stopSummary = undefined;
      generation++;
      again = false;
      summary = null;
    }
  };
}

const subscribeNothing = () => () => {};
const readSummary = () => summary;

/** 요약. enabled 가 false 면 구독하지 않는다(홈이 숨어 MCP 화면이 보이지 않는 동안). */
export function useMcpSummary(enabled = true): McpSummary | null {
  return useSyncExternalStore(
    enabled ? subscribeSummary : subscribeNothing,
    readSummary,
    readSummary,
  );
}

/** MCP 화면의 탭: 에이전트 연결(등록과 에이전트 허용, 처음 보이는 탭) · 호스트 권한 · 활동. */
export type McpTab = "setup" | "hosts" | "activity";
export interface McpView {
  tab: McpTab;
  /** 활동에서 고른 호스트. 빈 값이면 전체 활동. */
  host: string;
}

let view: McpView = { tab: "setup", host: "" };
const viewListeners = new Set<() => void>();

export function showMcpView(next: Partial<McpView>) {
  const merged: McpView = {
    tab: next.tab ?? view.tab,
    host: next.host ?? view.host,
  };
  if (merged.tab === view.tab && merged.host === view.host) return;
  view = merged;
  for (const listener of viewListeners) listener();
}

function subscribeView(listener: () => void) {
  viewListeners.add(listener);
  return () => {
    viewListeners.delete(listener);
  };
}
const readView = () => view;

export function useMcpView(): McpView {
  return useSyncExternalStore(subscribeView, readView, readView);
}
