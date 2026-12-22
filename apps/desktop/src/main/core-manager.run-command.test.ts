import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { CoreEvent, CoreRequest } from "@shared";
import { encodeControlFrame } from "./core-framing";

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    getAppPath: () => "/tmp/dolssh",
    isPackaged: false,
  },
  BrowserWindow: class {},
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    existsSync: vi.fn(() => true),
  };
});

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

import { CoreManager } from "./core-manager";

function createFakeCore() {
  const writes: Buffer[] = [];
  const stream = () =>
    Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  const child = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), {
      writable: true,
      destroyed: false,
      write: vi.fn((chunk: Uint8Array) => {
        writes.push(Buffer.from(chunk));
        return true;
      }),
      end: vi.fn(),
    }),
    stdout: stream(),
    stderr: stream(),
    kill: vi.fn(),
    exitCode: null,
    killed: false,
  });
  spawnMock.mockReturnValue(child);
  return {
    async request() {
      for (let attempt = 0; attempt < 10 && !writes.length; attempt += 1)
        await Promise.resolve();
      const metadataLength = writes[0].readUInt32BE(1);
      return JSON.parse(
        writes[0].subarray(9, 9 + metadataLength).toString("utf8"),
      ) as CoreRequest<Record<string, unknown>>;
    },
    emit(event: CoreEvent<Record<string, unknown>>) {
      child.stdout.emit("data", encodeControlFrame(event));
    },
  };
}

async function runWith(payload: Record<string, unknown>) {
  const core = createFakeCore();
  const manager = new CoreManager();
  const result = manager.runCommand("session-1", "cat big");
  const request = await core.request();
  expect(request).toMatchObject({
    type: "runCommand",
    sessionId: "session-1",
    payload: { command: "cat big" },
  });
  core.emit({
    type: "runCommandResult",
    requestId: request.id,
    sessionId: "session-1",
    payload,
  });
  return result;
}

describe("CoreManager.runCommand", () => {
  it("passes the tail, byte count and flag of each stream the core cut", async () => {
    await expect(
      runWith({
        stdout: "head",
        stderr: "complete",
        exitCode: 2,
        truncated: true,
        stdoutTruncated: true,
        stdoutTail: "the end\n",
        stdoutBytes: 16 * 1024 * 1024,
      }),
    ).resolves.toStrictEqual({
      stdout: "head",
      stderr: "complete",
      exitCode: 2,
      truncated: true,
      stdoutTruncated: true,
      stdoutTail: "the end\n",
      stdoutBytes: 16 * 1024 * 1024,
    });
  });

  it("keeps the old shape for an older core that sends no stream detail", async () => {
    // 옛 코어는 새 필드를 보내지 않는다 — 결과에도 없어야 MCP 가 옛 방식(길이 짐작)으로 돌아간다.
    await expect(
      runWith({ stdout: "a", stderr: "", exitCode: 0, truncated: true }),
    ).resolves.toStrictEqual({
      stdout: "a",
      stderr: "",
      exitCode: 0,
      truncated: true,
    });
  });

  it("drops stream detail that is malformed or not marked as cut", async () => {
    await expect(
      runWith({
        stdout: "a",
        stderr: "b",
        exitCode: 0,
        truncated: true,
        // 표시 없는 스트림의 끝부분은 옮기지 않는다.
        stdoutTail: "ignored",
        stdoutBytes: 10,
        stderrTruncated: true,
        stderrTail: 5,
        stderrBytes: "300000",
      }),
    ).resolves.toStrictEqual({
      stdout: "a",
      stderr: "b",
      exitCode: 0,
      truncated: true,
      stderrTruncated: true,
    });
  });

  it("asks the core for root only when sudo is set, and keeps what sudo said on failure", async () => {
    const core = createFakeCore();
    const manager = new CoreManager();
    const result = manager.runCommand("session-1", "systemctl restart app", {
      sudo: true,
    });
    const request = await core.request();
    expect(request.payload).toStrictEqual({
      command: "systemctl restart app",
      timeoutMs: expect.any(Number),
      sudo: true,
    });
    core.emit({
      type: "runCommandResult",
      requestId: request.id,
      sessionId: "session-1",
      payload: {
        stdout: "",
        stderr: "sudo: a password is required\n",
        exitCode: -1,
        error: "sudo password unavailable",
      },
    });
    await expect(result).rejects.toMatchObject({
      message: "sudo password unavailable",
      stderr: "sudo: a password is required\n",
    });
  });

  it("does not send sudo for an ordinary command", async () => {
    const core = createFakeCore();
    const manager = new CoreManager();
    void manager.runCommand("session-1", "id").catch(() => {});
    expect((await core.request()).payload).not.toHaveProperty("sudo");
  });
});
