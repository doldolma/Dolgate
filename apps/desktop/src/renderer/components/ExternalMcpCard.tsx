import { subscribeMcp, mcpSettings } from "../services/desktop/external-mcp";
import { McpTabs } from "./McpTabs";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { McpAction, McpSettings } from "../../common/external-mcp";

export function ExternalMcpCard() {
  const { i18n } = useTranslation();
  const lang = (ko: string, en: string) =>
    i18n.language.startsWith("ko") ? ko : en;
  const [data, setData] = useState<McpSettings | null>(null);
  const [error, setError] = useState(false);
  const send = useCallback(async (action: McpAction) => {
    try {
      const next = await mcpSettings(action);
      setData(next ?? null);
      setError(false);
    } catch {
      setError(true);
    }
  }, []);
  useEffect(() => {
    const refresh = () => void send({ type: "read" });
    refresh();
    return subscribeMcp(refresh);
  }, [send]);
  if (!data)
    return error ? (
      <p>
        MCP — {lang("설정을 읽을 수 없습니다.", "Unable to read settings.")}
      </p>
    ) : null;
  const button = (label: string, action: McpAction) => (
    <button
      type="button"
      className="rounded-lg border border-[var(--border)] px-3 py-1 hover:bg-[var(--surface-muted)]"
      onClick={() => void send(action)}
    >
      {label}
    </button>
  );
  return (
    <section className="grid gap-4 rounded-[12px] border border-[var(--border)] bg-[var(--surface-elevated)] p-[1.6rem] text-sm">
      <label className="flex justify-between font-semibold">
        MCP · {lang("외부 에이전트", "External agents")}
        <input
          type="checkbox"
          role="switch"
          checked={data.enabled}
          onChange={(e) =>
            void send({ type: "enable", enabled: e.target.checked })
          }
        />
      </label>
      <p>
        {lang(
          "승인된 앱은 별도 확인 없이 개인·팀 볼트의 모든 연결 가능한 호스트에서 명령을 실행하고, Dolgate가 접근할 수 있는 로컬 파일을 주고받을 수 있습니다.",
          "Approved apps can run commands on all available personal and team hosts and transfer local files accessible to Dolgate without additional prompts.",
        )}
      </p>
      {data.enabled && (
        <>
          <p>
            {lang("연결된 에이전트", "Connected agents")} · {data.online ?? 0}
          </p>
          <McpTabs files />
        </>
      )}
      {(data.issue || error) && (
        <p role="alert">
          {data.issue || lang("설정 변경 실패", "Settings change failed")}
        </p>
      )}
      <div className="flex gap-2">
        {button(lang("새로고침", "Refresh"), { type: "read" })}
        {button(lang("모두 등록", "Register all"), {
          type: "register",
          client: "all",
        })}
      </div>
      {data.clients.map(({ name, installed, state, error, connected }) => (
        <div key={name} className="flex items-center gap-3">
          <span className="flex-1">{name}</span>
          {connected && <span>{lang("연결됨", "Connected")}</span>}
          {error ||
            {
              registered: lang("등록됨", "Registered"),
              repair: lang("경로 오류", "Invalid path"),
              absent: installed
                ? lang("감지됨", "Detected")
                : lang("감지 안 됨", "Not detected"),
              conflict: lang("설정 충돌", "Conflict"),
            }[state]}
          {!installed &&
            button(lang("경로 선택", "Locate"), {
              type: "locate",
              client: name,
            })}
          {state !== "conflict" &&
            (installed || state !== "absent") &&
            button(
              state === "registered"
                ? lang("해제", "Remove")
                : state === "repair"
                  ? lang("복구", "Repair")
                  : lang("등록", "Register"),
              {
                type: state === "registered" ? "remove" : "register",
                client: name,
              },
            )}
        </div>
      ))}
      <p>
        {lang(
          "등록 후 새 대화를 시작하세요. Claude Desktop은 재시작이 필요할 수 있습니다. 설정을 공유하는 앱에는 함께 적용됩니다.",
          "Start a new conversation after registration. Claude Desktop may require a restart. Shared settings affect all linked clients.",
        )}
      </p>
      {data.agents.map((a) => (
        <div key={a.key} className="flex flex-wrap items-center gap-2">
          <span className="flex-1 break-all">
            {a.allowed === null ? lang("승인 대기 · ", "Pending · ") : ""}
            {a.key} · {new Date(a.seen).toLocaleString()}
          </span>
          {button(a.allowed ? lang("차단", "Block") : lang("허용", "Allow"), {
            type: a.allowed ? "block" : "allow",
            key: a.key,
          })}
          {button(lang("기록 지우기", "Forget"), {
            type: "forget",
            key: a.key,
          })}
        </div>
      ))}
    </section>
  );
}
