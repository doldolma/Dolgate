import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ActivityLogRecord,
  CoreEvent,
  CoreRequest,
  SftpLifecycleLogMetadata,
} from "@shared";
import { ipcChannels } from "../common/ipc-channels";
import { encodeControlFrame } from "./core-framing";

const { appGetPathMock, existsSyncMock, spawnMock, writeFileSyncMock } =
  vi.hoisted(() => ({
    appGetPathMock: vi.fn(() => "/tmp/dolgate-test-user-data"),
    existsSyncMock: vi.fn(() => true),
    spawnMock: vi.fn(),
    writeFileSyncMock: vi.fn(),
  }));

vi.mock("electron", () => ({
  app: {
    getAppPath: () => "/tmp/dolssh",
    getPath: appGetPathMock,
    isPackaged: false,
  },
  BrowserWindow: class {},
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    existsSync: existsSyncMock,
    writeFileSync: writeFileSyncMock,
  };
});

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

import {
  CoreManager,
  coreErrorCodesOf,
  jumpDepthOfCoreError,
} from "./core-manager";

function decodeControlFrame(
  buffer: Buffer,
): CoreRequest<Record<string, unknown>> {
  const metadataLength = buffer.readUInt32BE(1);
  return JSON.parse(
    buffer.subarray(9, 9 + metadataLength).toString("utf8"),
  ) as CoreRequest<Record<string, unknown>>;
}

function createFakeWindow(webContentsId = 1) {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const listeners = new Map<string, () => void>();
  return {
    sent,
    window: {
      on: vi.fn((event: string, listener: () => void) => {
        listeners.set(event, listener);
      }),
      isDestroyed: vi.fn(() => false),
      webContents: {
        id: webContentsId,
        send: vi.fn((channel: string, payload: unknown) => {
          sent.push({ channel, payload });
        }),
      },
    },
    close: () => listeners.get("closed")?.(),
  };
}

function createFakeChildProcess() {
  const stdout = new EventEmitter() as EventEmitter & {
    setEncoding: ReturnType<typeof vi.fn>;
  };
  const stderr = new EventEmitter() as EventEmitter & {
    setEncoding: ReturnType<typeof vi.fn>;
  };
  stdout.setEncoding = vi.fn();
  stderr.setEncoding = vi.fn();

  const writes: Buffer[] = [];
  const child = new EventEmitter() as EventEmitter & {
    stdin: {
      writable: boolean;
      destroyed: boolean;
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    };
    stdout: typeof stdout;
    stderr: typeof stderr;
    kill: ReturnType<typeof vi.fn>;
    exitCode: number | null;
    killed: boolean;
  };

  // 실제 stdin 과 같은 성질을 준다 — 종료는 stdin 을 먼저 닫고, 코어 매니저는 그것을 보고
  // 프레임 보내기를 멈춘다(writableCoreStdin).
  child.stdin = Object.assign(new EventEmitter(), {
    writable: true,
    destroyed: false,
    write: vi.fn((chunk: Uint8Array) => {
      // 닫힌 뒤의 쓰기는 실제 스트림처럼 던진다. 조용히 받아 주면 "종료 중에는 안 보낸다" 를
      // 테스트가 통과시켜 버린다(실기기에서 터진 그 오류를 못 잡는다).
      if (!child.stdin.writable) {
        const error = new Error("write after end") as Error & { code?: string };
        error.code = "ERR_STREAM_WRITE_AFTER_END";
        throw error;
      }
      writes.push(Buffer.from(chunk));
      return true;
    }),
    end: vi.fn(() => {
      child.stdin.writable = false;
    }),
  });
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = vi.fn((signal?: NodeJS.Signals) => {
    child.killed = true;
    child.emit("exit", 0, signal ?? null);
    return true;
  });
  child.exitCode = null;
  child.killed = false;

  return {
    child,
    writes,
    emitControl(event: CoreEvent<Record<string, unknown>>) {
      child.stdout.emit("data", encodeControlFrame(event));
    },
  };
}

function getTransferEventPayloads(sent: Array<{ channel: string; payload: unknown }>) {
  return sent
    .filter((entry) => entry.channel === ipcChannels.sftp.transferEvent)
    .map(
      (entry) =>
        entry.payload as {
          job: {
            id: string;
            status: string;
            bytesCompleted?: number;
            errorCode?: string;
            errorOperation?: string;
            errorPath?: string;
            errorItemName?: string;
            errorMessage?: string;
            detailMessage?: string;
          };
        },
    );
}

function getSftpLifecycleLogs(records: ActivityLogRecord[]) {
  return records.filter((record) => record.kind === "sftp-lifecycle");
}

async function resolveNextSftpRequest(
  fakeProcess: ReturnType<typeof createFakeChildProcess>,
  writeIndex: number,
  type: CoreEvent<Record<string, unknown>>["type"],
  payload: Record<string, unknown> = {},
): Promise<CoreRequest<Record<string, unknown>>> {
  await waitForWriteCount(fakeProcess.writes, writeIndex + 1);
  const request = decodeControlFrame(fakeProcess.writes[writeIndex]);
  fakeProcess.emitControl({
    type,
    requestId: request.id,
    endpointId: request.endpointId,
    payload,
  });
  return request;
}

function expectSerializedNotToContain(value: unknown, secrets: string[]) {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) {
    expect(serialized).not.toContain(secret);
  }
}

function getLatestPartialCleanupQueueWrite() {
  const call = [...writeFileSyncMock.mock.calls]
    .reverse()
    .find(([filePath]) => String(filePath).endsWith("sftp-partial-cleanup.json"));
  expect(call).toBeTruthy();
  return JSON.parse(String(call?.[1])) as Array<Record<string, unknown>>;
}

async function waitForWriteCount(
  writes: Buffer[],
  expectedCount: number,
): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (writes.length >= expectedCount) {
      return;
    }
    await Promise.resolve();
  }
}

describe("CoreManager SFTP sessions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    appGetPathMock.mockReturnValue("/tmp/dolgate-test-user-data");
    existsSyncMock.mockReturnValue(true);
  });

  it("uses the caller-provided endpoint id for sftpConnect", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);

    const manager = new CoreManager();
    const connectPromise = manager.sftpConnect({
      endpointId: "endpoint-123",
      host: "warpgate.example.com",
      port: 2222,
      username: "example.user:prod-db",
      authType: "keyboardInteractive",
      trustedHostKeyBase64: "AAAATEST",
      hostId: "host-1",
      title: "Warpgate Prod",
    });

    await waitForWriteCount(fakeProcess.writes, 1);

    const request = decodeControlFrame(fakeProcess.writes[0]);
    expect(request.type).toBe("sftpConnect");
    expect(request.endpointId).toBe("endpoint-123");
    expect(request.payload).toMatchObject({
      host: "warpgate.example.com",
      port: 2222,
      username: "example.user:prod-db",
      authType: "keyboardInteractive",
    });

    fakeProcess.emitControl({
      type: "sftpConnected",
      requestId: request.id,
      endpointId: "endpoint-123",
      payload: {
        path: "/home/example.user",
      },
    });

    await expect(connectPromise).resolves.toMatchObject({
      id: "endpoint-123",
      hostId: "host-1",
      title: "Warpgate Prod",
      path: "/home/example.user",
    });
  });

  it("records SFTP connect and disconnect as a single lifecycle log row", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const appendedLogs: unknown[] = [];
    const upsertedLogs: ActivityLogRecord[] = [];

    const manager = new CoreManager(
      (entry) => {
        appendedLogs.push(entry);
      },
      (record) => {
        upsertedLogs.push(record);
      },
    );

    const connectPromise = manager.sftpConnect({
      endpointId: "endpoint-lifecycle",
      host: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "password",
      password: "ssh-login-secret",
      trustedHostKeyBase64: "AAAATEST",
      hostId: "host-lifecycle",
      title: "Prod SFTP",
    });

    await resolveNextSftpRequest(fakeProcess, 0, "sftpConnected", {
      path: "/home/ubuntu",
    });
    await connectPromise;

    const disconnectPromise = manager.sftpDisconnect("endpoint-lifecycle");
    await resolveNextSftpRequest(fakeProcess, 1, "sftpDisconnected");
    await disconnectPromise;

    const lifecycleLogs = getSftpLifecycleLogs(upsertedLogs);
    expect(appendedLogs).toEqual([]);
    expect(lifecycleLogs.length).toBeGreaterThanOrEqual(3);
    expect(new Set(lifecycleLogs.map((record) => record.id))).toEqual(
      new Set(["sftp:endpoint-lifecycle"]),
    );
    const finalMetadata = lifecycleLogs.at(-1)
      ?.metadata as unknown as SftpLifecycleLogMetadata;
    expect(finalMetadata).toMatchObject({
      endpointId: "endpoint-lifecycle",
      hostId: "host-lifecycle",
      hostLabel: "Prod SFTP",
      title: "Prod SFTP",
      status: "closed",
      uploadedCount: 0,
      downloadedCount: 0,
      errorCount: 0,
      visitedPathCount: 1,
      lastPath: "/home/ubuntu",
    });
    expect(finalMetadata.connectedAt).toBeTruthy();
    expect(finalMetadata.endedAt).toBeTruthy();
  });

  it("summarizes SFTP operations and transfers in the lifecycle log", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const upsertedLogs: ActivityLogRecord[] = [];

    const manager = new CoreManager(
      undefined,
      (record) => {
        upsertedLogs.push(record);
      },
    );

    const connectPromise = manager.sftpConnect({
      endpointId: "endpoint-summary",
      host: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "password",
      password: "ssh-login-secret",
      trustedHostKeyBase64: "AAAATEST",
      hostId: "host-summary",
      title: "Summary Host",
    });
    await resolveNextSftpRequest(fakeProcess, 0, "sftpConnected", {
      path: "/home/ubuntu",
    });
    await connectPromise;

    const listPromise = manager.sftpList({
      endpointId: "endpoint-summary",
      path: "/srv",
    });
    await resolveNextSftpRequest(fakeProcess, 1, "sftpListed", {
      path: "/srv",
      entries: [],
    });
    await listPromise;

    const mkdirPromise = manager.sftpMkdir({
      endpointId: "endpoint-summary",
      path: "/srv",
      name: "logs",
    });
    await resolveNextSftpRequest(fakeProcess, 2, "sftpAck");
    await mkdirPromise;

    const renamePromise = manager.sftpRename({
      endpointId: "endpoint-summary",
      path: "/srv/old.txt",
      nextName: "new.txt",
    });
    await resolveNextSftpRequest(fakeProcess, 3, "sftpAck");
    await renamePromise;

    const chmodPromise = manager.sftpChmod({
      endpointId: "endpoint-summary",
      path: "/srv/app.txt",
      mode: 0o644,
    });
    await resolveNextSftpRequest(fakeProcess, 4, "sftpAck");
    await chmodPromise;

    const chownPromise = manager.sftpChown({
      endpointId: "endpoint-summary",
      path: "/srv/app.txt",
      owner: "ubuntu",
      group: "ubuntu",
    });
    await resolveNextSftpRequest(fakeProcess, 5, "sftpAck");
    await chownPromise;

    const deletePromise = manager.sftpDelete({
      endpointId: "endpoint-summary",
      paths: ["/srv/a.txt", "/srv/b.txt"],
    });
    await resolveNextSftpRequest(fakeProcess, 6, "sftpAck");
    await deletePromise;

    const uploadJob = await manager.startSftpTransfer({
      source: { kind: "local", path: "/Users/tester" },
      target: { kind: "remote", endpointId: "endpoint-summary", path: "/srv" },
      items: [
        { name: "a.txt", path: "/Users/tester/a.txt", isDirectory: false, size: 100 },
        { name: "b.txt", path: "/Users/tester/b.txt", isDirectory: false, size: 200 },
      ],
      conflictResolution: "overwrite",
    });
    fakeProcess.emitControl({
      type: "sftpTransferCompleted",
      jobId: uploadJob.id,
      payload: {
        bytesTotal: 300,
        bytesCompleted: 300,
        completedItemCount: 2,
      },
    });

    const downloadJob = await manager.startSftpTransfer({
      source: { kind: "remote", endpointId: "endpoint-summary", path: "/srv" },
      target: { kind: "local", path: "/Users/tester/Downloads" },
      items: [
        { name: "remote.log", path: "/srv/remote.log", isDirectory: false, size: 400 },
      ],
      conflictResolution: "overwrite",
    });
    fakeProcess.emitControl({
      type: "sftpTransferCompleted",
      jobId: downloadJob.id,
      payload: {
        bytesTotal: 400,
        bytesCompleted: 400,
        completedItemCount: 1,
      },
    });

    const copyJob = await manager.startSftpTransfer({
      source: { kind: "remote", endpointId: "endpoint-summary", path: "/srv" },
      target: { kind: "remote", endpointId: "endpoint-summary", path: "/srv/copy" },
      items: [
        { name: "remote.log", path: "/srv/remote.log", isDirectory: false, size: 50 },
      ],
      conflictResolution: "overwrite",
    });
    fakeProcess.emitControl({
      type: "sftpTransferCompleted",
      jobId: copyJob.id,
      payload: {
        bytesTotal: 50,
        bytesCompleted: 50,
        completedItemCount: 1,
      },
    });

    const failedJob = await manager.startSftpTransfer({
      source: { kind: "local", path: "/Users/tester" },
      target: { kind: "remote", endpointId: "endpoint-summary", path: "/root" },
      items: [
        { name: "denied.txt", path: "/Users/tester/denied.txt", isDirectory: false, size: 10 },
      ],
      conflictResolution: "overwrite",
    });
    fakeProcess.emitControl({
      type: "sftpTransferFailed",
      jobId: failedJob.id,
      payload: {
        message: "permission denied",
        errorCode: "permission_denied",
        errorOperation: "target_create",
      },
    });

    const finalLog = getSftpLifecycleLogs(upsertedLogs).at(-1);
    expect(finalLog?.level).toBe("error");
    expect(finalLog?.metadata).toMatchObject({
      endpointId: "endpoint-summary",
      status: "connected",
      uploadedCount: 2,
      uploadedBytes: 300,
      downloadedCount: 1,
      downloadedBytes: 400,
      remoteCopyCount: 1,
      remoteCopyBytes: 50,
      mkdirCount: 1,
      renameCount: 1,
      chmodCount: 1,
      chownCount: 1,
      deleteCount: 2,
      errorCount: 1,
      visitedPathCount: 6,
      lastPath: "/srv/a.txt",
    });
  });

  it("broadcasts endpoint-scoped interactive auth events to renderer listeners", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);

    const manager = new CoreManager();
    const fakeWindow = createFakeWindow();
    const events: CoreEvent<Record<string, unknown>>[] = [];
    manager.registerWindow(fakeWindow.window as never);
    manager.setTerminalEventHandler((event) => {
      events.push(event);
    });

    await manager.start();

    fakeProcess.emitControl({
      type: "keyboardInteractiveChallenge",
      endpointId: "endpoint-123",
      payload: {
        challengeId: "challenge-1",
        attempt: 1,
        instruction: "approve",
        prompts: [],
      },
    });

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "keyboardInteractiveChallenge",
        endpointId: "endpoint-123",
      }),
    );
    expect(fakeWindow.sent).toContainEqual(
      expect.objectContaining({
        channel: ipcChannels.ssh.event,
        payload: expect.objectContaining({
          type: "keyboardInteractiveChallenge",
          endpointId: "endpoint-123",
        }),
      }),
    );
  });

  it("routes endpoint-scoped keyboardInteractive responses through the endpoint id", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);

    const manager = new CoreManager();
    await manager.respondKeyboardInteractive({
      endpointId: "endpoint-123",
      challengeId: "challenge-1",
      responses: ["ABCD-1234"],
    });

    const request = decodeControlFrame(fakeProcess.writes[0]);
    expect(request.type).toBe("keyboardInteractiveRespond");
    expect(request.endpointId).toBe("endpoint-123");
    expect(request.sessionId).toBeUndefined();
    expect(request.payload).toMatchObject({
      challengeId: "challenge-1",
      responses: ["ABCD-1234"],
    });
  });

  // 이 표시를 빠뜨리면 코어가 채울 칸을 몰라서, 화면이 비워 둔 그 칸이 빈 비밀번호로 서버에
  // 나간다. keyboard-interactive 는 방식당 한 번만 시도되므로 그 자리에서 인증이 끝난다
  // ("no supported methods remain") — 실기기에서 OTP 서버가 그렇게 깨졌다.
  it("forwards the stored-password slots so the core knows which prompt to fill", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);

    const manager = new CoreManager();
    await manager.respondKeyboardInteractive({
      sessionId: "session-1",
      challengeId: "challenge-1",
      responses: [""],
      storedPasswordIndexes: [0],
    });

    const request = decodeControlFrame(fakeProcess.writes[0]);
    expect(request.payload).toMatchObject({
      challengeId: "challenge-1",
      responses: [""],
      storedPasswordIndexes: [0],
    });
  });

  it("routes owned SFTP lifecycle and transfer events only to their window", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);

    const manager = new CoreManager();
    const windowA = createFakeWindow(11);
    const windowB = createFakeWindow(22);
    manager.registerWindow(windowA.window as never);
    manager.registerWindow(windowB.window as never);
    manager.registerSftpEndpointOwner("endpoint-a", 11);

    const job = await manager.runWithSessionOwner(11, () =>
      manager.startSftpTransfer({
        source: { kind: "local", path: "/tmp/local" },
        target: {
          kind: "remote",
          endpointId: "endpoint-a",
          path: "/tmp/remote",
        },
        items: [
          {
            name: "owned.bin",
            path: "/tmp/local/owned.bin",
            isDirectory: false,
            size: 1024,
          },
        ],
        conflictResolution: "overwrite",
      }),
    );

    expect(getTransferEventPayloads(windowA.sent)).toHaveLength(1);
    expect(getTransferEventPayloads(windowB.sent)).toHaveLength(0);

    windowA.sent.length = 0;
    windowB.sent.length = 0;
    fakeProcess.emitControl({
      type: "sftpTransferProgress",
      jobId: job.id,
      payload: {
        bytesTotal: 1024,
        bytesCompleted: 256,
      },
    });
    fakeProcess.emitControl({
      type: "keyboardInteractiveChallenge",
      endpointId: "endpoint-a",
      payload: {
        challengeId: "challenge-a",
        attempt: 1,
        instruction: "approve",
        prompts: [],
      },
    });
    manager.sendSftpConnectionProgressToOwner("endpoint-a", {
      endpointId: "endpoint-a",
      hostId: "host-a",
      stage: "connecting-sftp",
      message: "connecting",
    });

    expect(getTransferEventPayloads(windowA.sent)).toHaveLength(1);
    expect(getTransferEventPayloads(windowB.sent)).toHaveLength(0);
    expect(windowA.sent).toContainEqual(
      expect.objectContaining({
        channel: ipcChannels.ssh.event,
        payload: expect.objectContaining({ endpointId: "endpoint-a" }),
      }),
    );
    expect(windowB.sent).not.toContainEqual(
      expect.objectContaining({ channel: ipcChannels.ssh.event }),
    );
    expect(windowA.sent).toContainEqual(
      expect.objectContaining({
        channel: ipcChannels.sftp.connectionProgress,
      }),
    );
    expect(windowB.sent).not.toContainEqual(
      expect.objectContaining({
        channel: ipcChannels.sftp.connectionProgress,
      }),
    );
    expect(() => manager.assertSftpEndpointOwner("endpoint-a", 22)).toThrow(
      "이 창에 속한 SFTP 연결이 아닙니다.",
    );
    expect(() => manager.assertSftpTransferOwner(job.id, 22)).toThrow(
      "이 창에 속한 파일 전송이 아닙니다.",
    );
  });

  it("cancels only the SFTP transfers owned by a closing window", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);

    const manager = new CoreManager();
    const windowA = createFakeWindow(11);
    const windowB = createFakeWindow(22);
    manager.registerWindow(windowA.window as never);
    manager.registerWindow(windowB.window as never);
    manager.registerSftpEndpointOwner("endpoint-a", 11);

    const createTransfer = (name: string) => ({
      source: { kind: "local" as const, path: "/tmp/local" },
      target: { kind: "local" as const, path: "/tmp/target" },
      items: [
        {
          name,
          path: `/tmp/local/${name}`,
          isDirectory: false,
          size: 1024,
        },
      ],
      conflictResolution: "overwrite" as const,
    });
    const jobA = await manager.runWithSessionOwner(11, () =>
      manager.startSftpTransfer(createTransfer("window-a.bin")),
    );
    const jobB = await manager.runWithSessionOwner(22, () =>
      manager.startSftpTransfer(createTransfer("window-b.bin")),
    );
    windowB.sent.length = 0;

    windowA.close();
    await waitForWriteCount(fakeProcess.writes, 3);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        manager.assertSftpEndpointOwner("endpoint-a", 11);
      } catch {
        break;
      }
      await Promise.resolve();
    }

    const cancelRequest = decodeControlFrame(fakeProcess.writes[2]);
    expect(cancelRequest.type).toBe("sftpTransferCancel");
    expect(cancelRequest.jobId).toBe(jobA.id);
    expect(windowB.sent).toHaveLength(0);
    expect(() => manager.assertSftpTransferOwner(jobB.id, 22)).not.toThrow();
    expect(() => manager.assertSftpEndpointOwner("endpoint-a", 11)).toThrow(
      "이 창에 속한 SFTP 연결이 아닙니다.",
    );
  });

  it("broadcasts cancelling immediately and preserves it across progress updates", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);

    const manager = new CoreManager();
    const fakeWindow = createFakeWindow();
    manager.registerWindow(fakeWindow.window as never);

    const job = await manager.startSftpTransfer({
      source: { kind: "local", path: "/tmp/local" },
      target: { kind: "remote", endpointId: "endpoint-1", path: "/tmp/remote" },
      items: [
        {
          name: "large.bin",
          path: "/tmp/local/large.bin",
          isDirectory: false,
          size: 1024,
        },
      ],
      conflictResolution: "overwrite",
    });

    fakeWindow.sent.length = 0;
    await manager.cancelSftpTransfer(job.id);

    const transferEventsAfterCancel = getTransferEventPayloads(fakeWindow.sent);
    expect(transferEventsAfterCancel.at(-1)?.job).toMatchObject({
      id: job.id,
      status: "cancelling",
    });

    const cancelRequest = decodeControlFrame(fakeProcess.writes.at(-1) as Buffer);
    expect(cancelRequest.type).toBe("sftpTransferCancel");
    expect(cancelRequest.jobId).toBe(job.id);

    fakeProcess.emitControl({
      type: "sftpTransferProgress",
      jobId: job.id,
      payload: {
        bytesTotal: 1024,
        bytesCompleted: 256,
        speedBytesPerSecond: 512,
        etaSeconds: 2,
      },
    });

    const transferEventsAfterProgress = getTransferEventPayloads(fakeWindow.sent);
    expect(transferEventsAfterProgress.at(-1)?.job).toMatchObject({
      id: job.id,
      status: "cancelling",
      bytesCompleted: 256,
    });

    fakeProcess.emitControl({
      type: "sftpTransferCancelled",
      jobId: job.id,
      payload: {
        bytesTotal: 1024,
        bytesCompleted: 256,
      },
    });

    const transferEventsAfterCancelled = getTransferEventPayloads(fakeWindow.sent);
    expect(transferEventsAfterCancelled.at(-1)?.job).toMatchObject({
      id: job.id,
      status: "cancelled",
    });
  });

  it("preserves transfer failure diagnostics and normalizes permission copy", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);

    const manager = new CoreManager();
    const fakeWindow = createFakeWindow();
    manager.registerWindow(fakeWindow.window as never);

    const job = await manager.startSftpTransfer({
      source: { kind: "local", path: "/Users/tester" },
      target: { kind: "remote", endpointId: "endpoint-1", path: "/srv/app" },
      items: [
        {
          name: "secret.txt",
          path: "/Users/tester/secret.txt",
          isDirectory: false,
          size: 128,
        },
      ],
      conflictResolution: "overwrite",
    });

    fakeWindow.sent.length = 0;
    fakeProcess.emitControl({
      type: "sftpTransferFailed",
      jobId: job.id,
      payload: {
        message: 'sftp: "permission denied" (SSH_FX_PERMISSION_DENIED)',
        detailMessage: 'sftp: "permission denied" (SSH_FX_PERMISSION_DENIED)',
        errorCode: "permission_denied",
        errorOperation: "target_create",
        errorPath: "/srv/app/secret.txt",
        errorItemName: "secret.txt",
      },
    });

    const transferEvents = getTransferEventPayloads(fakeWindow.sent);
    expect(transferEvents.at(-1)?.job).toMatchObject({
      id: job.id,
      status: "failed",
      errorCode: "permission_denied",
      errorOperation: "target_create",
      errorPath: "/srv/app/secret.txt",
      errorItemName: "secret.txt",
      errorMessage: "대상 폴더에 쓸 권한이 없습니다.",
      detailMessage: 'sftp: "permission denied" (SSH_FX_PERMISSION_DENIED)',
    });
  });

  it("keeps SFTP connection and sudo secrets out of logs and runtime summaries", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const logs: unknown[] = [];
    const manager = new CoreManager((entry) => {
      logs.push(entry);
    });
    const fakeWindow = createFakeWindow();
    manager.registerWindow(fakeWindow.window as never);
    const secrets = ["ssh-login-secret", "key-passphrase-secret", "sudo-secret"];

    const connectPromise = manager.sftpConnect({
      endpointId: "endpoint-secure",
      host: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "password",
      password: "ssh-login-secret",
      passphrase: "key-passphrase-secret",
      trustedHostKeyBase64: "AAAATEST",
      hostId: "host-secure",
      title: "Prod Secure",
    });

    await waitForWriteCount(fakeProcess.writes, 1);
    const connectRequest = decodeControlFrame(fakeProcess.writes[0]);
    expect(JSON.stringify(connectRequest.payload)).toContain("ssh-login-secret");
    fakeProcess.emitControl({
      type: "sftpConnected",
      requestId: connectRequest.id,
      endpointId: "endpoint-secure",
      payload: {
        path: "/home/ubuntu",
        sudoStatus: "passwordRequired",
      },
    });
    const summary = await connectPromise;

    const chownPromise = manager.sftpChown({
      endpointId: "endpoint-secure",
      path: "/srv/app.txt",
      owner: "root",
      group: "root",
      sudoPassword: "sudo-secret",
    });
    await waitForWriteCount(fakeProcess.writes, 2);
    const chownRequest = decodeControlFrame(fakeProcess.writes[1]);
    expect(JSON.stringify(chownRequest.payload)).toContain("sudo-secret");
    fakeProcess.emitControl({
      type: "sftpAck",
      requestId: chownRequest.id,
      endpointId: "endpoint-secure",
      payload: {
        message: "path owner updated",
      },
    });
    await chownPromise;

    const job = await manager.startSftpTransfer({
      source: { kind: "local", path: "/Users/tester" },
      target: { kind: "remote", endpointId: "endpoint-secure", path: "/srv" },
      items: [
        {
          name: "app.txt",
          path: "/Users/tester/app.txt",
          isDirectory: false,
          size: 128,
        },
      ],
      conflictResolution: "overwrite",
    });
    fakeProcess.emitControl({
      type: "sftpTransferProgress",
      jobId: job.id,
      payload: {
        status: "running",
        bytesTotal: 128,
        bytesCompleted: 64,
        partialPath: "/srv/.app.txt.dolgate-partial.job-secure",
      },
    });

    const cleanupQueue = getLatestPartialCleanupQueueWrite();
    expect(cleanupQueue).toHaveLength(1);
    expect(Object.keys(cleanupQueue[0]).sort()).toEqual([
      "createdAt",
      "hostId",
      "id",
      "jobId",
      "path",
    ]);
    expect(cleanupQueue[0]).toMatchObject({
      hostId: "host-secure",
      jobId: job.id,
      path: "/srv/.app.txt.dolgate-partial.job-secure",
    });
    expectSerializedNotToContain(
      {
        summary,
        logs,
        rendererEvents: fakeWindow.sent,
        cleanupQueue,
      },
      secrets,
    );
  });

  // 연결이 끊기면 코어도 임시 파일을 지우지 못한다. 그 이름만 적어 두었다가 그 호스트에 다음에 붙을 때 지운다.
  it("removes the half-written file a lost connection left, the next time that host connects", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();
    const connect = async (endpointId: string) => {
      const connecting = manager.sftpConnect({
        endpointId,
        host: "files.example.com",
        port: 22,
        username: "ubuntu",
        authType: "password",
        trustedHostKeyBase64: "AAAATEST",
        hostId: "host-files",
        title: "Files",
      });
      await resolveNextSftpRequest(fakeProcess, fakeProcess.writes.length, "sftpConnected", {
        path: "/srv",
      });
      await connecting;
    };
    const transfer = async (last: Record<string, unknown>) => {
      const job = await manager.startSftpTransfer({
        source: { kind: "local", path: "/Users/tester" },
        target: { kind: "remote", endpointId: "endpoint-1", path: "/srv" },
        items: [{ name: "docs", path: "/Users/tester/docs", isDirectory: true, size: 0 }],
        conflictResolution: "overwrite",
      });
      for (const partialPath of ["/srv/docs/.a.partial", "/srv/docs/.b.partial"]) {
        fakeProcess.emitControl({
          type: "sftpTransferProgress",
          jobId: job.id,
          payload: { status: "running", bytesTotal: 2, bytesCompleted: 1, partialPath },
        });
      }
      fakeProcess.emitControl({ type: last.type as never, jobId: job.id, payload: last });
    };

    await connect("endpoint-1");
    await transfer({ type: "sftpTransferCompleted", status: "completed" });
    expect(getLatestPartialCleanupQueueWrite()).toEqual([]);

    await transfer({
      type: "sftpTransferFailed",
      status: "failed",
      errorCode: "connection_lost",
      partialPath: "/srv/docs/.b.partial",
    });
    expect(getLatestPartialCleanupQueueWrite()).toMatchObject([
      { hostId: "host-files", path: "/srv/docs/.b.partial" },
    ]);

    const connected = fakeProcess.writes.length + 1;
    await connect("endpoint-2");
    // 그 사이 없어졌어도 치운 것이다.
    const request = await resolveNextSftpRequest(fakeProcess, connected, "sftpError", {
      message: "file does not exist",
      errorCode: "not_found",
    });
    expect(request).toMatchObject({
      type: "sftpDelete",
      endpointId: "endpoint-2",
      payload: { paths: ["/srv/docs/.b.partial"] },
    });
    await vi.waitFor(() => expect(getLatestPartialCleanupQueueWrite()).toEqual([]));
  });

  // 코어가 실은 점프 깊이를 Error 에 붙여 둔다 — 메인이 문구를 뜯지 않고 어느 홉이 거절했는지 안다.
  // 기다리기를 그만두는 것과 코어가 그만두는 것은 다르다. 알리지 않으면 뒤늦게 붙은 연결이 시도할 때마다 하나씩 남는다.
  it("tells the core to drop an SFTP connect the app stopped waiting for", async () => {
    vi.useFakeTimers();
    try {
      const fakeProcess = createFakeChildProcess();
      spawnMock.mockReturnValue(fakeProcess.child);
      const manager = new CoreManager();
      const connecting = manager.sftpConnect({
        endpointId: "endpoint-slow",
        host: "slow.example.com",
        port: 22,
        username: "ubuntu",
        authType: "password",
        trustedHostKeyBase64: "AAAATEST",
        hostId: "host-1",
        title: "Slow",
      });
      const failed = expect(connecting).rejects.toThrow("Timed out waiting for SSH core response: sftpConnect");
      await waitForWriteCount(fakeProcess.writes, 1);
      await vi.advanceTimersByTimeAsync(8_000);
      await failed;

      expect(decodeControlFrame(fakeProcess.writes.at(-1)!)).toMatchObject({
        type: "sftpDisconnect",
        endpointId: "endpoint-slow",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the core's jump depth on a failed SFTP connect", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager(() => undefined);

    const connectPromise = manager.sftpConnect({
      endpointId: "endpoint-jump",
      host: "t.internal",
      port: 22,
      username: "app",
      authType: "password",
      password: "app-pw",
      trustedHostKeyBase64: "AAAATEST",
      hostId: "target",
      title: "Target",
    });

    await waitForWriteCount(fakeProcess.writes, 1);
    const request = decodeControlFrame(fakeProcess.writes[0]);
    fakeProcess.emitControl({
      type: "sftpError",
      requestId: request.id,
      endpointId: "endpoint-jump",
      payload: { message: "jump host: ssh: unable to authenticate", jumpDepth: 1 },
    });

    const error = await connectPromise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(jumpDepthOfCoreError(error)).toBe(1);
    expect(jumpDepthOfCoreError(new Error("ssh: unable to authenticate"))).toBe(0);
  });

  it("does not copy SFTP connection secrets into connection failure logs", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const logs: unknown[] = [];
    const manager = new CoreManager((entry) => {
      logs.push(entry);
    });
    const secrets = ["ssh-login-secret", "key-passphrase-secret"];

    const connectPromise = manager.sftpConnect({
      endpointId: "endpoint-failed",
      host: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "privateKey",
      privateKeyPem: "PRIVATE KEY",
      passphrase: "key-passphrase-secret",
      password: "ssh-login-secret",
      trustedHostKeyBase64: "AAAATEST",
      hostId: "host-failed",
      title: "Prod Failed",
    });

    await waitForWriteCount(fakeProcess.writes, 1);
    const request = decodeControlFrame(fakeProcess.writes[0]);
    fakeProcess.emitControl({
      type: "sftpError",
      requestId: request.id,
      endpointId: "endpoint-failed",
      payload: {
        message: "authentication failed",
      },
    });

    await expect(connectPromise).rejects.toThrow("authentication failed");
    expectSerializedNotToContain(logs, secrets);
  });

  // 서버가 홈을 알려 주지 않으면 화면은 "/" 에서 시작하되, MCP 에는 그것을 홈이라고 하지 않는다.
  it("remembers the SFTP home only when the server resolved it", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();
    const connect = async (
      endpointId: string,
      writeIndex: number,
      payload: Record<string, unknown>,
    ) => {
      const pending = manager.sftpConnect({
        endpointId,
        host: "nas.local",
        port: 22,
        username: "me",
        authType: "password",
        password: "pw",
        trustedHostKeyBase64: "AAAATEST",
        hostId: "nas",
        title: "nas",
      });
      await resolveNextSftpRequest(
        fakeProcess,
        writeIndex,
        "sftpConnected",
        payload,
      );
      return pending;
    };

    await expect(
      connect("unresolved", 0, { path: "/", homeResolved: false }),
    ).resolves.toMatchObject({ path: "/" });
    expect(manager.sftpHome("unresolved")).toBeUndefined();
    await connect("chroot", 1, { path: "/", homeResolved: true });
    expect(manager.sftpHome("chroot")).toBe("/");
    // 옛 코어는 homeResolved 를 보내지 않는다 — 예전처럼 path 를 홈으로 본다.
    await connect("old-core", 2, { path: "/home/me" });
    expect(manager.sftpHome("old-core")).toBe("/home/me");

    const disconnect = manager.sftpDisconnect("chroot");
    await resolveNextSftpRequest(fakeProcess, 3, "sftpDisconnected");
    await disconnect;
    expect(manager.sftpHome("chroot")).toBeUndefined();
  });

  it("keeps the core's error code on a failed listing", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();

    const listing = manager.sftpList({
      endpointId: "endpoint-1",
      path: "/srv/timeout",
    });
    await waitForWriteCount(fakeProcess.writes, 1);
    const request = decodeControlFrame(fakeProcess.writes[0]);
    fakeProcess.emitControl({
      type: "sftpError",
      requestId: request.id,
      endpointId: "endpoint-1",
      payload: { message: "file does not exist", errorCode: "not_found" },
    });

    const error = await listing.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("file does not exist");
    expect(coreErrorCodesOf(error)).toEqual({
      errorCode: "not_found",
      failure: undefined,
    });
    expect(coreErrorCodesOf(new Error("plain"))).toEqual({
      errorCode: undefined,
      failure: undefined,
    });
  });

  // MCP 전송은 화면용 요약 대신 코어가 준 원인(새 코드 포함)을 그대로 받는다. 화면에는 보내지 않는다.
  it("keeps the raw cause of a private transfer failure without broadcasting it", async () => {
    const fakeProcess = createFakeChildProcess();
    spawnMock.mockReturnValue(fakeProcess.child);
    const manager = new CoreManager();
    const fakeWindow = createFakeWindow();
    manager.registerWindow(fakeWindow.window as never);

    const job = await manager.startSftpTransfer(
      {
        source: { kind: "local", path: "/Users/tester" },
        target: { kind: "remote", endpointId: "endpoint-1", path: "/srv" },
        items: [
          {
            name: "a.bin",
            path: "/Users/tester/a.bin",
            isDirectory: false,
            size: 0,
          },
        ],
        conflictResolution: "skip",
      },
      true,
    );
    await waitForWriteCount(fakeProcess.writes, 1);
    expect(decodeControlFrame(fakeProcess.writes[0]).payload).toMatchObject({
      conflictResolution: "exclusive",
    });
    fakeWindow.sent.length = 0;
    fakeProcess.emitControl({
      type: "sftpTransferFailed",
      jobId: job.id,
      payload: {
        message: "write /srv/.a.bin.dolgate-partial.1: no space left on device",
        detailMessage: "write /srv/.a.bin.dolgate-partial.1: no space left on device",
        errorCode: "no_space",
        errorOperation: "target_write",
        errorPath: "/srv/.a.bin.dolgate-partial.1",
      },
    });

    expect(manager.readPrivateTransfer(job.id)).toMatchObject({ status: "failed" });
    // 화면의 TransferJob 은 아는 코드만 갖는다(문구는 그대로).
    expect(manager.readPrivateTransfer(job.id)?.errorCode).toBeUndefined();
    expect(manager.privateTransferFailure(job.id)).toEqual({
      code: "no_space",
      operation: "target_write",
      path: "/srv/.a.bin.dolgate-partial.1",
      message: "write /srv/.a.bin.dolgate-partial.1: no space left on device",
    });
    expect(getTransferEventPayloads(fakeWindow.sent)).toEqual([]);
    manager.releasePrivateTransfer(job.id);
    expect(manager.privateTransferFailure(job.id)).toBeUndefined();
    expect(manager.readPrivateTransfer(job.id)).toBeUndefined();
  });
});
