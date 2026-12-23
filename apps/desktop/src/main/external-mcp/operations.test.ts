import { it, expect, vi, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Fault, Operations, type Args, type Job, validate } from "./operations";
const caller = { program: "p", account: "a", owner: "one", valid: () => true };
const args = { hostId: "h", command: "private text", requestId: "1" } as Args;
const roots: string[] = [];
// 따로 정하지 않으면 macOS·Linux 의 경로(/…)를 쓴다 — Windows 에서 돌려도 같게.
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const onPlatform = (value: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { ...realPlatform, value });
beforeEach(() => onPlatform("darwin"));
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "operations-"));
  roots.push(dir);
  const file = path.join(dir, "journal");
  const backend = {
    run: vi.fn(async (_j: Job) => ({ stdout: "private result" })) as ReturnType<
      typeof vi.fn<(j: Job) => Promise<Record<string, unknown>>>
    >,
    describe: () => ({ label: "host", stamp: "v1" }),
    waiting: vi.fn((_j: Job): string | undefined => undefined),
    waitingStep: vi.fn((reason: string) => "do " + reason),
  };
  return { ops: new Operations(file, backend), backend, file };
}
afterEach(() => {
  Object.defineProperty(process, "platform", realPlatform);
  vi.useRealTimers();
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true });
});
it("reserves before dispatch, keeps output out of the journal, never replays after restart", async () => {
  const { ops, backend, file } = setup();
  const call = () => ops.call(caller, "run_command", args);
  const [first, second] = await Promise.all([call(), call()]);
  expect(first.operationId).toBe(second.operationId);
  expect(await call()).toMatchObject({ stdout: "private result" });
  expect(backend.run).toHaveBeenCalledOnce();
  expect(fs.readFileSync(file, "utf8")).not.toContain("private");
  await expect(
    ops.call(caller, "run_command", { ...args, hostId: "other" }),
  ).rejects.toThrow("request_conflict");
  expect(
    await new Operations(file, backend).call(caller, "run_command", args),
  ).toMatchObject({ state: "succeeded", reason: "result_expired" });
  const reboot = new Operations(file, backend);
  const lookup = { operationId: first.operationId } as Args;
  expect(await reboot.call(caller, "get_operation", lookup)).toMatchObject({
    state: "succeeded",
    reason: "result_expired",
  });
  await expect(
    reboot.call({ ...caller, owner: "another" }, "get_operation", lookup),
  ).rejects.toThrow("owner_unverified");
  expect(backend.run).toHaveBeenCalledOnce();
});
it("logs each job when it is taken and again when it ends, even when refused", async () => {
  const { ops, backend } = setup();
  const seen: Array<[string, string, boolean]> = [];
  Object.assign(backend, {
    record: vi.fn((j: Job) => seen.push([j.operationId, j.state, !!j.end])),
  });
  const { operationId } = await ops.call(caller, "run_command", args);
  await vi.waitFor(() => expect(seen).toHaveLength(2));
  expect(seen).toEqual([
    [operationId, "queued", false],
    [operationId, "succeeded", true],
  ]);
  // 받지 않은 요청도 실패로 끝난 것을 남긴다.
  Object.assign(backend, {
    admit: () => {
      throw new Fault("host_blocked");
    },
  });
  const refused = await ops.call(caller, "run_command", { ...args, requestId: "2" });
  await vi.waitFor(() => expect(seen).toHaveLength(4));
  expect(seen.slice(2)).toEqual([
    [refused.operationId, "queued", false],
    [refused.operationId, "failed", true],
  ]);
  // 로그를 못 써도 작업은 한다.
  Object.assign(backend, {
    admit: undefined,
    record: () => {
      throw new Error("disk full");
    },
  });
  expect(await ops.call(caller, "run_command", { ...args, requestId: "3" })).toMatchObject({
    stdout: "private result",
  });
});
it("rejects foreign reads, retries and cancellation even with known ids", async () => {
  const { ops } = setup();
  const { operationId } = await ops.call(caller, "run_command", args);
  const other = { ...caller, owner: "other" };
  await expect(ops.call(other, "run_command", args)).rejects.toThrow(
    "owner_unverified",
  );
  for (const name of ["get_operation", "cancel_operation"])
    await expect(
      ops.call(other, name, { operationId } as Args),
    ).rejects.toThrow("owner_unverified");
});
it("returns a pending id then cancels only that operation", async () => {
  vi.useFakeTimers();
  const { ops, backend } = setup();
  backend.run.mockImplementation(
    (j) =>
      new Promise((_, reject) =>
        j.controller.signal.addEventListener("abort", () => reject(Error())),
      ),
  );
  const promise = ops.call(caller, "run_command", args);
  await vi.advanceTimersByTimeAsync(9100);
  const { operationId } = await promise;
  await ops.call(caller, "cancel_operation", { operationId } as Args);
  await vi.advanceTimersByTimeAsync(1);
  expect(
    await ops.call(caller, "get_operation", { requestId: "1" } as Args),
  ).toMatchObject({ state: "cancelled" });
});
it("rejects unsafe inputs before execution", () => {
  for (const a of [
    { timeout: 1801 },
    { timeout: 0 },
    { command: "" },
    { requestId: null },
    { secrets: {} },
    { sudo: "yes" },
    { sudo: 1 },
  ])
    expect(() => validate("run_command", { ...args, ...a } as Args)).toThrow();
  for (const sudo of [true, false])
    expect(() =>
      validate("run_command", { ...args, sudo } as Args),
    ).not.toThrow();
  // sudo 는 명령에만 있다 — 파일 작업에 붙여 오면 잘못된 요청이다.
  expect(() =>
    validate("list_files", { hostId: "h", sudo: true } as unknown as Args),
  ).toThrow();
  expect(() =>
    validate("download_file", {
      hostId: "h",
      requestId: "r",
      remotePath: "/a",
      localPath: "relative",
    } as Args),
  ).toThrow();
});

it("checks the hosts to delete and the group delete mode before anything runs", () => {
  const base = { requestId: "r" };
  const many = (n: number) => Array.from({ length: n }, (_, i) => `h${i}`);
  for (const hostIds of [[], "h1", ["h1", ""], ["h1", 2], ["a\0b"], many(101)])
    expect(() => validate("delete_host", { ...base, hostIds } as unknown as Args)).toThrow();
  expect(() => validate("delete_host", base as Args)).toThrow();
  expect(() => validate("delete_host", { hostIds: ["h1"] } as Args)).toThrow();
  expect(() => validate("delete_host", { ...base, hostIds: many(100) } as Args)).not.toThrow();
  expect(() => validate("delete_group", { ...base, path: "prod", mode: "everything" } as Args)).toThrow();
  expect(() => validate("delete_group", base as Args)).toThrow();
  for (const mode of [undefined, "reparent-descendants", "delete-subtree"])
    expect(() =>
      validate("delete_group", { ...base, path: "prod", ...(mode ? { mode } : {}) } as Args),
    ).not.toThrow();
  // 자격증명 목록은 바로 답하는 읽기다.
  expect(() => validate("list_credentials", { vaultId: "personal", limit: 10 } as Args)).not.toThrow();
  expect(() => validate("list_credentials", { hostId: "h" } as Args)).toThrow();
});

it("revokes access and keeps completed results private after recovery", async () => {
  const { ops, backend } = setup();
  let valid = true;
  const c = { ...caller, valid: () => valid };
  const result = await ops.call(c, "run_command", args);
  valid = false;
  ops.sweep();
  valid = true;
  await expect(
    ops.call(c, "get_operation", { operationId: result.operationId } as Args),
  ).rejects.toThrow("owner_unverified");
  expect(backend.run).toHaveBeenCalledOnce();
});
it("never reruns a command when its result expires", async () => {
  vi.useFakeTimers();
  const { ops, backend } = setup();
  expect(await ops.call(caller, "run_command", args)).toMatchObject({
    state: "succeeded",
  });
  vi.advanceTimersByTime(901000);
  expect(await ops.call(caller, "run_command", args)).toMatchObject({
    state: "succeeded",
    reason: "result_expired",
  });
  expect(backend.run).toHaveBeenCalledOnce();
});

it("distinguishes nonzero exit and retains completed results across edits", async () => {
  const { ops, backend } = setup();
  backend.run.mockResolvedValue({ stdout: "fail", exitCode: 2 } as {
    stdout: string;
  });
  expect(await ops.call(caller, "run_command", args)).toMatchObject({
    state: "failed",
    exitCode: 2,
  });
  backend.describe = () => ({ label: "new", stamp: "v2" });
  expect(await ops.call(caller, "run_command", args)).toMatchObject({
    exitCode: 2,
  });
});

it("does not report a definite failure when a timed out remote command may still run", async () => {
  const { ops, backend } = setup();
  backend.run.mockRejectedValue(new Fault("timeout"));
  expect(await ops.call(caller, "run_command", args)).toMatchObject({
    state: "unknown",
    reason: "timeout",
  });
});

it("retains the replay guard after restart without exposing a removed team's outcome", async () => {
  const { backend, file } = setup();
  let member = true;
  const store = { ...backend, hasTarget: () => member };
  const result = await new Operations(file, store).call(
    caller,
    "run_command",
    args,
  );
  member = false;
  const reboot = new Operations(file, store);
  await expect(
    reboot.call(caller, "get_operation", {
      operationId: result.operationId,
    } as Args),
  ).rejects.toThrow("access_denied");
  await expect(reboot.call(caller, "run_command", args)).rejects.toThrow(
    "access_denied",
  );
  expect(backend.run).toHaveBeenCalledOnce();
});

it("returns the same failure shape immediately and through get_operation", async () => {
  const { ops, backend } = setup();
  backend.run.mockRejectedValue(
    new Fault("not_found", {
      message: "file does not exist",
      source: "remote",
      nextStep: "look elsewhere",
    }),
  );
  const file = {
    hostId: "h",
    requestId: "f",
    remotePath: "/a",
    localPath: "/tmp/a",
  } as Args;
  const first = await ops.call(caller, "download_file", file);
  expect(first).toMatchObject({
    state: "failed",
    reason: "not_found",
    message: "file does not exist",
    source: "remote",
    nextStep: "look elsewhere",
    direction: "download",
  });
  const { durationMs: _a, ...immediate } = first;
  const { durationMs: _b, ...polled } = await ops.call(
    caller,
    "get_operation",
    { requestId: "f" } as Args,
  );
  expect(polled).toEqual(immediate);
});

it("keeps the reason when the outcome is uncertain and names cancellations", async () => {
  const { ops, backend } = setup();
  backend.run.mockRejectedValueOnce(
    new Fault("connection_lost", { source: "connection" }, true),
  );
  expect(
    await ops.call(caller, "upload_file", {
      hostId: "h",
      requestId: "u",
      remotePath: "/a",
      localPath: "/tmp/a",
    } as Args),
  ).toMatchObject({ state: "unknown", reason: "connection_lost" });
  backend.run.mockImplementationOnce(async (j: Job) => {
    j.controller.abort();
    throw new Error("[SFTP] This operation was aborted");
  });
  expect(
    await ops.call(caller, "run_command", { ...args, requestId: "c" }),
  ).toMatchObject({ state: "cancelled", reason: "cancelled" });
});

it("explains relative remote paths instead of only rejecting them", async () => {
  const { ops, backend } = setup();
  expect(
    await ops.call(caller, "list_files", {
      hostId: "h",
      remotePath: "docs",
    } as Args),
  ).toMatchObject({
    reason: "invalid_arguments",
    field: "remotePath",
    message: expect.stringContaining('starting with "/"'),
  });
  expect(
    await ops.call(caller, "list_files", { hostId: "h", search: "" } as Args),
  ).toMatchObject({ reason: "invalid_arguments", field: "search" });
  expect(backend.run).not.toHaveBeenCalled();
});

// 이유 코드만 돌려주면 에이전트가 무엇을 고칠지 몰라 같은 요청을 되풀이한다.
it("names the wrong argument and what it takes, and keeps the requestId free for the corrected call", async () => {
  const { ops, backend } = setup();
  backend.run.mockResolvedValue({ exitCode: 0 });
  const refused = async (name: string, a: Record<string, unknown>) => {
    const reply = await ops.call(caller, name, a as unknown as Args);
    expect(reply).toMatchObject({ reason: "invalid_arguments", nextStep: expect.stringContaining("call again") });
    expect(reply).not.toHaveProperty("state");
    return [reply.field, reply.message];
  };
  const base = { requestId: "same" };
  expect(await refused("run_command", { ...base, hostId: "h" })).toEqual(["command", "command is required."]);
  expect(await refused("run_command", { hostId: "h", command: "ls" })).toEqual(["requestId", "requestId is required."]);
  expect(await refused("run_command", { ...base, hostId: "h", command: "ls", timeout: 5000 })).toEqual([
    "timeout",
    "timeout must be a number from 1 to 1800 (seconds).",
  ]);
  // 저장할 칸을 묶음 인자 밖에 풀어 넣었다.
  expect(await refused("save_host", { ...base, kind: "ssh", hostname: "a" })).toEqual([
    "kind",
    "kind is not an argument of save_host, which takes requestId, hostId, vaultId, host. Fields to save go inside host.",
  ]);
  expect(await refused("save_host", { ...base, host: "ssh" })).toEqual(["host", "host must be an object with the fields to save."]);
  expect(await refused("port_forward", { ...base, action: "restart" })).toEqual([
    "action",
    "action must be one of start, stop, save, delete.",
  ]);
  expect(await refused("port_forward", { ...base, action: "save" })).toEqual(["rule", "rule is required."]);
  expect(await refused("get_operation", { operationId: "a", requestId: "b" })).toEqual([
    undefined,
    "Give exactly one of operationId and requestId.",
  ]);
  expect(await refused("upload_file", { ...base, hostId: "h", localPath: "/tmp/a", remotePath: "/srv/" })).toEqual([
    "remotePath",
    "remotePath must name a file, not a folder.",
  ]);
  expect(backend.run).not.toHaveBeenCalled();
  // 거절한 요청은 작업을 만들지 않았다 — 같은 요청 번호로 고쳐 부를 수 있다.
  expect(await ops.call(caller, "run_command", { ...base, hostId: "h", command: "ls" } as Args)).toMatchObject({
    state: "succeeded",
  });
  // 이미 쓴 번호를 다른 인자로 쓰면 무엇을 해야 할지 알린다.
  await expect(
    ops.call(caller, "run_command", { ...base, hostId: "h", command: "pwd" } as Args),
  ).rejects.toMatchObject({ message: "request_conflict", detail: { nextStep: expect.stringContaining("new requestId") } });
});

it("reports the time spent waiting for the user apart from the whole duration", async () => {
  const { ops, backend } = setup();
  let finish!: (value: Record<string, unknown>) => void;
  backend.run.mockImplementation(() => new Promise<Record<string, unknown>>((resolve) => (finish = resolve)));
  vi.useFakeTimers();
  const pending = ops.call(caller, "run_command", args);
  await vi.advanceTimersByTimeAsync(1000);
  // 1초 뒤부터 사람을 기다린다.
  backend.waiting.mockReturnValue("credentials_required");
  for (const job of ops.jobs.values()) ops.noteWaiting(job);
  await vi.advanceTimersByTimeAsync(8000);
  const waiting = await pending;
  expect(waiting).toMatchObject({ state: "waiting_auth", durationMs: 9000, waitedMs: 8000 });
  await vi.advanceTimersByTimeAsync(2000);
  backend.waiting.mockReturnValue(undefined);
  for (const job of ops.jobs.values()) ops.noteWaiting(job);
  await vi.advanceTimersByTimeAsync(500);
  finish({ exitCode: 0 });
  await vi.advanceTimersByTimeAsync(0);
  const look = () => ops.call(caller, "get_operation", { operationId: waiting.operationId } as Args);
  expect(await look()).toMatchObject({ state: "succeeded", durationMs: 11500, waitedMs: 10000 });
  // 끝난 뒤에는 늘지 않는다.
  await vi.advanceTimersByTimeAsync(5000);
  expect(await look()).toMatchObject({ durationMs: 11500, waitedMs: 10000 });
  // 기다리지 않은 작업에는 싣지 않는다.
  backend.run.mockResolvedValue({ exitCode: 0 });
  expect(await ops.call(caller, "run_command", { ...args, requestId: "2" })).not.toHaveProperty("waitedMs");
});

it("takes this computer's own paths for localPath and explains the others", async () => {
  const { ops, backend } = setup();
  backend.run.mockResolvedValue({});
  let n = 0;
  const send = (localPath: string) =>
    ops.call(caller, "upload_file", {
      hostId: "h",
      requestId: "p" + n++,
      remotePath: "/srv/a.txt",
      localPath,
    } as Args);
  const refused = (example: string) =>
    expect.objectContaining({
      reason: "invalid_arguments",
      field: "localPath",
      message: expect.stringContaining(example),
    });
  onPlatform("win32");
  for (const ok of [
    "C:\\Users\\me\\올릴 파일.txt",
    "d:/data/a.txt",
    "\\\\nas\\share\\a.txt",
    "C:\\Users\\me\\.env",
  ])
    expect(await send(ok), ok).toMatchObject({ state: "succeeded" });
  // Git Bash 의 경로, 상대 경로, 드라이브만 적은 경로는 Windows 가 다른 자리로 읽는다.
  for (const bad of ["/c/Users/me/a.txt", "~/a.txt", "a.txt", "C:a.txt", "\\Users\\me\\a.txt"])
    expect(await send(bad), bad).toEqual(refused("C:\\Users\\me\\file.txt"));
  for (const folder of ["C:\\Users\\me\\", "C:\\Users\\me\\..", "C:/Users/me/", "C:/Users/."])
    expect(await send(folder), folder).toEqual(refused("not a folder"));
  expect(backend.run).toHaveBeenCalledTimes(4);
  onPlatform("linux");
  // \\ 는 macOS·Linux 에서 파일 이름에 들 수 있는 글자다.
  expect(await send("/tmp/a\\")).toMatchObject({ state: "succeeded" });
  for (const bad of ["C:\\Users\\me\\a.txt", "a.txt"])
    expect(await send(bad), bad).toEqual(refused('starting with "/"'));
  expect(await send("/tmp/")).toEqual(refused("not a folder"));
});

// 사람을 기다리는 동안에는 대기 상태와 함께 사용자에게 전할 안내가 간다. 끝나면 안내는 사라진다.
it("tells the agent what the user has to do while it waits for them", async () => {
  const { ops, backend } = setup();
  let finish!: (value: Record<string, unknown>) => void;
  backend.run.mockImplementation(
    () => new Promise<Record<string, unknown>>((resolve) => (finish = resolve)),
  );
  backend.waiting.mockReturnValue("keyboard_interactive");
  vi.useFakeTimers();
  const pending = ops.call(caller, "run_command", args);
  await vi.advanceTimersByTimeAsync(9000);
  const waiting = await pending;
  expect(waiting).toMatchObject({
    state: "waiting_auth",
    reason: "keyboard_interactive",
    nextStep: "do keyboard_interactive",
  });
  backend.waiting.mockReturnValue(undefined);
  finish({ stdout: "ok", exitCode: 0 });
  await vi.runAllTimersAsync();
  const done = await ops.call(caller, "get_operation", {
    operationId: waiting.operationId,
  } as Args);
  expect(done).toMatchObject({ state: "succeeded" });
  expect(done).not.toHaveProperty("nextStep");
});

// 터미널에 친 명령(mosh·SSM 셸)의 종료 코드를 모르면 성공으로 말하지 않는다.
it("reports a command whose exit code is unknown as unknown", async () => {
  const { ops, backend } = setup();
  backend.run.mockResolvedValue({ stdout: "out", exitCodeUnknown: true });
  expect(await ops.call(caller, "run_command", args)).toMatchObject({
    state: "unknown",
    reason: "exit_code_unknown",
    stdout: "out",
  });
});
it("gives running commands' output from the cursor, and to readers who kept reading after they end", async () => {
  vi.useFakeTimers();
  const { ops, backend } = setup();
  let finish!: () => void;
  const reads: (string | undefined)[] = [];
  backend.run.mockImplementation(async (j) => {
    j.live = {
      read: (cursor?: string) => {
        reads.push(cursor);
        return { stdout: cursor ? "new\n" : "all\n", cursor: "9.0" };
      },
    };
    await new Promise<void>((resolve) => (finish = resolve));
    return { stdout: "all\nnew\n", exitCode: 0 };
  });
  const started = ops.call(caller, "run_command", args);
  await vi.advanceTimersByTimeAsync(9100);
  const first = await started;
  expect(first).toMatchObject({
    state: "queued",
    output: { stdout: "all\n", cursor: "9.0" },
  });
  const lookup = { operationId: String(first.operationId) } as Args;
  expect(
    await ops.call(caller, "get_operation", { ...lookup, outputCursor: "4.0" }),
  ).toMatchObject({ output: { stdout: "new\n" } });
  finish();
  await vi.advanceTimersByTimeAsync(1);
  // 끝난 뒤에는 결과가 있다 — 이어 읽던 에이전트에게만 남은 출력을 준다.
  expect(await ops.call(caller, "get_operation", lookup)).not.toHaveProperty("output");
  expect(
    await ops.call(caller, "get_operation", { ...lookup, outputCursor: "9.0" }),
  ).toMatchObject({ state: "succeeded", output: { stdout: "new\n" }, stdout: "all\nnew\n" });
  expect(reads).toEqual([undefined, "4.0", "9.0"]);
  expect(() =>
    validate("cancel_operation", { ...lookup, outputCursor: "1.0" }),
  ).toThrow("invalid_arguments");
});
it("ends a timed-out command as failed only when it is known to have stopped", async () => {
  const { ops, backend } = setup();
  backend.run.mockRejectedValueOnce(new Fault("timeout", { stopped: true }));
  expect(await ops.call(caller, "run_command", args)).toMatchObject({
    state: "failed",
    reason: "timeout",
  });
  backend.run.mockRejectedValueOnce(new Fault("timeout", {}));
  expect(
    await ops.call(caller, "run_command", { ...args, requestId: "2" }),
  ).toMatchObject({ state: "unknown", reason: "timeout" });
});
it("keeps a request that host permissions refuse as a failed job without running it, and answers the same retry the same way", async () => {
  const { ops, backend } = setup();
  const admit = vi.fn((_name: string, a: Args) => {
    if (a.hostId === "h")
      throw new Fault("host_blocked", { message: "blocked", nextStep: "ask the user" });
  });
  const refusing = new Operations(path.join(roots[roots.length - 1]!, "journal2"), {
    ...backend,
    admit,
  });
  const answer = await refusing.call(caller, "run_command", args);
  expect(answer).toMatchObject({
    state: "failed",
    reason: "host_blocked",
    message: "blocked",
    nextStep: "ask the user",
  });
  expect(backend.run).not.toHaveBeenCalled();
  // 활동에 보이게 작업 표에 남는다.
  expect([...refusing.jobs.values()]).toEqual([
    expect.objectContaining({ state: "failed", reason: "host_blocked" }),
  ]);
  expect(await refusing.call(caller, "run_command", args)).toMatchObject({
    operationId: answer.operationId,
    reason: "host_blocked",
  });
  expect(admit).toHaveBeenCalledOnce();
  // 권한과 상관없는 오류는 그대로 던진다.
  admit.mockImplementation(() => {
    throw new Error("boom");
  });
  await expect(
    refusing.call(caller, "run_command", { ...args, requestId: "2" }),
  ).rejects.toThrow("boom");
});
