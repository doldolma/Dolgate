import type { KeyboardInteractiveRespondInput } from "@shared";
export const answerMcpPrompt = (input: KeyboardInteractiveRespondInput) =>
  window.dolssh.ssh.respondKeyboardInteractive(input);
import type { McpAction } from "../../../common/external-mcp";

export const mcpSettings = (action: McpAction) =>
  window.dolssh?.settings?.mcp?.(action);
export const mcpJobApi = () => window.dolssh?.settings?.mcpJobs;
