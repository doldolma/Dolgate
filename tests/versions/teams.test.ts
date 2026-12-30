/** 팀 볼트를 두 사람이 1.10.1 과 새 버전으로 섞어 쓴다. 1.9.x 는 팀을 모른다. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { assertSame, idOf, settle, view } from "./check.ts";
import type { Device } from "./device.ts";
import { dropsUnknown } from "./fleet.ts";
import { NEW_VERSION, NEXT_VERSION } from "./releases.ts";
import { World } from "./world.ts";

const EDITS: Record<string, (value: string) => object> = {
  hosts: (label) => ({ label }),
  groups: (name) => ({ name }),
  snippets: (command) => ({ command }),
  portForwards: (label) => ({ label }),
  dnsOverrides: (value) => ({ hostname: `${value}.internal` }),
  secrets: (password) => ({ password }),
  awsProfiles: (region) => ({ region }),
  tailnets: (label) => ({ label }),
  workspaces: (name) => ({ name }),
};
const NEXT = { nextText: "새 칸", nextObject: { on: true } };

describe("team vaults", { concurrency: true }, () => {
  // 팀을 누가 만들고 누가 들어가든 같아야 한다.
  for (const { server, owner, member } of [
    { server: "1.10.1", owner: "1.10.1", member: NEW_VERSION },
    { server: NEW_VERSION, owner: "1.10.1", member: NEW_VERSION },
    { server: NEW_VERSION, owner: NEW_VERSION, member: "1.10.1" },
  ]) {
    describe(`made by ${owner}, joined by ${member}, server ${server}`, { concurrency: false }, () => {
      let world: World;
      let teamId: string;
      let desktops: Device[];
      let phones: Device[];
      before(async () => {
        world = await World.open(server);
        const [first, second] = [await world.signUp(), await world.signUp()];
        const maker = await world.device("desktop", owner, first, { name: "first-maker" });
        const joiner = await world.device("desktop", member, second, { name: "second-joiner" });
        desktops = [maker, joiner, await world.device("desktop", NEW_VERSION, first, { name: "first-new" }), await world.device("desktop", NEXT_VERSION, second, { name: "second-next" })];
        phones = [await world.device("phone", NEW_VERSION, first, { name: "first-phone" }), await world.device("phone", "1.10.1", second, { name: "second-phone" })];
        teamId = await maker.call<string>("createTeam", "Acme");
        await joiner.call("joinTeam", await maker.call("inviteLink", teamId));
        await settle(world.devices);
      });
      after(() => world?.close());

      it("both members see what either made, changed and removed", async () => {
        const cases = Object.keys(EDITS).flatMap((kind) => desktops.flatMap((maker) => desktops.map((editor) => ({ kind, id: "", maker, editor, value: `${maker.name}-${editor.name}` }))));
        const everyone = (pick: (item: (typeof cases)[number]) => Device, act: (device: Device, item: (typeof cases)[number]) => Promise<unknown>) =>
          Promise.all(desktops.map(async (device) => {
            for (const item of cases.filter((candidate) => pick(candidate) === device)) await act(device, item);
          }));
        await everyone(({ maker }) => maker, async (device, item) => {
          item.id = await device.create(item.kind, `${item.kind === "secrets" ? "secret:" : ""}new-${item.kind}-${item.value}`, {}, teamId);
        });
        await settle(world.devices);
        await assertSame(world.devices, teamId);
        await everyone(({ editor }) => editor, (device, { kind, id, value }) => device.edit(kind, id, EDITS[kind](value), teamId));
        await settle(world.devices);
        await assertSame(world.devices, teamId);
        const records = await view(desktops[2], teamId);
        for (const { kind, id, value } of cases) assert.partialDeepStrictEqual(records[kind][id], EDITS[kind](value));
        await everyone(({ maker, editor }) => desktops[(desktops.indexOf(maker) + desktops.indexOf(editor) + 1) % desktops.length], (device, { kind, id }) => device.remove(kind, id, teamId));
        await settle(world.devices);
        await assertSame(world.devices, teamId);
        const left = await view(desktops[2], teamId);
        for (const kind of Object.keys(EDITS)) assert.deepEqual(left[kind], {}, `${kind} came back`);
        // 팀의 것이 개인 볼트에 섞이지 않는다.
        assert.deepEqual((await view(desktops[2])).hosts, {});
      });

      it("a favorite is mine alone, and the same on all my devices", async () => {
        const id = await desktops[0].create("hosts", "shared", {}, teamId);
        await settle(world.devices);
        await desktops[2].edit("hosts", id, { favorite: true }, teamId);
        await phones[1].edit("hosts", id, { favorite: true }, teamId);
        await settle(world.devices);
        await phones[1].edit("hosts", id, { favorite: false }, teamId);
        await settle(world.devices);
        for (const device of world.devices) {
          assert.equal((await device.show("hosts", id, teamId))?.favorite === true, device.name.startsWith("first"), device.label);
        }
      });

      it("keeps both edits made offline, and the fields only the next version knows", async () => {
        const pairs = desktops.flatMap((first, index) => desktops.slice(index + 1).map((second) => ({ first, second, id: "" })));
        const next = desktops[3];
        for (const [index, pair] of pairs.entries()) {
          pair.id = await next.create("hosts", `pair-${index}`, {}, teamId);
          await next.write("hosts", pair.id, NEXT, teamId);
        }
        await settle(world.devices);
        await Promise.all(world.devices.map((device) => device.setOnline(false)));
        for (const { first, second, id } of pairs) {
          await first.edit("hosts", id, { label: "첫째" }, teamId);
          await second.edit("hosts", id, { hostname: "second.example.com" }, teamId);
        }
        for (const device of world.devices) {
          await device.setOnline(true);
          await device.sync();
        }
        await settle(world.devices);
        await assertSame(world.devices, teamId);
        const stored = new Map((await next.call<Array<Record<string, any>>>("raw", teamId, "hosts")).map((record) => [idOf("hosts", record), record]));
        for (const { first, second, id } of pairs) {
          assert.partialDeepStrictEqual(stored.get(id), { label: "첫째", hostname: "second.example.com" }, `${first.label} and ${second.label}`);
          const kept = Object.entries(NEXT).every(([field, value]) => isDeepStrictEqual(stored.get(id)![field], value));
          assert.ok(kept || dropsUnknown(first) || dropsUnknown(second), `${first.label} and ${second.label} lost the newer fields`);
        }
      });

      it("the team log and recordings of either version are there once", async () => {
        const host = await desktops[0].create("hosts", "logged", {}, teamId);
        await settle(world.devices);
        const recordings = ["00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b"];
        for (const [index, device] of desktops.slice(0, 2).entries()) {
          await device.call("act", `deed-${index}`, host);
          await device.call("record", teamId, host, recordings[index], `${device.name} 이 친 것`);
        }
        await Promise.all(desktops.map((device) => device.call("syncLogs")));
        for (const device of desktops) {
          // 접속은 시작과 끝이 한 줄씩이다.
          const lines = [0, 1].flatMap((index) => [`deed-${index}`, `session:${recordings[index]}`, `session:${recordings[index]}`]);
          assert.deepEqual((await device.call<string[]>("vaultLog", teamId)).sort(), lines.sort(), device.label);
          // 녹화는 팀 관리자와 녹화한 사람만 본다. 첫째가 팀을 만들었다.
          for (const [index, recording] of recordings.entries()) {
            const played = device.call("play", teamId, recording);
            if (device.name.startsWith("first") || index === 1) assert.equal(await played, `${desktops[index].name} 이 친 것`);
            else await assert.rejects(played);
          }
        }
      });

      it("the team and its records leave with the member", async () => {
        const mine = await desktops[3].create("hosts", "personal-host");
        await desktops[1].call("leaveTeam", teamId);
        await settle(world.devices);
        for (const device of world.devices.filter(({ name }) => name.startsWith("second"))) {
          assert.deepEqual((await view(device, teamId)).hosts, {}, device.label);
          assert.ok(await device.show("hosts", mine), device.label);
        }
        assert.ok(Object.keys((await view(desktops[0], teamId)).hosts).length > 0);
      });
    });
  }
});
