// MCP 화면의 호스트 권한 탭. 에이전트가 어느 호스트를 쓸 수 있는지 그룹·호스트별로 정한다.
//
// - 허용: 확인 없이 쓴다(아무것도 정하지 않은 것과 같다 — 기본값).
// - 매번 확인: MCP 가 그 호스트에 새로 연결할 때마다 묻는다. 묻는 것은 이 탭 맨 위와 작은 요청 창에 같이 뜬다.
// - 막음: 에이전트에게 없는 호스트처럼 — 목록에서 빠지고 요청은 거절된다.
//
// 그룹에 정하면 아래 호스트가 따라가고, 호스트에 따로 정하면 그게 먼저다. 칠한 칸은 직접 정한 값, 점선 칸은 위 그룹을
// 따르는 값이다. 누르면 바로 적용되고(저장 버튼이 없다) 내 다른 기기에도 동기화된다(개인 설정 — 팀원과 섞이지 않는다).

import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  collectGroupPaths,
  createMcpHostAccess,
  getGroupLabel,
  getParentGroupPath,
  isGroupWithinPath,
  materializeImplicitHostGroups,
  mcpHostRuleId,
  normalizeGroupPath,
  type GroupRecord,
  type HostRecord,
  type McpHostAccess,
  type McpHostRuleRecord,
} from "@shared";
import type { McpHostRuleInput } from "../../common/external-mcp";
import { describeMcpAgent } from "../../common/mcp-name";
import { cn } from "../lib/cn";
import {
  answerMcpConfirm,
  readMcpHostRules,
  setMcpHostRule,
  subscribeMcp,
} from "../services/desktop/external-mcp";
import { Button, Input } from "../ui";
import { McpBadge } from "./McpBadge";
import { useMcpSummary } from "./mcp-state";

/** 볼트 하나의 그룹·호스트(개인, 팀마다). */
export interface McpHostVault {
  id: string;
  name: string;
  groups: readonly GroupRecord[];
  hosts: readonly HostRecord[];
}

const LEVELS: readonly McpHostAccess[] = ["allow", "ask", "block"];

const levelText: Record<McpHostAccess, string> = {
  allow: "text-[var(--success-text)]",
  ask: "text-[var(--warning-text)]",
  block: "text-[var(--danger-text)]",
};

interface Row {
  key: string;
  vaultId: string;
  kind: "group" | "host";
  depth: number;
  name: string;
  /** 그룹은 그 경로, 호스트는 들어 있는 그룹 경로(없으면 null). */
  path: string | null;
  hostId?: string;
  /** 그룹 안(아래 그룹 포함)의 호스트 수. */
  count?: number;
}

const byName = (a: string, b: string) => a.localeCompare(b);

/** 볼트 하나의 트리를 줄로 편다 — 그룹(이름순) 다음에 그 바로 아래 호스트(이름순), 맨 위 호스트는 끝에. */
function rowsOf(vault: McpHostVault): Row[] {
  const paths = collectGroupPaths([...vault.groups], [...vault.hosts]);
  const hostsIn = (path: string | null) =>
    vault.hosts
      .filter((host) => normalizeGroupPath(host.groupName) === path)
      .sort((a, b) => byName(a.label, b.label));
  const rows: Row[] = [];
  const hostRow = (host: HostRecord, depth: number): Row => ({
    key: `${vault.id}\0host\0${host.id}`,
    vaultId: vault.id,
    kind: "host",
    depth,
    name: host.label,
    path: normalizeGroupPath(host.groupName),
    hostId: host.id,
  });
  const walk = (parent: string | null, depth: number) => {
    for (const path of paths
      .filter((p) => getParentGroupPath(p) === parent)
      .sort(byName)) {
      rows.push({
        key: `${vault.id}\0group\0${path}`,
        vaultId: vault.id,
        kind: "group",
        depth,
        name: getGroupLabel(path),
        path,
        count: vault.hosts.filter((host) =>
          isGroupWithinPath(normalizeGroupPath(host.groupName), path),
        ).length,
      });
      walk(path, depth + 1);
      for (const host of hostsIn(path)) rows.push(hostRow(host, depth + 1));
    }
  };
  walk(null, 0);
  for (const host of hostsIn(null)) rows.push(hostRow(host, 0));
  return rows;
}

export function McpHostAccessTab({
  vaults,
  active = true,
}: {
  vaults: readonly McpHostVault[];
  active?: boolean;
}) {
  const { t: translate } = useTranslation();
  const summary = useMcpSummary(active);
  const [rules, setRules] = useState<McpHostRuleRecord[]>([]);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    if (!active) return;
    let live = true;
    const load = () =>
      void readMcpHostRules()
        .then((next) => {
          if (live) setRules(next);
        })
        .catch(() => undefined);
    load();
    // 다른 기기에서 받은 규칙·이 기기의 다른 창에서 고친 것도 다시 읽는다.
    const off = subscribeMcp(load);
    return () => {
      live = false;
      off?.();
    };
  }, [active]);

  const access = useMemo(() => {
    const vaultById = new Map(vaults.map((vault) => [vault.id, vault]));
    const hostById = new Map<string, { vaultId: string; host: HostRecord }>();
    for (const vault of vaults)
      for (const host of vault.hosts) hostById.set(host.id, { vaultId: vault.id, host });
    const groups = new Map<string, GroupRecord[]>();
    return createMcpHostAccess({
      rules,
      hostOf: (hostId) => {
        const entry = hostById.get(hostId);
        return entry ? { vaultId: entry.vaultId, groupName: entry.host.groupName } : null;
      },
      // 기록 없이 호스트 경로로만 있는 그룹도 메인과 같은 id 로 채운다.
      groupsOf: (vaultId) => {
        let list = groups.get(vaultId);
        if (!list) {
          const vault = vaultById.get(vaultId);
          list = vault ? materializeImplicitHostGroups([...vault.groups], [...vault.hosts]) : [];
          groups.set(vaultId, list);
        }
        return list;
      },
    });
  }, [rules, vaults]);
  const ruleIds = useMemo(() => new Set(rules.map((rule) => rule.id)), [rules]);

  const change = async (input: McpHostRuleInput) => {
    try {
      setRules(await setMcpHostRule(input));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  };

  const trees = useMemo(
    () => vaults.map((vault) => ({ vault, rows: rowsOf(vault) })),
    [vaults],
  );
  const effective = (row: Row) =>
    row.kind === "host"
      ? access.host(row.hostId!).access
      : access.group(row.vaultId, row.path).access;
  const isSet = (row: Row) => {
    if (row.kind === "host") return ruleIds.has(mcpHostRuleId("host", row.hostId!));
    const record = access.groupRecord(row.vaultId, row.path);
    return !!record && ruleIds.has(mcpHostRuleId("group", record.id));
  };
  const pick = (row: Row, level: McpHostAccess | null) =>
    void change(
      row.kind === "host"
        ? { target: "host", hostId: row.hostId!, access: level }
        : { target: "group", vaultId: row.vaultId, path: row.path!, access: level },
    );

  const search = query.trim().toLowerCase();
  const filtering = !!search;
  // 보일 줄: 찾는 말에 맞는 줄과 그 위 그룹들. 찾지 않을 때는 접은 그룹 아래를 뺀다.
  const visible = (rows: Row[]) => {
    if (!filtering)
      return rows.filter((row) => {
        for (
          let at = row.kind === "group" ? getParentGroupPath(row.path) : row.path;
          at;
          at = getParentGroupPath(at)
        )
          if (closed.has(`${row.vaultId}\0${at}`)) return false;
        return true;
      });
    const keep = new Set<string>();
    for (const row of rows) {
      const hit =
        row.name.toLowerCase().includes(search) ||
        (row.kind === "group" && row.path!.toLowerCase().includes(search));
      if (!hit) continue;
      keep.add(row.key);
      for (
        let at = row.kind === "group" ? getParentGroupPath(row.path) : row.path;
        at;
        at = getParentGroupPath(at)
      )
        keep.add(`${row.vaultId}\0group\0${at}`);
    }
    return rows.filter((row) => keep.has(row.key));
  };
  const groupKeys = trees.flatMap(({ vault, rows }) =>
    rows.filter((row) => row.kind === "group").map((row) => `${vault.id}\0${row.path}`),
  );
  const confirming = summary?.confirming ?? [];
  const anyHosts = vaults.some((vault) => vault.hosts.length > 0);
  const shown = trees.map(({ vault, rows }) => ({ vault, rows: visible(rows) }));

  return (
    <section className="grid gap-3 rounded-[12px] border border-[var(--border)] bg-[var(--surface-elevated)] p-[1.1rem]">
      <div>
        <h3 className="m-0 text-[0.95rem] font-semibold text-[var(--text)]">
          {translate("mcp.tabs.hosts")}
        </h3>
        <p className="m-0 mt-1 text-xs text-[var(--text-soft)]">
          {translate("mcp.hosts.about")}
        </p>
      </div>
      {confirming.map((item) => (
        <div
          key={item.id}
          className="grid gap-1 rounded-[10px] border border-[var(--selection-border)] bg-[var(--selection-tint)] p-3"
        >
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-[var(--text)]">{item.host}</strong>
            <McpBadge tone="starting">{translate("mcp.reason.connect_confirm")}</McpBadge>
            <span className="text-xs text-[var(--text-soft)]">
              {translate("mcp.hosts.confirmMessage", {
                agent: describeMcpAgent(item.program).name,
              })}
            </span>
            <span className="ml-auto flex gap-2">
              <Button
                size="sm"
                variant="primary"
                onClick={() => void answerMcpConfirm(item.id, "allow")}
              >
                {translate("mcp.hosts.allow")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void answerMcpConfirm(item.id, "deny")}
              >
                {translate("mcp.hosts.deny")}
              </Button>
            </span>
          </div>
          <p className="m-0 text-xs text-[var(--text-soft)]">
            {translate("mcp.hosts.confirmHint")}
          </p>
        </div>
      ))}
      {failed ? (
        <p role="alert" className="m-0 text-xs text-[var(--danger-text)]">
          {translate("mcp.hosts.changeFailed")}
        </p>
      ) : null}
      {anyHosts ? (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={translate("mcp.hosts.search")}
            aria-label={translate("mcp.hosts.search")}
            className="w-[16rem] max-w-full"
          />
          <span className="ml-auto flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => setClosed(new Set())}>
              {translate("sidebar.expandAll")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setClosed(new Set(groupKeys))}>
              {translate("sidebar.collapseAll")}
            </Button>
          </span>
        </div>
      ) : (
        <p className="m-0 text-[var(--text-soft)]">{translate("mcp.hosts.empty")}</p>
      )}
      {anyHosts && filtering && shown.every(({ rows }) => rows.length === 0) ? (
        <p className="m-0 text-[var(--text-soft)]">{translate("mcp.hosts.noMatch")}</p>
      ) : null}
      {shown.map(({ vault, rows }) =>
        rows.length === 0 ? null : (
          <div key={vault.id} role="group" aria-label={vault.name}>
            {vaults.length > 1 ? (
              <div className="px-1 pb-1 pt-2 text-xs font-semibold text-[var(--text-soft)]">
                {vault.name}
              </div>
            ) : null}
            {rows.map((row) => {
              const level = effective(row);
              const set = isSet(row);
              const nested = row.depth > 0;
              const groupKey = `${row.vaultId}\0${row.path}`;
              return (
                <div
                  key={row.key}
                  data-row={row.kind}
                  className="grid grid-cols-[minmax(0,1fr)_auto_7.5rem] items-center gap-3 border-t border-[var(--border)] px-1 py-[0.35rem]"
                >
                  <div
                    className="flex min-w-0 items-center"
                    style={{ paddingLeft: `${row.depth * 1.25}rem` }}
                  >
                    {row.kind === "group" ? (
                      <button
                        type="button"
                        aria-expanded={!closed.has(groupKey)}
                        aria-label={row.name}
                        onClick={() =>
                          setClosed((current) => {
                            const next = new Set(current);
                            if (next.has(groupKey)) next.delete(groupKey);
                            else next.add(groupKey);
                            return next;
                          })
                        }
                        className="mr-1 w-4 shrink-0 text-[var(--text-soft)]"
                      >
                        <span aria-hidden="true">{closed.has(groupKey) ? "▸" : "▾"}</span>
                      </button>
                    ) : (
                      <span aria-hidden="true" className="mr-1 w-4 shrink-0" />
                    )}
                    <span
                      className={cn(
                        "truncate text-[var(--text)]",
                        row.kind === "group" && "font-semibold",
                      )}
                    >
                      {row.name}
                    </span>
                    {row.kind === "group" ? (
                      <span className="ml-2 shrink-0 text-xs text-[var(--text-soft)]">
                        {row.count}
                      </span>
                    ) : null}
                  </div>
                  <AccessPills
                    label={row.name}
                    value={level}
                    set={set}
                    onPick={(next) => pick(row, next)}
                  />
                  <div className="text-right">
                    {set ? (
                      <Button size="sm" variant="ghost" onClick={() => pick(row, null)}>
                        {"↺ " +
                          translate(nested ? "mcp.hosts.follow" : "mcp.hosts.reset")}
                      </Button>
                    ) : (
                      <span className="text-xs text-[var(--text-soft)]">
                        {translate(nested ? "mcp.hosts.inherited" : "mcp.hosts.default")}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ),
      )}
    </section>
  );
}

/**
 * 허용·매번 확인·막음 알약. 직접 정한 값은 떠 있는 칸(흰 바탕), 위 그룹을 따르는 값은 점선 칸이다 — 색과 점은 단계마다
 * 같다(허용 초록, 매번 확인 노랑, 막음 빨강).
 */
function AccessPills({
  label,
  value,
  set,
  onPick,
}: {
  label: string;
  value: McpHostAccess;
  set: boolean;
  onPick: (level: McpHostAccess) => void;
}) {
  const { t: translate } = useTranslation();
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex gap-[2px] rounded-full border border-[var(--border)] bg-[var(--surface-muted)] p-[2px]"
    >
      {LEVELS.map((level) => {
        const on = level === value;
        return (
          <button
            key={level}
            type="button"
            role="radio"
            aria-checked={on}
            data-set={on && set ? "true" : undefined}
            onClick={() => onPick(level)}
            className={cn(
              "inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-full px-[0.7rem] text-xs text-[var(--text-soft)] transition-colors hover:text-[var(--text)]",
              on && levelText[level],
              on && "font-semibold",
              on &&
                set &&
                "bg-[var(--surface-elevated)] shadow-[0_1px_2px_rgba(16,24,40,0.1),0_0_0_1px_var(--border)]",
            )}
            style={
              on && !set
                ? { outline: "1px dashed currentColor", outlineOffset: "-3px" }
                : undefined
            }
          >
            <span
              aria-hidden="true"
              className={cn(
                "h-[7px] w-[7px] rounded-full bg-current",
                on ? (set ? "opacity-100" : "opacity-75") : "opacity-30",
              )}
            />
            {translate(`mcp.hosts.access.${level}`)}
          </button>
        );
      })}
    </div>
  );
}
