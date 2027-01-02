import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let tempDir = "";
let encryptionAvailable = true;
let storageBackend = "gnome_libsecret";
let keychainDenied = false;
const calls: string[] = [];

/** 잠근 것인지 알아볼 수 있게 앞머리를 붙인다. */
function lock(text: string): Buffer {
  if (keychainDenied) throw new Error("denied");
  return Buffer.from(`v10${text}`, "utf8");
}
const unlock = (locked: Buffer) => locked.subarray(3).toString("utf8");

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn((name: string) =>
      name === "userData" ? tempDir : os.tmpdir(),
    ),
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: () => encryptionAvailable,
    getSelectedStorageBackend: () => storageBackend,
    encryptString: (text: string) => {
      calls.push("encryptString");
      return lock(text);
    },
    decryptString: unlock,
    isAsyncEncryptionAvailable: async () => encryptionAvailable,
    encryptStringAsync: async (text: string) => {
      calls.push("encryptStringAsync");
      await new Promise((resolve) => setTimeout(resolve, 1));
      return lock(text);
    },
    decryptStringAsync: async (locked: Buffer) => ({ result: unlock(locked), shouldReEncrypt: false }),
  },
}));

async function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: platform });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

async function loadModules() {
  vi.resetModules();
  process.env.DOLSSH_USER_DATA_DIR = tempDir;
  const stateStorageModule = await import("./state-storage");
  stateStorageModule.resetDesktopStateStorageForTests();
  const secretStoreModule = await import("./secret-store");
  return {
    stateStorageModule,
    secretStoreModule,
  };
}

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "dolssh-secret-store-"));
  encryptionAvailable = true;
  storageBackend = "gnome_libsecret";
  keychainDenied = false;
  calls.length = 0;
});

afterEach(() => {
  delete process.env.DOLSSH_USER_DATA_DIR;
  delete process.env.DOLSSH_ALLOW_INSECURE_SECRET_STORAGE_FOR_TESTS;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("SecretStore", () => {
  it("rejects saving secrets when secure storage is unavailable", async () => {
    encryptionAvailable = false;
    const { secretStoreModule } = await loadModules();
    const secretStore = new secretStoreModule.SecretStore();

    await expect(
      secretStore.save("secret:test", "top-secret"),
    ).rejects.toBeInstanceOf(secretStoreModule.SecureStorageUnavailableError);
  });

  it("ignores legacy unencrypted secrets when insecure test override is disabled", async () => {
    encryptionAvailable = false;
    const { stateStorageModule, secretStoreModule } = await loadModules();
    stateStorageModule
      .getDesktopStateStorage()
      .writeSecureValue("secret:test", {
        encrypted: false,
        value: Buffer.from("legacy-secret", "utf8").toString("base64"),
      });

    const secretStore = new secretStoreModule.SecretStore();
    await expect(secretStore.load("secret:test")).resolves.toBeNull();
  });

  it("allows insecure secret storage only with the explicit test override", async () => {
    encryptionAvailable = false;
    process.env.DOLSSH_ALLOW_INSECURE_SECRET_STORAGE_FOR_TESTS = "true";
    const { secretStoreModule } = await loadModules();
    const secretStore = new secretStoreModule.SecretStore();

    await secretStore.save("secret:test", "top-secret");
    await expect(secretStore.load("secret:test")).resolves.toBe("top-secret");
  });

  // 잠그는 사이에 로그아웃하면 지운 토큰을 늦게 끝난 저장이 되살린다.
  it("does what it is asked in order, so a slow save cannot bring back a removed secret", async () => {
    const { secretStoreModule } = await loadModules();
    const secretStore = new secretStoreModule.SecretStore();
    await withPlatform("darwin", async () => {
      void secretStore.save("auth:refresh-token", "old");
      void secretStore.remove("auth:refresh-token");
      await expect(secretStore.load("auth:refresh-token")).resolves.toBeNull();
      void secretStore.save("auth:refresh-token", "first");
      void secretStore.save("auth:refresh-token", "second");
      await expect(secretStore.load("auth:refresh-token")).resolves.toBe("second");
    });
  });

  it("goes on after a save that failed", async () => {
    const { secretStoreModule } = await loadModules();
    const secretStore = new secretStoreModule.SecretStore();
    keychainDenied = true;
    await expect(secretStore.save("secret:test", "top-secret")).rejects.toThrow("denied");
    keychainDenied = false;
    await secretStore.save("secret:test", "top-secret");
    await expect(secretStore.load("secret:test")).resolves.toBe("top-secret");
  });

  it("carries over app secrets that older builds kept next to the synced ones", async () => {
    const legacy = { encrypted: true, value: Buffer.from("v10legacy-dek", "utf8").toString("base64") };
    mkdirSync(path.join(tempDir, "storage"), { recursive: true });
    writeFileSync(
      path.join(tempDir, "storage", "state.json"),
      JSON.stringify({ schemaVersion: 1, secure: { managedSecretsByRef: { "auth:vault-dek": legacy } } }),
    );
    const { secretStoreModule } = await loadModules();
    await expect(new secretStoreModule.SecretStore().load("auth:vault-dek")).resolves.toBe("legacy-dek");
    // 다시 켜도 그대로다.
    const again = await loadModules();
    await expect(new again.secretStoreModule.SecretStore().load("auth:vault-dek")).resolves.toBe("legacy-dek");
  });
});

describe("isSecureStorageUsable", () => {
  it("is false when encryption is unavailable", async () => {
    encryptionAvailable = false;
    const { secretStoreModule } = await loadModules();
    await expect(secretStoreModule.isSecureStorageUsable()).resolves.toBe(false);
  });

  it("is false when the user does not allow keychain access", async () => {
    keychainDenied = true;
    const { secretStoreModule } = await loadModules();
    await expect(withPlatform("darwin", () => secretStoreModule.isSecureStorageUsable())).resolves.toBe(false);
  });

  it("treats the Linux basic_text fallback (locked keyring) as unusable", async () => {
    // 우분투 자동 로그인 등으로 키링이 잠기면 isEncryptionAvailable 은 true 인 채
    // basic_text 로 폴백한다 — 이 조합을 사용 불가로 판정해야 한다.
    storageBackend = "basic_text";
    const { secretStoreModule } = await loadModules();
    await expect(withPlatform("linux", () => secretStoreModule.isSecureStorageUsable())).resolves.toBe(false);
    // mac/win 은 백엔드 개념이 없어 영향 없음.
    await expect(withPlatform("darwin", () => secretStoreModule.isSecureStorageUsable())).resolves.toBe(true);
    await expect(withPlatform("win32", () => secretStoreModule.isSecureStorageUsable())).resolves.toBe(true);
  });

  it("is true on Linux with a real keyring backend", async () => {
    const { secretStoreModule } = await loadModules();
    await expect(withPlatform("linux", () => secretStoreModule.isSecureStorageUsable())).resolves.toBe(true);
  });

  // KDE 에서는 비동기 호출이 동기 호출로 잠근 것을 풀지 못한다(electron/electron#55760). Electron 46 으로 올릴 때 다시 본다.
  it.each([
    ["linux", "encryptString"],
    ["darwin", "encryptStringAsync"],
    ["win32", "encryptStringAsync"],
  ] as const)("locks on %s with %s", async (platform, call) => {
    const { secretStoreModule } = await loadModules();
    const secretStore = new secretStoreModule.SecretStore();
    await withPlatform(platform, () => secretStore.save("secret:test", "top-secret"));
    expect(calls).toEqual([call]);
    await expect(withPlatform(platform, () => secretStore.load("secret:test"))).resolves.toBe("top-secret");
  });

  it("honors the explicit insecure test override (e2e)", async () => {
    encryptionAvailable = false;
    process.env.DOLSSH_ALLOW_INSECURE_SECRET_STORAGE_FOR_TESTS = "true";
    const { secretStoreModule } = await loadModules();
    await expect(secretStoreModule.isSecureStorageUsable()).resolves.toBe(true);
  });
});
