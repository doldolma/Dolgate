// MCP 화면의 에이전트 연결 카드. 클라이언트(Claude Desktop·Claude Code·Codex·Cursor·GitHub Copilot·Antigravity) 등록과,
// 접어 둔 직접 설정.
//
// 등록 상태는 이 카드가 처음 그려질 때와 새로고침할 때만 다시 읽는다 — 메인이 PATH 를 뒤지고 ~/.claude.json
// 같은 큰 설정 파일을 파싱해야 해서, 변경 알림마다 읽으면 전송 중에 메인이 멈칫한다.

import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  mcpConfigText,
  type McpAction,
  type McpSettings,
} from "../../common/external-mcp";
import { saveMcpConfig } from "../services/desktop/external-mcp";
import { detectRendererPlatform } from "../store/utils/settings";
import { Button, InfoHint, InfoHintPoints } from "../ui";
import { setupTone } from "./McpBadge";

type Format = "JSON" | "TOML" | "Command";
type Client = McpSettings["clients"][number];

/**
 * 셸에 그대로 붙여 넣을 수 있는 인자. Windows 의 cmd 는 작은따옴표를 모른다 — 큰따옴표는 cmd 와 PowerShell 이 모두 안다.
 */
function quote(value: string, windows: boolean) {
  if (!windows) return "'" + value.replaceAll("'", "'\\''") + "'";
  return /^[\w.:\\-]+$/.test(value) ? value : '"' + value + '"';
}

/**
 * 클라이언트의 보이는 이름. Linux 에는 ChatGPT 앱이 없어 Codex 설정을 쓰는 것은 Codex(CLI·IDE 확장)뿐이다.
 * 이름 자체는 메인과 주고받는 키라 그대로 둔다.
 */
function clientLabel(name: Client["name"], linux: boolean) {
  return linux && name === "Codex / ChatGPT" ? "Codex" : name;
}

export function McpSetupTab({
  data,
  onAction,
}: {
  data: McpSettings;
  onAction: (action: McpAction) => void;
}) {
  const { t: translate } = useTranslation();
  // Linux 에는 Claude Desktop 이 없다(메인도 그 줄을 주지 않는다).
  const platform = detectRendererPlatform();
  const linux = platform === "linux";
  const [manual, setManual] = useState(false);
  const [format, setFormat] = useState<Format>("JSON");
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState<{ path?: string; failed?: boolean }>();
  useEffect(() => {
    onAction({ type: "read", clients: true });
  }, [onAction]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const bridge = data.bridge;
  const config = !bridge
    ? ""
    : format === "Command"
      ? [bridge.command, ...bridge.args]
          .map((value) => quote(value, platform === "win32"))
          .join(" ")
      : mcpConfigText(format, bridge);

  const stateLabel = (client: Client) =>
    client.error
      ? translate("mcp.setup.state.error")
      : client.state === "registered"
        ? translate(
            client.manual
              ? "mcp.setup.state.manual"
              : "mcp.setup.state.registered",
          )
        : client.state === "repair"
          ? translate("mcp.setup.state.repair")
          : client.state === "conflict"
            ? translate("mcp.setup.state.conflict")
            : translate(
                client.installed
                  ? "mcp.setup.state.detected"
                  : "mcp.setup.state.notDetected",
              );
  const action = (client: Client) => {
    if (client.error || client.manual || client.state === "conflict")
      return null;
    if (!client.installed && client.state === "absent") return null;
    const [label, type] =
      client.state === "registered"
        ? (["mcp.setup.remove", "remove"] as const)
        : client.state === "repair"
          ? (["mcp.setup.repair", "register"] as const)
          : (["mcp.setup.register", "register"] as const);
    return (
      <Button
        size="sm"
        variant="secondary"
        onClick={() => onAction({ type, client: client.name })}
      >
        {translate(label)}
      </Button>
    );
  };
  const hint = (client: Client) =>
    client.error
      ? translate("mcp.setup.error." + client.error, {
          defaultValue: translate("mcp.setup.error.unknown"),
        })
      : client.wrongFile
        ? translate("mcp.setup.wrongFile")
        : client.state === "conflict"
          ? translate("mcp.setup.conflictHint")
          : client.manual
            ? translate("mcp.setup.manualHint")
            : null;

  return (
    <section className="grid gap-3 rounded-[12px] border border-[var(--border)] bg-[var(--surface-elevated)] p-[1.1rem]">
      <div className="flex items-center gap-2">
        <div className="mr-auto flex items-center gap-1">
          <h3 className="m-0 text-[0.95rem] font-semibold text-[var(--text)]">
            {translate("mcp.setup.title")}
          </h3>
          <InfoHint label={translate("mcp.setup.about")}>
            <InfoHintPoints
              items={[
                translate("mcp.setup.aboutRegister"),
                translate("mcp.setup.aboutNewChat"),
                translate("mcp.setup.aboutManual"),
              ]}
            />
          </InfoHint>
        </div>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => onAction({ type: "register", client: "all" })}
        >
          {translate("mcp.setup.registerAll")}
        </Button>
        <Button
          size="sm"
          variant="secondary"
          aria-label={translate("mcp.setup.refresh")}
          title={translate("mcp.setup.refresh")}
          onClick={() => onAction({ type: "read", clients: true })}
        >
          <RefreshCw className="h-4 w-4" aria-hidden />
        </Button>
      </div>
      {data.clients.map((client) => (
        <div
          key={client.name}
          className="grid gap-1 border-t border-[var(--border)] pt-3"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex-1 text-[var(--text)]">
              {clientLabel(client.name, linux)}
            </span>
            {client.connected ? (
              <span className="text-xs text-[var(--success-text)]">
                <span aria-hidden="true">● </span>
                {translate("mcp.setup.connected")}
              </span>
            ) : (
              <span
                className={
                  "text-xs " +
                  (setupTone(client) === "error"
                    ? "text-[var(--danger-text)]"
                    : "text-[var(--text-soft)]")
                }
              >
                {stateLabel(client)}
              </span>
            )}
            {!client.installed && !client.manual ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  onAction({ type: "locate", client: client.name })
                }
              >
                {translate("mcp.setup.locate")}
              </Button>
            ) : null}
            {action(client)}
          </div>
          {client.configPath &&
          (client.installed || client.state !== "absent") ? (
            <p
              className="m-0 select-text truncate font-mono text-[0.72rem] text-[var(--text-soft)]"
              title={client.configPath}
            >
              {client.configPath}
            </p>
          ) : null}
          {hint(client) ? (
            <p
              role={client.error || client.wrongFile ? "alert" : undefined}
              className={
                "m-0 select-text text-xs " +
                (client.error || client.wrongFile
                  ? "text-[var(--danger-text)]"
                  : "text-[var(--text-soft)]")
              }
            >
              {hint(client)}
            </p>
          ) : null}
        </div>
      ))}
      <p className="m-0 border-t border-[var(--border)] pt-3 text-xs text-[var(--text-soft)]">
        {translate("mcp.setup.restartShort")}
      </p>
      {bridge ? (
        <div className="grid gap-3">
          <button
            type="button"
            aria-expanded={manual}
            onClick={() => setManual((open) => !open)}
            className="justify-self-start text-xs text-[var(--text-soft)] hover:text-[var(--text)]"
          >
            <span aria-hidden="true">{manual ? "▾ " : "▸ "}</span>
            {translate("mcp.setup.manualToggle")}
          </button>
          {manual ? (
            <>
              <div className="flex flex-wrap gap-2">
                {(["JSON", "TOML", "Command"] as const).map((value) => (
                  <Button
                    key={value}
                    size="sm"
                    variant="secondary"
                    active={format === value}
                    aria-pressed={format === value}
                    onClick={() => {
                      setFormat(value);
                      setCopied(false);
                      setSaved(undefined);
                    }}
                  >
                    {value === "Command"
                      ? translate("mcp.setup.formatCommand")
                      : value}
                  </Button>
                ))}
              </div>
              <pre className="m-0 select-text whitespace-pre-wrap break-all rounded-[10px] bg-[var(--surface-muted)] p-4 font-mono text-[0.8rem] text-[var(--text)]">
                {config}
              </pre>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(config)
                      .then(() => setCopied(true))
                      .catch(() => setCopied(false))
                  }
                >
                  {copied
                    ? translate("mcp.setup.copied")
                    : translate("mcp.setup.copy")}
                </Button>
                {format !== "Command" ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      void saveMcpConfig(format)
                        .then((result) =>
                          setSaved(
                            result.canceled
                              ? undefined
                              : { path: result.savedPath ?? undefined },
                          ),
                        )
                        .catch(() => setSaved({ failed: true }))
                    }
                  >
                    {translate("mcp.setup.download")}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onAction({ type: "reveal" })}
                >
                  {translate("mcp.setup.reveal")}
                </Button>
              </div>
              {saved?.failed ? (
                <p
                  role="alert"
                  className="m-0 select-text text-xs text-[var(--danger-text)]"
                >
                  {translate("mcp.setup.saveFailed")}
                </p>
              ) : saved?.path ? (
                <p className="m-0 select-text break-all text-xs text-[var(--text-soft)]">
                  {translate("mcp.setup.saved", { path: saved.path })}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
