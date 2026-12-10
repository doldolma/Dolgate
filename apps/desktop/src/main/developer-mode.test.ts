import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSyncedTeam, host, TEAM_ID } from "./team-sync.test-support";

// 개발자 모드 — 켜진 기기에서만 팀이 보인다. 꺼지면 팀을 모르는 옛 서버를 대할 때와 같고, 기기의 팀 데이터는 지우지 않는다.

let tempDir = "";
const electron = vi.hoisted(() => ({ isPackaged: false }));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn((name: string) => (name === "userData" ? tempDir : os.tmpdir())),
    getAppPath: vi.fn(() => tempDir),
    getVersion: vi.fn(() => "1.9.15-test"),
    get isPackaged() {
      return electron.isPackaged;
    },
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(value, "utf8")),
    decryptString: vi.fn((value: Buffer) => value.toString("utf8")),
  },
}));

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "dolgate-developer-mode-"));
  electron.isPackaged = false;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.DOLSSH_USER_DATA_DIR;
  delete process.env.DOLSSH_DESKTOP_CONFIG_PATH;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("개발자 모드", () => {
  it("고른 적이 없으면 빌드를 따른다 — 개발 빌드는 켜고 배포판은 끈다. 고르면 그 값이다", async () => {
    const { resolveDeveloperMode } = await import("./developer-mode");
    electron.isPackaged = false;
    expect(resolveDeveloperMode(null)).toBe(true);
    electron.isPackaged = true;
    expect(resolveDeveloperMode(null)).toBe(false);
    expect(resolveDeveloperMode(undefined)).toBe(false);
    expect(resolveDeveloperMode(true)).toBe(true);
    electron.isPackaged = false;
    expect(resolveDeveloperMode(false)).toBe(false);
  });

  it("설정에 적고 읽는다 — 읽을 때는 늘 정해진 값이고, 다시 켜도(저장 파일을 다시 읽어도) 남는다", async () => {
    process.env.DOLSSH_USER_DATA_DIR = tempDir;
    // 배포판 흉내에서도 설정 파일 자리를 읽을 수 있게(없는 파일이면 기본값).
    process.env.DOLSSH_DESKTOP_CONFIG_PATH = path.join(tempDir, "desktop.json");
    vi.resetModules();
    const stateStorage = await import("./state-storage");
    stateStorage.resetDesktopStateStorageForTests();
    const { SettingsRepository } = await import("./database");
    const settings = new SettingsRepository();
    electron.isPackaged = true;
    expect(settings.get().developerMode).toBe(false);
    expect(settings.update({ developerMode: true }).developerMode).toBe(true);
    stateStorage.resetDesktopStateStorageForTests();
    expect(new SettingsRepository().get().developerMode).toBe(true);
    expect(stateStorage.getDesktopStateStorage().getState().settings.developerMode).toBe(true);
  });

  it("꺼진 기기는 팀을 묻지 않고 어디에도 보이지 않으며, 팀 데이터는 그대로 두었다가 켜면 그 사이 바뀐 것까지 돌아온다", async () => {
    const harness = await createSyncedTeam(tempDir);
    const scope = await import("./team-vault-scope");
    expect(harness.teams.list().map((team) => team.id)).toEqual([TEAM_ID]);
    expect(harness.catalog().getHost("team-a")).toMatchObject({ id: "team-a" });

    harness.storage.updateState((draft) => {
      draft.settings.developerMode = false;
    });
    harness.teams.applyDeveloperMode(false);
    await harness.settle();

    expect(harness.teams.list()).toEqual([]);
    await expect(harness.teams.getAvailability()).resolves.toEqual({ available: false, reason: "developer-mode-off" });
    expect(harness.catalog().getHost("team-a")).toBeNull();
    expect(harness.catalog().listHosts().map((item) => item.id)).not.toContain("team-a");
    expect(scope.listVisibleTeamIds()).toEqual([]);
    expect(scope.listStoredTeamAwsProfiles()).toEqual([]);
    expect(scope.listStoredTeamDnsOverrideVaults()).toEqual([]);
    expect(harness.activeLoops()).toBe(0);
    // 기기의 팀 데이터는 지우지 않는다.
    expect(harness.storage.listTeamIds()).toEqual([TEAM_ID]);
    expect(harness.forgotten).toEqual([]);

    harness.server.requests.length = 0;
    harness.server.putRecord(TEAM_ID, "hosts", "team-c", host("team-c"), harness.teamKey);
    await harness.tickLoops();
    expect(harness.server.requests.filter((request) => request.path.startsWith("/teams"))).toEqual([]);
    expect(
      harness.server.requests.filter((request) => request.path === "/sync/watch" && (request.search ?? "").includes("teams=")),
    ).toEqual([]);

    harness.storage.updateState((draft) => {
      draft.settings.developerMode = true;
    });
    harness.teams.applyDeveloperMode(true);
    // 다시 켜지 않아도, 감시를 기다리지 않고 바로 팀을 다시 읽는다(가짜 서버는 바뀐 것이 없으면 감시를 오래 붙든다).
    await waitFor(() => harness.catalog().getHost("team-c") !== null, "team-c comes back once developer mode is on");
    expect(harness.teams.list().map((team) => team.id)).toEqual([TEAM_ID]);
    expect(harness.catalog().getHost("team-a")).toMatchObject({ id: "team-a" });
  });
});

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting: ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
