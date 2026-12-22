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
type LoopbackHost = {
  kind: string;
  id: string;
  label: string;
  hostname?: string;
  port?: number;
  warpgateSshHost?: string;
  warpgateSshPort?: number;
};
/**
 * 메인 창이 하던 일을 대신한다 — 사람이 호스트를 눌렀을 때처럼 코어에 연결을 열되 MCP 요청 번호를 단다. 실패는
 * 연결 탭이 알리듯 MCP 에 넘긴다.
 */
function mainWindow(core: CoreManager, hosts: LoopbackHost[], key: string) {
  let backend: DesktopBackend | undefined;
  core.mcpSessionListeners.add((event) => {
    if (event.type === "error")
      backend?.connectionEnded(event.requestId, "failed", event.message);
  });
  const payloadFor = (host: LoopbackHost) =>
    host.kind === "warpgate-ssh"
      ? {
          host: host.warpgateSshHost!,
          port: host.warpgateSshPort!,
          username: "test:target",
          authType: "keyboardInteractive" as const,
          transport: "warpgate" as const,
        }
      : {
          host: host.hostname!,
          port: host.port!,
          username: "test",
          authType: "password" as const,
          password: "fixture",
          transport: "ssh" as const,
        };
  return {
    attach(next: DesktopBackend) {
      backend = next;
    },
    windows: {
      openConnection: ({
        requestId,
        hostId,
      }: {
        requestId: string;
        hostId: string;
      }) => {
        const host = hosts.find((item) => item.id === hostId)!;
        void core
          .runWithMcpRequest(requestId, () =>
            core.connect({
              ...payloadFor(host),
              trustedHostKeyBase64: key,
              trustedHostKeysBase64: [key],
              cols: 120,
              rows: 32,
              hostId: host.id,
              hostLabel: host.label,
              title: host.label,
            }),
          )
          .catch((error: unknown) =>
            backend?.connectionEnded(requestId, "failed", String(error)),
          );
      },
      cancelConnection: () => undefined,
      askSudo: async () => null,
    },
  };
}

it.skipIf(process.env.DOLGATE_MCP_TEST !== "1")(
  "executes and transfers through a loopback SSH Core on a hidden connection the main window opened",
  async () => {
    const proc = spawn("go", ["run", "./cmd/dolgate-mcp/testdata/server.go"], {
      cwd: "../../services/ssh-core",
      stdio: ["pipe", "pipe", "inherit"],
    });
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
          secrets: { password: provided?.password ?? "fixture" },
        }),
        ensureCertificateAuthReady: async () => {},
        resolveJumpHostTarget: async () => undefined,
        resolveTailnetRoute: () => ({}),
        assertSftpCompatibleHost: () => {},
        resolveTrustedHostKeys: () => [key],
        stopAwsSftpTunnelForEndpoint: async () => {},
      };
      const window = mainWindow(core, [h, warp], key);
      const backend = new DesktopBackend(
        ctx as unknown as MainIpcContext,
        window.windows,
      );
      window.attach(backend);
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
      // 연결 시도 기록은 에이전트마다 한 줄이다(기록이 실패해도 작업은 한다).
      expect(append).toHaveBeenCalledTimes(1);
      expect(
        await ops.call(caller, "run_command", {
          hostId: "host",
          requestId: "test",
          command: "echo test",
        } as Args),
      ).toEqual(response);
      expect(append).toHaveBeenCalledTimes(1);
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
      expect(append).toHaveBeenCalledTimes(2);
      // 붙은 연결은 화면에서 가려져 탭 목록에 없다.
      expect(core.listTabs()).toHaveLength(0);
      const big = await ops.call(caller, "run_command", {
        hostId: "host",
        requestId: "large",
        command: "big",
      } as Args);
      expect(big).toMatchObject({ truncated: true });
      let prompts = 0;
      core.setTerminalEventHandler(async (event) => {
        if (event.type === "keyboardInteractiveChallenge") {
          // 메인 창의 연결 탭이 받는 물음이다 — 사람이 답하듯 답한다.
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

// 정해진 실패는 원인(reason)·어느 쪽(source)·원문(message)·다음 수(nextStep)와 함께 온다 — 실제 코어를 거쳐 본다.
it.skipIf(process.env.DOLGATE_MCP_TEST !== "1")(
  "reports definite failures with their cause, side and next step",
  async () => {
    const proc = spawn("go", ["run", "./cmd/dolgate-mcp/testdata/server.go"], {
      cwd: "../../services/ssh-core",
      stdio: ["pipe", "pipe", "inherit"],
    });
    const core = new CoreManager();
    let dir = "";
    let local = "";
    try {
      const [port, key, root] = String((await once(proc.stdout, "data"))[0])
        .trim()
        .split(" ");
      dir = root;
      // 로컬 쪽(Dolgate 컴퓨터) 파일은 원격 폴더와 따로 둔다.
      local = fs.mkdtempSync(dir + "-local-");
      const h = {
        kind: "ssh",
        label: "localhost",
        id: "host",
        hostname: "127.0.0.1",
        port: Number(port),
      };
      // 아무도 듣지 않는 포트 — 접속 단계에서 실패한다.
      const dead = { ...h, id: "dead", label: "dead", port: 1 };
      const hosts = [h, dead];
      const append = vi.fn();
      const ctx = {
        activityLogs: { append },
        settings: { get: () => ({ serverUrl: "local" }) },
        coreManager: core,
        teams: { list: () => [] },
        vaults: {
          listHosts: () => hosts,
          getHost: (id: string) => hosts.find((x) => x.id === id) ?? null,
          scopeOfHost: () => ({ id: "personal" }),
        },
        resolveSshAuth: async () => ({
          username: "test",
          authType: "password",
          secrets: { password: "fixture" },
        }),
        ensureCertificateAuthReady: async () => {},
        resolveJumpHostTarget: async () => undefined,
        resolveTailnetRoute: () => ({}),
        assertSftpCompatibleHost: () => {},
        resolveTrustedHostKeys: () => [key],
        stopAwsSftpTunnelForEndpoint: async () => {},
      };
      const window = mainWindow(core, hosts, key);
      const backend = new DesktopBackend(
        ctx as unknown as MainIpcContext,
        window.windows,
      );
      window.attach(backend);
      const ops = new Operations(local + "/journal", backend);
      const caller = {
        program: "test",
        account: "one",
        owner: "test",
        valid: () => true,
      };
      let n = 0;
      const call = (name: string, extra: Partial<Args>) =>
        ops.call(caller, name, {
          hostId: "host",
          requestId: "failure-" + n++,
          ...extra,
        } as Args);
      fs.writeFileSync(dir + "/file.txt", "remote");
      fs.mkdirSync(dir + "/folder");
      fs.mkdirSync(dir + "/locked");
      fs.chmodSync(dir + "/locked", 0o555);
      fs.mkdirSync(local + "/readonly");
      fs.chmodSync(local + "/readonly", 0o555);
      fs.writeFileSync(local + "/source.txt", "local");
      fs.writeFileSync(local + "/plain.txt", "a file, not a folder");

      // list_hosts 는 작업 없이 바로 답한다(service.ts).
      expect(backend.hosts({} as Args, "account").items).toContainEqual(
        expect.objectContaining({
          hostId: "host",
          vault: { kind: "personal" },
        }),
      );
      const home = await call("list_files", {});
      expect(home).toMatchObject({
        state: "succeeded",
        sftpHome: dir,
        currentPath: dir,
      });
      const failures = {
        listMissing: await call("list_files", { remotePath: dir + "/missing" }),
        listFile: await call("list_files", { remotePath: dir + "/file.txt" }),
        downloadMissing: await call("download_file", {
          remotePath: dir + "/missing.bin",
          localPath: local + "/missing.bin",
        }),
        downloadFolder: await call("download_file", {
          remotePath: dir + "/folder",
          localPath: local + "/folder",
        }),
        downloadReadOnly: await call("download_file", {
          remotePath: dir + "/file.txt",
          localPath: local + "/readonly/file.txt",
        }),
        downloadUnderFile: await call("download_file", {
          remotePath: dir + "/file.txt",
          localPath: local + "/plain.txt/file.txt",
        }),
        uploadLocked: await call("upload_file", {
          remotePath: dir + "/locked/source.txt",
          localPath: local + "/source.txt",
        }),
        uploadMissing: await call("upload_file", {
          remotePath: dir + "/new.txt",
          localPath: local + "/nope.txt",
        }),
        uploadFolder: await call("upload_file", {
          remotePath: dir + "/new-folder",
          localPath: local + "/readonly",
        }),
        refused: await call("download_file", {
          hostId: "dead",
          remotePath: "/a",
          localPath: local + "/a",
        }),
      };
      expect(failures).toMatchObject({
        listMissing: {
          reason: "not_found",
          source: "remote",
          sftpHome: dir,
          nextStep: expect.stringContaining("list_files without remotePath"),
        },
        listFile: {
          reason: "not_a_directory",
          source: "remote",
          nextStep: expect.stringContaining("parent directory"),
        },
        downloadMissing: {
          reason: "not_found",
          source: "remote",
          remotePath: dir + "/missing.bin",
          sftpHome: dir,
          nextStep: expect.stringContaining("list_files without remotePath"),
        },
        downloadFolder: { reason: "is_a_directory", source: "remote" },
        downloadReadOnly: {
          reason: "permission_denied",
          source: "local",
          // 원문은 message, 화면용 번역은 displayMessage 로 따로 온다.
          message: expect.stringContaining("permission denied"),
          displayMessage: expect.any(String),
          nextStep: expect.stringContaining("localPath"),
        },
        downloadUnderFile: {
          reason: "not_a_directory",
          source: "local",
          nextStep: expect.stringContaining("Dolgate computer"),
        },
        uploadLocked: { reason: "permission_denied", source: "remote" },
        uploadMissing: { reason: "not_found", source: "local" },
        uploadFolder: {
          reason: "is_a_directory",
          source: "local",
          nextStep: expect.stringContaining("Dolgate computer"),
        },
        refused: {
          reason: "execution_failed",
          source: "connection",
          message: expect.stringContaining("refused"),
        },
      });
      for (const [name, result] of Object.entries(failures)) {
        // 실패가 확실하면 "결과 모름" 이 아니다.
        expect([name, result.state]).toEqual([name, "failed"]);
        expect(result.message).toEqual(expect.any(String));
        expect(result.nextStep).toEqual(expect.any(String));
      }
      expect(failures.downloadReadOnly.displayMessage).not.toBe(
        failures.downloadReadOnly.message,
      );
      expect(failures.refused).not.toHaveProperty("sftpHome");
      // 덮어쓰지 않는다 — 실패한 업로드는 원격에 아무것도 남기지 않는다.
      expect(fs.existsSync(dir + "/locked/source.txt")).toBe(false);
      expect(fs.existsSync(dir + "/new-folder")).toBe(false);
      expect(
        await call("download_file", {
          remotePath: dir + "/file.txt",
          localPath: local + "/copy.txt",
        }),
      ).toMatchObject({ state: "succeeded", sftpHome: dir });
      // 코어는 상한(256KiB)을 넘은 스트림의 끝 64KiB 와 실제 전체 길이를 함께 준다 — 16MiB 출력이 앞 16KiB +
      // 정확히 뺀 양 + 진짜 끝 48KiB 로 온다. 코어의 끝부분 필드는 에이전트에게 그대로 가지 않는다.
      const big = await call("run_command", { command: "big" });
      expect(big).toMatchObject({ state: "succeeded", truncated: true });
      // 테스트 서버(cmd/dolgate-mcp/testdata/server.go)의 big 출력(번호 붙은 줄 16MiB 뒤에 진짜 마지막 줄)을
      // 똑같이 만들어 맞춰 본다.
      const lines: string[] = [];
      for (let i = 0, size = 0; size < 16 * 1024 * 1024; i++) {
        lines.push(`line ${String(i).padStart(8, "0")}\n`);
        size += lines[i].length;
      }
      const expected = lines.join("") + "the real last line\n";
      expect(String(big.stdout).endsWith("\nthe real last line\n")).toBe(true);
      expect(big.stdout).toBe(
        expected.slice(0, 16 * 1024) +
          `\n... [${expected.length - 64 * 1024} bytes omitted] ...\n` +
          expected.slice(-48 * 1024),
      );
      expect(big).not.toHaveProperty("stdoutTail");
      expect(big).not.toHaveProperty("stdoutBytes");
      // 활동 기록에는 로컬 경로와 오류 원문이 남지 않는다.
      const logged = JSON.stringify(append.mock.calls);
      expect(logged).not.toContain(local);
      expect(logged).not.toContain("permission denied");
      expect(logged).not.toContain("refused");
    } finally {
      // 서버가 끝날 때 원격 폴더를 지울 수 있게 권한을 되돌린다(중간에 실패했으면 폴더가 없을 수 있다).
      for (const folder of [dir + "/locked", local + "/readonly"])
        if (dir && fs.existsSync(folder)) fs.chmodSync(folder, 0o755);
      if (local) fs.rmSync(local, { recursive: true, force: true });
      await core.shutdown();
      proc.stdin.end();
    }
  },
  60000,
);
