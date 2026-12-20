import { it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Fault, Operations, type Args, type Job, validate } from "./operations";
const caller = { program: "p", account: "a", owner: "one", valid: () => true };
const args = { hostId: "h", command: "private text", requestId: "1" } as Args;
const roots: string[] = [];
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "operations-"));
  roots.push(dir);
  const file = path.join(dir, "journal");
  const backend = {
    run: vi.fn(async (_j: Job) => ({ stdout: "private result" })),
    audit: vi.fn(),
    describe: () => ({ label: "host", stamp: "v1" }),
  };
  return { ops: new Operations(file, backend), backend, file };
}
afterEach(() => {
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
  expect(backend.audit).toHaveBeenCalledTimes(2);
  expect(fs.readFileSync(file, "utf8")).not.toContain("private");
  await expect(
    ops.call(caller, "run_command", { ...args, hostId: "other" }),
  ).rejects.toThrow("request_conflict");
  expect(
    await new Operations(file, backend).call(caller, "run_command", args),
  ).toMatchObject({ state: "succeeded", reason: "result_expired" });
  expect(backend.run).toHaveBeenCalledOnce();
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
  ])
    expect(() => validate("run_command", { ...args, ...a } as Args)).toThrow();
  expect(() =>
    validate("download_file", {
      hostId: "h",
      requestId: "r",
      remotePath: "/a",
      localPath: "relative",
    } as Args),
  ).toThrow();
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
it("never reruns a command when audit delivery fails or its result expires", async () => {
  vi.useFakeTimers();
  const { ops, backend } = setup();
  backend.audit.mockImplementation(() => {
    throw Error("queue unavailable");
  });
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
