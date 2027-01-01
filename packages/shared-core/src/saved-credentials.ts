import type { HostSecretInput } from './client-api';
import { getHostSecretRef } from './models';
import type { AuthType, HostDraft, HostRecord, SecretMetadataRecord } from './models';

// 저장된 자격증명(비밀번호·키)의 규칙. 데스크톱과 폰의 화면, 볼트(vault-core), MCP 가 같이 쓴다 — 화면마다 따로 두었더니 한
// 곳을 고쳐도 다른 곳에 같은 버그가 남았다. 저장하는 것은 vault-core/records/credentials.ts 다.

/** 붙는 데 꼭 필요할 수 있는 필드. */
export type CredentialField = 'username' | 'password' | 'privateKeyPem' | 'certificateText';

/** 자격증명에 든 것. 비운 필드는 없거나 null 이다. */
type CredentialContent = { readonly [field in CredentialField]?: unknown };

/** 어디에 쓸 자격증명인가 — 호스트의 종류와, SSH 면 인증 방식. */
export interface CredentialUse {
  kind: HostDraft['kind'];
  authType?: AuthType;
}

/** 자격증명으로 붙는 SSH 인증 방식. 나머지(agent·keyboardInteractive)는 자격증명을 쓰지 않는다. */
export type CredentialAuthType = Extract<AuthType, 'password' | 'privateKey' | 'certificate'>;

/** 자격증명에 담는 것 전부. 늘어난 필드를 빠뜨리면 타입 검사에서 걸린다. */
const CONTENT: Record<keyof HostSecretInput, true> = {
  kind: true,
  username: true,
  domain: true,
  password: true,
  passphrase: true,
  privateKeyPem: true,
  certificateText: true,
  publicKey: true,
  publicKeyFingerprintSha256: true,
  keyAlgorithm: true,
  privateKeyEncrypted: true,
  keyCurve: true,
  keyBits: true,
  privateKeyCipher: true,
  privateKeyKdfRounds: true,
  passphraseSaved: true,
  generatedByApp: true,
};
export const CREDENTIAL_FIELDS = Object.keys(CONTENT) as ReadonlyArray<keyof HostSecretInput>;
/** 개인 키를 바꿔도 남는 것. 나머지는 그 키에 딸린 것이다. */
const NOT_OF_KEY: ReadonlyArray<keyof HostSecretInput> = ['kind', 'username', 'domain', 'password'];
/** 개인 키에서 읽어 두거나 만들 때 적은 것. 입력하는 필드가 아니다. */
const KEY_DETAILS = CREDENTIAL_FIELDS.filter(
  (field) => !NOT_OF_KEY.includes(field) && field !== 'privateKeyPem' && field !== 'passphrase' && field !== 'certificateText',
);

const SSH_NEEDS: Record<CredentialAuthType, readonly CredentialField[]> = {
  certificate: ['privateKeyPem', 'certificateText'],
  privateKey: ['privateKeyPem'],
  password: ['password'],
};

export function usesCredential(authType: AuthType | undefined): authType is CredentialAuthType {
  return authType !== undefined && authType in SSH_NEEDS;
}

function neededFields({ kind, authType }: CredentialUse): readonly CredentialField[] {
  if (kind === 'rdp') {
    // Windows 는 계정과 비밀번호가 한 묶음이다.
    return ['username', 'password'];
  }
  if (kind === 'vnc') {
    return ['password'];
  }
  return kind === 'ssh' && usesCredential(authType) ? SSH_NEEDS[authType] : [];
}

/** 이것만으로 붙기에 빠진 필드. 다 있으면 null. */
export function missingCredentialField(use: CredentialUse, content: CredentialContent): CredentialField | null {
  const has = (field: CredentialField) => {
    const value = content[field];
    // 비밀번호는 빈칸만으로도 될 수 있다.
    return typeof value === 'string' && (field === 'password' ? value : value.trim()) !== '';
  };
  return neededFields(use).find((field) => !has(field)) ?? null;
}

/** 아무것도 넣지 않았는지. 자격증명 없이 저장한 호스트는 접속할 때 묻는다. */
export function isBlankCredential(typed: HostSecretInput): boolean {
  return !(typed.username || typed.domain || typed.password || typed.passphrase || typed.privateKeyPem || typed.certificateText);
}

/** 화면에서 넣는 필드. */
export type CredentialInputField = CredentialField | 'domain' | 'passphrase';

/** 화면이 이 방식에서 받는 필드. 보이는 차례대로다. */
export function credentialInputFields({ kind, authType }: CredentialUse): readonly CredentialInputField[] {
  if (kind === 'rdp') {
    return ['username', 'domain', 'password'];
  }
  if (kind === 'vnc') {
    // 계정은 서버가 계정 인증을 쓸 때만 넣는다.
    return ['password', 'username'];
  }
  if (kind !== 'ssh' || !usesCredential(authType)) {
    return [];
  }
  return authType === 'password' ? ['password'] : [...SSH_NEEDS[authType], 'passphrase'];
}

/**
 * 화면에서 넣은 것 가운데 이 호스트에 쓰는 것만. 종류나 방식을 바꾸기 전에 넣어 둔 것이 섞이지 않게 한다. 넣은 것이 없으면 null 이다 —
 * 자격증명 없이 저장하고 접속할 때 묻는다.
 */
export function typedCredential(use: CredentialUse, typed: HostSecretInput): HostSecretInput | null {
  const shown: HostSecretInput = Object.fromEntries(
    credentialInputFields(use).flatMap((field) => (typed[field] ? [[field, typed[field]]] : [])),
  );
  if (isBlankCredential(shown)) {
    return null;
  }
  return use.kind === 'rdp' || use.kind === 'vnc' ? { kind: use.kind, ...shown } : shown;
}

/** 든 것으로 붙는 SSH 인증 방식. 비밀번호도 키도 없으면 null. */
export function sshAuthTypeOf(content: CredentialContent): CredentialAuthType | null {
  const authTypes = Object.keys(SSH_NEEDS) as CredentialAuthType[];
  return authTypes.find((authType) => missingCredentialField({ kind: 'ssh', authType }, content) === null) ?? null;
}

/**
 * 이 자격증명을 쓰는 SSH 호스트의 인증 방식. 방식은 호스트에, 비밀번호와 키는 자격증명에 적혀 있어서 한쪽만 바뀌면 어긋난다. 적힌
 * 방식에 필요한 것이 자격증명에 없으면, 들어 있는 것에 맞춘다.
 */
export function authTypeFor(written: AuthType, content: CredentialContent): AuthType {
  return missingCredentialField({ kind: 'ssh', authType: written }, content) ? (sshAuthTypeOf(content) ?? written) : written;
}

/**
 * 새로 넣은 것을 있던 것에 얹는다. 주지 않은 필드(undefined)는 있던 것 그대로, 빈 글자는 비운 것이다. 개인 키가 바뀌면 앞 키에 딸린
 * 것(키 암호·인증서·공개 키 등)은 버린다 — 새 키와 맞지 않는다.
 */
export function mergeCredential(saved: HostSecretInput | null, typed: HostSecretInput): HostSecretInput {
  const newKey = typed.privateKeyPem !== undefined && typed.privateKeyPem !== saved?.privateKeyPem;
  const kept = newKey ? NOT_OF_KEY : CREDENTIAL_FIELDS;
  const merged = CREDENTIAL_FIELDS.map((field) => [field, typed[field] ?? (kept.includes(field) ? saved?.[field] : undefined)]);
  return Object.fromEntries(merged.filter(([, value]) => value !== undefined && value !== '')) as HostSecretInput;
}

/**
 * 편집 창에서 고친 것. shown 은 창에 보인 필드 전부라, 주지 않은 것은 비운 것이다. 창에 보이지 않는 것만 있던 것을 잇는다 — 키가
 * 그대로면 그 키에서 읽어 둔 것(공개 키·지문 등), SSH 용에 적힌 계정.
 */
export function editedCredential(saved: HostSecretInput, shown: HostSecretInput): HostSecretInput {
  const kind = shown.kind ?? saved.kind;
  const showsAccount = kind === 'rdp' || kind === 'vnc';
  const sameKey = Boolean(saved.privateKeyPem) && saved.privateKeyPem === shown.privateKeyPem;
  const hidden: ReadonlyArray<keyof HostSecretInput> = [
    'kind',
    ...(showsAccount ? [] : (['username', 'domain'] as const)),
    ...(sameKey ? KEY_DETAILS : []),
  ];
  return { ...Object.fromEntries(hidden.map((field) => [field, saved[field]])), ...shown };
}

/**
 * 이 호스트에 걸 수 있는 저장된 자격증명인지 — 호스트 폼의 '저장된 인증 정보' 목록에 나오는 것.
 *
 * SSH 는 인증 방식에 필요한 것이 있어야 한다: 비밀번호 인증은 비밀번호, 인증서 인증은 키와 인증서, 그 밖은 키.
 * RDP·VNC 자격증명은 나오지 않는다 — RDP 는 계정이 자격증명에 딸려 있고, VNC 비밀번호는 앞 8자만 쓰는 서버가 많다. kind 가
 * 없는 항목은 SSH 용이다(이 필드가 생기기 전에 만든 것들이다).
 *
 * RDP·VNC 는 그 종류의 것 중 비밀번호가 있는 것만 쓴다. VNC 비밀번호는 8자만 유효해서 다른 프로토콜 것과 섞지 않는다.
 */
export function canUseSavedCredential({ kind, authType }: CredentialUse, entry: SecretMetadataRecord): boolean {
  if (kind === 'ssh') {
    if (entry.kind === 'rdp' || entry.kind === 'vnc') {
      return false;
    }
    if (authType === 'password') {
      return entry.hasPassword;
    }
    if (authType === 'certificate') {
      return entry.hasManagedPrivateKey && entry.hasCertificate;
    }
    return entry.hasManagedPrivateKey;
  }
  if (kind === 'rdp' || kind === 'vnc') {
    return entry.kind === kind && entry.hasPassword;
  }
  return false;
}

/**
 * 호스트를 지운 뒤 더 이상 쓰는 호스트가 없게 되는 저장된 자격증명(지운 호스트가 쓰던 것 중). 호스트 삭제 창의
 * '함께 삭제'와 MCP 의 호스트 삭제가 같이 쓴다. hosts 는 지우기 전의 호스트 전부, keychainEntries 는 저장된 자격증명이다.
 */
export function getUnusedSavedCredentialsAfterHostDeletion(
  hosts: readonly HostRecord[],
  keychainEntries: readonly SecretMetadataRecord[],
  hostIds: readonly string[],
): string[] {
  if (hostIds.length === 0) {
    return [];
  }

  const removedHostIds = new Set(hostIds);
  const availableSecretRefs = new Set(
    keychainEntries.map((entry) => entry.secretRef),
  );

  const candidateSecretRefs = new Set<string>();
  const remainingUsageCounts = new Map<string, number>();

  for (const host of hosts) {
    const secretRef = getHostSecretRef(host);
    if (!secretRef || !availableSecretRefs.has(secretRef)) {
      continue;
    }

    if (removedHostIds.has(host.id)) {
      candidateSecretRefs.add(secretRef);
      continue;
    }

    remainingUsageCounts.set(secretRef, (remainingUsageCounts.get(secretRef) ?? 0) + 1);
  }

  return [...candidateSecretRefs].filter(
    (secretRef) => (remainingUsageCounts.get(secretRef) ?? 0) === 0,
  );
}
