import { safeStorage } from "electron";
import { getDesktopStateStorage, type StoredEncryptedValue } from "./state-storage";
import { t } from './i18n';

const insecureSecretStorageOverrideEnv =
  "DOLSSH_ALLOW_INSECURE_SECRET_STORAGE_FOR_TESTS";

export class SecureStorageUnavailableError extends Error {
  constructor() {
    super(
      t('misc.secureStorageUnavailable'),
    );
    this.name = "SecureStorageUnavailableError";
  }
}

function allowInsecureSecretStorageForTests(): boolean {
  return process.env[insecureSecretStorageOverrideEnv] === "true";
}

/*
 * OS 보안 저장소로 잠그고 푼다. 동기 호출(encryptString 등)은 Electron 46 에서 없어져 비동기 호출을 쓴다. Linux 만 동기 호출을 쓴다 —
 * KDE 에서는 비동기 호출이 동기 호출로 잠근 것을 풀지 못해(electron/electron#55760), 바꾸면 저장해 둔 로그인과 비밀번호를 잃는다.
 */
const onLinux = () => process.platform === "linux";

async function canLock(): Promise<boolean> {
  return onLinux() ? safeStorage.isEncryptionAvailable() : safeStorage.isAsyncEncryptionAvailable();
}

async function lock(text: string): Promise<Buffer> {
  return onLinux() ? safeStorage.encryptString(text) : safeStorage.encryptStringAsync(text);
}

async function unlock(locked: Buffer): Promise<string> {
  return onLinux() ? safeStorage.decryptString(locked) : (await safeStorage.decryptStringAsync(locked)).result;
}

// OS 보안 저장소가 "실제로" 쓸 만한지 — isEncryptionAvailable 만으로는 부족하다.
// Linux 에서 키링이 잠겨 있으면(대표: 우분투 자동 로그인 → GNOME Keyring 미해제)
// Chromium 이 조용히 basic_text(사실상 평문) 백엔드로 폴백하는데, 이때도
// isEncryptionAvailable 은 true 라서 기존 키링-암호화 시크릿의 복호화가 전부 실패해
// 호스트/로그인이 빈 상태로 뜬다. 그래서 Linux 는 선택된 백엔드까지 확인한다.
export async function isSecureStorageUsable(): Promise<boolean> {
  if (allowInsecureSecretStorageForTests()) {
    return true;
  }
  if (!(await canLock())) {
    return false;
  }
  if (onLinux()) {
    try {
      if (safeStorage.getSelectedStorageBackend() === "basic_text") {
        return false;
      }
    } catch {
      // 백엔드 조회가 불가능한 환경이면 아래의 판정만 쓴다.
    }
  }
  // 실제로 잠갔다 풀어 본다. macOS 는 이때 키체인 접근을 묻고, 허용하지 않으면 실패한다.
  try {
    return (await unlock(await lock("dolgate"))) === "dolgate";
  } catch {
    return false;
  }
}

export async function encodeSecretForStorage(secret: string): Promise<StoredEncryptedValue> {
  if (await canLock()) {
    return {
      encrypted: true,
      value: (await lock(secret)).toString("base64"),
    };
  }

  if (!allowInsecureSecretStorageForTests()) {
    throw new SecureStorageUnavailableError();
  }

  return {
    encrypted: false,
    value: Buffer.from(secret, "utf8").toString("base64"),
  };
}

export async function decodeSecretFromStorage(record: StoredEncryptedValue): Promise<string | null> {
  try {
    if (record.encrypted) {
      return await unlock(Buffer.from(record.value, "base64"));
    }
    if (!allowInsecureSecretStorageForTests()) {
      return null;
    }
    return Buffer.from(record.value, "base64").toString("utf8");
  } catch {
    return null;
  }
}

/** 앱 자체의 비밀값(토큰·AI 키·초대 링크). 볼트의 자격 증명은 여기 없다 — 볼트에 있다. */
export class SecretStore {
  private readonly storage = getDesktopStateStorage();
  private last: Promise<unknown> = Promise.resolve();

  isEncryptionAvailable(): Promise<boolean> {
    return canLock();
  }

  save(account: string, secret: string): Promise<string> {
    return this.inOrder(async () => {
      this.storage.writeSecureValue(account, await encodeSecretForStorage(secret));
      return account;
    });
  }

  load(account: string): Promise<string | null> {
    return this.inOrder(async () => {
      const record = this.storage.readSecureValue(account);
      return record && decodeSecretFromStorage(record);
    });
  }

  remove(account: string): Promise<void> {
    return this.inOrder(async () => this.storage.deleteSecureValue(account));
  }

  /** 부른 순서대로 한다. 잠그는 사이에 지운 것을 늦게 끝난 저장이 되살리지 않게 — 로그아웃하며 지운 토큰이 그렇다. */
  private inOrder<T>(run: () => Promise<T>): Promise<T> {
    const next = this.last.then(run);
    this.last = next.catch(() => undefined);
    return next;
  }
}
