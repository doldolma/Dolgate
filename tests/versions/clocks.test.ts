/** 시계가 앞서거나 늦는 기기에서 고친 것도 나중에 고친 것이면 이긴다. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertSame, settle } from "./check.ts";
import { NEW_VERSION, NEXT_VERSION } from "./releases.ts";
import { World, SERVER_VERSIONS } from "./world.ts";

const HOUR = 60 * 60 * 1000;

describe("clocks that are off", { concurrency: true }, () => {
  for (const server of SERVER_VERSIONS) {
    it(`the last edit wins whatever the clocks say, on server ${server}`, async () => {
      const world = await World.open(server);
      try {
        const account = await world.signUp();
        // 1.9.x 는 제 시계로만 적어, 늦은 기기의 것이 밀린다. 그 버전에 늘 있던 일이라 여기에 넣지 않는다.
        const clocks = [
          ["desktop", NEW_VERSION, 24],
          ["phone", NEW_VERSION, -24],
          ["desktop", "1.10.1", 2],
          ["phone", "1.10.1", -3],
          ["desktop", NEXT_VERSION, 0],
        ] as const;
        for (const [kind, version, hours] of clocks) {
          await world.device(kind, version, account, { clockOffsetMs: hours * HOUR });
        }
        const { devices } = world;
        await devices[0].create("hosts", "shared");
        await devices[1].sync();
        await settle(world.devices);
        for (let turn = 0; turn < devices.length * 2; turn += 1) {
          const device = devices[turn % devices.length];
          const label = `${turn} 번째, ${device.name}`;
          await device.edit("hosts", "shared", { label });
          await settle(world.devices);
          await assertSame(devices);
          assert.equal((await devices[0].show("hosts", "shared"))?.label, label);
        }

        // 지우는 것도 같다. 앞선 기기가 만든 것을 늦은 기기가 지운다.
        const made = await devices[0].create("hosts", "from-tomorrow");
        await settle(world.devices);
        await devices[1].remove("hosts", made);
        await settle(world.devices);
        await assertSame(devices);
        assert.equal(await devices[0].show("hosts", made), undefined);
      } finally {
        await world.close();
      }
    });
  }
});
