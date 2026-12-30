/** 1.10.1 과 새 버전이 로그와 리플레이를 함께 쓴다. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { settle } from "./check.ts";
import type { Device } from "./device.ts";
import { NEW_VERSION } from "./releases.ts";
import { app, World } from "./world.ts";

const SETTINGS = "personal-history";
// 서버는 녹화의 id 로 UUID 만 받는다.
const FROM_FORMER = "00000000-0000-4000-8000-000000000001";
const FROM_CURRENT = "00000000-0000-4000-8000-000000000002";

describe("logs and replays", { concurrency: true }, () => {
  for (const server of ["1.10.1", NEW_VERSION]) {
    it(`every line and recording is there once, on server ${server}`, async () => {
      const world = await World.open(server);
      try {
        const account = await world.signUp();
        const former = await world.device("desktop", "1.10.1", account, { name: "former" });
        const current = await world.device("desktop", NEW_VERSION, account, { name: "current" });
        const host = await current.create("hosts", "host");
        /** 볼트를 맞추고 로그를 서로 보내고 받는다. */
        const exchange = async () => {
          await settle(world.devices);
          for (let round = 0; round < 2; round += 1) await Promise.all(world.devices.map((device) => device.call("syncLogs")));
          await settle(world.devices);
        };
        const expectLogs = async (device: Device, ids: readonly string[]) => assert.deepEqual((await device.call<string[]>("logs")).sort(), [...ids].sort(), device.label);

        // 켜기 전에는 저마다 제 것만 본다. 켜면 그 전의 것도 오간다.
        await former.call("act", "former-0", host);
        await current.call("act", "current-0", host);
        await exchange();
        await expectLogs(former, ["former-0"]);
        await expectLogs(current, ["current-0"]);
        await current.edit("historySettings", SETTINGS, { enabled: true });
        await exchange();
        const all = ["former-0", "current-0"];
        await expectLogs(former, all);
        await expectLogs(current, all);

        // 접속과 녹화. 서로의 것을 본다.
        await former.call("record", "personal", host, FROM_FORMER, "1.10.1 에서 친 것");
        await current.call("record", "personal", host, FROM_CURRENT, "새 버전에서 친 것");
        await former.call("act", "former-1", host);
        await current.call("act", "current-1", host);
        await exchange();
        all.push(`session:${FROM_FORMER}`, `session:${FROM_CURRENT}`, "former-1", "current-1");
        await expectLogs(former, all);
        await expectLogs(current, all);
        assert.equal(await current.call("play", "personal", FROM_FORMER), "1.10.1 에서 친 것");
        assert.equal(await former.call("play", "personal", FROM_CURRENT), "새 버전에서 친 것");

        // 새 기기는 있던 것을 모두 본다.
        const late = await world.device("desktop", NEW_VERSION, account, { name: "late" });
        await exchange();
        await expectLogs(late, all);
        assert.equal(await late.call("play", "personal", FROM_FORMER), "1.10.1 에서 친 것");

        // 끊긴 채 남긴 줄이 있는 1.10.1 을 새 버전으로 업데이트한다. 그 줄도 한 번만 올라간다.
        await former.setOnline(false);
        await former.call("act", "former-offline", host);
        await former.restart({ app: await app("desktop", NEW_VERSION) });
        await exchange();
        all.push("former-offline");
        for (const device of world.devices) await expectLogs(device, all);

        // 끄면 다른 기기의 것이 사라지고, 다시 켜면 돌아온다. 그 사이의 것도 온다.
        await former.edit("historySettings", SETTINGS, { enabled: false });
        await exchange();
        await expectLogs(late, []);
        await current.call("act", "current-while-off", host);
        await late.edit("historySettings", SETTINGS, { enabled: true });
        await exchange();
        all.push("current-while-off");
        for (const device of world.devices) await expectLogs(device, all);
      } finally {
        await world.close();
      }
    });
  }
});
