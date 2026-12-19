const fs = require("node:fs"),
  path = require("node:path"),
  { execFileSync } = require("node:child_process");
if (process.platform !== "darwin") process.exit(0);
const release = process.argv.includes("--release");
const root = path.resolve(__dirname, "..");
const out = path.join(
  root,
  release ? "release/resources/darwin/universal/bin" : ".tmp/mcp",
);
fs.mkdirSync(out, { recursive: true });
const tools = Object.entries({
  get_status: "",
  list_hosts: "search? group? tag? cursor? limit?",
  run_command: "hostId command requestId timeout?",
  list_files: "hostId remotePath search? cursor? limit? requestId?",
  upload_file: "hostId localPath remotePath requestId",
  download_file: "hostId remotePath localPath requestId",
  get_operation: "operationId? requestId?",
  cancel_operation: "operationId? requestId?",
}).map(([name, fields]) => {
  const properties = {},
    required = [];
  for (const field of fields.split(" ").filter(Boolean)) {
    const key = field.replace("?", "");
    properties[key] = {
      type: ["limit", "timeout"].includes(key) ? "integer" : "string",
    };
    if (key === field) required.push(key);
  }
  return {
    name,
    description:
      name === "get_status"
        ? "Check Dolgate availability. Does not start the app."
        : {
            list_hosts:
              "Search accessible SSH hosts. Filter by group, tag or search. Use hostId for operations.",
            run_command:
              "Execute once on the host. Timeout in seconds (1-1800, default 60).",
            list_files:
              "List a remote directory by absolute path. Page limit 1-500.",
            upload_file:
              "Upload one file using absolute paths. Never overwrites.",
            download_file:
              "Download one file using absolute paths. Never overwrites.",
            get_operation: "Poll by operationId or requestId.",
            cancel_operation: "Stop one operation by operationId or requestId.",
          }[name] +
          (fields.includes("requestId") && !name.endsWith("_operation")
            ? " Use a unique requestId per intent. Reuse it after lost responses. Poll get_operation until terminal."
            : ""),
    inputSchema: {
      type: "object",
      properties,
      required,
      additionalProperties: false,
      ...(name.endsWith("_operation")
        ? {
            oneOf: [{ required: ["operationId"] }, { required: ["requestId"] }],
          }
        : {}),
    },
  };
});
const temp = fs.mkdtempSync(path.join(out, "build-"));
try {
  fs.writeFileSync(
    path.join(temp, "tools.inc"),
    "static const unsigned char tools_json[]={" +
      Buffer.from(JSON.stringify(tools)).join(",") +
      "};",
  );
  execFileSync(
    "clang",
    [
      "-fobjc-arc",
      "-O2",
      "-framework",
      "Foundation",
      "-framework",
      "Security",
      "-I",
      temp,
      ...(release
        ? ["-DRELEASE_BRIDGE", "-arch", "arm64", "-arch", "x86_64"]
        : []),
      path.join(root, "native/mcp/main.m"),
      "-o",
      path.join(temp, "dolgate-mcp"),
    ],
    { stdio: "inherit" },
  );
  fs.renameSync(path.join(temp, "dolgate-mcp"), path.join(out, "dolgate-mcp"));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
