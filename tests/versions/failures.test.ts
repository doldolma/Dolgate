/** 올리다가 끊기고, 답을 못 받고, 두 번 가고, 앱이 죽어도 한 번만 반영된다. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Fault } from "./apps/serve.ts";
import { assertSame, settle, wait } from "./check.ts";
import { NEW_VERSION } from "./releases.ts";
import { SERVER_VERSIONS, World } from "./world.ts";

describe("failing pushes", { concurrency: true }, () => {
  for (const server of SERVER_VERSIONS) {
    for (const kind of ["desktop", "phone"] as const) {
      it(`${kind}: every change is applied exactly once, on server ${server}`, async () => {
        const world = await World.open(server);
        try {
          const account = await world.signUp();
          const device = await world.device(kind, NEW_VERSION, account);
          const watcher = await world.device("desktop", NEW_VERSION, account, { name: "watcher" });
          const host = await device.create("hosts", "host", { label: "처음" });
          await settle(world.devices);
          const faults: Fault[][] = [["unsent"], ["unanswered"], ["twice"], ["unsent", "unanswered", "twice"], ["unanswered", "unanswered"]];
          for (const [turn, given] of faults.entries()) {
            await device.failNextPushes(...given);
            await device.edit("hosts", host, { label: `${turn}` });
            // 그 사이 다른 기기는 다른 칸을 고친다. 옛 서버는 두 기기가 같은 때에 올린 것을 가리지 못하고 나중 것만 남기므로 차례로 한다.
            if (server !== NEW_VERSION) await settle(world.devices);
            await watcher.edit("hosts", host, { hostname: `${turn}.example.com` });
            await settle(world.devices);
            await assertSame(world.devices);
            assert.partialDeepStrictEqual(await watcher.show("hosts", host), { label: `${turn}`, hostname: `${turn}.example.com` });
          }
          // 고칠 때마다 이력이 한 줄이다. 기기마다 제 이력을 따로 두고, 새것이 앞에 있다.
          const lines = (await world.stored(account, "changes")).filter(({ recordId }) => recordId === host).flatMap(({ changes }) => changes);
          const turns = faults.map((_fault, turn) => `${turn}`).reverse();
          assert.deepEqual(lines.flatMap(({ fields }) => (fields?.label ? [fields.label[1]] : [])), turns);
          assert.deepEqual(lines.flatMap(({ fields }) => (fields?.hostname ? [fields.hostname[1]] : [])), turns.map((turn) => `${turn}.example.com`));

          // 고치자마자 앱이 죽는다. 다시 켜면 올라간다. 폰은 저장을 0.1초쯤 모아서 한다.
          await device.setOnline(false);
          await device.edit("hosts", host, { label: "죽기 직전" });
          const made = await device.create("hosts", "made", { label: "죽기 직전에 만듦" });
          await wait(kind === "phone" ? 500 : 0);
          await device.kill();
          await device.start();
          await settle(world.devices);
          await assertSame(world.devices);
          assert.equal((await watcher.show("hosts", host))?.label, "죽기 직전");
          assert.equal((await watcher.show("hosts", made))?.label, "죽기 직전에 만듦");
          assert.equal((await world.stored(account, "hosts")).length, 2);
        } finally {
          await world.close();
        }
      });
    }
  }
});
