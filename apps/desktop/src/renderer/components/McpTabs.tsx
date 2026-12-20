import {
  subscribeMcp,
  mcpJobApi,
  answerMcpPrompt,
} from "../services/desktop/external-mcp";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { McpControl, McpRow } from "../../common/external-mcp";

export function McpTabs({ files = false }: { files?: boolean }) {
  const [rows, setRows] = useState<McpRow[]>([]);
  const [active, select] = useState("");
  const bar = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const { i18n } = useTranslation();
  const t = (ko: string, en: string) =>
    i18n.language.startsWith("ko") ? ko : en;
  const jobs = mcpJobApi();
  const control = (action: McpControl) => void jobs?.(action).then(setRows);
  useEffect(() => {
    if (!jobs) return;
    let live = true;
    const update = async () => {
      try {
        const data = await jobs(
          active ? { type: "detail", id: active } : undefined,
        );
        if (live) setRows(data);
      } catch {
        if (live) setRows([]);
      }
    };
    const off = subscribeMcp(update);
    void update();
    return () => {
      live = false;
      off?.();
    };
  }, [active, jobs]);
  useEffect(() => {
    if (!active) return;
    const outside = (e: PointerEvent) => {
      if (
        !bar.current?.contains(e.target as Node) &&
        !panel.current?.contains(e.target as Node)
      )
        select("");
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") select("");
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [active]);
  const visible = rows.filter((r) =>
    files ? r.name !== "run_command" : r.name === "run_command",
  );
  const tabs = new Map(visible.map((r) => [r.host, r]));
  const selected = tabs.get(active);
  useEffect(() => {
    if (active && !selected) select("");
  }, [active, selected]);
  useEffect(() => {
    if (files || !active) return;
    if (panel.current && !panel.current.contains(document.activeElement))
      panel.current.focus();
    const closeSelected = (event: Event) => {
      event.preventDefault();
      close(active);
    };
    const cycle = (event: Event) => {
      const direction = (event as CustomEvent).detail;
      const keys = [...tabs.keys()];
      const next = keys[keys.indexOf(active) + (direction === "prev" ? -1 : 1)];
      if (next && ["prev", "next"].includes(direction)) {
        event.preventDefault();
        select(next);
      } else select("");
    };
    window.addEventListener("mcp-close", closeSelected);
    window.addEventListener("mcp-cycle", cycle);
    return () => {
      window.removeEventListener("mcp-close", closeSelected);
      window.removeEventListener("mcp-cycle", cycle);
    };
  }, [files, active, rows]);
  if (!visible.length && !files) return null;
  const states: Record<string, string> = {
    queued: t("대기 중", "Queued"),
    connecting: t("연결 중", "Connecting"),
    waiting_auth: t("인증 대기", "Waiting for authentication"),
    running: t("실행 중", "Running"),
    succeeded: t("완료", "Completed"),
    failed: t("실패", "Failed"),
    cancelled: t("취소됨", "Cancelled"),
    cancelling: t("취소 중", "Cancelling"),
    unknown: t("결과 미확인", "Unknown"),
  };
  const names: Record<string, string> = {
    upload_file: t("업로드", "Upload"),
    download_file: t("다운로드", "Download"),
    list_files: t("파일 목록", "List files"),
    run_command: t("명령", "Command"),
  };
  const item = (r: McpRow) => (
    <article key={r.id} className="border-b border-[var(--border)] py-3">
      <div className="flex items-center gap-3 text-sm">
        <strong>
          {files ? r.label + " · " : ""}
          {r.program?.split("/").pop()}
        </strong>
        {new Date(r.start).toLocaleTimeString()} · {names[r.name]} ·{" "}
        {states[r.state] ?? r.state} {r.reason} ·{" "}
        {(((r.end ?? Date.now()) - r.start) / 1000).toFixed(1)}s
        {files && r.bytes !== undefined && (
          <span>
            {r.bytes} / {r.total} B
          </span>
        )}
        {!r.done && (
          <button
            type="button"
            className="ml-auto rounded border px-3 py-1"
            disabled={r.state === "cancelling"}
            onClick={() => control({ type: "stop", id: r.id })}
          >
            {t("중지", "Stop")}
          </button>
        )}
      </div>
      {r.prompt && (
        <form
          key={r.prompt.challengeId}
          className="grid gap-2 py-3"
          onSubmit={(event) => {
            event.preventDefault();
            const prompt = r.prompt!;
            const form = event.currentTarget;
            const data = new FormData(form);
            const responses = prompt.labels.map((_, index) =>
              String(data.get(String(index)) ?? ""),
            );
            form.reset();
            void answerMcpPrompt({
              sessionId: prompt.sessionId,
              endpointId: prompt.endpointId,
              challengeId: prompt.challengeId,
              responses,
            });
          }}
        >
          <p>{r.prompt.instruction}</p>
          {r.prompt.labels.map((label, index) => (
            <label key={index}>
              {label}{" "}
              <input autoComplete="off" type="password" name={String(index)} />
            </label>
          ))}
          <button type="submit">
            {t("인증 응답 보내기", "Submit authentication")}
          </button>
        </form>
      )}
      {r.passwordRequest && (
        <form
          key={r.passwordRequest.challenge}
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const value = String(new FormData(form).get("password") ?? "");
            form.reset();
            control({
              type: "password",
              id: r.id,
              challenge: r.passwordRequest!.challenge,
              value,
            });
          }}
        >
          <label>
            {r.passwordRequest.label} ·{" "}
            {t(
              "이번 연결에만 사용할 비밀번호",
              "Password for this connection only",
            )}{" "}
            <input
              required
              autoComplete="off"
              type="password"
              name="password"
            />
          </label>
          <button type="submit">{t("연결", "Connect")}</button>
        </form>
      )}
      {r.command && (
        <pre className="mt-3 whitespace-pre-wrap break-all text-[var(--text)]">
          $ {r.command}
        </pre>
      )}
      {r.output && (
        <pre className="mt-2 whitespace-pre-wrap break-all opacity-80">
          {r.output}
        </pre>
      )}
    </article>
  );
  if (files) {
    const running = rows.filter((r) => !r.done);
    if (!running.length) return null;
    return (
      <details open>
        <summary>
          {t("진행 중인 작업", "Active operations")} · SSH{" "}
          {running.filter((r) => r.name === "run_command").length} · SFTP{" "}
          {running.filter((r) => r.name !== "run_command").length}
        </summary>
        {running.map(item)}
      </details>
    );
  }
  function close(host?: string) {
    const count = visible.filter(
      (r) => !r.done && (!host || host === r.host),
    ).length;
    if (
      count &&
      !window.confirm(
        t(
          `MCP 탭 ${host ? 1 : tabs.size}개를 닫고 작업 ${count}개를 중지할까요?`,
          `Close ${host ? 1 : tabs.size} MCP tabs and stop ${count} jobs?`,
        ),
      )
    )
      return;
    control(host ? { type: "close", id: host } : { type: "closeAll" });
    if (!host || active === host) select("");
  }
  return (
    <div
      ref={bar}
      className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
    >
      {[...tabs].map(([host, r]) => {
        const running = visible.filter((x) => x.host === host && !x.done);
        return (
          <div
            key={host}
            className={`flex items-center rounded-lg border border-white/10 px-2 text-xs ${active === host ? "bg-[var(--app-bg)] text-[var(--text)]" : "bg-white/10 text-white"}`}
          >
            <button
              type="button"
              onClick={() => select(host)}
              className="max-w-52 truncate py-2"
            >
              MCP · {r.label}{" "}
              {running.some((x) => x.state === "waiting_auth")
                ? "🔑"
                : running.length || ""}
            </button>
            <button
              type="button"
              aria-label={t("탭 닫기", "Close tab")}
              onClick={() => close(host)}
              className="pl-2"
            >
              ×
            </button>
          </div>
        );
      })}
      {selected &&
        createPortal(
          <section
            ref={panel}
            tabIndex={-1}
            className="fixed inset-x-0 bottom-0 z-30 select-text overflow-auto bg-[var(--app-bg)] px-8 text-[var(--text)]"
            style={{
              top:
                bar.current?.closest("header")?.getBoundingClientRect()
                  .bottom ||
                bar.current?.getBoundingClientRect().bottom ||
                48,
            }}
          >
            <div className="sticky top-0 flex items-center gap-4 bg-[var(--app-bg)] py-4 text-sm">
              <strong className="mr-auto">
                MCP · {selected.label} ·{" "}
                {selected.connected
                  ? t("연결됨", "Connected")
                  : t("연결 안 됨", "Disconnected")}
              </strong>
              <button onClick={() => control({ type: "clearFinished" })}>
                {t("연결이 종료된 MCP 탭 닫기", "Close disconnected MCP tabs")}
              </button>
              <button onClick={() => close()}>
                {t("MCP 탭 모두 닫기", "Close all MCP tabs")}
              </button>
              <button onClick={() => select("")}>
                {t("돌아가기", "Back")}
              </button>
            </div>
            {visible.filter((r) => r.host === active).map(item)}
          </section>,
          document.body,
        )}
    </div>
  );
}
