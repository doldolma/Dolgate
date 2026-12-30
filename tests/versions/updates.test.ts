/** 옛 버전에서 새 버전으로 업데이트하고, 되돌렸다가 다시 올린다. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertSame, settle, view } from "./check.ts";
import { NEW_VERSION, NEXT_VERSION, RELEASES } from "./releases.ts";
import { app, World } from "./world.ts";

const ALL_KINDS = ["hosts", "groups", "snippets", "portForwards", "dnsOverrides", "knownHosts", "secrets", "awsProfiles", "tailnets", "workspaces"];

describe("updating", { concurrency: 3 }, () => {
  for (const { version } of RELEASES) {
    for (const kind of ["desktop", "phone"] as const) {
      it(`${kind} ${version} to the new and the next version, with changes that were not sent yet`, async () => {
        const world = await World.open();
        try {
          const account = await world.signUp();
          const watcher = await world.device("desktop", NEXT_VERSION, account, { name: "watcher" });
          for (const name of ALL_KINDS) {
            await watcher.create(name, `${name === "secrets" ? "secret:" : ""}old-${name}`);
          }
          await watcher.create("hosts", "removed");
          await watcher.create("hosts", "edited");
          await watcher.create("hosts", "untouched");
          await watcher.write("hosts", "untouched", { nextText: "새 칸" });
          await watcher.write("nextKind", "n1", { title: "새 종류" });
          const device = await world.device(kind, version, account);
          await settle(world.devices);
          await assertSame(world.devices);

          // 끊긴 채 고치고, 만들고, 지운 뒤 앱을 끈다.
          await device.setOnline(false);
          await device.edit("hosts", "edited", { label: "끊긴 채 고침", hostname: "edited.internal" });
          const made = await device.create("hosts", "made", { label: "끊긴 채 만듦" });
          await device.remove("hosts", "removed");
          const before = await view(device);

          // 업데이트한 앱은 연결 전에도 같은 것을 보인다.
          await device.restart({ app: await app(kind, NEW_VERSION), online: false });
          const after = await view(device);
          for (const name of Object.keys(before).filter((candidate) => after[candidate])) {
            assert.deepEqual(after[name], before[name], `${name} after the update`);
          }
          assert.ok((await device.status()).pending);

          await device.setOnline(true);
          await settle(world.devices);
          await assertSame(world.devices);
          const { hosts } = await view(watcher);
          assert.partialDeepStrictEqual(hosts, { edited: { label: "끊긴 채 고침", hostname: "edited.internal" }, [made]: { label: "끊긴 채 만듦" } });
          assert.equal(hosts.removed, undefined);
          assert.equal((await world.stored(account, "hosts")).find(({ id }) => id === "untouched")?.nextText, "새 칸");

          // 다음 버전으로 한 번 더. 이번에도 안 보낸 것이 있다.
          await device.setOnline(false);
          await device.edit("hosts", "edited", { label: "또 끊긴 채" });
          await device.restart({ app: await app(kind, NEXT_VERSION), online: false });
          assert.equal((await device.show("hosts", "edited"))?.label, "또 끊긴 채");
          assert.partialDeepStrictEqual(await device.call("raw", "personal", "nextKind"), [{ id: "n1", title: "새 종류" }]);
          await device.setOnline(true);
          await settle(world.devices);
          await assertSame(world.devices);
          assert.equal((await watcher.show("hosts", "edited"))?.label, "또 끊긴 채");
        } finally {
          await world.close();
        }
      });
    }
  }

  it("desktop back to 1.10.1 and up again loses nothing but the newer fields", async () => {
    const world = await World.open();
    try {
      const account = await world.signUp();
      const watcher = await world.device("desktop", NEW_VERSION, account, { name: "watcher" });
      const device = await world.device("desktop", "1.10.1", account);
      for (const name of ALL_KINDS) {
        await device.create(name, `${name === "secrets" ? "secret:" : ""}old-${name}`);
      }
      const ids = ["first", "second", "third"];
      for (const id of ids) await device.create("hosts", id);
      await settle(world.devices);

      await device.restart({ app: await app("desktop", NEW_VERSION) });
      await device.edit("hosts", "first", { label: "새 버전에서" });
      await device.write("hosts", "second", { nextText: "새 칸" });
      await settle(world.devices);

      // 되돌린다. 업데이트할 때의 볼트를 보이다가, 맞추면 그 뒤의 것도 보인다.
      await device.restart({ app: await app("desktop", "1.10.1"), online: false });
      assert.equal((await device.show("hosts", "first"))?.label, "first");
      await device.setOnline(true);
      await settle(world.devices);
      await assertSame(world.devices);
      assert.equal((await device.show("hosts", "first"))?.label, "새 버전에서");

      // 옛 버전에서 고친 것도, 끊긴 채 고친 것도 다시 올릴 때 따라온다.
      await device.edit("hosts", "second", { label: "옛 버전에서" });
      await settle(world.devices);
      await device.setOnline(false);
      await device.edit("hosts", "third", { label: "옛 버전에서 끊긴 채" });
      await device.restart({ app: await app("desktop", NEW_VERSION), online: false });
      const { hosts } = await view(device);
      assert.partialDeepStrictEqual(hosts, { first: { label: "새 버전에서" }, second: { label: "옛 버전에서" }, third: { label: "옛 버전에서 끊긴 채" } });
      await device.setOnline(true);
      await settle(world.devices);
      await assertSame(world.devices);
      assert.partialDeepStrictEqual((await view(watcher)).hosts, hosts);
    } finally {
      await world.close();
    }
  });
});
