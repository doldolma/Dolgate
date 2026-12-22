// MCP 요청 창 — 다른 앱 위에 뜨는 작은 창으로 사람의 답이 필요한 것을 묻는다.
//
// - 처음 보는 프로그램의 승인: MCP 화면의 승인 대기 항목과 같은 내용(서명·실행 경로·주의)과 나중에·차단·허용.
// - sudo 비밀번호: 에이전트가 root 로 돌리려는 명령과, sudo 가 남긴 말, 입력칸.
// - 연결 확인(매번 확인 호스트): 에이전트가 이 호스트에 연결해도 되는지. 허용하면 그 연결이 끊길 때까지 다시 묻지 않는다.
//
// 한 번에 하나씩 보여 준다. 답하면 메인이 다음 것을 주거나 창을 닫는다. 창 높이는 내용에 맞춰 메인에 알린다.

import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import type { AppTheme } from "@shared";
import type {
  McpRequestAnswer,
  McpRequestItem,
} from "../../common/external-mcp";
import { describeMcpAgent, mcpAgentPath } from "../../common/mcp-name";
import {
  answerMcpRequest,
  fitMcpRequestWindow,
  readMcpRequest,
  subscribeMcpRequest,
} from "../services/desktop/external-mcp";
import { getDesktopSettings } from "../services/desktop/settings";
import {
  Button,
  Input,
  ModalBody,
  ModalFooter,
  ModalHeader,
  SectionLabel,
} from "../ui";
import { McpAgentCautions, McpAgentDetails } from "./McpAgentFacts";

function resolveTheme(theme: AppTheme, prefersDark: boolean): "light" | "dark" {
  if (theme === "light" || theme === "dark") return theme;
  return prefersDark ? "dark" : "light";
}

function detectPlatform(): "darwin" | "win32" | "linux" | "unknown" {
  const platform = navigator.platform.toLowerCase();
  if (platform.includes("mac")) return "darwin";
  if (platform.includes("win")) return "win32";
  if (platform.includes("linux")) return "linux";
  return "unknown";
}

/** 프로그램 이름. 서명은 맞지만 설치 위치가 아니면 그렇다고 붙인다. */
function useAgentName(key: string) {
  const { t: translate } = useTranslation();
  const agent = describeMcpAgent(key);
  return agent.unverified
    ? translate("mcp.agent.unverifiedName", { name: agent.name })
    : agent.name;
}

export function McpRequestWindow() {
  const [item, setItem] = useState<McpRequestItem | null>(null);
  const [settingsTheme, setSettingsTheme] = useState<AppTheme>("system");
  const [prefersDark, setPrefersDark] = useState(
    () =>
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const resolvedTheme = useMemo(
    () => resolveTheme(settingsTheme, prefersDark),
    [prefersDark, settingsTheme],
  );
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.dataset.themeMode = settingsTheme;
    document.documentElement.dataset.platform = detectPlatform();
  }, [resolvedTheme, settingsTheme]);

  useEffect(() => {
    document.title = "Dolgate";
    void Promise.resolve(getDesktopSettings())
      .then((settings) => setSettingsTheme(settings.theme))
      .catch(() => undefined);
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const change = (event: MediaQueryListEvent) =>
      setPrefersDark(event.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);

  useEffect(() => {
    let live = true;
    const load = () =>
      void readMcpRequest()
        .then((next) => {
          if (live) setItem(next);
        })
        .catch(() => undefined);
    load();
    const off = subscribeMcpRequest(load);
    return () => {
      live = false;
      off?.();
    };
  }, []);

  // 창 높이를 내용에 맞춘다.
  useEffect(() => {
    const node = root.current;
    if (!node || typeof ResizeObserver !== "function") return;
    const fit = () =>
      fitMcpRequestWindow(Math.ceil(node.getBoundingClientRect().height));
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  }, [item?.id]);

  const answer = (value: McpRequestAnswer | null) => {
    if (item) void answerMcpRequest(item.id, value);
  };

  return (
    <div
      ref={root}
      className="flex flex-col bg-[var(--dialog-surface)] text-[var(--text)]"
    >
      {item?.kind === "approval" ? (
        <ApprovalView key={item.id} item={item} onAnswer={answer} />
      ) : item?.kind === "sudo" ? (
        <SudoView key={item.id} item={item} onAnswer={answer} />
      ) : item?.kind === "connect" ? (
        <ConnectView key={item.id} item={item} onAnswer={answer} />
      ) : null}
    </div>
  );
}

function ApprovalView({
  item,
  onAnswer,
}: {
  item: Extract<McpRequestItem, { kind: "approval" }>;
  onAnswer: (answer: McpRequestAnswer) => void;
}) {
  const { t: translate } = useTranslation();
  const name = useAgentName(item.key);
  const unverified = describeMcpAgent(item.key).unverified;
  const decide = (decision: "allow" | "block" | "later") =>
    onAnswer({ kind: "approval", decision });
  return (
    <div
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key === "Escape") decide("later");
      }}
    >
      <ModalHeader className="block">
        <SectionLabel className="mb-1">MCP</SectionLabel>
        <h1 className="m-0 text-base font-bold">
          {translate("mcp.approval.title")}
        </h1>
      </ModalHeader>
      <ModalBody className="grid gap-3 text-sm">
        <p className="m-0">{translate("mcp.approval.message", { name })}</p>
        <McpAgentDetails agentKey={item.key} path={item.path} />
        {unverified ? (
          <p className="m-0 text-xs text-[var(--warning-text)]">
            {translate("mcp.approval.unverified")}
          </p>
        ) : null}
        {mcpAgentPath(item.key) !== undefined ? (
          <p className="m-0 text-xs text-[var(--text-soft)]">
            {translate("mcp.approval.byPath")}
          </p>
        ) : null}
        <McpAgentCautions path={item.path} writable={item.writable} />
        <p className="m-0 text-xs text-[var(--text-soft)]">
          {translate("mcp.approval.scope")}
        </p>
      </ModalBody>
      <ModalFooter className="gap-2">
        <Button
          variant="ghost"
          className="mr-auto"
          onClick={() => decide("later")}
        >
          {translate("mcp.approval.later")}
        </Button>
        <Button variant="secondary" onClick={() => decide("block")}>
          {translate("mcp.approval.block")}
        </Button>
        <Button variant="primary" onClick={() => decide("allow")}>
          {translate("mcp.approval.allow")}
        </Button>
      </ModalFooter>
    </div>
  );
}

function SudoView({
  item,
  onAnswer,
}: {
  item: Extract<McpRequestItem, { kind: "sudo" }>;
  onAnswer: (answer: McpRequestAnswer | null) => void;
}) {
  const { t: translate } = useTranslation();
  const name = useAgentName(item.program);
  const [password, setPassword] = useState("");
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (password) onAnswer({ kind: "sudo", password });
  };
  return (
    <form
      onSubmit={submit}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key === "Escape") onAnswer(null);
      }}
    >
      <ModalHeader className="block">
        <SectionLabel className="mb-1">MCP</SectionLabel>
        <h1 className="m-0 text-base font-bold">
          {translate("mcp.sudo.title")}
        </h1>
      </ModalHeader>
      <ModalBody className="grid gap-3 text-sm">
        <p className="m-0">
          {translate("mcp.sudo.message", { agent: name, host: item.host })}
        </p>
        <pre className="m-0 select-text whitespace-pre-wrap break-all rounded-[10px] bg-[var(--surface-muted)] px-3 py-2 font-mono text-[0.82rem] text-[var(--text)]">
          {item.command}
        </pre>
        {item.retry ? (
          <p className="m-0 text-[0.82rem] text-[var(--danger-text)]">
            {translate("mcp.sudo.retry")}
          </p>
        ) : item.message ? (
          <p className="m-0 select-text text-xs text-[var(--text-soft)]">
            {item.message}
          </p>
        ) : null}
        <label className="grid gap-1 text-[0.85rem] text-[var(--text-soft)]">
          <span>{translate("mcp.sudo.password")}</span>
          <Input
            type="password"
            autoFocus
            autoComplete="off"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
      </ModalBody>
      <ModalFooter className="gap-2">
        <Button
          type="button"
          variant="secondary"
          onClick={() => onAnswer(null)}
        >
          {translate("mcp.sudo.cancel")}
        </Button>
        <Button type="submit" variant="primary" disabled={!password}>
          {translate("mcp.sudo.submit")}
        </Button>
      </ModalFooter>
    </form>
  );
}

function ConnectView({
  item,
  onAnswer,
}: {
  item: Extract<McpRequestItem, { kind: "connect" }>;
  onAnswer: (answer: McpRequestAnswer | null) => void;
}) {
  const { t: translate } = useTranslation();
  const name = useAgentName(item.program);
  const decide = (decision: "allow" | "deny") =>
    onAnswer({ kind: "connect", decision });
  return (
    <div
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key === "Escape") onAnswer(null);
      }}
    >
      <ModalHeader className="block">
        <SectionLabel className="mb-1">MCP</SectionLabel>
        <h1 className="m-0 text-base font-bold">
          {translate("mcp.connect.title", { host: item.host })}
        </h1>
      </ModalHeader>
      <ModalBody className="grid gap-3 text-sm">
        <p className="m-0">
          {translate("mcp.connect.message", { agent: name, host: item.host })}
        </p>
        <p className="m-0 text-xs text-[var(--text-soft)]">
          {translate("mcp.connect.scope")}
        </p>
      </ModalBody>
      <ModalFooter className="gap-2">
        <Button variant="secondary" onClick={() => decide("deny")}>
          {translate("mcp.connect.deny")}
        </Button>
        <Button variant="primary" onClick={() => decide("allow")}>
          {translate("mcp.connect.allow")}
        </Button>
      </ModalFooter>
    </div>
  );
}
