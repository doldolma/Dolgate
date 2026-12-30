/** 기록이 아주 많거나 아주 커도 끝까지 맞춘다. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertSame, settle, wait } from "./check.ts";
import { NEW_VERSION } from "./releases.ts";
import { SERVER_VERSIONS, World } from "./world.ts";

const MANY = 2_000;

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; !(await check()); tries += 1) {
    if (tries > 200) throw new Error("waited too long");
    await wait(50);
  }
}

describe("large vaults", { concurrency: true }, () => {
  for (const server of SERVER_VERSIONS) {
    it(`${MANY} hosts and very large records, on server ${server}`, async () => {
      const world = await World.open(server);
      try {
        const account = await world.signUp();
        const maker = await world.device("desktop", NEW_VERSION, account);
        // 가져오기처럼 한 번에 만든다.
        await maker.call("createMany", "personal", "hosts", Array.from({ length: MANY }, (_, index) => [`host-${index}`, { label: `host ${index}`, groupName: `group ${index % 20}` }]));
        await settle(world.devices);
        assert.equal((await world.stored(account, "hosts")).length, MANY);
        await Promise.all([
          world.device("phone", NEW_VERSION, account),
          world.device("desktop", "1.9.15", account),
          world.device("desktop", "1.10.1", account),
          world.device("phone", "1.10.1", account),
        ]);
        await settle(world.devices);
        await assertSame(world.devices);

        // 하나만 고치면 그 기록과 이력만 오간다.
        await maker.takePushed();
        await maker.edit("hosts", "host-7", { label: "하나만" });
        await settle(world.devices);
        assert.deepEqual((await maker.takePushed()).map((pushed) => pushed.split(" ")[0]).sort(), ["changes", "hosts"]);
        await assertSame(world.devices);

        // 서버 앞단(nginx 등)이 큰 요청을 받지 않으면 나눠 올린다. 하나로도 큰 것은 이름을 대어 알리고, 줄이면 올라간다.
        const phone = world.named(`phone-${NEW_VERSION}`);
        await maker.call("limitBodies", 1024 * 1024);
        await maker.setOnline(false);
        await maker.call("createMany", "personal", "snippets", Array.from({ length: 40 }, (_, index) => [`snippet-${index}`, { label: `큰 스니펫 ${index}`, command: "가".repeat(30_000) }]));
        const huge = await maker.create("snippets", "huge", { label: "아주 큰 것", command: "가".repeat(400_000) });
        await maker.edit("hosts", "host-8", { label: "큰 것과 함께" });
        await maker.setOnline(true);
        await until(async () => (await maker.status()).error?.includes("아주 큰 것") === true);
        await phone.sync();
        assert.equal((await phone.show("hosts", "host-8"))?.label, "큰 것과 함께");
        assert.equal((await phone.records()).snippets.length, 40);
        await maker.edit("snippets", huge, { command: "다시 작게" });
        await settle(world.devices);
        await assertSame(world.devices);
        assert.equal((await maker.status()).error, null);
        assert.equal((await phone.show("snippets", huge))?.command, "다시 작게");
      } finally {
        await world.close();
      }
    });
  }
});
