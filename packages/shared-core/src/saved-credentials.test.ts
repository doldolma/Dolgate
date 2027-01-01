import { describe, expect, it } from 'vitest';
import type { AuthType } from './models';
import { authTypeFor, isBlankCredential, mergeCredential, missingCredentialField, sshAuthTypeOf, typedCredential } from './saved-credentials';

const key = { privateKeyPem: '키' };
const certificate = { ...key, certificateText: '인증서' };

describe('붙기에 빠진 필드', () => {
  it.each([
    ['rdp', undefined, { username: 'admin' }, 'password'],
    ['rdp', undefined, { password: '비밀' }, 'username'],
    ['rdp', undefined, { username: ' ', password: '비밀' }, 'username'],
    ['rdp', undefined, { username: 'admin', password: '비밀' }, null],
    ['vnc', undefined, { username: 'alice' }, 'password'],
    ['vnc', undefined, { password: '비밀' }, null],
    ['ssh', 'password', {}, 'password'],
    ['ssh', 'password', { password: ' ' }, null],
    ['ssh', 'privateKey', { password: '비밀' }, 'privateKeyPem'],
    ['ssh', 'privateKey', { privateKeyPem: '\n' }, 'privateKeyPem'],
    ['ssh', 'privateKey', key, null],
    ['ssh', 'certificate', key, 'certificateText'],
    ['ssh', 'certificate', { certificateText: '인증서' }, 'privateKeyPem'],
    ['ssh', 'certificate', certificate, null],
    ['ssh', 'agent', {}, null],
    ['ssh', 'keyboardInteractive', {}, null],
    ['serial', undefined, {}, null],
  ] as const)('%s %s %o → %s', (kind, authType, content, missing) => {
    expect(missingCredentialField({ kind, authType }, content)).toBe(missing);
  });

  it('아무것도 넣지 않은 것은 따로 가린다 — 접속할 때 묻는다', () => {
    expect(isBlankCredential({ kind: 'rdp', username: '', password: undefined })).toBe(true);
    for (const field of ['username', 'domain', 'password', 'passphrase', 'privateKeyPem', 'certificateText'] as const) {
      expect(isBlankCredential({ [field]: '값' })).toBe(false);
    }
  });
});

describe('화면에서 넣은 것', () => {
  // 방식을 바꿔 가며 다 넣어 둔 상태.
  const typed = { username: 'admin', domain: 'CORP', password: '비밀', passphrase: '암호', ...certificate };
  it.each([
    ['ssh', 'password', { password: '비밀' }],
    ['ssh', 'privateKey', { ...key, passphrase: '암호' }],
    ['ssh', 'certificate', { ...certificate, passphrase: '암호' }],
    ['ssh', 'agent', null],
    ['rdp', undefined, { kind: 'rdp', username: 'admin', domain: 'CORP', password: '비밀' }],
    ['vnc', undefined, { kind: 'vnc', username: 'admin', password: '비밀' }],
    ['serial', undefined, null],
  ] as const)('%s %s 에는 그 화면에 보이는 필드만 담는다', (kind, authType, expected) => {
    expect(typedCredential({ kind, authType }, typed)).toEqual(expected);
  });

  it('비운 필드는 싣지 않는다. 다 비웠으면 null 이다', () => {
    expect(typedCredential({ kind: 'rdp' }, { username: 'admin', domain: '', password: undefined })).toEqual({ kind: 'rdp', username: 'admin' });
    expect(typedCredential({ kind: 'rdp' }, { username: '', password: '' })).toBeNull();
    expect(typedCredential({ kind: 'ssh', authType: 'password' }, key)).toBeNull();
  });
});

describe('든 것과 인증 방식', () => {
  it.each([
    [{}, null],
    [{ password: null, privateKeyPem: null }, null],
    [{ password: '비밀' }, 'password'],
    [{ password: '비밀', ...key }, 'privateKey'],
    [certificate, 'certificate'],
    [{ certificateText: '인증서' }, null],
  ])('%o → %s', (content, authType) => {
    expect(sshAuthTypeOf(content)).toBe(authType);
  });

  // 적힌 방식으로 붙을 수 있으면 그대로다. 비밀번호와 키가 다 있으면 사용자가 고른 쪽이다.
  it.each<[AuthType, object, AuthType]>([
    ['password', { password: '비밀', ...key }, 'password'],
    ['privateKey', certificate, 'privateKey'],
    ['password', key, 'privateKey'],
    ['certificate', key, 'privateKey'],
    ['certificate', { password: '비밀' }, 'password'],
    ['password', {}, 'password'],
    ['agent', key, 'agent'],
    ['keyboardInteractive', { password: '비밀' }, 'keyboardInteractive'],
  ])('%s 로 적힌 호스트가 %o 를 쓰면 %s', (written, content, authType) => {
    expect(authTypeFor(written, content)).toBe(authType);
  });
});

describe('새로 넣은 것을 있던 것에 얹기', () => {
  const saved = { username: 'admin', domain: 'CORP', password: '처음', privateKeyPem: '앞 키', passphrase: '앞 암호', certificateText: '앞 인증서', publicKey: '앞 공개 키', keyBits: 256 };

  it('주지 않은 필드는 있던 것이고, 빈 글자는 비운 것이다', () => {
    const { domain, ...rest } = saved;
    expect(mergeCredential(saved, { domain: '', password: '새것', username: undefined })).toEqual({ ...rest, password: '새것' });
    expect(mergeCredential(null, { password: '새것', passphrase: undefined })).toEqual({ password: '새것' });
  });

  it('개인 키가 바뀌면 앞 키에 딸린 것은 버린다. 같은 키면 남는다', () => {
    expect(mergeCredential(saved, { privateKeyPem: '새 키', passphrase: '새 암호' })).toEqual({ username: 'admin', domain: 'CORP', password: '처음', privateKeyPem: '새 키', passphrase: '새 암호' });
    expect(mergeCredential(saved, { privateKeyPem: '앞 키', passphrase: '새 암호' })).toEqual({ ...saved, passphrase: '새 암호' });
  });
});
