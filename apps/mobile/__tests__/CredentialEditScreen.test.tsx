import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Alert, Text, TextInput } from 'react-native';
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import type { AuthState, HostRecord, ManagedSecretPayload, SshHostRecord } from '@dolssh/shared-core';
import { ListPickerModal } from '../src/components/ListPickerModal';
import { createDefaultMobileSettings, createDefaultSyncStatus } from '../src/lib/mobile';
import { RootNavigator, type RootStackParamList } from '../src/navigation/RootNavigator';
import { CredentialEditScreen } from '../src/screens/CredentialEditScreen';
import { HostFormScreen } from '../src/screens/HostFormScreen';
import { vaults } from '../src/store/vaults';
import { setAppState } from '../test-support/app-vaults';

/*
 * 저장된 인증 정보 편집. 진짜 내비게이션으로 호스트 폼에서 열고 돌아온다 — 데스크톱의 편집 창과 같은 일을 한다.
 */

jest.mock('react-native-vector-icons/Ionicons', () => 'Ionicons');
jest.mock('../src/screens/SessionScreen', () => ({ SessionScreen: () => null }));

const AT = '2026-07-01T00:00:00.000Z';
const METRICS = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 59, left: 0, right: 0, bottom: 34 } };
const SIGNED_IN: AuthState = {
  status: 'authenticated',
  session: {
    user: { id: 'user-1', email: 'user-1@example.com' },
    tokens: { accessToken: 'a', refreshToken: 'r', expiresInSeconds: 3600 },
    vaultBootstrap: { keyBase64: '' },
    offlineLease: null,
    syncServerTime: AT,
  },
  offline: null,
  errorMessage: null,
} as never;

const ssh = (id: string, more: Partial<SshHostRecord> = {}): HostRecord => ({
  ...{ id, kind: 'ssh', label: id, hostname: `${id}.example.com`, port: 22, username: 'deploy', authType: 'password', groupName: null },
  ...{ secretRef: 'shared', createdAt: AT, updatedAt: AT, ...more },
});
const desktop = (id: string, kind: 'rdp' | 'vnc'): HostRecord =>
  ({ id, kind, label: id, hostname: '10.0.0.5', port: 3389, groupName: null, secretRef: 'shared', createdAt: AT, updatedAt: AT }) as HostRecord;

const written = (id: string) => vaults.personal.vault.get('hosts', id)!;
const contentOf = (id: string) => {
  const { secretRef, createdAt, updatedAt, ...content } = vaults.personal.credentials.getById(String(written(id).secretRef))! as ManagedSecretPayload & { createdAt?: string };
  return content;
};

let tree: renderer.ReactTestRenderer | null = null;
let ask: jest.SpyInstance;
beforeEach(() => {
  ask = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
  ask.mockRestore();
});

/** 첫 호스트를 고치는 화면을 열고 '편집' 을 누른다. */
async function openEdit(hosts: HostRecord[], saved: Partial<ManagedSecretPayload>, others: ManagedSecretPayload[] = []) {
  const ref = createNavigationContainerRef<RootStackParamList>();
  const secretsByRef = Object.fromEntries(
    [{ secretRef: 'shared', label: '운영 계정', updatedAt: AT, ...saved }, ...others].map(secret => [secret.secretRef, secret]),
  );
  await act(async () => {
    setAppState({
      ...{ hydrated: true, bootstrapping: false, authGateResolved: true, secureStateReady: true, auth: SIGNED_IN, vault: { status: 'none' } },
      ...{ settings: createDefaultMobileSettings(), syncStatus: createDefaultSyncStatus(), hosts, secretsByRef },
    });
  });
  await act(async () => {
    tree = renderer.create(
      <SafeAreaProvider initialMetrics={METRICS}>
        <NavigationContainer
          ref={ref}
          initialState={{ index: 1, routes: [{ name: 'Main' }, { name: 'HostForm', params: { hostId: hosts[0].id } }] }}
        >
          <RootNavigator authState={SIGNED_IN} />
        </NavigationContainer>
      </SafeAreaProvider>,
    );
  });
  const { root } = tree!;
  const on = (screen: React.ComponentType) => {
    const at = () => root.findByType(screen);
    const input = (label: string) => at().findAllByType(TextInput).find(node => node.props.accessibilityLabel === label);
    return {
      texts: () => at().findAllByType(Text).map(node => String(node.props.children)),
      value: (label: string) => input(label)?.props.value as string | undefined,
      type: (label: string, text: string) => act(async () => input(label)!.props.onChangeText(text)),
      press: async (label: string) => {
        const target = at().findAll(
          node => typeof node.props.onPress === 'function' && !node.props.disabled && node.findAll(child => child.props?.children === label).length > 0,
        );
        await act(async () => target.at(-1)!.props.onPress());
      },
      canPress: (label: string) =>
        at().findAll(node => typeof node.props.onPress === 'function' && !node.props.disabled && node.findAll(child => child.props?.children === label).length > 0).length > 0,
    };
  };
  const form = on(HostFormScreen);
  await form.press('편집');
  return { root, ref, form, edit: on(CredentialEditScreen) };
}

describe('저장된 인증 정보 편집', () => {
  it('저장된 값으로 열리고, 처음에는 이 호스트만 고른 채다. 저장하면 이 호스트만 새것을 쓴다', async () => {
    const { ref, form, edit } = await openEdit([ssh('web-1'), ssh('web-2')], { password: 'old' });
    expect(ref.getCurrentRoute()?.name).toBe('CredentialEdit');
    expect([edit.value('이름'), edit.value('비밀번호')]).toEqual(['운영 계정', 'old']);

    await edit.type('비밀번호', 'new');
    await edit.press('분리해서 저장');
    expect(ref.getCurrentRoute()?.name).toBe('HostForm');
    expect(contentOf('web-1')).toEqual({ label: '운영 계정', password: 'new' });
    expect(contentOf('web-2')).toEqual({ label: '운영 계정', password: 'old' });

    // 폼은 새로 걸린 것을 보이고, 이미 저장된 것이라 나갈 때 묻지 않는다.
    expect(form.texts()).toContain('비밀번호 · 1개 호스트');
    await act(async () => ref.goBack());
    expect(ref.getCurrentRoute()?.name).not.toBe('HostForm');
    expect(ask).not.toHaveBeenCalled();
  });

  it('전체 변경은 함께 바뀌는 호스트를 알리고, 붙는 방식까지 모두 바꾼다', async () => {
    const { ref, form, edit } = await openEdit([ssh('web-1'), ssh('web-2'), ssh('db', { secretRef: null })], { password: 'old' });
    expect(edit.texts()).toContain('이 인증 정보를 쓰는 2개 호스트에 함께 적용됩니다.\nweb-1, web-2');
    await edit.press('연결된 호스트 전체 변경');
    await edit.press('개인 키');
    // 새 방식에 필요한 것이 없으면 까닭을 보이고 막는다.
    expect(edit.texts()).toContain('개인 키를 입력해 주세요.');
    expect(edit.canPress('2개 호스트에 저장')).toBe(false);

    await edit.type('개인 키', '\nKEY\n');
    await edit.type('이름', '운영 키');
    await edit.press('2개 호스트에 저장');
    expect(ref.getCurrentRoute()?.name).toBe('HostForm');
    for (const id of ['web-1', 'web-2']) {
      expect(written(id)).toMatchObject({ secretRef: 'shared', authType: 'privateKey' });
      expect(contentOf(id)).toEqual({ label: '운영 키', privateKeyPem: 'KEY' });
    }
    expect(form.texts()).toEqual(expect.arrayContaining(['운영 키', '개인 키 · 2개 호스트']));
  });

  it('RDP 는 계정과 도메인까지 고친다. 비운 것은 비운다', async () => {
    const { edit } = await openEdit([desktop('pc', 'rdp')], { kind: 'rdp', username: 'Administrator', domain: 'CORP', password: 'old' });
    expect([edit.value('사용자'), edit.value('도메인'), edit.value('비밀번호')]).toEqual(['Administrator', 'CORP', 'old']);
    expect(edit.texts()).not.toContain('인증 방식');
    await edit.type('도메인', '');
    await edit.type('사용자', 'operator');
    await edit.press('연결된 호스트 전체 변경');
    await edit.press('저장');
    expect(contentOf('pc')).toEqual({ kind: 'rdp', label: '운영 계정', username: 'operator', password: 'old' });
  });

  it('VNC 는 비밀번호와, 서버가 계정 인증을 쓸 때의 계정을 고친다', async () => {
    const { edit } = await openEdit([desktop('mac', 'vnc')], { kind: 'vnc', username: 'alice', password: 'old' });
    expect([edit.value('비밀번호'), edit.value('계정'), edit.value('도메인')]).toEqual(['old', 'alice', undefined]);
    await edit.type('비밀번호', 'new');
    await edit.press('연결된 호스트 전체 변경');
    await edit.press('저장');
    expect(contentOf('mac')).toEqual({ kind: 'vnc', label: '운영 계정', username: 'alice', password: 'new' });
  });

  // 종류를 적기 전에 만든 것. SSH 의 필드로 열면 계정이 보이지 않고, 저장할 때 종류를 잃은 채로 남는다.
  it('종류가 적히지 않은 옛 RDP 것도 RDP 로 연다', async () => {
    const { edit } = await openEdit([desktop('pc', 'rdp')], { username: 'Administrator', password: 'old' });
    expect(edit.value('사용자')).toBe('Administrator');
    await edit.press('연결된 호스트 전체 변경');
    await edit.press('저장');
    expect(contentOf('pc')).toMatchObject({ kind: 'rdp', username: 'Administrator' });
  });

  it('고치고 저장하지 않은 채 나가면 묻는다. 범위만 바꾼 것은 고친 것이 아니다', async () => {
    const { ref, edit } = await openEdit([ssh('web-1')], { password: 'old' });
    await edit.press('연결된 호스트 전체 변경');
    await edit.type('비밀번호', 'new');
    await act(async () => ref.goBack());
    expect(ref.getCurrentRoute()?.name).toBe('CredentialEdit');
    expect(ask).toHaveBeenCalledWith('변경 사항을 버릴까요?', expect.anything(), expect.anything());
    await edit.type('비밀번호', 'old');
    await act(async () => ref.goBack());
    expect(ref.getCurrentRoute()?.name).toBe('HostForm');
    expect(contentOf('web-1')).toEqual({ label: '운영 계정', password: 'old' });
  });

  // 목록에서 고르기만 하고 아직 저장하지 않은 것을 편집했다. 그것을 거는 일은 폼을 저장할 때 한다.
  it('방금 고른 것을 편집하면 고른 채로 돌아오고, 폼을 저장해야 걸린다', async () => {
    const other = { secretRef: 'other', label: '개발 계정', password: 'dev', updatedAt: AT };
    const { root, form, edit, ref } = await openEdit([ssh('web-1')], { password: 'old' }, [other]);
    await act(async () => ref.goBack());
    const picker = root.findAllByType(ListPickerModal).find(node => node.props.title === '저장된 인증 정보')!;
    await act(async () => picker.props.onSelect('other'));
    await form.press('편집');
    await edit.press('연결된 호스트 전체 변경');
    expect(edit.texts()).toContain('이 인증 정보를 그대로 수정합니다.');
    await edit.press('개인 키');
    await edit.type('개인 키', 'KEY');
    await edit.press('저장');

    expect(form.texts()).toEqual(expect.arrayContaining(['개발 계정', '개인 키 · 0개 호스트']));
    expect(written('web-1')).toMatchObject({ secretRef: 'shared', authType: 'password' });
    await form.press('변경 사항 저장');
    expect(written('web-1')).toMatchObject({ secretRef: 'other', authType: 'privateKey' });
  });

  it('그 사이 지워졌으면 저장하지 않고 알린다', async () => {
    const { ref, edit } = await openEdit([ssh('web-1')], { password: 'old' });
    await act(async () => vaults.personal.credentials.remove('shared'));
    await edit.type('비밀번호', 'new');
    await edit.press('분리해서 저장');
    expect(ask).toHaveBeenCalledWith('인증 정보 수정 실패', '저장된 인증 정보를 불러오지 못했습니다.');
    expect(ref.getCurrentRoute()?.name).toBe('CredentialEdit');
  });
});
