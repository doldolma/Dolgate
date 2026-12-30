import { VaultLogs, VaultSet, type TeamRole, type TeamScope, type VaultLogsOptions, type VaultScope, type VaultSetOptions } from "@shared";
import { give } from "../../../../packages/shared-core/src/vault-core/records/scope.test-support";
import { currentSave } from "./vault-history";

/** 파일에 쓰지 않는 볼트 묶음. 나머지는 앱이 쓰는 그대로다. */
export function createTestVaults(options: Partial<VaultSetOptions> = {}): VaultSet {
  return new VaultSet({
    store: { save: () => undefined, remove: () => undefined },
    deviceId: () => "test-device",
    currentSave,
    teamsEnabled: () => true,
    ...options,
  });
}

/** 이 볼트들의 로그. 열기 전에는 아무것도 담지 않는다. */
export function createTestLogs(vaults: VaultSet, options: Partial<VaultLogsOptions> = {}): VaultLogs {
  return new VaultLogs({ vaults, device: { id: "test-device", name: "이 컴퓨터", platform: "darwin" }, queueBytes: 1024 * 1024, ...options });
}

export function addTeam(vaults: VaultSet, id: string, { name = id, role = "member" as TeamRole } = {}): TeamScope {
  vaults.putTeam({ id, name, role, wrappedTeamDek: null });
  return vaults.getScope(id) as TeamScope;
}

/** 서버에서 받은 것처럼 놓는다. 올릴 것으로 남지 않는다. */
export function seed(scope: VaultScope, records: Record<string, object[]>): void {
  give(scope.vault, records);
}

/** 개인 볼트와 팀 볼트(팀 id → 기록들)에 이것이 있는 묶음. */
export function vaultsWith(
  personal: Record<string, object[]> = {},
  teams: Record<string, Record<string, object[]>> = {},
  options?: Partial<VaultSetOptions>,
): VaultSet {
  const vaults = createTestVaults(options);
  seed(vaults.personal, personal);
  Object.entries(teams).forEach(([id, records]) => seed(addTeam(vaults, id), records));
  return vaults;
}

/** 종류마다 꼭 있어야 하는 칸을 채운 호스트. */
export const sshHost = (id: string, more: object = {}): object => ({
  id,
  kind: "ssh",
  label: id,
  hostname: `${id}.example.com`,
  port: 22,
  username: "ubuntu",
  authType: "password",
  ...more,
});

export const ec2Host = (id: string, more: object = {}): object => ({
  id,
  kind: "aws-ec2",
  label: id,
  awsProfileName: "default",
  awsRegion: "ap-northeast-2",
  awsInstanceId: `i-${id}`,
  ...more,
});

export const ecsHost = (id: string, more: object = {}): object => ({
  id,
  kind: "aws-ecs",
  label: id,
  awsProfileName: "default",
  awsRegion: "ap-northeast-2",
  awsEcsClusterArn: "arn:aws:ecs:ap-northeast-2:123456789012:cluster/prod",
  awsEcsClusterName: "prod",
  ...more,
});

export const rdpHost = (id: string, more: object = {}): object => ({ id, kind: "rdp", label: id, hostname: `${id}.example.com`, port: 3389, ...more });

export const vncHost = (id: string, more: object = {}): object => ({ id, kind: "vnc", label: id, hostname: `${id}.example.com`, port: 5900, ...more });
