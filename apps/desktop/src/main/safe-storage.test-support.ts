import { vi } from "vitest";

/** 잠그지 않는 가짜 OS 보안 저장소(electron 의 safeStorage). 앱은 Linux 에서만 동기 호출을 쓰므로(secret-store.ts) 둘 다 있다. */
export function fakeSafeStorage() {
  return {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((text: string) => Buffer.from(text, "utf8")),
    decryptString: vi.fn((locked: Buffer) => locked.toString("utf8")),
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    encryptStringAsync: vi.fn(async (text: string) => Buffer.from(text, "utf8")),
    decryptStringAsync: vi.fn(async (locked: Buffer) => ({ result: locked.toString("utf8"), shouldReEncrypt: false })),
  };
}
