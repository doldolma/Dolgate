import { describe, expect, it, vi } from "vitest";
import {
  forgetMcpHostRules,
  McpHostRuleStore,
  onMcpHostRulesChanged,
  setMcpHostRule,
  type McpHostRuleStorage,
} from "./mcp-host-rules";
import type { DesktopStateFile } from "./state-storage";

function storage(
  rules: DesktopStateFile["settings"]["mcpHostRules"] = [],
  serverAt: Record<string, number> = {},
  outbox: DesktopStateFile["data"]["syncOutbox"] = [],
) {
  const state = {
    settings: { mcpHostRules: rules },
    sync: { position: { cursor: null, serverAt } },
    data: { syncOutbox: outbox },
  } as unknown as DesktopStateFile;
  const updates = vi.fn();
  const store: McpHostRuleStorage = {
    getState: () => state,
    updateState: (mutator) => {
      updates();
      mutator(state);
      return state;
    },
  };
  return { store, state, updates };
}

const t0 = "2026-12-01T00:00:00.000Z";
const now = "2026-12-22T00:00:00.000Z";

describe("MCP 호스트 권한 저장", () => {
  it("정하고 바꾸고 지운다 — 지우면 지움을 올리고, 바뀔 때마다 알린다", () => {
    const { store, state } = storage();
    const outbox = { upsertDeletion: vi.fn() };
    const changed = vi.fn();
    const off = onMcpHostRulesChanged(changed);
    try {
      expect(setMcpHostRule(store, outbox, "group", "g1", "block", now)).toBe(true);
      expect(state.settings.mcpHostRules).toEqual([
        { id: "group:g1", target: "group", targetId: "g1", access: "block", updatedAt: now },
      ]);
      // 같은 값으로 다시 정하면 아무것도 하지 않는다.
      expect(setMcpHostRule(store, outbox, "group", "g1", "block", now)).toBe(false);
      expect(setMcpHostRule(store, outbox, "group", "g1", "ask", now)).toBe(true);
      expect(state.settings.mcpHostRules[0]).toMatchObject({ access: "ask" });
      // 시각은 앞선 시각보다 뒤로 적는다(같은 시각에 고쳐도).
      expect(Date.parse(state.settings.mcpHostRules[0]!.updatedAt)).toBeGreaterThan(Date.parse(now));
      expect(setMcpHostRule(store, outbox, "group", "g1", null, now)).toBe(true);
      expect(state.settings.mcpHostRules).toEqual([]);
      expect(outbox.upsertDeletion).toHaveBeenCalledWith("mcpHostRules", "group:g1", expect.any(String));
      expect(setMcpHostRule(store, outbox, "group", "g1", null, now)).toBe(false);
      expect(changed).toHaveBeenCalledTimes(3);
    } finally {
      off();
    }
  });

  it("다른 기기 시계가 빨라 서버 시각이 앞서 있으면 그보다 뒤로 적는다", () => {
    const later = "2027-01-01T00:00:00.000Z";
    const { store, state } = storage([], { "mcpHostRules\0host:h1": Date.parse(later) });
    setMcpHostRule(store, { upsertDeletion: vi.fn() }, "host", "h1", "ask", now);
    expect(Date.parse(state.settings.mcpHostRules[0]!.updatedAt)).toBe(Date.parse(later) + 1);
  });

  it("지운 규칙을 다시 정하면 남아 있던 지움 대기를 거둔다", () => {
    const { store, state } = storage([], {}, [
      { kind: "mcpHostRules", recordId: "host:h1", deletedAt: t0 },
      { kind: "hosts", recordId: "h9", deletedAt: t0 },
    ]);
    setMcpHostRule(store, { upsertDeletion: vi.fn() }, "host", "h1", "block", now);
    expect(state.data.syncOutbox).toEqual([{ kind: "hosts", recordId: "h9", deletedAt: t0 }]);
  });

  it("지운 호스트·그룹의 규칙만 지우고, 지울 것이 없으면 상태 파일을 건드리지 않는다", () => {
    const rules = [
      { id: "host:h1", target: "host" as const, targetId: "h1", access: "block" as const, updatedAt: t0 },
      { id: "host:h2", target: "host" as const, targetId: "h2", access: "ask" as const, updatedAt: t0 },
      { id: "group:h1", target: "group" as const, targetId: "h1", access: "ask" as const, updatedAt: t0 },
    ];
    const { store, state, updates } = storage(rules);
    const outbox = { upsertDeletion: vi.fn() };
    forgetMcpHostRules(store, outbox, "host", ["h9"], now);
    forgetMcpHostRules(store, outbox, "host", [], now);
    expect(updates).not.toHaveBeenCalled();
    forgetMcpHostRules(store, outbox, "host", ["h1", "h9"], now);
    expect(state.settings.mcpHostRules.map((rule) => rule.id)).toEqual(["host:h2", "group:h1"]);
    expect(outbox.upsertDeletion).toHaveBeenCalledTimes(1);
    expect(outbox.upsertDeletion).toHaveBeenCalledWith("mcpHostRules", "host:h1", now);
  });

  it("앱 저장소는 같은 일을 한다", () => {
    const { store, state } = storage();
    const outbox = { upsertDeletion: vi.fn() };
    const rules = new McpHostRuleStore(store, outbox);
    rules.set("host", "h1", "ask");
    expect(rules.list()).toHaveLength(1);
    rules.forget("host", ["h1"]);
    expect(state.settings.mcpHostRules).toEqual([]);
    expect(outbox.upsertDeletion).toHaveBeenCalledOnce();
  });
});
