import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcChannels } from '../../common/ipc-channels';

const electronMocks = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: any[]) => any>(),
  clipboardWriteText: vi.fn(async (_text: string) => {}),
}));

const ipcHandlers = electronMocks.ipcHandlers;

vi.mock('electron', () => ({
  clipboard: {
    writeText: electronMocks.clipboardWriteText,
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      electronMocks.ipcHandlers.set(channel, handler);
    }),
  },
}));

import type { SshHostRecord, VaultSet } from '@shared';
import { registerKnownHostsLogsKeychainIpcHandlers } from './known-hosts-logs-keychain';
import { addTeam, ec2Host, rdpHost, seed, sshHost, vaultsWith, vncHost } from '../vaults.test-support';

function createContext(records: Record<string, object[]> = {}, teams?: Record<string, Record<string, object[]>>) {
  return {
    vaults: vaultsWith(records, teams),
    buildHostKeyProbeResult: vi.fn(),
    emitContainersConnectionProgress: vi.fn(),
    emitSftpConnectionProgress: vi.fn(),
    activityLogs: {
      append: vi.fn(),
      list: vi.fn(),
      clear: vi.fn(),
    },
    sessionReplayService: {
      openReplayWindow: vi.fn(),
      get: vi.fn(),
    },
    resolveWindowFromSender: vi.fn(),
    inspectCertificate: vi.fn(),
    assertSshHost: vi.fn(),
    describeHostLabel: vi.fn(({ label }: { label: string }) => label),
  } as any;
}

const secret = (secretRef: string, more: object = {}) => ({ secretRef, label: 'Prod', ...more });
const knownHost = (id: string, more: object = {}) => ({
  id, host: 'server', port: 22, algorithm: 'ssh-ed25519', publicKeyBase64: 'AAA', fingerprintSha256: 'SHA256:x', lastSeenAt: '2026-01-01T00:00:00.000Z', ...more,
});
const invoke = (channel: string, ...args: unknown[]) => ipcHandlers.get(channel)!({}, ...args);

describe('registerKnownHostsLogsKeychainIpcHandlers', () => {
  beforeEach(() => {
    ipcHandlers.clear();
    electronMocks.clipboardWriteText.mockReset();
  });

  it('merges other devices\' personal history into the log list and clears it with the logs', async () => {
    const ctx = createContext();
    const logs = [{ id: 'local-1' }, { id: 'remote-1' }];
    ctx.listActivityLogs = vi.fn(() => logs);
    registerKnownHostsLogsKeychainIpcHandlers(ctx);
    await expect(invoke(ipcChannels.logs.list)).resolves.toBe(logs);

    ctx.logs = { clearPersonal: vi.fn() };
    await invoke(ipcChannels.logs.clear);
    expect(ctx.activityLogs.clear).toHaveBeenCalledTimes(1);
    expect(ctx.logs.clearPersonal).toHaveBeenCalledTimes(1);
  });

  it('reads known hosts and saved credentials from the vault the settings screen picks', async () => {
    const ctx = createContext(
      { knownHosts: [knownHost('kh-personal')], secrets: [secret('secret:personal', { password: 'my-pw' })] },
      { 'team-1': { knownHosts: [knownHost('kh-team')], secrets: [secret('secret:team', { password: 'team-pw' })] } },
    );
    registerKnownHostsLogsKeychainIpcHandlers(ctx);
    const idsOf = async (...vault: string[]) => [
      ...(await invoke(ipcChannels.knownHosts.list, ...vault)).map(({ id }: { id: string }) => id),
      ...(await invoke(ipcChannels.keychain.list, ...vault)).map(({ secretRef }: { secretRef: string }) => secretRef),
    ];
    expect(await idsOf()).toEqual(['kh-personal', 'secret:personal']);
    expect(await idsOf('personal')).toEqual(['kh-personal', 'secret:personal']);
    expect(await idsOf('team-1')).toEqual(['kh-team', 'secret:team']);
    // 막 빠진 팀을 화면이 아직 들고 있어도 깨지지 않는다.
    expect(await idsOf('team-gone')).toEqual([]);
    // 목록에는 비밀이 없다.
    expect(JSON.stringify(await invoke(ipcChannels.keychain.list))).not.toContain('my-pw');
  });

  it('includes certificate validity info when loading a certificate secret', async () => {
    const ctx = createContext({ secrets: [secret('secret:1', { privateKeyPem: 'PRIVATE KEY', certificateText: 'CERTIFICATE' }), secret('secret:2', { password: 'p' })] });
    const certificateInfo = { status: 'expired', validBefore: '2026-04-11T00:00:00.000Z', principals: ['ubuntu'] };
    ctx.inspectCertificate.mockResolvedValue(certificateInfo);
    registerKnownHostsLogsKeychainIpcHandlers(ctx);

    await expect(invoke(ipcChannels.keychain.load, 'secret:1')).resolves.toMatchObject({ secretRef: 'secret:1', certificateInfo });
    await expect(invoke(ipcChannels.keychain.load, 'secret:2')).resolves.toMatchObject({ password: 'p' });
    await expect(invoke(ipcChannels.keychain.load, 'secret:gone')).resolves.toBeNull();
    expect(ctx.inspectCertificate).toHaveBeenCalledExactlyOnceWith('CERTIFICATE');
  });

  it('copies a saved password to the clipboard without returning it, and says when there is none', async () => {
    const ctx = createContext({ secrets: [secret('secret:1', { password: 'super-secret-password' }), secret('secret:key', { privateKeyPem: 'KEY' })] });
    registerKnownHostsLogsKeychainIpcHandlers(ctx);

    await expect(invoke(ipcChannels.keychain.copyPassword, 'secret:1')).resolves.toBeUndefined();
    expect(electronMocks.clipboardWriteText).toHaveBeenCalledExactlyOnceWith('super-secret-password');
    await expect(invoke(ipcChannels.keychain.copyPassword, 'secret:key')).rejects.toThrow('이 인증 정보에는 저장된 비밀번호가 없습니다.');
    expect(electronMocks.clipboardWriteText).toHaveBeenCalledTimes(1);
    expect(ctx.activityLogs.append).not.toHaveBeenCalled();
  });

  // 편집 창은 창에 있는 칸을 모두 보낸다 — 보내지 않은 비밀은 비운 것이다. SSH 의 계정은 호스트에 있어 창에 없으니 그대로 둔다.
  it('treats an update as a full replacement, keeping the SSH account and the label', async () => {
    const ctx = createContext({
      secrets: [
        secret('secret:1', { kind: 'ssh', username: 'admin', password: 'old', passphrase: 'pp', privateKeyPem: 'KEY-1', publicKeyFingerprintSha256: 'SHA256:1' }),
      ],
    });
    registerKnownHostsLogsKeychainIpcHandlers(ctx);
    const stored = () => ctx.vaults.getCredential('secret:1');

    await invoke(ipcChannels.keychain.update, { secretRef: 'secret:1', secrets: { privateKeyPem: 'KEY-1' } });
    expect(stored()).toMatchObject({ label: 'Prod', kind: 'ssh', username: 'admin', privateKeyPem: 'KEY-1', publicKeyFingerprintSha256: 'SHA256:1' });
    expect(stored()).not.toHaveProperty('password');
    expect(stored()).not.toHaveProperty('passphrase');
    // 다른 키면 옛 키의 지문을 남기지 않는다.
    await invoke(ipcChannels.keychain.update, { secretRef: 'secret:1', label: ' New ', secrets: { privateKeyPem: 'KEY-2' } });
    expect(stored()).toMatchObject({ label: 'New', privateKeyPem: 'KEY-2', username: 'admin' });
    expect(stored()).not.toHaveProperty('publicKeyFingerprintSha256');

    await expect(invoke(ipcChannels.keychain.update, { secretRef: 'secret:1', secrets: {} })).rejects.toThrow();
    await expect(invoke(ipcChannels.keychain.update, { secretRef: 'secret:gone', secrets: { password: 'p' } })).rejects.toThrow();
  });

  // RDP·VNC 는 계정(RDP 는 도메인까지)이 인증 정보에 있어 편집 창에서 고친다. 비운 칸은 지운다.
  it.each([
    ['a changed RDP account and domain', { kind: 'rdp', username: 'Administrator', domain: 'CORP', password: 'old' }, { kind: 'rdp', username: ' operator ', domain: 'LAB', password: 'new' }, { kind: 'rdp', username: 'operator', domain: 'LAB', password: 'new' }],
    ['an emptied RDP domain', { kind: 'rdp', username: 'Administrator', domain: 'CORP', password: 'pw' }, { kind: 'rdp', username: 'Administrator', password: 'pw' }, { kind: 'rdp', username: 'Administrator', password: 'pw' }],
    ['an emptied VNC account', { kind: 'vnc', username: 'alice', password: 'pw' }, { kind: 'vnc', password: 'pw' }, { kind: 'vnc', password: 'pw' }],
  ])('saves %s', async (_name, saved, secrets, expected) => {
    const ctx = createContext({ secrets: [secret('secret:1', saved)] });
    registerKnownHostsLogsKeychainIpcHandlers(ctx);
    await invoke(ipcChannels.keychain.update, { secretRef: 'secret:1', secrets });
    const { createdAt, updatedAt, ...stored } = ctx.vaults.getCredential('secret:1');
    expect(stored).toEqual({ secretRef: 'secret:1', label: 'Prod', ...expected });
  });

  it('logs a connection failure when the host key probe fails', async () => {
    const ctx = createContext({ hosts: [sshHost('host-1', { label: 'Unreachable' })] });
    ctx.resolveJumpHostTarget = vi.fn().mockResolvedValue(undefined);
    ctx.buildHostKeyProbeResult.mockRejectedValue(new Error('dial tcp 100.64.0.2:22: i/o timeout'));
    registerKnownHostsLogsKeychainIpcHandlers(ctx);

    await expect(invoke(ipcChannels.knownHosts.probeHost, { hostId: 'host-1' })).rejects.toThrow('i/o timeout');
    expect(ctx.activityLogs.append).toHaveBeenCalledWith(
      'error',
      'session',
      expect.objectContaining({ messageKey: 'knownHostsIpc.connectFailed' }),
      expect.objectContaining({ hostId: 'host-1', hostLabel: 'Unreachable' }),
    );
  });

  const contentOf = (ctx: any, hostId: string) => {
    const { secretRef, createdAt, updatedAt, ...content } = ctx.vaults.getCredential(ctx.vaults.getHost(hostId).secretRef);
    return content;
  };

  // 비밀번호로 붙던 호스트가 개인키를 쓰게 됐는데 방식을 그대로 두면, 없는 비밀번호로 붙으려다 실패한다.
  it('changes how every linked host signs in when the credential changes its method', async () => {
    const ctx = createContext({
      hosts: [sshHost('host-1', { secretRef: 'secret:1' }), sshHost('host-2', { secretRef: 'secret:1' }), sshHost('other', { secretRef: 'secret:2' })],
      secrets: [secret('secret:1', { password: 'old' }), secret('secret:2', { password: 'p' })],
    });
    registerKnownHostsLogsKeychainIpcHandlers(ctx);
    await invoke(ipcChannels.keychain.update, { secretRef: 'secret:1', secrets: { privateKeyPem: 'KEY' } });
    const written = ['host-1', 'host-2', 'other'].map((id) => ctx.vaults.personal.vault.get('hosts', id).authType);
    expect(written).toEqual(['privateKey', 'privateKey', 'password']);
  });

  it("creates host-specific clones from the replacement payload only, in the host's vault", async () => {
    const ctx = createContext({}, { 'team-1': { hosts: [sshHost('host-1', { label: 'Prod', secretRef: 'secret:1' }), sshHost('host-2', { secretRef: 'secret:1' })], secrets: [secret('secret:1', { password: 'shared' })] } });
    registerKnownHostsLogsKeychainIpcHandlers(ctx);

    const secrets = { certificateText: 'ssh-ed25519-cert-v01@openssh.com AAA', privateKeyPem: 'PRIVATE KEY' };
    await invoke(ipcChannels.keychain.cloneForHost, { hostId: 'host-1', sourceSecretRef: 'secret:1', secrets });
    expect(contentOf(ctx, 'host-1')).toEqual({ label: 'Prod', ...secrets });
    expect(ctx.vaults.getHost('host-1')).toMatchObject({ authType: 'certificate' });
    expect(ctx.vaults.getHost('host-2')).toMatchObject({ authType: 'password', secretRef: 'secret:1' });
    expect(ctx.vaults.getScope('team-1').credentials.list()).toHaveLength(2);
  });

  it.each([
    ['RDP', rdpHost, { kind: 'rdp', username: 'Administrator', domain: 'CORP', password: 'old' }, { kind: 'rdp', username: 'operator', domain: 'LAB', password: 'new' }],
    ['VNC', vncHost, { kind: 'vnc', password: 'old' }, { kind: 'vnc', username: 'alice', password: 'new' }],
  ])('gives a host its own %s credential, with its kind and account', async (_name, remoteHost, saved, secrets) => {
    const ctx = createContext({ hosts: [remoteHost('host-1', { secretRef: 'secret:1' }), remoteHost('host-2', { secretRef: 'secret:1' })], secrets: [secret('secret:1', saved)] });
    registerKnownHostsLogsKeychainIpcHandlers(ctx);

    await invoke(ipcChannels.keychain.cloneForHost, { hostId: 'host-1', sourceSecretRef: 'secret:1', secrets, label: 'Mine' });
    expect(contentOf(ctx, 'host-1')).toEqual({ label: 'Mine', ...secrets });
    // 함께 쓰던 호스트와 원래 것은 그대로다.
    expect(ctx.vaults.getHost('host-2')).toMatchObject({ secretRef: 'secret:1' });
    expect(ctx.vaults.getCredential('secret:1')).toMatchObject(saved);
  });

  it.each([
    ['a certificate without its key', {}, { certificateText: 'CERT' }, '개인키 내용을'],
    ['a passphrase without its key', {}, { passphrase: 'pp' }, '개인키 내용을'],
    ['nothing', {}, {}, '비밀번호를'],
    ['an RDP account without a password', { kind: 'rdp' }, { username: 'admin' }, '계정|비밀번호를'],
    ['an RDP password without an account', { kind: 'rdp' }, { password: 'pw' }, '계정을'],
  ])('refuses to save %s', async (_name, saved, secrets, reason) => {
    const ctx = createContext({ hosts: [sshHost('host-1', { secretRef: 'secret:1' })], secrets: [secret('secret:1', { password: 'old', ...saved })] });
    registerKnownHostsLogsKeychainIpcHandlers(ctx);
    await expect(invoke(ipcChannels.keychain.update, { secretRef: 'secret:1', secrets })).rejects.toThrow(new RegExp(reason));
    await expect(invoke(ipcChannels.keychain.cloneForHost, { hostId: 'host-1', sourceSecretRef: 'secret:1', secrets })).rejects.toThrow(new RegExp(reason));
    expect(ctx.vaults.personal.vault.pending()).toEqual([]);
  });

  it('refuses to split a credential the host does not use', async () => {
    const ctx = createContext({ hosts: [rdpHost('host-1', { secretRef: 'secret:other' }), ec2Host('host-2')], secrets: [secret('secret:1', { password: 'pw' })] });
    registerKnownHostsLogsKeychainIpcHandlers(ctx);
    for (const hostId of ['host-1', 'host-2', 'gone']) {
      await expect(invoke(ipcChannels.keychain.cloneForHost, { hostId, sourceSecretRef: 'secret:1', secrets: { password: 'new' } })).rejects.toThrow();
    }
    expect(ctx.vaults.personal.credentials.list()).toHaveLength(1);
  });
});

// 신뢰 범위를 렌더러가 정하게 두면 그것이 곧 우회 경로가 된다 — tailnet 밖에서 신뢰한 키를
// tailnet 안에서 통하게 만들 수 있다. 범위는 호스트 레코드가 정한다.
describe('known host trust scope', () => {
  const trusting = [
    ['trusting', ipcChannels.knownHosts.trust],
    ['replacing', ipcChannels.knownHosts.replace],
  ] as const;
  const input = (hostId: string, more: object = {}) => ({
    hostId, hostLabel: 'Prod', host: 'server', port: 22, algorithm: 'ssh-ed25519', publicKeyBase64: 'AAA', fingerprintSha256: 'SHA256:x', ...more,
  });
  function open(vaults?: VaultSet) {
    ipcHandlers.clear();
    const ctx = createContext({ hosts: [sshHost('in-net', { tailnetId: 'net-a' }), sshHost('plain')] });
    if (vaults) ctx.vaults = vaults;
    registerKnownHostsLogsKeychainIpcHandlers(ctx);
    const trusted = () => ctx.vaults.personal.knownHosts.list().map(({ tailnetId, host }: { tailnetId?: string; host: string }) => [host, tailnetId ?? null]);
    return { ctx, trusted };
  }

  it.each(trusting)('takes the tailnet from the host record, not from the renderer, when %s a key', async (_label, channel) => {
    const { trusted } = open();
    // 렌더러가 다른 범위를 주장한다.
    await invoke(channel, input('in-net', { tailnetId: 'net-attacker' }));
    expect(trusted()).toEqual([['server', 'net-a']]);
    await invoke(channel, input('plain', { host: 'other', tailnetId: 'net-attacker' }));
    expect(trusted()).toContainEqual(['other', null]);
  });

  // 팀 호스트의 키는 팀원 모두가 믿는다 — 신뢰는 그 호스트의 볼트에 둔다.
  it("stores trust in the host's own vault", async () => {
    const { ctx, trusted } = open(vaultsWith({}, { 'team-1': { hosts: [sshHost('team-host')] } }));
    await invoke(ipcChannels.knownHosts.trust, input('team-host'));
    expect(ctx.vaults.getScope('team-1').knownHosts.list()).toHaveLength(1);
    expect(trusted()).toEqual([]);
  });

  // 붙는 사이 팀에서 빠진 팀 호스트의 남은 물음에서 신뢰하면 — 그 호스트는 이제 어느 볼트에도 없다. 모르는 호스트를 개인으로 보는
  // scopeOfHost 로 두면 팀 호스트의 키가 개인 볼트로 새므로 받지 않는다.
  it.each(trusting)('refuses %s a key for a host that is in no vault', async (_label, channel) => {
    const { trusted } = open();
    await expect(invoke(channel, input('gone-team-host'))).rejects.toThrow('Host not found');
    expect(trusted()).toEqual([]);
  });

  it('still keeps a key for a hop that is not a saved host (no host id)', async () => {
    const { trusted } = open();
    await invoke(ipcChannels.knownHosts.trust, input('', { host: 'bastion.example.com' }));
    expect(trusted()).toEqual([['bastion.example.com', null]]);
  });
});

// 설정의 팀 묶음: 팀의 저장 자격 증명·호스트 키는 그 팀에서 읽고, 바꾸고, 지운다 — 멤버 모두에게 간다.
describe('team vault saved credentials and host keys', () => {
  beforeEach(() => {
    ipcHandlers.clear();
    electronMocks.clipboardWriteText.mockClear();
  });

  function createTeamContext() {
    const ctx = createContext({
      hosts: [sshHost('mine', { secretRef: 'secret:mine-1' })],
      secrets: [secret('secret:mine-1', { password: 'my-pw' }), secret('secret:mine-2', { password: 'p' })],
      knownHosts: [knownHost('kh-personal')],
    });
    const team = addTeam(ctx.vaults, 'team-1');
    seed(team, {
      hosts: [sshHost('team-host', { secretRef: 'secret:team' })],
      secrets: [secret('secret:team', { label: 'acme-db', password: 'team-pw' })],
      knownHosts: [knownHost('kh-team')],
    });
    registerKnownHostsLogsKeychainIpcHandlers(ctx);
    const vaults = ctx.vaults as VaultSet;
    const secretRefs = () => vaults.listScopes().map(({ credentials }) => credentials.list().map(({ secretRef }) => secretRef));
    const secretOf = (hostId: string) => (vaults.getHost(hostId) as SshHostRecord).secretRef;
    return { ctx, vaults, secretRefs, secretOf };
  }

  it('loads, copies and edits a team credential in the team, and keeps a personal one personal', async () => {
    const { vaults, secretRefs } = createTeamContext();
    await expect(invoke(ipcChannels.keychain.load, 'secret:team')).resolves.toMatchObject({ label: 'acme-db', password: 'team-pw' });
    await invoke(ipcChannels.keychain.copyPassword, 'secret:team');
    expect(electronMocks.clipboardWriteText).toHaveBeenCalledWith('team-pw');

    await invoke(ipcChannels.keychain.update, { secretRef: 'secret:team', secrets: { password: 'new-team-pw' } });
    expect(vaults.getScope('team-1')!.credentials.getById('secret:team')).toMatchObject({ label: 'acme-db', password: 'new-team-pw' });
    expect(secretRefs()).toEqual([['secret:mine-1', 'secret:mine-2'], ['secret:team']]);
    await expect(invoke(ipcChannels.keychain.load, 'secret:mine-1')).resolves.toMatchObject({ password: 'my-pw' });
  });

  // 하나씩 지우면 지울 때마다 저장·동기화·화면 새로 읽기가 돌고, 그러다 화면이 죽으면 반쯤 지운 채 남았다.
  it('removes several credentials at once, each in its own vault, and unlinks them from that vault\'s hosts', async () => {
    const { ctx, vaults, secretRefs, secretOf } = createTeamContext();
    const changes: string[] = [];
    vaults.onChange(({ vaultId }) => changes.push(vaultId));
    await invoke(ipcChannels.keychain.remove, ['secret:mine-1', 'secret:team', 'secret:mine-2']);

    expect(secretRefs()).toEqual([[], []]);
    expect([secretOf('mine'), secretOf('team-host')]).toEqual([null, null]);
    expect(changes).toEqual(['personal', 'team-1']);
    expect(ctx.activityLogs.append.mock.calls.map((call: unknown[]) => call[3])).toEqual([
      { vaultId: 'personal', secretRef: 'secret:mine-1' },
      { vaultId: 'personal', secretRef: 'secret:mine-2' },
      { vaultId: 'team-1', secretRef: 'secret:team' },
    ]);
  });

  // 보기만 하는 팀의 것은 거절한다. 같이 고른 개인 것도 지우지 않는다(전부 아니면 아무것도).
  it('refuses to remove a credential or host key of a team the user can only view', async () => {
    const { ctx, vaults, secretRefs } = createTeamContext();
    vaults.putTeam({ id: 'team-1', name: '팀', role: 'viewer', wrappedTeamDek: null });
    await expect(invoke(ipcChannels.keychain.remove, ['secret:mine-1', 'secret:team'])).rejects.toThrow('읽기 전용 팀입니다.');
    expect(secretRefs()).toEqual([['secret:mine-1', 'secret:mine-2'], ['secret:team']]);
    await expect(invoke(ipcChannels.knownHosts.remove, 'kh-team')).rejects.toThrow('읽기 전용 팀입니다.');
    expect(vaults.getScope('team-1')!.knownHosts.list()).toHaveLength(1);
    expect(ctx.activityLogs.append).not.toHaveBeenCalled();
  });

  it('removes a team host key from the team, a personal one from the personal vault', async () => {
    const { vaults } = createTeamContext();
    const ids = () => vaults.listScopes().map(({ knownHosts }) => knownHosts.list().map(({ id }) => id));
    await invoke(ipcChannels.knownHosts.remove, 'kh-team');
    expect(ids()).toEqual([['kh-personal'], []]);
    await invoke(ipcChannels.knownHosts.remove, 'kh-personal');
    expect(ids()).toEqual([[], []]);
  });
});
