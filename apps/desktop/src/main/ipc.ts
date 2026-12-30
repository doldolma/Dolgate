import type { RdpManager } from "./rdp-manager";
import type { VncManager } from "./vnc-manager";
import { PERSONAL_VAULT_ID } from "@shared";
import { logMessage } from "./activity-log-message";
import { setChangeAuthor } from "./vault-history";
import { VaultHistoryService } from "./vault-history-service";
import { createMainIpcContext, type RegisterIpcDependencies } from "./ipc-context-factory";
import { registerAiIpcHandlers } from "./ipc/ai";
import { registerAuthIpcHandlers } from "./ipc/auth";
import { registerAwsIpcHandlers } from "./ipc/aws";
import { registerContainersIpcHandlers } from "./ipc/containers";
import { registerHostsGroupsIpcHandlers } from "./ipc/hosts-groups";
import { registerImportIpcHandlers } from "./ipc/imports";
import { registerKnownHostsLogsKeychainIpcHandlers } from "./ipc/known-hosts-logs-keychain";
import { registerLogsExportIpcHandlers } from "./ipc/logs-export";
import { registerTailnetIpcHandlers } from "./ipc/tailnet";
import { registerPortForwardAndDnsIpcHandlers } from "./ipc/port-forwards-dns";
import { registerSessionShareIpcHandlers } from "./ipc/session-shares";
import { registerPersonalHistoryIpcHandlers } from "./ipc/personal-history";
import { registerSnippetsIpcHandlers } from "./ipc/snippets";
import { registerSavedWorkspacesIpcHandlers } from "./ipc/saved-workspaces";
import { registerSerialIpcHandlers } from "./ipc/serial";
import { createCertificatePromptBridge, registerRdpIpcHandlers } from "./ipc/rdp";
import { remoteScreens } from "./external-mcp/desktop/control";
import { registerVncIpcHandlers } from "./ipc/vnc";
import { registerSftpIpcHandlers } from "./ipc/sftp";
import { registerSshKeyIpcHandlers } from "./ipc/ssh-keys";
import { registerSshIpcHandlers } from "./ipc/ssh";
import { registerSyncIpcHandlers } from "./ipc/sync";
import { registerTeamsIpcHandlers } from "./ipc/teams";
import { registerVaultHistoryIpcHandlers } from "./ipc/vault-history";
import {
  registerWindowUpdaterSettingsFilesIpcHandlers,
  type DesktopWindowIpcRuntime,
} from "./ipc/window-updater-settings-files";

export interface IpcDependencies extends RegisterIpcDependencies {
  rdpManager: RdpManager;
  vncManager: VncManager;
  windowRuntime?: DesktopWindowIpcRuntime;
}

export function registerIpcHandlers({ rdpManager, vncManager, windowRuntime, ...deps }: IpcDependencies) {
  const { authService, sessionReplayService, coreManager } = deps;
  const baseCtx = createMainIpcContext(deps);
  // 볼트 이력에 적을 사람 — 지금 로그인한 계정이다(계정 없이 쓰는 중이면 비워 둔다).
  setChangeAuthor(() => {
    const user = authService.getState().session?.user;
    return user ? { userId: user.id, email: user.email } : undefined;
  });
  const vaultHistory = new VaultHistoryService({
    vaults: baseCtx.vaults,
    onRestored: (vaultId, outcome) => {
      baseCtx.activityLogs.append(
        "info",
        "audit",
        logMessage("vaultHistory.restored", { count: outcome.restored.length + outcome.dependencies.length }),
        {
          vaultId,
          restored: outcome.restored.length,
          dependencies: outcome.dependencies.length,
          skipped: outcome.skipped.length,
        },
      );
      baseCtx.emitWorkspaceChanged?.();
    },
  });
  const ctx = { ...baseCtx, vaultHistory };
  // 팀 호스트 세션의 녹화는 그 팀으로도 간다(team-replay-uploads).
  sessionReplayService.setTeamOfHost((hostId) => {
    const vaultId = ctx.vaults.scopeOfHost(hostId).id;
    return vaultId === PERSONAL_VAULT_ID ? null : vaultId;
  });
  // 다이얼 직전 마지막 확인 — 기다리는 사이 팀에서 빠진(지운) 호스트에는 붙지 않는다(core-manager 의 assertHostStillPresent).
  coreManager.setHostPresence((hostId) => Boolean(ctx.vaults.getHost(hostId)));

  registerAiIpcHandlers(ctx);
  registerAuthIpcHandlers(ctx);
  registerSyncIpcHandlers(ctx);
  registerTeamsIpcHandlers(ctx);
  registerVaultHistoryIpcHandlers(ctx);
  registerSessionShareIpcHandlers(ctx);
  registerPersonalHistoryIpcHandlers(ctx);
  registerHostsGroupsIpcHandlers(ctx);
  registerAwsIpcHandlers(ctx);
  registerImportIpcHandlers(ctx);
  registerSshIpcHandlers(ctx);
  registerSerialIpcHandlers(ctx);
  // 프롬프트는 렌더러가 띄우고 응답을 되돌려 준다. 그 왕복을 rdpManager 의 이벤트 채널
  // 위에 얹어, RDP 관련 신호가 한 경로로만 흐르게 한다.
  const certificatePrompts = createCertificatePromptBridge((event) =>
    rdpManager.emitSessionEvent(event),
  );
  // 원격 화면은 사용자와 에이전트(MCP)가 나눠 쓴다. 양쪽 입력이 같은 규칙을 거친다.
  const screens = remoteScreens(rdpManager, vncManager);
  registerRdpIpcHandlers(ctx, rdpManager, {
    askCertificate: certificatePrompts.ask,
    cancelCertificate: certificatePrompts.cancel,
    control: screens.control,
  });
  registerVncIpcHandlers(ctx, vncManager, screens.control);
  registerContainersIpcHandlers(ctx);
  registerSftpIpcHandlers(ctx);
  registerPortForwardAndDnsIpcHandlers(ctx);
  registerSnippetsIpcHandlers(ctx);
  registerSavedWorkspacesIpcHandlers(ctx);
  registerKnownHostsLogsKeychainIpcHandlers(ctx);
  registerLogsExportIpcHandlers(ctx);
  registerTailnetIpcHandlers(ctx);
  registerSshKeyIpcHandlers(ctx);
  registerWindowUpdaterSettingsFilesIpcHandlers(ctx, windowRuntime);
  return { ctx, screens };
}
