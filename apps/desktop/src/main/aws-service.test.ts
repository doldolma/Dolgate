import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AwsProfileDetails, ManagedAwsProfilePayload } from '@shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromIni } from '@aws-sdk/credential-provider-ini';
import {
  AwsService,
  buildSshMetadataProbeCommands,
  teamAwsProfileName,
} from './aws-service';
import { AwsProfileRepository } from './database';
import {
  createTeamState,
  getDesktopStateStorage,
  resetDesktopStateStorageForTests,
} from './state-storage';
import { createTeamVaultScope, listStoredTeamAwsProfiles } from './team-vault-scope';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) =>
      name === 'userData'
        ? process.env.DOLSSH_USER_DATA_DIR ?? os.tmpdir()
        : os.tmpdir(),
    ),
    isPackaged: false,
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, 'utf8')),
    decryptString: vi.fn((value: Buffer) => Buffer.from(value).toString('utf8')),
  },
}));

const tempDirectories: string[] = [];

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function createTempAwsProfileDir() {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'dolssh-aws-profiles-'));
  tempDirectories.push(rootDir);
  return rootDir;
}

beforeEach(async () => {
  const userDataDir = await createTempAwsProfileDir();
  process.env.DOLSSH_USER_DATA_DIR = userDataDir;
  resetDesktopStateStorageForTests();
});

async function writeAwsProfileFiles(
  rootDir: string,
  input: {
    config?: string;
    credentials?: string;
  },
) {
  await mkdir(rootDir, { recursive: true });
  await writeFile(path.join(rootDir, 'config'), input.config ?? '', 'utf8');
  await writeFile(
    path.join(rootDir, 'credentials'),
    input.credentials ?? '',
    'utf8',
  );
}

const MANAGED_PROFILE_UPDATED_AT = '2026-07-17T00:00:00.000Z';

function managedStaticProfile(
  name: string,
  overrides: Partial<Extract<ManagedAwsProfilePayload, { kind: 'static' }>> = {},
): Extract<ManagedAwsProfilePayload, { kind: 'static' }> {
  return {
    id: `profile:${name}`,
    kind: 'static',
    name,
    region: null,
    accessKeyId: `AKIA${name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12)}`,
    secretAccessKey: `${name}-secret`,
    updatedAt: MANAGED_PROFILE_UPDATED_AT,
    ...overrides,
  };
}

function managedSsoProfile(
  name: string,
  overrides: Partial<Extract<ManagedAwsProfilePayload, { kind: 'sso' }>> = {},
): Extract<ManagedAwsProfilePayload, { kind: 'sso' }> {
  return {
    id: `profile:${name}`,
    kind: 'sso',
    name,
    region: null,
    ssoStartUrl: 'https://example.awsapps.com/start',
    ssoRegion: 'ap-northeast-2',
    ssoAccountId: '123456789012',
    ssoRoleName: 'AdministratorAccess',
    updatedAt: MANAGED_PROFILE_UPDATED_AT,
    ...overrides,
  };
}

function managedRoleProfile(
  name: string,
  sourceProfileId: string,
  overrides: Partial<Extract<ManagedAwsProfilePayload, { kind: 'role' }>> = {},
): Extract<ManagedAwsProfilePayload, { kind: 'role' }> {
  return {
    id: `profile:${name}`,
    kind: 'role',
    name,
    region: null,
    sourceProfileId,
    roleArn: 'arn:aws:iam::123456789012:role/Admin',
    updatedAt: MANAGED_PROFILE_UPDATED_AT,
    ...overrides,
  };
}

function createManagedAwsService(
  rootDir: string,
  profiles: ManagedAwsProfilePayload[] = [],
  externalRootDir = rootDir,
): AwsService {
  const repository = new AwsProfileRepository();
  repository.replaceAll(profiles);
  return new AwsService(repository, rootDir, externalRootDir);
}

async function writeSsoCacheToken(
  rootDir: string,
  fileName: string,
  token: Record<string, unknown>,
) {
  const cacheDir = path.join(rootDir, 'sso', 'cache');
  await mkdir(cacheDir, { recursive: true });
  await writeFile(path.join(cacheDir, fileName), JSON.stringify(token), 'utf8');
}

afterEach(async () => {
  resetDesktopStateStorageForTests();
  delete process.env.DOLSSH_USER_DATA_DIR;
  while (tempDirectories.length > 0) {
    const rootDir = tempDirectories.pop();
    if (!rootDir) {
      continue;
    }
    await rm(rootDir, { recursive: true, force: true });
  }
});

describe('AwsService.isManagedInstance', () => {
  it('returns true when the target instance is present in the managed instance list', async () => {
    const service = new AwsService() as unknown as {
      getSsmClient: ReturnType<typeof vi.fn>;
      isManagedInstance: (profileName: string, region: string, instanceId: string) => Promise<boolean>;
    };

    service.getSsmClient = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        InstanceInformationList: [{ InstanceId: 'i-123', PingStatus: 'Online' }],
      }),
    });

    await expect(service.isManagedInstance('default', 'ap-northeast-2', 'i-123')).resolves.toBe(true);
  });

  it('returns false when the instance is not currently managed by SSM', async () => {
    const service = new AwsService() as unknown as {
      getSsmClient: ReturnType<typeof vi.fn>;
      isManagedInstance: (profileName: string, region: string, instanceId: string) => Promise<boolean>;
    };

    service.getSsmClient = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        InstanceInformationList: [{ InstanceId: 'i-123', PingStatus: 'Inactive' }],
      }),
    });

    await expect(service.isManagedInstance('default', 'ap-northeast-2', 'i-123')).resolves.toBe(false);
  });

  it('returns false when Session Manager reports ConnectionLost', async () => {
    const service = new AwsService() as unknown as {
      getSsmClient: ReturnType<typeof vi.fn>;
      isManagedInstance: (profileName: string, region: string, instanceId: string) => Promise<boolean>;
    };

    service.getSsmClient = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        InstanceInformationList: [{ InstanceId: 'i-123', PingStatus: 'ConnectionLost' }],
      }),
    });

    await expect(service.isManagedInstance('default', 'ap-northeast-2', 'i-123')).resolves.toBe(false);
  });
});

describe('AwsService.listRegions', () => {
  function createListRegionsService(send: ReturnType<typeof vi.fn>) {
    const service = new AwsService() as unknown as {
      getEc2Client: ReturnType<typeof vi.fn>;
      listRegions: (profileName: string) => Promise<string[]>;
    };

    service.getEc2Client = vi.fn().mockReturnValue({ send });
    return service;
  }

  it('falls back to the built-in EC2 region list when DescribeRegions is denied', async () => {
    const service = createListRegionsService(
      vi.fn().mockRejectedValue(
        Object.assign(
          new Error(
            'You are not authorized to perform this operation.',
          ),
          { name: 'UnauthorizedOperation' },
        ),
      ),
    );

    const regions = await service.listRegions('readonly');

    expect(regions).toContain('ap-northeast-2');
    expect(regions).toContain('us-east-1');
    expect(regions).toContain('mx-central-1');
    expect(service.getEc2Client).toHaveBeenCalled();
  });

  it('keeps non-permission DescribeRegions failures visible', async () => {
    const service = createListRegionsService(
      vi.fn().mockRejectedValue(
        new Error(
          'Unable to locate credentials. You can configure credentials by running "aws configure".',
        ),
      ),
    );

    await expect(service.listRegions('broken')).rejects.toThrow(
      'Unable to locate credentials',
    );
  });

  it('falls back to the built-in EC2 region list when DescribeRegions returns an empty payload', async () => {
    const service = createListRegionsService(
      vi.fn().mockResolvedValue({ Regions: [] }),
    );

    await expect(service.listRegions('empty')).resolves.toContain('ap-northeast-2');
  });
});

describe('AwsService.getProfileStatus', () => {
  it('includes the configured region when the profile is authenticated', async () => {
    const service = new AwsService() as unknown as {
      readConfigValue: ReturnType<typeof vi.fn>;
      resolveSsoChainFromRoot: ReturnType<typeof vi.fn>;
      stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn>;
      getProfileStatus: (profileName: string) => Promise<{
        configuredRegion?: string | null;
        isAuthenticated: boolean;
      }>;
    };

    // 키로 답하게 해서 호출 순서에 묶이지 않게 한다.
    service.readConfigValue = vi.fn(async (_profileName: string, key: string) =>
      key === 'region' ? 'ap-northeast-2' : '',
    );
    service.resolveSsoChainFromRoot = vi.fn().mockResolvedValue(null);
    service.stsGetCallerIdentityFromRoot = vi.fn().mockResolvedValue({
      account: '123456789012',
      arn: 'arn:aws:iam::123456789012:user/test',
    });

    await expect(service.getProfileStatus('default')).resolves.toMatchObject({
      isAuthenticated: true,
      configuredRegion: 'ap-northeast-2',
    });
    expect(service.stsGetCallerIdentityFromRoot).toHaveBeenCalledWith(
      'default',
      expect.any(String),
      30_000,
    );
  });

  it('returns null configuredRegion when the profile has no default region', async () => {
    const service = new AwsService() as unknown as {
      readConfigValue: ReturnType<typeof vi.fn>;
      resolveSsoChainFromRoot: ReturnType<typeof vi.fn>;
      stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn>;
      getProfileStatus: (profileName: string) => Promise<{
        configuredRegion?: string | null;
        isAuthenticated: boolean;
      }>;
    };

    service.readConfigValue = vi.fn().mockResolvedValue('');
    service.resolveSsoChainFromRoot = vi.fn().mockResolvedValue(null);
    service.stsGetCallerIdentityFromRoot = vi
      .fn()
      .mockRejectedValue(new Error('credential missing'));

    await expect(service.getProfileStatus('default')).resolves.toMatchObject({
      isAuthenticated: false,
      configuredRegion: null,
    });
  });

  // isSsoProfile 은 브라우저 로그인을 시도할지 결정하는 유일한 플래그다 — SSH 연결(trust-auth),
  // SFTP, 포트포워딩, DNS 네 경로가 모두 이 값만 보고 분기한다. assume role 프로필은 SSO 설정을
  // source_profile 쪽에 두므로, 자기 섹션만 보면 false 가 되어 로그인 시도 없이 "저장된 자격
  // 증명으로 인증 실패" 로 끝났다.
  it('marks an assume-role profile as SSO when the source profile owns the login', async () => {
    const service = new AwsService() as unknown as {
      stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn>;
      getProfileStatusFromRoot: (
        profileName: string,
        awsRootDir: string,
      ) => Promise<{ isAuthenticated: boolean; isSsoProfile: boolean }>;
    };
    service.stsGetCallerIdentityFromRoot = vi
      .fn()
      .mockRejectedValue(new Error('The SSO session has expired'));

    const rootDir = await createTempAwsProfileDir();
    await writeAwsProfileFiles(rootDir, {
      config: `
[profile prod]
role_arn = arn:aws:iam::123456789012:role/Admin
source_profile = sso-base

[profile sso-base]
sso_session = corp

[sso-session corp]
sso_start_url = https://corp.awsapps.com/start
sso_region = us-east-1
`,
    });

    await expect(
      service.getProfileStatusFromRoot('prod', rootDir),
    ).resolves.toMatchObject({
      isAuthenticated: false,
      isSsoProfile: true,
    });
  });

  it('keeps an assume-role profile backed by static keys out of the browser login path', async () => {
    const service = new AwsService() as unknown as {
      stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn>;
      getProfileStatusFromRoot: (
        profileName: string,
        awsRootDir: string,
      ) => Promise<{ isAuthenticated: boolean; isSsoProfile: boolean }>;
    };
    service.stsGetCallerIdentityFromRoot = vi
      .fn()
      .mockRejectedValue(new Error('InvalidClientTokenId'));

    const rootDir = await createTempAwsProfileDir();
    await writeAwsProfileFiles(rootDir, {
      config: `
[profile prod]
role_arn = arn:aws:iam::123456789012:role/Admin
source_profile = keys
`,
      credentials: `
[keys]
aws_access_key_id = AKIAEXAMPLE
aws_secret_access_key = secret
`,
    });

    await expect(
      service.getProfileStatusFromRoot('prod', rootDir),
    ).resolves.toMatchObject({
      isAuthenticated: false,
      isSsoProfile: false,
    });
  });
});

describe('AwsService.buildManagedSessionEnvSpec', () => {
  it('returns the managed AWS session env patch and unset list', () => {
    const userDataDir = process.env.DOLSSH_USER_DATA_DIR;
    if (!userDataDir) {
      throw new Error('DOLSSH_USER_DATA_DIR is not configured for the test');
    }

    const service = new AwsService();
    const awsHomeDir = path.join(userDataDir, 'storage', 'aws');
    const awsRootDir = path.join(awsHomeDir, '.aws');

    expect(service.buildManagedSessionEnvSpec()).toEqual({
      env: {
        HOME: awsHomeDir,
        USERPROFILE: awsHomeDir,
        AWS_CONFIG_FILE: path.join(awsRootDir, 'config'),
        AWS_SHARED_CREDENTIALS_FILE: path.join(awsRootDir, 'credentials'),
      },
      unsetEnv: [
        'AWS_PROFILE',
        'AWS_DEFAULT_PROFILE',
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'AWS_SESSION_TOKEN',
        'AWS_REGION',
        'AWS_DEFAULT_REGION',
      ],
    });
  });
});

describe('AwsService.buildServerProxySessionEnvSpec', () => {
  it('resolves managed profile credentials into server-safe AWS env values', async () => {
    const rootDir = await createTempAwsProfileDir();
    await writeFile(
      path.join(rootDir, 'config'),
      ['[profile prod]', 'region = ap-southeast-2', ''].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(rootDir, 'credentials'),
      [
        '[prod]',
        'aws_access_key_id = AKIATEST123',
        'aws_secret_access_key = secret-value',
        'aws_session_token = token-value',
        '',
      ].join('\n'),
      'utf8',
    );

    const service = createManagedAwsService(rootDir, [
      managedStaticProfile('prod', {
        region: 'ap-southeast-2',
        accessKeyId: 'AKIATEST123',
        secretAccessKey: 'secret-value',
      }),
    ]);

    await expect(
      service.buildServerProxySessionEnvSpec('prod', 'ap-southeast-2'),
    ).resolves.toEqual({
      env: {
        AWS_ACCESS_KEY_ID: 'AKIATEST123',
        AWS_SECRET_ACCESS_KEY: 'secret-value',
        AWS_REGION: 'ap-southeast-2',
        AWS_DEFAULT_REGION: 'ap-southeast-2',
      },
      unsetEnv: [
        'AWS_SESSION_TOKEN',
        'AWS_PROFILE',
        'AWS_DEFAULT_PROFILE',
        'AWS_CONFIG_FILE',
        'AWS_SHARED_CREDENTIALS_FILE',
      ],
    });
  });
});

describe('AwsService.createProfile', () => {
  it('validates credentials first and writes the new profile when they are valid', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir) as unknown as {
      stsGetCallerIdentityWithStaticCredentials: ReturnType<typeof vi.fn>;
      createProfile: (input: {
        kind: 'static';
        profileName: string;
        accessKeyId: string;
        secretAccessKey: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.stsGetCallerIdentityWithStaticCredentials = vi
      .fn()
      .mockResolvedValue(undefined);

    await service.createProfile({
      kind: 'static',
      profileName: 'dolssh-prod',
      accessKeyId: 'AKIATEST123',
      secretAccessKey: 'secret-value',
      region: 'ap-northeast-2',
    });

    expect(service.stsGetCallerIdentityWithStaticCredentials).toHaveBeenCalledWith(
      expect.objectContaining({
        accessKeyId: 'AKIATEST123',
        secretAccessKey: 'secret-value',
        region: 'ap-northeast-2',
      }),
    );
    const config = await readFile(path.join(rootDir, 'config'), 'utf8');
    const credentials = await readFile(path.join(rootDir, 'credentials'), 'utf8');
    expect(config).toContain('[profile dolssh-prod]');
    expect(config).toContain('region = ap-northeast-2');
    expect(credentials).toContain('[dolssh-prod]');
    expect(credentials).toContain('aws_access_key_id = AKIATEST123');
    expect(credentials).toContain('aws_secret_access_key = secret-value');
  });

  it('rejects duplicate profile names before validation or writes', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [
      managedStaticProfile('dolssh-prod', {
        region: 'ap-northeast-2',
        accessKeyId: 'AKIAEXISTING',
        secretAccessKey: 'secret',
      }),
    ]) as unknown as {
      stsGetCallerIdentityWithStaticCredentials: ReturnType<typeof vi.fn>;
      createProfile: (input: {
        kind: 'static';
        profileName: string;
        accessKeyId: string;
        secretAccessKey: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.stsGetCallerIdentityWithStaticCredentials = vi.fn();

    await expect(
      service.createProfile({
        kind: 'static',
        profileName: 'dolssh-prod',
        accessKeyId: 'AKIATEST123',
        secretAccessKey: 'secret-value',
        region: null,
      }),
    ).rejects.toThrow('같은 이름의 AWS 프로필이 이미 존재합니다.');
    expect(service.stsGetCallerIdentityWithStaticCredentials).not.toHaveBeenCalled();
  });

  it('does not write a region when it is omitted', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir) as unknown as {
      stsGetCallerIdentityWithStaticCredentials: ReturnType<typeof vi.fn>;
      createProfile: (input: {
        kind: 'static';
        profileName: string;
        accessKeyId: string;
        secretAccessKey: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.stsGetCallerIdentityWithStaticCredentials = vi
      .fn()
      .mockResolvedValue(undefined);

    await service.createProfile({
      kind: 'static',
      profileName: 'dolssh-prod',
      accessKeyId: 'AKIATEST123',
      secretAccessKey: 'secret-value',
      region: null,
    });

    const config = await readFile(path.join(rootDir, 'config'), 'utf8');
    const credentials = await readFile(path.join(rootDir, 'credentials'), 'utf8');
    expect(config).not.toContain('region =');
    expect(config).not.toContain('[profile dolssh-prod]');
    expect(credentials).toContain('[dolssh-prod]');
  });

  it('fails validation without writing any profile values when credentials are invalid', async () => {
    const service = new AwsService() as unknown as {
      listProfiles: ReturnType<typeof vi.fn>;
      stsGetCallerIdentityWithStaticCredentials: ReturnType<typeof vi.fn>;
      saveStaticProfileValues: ReturnType<typeof vi.fn>;
      createProfile: (input: {
        kind: 'static';
        profileName: string;
        accessKeyId: string;
        secretAccessKey: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.listProfiles = vi.fn().mockResolvedValue([]);
    service.stsGetCallerIdentityWithStaticCredentials = vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error('The security token included in the request is invalid.'),
          { name: 'InvalidClientTokenId' },
        ),
      );
    service.saveStaticProfileValues = vi.fn();

    await expect(
      service.createProfile({
        kind: 'static',
        profileName: 'dolssh-prod',
        accessKeyId: 'AKIATEST123',
        secretAccessKey: 'secret-value',
        region: null,
      }),
    ).rejects.toThrow(
      '입력한 Access Key 또는 Secret이 올바르지 않습니다. Access Key가 잘못되었거나 비활성화되었을 수 있습니다. AWS 자격 증명을 다시 확인해 주세요.',
    );
    expect(service.saveStaticProfileValues).not.toHaveBeenCalled();
  });

  it('keeps unmapped validation errors as raw messages for debugging', async () => {
    const service = new AwsService() as unknown as {
      listProfiles: ReturnType<typeof vi.fn>;
      stsGetCallerIdentityWithStaticCredentials: ReturnType<typeof vi.fn>;
      saveStaticProfileValues: ReturnType<typeof vi.fn>;
      createProfile: (input: {
        kind: 'static';
        profileName: string;
        accessKeyId: string;
        secretAccessKey: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.listProfiles = vi.fn().mockResolvedValue([]);
    service.stsGetCallerIdentityWithStaticCredentials = vi
      .fn()
      .mockRejectedValue(new Error('mystery validation failure'));
    service.saveStaticProfileValues = vi.fn();

    await expect(
      service.createProfile({
        kind: 'static',
        profileName: 'dolssh-prod',
        accessKeyId: 'AKIATEST123',
        secretAccessKey: 'secret-value',
        region: null,
      }),
    ).rejects.toThrow('mystery validation failure');
    expect(service.saveStaticProfileValues).not.toHaveBeenCalled();
  });

  it('translates AssumeRole access denied errors for role profiles', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [
      managedStaticProfile('default', {
        region: 'ap-northeast-2',
        accessKeyId: 'AKIADEFAULT1234',
        secretAccessKey: 'default-secret',
      }),
    ]) as unknown as {
      stsAssumeRoleWithSourceProfile: ReturnType<typeof vi.fn>;
      createProfile: (input: {
        kind: 'role';
        profileName: string;
        sourceProfileName: string;
        roleArn: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.stsAssumeRoleWithSourceProfile = vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error('User is not authorized to perform sts:AssumeRole'),
          { name: 'AccessDenied' },
        ),
      );

    await expect(
      service.createProfile({
        kind: 'role',
        profileName: 'prod-admin',
        sourceProfileName: 'default',
        roleArn: 'arn:aws:iam::123456789012:role/Admin',
        region: null,
      }),
    ).rejects.toThrow(
      '선택한 source profile로 이 Role을 Assume할 수 없습니다. IAM 권한과 대상 role trust policy를 확인해 주세요.',
    );
  });

  it('validates role profiles by assuming the role with the selected source profile', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [
      managedStaticProfile('default', {
        region: 'ap-northeast-2',
        accessKeyId: 'AKIADEFAULT1234',
        secretAccessKey: 'default-secret',
      }),
    ]) as unknown as {
      stsAssumeRoleWithSourceProfile: ReturnType<typeof vi.fn>;
      createProfile: (input: {
        kind: 'role';
        profileName: string;
        sourceProfileName: string;
        roleArn: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.stsAssumeRoleWithSourceProfile = vi.fn().mockResolvedValue(undefined);

    await service.createProfile({
      kind: 'role',
      profileName: 'prod-admin',
      sourceProfileName: 'default',
      roleArn: 'arn:aws:iam::123456789012:role/Admin',
      region: 'ap-northeast-2',
    });

    expect(service.stsAssumeRoleWithSourceProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceProfileName: 'default',
        roleArn: 'arn:aws:iam::123456789012:role/Admin',
        sessionName: expect.stringMatching(/^dolssh-validate-\d+$/),
      }),
    );

    const config = await readFile(path.join(rootDir, 'config'), 'utf8');
    expect(config).toContain('[profile prod-admin]');
    expect(config).toContain('role_arn = arn:aws:iam::123456789012:role/Admin');
    expect(config).toContain('source_profile = default');
    expect(config).toContain('region = ap-northeast-2');
  });

  it('translates invalid or expired SSO sessions during role validation', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [
      managedSsoProfile('default', { ssoRoleName: 'developer' }),
    ]) as unknown as {
      stsAssumeRoleWithSourceProfile: ReturnType<typeof vi.fn>;
      createProfile: (input: {
        kind: 'role';
        profileName: string;
        sourceProfileName: string;
        roleArn: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.stsAssumeRoleWithSourceProfile = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'Error when retrieving token from sso: Token has expired and refresh failed',
        ),
      );

    await expect(
      service.createProfile({
        kind: 'role',
        profileName: 'prod-admin',
        sourceProfileName: 'default',
        roleArn: 'arn:aws:iam::123456789012:role/Admin',
        region: null,
      }),
    ).rejects.toThrow(
      '선택한 source profile의 AWS SSO 로그인 세션이 유효하지 않습니다. 먼저 해당 source profile로 다시 로그인해 주세요.',
    );
  });

  it('translates RoleArn parameter validation errors during role validation', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [
      managedStaticProfile('default', {
        region: 'ap-northeast-2',
        accessKeyId: 'AKIADEFAULT1234',
        secretAccessKey: 'default-secret',
      }),
    ]) as unknown as {
      stsAssumeRoleWithSourceProfile: ReturnType<typeof vi.fn>;
      createProfile: (input: {
        kind: 'role';
        profileName: string;
        sourceProfileName: string;
        roleArn: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.stsAssumeRoleWithSourceProfile = vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error(
            'Invalid length for parameter RoleArn, value: 18, valid min length: 20',
          ),
          { name: 'ValidationError' },
        ),
      );

    await expect(
      service.createProfile({
        kind: 'role',
        profileName: 'prod-admin',
        sourceProfileName: 'default',
        roleArn: 'arn:aws:iam::short',
        region: null,
      }),
    ).rejects.toThrow(
      '입력한 Role ARN이 올바르지 않거나 대상 Role을 찾을 수 없습니다. Role ARN 형식과 대상 Role을 다시 확인해 주세요.',
    );
  });

  it('translates final SSO role validation failures', async () => {
    const rootDir = await createTempAwsProfileDir();
    const homeDir = await createTempAwsProfileDir();
    const awsRootDir = path.join(homeDir, '.aws');
    await writeAwsProfileFiles(awsRootDir, {});

    const service = createManagedAwsService(rootDir) as unknown as {
      listProfiles: ReturnType<typeof vi.fn>;
      stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn>;
      pendingSsoPreparations: Map<string, unknown>;
      createProfile: (input: {
        kind: 'sso';
        profileName: string;
        ssoStartUrl: string;
        ssoRegion: string;
        region?: string | null;
        preparationToken: string;
        ssoSessionName: string;
        ssoAccountId: string;
        ssoRoleName: string;
      }) => Promise<void>;
    };

    service.listProfiles = vi.fn().mockResolvedValue([]);
    service.stsGetCallerIdentityFromRoot = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'The SSO session associated with this profile has expired or is otherwise invalid. To refresh this SSO session run aws sso login with the corresponding profile.',
        ),
      );
    service.pendingSsoPreparations.set('prep-token', {
      preparationToken: 'prep-token',
      profileName: 'corp-sso',
      ssoSessionName: 'corp-sso',
      ssoStartUrl: 'https://example.awsapps.com/start',
      ssoRegion: 'ap-northeast-2',
      region: 'ap-northeast-2',
      awsRootDir,
      homeDir,
      expiresAt: Date.now() + 60_000,
      accounts: [],
      rolesByAccountId: {},
    });

    await expect(
      service.createProfile({
        kind: 'sso',
        profileName: 'corp-sso',
        ssoStartUrl: 'https://example.awsapps.com/start',
        ssoRegion: 'ap-northeast-2',
        region: 'ap-northeast-2',
        preparationToken: 'prep-token',
        ssoSessionName: 'corp-sso',
        ssoAccountId: '123456789012',
        ssoRoleName: 'AdministratorAccess',
      }),
    ).rejects.toThrow(
      '선택한 account/role로 인증을 완료하지 못했습니다. 다시 로그인하거나 다른 role을 선택해 주세요.',
    );
  });

  it('persists the prepared SSO token cache into the managed store after successful validation', async () => {
    const rootDir = await createTempAwsProfileDir();
    const homeDir = await createTempAwsProfileDir();
    const awsRootDir = path.join(homeDir, '.aws');
    await writeAwsProfileFiles(awsRootDir, {
      config: [
        '[profile corp-sso]',
        'sso_session = corp-sso',
        'region = ap-northeast-2',
        '',
        '[sso-session corp-sso]',
        'sso_start_url = https://example.awsapps.com/start',
        'sso_region = ap-northeast-2',
        '',
      ].join('\n'),
      credentials: '',
    });
    await mkdir(path.join(awsRootDir, 'sso', 'cache'), { recursive: true });
    await writeFile(
      path.join(awsRootDir, 'sso', 'cache', 'token.json'),
      JSON.stringify({
        accessToken: 'prepared-token',
        expiresAt: '2026-04-10T01:00:00.000Z',
        startUrl: 'https://example.awsapps.com/start',
        region: 'ap-northeast-2',
      }),
      'utf8',
    );

    const service = new AwsService(rootDir) as unknown as {
      stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn>;
      pendingSsoPreparations: Map<string, unknown>;
      createProfile: (input: {
        kind: 'sso';
        profileName: string;
        ssoStartUrl: string;
        ssoRegion: string;
        region?: string | null;
        preparationToken: string;
        ssoSessionName: string;
        ssoAccountId: string;
        ssoRoleName: string;
      }) => Promise<void>;
    };

    service.stsGetCallerIdentityFromRoot = vi.fn().mockResolvedValue({
      account: '123456789012',
      arn: 'arn:aws:sts::123456789012:assumed-role/AdministratorAccess/dolssh',
    });
    service.pendingSsoPreparations.set('prep-token', {
      preparationToken: 'prep-token',
      profileName: 'corp-sso',
      ssoSessionName: 'corp-sso',
      ssoStartUrl: 'https://example.awsapps.com/start',
      ssoRegion: 'ap-northeast-2',
      region: 'ap-northeast-2',
      awsRootDir,
      homeDir,
      expiresAt: Date.now() + 60_000,
      accounts: [],
      rolesByAccountId: {},
    });

    await service.createProfile({
      kind: 'sso',
      profileName: 'corp-sso',
      ssoStartUrl: 'https://example.awsapps.com/start',
      ssoRegion: 'ap-northeast-2',
      region: 'ap-northeast-2',
      preparationToken: 'prep-token',
      ssoSessionName: 'corp-sso',
      ssoAccountId: '123456789012',
      ssoRoleName: 'AdministratorAccess',
    });

    const managedConfig = await readFile(path.join(rootDir, 'config'), 'utf8');
    const managedToken = await readFile(
      path.join(rootDir, 'sso', 'cache', 'token.json'),
      'utf8',
    );

    expect(managedConfig).toContain('[profile corp-sso]');
    expect(managedConfig).toContain('sso_account_id = 123456789012');
    expect(managedConfig).toContain('sso_role_name = AdministratorAccess');
    expect(JSON.parse(managedToken)).toMatchObject({
      accessToken: 'prepared-token',
      startUrl: 'https://example.awsapps.com/start',
      region: 'ap-northeast-2',
    });
  });

});

describe('AwsService AWS profile management', () => {
  it('removes pending SSO preparation roots when account artifacts are purged', async () => {
    const managedRootDir = await createTempAwsProfileDir();
    const preparationHomeDir = await createTempAwsProfileDir();
    const preparationAwsRootDir = path.join(preparationHomeDir, '.aws');
    await writeSsoCacheToken(preparationAwsRootDir, 'pending.json', {
      accessToken: 'pending-token',
    });
    const service = createManagedAwsService(managedRootDir) as unknown as {
      pendingSsoPreparations: Map<string, Record<string, unknown>>;
      purgeManagedProfileArtifacts: () => Promise<void>;
    };
    service.pendingSsoPreparations.set('pending-token', {
      preparationToken: 'pending-token',
      profileName: 'corp-sso',
      ssoSessionName: 'corp-sso',
      ssoStartUrl: 'https://example.awsapps.com/start',
      ssoRegion: 'ap-northeast-2',
      region: 'ap-northeast-2',
      awsRootDir: preparationAwsRootDir,
      homeDir: preparationHomeDir,
      expiresAt: Date.now() + 60_000,
      accounts: [],
      rolesByAccountId: {},
    });

    await service.purgeManagedProfileArtifacts();

    expect(service.pendingSsoPreparations.size).toBe(0);
    await expect(
      readFile(path.join(preparationAwsRootDir, 'sso', 'cache', 'pending.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cancels an in-flight SSO preparation across an account purge', async () => {
    const managedRootDir = await createTempAwsProfileDir();
    const preparationHomeDir = await createTempAwsProfileDir();
    const preparationAwsRootDir = path.join(preparationHomeDir, '.aws');
    await writeAwsProfileFiles(preparationAwsRootDir, {});
    const login = createDeferred<{ accessToken: string }>();
    const service = createManagedAwsService(managedRootDir) as unknown as {
      createTempAwsRoot: ReturnType<typeof vi.fn>;
      performSsoLoginForRoot: ReturnType<typeof vi.fn>;
      listSsoAccounts: ReturnType<typeof vi.fn>;
      listSsoRolesForAccount: ReturnType<typeof vi.fn>;
      pendingSsoPreparations: Map<string, unknown>;
      prepareSsoProfile: (input: {
        profileName: string;
        ssoStartUrl: string;
        ssoRegion: string;
        region?: string | null;
      }) => Promise<unknown>;
      purgeManagedProfileArtifacts: () => Promise<void>;
    };
    service.createTempAwsRoot = vi.fn().mockResolvedValue({
      homeDir: preparationHomeDir,
      awsRootDir: preparationAwsRootDir,
    });
    service.performSsoLoginForRoot = vi.fn().mockReturnValue(login.promise);
    service.listSsoAccounts = vi.fn().mockResolvedValue([
      {
        accountId: '123456789012',
        accountName: 'Example',
        emailAddress: 'aws@example.com',
      },
    ]);
    service.listSsoRolesForAccount = vi.fn().mockResolvedValue([
      { accountId: '123456789012', roleName: 'AdministratorAccess' },
    ]);

    const preparation = service.prepareSsoProfile({
      profileName: 'corp-sso',
      ssoStartUrl: 'https://example.awsapps.com/start',
      ssoRegion: 'ap-northeast-2',
      region: 'ap-northeast-2',
    });
    await vi.waitFor(() => {
      expect(service.performSsoLoginForRoot).toHaveBeenCalledOnce();
    });

    await service.purgeManagedProfileArtifacts();
    await expect(readFile(path.join(preparationAwsRootDir, 'config'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    login.resolve({ accessToken: 'late-token' });
    await expect(preparation).rejects.toThrow(
      '계정이 변경되어 AWS SSO 로그인을 취소했습니다.',
    );
    expect(service.pendingSsoPreparations.size).toBe(0);
  });

  it('treats managed files as runtime output and does not restore stale account profiles', async () => {
    const managedRootDir = await createTempAwsProfileDir();
    const externalRootDir = await createTempAwsProfileDir();
    await writeAwsProfileFiles(managedRootDir, {
      config: ['[profile legacy]', 'region = ap-northeast-2', ''].join('\n'),
      credentials: [
        '[legacy]',
        'aws_access_key_id = AKIALEGACY1234',
        'aws_secret_access_key = legacy-secret',
        '',
      ].join('\n'),
    });
    await writeSsoCacheToken(managedRootDir, 'old-account.json', {
      accessToken: 'old-account-token',
    });

    const repository = new AwsProfileRepository();
    const service = new AwsService(
      repository,
      managedRootDir,
      externalRootDir,
    );

    await expect(service.listProfiles()).resolves.toEqual([]);
    await expect(readFile(path.join(managedRootDir, 'config'), 'utf8')).resolves.toBe('');
    await expect(readFile(path.join(managedRootDir, 'credentials'), 'utf8')).resolves.toBe('');

    repository.upsert({
      id: 'current-profile',
      kind: 'static',
      name: 'current',
      region: 'ap-northeast-2',
      accessKeyId: 'AKIACURRENT1234',
      secretAccessKey: 'current-secret',
      updatedAt: '2026-07-17T00:00:00.000Z',
    });
    await service.materializeManagedProfiles();
    await service.purgeManagedProfileArtifacts();

    await expect(service.listProfiles()).resolves.toEqual([]);
    await expect(readFile(path.join(managedRootDir, 'config'), 'utf8')).resolves.toBe('');
    await expect(readFile(path.join(managedRootDir, 'credentials'), 'utf8')).resolves.toBe('');
    await expect(
      readFile(path.join(managedRootDir, 'sso', 'cache', 'old-account.json'), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // A stale process may rewrite the old runtime files after the purge. A
    // restarted app still overwrites them from the empty state source of truth.
    await writeAwsProfileFiles(managedRootDir, {
      credentials: [
        '[legacy]',
        'aws_access_key_id = AKIALEGACY1234',
        'aws_secret_access_key = legacy-secret',
        '',
      ].join('\n'),
    });
    const restartedService = new AwsService(
      repository,
      managedRootDir,
      externalRootDir,
    );

    await expect(restartedService.listProfiles()).resolves.toEqual([]);
    await expect(readFile(path.join(managedRootDir, 'credentials'), 'utf8')).resolves.toBe('');
  });

  it('copies the local sso cache into temp aws roots for profile validation', async () => {
    const rootDir = await createTempAwsProfileDir();
    await writeAwsProfileFiles(rootDir, {
      config: [
        '[default]',
        'sso_session = corp-session',
        '',
        '[sso-session corp-session]',
        'sso_start_url = https://example.awsapps.com/start',
        'sso_region = ap-northeast-2',
        '',
      ].join('\n'),
      credentials: '',
    });
    await mkdir(path.join(rootDir, 'sso', 'cache'), { recursive: true });
    await writeFile(
      path.join(rootDir, 'sso', 'cache', 'token.json'),
      JSON.stringify({ accessToken: 'cached-token' }),
      'utf8',
    );

    const service = new AwsService(rootDir) as unknown as {
      createTempAwsRoot: () => Promise<{ homeDir: string; awsRootDir: string }>;
      destroyTempAwsRoot: (homeDir: string) => Promise<void>;
    };

    const tempRoot = await service.createTempAwsRoot();
    tempDirectories.push(tempRoot.homeDir);

    const copiedToken = await readFile(
      path.join(tempRoot.awsRootDir, 'sso', 'cache', 'token.json'),
      'utf8',
    );

    expect(JSON.parse(copiedToken)).toMatchObject({
      accessToken: 'cached-token',
    });

    await service.destroyTempAwsRoot(tempRoot.homeDir);
  });

  it('classifies managed profile details and never exposes raw secrets', async () => {
    const rootDir = await createTempAwsProfileDir();
    const staticProfile = managedStaticProfile('static-profile', {
      region: 'ap-northeast-2',
      accessKeyId: 'AKIATEST12345678',
      secretAccessKey: 'secret-value',
    });
    const service = createManagedAwsService(rootDir, [
      staticProfile,
      managedSsoProfile('sso-profile'),
      managedRoleProfile('role-profile', staticProfile.id),
    ]) as unknown as {
      getProfileStatusFromRoot: ReturnType<typeof vi.fn>;
      getProfileDetails: (profileName: string) => Promise<AwsProfileDetails>;
    };

    service.getProfileStatusFromRoot = vi.fn().mockImplementation(async (profileName: string) => ({
      profileName,
      available: true,
      isSsoProfile: profileName === 'sso-profile',
      isAuthenticated: profileName !== 'unknown-profile',
      configuredRegion:
        profileName === 'static-profile'
          ? 'ap-northeast-2'
          : profileName === 'unknown-profile'
            ? 'us-east-1'
            : null,
      accountId: null,
      arn: null,
      errorMessage: null,
    }));

    await expect(service.getProfileDetails('static-profile')).resolves.toMatchObject({
      kind: 'static',
      maskedAccessKeyId: 'AKIA********5678',
      hasSecretAccessKey: true,
      hasSessionToken: false,
    });
    await expect(service.getProfileDetails('sso-profile')).resolves.toMatchObject({
      kind: 'sso',
      ssoSession: expect.stringMatching(/^dolssh-[0-9a-f]{12}$/),
      ssoStartUrl: 'https://example.awsapps.com/start',
      ssoRegion: 'ap-northeast-2',
      ssoAccountId: '123456789012',
      ssoRoleName: 'AdministratorAccess',
      orphanedSsoSessionName: expect.stringMatching(/^dolssh-[0-9a-f]{12}$/),
    });
    await expect(service.getProfileDetails('role-profile')).resolves.toMatchObject({
      kind: 'role',
      roleArn: 'arn:aws:iam::123456789012:role/Admin',
      sourceProfile: 'static-profile',
    });
  });

  it('uses a shorter timeout when loading profile details', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [
      managedStaticProfile('static-profile', {
        region: 'ap-northeast-2',
        accessKeyId: 'AKIATEST12345678',
        secretAccessKey: 'secret-value',
      }),
    ]) as unknown as {
      readConfigValue: ReturnType<typeof vi.fn>;
      stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn>;
      getProfileDetails: (profileName: string) => Promise<AwsProfileDetails>;
    };

    service.readConfigValue = vi
      .fn()
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('ap-northeast-2');
    service.stsGetCallerIdentityFromRoot = vi.fn().mockResolvedValue({
      account: '123456789012',
      arn: 'arn:aws:iam::123456789012:user/test',
    });

    await expect(service.getProfileDetails('static-profile')).resolves.toMatchObject({
      profileName: 'static-profile',
      kind: 'static',
    });
    expect(service.stsGetCallerIdentityFromRoot).toHaveBeenCalledWith(
      'static-profile',
      expect.any(String),
      8_000,
    );
  });

  it('imports external profiles into the managed store and carries role and sso dependencies with them', async () => {
    const managedRootDir = await createTempAwsProfileDir();
    const externalRootDir = await createTempAwsProfileDir();
    await writeAwsProfileFiles(externalRootDir, {
      config: [
        '[profile base-static]',
        'region = ap-northeast-2',
        '',
        '[profile admin-role]',
        'role_arn = arn:aws:iam::123456789012:role/Admin',
        'source_profile = base-static',
        '',
        '[profile corp-sso]',
        'sso_session = corp-session',
        'sso_account_id = 123456789012',
        'sso_role_name = AdministratorAccess',
        'region = ap-northeast-2',
        '',
        '[sso-session corp-session]',
        'sso_start_url = https://example.awsapps.com/start',
        'sso_region = ap-northeast-2',
        'sso_registration_scopes = sso:account:access',
        '',
      ].join('\n'),
      credentials: [
        '[base-static]',
        'aws_access_key_id = AKIATEST12345678',
        'aws_secret_access_key = secret-value',
        '',
      ].join('\n'),
    });
    await mkdir(path.join(externalRootDir, 'sso', 'cache'), { recursive: true });
    await writeFile(
      path.join(externalRootDir, 'sso', 'cache', 'token.json'),
      JSON.stringify({ accessToken: 'external-only-token' }),
      'utf8',
    );

    const service = createManagedAwsService(
      managedRootDir,
      [],
      externalRootDir,
    );

    await expect(
      service.importExternalProfiles({
        profileNames: ['admin-role', 'corp-sso'],
      }),
    ).resolves.toEqual({
      importedProfileNames: ['admin-role', 'base-static', 'corp-sso'],
      skippedProfileNames: [],
    });

    const managedConfig = await readFile(path.join(managedRootDir, 'config'), 'utf8');
    const managedCredentials = await readFile(
      path.join(managedRootDir, 'credentials'),
      'utf8',
    );

    expect(managedConfig).toContain('[profile base-static]');
    expect(managedConfig).toContain('[profile admin-role]');
    expect(managedConfig).toContain('source_profile = base-static');
    expect(managedConfig).toContain('[profile corp-sso]');
    expect(managedConfig).toMatch(/sso_session = dolssh-[0-9a-f]{12}/);
    expect(managedConfig).toMatch(/\[sso-session dolssh-[0-9a-f]{12}\]/);
    expect(managedCredentials).toContain('[base-static]');
    await expect(
      readFile(path.join(managedRootDir, 'sso', 'cache', 'token.json'), 'utf8'),
    ).resolves.toEqual(
      JSON.stringify({ accessToken: 'external-only-token' }),
    );
  });

  it('backfills the managed sso cache from the external root on first managed-profile init', async () => {
    const managedRootDir = await createTempAwsProfileDir();
    const externalRootDir = await createTempAwsProfileDir();
    await writeSsoCacheToken(externalRootDir, 'token.json', {
      accessToken: 'external-backfill-token',
      expiresAt: '2026-04-11T00:00:00.000Z',
      startUrl: 'https://example.awsapps.com/start',
      region: 'ap-northeast-2',
    });

    const service = new AwsService(managedRootDir, externalRootDir);

    await expect(service.listProfiles()).resolves.toEqual([]);
    await expect(
      readFile(path.join(managedRootDir, 'sso', 'cache', 'token.json'), 'utf8'),
    ).resolves.toEqual(
      JSON.stringify({
        accessToken: 'external-backfill-token',
        expiresAt: '2026-04-11T00:00:00.000Z',
        startUrl: 'https://example.awsapps.com/start',
        region: 'ap-northeast-2',
      }),
    );
  });

  it('keeps the later-expiring sso cache entry when managed and external caches conflict', async () => {
    const managedRootDir = await createTempAwsProfileDir();
    const externalRootDir = await createTempAwsProfileDir();
    await writeSsoCacheToken(managedRootDir, 'token.json', {
      accessToken: 'managed-fresher-token',
      expiresAt: '2026-04-12T00:00:00.000Z',
      startUrl: 'https://example.awsapps.com/start',
      region: 'ap-northeast-2',
    });
    await writeSsoCacheToken(externalRootDir, 'token.json', {
      accessToken: 'external-stale-token',
      expiresAt: '2026-04-11T00:00:00.000Z',
      startUrl: 'https://example.awsapps.com/start',
      region: 'ap-northeast-2',
    });

    const service = new AwsService(managedRootDir, externalRootDir) as unknown as {
      syncSsoCacheIntoManagedRoot: (sourceAwsRootDir: string) => Promise<void>;
    };

    await service.syncSsoCacheIntoManagedRoot(externalRootDir);

    await expect(
      readFile(path.join(managedRootDir, 'sso', 'cache', 'token.json'), 'utf8'),
    ).resolves.toEqual(
      JSON.stringify({
        accessToken: 'managed-fresher-token',
        expiresAt: '2026-04-12T00:00:00.000Z',
        startUrl: 'https://example.awsapps.com/start',
        region: 'ap-northeast-2',
      }),
    );
  });

  it('skips importing external profiles when the managed store already has the same profile name', async () => {
    const managedRootDir = await createTempAwsProfileDir();
    const externalRootDir = await createTempAwsProfileDir();
    await writeAwsProfileFiles(externalRootDir, {
      config: ['[profile shared-profile]', 'region = ap-northeast-2', ''].join('\n'),
      credentials: [
        '[shared-profile]',
        'aws_access_key_id = AKIAEXTERNAL1234',
        'aws_secret_access_key = external-secret',
        '',
      ].join('\n'),
    });

    const service = createManagedAwsService(
      managedRootDir,
      [
        managedStaticProfile('shared-profile', {
          region: 'us-east-1',
          accessKeyId: 'AKIAMANAGED1234',
          secretAccessKey: 'managed-secret',
        }),
      ],
      externalRootDir,
    );

    await expect(
      service.importExternalProfiles({
        profileNames: ['shared-profile'],
      }),
    ).resolves.toEqual({
      importedProfileNames: [],
      skippedProfileNames: ['shared-profile'],
    });

    const managedConfig = await readFile(path.join(managedRootDir, 'config'), 'utf8');
    const managedCredentials = await readFile(
      path.join(managedRootDir, 'credentials'),
      'utf8',
    );

    expect(managedConfig).toContain('region = us-east-1');
    expect(managedConfig).not.toContain('region = ap-northeast-2');
    expect(managedCredentials).toContain('AKIAMANAGED1234');
    expect(managedCredentials).not.toContain('AKIAEXTERNAL1234');
  });

  it('removes region from the config file when updating a static profile without a region', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [
      managedStaticProfile('static-profile', {
        region: 'ap-northeast-2',
        accessKeyId: 'AKIAOLDVALUE',
        secretAccessKey: 'old-secret',
      }),
    ]) as unknown as {
      stsGetCallerIdentityWithStaticCredentials: ReturnType<typeof vi.fn>;
      updateProfile: (input: {
        profileName: string;
        accessKeyId: string;
        secretAccessKey: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.stsGetCallerIdentityWithStaticCredentials = vi
      .fn()
      .mockResolvedValue(undefined);

    await service.updateProfile({
      profileName: 'static-profile',
      accessKeyId: 'AKIANEWVALUE',
      secretAccessKey: 'new-secret',
      region: null,
    });

    const config = await readFile(path.join(rootDir, 'config'), 'utf8');
    const credentials = await readFile(path.join(rootDir, 'credentials'), 'utf8');
    expect(config.trim()).toBe('');
    expect(config).not.toContain('region = ap-northeast-2');
    expect(credentials).toContain('aws_access_key_id = AKIANEWVALUE');
    expect(credentials).toContain('aws_secret_access_key = new-secret');
    expect(service.stsGetCallerIdentityWithStaticCredentials).toHaveBeenCalled();
  });

  it('updates static, sso, and role profile regions without validating aws auth', async () => {
    const rootDir = await createTempAwsProfileDir();
    const sourceProfile = managedStaticProfile('source-static', {
      region: 'ap-northeast-2',
      accessKeyId: 'AKIASOURCE1234',
      secretAccessKey: 'source-secret',
    });
    const service = createManagedAwsService(rootDir, [
      sourceProfile,
      managedSsoProfile('corp-sso', {
        region: 'us-west-2',
        ssoRoleName: 'ReadOnly',
      }),
      managedRoleProfile('assume-admin', sourceProfile.id),
    ]) as unknown as {
      stsGetCallerIdentityWithStaticCredentials: ReturnType<typeof vi.fn>;
      stsAssumeRoleWithSourceProfile: ReturnType<typeof vi.fn>;
      updateProfileRegion: (input: {
        profileName: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.stsGetCallerIdentityWithStaticCredentials = vi
      .fn()
      .mockRejectedValue(new Error('auth validation should not run'));
    service.stsAssumeRoleWithSourceProfile = vi
      .fn()
      .mockRejectedValue(new Error('auth validation should not run'));

    await service.updateProfileRegion({
      profileName: 'source-static',
      region: 'us-east-1',
    });
    await service.updateProfileRegion({
      profileName: 'corp-sso',
      region: 'ap-southeast-2',
    });
    await service.updateProfileRegion({
      profileName: 'assume-admin',
      region: 'eu-west-1',
    });

    const config = await readFile(path.join(rootDir, 'config'), 'utf8');
    const credentials = await readFile(path.join(rootDir, 'credentials'), 'utf8');

    expect(config).toContain('[profile source-static]\nregion = us-east-1');
    expect(config).toContain(
      [
        '[profile assume-admin]',
        'role_arn = arn:aws:iam::123456789012:role/Admin',
        'source_profile = source-static',
        'region = eu-west-1',
      ].join('\n'),
    );
    expect(config).toMatch(
      /\[profile corp-sso\]\nsso_session = dolssh-[0-9a-f]{12}\nsso_account_id = 123456789012\nsso_role_name = ReadOnly\nregion = ap-southeast-2/,
    );
    expect(credentials).toContain('aws_access_key_id = AKIASOURCE1234');
    expect(service.stsGetCallerIdentityWithStaticCredentials).not.toHaveBeenCalled();
    expect(service.stsAssumeRoleWithSourceProfile).not.toHaveBeenCalled();
  });

  it('removes a profile region when saving a blank region-only update', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [
      managedStaticProfile('static-profile', {
        region: 'ap-northeast-2',
        accessKeyId: 'AKIAOLDVALUE',
        secretAccessKey: 'old-secret',
      }),
    ]) as unknown as {
      updateProfileRegion: (input: {
        profileName: string;
        region?: string | null;
      }) => Promise<void>;
    };

    await service.updateProfileRegion({
      profileName: 'static-profile',
      region: '',
    });

    const config = await readFile(path.join(rootDir, 'config'), 'utf8');
    expect(config.trim()).toBe('');
    expect(config).not.toContain('region = ap-northeast-2');
  });

  it('rejects region-only updates for missing managed profiles', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir) as unknown as {
      updateProfileRegion: (input: {
        profileName: string;
        region?: string | null;
      }) => Promise<void>;
    };

    await expect(
      service.updateProfileRegion({
        profileName: 'missing-profile',
        region: 'us-east-1',
      }),
    ).rejects.toThrow('선택한 AWS 프로필을 찾지 못했습니다.');
  });

  it('translates SignatureDoesNotMatch during static profile updates', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [
      managedStaticProfile('static-profile', {
        region: 'ap-northeast-2',
        accessKeyId: 'AKIAOLDVALUE',
        secretAccessKey: 'old-secret',
      }),
    ]) as unknown as {
      stsGetCallerIdentityWithStaticCredentials: ReturnType<typeof vi.fn>;
      updateProfile: (input: {
        profileName: string;
        accessKeyId: string;
        secretAccessKey: string;
        region?: string | null;
      }) => Promise<void>;
    };

    service.stsGetCallerIdentityWithStaticCredentials = vi
      .fn()
      .mockRejectedValue(
        Object.assign(
          new Error(
            'The request signature we calculated does not match the signature you provided.',
          ),
          { name: 'SignatureDoesNotMatch' },
        ),
      );

    await expect(
      service.updateProfile({
        profileName: 'static-profile',
        accessKeyId: 'AKIANEWVALUE',
        secretAccessKey: 'wrong-secret',
        region: null,
      }),
    ).rejects.toThrow(
      '입력한 Access Key 또는 Secret이 올바르지 않습니다. Secret이 다르거나 잘못된 키 조합일 수 있습니다. AWS 자격 증명을 다시 확인해 주세요.',
    );
  });

  it('translates SSO login preparation failures', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir) as unknown as {
      listProfiles: ReturnType<typeof vi.fn>;
      performSsoLoginForRoot: ReturnType<typeof vi.fn>;
      prepareSsoProfile: (input: {
        profileName: string;
        ssoStartUrl: string;
        ssoRegion: string;
        region?: string | null;
      }) => Promise<unknown>;
    };

    service.listProfiles = vi.fn().mockResolvedValue([]);
    service.performSsoLoginForRoot = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'The SSO session associated with this profile has expired or is otherwise invalid. To refresh this SSO session run aws sso login with the corresponding profile.',
        ),
      );

    await expect(
      service.prepareSsoProfile({
        profileName: 'corp-sso',
        ssoStartUrl: 'https://example.awsapps.com/start',
        ssoRegion: 'ap-northeast-2',
        region: null,
      }),
    ).rejects.toThrow(
      'AWS SSO 로그인에 실패했습니다. SSO Start URL, SSO Region, 브라우저 로그인 상태를 확인해 주세요.',
    );
  });

  it('translates SSO account loading failures after login', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir) as unknown as {
      listProfiles: ReturnType<typeof vi.fn>;
      performSsoLoginForRoot: ReturnType<typeof vi.fn>;
      listSsoAccounts: ReturnType<typeof vi.fn>;
      prepareSsoProfile: (input: {
        profileName: string;
        ssoStartUrl: string;
        ssoRegion: string;
        region?: string | null;
      }) => Promise<unknown>;
    };

    service.listProfiles = vi.fn().mockResolvedValue([]);
    service.performSsoLoginForRoot = vi
      .fn()
      .mockResolvedValue({ accessToken: 'token-value' });
    service.listSsoAccounts = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'SSO 로그인 후 account 또는 role 목록을 불러오지 못했습니다. 권한과 SSO 설정을 확인해 주세요.',
        ),
      );

    await expect(
      service.prepareSsoProfile({
        profileName: 'corp-sso',
        ssoStartUrl: 'https://example.awsapps.com/start',
        ssoRegion: 'ap-northeast-2',
        region: null,
      }),
    ).rejects.toThrow(
      'SSO 로그인 후 account 또는 role 목록을 불러오지 못했습니다. 권한과 SSO 설정을 확인해 주세요.',
    );
  });

  it('renames the default profile sections and rewrites source_profile references', async () => {
    const rootDir = await createTempAwsProfileDir();
    const defaultProfile = managedStaticProfile('default', {
      region: 'ap-northeast-2',
      accessKeyId: 'AKIADEFAULT1234',
      secretAccessKey: 'secret-value',
    });
    const service = createManagedAwsService(rootDir, [
      defaultProfile,
      managedRoleProfile('assume-admin', defaultProfile.id),
    ]) as unknown as {
      ensureAwsCliAvailable: ReturnType<typeof vi.fn>;
      listProfiles: ReturnType<typeof vi.fn>;
      renameProfile: (input: { profileName: string; nextProfileName: string }) => Promise<void>;
    };

    service.ensureAwsCliAvailable = vi.fn().mockResolvedValue(undefined);
    service.listProfiles = vi.fn().mockResolvedValue([
      { name: 'default' },
      { name: 'assume-admin' },
    ]);

    await service.renameProfile({
      profileName: 'default',
      nextProfileName: 'shared-prod',
    });

    const config = await readFile(path.join(rootDir, 'config'), 'utf8');
    const credentials = await readFile(path.join(rootDir, 'credentials'), 'utf8');

    expect(config).toContain('[profile shared-prod]');
    expect(config).toContain('source_profile = shared-prod');
    expect(config).not.toContain('[default]');
    expect(credentials).toContain('[shared-prod]');
    expect(credentials).not.toContain('[default]');
  });

  it('keeps a shared sso-session when another local profile still references it', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [
      managedSsoProfile('primary-sso'),
      managedSsoProfile('backup-sso'),
    ]) as unknown as {
      ensureAwsCliAvailable: ReturnType<typeof vi.fn>;
      listProfiles: ReturnType<typeof vi.fn>;
      deleteProfile: (profileName: string) => Promise<void>;
    };

    service.ensureAwsCliAvailable = vi.fn().mockResolvedValue(undefined);
    service.listProfiles = vi.fn().mockResolvedValue([
      { name: 'primary-sso' },
      { name: 'backup-sso' },
    ]);

    await service.deleteProfile('primary-sso');

    const config = await readFile(path.join(rootDir, 'config'), 'utf8');
    expect(config).not.toContain('[profile primary-sso]');
    expect(config).toContain('[profile backup-sso]');
    expect(config).toMatch(/\[sso-session dolssh-[0-9a-f]{12}\]/);
  });

  it('deletes the default profile and removes an orphaned sso-session section', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [
      managedSsoProfile('default'),
    ]) as unknown as {
      ensureAwsCliAvailable: ReturnType<typeof vi.fn>;
      listProfiles: ReturnType<typeof vi.fn>;
      deleteProfile: (profileName: string) => Promise<void>;
    };

    service.ensureAwsCliAvailable = vi.fn().mockResolvedValue(undefined);
    service.listProfiles = vi.fn().mockResolvedValue([{ name: 'default' }]);

    await service.deleteProfile('default');

    const config = await readFile(path.join(rootDir, 'config'), 'utf8');
    expect(config).not.toContain('[default]');
    expect(config).not.toContain('[sso-session corp-session]');
  });

  it('requires an exact managed profile ID and uses the name only in errors', async () => {
    const rootDir = await createTempAwsProfileDir();
    const profile = managedStaticProfile('prod-admin');
    const service = createManagedAwsService(rootDir, [profile]);

    expect(service.requireManagedProfileName(profile.id, 'stale-name')).toBe(
      'prod-admin',
    );
    expect(() =>
      service.requireManagedProfileName('deleted-profile-id', 'prod-admin'),
    ).toThrow(
      '연결된 AWS 프로필 "prod-admin"을 찾을 수 없습니다. 호스트 설정에서 프로필을 다시 선택해 주세요.',
    );
    expect(() => service.requireManagedProfileName(null, 'prod-admin')).toThrow(
      '연결된 AWS 프로필 "prod-admin"을 찾을 수 없습니다. 호스트 설정에서 프로필을 다시 선택해 주세요.',
    );
  });
});

// 가져오기 창이 팀을 고르면 찾기는 그 팀의 펼친 이름(`이름@team-<id>`)으로 SDK 클라이언트를 만든다 — 팀 호스트에 붙을
// 때와 같은 자격 증명이다. 볼트가 없으면 이름 그대로다.
describe('AwsService lookups for the import window', () => {
  function createLookupService() {
    const service = new AwsService() as unknown as {
      getEc2Client: ReturnType<typeof vi.fn>;
      getSsmClient: ReturnType<typeof vi.fn>;
      getEcsClient: ReturnType<typeof vi.fn>;
      loadHostSshMetadata: ReturnType<typeof vi.fn>;
      listRegions: AwsService['listRegions'];
      listEc2Instances: AwsService['listEc2Instances'];
      listEcsClusters: AwsService['listEcsClusters'];
      getWindowsPassword: AwsService['getWindowsPassword'];
      inspectHostSshMetadata: AwsService['inspectHostSshMetadata'];
    };
    service.getEc2Client = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({ Regions: [{ RegionName: 'ap-northeast-2' }], Reservations: [], PasswordData: '' }),
    });
    service.getSsmClient = vi.fn().mockReturnValue({ send: vi.fn().mockResolvedValue({ InstanceInformationList: [] }) });
    service.getEcsClient = vi.fn().mockReturnValue({ send: vi.fn().mockResolvedValue({ clusterArns: [] }) });
    service.loadHostSshMetadata = vi
      .fn()
      .mockResolvedValue({ sshPort: 22, recommendedUsername: 'ubuntu', usernameCandidates: ['ubuntu'] });
    return service;
  }

  async function lookUpEverything(service: ReturnType<typeof createLookupService>, vault?: Parameters<AwsService['listRegions']>[1]) {
    await service.listRegions('prod', vault);
    await service.listEc2Instances('prod', 'us-east-1', vault);
    await service.listEcsClusters('prod', 'us-east-1', vault);
    await service.getWindowsPassword(
      { profileName: 'prod', region: 'us-east-1', instanceId: 'i-win', privateKeyPem: 'pem' },
      vault,
    );
    await service.inspectHostSshMetadata({ profileName: 'prod', region: 'us-east-1', instanceId: 'i-1' }, vault);
  }

  it.each([
    ['a team', { teamId: 'team-1', profiles: new AwsProfileRepository() }, teamAwsProfileName('team-1', 'prod')],
    ['no vault', undefined, 'prod'],
  ])('builds the clients of every lookup with %s under the right name', async (_name, vault, sdkName) => {
    const service = createLookupService();

    await lookUpEverything(service, vault);

    // 지역(조회 지역)·EC2·Windows 비밀번호 — EC2 클라이언트 셋, EC2 목록의 SSM 조회, ECS 클러스터.
    expect(service.getEc2Client.mock.calls.map(([name]: unknown[]) => name)).toEqual([sdkName, sdkName, sdkName]);
    expect(service.getSsmClient).toHaveBeenCalledWith(sdkName, 'us-east-1');
    expect(service.getEcsClient).toHaveBeenCalledWith(sdkName, 'us-east-1');
    expect(service.loadHostSshMetadata).toHaveBeenCalledWith({
      profileName: sdkName,
      region: 'us-east-1',
      instanceId: 'i-1',
    });
  });
});

describe('AwsService EC2 helpers', () => {
  it('includes availability zone when listing EC2 instances', async () => {
    const service = new AwsService() as unknown as {
      getEc2Client: ReturnType<typeof vi.fn>;
      getSsmClient: ReturnType<typeof vi.fn>;
      listEc2Instances: (profileName: string, region: string) => Promise<Array<Record<string, unknown>>>;
    };

    service.getEc2Client = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-123',
                PrivateIpAddress: '10.0.0.10',
                PlatformDetails: 'Linux/UNIX',
                Placement: { AvailabilityZone: 'ap-northeast-2a' },
                State: { Name: 'running' },
                Tags: [{ Key: 'Name', Value: 'web-1' }],
              },
            ],
          },
        ],
      }),
    });
    service.getSsmClient = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        InstanceInformationList: [{ InstanceId: 'i-123', PingStatus: 'Online' }],
      }),
    });

    await expect(service.listEc2Instances('default', 'ap-northeast-2')).resolves.toEqual([
      {
        instanceId: 'i-123',
        name: 'web-1',
        availabilityZone: 'ap-northeast-2a',
        platform: 'Linux/UNIX',
        privateIp: '10.0.0.10',
        keyName: null,
        state: 'running',
        ssmAvailability: 'ready',
        ssmAvailabilityReason: null,
      }
    ]);
    expect(service.getEc2Client).toHaveBeenCalled();
    expect(service.getSsmClient).toHaveBeenCalled();
  });

  it('marks inactive managed instances unavailable with a more specific reason', async () => {
    const service = new AwsService() as unknown as {
      getEc2Client: ReturnType<typeof vi.fn>;
      getSsmClient: ReturnType<typeof vi.fn>;
      listEc2Instances: (profileName: string, region: string) => Promise<Array<Record<string, unknown>>>;
    };

    service.getEc2Client = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-123',
                PrivateIpAddress: '10.0.0.10',
                PlatformDetails: 'Linux/UNIX',
                Placement: { AvailabilityZone: 'ap-northeast-2a' },
                State: { Name: 'running' },
                Tags: [{ Key: 'Name', Value: 'web-1' }],
              },
            ],
          },
        ],
      }),
    });
    service.getSsmClient = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        InstanceInformationList: [{ InstanceId: 'i-123', PingStatus: 'Inactive' }],
      }),
    });

    await expect(service.listEc2Instances('default', 'ap-northeast-2')).resolves.toEqual([
      {
        instanceId: 'i-123',
        name: 'web-1',
        availabilityZone: 'ap-northeast-2a',
        platform: 'Linux/UNIX',
        privateIp: '10.0.0.10',
        keyName: null,
        state: 'running',
        ssmAvailability: 'unavailable',
        ssmAvailabilityReason:
          '이 인스턴스는 SSM managed instance로 등록되어 있지만 현재 연결이 비활성 상태입니다. SSM Agent, 인스턴스 프로파일, 네트워크 연결을 확인해 주세요.',
      }
    ]);
  });

  it('marks ConnectionLost managed instances unavailable with an offline reason', async () => {
    const service = new AwsService() as unknown as {
      getEc2Client: ReturnType<typeof vi.fn>;
      getSsmClient: ReturnType<typeof vi.fn>;
      listEc2Instances: (profileName: string, region: string) => Promise<Array<Record<string, unknown>>>;
    };

    service.getEc2Client = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-123',
                PrivateIpAddress: '10.0.0.10',
                PlatformDetails: 'Linux/UNIX',
                Placement: { AvailabilityZone: 'ap-northeast-2a' },
                State: { Name: 'running' },
                Tags: [{ Key: 'Name', Value: 'web-1' }],
              },
            ],
          },
        ],
      }),
    });
    service.getSsmClient = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        InstanceInformationList: [{ InstanceId: 'i-123', PingStatus: 'ConnectionLost' }],
      }),
    });

    await expect(service.listEc2Instances('default', 'ap-northeast-2')).resolves.toEqual([
      {
        instanceId: 'i-123',
        name: 'web-1',
        availabilityZone: 'ap-northeast-2a',
        platform: 'Linux/UNIX',
        privateIp: '10.0.0.10',
        keyName: null,
        state: 'running',
        ssmAvailability: 'unavailable',
        ssmAvailabilityReason:
          '이 인스턴스는 SSM managed instance로 등록되어 있지만 Session Manager 연결 상태가 오프라인(ConnectionLost)입니다. SSM Agent, 인스턴스 프로파일, 네트워크 연결을 확인해 주세요.',
      }
    ]);
  });

  it('marks non-running instances unavailable with a state-specific reason', async () => {
    const service = new AwsService() as unknown as {
      getEc2Client: ReturnType<typeof vi.fn>;
      getSsmClient: ReturnType<typeof vi.fn>;
      listEc2Instances: (profileName: string, region: string) => Promise<Array<Record<string, unknown>>>;
    };

    service.getEc2Client = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-123',
                PrivateIpAddress: '10.0.0.10',
                PlatformDetails: 'Linux/UNIX',
                Placement: { AvailabilityZone: 'ap-northeast-2a' },
                State: { Name: 'stopped' },
                Tags: [{ Key: 'Name', Value: 'web-1' }],
              },
            ],
          },
        ],
      }),
    });
    service.getSsmClient = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        InstanceInformationList: [],
      }),
    });

    await expect(service.listEc2Instances('default', 'ap-northeast-2')).resolves.toEqual([
      {
        instanceId: 'i-123',
        name: 'web-1',
        availabilityZone: 'ap-northeast-2a',
        platform: 'Linux/UNIX',
        privateIp: '10.0.0.10',
        keyName: null,
        state: 'stopped',
        ssmAvailability: 'unavailable',
        ssmAvailabilityReason:
          '이 인스턴스는 현재 stopped 상태라 SSM import를 사용할 수 없습니다. 인스턴스를 실행한 뒤 다시 시도해 주세요.',
      }
    ]);
  });

  it('keeps the EC2 list but marks every instance unknown when SSM availability lookup fails', async () => {
    const service = new AwsService() as unknown as {
      getEc2Client: ReturnType<typeof vi.fn>;
      getSsmClient: ReturnType<typeof vi.fn>;
      listEc2Instances: (profileName: string, region: string) => Promise<Array<Record<string, unknown>>>;
    };

    service.getEc2Client = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-123',
                PrivateIpAddress: '10.0.0.10',
                PlatformDetails: 'Linux/UNIX',
                Placement: { AvailabilityZone: 'ap-northeast-2a' },
                State: { Name: 'running' },
                Tags: [{ Key: 'Name', Value: 'web-1' }],
              },
            ],
          },
        ],
      }),
    });
    service.getSsmClient = vi.fn().mockReturnValue({
      send: vi.fn().mockRejectedValue(new Error('AccessDeniedException')),
    });

    await expect(service.listEc2Instances('default', 'ap-northeast-2')).resolves.toEqual([
      {
        instanceId: 'i-123',
        name: 'web-1',
        availabilityZone: 'ap-northeast-2a',
        platform: 'Linux/UNIX',
        privateIp: '10.0.0.10',
        keyName: null,
        state: 'running',
        ssmAvailability: 'unknown',
        ssmAvailabilityReason:
          'SSM 상태를 조회할 권한이 없어 가져오기를 차단했습니다. 사용자/역할에 `ssm:DescribeInstanceInformation` 권한이 포함되어 있는지 확인해 주세요.',
      }
    ]);
  });

  it('keeps the EC2 list but marks every instance unknown when SSM availability lookup times out', async () => {
    const service = new AwsService() as unknown as {
      getEc2Client: ReturnType<typeof vi.fn>;
      getSsmClient: ReturnType<typeof vi.fn>;
      listEc2Instances: (profileName: string, region: string) => Promise<Array<Record<string, unknown>>>;
    };

    service.getEc2Client = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-123',
                PrivateIpAddress: '10.0.0.10',
                PlatformDetails: 'Linux/UNIX',
                Placement: { AvailabilityZone: 'ap-northeast-2a' },
                State: { Name: 'running' },
                Tags: [{ Key: 'Name', Value: 'web-1' }],
              },
            ],
          },
        ],
      }),
    });
    service.getSsmClient = vi.fn().mockReturnValue({
      send: vi.fn().mockRejectedValue(new Error('operation timed out')),
    });

    await expect(service.listEc2Instances('default', 'ap-northeast-2')).resolves.toEqual([
      {
        instanceId: 'i-123',
        name: 'web-1',
        availabilityZone: 'ap-northeast-2a',
        platform: 'Linux/UNIX',
        privateIp: '10.0.0.10',
        keyName: null,
        state: 'running',
        ssmAvailability: 'unknown',
        ssmAvailabilityReason:
          'SSM 상태 조회가 제한 시간을 초과했습니다. SSM 연결 상태와 권한을 확인한 뒤 다시 시도해 주세요.',
      }
    ]);
    expect(service.getEc2Client).toHaveBeenCalled();
    expect(service.getSsmClient).toHaveBeenCalled();
  });

  it('caps paginated SSM availability lookup calls to the remaining timeout budget', async () => {
    const service = new AwsService() as unknown as {
      getEc2Client: ReturnType<typeof vi.fn>;
      getSsmClient: ReturnType<typeof vi.fn>;
      listEc2Instances: (profileName: string, region: string) => Promise<Array<Record<string, unknown>>>;
    };
    const nowValues = [1_000_000, 1_000_000, 1_000_000, 1_010_500, 1_010_500];
    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => nowValues.shift() ?? 1_010_500);

    service.getEc2Client = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-123',
                PrivateIpAddress: '10.0.0.10',
                PlatformDetails: 'Linux/UNIX',
                Placement: { AvailabilityZone: 'ap-northeast-2a' },
                State: { Name: 'running' },
                Tags: [{ Key: 'Name', Value: 'web-1' }],
              },
            ],
          },
        ],
      }),
    });
    const ssmSend = vi
      .fn()
      .mockResolvedValueOnce({
        InstanceInformationList: [],
        NextToken: 'next-page',
      })
      .mockResolvedValueOnce({
        InstanceInformationList: [{ InstanceId: 'i-123', PingStatus: 'Online' }],
      });
    service.getSsmClient = vi.fn().mockReturnValue({ send: ssmSend });

    try {
      await expect(service.listEc2Instances('default', 'ap-northeast-2')).resolves.toEqual([
        {
          instanceId: 'i-123',
          name: 'web-1',
          availabilityZone: 'ap-northeast-2a',
          platform: 'Linux/UNIX',
          privateIp: '10.0.0.10',
          keyName: null,
          state: 'running',
          ssmAvailability: 'ready',
          ssmAvailabilityReason: null,
        }
      ]);
      expect(ssmSend).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('describes a single EC2 instance and returns null when no instance is present', async () => {
    const service = new AwsService() as unknown as {
      getEc2Client: ReturnType<typeof vi.fn>;
      describeEc2Instance: (profileName: string, region: string, instanceId: string) => Promise<Record<string, unknown> | null>;
    };

    service.getEc2Client = vi.fn().mockReturnValue({
      send: vi
        .fn()
        .mockResolvedValueOnce({
          Reservations: [
            {
              Instances: [
                {
                  InstanceId: 'i-abc',
                  PrivateIpAddress: '10.0.0.99',
                  PlatformDetails: 'Linux/UNIX',
                  Placement: { AvailabilityZone: 'ap-northeast-2c' },
                  State: { Name: 'running' },
                  Tags: [{ Key: 'Name', Value: 'api-1' }],
                },
              ],
            },
          ],
        })
        .mockResolvedValueOnce({ Reservations: [] }),
    });

    await expect(service.describeEc2Instance('default', 'ap-northeast-2', 'i-abc')).resolves.toEqual({
      instanceId: 'i-abc',
      name: 'api-1',
      availabilityZone: 'ap-northeast-2c',
      platform: 'Linux/UNIX',
      privateIp: '10.0.0.99',
      keyName: null,
      state: 'running',
      ssmAvailability: 'unknown',
      ssmAvailabilityReason: null,
    });
    await expect(service.describeEc2Instance('default', 'ap-northeast-2', 'i-missing')).resolves.toBeNull();
  });

  it('sends the SSH public key with the expected EIC parameters', async () => {
    const service = new AwsService() as unknown as {
      getEc2InstanceConnectClient: ReturnType<typeof vi.fn>;
      sendSshPublicKey: (input: {
        profileName: string;
        region: string;
        instanceId: string;
        availabilityZone: string;
        osUser: string;
        publicKey: string;
      }) => Promise<void>;
    };

    const eicSend = vi.fn().mockResolvedValue({ Success: true });
    service.getEc2InstanceConnectClient = vi.fn().mockReturnValue({ send: eicSend });

    await service.sendSshPublicKey({
      profileName: 'default',
      region: 'ap-northeast-2',
      instanceId: 'i-abc',
      availabilityZone: 'ap-northeast-2a',
      osUser: 'ubuntu',
      publicKey: 'ssh-ed25519 AAAATEST'
    });

    expect(service.getEc2InstanceConnectClient).toHaveBeenCalledWith(
      'default',
      'ap-northeast-2',
    );
    expect(eicSend).toHaveBeenCalledTimes(1);
    const sentCommand = eicSend.mock.calls[0][0];
    expect(sentCommand.input).toEqual({
      InstanceId: 'i-abc',
      AvailabilityZone: 'ap-northeast-2a',
      InstanceOSUser: 'ubuntu',
      SSHPublicKey: 'ssh-ed25519 AAAATEST',
    });
  });

  it('loads SSH metadata over SSM and recommends a username', async () => {
    const service = new AwsService() as unknown as {
      ensureAwsCliAvailable: () => Promise<void>;
      sendRunCommand: ReturnType<typeof vi.fn>;
      getCommandInvocation: ReturnType<typeof vi.fn>;
      loadHostSshMetadata: (input: {
        profileName: string;
        region: string;
        instanceId: string;
      }) => Promise<{
        sshPort: number;
        recommendedUsername: string | null;
        usernameCandidates: string[];
      }>;
    };

    service.ensureAwsCliAvailable = vi.fn().mockResolvedValue(undefined);
    service.sendRunCommand = vi.fn().mockResolvedValue('cmd-123');
    service.getCommandInvocation = vi.fn().mockResolvedValue({
      Status: 'Success',
      ResponseCode: 0,
      StandardOutputContent: [
        'OS_ID=ubuntu',
        'CLOUD_USER=ubuntu',
        'SSH_PORT=2222',
        'PASSWD_USERS=ubuntu,deploy,ssm-user',
        'HOME_USERS=deploy,ubuntu'
      ].join('\n'),
      StandardErrorContent: ''
    });

    await expect(
      service.loadHostSshMetadata({
        profileName: 'default',
        region: 'ap-northeast-2',
        instanceId: 'i-abc'
      })
    ).resolves.toEqual({
      sshPort: 2222,
      recommendedUsername: 'ubuntu',
      usernameCandidates: ['deploy', 'ubuntu']
    });
  });

  it('retries polling when the invocation is not registered yet (InvocationDoesNotExist)', async () => {
    const service = new AwsService() as unknown as {
      getSsmClient: ReturnType<typeof vi.fn>;
      loadHostSshMetadata: (input: {
        profileName: string;
        region: string;
        instanceId: string;
      }) => Promise<{
        sshPort: number;
        recommendedUsername: string | null;
        usernameCandidates: string[];
      }>;
    };

    const send = vi
      .fn()
      .mockResolvedValueOnce({ Command: { CommandId: 'cmd-123' } })
      .mockRejectedValueOnce(
        Object.assign(new Error(''), { name: 'InvocationDoesNotExist' })
      )
      .mockResolvedValueOnce({
        Status: 'Success',
        ResponseCode: 0,
        StandardOutputContent: [
          'OS_ID=ubuntu',
          'CLOUD_USER=ubuntu',
          'SSH_PORT=2222',
          'PASSWD_USERS=ubuntu,deploy,ssm-user',
          'HOME_USERS=deploy,ubuntu'
        ].join('\n'),
        StandardErrorContent: ''
      });
    service.getSsmClient = vi.fn().mockReturnValue({ send });

    await expect(
      service.loadHostSshMetadata({
        profileName: 'default',
        region: 'ap-northeast-2',
        instanceId: 'i-abc'
      })
    ).resolves.toEqual({
      sshPort: 2222,
      recommendedUsername: 'ubuntu',
      usernameCandidates: ['deploy', 'ubuntu']
    });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('times out SSH metadata polling after the shorter SSM probe budget', async () => {
    vi.useFakeTimers();
    const service = new AwsService() as unknown as {
      ensureAwsCliAvailable: () => Promise<void>;
      sendRunCommand: ReturnType<typeof vi.fn>;
      getCommandInvocation: ReturnType<typeof vi.fn>;
      loadHostSshMetadata: (input: {
        profileName: string;
        region: string;
        instanceId: string;
      }) => Promise<unknown>;
    };

    service.ensureAwsCliAvailable = vi.fn().mockResolvedValue(undefined);
    service.sendRunCommand = vi.fn().mockResolvedValue('cmd-123');
    service.getCommandInvocation = vi.fn().mockResolvedValue({
      Status: 'InProgress',
      StandardOutputContent: '',
      StandardErrorContent: '',
    });

    try {
      const promise = service.loadHostSshMetadata({
        profileName: 'default',
        region: 'ap-northeast-2',
        instanceId: 'i-abc',
      });
      const expectation = expect(promise).rejects.toThrow(
        'SSH 설정 확인이 제한 시간을 초과했습니다. SSM 연결 상태와 권한을 확인한 뒤 다시 시도해 주세요.',
      );

      await vi.advanceTimersByTimeAsync(12_000);
      await expectation;
      expect(service.getCommandInvocation).toHaveBeenCalledTimes(12);
      expect(service.sendRunCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          timeoutMs: 5_000,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('builds SSM probe commands as a command array instead of a single blob script', () => {
    const commands = buildSshMetadataProbeCommands();

    expect(Array.isArray(commands)).toBe(true);
    expect(commands.length).toBeGreaterThan(5);
    expect(commands.join('\n')).toContain('SSH_PORT=');
    expect(commands.some((command) => command.includes('\n'))).toBe(false);
  });

  it('returns a structured inspection error result with a default SSH port recommendation', async () => {
    const service = new AwsService() as unknown as {
      loadHostSshMetadata: ReturnType<typeof vi.fn>;
      inspectHostSshMetadata: (input: {
        profileName: string;
        region: string;
        instanceId: string;
      }) => Promise<{
        sshPort: number | null;
        recommendedUsername: string | null;
        usernameCandidates: string[];
        status: 'ready' | 'error';
        errorMessage: string | null;
      }>;
    };

    service.loadHostSshMetadata = vi
      .fn()
      .mockRejectedValue(new Error('[SSM 명령 전송] SSM 명령을 전송하지 못했습니다.'));

    await expect(
      service.inspectHostSshMetadata({
        profileName: 'default',
        region: 'ap-northeast-2',
        instanceId: 'i-abc',
      }),
    ).resolves.toEqual({
      sshPort: 22,
      recommendedUsername: null,
      usernameCandidates: [],
      status: 'error',
      errorMessage: '[SSM 명령 전송] SSM 명령을 전송하지 못했습니다.',
    });
  });
});

describe('AwsService.startSsmShellSession', () => {
  it('returns the session token issued by StartSession', async () => {
    const service = new AwsService() as unknown as {
      getSsmClient: ReturnType<typeof vi.fn>;
      startSsmShellSession: (
        profileName: string,
        region: string,
        instanceId: string,
      ) => Promise<{ sessionId: string; streamUrl: string; tokenValue: string }>;
    };

    const send = vi.fn().mockResolvedValue({
      SessionId: 'ssm-sess-1',
      StreamUrl: 'wss://ssmmessages.example/v1/data-channel/ssm-sess-1',
      TokenValue: 'token-1',
    });
    service.getSsmClient = vi.fn().mockReturnValue({ send });

    await expect(
      service.startSsmShellSession('default', 'ap-northeast-2', 'i-abc'),
    ).resolves.toEqual({
      sessionId: 'ssm-sess-1',
      streamUrl: 'wss://ssmmessages.example/v1/data-channel/ssm-sess-1',
      tokenValue: 'token-1',
    });
    // 순서로 찾지 않는다 — 세션 환경설정 조회(GetDocument)는 StartSession 과 **동시에** 나가고,
    // 어느 쪽이 먼저 도착하는지는 정하지 않는다(연결 지연을 줄이려고 병렬로 만들었다).
    const inputs = send.mock.calls.map((call) => call[0].input);
    expect(inputs).toContainEqual({ Target: 'i-abc' });
    expect(inputs).toContainEqual({ Name: 'SSM-SessionManagerRunShell' });
  });

  // 계정 설정에서 세션 암호화를 켜 두면 에이전트가 handshake 에서 데이터 키를 요구하고, 못 내놓으면
  // 세션이 취소된다(협상 불가). ssh-core 는 AWS 자격증명이 없으므로 여기서 미리 만들어 넘겨야 한다.
  it('generates a session data key when the account enables KMS encryption', async () => {
    const service = new AwsService() as unknown as {
      getSsmClient: ReturnType<typeof vi.fn>;
      getKmsClient: ReturnType<typeof vi.fn>;
      startSsmShellSession: (
        profileName: string,
        region: string,
        instanceId: string,
      ) => Promise<Record<string, unknown>>;
    };

    const ssmSend = vi.fn(async (command: { input: Record<string, unknown> }) => {
      if ('Name' in command.input) {
        // 세션 관리자 기본 설정 문서. kmsKeyId 가 있으면 암호화가 켜진 것이다.
        return {
          Content: JSON.stringify({ inputs: { kmsKeyId: 'arn:aws:kms:ap-northeast-2:1:key/k1' } }),
        };
      }
      return {
        SessionId: 'ssm-sess-1',
        StreamUrl: 'wss://ssmmessages.example/v1/data-channel/ssm-sess-1',
        TokenValue: 'token-1',
      };
    });
    const kmsSend = vi.fn().mockResolvedValue({
      CiphertextBlob: new Uint8Array([1, 2, 3]),
      Plaintext: new Uint8Array(64).fill(7),
    });
    service.getSsmClient = vi.fn().mockReturnValue({ send: ssmSend });
    service.getKmsClient = vi.fn().mockReturnValue({ send: kmsSend });

    const result = await service.startSsmShellSession('default', 'ap-northeast-2', 'i-abc');

    expect(result).toMatchObject({
      sessionId: 'ssm-sess-1',
      kmsKeyId: 'arn:aws:kms:ap-northeast-2:1:key/k1',
      kmsCipherTextBlobBase64: Buffer.from([1, 2, 3]).toString('base64'),
      kmsPlainTextKeyBase64: Buffer.from(new Uint8Array(64).fill(7)).toString('base64'),
    });
    // 64바이트와 EncryptionContext 두 항목은 규격이다 — 어긋나면 에이전트의 kms:Decrypt 가
    // 실패해서 세션이 열리지 않는다.
    expect(kmsSend.mock.calls[0][0].input).toEqual({
      KeyId: 'arn:aws:kms:ap-northeast-2:1:key/k1',
      NumberOfBytes: 64,
      EncryptionContext: {
        'aws:ssm:SessionId': 'ssm-sess-1',
        'aws:ssm:TargetId': 'i-abc',
      },
    });
  });

  // 설정 문서를 못 읽는 계정(문서 없음·ssm:GetDocument 권한 없음)에서 접속 자체를 막지 않는다.
  // KMS 를 안 쓰는 계정이 대부분이고, 실제로 켜져 있으면 에이전트가 분명한 이유로 거절한다.
  it('connects without a data key when the session preferences cannot be read', async () => {
    const service = new AwsService() as unknown as {
      getSsmClient: ReturnType<typeof vi.fn>;
      getKmsClient: ReturnType<typeof vi.fn>;
      startSsmShellSession: (
        profileName: string,
        region: string,
        instanceId: string,
      ) => Promise<Record<string, unknown>>;
    };

    const kmsSend = vi.fn();
    service.getSsmClient = vi.fn().mockReturnValue({
      send: vi.fn(async (command: { input: Record<string, unknown> }) => {
        if ('Name' in command.input) {
          throw new Error('AccessDeniedException');
        }
        return {
          SessionId: 'ssm-sess-1',
          StreamUrl: 'wss://ssmmessages.example/v1/data-channel/ssm-sess-1',
          TokenValue: 'token-1',
        };
      }),
    });
    service.getKmsClient = vi.fn().mockReturnValue({ send: kmsSend });

    const result = await service.startSsmShellSession('default', 'ap-northeast-2', 'i-abc');

    expect(result).toEqual({
      sessionId: 'ssm-sess-1',
      streamUrl: 'wss://ssmmessages.example/v1/data-channel/ssm-sess-1',
      tokenValue: 'token-1',
    });
    expect(kmsSend).not.toHaveBeenCalled();
  });

  it('fails when the StartSession response is missing stream details', async () => {
    const service = new AwsService() as unknown as {
      getSsmClient: ReturnType<typeof vi.fn>;
      startSsmShellSession: (
        profileName: string,
        region: string,
        instanceId: string,
      ) => Promise<{ sessionId: string; streamUrl: string; tokenValue: string }>;
    };

    service.getSsmClient = vi.fn().mockReturnValue({
      send: vi.fn().mockResolvedValue({ SessionId: 'ssm-sess-1' }),
    });

    await expect(
      service.startSsmShellSession('default', 'ap-northeast-2', 'i-abc'),
    ).rejects.toThrow('SSM 세션 응답에 스트림 정보가 없습니다.');
  });
});

describe('AwsService.startSsmPortForwardSession', () => {
  it('includes localPortNumber for direct instance port forwarding', async () => {
    const service = new AwsService() as unknown as {
      getSsmClient: ReturnType<typeof vi.fn>;
      startSsmPortForwardSession: (input: {
        profileName: string;
        region: string;
        targetId: string;
        targetKind: string;
        targetPort: number;
        bindPort: number;
      }) => Promise<{ sessionId: string; streamUrl: string; tokenValue: string }>;
    };

    const send = vi.fn().mockResolvedValue({
      SessionId: 'ssm-forward-1',
      StreamUrl: 'wss://ssmmessages.example/v1/data-channel/ssm-forward-1',
      TokenValue: 'forward-token-1',
    });
    service.getSsmClient = vi.fn().mockReturnValue({ send });

    await service.startSsmPortForwardSession({
      profileName: 'default',
      region: 'ap-northeast-2',
      targetId: 'i-abc',
      targetKind: 'instance-port',
      targetPort: 22,
      bindPort: 0,
    });

    expect(send.mock.calls[0][0].input).toEqual({
      Target: 'i-abc',
      DocumentName: 'AWS-StartPortForwardingSession',
      Parameters: {
        portNumber: ['22'],
        localPortNumber: ['0'],
      },
    });
  });

  it('includes localPortNumber for remote-host forwarding', async () => {
    const service = new AwsService() as unknown as {
      getSsmClient: ReturnType<typeof vi.fn>;
      startSsmPortForwardSession: (input: {
        profileName: string;
        region: string;
        targetId: string;
        targetKind: string;
        targetPort: number;
        bindPort: number;
        remoteHost?: string;
      }) => Promise<{ sessionId: string; streamUrl: string; tokenValue: string }>;
    };

    const send = vi.fn().mockResolvedValue({
      SessionId: 'ssm-forward-2',
      StreamUrl: 'wss://ssmmessages.example/v1/data-channel/ssm-forward-2',
      TokenValue: 'forward-token-2',
    });
    service.getSsmClient = vi.fn().mockReturnValue({ send });

    await service.startSsmPortForwardSession({
      profileName: 'default',
      region: 'ap-northeast-2',
      targetId: 'i-abc',
      targetKind: 'remote-host',
      targetPort: 5432,
      bindPort: 15432,
      remoteHost: 'db.internal',
    });

    expect(send.mock.calls[0][0].input).toEqual({
      Target: 'i-abc',
      DocumentName: 'AWS-StartPortForwardingSessionToRemoteHost',
      Parameters: {
        portNumber: ['5432'],
        localPortNumber: ['15432'],
        host: ['db.internal'],
      },
    });
  });
});

// 팀 볼트의 프로필은 개인 것과 같은 관리 설정 파일에 펼친다. 개인 프로필은 이름 그대로라, 팀 것은 팀 ID 를
// 붙인 이름으로 펼쳐 겹치지 않게 하고, 팀 호스트는 프로필 id 로 그 이름을 찾아 접속한다.
describe('AwsService team vault profiles', () => {
  const TEAM_ID = '0f8e4c1a-2b3d-4e5f-8a9b-0c1d2e3f4a5b';
  const personalProfiles = () => [
    managedStaticProfile('prod', { region: 'ap-northeast-2' }),
    managedSsoProfile('corp'),
    managedRoleProfile('ops', 'profile:prod'),
  ];
  const teamProfiles = () => [
    managedStaticProfile('prod', { id: 'team:prod', accessKeyId: 'AKIATEAMPROD', secretAccessKey: 'team-secret' }),
    managedSsoProfile('corp', { id: 'team:corp', ssoAccountId: '210987654321' }),
    managedRoleProfile('ops', 'team:prod', { id: 'team:ops' }),
    // 원본이 개인 프로필 id 인 팀 role 은 잇지 않는다(볼트를 넘는 참조).
    managedRoleProfile('stray', 'profile:prod', { id: 'team:stray' }),
  ];

  it('writes team profiles after the personal ones under names that never collide', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, personalProfiles());
    await service.materializeManagedProfiles();
    const personalConfig = await readFile(path.join(rootDir, 'config'), 'utf8');
    const personalCredentials = await readFile(path.join(rootDir, 'credentials'), 'utf8');

    service.setTeamProfileSource(() => [{ teamId: TEAM_ID, payloads: teamProfiles() }]);
    await service.materializeManagedProfiles();
    const config = await readFile(path.join(rootDir, 'config'), 'utf8');
    const credentials = await readFile(path.join(rootDir, 'credentials'), 'utf8');

    // 개인 섹션은 글자까지 그대로이고, 팀 섹션이 뒤에 붙는다.
    expect(config.startsWith(personalConfig.trimEnd())).toBe(true);
    expect(credentials.startsWith(personalCredentials.trimEnd())).toBe(true);
    const teamProd = teamAwsProfileName(TEAM_ID, 'prod');
    expect(teamProd).toBe(`prod@team-${TEAM_ID}`);
    expect(config).toContain(
      [`[profile ${teamAwsProfileName(TEAM_ID, 'ops')}]`, 'role_arn = arn:aws:iam::123456789012:role/Admin', `source_profile = ${teamProd}`].join('\n'),
    );
    expect(config).toContain(`[profile ${teamAwsProfileName(TEAM_ID, 'corp')}]`);
    expect(config).not.toContain(teamAwsProfileName(TEAM_ID, 'stray'));
    // 같은 SSO 는 세션 섹션 하나를 함께 쓴다.
    expect(config.match(/\[sso-session /g)).toHaveLength(1);

    // SDK 가 그 이름으로 팀 키를 읽고, 같은 이름의 개인 프로필과 섞지 않는다.
    const read = (profile: string) =>
      fromIni({
        profile,
        configFilepath: path.join(rootDir, 'config'),
        filepath: path.join(rootDir, 'credentials'),
        ignoreCache: true,
      })();
    await expect(read(teamProd)).resolves.toMatchObject({ accessKeyId: 'AKIATEAMPROD', secretAccessKey: 'team-secret' });
    await expect(read('prod')).resolves.toMatchObject({ secretAccessKey: 'prod-secret' });

    // 팀에서 빠지면 다시 펼칠 때 팀 섹션이 사라진다.
    service.setTeamProfileSource(() => []);
    await service.materializeManagedProfiles();
    await expect(readFile(path.join(rootDir, 'config'), 'utf8')).resolves.toBe(personalConfig);
    await expect(readFile(path.join(rootDir, 'credentials'), 'utf8')).resolves.toBe(personalCredentials);
  });

  // SDK 는 기한이 없는 키를 한 번 읽고 붙든다. 클라이언트를 그대로 두면 키를 고쳐도 앱을 다시 켤 때까지 옛 키로 요청한다.
  it('uses the new key right after a profile key changes, and keeps its clients while nothing changes', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, []);
    let accessKeyId = 'AKIAOLD';
    service.setTeamProfileSource(() => [
      { teamId: TEAM_ID, payloads: [managedStaticProfile('prod', { id: 'team:prod', accessKeyId, secretAccessKey: 's' })] },
    ]);
    await service.materializeManagedProfiles();
    const name = teamAwsProfileName(TEAM_ID, 'prod');
    const internals = service as unknown as Record<
      'getEc2Client' | 'getEcsClient' | 'getSsmClient',
      (profile: string, region: string) => { config: { credentials: () => Promise<{ accessKeyId: string }> } }
    >;
    const keyOf = async (client: 'getEc2Client' | 'getEcsClient' | 'getSsmClient') =>
      (await internals[client](name, 'ap-northeast-2').config.credentials()).accessKeyId;
    expect(await keyOf('getEc2Client')).toBe('AKIAOLD');
    expect(await keyOf('getEcsClient')).toBe('AKIAOLD');

    const before = internals.getEc2Client(name, 'ap-northeast-2');
    await service.materializeManagedProfiles();
    expect(internals.getEc2Client(name, 'ap-northeast-2')).toBe(before);

    accessKeyId = 'AKIANEW';
    await service.materializeManagedProfiles();
    expect(await keyOf('getEc2Client')).toBe('AKIANEW');
    expect(await keyOf('getEcsClient')).toBe('AKIANEW');
    expect(await keyOf('getSsmClient')).toBe('AKIANEW');
  });

  // 키를 빼고 공유한 팀 정적 프로필에 내 키도 없으면 키 줄을 쓰지 않는다 — 빈 키로 붙으려 하지 않게.
  it('writes no key lines for a team static profile that was shared without keys', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, []);
    service.setTeamProfileSource(() => [
      {
        teamId: TEAM_ID,
        payloads: [
          managedStaticProfile('keyless', { id: 'team:keyless', accessKeyId: '', secretAccessKey: '', region: 'us-east-1' }),
        ],
      },
    ]);

    await service.materializeManagedProfiles();

    const name = teamAwsProfileName(TEAM_ID, 'keyless');
    await expect(readFile(path.join(rootDir, 'credentials'), 'utf8')).resolves.not.toContain(name);
    await expect(readFile(path.join(rootDir, 'config'), 'utf8')).resolves.toContain(`[profile ${name}]`);
  });

  it('connects a team host through the team profile, found by id, and checks it as a managed profile', async () => {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, personalProfiles());
    service.setTeamProfileSource(() => [{ teamId: TEAM_ID, payloads: teamProfiles() }]);

    expect(service.requireManagedProfileName('team:prod', 'prod')).toBe(teamAwsProfileName(TEAM_ID, 'prod'));
    expect(service.requireManagedProfileName('profile:prod', 'prod')).toBe('prod');
    expect(service.resolveManagedProfileName('team:missing')).toBeNull();
    expect(() => service.requireManagedProfileName('team:missing', 'gone')).toThrow();

    // 팀 이름도 관리 프로필로 본다 — 개인 프로필이 있다고 "관리 프로필 아님"으로 막지 않는다.
    const probe = service as unknown as {
      stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn>;
      getProfileStatus: (profileName: string) => Promise<{ id: string | null; isAuthenticated: boolean }>;
    };
    probe.stsGetCallerIdentityFromRoot = vi.fn().mockResolvedValue({
      account: '123456789012',
      arn: 'arn:aws:iam::123456789012:user/test',
    });
    await expect(probe.getProfileStatus(teamAwsProfileName(TEAM_ID, 'prod'))).resolves.toMatchObject({
      id: 'team:prod',
      isAuthenticated: true,
    });
  });
});

// 설정의 팀 묶음에서 팀 프로필을 만들고 고친다(4-7). 팀에는 설정만 가고 정적 키는 늘 내 칸에 — 팀 저장소가 나눈다.
describe('AwsService team profile management', () => {
  const TEAM_ID = '7a1c2e3f-4b5d-4c6e-9f80-1a2b3c4d5e6f';

  function addTeamVault() {
    getDesktopStateStorage().updateState((state) => {
      state.teams[TEAM_ID] = createTeamState({
        name: 'Acme',
        role: 'owner',
        wrappedTeamDek: 'wrapped',
        dataFloor: 1,
        updatedAt: '2026-10-21T00:00:00.000Z',
      });
    });
    const scope = createTeamVaultScope(TEAM_ID);
    return { scope, vault: { teamId: TEAM_ID, profiles: scope.awsProfiles } };
  }

  async function createTeamService(personal: ManagedAwsProfilePayload[] = []) {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, personal);
    service.setTeamProfileSource(listStoredTeamAwsProfiles);
    return { rootDir, service, ...addTeamVault() };
  }

  it('makes, re-regions, rekeys, renames and deletes a team static profile inside the team, its keys kept in it on this device', async () => {
    const { rootDir, service, scope, vault } = await createTeamService([
      managedStaticProfile('prod', { region: 'ap-northeast-2' }),
    ]);
    const sts = service as unknown as { stsGetCallerIdentityWithStaticCredentials: ReturnType<typeof vi.fn> };
    sts.stsGetCallerIdentityWithStaticCredentials = vi.fn().mockResolvedValue(undefined);
    const credentials = () => readFile(path.join(rootDir, 'credentials'), 'utf8');
    const teamName = (name: string) => teamAwsProfileName(TEAM_ID, name);

    // 개인에 같은 이름이 있어도 겹침은 팀 안에서만 본다.
    await service.createProfile(
      { kind: 'static', profileName: 'prod', accessKeyId: 'AKIAMINE', secretAccessKey: 'mine-secret', region: 'us-east-1' },
      vault,
    );
    // 키도 개인 것처럼 그 팀 볼트에 둔다(팀에 올리지 않는 것은 팀 동기화가 한다).
    const [teamProd] = scope.awsProfiles.listPayloads();
    expect(teamProd).toMatchObject({
      name: 'prod',
      region: 'us-east-1',
      accessKeyId: 'AKIAMINE',
      secretAccessKey: 'mine-secret',
    });
    await expect(credentials()).resolves.toContain(`[${teamName('prod')}]\naws_access_key_id = AKIAMINE`);
    await expect(
      service.createProfile({ kind: 'static', profileName: 'prod', accessKeyId: 'AKIAX', secretAccessKey: 'x' }, vault),
    ).rejects.toThrow('같은 이름의 AWS 프로필이 이미 존재합니다.');

    // 리전은 팀 설정이다 — 바꿔도 키는 그대로.
    await service.updateProfileRegion({ profileName: 'prod', region: 'eu-west-1' }, vault);
    expect(scope.awsProfiles.getPayloadById(teamProd!.id)).toMatchObject({ region: 'eu-west-1', accessKeyId: 'AKIAMINE' });

    // 키만 바꾸면(리전을 보내지 않으면) 리전은 그대로 둔다.
    await service.updateProfile({ profileName: 'prod', accessKeyId: 'AKIANEW', secretAccessKey: 'new-secret' }, vault);
    expect(scope.awsProfiles.getPayloadById(teamProd!.id)).toMatchObject({
      region: 'eu-west-1',
      accessKeyId: 'AKIANEW',
      secretAccessKey: 'new-secret',
    });

    await service.renameProfile({ profileName: 'prod', nextProfileName: 'prod-team' }, vault);
    expect(scope.awsProfiles.listMetadata().map((profile) => profile.name)).toEqual(['prod-team']);
    expect(scope.awsProfiles.getPayloadById(teamProd!.id)).toMatchObject({ accessKeyId: 'AKIANEW' });
    await expect(credentials()).resolves.toContain(`[${teamName('prod-team')}]\naws_access_key_id = AKIANEW`);

    await service.deleteProfile('prod-team', vault);
    expect(scope.awsProfiles.listMetadata()).toEqual([]);
    expect(scope.awsProfiles.getPayloadById(teamProd!.id)).toBeNull();
    await expect(credentials()).resolves.not.toContain('@team-');
    // 개인 것은 손대지 않았다.
    expect(new AwsProfileRepository().listPayloads()).toEqual([
      expect.objectContaining({ name: 'prod', region: 'ap-northeast-2', secretAccessKey: 'prod-secret' }),
    ]);
  });

  it('makes a team assume-role only from a source in the same team, checked under the team name', async () => {
    const { service, scope, vault } = await createTeamService([managedStaticProfile('corp-only')]);
    scope.awsProfiles.upsert(managedStaticProfile('base', { id: 'team:base', accessKeyId: 'AKIAMINE', secretAccessKey: 'mine' }));
    await service.materializeManagedProfiles();
    const sts = service as unknown as { stsAssumeRoleWithSourceProfile: ReturnType<typeof vi.fn> };
    sts.stsAssumeRoleWithSourceProfile = vi.fn().mockResolvedValue(undefined);

    await service.createProfile(
      { kind: 'role', profileName: 'admin', sourceProfileName: 'base', roleArn: 'arn:aws:iam::123456789012:role/Admin' },
      vault,
    );

    expect(sts.stsAssumeRoleWithSourceProfile).toHaveBeenCalledWith(
      expect.objectContaining({ sourceProfileName: teamAwsProfileName(TEAM_ID, 'base') }),
    );
    expect(scope.awsProfiles.getPayloadById(scope.awsProfiles.getMetadataByName('admin')!.id)).toMatchObject({
      kind: 'role',
      sourceProfileId: 'team:base',
    });
    // 개인 프로필은 팀 role 의 원본이 될 수 없다(펼칠 때도 볼트를 넘어 잇지 않는다).
    await expect(
      service.createProfile(
        {
          kind: 'role',
          profileName: 'stray',
          sourceProfileId: 'profile:corp-only',
          sourceProfileName: 'corp-only',
          roleArn: 'arn:aws:iam::123456789012:role/Admin',
        },
        vault,
      ),
    ).rejects.toThrow('선택한 source profile을 찾지 못했습니다.');
  });

  it('says a team static profile needs a key on this device instead of asking AWS, for the profile and for a role on it', async () => {
    const { service, scope, vault } = await createTeamService();
    scope.awsProfiles.upsert(
      managedStaticProfile('keyless', { id: 'team:keyless', accessKeyId: '', secretAccessKey: '', region: 'us-east-1' }),
    );
    scope.awsProfiles.upsert(managedRoleProfile('ops', 'team:keyless', { id: 'team:ops' }));
    await service.materializeManagedProfiles();
    const sts = service as unknown as { stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn> };
    sts.stsGetCallerIdentityFromRoot = vi.fn().mockResolvedValue({ account: '123456789012', arn: 'arn:aws:iam::123456789012:user/me' });
    const missingKey = { teamId: TEAM_ID, profileId: 'team:keyless', profileName: 'keyless' };

    await expect(service.getProfileStatus('keyless', vault)).resolves.toMatchObject({
      profileName: 'keyless',
      isAuthenticated: false,
      isSsoProfile: false,
      configuredRegion: 'us-east-1',
      errorMessage: expect.stringContaining('keyless'),
      missingKey,
    });
    // 접속 경로는 펼친 이름으로 묻는다(getProfileStatusById). role 은 원본을 가리킨다.
    await expect(service.getProfileStatus(teamAwsProfileName(TEAM_ID, 'ops'))).resolves.toMatchObject({ missingKey });
    expect(sts.stsGetCallerIdentityFromRoot).not.toHaveBeenCalled();

    // 키를 넣으면 보통처럼 AWS 에 묻는다.
    scope.awsProfiles.upsert(
      managedStaticProfile('keyless', { id: 'team:keyless', accessKeyId: 'AKIAMINE', secretAccessKey: 'mine', region: 'us-east-1' }),
    );
    await service.materializeManagedProfiles();
    const status = await service.getProfileStatus('keyless', vault);
    expect(status).toMatchObject({ isAuthenticated: true });
    expect(status.missingKey).toBeUndefined();
  });

  it('calls a team static profile without this device key static in the details, with the key slot to fill', async () => {
    const { service, scope, vault } = await createTeamService();
    scope.awsProfiles.upsert(
      managedStaticProfile('keyless', { id: 'team:keyless', accessKeyId: '', secretAccessKey: '', region: 'us-east-1' }),
    );
    scope.awsProfiles.upsert(managedRoleProfile('ops', 'team:keyless', { id: 'team:ops' }));
    await service.materializeManagedProfiles();
    const sts = service as unknown as { stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn> };
    sts.stsGetCallerIdentityFromRoot = vi.fn().mockRejectedValue(new Error('should not ask AWS'));
    const missingKey = { teamId: TEAM_ID, profileId: 'team:keyless', profileName: 'keyless' };

    // 키는 기기마다라 펼친 설정 파일에 키 줄이 없다 — 종류는 팀 기록에서 읽는다(설정 화면의 키 넣기 단추가 이것을 본다).
    await expect(service.getProfileDetails('keyless', vault)).resolves.toMatchObject({
      profileName: 'keyless',
      kind: 'static',
      hasSecretAccessKey: false,
      missingKey,
    });
    // assume role 은 제 종류 그대로이고, 키를 넣을 곳은 그 원본이다.
    await expect(service.getProfileDetails('ops', vault)).resolves.toMatchObject({ kind: 'role', missingKey });
    expect(sts.stsGetCallerIdentityFromRoot).not.toHaveBeenCalled();
  });

  it('gives the key slot again when AWS rejects the key this device put in a team static profile, for the profile and for a role on it', async () => {
    const { service, scope, vault } = await createTeamService([managedStaticProfile('mine')]);
    scope.awsProfiles.upsert(
      managedStaticProfile('keyed', { id: 'team:keyed', accessKeyId: 'AKIAOLD', secretAccessKey: 'old', region: 'us-east-1' }),
    );
    scope.awsProfiles.upsert(managedRoleProfile('ops', 'team:keyed', { id: 'team:ops' }));
    await service.materializeManagedProfiles();
    const sts = service as unknown as { stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn> };
    const awsError = (name: string, message: string) => Object.assign(new Error(message), { name });
    sts.stsGetCallerIdentityFromRoot = vi
      .fn()
      .mockRejectedValue(awsError('InvalidClientTokenId', 'The security token included in the request is invalid.'));
    const missingKey = { teamId: TEAM_ID, profileId: 'team:keyed', profileName: 'keyed' };

    await expect(service.getProfileStatus('keyed', vault)).resolves.toMatchObject({
      isAuthenticated: false,
      errorMessage: '팀 프로필 "keyed" 에 넣은 이 기기의 AWS 키를 AWS 가 받지 않았습니다(InvalidClientTokenId).',
      missingKey,
    });
    // 접속 경로는 펼친 이름으로 묻는다. role 은 원본의 키를 가리킨다.
    await expect(service.getProfileStatus(teamAwsProfileName(TEAM_ID, 'ops'))).resolves.toMatchObject({ missingKey });
    sts.stsGetCallerIdentityFromRoot.mockRejectedValue(
      awsError('SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided.'),
    );
    await expect(service.getProfileStatus('keyed', vault)).resolves.toMatchObject({
      errorMessage: expect.stringContaining('(SignatureDoesNotMatch)'),
      missingKey,
    });

    // 다른 실패(시간 초과 등)는 그대로다 — 키를 다시 넣어도 풀리지 않는다.
    sts.stsGetCallerIdentityFromRoot.mockRejectedValue(awsError('TimeoutError', 'The operation was aborted due to timeout'));
    const offline = await service.getProfileStatus('keyed', vault);
    expect(offline.missingKey).toBeUndefined();
    expect(offline.errorMessage).toBe('이 프로필은 저장된 AWS 자격 증명으로 인증하지 못했습니다.');

    // 개인 프로필의 키는 개인 볼트 것이라 여기서 다시 넣게 하지 않는다(설정에서 고친다).
    sts.stsGetCallerIdentityFromRoot.mockRejectedValue(
      awsError('InvalidClientTokenId', 'The security token included in the request is invalid.'),
    );
    const personal = await service.getProfileStatus('mine');
    expect(personal.missingKey).toBeUndefined();
    expect(personal.errorMessage).toBe('이 프로필은 저장된 AWS 자격 증명으로 인증하지 못했습니다.');
    expect(sts.stsGetCallerIdentityFromRoot).toHaveBeenCalledTimes(5);
  });

  it('shows a team profile under its own name in the details, and logs in to a team SSO profile by that name', async () => {
    const { service, scope, vault } = await createTeamService();
    scope.awsProfiles.upsert(managedStaticProfile('prod', { id: 'team:prod', accessKeyId: 'AKIAMINE', secretAccessKey: 'mine' }));
    scope.awsProfiles.upsert(managedRoleProfile('ops', 'team:prod', { id: 'team:ops' }));
    scope.awsProfiles.upsert(managedSsoProfile('corp', { id: 'team:corp', ssoStartUrl: 'https://acme.awsapps.com/start' }));
    await service.materializeManagedProfiles();
    const probe = service as unknown as {
      stsGetCallerIdentityFromRoot: ReturnType<typeof vi.fn>;
      performSsoLoginForRoot: ReturnType<typeof vi.fn>;
    };
    probe.stsGetCallerIdentityFromRoot = vi.fn().mockRejectedValue(new Error('expired'));
    probe.performSsoLoginForRoot = vi.fn().mockResolvedValue({ accessToken: 'token' });

    await expect(service.getProfileDetails('ops', vault)).resolves.toMatchObject({
      id: 'team:ops',
      profileName: 'ops',
      kind: 'role',
      sourceProfile: 'prod',
      sourceProfileId: 'team:prod',
    });
    await expect(service.getProfileDetails('prod', vault)).resolves.toMatchObject({
      profileName: 'prod',
      referencedByProfileNames: ['ops'],
    });

    await service.login('corp', vault);
    expect(probe.performSsoLoginForRoot).toHaveBeenCalledWith(
      expect.objectContaining({ startUrl: 'https://acme.awsapps.com/start' }),
    );
  });
});

// 스모크 시험은 가짜 AWS 세션이라 프로필 메타데이터만 넣고 비밀값은 넣지 않는다. 프로필 id 를 비밀값까지
// 꺼내 찾게 바뀐 뒤(팀 볼트 작업 3), 있는 프로필을 "앱 전용 프로필 없음"으로 판정해 AWS 를 쓰는 스모크
// 넷이 모두 실패했다(실측). id 는 메타데이터로 찾는다.
describe('AwsService 프로필 id 는 비밀값 없이 찾는다', () => {
  const previousFakeMode = process.env.DOLSSH_E2E_FAKE_AWS_SESSION;

  afterEach(() => {
    if (previousFakeMode === undefined) {
      delete process.env.DOLSSH_E2E_FAKE_AWS_SESSION;
    } else {
      process.env.DOLSSH_E2E_FAKE_AWS_SESSION = previousFakeMode;
    }
  });

  async function serviceWithoutStoredSecret() {
    const rootDir = await createTempAwsProfileDir();
    const service = createManagedAwsService(rootDir, [managedStaticProfile('default')]);
    // 메타데이터는 그대로 두고 비밀값만 없앤다 — 스모크가 심는 상태와 같다.
    getDesktopStateStorage().updateState((state) => {
      delete state.secure.managedAwsProfilesById['profile:default'];
    });
    return service;
  }

  it('가짜 AWS 세션에서 프로필 상태가 비밀값 없이도 그 프로필을 찾는다', async () => {
    process.env.DOLSSH_E2E_FAKE_AWS_SESSION = 'process';
    const service = await serviceWithoutStoredSecret();

    await expect(service.getProfileStatus('default')).resolves.toMatchObject({
      id: 'profile:default',
      available: true,
    });
  });

  it('가짜 AWS 세션에서 프로필 상세도 비밀값 없이 id 를 낸다', async () => {
    process.env.DOLSSH_E2E_FAKE_AWS_SESSION = 'process';
    const service = await serviceWithoutStoredSecret();

    await expect(service.getProfileDetails('default')).resolves.toMatchObject({
      id: 'profile:default',
    });
  });
});
