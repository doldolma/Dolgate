// 인증 정보에 넣는 필드. 호스트 폼에서 새로 넣을 때와 편집 화면이 같이 쓴다. 어떤 필드를 받는지는 저장하는 쪽과 같은 목록에서 나온다.
import React, { type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import {
  credentialInputFields,
  type CredentialAuthType,
  type CredentialInputField,
  type CredentialUse,
} from '@dolssh/shared-core';
import type { CredentialInput } from '../lib/host-credential';
import { FieldRow, PasteField, SegmentedField } from './HostFormFields';
import { SettingsGroup } from './SettingsList';

// 폼에서 직접 고를 수 있는 방식. 데스크톱의 'agent' 는 빠져 있다 — 서명을 로컬 ssh-agent
// 소켓에 위임하는 방식이라 그 프로세스가 없는 iOS·Android 에서는 성립하지 않는다.
const AUTH_TYPES: readonly CredentialAuthType[] = ['password', 'privateKey', 'certificate'];

export function AuthTypeField({
  authType,
  onSelect,
}: {
  authType: CredentialAuthType;
  onSelect: (authType: CredentialAuthType) => void;
}): React.JSX.Element {
  const { t: translate } = useTranslation();
  return (
    <SegmentedField
      label={translate('hostForm.authSection')}
      options={AUTH_TYPES.map(value => ({ value, label: translate(`hostForm.auth.${value}`) }))}
      selected={authType}
      onSelect={onSelect}
    />
  );
}

interface CredentialFieldsProps {
  use: CredentialUse;
  input: CredentialInput;
  /** 상태의 설정 함수를 그대로 받는다. 자동 완성은 계정과 비밀번호를 한꺼번에 채운다 — 그린 때의 값에 얹으면 앞의 것이 사라진다. */
  onChange: Dispatch<SetStateAction<CredentialInput>>;
  /** 비밀번호를 비워 두면 어떻게 되는지. */
  passwordPlaceholder: string;
  footer?: string;
}

export function CredentialFields({
  use,
  input,
  onChange,
  passwordPlaceholder,
  footer,
}: CredentialFieldsProps): React.JSX.Element {
  const { t: translate } = useTranslation();
  const isVnc = use.kind === 'vnc';
  const optional = translate('hostForm.passphrasePlaceholder');
  const fields: Record<CredentialInputField, { label: string; placeholder: string }> = {
    username: isVnc
      ? { label: translate('hostForm.credential.account'), placeholder: optional }
      : { label: translate('hostForm.fields.username'), placeholder: 'Administrator' },
    domain: { label: translate('hostForm.rd.domain'), placeholder: translate('hostForm.rd.domainPlaceholder') },
    password: { label: translate('hostForm.fields.password'), placeholder: passwordPlaceholder },
    privateKeyPem: { label: translate('hostForm.fields.privateKey'), placeholder: translate('hostForm.privateKeyPlaceholder') },
    certificateText: { label: translate('hostForm.fields.certificate'), placeholder: translate('hostForm.certificatePlaceholder') },
    passphrase: { label: translate('hostForm.fields.passphrase'), placeholder: optional },
  };
  const hints = [isVnc ? translate('hostForm.credential.accountHint') : null, footer].filter(Boolean);
  return (
    <SettingsGroup footer={hints.join('\n') || undefined}>
      {credentialInputFields(use).map(field => {
        const row = {
          ...fields[field],
          value: input[field],
          onChangeText: (text: string) => onChange(current => ({ ...current, [field]: text })),
        };
        return field === 'privateKeyPem' || field === 'certificateText' ? (
          <PasteField key={field} {...row} />
        ) : (
          <FieldRow key={field} {...row} secureTextEntry={field === 'password' || field === 'passphrase'} />
        );
      })}
    </SettingsGroup>
  );
}
