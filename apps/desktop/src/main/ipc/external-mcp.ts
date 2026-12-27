import {
  shell,
  dialog,
  app,
  BrowserWindow,
  ipcMain,
  nativeImage,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ipcChannels } from "../../common/ipc-channels";
import {
  isMcpHostAccess,
  materializeImplicitHostGroups,
  normalizeGroupPath,
} from "@shared";
import {
  mcpConfigText,
  type McpAgentScreenChange,
  type McpConnectConfirm,
  type McpConnectionEnded,
  type McpConnectionRequest,
  type McpConnectionState,
  type McpHostRuleInput,
  type McpRequestAnswer,
  type McpSaveConfigResult,
} from "../../common/external-mcp";
import { t } from "../i18n";
import type { MainIpcContext } from "./context";
import { handleSave } from "./handle-save";
import { DesktopBackend, type McpWindows } from "../external-mcp/backend";
import type { RemoteScreens } from "../external-mcp/desktop/control";
import { McpRequestWindow } from "../external-mcp/request-window";
import { createMcpService } from "../external-mcp/service";
import {
  CONFIRM_MS,
  type ConnectConfirmAnswer,
} from "../external-mcp/host-access";
import { hostsInVault, onMcpHostRulesChanged } from "../mcp-host-rules";
import { ensureExtension, writeFileAtomically } from "./save-file";

/**
 * 작업 창인가(메인 화면). 세션 재생·공유 채팅·RDP 모니터·요청 창(주소에 window= 가 붙는다)은 아니다 — 그 창에는
 * 연결 탭을 열 수 없다.
 */
function isAppWindow(w: BrowserWindow) {
  if (w.isDestroyed() || w.webContents.isDestroyed() || w.getParentWindow())
    return false;
  try {
    return !new URL(w.webContents.getURL()).searchParams.has("window");
  } catch {
    // 아직 아무것도 읽지 않은 새 창.
    return true;
  }
}

export interface McpWindowOpener {
  /** 작업 창을 하나 연다. 창이 하나도 없을 때(macOS 에서 마지막 창을 닫은 뒤) 연결을 부탁받으면 쓴다. */
  openWindow?: () => Promise<unknown> | void;
}

export function registerExternalMcp(
  mcpContext: MainIpcContext,
  windows: McpWindowOpener = {},
  screens?: RemoteScreens,
) {
  const bridgeName =
    process.platform === "win32" ? "dolgate-mcp.exe" : "dolgate-mcp";
  const bridgeBinary = app.isPackaged
    ? path.join(process.resourcesPath, "bin", bridgeName)
    : path.resolve(__dirname, "../../.tmp/mcp", bridgeName);
  let quitting = false;
  const requests = new McpRequestWindow();

  // 마지막으로 앞에 있던 작업 창. 연결을 부탁할 곳이다.
  let lastFocused: BrowserWindow | null = null;
  const appWindows = () => BrowserWindow.getAllWindows().filter(isAppWindow);
  const target = () => {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && isAppWindow(focused)) return focused;
    if (lastFocused && isAppWindow(lastFocused)) return lastFocused;
    return appWindows()[0] ?? null;
  };
  /** 작업 창을 앞으로 가져온다. macOS 는 Dolgate 를 앞으로 가져와야 다른 앱 위로 온다. */
  const raise = (w: BrowserWindow) => {
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
    if (process.platform === "darwin") app.focus({ steal: true });
  };

  // 메인 창에 부탁한 연결. 부탁은 받을 준비가 된 화면이 가져갈 때까지(mcpPendingConnections) 여기 남는다 — 막 여는
  // 중·다시 불러오는 중·옛 볼트 옮기기 화면처럼 받을 준비가 안 된 창에 보내면 잃는다.
  const undelivered = new Map<string, McpConnectionRequest>();
  const deliveredTo = new Map<string, WebContents>();
  const watched = new WeakSet<WebContents>();
  // 연결 화면이 사람을 기다리는지(앞으로 가져올지 정한다).
  const waitingRequests = new Set<string>();
  /** 창이 사라지거나 다시 읽혔다 — 그 창이 열던 연결은 더 진행되지 않는다. */
  const forgetWindow = (contents: WebContents) => {
    const lost = [...deliveredTo]
      .filter(([, c]) => c === contents)
      .map(([id]) => id);
    for (const id of lost) {
      deliveredTo.delete(id);
      waitingRequests.delete(id);
    }
    if (lost.length) backend.connectionsInterrupted(lost);
  };
  const watch = (contents: WebContents) => {
    if (watched.has(contents)) return;
    watched.add(contents);
    contents.on("render-process-gone", () => forgetWindow(contents));
    contents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument)
        forgetWindow(contents);
    });
    contents.once("destroyed", () => forgetWindow(contents));
  };
  const deliver = (contents: WebContents, request: McpConnectionRequest) => {
    undelivered.delete(request.requestId);
    deliveredTo.set(request.requestId, contents);
    watch(contents);
  };
  // 매번 확인 — 답을 기다리는 연결. 작은 요청 창과 MCP 화면(호스트 권한)이 같은 것을 보여 주고, 먼저 온 답이 이긴다.
  const confirming = new Map<
    string,
    { item: McpConnectConfirm; settle: (answer: ConnectConfirmAnswer) => void }
  >();
  const mcpWindows: McpWindows = {
    openConnection(request) {
      undelivered.set(request.requestId, request);
      const all = appWindows();
      if (!all.length) {
        // 창이 하나도 없다(macOS 에서 마지막 창을 닫았다). 새 창이 뜨면 가져간다.
        void Promise.resolve()
          .then(() => windows.openWindow?.())
          .catch(() => undefined);
        return;
      }
      // 창에는 가져갈 부탁이 있다고만 알린다. 앞에 있던 창부터 알린다.
      const first = target();
      for (const w of first ? [first, ...all.filter((x) => x !== first)] : all)
        w.webContents.send(ipcChannels.settings.mcpConnectionsWaiting);
    },
    cancelConnection(requestId) {
      undelivered.delete(requestId);
      waitingRequests.delete(requestId);
      const contents = deliveredTo.get(requestId);
      deliveredTo.delete(requestId);
      if (contents && !contents.isDestroyed())
        contents.send(ipcChannels.settings.mcpCancelConnection, requestId);
    },
    closeDesktop: (sessionId, hostId) => tellScreen({ type: "close", sessionId, hostId }),
    startPortForward(ruleId) {
      // 앞에 있던 작업 창에 맡긴다 — 그 창이 비밀번호 등을 묻는다. 창이 없으면 맡길 수 없다.
      const w = target();
      if (!w || w.isDestroyed()) return false;
      w.webContents.send(ipcChannels.settings.mcpStartPortForward, ruleId);
      raise(w);
      return true;
    },
    confirmConnection(request, signal) {
      return new Promise<ConnectConfirmAnswer>((resolve) => {
        if (signal.aborted || quitting) {
          resolve("deny");
          return;
        }
        const id = randomUUID();
        let timer: NodeJS.Timeout | undefined;
        const settle = (answer: ConnectConfirmAnswer) => {
          if (!confirming.has(id)) return;
          confirming.delete(id);
          clearTimeout(timer);
          signal.removeEventListener("abort", stop);
          requests.withdraw(id);
          refresh();
          resolve(answer);
        };
        // 이 연결을 기다리던 작업이 모두 그만뒀다 — 묻기를 거둔다.
        const stop = () => settle("deny");
        confirming.set(id, {
          item: {
            id,
            hostId: request.hostId,
            host: request.host,
            program: request.program,
            since: new Date().toISOString(),
          },
          settle,
        });
        signal.addEventListener("abort", stop, { once: true });
        timer = setTimeout(() => settle("timeout"), CONFIRM_MS);
        // 작은 창을 닫으면(답 없음) MCP 화면에서 답할 수 있게 그대로 둔다 — 5분이 지나면 거부로 끝난다.
        void requests
          .ask({ kind: "connect", id, host: request.host, program: request.program })
          .then((answer) => {
            if (answer?.kind === "connect")
              settle(answer.decision === "allow" ? "allow" : "deny");
          });
        refresh();
      });
    },
    async askSudo(request, signal) {
      const answer = await requests.ask(
        {
          kind: "sudo",
          id: randomUUID(),
          host: request.host,
          program: request.program,
          command: request.command,
          message: request.message,
          retry: request.retry,
        },
        signal,
      );
      return answer?.kind === "sudo" && answer.password
        ? answer.password
        : null;
    },
  };

  /** 에이전트가 연 원격 화면 탭에 생긴 일. 어느 창의 탭인지는 창이 안다. */
  function tellScreen(change: McpAgentScreenChange) {
    for (const w of appWindows()) w.webContents.send(ipcChannels.settings.mcpAgentScreen, change);
  }
  if (screens) screens.control.onTaken = (sessionId) => tellScreen({ type: "taken", sessionId });

  // macOS·Linux 는 소켓 파일, Windows 는 named pipe 로 브리지와 이야기한다(external-mcp/service.ts).
  const backend = new DesktopBackend(
    mcpContext,
    mcpWindows,
    screens && {
      ...screens,
      toJpeg: (png) => nativeImage.createFromBuffer(Buffer.from(png)).toJPEG(85),
    },
  );
  const externalMcp = createMcpService(
    app.getPath("userData"),
    bridgeBinary,
    app.isPackaged,
    () => mcpContext.authService.getState(),
    undefined,
    backend,
  );

  // "나중에" 를 고른 프로그램. 이번 실행 동안은 다시 묻지 않는다(MCP 화면에서 정할 수 있다).
  const deferred = new Set<string>();
  // 지금 요청 창에 세운 승인. 프로그램 키 → 요청 창의 항목 id.
  const asking = new Map<string, string>();
  /**
   * 처음 보는 프로그램의 승인을 요청 창(다른 앱 위에 뜨는 작은 창)으로 묻는다. 이번 실행에서 그 프로그램이 다시
   * 요청한 것만 묻는다 — 지난 실행부터 기다리던 것은 MCP 화면에 남아 있다.
   */
  function approvals() {
    if (quitting) return;
    const pending = externalMcp.pending();
    const active = (key: string) => pending.some((a) => a.key === key);
    // 꺼져 있는 동안에는 대기 목록이 비어 보인다. 그때 "나중에" 를 지우면 다시 켜자마자 묻는다 — 결정했거나
    // 지운 기록만 뺀다.
    if (externalMcp.isEnabled())
      for (const key of deferred) if (!active(key)) deferred.delete(key);
    // MCP 화면에서 정했거나 사라진 것은 거둔다.
    for (const [key, id] of asking)
      if (!active(key)) {
        asking.delete(key);
        requests.withdraw(id);
      }
    for (const item of pending) {
      if (deferred.has(item.key) || asking.has(item.key)) continue;
      if (Date.parse(item.seen) < externalMcp.startedAt) continue;
      const id = randomUUID();
      asking.set(item.key, id);
      void requests
        .ask({
          kind: "approval",
          id,
          key: item.key,
          path: item.path,
          writable: item.writable,
        })
        .then((answer) => {
          if (asking.get(item.key) !== id) return;
          asking.delete(item.key);
          if (!externalMcp.pending().some((a) => a.key === item.key)) return;
          const decision =
            answer?.kind === "approval" ? answer.decision : "later";
          if (decision === "allow" || decision === "block")
            externalMcp.settings({ type: decision, key: item.key });
          else deferred.add(item.key);
        });
    }
  }
  const onFocus = (_event: unknown, window?: BrowserWindow) => {
    if (window && isAppWindow(window)) lastFocused = window;
  };
  app.on("browser-window-focus", onFocus);
  app.once("will-quit", () => {
    quitting = true;
    app.off("browser-window-focus", onFocus);
  });
  function refresh() {
    approvals();
    for (const w of BrowserWindow.getAllWindows())
      if (!w.isDestroyed()) w.webContents.send(ipcChannels.settings.mcpChanged);
  }
  externalMcp.listeners.add(refresh);
  // 호스트 권한이 바뀌면(이 기기·다른 기기) 막힌 원격 화면에서 에이전트를 떼고, 화면이 다시 읽는다.
  onMcpHostRulesChanged(() => {
    backend.accessChanged();
    refresh();
  });
  const trusted = (event: IpcMainInvokeEvent | IpcMainEvent) =>
    event.senderFrame === event.sender.mainFrame &&
    !!BrowserWindow.fromWebContents(event.sender);
  // 모든 창에 같은 목록을 준다. 끊기·끄기 확인의 개수는 요약(mcpSummary)이 센다.
  ipcMain.handle(ipcChannels.settings.mcpJobs, (event, action) =>
    trusted(event) ? externalMcp.jobs(action) : [],
  );
  ipcMain.handle(ipcChannels.settings.mcpSummary, (event) => {
    if (!trusted(event)) return null;
    return {
      ...externalMcp.summary(),
      confirming: [...confirming.values()].map((entry) => entry.item),
    };
  });
  // MCP 화면: 매번 확인에 답한다(작은 창과 같은 것 — 먼저 온 답이 이긴다).
  ipcMain.handle(
    ipcChannels.settings.mcpConfirmAnswer,
    (event, id: unknown, decision: unknown) => {
      if (!trusted(event) || typeof id !== "string") return;
      if (decision !== "allow" && decision !== "deny") return;
      confirming.get(id)?.settle(decision);
    },
  );
  // MCP 화면: 호스트 권한 규칙.
  ipcMain.handle(ipcChannels.settings.mcpHostRules, (event) =>
    trusted(event) ? (mcpContext.mcpHostRules?.list() ?? []) : [],
  );
  handleSave(
    mcpContext,
    ipcChannels.settings.mcpSetHostRule,
    (event, input: McpHostRuleInput) => {
      if (!trusted(event)) return [];
      const access =
        input?.access === null
          ? null
          : isMcpHostAccess(input?.access)
            ? input.access
            : undefined;
      const rules = mcpContext.mcpHostRules;
      if (!rules || access === undefined) return rules?.list() ?? [];
      if (input.target === "host" && typeof input.hostId === "string") {
        if (mcpContext.vaults.getHost(input.hostId))
          rules.set("host", input.hostId, access);
      } else if (
        input.target === "group" &&
        typeof input.vaultId === "string" &&
        typeof input.path === "string"
      ) {
        const groupId = groupRuleId(input.vaultId, input.path);
        if (groupId) rules.set("group", groupId, access);
      }
      mcpContext.queueSync();
      return rules.list();
    },
  );
  /**
   * 그룹 규칙을 묶을 그룹 id. 기록 없이 호스트 경로로만 있는 그룹이면 고칠 수 있는 볼트에서는 기록으로 만들어 둔다 — 그래야
   * id 가 굳는다(동기화도 올리기 전에 같은 것을 한다). 고칠 수 없는 팀 볼트면 기기마다 같게 정해지는 id 를 그대로 쓴다.
   */
  function groupRuleId(vaultId: string, rawPath: string) {
    const scope = mcpContext.vaults.getScope(vaultId);
    const path = normalizeGroupPath(rawPath);
    if (!scope || !path) return null;
    const records = scope.groups.list();
    const existing = records.find((group) => group.path === path);
    if (existing) return existing.id;
    const materialized = materializeImplicitHostGroups(
      records,
      hostsInVault(mcpContext.vaults, vaultId),
    );
    const implicit = materialized.find((group) => group.path === path);
    if (!implicit) return null;
    if (mcpContext.vaults.canEditVault(vaultId)) scope.groups.replaceAll(materialized);
    return implicit.id;
  }

  // 메인 창: 막 뜬 창이 아직 받지 못한 연결 부탁을 가져간다.
  ipcMain.handle(ipcChannels.settings.mcpPendingConnections, (event) => {
    if (!trusted(event)) return [];
    const w = BrowserWindow.fromWebContents(event.sender);
    if (!w || !isAppWindow(w)) return [];
    const taken = [...undelivered.values()];
    for (const request of taken) deliver(event.sender, request);
    return taken;
  });
  // 메인 창: 연결 탭의 상태. 사람을 기다리기 시작하면 그 창을 앞으로 가져온다(탭은 창이 앞에 꺼낸다).
  ipcMain.on(
    ipcChannels.settings.mcpConnectionState,
    (event, state: McpConnectionState) => {
      if (!trusted(event) || typeof state?.requestId !== "string") return;
      if (deliveredTo.get(state.requestId) !== event.sender) return;
      const waiting = typeof state.waiting === "string" ? state.waiting : null;
      backend.noteConnectionState(state.requestId, waiting);
      if (!waiting) {
        waitingRequests.delete(state.requestId);
        return;
      }
      if (waitingRequests.has(state.requestId)) return;
      waitingRequests.add(state.requestId);
      const w = BrowserWindow.fromWebContents(event.sender);
      if (w && !w.isDestroyed()) raise(w);
    },
  );
  // 메인 창: 연결이 실패했거나 사용자가 탭을 닫았다(붙은 것은 코어가 알린다).
  ipcMain.on(
    ipcChannels.settings.mcpConnectionEnded,
    (event, ended: McpConnectionEnded) => {
      if (!trusted(event) || typeof ended?.requestId !== "string") return;
      if (deliveredTo.get(ended.requestId) !== event.sender) return;
      deliveredTo.delete(ended.requestId);
      waitingRequests.delete(ended.requestId);
      backend.connectionEnded(
        ended.requestId,
        ended.outcome === "cancelled" ? "cancelled" : "failed",
        typeof ended.message === "string" ? ended.message : undefined,
      );
    },
  );

  // 메인 창: 부탁받은 포트포워딩을 켜지 못했다.
  ipcMain.on(
    ipcChannels.settings.mcpPortForwardFailed,
    (event, failed: { ruleId?: unknown; message?: unknown }) => {
      if (!trusted(event) || typeof failed?.ruleId !== "string") return;
      backend.portForwardFailed(
        failed.ruleId,
        typeof failed.message === "string" ? failed.message : "",
      );
    },
  );

  // 요청 창: 지금 묻는 것과 그 답.
  ipcMain.handle(ipcChannels.settings.mcpRequestCurrent, (event) =>
    requests.owns(event.sender) ? requests.current() : null,
  );
  ipcMain.handle(
    ipcChannels.settings.mcpRequestAnswer,
    (event, id: unknown, answer: McpRequestAnswer | null) => {
      if (!requests.owns(event.sender) || typeof id !== "string") return;
      const valid =
        answer === null ||
        (answer?.kind === "approval" &&
          ["allow", "block", "later"].includes(answer.decision)) ||
        (answer?.kind === "sudo" && typeof answer.password === "string") ||
        (answer?.kind === "connect" && ["allow", "deny"].includes(answer.decision));
      if (valid) requests.answer(id, answer);
    },
  );
  ipcMain.on(ipcChannels.settings.mcpRequestFit, (event, height: unknown) => {
    if (typeof height === "number") requests.fit(event.sender, height);
  });

  ipcMain.handle(
    ipcChannels.settings.mcpSaveConfig,
    async (event, format): Promise<McpSaveConfigResult> => {
      if (!trusted(event)) return { canceled: true, savedPath: null };
      if (format !== "JSON" && format !== "TOML")
        throw new Error(t("mcp.setup.saveFailed"));
      const extension = format === "JSON" ? ".json" : ".toml";
      const options = {
        title: t("mcp.setup.saveTitle"),
        defaultPath: path.join(
          app.getPath("documents"),
          "dolgate-mcp" + extension,
        ),
        filters: [{ name: format, extensions: [extension.slice(1)] }],
      };
      const parent = BrowserWindow.fromWebContents(event.sender);
      const result = await (parent
        ? dialog.showSaveDialog(parent, options)
        : dialog.showSaveDialog(options));
      if (result.canceled || !result.filePath)
        return { canceled: true, savedPath: null };
      const savedPath = ensureExtension(result.filePath, extension);
      // 내용은 여기서 만든다 — 화면이 보낸 글을 그대로 쓰지 않는다.
      await writeFileAtomically(
        savedPath,
        mcpConfigText(format, {
          command: bridgeBinary,
          args: ["--socket", externalMcp.socketPath],
        }) + "\n",
      );
      return { canceled: false, savedPath };
    },
  );
  ipcMain.handle(ipcChannels.settings.mcp, async (event, action) => {
    if (!trusted(event)) return null;
    if (action?.type === "reveal") {
      const state = externalMcp.settings({ type: "read" });
      if (state.bridge) shell.showItemInFolder(state.bridge.command);
      return state;
    }
    if (action?.type === "locate") {
      const options = {
        properties: ["openFile", "showHiddenFiles"] as Array<
          "openFile" | "showHiddenFiles"
        >,
      };
      const parent = BrowserWindow.fromWebContents(event.sender);
      const picked = await (parent
        ? dialog.showOpenDialog(parent, options)
        : dialog.showOpenDialog(options));
      return externalMcp.settings({
        type: "locate",
        client: action.client,
        path: picked.canceled ? undefined : picked.filePaths[0],
      });
    }
    return externalMcp.settings(action);
  });
  app.once("will-quit", () => externalMcp.close());
}
