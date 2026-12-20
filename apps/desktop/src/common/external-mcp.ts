export type McpClient = "Claude Desktop" | "Claude Code" | "Codex / ChatGPT";
export type McpAction =
  | { type: "locate"; client: McpClient; path?: string }
  | { type: "read" }
  | { type: "enable"; enabled: boolean }
  | { type: "register" | "remove"; client: McpClient | "all" }
  | { type: "allow" | "block" | "forget"; key: string };
export interface McpSettings {
  enabled: boolean;
  online?: number;
  issue?: string;
  clients: {
    name: McpClient;
    connected?: boolean;
    installed: boolean;
    state: "absent" | "registered" | "repair" | "conflict";
    error?: string;
  }[];
  agents: { key: string; allowed: boolean | null; seen: string }[];
}

export type McpControl =
  | { type: "password"; id: string; challenge: string; value: string }
  | { type: "stop" | "close" | "detail"; id: string }
  | { type: "closeAll" | "clearFinished" };
export interface McpRow {
  passwordRequest?: { challenge: string; label: string };
  prompt?: McpPrompt;
  start: number;
  end?: number;
  id: string;
  host: string;
  label: string;
  program: string;
  name: string;
  state: string;
  reason?: string;
  command?: string;
  output?: string;
  done: boolean;
  bytes?: number;
  total?: number;
  connected: boolean;
}
export interface McpPrompt {
  challengeId: string;
  sessionId?: string;
  endpointId?: string;
  instruction: string;
  labels: string[];
}
