// MCP 활동. 에이전트가 실행한 명령과 파일 전송을 보여 준다.
//
// 진행 중·인증 대기와, 이유가 있는 실패는 두 줄로 펼쳐 두고, 끝난 작업은 한 줄씩 접어 둔다(누르면 펼침). 처음에는
// 일부만 그리고 "더 보기"로 늘린다. 호스트 칩으로 한 호스트의 작업만 본다.
//
// 목록은 모든 창이 같은 것을 받는다. 끊기 확인의 개수는 메인이 센 요약으로 정한다 — 창이 보고 있는 호스트만
// 세면 실행 중인 명령을 확인 없이 끊는다.
//
// 끝난 명령의 출력은 바뀌지 않으므로 한 번 받으면 다시 묻지 않는다(가진 것은 have 로 알린다). 작은 출력은
// 메인이 함께 보내고(처음부터 펼침), 큰 것은 사용자가 펼칠 때 받는다. 출력은 보고 있는 호스트의 것만 오간다.
// 펼침 상태는 작업 id 로 들고 있어 갱신이 와도 접히지 않는다.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { McpChange, McpControl, McpRow } from "../../common/external-mcp";
import { describeMcpAgent } from "../../common/mcp-name";
import { getFormatLocale } from "../i18n";
import { cn } from "../lib/cn";
import { formatFileSize } from "../lib/file-size";
import {
  mcpJobApi,
  readMcpSummary,
  subscribeMcp,
} from "../services/desktop/external-mcp";
import { Button } from "../ui";
import { McpAgentName } from "./McpAgentName";
import { McpBadge, jobTone } from "./McpBadge";
import { showMcpView, useMcpView } from "./mcp-state";

// 이 크기 이하의 출력은 처음부터 펼친다.
const INLINE_OUTPUT = 2048;
// 처음에 그리는 작업 수. "더 보기" 한 번에 이만큼 늘린다.
const PAGE = 20;

interface Output {
  stdout: string;
  stderr: string;
}

interface HostEntry {
  host: string;
  label: string;
  connected: boolean;
  agents: string[];
  running: number;
  waiting: number;
}

const transfers = new Set(["upload_file", "download_file"]);

// 모든 줄이 같은 칸을 쓴다: 상태 · 호스트 · 작업 · 에이전트 · 시간. 펼쳐 둔 줄도 첫 줄을 여기에 맞춰, 에이전트와 시간이
// 접은 줄과 같은 자리(오른쪽)에 온다. 상태와 시간은 글자 폭이 줄마다 달라 최소 너비를 둔다 — 없으면 옆 칸이 밀린다.
const columns =
  "grid w-full grid-cols-[minmax(5rem,auto)_minmax(3rem,8rem)_minmax(0,1fr)_minmax(0,9rem)_minmax(4rem,auto)] items-center gap-3 text-xs text-[var(--text-soft)]";

// 이유가 상태와 같은 말이면 두 번 쓰지 않는다(취소됨 · 취소됨).
function showsReason(row: McpRow) {
  return (
    !!row.reason &&
    row.reason !== row.state &&
    !(row.state === "unknown" && row.reason === "unknown")
  );
}

export function McpTabs({ active = true }: { active?: boolean }) {
  const { t: translate } = useTranslation();
  const { host } = useMcpView();
  const jobs = mcpJobApi();
  const [rows, setRows] = useState<McpRow[]>([]);
  // 목록 읽기 실패와 중지·끊기 같은 조작 실패. 읽기가 다시 되어도 조작 실패는 남겨 둔다.
  const [problem, setProblem] = useState<"load" | "control" | null>(null);
  // 사용자가 접거나 펼친 출력. 없으면 크기로 정한다(작으면 펼침).
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState("");
  // 사용자가 펼친 한 줄짜리(끝난) 작업.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [limit, setLimit] = useState(PAGE);
  const [now, setNow] = useState(() => Date.now());
  const outputs = useRef(new Map<string, Output>());
  const rowsRef = useRef<McpRow[]>([]);
  const sequence = useRef(0);
  // 받아 온 목록 수. 입력칸으로 커서를 옮기라는 요청이 온 뒤 새 목록을 받았는지 가린다.
  const loads = useRef(0);
  const list = useRef<HTMLDivElement | null>(null);

  const isOpen = useCallback(
    (row: McpRow) => toggled[row.id] ?? (row.outputBytes ?? 0) <= INLINE_OUTPUT,
    [toggled],
  );

  const load = useCallback(async () => {
    if (!jobs) return;
    const mine = ++sequence.current;
    // 보고 있는 호스트에서 펼쳤는데 아직 없는 큰 출력. 최근 것부터 — 메인은 한 번에 몇 개까지만 준다.
    const output = rowsRef.current
      .filter(
        (row) =>
          (!host || row.host === host) &&
          (row.outputBytes ?? 0) > INLINE_OUTPUT &&
          isOpen(row) &&
          !outputs.current.has(row.id),
      )
      .map((row) => row.id)
      .reverse();
    try {
      const next = await jobs({
        type: "detail",
        id: host,
        output,
        have: [...outputs.current.keys()],
      });
      if (mine !== sequence.current) return;
      for (const row of next)
        if (row.stdout !== undefined || row.stderr !== undefined)
          outputs.current.set(row.id, {
            stdout: row.stdout ?? "",
            stderr: row.stderr ?? "",
          });
      const ids = new Set(next.map((row) => row.id));
      for (const id of outputs.current.keys())
        if (!ids.has(id)) outputs.current.delete(id);
      rowsRef.current = next;
      loads.current++;
      setRows(next);
      setProblem((current) => (current === "load" ? null : current));
    } catch {
      if (mine === sequence.current) setProblem("load");
    }
  }, [jobs, host, isOpen]);

  useEffect(() => {
    if (!active || !jobs) return;
    void load();
    const off = subscribeMcp(() => void load());
    return () => {
      off?.();
      // 늦게 온 답은 버린다(호스트를 바꿨거나 화면을 떠났다).
      sequence.current++;
    };
  }, [active, jobs, load]);

  const running = rows.some((row) => !row.done);
  useEffect(() => {
    if (!active || !running) return;
    // 실행 중인 작업의 소요 시간을 1초마다 다시 그린다.
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, running]);

  // 고른 호스트의 작업이 모두 사라지면(종료 기록 정리) 전체 활동으로 돌아간다. 막 고른 호스트가 아직 목록에
  // 없을 때는 기다린다 — 알림으로 들어온 직후에는 목록이 한 박자 늦다.
  const shown = useRef(false);
  useEffect(() => {
    shown.current = false;
    setLimit(PAGE);
  }, [host]);
  useEffect(() => {
    if (!host) return;
    if (rows.some((row) => row.host === host)) shown.current = true;
    else if (shown.current) showMcpView({ host: "" });
  }, [rows, host]);

  const control = async (action: McpControl) => {
    try {
      await jobs?.(action);
      setProblem((current) => (current === "control" ? null : current));
    } catch {
      setProblem("control");
    }
    await load();
  };

  const hosts = useMemo(() => {
    const map = new Map<string, HostEntry>();
    for (const row of rows) {
      // 앱의 저장 데이터를 다룬 작업(포트포워딩 규칙·호스트·스니펫 등)은 연결이 아니라 호스트 칩을 만들지 않는다 — 전체에서 본다.
      if (!row.host) continue;
      const entry = map.get(row.host) ?? {
        host: row.host,
        label: row.label,
        connected: false,
        agents: [],
        running: 0,
        waiting: 0,
      };
      entry.label = row.label;
      entry.connected ||= row.connected;
      if (!entry.agents.includes(row.program)) entry.agents.push(row.program);
      if (!row.done) {
        if (row.state === "waiting_auth") entry.waiting++;
        else entry.running++;
      }
      map.set(row.host, entry);
    }
    return [...map.values()];
  }, [rows]);

  async function close(target?: string) {
    const summary = await readMcpSummary().catch(() => null);
    const commands = summary
      ? target
        ? (summary.commands[target] ?? 0)
        : Object.values(summary.commands).reduce((sum, n) => sum + n, 0)
      : rows.filter(
          (row) =>
            row.name === "run_command" &&
            !row.done &&
            (!target || row.host === target),
        ).length;
    if (commands > 0) {
      const message = target
        ? translate("mcp.activity.closeConfirm", {
            host: hosts.find((entry) => entry.host === target)?.label ?? "",
            count: commands,
          })
        : translate("mcp.activity.closeAllConfirm", {
            hosts:
              summary?.connections.length ??
              hosts.filter((entry) => entry.connected).length,
            count: commands,
          });
      if (!window.confirm(message)) return;
    }
    // 끝난 기록은 남는다(끊기는 실행 중인 명령만 멈춘다) — 보던 호스트에 그대로 둔다.
    await control(
      target ? { type: "close", id: target } : { type: "closeAll" },
    );
  }

  // 펼치면 load 가 바뀌어 위 구독이 다시 읽는다 — 그때 아직 없는 출력을 받는다.
  const toggle = (row: McpRow) => {
    const open = !isOpen(row);
    setToggled((current) => ({ ...current, [row.id]: open }));
  };

  const copy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      setTimeout(
        () => setCopied((current) => (current === id ? "" : current)),
        2000,
      );
    } catch {
      setCopied("");
    }
  };

  const duration = (row: McpRow) => {
    const ms = Math.max(0, (row.end ?? now) - row.start);
    if (ms < 60000)
      return translate("mcp.activity.seconds", {
        value: (ms / 1000).toFixed(1),
      });
    const total = Math.floor(ms / 1000);
    return translate("mcp.activity.minutes", {
      minutes: Math.floor(total / 60),
      seconds: total % 60,
    });
  };

  const percentOf = (row: McpRow) =>
    row.total && row.total > 0
      ? Math.min(100, Math.round(((row.bytes ?? 0) / row.total) * 100))
      : undefined;
  const failureOf = (row: McpRow) => row.displayMessage ?? row.message;
  // 펼쳐 두는 작업: 진행 중·인증 대기와, Dolgate 가 이유를 남긴 실패. 나머지 끝난 작업은 한 줄로 접는다.
  const opensByDefault = (row: McpRow) =>
    !row.done ||
    ((row.state === "failed" || row.state === "unknown") && !!failureOf(row));
  const statusBadge = (row: McpRow) => (
    <McpBadge tone={jobTone(row.state)} className="justify-self-start">
      {translate("mcp.status." + row.state, { defaultValue: row.state })}
    </McpBadge>
  );
  const time = (row: McpRow) =>
    new Date(row.start).toLocaleTimeString(getFormatLocale(), {
      hour: "2-digit",
      minute: "2-digit",
    });
  const operation = (row: McpRow) =>
    translate("mcp.operation." + row.name, { defaultValue: row.name });
  // 원격 화면에 한 조작들(WIN+R · 변경 대기 · 글자 7자 · ENTER). 친 글자는 몇 자인지만 안다.
  const stepsText = (row: McpRow) =>
    (row.steps ?? [])
      .map(({ type, keys, chars }) => {
        if (chars !== undefined) return translate("mcp.step.typed", { count: chars });
        if (keys && (type === "key_press" || type === "hotkey")) return keys;
        return translate("mcp.step." + type, { keys, defaultValue: type });
      })
      .join(" · ");
  // 한 줄로 접힌 작업에 보이는 것: 명령(0 이 아닌 종료 코드) 또는 경로와 작업·크기. 명령과 경로만 고정폭 글꼴로 쓴다 —
  // 작업 이름까지 고정폭이면 Windows 에서 한글이 거친 글꼴로 나온다.
  const summary = (row: McpRow) => {
    const code = (text: string) => <span className="font-mono">{text}</span>;
    if (row.command)
      return (
        <>
          {code("$ " + row.command)}
          {row.exitCode
            ? " · " + translate("mcp.activity.exitCode", { code: row.exitCode })
            : null}
        </>
      );
    const size = row.total ?? row.bytes;
    return (
      <>
        {row.subject ?? (row.remotePath ? code(row.remotePath) : null)}
        {row.subject || row.remotePath ? " " : null}
        {operation(row) +
          // 저장은 새로 만든 것인지 고친 것인지 붙인다(지우기는 작업 이름이 이미 말한다).
          (row.change && row.change !== "delete"
            ? " · " + translate("mcp.change.kind." + row.change)
            : "") +
          (size ? " · " + formatFileSize(size) : "") +
          (row.steps?.length ? " · " + stepsText(row) : "")}
      </>
    );
  };
  // 바꾼 칸 하나의 값: 만들면 넣은 값, 지우면 있던 값, 고치면 전 → 후. 비밀값은 값 없이 넣음·바꿈만.
  const changeText = (row: McpRow, change: McpChange) => {
    if (change.secret)
      return translate(
        row.change === "create" ? "mcp.change.secretSet" : "mcp.change.secretChanged",
      );
    const none = translate("mcp.change.none");
    if (row.change === "create") return change.after ?? none;
    if (row.change === "delete") return change.before ?? none;
    return (change.before ?? none) + " → " + (change.after ?? none);
  };

  // 줄의 다섯 칸(columns). 호스트 이름이 칸보다 길면 …로 줄이고 전체는 툴팁으로 보인다(에이전트 칸과 같다).
  const cells = (row: McpRow, what: ReactNode) => (
    <>
      {statusBadge(row)}
      <span
        title={row.label}
        className={cn(
          "truncate text-[0.82rem] text-[var(--text)]",
          opensByDefault(row) && "font-bold",
        )}
      >
        {row.label}
      </span>
      {what}
      <McpAgentName agentKey={row.program} compact />
      <span className="text-right tabular-nums">{time(row)}</span>
    </>
  );

  // 작업 이름 옆에 붙는 이유·종료 코드·걸린 시간. 에이전트 칸에는 주의 아이콘뿐이라, 확인되지 않은 위치의 에이전트는
  // 여기에 글자로 다시 적는다.
  const facts = (row: McpRow) => (
    <>
      {showsReason(row) ? (
        <span>
          {translate("mcp.reason." + row.reason, {
            defaultValue: row.reason,
          })}
        </span>
      ) : null}
      {row.exitCode !== undefined ? (
        <span>
          {translate("mcp.activity.exitCode", { code: row.exitCode })}
        </span>
      ) : null}
      {/* 앱이 꺼져 끝을 모르는 지난 기록은 걸린 시간도 모른다. */}
      {row.reason === "interrupted" ? null : <span>{duration(row)}</span>}
      {describeMcpAgent(row.program).unverified ? (
        <McpAgentName agentKey={row.program} />
      ) : null}
    </>
  );

  // 진행 막대·경로·실패 이유·입력칸(접속 비밀번호·OTP)·명령·출력.
  const detail = (row: McpRow) => {
    const output = outputs.current.get(row.id);
    const open = isOpen(row);
    const hasOutput = row.outputBytes !== undefined || !!row.output;
    const percent = percentOf(row);
    const failure = failureOf(row);
    return (
      <>
        {transfers.has(row.name) &&
        (percent !== undefined || (row.bytes ?? 0) > 0) ? (
          <div className="grid gap-1">
            {percent !== undefined ? (
              <div
                role="progressbar"
                aria-label={translate("mcp.activity.progress")}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="h-2 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--surface-muted)_90%,transparent_10%)]"
              >
                <div
                  className="h-full rounded-full bg-[var(--accent-strong)]"
                  style={{ width: `${percent}%` }}
                />
              </div>
            ) : null}
            <div className="flex text-xs text-[var(--text-soft)]">
              <span>
                {formatFileSize(row.bytes ?? 0)}
                {row.total ? " / " + formatFileSize(row.total) : ""}
              </span>
              {percent !== undefined ? (
                <span className="ml-auto">{percent}%</span>
              ) : null}
            </div>
          </div>
        ) : null}
        {row.remotePath ? (
          <p className="m-0 select-text break-all font-mono text-[0.8rem] text-[var(--text)]">
            {row.remotePath}
          </p>
        ) : null}
        {row.subject ? (
          <p className="m-0 select-text break-all text-[0.82rem] text-[var(--text)]">
            {row.subject}
          </p>
        ) : null}
        {row.steps?.length ? (
          <p className="m-0 select-text break-words text-[0.82rem] text-[var(--text)]">
            {stepsText(row)}
          </p>
        ) : null}
        {row.changes?.length ? (
          <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[0.82rem]">
            {row.changes.map((change, index) => (
              <Fragment key={change.field + ":" + index}>
                <dt className="text-[var(--text-soft)]">
                  {translate("mcp.change.field." + change.field, {
                    defaultValue: change.field,
                  })}
                </dt>
                <dd className="m-0 select-text break-all text-[var(--text)]">
                  {changeText(row, change)}
                </dd>
              </Fragment>
            ))}
          </dl>
        ) : null}
        {failure ? (
          <p className="m-0 select-text break-all text-[0.82rem] text-[var(--danger-text)]">
            {failure}
          </p>
        ) : null}
        {row.command ? (
          <pre className="m-0 select-text whitespace-pre-wrap break-all font-mono text-[0.8rem] text-[var(--text)]">
            $ {row.command}
          </pre>
        ) : null}
        {hasOutput ? (
          <div className="grid gap-2">
            <button
              type="button"
              aria-expanded={open}
              onClick={() => toggle(row)}
              className="justify-self-start text-xs font-semibold text-[var(--text-soft)] hover:text-[var(--text)]"
            >
              <span aria-hidden="true">{open ? "▾ " : "▸ "}</span>
              {translate("mcp.activity.output")}
              {row.outputBytes !== undefined
                ? " · " + formatFileSize(row.outputBytes)
                : ""}
            </button>
            {open ? (
              output ? (
                <>
                  {output.stdout ? (
                    <pre className="m-0 max-h-80 select-text overflow-auto whitespace-pre-wrap break-all rounded-[10px] bg-[var(--surface-muted)] p-3 font-mono text-[0.78rem] text-[var(--text)]">
                      {output.stdout}
                    </pre>
                  ) : null}
                  {output.stderr ? (
                    <div className="grid gap-1">
                      <span className="text-[0.7rem] font-semibold uppercase tracking-[0.12em] text-[var(--text-soft)]">
                        stderr
                      </span>
                      <pre className="m-0 max-h-60 select-text overflow-auto whitespace-pre-wrap break-all rounded-[10px] bg-[var(--danger-bg)] p-3 font-mono text-[0.78rem] text-[var(--danger-text)]">
                        {output.stderr}
                      </pre>
                    </div>
                  ) : null}
                  {!output.stdout && !output.stderr ? (
                    <p className="m-0 text-xs text-[var(--text-soft)]">
                      {translate("mcp.activity.noOutput")}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-soft)]">
                    {row.truncated ? (
                      <span>{translate("mcp.activity.truncated")}</span>
                    ) : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void copy(
                          row.id,
                          [output.stdout, output.stderr]
                            .filter(Boolean)
                            .join("\n"),
                        )
                      }
                    >
                      {copied === row.id
                        ? translate("mcp.activity.copied")
                        : translate("mcp.activity.copy")}
                    </Button>
                  </div>
                </>
              ) : row.output ? (
                // 예전 메인은 stdout·stderr·종료 코드를 한 글로 보냈다.
                <pre className="m-0 max-h-80 select-text overflow-auto whitespace-pre-wrap break-all rounded-[10px] bg-[var(--surface-muted)] p-3 font-mono text-[0.78rem] text-[var(--text)]">
                  {row.output}
                </pre>
              ) : (
                <p className="m-0 text-xs text-[var(--text-soft)]">
                  {translate("mcp.activity.loadingOutput")}
                </p>
              )
            ) : null}
          </div>
        ) : null}
      </>
    );
  };

  // 펼쳐 둔 작업(두 줄 이상).
  const full = (row: McpRow) => (
    <article
      key={row.id}
      className="grid gap-[0.6rem] border-t border-[var(--border)] py-3"
    >
      <div className={columns}>
        {cells(
          row,
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-[0.8rem] text-[var(--text)]">
              {operation(row)}
            </span>
            {facts(row)}
            {!row.done ? (
              <Button
                size="sm"
                variant="secondary"
                className="ml-auto"
                disabled={row.state === "cancelling"}
                onClick={() => void control({ type: "stop", id: row.id })}
              >
                {translate("mcp.activity.stop")}
              </Button>
            ) : null}
          </div>,
        )}
      </div>
      {detail(row)}
    </article>
  );

  // 한 줄로 접은 끝난 작업. 누르면 펼친다 — 그 줄에 이미 있는 상태·호스트·에이전트·시간은 다시 적지 않는다.
  const compact = (row: McpRow) => {
    const open = expanded[row.id] ?? false;
    return (
      <article key={row.id} className="border-t border-[var(--border)]">
        <button
          type="button"
          aria-expanded={open}
          onClick={() =>
            setExpanded((current) => ({ ...current, [row.id]: !open }))
          }
          className={cn(
            columns,
            "py-2 text-left hover:bg-[color-mix(in_srgb,var(--surface-muted)_70%,transparent_30%)]",
          )}
        >
          {cells(
            row,
            <span className="truncate text-[0.8rem] text-[var(--text)]">
              {summary(row)}
            </span>,
          )}
        </button>
        {open ? (
          <div className="grid gap-[0.6rem] pb-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-soft)]">
              <span>{operation(row)}</span>
              {facts(row)}
            </div>
            {detail(row)}
          </div>
        ) : null}
      </article>
    );
  };

  const chip = (
    key: string,
    pressed: boolean,
    onClick: () => void,
    children: ReactNode,
  ) => (
    <button
      type="button"
      key={key}
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-3 py-[0.2rem] text-[0.82rem] text-[var(--text)]",
        pressed
          ? "border-[var(--selection-border)] bg-[var(--selection-tint)]"
          : "border-[var(--border)] hover:bg-[color-mix(in_srgb,var(--surface-muted)_88%,transparent_12%)]",
      )}
    >
      {children}
    </button>
  );

  const live = rows.filter((row) => !row.done);
  const waiting = live.filter((row) => row.state === "waiting_auth");
  const failed = rows.filter(
    (row) => row.state === "failed" || row.state === "unknown",
  ).length;
  const selected = hosts.find((entry) => entry.host === host);
  // 끊을 것이 있을 때만 — 열린 연결이나 실행 중인 명령.
  const closable =
    !!selected &&
    (selected.connected ||
      live.some(
        (row) => row.host === selected.host && row.name === "run_command",
      ));
  const ordered = rows
    .filter((row) => !host || row.host === host)
    .reverse()
    .sort(
      (a, b) =>
        Number(b.state === "waiting_auth") - Number(a.state === "waiting_auth"),
    );
  const visible = ordered.slice(0, limit);
  const more = ordered.length - visible.length;
  const counts = [
    live.length - waiting.length
      ? translate("mcp.activity.runningCount", {
          count: live.length - waiting.length,
        })
      : "",
    waiting.length
      ? translate("mcp.activity.waitingCount", { count: waiting.length })
      : "",
    failed ? translate("mcp.activity.failedCount", { count: failed }) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <section className="grid gap-3 rounded-[12px] border border-[var(--border)] bg-[var(--surface-elevated)] p-[1.1rem]">
      <header className="flex flex-wrap items-center gap-3">
        <h3 className="m-0 text-[0.95rem] font-semibold text-[var(--text)]">
          {translate("mcp.activity.title")}
        </h3>
        {counts ? (
          <span className="text-xs text-[var(--text-soft)]">{counts}</span>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          onClick={() => void control({ type: "clearFinished" })}
        >
          {translate("mcp.activity.clearFinished")}
        </Button>
        <Button size="sm" variant="secondary" onClick={() => void close()}>
          {translate("mcp.activity.disconnectAll")}
        </Button>
      </header>
      {problem ? (
        <p
          role="alert"
          className="m-0 select-text text-[0.82rem] text-[var(--danger-text)]"
        >
          {translate(
            problem === "load"
              ? "mcp.activity.loadFailed"
              : "mcp.activity.controlFailed",
          )}
        </p>
      ) : null}
      {rows.length ? (
        <div className="flex flex-wrap items-center gap-2">
          {chip(
            "",
            !host,
            () => showMcpView({ host: "" }),
            <>{translate("mcp.activity.allCount", { count: rows.length })}</>,
          )}
          {hosts.map((entry) =>
            chip(
              entry.host,
              entry.host === host,
              () => showMcpView({ host: entry.host }),
              <>
                <span
                  aria-hidden="true"
                  className={
                    entry.connected
                      ? "text-[var(--success-text)]"
                      : "text-[var(--text-soft)]"
                  }
                >
                  {entry.connected ? "●" : "○"}
                </span>
                {entry.label}
                <span className="sr-only">
                  {" · " +
                    translate(
                      entry.connected
                        ? "mcp.activity.hostConnected"
                        : "mcp.activity.hostDisconnected",
                    )}
                </span>
                <span className="text-[var(--text-soft)]">
                  {rows.filter((row) => row.host === entry.host).length}
                </span>
                {entry.waiting ? (
                  <span className="font-semibold text-[var(--accent-strong)]">
                    {" · " + translate("mcp.activity.authNeeded")}
                  </span>
                ) : null}
              </>,
            ),
          )}
          {selected && closable ? (
            <Button
              size="sm"
              variant="secondary"
              className="ml-auto"
              onClick={() => void close(selected.host)}
            >
              {translate("mcp.activity.disconnectHost", {
                host: selected.label,
              })}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div ref={list} className="grid min-w-0">
        {!rows.length ? (
          <p className="m-0 p-8 text-center text-[var(--text-soft)]">
            {translate("mcp.activity.empty")}
          </p>
        ) : null}
        {visible.map((row) => (opensByDefault(row) ? full(row) : compact(row)))}
      </div>
      {rows.length ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3 text-xs text-[var(--text-soft)]">
          {more > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setLimit((current) => current + PAGE)}
            >
              {translate("mcp.activity.more", { count: more })}
            </Button>
          ) : null}
          <span>{translate("mcp.activity.keepsRecent")}</span>
        </div>
      ) : null}
    </section>
  );
}
