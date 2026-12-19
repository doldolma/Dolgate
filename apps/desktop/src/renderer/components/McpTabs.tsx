import { mcpJobApi, answerMcpPrompt } from "../services/desktop/external-mcp";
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
    let live = true,
      timer: number;
    const update = async () => {
      try {
        const data = await jobs(
          active ? { type: "detail", id: active } : undefined,
        );
        if (live) setRows(data);
      } catch {
        if (live) setRows([]);
      } finally {
        if (live) timer = window.setTimeout(update, 1000);
      }
    };
    void update();
    return () => {
      live = false;
      window.clearTimeout(timer);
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
  if (!visible.length) return null;
  const item = (r: McpRow) => (
    <article key={r.id} className="border-b border-[var(--border)] py-3">
      <div className="flex items-center gap-3 text-sm">
        <strong>{files ? r.label : r.program.split("/").pop()}</strong>
        {new Date(r.start).toLocaleTimeString()} · {r.name} · {r.state}{" "}
        {r.reason} · {(((r.end ?? Date.now()) - r.start) / 1000) | 0}s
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
      {r.reason === "credentials_required" && (
        <p>
          {t(
            "호스트 설정에서 로그인 정보를 저장하면 계속합니다.",
            "Save credentials in host settings to continue.",
          )}
        </p>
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
  if (files) return <div>{visible.map(item)}</div>;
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
