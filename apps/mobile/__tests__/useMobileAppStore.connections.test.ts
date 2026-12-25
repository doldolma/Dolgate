/**
 * 붙는 중이거나 옮기는 중에 서버가 답하지 않거나, 여러 서버가 한꺼번에 물을 때.
 *
 * 실제로 겪은 것: 처음 보는 서버 여러 곳에 함께 붙으면 마지막 하나만 묻고 나머지는 끝없이 "연결 중"이었고, 붙는 중인 탭을 닫아도
 * 연결은 뒤에서 이어졌고, 서버가 멈추면 전송을 멈출 길이 없었다. 엔진은 jest.setup.js 의 가짜 네이티브 모듈이다.
 */
import { Buffer } from "buffer";
import { DeviceEventEmitter, NativeModules } from "react-native";
import { act } from "react-test-renderer";
import type {
  AuthState,
  FileEntry,
  LoadedManagedSecretPayload,
  MobileSftpTransferRecord,
  SshHostRecord,
} from "@dolssh/shared-core";
import {
  createDefaultMobileSettings,
  createDefaultSyncStatus,
} from "../src/lib/mobile";
import {
  resetReportedTerminalGridForTests,
  setReportedTerminalGrid,
} from "../src/lib/terminal-size";
import {
  resetMobileStoreRuntimeForTests,
  useMobileAppStore,
} from "../src/store/useMobileAppStore";

jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => null),
  removeItem: jest.fn(async () => null),
  clear: jest.fn(async () => null),
}));
jest.mock("react-native-keychain", () => ({
  ACCESSIBLE: {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: "WHEN_UNLOCKED_THIS_DEVICE_ONLY",
  },
  getGenericPassword: jest.fn(async () => null),
  setGenericPassword: jest.fn(async () => true),
  resetGenericPassword: jest.fn(async () => true),
}));
jest.mock("../src/lib/mobile-file-transfer", () => ({
  pickUploadFile: jest.fn(),
  pickDownloadDestination: jest.fn(),
  pickDownloadDirectory: jest.fn(),
  createDownloadDirectory: jest.fn(),
  createDownloadFile: jest.fn(),
  writeDownloadChunk: jest.fn(),
  finalizeDownloadDestination: jest.fn(),
  deleteDownloadDestination: jest.fn(),
  readLocalFileChunk: jest.fn(),
}));

const engine = NativeModules.GoSshEngineModule as Record<string, jest.Mock>;
const files = jest.requireMock("../src/lib/mobile-file-transfer") as Record<
  string,
  jest.Mock
>;

const AT = "2026-12-25T00:00:00.000Z";
const CHUNK = 256 * 1024;

const store = () => useMobileAppStore.getState();

async function flush(rounds = 60): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

const signedIn: AuthState = {
  status: "authenticated",
  session: {
    user: { id: "user-1", email: "me@example.com" },
    tokens: {
      accessToken: "access",
      refreshToken: "refresh",
      expiresInSeconds: 900,
    },
    vaultBootstrap: { keyBase64: "a2V5" },
    offlineLease: {
      token: "offline",
      issuedAt: AT,
      expiresAt: "2026-12-28T00:00:00.000Z",
      verificationPublicKeyPem: "public",
    },
    syncServerTime: AT,
  },
  offline: null,
  errorMessage: null,
};

function sshHost(name: string): SshHostRecord {
  return {
    id: name,
    kind: "ssh",
    label: name,
    hostname: `${name}.example.com`,
    port: 22,
    username: "ops",
    authType: "password",
    secretRef: "secret-1",
    privateKeyPath: null,
    certificatePath: null,
    createdAt: AT,
    updatedAt: AT,
  };
}

const secret: LoadedManagedSecretPayload = {
  secretRef: "secret-1",
  label: "secret",
  password: "pw",
  updatedAt: AT,
};

function resetStore(hosts: SshHostRecord[] = []): void {
  useMobileAppStore.setState({
    hydrated: true,
    bootstrapping: false,
    authGateResolved: true,
    secureStateReady: true,
    auth: signedIn,
    settings: createDefaultMobileSettings(),
    syncStatus: createDefaultSyncStatus(),
    groups: [],
    hosts,
    awsProfiles: [],
    tailnets: [],
    knownHosts: [],
    secretMetadata: [],
    sessions: [],
    sftpSessions: [],
    sftpTransfers: [],
    sftpCopyBuffer: null,
    remoteDesktopSessions: [],
    activeSessionTabId: null,
    activeConnectionTab: null,
    connectionViews: {},
    secretsByRef: { [secret.secretRef]: secret },
    teamVaults: [],
    teamSecrets: {},
    pendingServerKeyPrompt: null,
    pendingCredentialPrompt: null,
    pendingCredentialRetry: null,
    pendingInteractiveAuthPrompt: null,
    syncOutbox: [],
    changes: [],
    syncPosition: null,
  });
}

beforeEach(async () => {
  resetMobileStoreRuntimeForTests();
  resetReportedTerminalGridForTests();
  setReportedTerminalGrid({ cols: 80, rows: 24 });
  jest.clearAllMocks();
  for (const name of [
    "connect",
    "cancelConnect",
    "respondHostKeyTrust",
    "startShell",
    "startSftp",
    "sftpList",
    "sftpReadChunk",
    "sftpWriteChunk",
    "sftpMkdir",
    "sftpRemove",
  ]) {
    engine[name].mockReset();
  }
  engine.connect.mockImplementation(async (id: string) =>
    JSON.stringify({ id }),
  );
  engine.cancelConnect.mockResolvedValue(undefined);
  engine.respondHostKeyTrust.mockResolvedValue(undefined);
  engine.startShell.mockResolvedValue({ shellId: "shell", info: "{}" });
  engine.startSftp.mockResolvedValue("sftp");
  engine.sftpList.mockResolvedValue(
    JSON.stringify({ path: "/home", entries: [] }),
  );
  engine.sftpWriteChunk.mockResolvedValue(undefined);
  engine.sftpMkdir.mockResolvedValue(undefined);
  engine.sftpRemove.mockResolvedValue(undefined);
  Object.values(files).forEach(mock => mock.mockReset());
  files.writeDownloadChunk.mockResolvedValue(undefined);
  files.deleteDownloadDestination.mockResolvedValue(undefined);
  await act(async () => resetStore());
});

afterEach(async () => {
  resetMobileStoreRuntimeForTests();
  await act(async () => resetStore());
});

// ── 처음 보는 서버 여러 곳 ─────────────────────────────────────────────────────

describe("several servers asking for trust at once", () => {
  /** 붙는 중에 키를 묻고 답을 기다린다 — 거부하면 실패한다. 답은 물음 id 별로 적어 둔다. */
  function connectAskingKeys(keyOf: (host: string) => string) {
    const answers: Record<string, boolean> = {};
    const waiting = new Map<string, (trust: boolean) => void>();
    let count = 0;
    engine.connect.mockImplementation(async (id: string, raw: string) => {
      const host = (JSON.parse(raw) as { host: string }).host.split(".")[0];
      const challengeId = `${host}-${(count += 1)}`;
      const answered = new Promise<boolean>(resolve => {
        waiting.set(challengeId, resolve);
      });
      DeviceEventEmitter.emit("GoSshEngine:connection", {
        eventJson: JSON.stringify({
          type: "hostKeyTrustChallenge",
          sessionId: id,
          payload: {
            challengeId,
            algorithm: "ssh-ed25519",
            fingerprintSha256: `SHA256:${keyOf(host)}`,
            publicKeyBase64: keyOf(host),
            mismatch: false,
          },
        }),
      });
      if (!(await answered)) {
        throw new Error("connect: trusted host key is required");
      }
      return JSON.stringify({ id });
    });
    engine.respondHostKeyTrust.mockImplementation(
      async (challengeId: string, trust: boolean) => {
        answers[challengeId] = trust;
        waiting.get(challengeId)?.(trust);
      },
    );
    return answers;
  }

  async function open(...hostIds: string[]) {
    await act(async () => {
      for (const id of hostIds) {
        void store().connectToHost(id);
        await flush();
      }
    });
  }

  const shownHost = () => store().pendingServerKeyPrompt?.hostId ?? null;
  const statusOf = (hostId: string) =>
    store().sessions.find(session => session.hostId === hostId)?.status;

  it("asks about each of them, one after another", async () => {
    const answers = connectAskingKeys(host => `key-${host}`);
    await act(async () => resetStore(["a", "b", "c"].map(sshHost)));
    await open("a", "b", "c");

    expect(shownHost()).toBe("a");
    await act(async () => {
      await store().acceptServerKeyPrompt();
      await flush();
    });
    expect(shownHost()).toBe("b");
    await act(async () => {
      await store().rejectServerKeyPrompt();
      await flush();
    });
    expect(shownHost()).toBe("c");
    await act(async () => {
      await store().acceptServerKeyPrompt();
      await flush();
    });

    expect(shownHost()).toBeNull();
    expect(answers).toEqual({ "a-1": true, "b-2": false, "c-3": true });
    expect([statusOf("a"), statusOf("b"), statusOf("c")]).toEqual([
      "connected",
      "error",
      "connected",
    ]);
    expect(store().knownHosts.map(record => record.host).sort()).toEqual([
      "a.example.com",
      "c.example.com",
    ]);
  });

  it("answers the same question from the host's file tab together, and keeps the key once", async () => {
    const answers = connectAskingKeys(() => "same-key");
    await act(async () => resetStore([sshHost("a")]));
    await open("a");
    await act(async () => {
      void store().openSftpForHost("a");
      await flush();
    });

    await act(async () => {
      await store().acceptServerKeyPrompt();
      await flush();
    });

    expect(shownHost()).toBeNull();
    expect(answers).toEqual({ "a-1": true, "a-2": true });
    expect(store().sessions[0].status).toBe("connected");
    expect(store().sftpSessions[0].status).toBe("connected");
    expect(store().knownHosts).toHaveLength(1);
  });

  it("answers every waiting question when the account signs out", async () => {
    const answers = connectAskingKeys(host => `key-${host}`);
    await act(async () => resetStore(["a", "b"].map(sshHost)));
    await open("a", "b");
    await act(async () => {
      await store().logout();
      await flush();
    });
    expect(shownHost()).toBeNull();
    expect(answers).toEqual({ "a-1": false, "b-2": false });
  });
});

// ── 붙는 중에 탭을 닫음 ────────────────────────────────────────────────────────

describe("closing a tab that is still connecting", () => {
  /** 답이 오지 않는 단계. 거두기(cancelConnect)가 오면 진짜 엔진처럼 실패로 끝난다. */
  function stalled(step: "connect" | "startShell" | "startSftp") {
    const answer = deferred<never>();
    engine[step].mockImplementation(() => answer.promise);
    engine.cancelConnect.mockImplementation(async () => {
      answer.reject(new Error("cancelled"));
    });
  }

  it.each(["connect", "startShell"] as const)(
    "drops the terminal connection waiting in %s",
    async step => {
      stalled(step);
      await act(async () => resetStore([sshHost("a")]));
      let id = "";
      await act(async () => {
        id = (await store().connectToHost("a")) ?? "";
        await flush();
      });
      expect(store().sessions[0].status).toBe("connecting");

      await act(async () => {
        await store().disconnectSession(id);
        await flush();
      });

      expect(engine.cancelConnect).toHaveBeenCalledWith(id);
      expect(store().sessions[0]).toMatchObject({
        status: "closed",
        errorMessage: null,
      });
      if (step === "startShell") {
        expect(engine.disconnect).toHaveBeenCalledWith(id);
      }
    },
  );

  it("drops it when the tab is removed, too", async () => {
    stalled("connect");
    await act(async () => resetStore([sshHost("a")]));
    let id = "";
    await act(async () => {
      id = (await store().connectToHost("a")) ?? "";
      await flush();
      await store().removeSession(id);
      await flush();
    });
    expect(engine.cancelConnect).toHaveBeenCalledWith(id);
    expect(store().sessions).toEqual([]);
  });

  it.each(["connect", "startSftp"] as const)(
    "drops the file connection waiting in %s",
    async step => {
      stalled(step);
      await act(async () => resetStore([sshHost("a")]));
      let id = "";
      await act(async () => {
        id = (await store().openSftpForHost("a")) ?? "";
        await flush();
        await store().disconnectSftpSession(id);
        await flush();
      });
      expect(engine.cancelConnect).toHaveBeenCalledWith(id);
      expect(store().sftpSessions[0]).toMatchObject({
        status: "closed",
        errorMessage: null,
      });
    },
  );
});

// ── 파일 전송 ──────────────────────────────────────────────────────────────────

describe("transfers", () => {
  const entry = (name: string, extra: Partial<FileEntry> = {}): FileEntry => ({
    name,
    path: `/home/${name}`,
    isDirectory: false,
    size: CHUNK * 4,
    mtime: AT,
    kind: "file",
    ...extra,
  });

  const rows = (): Array<
    Pick<MobileSftpTransferRecord, "localName" | "status">
  > =>
    store().sftpTransfers.map(({ localName, status }) => ({
      localName,
      status,
    }));

  async function openFiles(entries: FileEntry[]): Promise<string> {
    engine.sftpList.mockResolvedValue(
      JSON.stringify({ path: "/home", entries }),
    );
    let id = "";
    await act(async () => {
      resetStore([sshHost("a")]);
      id = (await store().openSftpForHost("a")) ?? "";
      await flush();
    });
    expect(store().sftpSessions[0].status).toBe("connected");
    return id;
  }

  /** 보이는 전송의 취소를 누른다. */
  async function cancelRunning(): Promise<void> {
    const running = store().sftpTransfers.filter(
      transfer => transfer.status === "running",
    );
    await act(async () => {
      store().cancelSftpTransfer(running[running.length - 1].id);
      await flush();
    });
  }

  const silent = () => new Promise<never>(() => undefined);

  it("cancels a download at once even though the server never answers, and leaves no half file", async () => {
    const id = await openFiles([entry("big.iso")]);
    files.pickDownloadDestination.mockResolvedValue({
      uri: "file:///big.iso",
      name: "big.iso",
    });
    engine.sftpReadChunk.mockImplementation(silent);
    let finished = false;
    await act(async () => {
      void store()
        .downloadSftpFile(id, "/home/big.iso")
        .then(() => {
          finished = true;
        });
      await flush();
    });
    expect(rows()).toEqual([{ localName: "big.iso", status: "running" }]);

    await cancelRunning();

    expect(finished).toBe(true);
    expect(rows()).toEqual([{ localName: "big.iso", status: "cancelled" }]);
    expect(files.deleteDownloadDestination).toHaveBeenCalledWith(
      "file:///big.iso",
    );
    // 취소는 사용자가 한 일이다. 오류로 알리지 않는다.
    expect(store().sftpSessions[0].errorMessage).toBeNull();
  });

  it("does not start the rest of the chosen files after a cancel, and keeps the ones already done", async () => {
    const id = await openFiles([entry("1"), entry("2"), entry("3")]);
    files.pickDownloadDirectory.mockResolvedValue({
      uri: "tree://down",
      name: "down",
    });
    files.createDownloadFile.mockImplementation(
      async (parent: string, name: string) => ({
        uri: `${parent}/${name}`,
        name,
      }),
    );
    engine.sftpReadChunk.mockImplementation(
      async (_sftp: string, path: string) =>
        path === "/home/1" ? { dataBase64: "QUFB", eof: true } : silent(),
    );
    await act(async () => {
      void store().downloadSftpEntries(id, ["/home/1", "/home/2", "/home/3"]);
      await flush();
    });

    await cancelRunning();

    expect(rows()).toEqual([
      { localName: "1", status: "completed" },
      { localName: "2", status: "cancelled" },
    ]);
    expect(files.deleteDownloadDestination.mock.calls).toEqual([
      ["tree://down/2"],
    ]);
  });

  // iOS 는 다 받은 뒤에 저장할 곳을 고른다. 그 전에 취소하면 아무것도 저장하지 않는다.
  it("drops everything not saved yet where the place to save is chosen last", async () => {
    const id = await openFiles([entry("1"), entry("2")]);
    files.pickDownloadDirectory.mockResolvedValue({
      uri: "file:///stage",
      name: "stage",
      requiresExport: true,
    });
    files.createDownloadFile.mockImplementation(
      async (parent: string, name: string) => ({
        uri: `${parent}/${name}`,
        name,
      }),
    );
    engine.sftpReadChunk.mockImplementation(
      async (_sftp: string, path: string) =>
        path === "/home/1" ? { dataBase64: "QUFB", eof: true } : silent(),
    );
    await act(async () => {
      void store().downloadSftpEntries(id, ["/home/1", "/home/2"]);
      await flush();
    });

    await cancelRunning();

    expect(rows()).toEqual([
      { localName: "1", status: "cancelled" },
      { localName: "2", status: "cancelled" },
    ]);
    expect(files.finalizeDownloadDestination).not.toHaveBeenCalled();
    expect(files.deleteDownloadDestination).toHaveBeenLastCalledWith(
      "file:///stage",
    );
  });

  describe("uploading", () => {
    const chunk = Buffer.alloc(CHUNK, 1).toString("base64");

    async function startUpload(id: string, name: string) {
      files.pickUploadFile.mockResolvedValue({
        uri: "file:///local",
        name,
        size: CHUNK * 4,
      });
      files.readLocalFileChunk.mockResolvedValue({
        base64: chunk,
        bytesRead: CHUNK,
      });
      await act(async () => {
        void store().uploadSftpFile(id);
        await flush();
      });
    }

    // 먼저 지우면 늦게 닿은 쓰기가 파일을 다시 만든다.
    it("removes the unfinished file only after the write on its way has ended", async () => {
      const id = await openFiles([]);
      const write = deferred<void>();
      engine.sftpWriteChunk
        .mockResolvedValueOnce(undefined)
        .mockImplementation(() => write.promise);
      await startUpload(id, "new.bin");

      await cancelRunning();
      expect(rows()).toEqual([{ localName: "new.bin", status: "cancelled" }]);
      expect(engine.sftpRemove).not.toHaveBeenCalled();

      await act(async () => {
        write.resolve();
        await flush();
      });
      expect(engine.sftpRemove).toHaveBeenCalledWith("sftp", "/home/new.bin");
      expect(engine.sftpWriteChunk).toHaveBeenCalledTimes(2);
    });

    it("leaves a file that was there before the upload", async () => {
      const id = await openFiles([entry("mine.bin")]);
      engine.sftpWriteChunk.mockImplementation(silent);
      await startUpload(id, "mine.bin");
      await cancelRunning();
      await act(async () => flush());
      expect(rows()).toEqual([{ localName: "mine.bin", status: "cancelled" }]);
      expect(engine.sftpRemove).not.toHaveBeenCalled();
    });

    // 보내지 않으면 서버에 있던 같은 이름의 파일이 옛 내용 그대로 남는데 "완료"로 보인다.
    it("sends an empty file, too, so that it replaces the one on the server", async () => {
      const id = await openFiles([entry("mine.txt")]);
      files.pickUploadFile.mockResolvedValue({
        uri: "file:///empty",
        name: "mine.txt",
        size: 0,
      });
      files.readLocalFileChunk.mockResolvedValue({ base64: "", bytesRead: 0 });
      await act(async () => {
        await store().uploadSftpFile(id);
      });
      expect(engine.sftpWriteChunk.mock.calls).toEqual([
        ["sftp", "/home/mine.txt", 0, ""],
      ]);
      expect(rows()).toEqual([{ localName: "mine.txt", status: "completed" }]);
    });

    it("says in words that the server stopped responding", async () => {
      const id = await openFiles([]);
      engine.sftpWriteChunk.mockRejectedValue(
        new Error("the server stopped answering: i/o timeout"),
      );
      await startUpload(id, "new.bin");
      expect(store().sftpTransfers[0]).toMatchObject({
        status: "error",
        errorMessage: "서버가 응답하지 않습니다.",
      });
      expect(store().sftpSessions[0].errorMessage).toBe(
        "서버가 응답하지 않습니다.",
      );
    });
  });

  // 쓸 것이 없다고 건너뛰면 "완료"로 보이는데 파일은 생기지 않는다(.gitkeep, __init__.py).
  it("creates the empty files, too, when it copies a folder", async () => {
    const folder = entry("src", { isDirectory: true, kind: "folder" });
    const id = await openFiles([folder]);
    const listings: Record<string, FileEntry[]> = {
      "/home": [folder],
      "/home/src": [
        entry("empty", { path: "/home/src/empty", size: 0 }),
        entry("full", { path: "/home/src/full", size: 3 }),
      ],
    };
    engine.sftpList.mockImplementation(async (_sftp: string, path: string) =>
      JSON.stringify({ path, entries: listings[path] ?? [] }),
    );
    engine.sftpReadChunk.mockImplementation(
      async (_sftp: string, path: string) => ({
        dataBase64: path === "/home/src/full" ? "QUFB" : "",
        eof: true,
      }),
    );
    await act(async () => {
      store().copySftpEntries(id, ["/home/src"]);
      await store().pasteSftpEntries(id);
    });
    expect(engine.sftpWriteChunk.mock.calls).toEqual([
      ["sftp", "/home/src copy/empty", 0, ""],
      ["sftp", "/home/src copy/full", 0, "QUFB"],
    ]);
    expect(rows()).toEqual([{ localName: "src copy", status: "completed" }]);
  });

  it("removes the folder it was copying into, and nothing else", async () => {
    const folder = entry("src", { isDirectory: true, kind: "folder" });
    const id = await openFiles([folder]);
    const listings: Record<string, FileEntry[]> = {
      "/home": [folder],
      "/home/src": [
        entry("x", { path: "/home/src/x" }),
        entry("y", { path: "/home/src/y" }),
      ],
      "/home/src copy": [entry("x", { path: "/home/src copy/x" })],
    };
    engine.sftpList.mockImplementation(async (_sftp: string, path: string) =>
      JSON.stringify({ path, entries: listings[path] ?? [] }),
    );
    engine.sftpReadChunk.mockImplementation(
      async (_sftp: string, path: string) =>
        path === "/home/src/x" ? { dataBase64: "QUFB", eof: true } : silent(),
    );
    await act(async () => {
      store().copySftpEntries(id, ["/home/src"]);
      void store().pasteSftpEntries(id);
      await flush();
    });
    expect(rows()).toEqual([{ localName: "src copy", status: "running" }]);

    await cancelRunning();
    await act(async () => flush());

    expect(rows()).toEqual([{ localName: "src copy", status: "cancelled" }]);
    expect(engine.sftpRemove.mock.calls).toEqual([
      ["sftp", "/home/src copy/x"],
      ["sftp", "/home/src copy"],
    ]);
  });
});
