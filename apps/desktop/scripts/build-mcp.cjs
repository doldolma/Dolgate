// Builds the MCP bridge (services/ssh-core/cmd/dolgate-mcp).
// Dev: .tmp/mcp/dolgate-mcp (dolgate-mcp.exe on Windows) for this machine.
// --release (macOS): a universal binary in release/resources/darwin/universal/bin
// that refuses a server not signed by its own team as Dolgate (this keeps out
// other users, not code running as the same user). Linux and Windows release
// bridges are built with ssh-core (build-ssh-core.cjs).
// The file is replaced in one rename because running bridges and Dolgate
// start it from that path. Windows does not let a running program's file be
// replaced, but it can be renamed: the old one moves aside first.
const fs = require("node:fs"),
  path = require("node:path"),
  { execFileSync } = require("node:child_process");
const release = process.argv.includes("--release");
const linux = process.platform === "linux";
const windows = process.platform === "win32";
if (process.platform !== "darwin" && !((linux || windows) && !release))
  process.exit(0);
const name = windows ? "dolgate-mcp.exe" : "dolgate-mcp";
const root = path.resolve(__dirname, "..");
const service = path.resolve(root, "../../services/ssh-core");
const out = path.join(
  root,
  release ? "release/resources/darwin/universal/bin" : ".tmp/mcp",
);
// Security.framework is reached through cgo. Build for the oldest macOS the
// app supports, not for the macOS of the build machine.
const minimum = "-mmacosx-version-min=13.0";
function build(output, arch, flags) {
  execFileSync("go", ["build", ...flags, "-o", output, "./cmd/dolgate-mcp"], {
    cwd: service,
    stdio: "inherit",
    env: linux
      ? // Linux needs no cgo: a static binary runs with glibc and musl alike.
        { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: arch }
      : windows
        ? { ...process.env, CGO_ENABLED: "0", GOOS: "windows", GOARCH: arch }
        : {
          ...process.env,
          CGO_ENABLED: "1",
          CGO_CFLAGS: "-O2 -g " + minimum,
          CGO_LDFLAGS: "-O2 -g " + minimum,
          GOOS: "darwin",
          GOARCH: arch,
        },
  });
}
fs.mkdirSync(out, { recursive: true });
const temp = fs.mkdtempSync(path.join(out, "build-"));
const binary = path.join(temp, name);
try {
  if (release) {
    const parts = ["arm64", "amd64"].map((arch) => {
      const part = path.join(temp, "dolgate-mcp-" + arch);
      build(part, arch, [
        "-trimpath",
        "-ldflags",
        "-s -w -X main.releaseBuild=true",
      ]);
      return part;
    });
    execFileSync("lipo", ["-create", ...parts, "-output", binary], {
      stdio: "inherit",
    });
  } else {
    build(binary, process.arch === "x64" ? "amd64" : process.arch, []);
  }
  const target = path.join(out, name);
  if (windows && fs.existsSync(target)) {
    // A bridge an agent still runs holds the file. Moving it aside lets the new one in; the
    // next build removes the old ones that are no longer running.
    for (const old of fs.readdirSync(out).filter((file) => file.startsWith(name + ".old-")))
      try {
        fs.rmSync(path.join(out, old), { force: true });
      } catch {
        // Still running.
      }
    fs.renameSync(target, target + ".old-" + Date.now());
  }
  fs.renameSync(binary, target);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
