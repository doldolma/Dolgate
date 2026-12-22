const { expect } = require("@playwright/test");
const {
  createFakeAuthSessionJson,
  mkdtemp,
  os,
  path,
  removeFixtureDir,
  writeDesktopState,
} = require("./helpers");
const { spawn } = require("node:child_process"),
  { once } = require("node:events"),
  { createInterface } = require("node:readline"),
  fs = require("node:fs");

// Run from apps/desktop after building the Electron bundles and the local bridge.
// Requires signed Codex CLI on macOS. The packaged bridge requires release signing.
async function main() {
  if (process.platform !== "darwin") throw Error("macOS required");
  if (process.cwd() !== path.resolve(__dirname, ".."))
    throw Error("Run from apps/desktop");
  let app, cp, page;
  const home = await mkdtemp(path.join(os.tmpdir(), "mcp-app-"));
  const env = {
    ...process.env,
    HOME: home,
    CODEX_HOME: home + "/.codex",
    CLAUDE_CONFIG_DIR: home + "/.claude",
    DOLSSH_USER_DATA_DIR: home,
    DOLSSH_E2E_AUTH_SESSION_JSON: createFakeAuthSessionJson(),
    DOLSSH_E2E_DISABLE_SYNC: "1",
  };
  const proc = spawn("go", ["run", "./cmd/dolgate-mcp/testdata/server.go"], {
    cwd: "../../services/ssh-core",
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    const [p, key, dir] = String((await once(proc.stdout, "data"))[0])
      .trim()
      .split(" ");
    const timestamp = new Date().toISOString(),
      port = Number(p);
    await writeDesktopState(home, {
      hosts: [],
      knownHosts: [
        {
          id: "fixture",
          host: "127.0.0.1",
          port,
          algorithm: "ssh-ed25519",
          publicKeyBase64: key,
          fingerprintSha256: "SHA256:fixture",
          createdAt: timestamp,
          lastSeenAt: timestamp,
          updatedAt: timestamp,
        },
      ],
    });
    app = await require("@playwright/test")._electron.launch({
      executablePath: require("electron"),
      args: [process.cwd()],
      env: {
        ...env,
        HOME: process.env.HOME,
        DOLSSH_E2E_ALLOW_MULTI_INSTANCE: "1",
      },
    });

    page = await app.firstWindow();
    page.on("pageerror", (e) =>
      console.log("pageerr", e.message.slice(0, 200)),
    );
    await expect(page.getByRole("button", { name: "New Host" })).toBeVisible({
      timeout: 25000,
    });
    const hostId = await page.evaluate(
      async (port) =>
        (
          await window.dolssh.hosts.create(
            {
              kind: "ssh",
              label: "MCP probe",
              hostname: "127.0.0.1",
              port,
              username: "test",
              authType: "password",
              groupName: null,
              tags: [],
              terminalThemeId: null,
            },
            {},
          )
        ).id,
      port,
    );
    const settings = (action) =>
      page.evaluate((action) => window.dolssh.settings.mcp(action), action);
    expect((await settings({ type: "enable", enabled: true })).enabled).toBe(
      true,
    );
    if ((await app.evaluate(() => process.env.CODEX_HOME)) !== home + "/.codex")
      throw Error("profile");
    expect(
      (
        await settings({ type: "register", client: "Codex / ChatGPT" })
      ).clients.find((c) => c.name === "Codex / ChatGPT").state,
    ).toBe("registered");
    cp = spawn("codex", ["app-server"], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let id = 0;
    const requests = new Map();
    createInterface({ input: cp.stdout }).on("line", (line) => {
      const x = JSON.parse(line);
      requests.get(x.id)?.(x);
      requests.delete(x.id);
    });
    const rpc = (method, params) =>
      new Promise((resolve, reject) => {
        let n = ++id;
        requests.set(n, (x) =>
          x.error
            ? reject(Error(x.error.message.slice(0, 220)))
            : resolve(x.result),
        );
        cp.stdin.write(JSON.stringify({ id: n, method, params }) + "\n");
        setTimeout(() => reject(Error("timeout " + method)), 18000).unref();
      });
    await rpc("initialize", {
      clientInfo: { name: "dolgate_probe", version: "1.0" },
      capabilities: { experimentalApi: true },
    });
    cp.stdin.write('{"method":"initialized"}\n');
    const thread = async () =>
      (await rpc("thread/start", { ephemeral: true, cwd: process.cwd() }))
        .thread.id;
    const a = await thread(),
      b = await thread();

    expect(a).not.toBe(b);
    await expect
      .poll(
        async () =>
          Object.keys(
            (await rpc("mcpServerStatus/list", {})).data.find(
              (s) => s.name === "dolgate",
            )?.tools ?? {},
          ).length,
        { timeout: 15000 },
      )
      .toBe(8);
    const call = async (threadId, tool = "get_status", args = {}) => {
      let x = await rpc("mcpServer/tool/call", {
        threadId,
        server: "dolgate",
        tool,
        arguments: args,
      });

      return x;
    };
    const invoke = async (tool, args = {}, id = a) =>
      JSON.parse((await call(id, tool, args)).content[0].text);
    expect((await invoke("get_status")).ready).toBe(true);
    expect((await invoke("list_hosts")).items[0].hostId).toBe(hostId);
    const pending = Promise.all(
      ["first", "second", "third", "fourth"].map((command, i) =>
        invoke(
          "run_command",
          { hostId, requestId: command, command },
          i % 2 ? b : a,
        ),
      ),
    );
    // The four requests share one connection. It opens as a tab in the main
    // window, like a click on the host, and asks for the password there.
    const password = page.locator('input[type="password"]');
    await expect(password).toHaveCount(1, { timeout: 20000 });
    await password.fill("fixture");
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    // A reply can come back still waiting (the password came later): follow it.
    const settle = async (op, id) => {
      while (["queued", "connecting", "running", "waiting_auth"].includes(op.state)) {
        await new Promise((r) => setTimeout(r, 500));
        op = await invoke("get_operation", { operationId: op.operationId }, id);
      }
      return op;
    };
    const commands = await Promise.all(
      (await pending).map((cmd, i) => settle(cmd, i % 2 ? b : a)),
    );
    for (const cmd of commands) expect(cmd.state).toBe("succeeded");
    // Once connected the tab is hidden; the connection stays for later requests.
    await expect(password).toHaveCount(0);
    expect(
      (
        await invoke(
          "get_operation",
          { operationId: commands[0].operationId },
          b,
        )
      ).reason,
    ).toBe("owner_unverified");
    expect(
      (
        await invoke("run_command", {
          hostId,
          command: "first",
          requestId: "first",
        })
      ).operationId,
    ).toBe(commands[0].operationId);
    fs.writeFileSync(dir + "/input", "codex");
    // Files go over SFTP on the open connection: no second sign-in.
    for (const [tool, localPath] of [
      ["upload_file", "input"],
      ["download_file", "output"],
    ]) {
      const result = await invoke(tool, {
        hostId,
        localPath: dir + "/" + localPath,
        remotePath: dir + "/uploaded",
        requestId: tool,
      });
      expect(result.state).toBe("succeeded");
      await expect(password).toHaveCount(0);
    }
    expect(fs.readFileSync(dir + "/output", "utf8")).toBe("codex");
    await settings({ type: "enable", enabled: false });
    expect((await invoke("get_status")).reason).toBe("mcp_disabled");
    console.log("Codex → Dolgate → SSH/SFTP passed");
  } finally {
    cp?.kill();
    proc.stdin.end();
    try {
      await app?.close();
    } finally {
      await removeFixtureDir(home);
    }
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
