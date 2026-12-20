import { it, expect, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { CoreManager } from "../core-manager";
import { DesktopBackend } from "./backend";
import { Operations, type Args } from "./operations";
import type { MainIpcContext } from "../ipc/context";
vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {},
}));
it.skipIf(process.env.DOLGATE_MCP_TEST !== "1")(
  "executes and transfers through a loopback SSH Core without a user tab",
  async () => {
    const proc = spawn(
      "go",
      ["run", "../../apps/desktop/native/mcp/testdata/server.go"],
      { cwd: "../../services/ssh-core", stdio: ["pipe", "pipe", "inherit"] },
    );
    const core = new CoreManager();
    try {
      const [port, key, dir] = String((await once(proc.stdout, "data"))[0])
        .trim()
        .split(" ");
      const h = {
        kind: "ssh",
        label: "localhost",
        id: "host",
        hostname: "127.0.0.1",
        port: Number(port),
      };
      const warp = {
        kind: "warpgate-ssh",
        id: "warp",
        label: "localhost",
        warpgateSshHost: h.hostname,
        warpgateSshPort: h.port,
        warpgateUsername: "test",
        warpgateTargetName: "target",
      };
      let needsPassword = false;
      const append = vi.fn(() => {
        throw new Error("offline");
      });
      const ctx = {
        activityLogs: { append },
        settings: { get: () => ({ serverUrl: "local" }) },
        coreManager: core,
        vaults: {
          listHosts: () => [h, warp],
          getHost: (id: string) => (id === "warp" ? warp : h),
          scopeOfHost: () => ({ id: "test" }),
        },
        resolveSshAuth: async (
          _: unknown,
          provided?: { password: string },
        ) => ({
          username: "test",
          authType: "password",
          secrets: { password: needsPassword ? provided?.password : "fixture" },
          shouldPersistHostSecret: needsPassword,
        }),
        ensureCertificateAuthReady: async () => {},
        resolveJumpHostTarget: async () => undefined,
        resolveTailnetRoute: () => ({}),
        assertSftpCompatibleHost: () => {},
        resolveTrustedHostKeys: () => [key],
        stopAwsSftpTunnelForEndpoint: async () => {},
      };
      const backend = new DesktopBackend(ctx as unknown as MainIpcContext);
      const ops = new Operations(dir + "/journal", backend);
      const caller = {
        program: "test",
        account: "one",
        owner: "test",
        valid: () => true,
      };
      const run = async (name: string, extra: Partial<Args>) => {
        const r = await ops.call(caller, name, {
          hostId: "host",
          requestId: name,
          remotePath: dir + "/remote",
          ...extra,
        } as Args);
        expect(r.state).toBe("succeeded");
        return r;
      };
      const response = await ops.call(caller, "run_command", {
        hostId: "host",
        requestId: "test",
        command: "echo test",
      } as Args);

      expect(response).toMatchObject({ state: "succeeded", exitCode: 0 });
      expect(append).toHaveBeenCalledTimes(2);
      expect(
        await ops.call(caller, "run_command", {
          hostId: "host",
          requestId: "test",
          command: "echo test",
        } as Args),
      ).toEqual(response);
      expect(append).toHaveBeenCalledTimes(2);
      const outputs = await Promise.all(
        ["first", "second", "third", "fourth"].map((command, i) =>
          ops.call(
            i % 2 ? { ...caller, program: "other", owner: "second" } : caller,
            "run_command",
            {
              hostId: "host",
              requestId: command,
              command,
            } as Args,
          ),
        ),
      );
      outputs.forEach((r, i) =>
        expect(r).toMatchObject({
          stdout: expect.stringContaining(
            ["first", "second", "third", "fourth"][i],
          ),
        }),
      );
      expect(backend.links.size).toBe(1);
      const big = await ops.call(caller, "run_command", {
        hostId: "host",
        requestId: "large",
        command: "big",
      } as Args);
      expect(big).toMatchObject({ truncated: true });
      let prompts = 0;
      core.setTerminalEventHandler(async (event) => {
        if (event.type === "keyboardInteractiveChallenge") {
          expect(core.mcpPrompt("warp")?.challengeId).toBe(
            event.payload.challengeId,
          );
          prompts++;
          await core.respondKeyboardInteractive({
            sessionId: event.sessionId,
            challengeId: String(event.payload.challengeId),
            responses: ["fixture"],
          });
        }
      });
      const warpResult = await ops.call(caller, "run_command", {
        hostId: "warp",
        requestId: "warp",
        command: "hello",
      } as Args);
      expect(warpResult).toMatchObject({ state: "succeeded", exitCode: 0 });
      expect(prompts).toBe(1);
      expect(core.listTabs()).toHaveLength(0);
      fs.writeFileSync(dir + "/source", "hello");
      await run("upload_file", { localPath: dir + "/source" });
      const conflict = await ops.call(caller, "upload_file", {
        hostId: "host",
        requestId: "conflict",
        localPath: dir + "/source",
        remotePath: dir + "/remote",
      } as Args);
      expect(conflict).toMatchObject({
        state: "failed",
        reason: "destination_exists",
      });
      await run("list_files", { remotePath: dir });
      await run("download_file", { localPath: dir + "/dest" });
      expect(fs.readFileSync(dir + "/dest", "utf8")).toBe("hello");
      needsPassword = true;
      const shared = Promise.all(
        ["one", "two", "three", "four"].map((command) =>
          ops.call(caller, "run_command", {
            hostId: "host",
            command,
            requestId: "shared-" + command,
          } as Args),
        ),
      );
      await vi.waitFor(() => expect(backend.passwords.size).toBe(1));
      expect(backend.passwords.has(backend.describe("host").stamp)).toBe(true);
      backend.passwords.values().next().value!.answer("fixture");
      for (const result of await shared) expect(result.state).toBe("succeeded");
      expect(backend.passwords.size).toBe(0);
      const listing = run("list_files", {
        remotePath: dir,
        requestId: "password-test",
      });
      await vi.waitFor(() => expect(backend.passwords.size).toBe(1));
      backend.passwords.values().next().value!.answer("fixture");
      await listing;
      expect(backend.passwords.size).toBe(0);
      expect(fs.readFileSync(dir + "/journal", "utf8")).not.toContain(
        "fixture",
      );
    } finally {
      await core.shutdown();
      proc.stdin.end();
    }
  },
  40000,
);
