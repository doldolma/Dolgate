import { randomUUID } from "node:crypto";
import { VaultSet } from "@shared";
import { isDeveloperModeOn } from "./developer-mode";
import { adoptFormerVaults, type FormerState } from "./former-vaults";
import { getDesktopStateStorage } from "./state-storage";
import { VaultFiles } from "./vault-files";
import { currentSave, setVaultsSaved } from "./vault-history";

/** 이 볼트들이 누구의 것인가. 계정 없이 쓰는 중이면 null. */
function vaultOwner(): string | null {
  const { userId, serverUrl } = getDesktopStateStorage().getSyncDataOwner();
  return userId ? `${userId}@${serverUrl}` : null;
}

/**
 * 이 앱의 볼트 묶음. 비어 있는 채로 만들고, open 을 부르면 저장해 둔 것을 담는다 — 잠긴 것을 푸는 OS 보안 저장소는 앱이 준비된 뒤에야
 * 쓸 수 있다.
 */
export function createDesktopVaults(): { vaults: VaultSet; open(): Promise<void> } {
  const storage = getDesktopStateStorage();
  const files = new VaultFiles(storage.vaultDirectoryPath(), vaultOwner);
  const vaults = new VaultSet({
    store: files,
    deviceId: () => storage.getOrCreateClientInstallationId(randomUUID),
    currentSave,
    teamsEnabled: isDeveloperModeOn,
  });
  setVaultsSaved(() => files.saved());
  const open = async () => {
    vaults.load(await files.load());
    const former = storage.readFormerVaults() as FormerState | null;
    if (former) {
      await adoptFormerVaults(vaults, former);
      // 옮긴 것이 파일에 적힌 뒤에 옮겼다고 적는다. 먼저 적으면 그 사이 꺼졌을 때 볼트를 잃는다.
      await files.saved();
      storage.noteVaultsMoved();
    }
  };
  return { vaults, open };
}
