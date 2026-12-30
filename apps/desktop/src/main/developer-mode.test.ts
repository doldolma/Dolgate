import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERSONAL_VAULT_ID } from "@shared";
import { DesktopConfigService } from "./app-config";
import { SettingsRepository } from "./settings-repository";
import { resetDesktopStateStorageForTests } from "./state-storage";
import { createSyncedTeam, host, TEAM_ID } from "./team-sync.test-support";
import { createTestVaults } from "./vaults.test-support";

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
    const openSettings = () => {
      resetDesktopStateStorageForTests();
      return new SettingsRepository(new DesktopConfigService(), createTestVaults().personal.settings);
    };
    electron.isPackaged = true;
    const settings = openSettings();
    expect(settings.get().developerMode).toBe(false);
    expect(settings.update({ developerMode: true }).developerMode).toBe(true);
    expect(openSettings().get().developerMode).toBe(true);
  });

  it("꺼진 기기는 팀을 묻지 않고 어디에도 보이지 않으며, 팀 데이터는 그대로 두었다가 켜면 그 사이 바뀐 것까지 돌아온다", async () => {
    const { sync, storage, teams, vaults, server, teamKey, forgotten } = await createSyncedTeam(tempDir);
    const setDeveloperMode = (on: boolean) => {
      storage.updateState((draft) => {
        draft.settings.developerMode = on;
      });
      teams.applyDeveloperMode();
    };
    expect(teams.list().map((team) => team.id)).toEqual([TEAM_ID]);
    expect(vaults.getHost("team-a")).toMatchObject({ id: "team-a" });

    setDeveloperMode(false);
    await sync.bootstrap();
    expect(teams.list()).toEqual([]);
    await expect(teams.getAvailability()).resolves.toEqual({ available: false, reason: "developer-mode-off" });
    expect(vaults.listHosts()).toEqual([]);
    expect(vaults.listScopes().map(({ id }) => id)).toEqual([PERSONAL_VAULT_ID]);
    // 기기의 팀 데이터는 지우지 않는다.
    expect(vaults.getTeam(TEAM_ID)!.vault.list("hosts")).toHaveLength(2);
    expect(forgotten).toEqual([]);

    server.requests.length = 0;
    server.putRecord(TEAM_ID, "hosts", "team-c", host("team-c"), teamKey);
    await sync.bootstrap();
    expect(server.requests.filter((request) => request.path.startsWith("/teams"))).toEqual([]);
    expect(server.requests.filter((request) => (request.search ?? "").includes("teams="))).toEqual([]);

    setDeveloperMode(true);
    // 다시 켜지 않아도, 감시를 기다리지 않고 바로 팀을 다시 읽는다(가짜 서버는 바뀐 것이 없으면 감시를 오래 붙든다).
    await vi.waitFor(() => expect(vaults.getHost("team-c")).not.toBeNull());
    expect(teams.list().map((team) => team.id)).toEqual([TEAM_ID]);
    expect(vaults.getHost("team-a")).toMatchObject({ id: "team-a" });
  });
});
