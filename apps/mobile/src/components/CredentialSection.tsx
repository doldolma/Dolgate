// 호스트 폼의 '저장된 인증 정보' 구획 — 고른 것과 편집, 새로 넣을 때의 필드, 고르는 목록.
import React, { useState } from 'react';
import { useNavigation } from '@react-navigation/native';
import type { NavigationProp } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { canUseSavedCredential, type CredentialUse, type SecretMetadataRecord } from '@dolssh/shared-core';
import type { HostCredential } from '../lib/host-credential';
import type { RootStackParamList } from '../navigation/RootNavigator';
import { CredentialFields } from './CredentialFields';
import { ListPickerModal } from './ListPickerModal';
import { SettingsGroup, SettingsRow } from './SettingsList';

interface CredentialSectionProps {
  use: CredentialUse;
  credential: HostCredential;
  /** 고치는 중인 호스트. 새로 만드는 중이면 없고, 그때는 편집하지 않는다(데스크톱과 같다). */
  hostId?: string;
  passwordPlaceholder: string;
}

export function CredentialSection({
  use,
  credential,
  hostId,
  passwordPlaceholder,
}: CredentialSectionProps): React.JSX.Element {
  const { t: translate } = useTranslation();
  const navigation = useNavigation<NavigationProp<RootStackParamList>>();
  const [picking, setPicking] = useState(false);
  const { entries, secretRef } = credential;

  /** 무엇으로 붙는지와 몇 대가 쓰는지. RDP·VNC 는 계정이 여기 딸려 있어 계정을 앞세운다. */
  const describe = ({ kind, username, domain, hasManagedPrivateKey, hasCertificate, linkedHostCount }: SecretMetadataRecord) => {
    const account = kind === 'rdp' || kind === 'vnc' ? username : null;
    const method = hasManagedPrivateKey ? (hasCertificate ? 'certificate' : 'privateKey') : 'password';
    return translate('hostForm.credential.detail', {
      what: account ? (domain ? `${domain}\\${account}` : account) : translate(`hostForm.auth.${method}`),
      count: linkedHostCount,
    });
  };

  const selected = entries.find(entry => entry.secretRef === secretRef);
  const newLabel = translate('hostForm.credential.new');
  return (
    <>
      <SettingsGroup header={translate('hostForm.credentialSection')}>
        <SettingsRow
          label={selected?.label ?? newLabel}
          subtitle={selected && describe(selected)}
          chevron
          accessibilityLabel={translate('hostForm.credentialSection')}
          accessibilityValue={{ text: selected?.label ?? newLabel }}
          onPress={() => setPicking(true)}
        />
        {selected && hostId ? (
          <SettingsRow
            label={translate('hostForm.credential.edit')}
            tone="accent"
            onPress={() => navigation.navigate('CredentialEdit', { hostId, secretRef: selected.secretRef })}
          />
        ) : null}
      </SettingsGroup>

      {selected ? null : (
        <CredentialFields
          use={use}
          input={credential.input}
          onChange={credential.setInput}
          passwordPlaceholder={passwordPlaceholder}
          footer={translate('hostForm.syncHint')}
        />
      )}

      <ListPickerModal
        visible={picking}
        title={translate('hostForm.credentialSection')}
        // 지금 걸린 것은 이 방식에 맞지 않아도 보인다 — 무엇이 걸려 있는지 모르는 채로 저장하면 안 된다.
        items={entries
          .filter(entry => entry === selected || canUseSavedCredential(use, entry))
          .map(entry => ({ id: entry.secretRef, label: entry.label, detail: describe(entry) }))}
        selectedIds={selected ? [selected.secretRef] : []}
        searchPlaceholder={translate('hostForm.credential.search')}
        emptyText=""
        noneLabel={newLabel}
        noneTone="accent"
        onSelect={id => {
          credential.select(id);
          setPicking(false);
        }}
        onClose={() => setPicking(false)}
      />
    </>
  );
}
