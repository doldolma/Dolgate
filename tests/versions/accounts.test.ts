/** 로그아웃·재로그인, 다른 계정, 새 기기, 볼트 초기화. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertSame, settle, view } from "./check.ts";
import { openFleet } from "./fleet.ts";
import { NEW_VERSION } from "./releases.ts";
import { SERVER_VERSIONS } from "./world.ts";

describe("accounts", { concurrency: 3 }, () => {
  for (const server of SERVER_VERSIONS) {
    it(`logging out, another account, a new device and a new vault key, on server ${server}`, async () => {
      const { world, account } = await openFleet(server);
      try {
        const { devices } = world;
        for (const [index, device] of devices.entries()) {
          await device.create("hosts", `made-${index}`);
        }
        await settle(world.devices);
        await assertSame(devices);
        const everything = await view(world.named(`desktop-${NEW_VERSION}`));

        // 로그아웃하면 비고, 다른 계정으로 들어가면 그 계정의 것만 보이고, 돌아오면 모두 돌아온다.
        const other = await world.signUp();
        await Promise.all(
          devices.map(async (device) => {
            await device.call("logout");
            assert.deepEqual((await view(device)).hosts, {}, `${device.label} still shows hosts after logging out`);
            await device.quit();
            await device.start({ account: await world.login(other) });
          }),
        );
        const theirs = await devices[0].create("hosts", "of-another-account");
        await settle(world.devices);
        await assertSame(devices);
        assert.deepEqual(Object.keys((await view(devices[0])).hosts), [theirs]);
        await Promise.all(
          devices.map(async (device) => {
            await device.call("logout");
            await device.quit();
            await device.start({ account: await world.login(account) });
          }),
        );
        await settle(world.devices);
        await assertSame(devices);
        assert.deepEqual((await view(world.named(`desktop-${NEW_VERSION}`))).hosts, everything.hosts);

        // 새 기기.
        const fresh = await world.device("phone", NEW_VERSION, account, { name: "fresh" });
        await fresh.sync();
        await assertSame(devices);

        // 볼트를 초기화한다 — 서버의 것은 비고, 새 암호로 연 기기들이 제 것을 다시 올린다.
        await world.setVaultKey(account);
        assert.deepEqual(await world.stored(account, "hosts"), []);
        for (const device of devices) {
          await device.restart({ account: await world.login(account) });
        }
        await settle(world.devices);
        await assertSame(devices);
        assert.deepEqual((await view(fresh)).hosts, everything.hosts);
      } finally {
        await world.close();
      }
    });
  }
});
