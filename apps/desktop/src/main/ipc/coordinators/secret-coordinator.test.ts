import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostSecretInput, SshHostRecord, TeamHostCredentials } from "@shared";
import { rdpHost, sshHost, vaultsWith, vncHost } from "../../vaults.test-support";
import { clearRuntimeSecretCache, createSecretCoordinator } from "./secret-coordinator";

afterEach(() => clearRuntimeSecretCache());

function createCoordinator(vaults = vaultsWith(), inspectCertificate = vi.fn().mockResolvedValue({ status: "valid" })) {
  const activityLogs = { append: vi.fn() };
  return {
    vaults,
    personal: vaults.personal,
    coordinator: createSecretCoordinator({ vaults, activityLogs: activityLogs as never, inspectCertificate }),
  };
}

describe("secret coordinator", () => {
  it("does not persist empty secret payloads", async () => {
    const { personal, coordinator } = createCoordinator();
    await expect(coordinator.persistSecret("Prod", {})).resolves.toBeNull();
    // 계정만으로는 붙을 수 없다. 만들면 목록에 붙을 수 없는 항목이 쌓인다.
    await expect(coordinator.persistSecret("Win admin", { username: "Administrator" })).resolves.toBeNull();
    expect(personal.credentials.list()).toEqual([]);
  });

  it("reads a secret from whichever vault holds it", async () => {
    const { vaults, coordinator } = createCoordinator(vaultsWith({}, { "team-1": {} }));
    const secretRef = vaults.getScope("team-1")!.credentials.create("Prod", { password: "pw" });
    await expect(coordinator.loadSecrets(secretRef)).resolves.toMatchObject({ password: "pw" });
    await expect(coordinator.loadSecrets("secret:gone")).resolves.toEqual({});
    await expect(coordinator.loadSecrets(null)).resolves.toEqual({});
  });

  // kind 도 같이 적힌다 — RDP 목록에 SSH 자격증명이 섞이면 고를 수 없는 항목만 늘어난다. 계정은 목록에도 보인다.
  it("keeps the account and kind with the credential and shows them in the list", async () => {
    const { personal, coordinator } = createCoordinator();
    const account = { kind: "rdp", username: "Administrator", domain: "CORP" } as const;
    const secretRef = await coordinator.persistSecret("Win admin", { ...account, password: "pw" });
    await expect(coordinator.loadSecrets(secretRef)).resolves.toMatchObject({ ...account, password: "pw" });
    expect(personal.credentials.listMetadata()).toEqual([expect.objectContaining({ ...account, hasPassword: true })]);
  });

  it("rejects missing and invalid certificate auth before connecting", async () => {
    const { coordinator } = createCoordinator(vaultsWith(), vi.fn().mockResolvedValue({ status: "expired" }));
    const host = {
      id: "host-1",
      kind: "ssh",
      label: "Prod",
      hostname: "prod.example.com",
      port: 22,
      username: "ubuntu",
      authType: "certificate",
      secretRef: null,
    } as any;

    await expect(
      coordinator.ensureCertificateAuthReady(host, {}),
    ).rejects.toThrow("SSH 인증서를 찾을 수 없습니다.");
    await expect(
      coordinator.ensureCertificateAuthReady(host, {
        certificateText: "cert",
      }),
    ).rejects.toThrow("SSH 인증서가 만료되었습니다.");
  });
});

// 팀 호스트는 내 자격 증명 → 팀 것 → 요청 창 순서다. 개인 호스트에는 내 것이 따로 없다.
describe("login to connect with", () => {
  const teamHost = sshHost("team-host", {
    label: "Shared",
    username: "deploy",
    authType: "privateKey",
    secretRef: "secret:team",
  }) as SshHostRecord;

  function createTeamCoordinator(mine: TeamHostCredentials | null) {
    clearRuntimeSecretCache();
    const vaults = vaultsWith({}, { "team-1": { hosts: [teamHost], secrets: [{ secretRef: "secret:team", label: "shared", privateKeyPem: "TEAM-PEM" }] } });
    const team = vaults.getScope("team-1")!;
    if (mine) team.mine!.setCredentials("team-host", mine);
    return { ...createCoordinator(vaults), team, myOwn: () => team.mine!.credentials("team-host") };
  }

  it("connects with my own credentials first, leaving the team's secret out", async () => {
    const { coordinator } = createTeamCoordinator({ username: "alice", authType: "password", password: "mine" });

    const auth = await coordinator.resolveSshAuth(teamHost);
    expect(auth).toMatchObject({ username: "alice", authType: "password", secrets: { password: "mine" }, shouldPersistHostSecret: false });
    expect(auth.secrets.privateKeyPem).toBeUndefined();
  });

  it("uses my account name with the team's key when that is all I set", async () => {
    const { coordinator } = createTeamCoordinator({ username: "alice" });

    const auth = await coordinator.resolveSshAuth(teamHost);

    expect(auth).toMatchObject({ username: "alice", authType: "privateKey", secrets: { privateKeyPem: "TEAM-PEM" } });
  });

  it("uses the host's own login when I have none", async () => {
    const { coordinator } = createTeamCoordinator(null);

    await expect(coordinator.resolveSshAuth(teamHost)).resolves.toMatchObject({
      username: "deploy",
      authType: "privateKey",
      secrets: { privateKeyPem: "TEAM-PEM" },
    });
    await expect(coordinator.resolveSshAuth({ ...teamHost, username: "  " })).rejects.toThrow("사용자명이 필요합니다.");
  });

  // 비밀번호·키를 빼고 공유된 호스트: 공유한 사람은 내 것으로 붙고, 내 것이 없는 멤버는 빈 로그인으로 가서
  // 지금의 요청 창이 뜬다(넣은 값은 내 칸에 저장된다 — 위 시험).
  it("connects a host shared without its password with mine, or with nothing so the prompt asks", async () => {
    const shared = { ...teamHost, secretRef: null };
    const sharer = createTeamCoordinator({ password: "sharer-pw" });
    await expect(sharer.coordinator.resolveSshAuth(shared)).resolves.toMatchObject({
      username: "deploy",
      secrets: { password: "sharer-pw" },
    });

    const member = createTeamCoordinator(null);
    const auth = await member.coordinator.resolveSshAuth(shared);
    expect(auth).toMatchObject({ username: "deploy", authType: "privateKey" });
    expect([auth.secrets.password, auth.secrets.privateKeyPem, auth.secrets.passphrase]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  // 접속하며 넣은 것에는 인증 방식이 없다. 그 뒤로 팀이 비밀번호를 키로 바꿔도 내 계정은 내 비밀번호로 붙는다. 어느 것으로 붙는지는
  // teamSshLogin 이 정한다(시험은 거기). 여기서는 이번에 넣은 것까지 얹히는지 본다.
  it("connects with my own password after the team moved to a key, or with the key typed now", async () => {
    const { coordinator } = createTeamCoordinator({ username: "alice", password: "mine" });

    const auth = await coordinator.resolveSshAuth(teamHost);
    expect(auth).toMatchObject({ username: "alice", authType: "password", secrets: { password: "mine" } });
    expect(auth.secrets.privateKeyPem).toBeUndefined();
    await expect(coordinator.resolveSshAuth(teamHost, { privateKeyPem: "TYPED" })).resolves.toMatchObject({
      authType: "privateKey",
      secrets: { privateKeyPem: "TYPED", password: "mine" },
    });
  });

  it("puts my passphrase on the team's key", async () => {
    const { coordinator } = createTeamCoordinator(null);
    await coordinator.persistHostSpecificSecret("team-host", "Shared", { privateKeyPem: "TEAM-PEM", passphrase: "mine" });

    await expect(coordinator.resolveSshAuth(teamHost)).resolves.toMatchObject({
      authType: "privateKey",
      secrets: { privateKeyPem: "TEAM-PEM", passphrase: "mine" },
    });
  });

  it("lets what was typed into the prompt win over mine, and marks it to be kept", async () => {
    const { coordinator } = createTeamCoordinator({ username: "alice", authType: "password", password: "old" });

    await expect(coordinator.resolveSshAuth(teamHost, { password: "new" })).resolves.toMatchObject({
      username: "alice",
      secrets: { password: "new" },
      shouldPersistHostSecret: true,
    });
  });

  // 요청 창에서 바꾼 사용자 이름은 이번 시도의 것이다 — 내 것·호스트 것보다 먼저 쓰고, 붙으면 저장하도록 알린다.
  it("connects with the username typed into the prompt, even with nothing else typed", async () => {
    const { coordinator } = createTeamCoordinator({ username: "alice", authType: "password", password: "mine" });

    await expect(coordinator.resolveSshAuth(teamHost, { username: " bob ", password: "bob-pw" })).resolves.toMatchObject({
      username: "bob",
      typedUsername: "bob",
      secrets: { password: "bob-pw" },
      shouldPersistHostSecret: true,
    });
    // 사용자 이름만 바꿔도 저장할 것이 있다.
    const nameOnly = createTeamCoordinator(null);
    await expect(nameOnly.coordinator.resolveSshAuth(teamHost, { username: "bob" })).resolves.toMatchObject({
      username: "bob",
      typedUsername: "bob",
      shouldPersistHostSecret: true,
    });
    // 넣지 않았으면 없다.
    await expect(nameOnly.coordinator.resolveSshAuth(teamHost)).resolves.toMatchObject({
      username: "deploy",
      typedUsername: null,
      shouldPersistHostSecret: false,
    });
  });

  // 저장하면 내 비밀번호가 팀 호스트의 비밀값이 되어 팀 전체에 공유된다. 넘어온 값은 팀 키와 내가 넣은 패스프레이즈를 합친 것이다 —
  // 팀 키는 옮기지 않는다.
  it("keeps what was typed into a prompt for a team host as my own credentials, not the team's secret", async () => {
    const { coordinator, team, personal, myOwn } = createTeamCoordinator({ username: "alice" });
    await expect(
      coordinator.persistHostSpecificSecret("team-host", "Shared", { privateKeyPem: "TEAM-PEM", passphrase: "mine" }),
    ).resolves.toBeNull();
    expect(myOwn()).toEqual({ username: "alice", passphrase: "mine" });
    expect(team.credentials.list()).toHaveLength(1);
    expect(personal.credentials.list()).toEqual([]);
    expect(team.vault.get("hosts", "team-host")).toMatchObject({ secretRef: "secret:team" });
  });

  // 붙은 뒤 저장: 사용자 이름은 제자리에 둔다(팀 호스트면 내 칸 — 팀 레코드에 쓰면 팀 모두의 이름이 바뀐다). 내 칸으로 옮기는
  // 비밀값에 사용자 이름이 섞이지 않는다.
  it("saves the typed username apart from the secrets that go to my own slot", async () => {
    const { coordinator, team, myOwn } = createTeamCoordinator({ username: "alice" });
    await coordinator.persistHostSpecificSecret("team-host", "Shared", { username: "secret-account", password: "bob-pw" }, "bob");
    expect(myOwn()).toEqual({ username: "bob", password: "bob-pw" });
    expect(team.vault.get("hosts", "team-host")).toMatchObject({ username: "deploy", secretRef: "secret:team" });

    // 사용자 이름만 바꾼 경우에도 저장한다.
    const nameOnly = createTeamCoordinator(null);
    await expect(nameOnly.coordinator.persistHostSpecificSecret("team-host", "Shared", {}, "bob")).resolves.toBeNull();
    expect(nameOnly.myOwn()).toEqual({ username: "bob" });
  });

  // 키 설치는 이 실행 중 요청 창에 넣었던 값을 다시 쓰지 않는다(전과 같다).
  it("leaves out the prompt values remembered for reconnecting when asked to", async () => {
    const { coordinator, team } = createTeamCoordinator(null);
    await coordinator.persistHostSpecificSecret("team-host", "Shared", { passphrase: "typed" });
    team.mine!.setCredentials("team-host", null);

    await expect(coordinator.resolveSshAuth(teamHost)).resolves.toMatchObject({ secrets: { passphrase: "typed" } });
    const withoutCache = await coordinator.resolveSshAuth(teamHost, undefined, { includeRuntimeCache: false });
    expect(withoutCache.secrets.passphrase).toBeUndefined();
  });

  // 붙기 전에 기억하면, 다른 까닭(점프 홉)으로 실패한 뒤 다음 접속이 그 값으로 붙고도 저장하지 않아 앱을 다시
  // 켜면 또 물었다.
  it("remembers prompt values for reconnecting only once the connection succeeded", async () => {
    const { coordinator } = createTeamCoordinator(null);
    await coordinator.resolveSshAuth(teamHost, { password: "typed" });

    await expect(coordinator.resolveSshAuth(teamHost)).resolves.not.toMatchObject({ secrets: { password: "typed" } });

    await coordinator.persistHostSpecificSecret("team-host", "Shared", { password: "typed" });
    await expect(coordinator.resolveSshAuth(teamHost)).resolves.toMatchObject({ secrets: { password: "typed" } });
  });

  it("gives RDP and VNC my credentials first, else the team's with my account name", async () => {
    const team = { kind: "rdp", username: "deploy", password: "team-pw" };
    const loadWith = async (mine: TeamHostCredentials | null) => {
      const vaults = vaultsWith({}, { "team-1": { hosts: [rdpHost("box", { secretRef: "secret:team" })], secrets: [{ secretRef: "secret:team", label: "win", ...team }] } });
      if (mine) vaults.getScope("team-1")!.mine!.setCredentials("box", mine);
      return createCoordinator(vaults).coordinator.loadHostSecrets({ id: "box", secretRef: "secret:team" });
    };
    const mine = { username: "alice", domain: "CORP", password: "mine" };
    expect(await loadWith(mine)).toEqual(mine);
    expect(await loadWith({ username: "alice" })).toMatchObject({ username: "alice", password: "team-pw" });
    expect(await loadWith(null)).toMatchObject({ username: "deploy", password: "team-pw" });
  });
});

// 요청 창에서 넣은 값은 그 종류의 자격증명(쓴 계정까지)으로 만들어 그 호스트에 붙인다 — 안 붙이면 다음에 또 묻는다.
describe("keeping what was typed for a personal host", () => {
  it.each([
    ["ssh", sshHost("host"), { password: "typed" }],
    ["vnc", vncHost("host"), { kind: "vnc", username: "alice", password: "typed" }],
    ["rdp", rdpHost("host"), { kind: "rdp", username: "alice", domain: "CORP", password: "typed" }],
  ] as const)("%s — saves a credential and points the host at it", async (_kind, host, typed) => {
    const { vaults, coordinator } = createCoordinator(vaultsWith({ hosts: [host] }));
    const secretRef = await coordinator.persistHostSpecificSecret("host", "Desk", typed);
    expect(vaults.getCredential(secretRef!)).toMatchObject({ ...typed, label: "Desk" });
    expect(vaults.getHost("host")).toMatchObject({ secretRef });
  });

  // 이 호스트만 쓰던 것이면 그것을 고친다 — 새로 만들면 비밀번호가 바뀔 때마다 안 쓰는 옛것이 목록에 남는다.
  it.each([
    ["ssh", sshHost, { password: "old" }, { password: "typed" }],
    ["vnc", vncHost, { kind: "vnc", username: "alice", password: "old" }, { kind: "vnc", password: "typed" }],
    ["rdp", rdpHost, { kind: "rdp", username: "Administrator", domain: "CORP", password: "old" }, { kind: "rdp", username: "alice", password: "typed" }],
  ] as const)("%s — replaces the credential only this host uses", async (_kind, host, saved, typed) => {
    const { vaults, personal, coordinator } = createCoordinator(
      vaultsWith({ hosts: [host("host", { secretRef: "secret:1" })], secrets: [{ secretRef: "secret:1", label: "My desk", ...saved }] }),
    );
    await expect(coordinator.persistHostSpecificSecret("host", "Desk", typed)).resolves.toBe("secret:1");
    const stored = personal.credentials.list().map(({ updatedAt, ...secret }) => secret);
    expect(stored).toEqual([{ secretRef: "secret:1", label: "My desk", ...typed, createdAt: expect.any(String) }]);
    expect(vaults.getHost("host")).toMatchObject({ secretRef: "secret:1" });
  });

  it.each([
    ["another host uses it too", { hosts: [rdpHost("host", { secretRef: "secret:1" }), rdpHost("other", { secretRef: "secret:1" })], secrets: [{ secretRef: "secret:1", label: "Shared", kind: "rdp", username: "admin", password: "old" }] }],
    ["the saved one is gone", { hosts: [rdpHost("host", { secretRef: "secret:1" })] }],
    ["another private key was typed", { hosts: [sshHost("host", { secretRef: "secret:1" })], secrets: [{ secretRef: "secret:1", label: "Key", privateKeyPem: "OLD" }] }, { privateKeyPem: "NEW" }],
  ])("makes a new credential when %s", async (_name, records, typed: HostSecretInput = { kind: "rdp", username: "alice", password: "typed" }) => {
    const { vaults, coordinator } = createCoordinator(vaultsWith(records));
    const before = vaults.getCredential("secret:1");
    const secretRef = await coordinator.persistHostSpecificSecret("host", "Desk", typed);
    expect(secretRef).not.toBe("secret:1");
    expect(vaults.getCredential(secretRef!)).toMatchObject({ label: "Desk", ...typed });
    expect(vaults.getHost("host")).toMatchObject({ secretRef });
    expect(vaults.getCredential("secret:1")).toEqual(before);
  });
});

// 내 비밀번호가 있으면 VNC·RDP 는 계정(RDP 는 도메인까지)도 내 것만 쓴다(loadHostSecrets) — 함께 두지 않으면 다음 접속이 계정 없이
// 붙어 또 묻는다. 비밀번호가 팀 것 그대로면 팀 것과 다른 계정만 둔다 — 접속은 팀 비밀번호에 내 계정을 얹는다.
describe("keeping what was typed for a team's RDP or VNC host", () => {
  const vnc = vncHost("host", { secretRef: "secret:team" });
  const rdp = rdpHost("host", { secretRef: "secret:team" });
  it.each<[string, object, object, TeamHostCredentials | null, object, TeamHostCredentials | null]>([
    ["keeps the account next to my password, even when it is the team's", vnc, { username: "alice", password: "team-pw" }, null, { kind: "vnc", username: "alice", password: "mine" }, { username: "alice", password: "mine" }],
    ["drops my account when it connected without one", vnc, { username: "alice", password: "team-pw" }, { username: "alice", password: "old" }, { kind: "vnc", password: "vnc-pw" }, { password: "vnc-pw" }],
    ["keeps only a different account when the team's password was used", vnc, { password: "team-pw" }, null, { kind: "vnc", username: "bob", password: "team-pw" }, { username: "bob" }],
    ["saves nothing when it connected with exactly what the team has", vnc, { username: "alice", password: "team-pw" }, null, { kind: "vnc", username: "alice", password: "team-pw" }, null],
    ["keeps the domain next to my password", rdp, { username: "alice", domain: "CORP", password: "team-pw" }, null, { kind: "rdp", username: "alice", domain: "CORP", password: "mine" }, { username: "alice", domain: "CORP", password: "mine" }],
    ["drops my domain when it connected without one", rdp, { username: "alice", domain: "CORP", password: "team-pw" }, { username: "alice", domain: "CORP", password: "old" }, { kind: "rdp", username: "alice", password: "new" }, { username: "alice", password: "new" }],
    ["keeps only a different domain when the team's password was used", rdp, { username: "alice", password: "team-pw" }, null, { kind: "rdp", username: "alice", domain: "CORP", password: "team-pw" }, { username: "alice", domain: "CORP" }],
    ["saves nothing for the team's own account and domain", rdp, { username: "alice", domain: "CORP", password: "team-pw" }, null, { kind: "rdp", username: "alice", domain: "CORP", password: "team-pw" }, null],
  ])("%s", async (_name, host, team, mine, typed, expected) => {
    const vaults = vaultsWith({}, { "team-1": { hosts: [host], secrets: [{ secretRef: "secret:team", label: "box", ...team }] } });
    const scope = vaults.getScope("team-1")!;
    if (mine) scope.mine!.setCredentials("host", mine);
    const before = [...scope.vault.stored()];
    await createCoordinator(vaults).coordinator.persistHostSpecificSecret("host", "Box", typed);
    expect(scope.mine!.credentials("host")).toEqual(expected);
    // 팀 것은 그대로다.
    expect([...scope.vault.stored()]).toEqual(before);
  });
});
