import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupRecord, HostDraft, HostSecretInput } from "@shared";
import type { OpenSshImportService } from "../openssh-import-service";
import { buildTermiusEntityKey, type TermiusExportHost, type TermiusSnapshot } from "../termius-import-service";
import type { XshellSnapshot, XshellSnapshotHost } from "../xshell-import-service";

/**
 * 가져오기 셋(OpenSSH·Xshell·Termius)은 개인 볼트로만 쓴다 — 요청에서 저장소까지. 팀에는 가져온 뒤 공유한다(2026-11-25
 * 사용자 결정). 옛 앱이 팀 볼트를 실어 보내도 팀에는 아무것도 쓰지 않는다.
 */

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp", getVersion: () => "0.0.0" },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  },
}));

// Xshell 비밀번호 풀기는 Windows 에서만 된다 — 여기서는 풀렸다고 본다.
vi.mock("../xshell-password-decryptor", () => ({
  resolveCurrentXshellPasswordSecurityContext: vi.fn(async () => ({ sid: "S-1", username: "tester" })),
  decryptXshellPassword: vi.fn(() => ({ ok: true, password: "db-pw" })),
}));

const { registerImportIpcHandlers } = await import("./imports");

const TEAM = "team-1";
const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n";
const tempDir = mkdtempSync(path.join(os.tmpdir(), "dolgate-import-vault-"));
const keyPath = path.join(tempDir, "id_deploy");
writeFileSync(keyPath, KEY);

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function group(name: string, parentPath: string | null): GroupRecord {
  return { id: `group:${name}`, name, path: parentPath ? `${parentPath}/${name}` : name, parentPath } as GroupRecord;
}

function opensshSnapshot() {
  const host = (key: string, identityFilePath: string | null) => ({
    key,
    alias: key,
    hostname: `${key}.example.test`,
    port: 22,
    username: "deploy",
    authType: identityFilePath ? "privateKey" : "password",
    identityFilePath,
    sourceFilePath: "/conf/config",
    sourceLine: 1,
  });
  return {
    sources: [],
    warnings: [],
    // web-1·web-2 는 같은 키 파일, db 는 비밀번호.
    hostsByKey: new Map([
      ["web-1", host("web-1", keyPath)],
      ["web-2", host("web-2", keyPath)],
      ["db", host("db", null)],
    ]),
  };
}

function xshellSnapshot(): XshellSnapshot {
  const host = (key: string, extra: Partial<XshellSnapshotHost>): XshellSnapshotHost => ({
    key,
    label: key,
    hostname: `${key}.example.test`,
    port: 22,
    username: "deploy",
    authType: "password",
    groupPath: "Servers",
    privateKeyPath: null,
    sourceFilePath: `/sessions/Servers/${key}.xsh`,
    duplicateKey: key,
    hasPasswordHint: false,
    hasAuthProfile: false,
    encryptedPassword: null,
    authMethodList: null,
    sessionFileVersion: "7.0",
    masterPasswordEnabled: false,
    ...extra,
  });
  return {
    sources: [],
    groupPaths: new Set(["Servers"]),
    hostsByKey: new Map([
      ["web", host("web", { authType: "privateKey", privateKeyPath: keyPath })],
      ["db", host("db", { hasPasswordHint: true, encryptedPassword: "ENC" })],
    ]),
    warnings: [],
    seenDuplicateKeys: new Set(),
    seenSourcePaths: new Set(),
    skippedExistingHostCount: 0,
    skippedDuplicateHostCount: 0,
  };
}

// 두 호스트가 같은 Termius ID(키)를 쓴다.
const termiusHosts: TermiusExportHost[] = [1, 2].map((id) => ({
  id,
  localId: id,
  name: `web-${id}`,
  address: `10.0.0.${id}`,
  sshConfig: { port: 22 },
  identity: { id: 100, localId: 100, username: "deploy", sshKey: { privateKeyPem: KEY } },
}));
const termiusKeys = termiusHosts.map((host) =>
  buildTermiusEntityKey(host.id, host.localId, `${host.name}|${host.address}|`),
);

function termiusSnapshot(): TermiusSnapshot {
  return {
    bundle: { meta: { termiusDataDir: "/tmp/Termius" }, groups: [], hosts: termiusHosts },
    hostsByKey: new Map(termiusHosts.map((host, index) => [termiusKeys[index]!, host])),
  } as TermiusSnapshot;
}

function harness({ editable = true } = {}) {
  const personal = {
    groups: { list: vi.fn(() => [] as GroupRecord[]), create: vi.fn((_id: string, name: string, parent: string | null) => group(name, parent)) },
    hosts: { create: vi.fn((id: string, draft: HostDraft, secretRef?: string | null) => ({ id, ...draft, secretRef })) },
  };
  const teamGroups = {
    list: vi.fn(() => [group("Prod", null)]),
    create: vi.fn((_id: string, name: string, parent: string | null) => group(name, parent)),
  };
  const scope = { groups: teamGroups, secrets: {}, secretMetadata: {} };
  const vaults = {
    getScope: vi.fn((vaultId: string) => (vaultId === TEAM ? scope : null)),
    canEditVault: vi.fn(() => editable),
    createHost: vi.fn((_vaultId: string, id: string, draft: HostDraft, secretRef?: string | null) => ({ id, ...draft, secretRef })),
    setMyHostCredentials: vi.fn(),
  };
  const services = {
    opensshImportService: { getSnapshot: vi.fn(() => opensshSnapshot()), discardSnapshot: vi.fn() } as unknown as OpenSshImportService,
    xshellImportService: { getSnapshot: vi.fn(() => xshellSnapshot()), discardSnapshot: vi.fn() },
    termiusImportService: { getSnapshot: vi.fn(() => termiusSnapshot()), discardSnapshot: vi.fn() },
  };
  const ctx = {
    ...services,
    groups: personal.groups,
    hosts: personal.hosts,
    persistImportedSecret: vi.fn(async (_label: string, _secrets: HostSecretInput) => "secret:personal"),
    persistSecret: vi.fn(async (_label: string, _secrets: HostSecretInput, _target?: unknown) => "secret:team"),
    hasSecretValue: (secrets: HostSecretInput) => Object.values(secrets).some(Boolean),
    vaults,
    activityLogs: { append: vi.fn() },
    queueSync: vi.fn(),
    pullFirst: vi.fn(async () => undefined),
  };
  registerImportIpcHandlers(ctx as never);
  const call = (channel: string, input: object) => handlers.get(channel)!({}, input);
  return { ctx, personal, teamGroups, scope, vaults, services, call };
}

/** 팀에는 아무것도 쓰지 않았다 — 볼트를 찾지도, 팀 비밀값·내 자격 증명을 두지도 않는다. */
function expectNothingInTeams(h: ReturnType<typeof harness>) {
  expect(h.vaults.getScope).not.toHaveBeenCalled();
  expect(h.teamGroups.create).not.toHaveBeenCalled();
  expect(h.vaults.createHost).not.toHaveBeenCalled();
  expect(h.vaults.setMyHostCredentials).not.toHaveBeenCalled();
  expect(h.ctx.persistSecret).not.toHaveBeenCalled();
}

beforeEach(() => {
  handlers.clear();
});

// 옛 앱이 실어 보낼 수 있는 팀 볼트 — 이제 받는 쪽은 보지 않는다.
const OLD_TEAM_REQUEST = { vaultId: TEAM, shareSecrets: true };

describe("OpenSSH 가져오기 — 개인으로만", () => {
  const input = {
    snapshotId: "snapshot-1",
    selectedHostKeys: ["web-1", "web-2", "db"],
    groupPath: "Prod/Web",
  };

  it("writes into your own vault", async () => {
    const h = harness();
    await h.call("openssh:import-selection", input);

    expect(h.personal.hosts.create.mock.calls.map(([, , secretRef]) => secretRef)).toEqual([
      "secret:personal",
      "secret:personal",
      null,
    ]);
    expectNothingInTeams(h);
    expect(h.services.opensshImportService.discardSnapshot).toHaveBeenCalledWith("snapshot-1");
  });

  it("still writes into your own vault when an older app names a team", async () => {
    const h = harness();
    await h.call("openssh:import-selection", { ...input, ...OLD_TEAM_REQUEST });

    expect(h.personal.hosts.create).toHaveBeenCalledTimes(3);
    expectNothingInTeams(h);
  });
});

describe("Xshell 가져오기 — 개인으로만", () => {
  const input = { snapshotId: "snapshot-x", selectedGroupPaths: ["Servers"], selectedHostKeys: [] };

  it("writes the group, secrets and hosts into your own vault, even when an older app names a team", async () => {
    const h = harness();
    await h.call("xshell:import-selection", { ...input, ...OLD_TEAM_REQUEST });

    expect(h.personal.groups.create).toHaveBeenCalled();
    expect(h.personal.hosts.create.mock.calls.map(([, draft]) => (draft as HostDraft).label).sort()).toEqual(["db", "web"]);
    expect(h.ctx.persistImportedSecret).toHaveBeenCalled();
    expectNothingInTeams(h);
  });
});

describe("Termius 가져오기 — 개인으로만", () => {
  const input = { snapshotId: "snapshot-t", selectedGroupPaths: [], selectedHostKeys: termiusKeys };

  it("writes one secret for an identity two hosts share into your own vault, even when an older app names a team", async () => {
    const h = harness();
    const result = await h.call("termius:import-selection", { ...input, ...OLD_TEAM_REQUEST });

    expect(result).toMatchObject({ createdHostCount: 2, createdSecretCount: 1 });
    expect(h.ctx.persistImportedSecret).toHaveBeenCalledTimes(1);
    expect(h.personal.hosts.create.mock.calls.map(([, , secretRef]) => secretRef)).toEqual([
      "secret:personal",
      "secret:personal",
    ]);
    expectNothingInTeams(h);
  });
});
