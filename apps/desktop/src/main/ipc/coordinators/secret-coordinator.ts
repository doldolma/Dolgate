import { getHostSecretRef, hasCredentialSecret, isSshHostDraft, newId, PERSONAL_VAULT_ID } from "@shared";
import type {
  HostDraft,
  HostSecretInput,
  SshCertificateInfo,
  TeamHostCredentials,
  VaultScope,
  VaultSet,
} from "@shared";
import type { ActivityLogRepository } from "../../activity-log-repository";
import type { ResolvedSshAuth, SshHostRecord } from "../context";
import { t } from '../../i18n';
import { logMessage } from "../../activity-log-message";

// 자동 재연결용 런타임 시크릿 캐시(메모리 전용). 디스크/keychain에 저장하지 않으며
// 앱 종료 시 프로세스 메모리와 함께 소멸한다. TTL로 오래된 항목을 자동 폐기한다.
interface RuntimeSecretCacheEntry {
  password?: string;
  passphrase?: string;
  cachedAt: number;
}
const RUNTIME_SECRET_TTL_MS = 60 * 60 * 1000;
const runtimeSecretCache = new Map<string, RuntimeSecretCacheEntry>();

function writeRuntimeSecretCache(
  hostId: string,
  value: { password?: string; passphrase?: string },
): void {
  if (!value.password && !value.passphrase) {
    return;
  }
  runtimeSecretCache.set(hostId, {
    password: value.password,
    passphrase: value.passphrase,
    cachedAt: Date.now(),
  });
}

function readRuntimeSecretCache(
  hostId: string,
): RuntimeSecretCacheEntry | null {
  const entry = runtimeSecretCache.get(hostId);
  if (!entry) {
    return null;
  }
  if (Date.now() - entry.cachedAt > RUNTIME_SECRET_TTL_MS) {
    runtimeSecretCache.delete(hostId);
    return null;
  }
  return entry;
}

export function clearRuntimeSecretCache(hostId?: string): void {
  if (hostId) {
    runtimeSecretCache.delete(hostId);
    return;
  }
  runtimeSecretCache.clear();
}

export interface SecretCoordinator {
  persistSecret: (
    label: string,
    secrets?: HostSecretInput,
    target?: Pick<VaultScope, "credentials">,
  ) => Promise<string | null>;
  persistImportedSecret: (
    label: string,
    secrets: HostSecretInput,
  ) => Promise<string | null>;
  /**
   * 요청 창 값을 붙은 뒤에 저장한다. 사용자 이름(typedUsername)은 개인 호스트면 레코드에, 팀 호스트면 내 자격
   * 증명에 둔다 — 팀 레코드에 쓰면 팀 모두의 사용자 이름이 바뀐다.
   */
  persistHostSpecificSecret: (
    hostId: string,
    label: string,
    secrets: HostSecretInput,
    typedUsername?: string | null,
  ) => Promise<string | null>;
  loadSecrets: (secretRef?: string | null) => Promise<HostSecretInput>;
  /** RDP·VNC 처럼 비밀값만 읽는 접속. 팀 호스트는 내 자격 증명이 먼저다. */
  loadHostSecrets: (host: { id: string; secretRef?: string | null }) => Promise<HostSecretInput>;
  hasSecretValue: (secrets: HostSecretInput) => boolean;
  mergeSecrets: (
    current: HostSecretInput,
    patch: HostSecretInput,
  ) => HostSecretInput;
  resolveRuntimeSshSecrets: (
    host: SshHostRecord,
    secrets?: HostSecretInput,
  ) => Promise<{
    secrets: HostSecretInput;
    shouldPersistHostSecret: boolean;
  }>;
  /**
   * SSH 로 붙을 자격 증명 — 사용자 이름·인증 방식·비밀값을 한 곳에서 정한다. SSH 계열 접속 경로는 모두
   * 이것을 거친다. includeRuntimeCache 를 끄면 이 실행 중 요청 창에 넣었던 값을 쓰지 않는다(키 설치).
   */
  resolveSshAuth: (
    host: SshHostRecord,
    secrets?: HostSecretInput,
    options?: { includeRuntimeCache?: boolean },
  ) => Promise<ResolvedSshAuth>;
  resolveManagedPrivateKeyPem: (
    draft: HostDraft,
    nextSecrets: HostSecretInput | undefined,
    currentSecretRef: string | null,
  ) => Promise<string | undefined>;
  resolveManagedCertificateText: (
    draft: HostDraft,
    nextSecrets: HostSecretInput | undefined,
    currentSecretRef: string | null,
  ) => Promise<string | undefined>;
  inspectCertificate: (certificateText: string) => Promise<SshCertificateInfo>;
  inspectStoredCertificate: (input: {
    secretRef?: string | null;
    certificateText?: string | undefined;
  }) => Promise<SshCertificateInfo | null>;
  ensureCertificateAuthReady: (
    host: SshHostRecord,
    secrets: HostSecretInput,
    authType?: SshHostRecord["authType"],
  ) => Promise<SshCertificateInfo | null>;
}

/** 내 자격 증명의 비밀값 칸을 접속에 넘기는 모양으로. 빈 칸은 넣지 않는다(합칠 때 팀 것을 지우지 않게). */
function toHostSecretInput(credentials: TeamHostCredentials): HostSecretInput {
  const secrets: HostSecretInput = {};
  for (const field of ["username", "domain", "password", "passphrase", "privateKeyPem", "certificateText"] as const) {
    if (credentials[field]) {
      secrets[field] = credentials[field];
    }
  }
  return secrets;
}

export function createSecretCoordinator(deps: {
  /**
   * 비밀값은 모든 볼트에서 찾고(secretRef 는 볼트를 넘어 겹치지 않는다), 팀 호스트를 가린다. 팀 호스트는 내
   * 자격 증명(멤버 개인 칸)이 먼저다.
   */
  vaults: VaultSet;
  activityLogs: ActivityLogRepository;
  inspectCertificate: (certificateText: string) => Promise<SshCertificateInfo>;
}): SecretCoordinator {
  const { vaults, activityLogs, inspectCertificate } = deps;
  const myCredentials = (hostId: string) => vaults.scopeOfHost(hostId).mine?.credentials(hostId) ?? null;

  const hasSecretValue = (secrets: HostSecretInput): boolean =>
    Boolean(
      secrets.password ||
        secrets.passphrase ||
        secrets.privateKeyPem ||
        secrets.certificateText,
    );

  const mergeSecrets = (
    current: HostSecretInput,
    patch: HostSecretInput,
  ): HostSecretInput => ({
    kind: patch.kind !== undefined ? patch.kind : current.kind,
    username: patch.username !== undefined ? patch.username : current.username,
    domain: patch.domain !== undefined ? patch.domain : current.domain,
    password: patch.password !== undefined ? patch.password : current.password,
    passphrase:
      patch.passphrase !== undefined ? patch.passphrase : current.passphrase,
    privateKeyPem:
      patch.privateKeyPem !== undefined
        ? patch.privateKeyPem
        : current.privateKeyPem,
    certificateText:
      patch.certificateText !== undefined
        ? patch.certificateText
        : current.certificateText,
    publicKey: patch.publicKey !== undefined ? patch.publicKey : current.publicKey,
    publicKeyFingerprintSha256:
      patch.publicKeyFingerprintSha256 !== undefined
        ? patch.publicKeyFingerprintSha256
        : current.publicKeyFingerprintSha256,
    keyAlgorithm:
      patch.keyAlgorithm !== undefined ? patch.keyAlgorithm : current.keyAlgorithm,
    privateKeyEncrypted:
      patch.privateKeyEncrypted !== undefined
        ? patch.privateKeyEncrypted
        : current.privateKeyEncrypted,
    keyCurve: patch.keyCurve !== undefined ? patch.keyCurve : current.keyCurve,
    keyBits: patch.keyBits !== undefined ? patch.keyBits : current.keyBits,
    privateKeyCipher:
      patch.privateKeyCipher !== undefined
        ? patch.privateKeyCipher
        : current.privateKeyCipher,
    privateKeyKdfRounds:
      patch.privateKeyKdfRounds !== undefined
        ? patch.privateKeyKdfRounds
        : current.privateKeyKdfRounds,
    passphraseSaved:
      patch.passphraseSaved !== undefined
        ? patch.passphraseSaved
        : current.passphraseSaved,
    generatedByApp:
      patch.generatedByApp !== undefined
        ? patch.generatedByApp
        : current.generatedByApp,
  });

  // target 이 없으면 개인 볼트다. 팀 호스트의 비밀값은 그 팀 볼트에 둔다 — 개인에 두면 팀원이 못 쓰고
  // 내 개인 동기화로 올라간다.
  const persistSecret = async (
    label: string,
    secrets?: HostSecretInput,
    target: Pick<VaultScope, "credentials"> = vaults.personal,
  ): Promise<string | null> => {
    if (!secrets || !hasSecretValue(secrets)) {
      return null;
    }
    const secretRef = `secret:${newId()}`;
    target.credentials.save({ ...secrets, secretRef, label });
    return secretRef;
  };

  const loadSecrets = async (secretRef?: string | null): Promise<HostSecretInput> =>
    (secretRef && vaults.getCredential(secretRef)) || {};

  const persistImportedSecret = (
    label: string,
    secrets: HostSecretInput,
  ): Promise<string | null> => {
    if (!hasSecretValue(secrets)) {
      return Promise.resolve(null);
    }
    return persistSecret(label, secrets);
  };

  /**
   * 요청 창 값을 내 자격 증명으로. 넘어온 값은 팀 비밀값과 합쳐진 것이라, 팀 것과 같은 칸은 옮기지 않는다 —
   * 옮기면 팀이 키를 바꿔도 내 낡은 사본이 먼저 쓰인다.
   */
  const persistMyHostCredentials = async (hostId: string, secrets: HostSecretInput): Promise<void> => {
    const host = vaults.getHost(hostId);
    const team = host && "secretRef" in host ? await loadSecrets(host.secretRef) : {};
    const typed: TeamHostCredentials = {};
    // SSH 의 사용자 이름은 여기서 옮기지 않는다 — 요청 창에서 넣은 것만 따로 저장한다(setLoginUsername).
    for (const field of ["domain", "password", "passphrase", "privateKeyPem", "certificateText"] as const) {
      const value = secrets[field];
      if (typeof value === "string" && value && value !== team[field]) {
        typed[field] = value;
      }
    }
    let changed = Object.keys(typed).length > 0;
    const next: TeamHostCredentials = { ...myCredentials(hostId), ...typed };
    // RDP·VNC 는 계정이 자격 증명에 딸린다. 내 비밀번호가 있으면 접속은 계정까지 내 것만 쓰므로(loadHostSecrets) 비밀번호를
    // 둘 때는 쓴 계정도 함께 둔다(비웠으면 뺀다). 비밀번호가 팀 것 그대로면 팀 것과 다른 계정만 둔다 — 팀 비밀번호에 얹힌다.
    // RDP 의 도메인은 계정의 일부라 같이 다룬다 — 팀 것과 같다고 빼면 내 비밀번호로 붙을 때 도메인이 사라진다.
    if (host && host.kind !== "ssh") {
      const username = secrets.username?.trim() ?? "";
      const domain = host.kind === "rdp" ? (secrets.domain?.trim() ?? "") : "";
      const accountDiffers =
        (username && username !== (team.username ?? "")) ||
        (host.kind === "rdp" && domain !== (team.domain?.trim() ?? ""));
      if (typed.password || accountDiffers) {
        if (username && next.username !== username) {
          next.username = username;
          changed = true;
        } else if (!username && next.username !== undefined) {
          delete next.username;
          changed = true;
        }
        if (host.kind === "rdp") {
          if (domain && next.domain !== domain) {
            next.domain = domain;
            changed = true;
          } else if (!domain && next.domain !== undefined) {
            delete next.domain;
            changed = true;
          }
        }
      }
    }
    if (!changed) {
      return;
    }
    vaults.scopeOfHost(hostId).mine!.setCredentials(hostId, next);
    activityLogs.append("info", "audit", logMessage("teams.myCredentialsSaved"), { hostId });
  };

  const persistHostSpecificSecret = async (
    hostId: string,
    label: string,
    secrets: HostSecretInput,
    typedUsername?: string | null,
  ): Promise<string | null> => {
    const hasSecret = hasSecretValue(secrets);
    if (hasSecret) {
      // 붙은 값만 이 실행 동안 재연결에 다시 쓴다(위 resolveRuntimeSshSecrets).
      writeRuntimeSecretCache(hostId, { password: secrets.password, passphrase: secrets.passphrase });
    }
    // 사용자 이름을 먼저 둔다 — 화면은 "붙었다"를 받자마자 호스트 목록을 다시 읽는다.
    if (typedUsername?.trim()) {
      vaults.scopeOfHost(hostId).hosts.setLoginUsername(hostId, typedUsername);
    }
    if (!hasSecret) {
      return null;
    }

    // 팀 호스트에서 요청 창에 넣은 값은 내 자격 증명(멤버 개인 칸)에 둔다. 팀 호스트의 비밀값은 팀 모두의
    // 것이라 건드리지 않는다.
    if (vaults.scopeOfHost(hostId).id !== PERSONAL_VAULT_ID) {
      await persistMyHostCredentials(hostId, secrets);
      return null;
    }

    // 이 호스트만 쓰던 인증 정보면 그것을 고친다 — 새로 만들면 안 쓰는 옛것이 목록에 남는다. 다른 호스트도 쓰거나 다른 개인 키를
    // 넣었으면 새로 만든다(옛 키를 덮으면 되찾을 수 없다).
    const { credentials, hosts } = vaults.personal;
    const host = hosts.getById(hostId);
    const saved = credentials.getById((host && getHostSecretRef(host)) ?? "");
    const reuse =
      saved !== null &&
      saved.privateKeyPem === secrets.privateKeyPem &&
      credentials.getMetadata(saved.secretRef)?.linkedHostCount === 1;
    if (reuse) {
      credentials.save({ ...secrets, secretRef: saved.secretRef, label: saved.label });
    }
    const secretRef = reuse ? saved.secretRef : await persistSecret(label, secrets);
    if (!secretRef) {
      return null;
    }

    hosts.setSecretRef(hostId, secretRef);
    activityLogs.append(
      "info",
      "audit",
      logMessage('secretIpc.hostSecretSaved'),
      {
        hostId,
        secretRef,
      },
    );
    return secretRef;
  };

  const resolveRuntimeSshSecrets = async (
    host: SshHostRecord,
    secrets?: HostSecretInput,
  ) => {
    const provided = secrets ?? {};
    let resolvedSecrets = mergeSecrets(
      await loadSecrets(host.secretRef),
      provided,
    );
    const shouldPersistHostSecret = Boolean(secrets && hasSecretValue(secrets));

    // 자동 재연결: 요청 창에 넣어 **붙은** 비밀번호/패스프레이즈를 호스트 단위로 메모리에 캐시한다
    // (persistHostSpecificSecret 가 붙은 뒤에 쓴다). keychain·입력 어디에도 비밀번호가 없을 때만 폴백으로
    // 쓴다. 붙기 전에 쓰면, 그 시도가 다른 까닭(점프 홉 등)으로 실패했을 때 다음 접속이 이 값으로 붙고도
    // 저장은 하지 않아 앱을 다시 켜면 또 묻는다.
    if (!resolvedSecrets.password && !resolvedSecrets.passphrase) {
      const cached = readRuntimeSecretCache(host.id);
      if (cached) {
        resolvedSecrets = mergeSecrets(resolvedSecrets, {
          password: cached.password,
          passphrase: cached.passphrase,
        });
      }
    }

    return {
      secrets: resolvedSecrets,
      shouldPersistHostSecret,
    };
  };

  const resolveSshAuth = async (
    host: SshHostRecord,
    provided?: HostSecretInput,
    options: { includeRuntimeCache?: boolean } = {},
  ): Promise<ResolvedSshAuth> => {
    // 팀 호스트는 내 자격 증명이 먼저다(내 것 → 팀 것 → 요청 창). 비운 칸은 호스트 것을 쓴다. 요청 창에 넣은
    // 사용자 이름은 이번 시도의 것이고, 붙으면 저장된다(persistHostSpecificSecret).
    const mine = myCredentials(host.id);
    const typedUsername = provided?.username?.trim() || null;
    const username = (typedUsername ?? mine?.username ?? host.username).trim();
    if (!username) {
      throw new Error(t("hostIpc.usernameRequired"));
    }
    const authType = mine?.authType ?? host.authType;
    const persistTyped = (hasTypedSecret: boolean) => hasTypedSecret || typedUsername !== null;
    if (mine && hasCredentialSecret(mine)) {
      return {
        username,
        authType,
        secrets: mergeSecrets(toHostSecretInput(mine), provided ?? {}),
        shouldPersistHostSecret: persistTyped(Boolean(provided && hasSecretValue(provided))),
        typedUsername,
      };
    }
    const { secrets, shouldPersistHostSecret } =
      options.includeRuntimeCache === false
        ? {
            secrets: mergeSecrets(await loadSecrets(host.secretRef), provided ?? {}),
            shouldPersistHostSecret: Boolean(provided && hasSecretValue(provided)),
          }
        : await resolveRuntimeSshSecrets(host, provided);
    return { username, authType, secrets, shouldPersistHostSecret: persistTyped(shouldPersistHostSecret), typedUsername };
  };

  const loadHostSecrets = async (host: { id: string; secretRef?: string | null }): Promise<HostSecretInput> => {
    const mine = myCredentials(host.id);
    if (mine && hasCredentialSecret(mine)) {
      return toHostSecretInput(mine);
    }
    const shared = await loadSecrets(host.secretRef);
    // 계정 이름·도메인만 내 것으로 둔 경우(비밀번호는 팀 것).
    return mine ? mergeSecrets(shared, { username: mine.username, domain: mine.domain }) : shared;
  };

  const resolveManagedPrivateKeyPem = async (
    draft: HostDraft,
    nextSecrets: HostSecretInput | undefined,
    currentSecretRef: string | null,
  ): Promise<string | undefined> => {
    if (
      !isSshHostDraft(draft) ||
      (draft.authType !== "privateKey" && draft.authType !== "certificate")
    ) {
      return undefined;
    }

    if (nextSecrets?.privateKeyPem) {
      return nextSecrets.privateKeyPem;
    }

    if (currentSecretRef) {
      const currentSecrets = await loadSecrets(currentSecretRef);
      if (currentSecrets.privateKeyPem) {
        return currentSecrets.privateKeyPem;
      }
    }

    return undefined;
  };

  const resolveManagedCertificateText = async (
    draft: HostDraft,
    nextSecrets: HostSecretInput | undefined,
    currentSecretRef: string | null,
  ): Promise<string | undefined> => {
    if (!isSshHostDraft(draft) || draft.authType !== "certificate") {
      return undefined;
    }

    if (nextSecrets?.certificateText) {
      return nextSecrets.certificateText;
    }

    if (currentSecretRef) {
      const currentSecrets = await loadSecrets(currentSecretRef);
      if (currentSecrets.certificateText) {
        return currentSecrets.certificateText;
      }
    }

    return undefined;
  };

  const inspectStoredCertificate = async (input: {
    secretRef?: string | null;
    certificateText?: string | undefined;
  }): Promise<SshCertificateInfo | null> => {
    try {
      const directCertificateText =
        input.certificateText && input.certificateText.trim().length > 0
          ? input.certificateText
          : undefined;
      if (directCertificateText) {
        return inspectCertificate(directCertificateText);
      }

      if (!input.secretRef) {
        return null;
      }

      const storedSecrets = await loadSecrets(input.secretRef);
      const certificateText =
        storedSecrets.certificateText &&
        storedSecrets.certificateText.trim().length > 0
          ? storedSecrets.certificateText
          : undefined;
      if (!certificateText) {
        return null;
      }

      return inspectCertificate(certificateText);
    } catch {
      return null;
    }
  };

  const ensureCertificateAuthReady = async (
    host: SshHostRecord,
    secrets: HostSecretInput,
    authType: SshHostRecord["authType"] = host.authType,
  ): Promise<SshCertificateInfo | null> => {
    if (authType !== "certificate") {
      return null;
    }

    const info = await inspectStoredCertificate({
      secretRef: host.secretRef,
      certificateText: secrets.certificateText,
    });

    if (!info) {
      throw new Error(
        t('secretIpc.certNotFound'),
      );
    }

    if (info.status === "expired") {
      throw new Error(
        t('secretIpc.certExpired'),
      );
    }
    if (info.status === "not_yet_valid") {
      throw new Error(
        info.validAfter
          ? t('secretIpc.certNotYetValidWith', { validAfter: info.validAfter })
          : t('secretIpc.certNotYetValid'),
      );
    }
    if (info.status === "invalid") {
      throw new Error(
        t('secretIpc.certParseFailed'),
      );
    }
    if (info.status !== "valid") {
      throw new Error(t('secretIpc.certCheckFailed'));
    }

    return info;
  };

  return {
    persistSecret,
    persistImportedSecret,
    persistHostSpecificSecret,
    loadSecrets,
    loadHostSecrets,
    hasSecretValue,
    mergeSecrets,
    resolveRuntimeSshSecrets,
    resolveSshAuth,
    resolveManagedPrivateKeyPem,
    resolveManagedCertificateText,
    inspectCertificate,
    inspectStoredCertificate,
    ensureCertificateAuthReady,
  };
}
