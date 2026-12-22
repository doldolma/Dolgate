import { describe, expect, it } from 'vitest';
import {
  canUseSavedCredential,
  getUnusedSavedCredentialsAfterHostDeletion,
  type HostDraft,
  type HostRecord,
  type SecretMetadataRecord,
} from '@dolssh/shared-core';

const keychainEntries: SecretMetadataRecord[] = [
  {
    secretRef: 'secret:shared',
    label: 'Shared',
    hasPassword: true,
    hasPassphrase: false,
    hasManagedPrivateKey: false,
    hasCertificate: false,
    linkedHostCount: 2,
    updatedAt: '2025-01-01T00:00:00.000Z',
  },
  {
    secretRef: 'secret:single',
    label: 'Single',
    hasPassword: true,
    hasPassphrase: false,
    hasManagedPrivateKey: false,
    hasCertificate: false,
    linkedHostCount: 1,
    updatedAt: '2025-01-01T00:00:00.000Z',
  },
  {
    secretRef: 'secret:managed',
    label: 'Managed',
    hasPassword: true,
    hasPassphrase: false,
    hasManagedPrivateKey: false,
    hasCertificate: false,
    linkedHostCount: 1,
    updatedAt: '2025-01-01T00:00:00.000Z',
  },
];

const hosts: HostRecord[] = [
  {
    id: 'host-1',
    kind: 'ssh',
    label: 'One',
    hostname: 'one.example.com',
    port: 22,
    username: 'ubuntu',
    authType: 'password',
    privateKeyPath: null,
    secretRef: 'secret:shared',
    groupName: null,
    tags: [],
    terminalThemeId: null,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
  },
  {
    id: 'host-2',
    kind: 'ssh',
    label: 'Two',
    hostname: 'two.example.com',
    port: 22,
    username: 'ubuntu',
    authType: 'password',
    privateKeyPath: null,
    secretRef: 'secret:shared',
    groupName: null,
    tags: [],
    terminalThemeId: null,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
  },
  {
    id: 'host-3',
    kind: 'ssh',
    label: 'Three',
    hostname: 'three.example.com',
    port: 22,
    username: 'ubuntu',
    authType: 'password',
    privateKeyPath: null,
    secretRef: 'secret:single',
    groupName: null,
    tags: [],
    terminalThemeId: null,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
  },
  {
    id: 'host-4',
    kind: 'ssh',
    label: 'Four',
    hostname: 'four.example.com',
    port: 22,
    username: 'ubuntu',
    authType: 'password',
    privateKeyPath: null,
    secretRef: 'secret:managed',
    groupName: null,
    tags: [],
    terminalThemeId: null,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
  },
];

describe('getUnusedSavedCredentialsAfterHostDeletion', () => {
  it('returns a saved credential when the removed host was the last remaining usage', () => {
    expect(
      getUnusedSavedCredentialsAfterHostDeletion(hosts, keychainEntries, ['host-3']),
    ).toEqual(['secret:single']);
  });

  it('does not return a shared secret if another host still references it', () => {
    expect(
      getUnusedSavedCredentialsAfterHostDeletion(hosts, keychainEntries, ['host-1']),
    ).toEqual([]);
  });

  it('dedupes and returns a shared secret when all referencing hosts are deleted together', () => {
    expect(
      getUnusedSavedCredentialsAfterHostDeletion(hosts, keychainEntries, ['host-1', 'host-2']),
    ).toEqual(['secret:shared']);
  });

  it('also proposes credentials that used to be server-managed', () => {
    expect(
      getUnusedSavedCredentialsAfterHostDeletion(hosts, keychainEntries, ['host-4']),
    ).toEqual(['secret:managed']);
  });

  // 원격 화면 호스트도 같은 자격증명 저장소를 쓴다. 종류를 하나 빼먹으면 그 호스트를 지워도
  // 쓰는 데 없는 비밀번호가 키체인에 계속 남는다 — VNC 가 실제로 그랬다.
  it('RDP·VNC 호스트의 자격증명도 함께 지울 대상으로 찾는다', () => {
    const remoteScreenHosts = [
      ...hosts,
      { id: 'rdp-1', kind: 'rdp', secretRef: 'secret:rdp' },
      { id: 'vnc-1', kind: 'vnc', secretRef: 'secret:vnc' },
    ] as unknown as HostRecord[];
    const entries = [
      ...keychainEntries,
      { secretRef: 'secret:rdp', label: 'Win', kind: 'rdp' },
      { secretRef: 'secret:vnc', label: 'Console', kind: 'vnc' },
    ] as SecretMetadataRecord[];

    expect(
      getUnusedSavedCredentialsAfterHostDeletion(remoteScreenHosts, entries, ['rdp-1']),
    ).toEqual(['secret:rdp']);
    expect(
      getUnusedSavedCredentialsAfterHostDeletion(remoteScreenHosts, entries, ['vnc-1']),
    ).toEqual(['secret:vnc']);
  });

  // 같은 비밀번호를 여러 VNC 호스트에 쓰는 일은 흔하다(디스플레이만 다른 같은 기계).
  // 하나 지웠다고 지우면 남은 호스트가 조용히 못 붙는다.
  it('다른 VNC 호스트가 아직 쓰는 자격증명은 남긴다', () => {
    const sharedVncHosts = [
      { id: 'vnc-1', kind: 'vnc', secretRef: 'secret:vnc' },
      { id: 'vnc-2', kind: 'vnc', secretRef: 'secret:vnc' },
    ] as unknown as HostRecord[];
    const entries = [
      { secretRef: 'secret:vnc', label: 'Console', kind: 'vnc' },
    ] as SecretMetadataRecord[];

    expect(
      getUnusedSavedCredentialsAfterHostDeletion(sharedVncHosts, entries, ['vnc-1']),
    ).toEqual([]);
    expect(
      getUnusedSavedCredentialsAfterHostDeletion(sharedVncHosts, entries, ['vnc-1', 'vnc-2']),
    ).toEqual(['secret:vnc']);
  });
});

// 호스트 폼의 '저장된 인증 정보' 목록과 MCP 의 save_host 가 같이 쓰는 규칙.
describe('canUseSavedCredential', () => {
  const entry = (extra: Partial<SecretMetadataRecord>): SecretMetadataRecord => ({
    secretRef: 'secret:x',
    label: 'x',
    hasPassword: false,
    hasPassphrase: false,
    hasManagedPrivateKey: false,
    hasCertificate: false,
    linkedHostCount: 0,
    updatedAt: '2025-01-01T00:00:00.000Z',
    ...extra,
  });
  const ssh = (authType: string) =>
    ({ kind: 'ssh', label: '', hostname: 'h', port: 22, username: 'u', authType }) as unknown as HostDraft;
  const other = (kind: string) => ({ kind, label: '', hostname: 'h', port: 1 }) as unknown as HostDraft;

  it('gives ssh what its authentication needs, never an rdp credential', () => {
    expect(canUseSavedCredential(ssh('password'), entry({ hasPassword: true }))).toBe(true);
    expect(canUseSavedCredential(ssh('password'), entry({ hasManagedPrivateKey: true }))).toBe(false);
    expect(canUseSavedCredential(ssh('privateKey'), entry({ hasManagedPrivateKey: true }))).toBe(true);
    expect(canUseSavedCredential(ssh('privateKey'), entry({ hasPassword: true }))).toBe(false);
    expect(canUseSavedCredential(ssh('certificate'), entry({ hasManagedPrivateKey: true }))).toBe(false);
    expect(
      canUseSavedCredential(ssh('certificate'), entry({ hasManagedPrivateKey: true, hasCertificate: true })),
    ).toBe(true);
    expect(canUseSavedCredential(ssh('password'), entry({ kind: 'rdp', hasPassword: true }))).toBe(false);
  });

  it('gives rdp and vnc only a credential of their own kind with a password', () => {
    for (const kind of ['rdp', 'vnc'] as const) {
      expect(canUseSavedCredential(other(kind), entry({ kind, hasPassword: true }))).toBe(true);
      expect(canUseSavedCredential(other(kind), entry({ kind }))).toBe(false);
      expect(canUseSavedCredential(other(kind), entry({ hasPassword: true }))).toBe(false);
    }
    expect(canUseSavedCredential(other('rdp'), entry({ kind: 'vnc', hasPassword: true }))).toBe(false);
    expect(canUseSavedCredential(other('serial'), entry({ hasPassword: true }))).toBe(false);
  });
});
