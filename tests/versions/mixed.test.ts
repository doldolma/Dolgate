/** 여러 버전을 아무 순서로나 섞어 쓴다. SEEDS 로 몇 벌을 돌릴지, SEED 로 어디서 시작할지 정한다. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertSame, settle, shown, view, wait } from "./check.ts";
import type { Device } from "./device.ts";
import { NEW_VERSION, NEXT_VERSION, RELEASES } from "./releases.ts";
import { APP_VERSIONS, SERVER_VERSIONS, World, type Account } from "./world.ts";

const SEEDS = Number(process.env.SEEDS ?? 2);
const FIRST_SEED = Number(process.env.SEED ?? 1);
const seeds = Array.from({ length: SEEDS }, (_, index) => FIRST_SEED + index);

/** 같은 seed 면 같은 순서로 고른다. */
function chooser(seed: number) {
  let state = seed * 2654435761;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  return { chance: (part: number) => next() < part, one: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] };
}

type Choose = ReturnType<typeof chooser>;

/** 켜고 끄고, 끊고 잇고, 죽인다. 했으면 true. */
async function disturb(device: Device, online: Map<Device, boolean>, choose: Choose, log: string[]): Promise<boolean> {
  if (!choose.chance(0.35)) return false;
  const act = choose.one(["offline", "online", "online", "restart", "kill", "sync"]);
  log.push(`${device.name}: ${act}`);
  if (act === "sync") await device.sync();
  else if (act === "offline" || act === "online") {
    online.set(device, act === "online");
    await device.setOnline(act === "online");
  } else {
    // 폰은 저장을 0.1초쯤 모아서 한다. 그 안에 죽으면 그 고침은 잃는다 — 그것은 여기서 보는 것이 아니다.
    if (device.kind === "phone") await wait(450);
    await (act === "kill" ? device.kill() : device.quit());
    await device.start({ online: online.get(device) });
  }
  return true;
}

/** 고르는 사이 다른 기기가 지웠으면 하지 못한다. */
async function ifStillThere(device: Device, kind: string, id: string | undefined, act: () => Promise<unknown>): Promise<void> {
  try {
    if (id) await act();
  } catch (error) {
    if (await device.show(kind, id!)) throw error;
  }
}

/** 모두 이어 맞춘 뒤, 가만히 두면 아무 요청도 하지 않는다. */
async function finish(world: World, account: Account): Promise<void> {
  for (const device of world.devices) {
    await device.setOnline(true);
    await device.sync();
  }
  await settle(world.devices);
  await assertSame(world.devices);
  const before = await world.revision(account);
  await wait(1_200);
  await Promise.all(world.devices.map((device) => device.takeRequests()));
  await wait(1_500);
  const asked = await Promise.all(world.devices.map(async (device) => ({ device: device.label, requests: await device.takeRequests() })));
  assert.deepEqual(asked.filter(({ requests }) => requests.length > 0), []);
  assert.equal(await world.revision(account), before);
}

/** 실패하면 무엇을 한 끝인지 보인다. */
async function logged(log: string[], run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    console.error(log.join("\n"));
    throw error;
  }
}

describe("mixing versions", { concurrency: 3 }, () => {
  for (const server of SERVER_VERSIONS) {
    for (const seed of seeds) {
      it(`eight devices of any version end up the same and go quiet, on server ${server} (seed ${seed})`, async () => {
        const world = await World.open(server);
        const choose = chooser(seed);
        const log: string[] = [];
        try {
          const account = await world.signUp();
          const all = APP_VERSIONS.flatMap((version) => [["desktop", version] as const, ["phone", version] as const]);
          const picks = [["desktop", NEW_VERSION] as const, ["phone", NEW_VERSION] as const, ...Array.from({ length: 6 }, () => choose.one(all))];
          for (const [index, [kind, version]] of picks.entries()) {
            await world.device(kind, version, account, { name: `${index}-${kind}-${version}` });
          }
          const online = new Map(world.devices.map((device) => [device, true]));
          for (let index = 0; index < 6; index += 1) await world.devices[0].create("hosts", `host-${index}`, { groupName: index % 2 ? "work" : null });
          await settle(world.devices);
          await logged(log, async () => {
            for (let step = 0; step < 60; step += 1) {
              const device = choose.one(world.devices);
              if (await disturb(device, online, choose, log)) continue;
              const { hosts, groups } = await view(device);
              const act = choose.one(["edit", "edit", "edit", "edit", "favorite", "create", "remove", "group"]);
              const id = choose.one(Object.keys(hosts));
              log.push(`${device.name}: ${act} ${id} ${step}`);
              const group = choose.one(Object.keys(groups));
              const fields = choose.one([{ label: `label ${step}` }, { hostname: `${step}.example.com` }, { port: 1_000 + step }, { username: `user${step}` }]);
              if (act === "create") await device.create("hosts", `made-${step}`, { label: `made ${step}` });
              else if (act === "group") await ifStillThere(device, "groups", group, () => device.edit("groups", group, { name: `group ${step}` }));
              else if (act === "remove") await ifStillThere(device, "hosts", id, () => device.remove("hosts", id));
              else if (act === "favorite") await ifStillThere(device, "hosts", id, () => device.edit("hosts", id, { favorite: !hosts[id].favorite }));
              else await ifStillThere(device, "hosts", id, () => device.edit("hosts", id, fields));
            }
            await finish(world, account);
          });
        } finally {
          await world.close();
        }
      });
    }

    for (const seed of seeds) {
      it(`apps that merge keep every field somebody changed, on server ${server} (seed ${seed})`, async () => {
        const world = await World.open(server);
        const choose = chooser(seed + 1_000);
        const log: string[] = [];
        try {
          const account = await world.signUp();
          // 기기마다 맡은 칸이 있다. 무슨 순서로 하든 그 칸은 그 기기가 마지막에 적은 값이어야 한다.
          const owners = [
            { kind: "desktop", version: NEW_VERSION, field: "label" },
            { kind: "phone", version: NEW_VERSION, field: "hostname" },
            { kind: "desktop", version: NEXT_VERSION, field: "nextText" },
            ...(server === NEW_VERSION ? [{ kind: "phone", version: NEXT_VERSION, field: "username" }] : []),
          ] as Array<{ kind: "desktop" | "phone"; version: string; field: string }>;
          for (const { kind, version, field } of owners) await world.device(kind, version, account, { name: field });
          const online = new Map(world.devices.map((device) => [device, true]));
          const hosts = await Promise.all([0, 1, 2].map((index) => world.devices[0].create("hosts", `host-${index}`)));
          await settle(world.devices);
          const expected: Record<string, Record<string, string>> = Object.fromEntries(hosts.map((id) => [id, {}]));
          await logged(log, async () => {
            for (let step = 0; step < 60; step += 1) {
              const device = choose.one(world.devices);
              if (await disturb(device, online, choose, log)) {
                if (server !== NEW_VERSION && online.get(device)) await settle(world.devices.filter((other) => online.get(other)));
                continue;
              }
              const id = choose.one(hosts);
              const value = device.name === "username" ? `user${step}` : `${device.name}-${step}`;
              log.push(`${device.name}: ${id} ${value}`);
              if (device.name === "nextText") await device.write("hosts", id, { nextText: value });
              else await device.edit("hosts", id, { [device.name]: value });
              expected[id][device.name] = value;
              // 옛 서버는 두 기기가 같은 때에 올린 것을 가리지 못한다. 하나가 다 올린 뒤에 다음 것이 고친다.
              if (server !== NEW_VERSION && online.get(device)) await settle(world.devices.filter((other) => online.get(other)));
            }
            await finish(world, account);
            const stored = await world.stored(account, "hosts");
            for (const id of hosts) assert.partialDeepStrictEqual(stored.find((host) => host.id === id), expected[id]);
          });
        } finally {
          await world.close();
        }
      });
    }
  }

  for (const seed of seeds) {
    it(`released apps behave on the new server as on their own (seed ${seed})`, async () => {
      const results = await Promise.all(["1.10.1", NEW_VERSION].map(async (server) => {
        const world = await World.open(server);
        const choose = chooser(seed + 2_000);
        try {
          const account = await world.signUp();
          for (const { version } of RELEASES) await world.device("desktop", version, account);
          await world.device("phone", "1.10.1", account);
          for (let index = 0; index < 4; index += 1) await world.devices[0].create("hosts", `host-${index}`);
          await settle(world.devices);
          const offline = new Set<Device>();
          for (let step = 0; step < 40; step += 1) {
            const device = choose.one(world.devices);
            if (choose.chance(0.2)) {
              const isOffline = offline.delete(device);
              if (!isOffline) offline.add(device);
              await device.setOnline(isOffline);
            } else {
              const id = choose.one([0, 1, 2, 3].map((index) => `host-${index}`));
              const edit = choose.one([{ label: `label ${step}` }, { hostname: `${step}.example.com` }, { port: 1_000 + step }]);
              if (await device.show("hosts", id)) {
                if (step % 13 === 0) await device.remove("hosts", id);
                else await device.edit("hosts", id, edit);
              }
            }
            await settle(world.devices.filter((other) => !offline.has(other)));
          }
          await Promise.all([...offline].map((device) => device.setOnline(true)));
          await settle(world.devices);
          await assertSame(world.devices);
          return Object.fromEntries((await world.stored(account, "hosts")).map((host) => [host.id, shown("hosts", host)] as const).sort());
        } finally {
          await world.close();
        }
      }));
      assert.deepEqual(results[1], results[0]);
    });
  }
});
