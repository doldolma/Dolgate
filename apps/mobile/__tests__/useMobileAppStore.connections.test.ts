/**
 * 붙는 중이거나 옮기는 중에 서버가 답하지 않거나, 여러 서버가 한꺼번에 물을 때.
 *
 * 실제로 겪은 것: 처음 보는 서버 여러 곳에 함께 붙으면 마지막 하나만 묻고 나머지는 끝없이 "연결 중"이었고, 붙는 중인 탭을 닫아도
 * 연결은 뒤에서 이어졌고, 서버가 멈추면 전송을 멈출 길이 없었다. 엔진은 jest.setup.js 의 가짜 네이티브 모듈이다.
 */
import { DeviceEventEmitter, NativeModules } from "react-native";
import { act } from "react-test-renderer";
import type {
  AuthState,
  FileEntry,
  LoadedManagedSecretPayload,
  MobileSessionRecord,
  SshHostRecord,
} from "@dolssh/shared-core";
import type {
  EngineSftpTransferRequest,
  EngineSftpTransferState,
} from "../src/engine";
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
import { vaults } from "../src/store/vaults";
import { setAppState } from "../test-support/app-vaults";

jest.mock("../src/lib/mobile-file-transfer", () => ({
  pickUploadFile: jest.fn(),
  askUploadClash: jest.fn(),
  pickDownloadFile: jest.fn(),
  pickDownloadFolder: jest.fn(),
  createTransferFolder: jest.fn(),
  deleteTransferFolder: jest.fn(),
  saveDownload: jest.fn(),
  discardDownload: jest.fn(),
}));

const engine = NativeModules.GoSshEngineModule as Record<string, jest.Mock>;
const files = jest.requireMock("../src/lib/mobile-file-transfer") as Record<
  string,
  jest.Mock
>;

const AT = "2026-12-25T00:00:00.000Z";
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
  setAppState({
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
    sessions: [],
    sftpSessions: [],
    sftpTransfers: [],
    sftpCopyBuffer: null,
    sftpPartialFiles: [],
    remoteDesktopSessions: [],
    activeSessionTabId: null,
    activeConnectionTab: null,
    connectionViews: {},
    secretsByRef: { [secret.secretRef]: secret },
    pendingServerKeyPrompt: null,
    pendingCredentialPrompt: null,
    pendingCredentialRetry: null,
    pendingInteractiveAuthPrompt: null,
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
    "closeSftp",
    "sftpList",
    "sftpTransfer",
    "sftpCancelTransfer",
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
  engine.closeSftp.mockResolvedValue(undefined);
  engine.sftpList.mockResolvedValue(
    JSON.stringify({ path: "/home", entries: [] }),
  );
  engine.sftpMkdir.mockResolvedValue(undefined);
  engine.sftpRemove.mockResolvedValue(undefined);
  Object.values(files).forEach(mock => mock.mockReset());
  files.createTransferFolder.mockResolvedValue("/tmp/stage");
  files.deleteTransferFolder.mockResolvedValue(undefined);
  files.discardDownload.mockResolvedValue(undefined);
  files.saveDownload.mockImplementation(
    async (path: string) => path.split("/").pop() ?? "",
  );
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
    expect(vaults.personal.knownHosts.list().map(record => record.host).sort()).toEqual([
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
    expect(vaults.personal.knownHosts.list()).toHaveLength(1);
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
  interface EngineTransfer {
    id: string;
    request: EngineSftpTransferRequest;
    progress: (state: Partial<EngineSftpTransferState>) => void;
    end: (state: Partial<EngineSftpTransferState>) => void;
  }
  let engineTransfers: EngineTransfer[] = [];

  /** 엔진이 옮기는 척한다. 시험이 진행률을 보내고 끝내며, 취소하면 엔진처럼 "cancelled" 로 끝난다. */
  beforeEach(() => {
    engineTransfers = [];
    engine.sftpTransfer.mockImplementation(
      (_sftp: string, id: string, requestJson: string) =>
        new Promise<string>((resolve) => {
          engineTransfers.push({
            id,
            request: JSON.parse(requestJson) as EngineSftpTransferRequest,
            progress: (state) =>
              DeviceEventEmitter.emit("GoSshEngine:transfer", {
                transferId: id,
                payloadJson: JSON.stringify({ status: "running", ...state }),
              }),
            end: (state) =>
              resolve(JSON.stringify({ bytesCompleted: 0, ...state })),
          });
        }),
    );
    engine.sftpCancelTransfer.mockImplementation(
      async (_sftp: string, id: string) =>
        engineTransfers
          .find((transfer) => transfer.id === id)
          ?.end({ status: "cancelled" }),
    );
  });

  const entry = (name: string, extra: Partial<FileEntry> = {}): FileEntry => ({
    name,
    path: `/home/${name}`,
    isDirectory: false,
    size: 1000,
    mtime: AT,
    kind: "file",
    ...extra,
  });
  const folder = (name: string) =>
    entry(name, { isDirectory: true, kind: "folder" });

  const rows = () =>
    store().sftpTransfers.map(({ localName, status }) => [localName, status]);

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

  async function start(work: () => Promise<void>): Promise<() => boolean> {
    let finished = false;
    await act(async () => {
      void work().then(() => {
        finished = true;
      });
      await flush();
    });
    return () => finished;
  }

  /** 지금 도는 전송이 끝난다. */
  async function end(state: Partial<EngineSftpTransferState>): Promise<void> {
    await act(async () => {
      engineTransfers[engineTransfers.length - 1].end(state);
      await flush();
    });
  }
  const complete = (bytesCompleted = 1000) =>
    end({ status: "completed", bytesCompleted });

  /** 보이는 전송의 취소를 누른다. */
  async function cancelRunning(): Promise<void> {
    const running = store().sftpTransfers.filter(
      (transfer) => transfer.status === "running",
    );
    await act(async () => {
      store().cancelSftpTransfer(running[running.length - 1].id);
      await flush();
    });
  }

  describe("downloading", () => {
    const ANDROID = { uri: "content://chosen", name: "chosen" };
    const IOS = { name: "a SFTP" };

    it("receives into the app's own folder first and saves the whole file from there", async () => {
      const id = await openFiles([entry("보고서.pdf")]);
      files.pickDownloadFile.mockResolvedValue(ANDROID);
      const finished = await start(() =>
        store().downloadSftpFile(id, "/home/보고서.pdf"),
      );
      expect(files.pickDownloadFile).toHaveBeenCalledWith("보고서.pdf");
      expect(engineTransfers[0].request).toEqual({
        source: { kind: "remote", path: "/home" },
        target: { kind: "local", path: "/tmp/stage" },
        items: [
          {
            name: "보고서.pdf",
            path: "/home/보고서.pdf",
            isDirectory: false,
            size: 0,
          },
        ],
        conflictResolution: "keepBoth",
        preserveMetadata: { mtime: false },
      });
      await act(async () => engineTransfers[0].progress({ bytesCompleted: 400 }));
      expect(store().sftpTransfers[0].bytesTransferred).toBe(400);
      expect(files.saveDownload).not.toHaveBeenCalled();

      files.saveDownload.mockResolvedValue("보고서 copy.pdf");
      await complete();

      expect(files.saveDownload).toHaveBeenCalledWith(
        "/tmp/stage/보고서.pdf",
        ANDROID,
      );
      expect(store().sftpTransfers[0]).toMatchObject({
        status: "completed",
        bytesTransferred: 1000,
        localName: "보고서 copy.pdf",
      });
      expect(files.discardDownload).not.toHaveBeenCalled();
      expect(files.deleteTransferFolder).toHaveBeenCalledWith("/tmp/stage");
      expect(finished()).toBe(true);
    });

    it("saves nothing when it is cancelled", async () => {
      const id = await openFiles([entry("big.iso")]);
      files.pickDownloadFile.mockResolvedValue(ANDROID);
      const finished = await start(() =>
        store().downloadSftpFile(id, "/home/big.iso"),
      );

      await cancelRunning();

      expect(finished()).toBe(true);
      expect(rows()).toEqual([["big.iso", "cancelled"]]);
      expect(files.saveDownload).not.toHaveBeenCalled();
      // 자리를 고르면서 생긴 빈 파일을 치운다.
      expect(files.discardDownload).toHaveBeenCalledWith(ANDROID);
      expect(files.deleteTransferFolder).toHaveBeenCalledWith("/tmp/stage");
      // 취소는 사용자가 한 일이다. 오류로 알리지 않는다.
      expect(store().sftpSessions[0].errorMessage).toBeNull();
    });

    it("saves each of several files as it arrives, and stops at a cancel", async () => {
      const id = await openFiles([entry("1"), folder("2"), entry("3")]);
      files.pickDownloadFolder.mockResolvedValue(ANDROID);
      await start(() =>
        store().downloadSftpEntries(id, ["/home/1", "/home/2", "/home/3"]),
      );
      await complete();
      expect(files.saveDownload.mock.calls).toEqual([
        ["/tmp/stage/1", ANDROID],
      ]);
      expect(engineTransfers[1].request.items[0]).toMatchObject({
        name: "2",
        isDirectory: true,
      });

      await cancelRunning();

      expect(rows()).toEqual([
        ["1", "completed"],
        ["2", "cancelled"],
      ]);
      expect(engineTransfers).toHaveLength(2);
      expect(files.saveDownload).toHaveBeenCalledTimes(1);
    });

    // iOS 는 다 받은 뒤에 저장할 곳을 고른다. 하나하나 묻지 않고 한 폴더로 묶어 한 번만 묻는다.
    it("gathers several files into one folder where the place is chosen last", async () => {
      const id = await openFiles([entry("1"), entry("2")]);
      files.pickDownloadFolder.mockResolvedValue({ name: "운영/a SFTP" });
      await start(() =>
        store().downloadSftpEntries(id, ["/home/1", "/home/2"]),
      );
      expect(engineTransfers[0].request.target.path).toBe(
        "/tmp/stage/운영-a SFTP",
      );
      await complete(10);
      // 저장하기 전에는 끝난 것이 아니다.
      expect(rows()).toEqual([
        ["1", "running"],
        ["2", "running"],
      ]);
      await complete(20);
      expect(files.saveDownload.mock.calls).toEqual([
        ["/tmp/stage/운영-a SFTP", { name: "운영/a SFTP" }],
      ]);
      expect(
        store().sftpTransfers.map((transfer) => [
          transfer.localName,
          transfer.status,
          transfer.bytesTransferred,
        ]),
      ).toEqual([
        ["1", "completed", 10],
        ["2", "completed", 20],
      ]);
    });

    it("drops everything not saved yet where the place is chosen last", async () => {
      const id = await openFiles([entry("1"), entry("2")]);
      files.pickDownloadFolder.mockResolvedValue(IOS);
      await start(() =>
        store().downloadSftpEntries(id, ["/home/1", "/home/2"]),
      );
      await complete();
      await cancelRunning();
      expect(rows()).toEqual([
        ["1", "cancelled"],
        ["2", "cancelled"],
      ]);
      expect(files.saveDownload).not.toHaveBeenCalled();
      expect(files.deleteTransferFolder).toHaveBeenCalledWith("/tmp/stage");
    });

    it("goes on with the others when one fails, and says when saving failed", async () => {
      const id = await openFiles([entry("1"), entry("2")]);
      files.pickDownloadFolder.mockResolvedValue(ANDROID);
      await start(() =>
        store().downloadSftpEntries(id, ["/home/1", "/home/2"]),
      );
      await end({
        status: "failed",
        errorCode: "permission_denied",
        message: "permission denied",
      });
      files.saveDownload.mockRejectedValue(new Error("저장 공간이 없습니다."));
      await complete();
      expect(
        store().sftpTransfers.map((transfer) => [
          transfer.status,
          transfer.errorMessage,
        ]),
      ).toEqual([
        ["error", "permission denied"],
        ["error", "저장 공간이 없습니다."],
      ]);
    });
  });

  describe("uploading", () => {
    const PARTIAL = "/home/.new.bin.dolgate-partial.x";

    async function startUpload(id: string, name = "new.bin") {
      files.pickUploadFile.mockResolvedValue({
        folder: "/tmp/up",
        path: "/tmp/up/upload",
        name,
        size: 1000,
      });
      return start(() => store().uploadSftpFile(id));
    }

    it("hands the engine the picked copy, and removes the copy afterwards", async () => {
      const id = await openFiles([entry("other.bin")]);
      const finished = await startUpload(id);
      expect(files.askUploadClash).not.toHaveBeenCalled();
      expect(engineTransfers[0].request).toEqual({
        source: { kind: "local", path: "/tmp/up" },
        target: { kind: "remote", path: "/home" },
        items: [
          {
            name: "new.bin",
            path: "/tmp/up/upload",
            isDirectory: false,
            size: 0,
          },
        ],
        conflictResolution: "overwrite",
        preserveMetadata: { mtime: false },
      });
      expect(files.deleteTransferFolder).not.toHaveBeenCalled();
      engine.sftpList.mockClear();
      await complete();
      expect(rows()).toEqual([["new.bin", "completed"]]);
      expect(files.deleteTransferFolder).toHaveBeenCalledWith("/tmp/up");
      expect(engine.sftpList).toHaveBeenCalledWith("sftp", "/home");
      expect(finished()).toBe(true);
    });

    // 서버의 파일을 묻지 않고 덮어썼다.
    it.each(["overwrite", "keepBoth"])(
      "asks when the folder already has that name, and obeys: %s",
      async (choice) => {
        const id = await openFiles([entry("new.bin")]);
        files.askUploadClash.mockResolvedValue(choice);
        await startUpload(id);
        expect(files.askUploadClash.mock.calls).toEqual([["new.bin"]]);
        expect(engineTransfers[0].request.conflictResolution).toBe(choice);
      },
    );

    it("uploads nothing and throws the copy away when the question is cancelled", async () => {
      const id = await openFiles([entry("new.bin")]);
      files.askUploadClash.mockResolvedValue(null);
      const finished = await startUpload(id);
      expect(engineTransfers).toEqual([]);
      expect(files.deleteTransferFolder).toHaveBeenCalledWith("/tmp/up");
      expect(finished()).toBe(true);
    });

    // 파일을 고르는 동안 다른 사람이 올렸을 수 있다. 화면의 목록은 그 전 것이다.
    it("looks at the folder again before uploading", async () => {
      const id = await openFiles([]);
      engine.sftpList.mockResolvedValueOnce(
        JSON.stringify({ path: "/home", entries: [entry("new.bin")] }),
      );
      files.askUploadClash.mockResolvedValue("keepBoth");
      await startUpload(id);
      expect(files.askUploadClash).toHaveBeenCalled();
    });

    // 아이폰이 예전에 자모로 풀어 올린 이름은 눈에는 똑같다. 같은 파일로 본다.
    it("replaces the file it once uploaded under a decomposed Korean name", async () => {
      const decomposed = "사진.jpg".normalize("NFD");
      const id = await openFiles([entry(decomposed)]);
      files.askUploadClash.mockResolvedValue("overwrite");
      await startUpload(id, "사진.jpg");
      expect(files.askUploadClash.mock.calls).toEqual([["사진.jpg"]]);
      expect(engineTransfers[0].request.items[0].name).toBe(decomposed);
    });

    it("leaves the server to the engine when it is cancelled", async () => {
      const id = await openFiles([]);
      const finished = await startUpload(id);
      await cancelRunning();
      expect(finished()).toBe(true);
      expect(rows()).toEqual([["new.bin", "cancelled"]]);
      expect(engine.sftpRemove).not.toHaveBeenCalled();
      expect(files.deleteTransferFolder).toHaveBeenCalledWith("/tmp/up");
    });

    it.each([
      [
        {
          errorCode: "connection_lost",
          message: "the server stopped answering during the transfer",
        },
        "서버가 응답하지 않습니다.",
      ],
      [
        { errorCode: "connection_lost", message: "connection lost" },
        "서버와 연결이 끊겼습니다.",
      ],
      [
        { errorCode: "is_a_directory", message: "/home/new.bin is a folder" },
        "같은 이름의 폴더가 있어 업로드할 수 없습니다.",
      ],
      [
        { errorCode: "no_space", message: "no space left on device" },
        "no space left on device",
      ],
      [{ errorCode: "unknown" }, "파일 업로드에 실패했습니다."],
    ])("says why it failed: %j", async (failure, shown) => {
      const id = await openFiles([]);
      await startUpload(id);
      await end({ status: "failed", ...failure });
      expect(store().sftpTransfers[0]).toMatchObject({
        status: "error",
        errorMessage: shown,
      });
      expect(store().sftpSessions[0].errorMessage).toBe(shown);
    });

    // 엔진은 옮기기 전에 서버에 같은 이름의 폴더가 있는지 묻는다. 그때 이미 서버가 멈춰 있으면 전송은 시작도 하지 못한다.
    it("says that the server is not answering when it cannot even start", async () => {
      const id = await openFiles([]);
      engine.sftpTransfer.mockRejectedValue(
        new Error("the server stopped answering: i/o timeout"),
      );
      await startUpload(id);
      expect(store().sftpTransfers[0]).toMatchObject({
        status: "error",
        errorMessage: "서버가 응답하지 않습니다.",
      });
      expect(files.deleteTransferFolder).toHaveBeenCalledWith("/tmp/up");
    });

    // 앱은 예고 없이 꺼진다. 쓰는 동안 적어 두어야 다음에 치울 수 있다.
    it("remembers the half-written file while it is being written, and forgets it once it is whole", async () => {
      const id = await openFiles([]);
      await startUpload(id);
      await act(async () =>
        engineTransfers[0].progress({ bytesCompleted: 1, partialPath: PARTIAL }),
      );
      expect(store().sftpPartialFiles).toEqual([{ hostId: "a", path: PARTIAL }]);
      await complete();
      expect(store().sftpPartialFiles).toEqual([]);
    });

    it("removes what a lost connection left behind the next time it connects to that host", async () => {
      const id = await openFiles([]);
      await startUpload(id);
      await end({
        status: "failed",
        errorCode: "connection_lost",
        partialPath: PARTIAL,
      });
      expect(store().sftpPartialFiles).toEqual([{ hostId: "a", path: PARTIAL }]);
      await act(async () => store().disconnectSftpSession(id));

      const left = [
        { hostId: "a", path: PARTIAL },
        { hostId: "a", path: "/home/.gone" },
        { hostId: "a", path: "/home/.busy" },
        { hostId: "b", path: "/srv/.other" },
      ];
      engine.sftpRemove.mockImplementation(
        async (_sftp: string, path: string) => {
          if (path === "/home/.gone") {
            throw new Error("remove /home/.gone: file does not exist");
          }
          if (path === "/home/.busy") {
            throw new Error("remove /home/.busy: permission denied");
          }
        },
      );
      await act(async () => {
        useMobileAppStore.setState({ sftpPartialFiles: left });
        await store().openSftpForHost("a");
        await flush();
      });
      expect(
        engine.sftpRemove.mock.calls.map(([, path]) => path),
      ).toEqual([PARTIAL, "/home/.gone", "/home/.busy"]);
      expect(store().sftpPartialFiles).toEqual([left[2], left[3]]);
      expect(store().sftpSessions.pop()?.status).toBe("connected");
    });

    it("keeps that list when the app restarts", () => {
      const { partialize } = useMobileAppStore.persist.getOptions();
      const kept = partialize?.({
        ...store(),
        sftpPartialFiles: [{ hostId: "a", path: PARTIAL }],
      }) as { sftpPartialFiles?: unknown };
      expect(kept.sftpPartialFiles).toEqual([{ hostId: "a", path: PARTIAL }]);
    });
  });

  describe("copying", () => {
    async function startPaste(id: string, paths: string[]) {
      await act(async () => store().copySftpEntries(id, paths));
      return start(() => store().pasteSftpEntries(id));
    }

    it("copies under a name that is not taken", async () => {
      const id = await openFiles([folder("src")]);
      const finished = await startPaste(id, ["/home/src"]);
      expect(engineTransfers[0].request).toMatchObject({
        source: { kind: "remote", path: "/home" },
        target: { kind: "remote", path: "/home" },
        items: [{ name: "src copy", path: "/home/src", isDirectory: true }],
        conflictResolution: "keepBoth",
      });
      await complete();
      expect(rows()).toEqual([["src copy", "completed"]]);
      expect(finished()).toBe(true);
    });

    it("removes the folder it was copying into, and nothing else", async () => {
      const id = await openFiles([folder("src"), entry("z")]);
      const listings: Record<string, FileEntry[]> = {
        "/home": [folder("src"), entry("z")],
        "/home/src copy": [entry("x", { path: "/home/src copy/x" })],
      };
      engine.sftpList.mockImplementation(async (_sftp: string, path: string) =>
        JSON.stringify({ path, entries: listings[path] ?? [] }),
      );
      const finished = await startPaste(id, ["/home/src", "/home/z"]);
      await cancelRunning();
      await act(async () => flush());

      expect(finished()).toBe(true);
      expect(rows()).toEqual([["src copy", "cancelled"]]);
      expect(engine.sftpRemove.mock.calls).toEqual([
        ["sftp", "/home/src copy/x"],
        ["sftp", "/home/src copy"],
      ]);
    });

    it("says that a folder cannot be copied into itself", async () => {
      const id = await openFiles([folder("src")]);
      await startPaste(id, ["/home/src"]);
      await end({ status: "failed", errorCode: "into_itself" });
      expect(store().sftpTransfers[0].errorMessage).toBe(
        "폴더를 자기 자신 안에 복사할 수 없습니다.",
      );
      expect(engine.sftpRemove).not.toHaveBeenCalled();
    });
  });

  it("ends as cancelled when the tab is closed while a file is on its way", async () => {
    const id = await openFiles([]);
    files.pickUploadFile.mockResolvedValue({
      folder: "/tmp/up",
      path: "/tmp/up/upload",
      name: "new.bin",
      size: 1000,
    });
    await start(() => store().uploadSftpFile(id));
    // 엔진은 닫기 전에 도는 전송을 멈추고 쓰던 것을 치운다.
    engine.closeSftp.mockImplementationOnce(async () => {
      engineTransfers[0].end({ status: "cancelled" });
    });
    await act(async () => {
      await store().disconnectSftpSession(id);
      await flush();
    });
    expect(rows()).toEqual([["new.bin", "cancelled"]]);
  });
});

// ── 끊긴 파일 탭 ─────────────────────────────────────────────────────────────

// 예전에는 서버가 끊으면 파일 탭이 아무 말 없이 사라졌다. 올리던 파일이 어떻게 됐는지도 알 수 없었다.
describe("a file tab that lost its connection", () => {
  const DROPPED = "연결이 끊겼습니다. 다시 연결하려면 탭하세요.";
  const listing = (path: string, names: string[] = []) =>
    JSON.stringify({
      path,
      entries: names.map((name) => ({
        name,
        path: `${path}/${name}`,
        isDirectory: false,
        size: 1,
        mtime: AT,
        kind: "file",
      })),
    });
  const tab = () => store().sftpSessions[0];

  /** /home/docs 를 보고 있는 파일 탭. */
  async function openDocs(): Promise<string> {
    engine.sftpList.mockImplementation(async (_sftp: string, path: string) =>
      listing(path === "." ? "/home" : path, ["a.txt"]),
    );
    let id = "";
    await act(async () => {
      resetStore([sshHost("a")]);
      id = (await store().openSftpForHost("a")) ?? "";
      await flush();
      await store().listSftpDirectory(id, "/home/docs");
    });
    expect(tab()).toMatchObject({
      status: "connected",
      currentPath: "/home/docs",
    });
    return id;
  }

  async function drop(id: string): Promise<void> {
    await act(async () => {
      DeviceEventEmitter.emit("GoSshEngine:disconnected", { connectionId: id });
      await flush();
    });
  }

  async function reconnect(id: string): Promise<void> {
    await act(async () => {
      store().reconnectSftpSession(id);
      await flush();
    });
  }

  it("stays open, says so, and goes on in the same folder once it is connected again", async () => {
    const id = await openDocs();
    await drop(id);
    expect(tab()).toMatchObject({
      status: "error",
      disconnectReason: "dropped",
      errorMessage: DROPPED,
      currentPath: "/home/docs",
    });
    expect(store().activeConnectionTab).toEqual({ kind: "sftp", id });

    engine.sftpList.mockClear();
    await reconnect(id);
    expect(engine.connect).toHaveBeenCalledTimes(2);
    expect(engine.sftpList.mock.calls.map(([, path]) => path)).toEqual([
      "/home/docs",
    ]);
    expect(tab()).toMatchObject({
      id,
      status: "connected",
      errorMessage: null,
      currentPath: "/home/docs",
    });
    expect(tab().disconnectReason).toBeUndefined();
    expect(store().sftpSessions).toHaveLength(1);
  });

  it("can be tried again when connecting again fails", async () => {
    const id = await openDocs();
    await drop(id);
    engine.connect.mockRejectedValueOnce(new Error("no route to host"));
    await reconnect(id);
    expect(tab().status).toBe("error");
    expect(tab().errorMessage).not.toBe(DROPPED);

    await reconnect(id);
    expect(tab().status).toBe("connected");
  });

  it("starts from the first folder when the one it was in is gone", async () => {
    const id = await openDocs();
    await drop(id);
    engine.sftpList.mockImplementation(async (_sftp: string, path: string) => {
      if (path === "/home/docs") {
        throw new Error("file does not exist");
      }
      return listing("/home");
    });
    await reconnect(id);
    expect(tab()).toMatchObject({ status: "connected", currentPath: "/home" });
  });

  // 끊긴 연결을 닫는 일이 끝나기 전에 다시 붙으면, 뒤늦은 닫기가 새 연결을 끊는다 — 둘은 같은 이름을 쓴다.
  it("waits for the old connection to be closed before it connects again", async () => {
    const id = await openDocs();
    const closing = deferred<void>();
    engine.closeSftp.mockReturnValueOnce(closing.promise);
    await drop(id);
    expect(tab().status).toBe("error");
    await reconnect(id);
    expect(tab().status).toBe("connecting");
    expect(engine.connect).toHaveBeenCalledTimes(1);
    await act(async () => {
      closing.resolve();
      await flush();
    });
    expect(engine.connect).toHaveBeenCalledTimes(2);
    expect(tab().status).toBe("connected");
  });

  // 와이파이가 바뀌면 끊겼다는 소식도 오지 않는다. 답이 없는 연결을 붙들고 있으면 탭을 닫았다 다시 여는 수밖에 없다.
  it("treats a server that stopped answering the same way", async () => {
    const id = await openDocs();
    engine.sftpList.mockRejectedValueOnce(
      new Error("the server stopped answering: i/o timeout"),
    );
    await act(async () => {
      await store().listSftpDirectory(id, "/home");
    });
    expect(tab()).toMatchObject({
      status: "error",
      disconnectReason: "dropped",
      errorMessage: "서버가 응답하지 않습니다.",
    });
    expect(engine.closeSftp).toHaveBeenCalled();
    await reconnect(id);
    expect(tab().status).toBe("connected");
  });

  it("notices it while a file is on its way, too", async () => {
    const id = await openDocs();
    engine.sftpTransfer.mockResolvedValue(
      JSON.stringify({
        status: "failed",
        bytesCompleted: 0,
        errorCode: "connection_lost",
        message: "the connection was lost during the transfer",
      }),
    );
    files.pickUploadFile.mockResolvedValue({
      folder: "/tmp/up",
      path: "/tmp/up/upload",
      name: "new.bin",
      size: 1000,
    });
    await act(async () => {
      await store().uploadSftpFile(id);
    });
    expect(tab()).toMatchObject({
      status: "error",
      disconnectReason: "dropped",
      errorMessage: "서버와 연결이 끊겼습니다.",
    });
    await reconnect(id);
    expect(tab().status).toBe("connected");
  });

  it("stays connected when only one folder could not be opened", async () => {
    const id = await openDocs();
    engine.sftpList.mockRejectedValueOnce(new Error("permission denied"));
    await act(async () => {
      await store().listSftpDirectory(id, "/root");
    });
    expect(tab()).toMatchObject({
      status: "connected",
      errorMessage: "permission denied",
      currentPath: "/home/docs",
    });
    expect(engine.closeSftp).not.toHaveBeenCalled();
  });

  it.each([
    { status: "failed", errorCode: "connection_lost", message: "connection lost" },
    // 끊긴 연결을 닫으면서 엔진이 도는 전송을 멈추면, 취소로 끝나기도 한다. 사용자가 취소한 것이 아니다.
    { status: "cancelled" },
  ])("shows that the file on its way did not arrive: %j", async (end) => {
    const id = await openDocs();
    let finish = (_state: object) => {};
    engine.sftpTransfer.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finish = (state) =>
            resolve(JSON.stringify({ bytesCompleted: 0, ...state }));
        }),
    );
    files.pickUploadFile.mockResolvedValue({
      folder: "/tmp/up",
      path: "/tmp/up/upload",
      name: "new.bin",
      size: 1000,
    });
    await act(async () => {
      void store().uploadSftpFile(id);
      await flush();
    });
    engine.closeSftp.mockImplementationOnce(async () => finish(end));
    await drop(id);
    expect(store().sftpTransfers).toMatchObject([
      {
        localName: "new.bin",
        status: "error",
        errorMessage: "서버와 연결이 끊겼습니다.",
      },
    ]);
    expect(tab().errorMessage).toBe(DROPPED);
  });

  it("does not start the files that were still waiting", async () => {
    const id = await openDocs();
    files.pickDownloadFolder.mockResolvedValue({ name: "a", uri: "tree" });
    engine.sftpTransfer.mockImplementationOnce(async () => {
      DeviceEventEmitter.emit("GoSshEngine:disconnected", { connectionId: id });
      await flush();
      return JSON.stringify({
        status: "failed",
        bytesCompleted: 0,
        errorCode: "connection_lost",
      });
    });
    await act(async () => {
      await store().downloadSftpEntries(id, [
        "/home/docs/a.txt",
        "/home/docs/b.txt",
      ]);
      await flush();
    });
    expect(store().sftpTransfers.map(({ localName }) => localName)).toEqual([
      "a.txt",
    ]);
  });

  it("tells an open editor why it cannot save", async () => {
    const id = await openDocs();
    engine.sftpReadTextFile = jest.fn(async () =>
      JSON.stringify({ content: "a", size: 1, mtime: AT, mode: 0o644 }),
    );
    await act(async () => {
      await store().openSftpEditor(id, "/home/docs/a.txt");
      store().setSftpEditorContent("b");
    });
    await drop(id);
    await act(async () => {
      await store().saveSftpEditor();
    });
    expect(store().sftpEditor).toMatchObject({
      content: "b",
      errorMessage: "서버와 연결이 끊겼습니다.",
    });
  });
});

// ── 저절로 다시 붙기 ───────────────────────────────────────────────────────────

describe("resuming a dropped terminal", () => {
  const terminal = (): MobileSessionRecord => ({
    id: "terminal-1",
    sessionId: "terminal-1",
    hostId: "a",
    title: "a",
    status: "error",
    disconnectReason: "dropped",
    hasReceivedOutput: true,
    isRestorable: true,
    lastViewportSnapshot: "",
    lastEventAt: AT,
  });

  async function withFilesInFront(): Promise<string> {
    let id = "";
    await act(async () => {
      resetStore([sshHost("a")]);
      useMobileAppStore.setState({
        sessions: [terminal()],
        activeSessionTabId: "terminal-1",
      });
      id = (await store().openSftpForHost("a")) ?? "";
      await flush();
    });
    expect(store().activeConnectionTab).toEqual({ kind: "sftp", id });
    return id;
  }

  // 파일 탭을 보다가 다른 앱에 다녀오면 뒤의 터미널이 다시 붙으면서 화면이 터미널로 넘어갔다.
  it("stays on the tab in front when it happens by itself", async () => {
    const id = await withFilesInFront();
    await act(async () => {
      await store().resumeSession("terminal-1", { auto: true });
      await flush();
    });
    expect(engine.startShell).toHaveBeenCalled();
    expect(store().activeConnectionTab).toEqual({ kind: "sftp", id });
  });

  it("goes to the terminal when the person asks for it", async () => {
    await withFilesInFront();
    await act(async () => {
      await store().resumeSession("terminal-1");
      await flush();
    });
    expect(store().activeConnectionTab).toEqual({
      kind: "terminal",
      id: "terminal-1",
    });
  });
});
