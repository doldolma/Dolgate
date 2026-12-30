/** 다음 버전이 더한 칸·선택지·종류를 옛 버전과 섞어 써도 잃지 않는다. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { assertSame, idOf, settle } from "./check.ts";
import type { Device } from "./device.ts";
import { dropsUnknown, openFleet, type Fleet } from "./fleet.ts";
import { NEW_VERSION, NEXT_VERSION } from "./releases.ts";
import { APP_VERSIONS, SERVER_VERSIONS } from "./world.ts";

/** 다음 버전이 어느 기록에나 넣는 칸. */
const NEXT = { nextText: "새 칸", nextObject: { on: true, deep: { list: [1, 2] } }, nextList: [{ id: "a", value: 1 }] };
/** 종류마다 옛 버전이 고치는 칸. 폰은 호스트와 그룹만 고친다. */
const EDITS: Record<string, object> = {
  hosts: { label: "고침" },
  groups: { name: "고침" },
  snippets: { command: "고침" },
  portForwards: { label: "고침" },
  dnsOverrides: { address: "10.9.9.9" },
  knownHosts: { publicKeyBase64: "AAAA9", fingerprintSha256: "SHA256:nine" },
  secrets: { password: "고침" },
  awsProfiles: { secretAccessKey: "고침" },
  tailnets: { label: "고침" },
  workspaces: { name: "고침" },
};

const FLEETS = [...SERVER_VERSIONS.map((server) => ({ server, versions: APP_VERSIONS })), { server: NEW_VERSION, versions: APP_VERSIONS.filter((version) => !version.startsWith("1.9.")) }];

describe("newer fields and kinds", { concurrency: true }, () => {
  for (const { server, versions } of FLEETS) {
    describe(`apps ${versions[0]} and later, server ${server}`, { concurrency: false }, () => {
      let fleet: Fleet;
      let next: Device;
      before(async () => {
        fleet = await openFleet(server, versions);
        next = fleet.world.named(`desktop-${NEXT_VERSION}`);
      });
      after(() => fleet.world.close());

      it("a field the editing app does not know survives, except on released desktops", async () => {
        const { world, account } = fleet;
        const others = world.devices.filter((device) => device !== next);
        const cases: Array<{ kind: string; id: string; editor: Device }> = [];
        for (const kind of Object.keys(EDITS)) {
          for (const editor of others.filter((device) => (device.kind === "phone" ? kind === "hosts" || kind === "groups" : kind !== "workspaces" || device.version !== "1.9.6"))) {
            const id = await next.create(kind, `${kind === "secrets" ? "secret:" : ""}${kind}-${editor.name.replaceAll(".", "-")}`);
            await next.write(kind, id, NEXT);
            cases.push({ kind, id, editor });
          }
        }
        // 아무도 고치지 않을 것.
        const untouched = await next.create("hosts", "untouched");
        await next.write("hosts", untouched, NEXT);
        await settle(world.devices);
        await assertSame(world.devices);

        await Promise.all(
          others.map(async (device) => {
            for (const { kind, id } of cases.filter(({ editor }) => editor === device)) {
              const fields = kind === "groups" ? { name: `${id}-고침` } : EDITS[kind];
              await device.edit(kind, id, fields);
            }
          }),
        );
        await settle(world.devices);
        await assertSame(world.devices);

        const has = (record: Record<string, unknown> | undefined, fields: object) => Object.entries(fields).every(([field, value]) => isDeepStrictEqual(record?.[field], value));
        const wrong: string[] = [];
        for (const kind of Object.keys(EDITS)) {
          const stored = new Map((await world.stored(account, kind)).map((record) => [idOf(kind, record), record]));
          for (const { id, editor } of cases.filter((item) => item.kind === kind)) {
            if (!has(stored.get(id), kind === "groups" ? { name: `${id}-고침` } : EDITS[kind])) {
              wrong.push(`${editor.name} edited ${kind} but it is gone`);
            }
            // 1.9.15 데스크톱은 무엇을 고치든 볼트를 통째로 올리는데, 워크스페이스는 받을 때 이미 모르는 칸을 뺀다.
            const strippedAnyway = kind === "workspaces" && versions.includes("1.9.15");
            if (!dropsUnknown(editor) && !strippedAnyway && !has(stored.get(id), NEXT)) {
              wrong.push(`${editor.name} lost the newer fields of ${kind}`);
            }
          }
          if (kind === "hosts" && !has(stored.get(untouched), NEXT)) {
            wrong.push("nobody edited it but the newer fields are gone");
          }
        }
        assert.deepEqual(wrong, []);
      });

      it("an unknown kind and an unknown host kind stay while older apps work", async () => {
        const { world, account } = fleet;
        await next.write("nextKind", "n1", { title: "새 종류" });
        await next.write("hosts", "telnet", { kind: "telnet", label: "새 접속 종류", hostname: "t.example.com", nextOption: "x", createdAt: new Date().toISOString() });
        const plain = await next.create("hosts", "plain");
        await settle(world.devices);
        for (const device of world.devices) {
          await device.edit("hosts", plain, { label: `${device.name} 차례` });
          await device.sync();
        }
        await settle(world.devices);
        await assertSame(world.devices.filter((device) => device.version === NEW_VERSION || device.version === NEXT_VERSION));
        assert.partialDeepStrictEqual(await world.stored(account, "nextKind"), [{ id: "n1", title: "새 종류" }]);
        assert.partialDeepStrictEqual((await world.stored(account, "hosts")).find(({ id }) => id === "telnet"), { kind: "telnet", label: "새 접속 종류", nextOption: "x" });

        // 지금 버전도 들고 있다가, 다음 버전으로 업데이트하면 보인다.
        for (const kind of ["desktop", "phone"] as const) {
          const device = world.named(`${kind}-${NEW_VERSION}`);
          assert.partialDeepStrictEqual(await device.call("raw", "personal", "nextKind"), [{ id: "n1", title: "새 종류" }]);
        }
      });
    });
  }
});
