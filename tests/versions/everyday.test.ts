/** 어느 버전에서 만들고 고치고 지워도 모두 같은 것을 본다. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { assertSame, settle, view } from "./check.ts";
import type { Device } from "./device.ts";
import { NEW_VERSION } from "./releases.ts";
import { APP_VERSIONS, SERVER_VERSIONS, World, type Account } from "./world.ts";

/** 종류마다 고치는 칸 하나. 값은 시험이 정한다. */
const EDITS: Record<string, (value: string) => object> = {
  hosts: (label) => ({ label }),
  groups: (name) => ({ name }),
  snippets: (command) => ({ command }),
  portForwards: (label) => ({ label }),
  dnsOverrides: (value) => ({ hostname: `${value}.internal` }),
  knownHosts: (value) => ({ fingerprintSha256: `SHA256:${value}`, publicKeyBase64: `AAAA${value}` }),
  workspaces: (name) => ({ name }),
  secrets: (password) => ({ password }),
  awsProfiles: (secretAccessKey) => ({ secretAccessKey }),
  tailnets: (label) => ({ label }),
  mcpHostRules: () => ({ access: "ask" }),
};
const FIRST_FIELDS: Record<string, object> = { mcpHostRules: { access: "blocked" } };
const ID_PREFIX: Record<string, string> = { secrets: "secret:", mcpHostRules: "host:" };

/** 이 버전이 이 종류를 만들고 고칠 수 있는가. 폰은 호스트와 그룹만 만든다. */
function canEdit({ kind: app, version }: Device, kind: string): boolean {
  if (app === "phone") return kind === "hosts" || kind === "groups";
  if (kind === "workspaces") return version !== "1.9.6";
  if (kind === "mcpHostRules") return !version.startsWith("1.9.");
  return true;
}

for (const server of SERVER_VERSIONS) {
  describe(`server ${server}`, () => {
    let world: World;
    let account: Account;

    before(async () => {
      world = await World.open(server);
      account = await world.signUp();
      await Promise.all(APP_VERSIONS.flatMap((version) => [world.device("desktop", version, account), world.device("phone", version, account)]));
    });
    after(() => world.close());

    it("every version sees what any other version made, changed and removed", async () => {
      // 만드는 기기와 고치는 기기의 모든 짝.
      const cases = Object.keys(EDITS).flatMap((kind) => {
        const able = world.devices.filter((device) => canEdit(device, kind));
        return able.flatMap((maker) => able.map((editor) => ({ kind, id: "", maker, editor, value: `${maker.name} ${editor.name}`.replaceAll(/[ .]/g, "-") })));
      });
      type Case = (typeof cases)[number];
      const everyone = (pick: (item: Case) => Device, act: (device: Device, item: Case) => Promise<unknown>) =>
        Promise.all(
          world.devices.map(async (device) => {
            for (const item of cases.filter((candidate) => pick(candidate) === device)) {
              await act(device, item);
            }
          }),
        );

      await everyone(({ maker }) => maker, async (device, item) => {
        item.id = await device.create(item.kind, `${ID_PREFIX[item.kind] ?? ""}new-${item.value}`, FIRST_FIELDS[item.kind]);
      });
      await settle(world.devices);
      await assertSame(world.devices);

      await everyone(({ editor }) => editor, (device, { kind, id, value }) => device.edit(kind, id, EDITS[kind](value)));
      await settle(world.devices);
      await assertSame(world.devices);
      const records = await view(world.named(`desktop-${NEW_VERSION}`));
      for (const { kind, id, value } of cases) {
        assert.partialDeepStrictEqual(records[kind][id], EDITS[kind](value), `${kind} edited by ${value}`);
      }

      // 이번에는 다른 기기가 지운다.
      const removers = new Map(
        cases.map((item, index) => {
          const able = world.devices.filter((device) => canEdit(device, item.kind));
          return [item, able[index % able.length]];
        }),
      );
      await everyone((item) => removers.get(item)!, (device, { kind, id }) => device.remove(kind, id));
      await settle(world.devices);
      await assertSame(world.devices);
      const left = await view(world.named(`desktop-${NEW_VERSION}`));
      for (const kind of Object.keys(EDITS)) {
        assert.deepEqual(left[kind], {}, `${kind} came back`);
      }
    });
  });
}
