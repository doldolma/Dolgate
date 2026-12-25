import { safeStorage } from "electron";
import { editedFields, type ManagedSecretPayload, type RecordChange } from "@shared";
import {
  changeDeviceId,
  getDesktopStateStorage,
  type StoredEncryptedValue,
} from "./state-storage";
import { t } from './i18n';
import { currentSave, writeChange, type ChangeLogSeal } from "./vault-history";
import { PERSONAL_VAULT_ROOT, type VaultRoot } from "./vault-root";
import { stampSecretAfterCurrent } from "./vault-write-times";

const REFRESH_TOKEN_ACCOUNT = "auth:refresh-token";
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

// OS 보안 저장소가 "실제로" 쓸 만한지 — isEncryptionAvailable 만으로는 부족하다.
// Linux 에서 키링이 잠겨 있으면(대표: 우분투 자동 로그인 → GNOME Keyring 미해제)
// Chromium 이 조용히 basic_text(사실상 평문) 백엔드로 폴백하는데, 이때도
// isEncryptionAvailable 은 true 라서 기존 키링-암호화 시크릿의 복호화가 전부 실패해
// 호스트/로그인이 빈 상태로 뜬다. 그래서 Linux 는 선택된 백엔드까지 확인한다.
// (mac/win 은 isEncryptionAvailable 판정으로 충분)
export function isSecureStorageUsable(): boolean {
  if (allowInsecureSecretStorageForTests()) {
    return true;
  }
  if (!safeStorage.isEncryptionAvailable()) {
    return false;
  }
  if (process.platform === "linux") {
    try {
      if (safeStorage.getSelectedStorageBackend() === "basic_text") {
        return false;
      }
    } catch {
      // 백엔드 조회가 불가능한 환경이면 isEncryptionAvailable 판정만 쓴다.
    }
  }
  return true;
}

function encodeSecret(secret: string): StoredEncryptedValue {
  if (safeStorage.isEncryptionAvailable()) {
    return {
      encrypted: true,
      value: safeStorage.encryptString(secret).toString("base64"),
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

export function encodeSecretForStorage(secret: string): StoredEncryptedValue {
  return encodeSecret(secret);
}

export function decodeSecretFromStorage(record: StoredEncryptedValue): string | null {
  try {
    if (record.encrypted) {
      if (!safeStorage.isEncryptionAvailable()) {
        return null;
      }
      return safeStorage.decryptString(Buffer.from(record.value, "base64"));
    }
    if (!allowInsecureSecretStorageForTests()) {
      return null;
    }
    return Buffer.from(record.value, "base64").toString("utf8");
  } catch {
    return null;
  }
}

/** 비밀번호의 이력에는 이전 비밀번호가 들어 있다 — 이 기기에서도 잠가 둔다. */
export const CHANGE_LOG_SEAL: ChangeLogSeal = {
  open: (log) =>
    log.sealed ? (JSON.parse(decodeSecretFromStorage(log.sealed) ?? "[]") as RecordChange[]) : log.changes,
  close: (log) =>
    log.kind === "secrets" ? { ...log, changes: [], sealed: encodeSecret(JSON.stringify(log.changes)) } : log,
};

/** 저장된 값이 동기화하는 자격 증명이면 그 내용. 토큰·초대 링크 같은 다른 값이면 null. */
function readCredential(secretRef: string, value: string | null): ManagedSecretPayload | null {
  try {
    const payload = JSON.parse(value ?? "null") as ManagedSecretPayload | null;
    return payload?.secretRef === secretRef ? payload : null;
  } catch {
    return null;
  }
}

/** 비밀번호를 고친 것을 이력에 적는다. 새로 만든 것, 바뀐 것이 없는 저장, 비밀번호가 아닌 값(토큰 등)은 적지 않는다. */
export function recordSecretChange(root: VaultRoot, secretRef: string, before: string | null, after: string): void {
  const previous = before === after ? null : readCredential(secretRef, before);
  const next = previous && readCredential(secretRef, after);
  const fields = next && editedFields("secrets", previous, next);
  if (!fields) {
    return;
  }
  getDesktopStateStorage().updateState((state) => {
    writeChange(
      root.data(state),
      changeDeviceId(state),
      "secrets",
      secretRef,
      { ...currentSave(root.vaultId), time: next.updatedAt, fields },
      CHANGE_LOG_SEAL,
    );
  });
}

export class SecretStore {
  private readonly storage = getDesktopStateStorage();

  isEncryptionAvailable(): boolean {
    return safeStorage.isEncryptionAvailable();
  }

  async save(account: string, secret: string): Promise<string> {
    // 동기화하는 자격 증명(JSON)이면 안의 시각을 있던 것보다 뒤로 — 다른 기기 시계가 빨라도 지지 않게(vault-write-times.ts).
    // 받은 자격 증명을 담는 길(동기화 적용)은 여기를 거치지 않는다. 토큰처럼 JSON 이 아닌 값은 그대로다.
    const current = this.storage.readSecureValue(account);
    const before = current ? decodeSecretFromStorage(current) : null;
    const stamped = stampSecretAfterCurrent(secret, before);
    this.storage.writeSecureValue(account, encodeSecret(stamped));
    recordSecretChange(PERSONAL_VAULT_ROOT, account, before, stamped);
    return account;
  }

  async load(account: string): Promise<string | null> {
    const record = this.storage.readSecureValue(account);
    if (!record) {
      return null;
    }
    return decodeSecretFromStorage(record);
  }

  async remove(account: string): Promise<void> {
    this.storage.deleteSecureValue(account);
    if (account === REFRESH_TOKEN_ACCOUNT) {
      return;
    }
  }
}
