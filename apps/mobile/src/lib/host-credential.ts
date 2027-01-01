import { useState, type Dispatch, type SetStateAction } from 'react';
import {
  canUseSavedCredential,
  missingCredentialField,
  typedCredential,
  type CredentialAuthType,
  type CredentialField,
  type CredentialInputField,
  type CredentialUse,
  type HostSecretInput,
  type RdpHostRecord,
  type SecretMetadataRecord,
  type SshHostRecord,
  type VncHostRecord,
} from '@dolssh/shared-core';
import { useVaults, vaults } from '../store/vaults';

/*
 * 호스트 폼의 인증 정보 — 저장된 것을 고르거나 새로 넣는다. SSH 폼과 원격 데스크톱 폼이 같이 쓰고, 규칙은 데스크톱의 호스트 폼과 같다.
 */

/** 넣고 있는 것. 종류나 방식을 바꿔도 남아 있고, 저장할 때 그 방식에 쓰는 것만 담는다. */
export type CredentialInput = Readonly<Record<CredentialInputField, string>>;

/** 고칠 때는 저장된 것으로, 새로 넣을 때는 빈 채로 시작한다. */
export function credentialInputOf(saved: HostSecretInput = {}): CredentialInput {
  const { username = '', domain = '', password = '', passphrase = '', privateKeyPem = '', certificateText = '' } = saved;
  return { username, domain, password, passphrase, privateKeyPem, certificateText };
}

/** 넣은 것 가운데 이 방식에 쓰는 것. 없으면 null. 키와 인증서는 붙여넣을 때 앞뒤에 빈 줄이 딸려 온다 — 비밀번호의 빈칸은 비밀번호다. */
export function enteredCredential(use: CredentialUse, input: HostSecretInput): HostSecretInput | null {
  return typedCredential(use, {
    ...input,
    username: input.username?.trim(),
    domain: input.domain?.trim(),
    privateKeyPem: input.privateKeyPem?.trim(),
    certificateText: input.certificateText?.trim(),
  });
}

/** 빠진 필드 → 까닭을 알리는 글(번역 키). 화면과 스토어가 같은 글을 쓴다. */
export const MISSING_FIELD_MESSAGES = {
  username: 'hostForm.validation.username',
  password: 'hostForm.validation.password',
  privateKeyPem: 'hostForm.validation.privateKey',
  certificateText: 'hostForm.validation.certificatePair',
} as const satisfies Record<CredentialField, string>;

export interface HostCredential {
  /** 저장된 것 전부. */
  entries: SecretMetadataRecord[];
  /** 고른 저장된 것. null 이면 새로 넣는다. */
  secretRef: string | null;
  select: (secretRef: string | null) => void;
  /** 종류나 방식을 바꿨다. 고른 것이 맞지 않으면 이 호스트가 쓰던 것으로, 그것도 맞지 않으면 새로 넣기로 간다. */
  selectFor: (use: CredentialUse) => void;
  input: CredentialInput;
  setInput: Dispatch<SetStateAction<CredentialInput>>;
  missingField: CredentialField | null;
  isDirty: boolean;
  /** 저장할 때 넘길 것. 손대지 않았으면 비어 있다 — 걸려 있던 것 그대로다. */
  changes: { secretRef?: string | null; credentials?: HostSecretInput };
}

export function useHostCredential(linkedRef: string | null | undefined, use: CredentialUse): HostCredential {
  const entries = useVaults(() => vaults.personal.credentials.listMetadata());
  // 지워진 것을 가리키는 호스트면 새로 넣기로 보인다. 손대지 않으면 저장해도 그대로다.
  const linked = entries.some(entry => entry.secretRef === linkedRef) ? (linkedRef ?? null) : null;
  const [secretRef, select] = useState(linked);
  const [input, setInput] = useState(credentialInputOf);

  const entered = secretRef === null ? enteredCredential(use, input) : null;
  // SSH 와 VNC 는 비워 두어도 된다. RDP 는 폰이 접속하며 물을 수 없어 꼭 있어야 한다.
  const isRequired = secretRef === null && (entered !== null || use.kind === 'rdp');
  return {
    entries,
    secretRef,
    select,
    selectFor: next =>
      select(
        [secretRef, linked].find(ref =>
          entries.some(entry => entry.secretRef === ref && canUseSavedCredential(next, entry)),
        ) ?? null,
      ),
    input,
    setInput,
    missingField: isRequired ? missingCredentialField(use, entered ?? {}) : null,
    isDirty: secretRef !== linked || entered !== null,
    changes: {
      ...(secretRef !== linked && { secretRef }),
      ...(entered && { credentials: entered }),
    },
  };
}

/** 편집 화면이 저장한 것 — 호스트 폼으로 돌아갈 때 건넨다. 방식은 SSH 것에만 있다. */
export interface EditedCredential {
  secretRef: string;
  authType: CredentialAuthType | null;
}

/**
 * 폼을 연 때의 호스트에, 지금 걸린 인증 정보를 옮긴다. 편집 화면은 폼을 저장하기 전에 바로 저장한다 — 안 옮기면 폼을 저장할 때 앞의
 * 것으로 되돌아간다.
 */
export function withLinkedCredential<T extends SshHostRecord | RdpHostRecord | VncHostRecord>(opened: T): T {
  const now = vaults.personal.hosts.getById(opened.id);
  if (now?.kind !== opened.kind) {
    return opened;
  }
  const { secretRef } = now as T;
  return now.kind === 'ssh' ? { ...opened, secretRef, authType: now.authType } : { ...opened, secretRef };
}
