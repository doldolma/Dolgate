import { describe, expect, it } from "vitest";
import type { HostDraft, ManagedAwsProfilePayload, SshHostRecord } from "../../models";
import { VaultReadOnlyError, type Vault } from "../vault";
import { give, teamScope } from "./scope.test-support";

const ssh = (label: string, more: object = {}): HostDraft =>
  ({ kind: "ssh", label, hostname: "h", port: 22, username: "팀", authType: "password", ...more }) as HostDraft;
/** 올린 것이 서버에 들어갔다. */
const accept = (vault: Vault) =>
  vault.receive({ records: vault.pending().map(({ kind, id, edit }) => ({ kind, id, at: edit.at, value: edit.after })), full: false, cursor: null });
/** 팀에 올라갈 것 전부를 글로. */
const uploaded = (vault: { pending(): unknown[] }) => JSON.stringify(vault.pending());

describe("팀 호스트 — 사람마다 다른 값은 팀 기록에 적지 않는다", () => {
  it("별표·agent forwarding·테마는 내 칸과 이 기기에 두고, 볼 때 얹는다", () => {
    const { hosts, vault, mineVault, local } = teamScope();
    const made = hosts.create("h", ssh("가", { agentForwarding: true, terminalThemeId: "night-owl" }));
    expect(made).toMatchObject({ agentForwarding: true, terminalThemeId: "night-owl", favorite: null });
    hosts.setFavorite("h", true);
    expect(hosts.getById("h")).toMatchObject({ favorite: true });
    expect(vault.get("hosts", "h")).toMatchObject({ favorite: null, agentForwarding: null, terminalThemeId: null });
    expect(mineVault.get("hostPrefs", "h")).toMatchObject({ favorite: true, agentForwarding: true });
    expect(local.get("hostTheme", "h")).toBe("night-owl");
    hosts.update("h", ssh("나", { agentForwarding: false, terminalThemeId: null }));
    expect(hosts.getById("h")).toMatchObject({ label: "나", favorite: true, agentForwarding: null, terminalThemeId: null });
  });

  it("옛 앱이 팀 기록에 섞어 올린 남의 값은 보지 않고, 고쳐도 건드리지 않는다", () => {
    const { hosts, vault } = teamScope({ hosts: [{ id: "h", ...ssh("가"), favorite: true, agentForwarding: true, terminalThemeId: "night-owl" }] });
    expect(hosts.getById("h")).toMatchObject({ favorite: null, agentForwarding: null, terminalThemeId: null });
    hosts.update("h", ssh("나", { agentForwarding: false, terminalThemeId: "light-owl" }));
    expect(vault.get("hosts", "h")).toMatchObject({ label: "나", favorite: true, agentForwarding: true, terminalThemeId: "night-owl" });
  });

  it("팀에 사용자 이름이 없으면 내 것을 보이고, 폼을 저장해도 팀 기록에 적지 않는다", () => {
    const { hosts, mine, vault } = teamScope({ hosts: [{ id: "h", ...ssh("가"), username: "" }] });
    mine.setCredentials("h", { username: "나" });
    const shown = hosts.getById("h") as SshHostRecord;
    expect(shown.username).toBe("나");
    hosts.update("h", { ...ssh("고침"), username: shown.username } as HostDraft);
    expect(vault.get("hosts", "h")).toMatchObject({ label: "고침", username: "" });
  });

  it("접속하며 넣은 사용자 이름은 내 칸에 둔다. 팀 것과 같으면 두지 않는다", () => {
    const { hosts, mine, vault } = teamScope({ hosts: [{ id: "h", ...ssh("가") }] });
    mine.setCredentials("h", { password: "비밀" });
    hosts.setLoginUsername("h", " 나 ");
    expect(mine.credentials("h")).toEqual({ username: "나", password: "비밀" });
    hosts.setLoginUsername("h", "팀");
    expect(mine.credentials("h")).toEqual({ password: "비밀" });
    mine.setCredentials("h", null);
    hosts.setLoginUsername("h", "팀");
    expect(mine.credentials("h")).toBeNull();
    expect(vault.pending()).toEqual([]);
  });
});

describe("팀 볼트가 읽기 전용이면", () => {
  const readOnly = (records: Record<string, object[]>) => teamScope(records, { writable: false });

  it("팀 기록은 고칠 수 없고, 내 값은 고칠 수 있다", () => {
    const { hosts, vault, mineVault } = readOnly({ hosts: [{ id: "h", ...ssh("가") }] });
    expect(() => hosts.update("h", ssh("나"))).toThrow(VaultReadOnlyError);
    expect(() => hosts.remove("h")).toThrow(VaultReadOnlyError);
    hosts.setFavorite("h", true);
    hosts.setTerminalTheme("h", "night-owl");
    hosts.setLoginUsername("h", "나");
    expect(hosts.getById("h")).toMatchObject({ label: "가", favorite: true, terminalThemeId: "night-owl" });
    expect(vault.pending()).toEqual([]);
    expect(mineVault.pending()).toHaveLength(2);
  });

  it("알아낸 운영체제는 적지 않고, 신뢰한 RDP 인증서는 내 칸에 둔다", () => {
    const { hosts, mine, vault } = readOnly({
      hosts: [{ id: "h", ...ssh("가") }, { id: "r", kind: "rdp", label: "화면", hostname: "h", port: 3389, certificateFingerprint: "팀 지문" }],
    });
    expect(hosts.setDetectedOs("h", { id: "alpine" })).not.toMatchObject({ detectedOs: { id: "alpine" } });
    expect(hosts.setRdpCertificateFingerprint("r", "내 지문")).toMatchObject({ certificateFingerprint: "내 지문" });
    expect(mine.hostValues("r").rdpCertificateFingerprint).toBe("내 지문");
    vault.setWritable(true);
    expect(hosts.setRdpCertificateFingerprint("r", "새 지문")).toMatchObject({ certificateFingerprint: "새 지문" });
    expect(mine.hostValues("r").rdpCertificateFingerprint).toBeNull();
    expect(vault.get("hosts", "r")).toMatchObject({ certificateFingerprint: "새 지문" });
  });

  it("신뢰한 호스트 키는 내 칸에 두고 먼저 찾는다. 목록에는 팀 것만 나온다", () => {
    const { knownHosts, mine } = readOnly({
      knownHosts: [{ id: "k", host: "a", port: 22, algorithm: "ed25519", publicKeyBase64: "팀", fingerprintSha256: "f" }],
    });
    const input = { hostId: "h", hostLabel: "h", host: "a", port: 22, algorithm: "ed25519", publicKeyBase64: "나", fingerprintSha256: "f" };
    knownHosts.trust(input);
    knownHosts.trust({ ...input, algorithm: "rsa", publicKeyBase64: "나 rsa" });
    expect(knownHosts.find(input)?.publicKeyBase64).toBe("나");
    expect(knownHosts.listByHostPort("a", 22).map(({ publicKeyBase64 }) => publicKeyBase64)).toEqual(["나", "나 rsa"]);
    expect(knownHosts.list().map(({ publicKeyBase64 }) => publicKeyBase64)).toEqual(["팀"]);
    knownHosts.trust({ ...input, publicKeyBase64: "나 둘" });
    expect(mine.hostValues("h").knownHosts).toHaveLength(2);
    knownHosts.remove(knownHosts.find(input)!.id);
    expect(knownHosts.find(input)?.publicKeyBase64).toBe("팀");
  });
});

describe("팀 워크스페이스", () => {
  it("별표와 연 때는 내 칸에 둔다", () => {
    const { workspaces, vault, mineVault } = teamScope();
    const leaf = { kind: "leaf", target: { kind: "local", label: "L" } } as const;
    const root = { id: "r", kind: "split", axis: "horizontal", ratio: 0.5, first: { id: "a", ...leaf }, second: { id: "b", ...leaf } } as const;
    const { id } = workspaces.create({ name: "가", favorite: true, root });
    expect(workspaces.getById(id)).toMatchObject({ favorite: true });
    expect(vault.get("workspaces", id)).toMatchObject({ favorite: false });
    expect(workspaces.touchOpened(id)).toMatchObject({ favorite: true, lastOpenedAt: expect.any(String) });
    expect(mineVault.list("workspacePrefs")).toHaveLength(1);
    expect(workspaces.setFavorite(id, false)).toMatchObject({ favorite: false, lastOpenedAt: expect.any(String) });
    expect(() => workspaces.setFavorite("없음", true)).toThrow("not found");
  });
});

describe("사람의 열쇠는 팀에 올리지 않는다", () => {
  it("tailnet 의 auth key 와 로그인한 계정", () => {
    const { tailnets, vault, local } = teamScope({ tailnets: [{ id: "옛것", label: "옛 앱", authKey: "남의 열쇠", loginName: "남", hasAuthKey: true }] });
    expect(tailnets.getById("옛것")).toMatchObject({ hasAuthKey: false });
    expect(JSON.stringify(tailnets.list())).not.toContain("남");
    const record = { id: "t", label: "회사", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "", loginName: "나@회사" };
    expect(tailnets.save(record, "tskey-내것")).toMatchObject({ hasAuthKey: true, loginName: "나@회사" });
    expect(tailnets.getById("t")).toMatchObject({ authKey: "tskey-내것" });
    expect(uploaded(vault)).not.toMatch(/tskey-내것|나@회사/);
    accept(vault);
    vault.setWritable(false);
    tailnets.save({ ...record, hasAuthKey: true }, "tskey-새것");
    expect(tailnets.getById("t")).toMatchObject({ authKey: "tskey-새것" });
    tailnets.save({ ...record, loginName: undefined }, "");
    expect(local.stored()).toEqual({});
    expect(() => tailnets.save({ ...record, label: "고침" })).toThrow(VaultReadOnlyError);
  });

  it("정적 AWS 프로필의 열쇠", () => {
    const { awsProfiles, vault } = teamScope({ awsProfiles: [{ id: "옛것", name: "옛 앱", kind: "static", accessKeyId: "AK남", secretAccessKey: "남의 비밀" }] });
    expect(awsProfiles.getById("옛것")).toMatchObject({ accessKeyId: "", secretAccessKey: "" });
    const profile = { id: "p", name: "prod", kind: "static", region: "r", accessKeyId: "AK나", secretAccessKey: "내 비밀" } as ManagedAwsProfilePayload;
    expect(awsProfiles.save(profile)).toMatchObject({ accessKeyId: "AK나", secretAccessKey: "내 비밀" });
    expect(uploaded(vault)).not.toMatch(/AK나|내 비밀/);
    accept(vault);
    vault.setWritable(false);
    awsProfiles.save({ ...profile, accessKeyId: "AK새", secretAccessKey: "새 비밀" } as ManagedAwsProfilePayload);
    expect(awsProfiles.getById("p")).toMatchObject({ accessKeyId: "AK새" });
    expect(vault.pending()).toEqual([]);
    const role = { id: "역할", name: "역할", kind: "role", sourceProfileId: "p", roleArn: "arn" } as ManagedAwsProfilePayload;
    expect(() => awsProfiles.save(role)).toThrow(VaultReadOnlyError);
  });

  it("다른 사람이 설정을 고쳐도 내 열쇠는 그대로다", () => {
    const { awsProfiles, tailnets, vault } = teamScope();
    awsProfiles.save({ id: "p", name: "prod", kind: "static", accessKeyId: "AK", secretAccessKey: "비밀" } as ManagedAwsProfilePayload);
    tailnets.save({ id: "t", label: "회사", createdAt: "", updatedAt: "" }, "tskey");
    const later = "2040-01-01T00:00:00.000Z";
    vault.receive({
      records: [
        { kind: "awsProfiles", id: "p", at: later, value: { id: "p", name: "새 이름", kind: "static", updatedAt: later } },
        { kind: "tailnets", id: "t", at: later, value: { id: "t", label: "새 이름", createdAt: later, updatedAt: later } },
      ],
      full: false,
      cursor: null,
    });
    expect(awsProfiles.getById("p")).toMatchObject({ name: "새 이름", accessKeyId: "AK" });
    expect(tailnets.getById("t")).toMatchObject({ label: "새 이름", authKey: "tskey" });
    give(vault, {});
  });
});

describe("팀 — 내 칸의 모르는 칸", () => {
  it("다른 값을 고쳐도 그대로다", () => {
    const { hosts, workspaces, mine, mineVault } = teamScope({ hosts: [{ id: "h", ...ssh("가") }] });
    give(mineVault, {
      hostPrefs: [{ id: "h", favorite: true, 새칸: 1 }],
      hostCredentials: [{ id: "h", credentials: { username: "나" }, 새칸: 2 }],
      workspacePrefs: [{ id: "w", favorite: true, 새칸: 3 }],
    });
    hosts.setFavorite("h", false);
    mine.setCredentials("h", { username: "다" });
    mine.setWorkspaceValues("w", { favorite: false });
    expect(["hostPrefs", "hostCredentials", "workspacePrefs"].map((kind) => mineVault.list(kind)[0].새칸)).toEqual([1, 2, 3]);
    expect(workspaces.list()).toEqual([]);
  });
});

describe("얹어 건네는 값", () => {
  it("내 칸이나 이 기기의 값이 바뀌면 목록에 보이고, 그대로면 같은 객체다", () => {
    const { hosts, mine, local } = teamScope({ hosts: [{ id: "h1", ...ssh("가") }, { id: "h2", ...ssh("나") }] });
    const first = hosts.list();
    mine.setHostValues("h1", { favorite: true });
    local.set("hostTheme", "h1", "night-owl");
    const second = hosts.list();
    expect(second[0]).toMatchObject({ favorite: true, terminalThemeId: "night-owl" });
    expect(second[1]).toBe(first[1]);
    expect(hosts.getById("h1")).toBe(second[0]);
  });
});
