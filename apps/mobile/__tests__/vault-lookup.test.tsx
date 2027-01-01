import React from 'react';
import renderer, { act } from 'react-test-renderer';
import type { HostRecord, KnownHostRecord, SshHostRecord } from '@dolssh/shared-core';
import { useMobileAppStore } from '../src/store/useMobileAppStore';
import {
  findHost,
  hostsInVaultOf,
  listHosts,
  listVaults,
  myCredentials,
  secretToConnect,
  snippetsForSession,
  teamAwsKeySlot,
  teamAwsKeyToEnter,
  teamIdOfHost,
  teamNamesByHostId,
} from '../src/store/vault-lookup';
import { useVaults, vaults } from '../src/store/vaults';
import { fillVaults, putTeamVault, removeTeamVault, type TeamVaultLists } from '../test-support/app-vaults';

const AT = '2026-12-01T00:00:00.000Z';

const ssh = (id: string, more: Partial<SshHostRecord> = {}): SshHostRecord => ({
  id,
  kind: 'ssh',
  label: id,
  hostname: `${id}.example.com`,
  port: 22,
  username: 'team',
  authType: 'password',
  groupName: null,
  createdAt: AT,
  updatedAt: AT,
  ...more,
});
const secret = (secretRef: string, password: string) => ({ [secretRef]: { secretRef, label: secretRef, password, updatedAt: AT } });
const snippet = (id: string) => ({ id, label: id, command: id, createdAt: AT, updatedAt: AT });
const hostKey = (id: string, algorithm: string, publicKeyBase64: string): KnownHostRecord => ({
  id,
  host: 'app.example.com',
  port: 22,
  algorithm,
  publicKeyBase64,
  fingerprintSha256: id,
  createdAt: AT,
  lastSeenAt: AT,
  updatedAt: AT,
});

const TEAM: TeamVaultLists = {
  id: 'team-1',
  name: 'Acme',
  hosts: [ssh('app', { secretRef: 'secret:app', jumpHostIds: ['bastion'] }), ssh('bastion')],
  groups: [{ id: 'g', name: 'prod', path: 'prod', parentPath: null, createdAt: AT, updatedAt: AT }],
  snippets: [snippet('team-snippet')],
  secretsByRef: secret('secret:app', 'team-pw'),
};

const ids = (records: ReadonlyArray<{ id: string }>) => records.map(({ id }) => id);

beforeEach(() => {
  useMobileAppStore.setState(useMobileAppStore.getInitialState(), true);
  fillVaults({ hosts: [ssh('web', { secretRef: 'secret:web' })], snippets: [snippet('my-snippet')], secretsByRef: secret('secret:web', 'my-pw') });
  putTeamVault(TEAM);
});

describe('볼트에서 찾기', () => {
  it('호스트를 어느 볼트의 것이든 찾고, 어느 팀의 것인지 안다', () => {
    expect(findHost('web')?.label).toBe('web');
    expect(findHost('app')?.label).toBe('app');
    expect(findHost('gone')).toBeNull();
    expect([teamIdOfHost('web'), teamIdOfHost('app'), teamIdOfHost('gone')]).toEqual([null, 'team-1', null]);
    expect(ids(listHosts())).toEqual(['web', 'app', 'bastion']);
    expect([...teamNamesByHostId()]).toEqual([['app', 'Acme'], ['bastion', 'Acme']]);
  });

  it('점프 호스트와 비밀값은 그 호스트의 볼트 안에서만 찾는다', () => {
    expect(ids(hostsInVaultOf('app'))).toEqual(['app', 'bastion']);
    expect(ids(hostsInVaultOf('web'))).toEqual(['web']);
    expect(secretToConnect(findHost('app')!)?.password).toBe('team-pw');
    // 이름이 같아도 다른 볼트의 비밀값은 쓰지 않는다.
    expect(secretToConnect({ id: 'app', secretRef: 'secret:web' })).toBeNull();
    expect(secretToConnect({ id: 'web', secretRef: 'secret:app' })).toBeNull();
  });

  it('id 가 겹치면 개인이 이긴다', () => {
    fillVaults({ hosts: [ssh('app', { label: '내 것' })] });
    putTeamVault(TEAM);
    expect(findHost('app')?.label).toBe('내 것');
    expect(teamIdOfHost('app')).toBeNull();
    expect(listHosts().filter(({ id }) => id === 'app').map(({ label }) => label)).toEqual(['내 것']);
    expect(teamNamesByHostId().has('app')).toBe(false);
  });

  it('팀 호스트에는 내 것을 얹는다 — 사용자 이름·인증 방식·별표. 팀의 기록은 그대로다', () => {
    putTeamVault({
      ...TEAM,
      hostCredentials: { app: { username: 'me', authType: 'privateKey' }, bastion: { password: '비밀번호만' } },
      hostPrefs: [{ id: 'app', favorite: true, agentForwarding: null, rdpCertificateFingerprint: null, knownHosts: [], updatedAt: AT }],
    });
    const mine = { username: 'me', authType: 'privateKey', favorite: true };
    expect(findHost('app')).toMatchObject(mine);
    expect(hostsInVaultOf('bastion').find(({ id }) => id === 'app')).toMatchObject(mine);
    expect(findHost('bastion')).toMatchObject({ username: 'team', authType: 'password' });
    expect(vaults.getTeam('team-1')!.vault.get('hosts', 'app')).toMatchObject({ username: 'team', authType: 'password' });
  });

  it('접속하며 넣은 내 비밀번호는, 팀이 키로 바꾼 뒤에도 내 계정이면 그것으로 붙는다', () => {
    const team = {
      ...TEAM,
      hosts: [ssh('app', { secretRef: 'secret:app', authType: 'privateKey' }), ssh('bastion', { secretRef: 'secret:app', authType: 'privateKey' })],
      secretsByRef: { 'secret:app': { secretRef: 'secret:app', label: 'key', privateKeyPem: 'TEAM-KEY', updatedAt: AT } },
    };
    putTeamVault({ ...team, hostCredentials: { app: { username: 'me', password: 'mine' }, bastion: { password: 'mine' } } });
    expect(findHost('app')).toMatchObject({ username: 'me', authType: 'password' });
    expect(secretToConnect(findHost('app')!)?.password).toBe('mine');
    // 팀 계정으로 붙으면 팀이 바꾼 키를 쓴다.
    expect(findHost('bastion')).toMatchObject({ username: 'team', authType: 'privateKey' });
    expect(secretToConnect(findHost('bastion')!)?.privateKeyPem).toBe('TEAM-KEY');
  });

  it('붙을 때는 내 자격 증명이 먼저고, 비운 칸은 팀 것이다', () => {
    putTeamVault({ ...TEAM, hostCredentials: { app: { username: 'me', password: 'mine' }, bastion: { password: '나만' } } });
    expect(secretToConnect(findHost('app')!)).toMatchObject({ username: 'me', password: 'mine' });
    expect(secretToConnect(findHost('bastion')!)?.password).toBe('나만');
    putTeamVault({ ...TEAM, hostCredentials: { app: { username: 'me' } } });
    expect(secretToConnect(findHost('app')!)).toMatchObject({ username: 'me', password: 'team-pw' });
    expect(myCredentials('app')).toEqual({ username: 'me' });
    expect([myCredentials('web'), secretToConnect(findHost('web')!)?.password]).toEqual([null, 'my-pw']);
  });

  it('호스트 키는 내가 신뢰한 것이 먼저고, 같은 자리의 팀 것은 뺀다', () => {
    putTeamVault({
      ...TEAM,
      knownHosts: [hostKey('t1', 'ssh-ed25519', 'TEAM-ED'), hostKey('t2', 'ecdsa', 'TEAM-EC')],
      hostPrefs: [{ id: 'app', favorite: null, agentForwarding: null, rdpCertificateFingerprint: null, knownHosts: [hostKey('m1', 'ssh-ed25519', 'MINE-ED')], updatedAt: AT }],
    });
    const keys = vaults.scopeOfHost('app').knownHosts.listByHostPort('app.example.com', 22);
    expect(keys.map(({ publicKeyBase64 }) => publicKeyBase64).sort()).toEqual(['MINE-ED', 'TEAM-EC']);
  });

  it('자동 완성의 스니펫은 그 세션 호스트의 볼트 것이 먼저다', () => {
    expect(ids(snippetsForSession('app'))).toEqual(['team-snippet', 'my-snippet']);
    expect(ids(snippetsForSession('web'))).toEqual(['my-snippet', 'team-snippet']);
    expect(ids(snippetsForSession(null))).toEqual(['my-snippet', 'team-snippet']);
  });
});

describe('홈의 볼트 목록', () => {
  it('개인이 먼저고, 팀은 저마다의 그룹과 호스트를 든다', () => {
    const [personal, team] = listVaults();
    expect(personal).toMatchObject({ id: null, name: null, blocked: null });
    expect(ids(personal.hosts)).toEqual(['web']);
    expect(team).toMatchObject({ id: 'team-1', name: 'Acme', blocked: null, groups: [{ path: 'prod' }] });
    expect(ids(team.hosts)).toEqual(['app', 'bastion']);
  });

  it('손봐야 하는 팀만 막혔다고 한다. 지나가는 오류는 아니다', () => {
    const blocked = (['needs-rejoin', 'outdated', 'error', 'ready'] as const).map(
      state => listVaults({ 'team-1': { state, errorMessage: null } })[1].blocked,
    );
    expect(blocked).toEqual(['needs-rejoin', 'outdated', null, null]);
  });

  it('개발자 모드가 꺼진 폰은 팀을 어디에도 보이지 않는다. 받아 둔 것은 그대로라 켜면 바로 돌아온다', () => {
    const { settings } = useMobileAppStore.getState();
    useMobileAppStore.setState({ settings: { ...settings, developerMode: false } });
    expect(ids(listHosts())).toEqual(['web']);
    expect([listVaults().length, findHost('app'), teamNamesByHostId().size, ids(snippetsForSession(null))]).toEqual([1, null, 0, ['my-snippet']]);
    useMobileAppStore.setState({ settings: { ...settings, developerMode: true } });
    expect(ids(listHosts())).toEqual(['web', 'app', 'bastion']);
    // 고른 적이 없으면 빌드를 따른다 — 개발 빌드(시험)에서는 보인다.
    useMobileAppStore.setState({ settings: { ...settings, developerMode: undefined } });
    expect(ids(listHosts())).toEqual(['web', 'app', 'bastion']);
  });
});

describe('이 폰의 팀 AWS 키', () => {
  const KEY = { accessKeyId: 'AKIAMINE', secretAccessKey: 'mine' };
  const ec2 = (id: string, awsProfileId: string): HostRecord =>
    ({ id, kind: 'aws-ec2', label: id, awsProfileId, awsProfileName: awsProfileId, awsRegion: 'ap-northeast-2', awsInstanceId: 'i-1', createdAt: AT, updatedAt: AT }) as HostRecord;
  const awsProfiles: TeamVaultLists['awsProfiles'] = [
    { id: 'static', name: 'acme-static', kind: 'static', region: 'ap-northeast-2', accessKeyId: '', secretAccessKey: '', updatedAt: AT },
    { id: 'role', name: 'acme-role', kind: 'role', sourceProfileId: 'static', roleArn: 'arn:aws:iam::1:role/a', updatedAt: AT },
    { id: 'sso', name: 'acme-sso', kind: 'sso', updatedAt: AT } as never,
  ];
  const team: TeamVaultLists = {
    ...TEAM,
    awsProfiles,
    hosts: [
      ...TEAM.hosts!,
      ec2('ec2', 'static'),
      ec2('ec2-role', 'role'),
      ec2('ec2-sso', 'sso'),
      // id 없이 이름만 둔 옛 기록 — 이름으로 찾는다.
      { id: 'rdp', kind: 'rdp', label: 'rdp', hostname: '10.0.0.5', port: 3389, awsSsm: { profileName: 'acme-static', region: 'ap-northeast-2', instanceId: 'i-2' }, createdAt: AT, updatedAt: AT } as HostRecord,
    ],
  };
  const using = ['ec2', 'ec2-role', 'rdp'];
  const other = ['ec2-sso', 'app', 'web', 'gone'];

  it('정적 프로필을 쓰는 팀 호스트에만 넣을 자리가 있다 — role 은 그 원본, SSM 원격 데스크톱은 그 터널의 프로필이다', () => {
    putTeamVault(team);
    for (const hostId of using) {
      expect(teamAwsKeySlot(hostId)).toMatchObject({ teamName: 'Acme', profile: { id: 'static' }, hasKey: false });
      expect(teamAwsKeyToEnter({}, hostId)).not.toBeNull();
    }
    for (const hostId of other) {
      expect(teamAwsKeySlot(hostId)).toBeNull();
    }
  });

  it('키를 넣었으면 더 묻지 않는다. AWS 가 거절한 키면 다시 넣을 자리다', () => {
    putTeamVault({ ...team, awsKeys: { static: KEY } });
    for (const hostId of using) {
      expect(teamAwsKeySlot(hostId)).toMatchObject({ profile: KEY, hasKey: true });
      expect(teamAwsKeyToEnter({}, hostId)).toBeNull();
      expect(teamAwsKeyToEnter({ static: true }, hostId)).toMatchObject({ hasKey: true });
    }
    expect(vaults.getTeam('team-1')!.vault.get('awsProfiles', 'static')).toMatchObject({ accessKeyId: '', secretAccessKey: '' });
  });
});

describe('화면이 볼트를 읽는 법', () => {
  function Probe({ pick, seen }: { pick: () => unknown; seen: unknown[] }) {
    seen.push(useVaults(pick));
    return null;
  }

  it('볼트가 바뀌면 다시 그리고, 바뀌지 않은 것은 같은 객체로 건넨다', async () => {
    const seen: HostRecord[][] = [];
    let tree: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<Probe pick={listHosts} seen={seen} />);
    });
    expect(ids(seen.at(-1)!)).toEqual(['web', 'app', 'bastion']);
    const before = seen.at(-1)!;
    await act(async () => {
      vaults.personal.hosts.setFavorite('web', true);
    });
    const after = seen.at(-1)!;
    expect(after[0]).toMatchObject({ favorite: true });
    expect([after[1], after[2]]).toEqual([before[1], before[2]]);
    expect(after[1]).toBe(before[1]);

    const draws = seen.length;
    await act(async () => {
      tree!.update(<Probe pick={listHosts} seen={seen} />);
    });
    expect(seen).toHaveLength(draws + 1);
    expect(seen.at(-1)).toBe(after);

    await act(async () => removeTeamVault('team-1'));
    expect(ids(seen.at(-1)!)).toEqual(['web']);
    await act(async () => tree!.unmount());
    const count = seen.length;
    vaults.personal.hosts.setFavorite('web', false);
    expect(seen).toHaveLength(count);
  });
});
