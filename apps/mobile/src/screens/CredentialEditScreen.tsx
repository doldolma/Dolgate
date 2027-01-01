// 저장된 인증 정보 편집. 데스크톱의 편집 창과 같은 일을 한다 — 이 호스트만 따로 만들지, 쓰는 호스트 전부를 바꿀지 고른다. 저장하면
// 바로 적용되고, 무엇이 걸렸는지 호스트 폼에 건넨다.
import React, { useState } from 'react';
import { Alert, StyleSheet, Text } from 'react-native';
import { useNavigation, useRoute } from '@react-navigation/native';
import type { RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import {
  getHostSecretRef,
  missingCredentialField,
  sshAuthTypeOf,
  type CredentialAuthType,
  type CredentialUse,
  type ManagedSecretPayload,
} from '@dolssh/shared-core';
import { AuthTypeField, CredentialFields } from '../components/CredentialFields';
import { FormScrollView } from '../components/FormScrollView';
import { FieldRow, FormSaveButton } from '../components/HostFormFields';
import { SettingsGroup, SettingsRow } from '../components/SettingsList';
import { credentialInputOf, enteredCredential, MISSING_FIELD_MESSAGES } from '../lib/host-credential';
import { useScreenPadding } from '../lib/screen-layout';
import { useDiscardGuard } from '../lib/use-discard-guard';
import type { RootStackParamList } from '../navigation/RootNavigator';
import { useMobileAppStore } from '../store/useMobileAppStore';
import { useVaults, vaults } from '../store/vaults';
import { useMobilePalette } from '../theme';

type EditRoute = RouteProp<RootStackParamList, 'CredentialEdit'>;

/** 함께 바뀌는 호스트를 이만큼만 적는다. */
const MAX_NAMED_HOSTS = 6;

export function CredentialEditScreen(): React.JSX.Element {
  const { t: translate } = useTranslation();
  const palette = useMobilePalette();
  const { params } = useRoute<EditRoute>();
  // 연 때의 것. 열어 둔 사이 다른 기기가 지워도 넣던 것이 사라지지 않는다 — 저장할 때 알린다.
  const [saved] = useState(() => vaults.personal.credentials.getById(params.secretRef));
  return saved ? (
    <CredentialEditForm saved={saved} hostId={params.hostId} />
  ) : (
    <Text style={[styles.problem, { color: palette.danger }]}>{translate('store.credentialToEditNotFound')}</Text>
  );
}

function CredentialEditForm({ saved, hostId }: { saved: ManagedSecretPayload; hostId: string }): React.JSX.Element {
  const { t: translate } = useTranslation();
  const palette = useMobilePalette();
  const screenPadding = useScreenPadding({ includeSafeTop: false });
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList, 'CredentialEdit'>>();
  const saveCredential = useMobileAppStore(state => state.saveCredential);
  const { secretRef } = saved;
  // 종류가 적히지 않은 옛것은 고치던 호스트의 것이다. 저장하면 적힌다.
  const [kind] = useState(() => {
    const host = vaults.personal.hosts.getById(hostId);
    return saved.kind ?? (host?.kind === 'rdp' || host?.kind === 'vnc' ? host.kind : 'ssh');
  });
  const linkedHosts = useVaults(
    () => vaults.personal.hosts.list().filter(host => getHostSecretRef(host) === secretRef),
    [secretRef],
  );

  const [label, setLabel] = useState(saved.label);
  const [changesEveryHost, setChangesEveryHost] = useState(false);
  const [authType, setAuthType] = useState<CredentialAuthType>(sshAuthTypeOf(saved) ?? 'password');
  const [input, setInput] = useState(() => credentialInputOf(saved));
  const [saving, setSaving] = useState(false);

  const use: CredentialUse = kind === 'ssh' ? { kind, authType } : { kind };
  const missingField = missingCredentialField(use, enteredCredential(use, input) ?? {});
  const edited = JSON.stringify([label, authType, input]);
  const [untouched] = useState(edited);
  const leaveSaved = useDiscardGuard(edited !== untouched);

  const count = linkedHosts.length;
  const names = linkedHosts.slice(0, MAX_NAMED_HOSTS).map(host => host.label);
  const everyHostHint = [
    count > 0 ? translate('credentialEdit.everyHostHint', { count }) : translate('credentialEdit.noHostHint'),
    count > 1 ? names.join(', ') : null,
    count > MAX_NAMED_HOSTS ? translate('credentialEdit.moreHosts', { count: count - MAX_NAMED_HOSTS }) : null,
  ];

  const handleSave = async (): Promise<void> => {
    setSaving(true);
    try {
      const editedCredential = await saveCredential({
        secretRef,
        hostId: changesEveryHost ? null : hostId,
        label,
        use,
        credentials: input,
      });
      leaveSaved();
      navigation.popTo('HostForm', { editedCredential }, { merge: true });
    } catch (error) {
      Alert.alert(
        translate('credentialEdit.saveFailedTitle'),
        error instanceof Error && error.message.trim() ? error.message : translate('credentialEdit.saveFailed'),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormScrollView
      contentContainerStyle={[
        styles.content,
        {
          paddingLeft: screenPadding.paddingLeft,
          paddingRight: screenPadding.paddingRight,
          paddingBottom: screenPadding.paddingBottom,
        },
      ]}
    >
      <SettingsGroup>
        <FieldRow
          label={translate('hostForm.fields.name')}
          value={label}
          placeholder={saved.label}
          onChangeText={setLabel}
          autoCapitalize="sentences"
        />
      </SettingsGroup>

      <SettingsGroup header={translate('credentialEdit.scope')}>
        <SettingsRow
          label={translate('credentialEdit.thisHost')}
          subtitle={translate('credentialEdit.thisHostHint')}
          check={!changesEveryHost}
          onPress={() => setChangesEveryHost(false)}
        />
        <SettingsRow
          label={translate('credentialEdit.everyHost')}
          subtitle={everyHostHint.filter(Boolean).join('\n')}
          check={changesEveryHost}
          onPress={() => setChangesEveryHost(true)}
        />
      </SettingsGroup>

      {kind === 'ssh' ? <AuthTypeField authType={authType} onSelect={setAuthType} /> : null}
      <CredentialFields
        use={use}
        input={input}
        onChange={setInput}
        passwordPlaceholder={translate('credentialEdit.passwordPlaceholder')}
      />

      {missingField ? (
        <Text style={[styles.problem, { color: palette.warning }]}>{translate(MISSING_FIELD_MESSAGES[missingField])}</Text>
      ) : null}
      <FormSaveButton
        label={
          saving
            ? translate('hostForm.saving')
            : !changesEveryHost
              ? translate('credentialEdit.saveThisHost')
              : count > 1
                ? translate('credentialEdit.saveEveryHost', { count })
                : translate('credentialEdit.save')
        }
        disabled={saving || missingField !== null}
        onPress={() => void handleSave()}
      />
    </FormScrollView>
  );
}

const styles = StyleSheet.create({
  content: { gap: 18, paddingTop: 14 },
  problem: { fontSize: 13, fontWeight: '700', paddingHorizontal: 4 },
});
