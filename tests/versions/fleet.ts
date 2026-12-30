/** 모든 버전의 기기를 한 계정으로 켠다. */
import type { Device } from "./device.ts";
import { APP_VERSIONS, World, type Account } from "./world.ts";

export interface Fleet {
  world: World;
  account: Account;
}

export async function openFleet(server: string, versions: readonly string[] = APP_VERSIONS): Promise<Fleet> {
  const world = await World.open(server);
  try {
    const account = await world.signUp();
    await Promise.all(versions.flatMap((version) => [world.device("desktop", version, account), world.device("phone", version, account)]));
    return { world, account };
  } catch (error) {
    await world.close();
    throw error;
  }
}

/** 1.10.1 앞의 버전. 다른 기기와 칸을 견주어 합치지 않고 기록을 통째로 덮는다. */
export const overwrites = ({ version }: Device): boolean => version.startsWith("1.9.");
/** 이 버전이 모르는 칸을 고칠 때 빼는가 — 이미 나간 데스크톱이다. 폰은 옛 버전도 그대로 둔다. */
export const dropsUnknown = ({ kind, version }: Device): boolean => kind === "desktop" && (version.startsWith("1.9.") || version === "1.10.1");
