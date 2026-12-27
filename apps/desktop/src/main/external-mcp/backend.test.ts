import { it, expect, vi, afterAll, afterEach, beforeEach } from "vitest";
import { DesktopBackend, page, type SudoAsk } from "./backend";
import type { MainIpcContext } from "../ipc/context";
import type { Args } from "./operations";
vi.mock("electron", () => ({ ipcMain: {} }));
// 이 시험의 localPath 는 macOS·Linux 의 경로(/…)다 — Windows 에서 돌려도 같게 본다.
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() =>
  Object.defineProperty(process, "platform", { ...realPlatform, value: "darwin" }),
);
afterEach(() => Object.defineProperty(process, "platform", realPlatform));
it("lists every host kind with the tools it supports and binds the page cursor to filters", () => {
  const base = {
    kind: "ssh",
    hostname: "server",
    port: 22,
    label: "prod",
    groupName: "AWS/Seoul",
    tags: ["db"],
    secretRef: "private",
    password: "secret",
  };
  const hosts = [
    { ...base, id: "b" },
    { ...base, id: "a" },
    { ...base, id: "c", kind: "vnc" },
    { ...base, id: "d", tags: [] },
  ];
  const backend = new DesktopBackend({
    settings: { get: () => ({ serverUrl: "local" }) },
    vaults: {
      getHost: (id: string) => hosts.find((h) => h.id === id),
      listHosts: () => hosts,
      listScopes: () => [],
      scopeOfHost: () => ({ id: "team" }),
    },
  } as unknown as MainIpcContext);
  const args = { search: "SERV", tag: "db", group: "AWS", limit: 1 } as Args;
  const first = backend.hosts(args, "account");
  expect(first.items.map((r) => r.hostId)).toEqual(["a"]);
  expect(JSON.stringify(first)).not.toMatch(/secret|private/);
  const next = { ...args, cursor: first.nextCursor! };
  expect(backend.hosts(next, "account").items.map((r) => r.hostId)).toEqual([
    "b",
  ]);
  expect(() => backend.hosts(next, "other")).toThrow("invalid_cursor");
  expect(() => backend.hosts({ ...next, tag: "other" }, "account")).toThrow(
    "invalid_cursor",
  );
  // 명령·파일을 쓸 수 없는 종류(VNC)도 보인다 — 호스트 설정 도구만 쓸 수 있다고 알린다.
  const all = backend.hosts({ tag: "db" } as Args, "account").items;
  expect(all.map((r) => [r.hostId, r.capabilities])).toEqual([
    ["a", ["run_command", "list_files", "upload_file", "download_file", "get_host", "save_host"]],
    ["b", ["run_command", "list_files", "upload_file", "download_file", "get_host", "save_host"]],
    ["c", ["get_host", "save_host"]],
  ]);
  expect(all[2]).toMatchObject({ kind: "vnc", connected: false, vaultId: "team" });
});
it("pages large directories in deterministic order", () => {
  const rows = Array.from({ length: 25000 }, (_, i) =>
    String(25000 - i).padStart(5, "0"),
  );
  const args = { remotePath: "/dir", limit: 500 } as Args;
  const first = page(rows, args, (x) => x, "host");
  expect(first.items[499]).toBe("00500");
  expect(
    page(rows, { ...args, cursor: first.nextCursor! }, (x) => x, "host")
      .items[0],
  ).toBe("00501");
});
import { Slots } from "./queue";
import type { Job } from "./operations";
it.each([3, 10, 20])(
  "caps and orders work at %i slots while removing cancelled requests",
  async (size) => {
    const slots = new Slots(size),
      signal = new AbortController().signal,
      stop = new AbortController();
    const held = await Promise.all(
      Array.from({ length: size }, () => slots.acquire(signal)),
    );
    const order: number[] = [];
    const queue = [0, 1, 2, 3].map((i) =>
      slots.acquire(i === 1 ? stop.signal : signal).then(
        (f) => {
          order.push(i);
          f();
        },
        () => {},
      ),
    );
    stop.abort();
    expect(order).toEqual([]);
    held[0]();
    await Promise.all(queue);
    expect(order).toEqual([0, 2, 3]);
  },
);

import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { capOutput, nextStep, sftpReason, transferReason } from "./backend";
import { Fault, Operations, validate } from "./operations";
import { withCoreErrorCodes, type CoreRunCommandResult } from "../core-manager";
import { redactSecrets } from "../ai/redact";
const sftpConnect = vi.hoisted(() => vi.fn());
vi.mock("../ipc/sftp", () => ({ connectSftpEndpoint: sftpConnect }));
const journals: string[] = [];
afterAll(() => {
  for (const dir of journals.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

it("prefers structured codes and reads text only without paths", () => {
  expect(transferReason("unknown")).toBe("execution_failed");
  expect(transferReason("failure")).toBe("execution_failed");
  expect(transferReason("operation_unsupported")).toBe("unsupported");
  expect(transferReason("not_a_file")).toBe("unsupported");
  expect(transferReason("no_space")).toBe("no_space");
  expect(transferReason("timeout")).toBe("timeout");
  expect(transferReason("read_only")).toBe("read_only");
  expect(transferReason("toString")).toBe("execution_failed");
  const path = "/home/u/deepermind/permission/timeout/x.bin";
  expect(
    sftpReason("write " + path + ": no space left on device", [path]),
  ).toBe("no_space");
  // 경로를 몰라도 경로처럼 생긴 토큰은 빼고 본다.
  expect(sftpReason("write " + path + ": no space left on device")).toBe(
    "no_space",
  );
  expect(sftpReason("open " + path + ": boom")).toBe("execution_failed");
  // 공백이 든 경로는 알려 준 경로로 통째로 뺀다.
  const spaced = "/srv/my permission denied/a.txt";
  expect(sftpReason("open " + spaced + ": file exists", [spaced])).toBe(
    "destination_exists",
  );
  // errno 이름은 대소문자를 가려 단어로만 본다.
  expect(sftpReason("rename failed: EROFS")).toBe("read_only");
  expect(sftpReason("rename failed: erofs-ish")).toBe("execution_failed");
  expect(sftpReason("open x: EACCES")).toBe("permission_denied");
});

it("keeps the head and tail of large output on character boundaries", () => {
  expect(capOutput("small")).toEqual({ text: "small", cut: false });
  // 마지막 글자가 1바이트라 끝부분을 자르는 자리(전체 - 48KiB)가 글자 가운데에 떨어진다.
  const text = "가".repeat(30000) + "a";
  const { text: capped, cut } = capOutput(text);
  expect(cut).toBe(true);
  expect(capped).not.toContain("\ufffd");
  expect(capped.startsWith("가")).toBe(true);
  expect(capped.endsWith("가a")).toBe(true);
  expect(capped).toMatch(/\n\.\.\. \[\d+ bytes omitted\] \.\.\.\n/);
  const [head, tail] = capped.split(/\n\.\.\. \[\d+ bytes omitted\] \.\.\.\n/);
  expect(Buffer.byteLength(head)).toBeLessThanOrEqual(16 * 1024);
  expect(Buffer.byteLength(head)).toBeGreaterThan(16 * 1024 - 3);
  expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(48 * 1024);
  expect(Buffer.byteLength(tail)).toBeGreaterThan(48 * 1024 - 3);
  // 생략한 양은 실제로 뺀 바이트 수다.
  const omitted = Number(capped.match(/\[(\d+) bytes omitted\]/)![1]);
  expect(Buffer.byteLength(head) + omitted + Buffer.byteLength(tail)).toBe(
    Buffer.byteLength(text),
  );
});

it("shows only the head when the core already cut a stream", () => {
  // 코어가 앞 256KiB 만 남긴 출력에서 뒤쪽을 "끝" 이라고 보여 주지 않는다 — 실제 끝은 받은 적이 없다.
  const { text, cut } = capOutput("a".repeat(256 * 1024), false);
  expect(cut).toBe(true);
  expect(text).not.toMatch(/bytes omitted/);
  expect(text.startsWith("a".repeat(64 * 1024) + "\n... [")).toBe(true);
  expect(text).toContain("only the first 65536 bytes are shown");
  expect(text).toContain("end of the output is missing");
  expect(text.endsWith("] ...\n")).toBe(true);
  // 글자 가운데서 자르지 않는다.
  const korean = capOutput("가".repeat(100000), false).text;
  expect(korean).not.toContain("\ufffd");
  expect(korean.startsWith("가".repeat(21845) + "\n... [")).toBe(true);
  // 코어가 자른 끝 쪽 원문 16KiB 는 짧아도 보여 주지 않는다(키가 잘린 비밀값 조각이 거기 있다). 끝이 없다는 것은
  // 그대로 알린다.
  expect(capOutput("short", false)).toEqual({
    text: expect.stringMatching(/^\n\.\.\. \[only the first 0 bytes/),
    cut: true,
  });
  // 가리기는 자르기 전에 한다 — 원문을 받는다.
  expect(
    capOutput("token=hunter2 " + "a".repeat(256 * 1024), false).text,
  ).toMatch(/^token=\*\*\* a+\n\.\.\. \[only the first 65532 bytes/);
});

it("keeps the core's tail on character boundaries and counts what it left out", () => {
  // 코어의 끝부분은 바이트로 잘려 글자 가운데서 시작할 수 있다 — JSON 이 그 조각 바이트를 U+FFFD 로 바꿔 보낸다.
  // 앞부분(16KiB 자리)도 글자 가운데에 떨어진다.
  const tail = "\ufffd\ufffd" + "나".repeat(21845) + "a";
  const total = 20 * 1024 * 1024 + 1;
  const { text, cut } = capOutput("가".repeat(100000), { tail, bytes: total });
  expect(cut).toBe(true);
  expect(text).not.toContain("\ufffd");
  const marker = /\n\.\.\. \[(\d+) bytes omitted\] \.\.\.\n/;
  const [shownHead, shownTail] = text.split(marker).filter((_, i) => i !== 1);
  expect(shownHead).toBe("가".repeat(5461));
  expect(shownTail.endsWith("나a")).toBe(true);
  expect(Buffer.byteLength(shownTail)).toBeLessThanOrEqual(48 * 1024);
  expect(Buffer.byteLength(shownTail)).toBeGreaterThan(48 * 1024 - 3);
  // 뺀 양은 전체 길이에서 보여 준 바이트를 뺀 것이다.
  expect(
    Buffer.byteLength(shownHead) +
      Number(text.match(marker)![1]) +
      Buffer.byteLength(shownTail),
  ).toBe(total);
  // 코어가 자른 자리 쪽 원문 16KiB(앞부분의 끝, 끝부분의 첫머리)는 조각이 짧아도 보여 주지 않는다 — 보여 준 것이
  // 없으면 뺀 양은 전체 길이다.
  expect(capOutput("short", { tail: "end", bytes: 3 }).text).toBe(
    "\n... [3 bytes omitted] ...\n",
  );
});

it("says the omitted count is approximate only when it cannot be exact", () => {
  const kib = 1024;
  const head = "h".repeat(256 * kib);
  const marker = (text: string) =>
    text.match(/\[(about )?(\d+) bytes omitted\]/);
  // 보여 준 조각 안의 비밀값은 가려도 원문 범위가 그대로라 정확하다.
  const secret = capOutput("password=hunter2 " + head, {
    tail: "t".repeat(16 * kib) + "token=abcdef " + "t".repeat(48 * kib - 13),
    bytes: 1 << 20,
  }).text;
  expect(secret).not.toContain("hunter2");
  expect(secret).not.toContain("abcdef");
  expect(marker(secret)?.slice(1)).toEqual([
    undefined,
    String((1 << 20) - 64 * kib),
  ]);
  // 우리가 자른 자리(원문 16KiB)에 비밀값이 걸치면 보여 준 것이 정확히 어느 원문까지인지 모른다 — 어림이다.
  const straddle = capOutput(head, {
    tail: "t".repeat(16 * kib - 5) + "token=abcdef " + "t".repeat(48 * kib - 8),
    bytes: 1 << 20,
  }).text;
  expect(straddle).not.toMatch(/abc|def/);
  expect(marker(straddle)?.slice(1)).toEqual([
    "about ",
    String((1 << 20) - 64 * kib),
  ]);
  // 앞부분 쪽도 같다. 앞자리만 따로 가리면 "token=qz" 의 값이 짧아 가려지지 않는다 — 그 앞에서 멈춘다.
  const headStraddle = capOutput(
    "h".repeat(16 * kib - 8) + "token=qzxwvu " + head,
    { tail: "t".repeat(64 * kib), bytes: 1 << 20 },
  ).text;
  expect(headStraddle).not.toMatch(/qz|xwvu/);
  expect(headStraddle.startsWith("h".repeat(16 * kib - 8) + "token=")).toBe(
    true,
  );
  expect(marker(headStraddle)?.slice(1)).toEqual([
    "about ",
    String((1 << 20) - 64 * kib),
  ]);
  // UTF-8 이 아니던 바이트(U+FFFD)는 원문과 바이트 수가 다르다 — 어림이다. 끝부분 첫머리의 것은 보여 주지 않으니 상관없다.
  const binary = capOutput(head, {
    tail: "t".repeat(32 * kib) + "\ufffd" + "t".repeat(32 * kib - 3),
    bytes: 1 << 20,
  }).text;
  expect(marker(binary)?.[1]).toBe("about ");
  expect(
    marker(
      capOutput(head, {
        tail: "\ufffd" + "t".repeat(64 * kib - 3),
        bytes: 1 << 20,
      }).text,
    )?.[1],
  ).toBeUndefined();
});

it("explains unsupported links by side and other failures by reason", () => {
  expect(nextStep("not_found", { list: true, source: "remote" })).toContain(
    "list_files without remotePath",
  );
  expect(nextStep("not_found", { list: false, source: "local" })).toContain(
    "localPath",
  );
  expect(
    nextStep("unsupported", {
      list: false,
      operation: "target_link",
      source: "remote",
    }),
  ).toContain("hardlink@openssh.com");
  expect(
    nextStep("unsupported", {
      list: false,
      operation: "target_link",
      source: "local",
    }),
  ).toContain("localPath");
  expect(nextStep("unsupported", { list: true, connection: true })).toContain(
    "SFTP subsystem",
  );
  expect(nextStep("unsupported", { list: false })).toMatch(
    /SFTP subsystem.*hard link/,
  );
  expect(
    nextStep("execution_failed", { list: false, code: "failure" }),
  ).toContain("SSH_FX_FAILURE");
});

it("does not send the agent to list_files for problems on the Dolgate computer", () => {
  // list_files 는 원격만 본다 — 로컬 쪽 문제에 list_files 를 권하면 엉뚱한 곳을 본다.
  for (const reason of ["not_a_directory", "is_a_directory"]) {
    const local = nextStep(reason, { list: false, source: "local" });
    expect(local).toContain("localPath");
    expect(local).toContain("Dolgate computer");
    expect(local).not.toContain("list_files");
    expect(nextStep(reason, { list: false, source: "remote" })).toContain(
      "list_files",
    );
  }
  expect(nextStep("not_a_directory", { list: true, source: "remote" })).toBe(
    "remotePath is a file, not a directory. List its parent directory instead.",
  );
});

it("words connection drops for the tool that failed", () => {
  const listing = nextStep("connection_lost", { list: true });
  expect(listing).toContain("listing");
  expect(listing).not.toContain("transfer");
  expect(listing).toContain("if you passed one");
  expect(nextStep("connection_lost", { list: false })).toContain("transfer");
  expect(
    nextStep("connection_lost", { list: true, connection: true }),
  ).toContain("connecting");
  expect(nextStep("credentials_required", { list: false })).toContain(
    "saved credentials",
  );
  expect(nextStep("authentication_timeout", { list: false })).toContain(
    "5 minutes",
  );
});

it("labels each host with its vault", () => {
  const hosts = [
    { kind: "ssh", id: "mine", label: "a", hostname: "a", port: 22 },
    { kind: "ssh", id: "shared", label: "b", hostname: "b", port: 22 },
    { kind: "ssh", id: "gone", label: "c", hostname: "c", port: 22 },
  ];
  const scopes: Record<string, string> = {
    mine: "personal",
    shared: "team-1",
    gone: "team-2",
  };
  const backend = new DesktopBackend({
    settings: { get: () => ({ serverUrl: "local" }) },
    teams: { list: () => [{ id: "team-1", name: "Ops" }] },
    vaults: {
      getHost: (id: string) => hosts.find((h) => h.id === id),
      listHosts: () => hosts,
      listScopes: () => [],
      scopeOfHost: (id: string) => ({ id: scopes[id] }),
    },
  } as unknown as MainIpcContext);
  const vaults = Object.fromEntries(
    backend.hosts({} as Args, "account").items.map((h) => [h.hostId, h.vault]),
  );
  expect(vaults).toEqual({
    mine: { kind: "personal" },
    shared: { kind: "team", name: "Ops" },
    gone: { kind: "team", name: undefined },
  });
});

type SessionEvent = {
  type: "connected" | "closed" | "error";
  requestId: string;
  sessionId: string;
  message?: string;
  failure?: string;
  jumpDepth?: number;
};
/**
 * 가짜 코어와 메인 창. 메인 창은 연결을 부탁받으면(auto) 곧바로 붙은 것으로 알린다 — 사람이 호스트를 눌렀을 때의
 * 연결 과정은 렌더러가 하고, MCP 는 붙었다는 것만 받는다. manual 이면 테스트가 connect 로 붙인다.
 */
function environment(
  options: { transport?: string; connect?: "auto" | "manual" } = {},
) {
  const listeners = new Set<(event: SessionEvent) => boolean | void>();
  const status = new Map<string, string>();
  const taps = new Map<string, Set<(chunk: Uint8Array) => void>>();
  const emit = (event: SessionEvent) => {
    for (const listener of [...listeners]) listener(event);
  };
  /** 코어처럼 알리고, MCP 가 그 연결을 가져갔는지 본다(가져가지 않으면 코어가 보통 탭처럼 닫는다). */
  const offer = (event: SessionEvent) =>
    [...listeners].map((listener) => listener(event)).includes(true);
  const core = {
    mcpSessionListeners: listeners,
    getSessionTransport: vi.fn((_id: string) => options.transport ?? "ssh"),
    sessionStatus: vi.fn((id: string) => status.get(id)),
    disconnect: vi.fn((id: string) => {
      if (status.delete(id))
        emit({ type: "closed", requestId: "", sessionId: id });
    }),
    runCommand: vi.fn(
      async (
        _session: string,
        _command: string,
        _options?: Record<string, unknown>,
      ): Promise<CoreRunCommandResult> => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        truncated: false,
      }),
    ),
    sftpAttach: vi.fn(async (input: { endpointId: string }) => ({
      id: input.endpointId,
      path: "/",
    })),
    sftpDisconnect: vi.fn(async (_id: string) => {}),
    watchEndpointEvents: vi.fn(
      (_id: string, _listener: (event: { type: string }) => void) => () => {},
    ),
    tapSessionOutput: vi.fn(
      (id: string, listener: (chunk: Uint8Array) => void) => {
        const set = taps.get(id) ?? new Set();
        set.add(listener);
        taps.set(id, set);
        return () => set.delete(listener);
      },
    ),
    installShellIntegration: vi.fn(async (_id: string) => {}),
    writeBinary: vi.fn((_id: string, _data: Uint8Array) => {}),
  };
  const requests: { requestId: string; hostId: string }[] = [];
  let sessions = 0;
  const connect = (requestId: string, sessionId = "session-" + ++sessions) => {
    status.set(sessionId, "connected");
    emit({ type: "connected", requestId, sessionId });
    return sessionId;
  };
  const windows = {
    openConnection: vi.fn((request: { requestId: string; hostId: string }) => {
      requests.push(request);
      if (options.connect !== "manual")
        queueMicrotask(() => connect(request.requestId));
    }),
    cancelConnection: vi.fn((_requestId: string) => {}),
    askSudo: vi.fn(
      async (_request: SudoAsk, _signal: AbortSignal): Promise<string | null> =>
        null,
    ),
  };
  const output = (sessionId: string, text: string) => {
    for (const listener of [...(taps.get(sessionId) ?? [])])
      listener(new TextEncoder().encode(text));
  };
  return { core, windows, requests, connect, emit, offer, status, output };
}
type Env = ReturnType<typeof environment>;
const sshHost = {
  kind: "ssh",
  id: "h",
  label: "nas",
  hostname: "nas",
  port: 22,
  username: "me",
};
function backendFor(
  env: Env,
  hosts: Record<string, unknown>[] = [sshHost],
  extra: Record<string, unknown> = {},
) {
  const append = vi.fn();
  const backend = new DesktopBackend(
    {
      coreManager: env.core,
      activityLogs: { append },
      settings: { get: () => ({ serverUrl: "local" }) },
      vaults: {
        getHost: (id: string) => hosts.find((h) => h.id === id),
        getHostInSameVault: (_anchor: string, id: string) =>
          hosts.find((h) => h.id === id) ?? null,
        listHosts: () => hosts,
        scopeOfHost: () => ({ id: "personal" }),
      },
      resolveTailnetRoute: () => ({}),
      stopAwsSftpTunnelForEndpoint: async () => {},
      ...extra,
    } as unknown as MainIpcContext,
    env.windows,
  );
  let n = 0;
  const job = (
    args: Partial<Args> & { hostId?: string },
    program = "claude",
    name = "run_command",
  ) =>
    ({
      ...backend.describe(args.hostId ?? "h"),
      hostId: args.hostId ?? "h",
      start: Date.now(),
      operationId: "op" + ++n,
      name,
      state: "queued",
      args: { hostId: "h", command: "id", ...args },
      controller: new AbortController(),
      caller: { program, account: "a", owner: "o", valid: () => true },
    }) as Job;
  return { backend, append, job };
}

function sftpBackend(options: {
  home?: string;
  job?: Record<string, unknown>;
  failure?: Record<string, unknown>;
  list?: () => Promise<unknown>;
  /** 붙은 연결의 종류. mosh·SSM 셸이면 SFTP 를 따로 연결한다. */
  transport?: string;
  connect?: "auto" | "manual";
}) {
  sftpConnect.mockReset().mockResolvedValue({ id: "endpoint", path: "/" });
  const env = environment({
    transport: options.transport ?? "warpgate",
    connect: options.connect,
  });
  const host = {
    kind: "warpgate-ssh",
    id: "w",
    label: "nas",
    warpgateSshHost: "nas",
    warpgateSshPort: 22,
    warpgateUsername: "me",
    warpgateTargetName: "nas",
  };
  const append = vi.fn();
  const core = Object.assign(env.core, {
    sftpHome: vi.fn(() => options.home),
    sftpList: vi.fn(
      options.list ??
        (async () => ({ path: options.home ?? "/", entries: [] })),
    ),
    startSftpTransfer: vi.fn(async () => ({ id: "transfer" })),
    readPrivateTransfer: vi.fn(() => ({
      id: "transfer",
      status: "failed",
      bytesCompleted: 0,
      bytesTotal: 0,
      // 실패한 작업에는 화면용 요약이 늘 있다 — 권한 문제면 번역 문구, 아니면 원문 그대로다(toTransferJobEvent).
      errorMessage:
        options.failure?.code === "permission_denied"
          ? "권한이 없습니다."
          : (options.failure?.message ?? options.job?.detailMessage),
      ...options.job,
    })),
    privateTransferFailure: vi.fn(() => options.failure),
    releasePrivateTransfer: vi.fn(),
    cancelSftpTransfer: vi.fn(),
  });
  const backend = new DesktopBackend(
    {
      coreManager: core,
      activityLogs: { append },
      settings: { get: () => ({ serverUrl: "local" }) },
      vaults: {
        getHost: () => host,
        listHosts: () => [host],
        scopeOfHost: () => ({ id: "personal" }),
      },
      stopAwsSftpTunnelForEndpoint: async () => {},
    } as unknown as MainIpcContext,
    env.windows,
  );
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "mcp-backend-"));
  journals.push(dir);
  const ops = new Operations(nodePath.join(dir, "journal"), backend);
  const caller = { program: "p", account: "a", owner: "o", valid: () => true };
  const call = (name: string, args: Partial<Args>) =>
    ops.call(caller, name, {
      hostId: "w",
      requestId: name + JSON.stringify(args),
      ...args,
    } as Args);
  return { call, core, append, dir, ops, caller, env, backend };
}

it.each([
  {
    name: "missing remote file",
    tool: "download_file",
    failure: {
      code: "not_found",
      operation: "source_stat",
      path: "/volume1/x.bin",
      message: "file does not exist",
    },
    expected: { reason: "not_found", source: "remote" },
  },
  {
    name: "read-only local folder",
    tool: "download_file",
    job: { errorMessage: "대상 폴더에 쓸 권한이 없습니다." },
    failure: {
      code: "permission_denied",
      operation: "target_create",
      message: "open /tmp/ro/.x.bin.dolgate-partial.1: permission denied",
    },
    expected: {
      reason: "permission_denied",
      source: "local",
      displayMessage: "대상 폴더에 쓸 권한이 없습니다.",
    },
  },
  {
    name: "remote folder without write permission",
    tool: "upload_file",
    failure: {
      code: "permission_denied",
      operation: "target_create",
      message: "permission denied",
    },
    expected: {
      reason: "permission_denied",
      source: "remote",
      displayMessage: "권한이 없습니다.",
    },
  },
  {
    name: "unreadable local source",
    tool: "upload_file",
    failure: {
      code: "permission_denied",
      operation: "source_open",
      message: "open /tmp/a: permission denied",
    },
    expected: {
      reason: "permission_denied",
      source: "local",
      displayMessage: "권한이 없습니다.",
    },
  },
  {
    name: "generic server failure",
    tool: "upload_file",
    failure: {
      code: "failure",
      operation: "target_write",
      message: 'sftp: "Failure" (SSH_FX_FAILURE)',
    },
    expected: { reason: "execution_failed", source: "remote" },
  },
  {
    name: "unclassified core error",
    tool: "download_file",
    failure: { code: "unknown", operation: "source_open", message: "boom" },
    expected: { reason: "execution_failed", source: "remote" },
  },
  {
    name: "hard link refused locally",
    tool: "download_file",
    failure: {
      code: "operation_unsupported",
      operation: "target_link",
      message: "link a b: operation not permitted",
    },
    expected: { reason: "unsupported", source: "local" },
  },
  {
    name: "old core without a code",
    tool: "download_file",
    job: { detailMessage: "open /srv/permission/x: no space left on device" },
    expected: { reason: "no_space" },
  },
  {
    name: "local folder in localPath is a file",
    tool: "download_file",
    failure: {
      code: "not_a_directory",
      operation: "target_stat",
      message: "stat /tmp/ro/x.bin: not a directory",
    },
    expected: { reason: "not_a_directory", source: "local" },
    step: "Dolgate computer",
  },
  {
    name: "localPath is a directory",
    tool: "upload_file",
    failure: {
      code: "is_a_directory",
      operation: "source_stat",
      message: "source is a directory; only regular files can be transferred",
    },
    expected: { reason: "is_a_directory", source: "local" },
    step: "Dolgate computer",
  },
  {
    name: "remote side stopped answering",
    tool: "upload_file",
    failure: {
      code: "timeout",
      operation: "target_write",
      message: "i/o timeout",
    },
    expected: { reason: "timeout", source: "connection" },
  },
  {
    name: "local network drive stopped answering",
    tool: "download_file",
    failure: {
      code: "timeout",
      operation: "target_write",
      message: "write: operation timed out",
    },
    expected: { reason: "timeout", source: "local" },
  },
])(
  "reports a definite transfer failure precisely ($name)",
  async ({ tool, job, failure, expected, step }) => {
    const { call, append } = sftpBackend({
      home: "/volume1/homes/me",
      job,
      failure,
    });
    const result = await call(tool, {
      remotePath: "/volume1/x.bin",
      localPath: "/tmp/ro/x.bin",
    });
    expect(result).toMatchObject({
      state: "failed",
      remotePath: "/volume1/x.bin",
      sftpHome: "/volume1/homes/me",
      direction: tool === "upload_file" ? "upload" : "download",
      ...expected,
    });
    expect(result.message).toBe(
      failure?.message ?? (job as { detailMessage: string }).detailMessage,
    );
    expect(result.nextStep).toEqual(expect.any(String));
    if (step) {
      expect(result.nextStep).toContain(step);
      expect(result.nextStep).not.toContain("list_files");
    }
    if (!("displayMessage" in expected))
      expect(result).not.toHaveProperty("displayMessage");
    if (!("source" in expected)) expect(result).not.toHaveProperty("source");
    // 활동 기록에는 로컬 경로와 오류 문장이 남지 않는다.
    const logged = JSON.stringify(append.mock.calls);
    expect(logged).not.toContain("/tmp/ro");
    expect(logged).not.toContain(String(failure?.message ?? "no space"));
  },
);

it("logs a job as one MCP line that it rewrites when the job ends, hiding secrets and leaving output out", () => {
  const upsertAppend = vi.fn();
  const { backend, job } = backendFor(environment(), [sshHost], {
    activityLogs: { append: vi.fn(), upsertAppend },
  });
  const j = job({ command: "mysql -p'hunter22' -e 'select 1'" });
  backend.record(j);
  const start = upsertAppend.mock.lastCall![0];
  expect(start).toMatchObject({
    id: "mcp-" + j.operationId,
    category: "mcp",
    kind: "mcp-operation",
    level: "info",
    metadata: {
      operationId: j.operationId,
      tool: "run_command",
      agent: "claude",
      host: j.stamp,
      hostId: "h",
      label: "nas",
      vaultId: "personal",
      status: "running",
      state: "queued",
      startedAt: j.start,
    },
  });
  expect(start.metadata.command).toContain("mysql");
  expect(JSON.stringify(start)).not.toContain("hunter22");

  j.state = "failed";
  j.reason = "nonzero_exit";
  j.end = j.start + 1500;
  j.result = { exitCode: 2, stdout: "private output", stderr: "private error" };
  backend.record(j);
  const end = upsertAppend.mock.lastCall![0];
  expect(end).toMatchObject({
    id: start.id,
    level: "warn",
    createdAt: start.createdAt,
    metadata: { status: "error", state: "failed", reason: "nonzero_exit", exitCode: 2, endedAt: j.end },
  });
  expect(JSON.stringify(end)).not.toContain("private");
});

it("reads back only well-formed MCP lines from the log", () => {
  const listOfKind = vi.fn(() => [
    { id: "a", kind: "mcp-operation", metadata: { operationId: "op", tool: "run_command", agent: "claude", label: "nas", state: "succeeded", status: "closed", startedAt: 1 } },
    { id: "b", kind: "mcp-operation", metadata: { operationId: "broken" } },
  ]);
  const { backend } = backendFor(environment(), [sshHost], {
    activityLogs: { append: vi.fn(), listOfKind },
  });
  expect(backend.pastOperations().map((entry) => entry.operationId)).toEqual(["op"]);
  expect(listOfKind).toHaveBeenCalledWith("mcp-operation", 1000);
});

it("does not claim to know whether a file exists when the link step lost the connection", async () => {
  const { call } = sftpBackend({
    home: "/home/me",
    failure: {
      code: "connection_lost",
      operation: "target_link",
      message: "connection lost",
    },
  });
  const result = await call("upload_file", {
    remotePath: "/home/me/a",
    localPath: "/tmp/a",
  });
  expect(result).toMatchObject({
    state: "unknown",
    reason: "connection_lost",
    source: "connection",
  });
  expect(result.nextStep).toContain("may or may not exist");
  const dropped = await sftpBackend({
    failure: {
      code: "connection_lost",
      operation: "target_write",
      message: "connection lost",
    },
  }).call("upload_file", { remotePath: "/home/me/a", localPath: "/tmp/a" });
  expect(dropped).toMatchObject({
    state: "failed",
    reason: "connection_lost",
    source: "connection",
  });
});

it("omits sftpHome when the server did not resolve it", async () => {
  const { call } = sftpBackend({ home: undefined });
  const listing = await call("list_files", {});
  expect(listing).toMatchObject({ state: "succeeded", currentPath: "/" });
  expect(listing).not.toHaveProperty("sftpHome");
  const resolved = await sftpBackend({ home: "/" }).call("list_files", {});
  expect(resolved).toMatchObject({ sftpHome: "/", currentPath: "/" });
});

it("classifies list failures from the core code and explains where to look", async () => {
  const { call } = sftpBackend({
    home: "/home/me",
    list: async () => {
      throw withCoreErrorCodes(new Error("file does not exist"), {
        errorCode: "not_found",
      });
    },
  });
  const result = await call("list_files", { remotePath: "/home/me/timeout" });
  expect(result).toMatchObject({
    state: "failed",
    reason: "not_found",
    source: "remote",
    message: "file does not exist",
    remotePath: "/home/me/timeout",
    sftpHome: "/home/me",
  });
  expect(result.nextStep).toContain("list_files without remotePath");
  const file = await sftpBackend({
    home: "/home/me",
    list: async () => {
      throw withCoreErrorCodes(new Error("not a directory"), {
        errorCode: "not_a_directory",
      });
    },
  }).call("list_files", { remotePath: "/home/me/a.txt" });
  expect(file).toMatchObject({ reason: "not_a_directory" });
  expect(file.nextStep).toContain("parent directory");
  // 코드와 문구가 다르면 코드를 믿는다. OpenSSH 는 파일을 목록으로 열면 NO_SUCH_FILE("file does not exist")을
  // 보내지만 코어가 다시 보고 not_a_directory 를 준다 — 문구를 따르면 "홈부터 다시 찾아라" 가 나간다.
  const disagreeing = await sftpBackend({
    home: "/home/me",
    list: async () => {
      throw withCoreErrorCodes(new Error("file does not exist"), {
        errorCode: "not_a_directory",
      });
    },
  }).call("list_files", { remotePath: "/home/me/a.txt" });
  expect(disagreeing).toMatchObject({
    reason: "not_a_directory",
    source: "remote",
    message: "file does not exist",
  });
  expect(disagreeing.nextStep).toContain("parent directory");
});

it.each(["connection_lost", "timeout"])(
  "reports a listing that lost its connection as a connection problem (%s)",
  async (errorCode) => {
    const result = await sftpBackend({
      home: "/home/me",
      list: async () => {
        throw withCoreErrorCodes(new Error("sftp: connection lost"), {
          errorCode,
        });
      },
    }).call("list_files", { remotePath: "/home/me/docs" });
    expect(result).toMatchObject({
      state: "failed",
      reason: errorCode,
      source: "connection",
      message: "sftp: connection lost",
    });
    expect(result.nextStep).not.toContain("transfer");
    expect(result.nextStep).toContain("if you passed one");
  },
);

it.each([
  {
    error: new Error(
      "sftp client creation failed: ssh: subsystem request failed",
    ),
    reason: "unsupported",
    step: "SFTP subsystem",
  },
  {
    error: new Error(
      "ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password]",
    ),
    reason: "execution_failed",
    step: "authentication",
  },
  {
    error: withCoreErrorCodes(new Error("dial tcp 10.0.0.1:22: i/o timeout"), {
      failure: "timeout",
    }),
    reason: "timeout",
    step: "reachable",
  },
  {
    // 코어가 준 네트워크 원인을 믿는다 — 문구에 시간 초과라는 말이 없어도.
    error: withCoreErrorCodes(new Error("dial failed"), { failure: "timeout" }),
    reason: "timeout",
    step: "reachable",
  },
  {
    error: withCoreErrorCodes(new Error("ssh: handshake failed: EOF"), {
      failure: "reset",
    }),
    reason: "connection_lost",
    step: "connecting",
  },
])(
  "carries the connection error for SFTP ($reason)",
  async ({ error, reason, step }) => {
    const { call, core } = sftpBackend({});
    core.sftpAttach.mockRejectedValueOnce(error);
    const result = await call("download_file", {
      remotePath: "/a",
      localPath: "/tmp/a",
    });
    expect(result).toMatchObject({
      state: "failed",
      reason,
      source: "connection",
      message: error.message,
      remotePath: "/a",
    });
    expect(result).not.toHaveProperty("sftpHome");
    expect(result.nextStep).toContain(step);
  },
);

it("keeps the raw AWS cause and its localized text apart", async () => {
  // SSM 셸 연결은 그 위에 SFTP 를 열 수 없어 따로 연결한다 — 그 실패의 AWS 진단을 그대로 싣는다.
  const { call } = sftpBackend({ transport: "aws-ssm" });
  sftpConnect.mockRejectedValueOnce(
    Object.assign(new Error("[SFTP 세션] ssh: subsystem request failed"), {
      awsSftpDiagnostic: {
        reasonCode: "sftp-subsystem-failed",
        message: "ssh: subsystem request failed",
      },
    }),
  );
  const result = await call("list_files", {});
  expect(result).toMatchObject({
    state: "failed",
    reason: "unsupported",
    source: "connection",
    message: "ssh: subsystem request failed",
    displayMessage: expect.any(String),
  });
});

it("carries the cause when a jump host rejects the saved credentials", async () => {
  // 따로 연 SFTP(mosh 연결)가 저장된 자격 증명으로 붙지 못했다 — 원문·연결 출처와 함께 알린다.
  const { call, core } = sftpBackend({ transport: "mosh" });
  sftpConnect.mockResolvedValueOnce({
    credentialsNeeded: {
      hostId: "bastion",
      reason: "rejected",
      message:
        "ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password]",
    },
  });
  const result = await call("upload_file", {
    remotePath: "/srv/a",
    localPath: "/tmp/a",
  });
  expect(result).toMatchObject({
    state: "failed",
    reason: "credentials_required",
    source: "connection",
    message: expect.stringContaining("unable to authenticate"),
    remotePath: "/srv/a",
  });
  expect(result.nextStep).toContain("saved credentials");
  // 실패한 SFTP 는 버리고 다음에 다시 연결한다.
  expect(core.sftpAttach).not.toHaveBeenCalled();
  sftpConnect.mockResolvedValueOnce({
    credentialsNeeded: { hostId: "w", reason: "missing" },
  });
  const missing = await call("list_files", {});
  expect(missing).toMatchObject({
    state: "failed",
    reason: "credentials_required",
    source: "connection",
  });
  expect(missing).not.toHaveProperty("message");
});

it("reports an unanswered authentication prompt as a failure, not a cancellation", async () => {
  vi.useFakeTimers();
  try {
    // 메인 창의 연결이 사람의 입력을 기다린 채 5분이 지난다.
    const { ops, caller, env, backend } = sftpBackend({ connect: "manual" });
    const args = {
      hostId: "w",
      requestId: "otp",
      remotePath: "/srv/a",
      localPath: "/tmp/a",
    } as Args;
    const pending = ops.call(caller, "download_file", args);
    await vi.advanceTimersByTimeAsync(10);
    const [request] = env.requests;
    backend.noteConnectionState(request.requestId, "keyboard_interactive");
    await vi.advanceTimersByTimeAsync(9100);
    const waiting = await pending;
    expect(waiting).toMatchObject({
      state: "waiting_auth",
      reason: "keyboard_interactive",
    });
    expect(String(waiting.nextStep)).toContain("Dolgate window");
    await vi.advanceTimersByTimeAsync(300000);
    const result = await ops.call(caller, "get_operation", {
      requestId: "otp",
    } as Args);
    expect(result).toMatchObject({
      state: "failed",
      reason: "authentication_timeout",
      source: "connection",
    });
    expect(result.nextStep).toContain("5 minutes");
    // 기다리던 연결 탭은 거둔다(작업은 취소된 것이 아니다).
    expect(env.windows.cancelConnection).toHaveBeenCalledWith(
      request.requestId,
    );
  } finally {
    vi.useRealTimers();
  }
});

it("still reports a real cancellation while connecting as cancelled", async () => {
  const { ops, caller, env } = sftpBackend({ connect: "manual" });
  const args = {
    hostId: "w",
    requestId: "stop",
    remotePath: "/srv/a",
    localPath: "/tmp/a",
  } as Args;
  const pending = ops.call(caller, "download_file", args);
  await vi.waitFor(() => expect(env.requests).toHaveLength(1));
  const [job] = ops.jobs.values();
  ops.cancel(job);
  await pending;
  expect(env.windows.cancelConnection).toHaveBeenCalledWith(
    env.requests[0].requestId,
  );
  expect(
    await ops.call(caller, "get_operation", { requestId: "stop" } as Args),
  ).toMatchObject({ state: "cancelled", reason: "cancelled" });
});

it("hides secrets in failure messages and clips them to 512 characters", async () => {
  const secret = "password=hunter2 " + "x".repeat(800);
  const transfer = await sftpBackend({
    failure: { code: "failure", operation: "target_write", message: secret },
  }).call("upload_file", { remotePath: "/srv/a", localPath: "/tmp/a" });
  const connect = sftpBackend({});
  connect.core.sftpAttach.mockRejectedValueOnce(
    new Error("ssh: handshake failed token=hunter2 " + "y".repeat(800)),
  );
  const connection = await connect.call("download_file", {
    remotePath: "/srv/a",
    localPath: "/tmp/a",
  });
  for (const result of [transfer, connection]) {
    expect(result.state).toBe("failed");
    expect(String(result.message)).not.toContain("hunter2");
    expect(String(result.message)).toContain("***");
    expect(String(result.message).length).toBe(512);
  }
});

it("rejects relative remote paths with a reason the agent can act on", async () => {
  const { call } = sftpBackend({});
  const result = await call("list_files", { remotePath: "volume1/docs" });
  expect(result).toMatchObject({
    reason: "invalid_arguments",
    field: "remotePath",
    message: expect.stringContaining("absolute SFTP path"),
  });
  expect(() =>
    validate("download_file", {
      hostId: "w",
      requestId: "r",
      remotePath: "docs/a",
      localPath: "/tmp/a",
    } as Args),
  ).toThrow("invalid_arguments");
});

it("caps each output stream for MCP and reports connection failures of commands", async () => {
  const env = environment();
  env.core.runCommand.mockResolvedValue({
    exitCode: 0,
    stdout: "o".repeat(200 * 1024),
    stderr: "short",
    truncated: false,
  });
  const { backend, job } = backendFor(env);
  const result = await backend.run(job({ command: "cat big" }));
  expect(result.truncated).toBe(true);
  expect(Buffer.byteLength(String(result.stdout))).toBeLessThan(64 * 1024 + 64);
  expect(result.stderr).toBe("short");
  backend.close(backend.describe("h").stamp);
  // 메인 창의 연결이 실패했다(실패 화면은 그 탭에 남는다) — 원문을 연결 출처로 싣는다.
  env.windows.openConnection.mockImplementationOnce((request) =>
    queueMicrotask(() =>
      backend.connectionEnded(
        request.requestId,
        "failed",
        "ssh: handshake failed: ssh: unable to authenticate",
      ),
    ),
  );
  const failure = await backend
    .run(job({ command: "cat big" }))
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Fault);
  expect(failure).toMatchObject({
    message: "execution_failed",
    detail: {
      source: "connection",
      message: "ssh: handshake failed: ssh: unable to authenticate",
    },
  });
});

function commandBackend(result: () => Omit<CoreRunCommandResult, "exitCode">) {
  const env = environment();
  env.core.runCommand.mockImplementation(async () => ({
    exitCode: 0,
    ...result(),
  }));
  const { backend, job } = backendFor(env);
  return backend.run(job({ command: "cat log" }));
}

it("does not pass the middle of a core-cut stream off as its end", async () => {
  // 옛 코어는 스트림마다 앞 256KiB 만 남기고 truncated 만 켠다(스트림별 표시·끝부분이 없다). 그 조각의 뒤쪽은
  // 실제 끝이 아니다.
  const result = await commandBackend(() => ({
    stdout: "a".repeat(256 * 1024),
    stderr: "b".repeat(100 * 1024),
    truncated: true,
  }));
  expect(result.truncated).toBe(true);
  const stdout = String(result.stdout);
  expect(stdout.startsWith("a".repeat(64 * 1024) + "\n... [")).toBe(true);
  expect(stdout).toContain("end of the output is missing");
  expect(stdout).not.toMatch(/bytes omitted/);
  expect(Buffer.byteLength(stdout)).toBeLessThan(64 * 1024 + 512);
  // 다른 스트림은 다 받았다 — 앞과 끝을 남기고 뺀 양을 정확히 적는다.
  const stderr = String(result.stderr);
  expect(stderr).toContain(`[${100 * 1024 - 64 * 1024} bytes omitted]`);
  expect(stderr.endsWith("b".repeat(48 * 1024))).toBe(true);
});

it("hides secrets before cutting output so no fragment survives at a cut", async () => {
  // 앞부분을 자르는 자리(16KiB)와 끝부분이 시작하는 자리(전체 - 48KiB)에 비밀값이 걸친다. 자른 뒤에 가리면
  // "password=hu" 의 "hu" 나 끝쪽 "er2hunter2" 처럼 키 없는 조각이 남는다.
  const secret = " password=hunter2hunter2 ";
  const stdout =
    "o".repeat(16 * 1024 - 12) +
    secret +
    "o".repeat(34437) +
    secret +
    "o".repeat(49141);
  expect(stdout.length).toBe(100000);
  const result = await commandBackend(() => ({
    stdout,
    stderr: "token=hunter2",
    truncated: false,
  }));
  expect(result.truncated).toBe(true);
  expect(String(result.stdout)).toMatch(/bytes omitted/);
  expect(String(result.stdout)).not.toMatch(/hu|nt|er2/);
  expect(result.stderr).toBe("token=***");
});

it("shows the real end of a stream the core cut, with the exact omitted count", async () => {
  // 새 코어는 잘린 스트림의 앞 256KiB 와 함께 끝 64KiB 와 실제 전체 길이를 준다.
  const total = 16 * 1024 * 1024;
  const tail = "t".repeat(64 * 1024 - 14) + "the last line\n";
  const result = await commandBackend(() => ({
    stdout: "h".repeat(256 * 1024),
    stderr: "short",
    truncated: true,
    stdoutTruncated: true,
    stdoutTail: tail,
    stdoutBytes: total,
  }));
  // 코어의 끝부분·길이 필드는 결과에 그대로 싣지 않는다(가리기 전 원문이다).
  expect(result).toStrictEqual({
    stdout:
      "h".repeat(16 * 1024) +
      `\n... [${total - 16 * 1024 - 48 * 1024} bytes omitted] ...\n` +
      tail.slice(-48 * 1024),
    stderr: "short",
    exitCode: 0,
    truncated: true,
  });
  expect(String(result.stdout).endsWith("the last line\n")).toBe(true);
  expect(String(result.stdout)).not.toContain("missing");
});

it("trusts the per-stream flags instead of guessing from the head length", async () => {
  // stdout 은 상한에 딱 맞게 다 받았고 stderr 만 잘렸다. 길이로 짐작하면 stdout 도 잘린 것으로 보고 끝이 없다고
  // 적는다(truncated 는 어느 쪽이든 켜지므로).
  const stdout = "o".repeat(256 * 1024 - 10) + "stdout end";
  const stderrTail = "e".repeat(64 * 1024 - 11) + "stderr end\n";
  const result = await commandBackend(() => ({
    stdout,
    stderr: "e".repeat(256 * 1024),
    truncated: true,
    stderrTruncated: true,
    stderrTail,
    stderrBytes: 300000,
  }));
  expect(result.truncated).toBe(true);
  expect(result.stdout).toBe(
    "o".repeat(16 * 1024) +
      `\n... [${256 * 1024 - 64 * 1024} bytes omitted] ...\n` +
      stdout.slice(-48 * 1024),
  );
  expect(result.stderr).toBe(
    "e".repeat(16 * 1024) +
      `\n... [${300000 - 64 * 1024} bytes omitted] ...\n` +
      stderrTail.slice(-48 * 1024),
  );
  // 잘렸다고 표시됐는데 끝부분이 없으면 끝이 없다고 적는다.
  const headOnly = await commandBackend(() => ({
    stdout: "a".repeat(256 * 1024),
    stderr: "",
    truncated: true,
    stdoutTruncated: true,
  }));
  expect(String(headOnly.stdout)).toContain("end of the output is missing");
  expect(headOnly.stderr).toBe("");
});

it("hides secrets in the core's head and tail before cutting either", async () => {
  // 앞부분(256KiB)에는 16KiB 자리와 끝(256KiB 자리)에, 끝부분(64KiB)에는 시작 자리와 끝 48KiB 가 시작하는 자리에
  // 비밀값이 걸친다. 앞부분 끝의 "password=hu" 와 끝부분 첫머리의 "nter2hunter2" 는 키나 값이 잘려 가려지지
  // 않는다 — 보여 주지 않는 여유(앞 240KiB, 끝 16KiB) 안에 있어야 한다.
  const kib = 1024;
  const secret = " password=hunter2hunter2 ";
  const head =
    "o".repeat(16 * kib - 12) +
    secret +
    "o".repeat(256 * kib - (16 * kib - 12) - secret.length - 12) +
    " password=hu";
  const tail =
    "nter2hunter2 " +
    "o".repeat(16 * kib - 12 - 13) +
    secret +
    "o".repeat(48 * kib - 25 + 12 - 14) +
    "the last line\n";
  expect([head.length, tail.length]).toEqual([256 * kib, 64 * kib]);
  const result = await commandBackend(() => ({
    stdout: head,
    stderr: "",
    truncated: true,
    stdoutTruncated: true,
    stdoutTail: tail,
    stdoutBytes: 16 * kib * kib,
  }));
  const stdout = String(result.stdout);
  expect(stdout).toMatch(/bytes omitted/);
  expect(stdout.endsWith("the last line\n")).toBe(true);
  expect(stdout).not.toMatch(/hu|nt|er2/);
});

/** 줄을 이어 size 바이트(ASCII)를 딱 채운다. 마지막 줄은 점으로 채워 줄 경계에서 끝난다. */
function fill(line: (n: number) => string, size: number) {
  let text = "";
  for (let n = 0; text.length + line(n).length <= size; n++) text += line(n);
  return size > text.length
    ? text + ".".repeat(size - text.length - 1) + "\n"
    : text;
}
const bearer = (n: number) =>
  `GET /api/${n} Authorization: Bearer eyJ${"x".repeat(1000)}\n`;

it("never shows the start of the core's tail even when hiding secrets shrinks it", async () => {
  // 끝부분의 첫머리는 코어가 자른 자리라 키가 잘린 비밀값("ssword=값", BEGIN 줄 없는 개인키 본문)이 가려지지 않은
  // 채 남는다. 그 뒤가 가리기로 크게 줄어드는 줄(긴 토큰, 개인키)이면 가린 끝부분이 48KiB 보다 짧아진다 — 여유를
  // 가린 뒤 길이로 재면 그 조각까지 보인다. 원문 기준 앞 16KiB 는 줄어든 정도와 상관없이 보여 주지 않는다.
  const kib = 1024;
  const last = "the real last line\n";
  const key = (n: number) =>
    `-----BEGIN PRIVATE KEY-----\n${String(n).padStart(4, "0")}${"MIIE".repeat(400)}\n-----END PRIVATE KEY-----\n`;
  const tails = {
    bearer:
      "ssword=S3cr3tValue1234\n" +
      fill(bearer, 64 * kib - 23 - last.length) +
      last,
    key:
      "SECRETBODYLINE\n-----END PRIVATE KEY-----\n" +
      fill(key, 64 * kib - 41 - last.length) +
      last,
  };
  for (const [name, tail] of Object.entries(tails)) {
    expect([name, tail.length]).toEqual([name, 64 * kib]);
    const result = await commandBackend(() => ({
      stdout: "h".repeat(256 * kib),
      stderr: "",
      truncated: true,
      stdoutTruncated: true,
      stdoutTail: tail,
      stdoutBytes: 300 * kib + 2 + 64 * kib,
    }));
    const stdout = String(result.stdout);
    expect([name, stdout]).not.toEqual([
      name,
      expect.stringContaining("S3cr3tValue1234"),
    ]);
    expect([name, stdout]).not.toEqual([
      name,
      expect.stringContaining("SECRETBODYLINE"),
    ]);
    expect([name, stdout.endsWith(last)]).toEqual([name, true]);
    expect(stdout).toMatch(/Bearer \*\*\*|\[REDACTED PRIVATE KEY\]/);
  }
});

it("never shows the end of the core's head even when hiding secrets shrinks it", async () => {
  // 앞부분의 끝도 코어가 자른 자리다(END 없이 잘린 개인키). 앞부분이 개인키 블록으로 차 있으면 가린 앞부분이
  // 16KiB(옛 코어는 64KiB) 보다 짧아진다 — 그래도 원문 기준 끝 16KiB 는 보여 주지 않는다. 큰 키(RSA 4096 크기)에서는
  // 우리가 자르는 자리(원문 16KiB)가 블록 깊숙이 떨어진다: 그 앞만 따로 가리면 그 블록은 END 가 없어 가려지지 않아
  // 길다 — 그 길이만큼 통째로 가린 글을 보여 주면 블록 몇십 개를 지나 끝의 조각까지 닿는다.
  const kib = 1024;
  const heads = Object.entries({
    small: ["", 400],
    large: ["#".repeat(363) + "\n", 800],
  } as const).map(([name, [prefix, size]]) => {
    const key = `-----BEGIN PRIVATE KEY-----\n${"MIIE".repeat(size)}\n-----END PRIVATE KEY-----\n`;
    let head: string = prefix;
    while (head.length + key.length < 256 * kib - 200) head += key;
    head += "-----BEGIN PRIVATE KEY-----\nPARTIALKEYMATERIAL";
    return [name, head + "Q".repeat(256 * kib - head.length)] as const;
  });
  const cores = {
    tail: {
      stdoutTruncated: true,
      stdoutTail: "t".repeat(64 * kib),
      stdoutBytes: 1 << 20,
    },
    old: {},
  };
  for (const [shape, head] of heads)
    for (const [core, fields] of Object.entries(cores)) {
      const name = shape + "/" + core;
      const result = await commandBackend(() => ({
        stdout: head,
        stderr: "",
        truncated: true,
        ...fields,
      }));
      const stdout = String(result.stdout);
      expect([name, stdout]).not.toEqual([
        name,
        expect.stringContaining("PARTIALKEYMATERIAL"),
      ]);
      expect([name, stdout]).not.toEqual([
        name,
        expect.stringContaining("QQQQ"),
      ]);
      expect([name, stdout]).toEqual([
        name,
        expect.stringContaining("[REDACTED PRIVATE KEY]"),
      ]);
    }
});

it("counts the omitted raw bytes exactly when the cuts fall between secrets", async () => {
  // 보여 준 끝부분 안의 토큰이 가려져 짧아져도, 자른 자리(원문 16KiB)가 비밀값에 걸치지 않으면 보여 준 것은 정확히
  // 원문 끝 48KiB 를 가린 것이다 — 뺀 양은 원문 바이트로 정확하다. 가린 글의 길이로 세면 수십 KiB 어긋난다.
  const kib = 1024;
  const total = 300 * kib + 2 + 64 * kib;
  const last = "the real last line\n";
  const tail =
    fill(bearer, 16 * kib) + fill(bearer, 48 * kib - last.length) + last;
  expect(tail.length).toBe(64 * kib);
  const head =
    "x".repeat(4 * kib) + "password=hunter2\n" + "x".repeat(252 * kib - 17);
  const result = await commandBackend(() => ({
    stdout: head,
    stderr: "",
    truncated: true,
    stdoutTruncated: true,
    stdoutTail: tail,
    stdoutBytes: total,
  }));
  expect(result.stdout).toBe(
    "x".repeat(4 * kib) +
      "password=***\n" +
      "x".repeat(12 * kib - 17) +
      `\n... [${total - 64 * kib} bytes omitted] ...\n` +
      redactSecrets(tail.slice(16 * kib)),
  );
  expect(String(result.stdout)).not.toContain("hunter2");
});

// 호스트마다 연결은 하나이고 메인 창에 한 번만 부탁한다. 여러 에이전트가 그 연결을 같이 쓰고, 연결 시도 기록은
// 에이전트마다 한 줄만 남는다.
it("opens the host through the main window once and lets every agent share it", async () => {
  const env = environment();
  const { backend, append, job } = backendFor(env);
  await backend.run(job({ command: "uptime" }, "claude"));
  await backend.run(job({ command: "df -h" }, "codex"));
  await backend.run(job({ command: "whoami" }, "claude"));
  expect(env.windows.openConnection).toHaveBeenCalledOnce();
  expect(env.windows.openConnection).toHaveBeenCalledWith({
    requestId: env.requests[0].requestId,
    hostId: "h",
  });
  expect(env.core.runCommand.mock.calls.map((call) => call[0])).toEqual([
    "session-1",
    "session-1",
    "session-1",
  ]);
  expect(append).toHaveBeenCalledTimes(2);
  expect(append.mock.calls.map((call) => call[3])).toEqual([
    { hostId: "h", actor: "claude" },
    { hostId: "h", actor: "codex" },
  ]);
  expect(append.mock.calls[0][2]).toMatchObject({
    messageKey: "mcp.log.connectAttempt",
  });
  // 쓰지 않는다고 닫지 않는다 — 사람이 연 터미널처럼 둔다.
  backend.sweep();
  expect(env.core.disconnect).not.toHaveBeenCalled();
});

// 세션이 끊기면 그 연결은 버리고, 다음 요청이 새로 연결한다(연결 시도 기록도 다시 남는다).
it("drops a closed connection and opens a new one for the next request", async () => {
  const env = environment();
  const { backend, append, job } = backendFor(env);
  await backend.run(job({}));
  env.emit({ type: "closed", requestId: "", sessionId: "session-1" });
  expect(backend.links.size).toBe(0);
  await backend.run(job({}));
  expect(env.windows.openConnection).toHaveBeenCalledTimes(2);
  expect(env.core.runCommand.mock.lastCall?.[0]).toBe("session-2");
  expect(append).toHaveBeenCalledTimes(2);
});

// 연결이 사람을 기다리면 그 이유를 에이전트에게 알리고, 에이전트가 그만두면 그 연결 탭도 거둔다.
it("reports what the connection waits for and withdraws the tab when the request gives up", async () => {
  const env = environment({ connect: "manual" });
  const { backend, job } = backendFor(env);
  const waiting = job({});
  const result = backend.run(waiting).catch((error: unknown) => error);
  await vi.waitFor(() => expect(env.requests).toHaveLength(1));
  const { requestId } = env.requests[0];
  expect(backend.waiting(waiting)).toBeUndefined();
  backend.noteConnectionState(requestId, "credentials_required");
  expect(backend.waiting(waiting)).toBe("credentials_required");
  expect(backend.waitingStep("credentials_required")).toContain("password");
  backend.noteConnectionState(requestId, null);
  expect(backend.waiting(waiting)).toBeUndefined();
  waiting.controller.abort();
  expect(await result).toMatchObject({ message: "cancelled" });
  expect(env.windows.cancelConnection).toHaveBeenCalledWith(requestId);
  expect(backend.links.size).toBe(0);
  // 그 뒤에 붙어도 가져가지 않는다 — 코어가 가리지 않고 보통 탭처럼 닫는다.
  expect(
    env.offer({ type: "connected", requestId, sessionId: "late" }),
  ).toBe(false);
});

// 사용자가 연결 탭을 닫으면 그만둔 것이다 — 연결 실패와 구분한다.
it("ends the request when the user closes the connection tab", async () => {
  const env = environment({ connect: "manual" });
  const { backend, job } = backendFor(env);
  const result = backend.run(job({})).catch((error: unknown) => error);
  await vi.waitFor(() => expect(env.requests).toHaveLength(1));
  backend.connectionEnded(env.requests[0].requestId, "cancelled");
  const failure = (await result) as Fault;
  expect(failure.message).toBe("connection_cancelled");
  expect(failure.detail?.nextStep).toContain("closed the connection tab");
  expect(env.core.runCommand).not.toHaveBeenCalled();
});

// sudo 가 비밀번호를 원하는데 Dolgate 가 넣을 것이 없으면 작은 창으로 사람에게 묻고, 받은 값으로 다시 한다. 틀리면
// sudo 처럼 몇 번 다시 묻고, 닫으면 명령을 돌리지 않고 끝낸다.
it("asks the user for the sudo password in the request window only when sudo needs one", async () => {
  const env = environment();
  const { backend, job } = backendFor(env);
  const ok = { exitCode: 0, stdout: "uid=0\n", stderr: "", truncated: false };
  const sudoError = (message: string, stderr: string) =>
    Object.assign(new Error(message), { stderr });
  env.core.runCommand.mockResolvedValue(ok);

  // 비밀번호 없이(또는 접속 비밀번호로) 되면 묻지 않는다.
  await expect(
    backend.run(job({ command: "id -u", sudo: true })),
  ).resolves.toMatchObject({
    stdout: "uid=0\n",
  });
  expect(env.core.runCommand.mock.lastCall?.[2]).toMatchObject({ sudo: true });
  expect(env.core.runCommand.mock.lastCall?.[2]?.sudoPassword).toBeUndefined();
  expect(env.windows.askSudo).not.toHaveBeenCalled();

  // 넣을 비밀번호가 없다 → 묻고, 받은 값으로 다시 돌린다. 묻는 동안은 sudo 비밀번호를 기다린다.
  env.core.runCommand.mockRejectedValueOnce(
    sudoError("sudo password unavailable", "sudo: a password is required\n"),
  );
  const asking = job({ command: "id -u", sudo: true });
  env.windows.askSudo.mockImplementationOnce(async () => {
    expect(backend.waiting(asking)).toBe("sudo_password");
    expect(backend.waitingStep("sudo_password")).toContain("small window");
    return "typed-pw";
  });
  await expect(backend.run(asking)).resolves.toMatchObject({
    stdout: "uid=0\n",
  });
  expect(env.windows.askSudo).toHaveBeenLastCalledWith(
    {
      host: "nas",
      program: "claude",
      command: "id -u",
      message: "sudo: a password is required",
      retry: false,
    },
    expect.any(AbortSignal),
  );
  expect(env.core.runCommand.mock.lastCall?.[2]).toMatchObject({
    sudo: true,
    sudoPassword: "typed-pw",
  });
  expect(backend.waiting(asking)).toBeUndefined();

  // 틀리면 다시 묻고(틀렸다고 알린다), 세 번 틀리면 sudo 가 남긴 말과 함께 끝난다.
  env.windows.askSudo.mockReset().mockResolvedValue("typo");
  env.core.runCommand.mockRejectedValue(
    sudoError(
      "sudo refused the replayed password",
      "Sorry, try again.\nAPI_TOKEN=abc123\n",
    ),
  );
  const refused = (await backend
    .run(job({ command: "id -u", sudo: true }))
    .catch((error: unknown) => error)) as Fault;
  expect(refused.message).toBe("sudo_refused");
  expect(env.windows.askSudo).toHaveBeenCalledTimes(3);
  expect(env.windows.askSudo.mock.calls.map((call) => call[0].retry)).toEqual([
    false,
    true,
    true,
  ]);
  expect(String(refused.detail?.message)).toContain("Sorry, try again.");
  expect(String(refused.detail?.message)).not.toContain("abc123");

  // 창을 닫으면 명령을 돌리지 않고 끝낸다.
  env.windows.askSudo.mockReset().mockResolvedValue(null);
  env.core.runCommand
    .mockReset()
    .mockRejectedValueOnce(
      sudoError("sudo password unavailable", "sudo: a password is required\n"),
    );
  await expect(
    backend.run(job({ command: "id -u", sudo: true })),
  ).rejects.toMatchObject({ message: "sudo_cancelled" });
  expect(env.core.runCommand).toHaveBeenCalledOnce();

  // 이 계정에 sudo 를 허락하지 않았다 — 비밀번호를 물어도 소용없으니 묻지 않고 sudo 가 남긴 말과 함께 끝난다.
  env.windows.askSudo.mockReset();
  for (const said of [
    "nosudo is not in the sudoers file.\n",
    "Sorry, user app may not run sudo on web1.\n",
    "Sorry, user app is not allowed to execute '/bin/sh -c id' as root on web1.\n",
    "sudo: sorry, you must have a tty to run sudo\n",
  ]) {
    env.core.runCommand
      .mockReset()
      .mockRejectedValueOnce(
        sudoError("sudo refused the replayed password", said),
      );
    const denied = (await backend
      .run(job({ command: "id -u", sudo: true }))
      .catch((error: unknown) => error)) as Fault;
    expect(denied.message).toBe("sudo_refused");
    expect(String(denied.detail?.message)).toBe(said);
  }
  expect(env.windows.askSudo).not.toHaveBeenCalled();
});

it("gives up on the sudo password after five minutes without running the command", async () => {
  vi.useFakeTimers();
  try {
    const env = environment();
    const { backend, job } = backendFor(env);
    env.core.runCommand.mockRejectedValueOnce(
      Object.assign(new Error("sudo password unavailable"), { stderr: "" }),
    );
    env.windows.askSudo.mockImplementationOnce(
      (_request, signal) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve(null), { once: true }),
        ),
    );
    const result = backend
      .run(job({ command: "id -u", sudo: true }))
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(300000);
    expect(await result).toMatchObject({ message: "sudo_timeout" });
    expect(env.core.runCommand).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

const OSC = (body: string) => "\u001b]133;" + body + "\u0007";
// mosh·SSM 셸에는 명령 채널이 없다 — 사람처럼 터미널에 치고, 셸 통합 표시로 끝과 종료 코드를 안다.
it("types commands into the terminal of a mosh or SSM shell connection", async () => {
  const env = environment({ transport: "mosh" });
  const { backend, job } = backendFor(env);
  const typed: string[] = [];
  env.core.writeBinary.mockImplementation((_id, data) => {
    const text = new TextDecoder().decode(data);
    typed.push(text);
    if (text === "uname -a\r")
      queueMicrotask(() =>
        env.output(
          "session-1",
          "uname -a\r\n" +
            OSC("C") +
            "Linux nas 6.1\r\n" +
            OSC("D;0") +
            OSC("A") +
            "$ ",
        ),
      );
    if (text.startsWith("sudo -n -- sh -c"))
      queueMicrotask(() =>
        env.output(
          "session-1",
          OSC("C") + "sudo: a password is required\r\n" + OSC("D;1") + OSC("A"),
        ),
      );
  });
  // 셸 통합이 들어오면 프롬프트 표시가 나온다.
  env.core.installShellIntegration.mockImplementation(async () => {
    queueMicrotask(() => env.output("session-1", OSC("D;0") + OSC("A") + "$ "));
  });
  const result = await backend.run(job({ command: "uname -a" }));
  expect(env.core.installShellIntegration).toHaveBeenCalledWith("session-1");
  expect(env.core.runCommand).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    stdout: "Linux nas 6.1\n",
    stderr: "",
    exitCode: 0,
  });
  // sudo 는 비밀번호 없이(sudo -n) 해 보고, 안 되면 sudo 가 남긴 말을 그대로 돌려준다.
  const sudo = await backend.run(
    job({ command: "systemctl restart x", sudo: true }),
  );
  expect(typed.at(-1)).toBe("sudo -n -- sh -c 'systemctl restart x'\r");
  expect(sudo).toMatchObject({
    stdout: "sudo: a password is required\n",
    exitCode: 1,
  });
  expect(env.windows.askSudo).not.toHaveBeenCalled();
});

it("returns the terminal output with an unknown exit code when the shell has no markers", async () => {
  vi.useFakeTimers();
  try {
    const env = environment({ transport: "aws-ssm" });
    const { backend, job } = backendFor(env);
    const typed: string[] = [];
    env.core.writeBinary.mockImplementation((_id, data) => {
      const text = new TextDecoder().decode(data);
      typed.push(text);
      if (text === "{ ls\r} </dev/null 2>&1 | cat\r")
        queueMicrotask(() => env.output("session-1", "a b\r\n$ "));
    });
    const result = backend.run(job({ command: "ls", timeout: 2 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({
      stdout: "a b\n$ ",
      exitCodeUnknown: true,
      nextStep: expect.stringContaining("exit code is unknown"),
    });
    // 화면 프로그램이 터미널을 붙잡지 못하게 쳤고, 시간이 다 되면 Ctrl+C 를 보낸다.
    expect(typed).toContain("{ ls\r} </dev/null 2>&1 | cat\r");
    expect(typed).toContain("\u0003");

    // 표시가 없는 터미널은 긴 줄을 잘라 돌린다 — 치지 않고 알린다.
    typed.length = 0;
    const running = backend
      .run(job({ command: "echo " + "x".repeat(2000), timeout: 2 }))
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5000);
    const long = await running;
    expect(long).toMatchObject({
      message: "invalid_arguments",
      detail: { message: expect.stringContaining("Split it into shorter lines") },
    });
    expect(typed).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("closes a terminal connection that does not come back to the prompt after Ctrl+C", async () => {
  vi.useFakeTimers();
  try {
    const env = environment({ transport: "mosh" });
    const { backend, job } = backendFor(env);
    env.core.installShellIntegration.mockImplementation(async () => {
      queueMicrotask(() => env.output("session-1", OSC("A")));
    });
    env.core.writeBinary.mockImplementation((_id, data) => {
      if (new TextDecoder().decode(data) === "vim notes\r")
        queueMicrotask(() => env.output("session-1", OSC("C") + "~\r\n~\r\n"));
    });
    const result = backend
      .run(job({ command: "vim notes", timeout: 1 }))
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10000);
    expect(await result).toMatchObject({ message: "timeout" });
    expect(env.core.disconnect).toHaveBeenCalledWith("session-1");
    expect(backend.links.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

// 파일 작업은 그 연결 위에서 SFTP 를 연다(다시 로그인하지 않는다). 한 번 열어 두고 같이 쓰고, 연결을 닫을 때 같이 닫는다.
it("opens SFTP on the open connection once and closes it with the connection", async () => {
  const { call, core, backend } = sftpBackend({ home: "/home/me" });
  await call("list_files", {});
  await call("list_files", { remotePath: "/srv" });
  expect(core.sftpAttach).toHaveBeenCalledOnce();
  expect(core.sftpAttach.mock.calls[0][0]).toMatchObject({
    sessionId: "session-1",
  });
  expect(sftpConnect).not.toHaveBeenCalled();
  backend.close(backend.describe("w").stamp);
  await vi.waitFor(() => expect(core.sftpDisconnect).toHaveBeenCalledOnce());
  expect(core.disconnect).toHaveBeenCalledWith("session-1");
});

// mosh·SSM 셸은 그 위에 SFTP 를 열 수 없어 따로 연결한다. 그 연결이 OTP 를 물으면 답할 사람이 없어 바로 그만둔다.
it("connects SFTP separately for mosh or SSM shells and stops when it asks for a code", async () => {
  const { call, core } = sftpBackend({ transport: "mosh" });
  await call("list_files", {});
  expect(core.sftpAttach).not.toHaveBeenCalled();
  expect(sftpConnect).toHaveBeenCalledOnce();

  const otp = sftpBackend({ transport: "aws-ssm" });
  sftpConnect.mockImplementationOnce(
    (
      _ctx: unknown,
      input: { endpointId: string },
      options: { signal: AbortSignal },
    ) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener(
          "abort",
          () => reject(new Error("cancelled")),
          {
            once: true,
          },
        );
        const [endpointId, listener] =
          otp.core.watchEndpointEvents.mock.calls.at(-1)!;
        expect(endpointId).toBe(input.endpointId);
        listener({ type: "keyboardInteractiveChallenge" });
      }),
  );
  const result = await otp.call("list_files", {});
  expect(result).toMatchObject({
    state: "failed",
    reason: "files_need_login",
    source: "connection",
  });
  expect(result.nextStep).toContain("sign-in code");
});

// 열린 연결이 많으면(20) 가장 오래 쓰지 않은 연결부터 닫는다. 명령은 한꺼번에 10개까지만 돈다.
it("keeps at most 20 connections and 10 running commands", async () => {
  const hosts = Array.from({ length: 21 }, (_, n) => ({
    ...sshHost,
    id: "h" + n,
    hostname: "host" + n,
  }));
  const env = environment();
  const { backend, job } = backendFor(env, hosts);
  const releases: Array<() => void> = [];
  let active = 0;
  let peak = 0;
  env.core.runCommand.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => releases.push(resolve));
    active--;
    return { exitCode: 0, stdout: "", stderr: "", truncated: false };
  });
  const first = hosts
    .slice(0, 20)
    .map((h) => backend.run(job({ hostId: h.id })));
  await vi.waitFor(() => expect(releases).toHaveLength(10));
  expect(peak).toBe(10);
  while (releases.length) {
    releases.splice(0).forEach((release) => release());
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await Promise.all(first);
  expect(backend.links.size).toBe(20);
  const last = backend.run(job({ hostId: "h20" }));
  await vi.waitFor(() => expect(releases).toHaveLength(1));
  releases.splice(0).forEach((release) => release());
  await last;
  expect(backend.links.size).toBe(20);
  expect(env.core.disconnect).toHaveBeenCalledWith("session-1");
});

// 사람이 연결 탭에서 비밀번호를 넣어 로그인하면 앱은 그것을 호스트에 저장하고 인증 방식을 바꾼다 — 그래도 같은 호스트다.
// 어디에 누구로 붙는지가 바뀌면 다른 호스트다(점프 호스트도 같다).
it("treats saved credentials as the same host but a new address or user as a changed one", () => {
  const hosts: Record<string, Record<string, unknown>> = {
    jump: {
      id: "jump",
      kind: "ssh",
      hostname: "bastion",
      port: 22,
      username: "ops",
      authType: "password",
      secretRef: null,
    },
    h: {
      id: "h",
      kind: "ssh",
      hostname: "nas",
      port: 22,
      username: "me",
      authType: "keyboardInteractive",
      secretRef: null,
      jumpHostIds: ["jump"],
    },
  };
  const backend = new DesktopBackend({
    settings: { get: () => ({ serverUrl: "local" }) },
    vaults: {
      getHost: (id: string) => hosts[id],
      getHostInSameVault: (_: string, id: string) => hosts[id],
      listHosts: () => Object.values(hosts),
      scopeOfHost: () => ({ id: "personal" }),
    },
  } as unknown as MainIpcContext);
  const stamp = () => backend.describe("h").stamp;
  const before = stamp();
  hosts.h = {
    ...hosts.h,
    authType: "password",
    secretRef: "secret:1",
    updatedAt: "now",
    notes: { text: "메모" },
    label: "renamed",
  };
  hosts.jump = { ...hosts.jump, secretRef: "secret:2", privateKeyPath: "/k" };
  expect(stamp()).toBe(before);
  for (const change of [
    { hostname: "other" },
    { port: 2222 },
    { username: "root" },
  ]) {
    const saved = hosts.h;
    hosts.h = { ...saved, ...change };
    expect(stamp()).not.toBe(before);
    hosts.h = saved;
  }
  hosts.jump = { ...hosts.jump, hostname: "elsewhere" };
  expect(stamp()).not.toBe(before);
});

// 작업은 시작할 때 잡은 연결 하나만 본다. 터미널에 친 명령은 그 연결이 끊기면 시간 끝까지 기다리지 않고 끝나고,
// 멈춘 터미널을 닫을 때도 그사이 같은 호스트에 새로 연 연결은 건드리지 않는다.
it("ends a typed command when its connection closes and never closes a newer connection", async () => {
  vi.useFakeTimers();
  try {
    const env = environment({ transport: "mosh" });
    const { backend, job } = backendFor(env);
    env.core.installShellIntegration.mockImplementation(async (id: string) => {
      queueMicrotask(() => env.output(id, OSC("A")));
    });
    env.core.writeBinary.mockImplementation((id, data) => {
      const text = new TextDecoder().decode(data);
      if (text === "sleep 999\r")
        queueMicrotask(() => env.output(id, OSC("C")));
      if (text === "true\r")
        queueMicrotask(() =>
          env.output(id, OSC("C") + OSC("D;0") + OSC("A")),
        );
    });
    const result = backend
      .run(job({ command: "sleep 999", timeout: 600 }))
      .catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5000);
    // 연결이 끊겼다 — 같은 호스트에 새 연결이 생긴다.
    env.emit({ type: "closed", requestId: "", sessionId: "session-1" });
    const fresh = backend.run(job({ command: "true", timeout: 1 }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ message: "unknown" });
    await vi.advanceTimersByTimeAsync(10000);
    await expect(fresh).resolves.toMatchObject({ exitCode: 0 });
    expect(env.core.disconnect).not.toHaveBeenCalledWith("session-2");
    expect(backend.links.size).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

// 파일 작업이 자리를 기다리는 사이 그 연결이 닫히면 SFTP 를 열지 않고 끝난다(열면 닫을 사람이 없다).
it("does not open SFTP on a connection that closed while the file job waited", async () => {
  const { call, core, backend, env } = sftpBackend({ home: "/home/me" });
  core.startSftpTransfer.mockImplementation(async () => ({ id: "transfer" }));
  core.readPrivateTransfer.mockImplementation(() => ({
    id: "transfer",
    status: "running",
    bytesCompleted: 0,
    bytesTotal: 0,
    errorMessage: undefined,
  }));
  // 파일 자리 3개를 오래 걸리는 전송이 쥐고 있다.
  const busy = [1, 2, 3].map((n) =>
    call("download_file", {
      remotePath: "/srv/" + n,
      localPath: "/tmp/" + n,
    }),
  );
  await vi.waitFor(() => expect(core.startSftpTransfer).toHaveBeenCalledTimes(3));
  const waiting = call("list_files", { remotePath: "/srv" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  backend.close(backend.describe("w").stamp);
  const result = await waiting;
  expect(result).toMatchObject({ state: "failed", reason: "connection_lost" });
  expect(core.sftpAttach).toHaveBeenCalledOnce();
  core.readPrivateTransfer.mockImplementation(() => ({
    id: "transfer",
    status: "cancelled",
    bytesCompleted: 0,
    bytesTotal: 0,
    errorMessage: undefined,
  }));
  await Promise.all(busy);
  expect(env.windows.openConnection).toHaveBeenCalledOnce();
});

// 따로 연 SFTP(mosh·SSM 셸)가 끊기면 그것을 버린다 — 다음 파일 작업은 새로 연다.
it("reopens a separate SFTP connection after it dropped", async () => {
  const { call } = sftpBackend({
    transport: "mosh",
    list: async () => {
      throw withCoreErrorCodes(new Error("connection reset"), {
        failure: "reset",
        errorCode: "connection_lost",
      });
    },
  });
  expect(await call("list_files", { remotePath: "/a" })).toMatchObject({
    reason: "connection_lost",
    source: "connection",
  });
  await call("list_files", { remotePath: "/b" });
  expect(sftpConnect).toHaveBeenCalledTimes(2);
});

// 한 호스트에 명령이 몰려도 다른 호스트의 명령은 바로 돈다 — 호스트 자리를 먼저 잡고 전체 자리를 잡는다.
it("does not let one busy host hold the shared command slots", async () => {
  const hosts = [
    { ...sshHost, id: "busy", hostname: "busy" },
    { ...sshHost, id: "free", hostname: "free" },
  ];
  const env = environment();
  const { backend, job } = backendFor(env, hosts);
  const releases: Array<() => void> = [];
  env.core.runCommand.mockImplementation(async (session: string) => {
    if (session === "session-1")
      await new Promise<void>((resolve) => releases.push(resolve));
    return { exitCode: 0, stdout: session, stderr: "", truncated: false };
  });
  const busy = Array.from({ length: 13 }, () =>
    backend.run(job({ hostId: "busy" })),
  );
  await vi.waitFor(() => expect(releases).toHaveLength(3));
  await expect(backend.run(job({ hostId: "free" }))).resolves.toMatchObject({
    stdout: "session-2",
  });
  while (releases.length) {
    releases.splice(0).forEach((release) => release());
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await Promise.all(busy);
});

// 파일 자리를 오래 기다린 작업도 SFTP 를 열 시간은 따로 받는다(기다린 시간으로 인증 시간 초과가 나지 않는다).
it("gives opening SFTP its own five minutes after a long wait in the queue", async () => {
  const { backend, core } = sftpBackend({ home: "/home/me" });
  core.sftpAttach.mockImplementation(
    async (input: { endpointId: string }) =>
      new Promise((resolve) =>
        setTimeout(() => resolve({ id: input.endpointId, path: "/" }), 20),
      ),
  );
  const j = {
    ...backend.describe("w"),
    start: Date.now() - 10 * 60 * 1000,
    operationId: "late",
    name: "list_files",
    state: "queued",
    args: { hostId: "w", remotePath: "/srv" },
    controller: new AbortController(),
    caller: { program: "p", account: "a", owner: "o", valid: () => true },
  } as unknown as Job;
  // 연결은 명령으로 이미 열어 두었다 — SFTP 는 아직 열지 않았다.
  await backend.run({
    ...j,
    operationId: "command",
    name: "run_command",
    start: Date.now(),
    args: { hostId: "w", command: "id" },
  } as Job);
  expect(core.sftpAttach).not.toHaveBeenCalled();
  await expect(backend.run(j)).resolves.toMatchObject({
    currentPath: "/home/me",
  });
});

// 연결 20개가 모두 일하는 중이면 새 호스트는 하나가 쉴 때까지 기다렸다가, 쉬는 것을 닫고 연다.
it("waits for an idle connection instead of opening more than 20", async () => {
  const hosts = Array.from({ length: 21 }, (_, n) => ({
    ...sshHost,
    id: "h" + n,
    hostname: "host" + n,
  }));
  const env = environment();
  const { backend, job } = backendFor(env, hosts);
  const releases = new Map<string, () => void>();
  env.core.runCommand.mockImplementation(
    async (session: string) =>
      new Promise((resolve) =>
        releases.set(session, () =>
          resolve({ exitCode: 0, stdout: "", stderr: "", truncated: false }),
        ),
      ),
  );
  const first = hosts.slice(0, 20).map((h) => backend.run(job({ hostId: h.id })));
  await vi.waitFor(() => expect(env.windows.openConnection).toHaveBeenCalledTimes(20));
  const last = backend.run(job({ hostId: "h20" }));
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(env.windows.openConnection).toHaveBeenCalledTimes(20);
  expect(backend.links.size).toBe(20);
  await vi.waitFor(() => expect(releases.has("session-1")).toBe(true));
  releases.get("session-1")!();
  await vi.waitFor(() => expect(env.windows.openConnection).toHaveBeenCalledTimes(21));
  expect(env.core.disconnect).toHaveBeenCalledWith("session-1");
  for (let n = 2; n <= 21; n++) {
    await vi.waitFor(() => expect(releases.has("session-" + n)).toBe(true));
    releases.get("session-" + n)!();
  }
  await Promise.all([...first, last]);
  expect(backend.links.size).toBe(20);
});

// EC2 의 SSH 사용자·포트는 도장에 없다 — 붙은 뒤의 값을 기억했다가 바뀌면 그 연결을 버리고 새로 연다.
it("reconnects an EC2 host after its SSH user or port changes", async () => {
  const ec2: Record<string, unknown> = {
    kind: "aws-ec2",
    id: "e",
    label: "web",
    awsProfileName: "default",
    awsRegion: "ap-northeast-2",
    awsInstanceId: "i-1",
    awsSshUsername: "ec2-user",
  };
  const env = environment({ transport: "aws-ec2-ssh" });
  const { backend, job } = backendFor(env, [ec2]);
  await backend.run(job({ hostId: "e" }));
  await backend.run(job({ hostId: "e" }));
  expect(env.windows.openConnection).toHaveBeenCalledOnce();
  ec2.awsSshUsername = "ubuntu";
  await backend.run(job({ hostId: "e" }));
  expect(env.windows.openConnection).toHaveBeenCalledTimes(2);
  expect(env.core.disconnect).toHaveBeenCalledWith("session-1");
});

// 로그인하자마자 셸이 끝나는 계정(nologin 등)은 파일을 따로 연 SFTP 로 옮기고, 명령은 터미널을 다시 열지 않고 바로
// 실패한다.
it("moves files over a separate SFTP connection for accounts without a shell", async () => {
  const { call, core, env } = sftpBackend({ home: "/home/me" });
  core.sftpAttach.mockImplementation(async () => {
    throw new Error("session closed");
  });
  env.windows.openConnection.mockImplementation(
    (request: { requestId: string; hostId: string }) => {
      env.requests.push(request);
      queueMicrotask(() => {
        const id = env.connect(request.requestId);
        setTimeout(() => {
          env.status.delete(id);
          env.emit({ type: "closed", requestId: "", sessionId: id });
        }, 0);
      });
    },
  );
  expect(await call("list_files", {})).toMatchObject({
    state: "succeeded",
    currentPath: "/home/me",
  });
  expect(sftpConnect).toHaveBeenCalledOnce();
  expect(await call("run_command", { command: "id" })).toMatchObject({
    state: "failed",
    reason: "shell_unavailable",
    nextStep: expect.stringContaining("cannot open a shell"),
  });
  await call("list_files", { remotePath: "/srv" });
  expect(env.windows.openConnection).toHaveBeenCalledOnce();
  expect(sftpConnect).toHaveBeenCalledOnce();
});

// 명령을 해낸 연결이 그 뒤에 끊기면 셸이 없는 계정이 아니라 그냥 끊긴 것이다 — 다음 요청이 새로 연결한다.
it("does not mistake a connection that already ran a command for one without a shell", async () => {
  const env = environment();
  const { backend, job } = backendFor(env);
  await backend.run(job({}));
  env.emit({ type: "closed", requestId: "", sessionId: "session-1" });
  await backend.run(job({}));
  expect(env.core.runCommand.mock.lastCall?.[0]).toBe("session-2");
});

// 로그인 셸이 우리 명령을 돌리지 않았으면(셸을 갈아타는 로그인 설정) sudo 도 명령도 돌지 않았고 비밀번호도 가지
// 않았다 — 사람에게 비밀번호를 묻지 않고 그 까닭을 알린다.
it("explains a login shell that did not run the sudo command instead of asking for a password", async () => {
  const env = environment();
  const { backend, job } = backendFor(env);
  env.core.runCommand.mockRejectedValueOnce(
    Object.assign(
      new Error("sudo not started: the login shell did not run the command"),
      { stderr: "" },
    ),
  );
  const failure = await backend
    .run(job({ command: "id", sudo: true }))
    .catch((error: unknown) => error);
  expect(failure).toMatchObject({
    message: "execution_failed",
    detail: { message: expect.stringContaining("did not run") },
  });
  expect(env.windows.askSudo).not.toHaveBeenCalled();
});

it("streams a command's output while it runs and keeps reading at the cursor", async () => {
  const env = environment();
  let release!: () => void;
  env.core.runCommand.mockImplementation(async (_session, _command, options) => {
    const onOutput = options?.onOutput as (
      stream: 0 | 1,
      data: Buffer,
      skipped: number,
    ) => void;
    onOutput(0, Buffer.from("building\n"), 0);
    await new Promise<void>((resolve) => (release = resolve));
    onOutput(0, Buffer.from("api_key=sk-" + "a".repeat(20) + "\ndone\n"), 0);
    return { exitCode: 0, stdout: "building\ndone\n", stderr: "", truncated: false };
  });
  const { backend, job } = backendFor(env);
  const j = job({ command: "make" });
  const running = backend.run(j);
  await vi.waitFor(() => expect(j.live?.read().stdout).toBe("building\n"));
  const first = j.live!.read();
  release();
  const result = await running;
  expect(j.live!.read(String(first.cursor))).toEqual({
    stdout: "api_key=***\ndone\n",
    stderr: "",
    cursor: "26.0",
  });
  expect(result).toMatchObject({ stdout: "building\ndone\n", exitCode: 0 });
  expect(env.core.runCommand.mock.calls[0][2]).toHaveProperty("onOutput");
});

it("returns what a cancelled command printed and says whether it stopped", async () => {
  const env = environment();
  const { backend, job } = backendFor(env);
  const cancelled = (stopped: boolean) => {
    env.core.runCommand.mockImplementationOnce(async (_session, _command, options) => {
      const onOutput = options?.onOutput as (
        stream: 0 | 1,
        data: Buffer,
        skipped: number,
      ) => void;
      onOutput(0, Buffer.from("step 1\nstep"), 0);
      const signal = options?.signal as AbortSignal;
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      throw Object.assign(new Error("context canceled"), { stderr: "", stopped });
    });
    const j = job({ command: "deploy" });
    const running = backend.run(j).catch((error: unknown) => error);
    return { j, running };
  };
  const stop = cancelled(true);
  await vi.waitFor(() => expect(stop.j.live?.read().stdout).toBe("step 1\n"));
  stop.j.controller.abort();
  expect(await stop.running).toMatchObject({
    message: "cancelled",
    detail: { stdout: "step 1\nstep", stopped: true },
  });
  // 멈춘 것을 확인하지 못했으면 원격에서 아직 돌 수 있다 — 결과를 모른다.
  const maybe = cancelled(false);
  await vi.waitFor(() => expect(maybe.j.live?.read().stdout).toBe("step 1\n"));
  maybe.j.controller.abort();
  const unknown = await maybe.running;
  expect(unknown).toMatchObject({ message: "unknown", detail: { stdout: "step 1\nstep" } });
  expect((unknown as Fault).detail).not.toHaveProperty("stopped");
});

it("streams what a typed command prints after its echo", async () => {
  const env = environment({ transport: "mosh" });
  const { backend, job } = backendFor(env);
  env.core.installShellIntegration.mockImplementation(async () => {
    queueMicrotask(() => env.output("session-1", OSC("D;0") + OSC("A") + "$ "));
  });
  let finish!: () => void;
  env.core.writeBinary.mockImplementation((_id, data) => {
    if (new TextDecoder().decode(data) !== "tail -n 2 log\r") return;
    queueMicrotask(() =>
      env.output("session-1", "tail -n 2 log\r\n" + OSC("C") + "line 1\r\n"),
    );
    finish = () =>
      env.output("session-1", "line 2\r\n" + OSC("D;0") + OSC("A") + "$ ");
  });
  const j = job({ command: "tail -n 2 log" });
  const running = backend.run(j);
  await vi.waitFor(() => expect(j.live?.read().stdout).toBe("line 1\n"));
  finish();
  expect(await running).toMatchObject({ stdout: "line 1\nline 2\n", exitCode: 0 });
  expect(j.live!.read().stdout).toBe("line 1\nline 2\n");
});

it("tells the agent why a connection failed, where, and whether retrying can help", async () => {
  const bastion = { ...sshHost, id: "b", label: "bastion", hostname: "bastion" };
  const target = { ...sshHost, jumpHostIds: ["b"] };
  const env = environment({ connect: "manual" });
  const { backend, job } = backendFor(env, [target, bastion]);
  // 코어가 점프 호스트에서 난 오류(원인 코드·깊이)를 알리고, 메인 창이 실패를 알린다.
  env.windows.openConnection.mockImplementationOnce((request) =>
    queueMicrotask(() => {
      env.offer({
        type: "error",
        requestId: request.requestId,
        sessionId: "s1",
        message: "dial tcp 10.0.0.5:22: connect: connection refused",
        failure: "refused",
        jumpDepth: 1,
      } as SessionEvent);
      backend.connectionEnded(
        request.requestId,
        "failed",
        "dial tcp 10.0.0.5:22: connect: connection refused",
      );
    }),
  );
  expect(await backend.run(job({ command: "id" })).catch((e: unknown) => e)).toMatchObject({
    message: "execution_failed",
    detail: {
      source: "connection",
      failure: {
        code: "refused",
        stage: "network",
        retry: "later",
        jumpHost: { hostId: "b", label: "bastion" },
      },
      nextStep: expect.stringContaining("refused the connection"),
    },
  });
  backend.close(backend.describe("h").stamp);
  // 원인 코드가 없어도 문구로 앱과 같은 분류를 한다.
  env.windows.openConnection.mockImplementationOnce((request) =>
    queueMicrotask(() =>
      backend.connectionEnded(
        request.requestId,
        "failed",
        "ssh: handshake failed: ssh: unable to authenticate, attempted methods [none password], no supported methods remain",
      ),
    ),
  );
  expect(await backend.run(job({ command: "id" })).catch((e: unknown) => e)).toMatchObject({
    detail: {
      failure: { code: "auth-rejected", stage: "authentication", retry: "credentials" },
      nextStep: expect.stringContaining("fix the password or key"),
    },
  });
});

it("adds the state of the tailnet the host is reached through, without starting it", async () => {
  const host = { ...sshHost, hostname: "nas.tail1234.ts.net", tailnetId: "t1" };
  const env = environment({ connect: "manual" });
  const snapshotTailnets = vi.fn(async () => ({
    statuses: [
      {
        id: "t1",
        state: "running",
        ready: true,
        authorized: true,
        tailnetName: "home",
        peers: [{ hostName: "nas", dnsName: "nas.tail1234.ts.net", direct: false, relay: "tok" }],
      },
    ],
  }));
  Object.assign(env.core, { snapshotTailnets });
  const { backend, job } = backendFor(env, [host], {
    resolveTailnetRoute: () => ({ tailnetId: "t1", tailnetName: "home" }),
  });
  env.windows.openConnection.mockImplementation((request) =>
    queueMicrotask(() =>
      backend.connectionEnded(request.requestId, "failed", "dial tcp: i/o timeout"),
    ),
  );
  expect(await backend.run(job({ command: "id" })).catch((e: unknown) => e)).toMatchObject({
    detail: {
      failure: {
        code: "timeout",
        stage: "network",
        tailnet: {
          name: "home",
          state: "running",
          ready: true,
          signedIn: true,
          target: { address: "nas.tail1234.ts.net", found: true, direct: false, relay: "tok" },
        },
      },
    },
  });
  // 인증 실패처럼 테일넷과 상관없는 실패에는 붙이지 않는다.
  backend.close(backend.describe("h").stamp);
  env.windows.openConnection.mockImplementation((request) =>
    queueMicrotask(() =>
      backend.connectionEnded(request.requestId, "failed", "ssh: unable to authenticate"),
    ),
  );
  const auth = (await backend.run(job({ command: "id" })).catch((e: unknown) => e)) as Fault;
  expect(auth.detail?.failure).not.toHaveProperty("tailnet");
  expect(snapshotTailnets).toHaveBeenCalledTimes(1);
});
