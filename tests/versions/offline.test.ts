/** 두 기기가 끊긴 채 같은 것을 고친 뒤 이어진다. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { assertSame, settle, view, wait } from "./check.ts";
import type { Device } from "./device.ts";
import { openFleet, overwrites, type Fleet } from "./fleet.ts";
import { NEW_VERSION } from "./releases.ts";
import { SERVER_VERSIONS } from "./world.ts";

describe("editing while offline", { concurrency: true }, () => {
  for (const server of SERVER_VERSIONS) {
    describe(`server ${server}`, { concurrency: false }, () => {
      let fleet: Fleet;
      before(async () => {
        fleet = await openFleet(server);
      });
      after(() => fleet.world.close());

      const watcher = () => fleet.world.named(`desktop-${NEW_VERSION}`);
      const everyoneOffline = () => Promise.all(fleet.world.devices.map((device) => device.setOnline(false)));
      /** 하나씩 이어진다. 뒤에 있는 기기부터면 reverse. */
      const reconnect = async (reverse = false) => {
        const { world } = fleet;
        const order = reverse ? [...world.devices].reverse() : world.devices;
        for (const device of order) {
          await device.setOnline(true);
          await device.sync();
        }
        await settle(world.devices);
        await assertSame(world.devices);
      };
      const pairs = () => fleet.world.devices.flatMap((first, index) => fleet.world.devices.slice(index + 1).map((second) => ({ first, second, id: "" })));
      const makeHosts = async <Case extends { id: string }>(cases: Case[], prefix: string): Promise<Case[]> => {
        for (const [index, item] of cases.entries()) {
          item.id = await watcher().create("hosts", `${prefix}-${index}`);
        }
        await settle(fleet.world.devices);
        return cases;
      };

      it("keeps what was made, changed and removed, and nothing removed comes back", async () => {
        const { world } = fleet;
        const cases = await makeHosts(world.devices.flatMap((device) => [{ device, act: "edit", id: "" }, { device, act: "remove", id: "" }]), "alone");
        await everyoneOffline();
        const made: string[] = [];
        for (const { device, act, id } of cases) {
          if (act === "edit") {
            await device.edit("hosts", id, { label: `${device.name} 이 고침` });
            made.push(await device.create("hosts", `made-${device.name.replaceAll(".", "-")}`));
          } else {
            await device.remove("hosts", id);
          }
        }
        await reconnect();
        const { hosts } = await view(watcher());
        for (const { device, act, id } of cases) {
          assert.equal(hosts[id]?.label, act === "edit" ? `${device.name} 이 고침` : undefined, `${act} by ${device.label}`);
        }
        made.forEach((id) => assert.ok(hosts[id], `${id} was made offline`));
      });

      it("keeps both when two apps change different fields", async () => {
        const cases = await makeHosts(pairs(), "fields");
        await everyoneOffline();
        const edit = (who: "first" | "second", fields: object) =>
          Promise.all(
            fleet.world.devices.map(async (device) => {
              for (const { id } of cases.filter((item) => item[who] === device)) await device.edit("hosts", id, fields);
            }),
          );
        await edit("first", { label: "첫째가 고침" });
        // 같은 밀리초에 고치면 이미 나간 두 버전은 어긋난 채 남는다 — 서버는 나중에 온 것을 받고, 1.10.1 은 제 것을 둔다.
        await wait(5);
        await edit("second", { hostname: "second.example.com" });
        await reconnect();
        const { hosts } = await view(watcher());
        for (const { first, second, id } of cases) {
          const both = hosts[id].label === "첫째가 고침" && hosts[id].hostname === "second.example.com";
          assert.ok(both || overwrites(first) || overwrites(second), `${first.label} and ${second.label}: ${JSON.stringify(hosts[id])}`);
        }
      });

      for (const reverse of [false, true]) {
        it(`the later one wins for the same field and against a removal${reverse ? ", connecting in the other order" : ""}`, async () => {
          type Act = (device: Device, id: string) => Promise<unknown>;
          const label = (value: string): Act => (device, id) => device.edit("hosts", id, { label: value });
          const remove: Act = (device, id) => device.remove("hosts", id);
          const kinds: Array<{ earlier: Act; later: Act; left: string | undefined }> = [
            { earlier: label("먼저"), later: label("나중"), left: "나중" },
            { earlier: remove, later: label("나중"), left: "나중" },
            { earlier: label("먼저"), later: remove, left: undefined },
          ];
          const cases = await makeHosts(kinds.flatMap((kind) => pairs().map((pair) => ({ ...pair, ...kind }))), `same-${reverse}`);
          await everyoneOffline();
          const act = (pick: (item: (typeof cases)[number]) => [Device, Act]) =>
            Promise.all(
              fleet.world.devices.map(async (device) => {
                for (const item of cases) {
                  const [who, what] = pick(item);
                  if (who === device) await what(device, item.id);
                }
              }),
            );
          await act(({ first, earlier }) => [first, earlier]);
          await wait(5);
          await act(({ second, later }) => [second, later]);
          await reconnect(reverse);
          const { hosts } = await view(watcher());
          const wrong = cases.filter(({ id, left }) => hosts[id]?.label !== left);
          assert.deepEqual(wrong.map(({ first, second, left, id }) => `${first.name} then ${second.name}: ${hosts[id]?.label} instead of ${left}`), []);
        });
      }
    });
  }
});
